// Fill with AI: read experience and education from LinkedIn, a document or pasted text,
// then let the person pick what to add. Nothing is added without review.
import { api, el, icon, ICONS, announce, field, modal, problem, uid } from './ui.js';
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

export function openExtract({ documents, linkedin, have, onAdd }) {
  const docs = documents.filter(readable);
  const m = modal({
    title: 'Fill with AI',
    lead: 'Handoff reads your CV, LinkedIn profile or pasted text and suggests experience and education. Nothing is added until you review it.',
    wide: true,
  });
  let mode = docs.length ? 'document' : 'linkedin';
  let polling = null;
  const stop = () => { clearTimeout(polling); polling = null; };
  m.dialog.addEventListener('close', stop);

  const content = el('div', { className: 'ext' });
  m.body.append(content);

  /* ---- step 1: choose ---- */
  const choose = (error = null, hint = null) => {
    stop();
    m.heading.textContent = 'Fill with AI';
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
        if (!docs.length) {
          pane.replaceChildren(el('p', { className: 'ext-empty', textContent: 'No PDF or DOCX documents yet. Add your CV or a LinkedIn “Save to PDF” export under Documents, then come back.' }));
          read = () => null;
        } else {
          const name = uid('doc');
          const preferred = docs.find((d) => d.kind === 'cv') ?? docs[0];
          const radios = docs.map((d) => {
            const r = el('input', { type: 'radio', name, value: d.id, checked: d.id === preferred.id });
            return el('label', { className: 'check ext-doc' }, r,
              el('span', { className: 'check-text' }, el('b', { textContent: d.filename }),
                el('small', { textContent: `${KIND_LABEL[d.kind] ?? 'Document'}${/linkedin/i.test(d.filename) ? ' · LinkedIn export' : ''}` })));
          });
          pane.replaceChildren(el('fieldset', { className: 'fld checks' }, el('legend', { textContent: 'Read from' }), el('div', { className: 'check-list' }, radios)));
          read = () => ({ documentId: pane.querySelector('input:checked')?.value ?? preferred.id });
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
    (failure ? seg.querySelector('[aria-checked=true]') : go.disabled ? seg.querySelector('[aria-checked=true]') : pane.querySelector('input, textarea') ?? go)?.focus();
  };

  /* ---- step 2: running ---- */
  const run = async (body) => {
    const what = body.linkedinUrl ? 'your LinkedIn profile' : body.documentId ? (docs.find((d) => d.id === body.documentId)?.filename ?? 'your document') : 'the text you pasted';
    m.lead.hidden = true;
    m.heading.textContent = 'Reading…';
    const line = el('p', { className: 'ext-line', role: 'status', textContent: `Reading ${what}…` });
    content.replaceChildren(el('div', { className: 'ext-run' },
      el('div', { className: 'ext-bar', ariaHidden: 'true' }, el('i')),
      line,
      el('p', { className: 'hint', textContent: 'This usually takes under a minute. You can keep this open or cancel; nothing is added yet.' })));
    const cancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
    cancel.onclick = () => { stop(); choose(); };
    m.foot.replaceChildren(el('span', { className: 'push' }), cancel);
    m.form.onsubmit = (e) => e.preventDefault();
    cancel.focus();
    announce(`Reading ${what}.`);

    let taskId;
    try {
      const started = await api('/api/profile/experiences/extract', { method: 'POST', body, timeout: 20000 });
      taskId = started?.taskId;
      if (!taskId) throw new Error('the server did not start the task');
    } catch (error) {
      choose(error.status === 404 ? 'This Handoff server can’t read profiles yet. Update Handoff and restart it.' : problem(error, 'profile reading'));
      return;
    }
    const began = Date.now();
    const tick = async () => {
      if (!m.dialog.open) return;
      try {
        const task = await api(`/api/profile/experiences/extract/${encodeURIComponent(taskId)}`, { timeout: 10000 });
        if (!m.dialog.open || polling === null) return;
        if (task?.state === 'done') { review(task); return; }
        if (task?.state === 'failed') {
          if (task.hint) mode = 'document';
          choose(task.error ?? 'Handoff couldn’t read that.', task.hint ?? null);
          return;
        }
        const secs = Math.round((Date.now() - began) / 1000);
        if (secs > 8) line.textContent = `Still reading ${what}… ${secs} s`;
      } catch (error) {
        if (error.status === 404) { choose('The reading task was lost, probably because Handoff restarted. Try again.'); return; }
      }
      if (Date.now() - began > GIVE_UP_MS) { choose('This is taking too long. Try again, or paste the text instead.'); return; }
      polling = setTimeout(tick, POLL_MS);
    };
    polling = setTimeout(tick, 600);
  };

  /* ---- step 3: review ---- */
  const review = (task) => {
    stop();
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
      x.title || 'Untitled role', [x.org, `${monthLabel(x.start, '')}${x.start ? ' – ' : ''}${monthLabel(x.end)}`].filter(Boolean).join(' · '), x.summary));
    const eduRows = education.map((x) => row('education', x,
      have.education.some((h) => same(h.school, x.school) && same(h.degree, x.degree)),
      x.school, [[x.degree, x.field].filter(Boolean).join(', '), x.start || x.end ? `${monthLabel(x.start, '')}${x.start ? ' – ' : ''}${monthLabel(x.end)}` : ''].filter(Boolean).join(' · ')));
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
}
