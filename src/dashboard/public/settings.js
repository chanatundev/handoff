// Settings: which model does each stage, how many runs at once, spend cap, schedule.
import {
  el, icon, ICONS, STAGES, announce, cloneJson, field, pageState, problem, saveBar, switchButton,
} from './ui.js';
import {
  config, loadConfig, loadSchedule, saveSettings, stageHead, stageRow, humanRow, unavailableNote,
  stagesCopy, sourceChecks,
} from './config.js';

const INTERVALS = [
  [15, 'Every 15 minutes'], [30, 'Every 30 minutes'], [60, 'Every hour'], [120, 'Every 2 hours'],
  [240, 'Every 4 hours'], [720, 'Every 12 hours'], [1440, 'Every day'],
];

let draft = null; // edited copy of config.settings
let onSaved = () => {};

const dirty = () => draft && JSON.stringify(draft) !== JSON.stringify(normalize(config.settings));

function normalize(settings) {
  const copy = cloneJson(settings);
  copy.stages = stagesCopy(copy.stages);
  copy.schedule = { enabled: false, intervalMinutes: 60, sources: [], ...copy.schedule };
  return copy;
}

/** Settings changed elsewhere (the autonomous-mode switch): drop a draft that had no edits. */
export function settingsReplaced(previous) {
  if (draft && previous && JSON.stringify(draft) === JSON.stringify(normalize(previous))) draft = null;
}

/** Render the Settings page into `root`. Safe to call on every visit; it keeps unsaved edits. */
export async function showSettings(root, { saved } = {}) {
  onSaved = saved ?? onSaved;
  if (!config.settings) root.replaceChildren(pageState('Loading settings…'));
  await loadConfig(!config.settings);
  if (!config.settings) {
    const error = config.errors.settings;
    root.replaceChildren(pageState(problem(error, 'settings'), error?.status === 404 ? null : () => showSettings(root)));
    return;
  }
  draft ??= normalize(config.settings);
  build(root);
}

