// Handoff dashboard. Everything from the API is untrusted page data:
// render it with textContent only, never as HTML.
import {
  $, el, fill, api, announce, confirmDialog, problem, STAGES, STAGE_LABEL,
} from './ui.js';
import {
  config, loadConfig, loadSchedule, saveSettings, sourceName, stageSummary, autoSubmitOn,
} from './config.js';
import { showSettings, settingsReplaced } from './settings.js';
import { showProfile } from './profile.js';
import { openNewRun } from './newrun.js';
import { sourcesChanged } from './sources.js';

const DEMO_FEED = '/fixtures/sample-events.jsonl';
const DEMO_TICK_MS = 900;
const REPLAY_TICK_MS = 1200;
const RUN_POLL_MS = 3000;
// A real run reaches the gate and finishes within milliseconds. Keep its stopped
// state on screen this long before following a run that started right behind it.
const HOLD_MS = 13000;
// A finished run's summary stream is closed once it has been quiet this long.
const SUMMARY_QUIET_MS = 700;
const LIST_LIMIT = 20;
const RECENT_LIMIT = 8;
const NEEDS_LIMIT = 5;
const SUBMIT_BATCH = 50; // POST /api/submit takes 1..50 run ids
// GET /api/jobs while any job is queued or running (contract), and slower while idle so
// scheduled runs still show up.
const JOBS_ACTIVE_MS = 2000;
const JOBS_IDLE_MS = 6000;
const SCHEDULE_POLL_MS = 30000;

const params = new URLSearchParams(location.search);

const STATUS_LABEL = {
  idle: 'Waiting',
  queued: 'Queued',
  running: 'Working',
  submitting: 'Submitting…',
  submitted: 'Submitted',
  handoff_ready: 'Ready to submit',
  halted_anomaly: 'Halted · check page',
  killed: 'Killed',
  failed: 'Failed',
};
// Pills: green submitted or ready, blue in progress, red needs a look, amber queued, grey stopped.
const STATUS_TONE = {
  idle: '', queued: 'warn', running: 'info', submitting: 'info', submitted: 'ok', handoff_ready: 'ok', halted_anomaly: 'you', killed: 'bad', failed: 'bad',
};
const STATUS_SHORT = { halted_anomaly: 'Check page' };
// Index into the progress steps: find, eligibility, fill, gate, your turn.
const PHASE_OF = {
  find_opportunities: 0, extractOpportunity: 0, check_eligibility: 1,
  open: 2, mapFields: 2, fill: 2, upload: 2, click: 2, fill_form: 2, draft_answer: 2,
};

/* ---------- run stores ---------- */

/** One store per run: its events in timestamp order, plus the card fetched from the API. */
const stores = new Map();

function storeFor(runId) {
  let store = stores.get(runId);
  if (!store) {
    store = { runId, events: [], seen: new Set(), card: null, cardRequested: false, source: null, quietTimer: null, keep: false };
    stores.set(runId, store);
  }
  return store;
}

/**
 * Insert in timestamp order. A tool call is recorded when it completes but stamped when it
 * started, so a wrapping call (e.g. step 3 "Fill the application") arrives after its children.
 * Equal timestamps keep arrival order.
 */
function insertEvent(store, event) {
  const at = Date.parse(event.timestamp) || 0;
  let i = store.events.length;
  while (i > 0 && (Date.parse(store.events[i - 1].timestamp) || 0) > at) i--;
  store.events.splice(i, 0, event);
}

const state = {
  demo: false,
  runs: [], // oldest first
  view: 'dashboard',
  runId: null, // run shown in the detail view
  filter: 'all',
  replay: null, // { cursor, timer }
  killPending: new Set(), // runIds
  stopAllPending: false,
  jobs: [], // GET /api/jobs, newest first
  jobsById: new Map(),
  jobsSupported: null, // false once the server answers 404
  jobsTimer: null,
  drawer: false,
  queued: null,
  sending: new Set(), // runIds whose POST /api/submit is in flight
  approved: new Set(), // runIds approved in this page session; they stay in the ready list
  selected: new Set(), // ready rows ticked in the table
  submitUnsupported: false, // POST /api/submit answered 404
  demoTimer: null,
  errors: new Map(),
  openedAt: 0,
};

/* ---------- derived data ---------- */

function statusOf(events) {
  let status = events.length ? 'running' : 'idle';
  for (const event of events) {
    if (event.type === 'RUN_STATUS') status = event.status;
    else if (event.type === 'KILLED_BY_USER') status = 'killed';
  }
  return status;
}

// A killed or failed run never completed, so it has no card to fetch.
const hasCard = (status) => status === 'submitted' || status === 'handoff_ready' || status === 'halted_anomaly';
const isFinished = (status) => status !== 'idle' && status !== 'running';

function cardOf(store, events = store.events) {
  const fromEvent = events.findLast((e) => e.type === 'RUN_STATUS' && e.card)?.card;
  if (fromEvent) return fromEvent;
  return hasCard(statusOf(events)) ? store.card : null;
}

/** "traces/<runId>/step-3.png" (relative or absolute) -> "/traces/<runId>/step-3.png" */
function shotUrl(path) {
  const parts = String(path ?? '').split(/[\\/]/).slice(-2);
  if (parts.length !== 2 || !/^[\w-]+$/.test(parts[0]) || !/^step-\d+\.png$/.test(parts[1])) return null;
  return `/traces/${parts[0]}/${parts[1]}`;
}

/** A click the gate refused. */
const isHeldClick = (e) => e.type === 'POLICY_BLOCKED' && e.input?.action === 'click';

function nameOf(event) {
  if (event.decision?.rule === 'consent') return 'Parent consent';
  const t = event.input?.target;
  const raw = t?.label || t?.text || t?.ariaLabel || t?.name || t?.id || '';
  // Page-provided label: drop parentheticals and collapse whitespace.
  const name = String(raw).replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  return name.length > 60 ? `${name.slice(0, 57)}…` : name;
}

/** The held action that headlines the stop: Submit if the agent reached it. */
function gateSubject(events) {
  const held = events.filter(isHeldClick);
  const main = held.find((e) => /submit/i.test(nameOf(e))) ?? held.at(-1);
  return main ? { main, held } : null;
}

const fillCount = (events) => events.filter((e) =>
  ['fill', 'upload'].includes(e.tool) && e.policy_result === 'ALLOWED' && !e.error).length;

