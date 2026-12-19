// New run: discover with web search, or pick sources (demo portals ticked by default),
// see the models and optionally change them for this run.
import { $, api, el, STAGES, STAGE_LABEL, announce, confirmDialog, problem, uid } from './ui.js';
import {
  config, loadConfig, stageHead, stageRow, stageSummary, unavailableReason, unavailableNote, stagesCopy,
  enabledSources, kindChip, keywordsText, loadPostings, postingLine, autoSubmitOn, MAX_POSTINGS,
} from './config.js';
import { discoverBlock, searchSource } from './discover.js';

/** Starting more runs than this asks first. */
const CONFIRM_ABOVE = 10;

const dialog = () => $('newrun');

export async function openNewRun({ onStarted, onSettings, onSourcesChange = () => {}, discover = false }) {
  const box = dialog();
  const form = $('newrun-form');
  form.replaceChildren(el('div', { className: 'dlg-body' }, el('p', { className: 'muted', textContent: 'Loading…' })));
  if (!box.open) box.showModal();
  await loadConfig(!config.sources || !config.settings);
  build(form, { onStarted, onSettings, onSourcesChange, discover });
}

/** The server can't start runs (it predates the job queue, or is unreachable). */
function unsupported(form) {
  const close = el('button', { type: 'button', className: 'btn btn-primary', textContent: 'Close' });
  close.onclick = () => dialog().close();
  form.replaceChildren(
    el('div', { className: 'dlg-body' },
      el('div', { className: 'dlg-head' }, el('h2', { id: 'newrun-title', textContent: 'New run' }),
        el('p', { textContent: problem(config.errors.sources, 'starting runs from the dashboard') })),
      el('p', { className: 'dlg-sec' }, 'Start one from a terminal instead: ', el('code', { textContent: 'npm run handoff -- run' }))),
    el('div', { className: 'dlg-foot' }, el('span', { className: 'push' }), close));
  close.focus();
}

