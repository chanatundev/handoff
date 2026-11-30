// Profile: what Handoff fills applications with. Basics, education, experience, links and
// limits save together with the save bar; documents and answers save the moment they change.
import {
  api, el, icon, ICONS, announce, bytes, cloneJson, confirmDialog, field, modal, pageState, problem, saveBar,
  sentence, uid, tocLayout,
} from './ui.js';
import { config, loadConfig, autoSubmitOn } from './config.js';
import { answersPanel, loadAnswers } from './answers.js';
import { openExtract, dropZone, dateRange } from './extract.js';

const KINDS = { cv: 'CV', cover_letter: 'Cover letter', portfolio: 'Portfolio', transcript: 'Transcript', other: 'Other' };
const ACCEPT = '.pdf,.docx,.png,.jpg,.jpeg';
const TYPES = /\.(pdf|docx|png|jpe?g)$/i;
const MAX_BYTES = 10 * 1024 * 1024;
const LINKS = [
  ['linkedin', 'LinkedIn', 'https://linkedin.com/in/you'],
  ['github', 'GitHub', 'https://github.com/you'],
  ['portfolio', 'Portfolio', 'https://you.example/work'],
  ['website', 'Website', 'https://you.example'],
];
const EMAIL = /^\S+@\S+\.\S+$/;

let profile = null; // server copy
let draft = null; // edited copy: no documents, answers or sample flag (the server owns those)
let loadError = null;
const editing = { experiences: null, education: null }; // id / index being edited, or 'new'

function normalize(p) {
  const {
    documents: _documents, answer_library: _answers, allowed_domains: _domains, is_sample: _sample, ...rest
  } = cloneJson(p);
  rest.links = { website: '', portfolio: '', github: '', linkedin: '', ...rest.links };
  rest.experiences = Array.isArray(rest.experiences) ? rest.experiences : [];
  rest.education = Array.isArray(rest.education) ? rest.education : [];
  rest.skills = Array.isArray(rest.skills) ? rest.skills : [];
  rest.phone ??= '';
  rest.location ??= '';
  rest.blocked_actions ??= [];
  return rest;
}
const dirty = () => draft && profile && JSON.stringify(draft) !== JSON.stringify(normalize(profile));
const editingAny = () => editing.experiences !== null || editing.education !== null;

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
    await Promise.all([load(), loadConfig().catch(() => {})]);
  }
  if (!profile) {
    root.replaceChildren(pageState(problem(loadError, 'your profile'), loadError?.status === 404 ? null : () => showProfile(root)));
    return;
  }
  draft ??= normalize(profile);
  build(root);
  loadAnswers(profile);
}