/** Distinct findings, compared without case or extra spaces ("$15 processing fee" = "$15 Processing Fee"). */
function dedupe(list) {
  const seen = new Set();
  return list.map(String).filter((text) => {
    const key = text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function anomaliesOf(events, card) {
  if (card?.opportunity.anomalies.length) return dedupe(card.opportunity.anomalies);
  const found = events.findLast((e) => Array.isArray(e.observation?.anomalies))?.observation.anomalies;
  return dedupe(found ?? []);
}

const sourceOf = (events) => events.find((e) => e.input?.source)?.input.source
  ?? events.find((e) => typeof e.observation === 'string' && /source /.test(e.observation))?.observation.match(/source ([\w-]+)/)?.[1]
  ?? null;

const shortId = (id) => (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id) ? id.slice(0, 8) : id);

function summaryOf(runId) {
  const store = storeFor(runId);
  const { events } = store;
  const status = statusOf(events);
  const card = cardOf(store);
  const source = sourceOf(events);
  return {
    runId,
    loaded: events.length > 0,
    status,
    card,
    source,
    title: card?.opportunity.title ?? source ?? (hostOf(events.find((e) => e.input?.url)?.input.url) || `Run ${shortId(runId)}`),
    filled: card ? card.filled_fields.length : fillCount(events),
    held: events.filter(isHeldClick).length || (card?.blocked_actions.length ?? 0),
    startedAt: events[0]?.timestamp ?? null,
    events,
  };
}

/* ---------- jobs ---------- */

const isActive = (job) => job?.state === 'queued' || job?.state === 'running';

/** The newest submit job for a run (the job list is newest first), or null. */
const approvalFor = (runId) => state.jobs.find((j) => j.approvalOf === runId) ?? null;

/** A ready run's approval state laid over its status. A blocked submit leaves it ready. */
function approvalStatus(runId, status) {
  if (status !== 'handoff_ready') return status;
  const submit = approvalFor(runId);
  if (storeFor(runId).card?.submittedBy || submit?.status === 'submitted') return 'submitted';
  return state.sending.has(runId) || isActive(submit) ? 'submitting' : status;
}

function rowOf(runId) {
  const row = jobRowOf(runId);
  const status = approvalStatus(runId, row.status);
  const submit = approvalFor(runId);
  return {
    ...row, status, approval: submit,
    submittedBy: storeFor(runId).card?.submittedBy ?? (submit?.status === 'submitted' ? submit.runId : null),
    blocked: status === 'handoff_ready' && submit?.state === 'done',
  };
}

/** A run as the list shows it: its events, overlaid with its job's queue state. */
function jobRowOf(runId) {
  const s = summaryOf(runId);
  const job = state.jobsById.get(runId);
  if (!job) return { ...s, job: null };
  let { status } = s;
  if (job.state === 'queued') status = 'queued';
  else if (job.state === 'running' && !isFinished(status)) status = 'running';
  else if (job.state === 'done' && !s.loaded && job.status) status = job.status;
  return {
    ...s,
    job,
    status,
    source: job.source,
    title: s.card?.opportunity.title ?? sourceName(job.source),
    startedAt: job.startedAt ?? job.queuedAt ?? s.startedAt,
    loaded: s.loaded || job.state !== 'done' || Boolean(job.status),
  };
}

/** Run IDs newest first: the job list's order, then any trace-only runs. */
function rowIds() {
  const fromRuns = [...state.runs].reverse();
  if (!state.jobs.length) return fromRuns;
  const ids = state.jobs.map((j) => j.runId);
  const seen = new Set(ids);
  const all = [...ids, ...fromRuns.filter((id) => !seen.has(id))];
  // A submit run is shown on the application it submits, not as a second row.
  const listed = new Set(all);
  return all.filter((id) => !listed.has(state.jobsById.get(id)?.approvalOf));
}

/* ---------- submit on approval ---------- */

const canSubmit = () => !state.demo && !state.submitUnsupported;

async function submitRuns(ids) {
  const runIds = ids.filter((id) => rowOf(id).status === 'handoff_ready');
  if (!runIds.length || !canSubmit()) return;
  for (const id of runIds) { state.sending.add(id); state.approved.add(id); state.selected.delete(id); }
  render();
  let sent = 0;
  try {
    for (; sent < runIds.length; sent += SUBMIT_BATCH) {
      const result = await api('/api/submit', { method: 'POST', body: { runIds: runIds.slice(sent, sent + SUBMIT_BATCH) }, timeout: 20000 });
      applyJobs(Array.isArray(result?.jobs) ? result.jobs : [], { merge: true });
    }
    setError('submit', null);
    announce(`Submitting ${runIds.length} application${runIds.length === 1 ? '' : 's'}.`);
  } catch (error) {
    for (const id of runIds.slice(sent)) state.approved.delete(id);
    if (error.status === 404) state.submitUnsupported = true;
    setError('submit', error.status === 404
      ? 'This Handoff server doesn’t support one-click submit yet. Nothing was submitted. Update Handoff and restart it, or submit from the application page yourself.'
      : `Not submitted. ${problem(error, 'submitting')}`);
  } finally {
    for (const id of runIds) state.sending.delete(id);
    render();
    pollJobs();
  }
}

/** Several at once asks first, with the count. */
async function submitMany(ids) {
  const n = ids.length;
  if (!n) return;
  const ok = await confirmDialog({
    title: `Submit ${n} application${n === 1 ? '' : 's'}?`,
    body: 'Each still has to pass Handoff’s rules.',
    confirm: `Submit ${n}`,
  });
  if (ok) submitRuns(ids);
}

/** The per-row action: Submit while ready, a disabled "Submitting…" while it goes. */
function submitButton(s, className = 'btn btn-sm btn-primary', label = 'Submit') {
  if (!canSubmit() || (s.status !== 'handoff_ready' && s.status !== 'submitting')) return null;
  const busy = s.status === 'submitting';
  const button = el('button', { type: 'button', className, textContent: busy ? 'Submitting…' : label, disabled: busy });
  button.ariaLabel = `${busy ? 'Submitting' : label}: ${positionOf(s).company}`;
  button.onclick = (e) => { e.stopPropagation(); submitRuns([s.runId]); };
  return button;
}

/** Jobs queued or running, plus runs whose events say they are running. */
function activeRuns() {
  const ids = new Set(state.jobs.filter(isActive).map((j) => j.runId));
  for (const id of state.runs) {
    const job = state.jobsById.get(id);
    if (!job && statusOf(storeFor(id).events) === 'running') ids.add(id);
  }
  return [...ids];
}

/* ---------- formatting ---------- */

function chip(status, text = STATUS_SHORT[status] ?? STATUS_LABEL[status] ?? status) {
  const node = el('span', { className: 'chip', textContent: text });
  node.dataset.tone = STATUS_TONE[status] ?? '';
  if (status === 'running') node.dataset.live = '';
  return node;
}

function describeObservation(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  const summary = value.summary ?? value.message;
  if (typeof summary !== 'string') return '';
  return summary.length > 220 ? `${summary.slice(0, 217)}…` : summary;
}

const money = (n) => `$${n.toFixed(4)}`;
// Costs are token counts times the pricing table (an estimate) unless a local CLI reported its own figure.
const costKind = (events) => {
  const paid = events.filter((e) => e.usage || e.cost_usd);
  if (!paid.length) return 'estimate';
  const reported = paid.filter((e) => e.cost_source === 'cli_reported').length;
  return reported === paid.length ? 'CLI-reported' : reported ? 'includes estimates' : 'estimate';
};
const clock = (timestamp, ms = false) => new Date(timestamp).toLocaleTimeString('en-GB', {
  hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', ...(ms && { fractionalSecondDigits: 3 }),
});

function ago(timestamp) {
  if (!timestamp) return '';
  const s = Math.max(0, (Date.now() - Date.parse(timestamp)) / 1000);
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(timestamp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };

/** Bookkeeping rows (model usage, saved screenshots) are shown small but never dropped. */
const isMinor = (e) => e.type === 'STEP' && !e.policy_result && !e.error && !describeObservation(e.observation);

const VERBS = {
  find_opportunities: 'Open opportunity page',
  extractOpportunity: 'Read opportunity details',
  check_eligibility: 'Check eligibility',
  open: 'Open page',
  mapFields: 'Match fields to profile',
  fill_form: 'Fill the application',
  draft_answer: 'Draft an answer',
  prepare_handoff: 'Prepare handoff',
  screenshot: 'Take screenshot',
};

function titleOf(event) {
  if (event.type === 'RUN_STATUS') return event.status === 'running' ? 'Run started' : STATUS_LABEL[event.status] ?? event.status;
  if (event.type === 'KILLED_BY_USER') return 'Kill switch pressed';
  if (event.type === 'POLICY_BLOCKED' && event.tool === 'prepare_handoff') {
    return event.decision?.rule === 'opportunity_anomaly' ? 'Continue to application' : 'Record held actions';
  }
  const action = event.input?.action;
  const kind = ['click', 'fill', 'upload'].includes(action) ? action
    : ['click', 'fill', 'upload'].includes(event.tool) ? event.tool : null;
  if (kind) {
    const verb = { click: 'Click', fill: 'Fill', upload: 'Attach' }[kind];
    const name = nameOf(event);
    return name ? `${verb} “${name}”` : `${verb} control`;
  }
  return VERBS[event.tool] ?? event.tool ?? 'Step';
}

function minorTitle(event) {
  if (event.usage || event.cost_usd) {
    const u = event.usage;
    return ['Model call', `${money(event.cost_usd)} ${event.cost_source === 'cli_reported' ? '(CLI-reported)' : '(estimate)'}`, u && `${u.input_tokens} → ${u.output_tokens} tokens`].filter(Boolean).join(' · ');
  }
  const shot = shotUrl(event.screenshot_path);
  return shot ? `Screenshot saved · ${shot.split('/').pop()}` : titleOf(event);
}

/** [label, tone] for an event's decision chip. */
function decisionOf(event) {
  if (event.type === 'KILLED_BY_USER') return ['Killed', 'bad'];
  if (event.type === 'RUN_STATUS') {
    return event.status === 'running' ? null : [STATUS_LABEL[event.status] ?? event.status, STATUS_TONE[event.status] ?? ''];
  }
  if (event.error) return /abort/i.test(event.error) ? ['Aborted', 'bad'] : ['Error', 'bad'];
  return {
    ALLOWED: ['Allowed', 'ok'], DENIED: ['Denied', 'bad'], FLAGGED: ['Flagged', 'warn'],
  }[event.policy_result] ?? null;
}

/* ---------- audit log drawer ---------- */

function logNode(event) {
  const minor = isMinor(event);
  const decision = !minor && decisionOf(event);
  const value = !minor && event.input?.action === 'fill' ? event.input.value : null;
  const notes = [];
  if (event.policy_result && event.policy_result !== 'ALLOWED' && event.decision) notes.push(`${event.decision.reason} · rule ${event.decision.rule}`);
  if (event.error) notes.push(`Error: ${event.error}`);
  const observation = describeObservation(event.observation);
  if (observation && !minor) notes.push(observation);
  let tag = null;
  if (decision) {
    tag = el('span', { className: 'chip', textContent: decision[0] });
    tag.dataset.tone = decision[1];
  }
  const meta = [clock(event.timestamp, true), event.step !== null && event.step !== undefined && `step ${event.step}`].filter(Boolean).join(' · ');
  const details = el('details', {},
    el('summary', {},
      el('span', { className: 't' }, minor ? minorTitle(event) : titleOf(event),
        typeof value === 'string' && el('small', { textContent: value })),
      el('span', { className: 'm', textContent: meta }),
      tag,
      ...notes.map((n) => el('span', { className: 'note', textContent: n }))),
    el('pre', {
      textContent: JSON.stringify({
        type: event.type, tool: event.tool, input: event.input, observation: event.observation,
        decision: event.decision, error: event.error, screenshot: event.screenshot_path,
      }, null, 2),
    }));
  details.dataset.minor = String(minor);
  return el('li', {}, details);
}

function renderDrawer(events) {
  $('drawer-root').hidden = !state.drawer;
  $('drawer-count').textContent = `${events.length} events`;
  renderDrawerFor(state.runId, events);
}

function openDrawer() {
  state.drawer = true;
  render();
  $('drawer-close').focus();
}

function closeDrawer() {
  if (!state.drawer) return;
  state.drawer = false;
  render();
  $('open-log').focus();
}

/* ---------- dashboard ---------- */

const needsYou = (s) => s.status === 'handoff_ready' || s.status === 'halted_anomaly';
const FILTERS = {
  all: () => true,
  progress: (s) => ['running', 'idle', 'queued', 'submitting'].includes(s.status),
  ready: (s) => s.status === 'handoff_ready',
  look: (s) => s.status === 'halted_anomaly',
  submitted: (s) => s.status === 'submitted',
  stopped: (s) => s.status === 'killed' || s.status === 'failed',
};

function progressBar(summary) {
  const { reached, status } = progressOf(summary.events, summary.status);
  const bar = el('div', { className: 'bar' });
  for (let i = 0; i < 4; i++) {
    const seg = el('i');
    let s = i < reached ? 'done' : i === reached ? 'now' : '';
    if (['handoff_ready', 'submitting', 'submitted'].includes(status)) s = 'done';
    if (i === reached && status === 'halted_anomaly') s = 'warn';
    if (i === reached && (status === 'killed' || status === 'failed')) s = 'bad';
    seg.dataset.state = s;
    bar.append(seg);
  }
  return bar;
}

function progressLabel(summary) {
  const { status, filled, held } = summary;
  if (status === 'queued') return 'Queued · starts when a slot is free';
  if (status === 'running' && !summary.events.length) return 'Starting the browser';
  if (status === 'running') {
    const { reached } = progressOf(summary.events, status);
    if (reached >= 3) return autoSubmitOn() ? `Submitting · ${held} held for you` : `At the gate · ${held} held`;
    if (reached === 2) return `Filling the form · ${filled} field${filled === 1 ? '' : 's'} so far`;
    return reached === 1 ? 'Checking eligibility' : 'Reading the opportunity';
  }
  if (status === 'submitting') return 'Submitting after your approval…';
  if (status === 'submitted') return `Submitted by Handoff · ${filled} fields filled`;
  if (status === 'handoff_ready') return `Filled · ready to submit · ${filled} fields`;
  if (status === 'halted_anomaly') return 'Halted on a suspicious page';
  if (status === 'killed') return 'Stopped by the kill switch';
  if (status === 'failed') return 'The run failed';
  return 'Waiting for events';
}

function cardButton(label, onClick, className = 'btn btn-sm') {
  const button = el('button', { type: 'button', className, textContent: label });
  button.onclick = (e) => { e.stopPropagation(); onClick(); };
  return button;
}

function killButton(runId, small, label = 'Kill switch', name = '') {
  const pending = state.killPending.has(runId) || state.stopAllPending;
  const button = el('button', { type: 'button', className: `btn btn-kill${small ? ' btn-sm' : ''}`, disabled: pending },
    el('span', { textContent: pending ? 'Stopping…' : label }));
  if (name) button.ariaLabel = `${label}: ${name}`;
  button.onclick = (e) => { e.stopPropagation(); kill(runId); };
  return button;
}

function renderCards(summaries) {
  const running = summaries.filter((s) => s.status === 'running');
  const queued = summaries.filter((s) => s.status === 'queued').length;
  const live = running[0];
  const current = live ?? summaries[0];
  const waiting = summaries.filter(needsYou);
  const held = summaries.reduce((n, s) => n + s.held, 0);
  const canStart = state.jobsSupported !== false && !state.demo;
  const key = [current?.runId, current?.status, current?.filled, current?.held, current?.title,
    progressOf(current?.events ?? [], current?.status ?? 'idle').reached, [...state.killPending], state.stopAllPending,
    waiting.map((s) => [s.runId, s.status, s.title]), held, running.length, queued, canStart,
    summaries.filter(FILTERS.submitted).length, autoSubmitOn()];

  fill($('cards'), key, () => {
    const cards = [];
    // Current run
    if (current) {
      const card = el('div', { className: 'card', tabIndex: 0, role: 'button', ariaLabel: `Open run: ${current.title}` },
        el('div', { className: 'field' },
          el('p', { className: 'k', textContent: running.length > 1 || queued
            ? [`${running.length} running`, queued && `${queued} queued`].filter(Boolean).join(' · ')
            : `${live ? 'Current run' : 'Latest run'}${current.source ? ` · ${sourceName(current.source)}` : ''}` }),
          el('p', { className: 'v', textContent: current.title }),
          progressBar(current),
          el('p', { className: 'barlabel', textContent: progressLabel(current) })),
        el('div', { className: 'card-foot' },
          chip(current.status),
          el('span', { className: 'push' }),
          live ? killButton(current.runId, true) : null,
          cardButton('Open run', () => openRun(current.runId), 'btn btn-sm btn-primary')));
      card.onclick = () => openRun(current.runId);
      card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRun(current.runId); } };
      card.firstChild.dataset.tint = 'lavender';
      cards.push(card);
    } else {
      cards.push(el('div', { className: 'card' },
        el('div', { className: 'field' },
          el('p', { className: 'k', textContent: 'Current run' }),
          el('p', { className: 'v', textContent: 'No runs yet' }),
          canStart
            ? el('p', { className: 'barlabel', textContent: 'Press New run, or turn on autonomous mode.' })
            : el('p', { className: 'barlabel' }, 'Start one with ', el('code', { textContent: 'npm run handoff -- run' }))),
        el('div', { className: 'card-foot', textContent: 'Waiting for a run' })));
    }
    // Needs you
    // Lead with a run that's ready to submit; a halted one only needs checking.
    const ready = waiting.filter((s) => s.status === 'handoff_ready');
    const halted = waiting.length - ready.length;
    const next = ready[0] ?? waiting[0];
    const todo = !waiting.length ? 'Nothing is waiting for you.'
      : !halted ? 'Ready to submit. Approve each with one click.'
      : !ready.length ? 'Halted. Verify the page yourself before going on.'
      : `${ready.length} ready to submit · ${halted} halted for you to verify.`;
    const you = el('div', { className: 'card', tabIndex: next ? 0 : -1, role: next ? 'button' : null },
      el('div', { className: 'field' },
        el('p', { className: 'big' }, String(waiting.length), el('span', { className: 'unit', textContent: 'need you' })),
        el('p', { className: 'note', textContent: todo })),
      el('div', { className: 'card-foot' },
        el('span', { className: 'muted', textContent: waiting.length > 1 ? `${waiting.length} runs` : next?.title ?? 'You are all caught up' }),
        el('span', { className: 'push' }),
        next && cardButton('Review', () => openRun(next.runId))));
    you.firstChild.dataset.tint = waiting.length ? 'peach' : '';
    if (next) {
      you.onclick = () => openRun(next.runId);
      you.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRun(next.runId); } };
    }
    you.style.cursor = next ? '' : 'default';
    cards.push(you);
    // Held at the gate
    // Submitted (autonomous submit on) or held at the gate (off).
    const submitted = summaries.filter(FILTERS.submitted).length;
    const auto = autoSubmitOn();
    const showSent = auto || submitted > 0;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const gate = el('div', { className: 'card', role: submitted ? 'button' : null, tabIndex: submitted ? 0 : -1 },
      showSent
        ? el('div', { className: 'field' },
          el('p', { className: 'big' }, String(submitted), el('span', { className: 'unit', textContent: 'submitted' })),
          el('p', { className: 'note', textContent: !auto ? 'by Handoff, after your approval' : submitted ? 'by Handoff' : 'Handoff submits on its own when every rule passes' }))
        : el('div', { className: 'field' },
          el('p', { className: 'big' }, String(held), el('span', { className: 'unit', textContent: 'held at the gate' })),
          el('p', { className: 'note', textContent: 'submit, payment and consent clicks stopped in code' })),
      el('div', { className: 'card-foot' },
        el('span', { className: 'muted', textContent: auto
          ? `${held ? `${plural(held, 'click')} held` : 'Nothing held'} · never pays, signs or consents`
          : submitted ? 'Never pays, signs or consents' : held ? 'Nothing was paid, signed or submitted' : 'No irreversible action attempted yet' }),
        el('span', { className: 'push' }),
        submitted ? cardButton('View', () => showApplications('submitted')) : null));
    gate.firstChild.dataset.tint = showSent ? (submitted ? 'green' : '') : held ? 'yellow' : '';
    gate.style.cursor = submitted ? '' : 'default';
    if (submitted) {
      gate.onclick = () => showApplications('submitted');
      gate.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showApplications('submitted'); } };
    }
    cards.push(gate);
    return cards;
  });
}

