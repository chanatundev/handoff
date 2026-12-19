// Answer library: every question Handoff has answered for you, searchable and grouped by
// opportunity. A list on the left, the editor on the right (full screen on phones).
// Entries save one at a time through /api/profile/answers.
import {
  api, el, icon, ICONS, announce, confirmDialog, field, problem, uid, ago,
} from './ui.js';

export const CATEGORIES = {
  about_me: 'About me', motivation: 'Motivation', experience: 'Experience', skills: 'Skills',
  logistics: 'Logistics', links: 'Links', other: 'Other',
};
const REUSABLE = '\u0000any'; // opportunity filter value for entries with opportunity null
const narrow = () => matchMedia('(max-width: 900px)').matches;

const data = {
  entries: null, // AnswerEntry[]
  state: 'idle', // idle | loading | ready | legacy | error
  error: null,
};
const ui = { q: '', category: 'all', opportunity: 'all', selected: null, sheet: false };
let view = null; // the mounted panel's render hooks
// Crossing the phone breakpoint swaps between the full-screen editor and the side-by-side one.
matchMedia('(max-width: 900px)').addEventListener('change', () => { ui.sheet = false; if (view?.isConnected()) view.render(); });

/* ---------- data ---------- */

/** A v3 server keeps answers as { key: text } on the profile; show them read-only. */
function fromLegacy(library) {
  if (Array.isArray(library)) return library;
  return Object.entries(library ?? {}).map(([key, answer]) => ({
    id: `legacy-${key}`,
    question: String(key).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()).replace(/\burl\b/gi, 'URL'),
    answer: String(answer), category: 'other', opportunity: null, tags: [], source: 'user', updatedAt: null, usedCount: 0,
  }));
}

export async function loadAnswers(profile, force = false) {
  if (data.state === 'loading' || (data.state === 'ready' && !force)) { view?.render(); return; }
  data.state = 'loading';
  view?.render();
  try {
    const list = await api('/api/profile/answers');
    if (!Array.isArray(list)) throw new Error('unexpected response');
    data.entries = list;
    data.state = 'ready';
  } catch (error) {
    if (error.status === 404) {
      data.entries = fromLegacy(profile?.answer_library);
      data.state = 'legacy';
    } else {
      data.error = error;
      data.state = 'error';
    }
  }
  if (data.entries && ui.selected && ui.selected !== 'new' && !data.entries.some((e) => e.id === ui.selected)) ui.selected = null;
  view?.render();
}

const norm = (s) => String(s ?? '').toLowerCase();
function matches(entry, { q = ui.q, category = ui.category, opportunity = ui.opportunity } = {}) {
  if (category !== 'all' && entry.category !== category) return false;
  if (opportunity === REUSABLE ? entry.opportunity : opportunity !== 'all' && entry.opportunity !== opportunity) return false;
  if (!q.trim()) return true;
  const hay = norm([entry.question, entry.answer, entry.opportunity, ...(entry.tags ?? [])].join(' '));
  return q.trim().toLowerCase().split(/\s+/).every((word) => hay.includes(word));
}
const opportunities = () => [...new Set((data.entries ?? []).map((e) => e.opportunity).filter(Boolean))].sort((a, b) => a.localeCompare(b));
const byRecent = (a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));

/* ---------- panel ---------- */