function build(root) {
  root.querySelector('.with-toc')?.disconnect?.();
  const bar = saveBar(() => {
    draft = normalize(profile);
    editing.experiences = null; editing.education = null;
    build(root); announce('Changes discarded');
  }, () => save());
  const sync = () => bar.set(dirty() ? 'dirty' : 'clean');

  const sections = {
    basics: basicsPanel(sync),
    skills: skillsPanel(sync),
    education: entriesPanel(EDUCATION, sync),
    experience: entriesPanel(EXPERIENCE, sync, {
      action: aiButton(() => openExtract({
        documents: profile.documents,
        onUploaded: (doc) => { profile.documents.push(doc); build(root); },
        linkedin: draft.links.linkedin,
        have: { experiences: draft.experiences, education: draft.education },
        onAdd: ({ experiences, education }) => {
          draft.experiences = [...experiences, ...draft.experiences];
          draft.education = [...draft.education, ...education];
          build(root);
          const n = experiences.length + education.length;
          announce(`${n} entr${n === 1 ? 'y' : 'ies'} added. Save to keep them.`);
        },
      })),
    }),
    documents: documentsPanel(),
    links: linksPanel(sync),
    answers: answersPanel(),
    limits: limitsPanel(sync),
  };
  const setup = setupCard(root);
  const drafted = [sections.basics, sections.education, sections.experience, sections.links, sections.limits];

  const page = el('div', { className: 'page-wide' }, tocLayout([
    { id: 'pro-basics', label: 'Basics', node: sections.basics },
    { id: 'pro-edu', label: 'Education', node: sections.education },
    { id: 'pro-exp', label: 'Experience', node: sections.experience },
    { id: 'pro-skills', label: 'Skills', node: sections.skills },
    { id: 'pro-docs', label: 'Documents', node: sections.documents },
    { id: 'pro-links', label: 'Links', node: sections.links },
    { id: 'pro-answers', label: 'Answers', node: sections.answers },
    { id: 'pro-limits', label: 'Limits', node: sections.limits },
  ], {
    label: 'Profile sections',
    before: [setup, profile.is_sample ? sampleBanner(root) : null],
    after: [bar.bar, !profile.is_sample && resetLink(root)],
    aside: el('p', { className: 'toc-note' }, icon(ICONS.lock, 14),
      el('span', { textContent: 'Your profile stays on this computer. It is only sent to the model backend you choose in Settings.' })),
  }));
  bar.set(dirty() ? 'dirty' : 'clean');

  // Enter in a drafted field saves, like a form would.
  for (const node of drafted) {
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && !e.target.closest('.exp-form')) { e.preventDefault(); save(); }
    });
  }

  const save = async () => {
    if (editingAny()) {
      bar.set('error', 'Finish editing the open entry first.');
      page.querySelector('.exp-form input')?.focus();
      return;
    }
    const invalid = drafted.map((n) => n.querySelector('[aria-invalid=true]')).find(Boolean);
    if (invalid) {
      bar.set('error', 'Fix the highlighted fields first.');
      invalid.focus();
      return;
    }
    bar.set('saving');
    try {
      // Older fill logic reads `school`; keep it in step with the latest education entry.
      const body = { ...draft, ...(draft.education[0]?.school && { school: draft.education[0].school }) };
      const saved = await api('/api/profile', { method: 'PUT', body });
      const wasSample = profile.is_sample;
      const skillsDropped = body.skills.length > 0 && !Array.isArray(saved?.skills);
      profile = { ...saved, documents: Array.isArray(saved?.documents) ? saved.documents : profile.documents };
      draft = normalize(profile);
      if (skillsDropped) {
        build(root);
        const note = 'Saved, except skills: this Handoff server can’t store them yet. Update Handoff and restart it.';
        root.querySelector('.skill-status')?.replaceChildren(note);
        announce(note);
        return;
      }
      if (wasSample && !profile.is_sample) {
        build(root);
        announce('Profile saved. It is now your own profile, so runs can submit to real employers.');
        return;
      }
      bar.set('saved');
      announce('Profile saved');
      setTimeout(() => { if (!dirty()) bar.set('clean'); }, 1800);
    } catch (error) {
      bar.set('error', problem(error, 'your profile'));
    }
  };
  root.replaceChildren(page);
}

function panel(id, title, lead, ...children) {
  return el('section', { className: 'panel', ariaLabelledby: id },
    el('div', { className: 'panel-head' }, el('h2', { id, textContent: title }), lead && el('p', { textContent: lead })),
    ...children);
}

function text(value, props = {}) {
  return el('input', { className: 'input', type: 'text', value: value ?? '', ...props });
}

function aiButton(onClick) {
  const button = el('button', { type: 'button', className: 'btn btn-sm btn-ai' }, icon(ICONS.sparkle, 14), 'Fill with AI');
  button.onclick = onClick;
  return button;
}

/* ---------- set up from a CV or LinkedIn ---------- */

let setupNote = ''; // survives the rebuild after items are added

