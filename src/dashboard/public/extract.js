// Fill with AI: read a CV, LinkedIn profile or pasted text, then let the person pick what to add.
// scope "profile" reads everything and saves through apply-extraction; scope "experiences" only
// adds entries to the open draft. Nothing is added without review.
import { api, el, icon, ICONS, announce, bytes, field, modal, problem, uid } from './ui.js';
import { config, stageSummary } from './config.js';

const POLL_MS = 1500;
const GIVE_UP_MS = 4 * 60 * 1000;
const MODES = [
  ['document', 'A document'],
  ['linkedin', 'LinkedIn'],
  ['text', 'Paste text'],
];
const KIND_LABEL = { cv: 'CV', cover_letter: 'Cover letter', portfolio: 'Portfolio', transcript: 'Transcript', other: 'Document' };
const readable = (d) => /\.(pdf|docx)$/i.test(d.filename ?? '') || /pdf|wordprocessingml/i.test(d.mime ?? '');

const monthLabel = (ym, empty = 'Present') => {
  if (!ym) return empty;
  const [y, m] = String(ym).split('-').map(Number);
  if (!y || !m) return String(ym);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
};
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
/** Dates are "YYYY-MM", "YYYY" or blank; only a null end means current. */
export const dateRange = (start, end) => [start && monthLabel(start), end === null ? 'Present' : end && monthLabel(end)].filter(Boolean).join(' – ');
export const OLD_SERVER = 'This Handoff server can’t read profiles yet. Update Handoff and restart it.';
const OLD_FULL = 'This Handoff server can only read experience and education. Update Handoff and restart it to set up your whole profile, or use Fill with AI in the Experience section.';
const CONTACT = [['full_name', 'Full name'], ['email', 'Email'], ['phone', 'Phone'], ['location', 'Location']];
const LINK_LABEL = { linkedin: 'LinkedIn', github: 'GitHub', portfolio: 'Portfolio', website: 'Website' };
const ANSWER_LABEL = { about_me: 'About me', experience: 'Experience', skills: 'Skills' };

/** Why a file can't be read, or null. */
export function unreadable(file) {
  if (!/\.(pdf|docx)$/i.test(file.name)) return `${file.name} can’t be read: use a PDF or DOCX.`;
  if (file.size > 10 * 1024 * 1024) return `${file.name} is ${bytes(file.size)}; the limit is 10 MB.`;
  return null;
}

/** A drop target with a keyboard-reachable file input. Calls onFile with the first file. */
export function dropZone(onFile, { title = 'Drop your CV here or ', note = 'PDF or DOCX, including a LinkedIn “Save to PDF” · up to 10 MB' } = {}) {
  const error = el('p', { className: 'field-err', role: 'alert', hidden: true });
  const input = el('input', { type: 'file', accept: '.pdf,.docx', className: 'sr-only', id: uid('cvfile') });
  const label = el('label', { className: 'drop', htmlFor: input.id },
    el('span', { className: 'drop-ico' }, icon(ICONS.upload, 18)),
    el('span', {}, el('b', {}, title, el('u', { textContent: 'choose a file' })), el('small', { textContent: note })));
  const take = (file) => {
    if (!file) return;
    const bad = unreadable(file);
    error.textContent = bad ?? '';
    error.hidden = !bad;
    if (!bad) onFile(file);
  };
  input.onchange = () => { const [file] = input.files; input.value = ''; take(file); };
  label.ondragover = (e) => { e.preventDefault(); label.dataset.over = ''; };
  label.ondragleave = () => { delete label.dataset.over; };
  label.ondrop = (e) => { e.preventDefault(); delete label.dataset.over; take(e.dataTransfer.files[0]); };
  return el('div', { className: 'dropzone' }, input, label, error);
}

