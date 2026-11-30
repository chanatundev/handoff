// Job sources: the boards and postings Handoff applies from. Changes save straight away.
import {
  api, el, fill, icon, ICONS, announce, confirmDialog, field, modal, problem, switchButton, uid,
} from './ui.js';
import {
  config, SOURCE_KIND, kindChip, keywordsText, loadPostings, forgetPostings, postingLine,
} from './config.js';
import { searchReason } from './discover.js';

const ADDABLE = ['greenhouse', 'lever', 'ashby', 'url'];
const BOARD = {
  greenhouse: { label: 'Board token', placeholder: 'acme', hint: 'The name after boards.greenhouse.io/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://boards.greenhouse.io/${t}` },
  lever: { label: 'Board token', placeholder: 'acme', hint: 'The name after jobs.lever.co/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://jobs.lever.co/${t}` },
  ashby: { label: 'Board token', placeholder: 'acme', hint: 'The name after jobs.ashbyhq.com/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://jobs.ashbyhq.com/${t}` },
  search: { label: 'Search keywords', placeholder: 'software engineer intern', hint: 'What to search the web for. Up to 120 characters.', link: () => 'https://keenable.ai/' },
  url: { label: 'Posting URL', placeholder: 'https://careers.example.com/jobs/123', hint: 'A direct link to one job posting or its application form.', link: (t) => t },
};
const HOSTS = { greenhouse: /greenhouse\.io\/(?:embed\/job_board\?for=)?([\w-]+)/i, lever: /lever\.co\/([\w-]+)/i, ashby: /ashbyhq\.com\/([\w-]+)/i };

/** "https://boards.greenhouse.io/acme/jobs/1" -> "acme"; a bare token passes through. */
function tokenOf(kind, value) {
  const v = value.trim();
  if (kind === 'url' || kind === 'search') return v;
  return v.match(HOSTS[kind])?.[1] ?? v.replace(/^@/, '').replace(/\/+$/, '');
}
const splitKeywords = (v) => v.split(',').map((k) => k.trim()).filter(Boolean);

/** Called after any change so other views (New run, schedule) see the new list. */
let changed = () => {};

const PAGE = 40;
const SUMMARY_PAGE = 8; // everything is on by default, so the summary stays short
const PARALLEL = 6;
const BOARDS = ['greenhouse', 'lever', 'ashby'];
const FILTERS = [['all', 'All'], ['greenhouse', 'Greenhouse'], ['lever', 'Lever'], ['ashby', 'Ashby'], ['mock', 'Demo'], ['url', 'Job URL']];

// Module level, so leaving Settings keeps the view, and a bulk change keeps reporting.
const view = { browse: false, query: '', kind: 'all', onlyOn: false, limit: SUMMARY_PAGE };
let bulk = null; // { on, done, total } while "Enable/Disable all shown" runs
let report = ''; // the last bulk result
let redraw = () => {};
let discover = () => {};

const isOn = (s) => s.enabled !== false;
const count = (n, noun = 'source') => `${n} ${noun}${n === 1 ? '' : 's'}`;
const put = (id, body) => api(`/api/sources/${encodeURIComponent(id)}`, { method: 'PUT', body });
function store(id, next) {
  config.sources = config.sources.map((s) => (s.id === id ? { ...s, ...next } : s));
}

/** The checklist sources. Web search has its own card above the list. */
const listed = () => config.sources.filter((s) => s.kind !== 'search');

function matching() {
  const q = view.query.trim().toLowerCase();
  return listed().filter((s) => (view.kind === 'all' || s.kind === view.kind)
    && (!view.onlyOn || isOn(s))
    && (!q || `${s.name} ${s.target ?? ''}`.toLowerCase().includes(q)));
}

/** Sources changed outside this panel (the New run dialog): redraw and tell the other views. */
export function sourcesChanged() {
  redraw();
  changed();
}

export function sourcesPanel({ onChange, onDiscover } = {}) {
  changed = onChange ?? changed;
  discover = onDiscover ?? discover;
  const searchCards = el('div', { className: 'websearch-slot' });
  const status = el('p', { className: 'upload-status', role: 'status' });
  const add = el('button', { type: 'button', className: 'btn btn-sm' }, icon(ICONS.plus, 12), 'Add source');
  const formSlot = el('div');
  const list = el('ul', { className: 'srcs' });
  const listNote = el('p', { className: 'src-empty' });
  const more = el('button', { type: 'button', className: 'btn btn-sm src-showmore' });

  // Summary view: what is on, and the way to everything else.
  const available = el('span', {});
  const browse = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Browse all boards' });
  const summaryBar = el('div', { className: 'src-available' }, available, browse);
  const summaryHead = el('h3', { className: 'src-sub' });

  // Browse view: search, filters, bulk actions.
  const back = el('button', { type: 'button', className: 'link src-back' }, icon(ICONS.back, 12), 'Enabled sources');
  const search = el('input', { className: 'input', type: 'search', value: view.query, placeholder: 'Search by name or board token', ariaLabel: 'Search sources by name or board token', autocomplete: 'off', spellcheck: false });
  const chips = el('div', { className: 'pills src-filters', role: 'group', ariaLabel: 'Kind of source' });
  const onlyOn = switchButton('Enabled only', view.onlyOn, (on) => { view.onlyOn = on; refilter(); });
  const matches = el('p', { className: 'src-matches', role: 'status' });
  const enableAll = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Enable all shown' });
  const disableAll = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Disable all shown' });
  const tools = el('div', { className: 'src-tools' }, back, search, chips,
    el('div', { className: 'src-bulk' },
      el('label', { className: 'src-only' }, onlyOn, el('span', { textContent: 'Enabled only', ariaHidden: 'true' })),
      matches, el('span', { className: 'push' }), enableAll, disableAll));
  const progressText = el('span', {});
  const progressBar = el('progress', { ariaLabel: 'Bulk change progress' });
  const progress = el('div', { className: 'src-progress' }, progressText, progressBar);
  const result = el('p', { className: 'src-report', role: 'status' });

  const section = el('section', { className: 'panel', ariaLabelledby: 'set-sources' },
    el('div', { className: 'panel-head row' },
      el('div', {},
        el('h2', { id: 'set-sources', textContent: 'Sources' }),
        el('p', { textContent: 'Job boards and postings Handoff applies from. Built-in sources are on by default; turn off the ones you don’t want. Changes here save right away.' })),
      add),
    searchCards, formSlot, tools, summaryHead, progress, result, status, list, listNote, more, summaryBar);

  /** Counts and buttons only: rows stay put, so a switch flipped by mistake can be flipped back. */
  const counts = () => {
    if (!config.sources) return;
    const on = listed().filter(isOn).length;
    const offBoards = listed().filter((s) => BOARDS.includes(s.kind) && !isOn(s)).length;
    const offOther = listed().length - on - offBoards;
    summaryHead.textContent = `Enabled (${on})`;
    available.textContent = [offBoards && `${count(offBoards, 'job board')} available`, offOther && `${count(offOther, 'other source')} off`].filter(Boolean).join(' · ') || 'Every source is on';
    const found = matching();
    matches.textContent = `${found.length} of ${count(listed().length)}`;
    enableAll.disabled = Boolean(bulk) || !found.some((s) => !isOn(s));
    disableAll.disabled = Boolean(bulk) || !found.some(isOn);
    progress.hidden = !bulk;
    if (bulk) {
      progressText.textContent = `${bulk.on ? 'Turning on' : 'Turning off'} ${bulk.done} of ${bulk.total}…`;
      progressBar.max = bulk.total;
      progressBar.value = bulk.done;
    }
    if (result.textContent !== report) result.textContent = report;
    list.inert = Boolean(bulk);
  };

  const row = (source) => sourceRow(source, {
    status, render, counts,
    removed: () => { status.textContent = `${source.name} deleted.`; render(); changed(); },
  });
  const rowsFor = () => (view.browse ? matching() : listed().filter(isOn));
  const step = () => (view.browse ? PAGE : SUMMARY_PAGE);
  function render() {
    if (!config.sources) {
      list.replaceChildren(el('li', { className: 'items-empty', textContent: problem(config.errors.sources, 'the source list') }));
      for (const node of [add, searchCards, tools, summaryHead, summaryBar, progress, listNote, more]) node.hidden = true;
      return;
    }
    const found = config.sources.filter((s) => s.kind === 'search');
    // Rebuilt only when the data changes, so half-typed keywords survive filtering the list.
    fill(searchCards, found.map((s) => [s.id, s.target, s.enabled, s.searchAvailable, s.searchReason]),
      () => found.map((s) => searchCard(s, { status, discover: () => discover() })));
    tools.hidden = !view.browse;
    summaryHead.hidden = summaryBar.hidden = view.browse;
    const kinds = new Set(listed().map((s) => s.kind));
    const held = chips.contains(document.activeElement) ? document.activeElement.dataset.kind : null;
    chips.replaceChildren(...FILTERS.filter(([k]) => k !== 'url' || kinds.has(k)).map(([k, label]) => {
      const chip = el('button', { type: 'button', className: 'pill pill-sm' }, label,
        el('span', { className: 'n', textContent: String(listed().filter((s) => k === 'all' || s.kind === k).length) }));
      chip.dataset.kind = k;
      chip.setAttribute('aria-pressed', String(view.kind === k));
      chip.onclick = () => { view.kind = k; refilter(); };
      return chip;
    }));
    if (held) chips.querySelector(`[data-kind="${held}"]`)?.focus();
    onlyOn.setAttribute('aria-checked', String(view.onlyOn));
    const all = rowsFor();
    const shown = all.slice(0, view.limit);
    list.replaceChildren(...shown.map(row));
    list.hidden = !shown.length;
    listNote.hidden = Boolean(all.length);
    listNote.textContent = !listed().length ? 'No sources yet. Add a company’s Greenhouse, Lever or Ashby board, or a single job link.'
      : view.browse ? 'No sources match. Try another name or clear the filters.' : 'Nothing is turned on. Browse the boards and switch on the ones you want.';
    const left = all.length - shown.length;
    more.hidden = left <= 0;
    more.textContent = `Show ${Math.min(PAGE, left)} more (${left} left)`;
    counts();
  }
  const refilter = () => { view.limit = step(); render(); };

  more.onclick = () => {
    const from = view.limit;
    view.limit += PAGE;
    render();
    list.children[from]?.querySelector('button')?.focus();
  };
  search.oninput = () => { view.query = search.value; refilter(); };
  browse.onclick = () => { view.browse = true; refilter(); search.focus(); };
  back.onclick = () => { view.browse = false; report = ''; refilter(); browse.focus(); };

  const bulkSet = async (on) => {
    const targets = matching().filter((s) => isOn(s) !== on);
    const ok = await confirmDialog({
      title: `${on ? 'Enable' : 'Disable'} ${count(targets.length)}?`,
      confirm: `${on ? 'Enable' : 'Disable'} ${targets.length}`,
      body: `This ${on ? 'turns on' : 'turns off'} every source matching your search and filters that is ${on ? 'off' : 'on'}, including any below “Show more”.`,
    });
    if (!ok || bulk) return;
    report = '';
    const run = bulk = { on, done: 0, total: targets.length };
    const failed = [];
    const queue = [...targets];
    redraw();
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        try {
          store(s.id, (await put(s.id, { enabled: on })) ?? { enabled: on });
        } catch (error) {
          failed.push({ name: s.name, error });
        }
        run.done += 1;
        redraw(true);
      }
    }));
    bulk = null;
    const names = failed.slice(0, 5).map((f) => f.name).join(', ');
    report = `${count(targets.length - failed.length)} turned ${on ? 'on' : 'off'}.${failed.length
      ? ` ${failed.length} failed: ${names}${failed.length > 5 ? ` and ${failed.length - 5} more` : ''}. ${problem(failed[0].error, 'source changes')} Press the button again to retry them.` : ''}`;
    result.dataset.failed = String(Boolean(failed.length));
    redraw();
    changed();
  };
  enableAll.onclick = () => bulkSet(true);
  disableAll.onclick = () => bulkSet(false);

  // The newest panel is the one a running bulk change reports to.
  redraw = (countsOnly) => (countsOnly ? counts() : render());
  add.onclick = () => {
    add.hidden = true;
    formSlot.replaceChildren(sourceForm(null, {
      close: () => { formSlot.replaceChildren(); add.hidden = false; add.focus(); },
      saved: (source) => {
        config.sources = [...config.sources, source];
        formSlot.replaceChildren(); add.hidden = false;
        status.textContent = `${source.name} added.`;
        render(); changed();
      },
    }));
  };
  render();
  return section;
}

