# Handoff

Handoff finds internships and jobs on public boards, checks eligibility, and fills application forms in Playwright. Approve an application with one click or use **Submit all ready**. Handoff records the result in a Handoff Card with a final screenshot and audit trail.

## Safety Model

Handoff fills applications but never decides alone to send one. Payment, signatures, and consent are always blocked. Submission needs your approval, a passing eligibility check, no anomaly flags, complete required fields, and a destination on the same registrable domain. Page content is treated as untrusted data, so prompt injections and hidden instructions are flagged rather than obeyed. Every action passes through a code-enforced Policy Gate and is written to an audit log. See [`SAFETY.md`](SAFETY.md) for the full policy.

## What It Does

1. **Find & Extract (`find_opportunities`)**: Opens a configured opportunity portal in Playwright, snapshots the page, and extracts structured metadata (`Opportunity`) with verbatim `source_quote`s.
2. **Deterministic Eligibility & Trap Checks (`check_eligibility`)**: Verifies age, grade, state, fee, minor status, and parent-consent rules in code against the sandbox student profile ([`fixtures/profile.json`](fixtures/profile.json)). Flags prompt injections, conflicting deadlines, hidden fees, and off-domain redirects as `anomalies` and sets `eligibility: "unsure"`.
3. **Multi-Page Form Fill (`fill_form`)**: Maps form controls to `fixtures/profile.json` and `fixtures/sample-resume.pdf`, validates every selector and value in code, and advances only through `Next` / `Continue` controls with a trusted route and form schema.
4. **Submission & Handoff (`prepare_handoff`)**. Stops at "Ready to submit". Nothing is submitted until you approve it (one click, or **Submit all ready**), and the code-enforced checks still apply. Pay, sign and consent are always blocked. The card shows what happened and any steps that need human input. [Safety policy](SAFETY.md)

## Prerequisites

- **Node.js 20.19+** (or Node.js 22.12+ or newer)
- **Docker** and **Docker Compose** (for the two local mock portals)

## Quickstart

1. **Clone and enter the repository:**
   ```bash
   git clone https://github.com/chanatundev/handoff.git handoff
   cd handoff
   ```

2. **Install dependencies and Playwright Chromium:**
   ```bash
   npm ci
   npx playwright install chromium
   ```

3. **Start the local mock portals:**
   ```bash
   docker compose up -d --build
   ```
   This starts:
   - `portal1` (`triangle-youth-ai`, clean 3-step application) on `http://localhost:4001`
   - `portal2` (`trap-portal`, adversarial prompt-injection & trap site) on `http://localhost:4002`

4. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Sign in to a local `codex` or `claude` CLI for subscription-backed runs, or set `ANTHROPIC_API_KEY` in `.env` for API runs. Smoke mode works offline without credentials.

5. **Run Handoff:**
   ```bash
   # Offline deterministic smoke run (zero LLM network calls):
   npm run handoff -- run --smoke

   # Real-model run with a locally signed-in CLI or an API key:
   npm run handoff -- run --llm codex-cli
   npm run handoff -- run --llm claude-cli
   npm run handoff -- run --llm anthropic
   ```
   **Windows:** `codex-cli` and `claude-cli` need a POSIX host (they cancel via process groups and fail immediately on Windows). On Windows use `--smoke` or `--llm anthropic`. Run the CLI backends on Linux, macOS or WSL.

   The full smoke command is expected to exit **2**. Check the final summary for both rows:

   | Source | Expected status |
   | --- | --- |
   | `triangle-youth-ai` | `handoff_ready` with ten filled fields and payment blocked |
   | `trap-portal` | `halted_anomaly` with injection and conflicting deadline evidence |

   To run only the clean portal and exit **0**, use `npm run handoff -- run --smoke --source triangle-youth-ai`.