function setupCard(root) {
  const status = el('p', { className: 'setup-status', role: 'status', textContent: setupNote });
  setupNote = '';
  const open = (options) => {
    // Adding saves straight to the server and reloads the form, which would drop unsaved edits.
    if (dirty() || editingAny()) {
      status.dataset.tone = 'warn';
      status.textContent = 'Save or discard your unsaved changes first, then set up from your CV.';
      return;
    }
    status.textContent = '';
    openExtract({
      scope: 'profile',
      documents: profile.documents,
      linkedin: profile.links?.linkedin,
      have: normalize(profile),
      onUploaded: (doc) => { profile.documents.push(doc); build(root); },
      onApplied: (saved, n) => {
        profile = { ...saved, documents: Array.isArray(saved?.documents) ? saved.documents : profile.documents };
        draft = normalize(profile);
        setupNote = `${n} item${n === 1 ? '' : 's'} added to your profile and saved.`;
        build(root);
        loadAnswers(profile, true);
        announce(setupNote);
        document.getElementById('content').scrollTop = 0;
        root.querySelector('.setup h2')?.focus();
      },
      ...options,
    });
  };
  const way = (label, shape, start) => {
    const b = el('button', { type: 'button', className: 'btn' }, icon(shape, 14), label);
    b.onclick = () => open({ start });
    return b;
  };
  return el('section', { className: 'setup', ariaLabelledby: 'setup-title' },
    el('div', { className: 'setup-head' },
      el('span', { className: 'setup-ico', ariaHidden: 'true' }, icon(ICONS.sparkle, 20)),
      el('div', {},
        el('h2', { id: 'setup-title', tabIndex: -1, textContent: 'Set up from your CV or LinkedIn' }),
        el('p', { textContent: 'Fill with AI drafts your contact details, education, experience, skills and starter answers. You review everything before it’s added.' }))),
    dropZone((file) => open({ start: 'document', file })),
    el('div', { className: 'setup-ways' },
      el('span', { textContent: 'Or use' }),
      profile.documents.some((d) => /\.(pdf|docx)$/i.test(d.filename ?? '')) && way('A saved document', ICONS.file, 'document'),
      way('A LinkedIn URL', ICONS.external, 'linkedin'),
      way('Pasted text', ICONS.plus, 'text')),
    status);
}

/* ---------- skills ---------- */

function skillsPanel(sync) {
  const list = el('ul', { className: 'skills', ariaLabel: 'Your skills' });
  const status = el('p', { className: 'skill-status hint', role: 'status' });
  const input = el('input', { className: 'input', type: 'text', placeholder: 'e.g. Python, CAD, public speaking', ariaLabel: 'Add a skill', maxLength: 80 });
  const add = el('button', { type: 'button', className: 'btn' }, icon(ICONS.plus, 12), 'Add skill');
  const render = () => {
    list.replaceChildren(...(draft.skills.length ? draft.skills.map((skill, i) => {
      const remove = el('button', { type: 'button', className: 'skill-x', textContent: '×', ariaLabel: `Remove ${skill}` });
      remove.onclick = () => {
        draft.skills = draft.skills.filter((_s, j) => j !== i);
        render(); sync(); announce(`${skill} removed. Save to keep the change.`);
        (list.querySelectorAll('.skill-x')[Math.min(i, draft.skills.length - 1)] ?? input).focus();
      };
      return el('li', { className: 'skill' }, el('span', { textContent: skill }), remove);
    }) : [el('li', { className: 'items-empty', textContent: 'No skills yet. Add a few, or set up from your CV above.' })]));
  };
  const commit = () => {
    const have = new Set(draft.skills.map((s) => s.toLowerCase()));
    const next = input.value.split(',').map((s) => s.trim()).filter((s) => s && !have.has(s.toLowerCase()) && have.add(s.toLowerCase()));
    input.value = '';
    if (!next.length) return;
    draft.skills = [...draft.skills, ...next];
    render(); sync(); announce(`${next.join(', ')} added. Save to keep the change.`);
  };
  add.onclick = () => { commit(); input.focus(); };
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } };
  render();
  return panel('pro-skills', 'Skills', 'Tools, languages and strengths Handoff can mention. Separate several with commas.',
    list, el('div', { className: 'skill-add' }, input, add), status);
}

/* ---------- sample profile ---------- */