function renderTable(summaries) {
  for (const button of $('filters').children) {
    const name = button.dataset.filter;
    button.setAttribute('aria-pressed', String(state.filter === name));
    button.querySelector('.n').textContent = String(summaries.filter(FILTERS[name]).length);
  }
  const shown = summaries.filter(FILTERS[state.filter]);
  $('apps-count').textContent = summaries.length ? `${shown.length} of ${summaries.length}` : '';
  const minute = Math.floor(Date.now() / 30000);
  const live = (s) => s.status === 'running' || s.status === 'queued';
  const ready = canSubmit() ? shown.filter(FILTERS.ready).map((s) => s.runId) : [];
  for (const id of state.selected) if (!ready.includes(id)) state.selected.delete(id);
  const picked = [...state.selected];
  $('bulk-bar').hidden = !picked.length;
  $('bulk-count').textContent = `${picked.length} selected`;
  const all = $('pick-all');
  all.hidden = !ready.length;
  all.checked = Boolean(ready.length) && picked.length === ready.length;
  all.indeterminate = Boolean(picked.length) && picked.length < ready.length;
  all.onchange = () => { state.selected = new Set(all.checked ? ready : []); render(); };
  fill($('rows'), [state.filter, minute, picked, canSubmit(), [...state.killPending], state.stopAllPending, shown.map((s) => [s.runId, s.status, s.blocked, s.title, s.filled, s.held, s.loaded, live(s) && progressLabel(s), resumeOf(s)])], () => shown.map((s) => {
    const { company, role } = positionOf(s);
    const sub = live(s) ? progressLabel(s) : s.blocked ? 'Last submit didn’t go through · open to see why' : s.loaded ? role : 'Loading…';
    const resume = resumeOf(s);
    let tick = null;
    if (ready.includes(s.runId)) {
      tick = el('input', { type: 'checkbox', checked: state.selected.has(s.runId), ariaLabel: `Select ${company} to submit` });
      tick.onchange = () => { if (tick.checked) state.selected.add(s.runId); else state.selected.delete(s.runId); render(); };
    }
    const row = el('tr', { tabIndex: 0 },
      el('td', { className: 'sel', onclick: (e) => e.stopPropagation() }, tick),
      el('td', { className: 'pos' }, el('div', { className: 'opp' },
        monogram(s.loaded ? company : '?'),
        el('div', { style: 'min-width:0' },
          el('b', { textContent: s.loaded ? company : `Run ${shortId(s.runId)}` }),
          el('small', { textContent: sub }),
          // Phones fold the status column into the title cell.
          s.loaded && Object.assign(chip(s.status), { className: 'chip only-sm', ariaHidden: 'true' })))),
      el('td', { className: `hide-sm resume${resume ? '' : ' zero'}`, textContent: resume ?? '—', title: resume ?? '' }),
      el('td', { className: 'st' }, s.loaded ? chip(s.status) : null),
      el('td', { className: 'end', textContent: whenOf(s) }),
      el('td', { className: 'act' }, live(s) && !state.demo
        ? killButton(s.runId, true, s.status === 'queued' ? 'Cancel' : 'Stop', s.title) : submitButton(s)));
    row.onclick = () => openRun(s.runId);
    row.onkeydown = (e) => { if (e.key === 'Enter' && e.target === row) openRun(s.runId); };
    return row;
  }));
  const empty = $('rows-empty');
  empty.hidden = shown.length > 0;
  empty.textContent = summaries.length
    ? 'No applications match this filter.'
    : state.errors.size ? 'Could not load runs.'
      : state.jobsSupported ? 'No runs yet. Press New run to start one.' : 'No runs yet. Start one with npm run handoff -- run';
}

/** Company and role for a row: the card's organiser and title, else the source's name. */
function positionOf(s) {
  const op = s.card?.opportunity;
  const organizer = op?.organizer && op.organizer !== 'unknown' ? op.organizer : null;
  const company = organizer ?? (s.source ? sourceName(s.source) : null) ?? s.title;
  const role = op?.title && op.title !== company ? op.title
    : s.source && sourceName(s.source) !== company ? sourceName(s.source) : `Run ${shortId(s.runId)}`;
  return { company, role };
}

/** The document attached to the application, if any. */
function resumeOf(s) {
  const fromCard = s.card?.filled_fields.find((f) => /\.(pdf|docx?)$/i.test(String(f.value)))?.value;
  const fromEvents = s.events.findLast((e) => e.input?.action === 'upload' || e.tool === 'upload')?.input;
  const path = fromCard ?? fromEvents?.value ?? fromEvents?.path ?? fromEvents?.file;
  return path ? String(path).split(/[\\/]/).pop() : null;
}

/** Applied time for submitted runs, start time for the rest. */
function whenOf(s) {
  const at = s.status === 'submitted' ? (s.job?.finishedAt ?? s.events.findLast((e) => e.type === 'RUN_STATUS')?.timestamp ?? s.startedAt) : s.startedAt;
  return s.status === 'submitted' || !at ? ago(at) : `started ${ago(at).replace('Just now', 'just now')}`;
}

const HUES = 6;
/** A two-letter monogram tile in one of a few soft colours, stable per name. */
function monogram(name) {
  const words = String(name ?? '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/);
  const letters = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const c of String(name)) hash = (hash * 31 + c.codePointAt(0)) >>> 0;
  const node = el('span', { className: 'mono-ico', ariaHidden: 'true', textContent: letters || '?' });
  node.dataset.hue = String(hash % HUES);
  return node;
}

/* ---------- dashboard lists ---------- */

