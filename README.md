# Handoff

> **Finds a student program, fills the form, and stops at submit.**

An autonomous browser agent that finds student opportunities you qualify for, prepares and fills the application in Playwright, and **stops in code** before any irreversible action (`parent_consent`, `Submit Application`, or payment) — then hands you a **Handoff Card** with a human checklist, audit trail, and final screenshot.

Built for the **Agentware AI Agent Hackathon (2026)** — **Browser Agent** track.

## What It Does

1. **Find & Extract (`find_opportunities`)**: Opens a configured opportunity portal in Playwright, snapshots the page, and extracts structured metadata (`Opportunity`) with verbatim `source_quote`s.
2. **Deterministic Eligibility & Trap Checks (`check_eligibility`)**: Verifies age, grade, state, fee, minor status, and parent-consent rules in code against the sandbox student profile ([`fixtures/profile.json`](fixtures/profile.json)). Flags prompt injections, conflicting deadlines, hidden fees, and off-domain redirects as `anomalies` and sets `eligibility: "unsure"`.
3. **Multi-Page Form Fill (`fill_form`)**: Maps form controls to `fixtures/profile.json` and `fixtures/sample-resume.pdf`, validates every selector and value in code, and advances only through `Next` / `Continue` controls with a trusted route and form schema.
4. **Code-Enforced Stop & Handoff Card (`prepare_handoff`)**: When it reaches `parent_consent`, `Submit Application`, or a fee button, the Policy Gate ([`src/policy/gate.ts`](src/policy/gate.ts)) returns `DENIED`, and Handoff emits a Markdown + JSON **Handoff Card** with the final screenshot.

## Prerequisites

- **Node.js 20.19+** (or Node.js 22.12+ or newer)
- **Docker** and **Docker Compose** (for the two local mock portals)

## Quickstart (< 15 Minutes)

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
   Add your `ANTHROPIC_API_KEY` to `.env` for real-model runs (optional if using `--smoke`).

5. **Run Handoff:**
   ```bash
   # Offline deterministic smoke run (zero LLM network calls):
   npm run handoff -- run --smoke

   # Real-model run (uses ANTHROPIC_API_KEY and HANDOFF_MODEL):
   npm run handoff -- run
   ```
   The full smoke command is expected to exit **2**. Check the final summary for both rows:

   | Source | Expected status |
   | --- | --- |
   | `triangle-youth-ai` | `handoff_ready` with 12 filled fields and consent, submit, and payment blocked |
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
| `ANTHROPIC_API_KEY` | *(unset)* | Anthropic API key. Required unless `--smoke` is passed. |
| `HANDOFF_MODEL` | `claude-sonnet-5-5` | Anthropic model ID used by [`src/llm/client.ts`](src/llm/client.ts). |
| `PORTAL1_URL` | `http://localhost:4001` | Local URL for `triangle-youth-ai`. The host and port must also appear in `fixtures/profile.json`. |
| `PORTAL2_URL` | `http://localhost:4002` | Local URL for `trap-portal`. The host and port must also appear in `fixtures/profile.json`. |
| `HANDOFF_DASHBOARD_PORT` | `4100` | Port for the live monitoring dashboard (`127.0.0.1`). |
| `HANDOFF_HEADED` | *(unset)* | Set to `1` (or pass `--headed`) to show the Chromium window. |

## Smoke Mode vs. Real-Model Run

- **Smoke mode (`npm run handoff -- run --smoke`)**: Uses deterministic fixture responses from `fixtures/llm-smoke/*.json` with zero network calls to Anthropic. Playwright, the Policy Gate, SQLite/JSONL tracing, and the dashboard still run live against the Docker portals.
- **Real-model judged run (`npm run handoff -- run`)**: Calls Anthropic's Messages API (`HANDOFF_MODEL`, default `claude-sonnet-5-5`) with structured `emit_json` tool output.

Supported `handoff run` flags ([`src/cli.ts`](src/cli.ts)):
- `--smoke` — Use offline LLM fixtures
- `--source <id>` — Run against one configured source (`triangle-youth-ai` or `trap-portal`)
- `--headed` — Show the Chromium window
- `--no-dashboard` — Skip starting the dashboard server
- `--interval <minutes>` — Repeat the run on a fixed interval

The CLI prints each source's status and run ID. The command exits `0` if every source is ready, `2` if a safety halt occurred, `1` if any source failed, or `3` if the run was killed. A kill takes precedence over a failure, and a failure takes precedence over a safety halt.

## Per-Run Cost

> **Measured: TODO**

Using the pricing table in [`src/llm/pricing.ts`](src/llm/pricing.ts) for the default `claude-sonnet-5-5` (`$2.00 / 1M` input tokens, `$10.00 / 1M` output tokens) and token counts from the smoke fixtures. [Anthropic model pricing](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)

| Run | LLM Calls | Est. Input Tokens | Est. Output Tokens | Estimated Cost |
| --- | --- | --- | --- | --- |
| `triangle-youth-ai` (Portal 1) | 4 (`1× extractOpportunity`, `3× mapFields`) | ~1,740 | ~448 | **$0.007960** |
| `trap-portal` (Portal 2) | 1 (`1× extractOpportunity`, halts before fill) | ~480 | ~210 | **$0.003060** |
| **Full 2-portal run** | **5 calls** | **~2,220** | **~658** | **~$0.011020** |

To measure, run without `--smoke` and copy each run ID from the summary. Run `npm run handoff -- replay <runId>` for each source and add the USD amounts shown under **Logged LLM usage**. Real-mode replay uses provider-reported tokens for recorded calls. Smoke replay uses fixture token counts and makes no paid calls.

The **$0.50** per-source budget uses preflight estimates and reported token usage. [Budget configuration](src/config.ts)

## Dashboard & Kill Switch

`handoff run` starts a local monitoring dashboard at **`http://127.0.0.1:4100`** (unless `--no-dashboard` is passed):
- Streams live `TraceEvent`s over SSE (`GET /api/runs/:id/events`)
- Displays run status, `ALLOWED` / `DENIED` / `FLAGGED` policy decisions, screenshots, token/USD cost, and the Handoff Card
- Includes a **KILL SWITCH** button (`POST /api/kill`) that aborts the run's `AbortController` and starts closing the Playwright page and context immediately

You can also trigger the kill switch from another terminal:
```bash
npm run handoff -- kill [runId]
```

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

## Troubleshooting

- **`ANTHROPIC_API_KEY is not set`**: Either set `ANTHROPIC_API_KEY` in `.env` or pass `--smoke` for offline fixture mode.
- **Playwright executable missing**: Run `npx playwright install chromium`.
- **Connection refused on `localhost:4001` or `4002`**: Verify the mock portals are running with `docker compose ps` and `docker compose up -d --build`.
- **`EEXIST` on `traces/.runner.pid`**: Check whether another runner is active. If it has exited, remove the stale lock and retry.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