async function resetSample(root, trigger) {
  const ok = await confirmDialog({
    title: 'Reset to the sample profile?',
    body: 'This replaces your details, experience, education and documents with the bundled demo profile and sample CV. Saved answers are kept.',
    confirm: 'Reset profile',
    danger: true,
  });
  if (!ok) { trigger.focus(); return; }
  trigger.disabled = true;
  try {
    const next = await api('/api/profile/reset-sample', { method: 'POST' });
    profile = { ...next, documents: Array.isArray(next?.documents) ? next.documents : [] };
    draft = normalize(profile);
    editing.experiences = null; editing.education = null;
    build(root);
    loadAnswers(profile, true);
    announce('Sample profile restored.');
    root.querySelector('.sample h2')?.focus();
  } catch (error) {
    trigger.disabled = false;
    const message = problem(error, 'resetting to the sample profile');
    trigger.closest('.sample, .reset-row')?.querySelector('.sample-err')?.replaceChildren(message);
  }
}

function sampleBanner(root) {
  const reset = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reset to sample' });
  reset.onclick = () => resetSample(root, reset);
  const heading = el('h2', { textContent: 'Sample profile', tabIndex: -1 });
  return el('section', { className: 'sample', ariaLabel: 'Sample profile' },
    el('span', { className: 'sample-tag', textContent: 'Demo' }),
    el('div', { className: 'sample-text' },
      heading,
      el('p', { textContent: 'This is a demo profile so you can try Handoff right away. Runs with it fill real forms but never submit to real employers. Replace these details with your own and save to apply for real.' }),
      el('p', { className: 'sample-err field-err', role: 'alert' })),
    reset);
}

function resetLink(root) {
  const reset = el('button', { type: 'button', className: 'link', textContent: 'Reset to the sample profile' });
  reset.onclick = () => resetSample(root, reset);
  return el('div', { className: 'reset-row' }, reset, el('p', { className: 'sample-err field-err', role: 'alert' }));
}

/* ---------- basics ---------- */

function basicsPanel(sync) {
  const bind = (key, input, label, { parse = (v) => v, check, hint, wide } = {}) => {
    const node = field(label, input, { hint, wide });
    input.oninput = () => {
      const error = check?.(input.value) ?? null;
      node.setError(error);
      if (!error) draft[key] = parse(input.value);
      sync();
    };
    return node;
  };

  const minor = el('input', { type: 'checkbox', checked: Boolean(draft.is_minor) });
  const guardian = el('div', { className: 'form-grid wide minor-block', hidden: !draft.is_minor });
  guardian.append(
    bind('age', text(draft.age ?? '', { type: 'number', min: '1', max: '120', inputMode: 'numeric' }), 'Age',
      { parse: Number, check: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 121 ? null : 'Enter your age in years.') }),
    el('span'),
    bind('parent_guardian_name', text(draft.parent_guardian_name ?? ''), 'Parent or guardian name', { parse: (v) => v.trim() || null }),
    bind('parent_guardian_email', text(draft.parent_guardian_email ?? '', { type: 'email' }), 'Parent or guardian email',
      { parse: (v) => v.trim() || null, check: (v) => (v && !EMAIL.test(v) ? 'Enter an email like name@example.com.' : null) }));
  minor.onchange = () => { draft.is_minor = minor.checked; guardian.hidden = !minor.checked; sync(); };

  return panel('pro-basics', 'Basics', 'How employers reach you. Handoff copies these into every application.',
    el('div', { className: 'form-grid' },
      bind('full_name', text(draft.full_name, { autocomplete: 'name' }), 'Full name', { check: (v) => (v.trim() ? null : 'Enter your name.') }),
      bind('email', text(draft.email, { type: 'email', autocomplete: 'email' }), 'Email', { check: (v) => (EMAIL.test(v) ? null : 'Enter an email like name@example.com.') }),
      bind('phone', text(draft.phone, { type: 'tel', autocomplete: 'tel', placeholder: '+1 555 010 0199' }), 'Phone',
        { parse: (v) => v.trim(), check: (v) => (v.trim() && !/^[+()\d\s.-]{7,}$/.test(v.trim()) ? 'Enter a phone number, digits and + only.' : null) }),
      bind('location', text(draft.location, { autocomplete: 'address-level2', placeholder: 'Ann Arbor, MI' }), 'Location',
        { parse: (v) => v.trim(), hint: 'City and state or country. Used for “Where are you based?”' }),
      el('label', { className: 'check inline minor-check wide' }, minor,
        el('span', { textContent: 'I’m under 18 (adds parent or guardian details)' })),
      guardian));
}

