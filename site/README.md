# Handoff website

The public landing page for Handoff, an agent that finds internships and jobs, checks eligibility, fills each application and stops at Ready to submit until you approve it. Pay, sign and consent are always blocked. Static HTML, CSS and a little JavaScript. No build step, no server code.

## Preview

From the repository root:

```bash
npx serve site
```

Then open the URL it prints (usually http://localhost:3000). Any static server works, for example `python3 -m http.server -d site 8080`. Opening `site/index.html` straight from disk also works.

## Publish on GitHub Pages

Every path in the site is relative, so it works from a project subpath such as `https://<user>.github.io/handoff/`. Publish the `site/` folder with a Pages workflow (`actions/upload-pages-artifact` with `path: site`), or copy its contents to a `gh-pages` branch.

## What is on the page

- **The replay** in the first screen steps through the smoke-mode run recorded on 2026-11-30 in `traces/demo/demo-college-fellowship-2579be66.jsonl` (screenshots in the folder of the same name): 10 fills on the College AI Fellowship mock portal, Submit Application held for approval, Pay $20 Rush Fee denied, then Ready to submit. The step data is copied into `app.js`. Values the JSONL stores as `[REDACTED]` are shown as the run's own screenshots captured them. Without JavaScript the panel shows the final state.
- **When does it submit?** and **Safety ceiling, hard limits** follow `README.md` and `SAFETY.md`, with rule names from `src/policy/gate.ts`. Update `index.html` if a rule, a default or the board count changes.
- **The injection box** runs the same pattern as `src/tools/extract.ts` in the browser. If the pattern changes, update `app.js` too.
- **Pictures** in `img/` are real screenshots: the four `college-step-*.webp` come from the recorded run above, `trap-portal-step-0.webp` from the trap portal, and `dash-halt.webp` from an earlier dashboard version (the caption says so).
- **Numbers** come from `tests/trap-pack/RESULTS.md` (Browser Agent 0/3 to 3/3), `tests/results/trap-pack-2026-11-28.md` (23 of 23) and `docs/live-review-halts.md` (Balanced re-run: 14 ready, 16 correct holds, $0.13, 0 submitted).

## Libraries

- Fonts: IBM Plex Sans 400/500/600, self-hosted in `fonts/` (SIL OFL, see `fonts/OFL.txt`), same files as the dashboard.
- [Motion](https://motion.dev) 11.18.2, loaded from jsDelivr as an ES module, for the replay's spring animations. If it fails to load, CSS animations take over.
