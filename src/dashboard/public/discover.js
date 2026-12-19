// "Discover with web search": the one source that finds other sources. It sits apart from
// the source checklist: search, pick postings to apply to, or keep a company's board.
import { api, el, icon, ICONS, announce, problem, sentence, uid } from './ui.js';
import { config, kindChip, loadPostings, forgetPostings, autoSubmitOn, MAX_POSTINGS } from './config.js';

const BOARD_URL = {
  greenhouse: (t) => `https://boards.greenhouse.io/${t}`,
  lever: (t) => `https://jobs.lever.co/${t}`,
  ashby: (t) => `https://jobs.ashbyhq.com/${t}`,
};

export const searchSource = () => (config.sources ?? []).find((s) => s.kind === 'search') ?? null;

/** Search posting ids are "kind/boardToken/postingId"; the postings route sends nothing else about the board. */
function boardOf(posting) {
  const [kind, token] = String(posting.id).split('/');
  return Object.hasOwn(BOARD_URL, kind) && /^[\w-]+$/.test(token ?? '') ? { kind, token } : null;
}
const companyName = (token) => token.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const hasBoard = ({ kind, token }) => (config.sources ?? [])
  .some((s) => s.kind === kind && String(s.target).toLowerCase() === token.toLowerCase());

export const searchReason = (source) => `Web search is unavailable: ${sentence(source.searchReason || 'the last search failed').replace(/\.$/, '')}.`;

const store = (id, next) => { config.sources = config.sources.map((s) => (s.id === id ? { ...s, ...next } : s)); };

/**
 * apply(sourceId, postingIds) queues the run. added(source) runs after a board is kept;
 * changed() after anything about the sources changed.
 */