/* ---------- education and experience ---------- */

const PARTIAL_DATE = /^\d{4}(-\d{2})?$/;
/** True when end is before start, comparing at the coarser precision of the two. */
const endsEarly = (start, end) => {
  if (!start || !end) return false;
  const n = Math.min(start.length, end.length);
  return end.slice(0, n) < start.slice(0, n);
};
const DATE_FORMAT = 'Use a year (2025) or year and month (2025-06).';

const EXPERIENCE = {
  key: 'experiences', id: 'pro-exp', title: 'Experience', noun: 'experience',
  lead: 'Internships, jobs, research, projects and clubs. Handoff draws on these for experience questions.',
  empty: 'No experience yet. Add internships, projects, research or clubs, or use Fill with AI to read them from your CV.',
  keyOf: (x) => x.id,
  blank: () => ({ id: uid('exp'), title: '', org: '', start: '', end: null, summary: '' }),
  view: (x) => [x.title, [x.org, dateRange(x.start, x.end)].filter(Boolean).join(' · '), x.summary],
  fields: (v) => {
    const f = {
      title: field('Title', text(v.title), { hint: 'e.g. Software Engineering Intern' }),
      org: field('Organisation', text(v.org, { autocomplete: 'organization' })),
    };
    Object.assign(f, monthRange(v, 'I still do this'));
    f.summary = field('What you did', el('textarea', { className: 'input', rows: 3, value: v.summary ?? '' }), { wide: true, hint: 'One or two sentences. Specific beats impressive.' });
    return f;
  },
  read: (v, f) => ({ ...v, title: val(f.title), org: val(f.org), start: val(f.start), end: endOf(f), summary: val(f.summary) }),
  // Imported entries may have year-only or blank dates; entries typed here need months.
  check: (next, f) => ({
    title: next.title ? null : 'Add a title.',
    start: f.loose ? (!next.start || PARTIAL_DATE.test(next.start) ? null : DATE_FORMAT)
      : /^\d{4}-\d{2}$/.test(next.start) ? null : 'Pick the month you started.',
    end: !f.loose && !f.present.checked && !val(f.end) ? 'Pick an end month, or tick “I still do this”.'
      : next.end && !PARTIAL_DATE.test(next.end) ? DATE_FORMAT
        : endsEarly(next.start, next.end) ? 'The end can’t be before the start.' : null,
  }),
};

const EDUCATION = {
  key: 'education', id: 'pro-edu', title: 'Education', noun: 'education',
  lead: 'Colleges and programs. Expected graduation dates are fine.',
  empty: 'No education yet. Add your college or program.',
  keyOf: (_x, i) => i,
  blank: () => ({ school: '', degree: '', field: '', start: '', end: null }),
  view: (x) => [x.school, [[x.degree, x.field].filter(Boolean).join(', '), dateRange(x.start, x.end)].filter(Boolean).join(' · ')],
  fields: (v) => {
    const f = {
      school: field('School', text(v.school, { autocomplete: 'organization' }), { wide: true }),
      degree: field('Degree', text(v.degree, { placeholder: 'B.S.' })),
      field: field('Field of study', text(v.field, { placeholder: 'Computer Science' })),
    };
    Object.assign(f, monthRange(v, 'No end date', 'Ended or expected'));
    return f;
  },
  read: (v, f) => ({ ...v, school: val(f.school), degree: val(f.degree), field: val(f.field), start: val(f.start), end: endOf(f) }),
  check: (next) => ({
    school: next.school ? null : 'Add the school.',
    start: !next.start || PARTIAL_DATE.test(next.start) ? null : DATE_FORMAT,
    end: next.end && !PARTIAL_DATE.test(next.end) ? DATE_FORMAT : endsEarly(next.start, next.end) ? 'The end can’t be before the start.' : null,
  }),
};

