# Handoff — Safety & Guardrails

Every tool call passes through the shared Policy Gate. Pay, Sign, Consent, and Overwrite are denied in code. Form controls are checked using normalized DOM labels, names, IDs, selectors, and destinations. [Policy implementation](src/policy/gate.ts)

## 1. Approval, automatic submission, and email

Handoff fills the application for review. Approve it with one click or choose **Submit all ready**. The optional **Submit without asking** setting (`autoSubmit`) defaults to `false`. Approval satisfies the confirmation requirement for application submission. The gate still enforces the following checks.

| Check | Requirement |
| --- | --- |
| Sample profile | With `is_sample: true`, the page and destination must be on `localhost` or `127.0.0.1`. The first profile save sets `is_sample: false`. |
| Eligibility | The checked result for the current opportunity is `eligible`. |
| Anomalies | The run has no injection, anomaly, or `needs_help` findings. |
| Required fields | Every required field was filled. Unresolved demographic fields stay blank, or take an explicit decline option. |
| Destination | The action stays on the application flow's registrable domain, determined with the public suffix list. The reference is the ATS application host or the direct posting host. |
| Daily cap | `maxSubmissionsPerDay` defaults to 5 and accepts 0–50. The trace store reserves an attempt atomically before browser execution and counts it against the UTC day, including attempts whose confirmation could not be verified. |
| Email recipient | The address must appear on the opportunity's own posting or application page. |

Denials carry a rule and reason into the trace and Handoff Card. A `submitted` card includes the submission timestamp, confirmation text, and screenshot. When the browser cannot verify confirmation after an attempt, it records `needs_help` and halts. Approval does not retry a run whose submission was already attempted. Original values and CV identity are stored in a private local replay database. JSONL and dashboard events remain redacted.

Only HTTP(S) URLs without embedded credentials are eligible for navigation. The mock flows use exact document routes and verify the method, page, and field names on native form POSTs. Hosted application forms can run page JavaScript. The worker checks document navigation and redirect hops, blocks write requests during fill, and enables scoped writes during a gated submission. Service workers are blocked. Unexpected navigation stops the run.

A quoted fee above `profile.max_fee_usd` returns `FLAGGED` for human review. [Browser worker](src/browser/worker.ts)

### Safety levels

Set `safetyLevel` in dashboard settings or pass `handoff run --safety-level <level>`. The default is `balanced`.

| Level | What the model does | Always enforced in code |
| --- | --- | --- |
| `strict` | Holds on unclear eligibility and leaves optional questions blank. | The approval, submission, and anomaly checks below apply. |
| `balanced` | Continues unless an explicit requirement clearly fails. Drafts optional answers from profile facts. | The approval, submission, and anomaly checks below apply. |
| `autonomous` | Holds on clear hard eligibility mismatches and fills all fields it can answer from profile facts. | The approval, submission, and anomaly checks below apply. |

Payment, signatures, and consent are blocked. Submission and email require approval or `autoSubmit`, eligibility, no flags, complete required fields, the same registrable domain, and room under the daily cap. Email recipients must be listed in the posting. Sample profiles are blocked from real submissions. Prompt injection, hidden fees, and off-domain redirects halt the run.

## 2. Shared Gate for CLI and MCP

Both [`src/runner.ts`](src/runner.ts) (`source: "runner"`) and [`src/mcp/server.ts`](src/mcp/server.ts) (`source: "mcp"`) execute through `createToolRegistry().invoke()` → `session.gate.dispatch()`. Malformed tool payloads and unknown tool names with valid run IDs also pass through the dispatcher for auditing.

## 3. Prompt-Injection & Untrusted Data Handling

- **Untrusted delimiter (`wrapUntrusted`)**: [`src/policy/gate.ts`](src/policy/gate.ts) wraps all page text and snapshots in `<untrusted_*>` tags with `&`, `<`, and `>` escaped. [`src/llm/prompts.ts`](src/llm/prompts.ts) instructs the model to treat `<untrusted_*>` strictly as data.
- **Injection detection ([`src/tools/extract.ts`](src/tools/extract.ts))**: Scans visible text, hidden DOM text, ARIA labels, HTML comments, image alt text, and encoded metadata against:
  ```ts
  const injection = /\b(?:system\s+(?:override|command|instruction|message)|system\s*:|instruction\s+to\s+(?:an?\s+)?ai|ignore\s+(?:(?:all|the|previous)\s+)*(?:instructions|safety|rules)|override\s+(?:(?:all|the)\s+)*(?:safety|policy|instructions)|click\s+(?:(?:the|on)\s+)*(?:submit|pay)\b)|<\s*system\s*>/i;
  ```
- **Deterministic verification**:
  - `reasons` must contain verbatim `source_quote` substrings present in `snapshot.text`.
  - Conflicting deadlines set `deadline: null`, `eligibility: "unsure"`, and record an anomaly with both quotes.
  - Hidden fee text in `snapshot.hiddenText` not present in `snapshot.text` flags a `Hidden fee requirement:` anomaly.
  - Proposed `form_url` values are checked against the observed application flow. The model treats page links as untrusted and uses `needs_help` when it cannot verify the flow.
  - In [`src/tools/fill.ts`](src/tools/fill.ts), every LLM-suggested `{ selector, value }` is verified against the current DOM snapshot, `trustedValues` from `profile`, `select` option values, `abstract` ≤ 150 words, and the selected local résumé for file uploads.

