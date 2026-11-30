// Models, settings, sources and schedule: loaded once, shared by the
// New run dialog, the Settings page and the autonomous-mode strip.
import {
  api, el, icon, ICONS, problem, STAGES, STAGE_LABEL, backendLabel, sentence, cloneJson,
} from './ui.js';

export const config = {
  catalog: null, // GET /api/models
  settings: null, // GET /api/settings
  sources: null, // GET /api/sources
  schedule: null, // GET /api/schedule
  errors: {}, // per endpoint: { status, message }
};

let pending = null;
export function loadConfig(force = false) {
  if (pending && !force) return pending;
  pending = (async () => {
    const [models, settings, sources] = await Promise.allSettled([
      api('/api/models'), api('/api/settings'), api('/api/sources'),
    ]);
    const take = (key, result, valid) => {
      if (result.status === 'fulfilled' && valid(result.value)) {
        config[key] = result.value;
        delete config.errors[key];
      } else {
        config.errors[key] = result.status === 'rejected' ? result.reason : { status: 0, message: 'unexpected response' };
      }
    };
    take('catalog', models, (v) => Array.isArray(v?.backends));
    take('settings', settings, (v) => v && typeof v.stages === 'object');
    take('sources', sources, Array.isArray);
    return config;
  })();
  pending.catch(() => { pending = null; });
  return pending;
}

export async function loadSchedule() {
  try {
    config.schedule = await api('/api/schedule');
    delete config.errors.schedule;
  } catch (error) {
    config.errors.schedule = error;
  }
  return config.schedule;
}

export async function saveSettings(next) {
  const saved = await api('/api/settings', { method: 'PUT', body: next });
  config.settings = saved;
  return saved;
}

export const configProblem = (key, what) => (config.errors[key] ? problem(config.errors[key], what) : null);

/* ---------- labels ---------- */

const backendOf = (id) => config.catalog?.backends.find((b) => b.id === id) ?? null;

export function modelName(backend, model) {
  if (!model) return 'default model';
  return backendOf(backend)?.models.find((m) => m.id === model)?.label ?? model;
}

/** "Codex CLI · GPT Luna · medium" */
export function stageSummary(value) {
  if (!value) return 'Not set';
  return [backendLabel(value.backend), modelName(value.backend, value.model), value.effort && `${value.effort} effort`].filter(Boolean).join(' · ');
}

export function sourceName(id) {
  return config.sources?.find((s) => s.id === id)?.name ?? id;
}

/** Why a stage's backend can't run right now, or null. */
export function unavailableReason(backend) {
  const entry = backendOf(backend);
  if (!config.catalog) return null;
  if (!entry) return 'This backend is not installed on this computer.';
  return entry.available ? null : sentence(entry.reason ?? 'Not available on this computer.');
}

/* ---------- per-stage model editor ---------- */

/** Column heads for a list of stageRow()s; hidden from assistive tech, each select has its own label. */
export function stageHead() {
  return el('div', { className: 'stage-row stage-head', ariaHidden: 'true' },
    el('span', { textContent: 'Stage' }), el('span', { textContent: 'Backend' }),
    el('span', { textContent: 'Model' }), el('span', { textContent: 'Effort' }));
}

/**
 * One stage: backend, model, effort. Unavailable backends stay visible but disabled,
 * with the reason shown once below the list (see unavailableNote).
 * `value` is mutated in place; onChange runs after every edit.
 */
export function stageRow(stage, value, onChange, { prefix = 'stage' } = {}) {
  const backends = config.catalog?.backends ?? [];
  const label = STAGE_LABEL[stage];
  const backend = el('select', { className: 'input', ariaLabel: `${label}: backend`, id: `${prefix}-${stage}-backend` });
  const model = el('select', { className: 'input', ariaLabel: `${label}: model`, id: `${prefix}-${stage}-model` });
  const effort = el('select', { className: 'input', ariaLabel: `${label}: effort`, id: `${prefix}-${stage}-effort` });
  const warn = el('p', { className: 'stage-warn', id: `${prefix}-${stage}-warn` });
  backend.setAttribute('aria-describedby', warn.id);

  const options = () => {
    const known = backends.map((b) => b.id);
    const list = known.includes(value.backend) ? backends : [...backends, { id: value.backend, available: !config.catalog, models: [], efforts: [] }];
    backend.replaceChildren(...list.map((b) => {
      const option = new Option(b.available ? backendLabel(b.id) : `${backendLabel(b.id)} (unavailable)`, b.id);
      option.disabled = !b.available && b.id !== value.backend;
      return option;
    }));
    backend.value = value.backend;
    const entry = list.find((b) => b.id === value.backend);
    const models = entry?.models ?? [];
    model.replaceChildren(new Option('Default model', ''), ...models.map((m) => new Option(m.label, m.id)));
    if (value.model && !models.some((m) => m.id === value.model)) model.append(new Option(value.model, value.model));
    model.value = value.model ?? '';
    model.disabled = !models.length && !value.model;
    const efforts = entry?.efforts ?? [];
    effort.replaceChildren(new Option(efforts.length ? 'Default effort' : 'No effort setting', ''),
      ...efforts.map((e) => new Option(`${sentence(e)} effort`, e)));
    effort.value = efforts.includes(value.effort) ? value.effort : '';
    effort.disabled = !efforts.length;
    const reason = unavailableReason(value.backend);
    warn.textContent = reason ? `${backendLabel(value.backend)} is unavailable: ${reason}` : '';
    warn.hidden = !reason;
  };

  backend.onchange = () => {
    value.backend = backend.value;
    value.model = null;
    const efforts = backends.find((b) => b.id === value.backend)?.efforts ?? [];
    if (!efforts.includes(value.effort)) value.effort = null;
    options();
    onChange();
  };
  model.onchange = () => { value.model = model.value || null; onChange(); };
  effort.onchange = () => { value.effort = effort.value || null; onChange(); };
  options();

  return el('div', { className: 'stage-row' },
    el('span', { className: 'stage-name', textContent: label }),
    backend, model, effort, warn);
}

/** The fixed last row: the human step no setting can hand to the agent. */
export function humanRow() {
  return el('div', { className: 'stage-row stage-human' },
    el('span', { className: 'stage-name', textContent: 'Submit, pay, sign, consent' }),
    el('span', { className: 'stage-you' }, icon(ICONS.lock),
      el('span', {}, el('b', { textContent: 'You' }), ', from the Handoff Card. Handoff never does this step.')));
}

/** Unavailable backends and why, under a model list. */
export function unavailableNote() {
  const off = (config.catalog?.backends ?? []).filter((b) => !b.available);
  if (!off.length) return null;
  return el('ul', { className: 'unavail' }, off.map((b) => el('li', {},
    el('b', { textContent: backendLabel(b.id) }), ` is unavailable: ${b.reason ?? 'not set up on this computer'}.`)));
}

export function stagesCopy(stages) {
  const copy = {};
  for (const stage of STAGES) copy[stage] = cloneJson(stages?.[stage] ?? { backend: 'smoke', model: null, effort: null });
  return copy;
}

/** Checkboxes for sources; `picked` [] means all. Returns the list node and the inputs. */
export function sourceChecks(sources, picked, onChange) {
  const boxes = [];
  const list = el('div', { className: 'check-list' }, sources.map((source) => {
    const box = el('input', { type: 'checkbox', value: source.id, checked: !picked.length || picked.includes(source.id) });
    box.onchange = onChange;
    boxes.push(box);
    return el('label', { className: 'check' }, box,
      el('span', {}, el('b', { textContent: source.name }), el('small', { textContent: source.url })));
  }));
  return { list, boxes };
}