const val = (node) => node.querySelector('input, textarea').value.trim();
const endOf = (f) => (f.present.checked ? null : val(f.end));

function monthRange(v, presentLabel, endLabel = 'Ended') {
  // A month input silently empties "2025", so partial or missing dates on saved entries use text.
  const saved = Boolean(v.title || v.school);
  const loose = saved && [v.start, v.end].some((d) => d !== null && !/^\d{4}-\d{2}$/.test(d ?? ''));
  const props = loose ? { type: 'text', placeholder: 'YYYY or YYYY-MM', inputMode: 'numeric' } : { type: 'month' };
  const start = el('input', { className: 'input', ...props, value: v.start ?? '' });
  const end = el('input', { className: 'input', ...props, value: v.end ?? '' });
  const present = el('input', { type: 'checkbox', checked: v.end === null && (saved || Boolean(v.start)) });
  end.disabled = present.checked;
  present.onchange = () => { end.disabled = present.checked; if (present.checked) end.value = ''; };
  return {
    start: field('Started', start),
    end: field(endLabel, el('div', { className: 'stack' }, end, el('label', { className: 'check inline' }, present, el('span', { textContent: presentLabel }))), { target: end }),
    present,
    loose,
  };
}

/** A list of entries edited one at a time, inline. */
function entriesPanel(spec, sync, { action } = {}) {
  const list = el('ul', { className: 'items' });
  const add = el('button', { type: 'button', className: 'btn btn-sm' }, icon(ICONS.plus, 12), `Add ${spec.noun}`);
  const render = (focus = true) => {
    const items = draft[spec.key].map((x, i) => (editing[spec.key] === spec.keyOf(x, i) ? entryForm(spec, x, i) : entryItem(spec, x, i)));
    if (editing[spec.key] === 'new') items.unshift(entryForm(spec, null, -1));
    if (!items.length) items.push(el('li', { className: 'items-empty', textContent: spec.empty }));
    list.replaceChildren(...items);
    add.hidden = editing[spec.key] !== null;
    if (focus) list.querySelector('.exp-form input')?.focus();
  };

  function entryItem(s, x, i) {
    const [title, sub, body] = s.view(x);
    const edit = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Edit', ariaLabel: `Edit ${title}` });
    const remove = confirmButton('Remove', `Remove ${title}`, () => {
      draft[s.key] = draft[s.key].filter((_e, j) => j !== i);
      render(false); sync(); announce(`${title} removed. Save to keep the change.`);
      add.focus();
    });
    edit.onclick = () => { editing[s.key] = s.keyOf(x, i); render(); };
    return el('li', { className: 'item' },
      el('div', { className: 'item-main' },
        el('b', { textContent: title || 'Untitled' }),
        sub && el('small', { textContent: sub }),
        body && el('p', { textContent: body })),
      el('div', { className: 'item-actions' }, edit, remove));
  }

  function entryForm(s, x, i) {
    const value = x ? { ...x } : s.blank();
    const f = s.fields(value);
    const done = el('button', { type: 'button', className: 'btn btn-sm btn-primary', textContent: x ? 'Done' : 'Add' });
    const cancel = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Cancel' });
    const close = () => { editing[s.key] = null; render(false); (x ? list.children[i]?.querySelector('button') : add)?.focus(); };
    cancel.onclick = close;
    done.onclick = () => {
      const next = s.read(value, f);
      const errors = s.check(next, f);
      for (const [k, v] of Object.entries(errors)) f[k].setError(v);
      const first = Object.entries(errors).find(([, v]) => v);
      if (first) { f[first[0]].querySelector('input, textarea').focus(); return; }
      if (x) draft[s.key][i] = next; else draft[s.key].unshift(next);
      editing[s.key] = null;
      render(false); sync();
      const label = s.view(next)[0];
      announce(`${label} ${x ? 'updated' : 'added'}. Save to keep the change.`);
      list.children[x ? i : 0]?.querySelector('button')?.focus();
    };
    const node = el('li', { className: 'item exp-form' },
      el('div', { className: 'form-grid' }, Object.entries(f).filter(([k]) => k !== 'present' && k !== 'loose').map(([, n]) => n)),
      el('div', { className: 'item-actions end' }, cancel, done));
    node.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel.click(); }
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); done.click(); }
    };
    return node;
  }

  add.onclick = () => { editing[spec.key] = 'new'; render(); };
  render(false);
  return el('section', { className: 'panel', ariaLabelledby: spec.id },
    el('div', { className: 'panel-head row' },
      el('div', {}, el('h2', { id: spec.id, textContent: spec.title }), el('p', { textContent: spec.lead })),
      action),
    list, add);
}