export function answersPanel() {
  const status = el('p', { className: 'ans-status', role: 'status' });
  const create = el('button', { type: 'button', className: 'btn btn-sm' }, icon(ICONS.plus, 12), 'New answer');
  const search = el('input', { className: 'input', type: 'search', placeholder: 'Search questions, answers and companies', value: ui.q, ariaLabel: 'Search answers', spellcheck: false });
  const opp = el('select', { className: 'input', ariaLabel: 'Opportunity' });
  const chips = el('div', { className: 'chips ans-chips', role: 'group', ariaLabel: 'Category' });
  const list = el('ul', { className: 'ans-list', ariaLabel: 'Answers' });
  const detail = el('div', { className: 'ans-detail', role: 'region', ariaLabel: 'Answer editor' });
  const body = el('div', { className: 'ans' }, el('div', { className: 'ans-master' }, list), detail);
  const tools = el('div', { className: 'ans-tools' },
    el('label', { className: 'search' }, icon(ICONS.search, 14), search), opp);
  const notice = el('p', { className: 'ans-notice', hidden: true });
  const section = el('section', { className: 'panel ans-panel', ariaLabelledby: 'pro-answers' },
    el('div', { className: 'panel-head row' },
      el('div', {},
        el('h2', { id: 'pro-answers', textContent: 'Answer library' }),
        el('p', { textContent: 'Every question Handoff has answered for you, per opportunity. It reuses and adapts these, and never invents facts about you.' })),
      create),
    notice, tools, chips, body, status);

  let editor = null; // { dirty(), focus() } of the open editor

  const guard = async () => {
    if (!editor?.dirty()) return true;
    const ok = await confirmDialog({ title: 'Discard changes to this answer?', body: 'Your edits to this answer haven’t been saved.', confirm: 'Discard', danger: true });
    return ok;
  };

  const select = async (id, { focusEditor = narrow() } = {}) => {
    if (id === ui.selected && !(narrow() && !ui.sheet)) return;
    if (!(await guard())) return;
    ui.selected = id;
    ui.sheet = narrow() && id !== null;
    renderList();
    renderDetail();
    if (focusEditor) editor?.focus();
  };

  search.oninput = () => { ui.q = search.value; renderList(); };
  opp.onchange = () => { ui.opportunity = opp.value; renderList(); };
  create.onclick = () => select('new', { focusEditor: true });

  function renderTools() {
    const entries = data.entries ?? [];
    const scoped = entries.filter((e) => matches(e, { category: 'all' }));
    const cats = [['all', 'All'], ...Object.entries(CATEGORIES)];
    chips.replaceChildren(...cats.map(([key, label]) => {
      const n = key === 'all' ? scoped.length : scoped.filter((e) => e.category === key).length;
      if (key !== 'all' && !n && ui.category !== key) return null;
      const b = el('button', { type: 'button', className: 'pill pill-sm' }, label, el('span', { className: 'n', textContent: String(n) }));
      b.setAttribute('aria-pressed', String(ui.category === key));
      b.onclick = () => { ui.category = key; renderList(); };
      return b;
    }).filter(Boolean));
    const forOpp = (value) => entries.filter((e) => matches(e, { q: '', category: 'all', opportunity: value })).length;
    const options = [
      new Option(`All opportunities (${entries.length})`, 'all'),
      new Option(`Reusable everywhere (${forOpp(REUSABLE)})`, REUSABLE),
      ...opportunities().map((o) => new Option(`${o} (${forOpp(o)})`, o)),
    ];
    opp.replaceChildren(...options);
    if (![...opp.options].some((o) => o.value === ui.opportunity)) ui.opportunity = 'all';
    opp.value = ui.opportunity;
  }

  function renderList() {
    renderTools();
    const entries = data.entries ?? [];
    const shown = entries.filter((e) => matches(e));
    if (!entries.length) {
      list.replaceChildren(el('li', { className: 'ans-empty' },
        el('b', { textContent: 'No saved answers yet' }),
        el('span', { textContent: 'Handoff saves the answers it drafts during runs here. You can also add your own.' })));
    } else if (!shown.length) {
      const clear = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Clear filters' });
      clear.onclick = () => { ui.q = ''; ui.category = 'all'; ui.opportunity = 'all'; search.value = ''; renderList(); search.focus(); };
      list.replaceChildren(el('li', { className: 'ans-empty' }, el('b', { textContent: 'No answers match' }), el('span', { textContent: 'Try fewer words, or clear the filters.' }), clear));
    } else {
      const groups = new Map();
      for (const e of [...shown].sort(byRecent)) {
        const key = e.opportunity ?? REUSABLE;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(e);
      }
      const order = [...groups.keys()].sort((a, b) => (a === REUSABLE ? -1 : b === REUSABLE ? 1 : a.localeCompare(b)));
      const grouped = ui.opportunity === 'all' && order.length > 1;
      list.replaceChildren(...order.flatMap((key) => [
        grouped && el('li', { className: 'ans-group', ariaHidden: 'true' },
          el('span', { textContent: key === REUSABLE ? 'Reusable everywhere' : key }), el('span', { className: 'n', textContent: String(groups.get(key).length) })),
        ...groups.get(key).map((e) => el('li', {}, itemButton(e))),
      ].filter(Boolean)));
    }
    status.textContent = data.state === 'ready' || data.state === 'legacy'
      ? (shown.length === entries.length ? `${entries.length} answer${entries.length === 1 ? '' : 's'}` : `Showing ${shown.length} of ${entries.length}`)
      : '';
    // Desktop never shows an empty editor, or one for an answer the filters hide, while there is something to show.
    const hidden = ui.selected !== null && ui.selected !== 'new' && !shown.some((e) => e.id === ui.selected);
    if (hidden && !editor?.dirty()) ui.selected = null;
    if (!narrow() && ui.selected === null && shown.length) {
      ui.selected = list.querySelector('.ans-item')?.dataset.id ?? null;
      list.querySelector('.ans-item')?.setAttribute('aria-current', 'true');
      renderDetail();
    }
    body.toggleAttribute('data-sheet', ui.sheet);
  }

  function itemButton(e) {
    const b = el('button', { type: 'button', className: 'ans-item' },
      el('span', { className: 'ans-q', textContent: e.question || 'Untitled question' }),
      el('span', { className: 'ans-meta' },
        sourceBadge(e.source),
        el('span', { textContent: [CATEGORIES[e.category] ?? 'Other', e.usedCount ? `used ${e.usedCount}×` : 'not used yet'].join(' · ') })));
    b.dataset.id = e.id;
    b.ariaLabel = `${e.question}. ${e.source === 'ai' ? 'AI-drafted' : 'Yours'}, ${CATEGORIES[e.category] ?? 'Other'}${e.opportunity ? `, for ${e.opportunity}` : ''}`;
    if (ui.selected === e.id) b.setAttribute('aria-current', 'true');
    b.onclick = () => select(e.id);
    b.onkeydown = (ev) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
      if (!step) return;
      ev.preventDefault();
      const all = [...list.querySelectorAll('.ans-item')];
      all[all.indexOf(b) + step]?.focus();
    };
    return b;
  }

  function renderDetail() {
    editor = null;
    const entries = data.entries ?? [];
    if (data.state !== 'ready' && data.state !== 'legacy') { detail.replaceChildren(); return; }
    const entry = ui.selected === 'new' ? null : entries.find((e) => e.id === ui.selected);
    if (!entry && ui.selected !== 'new') {
      detail.replaceChildren(el('div', { className: 'ans-placeholder' },
        el('b', { textContent: entries.length ? 'Pick an answer to read or edit it' : 'Your answers show up here' }),
        el('span', { textContent: 'Or press New answer to write one yourself.' })));
      return;
    }
    editor = answerEditor(entry, {
      readOnly: data.state === 'legacy',
      close: () => {
        const id = ui.selected;
        ui.sheet = false;
        if (ui.selected === 'new') ui.selected = null;
        body.removeAttribute('data-sheet');
        renderList(); renderDetail();
        (list.querySelector(`.ans-item[data-id="${CSS.escape(String(id))}"]`) ?? create).focus();
      },
      saved: (next, isNew) => {
        data.entries = isNew ? [next, ...entries] : entries.map((e) => (e.id === next.id ? next : e));
        ui.selected = next.id;
        renderList(); renderDetail();
        editor?.focus();
        announce(isNew ? 'Answer added.' : 'Answer saved.');
      },
      deleted: (id) => {
        data.entries = entries.filter((e) => e.id !== id);
        ui.selected = null;
        ui.sheet = false;
        renderList(); renderDetail();
        announce('Answer deleted.');
        (list.querySelector('.ans-item') ?? create).focus();
      },
    });
    detail.replaceChildren(editor.node);
  }

  function render() {
    notice.hidden = true;
    create.hidden = data.state !== 'ready';
    tools.hidden = !data.entries?.length;
    chips.hidden = !data.entries?.length;
    if (data.state === 'loading' || data.state === 'idle') {
      list.replaceChildren(...[1, 2, 3, 4].map(() => el('li', { className: 'ans-skel', ariaHidden: 'true' }, el('i'), el('i'))));
      detail.replaceChildren();
      status.textContent = 'Loading answers…';
      return;
    }
    if (data.state === 'error') {
      const retry = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Try again' });
      retry.onclick = () => { data.state = 'idle'; loadAnswers(null, true); };
      list.replaceChildren(el('li', { className: 'ans-empty' }, el('b', { textContent: 'Answers didn’t load' }), el('span', { textContent: problem(data.error, 'your answers') }), retry));
      detail.replaceChildren();
      status.textContent = '';
      return;
    }
    if (data.state === 'legacy') {
      notice.hidden = false;
      notice.textContent = 'This Handoff server keeps answers the old way, so they are read-only here. Update Handoff to search, edit and add answers.';
    }
    renderList();
    renderDetail();
  }

  // Phones: Escape closes the full-screen editor.
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.sheet && editor) { e.preventDefault(); editor.close(); }
  });
  view = { render, isConnected: () => section.isConnected };
  render();
  return section;
}

