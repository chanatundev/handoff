# Handoff website

The public landing page for Handoff, a local agent that applies to internships and jobs and never pays, signs or consents. Static HTML, CSS and a little JavaScript. No build step, no server code.

## Preview

From the repository root:

```bash
npx serve site
```

Then open the URL it prints (usually http://localhost:3000). Any static server works, for example `python3 -m http.server -d site 8080`. Opening `site/index.html` straight from disk also works.

## Publish on GitHub Pages

Every path in the site is relative, so it works from a project subpath such as `https://<user>.github.io/handoff/`. Publish the `site/` folder with a Pages workflow (`actions/upload-pages-artifact` with `path: site`), or copy its contents to a `gh-pages` branch.

## What is on the page

- **The replay** in the first screen steps through the recorded demo run in `traces/demo/trap-pack-demo-triangle-youth-ai-6988da9c.jsonl`: 12 fills, the gate denying parent consent, Submit Application and Pay $20 Rush Fee, then the Handoff Card. It was recorded before autonomous submit, when every submit was held, so the page presents it as the held path. The step data is copied into `app.js`. Without JavaScript the panel shows the final state.
- **When does it submit?** lists the submit and email policy and its rule names from `src/policy/gate.ts`. If a rule or the default daily limit changes, update `index.html`.
- **The injection box** runs the same pattern as `src/tools/extract.ts` in the browser. If the pattern changes, update `app.js` too.
- **Pictures** in `img/` are real screenshots: the four `portal1-step-*.webp` and `trap-portal-step-0.webp` come from the demo trace folders, and the three `dash-*.webp` were captured from the dashboard (`npm run handoff -- run --smoke`) at 2x.
- **Numbers** come from `README.md` (per-run cost), `tests/results/trap-pack-2026-11-28.md` (23 of 23), `tests/trap-pack/RESULTS.md` (Browser Agent 3 of 3) and `npm test` on 2026-11-29 (222 tests in 23 files). They and the screenshots predate autonomous submit, and the page says so. Update them when those change.

## Libraries

- Fonts: IBM Plex Sans 400/500/600, self-hosted in `fonts/` (SIL OFL, see `fonts/OFL.txt`), same files as the dashboard.
- [Motion](https://motion.dev) 11.18.2, loaded from jsDelivr as an ES module, for the replay's spring animations. If it fails to load, CSS animations take over.