/** The web-search source: its keywords, whether it works, and the way into a search. */
function searchCard(source, { status, discover: open }) {
  const input = el('input', { className: 'input', type: 'text', value: source.target, maxLength: 120, autocomplete: 'off', spellcheck: false });
  const keywords = field('Keywords', input, { hint: 'What to search the web for. Saved when you leave the field.' });
  const state = el('p', { className: 'websearch-state' });
  const down = source.searchAvailable === false;
  state.dataset.bad = String(down);
  state.textContent = source.enabled === false ? 'Turned off: runs and schedules skip it.'
    : down ? `${searchReason(source)} Change the keywords to try again.` : 'Available';
  const save = async () => {
    const target = input.value.trim();
    keywords.setError(target ? null : 'Enter what to search for.');
    if (!target) return false;
    if (target === source.target) return true;
    try {
      const saved = (await put(source.id, { target })) ?? { target };
      forgetPostings(source.id);
      store(source.id, { searchAvailable: true, searchReason: undefined, ...saved });
      source.target = target;
      status.textContent = 'Search keywords saved.';
      sourcesChanged();
      return true;
    } catch (error) {
      keywords.setError(problem(error, 'source changes'));
      return false;
    }
  };
  let saving = null;
  const commit = () => { saving ??= save().finally(() => { saving = null; }); return saving; };
  input.onchange = commit;
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } };
  const go = el('button', { type: 'button', className: 'btn btn-primary' }, icon(ICONS.search, 13), 'Discover now');
  go.onclick = async () => { if (await commit()) open(); };
  const toggle = switchButton('Use web search', source.enabled !== false, async (on) => {
    toggle.setAttribute('aria-checked', String(on));
    try {
      store(source.id, (await put(source.id, { enabled: on })) ?? { enabled: on });
      status.textContent = `Web search turned ${on ? 'on' : 'off'}.`;
      sourcesChanged();
    } catch (error) {
      toggle.setAttribute('aria-checked', String(!on));
      status.textContent = `Web search wasn’t changed. ${problem(error, 'source changes')}`;
    }
  });
  const titleId = uid('websearch');
  return el('section', { className: 'discover websearch', ariaLabelledby: titleId },
    el('div', { className: 'websearch-head' },
      el('h3', { id: titleId }, icon(ICONS.search, 15), 'Web search'), toggle),
    el('p', { className: 'discover-lead', textContent: 'Finds postings on Greenhouse, Lever and Ashby across the web.' }),
    el('div', { className: 'discover-bar' }, keywords, go),
    state);
}