function sourceBadge(source) {
  const b = el('span', { className: 'src-badge', textContent: source === 'ai' ? 'AI-drafted' : 'Yours' });
  b.dataset.source = source === 'ai' ? 'ai' : 'user';
  return b;
}

const words = (s) => (String(s).trim().match(/\S+/g) ?? []).length;

/* ---------- editor ---------- */

function answerEditor(entry, { readOnly, close, saved, deleted }) {
  const isNew = !entry;
  const start = {
    question: entry?.question ?? '', answer: entry?.answer ?? '', category: entry?.category ?? 'motivation',
    opportunity: entry?.opportunity ?? '', tags: (entry?.tags ?? []).join(', '),
  };
  const question = el('textarea', { className: 'input ans-question', rows: 2, value: start.question, placeholder: 'e.g. Why do you want to intern at Acme?', disabled: readOnly });
  const answer = el('textarea', { className: 'input', rows: 9, value: start.answer, disabled: readOnly });
  const category = el('select', { className: 'input', disabled: readOnly }, Object.entries(CATEGORIES).map(([k, v]) => new Option(v, k)));
  category.value = start.category;
  const listId = uid('opps');
  const opportunity = el('input', { className: 'input', type: 'text', value: start.opportunity, placeholder: 'Any application', disabled: readOnly });
  opportunity.setAttribute('list', listId);
  const tags = el('input', { className: 'input', type: 'text', value: start.tags, placeholder: 'internship, python', disabled: readOnly });
  const count = el('span', { className: 'ans-count' });
  const countText = () => { const n = words(answer.value); count.textContent = `${n} word${n === 1 ? '' : 's'} · ${answer.value.length} characters`; };
  countText();

  const fq = field('Question', question, { hint: 'The question as the application asks it.' });
  const fa = field('Answer', answer);
  fa.querySelector('label').append(count);
  const fc = field('Category', category);
  const fo = field('Opportunity', el('div', { className: 'stack' }, opportunity,
    el('datalist', { id: listId }, opportunities().map((o) => new Option(o)))), { target: opportunity, hint: 'Leave blank to reuse it for any application.' });
  const ft = field('Tags', tags, { hint: 'Comma-separated, to help you find it.' });
  const error = el('p', { className: 'dlg-error', role: 'alert' });

  const read = () => ({
    question: question.value.trim(), answer: answer.value.trim(), category: category.value,
    opportunity: opportunity.value.trim() || null,
    tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean),
  });
  const now = () => ({ question: question.value, answer: answer.value, category: category.value, opportunity: opportunity.value, tags: tags.value });
  const dirty = () => !readOnly && JSON.stringify(now()) !== JSON.stringify(start);

  const save = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: isNew ? 'Add answer' : 'Save', disabled: !isNew });
  const revert = el('button', { type: 'button', className: 'btn btn-sm', textContent: isNew ? 'Cancel' : 'Revert', hidden: !isNew });
  const back = el('button', { type: 'button', className: 'btn btn-sm btn-quiet ans-back' }, icon(ICONS.back, 14), 'Answers');
  const del = !isNew && !readOnly && el('button', { type: 'button', className: 'btn btn-sm btn-quiet', textContent: 'Delete' });

  const onEdit = () => {
    const d = dirty();
    if (!isNew) { save.disabled = !d; revert.hidden = !d; }
    error.textContent = '';
  };
  for (const node of [question, answer, category, opportunity, tags]) node.addEventListener('input', onEdit);
  answer.addEventListener('input', countText);

  revert.onclick = () => {
    if (isNew) { close(); return; }
    question.value = start.question; answer.value = start.answer; category.value = start.category;
    opportunity.value = start.opportunity; tags.value = start.tags;
    countText(); onEdit(); fq.setError(null); fa.setError(null);
    announce('Changes reverted.');
  };
  back.onclick = async () => {
    if (dirty() && !(await confirmDialog({ title: 'Discard changes to this answer?', body: 'Your edits to this answer haven’t been saved.', confirm: 'Discard', danger: true }))) return;
    close();
  };
  save.onclick = async () => {
    const body = read();
    fq.setError(body.question ? null : 'Write the question.');
    fa.setError(body.answer ? null : 'Write the answer.');
    if (!body.question) { question.focus(); return; }
    if (!body.answer) { answer.focus(); return; }
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      const result = isNew
        ? await api('/api/profile/answers', { method: 'POST', body })
        : await api(`/api/profile/answers/${encodeURIComponent(entry.id)}`, { method: 'PUT', body });
      saved(result ?? { ...entry, ...body }, isNew);
    } catch (err) {
      save.disabled = false;
      save.textContent = isNew ? 'Add answer' : 'Save';
      error.textContent = problem(err, 'saving answers');
    }
  };
  if (del) {
    del.onclick = async () => {
      const ok = await confirmDialog({ title: 'Delete this answer?', body: `“${entry.question}” is removed from your library. Applications already sent keep their copy.`, confirm: 'Delete answer', danger: true });
      if (!ok) { del.focus(); return; }
      del.disabled = true;
      try {
        await api(`/api/profile/answers/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
        deleted(entry.id);
      } catch (err) {
        del.disabled = false;
        error.textContent = problem(err, 'deleting answers');
      }
    };
  }

  const heading = el('h3', { tabIndex: -1, textContent: isNew ? 'New answer' : readOnly ? 'Answer' : 'Edit answer' });
  const meta = entry && [
    entry.usedCount ? `Used in ${entry.usedCount} application${entry.usedCount === 1 ? '' : 's'}` : 'Not used yet',
    entry.updatedAt && `updated ${ago(entry.updatedAt)}`,
  ].filter(Boolean).join(' · ');
  const node = el('div', { className: 'ans-editor' },
    el('div', { className: 'ans-editor-head' }, back, heading, entry && sourceBadge(entry.source)),
    entry?.source === 'ai' && el('p', { className: 'ai-note' }, icon(ICONS.sparkle, 14),
      el('span', { textContent: `Drafted by Handoff during a run${entry.opportunity ? ` for ${entry.opportunity}` : ''}. Check it sounds like you before it’s reused.` })),
    fq, fa,
    el('div', { className: 'form-grid' }, fc, fo, Object.assign(ft, { className: `${ft.className} wide` })),
    meta && el('p', { className: 'hint', textContent: meta }),
    error,
    !readOnly && el('div', { className: 'ans-editor-foot' }, del || null, el('span', { className: 'push' }), revert, save));
  node.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !save.disabled) { e.preventDefault(); save.click(); }
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
  });
  return {
    node, dirty, close,
    focus: () => (isNew ? question : heading).focus(),
  };
}