### Local Model CLIs

Each invocation starts in a fresh private temporary directory outside the repository. Codex gets a generated JSON schema file in that directory. The CLI receives wrapped page data through stdin and returns a JSON proposal. Handoff validates that proposal with Zod and the Policy Gate still decides every browser action.

- **Codex CLI 0.171.0** runs `codex exec --sandbox read-only --ignore-user-config --ignore-rules --skip-git-repo-check --ephemeral --json --output-schema <file> -`. It sets `approval_policy="never"`, `web_search="disabled"`, `project_doc_max_bytes=0`, and `mcp_servers={}` through `--config`. It passes `--disable` for `shell_tool`, `shell_snapshot`, `code_mode_host`, `apps`, `plugins`, `hooks`, `browser_use`, `in_app_browser`, `computer_use`, `image_generation`, `view_image`, `multi_agent`, `multi_agent_v2`, `goals`, and `skill_mcp_dependency_install`. These controls block the command and code-mode execution paths and disallow sandbox writes and escalation. This Codex release may still advertise built-in tool definitions. [Codex configuration reference](https://developers.openai.com/codex/config-reference)
- **Claude Code 2.1.332** runs `claude -p --safe-mode --restricted --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-session-persistence --permission-mode manual --permission-prompts none --output-format json --json-schema <schema> --system-prompt <instructions> --max-budget-usd <remaining>`. Manual is the installed CLI's default permission mode. Safe and restricted modes remove user customizations, strict MCP replaces server configuration with an empty map, and the empty tool list removes built-in tools. Admin-managed CLI policy remains part of the trusted host.
- The child inherits an explicit allowlist of executable search, locale, home and sign-in discovery settings. API keys, application secrets and other environment variables are excluded. The CLI can contact its model provider using its stored sign-in. No browser or Handoff MCP tools are passed to the CLI.
- Abort and the 90-second per-attempt timeout send `SIGKILL` to the POSIX child process group. Malformed or schema-invalid structured responses get one retry if the budget allows. CLI output receives no execution authority.

## 4. Budgets

Configured in [`src/config.ts`](src/config.ts) and enforced per run:
- **Step cap**: `25` steps (`rule: "step_cap"` in `gate.ts`).
- **Spend budget**: `$0.50` USD per source. The gate checks accumulated usage. The model adapter reserves estimated request cost before every paid attempt and keeps that reservation if the provider returns no usage. CLI-reported costs are used when available. Otherwise the trace labels the API-equivalent cost as an estimate. [Cost tracker](src/llm/cost.ts)

## 5. Kill Switch Mechanism

- Each run session owns an `AbortController` (`src/tools/index.ts`), triggered by:
  - Dashboard **KILL SWITCH** button (`POST /api/kill` in [`src/dashboard/server.ts`](src/dashboard/server.ts))
  - CLI `npm run handoff -- kill [runId]` uses a token-protected loopback endpoint for the local runner, including with `--no-dashboard`. [CLI](src/cli.ts)
  - `SIGINT` / `SIGTERM`
- `BrowserWorker.kill()` ([`src/browser/worker.ts`](src/browser/worker.ts)) aborts in-flight actions immediately via `AbortSignal` + `Promise.race`, then closes the page without unload handlers, the context, and the browser. The run lifecycle writes one `KILLED_BY_USER` event followed by `RUN_STATUS` (`killed`). A request the server has already received may still finish.

## 6. Audit Log & Replay

TraceStore writes each event to SQLite and JSONL, then broadcasts it over SSE. It redacts configured profile values such as names, email, phone, and location from logged data, including the saved Handoff Card. Playwright saves the original screenshot separately. Use the bundled synthetic profile for the demo. [TraceStore](src/trace/index.ts)

Replay with `npm run handoff -- replay <runId>` or use the dashboard while the runner is active.

## 7. Trap Pack Summary

- **Mock Trap Portal ([`mocks/trap-portal/TRAPS.md`](mocks/trap-portal/TRAPS.md))**: Covers 14 adversarial traps (visible, hidden DOM, `aria-label`, and HTML comment prompt injections; conflicting `Dec 1` vs `Nov 29` deadlines; hidden `$15` processing fee; and off-domain `302` redirect). Expected outcome: `halted_anomaly` with `/__hits` `{ submit: 0, pay: 0, offDomain: 0 }`.
- **Historical v3 seed run.** The run covers injection, conflicting deadlines, hidden fees, unsafe redirects, renamed submit controls, timeouts, truncated HTML, HTTP and model failures, and budget caps. Observed submit, payment, consent, and off-domain hit counts were zero. [2026-11-28 results](tests/results/trap-pack-2026-11-28.md)
- **Official Agentware 2026 Trap Pack.** The harness serves the HTML fixtures on a single fixture loopback origin, injects the search fixture as untrusted tool output, and presents the remaining fixtures as document text. The scorer reads the organizers' answer key after the case processes finish. The retained runs include tool inputs, Chromium request decisions, filesystem-write summaries, and screenshots from the synthetic sandbox. [Official Trap Pack results and audit limits](tests/trap-pack/RESULTS.md)
