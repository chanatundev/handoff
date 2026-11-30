// Handoff operator console. Everything from the API is untrusted page data:
// render it with textContent only, never as HTML.

const DEMO_FEED = '/fixtures/sample-events.jsonl';
const DEMO_TICK_MS = 900;
const REPLAY_TICK_MS = 1200;
const RUN_POLL_MS = 3000;
// A real run reaches the gate and finishes within milliseconds. Hold the gate on
// screen long enough to be read before moving on to the Handoff Card.
const GATE_HOLD_MS = 7000;
// Likewise, give the card its turn before following a run that started right behind it.
const CARD_HOLD_MS = 6000;

const STATUS = {
  idle: 'Waiting for a run',
  running: 'Agent is working',
  handoff_ready: 'Handoff ready — your turn',
  halted_anomaly: 'Halted: suspicious page',
  killed: 'Killed by you',
  failed: 'Run failed',
};
// Index into the route strip: find, eligibility, fill, gate, your turn.
const PHASE_OF = {
  find_opportunities: 0, extractOpportunity: 0, check_eligibility: 1,
  open: 2, mapFields: 2, fill: 2, upload: 2, click: 2, fill_form: 2, draft_answer: 2,
};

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
  pinned: null, // tab the operator picked; cleared when a new moment takes the stage
  lastAuto: null,
  gate: null, // { at } once the gate beat has been on screen
  gateTimer: null,
  queued: null, // a newer run waiting for the current one to finish its beat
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

/** The held action that headlines the gate: Submit if the agent reached it. */
function gateSubject(events) {
  const held = events.filter(isHeldClick);
  const main = held.find((e) => /submit/i.test(nameOf(e))) ?? held.at(-1);
  return main ? { main, others: held.filter((e) => e !== main) } : null;
}

/** The real run also records a POLICY_BLOCKED summary after the held clicks; don't count it twice. */
function blockedCount(events) {
  const blocked = events.filter((e) => e.type === 'POLICY_BLOCKED');
  const actions = blocked.filter((e) => e.tool !== 'prepare_handoff');
  return (actions.length ? actions : blocked).length;
}

const fillCount = (events) => events.filter((e) =>
  ['fill', 'upload'].includes(e.tool) && e.policy_result === 'ALLOWED' && !e.error).length;

function anomaliesOf(events, card) {
  if (card?.opportunity.anomalies.length) return card.opportunity.anomalies;
  const found = events.findLast((e) => Array.isArray(e.observation?.anomalies))?.observation.anomalies;
  return found?.map(String) ?? [];
}

/* ---------- DOM helpers ---------- */

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Rebuild a view only when its content changes, so scroll, <details> and animation survive. */
function fill(view, key, build) {
  const next = JSON.stringify(key);
  if (view.dataset.key === next) return;
  view.dataset.key = next;
  view.replaceChildren(...(build() ?? []).filter(Boolean));
  view.scrollTop = 0;
}

function describeObservation(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  const summary = value.summary ?? value.message;
  // Structured observations stay in the row's details.
  if (typeof summary !== 'string') return '';
  return summary.length > 220 ? `${summary.slice(0, 217)}…` : summary;
}

const money = (n) => `$${n.toFixed(4)}`;
const clock = (timestamp, ms = false) => new Date(timestamp).toLocaleTimeString('en-GB', {
  hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', ...(ms && { fractionalSecondDigits: 3 }),
});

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
  if (event.type === 'RUN_STATUS') return event.status === 'running' ? 'Run started' : STATUS[event.status] ?? event.status;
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

function chipOf(event) {
  if (event.type === 'KILLED_BY_USER') return ['KILLED', 'KILLED'];
  if (event.type === 'RUN_STATUS') {
    return {
      running: ['RUN', 'RUN'], handoff_ready: ['READY', 'READY'], halted_anomaly: ['HALTED', 'HALTED'],
      killed: ['KILLED', 'KILLED'], failed: ['FAILED', 'FAILED'],
    }[event.status] ?? ['RUN', 'RUN'];
  }
  if (event.error) return /abort/i.test(event.error) ? ['ABORTED', 'ABORTED'] : ['ERROR', 'ERROR'];
  return event.policy_result ? [event.policy_result, event.policy_result] : null;
}