function build(form, { onStarted, onSettings, onSourcesChange, discover }) {
  if (!config.sources) { unsupported(form); return; }
  const base = stagesCopy(config.settings?.stages);
  const stages = stagesCopy(config.settings?.stages);
  const error = el('p', { className: 'dlg-error', role: 'alert' });
  const start = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Start run' });
  const cancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
  cancel.onclick = () => dialog().close();

  const head = el('div', { className: 'dlg-head' },
    el('h2', { id: 'newrun-title', textContent: 'New run' }),
    el('p', { textContent: autoSubmitOn()
      ? 'Handoff finds postings, checks you’re eligible, drafts answers, fills the form and submits it. It never pays, signs or gives consent, and it stops to ask when something looks wrong.'
      : 'Handoff finds the opportunity, checks you’re eligible, drafts answers and fills the form. Nothing is sent until you approve it with one click.' }));

  /** Queue runs, close the dialog and hand the jobs to the dashboard. */
  const queue = async (body) => {
    const result = await api('/api/jobs', { method: 'POST', body });
    const jobs = Array.isArray(result?.jobs) ? result.jobs : [];
    dialog().close();
    const queued = jobs.filter((j) => j.state === 'queued').length;
    announce(`${jobs.length} run${jobs.length === 1 ? '' : 's'} started${queued ? `, ${queued} queued` : ''}.`);
    onStarted(jobs);
  };
  // Safety ceiling for this run only (servers that predate it have no safetyLevel setting).
  const baseLevel = config.settings?.safetyLevel;
  const level = baseLevel && el('select', { className: 'input', id: 'run-safety' },
    [['strict', 'Strict'], ['balanced', 'Balanced'], ['autonomous', 'Autonomous']].map(([v, t]) => new Option(t, v)));
  if (level) level.value = baseLevel;
  const overrides = () => {
    const override = Object.fromEntries(STAGES.filter((s) => JSON.stringify(stages[s]) !== JSON.stringify(base[s])).map((s) => [s, stages[s]]));
    const out = Object.keys(override).length ? { stages: override } : {};
    if (level && level.value !== baseLevel) out.safetyLevel = level.value;
    return out;
  };

  // Sources: only the demo portals start ticked, so a run never fans out to every board by accident.
  // Web search isn't in this list; it has its own block above.
  const sourcesSet = el('fieldset', { className: 'dlg-sec' }, el('legend', { textContent: 'Sources' }));
  const usable = enabledSources().filter((s) => s.kind !== 'search');
  const pickers = usable.map((source) => sourcePick(source, () => update(), source.kind === 'mock'));
  let tools = null;
  let list = null;
  if (pickers.length) {
    tools = pickTools(pickers, () => update());
    list = el('div', { className: 'pick-list' }, pickers.map((p) => p.node), tools.empty);
    sourcesSet.append(tools.node, list);
  } else {
    sourcesSet.append(el('p', { className: 'hint' }, config.sources?.some((s) => s.kind !== 'search') ? 'Every source is turned off. ' : 'No sources are set up yet. ',
      Object.assign(el('button', { type: 'button', className: 'link-inline', textContent: 'Manage sources in Settings' }), {
        onclick: () => { dialog().close(); onSettings('set-sources'); },
      }), '.'));
  }

  // Models: a read-only summary; the editors sit behind a disclosure.
  const summary = el('dl', { className: 'model-sum' });
  const renderSummary = () => {
    summary.replaceChildren(...STAGES.flatMap((stage) => {
      const reason = unavailableReason(stages[stage].backend);
      const changed = JSON.stringify(stages[stage]) !== JSON.stringify(base[stage]);
      return [
        el('dt', { textContent: STAGE_LABEL[stage] }),
        el('dd', {}, stageSummary(stages[stage]), changed && el('span', { className: 'tag', textContent: 'this run' }),
          reason && el('span', { className: 'stage-warn', textContent: reason })),
      ];
    }));
  };
  const editors = el('div', { className: 'stage-list compact' }, stageHead(),
    STAGES.map((stage) => stageRow(stage, stages[stage], () => { renderSummary(); update(); }, { prefix: 'run' })));
  const change = el('details', { className: 'more' },
    el('summary', { textContent: baseLevel ? 'Change models or safety ceiling for this run' : 'Change models for this run' }),
    editors, unavailableNote(),
    level && el('label', { className: 'fld run-safety' }, el('span', { className: 'fld-label', textContent: 'Safety ceiling' }), level),
    el('p', { className: 'hint' }, 'Only this run. To change the defaults, ',
      Object.assign(el('button', { type: 'button', className: 'link-inline', textContent: 'open Settings' }), {
        onclick: () => { dialog().close(); onSettings(); },
      }), '.'));
  change.ontoggle = () => { summary.hidden = change.open; };
  renderSummary();
  const models = el('section', { className: 'dlg-sec', ariaLabelledby: 'newrun-models' },
    el('h3', { id: 'newrun-models', className: 'legend', textContent: 'Models' }),
    config.settings ? null : el('p', { className: 'hint', textContent: 'Settings are unavailable on this server, so the run uses its default models.' }),
    summary, change);

  const max = config.settings?.maxConcurrentRuns;
  const cap = config.settings?.spendCapUsd;
  const foot = el('div', { className: 'dlg-foot' },
    el('p', { className: 'hint', textContent: [max && `${max} at a time, the rest queue`, cap && `$${cap.toFixed(2)} cap per source run`].filter(Boolean).join(' · ') }),
    el('span', { className: 'push' }), cancel, start);

  const search = searchSource();
  const discovery = search && discoverBlock(search, {
    apply: (id, ids) => queue({ sources: [id], postings: { [id]: ids }, ...overrides() }),
    // A kept board joins the checklist right away, unticked.
    added: (source) => {
      if (!list) return;
      const pick = sourcePick(source, () => update(), false);
      pickers.push(pick);
      list.insertBefore(pick.node, tools.empty);
      update();
    },
    changed: () => onSourcesChange(),
  });

  const picked = () => pickers.filter((p) => p.box.checked).map((p) => p.box.value);
  const update = () => {
    const n = picked().length;
    tools?.sync();
    start.disabled = !n;
    start.textContent = n > 1 ? `Start ${n} runs` : 'Start run';
    error.textContent = '';
  };
  update();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const sources = picked();
    if (!sources.length) { error.textContent = 'Pick at least one source.'; return; }
    const postings = Object.fromEntries(pickers.filter((p) => p.box.checked && p.postings().length).map((p) => [p.box.value, p.postings()]));
    if (sources.length > CONFIRM_ABOVE) {
      const ok = await confirmDialog({
        title: `Start ${sources.length} runs?`,
        body: `They queue ${max ?? 2} at a time.${autoSubmitOn() ? ' Each run can submit applications on its own.' : ''}`,
        confirm: `Start ${sources.length} runs`,
      });
      if (!ok) { start.focus(); return; }
    }
    start.disabled = true;
    start.textContent = 'Starting…';
    try {
      await queue({ sources, ...(Object.keys(postings).length && { postings }), ...overrides() });
    } catch (err) {
      update();
      error.textContent = err.status === 404
        ? 'This server can’t start runs from the dashboard yet. Start one from a terminal: npm run handoff -- run'
        : problem(err, 'the run queue');
    }
  };

  form.replaceChildren(el('div', { className: 'dlg-body' }, head, discovery?.node, sourcesSet, models, error), foot);
  if (discover && discovery) {
    discovery.input.focus({ preventScroll: true });
    discovery.node.scrollIntoView({ block: 'start' });
  } else {
    (start.disabled ? pickers[0]?.box : start)?.focus({ preventScroll: true });
    form.querySelector('.dlg-body').scrollTop = 0;
  }
}