function build(root) {
  const bar = saveBar(() => { draft = normalize(config.settings); build(root); announce('Changes discarded'); });
  const sync = () => bar.set(dirty() ? 'dirty' : 'clean');
  const form = el('form', { className: 'page', noValidate: true });

  // The rule, first: no stage, setting or schedule can submit.
  form.append(el('p', { className: 'rule-note' }, icon(ICONS.lock),
    el('span', {}, el('b', { textContent: 'There is no submit step. ' }),
      'Handoff never submits, pays, signs or consents. You do that yourself, from the Handoff Card.')));

  // Models
  const models = el('section', { className: 'panel', ariaLabelledby: 'set-models' },
    el('div', { className: 'panel-head' },
      el('h2', { id: 'set-models', textContent: 'Models' }),
      el('p', { textContent: 'The model each stage uses. New runs start with these; you can change them for a single run when you start it.' })),
    config.errors.catalog && el('p', { className: 'field-err', textContent: problem(config.errors.catalog, 'the model list') }),
    el('div', { className: 'stage-list' },
      stageHead(),
      STAGES.map((stage) => stageRow(stage, draft.stages[stage], sync, { prefix: 'set' })),
      humanRow()),
    unavailableNote());

  // Runs
  const concurrency = el('div', { className: 'seg', role: 'radiogroup', ariaLabel: 'Runs at once' },
    [1, 2, 3, 4].map((n) => {
      const button = el('button', { type: 'button', className: 'seg-btn', textContent: String(n) });
      button.setAttribute('role', 'radio');
      const mark = () => {
        for (const b of concurrency.children) {
          const on = Number(b.textContent) === draft.maxConcurrentRuns;
          b.setAttribute('aria-checked', String(on));
          b.tabIndex = on ? 0 : -1;
        }
      };
      button.onclick = () => { draft.maxConcurrentRuns = n; mark(); sync(); };
      button.onkeydown = (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        draft.maxConcurrentRuns = Math.min(4, Math.max(1, draft.maxConcurrentRuns + step));
        mark(); sync();
        concurrency.children[draft.maxConcurrentRuns - 1].focus();
      };
      queueMicrotask(mark);
      return button;
    }));
  const concurrencyField = el('div', { className: 'fld' },
    el('span', { className: 'fld-label', id: 'set-conc-label', textContent: 'Runs at once' }), concurrency,
    el('p', { className: 'hint', textContent: 'More runs wait in the queue until a slot is free.' }));
  concurrency.setAttribute('aria-labelledby', 'set-conc-label');

  const cap = el('input', { className: 'input', type: 'number', min: '0.01', step: '0.05', inputMode: 'decimal', value: Number(draft.spendCapUsd).toFixed(2) });
  const capField = field('Spend cap per run', el('div', { className: 'affix' }, el('span', { textContent: '$', ariaHidden: 'true' }), cap),
    { hint: 'The most one run may spend on model calls.', target: cap, id: 'set-cap' });
  cap.oninput = () => {
    const value = Number(cap.value);
    capField.setError(cap.value === '' || !(value > 0) ? 'Enter an amount above $0.' : null);
    if (value > 0) draft.spendCapUsd = Math.round(value * 100) / 100;
    sync();
  };
  const runs = el('section', { className: 'panel', ariaLabelledby: 'set-runs' },
    el('div', { className: 'panel-head' }, el('h2', { id: 'set-runs', textContent: 'Runs' })),
    el('div', { className: 'form-grid' }, concurrencyField, capField));

  // Autonomous mode
  const schedule = draft.schedule;
  const details = el('div', { className: 'form-grid', hidden: !schedule.enabled });
  const toggle = switchButton('Run on a schedule', schedule.enabled, (on) => {
    schedule.enabled = on;
    toggle.setAttribute('aria-checked', String(on));
    details.hidden = !on;
    sync();
  });
  const interval = el('select', { className: 'input' });
  const presets = INTERVALS.some(([m]) => m === schedule.intervalMinutes) ? INTERVALS
    : [...INTERVALS, [schedule.intervalMinutes, `Every ${schedule.intervalMinutes} minutes`]].sort((a, b) => a[0] - b[0]);
  interval.append(...presets.map(([m, label]) => new Option(label, String(m))));
  interval.value = String(schedule.intervalMinutes);
  interval.onchange = () => { schedule.intervalMinutes = Number(interval.value); sync(); };

  const sourceField = sourcesField(schedule, sync);
  details.append(field('How often', interval), sourceField);
  const auto = el('section', { className: 'panel', ariaLabelledby: 'set-auto' },
    el('div', { className: 'panel-head row' },
      el('div', {},
        el('h2', { id: 'set-auto', textContent: 'Autonomous mode' }),
        el('p', { textContent: 'Handoff looks for opportunities and prepares applications on its own. Every run still stops before submit and waits for you.' })),
      toggle),
    details);

  form.append(models, runs, auto, bar.bar);
  bar.set(dirty() ? 'dirty' : 'clean');

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (form.querySelector('[aria-invalid=true]')) {
      bar.set('error', 'Fix the highlighted fields first.');
      form.querySelector('[aria-invalid=true]').focus();
      return;
    }
    if (schedule.enabled && sourceField.dataset.none === 'true') {
      bar.set('error', 'Pick at least one source for the schedule.');
      return;
    }
    bar.set('saving');
    try {
      await saveSettings(draft);
      draft = normalize(config.settings);
      bar.set('saved');
      announce('Settings saved');
      await loadSchedule();
      onSaved();
      setTimeout(() => { if (!dirty()) bar.set('clean'); }, 1800);
    } catch (error) {
      bar.set('error', problem(error, 'settings'));
    }
  };
  root.replaceChildren(form);
}

/** Source checkboxes. All ticked is stored as [] ("all", including sources added later). */
function sourcesField(schedule, sync) {
  const node = el('fieldset', { className: 'fld wide checks' }, el('legend', { textContent: 'Sources' }));
  if (!config.sources) {
    node.append(el('p', { className: 'hint', textContent: problem(config.errors.sources, 'the source list') }));
    return node;
  }
  const { list, boxes } = sourceChecks(config.sources, schedule.sources, () => {
    const picked = boxes.filter((b) => b.checked).map((b) => b.value);
    schedule.sources = picked.length === boxes.length ? [] : picked;
    node.dataset.none = String(!picked.length);
    sync();
  });
  node.append(list, el('p', { className: 'hint', textContent: 'All ticked also includes sources you add later.' }));
  return node;
}
