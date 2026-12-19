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
let onDiscover = () => {};

const dirty = () => draft && JSON.stringify(draft) !== JSON.stringify(normalize(config.settings));

function normalize(settings) {
  const copy = cloneJson(settings);
  copy.stages = stagesCopy(copy.stages);
  copy.schedule = { enabled: false, intervalMinutes: 60, sources: [], ...copy.schedule };
  // A server that predates autoSubmit gets no key (it would be stripped anyway).
  if ('autoSubmit' in copy) copy.autoSubmit = copy.autoSubmit === true;
  return copy;
}

/** Settings changed elsewhere (the autonomous-mode switch): drop a draft that had no edits. */
export function settingsReplaced(previous) {
  if (draft && previous && JSON.stringify(draft) === JSON.stringify(normalize(previous))) draft = null;
}

/** Render the Settings page into `root`. Safe to call on every visit; it keeps unsaved edits. */
export async function showSettings(root, { saved, discover } = {}) {
  onSaved = saved ?? onSaved;
  onDiscover = discover ?? onDiscover;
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

  // Advanced, last: letting Handoff submit without asking.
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
  const capField = field('Spend cap per source run', el('div', { className: 'affix' }, el('span', { textContent: '$', ariaHidden: 'true' }), cap),
    { hint: 'The most one run may spend on model calls, checked against estimated and CLI-reported costs.', target: cap, id: 'set-cap' });
  cap.oninput = () => {
    const value = Number(cap.value);
    capField.setError(cap.value === '' || !(value > 0) ? 'Enter an amount above $0.' : null);
    if (value > 0) draft.spendCapUsd = Math.round(value * 100) / 100;
    sync();
  };
  const runs = el('section', { className: 'panel', ariaLabelledby: 'set-runs' },
    el('div', { className: 'panel-head' }, el('h2', { id: 'set-runs', textContent: 'Runs' })),
    el('div', { className: 'form-grid' }, concurrencyField, capField));

  const safety = safetyPanel(sync);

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
        el('p', { textContent: 'Autonomous mode: on a timer, Handoff finds and fills applications on its own; you approve each submit with one click (unless “Submit without asking” is on).' })),
      toggle),
    details);

  // Sources save on their own; the schedule's source list follows them.
  const sources = sourcesPanel({
    onDiscover: () => onDiscover(),
    onChange: () => {
      const next = sourcesField(schedule, sync);
      sourceField.replaceWith(next);
      sourceField = next;
      onSaved();
    },
  });

  page.append(tocLayout([
    { id: 'set-sources', label: 'Sources', node: sources },
    { id: 'set-models', label: 'Models', node: models },
    { id: 'set-runs', label: 'Runs', node: runs },
    safety && { id: 'set-safety', label: 'Safety ceiling', node: safety },
    { id: 'set-auto', label: 'Schedule', node: auto },
    { id: 'set-submit', label: 'Advanced: submit', node: submitPanel },
  ].filter(Boolean), { label: 'Settings sections', after: [bar.bar] }));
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

const SAFETY_LEVELS = [
  ['strict', 'Strict', 'Holds on anything unclear. Optional questions stay blank. Most runs stop for your review.'],
  ['balanced', 'Balanced', 'Eligible unless a stated requirement clearly isn’t met. Ignores boilerplate and “preferred” items, and quotes the reason for any hold.'],
  ['autonomous', 'Autonomous', 'Holds only when a hard requirement fails (work authorization, graduation date, location, age). Fills every field your profile can answer.'],
];

/** Safety ceiling: how much the model may decide on its own. The code-enforced rules never change. */
function safetyPanel(sync) {
  if (!('safetyLevel' in draft)) return null;
  const group = el('div', { className: 'level-list', role: 'radiogroup', ariaLabelledby: 'set-safety' },
    SAFETY_LEVELS.map(([value, title, desc]) => {
      const input = el('input', { type: 'radio', name: 'safety-level', value, checked: draft.safetyLevel === value });
      input.onchange = () => { if (input.checked) { draft.safetyLevel = value; sync(); } };
      return el('label', { className: 'level' }, input,
        el('span', {}, el('b', { textContent: title }), value === 'balanced' && el('small', { textContent: 'Default' }),
          el('span', { className: 'hint', textContent: desc })));
    }));
  return el('section', { className: 'panel', ariaLabelledby: 'set-safety' },
    el('div', { className: 'panel-head' },
      el('h2', { id: 'set-safety', textContent: 'Safety ceiling' }),
      el('p', { textContent: 'How much the model decides on its own. Higher levels hold less often, so more applications reach Ready to submit. You can change this for a single run when you start it.' })),
    group,
    el('p', { className: 'rule-note' }, icon(ICONS.lock),
      el('span', {}, el('b', { textContent: 'The same at every level: ' }),
        'pay, sign and consent are blocked; each submit needs your approval and passes every check; prompt injections, hidden fees and off-site links always stop the run; facts are never made up; demographic questions are declined.')));
}

/** "Submit without asking": advanced and off by default. On a server without it, say what that server does. */
function autoSubmitPanel(sync) {
  const head = el('div', { className: 'panel-head row' });
  const section = el('section', { className: 'panel', ariaLabelledby: 'set-submit' }, el('p', { className: 'eyebrow', textContent: 'Advanced' }), head);
  const fixed = el('p', { className: 'rule-note' }, icon(ICONS.lock),
    el('span', {}, el('b', { textContent: 'Pay, sign and consent are always yours. ' }),
      'Fixed in code: no setting, schedule or page can let Handoff do them.'));
  if (!('autoSubmit' in draft)) {
    head.append(el('div', {}, el('h2', { id: 'set-submit', textContent: 'Submit without asking' }),
      el('p', { textContent: 'This Handoff server always stops before submit.' })));
    section.append(fixed);
    return section;
  }
  const desc = el('p', { id: 'set-submit-desc', textContent: 'Off: Handoff fills each application and waits for your approval. On: it submits on its own when every rule passes.' });
  const toggle = switchButton('Submit without asking', draft.autoSubmit, (on) => {
    draft.autoSubmit = on;
    toggle.setAttribute('aria-checked', String(on));
    sync();
  });
  toggle.removeAttribute('aria-label');
  toggle.setAttribute('aria-labelledby', 'set-submit');
  toggle.setAttribute('aria-describedby', 'set-submit-desc');
  head.append(el('div', {}, el('h2', { id: 'set-submit', textContent: 'Submit without asking' }), desc), toggle);
  if ('maxSubmissionsPerDay' in draft) {
    const perDay = el('input', { className: 'input', type: 'number', min: '0', max: '50', step: '1', inputMode: 'numeric', value: String(draft.maxSubmissionsPerDay) });
    const perDayField = field('Submissions per day', perDay, {
      id: 'set-per-day',
      hint: 'Counts approved and automatic submits. Handoff only submits when the opportunity is eligible, nothing looked wrong, every required field is filled, and today’s limit isn’t reached. 0 means nothing is submitted.',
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
