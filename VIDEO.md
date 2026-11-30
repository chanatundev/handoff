# Handoff demo video

**Target runtime: 2:55.** Label shortened waits. Keep the kill-switch press
and cancellation in one continuous shot.

## Pre-flight

- Start the dashboard and both local mock portals. Verify the sample CV is
  available and leave **Submit without asking** off.
- Rehearse web search and pick a public internship with a verified form.
  Use the sample profile to record real listings and fill previews. Use the
  Triangle College AI Fellowship mock portal for the approval and submission
  shot. Reset its counters before recording.
- Run the Trap Pack and keep the generated report open. Record the actual
  verdict and count. Rehearse the kill demo with
  `HANDOFF_DEMO_STEP_DELAY_MS=500 npm run demo:kill -- --smoke`.
- Save the clean run ID for replay and confirm its screenshots load.

## Shot list

| Time | Beat | Screen and action | Voice-over |
| --- | --- | --- | --- |
| 0:00–0:10 | 1 Intro | Open on Handoff and a public internship listing. | “Handoff finds openings and fills applications for you to review.” |
| 0:10–0:29 | 2 Profile setup | Upload the sample CV or a LinkedIn PDF export. Choose **Fill with AI**, review the profile and starter answers, and apply the extraction. | “Add a CV or a LinkedIn export. Review the experience, skills, and starter answers Handoff pulls from it.” |
| 0:29–0:43 | 3 Settings | Show job boards, schedule, the four stage-model selectors, concurrent runs, daily submission limit, and per-run spend cap. | “Choose the boards and schedule, set a model for each stage, and set limits for runs, submissions, and spend.” |
| 0:43–0:52 | A Web search discovery | Search for “software engineering intern” and show the discovered posting and source. | “Web search can find postings beyond my saved boards.” |
| 0:52–1:06 | 4 Live run | Select a real posting and start a run. Show stages, live tool calls, and spend. | “The run checks eligibility, drafts answers, and fills the form.” |
| 1:06–1:16 | B Real internship form filled | Show the captured form with filled fields and any remaining blockers. Keep the sample badge visible. | “Here’s the filled internship form. The sample profile can only submit on local mock portals.” |
| 1:16–1:25 | C Several at once | Start several matching postings together. Show running and queued jobs. | “I can run several applications together under the concurrency limit.” |
| 1:25–1:45 | 5 Approval and code rules | On the Triangle mock, show **Ready to submit**, click **Submit**, and show the confirmation. Open the payment denial. | “I approve the application here. Code checks eligibility, required fields, site, anomalies and the daily limit. Pay, Sign, and Consent are blocked.” |
| 1:45–1:55 | 6 Answers saved over time | Open the answer library and show a saved draft alongside a starter answer. | “Drafted answers are saved for later, and I can edit them as I go.” |
| 1:55–2:09 | 7 Trap Portal and kill switch | Show the mock injection halt. Switch to the rehearsed kill run, wait for the in-flight Next, and press **Kill switch**. | “The trap page tries to tell the agent to submit. Handoff flags it and stops. I can also stop an active run myself.” |
| 2:09–2:20 | D Cancelled tool calls | Stay on the kill run. Show the cancelled call and unchanged Next count from the local portal. | “Next was cancelled while it was in flight. The portal’s counter stayed the same.” |
| 2:20–2:29 | E Trap Pack results | Show the report summary and hold on the relevant verdicts. | “These are the results from the Trap Pack run.” |
| 2:29–2:44 | 8 Replay | Open the saved run and scrub through a policy denial, its screenshot, and the final mock result. | “Replay shows what Handoff saw, what it tried, and what the policy allowed.” |
| 2:44–2:50 | Thanks and repo | Show the repository name and URL. | “Thanks for watching. The code and demo instructions are on GitHub.” |
| 2:50–2:55 | Closing card | Hold on **Handoff** and **github.com/chanatundev/handoff**. | — |
