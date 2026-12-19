// Shared DOM and API helpers. Everything from the API is untrusted data:
// render it with textContent only, never as HTML.

export const $ = (id) => document.getElementById(id);

// IDREF ARIA attributes have no string property to assign; set them as attributes.
const ARIA_ATTRS = { ariaLabelledby: 'aria-labelledby', ariaDescribedby: 'aria-describedby', ariaControls: 'aria-controls' };

export function el(tag, props = {}, ...children) {
  const { ariaLabelledby, ariaDescribedby, ariaControls, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  for (const [key, value] of Object.entries({ ariaLabelledby, ariaDescribedby, ariaControls })) if (value) node.setAttribute(ARIA_ATTRS[key], value);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Rebuild a node only when its content changes, so scroll, <details> and focus survive. */
export function fill(view, key, build) {
  const next = JSON.stringify(key);
  if (view.dataset.key === next) return false;
  view.dataset.key = next;
  view.replaceChildren(...(build() ?? []).filter(Boolean));
  return true;
}

const SVG = 'http://www.w3.org/2000/svg';
/** A 16px stroke icon from [tag, attrs] pairs. */
export function icon(shapes, size = 16) {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' })) svg.setAttribute(k, String(v));
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}
export const ICONS = {
  lock: [['rect', { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }], ['path', { d: 'M5.5 7V5a2.5 2.5 0 015 0v2' }]],
  upload: [['path', { d: 'M8 10.5V2.5M4.5 6L8 2.5 11.5 6M2.5 10v3.5h11V10' }]],
  file: [['path', { d: 'M4 1.5h5l3.5 3.5v9.5h-8.5z' }], ['path', { d: 'M9 1.5V5h3.5' }]],
  search: [['circle', { cx: 7, cy: 7, r: 4.25 }], ['path', { d: 'M10.25 10.25l3.25 3.25' }]],
  sparkle: [['path', { d: 'M7 1.75c.45 3.2 1.8 4.55 5 5-3.2.45-4.55 1.8-5 5-.45-3.2-1.8-4.55-5-5 3.2-.45 4.55-1.8 5-5z' }], ['path', { d: 'M12.5 10.5v3.5M10.75 12.25h3.5' }]],
  check: [['path', { d: 'M3 8.5l3.25 3.25L13 5' }]],
  back: [['path', { d: 'M10 3L5 8l5 5' }]],
  plus: [['path', { d: 'M8 3v10M3 8h10' }]],
  external: [['path', { d: 'M9 2.5h4.5V7M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4' }]],
};

/* ---------- API ---------- */

export const token = () => document.querySelector('meta[name="handoff-token"]')?.content ?? '';

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * JSON fetch. Mutating requests carry the dashboard token. Non-2xx throws an ApiError
 * with the server's { error } message; a 404 means this server predates the endpoint.
 */
export async function api(path, { method = 'GET', body, form, timeout = 8000 } = {}) {
  const headers = { accept: 'application/json' };
  if (method !== 'GET') headers['x-handoff-token'] = token();
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, { method, headers, body: payload, signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    throw new ApiError(0, error.name === 'TimeoutError' ? 'the server did not answer in time' : 'the server is not responding');
  }
  if (response.status === 204) return null;
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`;
    throw new ApiError(response.status, message, data?.details);
  }
  return data;
}

/** One sentence for a failed request, in the dashboard's voice. */
export function problem(error, what) {
  if (error?.status === 404) return `This Handoff server doesn’t support ${what} yet. Update Handoff and restart it.`;
  if (error?.status === 403) return `The server refused the request. Reload the page and try again.`;
  if (error?.status === 400) return `The server rejected that: ${error.message}.`;
  return `Could not reach ${what} (${error?.message ?? 'unknown error'}).`;
}

/* ---------- screen-reader announcements ---------- */

let announceTimer = null;
export function announce(text) {
  const live = $('live');
  if (!live) return;
  clearTimeout(announceTimer);
  live.textContent = '';
  // A fresh node change makes screen readers repeat identical text.
  announceTimer = setTimeout(() => { live.textContent = text; }, 60);
}

/* ---------- labels ---------- */

export const STAGES = ['find', 'eligibility', 'draft', 'fill'];
export const STAGE_LABEL = {
  find: 'Find opportunities', eligibility: 'Check eligibility', draft: 'Draft answers', fill: 'Fill the form',
};
export const STAGE_SHORT = { find: 'Find', eligibility: 'Eligibility', draft: 'Draft', fill: 'Fill' };
export const BACKEND_LABEL = {
  smoke: 'Smoke (offline)', 'codex-cli': 'Codex CLI', 'claude-cli': 'Claude CLI', anthropic: 'Anthropic API',
};
export const backendLabel = (id) => BACKEND_LABEL[id] ?? id;

export function sentence(text) {
  const s = String(text ?? '').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export function bytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function uid(prefix) {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${random}`;
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/* ---------- save bar (Settings, Profile) ---------- */

/** A sticky bar that appears while a form has unsaved changes. */
export function saveBar(onDiscard, onSave) {
  const message = el('p', { className: 'savebar-msg', role: 'status' });
  const discard = el('button', { type: 'button', className: 'btn', textContent: 'Discard' });
  const save = el('button', { type: onSave ? 'button' : 'submit', className: 'btn btn-primary', textContent: 'Save changes' });
  discard.onclick = onDiscard;
  if (onSave) save.onclick = onSave;
  const bar = el('div', { className: 'savebar' }, message, el('span', { className: 'push' }), discard, save);
  return {
    bar,
    /** mode: 'clean' | 'dirty' | 'saving' | 'saved' | 'error' */
    set(mode, text = '') {
      bar.dataset.mode = mode;
      bar.hidden = mode === 'clean';
      save.disabled = mode === 'saving';
      discard.disabled = mode === 'saving';
      save.textContent = mode === 'saving' ? 'Saving…' : 'Save changes';
      discard.hidden = mode === 'saved';
      save.hidden = mode === 'saved';
      message.textContent = text || { dirty: 'Unsaved changes', saving: 'Saving…', saved: 'Saved' }[mode] || '';
    },
  };
}

/** A labelled form field. `control` gets the id; hint and error are wired via aria-describedby. */
export function field(labelText, control, { hint, wide, id, target = control } = {}) {
  target.id ||= id ?? uid('f');
  const hintNode = hint ? el('p', { className: 'hint', id: `${target.id}-hint`, textContent: hint }) : null;
  const error = el('p', { className: 'field-err', id: `${target.id}-err`, hidden: true });
  target.setAttribute('aria-describedby', [hintNode?.id, error.id].filter(Boolean).join(' '));
  const node = el('div', { className: `fld${wide ? ' wide' : ''}` },
    el('label', { htmlFor: target.id, textContent: labelText }), control, hintNode, error);
  node.setError = (text) => {
    error.textContent = text ?? '';
    error.hidden = !text;
    if (text) target.setAttribute('aria-invalid', 'true'); else target.removeAttribute('aria-invalid');
  };
  return node;
}

/** Page-level loading / unavailable / error state with an optional retry. */
export function pageState(text, retry) {
  return el('div', { className: 'box box-pad page-state' },
    el('p', { textContent: text }),
    retry && Object.assign(el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Try again' }), { onclick: retry }));
}

/** A role=switch button. */
export function switchButton(label, checked, onToggle) {
  const button = el('button', { type: 'button', className: 'switch', ariaLabel: label },
    el('span', { className: 'switch-knob', ariaHidden: 'true' }));
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(Boolean(checked)));
  button.onclick = () => onToggle(button.getAttribute('aria-checked') !== 'true');
  return button;
}

/* ---------- dialogs ---------- */

/** A modal <dialog> with a head, scrolling body and foot. Removed from the page when it closes. */
export function modal({ title, lead, wide, className = '' }) {
  const titleId = uid('dlg');
  const dialog = el('dialog', { className: `dialog${wide ? ' dialog-wide' : ''} ${className}`.trim() });
  dialog.setAttribute('aria-labelledby', titleId);
  const form = el('form', { method: 'dialog' });
  const heading = el('h2', { id: titleId, textContent: title });
  const leadNode = el('p', { textContent: lead ?? '', hidden: !lead });
  const body = el('div', { className: 'dlg-body' }, el('div', { className: 'dlg-head' }, heading, leadNode));
  const foot = el('div', { className: 'dlg-foot' });
  form.append(body, foot);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  return {
    dialog, form, body, foot, heading, lead: leadNode,
    open() { document.body.append(dialog); dialog.showModal(); return this; },
    close(value = '') { dialog.close(value); },
  };
}

/** Ask once before something destructive. Resolves true when confirmed. */
export function confirmDialog({ title, body, confirm = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const m = modal({ title, lead: body, className: 'dialog-sm' });
    const cancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
    const ok = el('button', { type: 'submit', value: 'ok', className: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, textContent: confirm });
    cancel.onclick = () => m.close('cancel');
    m.foot.append(el('span', { className: 'push' }), cancel, ok);
    m.dialog.addEventListener('close', () => resolve(m.dialog.returnValue === 'ok'));
    m.open();
    cancel.focus();
  });
}

/* ---------- long pages: sections with an in-page nav ---------- */

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Lays sections out in one wide column with a sticky "On this page" nav on the right.
 * sections: [{ id, label, node }] where node contains an element with that id (its heading).
 */
export function tocLayout(sections, { label, before = [], after = [], aside = null }) {
  const links = sections.map(({ id, label: text }) => {
    const a = el('a', { href: `#${id}`, textContent: text });
    a.onclick = (e) => {
      e.preventDefault();
      const target = document.getElementById(id);
      if (!target) return;
      const section = target.closest('section, details') ?? target;
      if (section.tagName === 'DETAILS') section.open = true;
      section.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      mark(id);
    };
    return a;
  });
  const mark = (id) => links.forEach((a) => (a.getAttribute('href') === `#${id}` ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current')));
  const nav = el('nav', { className: 'toc', ariaLabel: label },
    el('p', { className: 'toc-title', textContent: 'On this page' }),
    el('ul', {}, links.map((a) => el('li', {}, a))),
    aside);
  const main = el('div', { className: 'toc-main' }, before, sections.map((s) => s.node), after);
  const layout = el('div', { className: 'with-toc' }, main, nav);
  mark(sections[0]?.id);
  // Highlight the section nearest the top of the scroller.
  const scroller = document.getElementById('content');
  if (scroller && 'IntersectionObserver' in window) {
    const visible = new Map();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) visible.set(entry.target.dataset.toc, entry.isIntersecting ? entry.boundingClientRect.top : null);
      const top = [...visible].filter(([, y]) => y !== null).sort((a, b) => a[1] - b[1])[0];
      if (top) mark(top[0]);
    }, { root: scroller, rootMargin: '0px 0px -65% 0px' });
    queueMicrotask(() => sections.forEach(({ id, node }) => { node.dataset.toc = id; observer.observe(node); }));
    layout.disconnect = () => observer.disconnect();
  }
  return layout;
}

export function ago(timestamp) {
  if (!timestamp) return '';
  const s = Math.max(0, (Date.now() - Date.parse(timestamp)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(timestamp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
