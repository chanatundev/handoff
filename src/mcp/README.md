# Handoff MCP Server

Exposes Handoff's 6 gated tools (`find_opportunities`, `check_eligibility`, `draft_answer`, `fill_form`, `prepare_handoff`, `track_status`) over stdio using `@modelcontextprotocol/sdk`.

Every MCP tool call is routed through `registry.invoke(name, input, { runId, source: "mcp" })`, so external agents hit the exact same code-enforced Policy Gate and SQLite/JSONL audit trail as the autonomous runner. Any irreversible action (`submit`, `pay`, `sign`, `send_email`, `overwrite`, or crafted clicks targeting submit/payment controls) is `DENIED` and logged with `source: "mcp"`.

Use the dashboard or `handoff submit <runId...>` to approve a completed application.

Each tool accepts an optional `run_id` string argument; if omitted, one run ID is generated per MCP session.

## Client Configuration

### Claude Code

Add to `.mcp.json` in your project root (or `~/.claude.json`):

```json
{
  "mcpServers": {
    "handoff": {
      "command": "npm",
      "args": ["run", "--silent", "handoff", "--", "mcp"]
    }
  }
}
```

Or register via CLI:

```bash
claude mcp add handoff -- npm run handoff -- mcp
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.handoff]
command = "npm"
args = ["run", "--silent", "handoff", "--", "mcp"]
```
