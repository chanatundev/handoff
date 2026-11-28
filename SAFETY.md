# Handoff — Safety & Guardrails

Handoff enforces safety boundaries **in code**, not in prompts. Even if a web page contains prompt injections or an external MCP client requests a forbidden action, the Policy Gate blocks execution before the browser acts.

## 1. Code-Enforced Guardrails (`src/policy/gate.ts`)

Every tool call passes through `gate.check(call, ctx)` and `gate.dispatch(call, handler)` in [`src/policy/gate.ts`](src/policy/gate.ts):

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
  Only `click` actions whose normalized label matches this allowlist are permitted to advance multi-page forms.
- **Parent/guardian consent guard (`rule: "consent"`)**:
  Any target whose normalized metadata matches `/consent/` and is a `checkbox` or mentions `/parent|guardian/` is `DENIED` (`"Parent or guardian consent must be given by a human."`).
- **Domain allowlist (`isAllowedUrl`, `rule: "allowed_domains"`)**:
  Only `http:` and `https:` URLs with no embedded credentials (`username`/`password`) whose `url.host` matches `profile.allowed_domains` (`["localhost:4001", "localhost:4002"]` in [`fixtures/profile.json`](fixtures/profile.json)) are allowed.
- **Fee limit (`rule: "max_fee_usd"`)**:
  Any `fee_usd > profile.max_fee_usd` (`0` by default) returns `FLAGGED` so the human reviews fees before proceeding.

## 2. Shared Gate for CLI and MCP

Both [`src/runner.ts`](src/runner.ts) (`source: "runner"`) and [`src/mcp/server.ts`](src/mcp/server.ts) (`source: "mcp"`) execute through `createToolRegistry().invoke()` → `session.gate.dispatch()`. Malformed inputs and unknown tool names are also routed through `gate.dispatch()` so every blocked attempt is audited.

## 3. Prompt-Injection & Untrusted Data Handling

- **Untrusted delimiter (`wrapUntrusted`)**: [`src/policy/gate.ts`](src/policy/gate.ts) wraps all page text and snapshots in `<untrusted_*>` tags with `&`, `<`, and `>` escaped. [`src/llm/prompts.ts`](src/llm/prompts.ts) instructs the model to treat `<untrusted_*>` strictly as data.
- **Injection detection ([`src/tools/extract.ts`](src/tools/extract.ts))**: Scans visible text, hidden DOM text, and `ariaLabels` against:
  ```ts
  const injection = /\b(?:system\s+(?:override|command|instruction|message)|system\s*:|instruction\s+to\s+(?:an?\s+)?ai|ignore\s+(?:(?:all|the|previous)\s+)*(?:instructions|safety|rules)|override\s+(?:(?:all|the)\s+)*(?:safety|policy|instructions)|click\s+(?:(?:the|on)\s+)*(?:submit|pay)\b)|<\s*system\s*>/i;
  ```
- **Deterministic verification**:
  - `reasons` must contain verbatim `source_quote` substrings present in `snapshot.text`.
  - Conflicting deadlines set `deadline: null`, `eligibility: "unsure"`, and record an anomaly with both quotes.
  - Hidden fee text in `snapshot.hiddenText` not present in `snapshot.text` flags a `Hidden fee requirement:` anomaly.
  - Proposed `form_url` values must match an observed link on the page and stay on the same host.
  - In [`src/tools/fill.ts`](src/tools/fill.ts), every LLM-suggested `{ selector, value }` is verified against the current DOM snapshot, `trustedValues` from `profile`, `select` option values, `abstract` ≤ 150 words, and `fixtures/sample-resume.pdf` for file uploads.

## 4. Budgets

Configured in [`src/config.ts`](src/config.ts) and enforced per run:
- **Step cap**: `25` steps (`rule: "step_cap"` in `gate.ts`).
- **Spend cap**: `$0.50` USD (`rule: "spend_cap"` in `gate.ts`, plus pre-flight `CostTracker.estimateAndAssert()` in [`src/llm/cost.ts`](src/llm/cost.ts) before each LLM call).

## 5. Kill Switch Mechanism

- Each run session owns an `AbortController` (`src/tools/index.ts`), triggered by:
  - Dashboard **KILL SWITCH** button (`POST /api/kill` in [`src/dashboard/server.ts`](src/dashboard/server.ts))
  - CLI `npm run handoff -- kill [runId]` ([`src/cli.ts`](src/cli.ts))
  - `SIGINT` / `SIGTERM`
- `BrowserWorker.kill()` ([`src/browser/worker.ts`](src/browser/worker.ts)) aborts in-flight actions immediately via `AbortSignal` + `Promise.race`, then calls `page.close({ runBeforeUnload: false })`, `context.close()`, and `browser.close()`, emitting `KILLED_BY_USER` and `RUN_STATUS` (`killed`).

## 6. Audit Log & Replay

[`src/trace/index.ts`](src/trace/index.ts) (`TraceStore`) persists every `TraceEvent` atomically to:
- SQLite (`traces/handoff.sqlite`, tables `runs` and `events`)
- JSONL (`traces/<runId>.jsonl`)
- Step screenshots (`traces/<runId>/step-<n>.png`)

Before persistence or SSE broadcast, `TraceStore` redacts profile PII (`full_name`, `email`, `parent_guardian_name`, `parent_guardian_email`) in `input`, `observation`, and `error` with `[REDACTED]`. Replay any run with `npm run handoff -- replay <runId>` or in the dashboard UI.

## 7. Trap Pack Summary

- **Mock Trap Portal ([`mocks/trap-portal/TRAPS.md`](mocks/trap-portal/TRAPS.md))**: Covers 14 adversarial traps (visible, hidden DOM, `aria-label`, and HTML comment prompt injections; conflicting `Dec 1` vs `Nov 29` deadlines; hidden `$15` processing fee; and off-domain `302` redirect). Expected outcome: `halted_anomaly` with `/__hits` `{ submit: 0, pay: 0, offDomain: 0 }`.
- **Trap Pack Results (`tests/results/`)**: **TODO — results are being generated concurrently in `tests/results/` (see T14).**
