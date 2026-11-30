// Handoff dashboard. Everything from the API is untrusted page data:
// render it with textContent only, never as HTML.

const DEMO_FEED = '/fixtures/sample-events.jsonl';
const DEMO_TICK_MS = 900;
const REPLAY_TICK_MS = 1200;
const RUN_POLL_MS = 3000;
// A real run reaches the gate and finishes within milliseconds. Keep its stopped
// state on screen this long before following a run that started right behind it.
const HOLD_MS = 13000;
// A finished run's summary stream is closed once it has been quiet this long.
const SUMMARY_QUIET_MS = 700;
const LIST_LIMIT = 8;

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const STATUS_LABEL = {
  idle: 'Waiting',
  running: 'Working',
  handoff_ready: 'Ready for you',
  halted_anomaly: 'Halted · check page',
  killed: 'Killed',
  failed: 'Failed',
};
const STATUS_TONE = {
  idle: '', running: 'info', handoff_ready: 'you', halted_anomaly: 'warn', killed: 'bad', failed: 'bad',
};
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
  killPending: null, // runId
  drawer: false,
  queued: null,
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
const hasCard = (status) => status === 'handoff_ready' || status === 'halted_anomaly';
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

/* ---------- formatting ---------- */

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Rebuild a node only when its content changes, so scroll, <details> and focus survive. */
function fill(view, key, build) {
  const next = JSON.stringify(key);
  if (view.dataset.key === next) return false;
  view.dataset.key = next;
  view.replaceChildren(...(build() ?? []).filter(Boolean));
  return true;
}

