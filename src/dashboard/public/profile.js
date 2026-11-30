// Profile: what Handoff fills applications with. Details, links, experience and
// answers save together; documents save the moment they are added or deleted.
import {
  api, el, icon, ICONS, announce, bytes, cloneJson, field, pageState, problem, saveBar, sentence, uid,
} from './ui.js';

const KINDS = { cv: 'CV', cover_letter: 'Cover letter', portfolio: 'Portfolio', transcript: 'Transcript', other: 'Other' };
const ACCEPT = '.pdf,.docx,.png,.jpg,.jpeg';
const TYPES = /\.(pdf|docx|png|jpe?g)$/i;
const MAX_BYTES = 10 * 1024 * 1024;
const LINKS = [
  ['website', 'Website', 'https://you.example'],
  ['portfolio', 'Portfolio', 'https://you.example/work'],
  ['github', 'GitHub', 'https://github.com/you'],
  ['linkedin', 'LinkedIn', 'https://linkedin.com/in/you'],
];

let profile = null; // server copy
let draft = null; // edited copy, without documents
let loadError = null;
let editing = null; // experience id being edited, or 'new'

function normalize(p) {
  const { documents: _documents, ...rest } = cloneJson(p);
  rest.links = { website: '', portfolio: '', github: '', linkedin: '', ...rest.links };
  rest.experiences = Array.isArray(rest.experiences) ? rest.experiences : [];
  rest.answer_library = rest.answer_library ?? {};
  rest.allowed_domains = rest.allowed_domains ?? [];
  rest.blocked_actions = rest.blocked_actions ?? [];
  return rest;
}
const dirty = () => draft && profile && JSON.stringify(draft) !== JSON.stringify(normalize(profile));

async function load() {
  try {
    profile = await api('/api/profile');
    if (!profile || typeof profile !== 'object') throw new Error('unexpected response');
    profile.documents = Array.isArray(profile.documents) ? profile.documents : [];
    loadError = null;
  } catch (error) {
    loadError = error;
  }
}

export async function showProfile(root) {
  if (!profile) {
    root.replaceChildren(pageState('Loading your profile…'));
    await load();
  }
  if (!profile) {
    root.replaceChildren(pageState(problem(loadError, 'your profile'), loadError?.status === 404 ? null : () => showProfile(root)));
    return;
  }
  draft ??= normalize(profile);
  build(root);
}

function build(root) {
  const bar = saveBar(() => { draft = normalize(profile); editing = null; build(root); announce('Changes discarded'); });
  const sync = () => bar.set(dirty() ? 'dirty' : 'clean');
  const form = el('form', { className: 'page', noValidate: true });

  form.append(el('p', { className: 'rule-note' }, icon(ICONS.lock),
    el('span', { textContent: 'Your profile stays on this computer. It is only sent to the model backend you choose in Settings.' })));

  form.append(
    detailsPanel(sync),
    documentsPanel(),
    linksPanel(sync),
    experiencePanel(sync),
    answersPanel(sync),
    limitsPanel(sync),
    bar.bar,
  );
  bar.set(dirty() ? 'dirty' : 'clean');

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (editing) {
      bar.set('error', 'Finish editing the experience first.');
      form.querySelector('.exp-form input')?.focus();
      return;
    }
    const invalid = form.querySelector('[aria-invalid=true]');
    if (invalid) {
      bar.set('error', 'Fix the highlighted fields first.');
      invalid.focus();
      return;
    }
    bar.set('saving');
    try {
      const saved = await api('/api/profile', { method: 'PUT', body: draft });
      profile = { ...saved, documents: Array.isArray(saved?.documents) ? saved.documents : profile.documents };
      draft = normalize(profile);
      bar.set('saved');
      announce('Profile saved');
      setTimeout(() => { if (!dirty()) bar.set('clean'); }, 1800);
    } catch (error) {
      bar.set('error', problem(error, 'your profile'));
    }
  };
  root.replaceChildren(form);
}

function panel(id, title, lead, ...children) {
  return el('section', { className: 'panel', ariaLabelledby: id },
    el('div', { className: 'panel-head' }, el('h2', { id, textContent: title }), lead && el('p', { textContent: lead })),
    ...children);
}

function text(value, props = {}) {
  return el('input', { className: 'input', type: 'text', value: value ?? '', ...props });
}

/* ---------- basic details ---------- */

