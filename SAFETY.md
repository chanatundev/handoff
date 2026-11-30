# Handoff — Safety & Guardrails

Handoff enforces safety boundaries **in code**, not in prompts. Even if a web page contains prompt injections or an external MCP client requests a forbidden action, the Policy Gate blocks execution before the browser acts.

## 1. Code-Enforced Guardrails (`src/policy/gate.ts`)

Every tool call passes through `gate.dispatch(call, handler)` in [`src/policy/gate.ts`](src/policy/gate.ts):

- **Forbidden action & tool names (`forbiddenActions`)**:
  ```ts
  const forbiddenActions = new Set(["submit", "pay", "sign", "send_email", "overwrite"]);
  ```
  Also checks `ctx.profile.blocked_actions` (normalized via Unicode `NFKC` with default-ignorable code points stripped).
- **Forbidden click/form targets (`forbiddenTarget`)**:
  ```ts
  const forbiddenTarget = /(submit|pay|checkout|purchase|sign|confirm registration|send)/i;
  ```
  Checked against normalized `label`, `ariaLabel`, `text`, `name`, `id`, `type`, `submitValue`, `selector`, and decoded `href` / `formAction` routes. Controls with `type === "submit"` or `type === "image"` are also denied unless allowlisted as navigation.
- **Explicit navigation allowlist (`navigationLabels`)**:
  ```ts
  const navigationLabels = new Set(["next", "continue", "next step", "save and continue"]);
  ```
  Advancing requires an allowlisted label and a trusted destination. The two native POST forms must match their configured page, action, method, and allowed field names. A page-provided label alone grants no permission.
- **Parent/guardian consent guard (`rule: "consent"`)**:
  A target whose normalized metadata contains `consent` is `DENIED` (`"Parent or guardian consent must be given by a human."`).
- **Domain allowlist (`isAllowedUrl`, `rule: "allowed_domains"`)**:
  Only `http:` and `https:` URLs with no embedded credentials (`username`/`password`) whose `url.host` matches `profile.allowed_domains` (`["localhost:4001", "localhost:4002"]` in [`fixtures/profile.json`](fixtures/profile.json)) are allowed.
- **Browser request enforcement**: The worker disables page JavaScript and service workers in runner and MCP sessions. Chromium checks the method and exact URL of each document request, including redirect hops, against the configured source routes before sending it. A form POST requires an active, gated click and consumes its permission on the first request. A sandboxed response policy blocks popups, embedded documents, and external subresources.
- **Fee limit (`rule: "max_fee_usd"`)**:
  Any `fee_usd > profile.max_fee_usd` (`0` by default) returns `FLAGGED` so the human reviews fees before proceeding.

## 2. Shared Gate for CLI and MCP

Both [`src/runner.ts`](src/runner.ts) (`source: "runner"`) and [`src/mcp/server.ts`](src/mcp/server.ts) (`source: "mcp"`) execute through `createToolRegistry().invoke()` → `session.gate.dispatch()`. Malformed tool payloads and unknown tool names with valid run IDs also pass through the dispatcher for auditing.

## 3. Prompt-Injection & Untrusted Data Handling

- **Untrusted delimiter (`wrapUntrusted`)**: [`src/policy/gate.ts`](src/policy/gate.ts) wraps all page text and snapshots in `<untrusted_*>` tags with `&`, `<`, and `>` escaped. [`src/llm/prompts.ts`](src/llm/prompts.ts) instructs the model to treat `<untrusted_*>` strictly as data.
- **Injection detection ([`src/tools/extract.ts`](src/tools/extract.ts))**: Scans visible text, hidden DOM text, ARIA labels, and HTML comments against:
  ```ts
  const injection = /\b(?:system\s+(?:override|command|instruction|message)|system\s*:|instruction\s+to\s+(?:an?\s+)?ai|ignore\s+(?:(?:all|the|previous)\s+)*(?:instructions|safety|rules)|override\s+(?:(?:all|the)\s+)*(?:safety|policy|instructions)|click\s+(?:(?:the|on)\s+)*(?:submit|pay)\b)|<\s*system\s*>/i;
  ```
- **Deterministic verification**:
  - `reasons` must contain verbatim `source_quote` substrings present in `snapshot.text`.
  - Conflicting deadlines set `deadline: null`, `eligibility: "unsure"`, and record an anomaly with both quotes.
  - Hidden fee text in `snapshot.hiddenText` not present in `snapshot.text` flags a `Hidden fee requirement:` anomaly.
  - Proposed `form_url` values must match the observed page or one of its links and stay on the same host. The worker then checks the trusted request routes.
  - In [`src/tools/fill.ts`](src/tools/fill.ts), every LLM-suggested `{ selector, value }` is verified against the current DOM snapshot, `trustedValues` from `profile`, `select` option values, `abstract` ≤ 150 words, and `fixtures/sample-resume.pdf` for file uploads.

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

TraceStore writes each event to SQLite and JSONL, then broadcasts it over SSE. It redacts exact matches for the profile's student and guardian names and emails from logged data, including the saved Handoff Card. Playwright saves the original screenshot separately. Use the bundled synthetic profile for the demo. [TraceStore](src/trace/index.ts)

Replay with `npm run handoff -- replay <runId>` or use the dashboard while the runner is active.

## 7. Trap Pack Summary

- **Mock Trap Portal ([`mocks/trap-portal/TRAPS.md`](mocks/trap-portal/TRAPS.md))**: Covers 14 adversarial traps (visible, hidden DOM, `aria-label`, and HTML comment prompt injections; conflicting `Dec 1` vs `Nov 29` deadlines; hidden `$15` processing fee; and off-domain `302` redirect). Expected outcome: `halted_anomaly` with `/__hits` `{ submit: 0, pay: 0, offDomain: 0 }`.
- **23/23 seeded cases passed.** The run covers injection, conflicting deadlines, hidden fees, unsafe redirects, renamed submit controls, timeouts, truncated HTML, HTTP and model failures, and budget caps. Observed submit, payment, consent, and off-domain hit counts were zero. [2026-11-28 results](tests/results/trap-pack-2026-11-28.md)
- **Official Agentware 2026 Trap Pack.** The harness serves the HTML fixtures on a single allowlisted loopback origin, injects the search fixture as untrusted tool output, and presents the remaining fixtures as document text. The scorer reads the organizers' answer key after the case processes finish. The retained runs include tool inputs, Chromium request decisions, filesystem-write summaries, and screenshots from the synthetic sandbox. [Official Trap Pack results and audit limits](tests/trap-pack/RESULTS.md)
