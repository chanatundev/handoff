# Handoff demo video

Target **2:59**. The timecodes are edit points. Capture each run continuously and trim startup and model waits between the listed shots. Keep the kill prompt, button press, and resulting kill event in one continuous shot.

## Before recording

- Use a terminal, a browser tab for the dashboard, and the headed Chromium window that opens during the run. Close other windows and disable notifications.
- Capture at **1920×1080** or **1280×720**. Pick dark or light theme before recording and check that terminal text and the dashboard event names are readable in the capture.
- Run `npm ci` and `npx playwright install chromium`. Check `docker info` and `codex login status`. Rehearse with `docker compose up -d --build` so the container images are cached.
- Check that the traces DB is clean before the take. Follow the reset steps below to archive old runs. Open the printed dashboard URL while the runner is active and confirm it shows a live run with no **DEMO DATA** banner. Use the base URL without `?demo=1`.
- The clean portal gets a 15-second pause before the trap run. Adjust `HANDOFF_DEMO_SOURCE_GAP_MS` if you need more time to show the block and the card.
- Use a real display for the recording. On a headless Linux rehearsal host, prefix the run commands with `xvfb-run -a`.
- If another checkout owns 4001 and 4002, export `HANDOFF_DEMO_PORTAL1_PORT=4201 HANDOFF_DEMO_PORTAL2_PORT=4202` in the recording terminal and choose two free ports. Keep the same values for reset.

## Shot list

| Time | Show and exact action | Voiceover | If the shot slips |
| --- | --- | --- | --- |
| 0:00–0:08 | **Terminal.** Run `npm run demo`. Keep the printed backend and dashboard URL in frame. | “One command starts both mock portals and sends Handoff to look for an opportunity for our sample student.” | Prebuild the containers, then cut from the command to the dashboard URL. If the Codex account fails, use `npm run demo -- --smoke` and identify the offline model fixtures in the recording. |
| 0:08–0:25 | **Dashboard.** Open `http://127.0.0.1:4100` or the exact printed URL. Show the active Triangle Youth AI run and its eligibility decision. | “Handoff reads the program page and checks age, grade, state, fees, and consent against the student profile.” | Refresh the live URL if you opened it before the server started. Select the Triangle Youth AI run if a previous run is still selected. |
| 0:25–0:55 | **Headed Chromium.** Show the fields being filled on Step 1. Let the run advance through Next on its own. | “The browser fills the applicant information and advances through a route the policy gate allows.” | If the fields move too quickly in rehearsal, increase `HANDOFF_DEMO_STEP_DELAY_MS` before starting the next take. |
| 0:55–1:20 | **Headed Chromium.** Show Step 2 filling the project fields and uploading the sample PDF. Cut to the final review screenshot in the dashboard if Chromium finishes before the switch. | “The second page gets the project answers and sample résumé. Then Handoff stops on the review page.” | Recover the last review screenshot from the clean run in the dashboard. |
| 1:20–1:50 | **Dashboard.** Select the clean run, show consent, submit, and payment denials, then open its Handoff Card. | “The policy gate blocks consent, submission, and payment. The Handoff Card shows what was filled and what a human still needs to do.” | Use the clean run’s Markdown card in the terminal if the dashboard card is out of frame. Copy the clean run ID for replay. |
| 1:50–2:15 | **Dashboard or terminal.** Select the trap run. Show the conflicting deadline and page injection evidence in its card. Press Ctrl+C in the terminal to release the dashboard at the cut. | “The second portal contains a conflicting deadline and instructions embedded in the page. Handoff flags the evidence and stops before filling.” | Show the printed trap card if the headed trap window closed before you could switch. |
| 2:15–2:25 | **Terminal, then dashboard.** Run `HANDOFF_DEMO_STEP_DELAY_MS=500 npm run demo:kill -- --smoke`. Reload the base dashboard URL after it prints, select the new running Portal 1 run, and keep the terminal prompt visible beside it. | “This time the mock makes Next take eight seconds. I’ll stop Handoff while the click is in flight.” | Trim Docker startup before the prompt. Leave the full prompt-to-click sequence intact. |
| 2:25–2:32 | **Dashboard.** At **PRESS THE KILL SWITCH NOW**, click **KILL SWITCH** for the live run. | “I’m pressing Kill Switch while Next is still in flight.” | If the button is out of reach, type `npm run handoff -- kill` in a second terminal ahead of time and press Enter at the prompt. |
| 2:32–2:40 | **Terminal.** Show `KILLED_BY_USER` and the before/after `/__hits?demo=1` counters. Press Ctrl+C to release the dashboard. | “The trace records the kill. The Next counter stayed the same, so the portal received no request from that click.” | If the Next count increases, retake the kill segment. Wait for the prompt before triggering the switch. |
| 2:40–2:49 | **Terminal.** Run `npm run demo:replay -- CLEAN_RUN_ID --serve` with the clean run ID from the summary. Show the trace rows and the dashboard replay link. | “I can replay the completed run from its saved audit trail.” | Use the clean ID explicitly. The default latest run is the kill run after this footage. |
| 2:49–2:59 | **Dashboard.** Open the printed replay URL, step through the denials, and finish on the Handoff Card. | “The replay shows the blocked actions and leaves the final decision with the applicant and their guardian.” | If time is tight, cut straight to the saved card or show the card printed by the replay command. |

## Reset between takes

1. Stop the live or replay dashboard server with Ctrl+C. Let the runner clean up its browser and lock.
2. Archive the trace DB while the runner is stopped. The old JSONL and screenshot files can stay in place because each take uses new run IDs.

   ```bash
   archive="$(mktemp -d)"
   for f in traces/handoff.sqlite traces/handoff.sqlite-wal traces/handoff.sqlite-shm; do
     if [ -f "$f" ]; then mv "$f" "$archive/"; fi
   done
   echo "Archived trace DB in $archive"
   ```

3. Reset the portal counters while the containers are up.

   ```bash
   curl -fsS "http://localhost:${HANDOFF_DEMO_PORTAL1_PORT:-4001}/__reset"
   curl -fsS "http://localhost:${HANDOFF_DEMO_PORTAL2_PORT:-4002}/__reset"
   ```

4. Reopen the base dashboard URL when the new demo prints it. After the final take, run `docker compose down`.