function detailsPanel(sync) {
  const bind = (key, input, { parse = (v) => v, check } = {}) => {
    const node = field(input.dataset.label, input, { hint: input.dataset.hint, wide: input.dataset.wide === '1' });
    input.oninput = () => {
      const error = check?.(input.value) ?? null;
      node.setError(error);
      if (!error) draft[key] = parse(input.value);
      sync();
    };
    return node;
  };
  const labelled = (input, label, extra = {}) => { Object.assign(input.dataset, { label, ...extra }); return input; };

  const name = labelled(text(draft.full_name, { autocomplete: 'name' }), 'Full name');
  const email = labelled(text(draft.email, { type: 'email', autocomplete: 'email' }), 'Email');
  const age = labelled(text(draft.age, { type: 'number', min: '1', max: '120', inputMode: 'numeric' }), 'Age');
  const grade = labelled(text(draft.grade ?? '', { type: 'number', min: '1', max: '16', inputMode: 'numeric' }), 'Grade', { hint: 'Leave blank if you are not in school.' });
  const school = labelled(text(draft.school, { autocomplete: 'organization' }), 'School');
  const region = labelled(text(draft.state, { autocomplete: 'address-level1' }), 'State or region');

  const minor = el('input', { type: 'checkbox', checked: Boolean(draft.is_minor) });
  const guardian = el('div', { className: 'form-grid wide', hidden: !draft.is_minor });
  const gName = labelled(text(draft.parent_guardian_name ?? ''), 'Parent or guardian name');
  const gEmail = labelled(text(draft.parent_guardian_email ?? '', { type: 'email' }), 'Parent or guardian email');
  guardian.append(
    bind('parent_guardian_name', gName, { parse: (v) => v.trim() || null }),
    bind('parent_guardian_email', gEmail, { parse: (v) => v.trim() || null, check: (v) => (v && !/^\S+@\S+\.\S+$/.test(v) ? 'Enter an email like name@example.com.' : null) }));
  minor.onchange = () => { draft.is_minor = minor.checked; guardian.hidden = !minor.checked; sync(); };

  return panel('pro-details', 'Basic details', null,
    el('div', { className: 'form-grid' },
      bind('full_name', name, { check: (v) => (v.trim() ? null : 'Enter your name.') }),
      bind('email', email, { check: (v) => (/^\S+@\S+\.\S+$/.test(v) ? null : 'Enter an email like name@example.com.') }),
      bind('age', age, { parse: Number, check: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 121 ? null : 'Enter your age in years.') }),
      bind('grade', grade, { parse: (v) => (v === '' ? null : Number(v)), check: (v) => (v === '' || (Number.isInteger(Number(v)) && Number(v) > 0) ? null : 'Enter a grade number, or leave it blank.') }),
      bind('school', school),
      bind('state', region),
      el('label', { className: 'check wide' }, minor,
        el('span', {}, el('b', { textContent: 'I am under 18' }), el('small', { textContent: 'Handoff then always leaves parent consent to a parent or guardian.' }))),
      guardian));
}

/* ---------- links ---------- */

function linksPanel(sync) {
  return panel('pro-links', 'Links', 'Used when an application asks for a website, portfolio or profile.',
    el('div', { className: 'form-grid' }, LINKS.map(([key, label, placeholder]) => {
      const input = text(draft.links[key], { type: 'url', placeholder, autocomplete: 'url', spellcheck: false });
      const node = field(label, input);
      input.oninput = () => {
        const v = input.value.trim();
        const bad = v && !/^https?:\/\/\S+\.\S+/.test(v);
        node.setError(bad ? 'Enter a full address starting with https://' : null);
        if (!bad) draft.links[key] = v;
        sync();
      };
      return node;
    })));
}

/* ---------- experience ---------- */

const monthLabel = (ym) => {
  if (!ym) return 'Present';
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};

function experiencePanel(sync) {
  const list = el('ul', { className: 'items' });
  const add = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Add experience' });
  const render = () => {
    const items = draft.experiences.map((x) => (editing === x.id ? expForm(x, render, sync) : expItem(x, render, sync)));
    if (editing === 'new') items.push(expForm(null, render, sync));
    if (!items.length) items.push(el('li', { className: 'items-empty', textContent: 'No experience yet. Add jobs, projects, clubs or volunteering.' }));
    list.replaceChildren(...items);
    add.hidden = Boolean(editing);
    list.querySelector('.exp-form input')?.focus();
  };
  add.onclick = () => { editing = 'new'; render(); };
  render();
  return panel('pro-exp', 'Experience', 'Jobs, projects, clubs and volunteering. Handoff draws on these for experience questions.', list, add);
}

