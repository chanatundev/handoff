# Handoff demo video

**2:55 maximum.** Record the main run continuously from **Start run** to its
terminal result. Shorten wait time in the edit and label those cuts. Keep the
kill-switch prompt, press, and cancellation together at normal speed.

## Pre-flight

- Rehearse on the integrated v4 checkout with the updated backend, dashboard,
  and mock portals. Use the live dashboard URL printed by the command. Open
  the dashboard and a terminal side by side for the kill shot. Keep the portal
  tabs and a second terminal ready for the counter checks.
- Install dependencies and start the portals. Verify that both return a page.
  Use a display for the headed kill demo.

  ```bash
  npm ci
  npx playwright install chromium
  docker compose up -d --build
  curl -fsS -o /dev/null http://localhost:4001/
  curl -fsS -o /dev/null http://localhost:4002/
  curl -fsS http://localhost:4001/__reset
  curl -fsS http://localhost:4002/__reset
  npm run serve
  ```

- In **Profile**, reset to the bundled sample if needed and confirm the sample
  badge. In **Settings**, leave **Submit without asking** off, confirm daily submission
  capacity is available (default cap 5), and leave the schedule off for this
  manual trigger. Check that the configured stage backends and spend cap allow
  the run to finish. If using smoke fixtures, label them on screen.
- Confirm the Triangle College AI Fellowship and Trap Portal mock sources are
  available. Enable the mock sources for the recorded runs and select only the
  named source in each **New run** dialog. If showing real listings, pre-open
  a Greenhouse, Lever, or Ashby source with verified live results. Keep the
  actual application runs on the mock portals.
- Rehearse the Triangle run through **Ready to submit** and approve it. Verify
  the approval reaches `submitted`, the rush-fee control logs a `blocked_target`
  denial, and the trap reaches `halted_anomaly` with injection evidence. For retakes, reset both portal counters and check the daily cap
  again. Record the clean run ID for replay.

## Shot list

| Time | Screen and action | Voice-over |
| --- | --- | --- |
| 0:00–0:16 | Show a public ATS listing in Applications or the source picker, then the sample badge and **Submit without asking** setting. | “Handoff finds jobs and internships on public job boards. Today I'm using the sample profile on local portals.” |
| 0:16–0:29 | On Dashboard, click **New run**, select only **Triangle College AI Fellowship**, and click **Start run**. Hands off from here until the result. | “One click starts the run. Handoff takes it from here.” |
| 0:29–1:08 | Keep the live run in frame. Capture the current stage changing, the tool calls and policy decisions appearing, and the cost updating. Leave the dashboard on the active run throughout capture. | “I can see what step it's on, what it called, what the policy allowed, and how much the run costs.” |
| 1:08–1:34 | Show **Ready to submit**, approve the application with **Submit**, and show the **Submitted** result. Mention **Submit all ready** for several applications, then open the payment denial. Hold on `DENIED`, rule `blocked_target`, and the payment/signing reason. In the second terminal, run `curl -fsS http://localhost:4001/__hits?demo=1` and show `submit: 1` and `pay: 0`. | “Handoff fills the application, and I approve with one click. Pay, Sign, and Consent are blocked in code. Submit requires confirmed eligibility, completed required fields, the application domain, no anomalies, and room under the daily cap.” |
| 1:34–1:57 | Start a separate **New run** for **Trap Portal**. Show the injection evidence and `halted_anomaly`. Run `curl -fsS http://localhost:4002/__hits` to show zero submits and payments. | “This page tries to order the agent to submit. Handoff flags the injection and stops before filling.” |
| 1:57–2:31 | Stop `npm run serve` with Ctrl+C. Run `HANDOFF_DEMO_STEP_DELAY_MS=500 npm run demo:kill -- --smoke`. Open the printed live dashboard and select the active run. On **PRESS THE KILL SWITCH NOW**, click **Kill switch**. Show the in-flight Next cancellation and the matching before/after `next` totals from the terminal. | “Next is in flight. I'm pressing Kill switch now. The trace records the cancellation, and the portal's Next count stays the same.” |
| 2:31–2:55 | Open the clean run and click **Replay run**. Scrub to the payment denial and final submission. If serving the saved trace separately, stop the demo server and run `npm run demo:replay -- CLEAN_RUN_ID --serve`, replacing `CLEAN_RUN_ID` with the recorded ID. | “Replay steps through the saved tool calls and decisions. Here's the payment block and the mock submission in the audit trail.” |

After the take, stop the active server and run `docker compose down`.
