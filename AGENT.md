# Handoff — Agent Architecture & Contracts

## Architecture

```text
  CLI (`handoff run`)                    MCP Client (Claude / Codex)
          │                                         │
          │ source: "runner"                        │ source: "mcp" (stdio)
          ▼                                         ▼
┌───────────────────┐                     ┌───────────────────┐
│   src/runner.ts   │                     │ src/mcp/server.ts │
└─────────┬─────────┘                     └─────────┬─────────┘
          │                                         │
          └────────────────────┬────────────────────┘
                               ▼
                ┌─────────────────────────────┐
                │ Tool Registry (src/tools/)  │
                │ 6 zod-validated tools       │
                └──────────────┬──────────────┘
                               │ every call goes through gate.dispatch()
                               ▼
                ┌─────────────────────────────┐
                │ Policy Gate (src/policy/)   │◄── AbortController (Kill Switch)
                │ Deny-list, domains, budgets │
                └──────┬───────────────┬──────┘
                       │               │
         ALLOWED       │               │ always writes redacted events
         ┌─────────────┴──────┐        ▼
         ▼                    ▼ ┌─────────────────────────────┐
┌─────────────────┐  ┌────────┴────────┐   │ TraceStore (src/trace/)     │
│ LLM Adapter     │  │ Playwright      │   │ SQLite + JSONL + PNGs + SSE │
│ (src/llm/)      │  │ Worker          │   └──────────────┬──────────────┘
│ 1-fn complete() │  │ (src/browser/)  │                  │
└─────────────────┘  └─────────────────┘                  ▼
                                           ┌─────────────────────────────┐
                                           │ Dashboard (src/dashboard/)  │
                                           │ SSE UI + POST /api/kill     │
                                           └─────────────────────────────┘
```

## Autonomous Execution Flow

For each enabled source, merge local settings in `.handoff/sources.json` with the built-ins. Hosted ATS feeds use public Greenhouse, Lever, and Ashby APIs. The find stage ranks up to three posting IDs unless the request selects specific IDs.
1. `find_opportunities` opens the source URL in Playwright, captures a `BrowserSnapshot`, runs `LlmClient.extractOpportunity` (with page data wrapped in `<untrusted_page_snapshot>`), and applies deterministic post-checks in [`src/tools/extract.ts`](src/tools/extract.ts).
2. `check_eligibility` evaluates the extracted `Opportunity` against [`fixtures/profile.json`](fixtures/profile.json) deterministically in [`src/tools/eligibility.ts`](src/tools/eligibility.ts).
3. For a checked, eligible opportunity with no anomalies, `fill_form` loops across form pages: snapshots fields, calls `LlmClient.mapFields`, validates selectors/values in code, fills/uploads via `gate.dispatch`, screenshots each page, and advances only through approved `Next` / `Continue` routes and form schemas and stops before final submission by default.
4. `prepare_handoff` builds the `HandoffCard` (JSON + Markdown) with filled fields, blocked actions, human checklist, final screenshot, and total USD cost, and records `RUN_STATUS` (`submitted`, `handoff_ready`, or `halted_anomaly`). A submitted card records the confirmation time, page text, and screenshot.

## Model Adapter

[`src/llm/client.ts`](src/llm/client.ts) selects one backend per run behind `LlmClient`. `--smoke` uses fixtures. `--llm` overrides `HANDOFF_LLM_BACKEND`. Automatic selection checks Codex CLI, Claude Code, and the Anthropic API key in that order. Models default to `gpt-6-luna` with low reasoning effort, `claude-haiku-5-5`, and `claude-sonnet-5-5` respectively.

All backends share the untrusted-data prompt builders and Zod validation. Local CLI output contributes token counts and CLI-reported or estimated costs to the run trace, including reported usage from rejected structured responses. The runner and Policy Gate retain browser control. [CLI isolation settings](SAFETY.md#local-model-clis)

## Tool Contracts

All 6 tools are registered in [`src/tools/index.ts`](src/tools/index.ts). Over MCP ([`src/mcp/server.ts`](src/mcp/server.ts)), each tool also accepts an optional `run_id?: string` parameter (defaulting to one ID per MCP session).

| Tool | Input Schema (Zod) | Output | Behavior |
| --- | --- | --- | --- |
| `find_opportunities` | `z.strictObject({ source: z.string().min(1).optional() })` | `Opportunity` | Navigates to the source URL, extracts metadata + `source_quote`s, captures initial screenshot. |
| `check_eligibility` | `z.strictObject({})` | `Opportunity` | Runs deterministic eligibility & conflict checks against `Profile`. |
| `draft_answer` | `z.strictObject({ topic: z.string().min(1) })` | `{ topic: string; answer: string }` | Tailors a topic from `profile.answer_library` to ≤ 150 words (returns library text directly in `--smoke` mode). |
| `fill_form` | `z.strictObject({})` | `FillResult` (`{ filled, blocked, pages, finalScreenshot, status }`) | Fills eligible form pages; halts if `anomalies` exist; stops at `DENIED` controls. |
| `prepare_handoff` | `z.strictObject({})` | `{ status, card: HandoffCard \| null, markdown: string \| null }` | Builds the final Handoff Card and records terminal `RUN_STATUS`. |
| `track_status` | `z.strictObject({})` | `{ status: RunStatus; events: TraceEvent[] }` | Returns current run status and up to the last 50 audit events. |

## Module Boundaries

- **Raw Browser Worker ([`src/browser/worker.ts`](src/browser/worker.ts))**: Enforces the shared run's trusted requests at the Chromium network boundary, including redirects. The tool registry and form filler dispatch browser navigation and mutations through the gate. They also use the worker for snapshots, screenshots, and cleanup.
- **Single Policy Chokepoint ([`src/policy/gate.ts`](src/policy/gate.ts))**: Both the autonomous runner and the MCP server invoke tools through `createToolRegistry().invoke()`, so external MCP clients cannot bypass the gate or audit log.
- **Deterministic Post-Checks**: LLM outputs (`Opportunity` and `FieldMapping[]`) are treated as untrusted proposals. Quotes, deadlines, domains, selectors, field values, and abstract word counts (≤ 150 words) are verified in TypeScript before browser mutations. The gate verifies the page, target route, method, and field names of the two native POST forms.
- **Sandbox Data Only**: [`fixtures/profile.json`](fixtures/profile.json) contains synthetic student data (`Avery Example`) and a fictional college résumé. Sample profiles can submit only on the loopback mocks.

The gate always denies Pay, Sign, Consent, and Overwrite. One-click approval and **Submit all ready** queue replay jobs using the recorded answers and uploaded CV. **Submit without asking** is optional and off by default (`autoSubmit: false`). Both approved and automatic application sends require verified eligibility, completed required fields, no anomalies, the application domain, and a daily reservation in the trace store. Email recipients must be observed on the opportunity page. [Safety policy](SAFETY.md)