/** One line: name, kind, overflow menu, switch. */
function sourceRow(source, { status, render, counts, removed }) {
  const item = el('li', { className: 'src' });
  const toggle = typeof source.enabled === 'boolean' && switchButton(`Use ${source.name}`, source.enabled, async (on) => {
    if (toggle.getAttribute('aria-busy')) return;
    toggle.setAttribute('aria-checked', String(on));
    toggle.setAttribute('aria-busy', 'true');
    try {
      const saved = (await put(source.id, { enabled: on })) ?? { enabled: on };
      store(source.id, saved);
      Object.assign(source, saved);
      status.textContent = `${source.name} ${on ? 'turned on' : 'turned off'}.`;
      counts();
      changed();
    } catch (error) {
      toggle.setAttribute('aria-checked', String(!on));
      status.textContent = `${source.name} wasn’t changed. ${problem(error, 'source changes')}`;
    } finally {
      toggle.removeAttribute('aria-busy');
    }
    item.dataset.off = String(toggle.getAttribute('aria-checked') !== 'true');
  });

  const menu = el('div', { className: 'src-menu', popover: 'auto', id: uid('src-menu') });
  const dots = el('button', { type: 'button', className: 'btn btn-sm btn-quiet src-dots', textContent: '⋯', ariaLabel: `More actions for ${source.name}` });
  dots.popoverTargetElement = menu;
  const option = (label, run, className = '') => {
    const button = el('button', { type: 'button', className, textContent: label });
    button.onclick = () => { menu.hidePopover(); run(); };
    menu.append(button);
  };
  // The popover sits in the top layer, so place it beside its button by hand.
  menu.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'open') return;
    const box = dots.getBoundingClientRect();
    const height = menu.childElementCount * 36 + 10;
    menu.style.top = `${box.bottom + height + 8 > innerHeight ? box.top - height - 4 : box.bottom + 4}px`;
    menu.style.left = `${Math.max(8, box.right - 180)}px`;
    document.getElementById('content')?.addEventListener('scroll', () => menu.hidePopover(), { once: true });
  });

  const line = el('div', { className: 'src-row' },
    el('span', { className: 'src-name', textContent: source.name, title: [source.target || source.url, source.kind && `Keywords: ${keywordsText(source)}`].filter(Boolean).join(' · ') }),
    source.kind && kindChip(source.kind),
    el('span', { className: 'push' }),
    dots, menu, toggle || null);

  if (source.kind && source.kind !== 'mock') {
    option('Edit', () => {
      const form = sourceForm(source, {
        close: () => { form.replaceWith(line); dots.focus(); },
        saved: (next) => { store(source.id, next); forgetPostings(source.id); status.textContent = `${next.name} updated.`; render(); changed(); },
      });
      line.replaceWith(form);
    });
  }
  if (source.kind) option('View postings', () => postingsDialog(source, dots));
  if (!source.builtin) {
    option('Delete', async () => {
      const ok = await confirmDialog({
        title: `Delete ${source.name}?`, confirm: 'Delete source', danger: true,
        body: 'Handoff stops looking at this source. Runs and answers from it stay.',
      });
      if (!ok) { dots.focus(); return; }
      try {
        await api(`/api/sources/${encodeURIComponent(source.id)}`, { method: 'DELETE' });
        config.sources = config.sources.filter((s) => s.id !== source.id);
        forgetPostings(source.id);
        removed();
      } catch (error) {
        status.textContent = `${source.name} wasn’t deleted. ${problem(error, 'source deletes')}`;
      }
    }, 'danger');
  }
  if (!menu.childElementCount) dots.hidden = true;

  item.append(line);
  item.dataset.off = String(source.enabled === false);
  return item;
}