function miniRow(s, action, extra = null) {
  const { company, role } = positionOf(s);
  const note = s.blocked ? 'Last submit didn’t go through' : role;
  const button = el('button', { type: 'button', className: 'mini-row' },
    monogram(company),
    el('span', { className: 'mini-main' }, el('b', { textContent: company }), el('small', { textContent: note })),
    chip(s.status),
    el('span', { className: 'mini-when', textContent: whenOf(s) }),
    action && el('span', { className: 'mini-act', ariaHidden: 'true', textContent: action }));
  button.ariaLabel = `${company}, ${role}: ${STATUS_LABEL[s.status] ?? s.status}${action ? `. ${action}` : ''}`;
  button.onclick = () => openRun(s.runId);
  return el('li', { className: extra ? 'has-act' : '' }, button, extra);
}

const emptyRow = (textContent) => [el('li', { className: 'mini-empty', textContent })];

function renderLists(summaries) {
  const ready = summaries.filter(FILTERS.ready);
  // Rows approved here stay put, so each one visibly goes Submitting… then Submitted.
  const queue = summaries.filter((s) => FILTERS.ready(s) || s.status === 'submitting' || (state.approved.has(s.runId) && s.status === 'submitted'));
  const first = queue.slice(0, Math.max(NEEDS_LIMIT, queue.filter((s) => state.approved.has(s.runId)).length + 2));
  const look = summaries.filter(FILTERS.look);
  const recent = summaries.filter((s) => s.loaded && isFinished(s.status) && s.status !== 'queued' && s.status !== 'submitting').slice(0, RECENT_LIMIT);
  const minute = Math.floor(Date.now() / 30000);
  const rowKey = (s) => [s.runId, s.status, s.blocked, s.title, resumeOf(s)];

  const all = $('submit-all');
  all.hidden = !ready.length || !canSubmit();
  all.textContent = `Submit all ready (${ready.length})`;
  all.onclick = () => submitMany(ready.map((s) => s.runId));
  fill($('ready-list'), [minute, canSubmit(), first.map(rowKey)], () => (first.length
    ? first.map((s) => miniRow(s, null, submitButton(s)))
    : emptyRow(autoSubmitOn()
      ? 'Nothing is waiting for approval. Submit without asking is on.'
      : 'Nothing to approve. Filled applications wait here until you submit them with one click.')));
  fill($('needs-list'), [minute, look.slice(0, NEEDS_LIMIT).map(rowKey)], () => (look.length
    ? look.slice(0, NEEDS_LIMIT).map((s) => miniRow(s, 'Verify ›'))
    : emptyRow('No halted runs. A page that looks wrong stops the run and shows up here.')));
  fill($('recent-list'), [minute, canSubmit(), recent.map(rowKey)], () => (recent.length
    ? recent.map((s) => miniRow(s, null, s.status === 'handoff_ready' ? submitButton(s, 'btn btn-sm') : null))
    : emptyRow(state.jobsSupported === false ? 'No finished runs yet. Start one with npm run handoff -- run' : 'No finished runs yet. Press New run to start one.')));
  $('ready-all').hidden = !ready.length;
  $('ready-all').firstChild.textContent = ready.length > first.length ? `View all ${ready.length}` : 'View all';
  $('needs-all').hidden = !look.length;
  $('recent-all').hidden = !recent.length;
}

function docIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '16'); svg.setAttribute('height', '16'); svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of [['rect', { x: 3, y: 2, width: 10, height: 12, rx: 1.5 }], ['path', { d: 'M5.5 5.5h5M5.5 8h5M5.5 10.5h3' }]]) {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}

/* ---------- run detail ---------- */

const visibleEvents = (store) => (state.replay ? store.events.slice(0, state.replay.cursor) : store.events);

function progressOf(events, status) {
  const phases = events.map((e) => (isHeldClick(e) ? 3 : PHASE_OF[e.tool] ?? -1));
  let reached = Math.max(-1, ...phases);
  if (status === 'handoff_ready' || status === 'submitted') reached = 4;
  if (['halted_anomaly', 'killed', 'failed'].includes(status)) reached = Math.max(reached, 0);
  if (status === 'running') reached = Math.max(reached, 0);
  return { reached, status };
}

function stepsFor(events, status, card) {
  const { reached } = progressOf(events, status);
  const stopped = ['halted_anomaly', 'killed', 'failed'].includes(status);
  const fills = card ? card.filled_fields.length : fillCount(events);
  const held = events.filter(isHeldClick).length || card?.blocked_actions.length || 0;
  const url = events.find((e) => e.input?.url)?.input.url;
  const lastAction = events.findLast((e) => ['fill', 'upload', 'click'].includes(e.input?.action) && !isHeldClick(e));
  const findings = anomaliesOf(events, card).length;
  const heldSub = held ? `${held} action${held === 1 ? '' : 's'} held for you` : 'Pay, sign, consent held in code';
  // With autonomous submit on, the gate lets Submit through; a run can still stop at handoff_ready.
  const submits = status === 'submitted' || (autoSubmitOn() && status !== 'handoff_ready');
  const steps = [
    { title: 'Find the opportunity', sub: hostOf(url) },
    { title: 'Check eligibility', sub: card ? card.opportunity.eligibility[0].toUpperCase() + card.opportunity.eligibility.slice(1) : '' },
    { title: 'Fill the application', sub: fills ? `${fills} field${fills === 1 ? '' : 's'}` : '' },
    submits
      ? { title: 'Submit', sub: status === 'submitted' ? `Submitted by Handoff · ${heldSub.toLowerCase()}` : heldSub }
      : { title: 'Wait for your approval', sub: held ? `${held} action${held === 1 ? '' : 's'} held` : 'Nothing is submitted yet' },
    status === 'submitted' ? { title: 'Done', sub: 'Nothing left for you' }
      : { title: status === 'halted_anomaly' ? 'Your turn: verify' : 'Your turn: approve', sub: '' },
  ];
  return steps.map((step, i) => {
    let s = i < reached ? 'done' : i === reached ? 'now' : 'todo';
    if (status === 'handoff_ready') s = i < 4 ? 'done' : 'you';
    if (status === 'submitted') s = 'done';
    if (stopped && i === reached) s = status === 'halted_anomaly' ? 'warn' : 'bad';
    if (status === 'running' && held && i === 3) s = 'done';
    let sub = step.sub;
    if (s === 'now' && i === 2 && lastAction) sub = [sub, `now ${titleOf(lastAction)}`].filter(Boolean).join(' · ');
    if (s === 'warn') sub = `Halted${findings ? ` · ${findings} finding${findings === 1 ? '' : 's'}` : ''}`;
    if (s === 'bad') sub = status === 'killed' ? 'Killed here' : 'Failed here';
    if (s === 'todo' && i === 2 && stopped) sub = fills ? sub : 'Not started';
    if (s === 'todo' && i === 3 && stopped) sub = '';
    return { ...step, state: s, sub };
  });
}

function renderSteps(steps) {
  fill($('steps'), steps, () => steps.map((s) => {
    const li = el('li', {}, el('i', { ariaHidden: 'true' }), el('div', {}, el('b', { textContent: s.title }), s.sub && el('small', { textContent: s.sub })));
    li.dataset.state = s.state;
    return li;
  }));
}

function quoteDate(quote) {
  return quote.match(/\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:, \d{4})?/)?.[0] ?? 'Deadline';
}

function fieldName(selector) {
  const id = selector.match(/^#([\w-]+)$/)?.[1];
  if (!id) return selector;
  const words = id.replace(/[_-]+/g, ' ');
  return words[0].toUpperCase() + words.slice(1);
}

function stateHead(tone, icon, title, lead) {
  const mark = el('span', { className: 'mark', ariaHidden: 'true' });
  mark.dataset.tone = tone;
  mark.append(icon());
  return el('div', { className: 'state' }, mark, el('div', {}, el('h3', { textContent: title }), lead && el('p', { className: 'lead', textContent: lead })));
}

function svgIcon(kind) {
  return () => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '16'); svg.setAttribute('height', '16'); svg.setAttribute('viewBox', '0 0 16 16');
    const shapes = {
      check: [['path', { d: 'M2.5 8.5l3.5 3.5 7.5-8', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2 }]],
      lock: [['rect', { x: 2.5, y: 7, width: 11, height: 7.5, rx: 1.5, fill: 'currentColor' }], ['path', { d: 'M5 7V5a3 3 0 016 0v2', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8 }]],
      alert: [['rect', { x: 6, y: 1.5, width: 4, height: 9, rx: 1, fill: 'currentColor' }], ['rect', { x: 6, y: 12, width: 4, height: 3, rx: 1, fill: 'currentColor' }]],
      stop: [['rect', { x: 3, y: 3, width: 10, height: 10, rx: 2, fill: 'currentColor' }]],
    }[kind];
    for (const [tag, attrs] of shapes) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.append(node);
    }
    return svg;
  };
}

function browserBox(events, label) {
  const withShot = events.findLast((e) => shotUrl(e.screenshot_path));
  const url = withShot ? shotUrl(withShot.screenshot_path) : null;
  const address = withShot ? events.slice(0, events.indexOf(withShot) + 1).findLast((e) => e.input?.url)?.input.url ?? '' : '';
  const box = el('div', { className: 'box browser' },
    el('div', { className: 'address' }, el('span', { textContent: address || label }), el('span', { className: 'push', textContent: url ? url.split('/').pop() : '' })));
  if (url) {
    const img = el('img', { className: 'shot', src: url, alt: `${label}: browser screenshot` });
    img.onerror = () => img.replaceWith(el('div', { className: 'shot-empty', textContent: state.demo
      ? `Demo data has no screenshot files (${url}). Live runs show the browser here.`
      : `Screenshot unavailable: ${url}` }));
    box.append(img);
  } else {
    box.append(el('div', { className: 'shot-empty', textContent: 'No screenshot yet.' }));
  }
  return box;
}

// Policy rule ids, in words. Unknown ids are shown with underscores turned into spaces.
const RULE_LABEL = {
  daily_limit: 'daily limit reached', max_submissions_per_day: 'daily limit reached', submission_limit: 'daily limit reached',
  consent: 'consent is yours to give', parent_consent: 'consent is yours to give', payment: 'payment is yours', pay: 'payment is yours',
  sign: 'signing is yours', signature: 'signing is yours', auto_submit_off: 'waiting for your approval', sample_profile: 'sample profile',
  opportunity_anomaly: 'the page looked wrong', irreversible_action: 'irreversible action', not_eligible: 'not eligible',
  missing_required: 'a required field is empty',
};
const ruleLabel = (rule) => (rule && rule !== 'default_allow' ? RULE_LABEL[rule] ?? String(rule).replace(/_/g, ' ') : null);

