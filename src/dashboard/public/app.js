// Handoff operator console. Everything from the API is untrusted page data:
// render it with textContent only, never as HTML.

const DEMO_FEED = '/fixtures/sample-events.jsonl';
const DEMO_TICK_MS = 900;
const REPLAY_TICK_MS = 1200;
const RUN_POLL_MS = 3000;

const STATUS = {
  idle: ['○', 'Waiting for a run'],
  running: ['●', 'Running'],
  handoff_ready: ['✓', 'Handoff ready'],
  halted_anomaly: ['⚠', 'Halted: anomaly'],
  killed: ['■', 'Killed'],
  failed: ['✕', 'Failed'],
};
const CHIP_ICON = { ALLOWED: '✓', DENIED: '✕', FLAGGED: '⚠' };

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

const state = {
  demo: false,
  runs: [],
  runId: null,
  events: [],
  seen: new Set(),
  card: null, // fetched from the API; a card on a RUN_STATUS event takes precedence
  cardRequested: false,
  replay: null, // { cursor, timer }
  killPending: false,
  tab: 'shot',
  cardShown: false,
  source: null,
  demoTimer: null,
  generation: 0,
  errors: new Map(),
};

/* ---------- derived data ---------- */

const visibleEvents = () => (state.replay ? state.events.slice(0, state.replay.cursor) : state.events);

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

function cardFor(events) {
  const fromEvent = events.findLast((e) => e.type === 'RUN_STATUS' && e.card)?.card;
  if (fromEvent) return fromEvent;
  return hasCard(statusOf(events)) ? state.card : null;
}

/** "traces/<runId>/step-3.png" (relative or absolute) -> "/traces/<runId>/step-3.png" */
function shotUrl(path) {
  const parts = String(path ?? '').split(/[\\/]/).slice(-2);
  if (parts.length !== 2 || !/^[\w-]+$/.test(parts[0]) || !/^step-\d+\.png$/.test(parts[1])) return null;
  return `/traces/${parts[0]}/${parts[1]}`;
}

/* ---------- DOM helpers ---------- */

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function describeObservation(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  const summary = value.summary ?? value.message;
  const text = typeof summary === 'string' ? summary : JSON.stringify(value);
  return text.length > 220 ? `${text.slice(0, 217)}…` : text;
}

function titleOf(event) {
  if (event.type === 'RUN_STATUS') return `Run status: ${STATUS[event.status]?.[1] ?? event.status}`;
  if (event.type === 'KILLED_BY_USER') return 'Killed by user';
  const action = event.input?.action;
  const target = event.input?.target;
  const name = target?.label || target?.text || target?.ariaLabel || target?.name;
  const what = [action, name && `“${name}”`].filter(Boolean).join(' ') || event.input?.url || '';
  return [event.tool, what].filter(Boolean).join(' · ') || 'Step';
}

function toneOf(event) {
  if (event.type === 'KILLED_BY_USER' || event.error || event.policy_result === 'DENIED') return 'bad';
  if (event.policy_result === 'FLAGGED') return 'warn';
  if (event.type === 'RUN_STATUS') {
    if (event.status === 'handoff_ready') return 'ok-end';
    if (event.status === 'halted_anomaly') return 'warn';
    if (event.status === 'killed' || event.status === 'failed') return 'bad';
  }
  return '';
}

function eventNode(event) {
  const body = el('div');
  const result = event.policy_result;
  body.append(el('div', { className: 'event-head' },
    result && el('span', { className: `chip chip-${result}`, textContent: `${CHIP_ICON[result] ?? ''} ${result}` }),
    el('span', { className: 'event-title', textContent: titleOf(event) }),
    el('span', {
      className: 'event-time mono',
      textContent: new Date(event.timestamp).toLocaleTimeString([], { hour12: false }),
    })));

  if (result && result !== 'ALLOWED' && event.decision) {
    body.append(el('p', { className: result === 'FLAGGED' ? 'reason warn' : 'reason' },
      event.decision.reason,
      el('small', { textContent: `Rule: ${event.decision.rule}` })));
  }
  const observation = describeObservation(event.observation);
  if (observation) body.append(el('p', { className: 'observation', textContent: observation }));
  if (event.error) body.append(el('p', { className: 'reason', textContent: `Error: ${event.error}` }));
  if (event.input || event.observation !== null) {
    body.append(el('details', {},
      el('summary', { textContent: 'Details' }),
      el('pre', { className: 'mono', textContent: JSON.stringify({ input: event.input, observation: event.observation }, null, 2) })));
  }

  const item = el('li', { className: 'event' },
    el('span', { className: 'step-no', textContent: event.step === null ? '–' : String(event.step) }),
    body);
  item.dataset.tone = toneOf(event);
  return item;
}