/** "View postings": what the source would offer a run right now. */
async function postingsDialog(source, opener) {
  const m = modal({ title: `${source.name} postings`, lead: `Keywords: ${keywordsText(source)}` });
  const body = el('div', { className: 'postings' }, el('p', { className: 'hint', textContent: 'Loading postings…' }));
  const close = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Close' });
  m.body.append(body);
  m.foot.append(el('span', { className: 'push' }), close);
  m.dialog.addEventListener('close', () => opener.focus());
  m.open();
  close.focus();
  try {
    const list = await loadPostings(source.id);
    if (!list.length) {
      body.replaceChildren(el('p', { className: 'hint', textContent: source.keywords?.length ? `No open postings match “${source.keywords.join(', ')}” right now.` : 'No open postings right now.' }));
      return;
    }
    body.replaceChildren(
      el('p', { className: 'hint', textContent: `${list.length} open posting${list.length === 1 ? '' : 's'} match${list.length === 1 ? 'es' : ''}.` }),
      el('ul', { className: 'posting-list' }, list.map((p) => el('li', {},
        el('span', { className: 'posting' }, ...postingLine(p)),
        p.url && /^https?:\/\//.test(p.url) && el('a', { className: 'btn btn-sm btn-quiet', href: p.url, target: '_blank', rel: 'noopener noreferrer', ariaLabel: `Open ${p.title} in a new tab` }, icon(ICONS.external, 12), 'Open')))));
  } catch (error) {
    body.replaceChildren(el('p', { className: 'field-err', textContent: problem(error, 'postings for this source') }));
  }
}

/** Add (source null) or edit a source. The server checks a board exists before saving. */
function sourceForm(source, { close, saved }) {
  let kind = source?.kind ?? 'greenhouse';
  const kinds = el('div', { className: 'seg', role: 'radiogroup', ariaLabel: 'Kind of source' });
  const target = el('input', { className: 'input mono', type: 'text', spellcheck: false, autocomplete: 'off', value: source?.target ?? '' });
  const name = el('input', { className: 'input', type: 'text', value: source?.name ?? '', placeholder: 'Acme' });
  const keywords = el('input', { className: 'input', type: 'text', value: source ? (source.keywords ?? []).join(', ') : 'intern', placeholder: 'intern, software' });
  const targetField = field('Board token', target, { hint: ' ' });
  const nameField = field('Name', name, { hint: 'How it shows up in Handoff.' });
  const kwField = field('Keywords', keywords, { hint: 'Comma-separated. A posting counts when its title has one of these. Leave blank for every posting.' });
  const error = el('p', { className: 'dlg-error', role: 'alert' });

  const setKind = (next) => {
    kind = next;
    for (const b of kinds.children) {
      const on = b.dataset.kind === kind;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const meta = BOARD[kind] ?? BOARD.url;
    targetField.querySelector('label').textContent = meta.label;
    targetField.querySelector('.hint').textContent = meta.hint;
    target.placeholder = meta.placeholder;
    target.inputMode = kind === 'url' ? 'url' : 'text';
  };
  if (!source) {
    kinds.append(...ADDABLE.map((k) => {
      const b = el('button', { type: 'button', className: 'seg-btn', textContent: SOURCE_KIND[k] });
      b.dataset.kind = k;
      b.setAttribute('role', 'radio');
      b.onclick = () => setKind(k);
      b.onkeydown = (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const i = (ADDABLE.indexOf(kind) + step + ADDABLE.length) % ADDABLE.length;
        setKind(ADDABLE[i]);
        kinds.children[i].focus();
      };
      return b;
    }));
  }
  setKind(kind);
  target.onblur = () => { if (BOARDS.includes(kind) && target.value) target.value = tokenOf(kind, target.value); };

  const save = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: source ? 'Save' : 'Add source' });
  const cancel = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Cancel' });
  cancel.onclick = close;
  save.onclick = async () => {
    const value = tokenOf(kind, target.value);
    target.value = value;
    const bad = !value ? (kind === 'url' ? 'Paste the posting’s link.' : 'Enter the board token.')
      : kind === 'url' && !/^https?:\/\/\S+\.\S+/.test(value) ? 'Enter a full link starting with https://'
      : kind === 'search' && value.length > 120 ? 'Keep it to 120 characters or fewer.'
      : BOARDS.includes(kind) && !/^[\w-]+$/.test(value) ? 'A board token is letters, numbers and dashes only.' : null;
    targetField.setError(bad);
    if (bad) { target.focus(); return; }
    const body = {
      name: name.value.trim() || (kind === 'url' ? new URL(value).host : value.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())),
      target: value,
      url: (BOARD[kind] ?? BOARD.url).link(value),
      keywords: splitKeywords(keywords.value),
    };
    error.textContent = '';
    save.disabled = true;
    save.textContent = source ? 'Saving…' : 'Checking the board…';
    try {
      const result = source
        ? await api(`/api/sources/${encodeURIComponent(source.id)}`, { method: 'PUT', body, timeout: 30000 })
        : await api('/api/sources', { method: 'POST', body: { kind, enabled: true, ...body }, timeout: 30000 });
      saved(result ?? { ...source, ...body });
      announce(`${body.name} ${source ? 'updated' : 'added'}.`);
    } catch (err) {
      save.disabled = false;
      save.textContent = source ? 'Save' : 'Add source';
      if (err.status === 400) { targetField.setError(`${err.message.replace(/\.$/, '')}.`); target.focus(); } else error.textContent = problem(err, 'source changes');
    }
  };
  const node = el('div', { className: 'exp-form src-form' },
    !source && el('div', { className: 'fld' }, el('span', { className: 'fld-label', id: `${(kinds.id = uid('kind'))}-l`, textContent: 'Kind' }), kinds),
    el('div', { className: 'form-grid' }, targetField, nameField, Object.assign(kwField, { className: `${kwField.className} wide` })),
    error,
    el('div', { className: 'item-actions end' }, cancel, save));
  if (!source) kinds.setAttribute('aria-labelledby', `${kinds.id}-l`);
  node.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); save.click(); }
  };
  queueMicrotask(() => (source ? name : kinds.querySelector('[aria-checked=true]'))?.focus());
  return node;
}