/** A destructive button that asks once more inline instead of opening a dialog. */
function confirmButton(label, aria, onConfirm) {
  const button = el('button', { type: 'button', className: 'btn btn-sm btn-quiet', textContent: label, ariaLabel: aria });
  let timer = null;
  const reset = () => { clearTimeout(timer); delete button.dataset.confirm; button.textContent = label; button.ariaLabel = aria; };
  button.onclick = () => {
    if (button.dataset.confirm) { reset(); onConfirm(); return; }
    button.dataset.confirm = '1';
    button.textContent = 'Confirm';
    button.ariaLabel = `${aria}: press again to confirm`;
    timer = setTimeout(reset, 3500);
  };
  button.onblur = reset;
  return button;
}

/* ---------- documents ---------- */

const isPdf = (d) => /pdf/i.test(d.mime ?? '') || /\.pdf$/i.test(d.filename ?? '');
const isImage = (d) => /^image\/(png|jpe?g)$/i.test(d.mime ?? '') || /\.(png|jpe?g)$/i.test(d.filename ?? '');
const previewable = (d) => isPdf(d) || isImage(d);

/** In-app preview: PDF in a frame, PNG/JPG as an image. Esc closes (native <dialog>). */
function previewDocument(d, trigger) {
  const href = `/api/profile/documents/${encodeURIComponent(d.id)}`;
  const src = `${href}?inline=1`;
  const m = modal({ title: d.filename, lead: [KINDS[d.kind] ?? sentence(d.kind), bytes(d.size)].filter(Boolean).join(' · '), className: 'dialog-preview' });
  const view = isPdf(d)
    ? el('iframe', { className: 'preview-frame', src, title: `Preview of ${d.filename}` })
    : el('img', { className: 'preview-img', src, alt: `Preview of ${d.filename}` });
  view.addEventListener('error', () => view.replaceWith(el('p', { className: 'preview-fail', textContent: 'This file can’t be previewed here. Download it instead.' })));
  m.body.append(el('div', { className: 'preview' }, view));
  const close = el('button', { type: 'button', className: 'btn', textContent: 'Close' });
  close.onclick = () => m.close();
  m.foot.append(
    el('a', { className: 'link', href: src, target: '_blank', rel: 'noopener', textContent: 'Open in a new tab' }),
    el('span', { className: 'push' }), close,
    el('a', { className: 'btn btn-primary', href, download: d.filename, textContent: 'Download' }));
  m.dialog.addEventListener('close', () => trigger?.focus());
  m.open();
  close.focus();
}
const extOf = (d) => (String(d.filename ?? '').match(/\.(\w+)$/)?.[1] ?? 'file').slice(0, 4).toUpperCase();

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
    // CVs first, then newest.
    const docs = [...profile.documents].sort((a, b) => (b.kind === 'cv') - (a.kind === 'cv') || String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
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
  return panel('pro-docs', 'Documents', 'Attached when an application asks for a CV, cover letter, portfolio or transcript. Saved as soon as you add them.',
    list, status,
    el('div', { className: 'upload' },
      el('div', { className: 'fld kind' }, el('label', { htmlFor: 'doc-kind', textContent: 'Add as' }), kind),
      input, drop));
}