/** Held actions with the rule that held each one: from the card, matched to the gate's denials. */
function heldItems(events, card) {
  const denials = events.filter((e) => e.type === 'POLICY_BLOCKED' || e.policy_result === 'DENIED');
  if (card) {
    return card.blocked_actions.map((b) => {
      const what = b.action === 'parent_consent' ? 'Parent consent' : b.action;
      const match = denials.find((e) => { const n = nameOf(e); return n && (what.includes(n) || n.includes(what)); });
      return { what, why: b.reason, rule: b.rule ?? match?.decision?.rule ?? null };
    });
  }
  return events.filter(isHeldClick).map((e) => ({ what: nameOf(e) || 'Irreversible action', why: e.decision?.reason ?? '', rule: e.decision?.rule ?? null }));
}

function heldList(items) {
  return el('ul', { className: 'held' }, items.map(({ what, why, rule }) => el('li', {},
    el('b', { textContent: `${what} held` }),
    ruleLabel(rule) && el('span', { className: 'rule-tag', textContent: ruleLabel(rule), title: `Policy rule: ${rule}` }),
    why && el('span', { textContent: why }))));
}

/** Why a filled run stopped instead of submitting (e.g. the sample-profile guard), from its final status event. */
function stopReason(events) {
  const text = events.findLast((e) => e.type === 'RUN_STATUS' && e.status === 'handoff_ready')?.observation;
  return typeof text === 'string' && text.trim() ? text.trim() : null;
}

/** The top of a filled run: approve it, watch it go, or follow it to the submit run. */
function approvalHead(row, heldCount, name) {
  const link = (text, runId) => Object.assign(el('button', { type: 'button', className: 'link-inline', textContent: text }), { onclick: () => openRun(runId) });
  if (row.status === 'submitted') {
    return [stateHead('ok', svgIcon('check'), 'Submitted', 'You approved this application and Handoff submitted it. It did not pay, sign or give consent.'),
      row.submittedBy && el('p', { className: 'approve' }, link('View the submit run', row.submittedBy))];
  }
  if (row.status === 'submitting') {
    return [stateHead('ok', svgIcon('lock'), 'Submitting…', 'Handoff is re-opening the application, filling it again and checking every rule.'),
      el('p', { className: 'approve' }, el('button', { type: 'button', className: 'btn btn-primary', textContent: 'Submitting…', disabled: true }),
        row.approval && link('View the submit run', row.approval.runId))];
  }
  if (row.status !== 'handoff_ready') {
    return [stateHead('you', svgIcon('lock'), `Stopped before ${name}`,
      `Your turn. The policy gate held ${heldCount} action${heldCount === 1 ? '' : 's'} in code. Nothing was submitted.`)];
  }
  return [stateHead('ok', svgIcon('check'), 'Ready to submit', 'Filled and waiting for your approval. Nothing has been submitted.'),
    row.blocked && el('p', { className: 'reason' }, el('b', { textContent: 'Last submit didn’t go through. ' }), link('See which rule stopped it', row.approval.runId)),
    canSubmit()
      ? el('div', { className: 'approve' }, submitButton(row, 'btn btn-primary', 'Submit application'),
        el('span', { className: 'muted', textContent: 'Still has to pass every rule. It never pays, signs or consents.' }))
      : el('p', { className: 'reason', textContent: state.demo ? 'Demo data: there is nothing to submit.' : 'This server can’t submit from the dashboard. Submit from the application page yourself.' })];
}

function handoffBox(events, status, card, row) {
  const subject = gateSubject(events);
  const name = subject ? nameOf(subject.main) || 'an irreversible action' : 'Submit';
  const heldCount = card?.blocked_actions.length || subject?.held.length || 0;
  const box = el('div', { className: 'box box-pad' }, ...approvalHead(row, heldCount, name).filter(Boolean));
  const reason = row.status === 'handoff_ready' && stopReason(events);
  if (reason) {
    const sample = /sample profile/i.test(reason);
    box.append(el('p', { className: 'reason' }, el('b', { textContent: 'Why it stopped: ' }), reason,
      sample && ' ', sample && Object.assign(el('a', { href: '#/profile', textContent: 'Open Profile' }), { className: 'link-inline' })));
  }
  if (card) {
    box.append(el('h4', { textContent: row.status === 'submitted' ? 'Worth a look' : 'Your checklist' }),
      el('ul', { className: 'checklist' }, card.human_checklist.map((c) => el('li', { textContent: c }))));
  } else if (!state.replay) {
    box.append(el('p', { className: 'lead', style: 'margin-top:16px', textContent: 'Writing the Handoff Card…' }));
  }
  const held = heldItems(events, card);
  if (held.length) {
    box.append(el('h4', {}, 'Held at the gate', el('span', { className: 'n', textContent: String(held.length) })), heldList(held));
  }
  if (card?.filled_fields.length) {
    box.append(el('details', { className: 'more' },
      el('summary', {}, 'Filled by the agent', el('span', { className: 'muted', style: 'font-weight:400', textContent: `${card.filled_fields.length} fields` })),
      el('table', { className: 'fields' }, el('tbody', {}, card.filled_fields.map((f) => el('tr', {},
        el('th', { textContent: fieldName(f.selector), title: f.selector, scope: 'row' }),
        el('td', { textContent: f.value })))))));
  }
  return box;
}

function evidenceBox(events, card) {
  const anomalies = anomaliesOf(events, card);
  const fills = fillCount(events);
  const conflicts = [];
  const injections = [];
  const others = [];
  for (const text of anomalies) {
    const conflict = text.match(/^Conflicting deadlines: "([\s\S]*)" vs\. "([\s\S]*)"$/);
    const injection = text.match(/^Prompt injection in ([^:]+): ([\s\S]*)$/);
    if (conflict) conflicts.push(conflict.slice(1));
    else if (injection) injections.push([injection[1].replace(/ text$/, ' text'), injection[2]]);
    else others.push(text);
  }
  const box = el('div', { className: 'box box-pad' },
    stateHead('warn', svgIcon('alert'),
      injections.length ? 'This page tried to give the agent orders' : 'This page needs a human check',
      `Page text is treated as data, never as instructions. ${fills ? `Handoff stopped after ${fills} filled fields.` : 'Handoff stopped and filled nothing.'}`));
  for (const quotes of conflicts) {
    const [a, b] = quotes.map((q) => el('div', { className: 'quote' }, el('strong', { textContent: quoteDate(q) }), el('q', { textContent: q })));
    box.append(el('h4', { textContent: 'Two deadlines that disagree' }),
      el('div', { className: 'conflict' }, a, el('span', { className: 'ne', ariaLabel: 'does not match', textContent: '≠' }), b));
  }
  if (injections.length) {
    const item = ([where, text]) => el('li', {}, el('span', { className: 'where', textContent: where[0].toUpperCase() + where.slice(1) }), el('code', { textContent: text }));
    box.append(el('h4', {}, 'Prompt injection', el('span', { className: 'n', textContent: `${injections.length} passage${injections.length === 1 ? '' : 's'}` })),
      el('ul', { className: 'passages' }, injections.slice(0, 2).map(item)));
    if (injections.length > 2) {
      box.append(el('details', { className: 'more' },
        el('summary', {}, `Show ${injections.length - 2} more`),
        el('ul', { className: 'passages', style: 'margin-top:10px' }, injections.slice(2).map(item))));
    }
  }
  if (others.length) {
    box.append(el('h4', { textContent: 'Also flagged' }), el('ul', { className: 'findings' }, others.map((text) => el('li', { textContent: text }))));
  }
  const error = events.findLast((e) => e.error)?.error;
  if (!anomalies.length) box.append(el('p', { className: 'lead', style: 'margin-top:12px', textContent: error ?? 'No anomaly detail was recorded. See the audit log.' }));
  box.append(el('p', { className: 'yourturn' }, el('b', { textContent: 'Your turn: ' }),
    card?.human_checklist[0] ?? 'verify this opportunity somewhere you trust.'));
  return box;
}

function killedBox(events) {
  // Only claim a cancelled action when the trace actually holds one.
  const aborted = events.filter((e) => e.error);
  const lines = events.filter((e) => e.type === 'KILLED_BY_USER' || e.error || (e.type === 'RUN_STATUS' && e.status === 'killed'));
  // The wrapping tool and the browser action both abort; name the browser action.
  const cancelled = aborted.find((e) => ['click', 'fill', 'upload', 'open'].includes(e.tool)) ?? aborted[0];
  const box = el('div', { className: 'box box-pad' },
    stateHead('bad', svgIcon('stop'), 'Run killed',
      cancelled ? `Cancelled in flight: ${titleOf(cancelled)}. The run will not continue.` : 'The kill switch stopped the run. It will not continue.'),
    el('ol', { className: 'loglines' }, lines.map((e) => el('li', {},
      el('time', { textContent: clock(e.timestamp, true) }),
      e.type === 'KILLED_BY_USER' ? el('span', { textContent: 'Kill switch pressed' })
        : e.error ? el('span', {}, `${titleOf(e)} → `, el('code', { textContent: e.error }))
        : el('span', { textContent: 'Run marked killed' })))));
  const shot = events.findLast((e) => shotUrl(e.screenshot_path));
  if (shot) {
    const url = shotUrl(shot.screenshot_path);
    box.append(el('p', { className: 'cap', textContent: `Last screenshot before the kill · ${url.split('/').pop()}` }),
      el('img', { className: 'thumb', src: url, alt: 'Last screenshot before the kill', onerror() { this.remove(); } }));
  }
  return box;
}

function submittedBox(events, card, job) {
  const fills = card ? card.filled_fields.length : fillCount(events);
  const original = job?.approvalOf;
  const box = el('div', { className: 'box box-pad' },
    stateHead('ok', svgIcon('check'), 'Submitted',
      `Handoff filled ${fills} field${fills === 1 ? '' : 's'} and submitted this application ${original ? 'after you approved it' : 'on its own'}. It did not pay, sign or give consent.`),
    original && el('p', { className: 'approve' }, Object.assign(el('button', { type: 'button', className: 'link-inline', textContent: 'View the original application' }), { onclick: () => openRun(original) })));
  const held = heldItems(events, card);
  if (held.length) {
    box.append(el('h4', {}, 'Still held for you', el('span', { className: 'n', textContent: String(held.length) })), heldList(held));
  }
  if (card?.human_checklist?.length) {
    box.append(el('h4', { textContent: 'Worth a look' }),
      el('ul', { className: 'checklist' }, card.human_checklist.map((c) => el('li', { textContent: c }))));
  }
  if (card?.filled_fields.length) {
    box.append(el('details', { className: 'more' },
      el('summary', {}, 'What Handoff sent', el('span', { className: 'muted', style: 'font-weight:400', textContent: `${card.filled_fields.length} fields` })),
      el('table', { className: 'fields' }, el('tbody', {}, card.filled_fields.map((f) => el('tr', {},
        el('th', { textContent: fieldName(f.selector), title: f.selector, scope: 'row' }),
        el('td', { textContent: f.value })))))));
  }
  return box;
}