function expItem(x, render, sync) {
  const edit = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Edit', ariaLabel: `Edit ${x.title}` });
  const remove = confirmButton('Remove', `Remove ${x.title}`, () => {
    draft.experiences = draft.experiences.filter((e) => e.id !== x.id);
    render(); sync(); announce(`${x.title} removed. Save to keep the change.`);
  });
  edit.onclick = () => { editing = x.id; render(); };
  return el('li', { className: 'item' },
    el('div', { className: 'item-main' },
      el('b', { textContent: x.title }),
      el('small', { textContent: [x.org, `${monthLabel(x.start)} – ${monthLabel(x.end)}`].filter(Boolean).join(' · ') }),
      x.summary && el('p', { textContent: x.summary })),
    el('div', { className: 'item-actions' }, edit, remove));
}

function expForm(x, render, sync) {
  const value = x ? { ...x } : { id: uid('exp'), title: '', org: '', start: '', end: null, summary: '' };
  const title = text(value.title);
  const org = text(value.org, { autocomplete: 'organization' });
  const start = el('input', { className: 'input', type: 'month', value: value.start ?? '' });
  const end = el('input', { className: 'input', type: 'month', value: value.end ?? '', disabled: value.end === null && Boolean(x) });
  const present = el('input', { type: 'checkbox', checked: value.end === null && Boolean(x) });
  const summary = el('textarea', { className: 'input', rows: 3, value: value.summary ?? '' });
  const fields = {
    title: field('Title', title, { hint: 'e.g. Robotics team lead' }),
    org: field('Organisation', org),
    start: field('Started', start),
    end: field('Ended', el('div', { className: 'stack' }, end, el('label', { className: 'check inline' }, present, el('span', { textContent: 'I still do this' }))), { target: end }),
    summary: field('What you did', summary, { wide: true, hint: 'One or two sentences. Specific beats impressive.' }),
  };
  present.onchange = () => { end.disabled = present.checked; if (present.checked) end.value = ''; };
  const done = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: x ? 'Done' : 'Add' });
  const cancel = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Cancel' });
  cancel.onclick = () => { editing = null; render(); };
  done.onclick = () => {
    const next = {
      ...value, title: title.value.trim(), org: org.value.trim(), start: start.value,
      end: present.checked ? null : end.value || null, summary: summary.value.trim(),
    };
    const errors = {
      title: next.title ? null : 'Add a title.',
      start: /^\d{4}-\d{2}$/.test(next.start) ? null : 'Pick the month you started.',
      end: !present.checked && !end.value ? 'Pick an end month, or tick “I still do this”.'
        : next.end && next.end < next.start ? 'The end can’t be before the start.' : null,
    };
    for (const [k, v] of Object.entries(errors)) fields[k].setError(v);
    const first = Object.entries(errors).find(([, v]) => v);
    if (first) { fields[first[0]].querySelector('input').focus(); return; }
    const i = draft.experiences.findIndex((e) => e.id === next.id);
    if (i >= 0) draft.experiences[i] = next; else draft.experiences.unshift(next);
    editing = null;
    render(); sync();
    announce(`${next.title} ${i >= 0 ? 'updated' : 'added'}. Save to keep the change.`);
  };
  const node = el('li', { className: 'item exp-form' },
    el('div', { className: 'form-grid' }, fields.title, fields.org, fields.start, fields.end, fields.summary),
    el('div', { className: 'item-actions end' }, cancel, done));
  node.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); cancel.click(); }
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); done.click(); }
  };
  return node;
}

/** A destructive button that asks once more inline instead of opening a dialog. */
function confirmButton(label, aria, onConfirm) {
  const button = el('button', { type: 'button', className: 'btn btn-sm btn-quiet', textContent: label, ariaLabel: aria });
  let timer = null;
  button.onclick = () => {
    if (button.dataset.confirm) { clearTimeout(timer); onConfirm(); return; }
    button.dataset.confirm = '1';
    button.textContent = 'Confirm';
    button.ariaLabel = `${aria}: press again to confirm`;
    timer = setTimeout(() => { delete button.dataset.confirm; button.textContent = label; button.ariaLabel = aria; }, 3500);
  };
  button.onblur = () => { clearTimeout(timer); delete button.dataset.confirm; button.textContent = label; button.ariaLabel = aria; };
  return button;
}

/* ---------- documents ---------- */