export function openExtract({ documents, linkedin, have, onAdd, scope = 'experiences', start = null, file = null, onUploaded, onApplied }) {
  const full = scope === 'profile';
  let docs = documents.filter(readable);
  let picked = null; // document to preselect (the one just uploaded)
  const intro = full
    ? 'Handoff reads your CV, LinkedIn profile or pasted text and drafts your profile. Nothing is saved until you review it.'
    : 'Handoff reads your CV, LinkedIn profile or pasted text and suggests experience and education. Nothing is added until you review it.';
  const title = full ? 'Set up from your CV or LinkedIn' : 'Fill with AI';
  const m = modal({ title, lead: intro, wide: true });
  let mode = start ?? (docs.length ? 'document' : 'linkedin');
  let polling = null;
  let attempt = 0; // bumps on every cancel, so a late reply can't revive an old run
  const stop = () => { clearTimeout(polling); polling = null; attempt += 1; };
  m.dialog.addEventListener('close', stop);

  const content = el('div', { className: 'ext' });
  m.body.append(content);

  /* ---- step 1: choose ---- */
  const choose = (error = null, hint = null) => {
    stop();
    m.heading.textContent = title;
    m.lead.textContent = intro;
    m.lead.hidden = false;
    const seg = el('div', { className: 'seg', role: 'radiogroup', ariaLabel: 'Read from' });
    const pane = el('div', { className: 'ext-pane' });
    const go = el('button', { type: 'submit', className: 'btn btn-primary' }, icon(ICONS.sparkle, 14), 'Read and suggest');
    const cancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
    cancel.onclick = () => m.close();
    let read = () => null; // returns the request body, or null after flagging the field

    const show = () => {
      for (const b of seg.children) {
        const on = b.dataset.mode === mode;
        b.setAttribute('aria-checked', String(on));
        b.tabIndex = on ? 0 : -1;
      }
      if (mode === 'linkedin') {
        const url = el('input', { className: 'input', type: 'url', value: linkedin ?? '', placeholder: 'https://www.linkedin.com/in/you', spellcheck: false, autocomplete: 'url' });
        const f = field('LinkedIn profile URL', url, { hint: 'Public profiles only. If LinkedIn asks to sign in, open your profile, choose More → Save to PDF, and upload that PDF instead.' });
        pane.replaceChildren(f);
        read = () => {
          const v = url.value.trim();
          const bad = !/^https?:\/\/([\w-]+\.)?linkedin\.com\/in\/[^\s/]+/i.test(v) ? 'Paste your profile link, like https://www.linkedin.com/in/you' : null;
          f.setError(bad);
          if (bad) { url.focus(); return null; }
          return { linkedinUrl: v };
        };
      } else if (mode === 'document') {
        const upload = dropZone((f) => run(null, f), docs.length
          ? { title: 'Or drop a new file here, or ', note: 'PDF or DOCX · up to 10 MB · saved to your documents' }
          : { title: 'Drop your CV here or ', note: 'PDF or DOCX · up to 10 MB · saved to your documents' });
        if (!docs.length) {
          pane.replaceChildren(upload);
          read = () => null;
        } else {
          const name = uid('doc');
          const preferred = docs.find((d) => d.id === picked) ?? docs.find((d) => d.kind === 'cv') ?? docs[0];
          const radios = docs.map((d) => {
            const r = el('input', { type: 'radio', name, value: d.id, checked: d.id === preferred.id });
            return el('label', { className: 'check ext-doc' }, r,
              el('span', { className: 'check-text' }, el('b', { textContent: d.filename }),
                el('small', { textContent: `${KIND_LABEL[d.kind] ?? 'Document'}${/linkedin/i.test(d.filename) ? ' · LinkedIn export' : ''}` })));
          });
          pane.replaceChildren(el('fieldset', { className: 'fld checks' }, el('legend', { textContent: 'Read from' }), el('div', { className: 'check-list' }, radios)), upload);
          read = () => ({ documentId: pane.querySelector('input[type=radio]:checked')?.value ?? preferred.id });
        }
      } else {
        const area = el('textarea', { className: 'input', rows: 8, placeholder: 'Paste your CV, LinkedIn “About” and experience sections, or a bio.' });
        const f = field('Text to read', area, { hint: 'Plain text is fine. Handoff only uses what you paste.' });
        pane.replaceChildren(f);
        read = () => {
          const v = area.value.trim();
          f.setError(v.length < 40 ? 'Paste a bit more: at least a few lines about your experience.' : null);
          if (v.length < 40) { area.focus(); return null; }
          return { text: v };
        };
      }
      go.disabled = mode === 'document' && !docs.length;
    };
    seg.append(...MODES.map(([key, label]) => {
      const b = el('button', { type: 'button', className: 'seg-btn', textContent: label });
      b.dataset.mode = key;
      b.setAttribute('role', 'radio');
      b.onclick = () => { mode = key; show(); };
      b.onkeydown = (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const i = (MODES.findIndex(([k]) => k === mode) + step + MODES.length) % MODES.length;
        mode = MODES[i][0];
        show();
        seg.children[i].focus();
      };
      return b;
    }));
    show();

    const model = config.settings?.stages?.draft;
    const failure = error && el('div', { className: 'ext-fail', role: 'alert' },
      el('b', { textContent: hint ? 'LinkedIn didn’t let Handoff in' : 'That didn’t work' }),
      el('p', { textContent: hint ?? error }),
      hint && error && el('p', { className: 'muted', textContent: error }));
    content.replaceChildren(...[failure, seg, pane].filter(Boolean));
    m.foot.replaceChildren(
      el('p', { className: 'hint', textContent: model ? `Uses your Draft answers model: ${stageSummary(model)}` : '' }),
      el('span', { className: 'push' }), cancel, go);
    m.form.onsubmit = (e) => {
      e.preventDefault();
      const body = read();
      if (body) run(body);
    };
    (failure ? seg.querySelector('[aria-checked=true]') : go.disabled ? seg.querySelector('[aria-checked=true]') : pane.querySelector('input:not([type=file]), textarea') ?? go)?.focus();
  };

  /* ---- step 2: running ---- */
  const run = async (body, upload = null) => {
    stop();
    const mine = attempt;
    const stale = () => mine !== attempt || !m.dialog.open;
    let what = upload ? upload.name : body.linkedinUrl ? 'your LinkedIn profile' : body.documentId ? (docs.find((d) => d.id === body.documentId)?.filename ?? 'your document') : 'the text you pasted';
    m.lead.hidden = true;
    const line = el('p', { className: 'ext-line', role: 'status' });
    const clock = el('span', { className: 'ext-clock', ariaHidden: 'true', textContent: '0 s' });
    const names = [...(upload ? ['Upload'] : []), 'Read', 'Review'];
    const steps = el('ol', { className: 'ext-steps' }, names.map((n) => el('li', { textContent: n })));
    const phase = (name, text) => {
      const now = names.indexOf(name);
      [...steps.children].forEach((li, i) => {
        li.dataset.state = i < now ? 'done' : i === now ? 'now' : '';
        if (i === now) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
      });
      m.heading.textContent = name === 'Upload' ? 'Uploading…' : 'Reading…';
      line.textContent = text;
      announce(text);
    };
    content.replaceChildren(el('div', { className: 'ext-run' }, steps,
      el('div', { className: 'ext-bar', ariaHidden: 'true' }, el('i')),
      el('div', { className: 'ext-status' }, line, clock),
      el('p', { className: 'hint', textContent: 'This usually takes under a minute. Nothing in your profile changes until you review it.' })));
    const cancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
    cancel.onclick = () => { stop(); choose(); };
    m.foot.replaceChildren(el('span', { className: 'push' }), cancel);
    m.form.onsubmit = (e) => e.preventDefault();
    cancel.focus();
    const began = Date.now();
    const timer = setInterval(() => {
      if (stale() || !clock.isConnected) { clearInterval(timer); return; }
      clock.textContent = `${Math.round((Date.now() - began) / 1000)} s`;
    }, 1000);

    if (upload) {
      phase('Upload', `Adding ${what} to your documents…`);
      try {
        const form = new FormData();
        form.append('kind', 'cv');
        form.append('file', upload, upload.name);
        const doc = await api('/api/profile/documents', { method: 'POST', form, timeout: 60000 });
        if (!doc?.id) throw new Error('the server did not return the document');
        // The file is saved even if the person has cancelled by now, so list it either way.
        docs = [doc, ...docs];
        picked = doc.id;
        onUploaded?.(doc);
        if (stale()) return;
        body = { documentId: doc.id };
        what = doc.filename ?? what;
      } catch (error) {
        if (!stale()) choose(`${upload.name} wasn’t added. ${problem(error, 'document uploads')}`);
        return;
      }
    }
    phase('Read', `Reading ${what}…`);

    let taskId;
    try {
      const started = await api('/api/profile/experiences/extract', { method: 'POST', body: { ...body, scope }, timeout: 20000 });
      taskId = started?.taskId;
      if (!taskId) throw new Error('the server did not start the task');
    } catch (error) {
      if (!stale()) choose(error.status === 404 ? OLD_SERVER : problem(error, 'profile reading'));
      return;
    }
    if (stale()) return;
    const asked = Date.now();
    const tick = async () => {
      if (stale()) return;
      try {
        const task = await api(`/api/profile/experiences/extract/${encodeURIComponent(taskId)}`, { timeout: 10000 });
        if (stale()) return;
        if (task?.state === 'done') {
          if (!full) review(task);
          else if (task.profile) reviewProfile(task);
          else choose(OLD_FULL);
          return;
        }
        if (task?.state === 'failed') {
          if (task.hint) mode = 'document';
          choose(task.error ?? 'Handoff couldn’t read that.', task.hint ?? null);
          return;
        }
        if (Date.now() - asked > 8000) line.textContent = `Still reading ${what}…`;
      } catch (error) {
        if (stale()) return;
        if (error.status === 404) { choose('The reading task was lost, probably because Handoff restarted. Try again.'); return; }
      }
      if (Date.now() - asked > GIVE_UP_MS) { choose('This is taking too long. Try again, or paste the text instead.'); return; }
      polling = setTimeout(tick, POLL_MS);
    };
    polling = setTimeout(tick, 600);
  };

  /* ---- step 3, whole profile ---- */
  const reviewProfile = (task) => {
    clearTimeout(polling);
    const found = task.profile ?? {};
    const groups = [];

    /** A titled list of checkboxes with its own "Select all". rows: [{ value, body }] */
    const group = (key, heading, rows, { note, chips } = {}) => {
      if (!rows.length) return;
      const all = el('input', { type: 'checkbox', checked: true });
      const tally = el('span', { className: 'n' });
      const items = rows.map((r) => ({ ...r, box: el('input', { type: 'checkbox', checked: true }) }));
      const sync = () => {
        const n = items.filter((i) => i.box.checked).length;
        all.checked = n === items.length;
        all.indeterminate = n > 0 && n < items.length;
        tally.textContent = `${n} of ${items.length}`;
        count();
      };
      for (const i of items) i.box.onchange = sync;
      all.onchange = () => { for (const i of items) i.box.checked = all.checked; sync(); };
      const list = el('ul', { className: chips ? 'ext-chips' : 'ext-list' },
        items.map((i) => el('li', {}, el('label', { className: chips ? 'skill-pick' : 'check ext-item' }, i.box, i.body))));
      const node = el('section', { className: 'ext-group', ariaLabel: heading },
        el('div', { className: 'ext-group-head' }, el('h3', {}, heading, tally),
          el('label', { className: 'check ext-all' }, all, el('span', {}, 'Select all', el('span', { className: 'sr-only', textContent: ` in ${heading}` })))),
        note && el('p', { className: 'ext-note', textContent: note }),
        list);
      groups.push({ key, node, items, sync, picks: () => items.filter((i) => i.box.checked).map((i) => i.value) });
    };
    const text = (heading, sub, body, tag) => el('span', { className: 'check-text' },
      el('b', {}, heading, tag && el('span', { className: 'chip', textContent: tag })),
      sub && el('small', { textContent: sub }),
      body && el('span', { className: 'ext-sum', textContent: body }));
    const change = (label, before, after) => el('span', { className: 'check-text ext-change' },
      el('span', { className: 'ext-field', textContent: label }),
      el('span', { className: 'ext-diff' },
        el('span', { className: before ? 'ext-old' : 'ext-old ext-blank', textContent: before || 'Empty' }),
        el('span', { className: 'ext-arrow', ariaHidden: 'true', textContent: '→' }),
        el('span', { className: 'sr-only', textContent: ' changes to ' }),
        el('b', { textContent: after }),
        before === after && el('span', { className: 'chip', textContent: 'No change' })));

    const filled = (v) => typeof v === 'string' && v.trim() !== '';
    group('contact', 'Contact', CONTACT.filter(([k]) => filled(found[k]))
      .map(([k, label]) => ({ value: [k, found[k]], body: change(label, have[k], found[k]) })));
    group('links', 'Links', Object.entries(found.links ?? {}).filter(([, v]) => filled(v))
      .map(([k, v]) => ({ value: [k, v], body: change(LINK_LABEL[k] ?? k, have.links?.[k], v) })));
    group('education', 'Education', (found.education ?? []).filter((x) => x?.school).map((x) => ({
      value: x,
      body: text(x.school, [[x.degree, x.field].filter(Boolean).join(', '), dateRange(x.start, x.end)].filter(Boolean).join(' · '), null,
        (have.education ?? []).some((h) => same(h.school, x.school) && same(h.degree, x.degree)) && 'Already in your profile'),
    })));
    group('experiences', 'Experience', (found.experiences ?? []).filter((x) => x && (x.title || x.org)).map((x) => ({
      value: x,
      body: text(x.title || 'Untitled role', [x.org, dateRange(x.start, x.end)].filter(Boolean).join(' · '), x.summary,
        (have.experiences ?? []).some((h) => same(h.title, x.title) && same(h.org, x.org)) && 'Already in your profile'),
    })));
    // The server replaces the whole skill list, so current skills are offered too: they stay unless unticked.
    const newSkills = (found.skills ?? []).filter(filled);
    if (newSkills.length) {
      const mine = have.skills ?? [];
      const union = [...mine, ...newSkills.filter((s) => !mine.some((h) => same(h, s)))]
        .filter((s, i, a) => a.findIndex((o) => same(o, s)) === i);
      group('skills', 'Skills', union.map((s) => {
        const isNew = !mine.some((h) => same(h, s));
        return { value: s, body: el('span', {}, s, isNew && mine.length > 0 && el('em', { textContent: 'New' })) };
      }), { chips: true, note: mine.length ? 'Your skill list becomes exactly what’s ticked here.' : null });
    }
    group('answers', 'Starter answers', (task.answers ?? []).filter((a) => a?.question && a.answer).map((a) => ({
      value: a, body: text(a.question, ANSWER_LABEL[a.category] ?? null, a.answer),
    })));

    const total = groups.reduce((n, g) => n + g.items.length, 0);
    m.heading.textContent = total ? 'Review what Handoff found' : 'Nothing found';
    m.lead.hidden = false;
    m.lead.textContent = total
      ? 'Untick anything that’s wrong. Only ticked items are saved, and you can edit them afterwards.'
      : 'Handoff couldn’t find anything about you in that. Try another source.';

    const failure = el('div', { className: 'ext-fail', role: 'alert', hidden: true });
    const add = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Add to profile' });
    const back = el('button', { type: 'button', className: 'btn', textContent: total ? 'Back' : 'Try another source' });
    back.onclick = () => choose();
    const chosen = el('p', { className: 'hint', role: 'status' });
    let saving = false;
    function count() {
      const n = groups.reduce((sum, g) => sum + g.picks().length, 0);
      chosen.textContent = `${n} of ${total} selected`;
      add.disabled = saving || !n;
    }
    for (const g of groups) g.sync();
    content.replaceChildren(failure, ...groups.map((g) => g.node));
    m.foot.replaceChildren(total ? chosen : '', el('span', { className: 'push' }), back, total ? add : '');
    m.form.onsubmit = async (e) => {
      e.preventDefault();
      if (saving) return;
      const picks = Object.fromEntries(groups.map((g) => [g.key, g.picks()]));
      if (!Object.values(picks).some((p) => p.length)) return;
      const profile = {};
      Object.assign(profile, Object.fromEntries(picks.contact ?? []));
      if (picks.links?.length) profile.links = Object.fromEntries(picks.links);
      for (const key of ['education', 'experiences', 'skills']) if (picks[key]?.length) profile[key] = picks[key];
      // Kept exactly as returned: it preserves the sample-profile submission guard.
      if ('is_sample' in found) profile.is_sample = found.is_sample;
      saving = true; add.textContent = 'Adding…'; add.disabled = true; back.disabled = true; failure.hidden = true;
      try {
        const saved = await api('/api/profile/apply-extraction', { method: 'POST', body: { profile, answers: picks.answers ?? [] }, timeout: 30000 });
        m.close();
        onApplied?.(saved, Object.values(picks).reduce((n, p) => n + p.length, 0));
      } catch (error) {
        saving = false; add.textContent = 'Add to profile'; back.disabled = false; count();
        failure.replaceChildren(el('b', { textContent: 'Nothing was added' }),
          el('p', { textContent: error.status === 404 ? 'This Handoff server can’t save reviewed profiles yet. Update Handoff and restart it.' : problem(error, 'saving your profile') }));
        failure.hidden = false;
        failure.scrollIntoView({ block: 'nearest' });
      }
    };
    announce(total ? `Found ${total} items to review.` : 'Nothing found.');
    (content.querySelector('input') ?? back).focus();
  };

  /* ---- step 3: review ---- */
  const review = (task) => {
    clearTimeout(polling);
    const experiences = (task.experiences ?? []).filter((x) => x && (x.title || x.org));
    const education = (task.education ?? []).filter((x) => x && x.school);
    const total = experiences.length + education.length;
    m.heading.textContent = total ? 'Review what Handoff found' : 'Nothing found';
    m.lead.hidden = false;
    m.lead.textContent = total
      ? 'Untick anything that’s wrong. You can edit entries after adding them, and nothing is saved until you press Save changes.'
      : 'Handoff couldn’t find any experience or education in that. Try another source.';

    const picks = [];
    const row = (kind, item, dup, title, sub, body) => {
      const box = el('input', { type: 'checkbox', checked: !dup });
      picks.push({ kind, item, box });
      box.onchange = count;
      return el('li', {}, el('label', { className: 'check ext-item' }, box,
        el('span', { className: 'check-text' },
          el('b', {}, title, dup && el('span', { className: 'chip', textContent: 'Already in your profile' })),
          sub && el('small', { textContent: sub }),
          body && el('span', { className: 'ext-sum', textContent: body }))));
    };
    const expRows = experiences.map((x) => row('experiences', x,
      have.experiences.some((h) => same(h.title, x.title) && same(h.org, x.org)),
      x.title || 'Untitled role', [x.org, dateRange(x.start, x.end)].filter(Boolean).join(' · '), x.summary));
    const eduRows = education.map((x) => row('education', x,
      have.education.some((h) => same(h.school, x.school) && same(h.degree, x.degree)),
      x.school, [[x.degree, x.field].filter(Boolean).join(', '), dateRange(x.start, x.end)].filter(Boolean).join(' · ')));
    const group = (title, rows) => rows.length && el('section', { className: 'ext-group' },
      el('h3', {}, title, el('span', { className: 'n', textContent: String(rows.length) })),
      el('ul', { className: 'ext-list' }, rows));

    const add = el('button', { type: 'submit', className: 'btn btn-primary' });
    const back = el('button', { type: 'button', className: 'btn', textContent: total ? 'Back' : 'Try another source' });
    back.onclick = () => choose();
    function count() {
      const n = picks.filter((p) => p.box.checked).length;
      add.textContent = n ? `Add ${n} selected` : 'Add selected';
      add.disabled = !n;
    }
    count();
    content.replaceChildren(...[group('Experience', expRows), group('Education', eduRows)].filter(Boolean));
    m.foot.replaceChildren(el('span', { className: 'push' }), back, total ? add : null);
    m.form.onsubmit = (e) => {
      e.preventDefault();
      const chosen = picks.filter((p) => p.box.checked);
      if (!chosen.length) return;
      const pick = (kind) => chosen.filter((p) => p.kind === kind).map((p) => p.item);
      onAdd({
        experiences: pick('experiences').map((x) => ({
          id: x.id || uid('exp'), title: x.title ?? '', org: x.org ?? '', start: x.start ?? '', end: x.end ?? null, summary: x.summary ?? '',
        })),
        education: pick('education').map((x) => ({
          school: x.school ?? '', degree: x.degree ?? '', field: x.field ?? '', start: x.start ?? '', end: x.end ?? null,
        })),
      });
      m.close();
    };
    announce(total ? `Found ${experiences.length} experience and ${education.length} education entries.` : 'Nothing found.');
    (content.querySelector('input') ?? back).focus();
  };

  m.open();
  choose();
  if (file) run(null, file);
}