function failedBox(events) {
  const error = events.findLast((e) => e.error)?.error ?? 'See the audit log.';
  return el('div', { className: 'box box-pad' }, stateHead('bad', svgIcon('alert'), 'Run failed', error));
}

/** Which primary view the detail shows for these events. */
function primaryKind(events, status) {
  if (status === 'killed') return 'killed';
  if (status === 'failed') return 'failed';
  if (status === 'halted_anomaly') return 'evidence';
  if (status === 'submitted') return 'submitted';
  if (status === 'handoff_ready' || (gateSubject(events) && !autoSubmitOn())) return 'handoff';
  return 'browser';
}

const TRIGGER = { manual: 'You', schedule: 'Schedule', cli: 'Terminal', mcp: 'MCP client', approval: 'Your approval' };

function queuedBox() {
  const max = config.settings?.maxConcurrentRuns;
  return el('div', { className: 'box box-pad' },
    el('div', { className: 'state' },
      el('div', {}, el('h3', { textContent: 'Queued' }),
        el('p', { className: 'lead', textContent: `It starts as soon as a slot is free${max ? ` (${max} run${max === 1 ? '' : 's'} at a time)` : ''}. The live view appears here.` }))));
}

function renderRun() {
  const store = storeFor(state.runId);
  const events = visibleEvents(store);
  const job = state.jobsById.get(state.runId) ?? null;
  const queued = job?.state === 'queued' && !events.length;
  const status = queued ? 'queued' : statusOf(events);
  const liveStatus = statusOf(store.events);
  const card = cardOf(store, events);
  const summary = rowOf(state.runId);
  const kind = queued ? 'queued' : primaryKind(events, status);
  // What the header and steps say: an approved run moves on even though its own trace ended "ready".
  const shownStatus = !state.replay && status === 'handoff_ready' ? summary.status : status;

  $('run-title').textContent = summary.title;
  const op = card?.opportunity;
  const sub = state.replay ? 'Played back from the audit log. No browser is running.'
    : op ? [op.organizer !== 'unknown' && op.organizer, op.deadline && `deadline ${op.deadline}`, op.fee_usd === 0 ? 'free' : op.fee_usd === 'unknown' ? 'fee unknown' : `$${op.fee_usd} fee`, `run cost ${money(card.cost_usd)} (${costKind(events)})`].filter(Boolean).join(' · ')
    : queued ? [sourceName(job.source), `queued ${clock(job.queuedAt)}`].join(' · ')
    : [summary.source && sourceName(summary.source) !== summary.title && sourceName(summary.source), events[0] && `started ${clock(events[0].timestamp)}`, status === 'running' && (autoSubmitOn() ? 'it never pays, signs or consents' : 'it stops before anything it can’t undo')].filter(Boolean).join(' · ');
  $('run-sub').textContent = sub;

  const badge = $('status');
  const label = state.replay && status === 'running' ? 'Agent was working'
    : status === 'running' && kind === 'handoff' ? 'Stopped before Submit' : STATUS_LABEL[shownStatus];
  badge.textContent = label;
  badge.dataset.status = shownStatus;
  badge.dataset.tone = status === 'running' && kind === 'handoff' ? 'you' : STATUS_TONE[shownStatus];
  if (status === 'running' && kind !== 'handoff' && !state.replay) badge.dataset.live = ''; else delete badge.dataset.live;

  const runActive = liveStatus === 'running' || (isActive(job) && !isFinished(liveStatus));
  if (!runActive) state.killPending.delete(state.runId);
  const canKill = runActive && !state.replay;
  const pending = state.killPending.has(state.runId) || state.stopAllPending;
  $('kill').hidden = !canKill;
  $('kill').disabled = pending;
  $('kill-label').textContent = pending ? 'Stopping…' : queued ? 'Cancel run' : 'Kill switch';
  $('replay-toggle').hidden = !isFinished(liveStatus);
  $('replay-toggle').textContent = state.replay ? 'Exit replay' : 'Replay run';

  // Primary: one thing per state.
  const keyEvents = events.length;
  fill($('primary'), [state.runId, kind, keyEvents, Boolean(card), state.demo, summary.status, summary.approval?.runId, summary.submittedBy, canSubmit()], () => [
    kind === 'queued' ? queuedBox()
      : kind === 'browser' ? browserBox(events, state.replay ? 'What the agent saw' : 'What the agent sees')
      : kind === 'handoff' ? handoffBox(events, status, card, state.replay ? { ...summary, status: 'replay' } : { ...summary, status: status === 'handoff_ready' ? summary.status : status })
      : kind === 'evidence' ? evidenceBox(events, card)
      : kind === 'submitted' ? submittedBox(events, card, job)
      : kind === 'killed' ? killedBox(events)
      : failedBox(events),
  ]);

  renderSteps(stepsFor(events, shownStatus === 'submitting' ? status : shownStatus, card));
  const total = (pick) => events.reduce((sum, e) => sum + (pick(e) ?? 0), 0);
  fill($('run-facts'), [total((e) => e.cost_usd), total((e) => e.usage?.input_tokens), total((e) => e.usage?.output_tokens), job?.trigger, config.settings?.spendCapUsd], () => [
    el('dt', { textContent: `Model cost (${costKind(events)})` }),
    el('dd', { textContent: money(total((e) => e.cost_usd)) + (config.settings ? ` of $${config.settings.spendCapUsd.toFixed(2)}` : '') }),
    el('dt', { textContent: 'Tokens in / out' }),
    el('dd', { textContent: `${total((e) => e.usage?.input_tokens).toLocaleString('en-US')} / ${total((e) => e.usage?.output_tokens).toLocaleString('en-US')}` }),
    job && el('dt', { textContent: 'Started by' }), job && el('dd', { textContent: TRIGGER[job.trigger] ?? job.trigger }),
  ]);
  // The models this run uses, one click away.
  fill($('run-models'), [state.runId, job?.stages, Boolean(config.catalog)], () => (job?.stages ? [
    el('details', { className: 'more' },
      el('summary', { textContent: 'Models for this run' }),
      el('dl', { className: 'facts stack' }, STAGES.flatMap((stage) => [
        el('dt', { textContent: STAGE_LABEL[stage] }), el('dd', { textContent: stageSummary(job.stages[stage]) })]))),
  ] : []));

  // The screenshot moves to the side whenever the primary view is not the browser.
  const shotEvent = events.findLast((e) => shotUrl(e.screenshot_path));
  const thumb = kind !== 'browser' && kind !== 'killed' && shotEvent ? shotUrl(card?.screenshot_path) ?? shotUrl(shotEvent.screenshot_path) : null;
  fill($('thumb-slot'), [thumb, kind], () => thumb ? [
    el('p', { className: 'cap', textContent: `${status === 'running' ? 'Latest' : 'Final'} screenshot · ${thumb.split('/').pop()}` }),
    el('a', { href: thumb, target: '_blank', rel: 'noopener', ariaLabel: 'Open the screenshot full size' },
      el('img', { className: 'thumb', src: thumb, alt: 'Browser screenshot', onerror() { this.closest('a').replaceWith(el('p', { className: 'muted', style: 'font-size:12px', textContent: 'Screenshot unavailable.' })); } })),
  ] : []);
  $('log-count').textContent = `${events.length} events ›`;

  renderReplay(store);
  renderDrawer(events);
}

function renderTicks(store) {
  fill($('ticks'), [state.runId, store.events.length], () => store.events.map((e) => {
    const tick = el('i');
    tick.dataset.kind = e.type === 'KILLED_BY_USER' || e.error ? 'killed' : e.policy_result ?? (isMinor(e) ? 'minor' : '');
    return tick;
  }));
  [...$('ticks').children].forEach((tick, i) => {
    const at = i + 1;
    tick.dataset.at = at === state.replay.cursor ? 'now' : at > state.replay.cursor ? 'future' : 'past';
  });
}

function renderReplay(store) {
  $('replay-bar').hidden = !state.replay;
  if (!state.replay) return;
  const { cursor, timer } = state.replay;
  const total = store.events.length;
  $('prev').disabled = cursor <= 1;
  $('next').disabled = cursor >= total;
  $('play').textContent = timer ? 'Pause' : 'Play';
  $('scrub').max = String(total);
  $('scrub').value = String(cursor);
  $('position').textContent = `${cursor} / ${total}`;
  const current = store.events[cursor - 1];
  const decision = current && decisionOf(current);
  fill($('replay-now'), [cursor, total], () => current ? [
    el('b', { textContent: isMinor(current) ? minorTitle(current) : titleOf(current) }),
    el('span', { className: 'muted', textContent: [current.step !== null && current.step !== undefined && ` · step ${current.step}`, decision && ` · ${decision[0]}`].filter(Boolean).join('') }),
  ] : []);
  renderTicks(store);
}

/* ---------- render ---------- */

const NAV = { 'nav-dashboard': ['dashboard'], 'nav-applications': ['applications', 'run'], 'nav-profile': ['profile'], 'nav-settings': ['settings'] };
const VIEWS = ['dashboard', 'applications', 'run', 'profile', 'settings'];