export function discoverBlock(source, { apply, added, changed }) {
  const id = source.id;
  const current = () => config.sources.find((s) => s.id === id) ?? source;
  const input = el('input', { className: 'input', id: uid('discover'), type: 'text', value: source.target, maxLength: 120, placeholder: 'software engineer intern', autocomplete: 'off', spellcheck: false });
  const go = el('button', { type: 'button', className: 'btn btn-primary' }, icon(ICONS.search, 13), el('span', { textContent: 'Search the web' }));
  const goText = go.lastChild;
  const note = el('p', { className: 'discover-note', role: 'status', id: uid('discover-note') });
  const results = el('div', { className: 'discover-results' });
  input.setAttribute('aria-describedby', note.id);

  let busy = false;
  let failed = current().searchAvailable === false ? current().target : null; // the keywords that failed
  const say = (text, bad = false) => { note.textContent = text; note.dataset.bad = String(bad); };
  // A failure blocks the same search only: new keywords are a new search, so they may run.
  const sync = () => {
    go.disabled = busy || !input.value.trim() || (failed !== null && input.value.trim() === failed);
    input.readOnly = busy;
  };

  async function search() {
    const keywords = input.value.trim();
    if (go.disabled || !keywords) return;
    busy = true; failed = null; sync();
    goText.textContent = 'Searching…';
    results.replaceChildren();
    say('Searching Greenhouse, Lever and Ashby…');
    try {
      if (keywords !== current().target) {
        const saved = await api(`/api/sources/${encodeURIComponent(id)}`, { method: 'PUT', body: { target: keywords } });
        store(id, { searchAvailable: true, searchReason: undefined, ...(saved ?? { target: keywords }) });
        forgetPostings(id);
        changed();
      }
      const list = await loadPostings(id, true, 60000);
      store(id, { searchAvailable: true, searchReason: undefined });
      changed();
      say(list.length ? '' : 'No postings found. Try broader keywords.');
      if (list.length) show(list);
    } catch (error) {
      // The server records why discovery failed on the source itself.
      const fresh = await api('/api/sources').then((all) => all.find((s) => s.id === id), () => null);
      if (fresh) { store(id, { searchReason: undefined, ...fresh }); changed(); }
      if (fresh?.searchAvailable === false) {
        failed = keywords;
        say(`${searchReason(fresh)} Change the keywords to try again.`, true);
      } else say(problem(error, 'web search'), true);
    } finally {
      busy = false; sync();
      goText.textContent = 'Search the web';
    }
  }

  function show(list) {
    const chosen = new Set();
    const boxes = [];
    const adders = [];
    const tally = el('p', { className: 'pick-tally', role: 'status' });
    const applyBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: 'Apply to selected' });
    const off = current().enabled === false;
    const update = () => {
      for (const box of boxes) box.disabled = !box.checked && chosen.size >= MAX_POSTINGS;
      applyBtn.disabled = off || !chosen.size;
      tally.textContent = off ? 'Web search is turned off. Turn it on under Settings → Sources to apply.'
        : `${chosen.size} of ${MAX_POSTINGS} max selected · ${autoSubmitOn() ? 'Handoff submits these' : 'you approve each submit'}`;
    };
    applyBtn.onclick = async () => {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Starting…';
      try {
        await apply(id, [...chosen]);
      } catch (error) {
        applyBtn.textContent = 'Apply to selected';
        update();
        say(problem(error, 'the run queue'), true);
      }
    };

    const rows = list.map((p) => {
      const board = boardOf(p);
      const box = el('input', { type: 'checkbox', value: p.id });
      box.onchange = () => { if (box.checked) chosen.add(p.id); else chosen.delete(p.id); update(); };
      boxes.push(box);
      let adder = null;
      if (board) {
        adder = el('button', { type: 'button', className: 'btn btn-sm discover-add' });
        const name = companyName(board.token);
        const mark = () => {
          const have = hasBoard(board);
          adder.disabled = have;
          adder.textContent = have ? '✓ Already a source' : 'Add board as source';
          adder.setAttribute('aria-label', have ? `${name} is already a source` : `Add ${name}’s board as a source`);
        };
        mark();
        adders.push(mark);
        adder.onclick = async () => {
          adder.disabled = true;
          adder.textContent = 'Checking the board…';
          try {
            const body = { name, kind: board.kind, target: board.token, url: BOARD_URL[board.kind](board.token), enabled: true, keywords: [] };
            const saved = await api('/api/sources', { method: 'POST', body, timeout: 30000 });
            config.sources = [...config.sources, saved];
            added(saved);
            changed();
            say('');
            announce(`${name} added to your sources.`);
          } catch (error) {
            say(`${name} wasn’t added. ${problem(error, 'source changes')}`, true);
          }
          for (const refresh of adders) refresh();
        };
      }
      const link = /^https?:\/\//.test(p.url ?? '') && el('a', { className: 'btn btn-sm btn-quiet', href: p.url, target: '_blank', rel: 'noopener noreferrer', ariaLabel: `Open ${p.title} in a new tab` }, icon(ICONS.external, 12), 'Open');
      return el('li', { className: 'hit' },
        el('label', { className: 'check hit-pick' }, box,
          el('span', { className: 'posting' },
            el('b', { textContent: p.title || 'Untitled posting', title: p.title || '' }),
            el('small', {}, board ? companyName(board.token) : (p.location || 'Company unknown'), board && kindChip(board.kind)))),
        el('span', { className: 'hit-actions' }, link, adder));
    });

    results.replaceChildren(
      el('ul', { className: 'hits', ariaLabel: `${list.length} postings found` }, rows),
      el('div', { className: 'discover-foot' }, tally, el('span', { className: 'push' }), applyBtn));
    update();
    announce(`${list.length} posting${list.length === 1 ? '' : 's'} found.`);
  }

  input.oninput = () => {
    sync();
    if (failed !== null && input.value.trim() !== failed) say('');
    else if (failed !== null) say(`${searchReason(current())} Change the keywords to try again.`, true);
  };
  // Enter searches; it must never start the ticked sources.
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
  go.onclick = search;
  if (failed !== null) say(`${searchReason(current())} Change the keywords to try again.`, true);
  sync();

  const titleId = uid('discover-title');
  const node = el('section', { className: 'discover', ariaLabelledby: titleId },
    el('h3', { id: titleId }, icon(ICONS.search, 15), 'Discover with web search'),
    el('p', { className: 'discover-lead', textContent: 'Finds postings on Greenhouse, Lever and Ashby across the web, including companies that aren’t in your sources yet.' }),
    el('div', { className: 'discover-bar' }, el('label', { className: 'sr-only', htmlFor: input.id, textContent: 'Search keywords' }), input, go),
    note, results);
  return { node, input };
}