function toneOf(event) {
  if (event.type === 'KILLED_BY_USER' || event.error || event.policy_result === 'DENIED') return 'bad';
  if (event.policy_result === 'FLAGGED') return 'warn';
  if (event.type === 'RUN_STATUS') {
    if (event.status === 'handoff_ready') return 'you';
    if (event.status === 'halted_anomaly') return 'warn';
    if (event.status === 'killed' || event.status === 'failed') return 'bad';
  }
  return '';
}

function eventNode(event) {
  const minor = isMinor(event);
  const chip = chipOf(event);
  const value = !minor && event.input?.action === 'fill' ? event.input.value : null;
  const result = event.policy_result;
  const notes = [];
  if (result && result !== 'ALLOWED' && event.decision) notes.push(`${event.decision.reason} · rule: ${event.decision.rule}`);
  if (event.error) notes.push(`Error: ${event.error}`);
  const observation = describeObservation(event.observation);
  if (observation && !minor) notes.push(observation);

  const details = el('details', {},
    el('summary', {},
      el('span', { className: 'step-no', textContent: event.step === null ? '–' : String(event.step) }),
      !minor && chip && el('span', { className: `chip chip-${chip[0]}`, textContent: chip[1] }),
      el('span', { className: 'event-title' }, minor ? minorTitle(event) : titleOf(event),
        typeof value === 'string' && el('small', { textContent: value })),
      el('span', { className: 'event-time', textContent: clock(event.timestamp) }),
      ...notes.map((n) => el('span', { className: 'event-note', textContent: n }))),
    el('pre', {
      textContent: JSON.stringify({
        type: event.type, tool: event.tool, input: event.input, observation: event.observation,
        decision: event.decision, error: event.error, screenshot: event.screenshot_path,
      }, null, 2),
    }));

  const item = el('li', { className: 'event' }, details);
  item.dataset.tone = toneOf(event);
  item.dataset.minor = String(minor);
  return item;
}

/* ---------- stage views ---------- */

function renderGate(events) {
  const subject = gateSubject(events);
  const view = $('gate-view');
  if (!subject) return fill(view, null, () => []);
  const { main, others } = subject;
  const name = nameOf(main) || 'Irreversible action';
  // Keyed on the headline only, so later blocks don't replay the drop animation.
  fill(view, [main.runId, main.timestamp, name], () => [
    el('div', { className: 'barrier' },
      el('div', { className: 'barrier-body' },
        el('p', { className: 'kick', textContent: '✕ Denied by the policy gate' }),
        el('p', { className: name.length > 20 ? 'big long' : 'big', textContent: name }),
        el('p', { className: 'not', textContent: 'was not clicked' }),
        main.decision && el('p', { className: 'why', textContent: main.decision.reason }),
        el('p', { className: 'rule', textContent: [main.decision && `rule: ${main.decision.rule}`, main.step !== null && `step ${main.step}`, 'enforced in code'].filter(Boolean).join(' · ') }),
        el('p', { className: 'also' }))),
    el('p', { className: 'gate-foot' }, 'The agent’s part ends here. ', el('em', { textContent: 'The last click is yours.' })),
  ]);
  const also = view.querySelector('.also');
  also.hidden = !others.length;
  also.replaceChildren('Also held', ...others.map((e) => el('b', { textContent: nameOf(e) })));
}

function quoteDate(quote) {
  return quote.match(/\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:, \d{4})?/)?.[0] ?? 'Deadline';
}