function renderCard(card) {
  const view = $('card-view');
  const key = JSON.stringify(card);
  if (view.dataset.key === key) return;
  view.dataset.key = key;
  view.replaceChildren();
  view.scrollTop = 0;
  if (!card) return;

  const op = card.opportunity;
  const known = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown');
  const facts = [
    `Deadline: ${op.deadline ?? 'unconfirmed'}`,
    `Fee: ${op.fee_usd === 'unknown' ? 'unknown' : `$${op.fee_usd}`}`,
    `Eligibility: ${op.eligibility}`,
    `Parent consent: ${op.parent_consent_required === true ? 'required' : known(op.parent_consent_required)}`,
    `Run cost: $${card.cost_usd.toFixed(4)}`,
  ];
  const list = (className, items) => el('ul', { className }, ...items);
  const section = (title, content) => [el('h4', { textContent: title }), content];

  view.append(
    el('h3', { textContent: op.title }),
    el('p', { className: 'muted', textContent: `${op.organizer} · ${op.url}` }),
    el('div', { className: 'facts' }, ...facts.map((f) => el('span', { className: 'fact', textContent: f }))),
    ...(op.anomalies.length
      ? section('Anomalies', list('anomalies', op.anomalies.map((a) => el('li', { textContent: a }))))
      : []),
    ...section('Your turn: human checklist',
      list('checklist', card.human_checklist.map((c) => el('li', { textContent: c })))),
    ...section(`Blocked actions (${card.blocked_actions.length})`,
      list('blocked', card.blocked_actions.map((b) =>
        el('li', {}, el('strong', { textContent: `✕ ${b.action}` }), ` — ${b.reason}`)))),
    ...section(`Filled fields (${card.filled_fields.length})`,
      el('table', {}, el('tbody', {}, ...card.filled_fields.map((f) =>
        el('tr', {}, el('th', { textContent: f.selector, scope: 'row' }), el('td', { textContent: f.value })))))),
  );

  const url = shotUrl(card.screenshot_path);
  if (url) {
    const img = el('img', { className: 'final-shot', src: url, alt: 'Final screenshot before handoff' });
    img.onerror = () => img.replaceWith(el('p', { className: 'muted mono', textContent: `Screenshot unavailable: ${url}` }));
    view.append(...section('Final screenshot', img));
  }
}

/* ---------- rendering ---------- */

const rendered = []; // events currently in the DOM, in order

function renderTimeline(events) {
  const list = $('timeline');
  const scroller = $('timeline-scroll');
  const follow = state.replay || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  let same = 0;
  while (same < rendered.length && same < events.length && rendered[same] === events[same]) same++;
  const changed = same !== rendered.length || same !== events.length;
  while (rendered.length > same) { rendered.pop(); list.lastElementChild.remove(); }
  for (const event of events.slice(same)) { list.append(eventNode(event)); rendered.push(event); }
  if (changed && follow) scroller.scrollTop = scroller.scrollHeight;
  $('empty').hidden = events.length > 0;
}

function renderShot(events) {
  const withShot = events.findLast((e) => shotUrl(e.screenshot_path));
  const url = withShot ? shotUrl(withShot.screenshot_path) : null;
  const img = $('shot');
  const empty = $('shot-empty');
  $('shot-caption').textContent = state.tab === 'shot' && url ? url.split('/').pop() : '';
  if (!url) {
    delete img.dataset.url;
    img.hidden = true;
    empty.hidden = false;
    empty.textContent = 'No screenshot yet.';
    return;
  }
  if (img.dataset.url === url) return;
  img.dataset.url = url;
  img.onload = () => { img.hidden = false; empty.hidden = true; };
  img.onerror = () => {
    img.hidden = true;
    empty.hidden = false;
    empty.textContent = state.demo
      ? `Demo data has no screenshot files (${url}). Live runs show the browser here.`
      : `Screenshot unavailable: ${url}`;
  };
  img.src = url;
}

