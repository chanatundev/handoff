// Settings: which model does each stage, how many runs at once, spend cap, schedule.
import {
  el, icon, ICONS, STAGES, announce, cloneJson, field, pageState, problem, saveBar, switchButton, tocLayout,
} from './ui.js';
import {
  config, loadConfig, loadSchedule, saveSettings, stageHead, stageRow, humanRow, unavailableNote,
  stagesCopy, sourceChecks, enabledSources,
} from './config.js';
import { sourcesPanel } from './sources.js';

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
  // v4: a server that predates autoSubmit gets no key (it would be stripped anyway).
  if ('autoSubmit' in copy) copy.autoSubmit = copy.autoSubmit !== false;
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
  root.querySelector('.with-toc')?.disconnect?.();
  const bar = saveBar(() => { draft = normalize(config.settings); build(root); announce('Changes discarded'); }, () => save());
  const sync = () => bar.set(dirty() ? 'dirty' : 'clean');
  const page = el('div', { className: 'page-wide' });

  // The rule, first: what Handoff may do on its own, and what it never does.
  const submitPanel = autoSubmitPanel(sync);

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

  let sourceField = sourcesField(schedule, sync);
  details.append(field('How often', interval), sourceField);
  const auto = el('section', { className: 'panel', ariaLabelledby: 'set-auto' },
    el('div', { className: 'panel-head row' },
      el('div', {},
        el('h2', { id: 'set-auto', textContent: 'Schedule' }),
        el('p', { textContent: 'Autonomous mode: Handoff looks for new postings on a timer and applies on its own, following the Autonomous submit switch above.' })),
      toggle),
    details);

  // Sources save on their own; the schedule's source list follows them.
  const sources = sourcesPanel({
    onChange: () => {
      const next = sourcesField(schedule, sync);
      sourceField.replaceWith(next);
      sourceField = next;
      onSaved();
    },
  });

  page.append(tocLayout([
    { id: 'set-submit', label: 'Autonomous submit', node: submitPanel },
    { id: 'set-sources', label: 'Sources', node: sources },
    { id: 'set-models', label: 'Models', node: models },
    { id: 'set-runs', label: 'Runs', node: runs },
    { id: 'set-auto', label: 'Schedule', node: auto },
  ], { label: 'Settings sections', after: [bar.bar] }));
  bar.set(dirty() ? 'dirty' : 'clean');

  const save = async () => {
    const drafted = [submitPanel, models, runs, auto];
    const invalid = drafted.map((n) => n.querySelector('[aria-invalid=true]')).find(Boolean);
    if (invalid) {
      bar.set('error', 'Fix the highlighted fields first.');
      invalid.focus();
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
  for (const node of [models, runs, auto]) {
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); save(); }
    });
  }
  root.replaceChildren(page);
}

/** Autonomous submit (v4). On a server without it, say what that server does instead. */
function autoSubmitPanel(sync) {
  const head = el('div', { className: 'panel-head row' });
  const section = el('section', { className: 'panel panel-key', ariaLabelledby: 'set-submit' }, head);
  const fixed = el('p', { className: 'rule-note' }, icon(ICONS.lock),
    el('span', {}, el('b', { textContent: 'Pay, sign and consent are always yours. ' }),
      'Fixed in code: no setting, schedule or page can let Handoff do them.'));
  if (!('autoSubmit' in draft)) {
    head.append(el('div', {}, el('h2', { id: 'set-submit', textContent: 'Autonomous submit' }),
      el('p', { textContent: 'This Handoff server always stops before submit. Update Handoff to let it submit on its own.' })));
    section.append(fixed);
    return section;
  }
  const desc = el('p', { id: 'set-submit-desc' });
  const describe = () => {
    desc.textContent = draft.autoSubmit
      ? 'On: Handoff submits applications and sends the emails they require on its own. It stops and asks you when something looks wrong.'
      : 'Off: Handoff fills everything, then stops before submit. You submit from the Handoff Card.';
  };
  const toggle = switchButton('Autonomous submit', draft.autoSubmit, (on) => {
    draft.autoSubmit = on;
    toggle.setAttribute('aria-checked', String(on));
    describe(); sync();
  });
  toggle.removeAttribute('aria-label');
  toggle.setAttribute('aria-labelledby', 'set-submit');
  toggle.setAttribute('aria-describedby', 'set-submit-desc');
  describe();
  head.append(el('div', {}, el('h2', { id: 'set-submit', textContent: 'Autonomous submit' }), desc), toggle);
  if ('maxSubmissionsPerDay' in draft) {
    const perDay = el('input', { className: 'input', type: 'number', min: '0', max: '50', step: '1', inputMode: 'numeric', value: String(draft.maxSubmissionsPerDay) });
    const perDayField = field('Submissions per day', perDay, {
      id: 'set-per-day',
      hint: 'Handoff only submits when the opportunity is eligible, nothing looked wrong, every required field is filled, and today’s limit isn’t reached. 0 means it never submits on its own.',
    });
    perDay.oninput = () => {
      const n = Number(perDay.value);
      const bad = perDay.value === '' || !Number.isInteger(n) || n < 0 || n > 50;
      perDayField.setError(bad ? 'Enter a whole number from 0 to 50.' : null);
      if (!bad) draft.maxSubmissionsPerDay = n;
      sync();
    };
    perDayField.classList.add('per-day');
    section.append(perDayField);
  }
  section.append(fixed);
  return section;
}

/** Source checkboxes. All ticked is stored as [] ("all", including sources added later). */
function sourcesField(schedule, sync) {
  const node = el('fieldset', { className: 'fld wide checks' }, el('legend', { textContent: 'Sources' }));
  if (!config.sources) {
    node.append(el('p', { className: 'hint', textContent: problem(config.errors.sources, 'the source list') }));
    return node;
  }
  const usable = enabledSources();
  if (!usable.length) {
    node.dataset.none = 'true';
    node.append(el('p', { className: 'hint', textContent: 'No sources are turned on. Turn one on under Sources.' }));
    return node;
  }
  const { list, boxes } = sourceChecks(usable, schedule.sources, () => {
    const picked = boxes.filter((b) => b.checked).map((b) => b.value);
    schedule.sources = picked.length === boxes.length ? [] : picked;
    node.dataset.none = String(!picked.length);
    sync();
  });
  node.append(list, el('p', { className: 'hint', textContent: 'All ticked also includes sources you add or turn on later.' }));
  return node;
}