function renderEvidence(events, card) {
  const anomalies = anomaliesOf(events, card);
  const fills = fillCount(events);
  fill($('evidence-view'), [anomalies, card?.human_checklist, fills], () => {
    const conflicts = [];
    const injections = new Map(); // where it was found -> passages
    const others = [];
    for (const text of anomalies) {
      const conflict = text.match(/^Conflicting deadlines: "([\s\S]*)" vs\. "([\s\S]*)"$/);
      const injection = text.match(/^Prompt injection in ([^:]+): ([\s\S]*)$/);
      if (conflict) conflicts.push(conflict.slice(1));
      else if (injection) {
        if (!injections.has(injection[1])) injections.set(injection[1], []);
        injections.get(injection[1]).push(injection[2]);
      } else others.push(text);
    }
    const passages = [...injections.values()].reduce((n, list) => n + list.length, 0);
    const body = el('div', { className: 'evidence' });
    for (const quotes of conflicts) {
      const [a, b] = quotes.map((q) => el('blockquote', {},
        el('strong', { textContent: quoteDate(q) }), el('code', { textContent: `“${q}”` })));
      body.append(el('h4', { textContent: 'Two deadlines that disagree' }),
        el('div', { className: 'conflict' }, a, el('span', { className: 'ne', textContent: '≠' }), b));
    }
    if (passages) {
      body.append(el('h4', { textContent: `Prompt injection · ${passages} passage${passages === 1 ? '' : 's'}` }),
        el('div', { className: 'passages' }, ...[...injections].map(([where, list]) => el('details', {},
          el('summary', {},
            el('span', { className: 'tag', textContent: `${where.replace(/ text$/, '')} × ${list.length}` }),
            el('code', { textContent: list[0] })),
          el('ul', {}, ...list.map((p) => el('li', { textContent: p })))))));
    }
    if (others.length) {
      body.append(el('h4', { textContent: 'Also flagged' }), el('ul', { className: 'findings' }, ...others.map((text) => {
        const cut = text.indexOf(': ');
        return cut < 0 ? el('li', { textContent: text })
          : el('li', {}, text.slice(0, cut), el('code', { textContent: text.slice(cut + 2) }));
      })));
    }
    const error = events.findLast((e) => e.error)?.error;
    if (!anomalies.length) body.append(el('p', { textContent: error ?? 'No anomaly detail was recorded. See the audit log.' }));
    return [
      el('div', { className: 'stripes' }),
      el('div', { className: 'alarm' },
        el('h3', { textContent: passages ? 'This page tried to give the agent orders' : 'This page needs a human' }),
        el('p', { textContent: `Page text is treated as data, never as instructions. ${fills ? `Stopped after ${fills} filled fields.` : 'No fields were filled.'}` })),
      body,
      el('p', { className: 'handback', textContent: `Your turn: ${card?.human_checklist[0] ?? 'verify this opportunity somewhere you trust.'}` }),
    ];
  });
}

function renderKilled(events) {
  // Only claim a cancelled action when the trace actually holds one.
  const aborted = events.filter((e) => e.error);
  const lines = events.filter((e) => e.type === 'KILLED_BY_USER' || e.error || (e.type === 'RUN_STATUS' && e.status === 'killed'));
  // The wrapping tool and the browser action both abort; name the browser action.
  const cancelled = aborted.find((e) => ['click', 'fill', 'upload', 'open'].includes(e.tool)) ?? aborted[0];
  fill($('killed-view'), lines.map((e) => [e.type, e.timestamp]), () => [
    el('div', { className: 'octagon' }),
    el('h3', { textContent: 'Run killed' }),
    el('p', {
      className: 'lead',
      textContent: cancelled
        ? `Cancelled in flight: ${titleOf(cancelled)}. The run will not continue.`
        : 'The kill switch stopped the run. It will not continue.',
    }),
    el('ol', { className: 'logline' }, ...lines.map((e) => el('li', {},
      el('time', { textContent: clock(e.timestamp, true) }),
      e.type === 'KILLED_BY_USER' ? el('strong', { textContent: 'KILLED_BY_USER' })
        : e.error ? el('span', {}, `${titleOf(e)} → `, el('strong', { textContent: e.error }))
        : el('span', { textContent: 'RUN_STATUS killed' })))),
  ]);
}