function documentsPanel() {
  const list = el('ul', { className: 'items docs' });
  const status = el('p', { className: 'upload-status', role: 'status' });
  const kind = el('select', { className: 'input', id: 'doc-kind' }, Object.entries(KINDS).map(([k, v]) => new Option(v, k)));
  kind.value = profile.documents.some((d) => d.kind === 'cv') ? 'other' : 'cv';
  const input = el('input', { type: 'file', accept: ACCEPT, multiple: true, className: 'sr-only', id: 'doc-file' });
  const drop = el('label', { className: 'drop', htmlFor: 'doc-file' },
    el('span', { className: 'drop-ico' }, icon(ICONS.upload, 18)),
    el('span', {}, el('b', {}, 'Drop files here or ', el('u', { textContent: 'choose a file' })),
      el('small', { textContent: 'PDF, DOCX, PNG or JPG · up to 10 MB each' })));

  const render = () => {
    const docs = [...profile.documents].sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
    list.replaceChildren(...(docs.length ? docs.map((d) => docItem(d, render, status)) : [
      el('li', { className: 'items-empty', textContent: 'No documents yet. Add your CV so Handoff can attach it where an application asks.' })]));
  };

  const upload = async (files) => {
    for (const file of files) {
      if (!TYPES.test(file.name)) { status.textContent = `${file.name} wasn’t added: use a PDF, DOCX, PNG or JPG.`; continue; }
      if (file.size > MAX_BYTES) { status.textContent = `${file.name} wasn’t added: it is ${bytes(file.size)}, the limit is 10 MB.`; continue; }
      const form = new FormData();
      form.append('kind', kind.value);
      form.append('file', file, file.name);
      status.textContent = `Adding ${file.name}…`;
      drop.dataset.busy = '';
      try {
        const doc = await api('/api/profile/documents', { method: 'POST', form, timeout: 60000 });
        profile.documents.push(doc);
        status.textContent = `${file.name} added as ${KINDS[doc.kind] ?? doc.kind}.`;
        render();
      } catch (error) {
        status.textContent = `${file.name} wasn’t added. ${problem(error, 'document uploads')}`;
      } finally {
        delete drop.dataset.busy;
      }
    }
  };
  input.onchange = () => { upload([...input.files]); input.value = ''; };
  drop.ondragover = (e) => { e.preventDefault(); drop.dataset.over = ''; };
  drop.ondragleave = () => { delete drop.dataset.over; };
  drop.ondrop = (e) => { e.preventDefault(); delete drop.dataset.over; upload([...e.dataTransfer.files]); };

  render();
  return panel('pro-docs', 'Documents', 'Your CV, cover letter, portfolio or transcript, attached when an application asks. Saved as soon as you add them.',
    el('div', { className: 'upload' },
      el('div', { className: 'fld kind' }, el('label', { htmlFor: 'doc-kind', textContent: 'Add as' }), kind),
      input, drop),
    status, list);
}