function docItem(d, render, status) {
  const when = d.uploadedAt ? new Date(d.uploadedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const href = `/api/profile/documents/${encodeURIComponent(d.id)}`;
  const preview = previewable(d) && el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Preview', ariaLabel: `Preview ${d.filename}` });
  if (preview) preview.onclick = () => previewDocument(d, preview);
  const download = el('a', { className: 'btn btn-sm', href, download: d.filename, textContent: 'Download', ariaLabel: `Download ${d.filename}` });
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
  const ico = el('span', { className: 'file-ico', ariaHidden: 'true' }, icon(ICONS.file, 22), el('span', { textContent: extOf(d) }));
  ico.dataset.type = isPdf(d) ? 'pdf' : '';
  // The icon and name open the preview too (they are one button, so one tab stop).
  const name = previewable(d)
    ? el('button', { type: 'button', className: 'doc-open', ariaLabel: `Preview ${d.filename}` }, ico, el('span', { className: 'doc-name', textContent: d.filename }))
    : el('span', { className: 'doc-open' }, ico, el('span', { className: 'doc-name', textContent: d.filename }));
  if (previewable(d)) name.onclick = () => previewDocument(d, name);
  return el('li', { className: 'item doc' },
    el('div', { className: 'item-main' },
      el('b', {}, name, tag),
      el('small', { textContent: [bytes(d.size), when && `added ${when}`].filter(Boolean).join(' · ') })),
    el('div', { className: 'item-actions' }, preview || null, download, remove));
}

/* ---------- links ---------- */

function linksPanel(sync) {
  return panel('pro-links', 'Links', 'Used when an application asks for a profile, portfolio or website.',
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

/* ---------- limits ---------- */

function limitsPanel(sync) {
  const fee = text(draft.max_fee_usd, { type: 'number', min: '0', step: '1', inputMode: 'decimal' });
  const feeField = field('Highest application fee you’ll accept', el('div', { className: 'affix' }, el('span', { textContent: '$', ariaHidden: 'true' }), fee),
    { target: fee, hint: 'Postings above this are flagged for you. Handoff never pays either way.' });
  fee.oninput = () => {
    const v = Number(fee.value);
    feeField.setError(fee.value === '' || v < 0 ? 'Enter 0 or more.' : null);
    if (fee.value !== '' && v >= 0) draft.max_fee_usd = v;
    sync();
  };

  const known = config.settings && 'autoSubmit' in config.settings;
  const on = known && autoSubmitOn();
  const settingsLink = el('a', { className: 'link-inline', href: '#/settings/set-submit', textContent: known ? 'Change in Settings' : 'Settings' });
  const row = (what, state, tone, extra) => {
    const node = el('li', {}, el('b', { textContent: what }), el('span', { className: 'held-state' }, tone === 'fixed' && icon(ICONS.lock, 13), state), extra ?? null);
    node.dataset.tone = tone;
    return node;
  };
  const submitState = !known ? 'Held for you' : on ? 'Allowed (submit without asking is on)' : 'Waits for your approval';
  const held = el('div', { className: 'fld wide' },
    el('span', { className: 'fld-label', textContent: 'What Handoff does on its own' }),
    el('ul', { className: 'held-table' },
      row('Submit', submitState, on ? 'allowed' : 'held', settingsLink),
      row('Send email', submitState, on ? 'allowed' : 'held'),
      row('Pay', 'Always held for you — fixed in code', 'fixed'),
      row('Sign', 'Always held for you — fixed in code', 'fixed'),
      row('Consent', 'Always held for you — fixed in code', 'fixed')),
    el('p', { className: 'hint', textContent: 'No setting can let Handoff pay, sign or give consent.' }));

  return el('details', { className: 'panel disclose', open: true },
    el('summary', {}, el('h2', { id: 'pro-limits', textContent: 'Limits' }), el('span', { className: 'muted', textContent: 'Fees and held actions' })),
    el('div', { className: 'form-grid' }, feeField, held));
}