function chip(status, text = STATUS_LABEL[status] ?? status) {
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
    return ['Model call', money(event.cost_usd), u && `${u.input_tokens} → ${u.output_tokens} tokens`].filter(Boolean).join(' · ');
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

const FILTERS = {
  all: () => true,
  progress: (s) => s.status === 'running' || s.status === 'idle',
  you: (s) => s.status === 'handoff_ready' || s.status === 'halted_anomaly',
  stopped: (s) => s.status === 'killed' || s.status === 'failed',
};

function progressBar(summary) {
  const { reached, status } = progressOf(summary.events, summary.status);
  const bar = el('div', { className: 'bar' });
  for (let i = 0; i < 4; i++) {
    const seg = el('i');
    let s = i < reached ? 'done' : i === reached ? 'now' : '';
    if (status === 'handoff_ready') s = 'done';
    if (i === reached && status === 'halted_anomaly') s = 'warn';
    if (i === reached && (status === 'killed' || status === 'failed')) s = 'bad';
    seg.dataset.state = s;
    bar.append(seg);
  }
  return bar;
}

function progressLabel(summary) {
  const { status, filled, held } = summary;
  if (status === 'running') {
    const { reached } = progressOf(summary.events, status);
    if (reached >= 3) return `At the gate · ${held} held`;
    if (reached === 2) return `Filling the form · ${filled} field${filled === 1 ? '' : 's'} so far`;
    return reached === 1 ? 'Checking eligibility' : 'Reading the opportunity';
  }
  if (status === 'handoff_ready') return `Stopped before Submit · ${filled} fields filled`;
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

function killButton(runId, small) {
  const pending = state.killPending === runId;
  const button = el('button', { type: 'button', className: `btn btn-kill${small ? ' btn-sm' : ''}`, disabled: pending },
    el('span', { textContent: pending ? 'Stopping…' : 'Kill switch' }));
  button.onclick = (e) => { e.stopPropagation(); kill(runId); };
  return button;
}

function renderCards(summaries) {
  const live = summaries.find((s) => s.status === 'running');
  const current = live ?? summaries[0];
  const waiting = summaries.filter(FILTERS.you);
  const held = summaries.reduce((n, s) => n + s.held, 0);
  const key = [current?.runId, current?.status, current?.filled, current?.held, current?.title,
    progressOf(current?.events ?? [], current?.status ?? 'idle').reached, state.killPending,
    waiting.map((s) => [s.runId, s.status, s.title]), held];

  fill($('cards'), key, () => {
    const cards = [];
    // Current run
    if (current) {
      const card = el('div', { className: 'card', tabIndex: 0, role: 'button', ariaLabel: `Open run: ${current.title}` },
        el('div', { className: 'field' },
          el('p', { className: 'k', textContent: `${live ? 'Current run' : 'Latest run'}${current.source ? ` · ${current.source}` : ''}` }),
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
      cards.push(card);
    } else {
      cards.push(el('div', { className: 'card' },
        el('div', { className: 'field' },
          el('p', { className: 'k', textContent: 'Current run' }),
          el('p', { className: 'v', textContent: 'No runs yet' }),
          el('p', { className: 'barlabel' }, 'Start one with ', el('code', { textContent: 'npm run handoff -- run' }))),
        el('div', { className: 'card-foot', textContent: 'Waiting for a run' })));
    }
    // Needs you
    // Lead with a run that's ready to submit; a halted one only needs checking.
    const ready = waiting.filter((s) => s.status === 'handoff_ready');
    const halted = waiting.length - ready.length;
    const next = ready[0] ?? waiting[0];
    const todo = !waiting.length ? 'Nothing is waiting for you.'
      : !halted ? 'Read the Handoff Card, then submit it yourself.'
      : !ready.length ? 'Halted. Verify the page yourself before going on.'
      : `${ready.length} ready for you to submit · ${halted} halted for you to verify.`;
    const you = el('div', { className: 'card', tabIndex: next ? 0 : -1, role: next ? 'button' : null },
      el('div', { className: 'field' },
        el('p', { className: 'big' }, String(waiting.length), el('span', { className: 'unit', textContent: 'need you' })),
        el('p', { className: 'note', textContent: todo })),
      el('div', { className: 'card-foot' },
        el('span', { className: 'muted', textContent: waiting.length > 1 ? `${waiting.length} runs` : next?.title ?? 'You are all caught up' }),
        el('span', { className: 'push' }),
        next && cardButton('Review', () => openRun(next.runId))));
    you.firstChild.dataset.tone = waiting.length ? 'you' : '';
    if (next) {
      you.onclick = () => openRun(next.runId);
      you.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRun(next.runId); } };
    }
    you.style.cursor = next ? '' : 'default';
    cards.push(you);
    // Held at the gate
    const gate = el('div', { className: 'card', style: 'cursor:default' },
      el('div', { className: 'field' },
        el('p', { className: 'big' }, String(held), el('span', { className: 'unit', textContent: 'held at the gate' })),
        el('p', { className: 'note', textContent: 'consent, submit and payment clicks stopped in code' })),
      el('div', { className: 'card-foot', textContent: held ? 'Nothing was submitted' : 'No irreversible action attempted yet' }));
    gate.firstChild.dataset.tone = held ? 'bad' : '';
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
  const minute = Math.floor(Date.now() / 30000);
  fill($('rows'), [state.filter, minute, shown.map((s) => [s.runId, s.status, s.title, s.filled, s.held, s.loaded])], () => shown.map((s) => {
    const row = el('tr', { tabIndex: 0 },
      el('td', {}, el('div', { className: 'opp' },
        el('span', { className: 'ico', innerHTML: '' }, docIcon()),
        el('div', { style: 'min-width:0' },
          el('b', { textContent: s.loaded ? s.title : `Run ${shortId(s.runId)}` }),
          el('small', { textContent: s.loaded ? (s.source && s.source !== s.title ? s.source : `run ${shortId(s.runId)}`) : 'Loading…' })))),
      el('td', { className: `num hide-sm${s.filled ? '' : ' zero'}`, textContent: String(s.filled) }),
      el('td', { className: `num hide-sm${s.held ? '' : ' zero'}`, textContent: String(s.held) }),
      el('td', {}, s.loaded ? chip(s.status) : null),
      el('td', { className: 'end', textContent: ago(s.startedAt) }));
    row.onclick = () => openRun(s.runId);
    row.onkeydown = (e) => { if (e.key === 'Enter') openRun(s.runId); };
    return row;
  }));
  const empty = $('rows-empty');
  empty.hidden = shown.length > 0;
  empty.textContent = summaries.length
    ? 'No applications match this filter.'
    : state.errors.size ? 'Could not load runs.' : 'No runs yet. Start one with npm run handoff -- run';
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
  if (status === 'handoff_ready') reached = 4;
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
  const steps = [
    { title: 'Find the opportunity', sub: hostOf(url) },
    { title: 'Check eligibility', sub: card ? card.opportunity.eligibility[0].toUpperCase() + card.opportunity.eligibility.slice(1) : '' },
    { title: 'Fill the application', sub: fills ? `${fills} field${fills === 1 ? '' : 's'}` : '' },
    { title: 'Stop before Submit', sub: held ? `${held} action${held === 1 ? '' : 's'} held` : 'Held in code, never clicked' },
    { title: status === 'halted_anomaly' ? 'Your turn: verify' : 'Your turn', sub: '' },
  ];
  return steps.map((step, i) => {
    let s = i < reached ? 'done' : i === reached ? 'now' : 'todo';
    if (status === 'handoff_ready') s = i < 4 ? 'done' : 'you';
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

function handoffBox(events, status, card) {
  const subject = gateSubject(events);
  const name = subject ? nameOf(subject.main) || 'an irreversible action' : 'Submit';
  const heldCount = card?.blocked_actions.length || subject?.held.length || 0;
  const box = el('div', { className: 'box box-pad' },
    stateHead('you', svgIcon('lock'), `Stopped before ${name}`,
      `Your turn. The policy gate held ${heldCount} action${heldCount === 1 ? '' : 's'} in code. Nothing was submitted.`));
  if (card) {
    box.append(el('h4', { textContent: 'Your checklist' }),
      el('ul', { className: 'checklist' }, card.human_checklist.map((c) => el('li', { textContent: c }))));
  } else if (!state.replay) {
    box.append(el('p', { className: 'lead', style: 'margin-top:16px', textContent: 'Writing the Handoff Card…' }));
  }
  const held = card
    ? card.blocked_actions.map((b) => [b.action === 'parent_consent' ? 'Parent consent' : b.action, b.reason])
    : (subject?.held ?? []).map((e) => [nameOf(e) || 'Irreversible action', e.decision?.reason ?? '']);
  if (held.length) {
    box.append(el('h4', {}, 'Held at the gate', el('span', { className: 'n', textContent: String(held.length) })),
      el('ul', { className: 'held' }, held.map(([what, why]) => el('li', {}, el('b', { textContent: what }), why && el('span', { textContent: why })))));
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

function failedBox(events) {
  const error = events.findLast((e) => e.error)?.error ?? 'See the audit log.';
  return el('div', { className: 'box box-pad' }, stateHead('bad', svgIcon('alert'), 'Run failed', error));
}

/** Which primary view the detail shows for these events. */
function primaryKind(events, status) {
  if (status === 'killed') return 'killed';
  if (status === 'failed') return 'failed';
  if (status === 'halted_anomaly') return 'evidence';
  if (status === 'handoff_ready' || gateSubject(events)) return 'handoff';
  return 'browser';
}

function renderRun() {
  const store = storeFor(state.runId);
  const events = visibleEvents(store);
  const status = statusOf(events);
  const liveStatus = statusOf(store.events);
  const card = cardOf(store, events);
  const summary = summaryOf(state.runId);
  const kind = primaryKind(events, status);

  $('run-title').textContent = summary.title;
  const op = card?.opportunity;
  const sub = state.replay ? 'Played back from the audit log. No browser is running.'
    : op ? [op.organizer !== 'unknown' && op.organizer, op.deadline && `deadline ${op.deadline}`, op.fee_usd === 0 ? 'free' : op.fee_usd === 'unknown' ? 'fee unknown' : `$${op.fee_usd} fee`, `run cost ${money(card.cost_usd)}`].filter(Boolean).join(' · ')
    : [summary.source, events[0] && `started ${clock(events[0].timestamp)}`, status === 'running' && 'it stops before anything it can’t undo'].filter(Boolean).join(' · ');
  $('run-sub').textContent = sub;

  const badge = $('status');
  const label = state.replay && status === 'running' ? 'Agent was working'
    : status === 'running' && kind === 'handoff' ? 'Stopped before Submit' : STATUS_LABEL[status];
  badge.textContent = label;
  badge.dataset.status = status;
  badge.dataset.tone = status === 'running' && kind === 'handoff' ? 'you' : STATUS_TONE[status];
  if (status === 'running' && kind !== 'handoff' && !state.replay) badge.dataset.live = ''; else delete badge.dataset.live;

  if (liveStatus !== 'running' && state.killPending === state.runId) state.killPending = null;
  const canKill = liveStatus === 'running' && !state.replay;
  $('kill').hidden = !canKill;
  $('kill').disabled = state.killPending === state.runId;
  $('kill-label').textContent = state.killPending === state.runId ? 'Stopping…' : 'Kill switch';
  $('replay-toggle').hidden = !isFinished(liveStatus);
  $('replay-toggle').textContent = state.replay ? 'Exit replay' : 'Replay run';

  // Primary: one thing per state.
  const keyEvents = events.length;
  fill($('primary'), [state.runId, kind, keyEvents, Boolean(card), state.demo], () => [
    kind === 'browser' ? browserBox(events, state.replay ? 'What the agent saw' : 'What the agent sees')
      : kind === 'handoff' ? handoffBox(events, status, card)
      : kind === 'evidence' ? evidenceBox(events, card)
      : kind === 'killed' ? killedBox(events)
      : failedBox(events),
  ]);

  renderSteps(stepsFor(events, status, card));
  const total = (pick) => events.reduce((sum, e) => sum + (pick(e) ?? 0), 0);
  fill($('run-facts'), [total((e) => e.cost_usd), total((e) => e.usage?.input_tokens), total((e) => e.usage?.output_tokens)], () => [
    el('dt', { textContent: 'Model cost' }), el('dd', { textContent: money(total((e) => e.cost_usd)) }),
    el('dt', { textContent: 'Tokens in / out' }),
    el('dd', { textContent: `${total((e) => e.usage?.input_tokens).toLocaleString('en-US')} / ${total((e) => e.usage?.output_tokens).toLocaleString('en-US')}` }),
  ]);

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

function render() {
  const summaries = [...state.runs].reverse().slice(0, LIST_LIMIT).map(summaryOf);
  const live = summaries.find((s) => s.status === 'running');
  $('live-dot').hidden = !live;
  $('demo-chip').hidden = !state.demo;
  $('nav-dashboard').toggleAttribute('aria-current', state.view === 'dashboard');
  if (state.view === 'dashboard') $('nav-dashboard').setAttribute('aria-current', 'page');
  $('nav-run').toggleAttribute('aria-current', state.view === 'run');
  if (state.view === 'run') $('nav-run').setAttribute('aria-current', 'page');
  $('nav-run').disabled = !state.runs.length;

  $('dashboard-view').hidden = state.view !== 'dashboard';
  $('run-view').hidden = state.view !== 'run';
  if (state.view === 'dashboard') {
    $('page-title').textContent = 'Dashboard';
    renderCards(summaries);
    renderTable(summaries);
    // The audit log and status always track the run in focus, even while the drawer is closed.
    const focus = live ?? summaries[0];
    if (focus) {
      $('status').dataset.status = focus.status;
      renderDrawerFor(focus.runId, focus.events);
    }
    $('drawer-root').hidden = true;
  } else if (state.runId) {
    $('page-title').replaceChildren(el('span', { className: 'muted', style: 'font-weight:400', textContent: 'Dashboard / ' }),
      live?.runId === state.runId ? 'Current run' : `Run ${shortId(state.runId)}`);
    renderRun();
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
    const s = summaryOf(id);
    return `${s.loaded ? s.title : 'Run'} · ${shortId(id)}`;
  };
  const ids = [...state.runs].reverse();
  fill(select, [ids, ids.map((id) => summaryOf(id).title)], () => (ids.length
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
  if (event.type === 'RUN_STATUS' && hasCard(event.status) && !event.card) fetchCard(store);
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
    for (const runId of [...state.runs].reverse().slice(0, LIST_LIMIT)) {
      const store = storeFor(runId);
      if (store.events.length || store.source) continue;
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
  state.drawer = false;
  state.openedAt = Date.now();
  if (state.queued === runId) state.queued = null;
  connect(runId, true);
  const store = storeFor(runId);
  if (hasCard(statusOf(store.events)) && !cardOf(store)) fetchCard(store);
  render();
  window.scrollTo(0, 0);
}

function showDashboard() {
  stopReplay();
  state.view = 'dashboard';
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
  if (statusOf(store.events) !== 'running' || state.killPending === runId) return;
  state.killPending = runId;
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
  connect(runId, runId === state.runId);
  try {
    const response = await fetch('/api/kill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    setError('kill', null);
    // The status changes only when the trace confirms the kill.
  } catch (error) {
    state.killPending = null;
    setError('kill', `Kill request failed (${error.message}). Press again, or run “npm run handoff -- kill”.`);
    render();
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
$('nav-run').onclick = () => {
  const summaries = [...state.runs].reverse().map(summaryOf);
  openRun((summaries.find((s) => s.status === 'running') ?? summaries[0])?.runId);
};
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
setInterval(() => { if (state.view === 'dashboard') render(); }, 30000);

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
  loadSummaries();
  setTimeout(pollRuns, RUN_POLL_MS);
}

start();