function docItem(d, render, status) {
  const when = d.uploadedAt ? new Date(d.uploadedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const download = el('a', { className: 'btn btn-sm', href: `/api/profile/documents/${encodeURIComponent(d.id)}`, download: d.filename, textContent: 'Download', ariaLabel: `Download ${d.filename}` });
  const remove = confirmButton('Delete', `Delete ${d.filename}`, async () => {
    remove.disabled = true;
    try {
      await api(`/api/profile/documents/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
      profile.documents = profile.documents.filter((x) => x.id !== d.id);
      status.textContent = `${d.filename} deleted.`;
      render();
    } catch (error) {
      remove.disabled = false;
      status.textContent = `${d.filename} wasn’t deleted. ${problem(error, 'document deletes')}`;
    }
  });
  const tag = el('span', { className: 'chip', textContent: KINDS[d.kind] ?? sentence(d.kind) });
  tag.dataset.tone = d.kind === 'cv' ? 'you' : '';
  return el('li', { className: 'item doc' },
    el('span', { className: 'ico' }, icon(ICONS.file)),
    el('div', { className: 'item-main' },
      el('b', { textContent: d.filename }),
      el('small', { textContent: [bytes(d.size), when].filter(Boolean).join(' · ') })),
    tag,
    el('div', { className: 'item-actions' }, download, remove));
}

/* ---------- answer library ---------- */

const humanize = (key) => sentence(String(key).replace(/_/g, ' ').replace(/\burl\b/gi, 'URL').replace(/\bai\b/gi, 'AI').replace(/\bgithub\b/gi, 'GitHub').replace(/\blinkedin\b/gi, 'LinkedIn'));
const keyOf = (label) => label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

function answersPanel(sync) {
  const list = el('ul', { className: 'items answers' });
  const add = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Add answer' });
  let adding = false;
  const render = () => {
    const keys = Object.keys(draft.answer_library);
    const items = keys.map((key) => answerItem(key, render, sync));
    if (adding) items.unshift(answerForm(render, sync, () => { adding = false; render(); }));
    if (!items.length) items.push(el('li', { className: 'items-empty', textContent: 'No saved answers yet.' }));
    list.replaceChildren(...items);
    add.hidden = adding;
    if (adding) list.querySelector('input')?.focus();
  };
  add.onclick = () => { adding = true; render(); };
  render();
  return panel('pro-answers', 'Answer library', 'Reusable answers for common questions. Handoff adapts them to each application and never invents facts about you.', list, add);
}

function answerItem(key, render, sync) {
  const area = el('textarea', { className: 'input', rows: 2, value: draft.answer_library[key] });
  const grow = () => { area.rows = Math.min(8, Math.max(2, Math.ceil(area.value.length / 90))); };
  grow();
  area.oninput = () => { draft.answer_library[key] = area.value; grow(); sync(); };
  const remove = confirmButton('Remove', `Remove the answer “${humanize(key)}”`, () => {
    delete draft.answer_library[key];
    render(); sync(); announce(`${humanize(key)} removed. Save to keep the change.`);
  });
  area.id = `ans-${key}`;
  return el('li', { className: 'item answer' },
    el('div', { className: 'answer-head' },
      el('label', { htmlFor: area.id }, humanize(key), el('code', { textContent: key })),
      remove),
    area);
}

function answerForm(render, sync, close) {
  const label = text('', { placeholder: 'e.g. Why this program' });
  const area = el('textarea', { className: 'input', rows: 3 });
  const labelField = field('Question', label);
  const answerField = field('Your answer', area, { wide: true });
  const save = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: 'Add' });
  const cancel = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Cancel' });
  cancel.onclick = close;
  save.onclick = () => {
    const key = keyOf(label.value);
    labelField.setError(!key ? 'Name the question.' : key in draft.answer_library ? 'You already have an answer with this name.' : null);
    answerField.setError(area.value.trim() ? null : 'Write the answer.');
    if (!key || key in draft.answer_library) { label.focus(); return; }
    if (!area.value.trim()) { area.focus(); return; }
    draft.answer_library = { [key]: area.value.trim(), ...draft.answer_library };
    close(); sync();
    announce(`${humanize(key)} added. Save to keep the change.`);
  };
  const node = el('li', { className: 'item exp-form' },
    el('div', { className: 'form-grid' }, labelField, answerField),
    el('div', { className: 'item-actions end' }, cancel, save));
  node.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  return node;
}

/* ---------- limits ---------- */

function limitsPanel(sync) {
  const fee = text(draft.max_fee_usd, { type: 'number', min: '0', step: '1', inputMode: 'decimal' });
  const feeField = field('Highest fee you’ll accept', el('div', { className: 'affix' }, el('span', { textContent: '$', ariaHidden: 'true' }), fee),
    { target: fee, hint: 'Opportunities above this are flagged. Handoff never pays either way.' });
  fee.oninput = () => {
    const v = Number(fee.value);
    feeField.setError(fee.value === '' || v < 0 ? 'Enter 0 or more.' : null);
    if (fee.value !== '' && v >= 0) draft.max_fee_usd = v;
    sync();
  };
  const domains = el('textarea', { className: 'input mono', rows: 3, value: draft.allowed_domains.join('\n'), spellcheck: false });
  const domainsField = field('Sites Handoff may open', domains, { wide: true, hint: 'One per line, like portal.example.org. Everything else is blocked.' });
  domains.oninput = () => {
    draft.allowed_domains = domains.value.split(/\s+/).map((d) => d.trim()).filter(Boolean);
    sync();
  };
  const blocked = el('div', { className: 'fld wide' },
    el('span', { className: 'fld-label', textContent: 'Always held for you' }),
    el('div', { className: 'chips' }, draft.blocked_actions.map((a) => el('span', { className: 'chip', textContent: sentence(a.replace(/_/g, ' ')) }))),
    el('p', { className: 'hint', textContent: 'Fixed in code. No setting can let Handoff do these.' }));
  return el('details', { className: 'panel disclose' },
    el('summary', {}, el('h2', { textContent: 'Limits' }), el('span', { className: 'muted', textContent: 'Fees, allowed sites, held actions' })),
    el('div', { className: 'form-grid' }, feeField, domainsField, blocked));
}
