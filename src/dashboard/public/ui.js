// Shared DOM and API helpers. Everything from the API is untrusted data:
// render it with textContent only, never as HTML.

export const $ = (id) => document.getElementById(id);

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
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
export function saveBar(onDiscard) {
  const message = el('p', { className: 'savebar-msg', role: 'status' });
  const discard = el('button', { type: 'button', className: 'btn', textContent: 'Discard' });
  const save = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Save changes' });
  discard.onclick = onDiscard;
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