/** Search, "select all shown" and a running count, so a long source list stays usable. */
function pickTools(pickers, onChange) {
  const search = el('input', { className: 'input', type: 'search', placeholder: 'Search sources', ariaLabel: 'Search sources by name or board token', autocomplete: 'off', spellcheck: false });
  const tally = el('p', { className: 'pick-tally', role: 'status' });
  const empty = el('p', { className: 'src-empty', textContent: 'No sources match your search.', hidden: true });
  const shown = () => pickers.filter((p) => !p.node.hidden);
  const bulk = (label, checked) => Object.assign(el('button', { type: 'button', className: 'btn btn-sm', textContent: label }), {
    onclick: () => { for (const p of shown()) p.box.checked = checked; onChange(); },
  });
  const sync = () => {
    const selected = pickers.filter((p) => p.box.checked);
    const hidden = selected.filter((p) => p.node.hidden).length;
    tally.textContent = `${selected.length} of ${pickers.length} selected${hidden ? ` (${hidden} not shown)` : ''}`;
  };
  search.oninput = () => {
    const q = search.value.trim().toLowerCase();
    for (const p of pickers) p.node.hidden = Boolean(q) && !p.text.includes(q);
    empty.hidden = Boolean(shown().length);
    sync();
  };
  // Enter in the search box must never start the runs.
  search.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
  return {
    node: el('div', { className: 'pick-tools' }, search,
      el('div', { className: 'pick-actions' }, tally, el('span', { className: 'push' }), bulk('Select all shown', true), bulk('Clear shown', false))),
    empty, sync,
  };
}

/**
 * A compact source checkbox with an optional "Postings" disclosure. No postings ticked means
 * the agent picks the best matches itself.
 */
function sourcePick(source, onChange, checked) {
  const box = el('input', { type: 'checkbox', value: source.id, checked });
  box.onchange = onChange;
  const chosen = new Set();
  const label = el('span', { textContent: 'Postings' });
  const note = () => {
    label.textContent = chosen.size ? `${chosen.size} chosen` : 'Postings';
  };
  const body = el('div', { className: 'pick-body', id: uid('pick'), hidden: true });
  const open = source.kind && el('button', { type: 'button', className: 'pick-open', ariaLabel: `Choose postings from ${source.name}`, ariaControls: body.id }, label);
  const load = async () => {
    if (body.dataset.loaded) return;
    body.replaceChildren(el('p', { className: 'hint', textContent: 'Loading postings…' }));
    try {
      const list = await loadPostings(source.id);
      body.dataset.loaded = '1';
      if (!list.length) {
        body.replaceChildren(el('p', { className: 'hint', textContent: 'No open postings match right now. Handoff will look again when the run starts.' }));
        return;
      }
      body.replaceChildren(
        el('p', { className: 'hint', textContent: `Tick up to ${MAX_POSTINGS}, or leave all unticked and Handoff picks the best matches.` }),
        el('div', { className: 'check-list postings-checks' }, list.map((p) => {
          const pick = el('input', { type: 'checkbox', value: p.id, checked: chosen.has(p.id) });
          pick.onchange = () => {
            if (pick.checked && chosen.size >= MAX_POSTINGS) { pick.checked = false; announce(`Up to ${MAX_POSTINGS} postings per source.`); return; }
            if (pick.checked) { chosen.add(p.id); box.checked = true; } else chosen.delete(p.id);
            note(); onChange();
          };
          return el('label', { className: 'check' }, pick, el('span', { className: 'posting' }, ...postingLine(p)));
        })));
    } catch (err) {
      body.replaceChildren(el('p', { className: 'field-err', textContent: problem(err, 'postings for this source') }));
    }
  };
  if (open) {
    open.setAttribute('aria-expanded', 'false');
    open.onclick = () => {
      body.hidden = !body.hidden;
      open.setAttribute('aria-expanded', String(!body.hidden));
      if (!body.hidden) load();
    };
  }
  const node = el('div', { className: 'pick' },
    el('div', { className: 'pick-row' },
      el('label', { className: 'check', title: source.kind ? `Keywords: ${keywordsText(source)}` : source.url }, box,
        el('span', { className: 'pick-name', textContent: source.name }), source.kind && kindChip(source.kind)),
      open || null),
    source.kind && body);
  return { node, box, text: `${source.name} ${source.target ?? ''}`.toLowerCase(), postings: () => [...chosen] };
}
