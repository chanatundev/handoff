import { accessSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { createLlmClient, selectLlmBackend } from "../../src/llm/client.js";

let bin: string;
const request = { system: "System instructions", user: "<untrusted_page>page</untrusted_page>", schema: z.object({ ok: z.boolean() }) };

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "handoff-fake-"));
  vi.stubEnv("PATH", bin);
  vi.stubEnv("HANDOFF_LLM_BACKEND", undefined);
  vi.stubEnv("HANDOFF_MODEL", undefined);
  vi.stubEnv("HANDOFF_SECRET_TEST", "must-not-cross");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(bin, { recursive: true, force: true });
});

function install(name: string, behavior: string) {
  const file = join(bin, name);
  writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs");
const log = ${JSON.stringify(join(bin, "calls"))};
const args = process.argv.slice(2);
const cwd = process.cwd();
const user = fs.readFileSync(0, "utf8");
const schema = name => args[args.indexOf(name) + 1];
const previous = fs.existsSync(log);
fs.appendFileSync(log, JSON.stringify({ args, cwd, user, secret: process.env.HANDOFF_SECRET_TEST,
  files: fs.readdirSync(cwd),
  schema: JSON.parse(args.includes("--output-schema") ? fs.readFileSync(schema("--output-schema"), "utf8") : schema("--json-schema"))
}) + "\\n");
${behavior}
`);
  chmodSync(file, 0o755);
}

function calls() {
  return readFileSync(join(bin, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

const claudeResponse = `console.log(JSON.stringify({ type: "result", subtype: "success",
  structured_output: { ok: true }, usage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 20 },
  total_cost_usd: 0.001 }));`;
const codexResponse = `console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"ok":true}' } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }));`;

test("selects Codex, Claude, and Anthropic in priority order and respects configuration", () => {
  expect(() => selectLlmBackend(undefined, { PATH: bin })).toThrow("--smoke");
  expect(selectLlmBackend(undefined, { PATH: bin, ANTHROPIC_API_KEY: "key" })).toBe("anthropic");
  install("claude", claudeResponse);
  expect(selectLlmBackend(undefined, { PATH: bin })).toBe("claude-cli");
  install("codex", codexResponse);
  expect(selectLlmBackend(undefined, { PATH: bin })).toBe("codex-cli");
  expect(selectLlmBackend(undefined, { PATH: bin, HANDOFF_LLM_BACKEND: "anthropic" })).toBe("anthropic");
  expect(selectLlmBackend("claude-cli", { PATH: bin, HANDOFF_LLM_BACKEND: "anthropic" })).toBe("claude-cli");
  expect(() => selectLlmBackend("unknown", { PATH: bin })).toThrow("unknown");
  vi.stubEnv("HANDOFF_LLM_BACKEND", "unknown");
  expect(createLlmClient({ smoke: true }).smoke).toBe(true);
});

test.each([
  ["codex-cli", "codex", codexResponse, [
    "exec", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
    "--ephemeral", '--config', 'approval_policy="never"', 'web_search="disabled"', "shell_tool",
    "code_mode_host", "gpt-6-luna", 'model_reasoning_effort="low"', "--json", "--output-schema",
  ], { input_tokens: 100, output_tokens: 20 }, 0.00002, "estimate"],
  ["claude-cli", "claude", claudeResponse, [
    "-p", "--safe-mode", "--restricted", "--tools", "", "--strict-mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence", "--permission-mode", "manual", "--permission-prompts", "none",
    "claude-haiku-5-5", "--output-format", "json", "--json-schema",
  ], { input_tokens: 60, output_tokens: 10 }, 0.001, "cli_reported"],
] as const)("%s receives safety flags and returns validated JSON with usage", async (backend, binName, snippet, flags, usage, cost, source) => {
  install(binName, snippet);
  const reply = await createLlmClient({ backend }).complete(request);
  expect(reply).toEqual({ json: { ok: true }, usage, cost_usd: cost, cost_source: source });
  const [call] = calls();
  expect(call.args).toEqual(expect.arrayContaining([...flags]));
  expect(call.user).toContain(request.user);
  expect(call.args.join(" ")).not.toContain(request.user);
  expect(call.schema.properties.ok.type).toBe("boolean");
  expect(call.secret).toBeUndefined();
  expect(call.files).toEqual(backend === "codex-cli" ? ["schema.json"] : []);
  expect(() => accessSync(call.cwd)).toThrow("ENOENT");
});

test("retries malformed model JSON once and includes both attempts in usage", async () => {
  install("codex", codexResponse.replace(`'{"ok":true}'`, `previous ? '{"ok":true}' : '{broken'`));
  const reply = await createLlmClient({ backend: "codex-cli" }).complete(request);
  expect(reply.usage).toEqual({ input_tokens: 200, output_tokens: 40 });
  expect(calls()).toHaveLength(2);
});

test("rejects invalid Zod output after one retry", async () => {
  install("claude", claudeResponse.replace("ok: true", "ok: 1"));
  await expect(createLlmClient({ backend: "claude-cli" }).complete(request)).rejects.toMatchObject({
    code: "VALIDATION_ERROR",
    usageDetails: { usage: { input_tokens: 120, output_tokens: 20 }, cost_usd: 0.002, cost_source: "cli_reported" },
  });
  expect(calls()).toHaveLength(2);
});

test("checks the spend cap before retrying", async () => {
  install("claude", claudeResponse.replace("ok: true", "ok: 1").replace("0.001", "0.01"));
  await expect(createLlmClient({ backend: "claude-cli", spendCapUsd: 0.01 }).complete(request))
    .rejects.toMatchObject({ code: "SPEND_CAP_EXCEEDED" });
  expect(calls()).toHaveLength(1);
});

test.each(["abort", "timeout"])("%s kills the CLI process group", async mode => {
  const pidFile = join(bin, "pids");
  install("codex", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const reply = createLlmClient({ backend: "codex-cli", cliTimeoutMs: mode === "abort" ? 4000 : 600 })
    .complete({ ...request, signal: controller.signal });
  const rejected = expect(reply).rejects.toMatchObject(mode === "abort" ? { message: "stop now" } : { code: "TIMEOUT" });
  if (mode === "abort") {
    await vi.waitFor(() => accessSync(pidFile));
    controller.abort(new Error("stop now"));
  }
  await rejected;
  const [parent, child] = JSON.parse(readFileSync(pidFile, "utf8"));
  expect(() => process.kill(parent, 0)).toThrow("ESRCH");
  if (process.platform === "linux") {
    // A killed orphan can remain a zombie until its new parent reaps it.
    await vi.waitFor(() => {
      let stat: string;
      try { stat = readFileSync(`/proc/${child}/stat`, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      expect(stat.split(") ")[1][0]).toBe("Z");
    });
  }
});

test("Codex schema uses a compatible URL constraint and still validates with Zod", async () => {
  install("codex", codexResponse.replace('{"ok":true}', '{"url":"https://example.com/"}'));
  const result = await createLlmClient({ backend: "codex-cli" }).complete({
    ...request, schema: z.strictObject({ url: z.url() }),
  });
  expect(result.json.url).toBe("https://example.com/");
  expect(calls()[0].schema.properties.url).not.toHaveProperty("format");
});