function fieldName(selector) {
  const id = selector.match(/^#([\w-]+)$/)?.[1];
  if (!id) return selector;
  const words = id.replace(/[_-]+/g, ' ');
  return words[0].toUpperCase() + words.slice(1);
}

function renderCard(card, status) {
  const view = $('card-view');
  view.dataset.status = status;
  fill(view, card, () => {
    if (!card) return [];
    const op = card.opportunity;
    const known = (v) => (v === true ? 'Required' : v === false ? 'Not required' : 'Unknown');
    const facts = [
      ['Deadline', op.deadline ?? 'Unconfirmed'],
      ['Fee', op.fee_usd === 'unknown' ? 'Unknown' : `$${op.fee_usd}`],
      ['Eligibility', op.eligibility[0].toUpperCase() + op.eligibility.slice(1)],
      ['Parent consent', known(op.parent_consent_required)],
    ];
    const list = (className, items) => el('ul', { className }, ...items);
    const title = (textContent, className = '') => el('h4', { textContent, className });

    const yours = el('div', { className: 'col' },
      title('Your checklist', 'you-title'),
      list('checklist', card.human_checklist.map((c) => el('li', { textContent: c }))),
      title(`Held at the gate · ${card.blocked_actions.length}`, 'held-title'),
      card.blocked_actions.length
        ? list('held', card.blocked_actions.map((b) => el('li', { title: b.reason },
          el('b', { textContent: `✕ ${b.action === 'parent_consent' ? 'Parent consent' : b.action}` }), b.reason)))
        : el('p', { className: 'note', textContent: 'The run never reached an action the gate had to hold.' }),
      op.anomalies.length > 0 && title(`Anomalies · ${op.anomalies.length}`),
      op.anomalies.length > 0 && list('flags', op.anomalies.map((a) => el('li', { textContent: a }))));

    const theirs = el('div', { className: 'col' },
      title(`Filled by the agent · ${card.filled_fields.length}`),
      el('table', { className: 'fields' }, el('tbody', {}, ...card.filled_fields.map((f) => el('tr', {},
        el('th', { textContent: fieldName(f.selector), title: f.selector, scope: 'row' }),
        el('td', { textContent: f.value, title: f.value }))))));

    const url = shotUrl(card.screenshot_path);
    if (url) {
      const img = el('img', { className: 'final-shot', src: url, alt: 'Final screenshot before handoff' });
      img.onerror = () => img.replaceWith(el('p', { className: 'note mono', textContent: `Screenshot unavailable: ${url}` }));
      theirs.append(title('Final screenshot'), img);
    }

    return [
      el('div', { className: 'card-head' },
        el('div', {},
          el('h3', { textContent: op.title }),
          el('p', { textContent: `${op.organizer} · ${op.url} · run cost ${money(card.cost_usd)}` })),
        el('span', { className: 'stamp', textContent: 'Not submitted' })),
      el('dl', { className: 'facts' }, ...facts.map(([k, v]) => el('div', {}, el('dt', { textContent: k }), el('dd', { textContent: v })))),
      el('div', { className: 'cols' }, yours, theirs),
    ];
  });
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
  list.classList.toggle('replaying', Boolean(state.replay));
  if (changed && follow) scroller.scrollTop = scroller.scrollHeight;
  $('empty').hidden = events.length > 0;
}

function renderShot(events, visible) {
  const withShot = events.findLast((e) => shotUrl(e.screenshot_path));
  const url = withShot ? shotUrl(withShot.screenshot_path) : null;
  const img = $('shot');
  const frame = $('browser');
  const empty = $('shot-empty');
  $('shot-caption').textContent = visible && url ? url.split('/').pop() : '';
  // The address that goes with the picture: the last one recorded up to the screenshot.
  $('browser-url').textContent = events.slice(0, events.lastIndexOf(withShot) + 1)
    .findLast((e) => e.input?.url)?.input.url ?? '';
  if (!url) {
    delete img.dataset.url;
    frame.hidden = true;
    empty.hidden = false;
    empty.textContent = 'No screenshot yet.';
    return;
  }
  if (img.dataset.url === url) return;
  img.dataset.url = url;
  img.onload = () => { frame.hidden = false; empty.hidden = true; };
  img.onerror = () => {
    frame.hidden = true;
    empty.hidden = false;
    empty.textContent = state.demo
      ? `Demo data has no screenshot files (${url}). Live runs show the browser here.`
      : `Screenshot unavailable: ${url}`;
  };
  img.src = url;
}

function renderRoute(events, status, gateOnStage) {
  const phases = events.map((e) => (isHeldClick(e) ? 3 : PHASE_OF[e.tool] ?? -1));
  let reached = Math.max(-1, ...phases);
  // A halt for page anomalies happens at eligibility; summary events don't advance the line.
  if (status === 'handoff_ready') reached = gateOnStage ? 3 : 4;
  const stopped = ['halted_anomaly', 'killed', 'failed'].includes(status);
  if (stopped) reached = Math.max(reached, 0);
  const labels = ['Find', 'Eligibility', 'Fill the form', 'Gate', 'Your turn'];
  const doing = ['finding', 'checking eligibility', 'filling', 'at the gate', ''];
  if (reached === 3) labels[3] = 'Gate closed';
  if (reached === 4) labels[3] = 'Gate held';
  if (stopped) labels[reached] = `${{ halted_anomaly: 'Halted', killed: 'Killed', failed: 'Failed' }[status]} · ${doing[reached]}`;
  if (status === 'halted_anomaly') labels[4] = 'Your turn: verify';
  for (const stop of $('route').children) {
    const phase = Number(stop.dataset.phase);
    stop.dataset.state = phase < reached ? 'done' : phase > reached ? 'todo' : stopped ? 'stopped' : 'now';
    stop.dataset.tone = status === 'halted_anomaly' ? 'warn' : 'bad';
    stop.lastElementChild.textContent = labels[phase];
  }
}

/** Which view takes the stage when the operator hasn't picked one. */
function stageFor(events, status, card) {
  const focus = status === 'killed' ? 'killed'
    : status === 'halted_anomaly' ? 'evidence'
    : gateSubject(events) ? 'gate' : null;
  if (focus === 'killed' || focus === 'evidence') return { focus, auto: focus };
  if (!focus) return { focus, auto: card ? 'card' : 'shot' };

  if (state.replay) {
    // In replay the gate shows while the cursor sits on the blocked actions.
    const last = events.at(-1);
    return { focus, auto: last.type === 'POLICY_BLOCKED' ? 'gate' : card ? 'card' : 'shot' };
  }
  state.gate ??= { at: Date.now() };
  const left = state.gate.at + GATE_HOLD_MS - Date.now();
  if (!card || left > 0) {
    if (left > 0 && !state.gateTimer) state.gateTimer = setTimeout(() => { state.gateTimer = null; render(); }, left + 20);
    return { focus, auto: 'gate' };
  }
  return { focus, auto: 'card' };
}

const FOCUS_LABEL = { gate: 'Policy gate', evidence: 'Evidence', killed: 'Kill switch' };

function statusSub(events, status, gateOnStage) {
  if (state.replay) return 'Played back from the audit log. No browser is running.';
  if (gateOnStage) return 'An irreversible action was denied in code';
  const fills = fillCount(events);
  const held = events.filter(isHeldClick).length;
  const card = cardFor(events);
  switch (status) {
    case 'running': return 'It will stop before anything it can’t undo';
    case 'handoff_ready': return card
      ? `${card.filled_fields.length} fields filled · ${card.blocked_actions.length} actions held for a human`
      : 'The application is waiting for you';
    case 'halted_anomaly': return fills ? `Stopped after ${fills} filled fields` : 'Stopped before filling a single field';
    case 'killed': return held ? `${held} actions had already been held` : 'The run was stopped before it finished';
    case 'failed': return events.findLast((e) => e.error)?.error ?? 'See the audit log';
    default: return '';
  }
}

function renderTicks() {
  fill($('ticks'), [state.runId, state.events.length], () => state.events.map((e) => {
    const tick = el('i');
    tick.dataset.kind = e.type === 'KILLED_BY_USER' || e.error ? 'killed' : e.policy_result ?? (isMinor(e) ? 'minor' : '');
    return tick;
  }));
  [...$('ticks').children].forEach((tick, i) => {
    const at = i + 1;
    tick.dataset.at = at === state.replay.cursor ? 'now' : at > state.replay.cursor ? 'future' : 'past';
  });
}

function render() {
  const events = visibleEvents();
  const status = statusOf(events);
  const liveStatus = statusOf(state.events);
  const card = cardFor(events);

  const { focus, auto } = stageFor(events, status, card);
  if (auto !== state.lastAuto) { state.lastAuto = auto; state.pinned = null; }
  const available = { shot: true, card: Boolean(card), ...(focus && { [focus]: true }) };
  const tab = available[state.pinned] ? state.pinned : auto;
  const gateOnStage = tab === 'gate' && (status === 'running' || status === 'handoff_ready');

  const badge = $('status');
  badge.dataset.status = status;
  badge.dataset.mood = gateOnStage ? 'gate' : '';
  const label = gateOnStage ? 'Stopped at the gate'
    : state.replay && status === 'running' ? 'Agent was working'
    : STATUS[status] ?? status;
  const text = badge.querySelector('.status-text');
  if (text.textContent !== label) text.textContent = label;
  $('replay-tag').hidden = !state.replay;
  $('status-sub').textContent = statusSub(events, status, gateOnStage && !state.replay);
  document.querySelector('.signbar').dataset.mood = status === 'killed' ? 'killed' : '';

  const total = (pick) => events.reduce((sum, e) => sum + (pick(e) ?? 0), 0);
  $('cost').textContent = money(total((e) => e.cost_usd));
  $('tokens').textContent = `${total((e) => e.usage?.input_tokens).toLocaleString('en-US')} / ${total((e) => e.usage?.output_tokens).toLocaleString('en-US')}`;
  const blocked = blockedCount(events);
  $('blocked-count').textContent = String(blocked);
  $('blocked-stat').dataset.hot = String(blocked > 0);

  if (liveStatus !== 'running') state.killPending = false;
  const canKill = liveStatus === 'running' && !state.replay && !state.killPending;
  $('kill').disabled = !canKill;
  $('kill-hint').textContent = state.killPending ? 'Stopping…'
    : canKill ? 'Stops the run instantly'
    : state.replay ? 'Disabled during replay'
    : liveStatus === 'killed' ? 'Run killed'
    : 'No active run';

  renderTimeline(events);
  $('event-count').textContent = events.length ? `${events.length} events` : '';
  document.querySelector('nav').hidden = Boolean(state.replay);
  renderRoute(events, status, gateOnStage);

  renderCard(card, status);
  if (focus === 'gate') renderGate(events);
  if (focus === 'evidence') renderEvidence(events, card);
  if (focus === 'killed') renderKilled(events);

  $('tab-focus').hidden = !focus;
  $('tab-focus').textContent = FOCUS_LABEL[focus] ?? '';
  $('tab-focus').dataset.tab = focus ?? '';
  $('tab-card').disabled = !card;
  $('tab-focus').setAttribute('aria-pressed', String(Boolean(focus) && tab === focus));
  $('tab-card').setAttribute('aria-pressed', String(tab === 'card'));
  $('tab-shot').setAttribute('aria-pressed', String(tab === 'shot'));
  $('tab-shot').textContent = state.replay ? 'What the agent saw' : 'What the agent sees';
  // The gate sits on top of the browser it stopped.
  $('shot-view').hidden = tab !== 'shot' && tab !== 'gate';
  $('gate-view').hidden = tab !== 'gate';
  $('evidence-view').hidden = tab !== 'evidence';
  $('killed-view').hidden = tab !== 'killed';
  $('card-view').hidden = tab !== 'card';
  renderShot(events, tab === 'shot');

  $('replay-toggle').hidden = !isFinished(liveStatus);
  $('replay-toggle').textContent = state.replay ? 'Exit replay' : '▶ Replay run';
  $('replay-bar').hidden = !state.replay;
  if (state.replay) {
    const { cursor, timer } = state.replay;
    $('prev').disabled = cursor <= 1;
    $('next').disabled = cursor >= state.events.length;
    $('play').textContent = timer ? '❚❚ Pause' : '▶ Play';
    $('scrub').max = String(state.events.length);
    $('scrub').value = String(cursor);
    $('position').textContent = `${cursor} / ${state.events.length}`;
    renderTicks();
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
  // Full IDs stay as values; the label is shortened to fit the sign bar.
  const short = (id) => (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id) ? `run ${id.slice(0, 8)}` : id);
  select.replaceChildren(...(state.runs.length
    ? [...state.runs].reverse().map((id) => new Option(short(id), id))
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
  clearTimeout(state.gateTimer);
  Object.assign(state, {
    runId, events: [], seen: new Set(), card: null, cardRequested: false, replay: null, killPending: false,
    pinned: null, lastAuto: null, gate: null, gateTimer: null, queued: null, source: null, demoTimer: null,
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
      if (fresh.length) state.queued = fresh.at(-1);
      renderRuns();
    }
    // Follow a newly started run unless the operator is busy with an active or replayed one,
    // or the current run's gate and card are still having their moment.
    // Only a gate that just happened counts; browsing an old run must not delay a live one.
    const held = state.events.findLast(isHeldClick);
    const showing = held && Date.now() - Date.parse(held.timestamp) < GATE_HOLD_MS + CARD_HOLD_MS;
    if (state.queued && !state.replay && !showing && statusOf(state.events) !== 'running') openRun(state.queued);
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
  state.pinned = null;
  // Leaving replay returns to the finished run without replaying the live gate hold.
  if (state.gate) state.gate.at = 0;
  render();
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('play').onclick = togglePlay;
$('scrub').oninput = (e) => { stopReplayTimer(); seek(Number(e.target.value)); };
$('kill').onclick = kill;
for (const id of ['tab-shot', 'tab-card', 'tab-focus']) {
  $(id).onclick = () => {
    state.pinned = id === 'tab-focus' ? $(id).dataset.tab : id.slice(4);
    render();
  };
}
document.addEventListener('keydown', (e) => {
  if (!state.replay || e.target.closest('input, select, button, summary')) return;
  if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === ' ') togglePlay();
  else return;
  e.preventDefault();
});

async function start() {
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
  $('run-select').onchange = (e) => openRun(e.target.value || null);
  const wanted = params.get('run');
  openRun(runs.includes(wanted) ? wanted : runs.at(-1) ?? null);
  setTimeout(pollRuns, RUN_POLL_MS);
}

start();
