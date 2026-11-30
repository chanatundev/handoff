// Job sources: the boards and postings Handoff applies from. Changes save straight away.
import {
  api, el, icon, ICONS, announce, confirmDialog, field, problem, switchButton, uid,
} from './ui.js';
import {
  config, SOURCE_KIND, kindChip, keywordsText, loadPostings, forgetPostings, postingLine,
} from './config.js';

const ADDABLE = ['greenhouse', 'lever', 'ashby', 'url'];
const BOARD = {
  greenhouse: { label: 'Board token', placeholder: 'acme', hint: 'The name after boards.greenhouse.io/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://boards.greenhouse.io/${t}` },
  lever: { label: 'Board token', placeholder: 'acme', hint: 'The name after jobs.lever.co/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://jobs.lever.co/${t}` },
  ashby: { label: 'Board token', placeholder: 'acme', hint: 'The name after jobs.ashbyhq.com/ in the company’s jobs link. You can paste the whole link.', link: (t) => `https://jobs.ashbyhq.com/${t}` },
  url: { label: 'Posting URL', placeholder: 'https://careers.example.com/jobs/123', hint: 'A direct link to one job posting or its application form.', link: (t) => t },
};
const HOSTS = { greenhouse: /greenhouse\.io\/(?:embed\/job_board\?for=)?([\w-]+)/i, lever: /lever\.co\/([\w-]+)/i, ashby: /ashbyhq\.com\/([\w-]+)/i };

/** "https://boards.greenhouse.io/acme/jobs/1" -> "acme"; a bare token passes through. */
function tokenOf(kind, value) {
  const v = value.trim();
  if (kind === 'url') return v;
  return v.match(HOSTS[kind])?.[1] ?? v.replace(/^@/, '').replace(/\/+$/, '');
}
const splitKeywords = (v) => v.split(',').map((k) => k.trim()).filter(Boolean);

/** Called after any change so other views (New run, schedule) see the new list. */
let changed = () => {};

export function sourcesPanel({ onChange } = {}) {
  changed = onChange ?? changed;
  const list = el('ul', { className: 'srcs' });
  const status = el('p', { className: 'upload-status', role: 'status' });
  const add = el('button', { type: 'button', className: 'btn btn-sm' }, icon(ICONS.plus, 12), 'Add source');
  const formSlot = el('div');
  const section = el('section', { className: 'panel', ariaLabelledby: 'set-sources' },
    el('div', { className: 'panel-head row' },
      el('div', {},
        el('h2', { id: 'set-sources', textContent: 'Sources' }),
        el('p', { textContent: 'Job boards and postings Handoff applies from. Keywords pick which postings count. Changes here save right away.' })),
      add),
    formSlot, status, list);

  const render = () => {
    if (!config.sources) {
      list.replaceChildren(el('li', { className: 'items-empty', textContent: problem(config.errors.sources, 'the source list') }));
      add.hidden = true;
      return;
    }
    list.replaceChildren(...(config.sources.length
      ? config.sources.map((s) => sourceItem(s, render, status))
      : [el('li', { className: 'items-empty', textContent: 'No sources yet. Add a company’s Greenhouse, Lever or Ashby board, or a single job link.' })]));
  };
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

function sourceItem(source, render, status) {
  const supportsToggle = typeof source.enabled === 'boolean';
  const toggle = supportsToggle && switchButton(`Use ${source.name}`, source.enabled, async (on) => {
    toggle.setAttribute('aria-checked', String(on));
    toggle.setAttribute('aria-busy', 'true');
    try {
      const saved = await api(`/api/sources/${encodeURIComponent(source.id)}`, { method: 'PUT', body: { enabled: on } });
      replace(saved ?? { ...source, enabled: on });
      status.textContent = `${source.name} ${on ? 'turned on' : 'turned off'}.`;
      changed();
    } catch (error) {
      toggle.setAttribute('aria-checked', String(!on));
      status.textContent = `${source.name} wasn’t changed. ${problem(error, 'source changes')}`;
    } finally {
      toggle.removeAttribute('aria-busy');
    }
    item.dataset.off = String(toggle.getAttribute('aria-checked') !== 'true');
  });
  const replace = (next) => {
    config.sources = config.sources.map((s) => (s.id === source.id ? next : s));
    Object.assign(source, next);
  };

  const edit = el('button', { type: 'button', className: 'btn btn-sm btn-quiet', textContent: 'Edit', ariaLabel: `Edit ${source.name}` });
  const remove = !source.builtin && el('button', { type: 'button', className: 'btn btn-sm btn-quiet', textContent: 'Delete', ariaLabel: `Delete ${source.name}` });
  if (remove) {
    remove.onclick = async () => {
      const ok = await confirmDialog({
        title: `Delete ${source.name}?`, confirm: 'Delete source', danger: true,
        body: 'Handoff stops looking at this source. Runs and answers from it stay.',
      });
      if (!ok) { remove.focus(); return; }
      try {
        await api(`/api/sources/${encodeURIComponent(source.id)}`, { method: 'DELETE' });
        config.sources = config.sources.filter((s) => s.id !== source.id);
        forgetPostings(source.id);
        status.textContent = `${source.name} deleted.`;
        render(); changed();
      } catch (error) {
        status.textContent = `${source.name} wasn’t deleted. ${problem(error, 'source deletes')}`;
      }
    };
  }

  const head = el('div', { className: 'src-head' },
    el('div', { className: 'src-main' },
      el('b', {}, el('span', { className: 'src-name', textContent: source.name }), source.kind && kindChip(source.kind),
        source.builtin && el('span', { className: 'src-builtin', textContent: 'Built in' })),
      el('small', { className: 'mono', textContent: source.kind && source.kind !== 'url' && source.kind !== 'mock' ? source.target : (source.url || source.target) }),
      source.kind && el('small', { className: 'src-kw', textContent: `Keywords: ${keywordsText(source)}` })),
    el('div', { className: 'item-actions' }, source.kind && source.kind !== 'mock' && edit, remove || null, toggle || null));

  const postings = source.kind ? postingsDisclosure(source) : null;
  const item = el('li', { className: 'src' }, head, postings);
  item.dataset.off = String(source.enabled === false);
  edit.onclick = () => {
    const form = sourceForm(source, {
      close: () => { form.replaceWith(head); edit.focus(); },
      saved: (next) => { replace(next); forgetPostings(source.id); status.textContent = `${next.name} updated.`; render(); changed(); },
    });
    head.replaceWith(form);
  };
  return item;
}

/** "View postings": what the source would offer a run right now. */
function postingsDisclosure(source) {
  const body = el('div', { className: 'postings' });
  const details = el('details', { className: 'more postings-more' },
    el('summary', { textContent: 'View postings' }), body);
  details.ontoggle = async () => {
    if (!details.open || body.dataset.loaded) return;
    body.replaceChildren(el('p', { className: 'hint', textContent: 'Loading postings…' }));
    try {
      const list = await loadPostings(source.id);
      body.dataset.loaded = '1';
      if (!list.length) {
        body.replaceChildren(el('p', { className: 'hint', textContent: source.keywords?.length ? `No open postings match “${source.keywords.join(', ')}” right now.` : 'No open postings right now.' }));
        return;
      }
      const rows = list.map((p) => el('li', {},
        el('span', { className: 'posting' }, ...postingLine(p)),
        p.url && /^https?:\/\//.test(p.url) && el('a', { className: 'btn btn-sm btn-quiet', href: p.url, target: '_blank', rel: 'noopener noreferrer', ariaLabel: `Open ${p.title} in a new tab` }, icon(ICONS.external, 12), 'Open')));
      const shown = el('ul', { className: 'posting-list' }, rows.slice(0, 6));
      body.replaceChildren(el('p', { className: 'hint', textContent: `${list.length} open posting${list.length === 1 ? '' : 's'} match${list.length === 1 ? 'es' : ''}.` }), shown);
      if (rows.length > 6) {
        const more = el('button', { type: 'button', className: 'link', textContent: `Show all ${rows.length}` });
        more.onclick = () => { shown.append(...rows.slice(6)); more.remove(); rows[6].querySelector('a, .posting')?.focus?.(); };
        body.append(more);
      }
    } catch (error) {
      body.replaceChildren(el('p', { className: 'field-err', textContent: problem(error, 'postings for this source') }));
    }
  };
  return details;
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
  target.onblur = () => { if (kind !== 'url' && target.value) target.value = tokenOf(kind, target.value); };

  const save = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: source ? 'Save' : 'Add source' });
  const cancel = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Cancel' });
  cancel.onclick = close;
  save.onclick = async () => {
    const value = tokenOf(kind, target.value);
    target.value = value;
    const bad = !value ? (kind === 'url' ? 'Paste the posting’s link.' : 'Enter the board token.')
      : kind === 'url' && !/^https?:\/\/\S+\.\S+/.test(value) ? 'Enter a full link starting with https://'
      : kind !== 'url' && !/^[\w-]+$/.test(value) ? 'A board token is letters, numbers and dashes only.' : null;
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