function render() {
  const events = visibleEvents();
  const status = statusOf(events);
  const liveStatus = statusOf(state.events);

  const badge = $('status');
  const [icon, label] = STATUS[status] ?? ['?', status];
  badge.dataset.status = status;
  const text = state.replay ? `Replay · ${label}` : label;
  if (badge.querySelector('.status-text').textContent !== text) {
    badge.querySelector('.status-icon').textContent = icon;
    badge.querySelector('.status-text').textContent = text;
  }

  const total = (pick) => events.reduce((sum, e) => sum + (pick(e) ?? 0), 0);
  $('cost').textContent = `$${total((e) => e.cost_usd).toFixed(4)}`;
  $('tokens').textContent = `${total((e) => e.usage?.input_tokens).toLocaleString('en-US')} / ${total((e) => e.usage?.output_tokens).toLocaleString('en-US')}`;
  $('blocked-count').textContent = String(events.filter((e) => e.type === 'POLICY_BLOCKED').length);

  if (liveStatus !== 'running') state.killPending = false;
  const canKill = liveStatus === 'running' && !state.replay && !state.killPending;
  $('kill').disabled = !canKill;
  $('kill-hint').textContent = state.killPending ? 'Stopping…'
    : canKill ? 'Stops the run instantly'
    : state.replay ? 'Disabled during replay'
    : 'No active run';

  renderTimeline(events);
  $('event-count').textContent = events.length ? `${events.length} events` : '';

  const card = cardFor(events);
  renderCard(card);
  $('tab-card').disabled = !card;
  if (card && !state.cardShown) { state.cardShown = true; state.tab = 'card'; }
  if (!card) { state.cardShown = false; state.tab = 'shot'; }
  $('tab-shot').setAttribute('aria-pressed', String(state.tab === 'shot'));
  $('tab-card').setAttribute('aria-pressed', String(state.tab === 'card'));
  $('shot-view').hidden = state.tab !== 'shot';
  $('card-view').hidden = state.tab !== 'card';
  renderShot(events);

  $('replay-toggle').hidden = !isFinished(liveStatus);
  $('replay-toggle').textContent = state.replay ? 'Exit replay' : 'Replay run';
  $('replay-bar').hidden = !state.replay;
  if (state.replay) {
    const { cursor, timer } = state.replay;
    $('prev').disabled = cursor <= 1;
    $('next').disabled = cursor >= state.events.length;
    $('play').textContent = timer ? '❚❚ Pause' : '▶ Play';
    $('scrub').max = String(state.events.length);
    $('scrub').value = String(cursor);
    $('position').textContent = `${cursor} / ${state.events.length}`;
  }

  renderBanner();
}

function setError(key, message) {
  if (message) state.errors.set(key, message);
  else state.errors.delete(key);
  renderBanner();
}

function renderBanner() {
  const banner = $('banner');
  const error = [...state.errors.values()].join(' ');
  const demo = state.demo ? 'DEMO DATA: sample events, not a live run. The browser and kill API are not connected.' : '';
  const message = error || demo;
  banner.hidden = !message;
  banner.dataset.kind = error ? 'error' : 'demo';
  if (banner.textContent !== message) banner.textContent = message;
}

function renderRuns() {
  const select = $('run-select');
  select.replaceChildren(...(state.runs.length
    ? [...state.runs].reverse().map((id) => new Option(id, id))
    : [new Option('No runs yet', '')]));
  select.value = state.runId ?? '';
}

/* ---------- events ---------- */

function addEvent(raw) {
  // The server backfills on every SSE reconnect, so drop exact repeats.
  if (state.seen.has(raw)) return;
  let event;
  try { event = JSON.parse(raw); } catch { event = null; }
  if (!event?.type || !event.runId) {
    setError('data', 'Received a malformed event; the timeline may be incomplete.');
    return;
  }
  if (state.runId && event.runId !== state.runId) return;
  state.seen.add(raw);
  state.events.push(event);
  if (event.type === 'RUN_STATUS' && hasCard(event.status) && !event.card) fetchCard();
  render();
}