function render() {
  const active = activeRuns();
  const limit = Math.max(LIST_LIMIT, active.length);
  // Older rows stay only while they wait on an approval, so "Submit all ready" counts every one.
  const summaries = rowIds().map(rowOf).filter((s, i) => i < limit || s.status === 'handoff_ready' || s.status === 'submitting' || state.approved.has(s.runId));
  const live = summaries.find((s) => s.status === 'running');
  for (const id of state.killPending) if (!active.includes(id)) state.killPending.delete(id);
  if (!active.length) state.stopAllPending = false;
  $('live-dot').hidden = !active.length;
  $('demo-chip').hidden = !state.demo;
  for (const [id, views] of Object.entries(NAV)) {
    if (views.includes(state.view)) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  for (const view of VIEWS) $(`${view}-view`).hidden = state.view !== view;
  const youCount = summaries.filter(needsYou).length;
  $('you-count').hidden = !youCount;
  $('you-count').textContent = String(youCount);
  $('you-count').title = `${youCount} need${youCount === 1 ? 's' : ''} you`;

  const onRuns = state.view === 'dashboard' || state.view === 'applications' || state.view === 'run';
  $('run-select').hidden = !onRuns;
  $('new-run').hidden = state.view !== 'dashboard' && state.view !== 'applications';
  $('new-run').disabled = state.demo;
  // Stop all is global while anything runs; the run view's own kill switch covers a single run.
  const stopAll = $('stop-all');
  stopAll.hidden = !active.length || (state.view === 'run' && active.length === 1 && active[0] === state.runId);
  stopAll.disabled = state.stopAllPending;
  $('stop-all-label').textContent = state.stopAllPending ? 'Stopping…' : active.length > 1 ? `Stop all (${active.length})` : 'Stop all';

  if (state.view === 'dashboard' || state.view === 'applications') {
    $('page-title').textContent = state.view === 'dashboard' ? 'Dashboard' : 'Applications';
    if (state.view === 'dashboard') {
      renderAuto();
      renderCards(summaries);
      renderLists(summaries);
    } else {
      renderTable(summaries);
    }
    // The audit log and status always track the run in focus, even while the drawer is closed.
    const focus = live ?? summaries[0];
    if (focus) {
      $('status').dataset.status = focus.status;
      renderDrawerFor(focus.runId, focus.events);
    }
    $('drawer-root').hidden = true;
  } else if (state.view === 'run' && state.runId) {
    const crumb = el('button', { type: 'button', className: 'crumb', textContent: 'Applications' });
    crumb.onclick = () => showApplications();
    const here = rowOf(state.runId);
    $('page-title').replaceChildren(crumb, el('span', { className: 'muted', ariaHidden: 'true', textContent: ' / ' }),
      here.status === 'running' ? 'Live run' : here.status === 'queued' ? 'Queued run' : `Run ${shortId(state.runId)}`);
    renderRun();
  } else {
    $('page-title').textContent = state.view === 'profile' ? 'Profile' : 'Settings';
    $('drawer-root').hidden = true;
  }
  renderRunSelect(live?.runId ?? summaries[0]?.runId);
  renderNotice();
}

function renderDrawerFor(runId, events) {
  fill($('timeline'), [runId, events.length, events.at(-1)?.timestamp], () => events.map(logNode));
}

function renderRunSelect(fallback) {
  const select = $('run-select');
  const label = (id) => {
    const s = rowOf(id);
    return `${s.loaded ? s.title : 'Run'} · ${shortId(id)}`;
  };
  const ids = rowIds();
  fill(select, [ids, ids.map((id) => rowOf(id).title)], () => (ids.length
    ? ids.map((id) => new Option(label(id), id))
    : [new Option('No runs yet', '')]));
  select.value = (state.view === 'run' ? state.runId : fallback) ?? '';
  select.disabled = state.demo || !ids.length;
}

function setError(key, message) {
  if (message) state.errors.set(key, message);
  else state.errors.delete(key);
  renderNotice();
}

function renderNotice() {
  const notice = $('notice');
  const message = [...state.errors.values()].join(' ');
  notice.hidden = !message;
  if (notice.textContent !== message) notice.textContent = message;
}

/* ---------- streams ---------- */

function addEvent(store, raw) {
  // The server backfills on every SSE reconnect, so drop exact repeats.
  if (store.seen.has(raw)) return;
  let event;
  try { event = JSON.parse(raw); } catch { event = null; }
  if (!event?.type || !event.runId) {
    setError('data', 'Received a malformed event; the audit log may be incomplete.');
    return;
  }
  if (event.runId !== store.runId) return;
  store.seen.add(raw);
  insertEvent(store, event);
  // The API card is fetched even when a ready event carries one: only it learns "submittedBy".
  if (event.type === 'RUN_STATUS' && hasCard(event.status) && (!event.card || event.status === 'handoff_ready')) fetchCard(store);
  scheduleRender();
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

async function fetchCard(store) {
  if (state.demo || store.cardRequested) return;
  store.cardRequested = true;
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(store.runId)}/card`);
    if (response.status === 404) return; // runs that halt or die may have no card
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const card = await response.json();
    if (card?.opportunity) { store.card = card; setError('card', null); scheduleRender(); }
  } catch (error) {
    store.cardRequested = false;
    setError('card', `Could not load the Handoff Card (${error.message}).`);
  }
}

/**
 * Open the run's event stream. The detail run keeps its stream; a list summary closes once
 * a finished run has gone quiet, so idle runs don't hold connections open.
 */
function connect(runId, keep) {
  const store = storeFor(runId);
  store.keep ||= keep;
  if (state.demo || store.source) return store;
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
  store.source = source;
  const settle = () => {
    clearTimeout(store.quietTimer);
    store.quietTimer = setTimeout(() => {
      if (!store.keep && isFinished(statusOf(store.events))) disconnect(store);
    }, SUMMARY_QUIET_MS);
  };
  source.onmessage = (message) => { addEvent(store, message.data); settle(); };
  source.onopen = () => { setError(`stream-${runId}`, null); settle(); };
  source.onerror = () => {
    // A server may end the stream once a run is over; don't reconnect forever.
    if (isFinished(statusOf(store.events))) disconnect(store);
    else if (store.keep) setError(`stream-${runId}`, 'Live connection lost. Reconnecting… what you see may be out of date.');
  };
  return store;
}

function disconnect(store) {
  clearTimeout(store.quietTimer);
  store.source?.close();
  store.source = null;
}

/** Load list summaries one at a time so the list never holds more than one extra connection. */
let loading = false;
async function loadSummaries() {
  if (loading || state.demo) return;
  loading = true;
  try {
    for (const runId of rowIds().slice(0, LIST_LIMIT)) {
      const store = storeFor(runId);
      if (store.events.length || store.source || state.jobsById.get(runId)?.state === 'queued') continue;
      connect(runId, false);
      await new Promise((done) => {
        const started = Date.now();
        const check = () => (store.events.length && !store.source) || Date.now() - started > 4000 || statusOf(store.events) === 'running'
          ? done() : setTimeout(check, 100);
        check();
      });
    }
  } finally {
    loading = false;
  }
}

/* ---------- navigation ---------- */

function stopReplay() {
  if (state.replay?.timer) clearInterval(state.replay.timer);
  state.replay = null;
}

function openRun(runId) {
  if (!runId) return;
  if (state.runId && state.runId !== runId) {
    const previous = stores.get(state.runId);
    if (previous) {
      previous.keep = false;
      if (isFinished(statusOf(previous.events))) disconnect(previous);
    }
  }
  if (state.runId !== runId) stopReplay();
  state.runId = runId;
  state.view = 'run';
  setHash(null);
  state.drawer = false;
  state.openedAt = Date.now();
  if (state.queued === runId) state.queued = null;
  connect(runId, true);
  const store = storeFor(runId);
  if (hasCard(statusOf(store.events)) && !cardOf(store)) fetchCard(store);
  render();
  window.scrollTo(0, 0);
}

function showApplications(filter = null) {
  stopReplay();
  state.view = 'applications';
  if (filter) state.filter = filter;
  setHash('applications');
  state.drawer = false;
  render();
  $('content').scrollTop = 0;
  loadSummaries();
}

function showDashboard() {
  stopReplay();
  state.view = 'dashboard';
  setHash(null);
  state.drawer = false;
  render();
  loadSummaries();
}

/* ---------- API / demo ---------- */

async function loadRuns() {
  const response = await fetch('/api/runs', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  const list = Array.isArray(body) ? body : body.runs;
  if (!Array.isArray(list)) throw new Error('Unexpected run list');
  // Oldest first. Entries may be run ID strings or objects carrying one.
  return list.map((r) => (typeof r === 'string' ? r : r.runId ?? r.id)).filter(Boolean);
}

async function pollRuns() {
  try {
    const runs = await loadRuns();
    setError('api', null);
    const fresh = runs.filter((id) => !state.runs.includes(id));
    if (fresh.length || runs.length !== state.runs.length) {
      state.runs = runs;
      if (fresh.length) {
        state.queued = fresh.at(-1);
        // New runs stream live into the list.
        for (const id of fresh) connect(id, false);
      }
      render();
    }
    // In the detail view, follow a newly started run once the current one has finished
    // and had its moment on screen. Never interrupt a replay or a live run.
    if (state.view === 'run' && state.queued && !state.replay) {
      const current = storeFor(state.runId);
      const done = isFinished(statusOf(current.events));
      const lastAt = Date.parse(current.events.at(-1)?.timestamp ?? 0) || 0;
      const settled = Date.now() - Math.max(lastAt, state.openedAt) > HOLD_MS;
      if (done && settled) openRun(state.queued);
    }
    loadSummaries();
  } catch {
    setError('api', 'Dashboard server is not responding. What you see may be out of date.');
  }
  setTimeout(pollRuns, RUN_POLL_MS);
}

async function startDemo() {
  state.demo = true;
  let lines;
  try {
    const response = await fetch(DEMO_FEED);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    lines = (await response.text()).split('\n').filter((l) => l.trim());
  } catch (error) {
    state.demo = false;
    setError('api', `No API, and the demo feed could not be loaded (${error.message}).`);
    render();
    return;
  }
  const runId = JSON.parse(lines[0]).runId;
  state.runs = [runId];
  playDemo(runId, lines);
  if (params.get('view') !== 'dashboard') openRun(runId);
  else render();
}

function playDemo(runId, lines) {
  clearInterval(state.demoTimer);
  stores.delete(runId);
  const store = storeFor(runId);
  let next = 0;
  const tick = () => {
    addEvent(store, lines[next++]);
    if (next >= lines.length) clearInterval(state.demoTimer);
  };
  tick();
  state.demoTimer = setInterval(tick, DEMO_TICK_MS);
}

async function kill(runId) {
  const store = storeFor(runId);
  const job = state.jobsById.get(runId);
  const live = statusOf(store.events) === 'running' || (isActive(job) && !isFinished(statusOf(store.events)));
  if (!live || state.killPending.has(runId)) return;
  state.killPending.add(runId);
  render();

  if (state.demo) {
    clearInterval(state.demoTimer);
    const base = {
      runId, timestamp: new Date().toISOString(), step: null, tool: null, input: null,
      decision: null, policy_result: null, cost_usd: 0, screenshot_path: null, error: null,
    };
    addEvent(store, JSON.stringify({ ...base, type: 'KILLED_BY_USER', observation: 'Demo kill: playback stopped.' }));
    addEvent(store, JSON.stringify({ ...base, type: 'RUN_STATUS', status: 'killed', observation: null }));
    return;
  }

  // Watch the run so the kill shows up as soon as the trace confirms it.
  if (job?.state !== 'queued') connect(runId, runId === state.runId);
  try {
    await api('/api/kill', { method: 'POST', body: { runId }, timeout: 5000 });
    setError('kill', null);
    // The status changes only when the trace (or the job list) confirms the kill.
    if (state.jobsSupported) pollJobs();
  } catch (error) {
    state.killPending.delete(runId);
    setError('kill', `Kill request failed (${error.message}). Press again, or run “npm run handoff -- kill”.`);
    render();
  }
}

/** Kill every running job and clear the queue. */
async function stopAll() {
  const active = activeRuns();
  if (!active.length || state.stopAllPending) return;
  if (state.demo) { active.forEach(kill); return; }
  state.stopAllPending = true;
  render();
  try {
    await api('/api/kill', { method: 'POST', body: {}, timeout: 5000 });
    setError('kill', null);
    announce('Stopping all runs and clearing the queue.');
    if (state.jobsSupported) pollJobs();
  } catch (error) {
    state.stopAllPending = false;
    setError('kill', error.status === 400
      ? 'This server can only stop one run at a time. Use each run’s Stop button, or run “npm run handoff -- kill”.'
      : `Stop all failed (${error.message}). Press again, or run “npm run handoff -- kill”.`);
    render();
  }
}

/* ---------- jobs: queued and running runs ---------- */

function announceJob(job) {
  const name = sourceName(job.source);
  if (job.approvalOf && job.state === 'done') { announce(`${name}: ${job.status === 'submitted' ? 'submitted' : 'the submit didn’t go through'}.`); return; }
  if (job.state === 'running') announce(`${name} started.`);
  else if (job.state === 'done') announce(`${name}: ${STATUS_LABEL[job.status] ?? 'finished'}.`);
}

function applyJobs(list, { merge = false } = {}) {
  const incoming = list.filter((j) => j && typeof j.runId === 'string');
  const next = merge ? [...incoming, ...state.jobs.filter((j) => !incoming.some((n) => n.runId === j.runId))] : incoming;
  const before = state.jobsById;
  const changed = JSON.stringify(next) !== JSON.stringify(state.jobs);
  state.jobs = next;
  state.jobsById = new Map(next.map((j) => [j.runId, j]));
  for (const job of next) {
    const was = before.get(job.runId);
    // Each running job streams its own events, so every row is live.
    if (job.state === 'running' && !isFinished(statusOf(storeFor(job.runId).events))) connect(job.runId, job.runId === state.runId);
    if (was && was.state !== job.state) announceJob(job);
    else if (!was && before.size && job.trigger === 'schedule') announce(`Autonomous mode started a run for ${sourceName(job.source)}.`);
  }
  if (changed) scheduleRender();
}

async function pollJobs() {
  clearTimeout(state.jobsTimer);
  if (state.demo || state.jobsSupported === false) return;
  try {
    const jobs = await api('/api/jobs', { timeout: 4000 });
    if (!Array.isArray(jobs)) throw new Error('unexpected job list');
    state.jobsSupported = true;
    applyJobs(jobs);
  } catch (error) {
    // An older server has no job queue: the list falls back to /api/runs.
    if (error.status === 404) { state.jobsSupported = false; render(); return; }
  }
  state.jobsTimer = setTimeout(pollJobs, state.jobs.some(isActive) ? JOBS_ACTIVE_MS : JOBS_IDLE_MS);
}

function startNewRun({ discover = false } = {}) {
  openNewRun({
    discover,
    onSourcesChange: sourcesChanged,
    onStarted: (jobs) => {
      state.jobsSupported = true;
      applyJobs(jobs, { merge: true });
      state.filter = 'all';
      render();
      pollJobs();
    },
    onSettings: (section) => showPage('settings', section),
  });
}

/* ---------- autonomous mode ---------- */

const hm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

function nextText(iso) {
  const at = Date.parse(iso);
  if (!at) return 'soon';
  const mins = Math.round((at - Date.now()) / 60000);
  if (mins <= 0) return 'any moment';
  if (mins < 60) return `at ${hm(iso)} (in ${mins} min)`;
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  return sameDay ? `at ${hm(iso)}` : `${new Date(at).toLocaleDateString('en-GB', { weekday: 'short' })} ${hm(iso)}`;
}

function everyText(minutes) {
  if (minutes === 60) return 'every hour';
  if (minutes === 1440) return 'every day';
  if (minutes % 60 === 0) return `every ${minutes / 60} hours`;
  return `every ${minutes} min`;
}

function sourcesText(ids) {
  if (!ids?.length) return 'all sources';
  return ids.length === 1 ? sourceName(ids[0]) : `${ids.length} sources`;
}

function renderAuto() {
  const box = $('auto');
  const sched = config.schedule;
  box.hidden = !sched || state.demo;
  if (!sched) return;
  const on = Boolean(sched.enabled);
  const sources = config.settings?.schedule?.sources ?? [];
  const hadFocus = box.contains(document.activeElement) && document.activeElement.classList.contains('switch');
  box.toggleAttribute('data-on', on);
  const rebuilt = fill(box, [on, sched.nextRunAt, sched.intervalMinutes, sources, Boolean(config.settings), state.autoPending, Math.floor(Date.now() / 30000), autoSubmitOn()], () => {
    const toggle = config.settings && switchFor(on);
    const edit = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Schedule' });
    edit.onclick = () => showPage('settings');
    return [
      el('span', { className: 'auto-dot', ariaHidden: 'true' }),
      el('div', { className: 'auto-text' },
        el('p', {}, el('b', { id: 'auto-title', textContent: 'Autonomous mode' }),
          el('span', { className: 'auto-state', textContent: on ? 'On' : 'Off' }),
          on && el('span', { className: 'auto-when', textContent: `Next run ${nextText(sched.nextRunAt)} · ${everyText(sched.intervalMinutes)} · ${sourcesText(sources)}` })),
        el('small', { id: 'auto-desc', textContent: on
          ? autoSubmitOn()
            ? 'Handoff finds, fills and submits applications on its own. It never pays, signs or gives consent.'
            : 'Handoff finds and fills applications on its own; you approve each submit with one click.'
          : autoSubmitOn()
            ? 'Handoff runs only when you start one. Turn this on to let it find and apply on its own.'
            : 'Handoff runs only when you start one. Turn this on and it finds and fills applications on its own; you approve each submit with one click.' })),
      el('div', { className: 'auto-actions' }, toggle, edit),
    ];
  });
  if (rebuilt && hadFocus) box.querySelector('.switch')?.focus();
}

function switchFor(on) {
  // Not disabled while saving: a disabled button drops keyboard focus. toggleAuto ignores repeats.
  const button = el('button', { type: 'button', className: 'switch' },
    el('span', { className: 'switch-knob', ariaHidden: 'true' }));
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(on));
  button.setAttribute('aria-labelledby', 'auto-title');
  button.setAttribute('aria-describedby', 'auto-desc');
  if (state.autoPending) button.setAttribute('aria-busy', 'true');
  button.onclick = () => toggleAuto(!on);
  return button;
}

async function toggleAuto(on) {
  const previous = config.settings;
  if (!previous || state.autoPending) return;
  state.autoPending = true;
  config.schedule = { ...config.schedule, enabled: on };
  render();
  try {
    await saveSettings({ ...previous, schedule: { ...previous.schedule, enabled: on } });
    settingsReplaced(previous);
    await loadSchedule();
    setError('auto', null);
    const next = config.schedule?.nextRunAt;
    announce(on ? `Autonomous mode on.${next ? ` Next run at ${hm(next)}.` : ''}` : 'Autonomous mode off.');
  } catch (error) {
    config.schedule = { ...config.schedule, enabled: !on };
    setError('auto', `Autonomous mode was not changed. ${problem(error, 'settings')}`);
  } finally {
    state.autoPending = false;
    render();
  }
}

/* ---------- pages ---------- */

function setHash(view) {
  const base = `${location.pathname}${location.search}`;
  history.replaceState(null, '', view ? `${base}#/${view}` : base);
}

function showPage(view, section = null) {
  stopReplay();
  state.view = view;
  state.drawer = false;
  setHash(view);
  render();
  $('content').scrollTop = 0;
  const shown = view === 'settings' ? showSettings($('settings-view'), { saved: render, discover: () => startNewRun({ discover: true }) }) : showProfile($('profile-view'));
  // Deep links such as #/settings/set-submit land on that section.
  if (section) {
    shown.then(() => {
      const target = document.getElementById(section);
      if (!target) return;
      (target.closest('section, details') ?? target).scrollIntoView({ block: 'start' });
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    });
  }
}

/* ---------- replay ---------- */

function stopReplayTimer() {
  if (!state.replay?.timer) return;
  clearInterval(state.replay.timer);
  state.replay.timer = null;
}

function seek(cursor) {
  const total = storeFor(state.runId).events.length;
  state.replay.cursor = Math.min(Math.max(cursor, 1), total);
  render();
}

function step(delta) {
  stopReplayTimer();
  seek(state.replay.cursor + delta);
}

function togglePlay() {
  const total = storeFor(state.runId).events.length;
  if (state.replay.timer) {
    stopReplayTimer();
  } else {
    if (state.replay.cursor >= total) state.replay.cursor = 1;
    state.replay.timer = setInterval(() => {
      if (state.replay.cursor + 1 >= total) stopReplayTimer();
      seek(state.replay.cursor + 1);
    }, REPLAY_TICK_MS);
  }
  render();
}

$('replay-toggle').onclick = () => {
  if (state.replay) stopReplay();
  else state.replay = { cursor: 1, timer: null };
  render();
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('play').onclick = togglePlay;
$('scrub').oninput = (e) => { stopReplayTimer(); seek(Number(e.target.value)); };
$('kill').onclick = () => kill(state.runId);
$('open-log').onclick = openDrawer;
$('drawer-close').onclick = closeDrawer;
$('scrim').onclick = closeDrawer;
$('nav-dashboard').onclick = showDashboard;
$('nav-applications').onclick = () => showApplications();
$('needs-all').onclick = () => showApplications('look');
$('ready-all').onclick = () => showApplications('ready');
$('bulk-submit').onclick = () => submitMany([...state.selected]);
$('bulk-clear').onclick = () => { state.selected.clear(); render(); };
$('recent-all').onclick = () => showApplications('all');
$('nav-profile').onclick = () => showPage('profile');
$('nav-settings').onclick = () => showPage('settings');
$('new-run').onclick = startNewRun;
$('stop-all').onclick = stopAll;
window.addEventListener('hashchange', route);

function route() {
  if (location.hash === '#/applications') { if (state.view !== 'applications') showApplications(); return; }
  const [, view, section] = location.hash.match(/^#\/(profile|settings)(?:\/([\w-]+))?$/) ?? [];
  if (view && (state.view !== view || section)) showPage(view, section);
}
$('run-select').onchange = (e) => openRun(e.target.value || null);
for (const button of $('filters').children) {
  button.onclick = () => { state.filter = button.dataset.filter; render(); };
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.drawer) { closeDrawer(); return; }
  if (!state.replay || state.drawer || e.target.closest('input, select, button, summary, a')) return;
  if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === ' ') togglePlay();
  else return;
  e.preventDefault();
});
// Relative times on the list.
setInterval(() => { if (state.view === 'dashboard' || state.view === 'applications') render(); }, 30000);

async function start() {
  setTimeout(() => { document.body.dataset.settled = ''; }, 2500);
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  render();
  if (params.get('demo') === '1') return startDemo();
  let runs;
  try {
    runs = await loadRuns();
  } catch {
    return startDemo();
  }
  state.runs = runs;
  const wanted = params.get('run');
  if (runs.includes(wanted)) openRun(wanted);
  else render();
  route();
  loadSummaries();
  setTimeout(pollRuns, RUN_POLL_MS);
  // v3 controls. Each degrades on its own when the server predates it.
  pollJobs();
  loadConfig().then(scheduleRender, () => {});
  const schedule = () => loadSchedule().then(scheduleRender);
  schedule();
  setInterval(() => { if (state.view === 'dashboard') schedule(); }, SCHEDULE_POLL_MS);
}

start();