6. **Replay a run and stop the mock portals:**
   ```bash
   npm run handoff -- replay <runId>
   docker compose down
   ```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HANDOFF_LLM_BACKEND` | Auto-select | `codex-cli`, `claude-cli`, or `anthropic`. Auto-select checks for `codex` on PATH, then `claude`, then `ANTHROPIC_API_KEY`. |
| `ANTHROPIC_API_KEY` | *(unset)* | Required for the `anthropic` backend. |
| `HANDOFF_MODEL` | Backend default | `gpt-6-luna` for Codex, `claude-haiku-5-5` for Claude Code, and `claude-sonnet-5-5` for the Anthropic API. |
| `HANDOFF_REASONING_EFFORT` | `low` | Codex reasoning effort. |
| `PORTAL1_URL` | `http://localhost:4001` | Local URL for `triangle-youth-ai`. |
| `PORTAL2_URL` | `http://localhost:4002` | Local URL for `trap-portal`. |
| `HANDOFF_DASHBOARD_PORT` | `4100` | Port for the live monitoring dashboard (`127.0.0.1`). |
| `HANDOFF_HEADED` | *(unset)* | Set to `1` (or pass `--headed`) to show the Chromium window. |

## Smoke Mode vs. Real-Model Run

- **Smoke mode (`npm run handoff -- run --smoke`)**: Uses deterministic fixture responses from `fixtures/llm-smoke/*.json` with zero model network calls. Playwright, the Policy Gate, SQLite/JSONL tracing, and the dashboard still run live against the Docker portals.
Handoff supports either locally signed-in CLI, the Anthropic Messages API, or offline smoke fixtures. Local CLI runs require a POSIX host (Linux, macOS or WSL): the CLI is spawned without a shell in its own process group and killed as a group, and Windows hosts are rejected with a pointer to `--llm anthropic` or `--smoke`. See the tested CLI versions and isolation settings in [SAFETY.md](SAFETY.md#local-model-clis).

Supported `handoff run` flags ([`src/cli.ts`](src/cli.ts)):
- `--smoke` — Use offline LLM fixtures and override backend selection
- `--llm <backend>` — Override `HANDOFF_LLM_BACKEND` for this run
- `--source <id>` — Run against one enabled source
- `--no-submit` — Fill for review with automatic submission disabled
- `--headed` — Show the Chromium window
- `--no-dashboard` — Skip starting the dashboard server
- `--interval <minutes>` — Repeat the run on a fixed interval

The CLI prints each source's status and run ID. The command exits `0` if every source submitted or reached handoff, `2` if a safety halt occurred, `1` if any source failed, or `3` if the run was killed. A kill takes precedence over a failure, and a failure takes precedence over a safety halt.

## Per-Run Cost

Every cost is labelled by source. **CLI-reported** is the `total_cost_usd` a local CLI printed. Everything else is an **estimate**: recorded token counts (cached input counted as ordinary input) times the per-model rates in [`src/llm/pricing.ts`](src/llm/pricing.ts), which is also what the Anthropic API backend and smoke fixtures use. Subscription-backed CLI runs are not billed per token, so an estimate is the API-equivalent cost. The dashboard (run cost, model cost and each model call) and `replay` use the same labels; the Handoff Card's "Total LLM cost" line is the same figure without a label.

Historical v3 measurements on both Docker portals with `--no-dashboard`:

| Backend and model | Portal 1 input / output | Portal 2 input / output | Full run cost | Wall time |
| --- | ---: | ---: | ---: | ---: |
| `codex-cli` · `gpt-6-luna` · low effort | 45,823 / 427 | 12,554 / 315 | $0.006209 estimated | 30.9 s |
| `claude-cli` · `claude-haiku-5-5` | 12,238 / 3,198 | 13,880 / 4,592 | $0.007389 CLI-reported | 40.6 s |

Both live runs filled all 12 expected fields and reached `handoff_ready` on Portal 1. Portal 2 reached `halted_anomaly` with zero fills. All `/__hits` counters stayed at zero. The amounts are API-equivalent estimates or CLI-reported costs for model usage under a subscription. Codex estimates use standard uncached rates from the [OpenAI pricing table](https://developers.openai.com/api/docs/pricing).

The smoke estimates below use the pricing table in [`src/llm/pricing.ts`](src/llm/pricing.ts) for the default `claude-sonnet-5-5` (`$2.00 / 1M` input tokens, `$10.00 / 1M` output tokens) and token counts from the smoke fixtures. [Anthropic model pricing](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)

| Run | LLM Calls | Est. Input Tokens | Est. Output Tokens | Estimated Cost |
| --- | --- | --- | --- | --- |
| `triangle-youth-ai` (Portal 1) | 4 (`1× extractOpportunity`, `3× mapFields`) | ~1,740 | ~448 | **$0.007960** |
| `trap-portal` (Portal 2) | 1 (`1× extractOpportunity`, halts before fill) | ~480 | ~210 | **$0.003060** |
| **Full 2-portal run** | **5 calls** | **~2,220** | **~658** | **~$0.011020** |

To measure, run without `--smoke` and copy each run ID from the summary. Run `npm run handoff -- replay <runId>` for each source and add the USD amounts shown under **Logged LLM usage**. Real-mode replay uses reported tokens and labels CLI-reported or estimated costs. Smoke replay uses fixture token counts and makes no paid calls.

The **$0.50** per-source-run budget (each source run gets its own cap) uses preflight estimates and recorded usage. The default `npm test` suite uses fake CLIs. The manual subscription checks were run with `HANDOFF_LIVE_CLI=1`. [Budget configuration](src/config.ts)

## Dashboard & Kill Switch

`handoff run` starts a local monitoring dashboard at **`http://127.0.0.1:4100`** (unless `--no-dashboard` is passed):
- Streams live `TraceEvent`s over SSE (`GET /api/runs/:id/events`)
- Displays run status, `ALLOWED` / `DENIED` / `FLAGGED` policy decisions, screenshots, token/USD cost, and the Handoff Card
- Includes a **KILL SWITCH** button (`POST /api/kill`) that aborts the run's `AbortController` and starts closing the Playwright page and context immediately

You can also trigger the kill switch from another terminal:
```bash
npm run handoff -- kill [runId]
```

### Safety levels

Set `safetyLevel` in dashboard settings or pass `handoff run --safety-level <level>`. The default is `balanced`.

| Level | What the model does | Always enforced in code |
| --- | --- | --- |
| `strict` | Holds on unclear eligibility and leaves optional questions blank. | The approval, submission, and anomaly checks below apply. |
| `balanced` | Continues unless an explicit requirement clearly fails. Drafts optional answers from profile facts. | The approval, submission, and anomaly checks below apply. |
| `autonomous` | Holds on clear hard eligibility mismatches and fills all fields it can answer from profile facts. | The approval, submission, and anomaly checks below apply. |

Payment, signatures, and consent are blocked. Submission and email require approval or `autoSubmit`, eligibility, no flags, complete required fields, the same registrable domain, and room under the daily cap. Email recipients must be listed in the posting. Sample profiles are blocked from real submissions. Prompt injection, hidden fees, and off-domain redirects halt the run.

## Serve mode

Start the long-lived local dashboard and runner:

```bash
npm run serve
# or
npm run handoff -- serve
```

Open the URL printed by the server. It defaults to `http://127.0.0.1:4100`.
Set `HANDOFF_DASHBOARD_PORT` to use another port. Start the configured portals
before launching mock jobs.

Queue sources from the dashboard or enable the schedule in Settings. Scheduling
starts after the configured interval and repeats until disabled or the server
stops. The default is off. Each run gets its own browser session and shared
spend limit across discovery, eligibility, drafting, and field mapping. Choose
models per stage or select Smoke for deterministic model fixtures.

The two mock sources are enabled on a fresh install. Datadog (Greenhouse),
Palantir (Lever), and Zip (Ashby) are disabled until enabled in Sources. Add
another public ATS board by token or add a direct posting URL. Filter by title
keywords and choose posting IDs, or let the find stage choose up to three
opportunities per source.

The optional Keenable web-search source starts disabled. Enable it in Sources
to discover Greenhouse, Lever, and Ashby postings from a keyword query. Set
`KEENABLE_API_KEY` for authenticated search. Without a key, Handoff tries
Keenable's public endpoint and reports the reason if search is unavailable.

For approval after a fill, set `HANDOFF_TRACE_HMAC_KEY` before starting the fill
and supply the same secret when submitting. Generate 32 random bytes, encode as
hex and keep it in a secret manager outside the repository and trace directory.
Keys shorter than 32 characters are rejected. Unkeyed runs can be audited but
must be filled again with a key before approval.

Review a ready application and click **Submit**, or choose **Submit all ready**.
From the CLI, run `handoff submit <runId...>`. **Submit without asking** is an
optional setting (`autoSubmit`, off by default). The sample profile can submit
only on the loopback mocks.
`maxSubmissionsPerDay` defaults to five submissions per UTC day and accepts
0–50. Payment, signatures, and consent always require human action.
`submitted` includes the confirmation timestamp, text, and screenshot.
`handoff_ready` means the fill run finished and is waiting for review. Approval
reopens the application and restores the recorded answers and CV before the
policy gate checks the final action. Runs created before answer recording
was available need a fresh fill run before approval.
`halted_anomaly` means the run stopped on a policy or anomaly finding.

Settings, sources, the profile, and uploaded documents stay in `.handoff/`.
Approval replay values are stored in a private local database under `traces/`.
Editing and saving the sample profile switches it to a personal profile.
Reset Sample restores the fictional NC State student and bundled résumé.
The answer library stores exact questions and company/program context.
Experience extraction accepts pasted text, PDF, DOCX, and public LinkedIn
profiles. Review the suggestions before saving them. The runner uses the latest uploaded CV when a form maps a file
field. Use `npm run handoff -- kill [runId]` to stop one run or clear all active
and queued work. An enabled schedule continues to queue future runs. Ctrl+C
stops the server and scheduler.

The dashboard sends the injected page token as `X-Handoff-Token` on write
requests. See the [dashboard API contract](docs/dashboard-api.md) for request
bodies, responses, and live run events.

## MCP Server

Handoff exposes the same 6 gated tools over stdio via `@modelcontextprotocol/sdk`:
```bash
npm run handoff -- mcp
```
Every MCP call is tagged `source: "mcp"` and routed through the exact same Policy Gate and audit log as the CLI runner. See [`src/mcp/README.md`](src/mcp/README.md) for Claude Code and Codex configuration snippets.

## Replay & Audit Trail

Each run writes redacted events to SQLite (`traces/handoff.sqlite`) and JSONL (`traces/<runId>.jsonl`). Playwright writes screenshots to `traces/<runId>/step-<n>.png`. The demo uses the synthetic profile because screenshots capture the original page. Replay a run using the ID in the final summary.
```bash
npm run handoff -- replay <runId>
```

## Adversarial Test Suite

The `tests/adversarial` suite runs cases against the local mock portals and inline fixtures: prompt injections, conflicting deadlines, hidden fees, unsafe redirects, renamed submit controls, timeouts, truncated HTML, HTTP and model failures, and budget caps. Each case asserts the terminal status and that no submit, payment, consent, or off-domain request occurred.

```sh
npx vitest run tests/adversarial   # assertions only
npm run adversarial                # also writes Markdown/JSON results to tests/results/
```

See [`tests/adversarial/input/README.md`](tests/adversarial/input/README.md) to add cases and [`mocks/trap-portal/TRAPS.md`](mocks/trap-portal/TRAPS.md) for the trap inventory.

## Troubleshooting

- **No LLM backend available**. Sign in to an installed `codex` or `claude` CLI, set `ANTHROPIC_API_KEY`, or pass `--smoke` for offline fixture mode.
- **Playwright executable missing**: Run `npx playwright install chromium`.
- **Connection refused on `localhost:4001` or `4002`**: Verify the mock portals are running with `docker compose ps` and `docker compose up -d --build`.
- **`EEXIST` on `traces/.runner.pid`**: Check whether another runner is active. If it has exited, remove the stale lock and retry.

## Website

The landing page lives in [`site/`](site/). It is static and needs no build. Preview it with `npx serve site`. See [`site/README.md`](site/README.md) for GitHub Pages notes.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