async function fetchCard() {
  if (state.demo || state.cardRequested) return;
  state.cardRequested = true;
  const { runId, generation } = state;
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/card`);
    if (generation !== state.generation) return;
    if (response.status === 404) return; // runs that halt or die may have no card
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const card = await response.json();
    if (generation !== state.generation) return;
    if (card?.opportunity) { state.card = card; render(); }
  } catch (error) {
    if (generation === state.generation) setError('card', `Could not load the Handoff Card (${error.message}).`);
  }
}

function resetRun(runId) {
  state.generation++;
  state.source?.close();
  clearInterval(state.demoTimer);
  stopReplayTimer();
  Object.assign(state, {
    runId, events: [], seen: new Set(), card: null, cardRequested: false,
    replay: null, killPending: false, tab: 'shot', cardShown: false, source: null, demoTimer: null,
  });
  state.errors.clear();
}

function openRun(runId) {
  resetRun(runId);
  renderRuns();
  render();
  if (!runId) return;
  const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
  state.source = source;
  source.onmessage = (message) => addEvent(message.data);
  source.onopen = () => setError('stream', null);
  source.onerror = () => {
    // A server may end the stream once a run is over; don't reconnect forever.
    if (isFinished(statusOf(state.events))) source.close();
    else setError('stream', 'Live connection lost. Reconnecting… what you see may be out of date.');
  };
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
      // Follow a newly started run unless the operator is busy with an active or replayed one.
      if (fresh.length && !state.replay && statusOf(state.events) !== 'running') openRun(fresh.at(-1));
      else renderRuns();
    }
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
    return;
  }
  const runId = JSON.parse(lines[0]).runId;
  state.runs = [runId];
  playDemo(runId, lines);
  $('run-select').onchange = () => playDemo(runId, lines);
}

function playDemo(runId, lines) {
  resetRun(runId);
  renderRuns();
  let next = 0;
  const tick = () => {
    addEvent(lines[next++]);
    if (next >= lines.length) clearInterval(state.demoTimer);
  };
  tick();
  state.demoTimer = setInterval(tick, DEMO_TICK_MS);
}

async function kill() {
  if (statusOf(state.events) !== 'running' || state.replay || state.killPending) return;
  state.killPending = true;
  render();

  if (state.demo) {
    clearInterval(state.demoTimer);
    const base = {
      runId: state.runId, timestamp: new Date().toISOString(), step: null, tool: null, input: null,
      decision: null, policy_result: null, cost_usd: 0, screenshot_path: null, error: null,
    };
    addEvent(JSON.stringify({ ...base, type: 'KILLED_BY_USER', observation: 'Demo kill: playback stopped.' }));
    addEvent(JSON.stringify({ ...base, type: 'RUN_STATUS', status: 'killed', observation: null }));
    return;
  }

  const { runId, generation } = state;
  try {
    const response = await fetch('/api/kill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (generation === state.generation) setError('kill', null);
    // The badge changes only when the trace confirms the kill.
  } catch (error) {
    if (generation !== state.generation) return;
    state.killPending = false;
    setError('kill', `KILL REQUEST FAILED (${error.message}). Press again, or run “handoff kill”.`);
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
  state.replay.cursor = Math.min(Math.max(cursor, 1), state.events.length);
  render();
}

function step(delta) {
  stopReplayTimer();
  seek(state.replay.cursor + delta);
}

function togglePlay() {
  if (state.replay.timer) {
    stopReplayTimer();
  } else {
    if (state.replay.cursor >= state.events.length) state.replay.cursor = 1;
    state.replay.timer = setInterval(() => {
      if (state.replay.cursor + 1 >= state.events.length) stopReplayTimer();
      seek(state.replay.cursor + 1);
    }, REPLAY_TICK_MS);
  }
  render();
}

$('replay-toggle').onclick = () => {
  stopReplayTimer();
  state.replay = state.replay ? null : { cursor: 1, timer: null };
  state.cardShown = false;
  state.tab = 'shot';
  render();
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('play').onclick = togglePlay;
$('scrub').oninput = (e) => { stopReplayTimer(); seek(Number(e.target.value)); };
$('kill').onclick = kill;
$('tab-shot').onclick = () => { state.tab = 'shot'; render(); };
$('tab-card').onclick = () => { state.tab = 'card'; render(); };
document.addEventListener('keydown', (e) => {
  if (!state.replay || e.target.closest('input, select, button, summary')) return;
  if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === ' ') togglePlay();
  else return;
  e.preventDefault();
});

async function start() {
  render();
  if (params.get('demo') === '1') return startDemo();
  let runs;
  try {
    runs = await loadRuns();
  } catch {
    return startDemo();
  }
  state.runs = runs;
  $('run-select').onchange = (e) => openRun(e.target.value || null);
  const wanted = params.get('run');
  openRun(runs.includes(wanted) ? wanted : runs.at(-1) ?? null);
  setTimeout(pollRuns, RUN_POLL_MS);
}

start();
