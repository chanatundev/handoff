/**
 * Local model CLIs (`codex exec`, `claude -p`) as LLM backends.
 *
 * Platform: POSIX only. The CLI is started with `spawn(command, args)` (no shell, so no `which`
 * lookup) in its own process group (`detached: true`) and cancelled with `process.kill(-pid, "SIGKILL")`.
 * On Windows `runCli` fails fast with a message pointing to `--llm anthropic` or `--smoke`.
 * The command must be an executable on an absolute PATH entry; a missing one fails with
 * "<command> is unavailable on PATH". Only HOME, locale, XDG_*, TERM, DBUS and the CLI's own
 * config-dir variable are passed through.
 *
 * Cost: when the CLI reports `total_cost_usd`, that figure is used and labelled `cli_reported`.
 * Otherwise the cost is token usage (cache read and creation tokens counted as ordinary input)
 * times the per-model table in `pricing.ts`, labelled `estimate`. A call is labelled `estimate`
 * if any of its attempts lacked a reported cost. Before each attempt a worst-case estimate
 * (prompt bytes + 8,192 input tokens, 4,096 output tokens) is reserved against the run's spend cap.
 * Estimated figures are budget-enforcement numbers, not billing; subscription CLIs do not bill per token.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";
import { TokenUsage, type LlmResult } from "../types.js";
import type { CostTracker } from "./cost.js";
import { LlmError } from "./errors.js";
import { calculateCostUsd } from "./pricing.js";

export const cliModels = { "codex-cli": "gpt-6-luna", "claude-cli": "claude-haiku-5-5" } as const;
export type CliBackend = keyof typeof cliModels;
export const cliCommands = { "codex-cli": "codex", "claude-cli": "claude" } as const;

function cliError(message: string, code: LlmError["code"] = "PROVIDER_ERROR") {
  return new LlmError(message, { code });
}

function runCli(command: string, args: string[], cwd: string, stdin: string, timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (process.platform === "win32") {
    throw cliError("Local model CLIs require a POSIX host for process-group cancellation. Use --llm anthropic or --smoke.");
  }

  const env: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "LANG", "LC_ALL", "TERM", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", command === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // Relative PATH entries would resolve against a different directory after spawn.
  env.PATH = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  env.NO_COLOR = "1";
  env.TMPDIR = cwd;

  return new Promise<{ stdout: string; code: number | null }>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    let stopReason: unknown;
    let stopped = false;

    function stop(reason: unknown) {
      if (stopped) return;
      stopped = true;
      stopReason = reason;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      }
    }

    const onAbort = () => stop(signal?.reason);
    const timer = setTimeout(() => stop(cliError(`${command} timed out after ${timeoutMs} ms`, "TIMEOUT")), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stopped) return;
      stdout += chunk;
      if (stdout.length > 2_000_000) stop(cliError(`${command} exceeded the output limit`));
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      stop(cliError(error.code === "ENOENT"
        ? `${command} is unavailable on PATH. Install and sign in to it or use --smoke.`
        : `${command} could not start (${error.code ?? "unknown error"})`));
    });
    child.stdin.on("error", () => { /* Early exit is handled by the child close event. */ });
    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (stopped) reject(stopReason);
      else resolve({ stdout, code });
    });
    child.stdin.end(stdin);
  });
}

const cliUsage = TokenUsage.extend({
  cache_read_input_tokens: z.number().int().nonnegative().default(0),
  cache_creation_input_tokens: z.number().int().nonnegative().default(0),
}).strip();
const cliCost = z.number().nonnegative();

function decode(backend: CliBackend, stdout: string) {
  let response: unknown;
  let usage;
  let cost;
  let providerError = false;
  let invalid = false;
  try {
    if (backend === "codex-cli") {
      let finalMessage: string | undefined;
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event?.type === "turn.completed") {
          usage = cliUsage.safeParse(event.usage).data;
          cost = cliCost.safeParse(event.total_cost_usd).data;
        }
        if (event?.type === "turn.failed") providerError = true;
        if (event?.type === "item.completed" && event.item?.type === "agent_message") {
          finalMessage = event.item.text;
        }
      }
      response = finalMessage === undefined ? undefined : JSON.parse(finalMessage);
    } else {
      const result = JSON.parse(stdout);
      usage = cliUsage.safeParse(result?.usage).data;
      cost = cliCost.safeParse(result?.total_cost_usd).data;
      invalid = result?.subtype === "error_max_structured_output_retries";
      providerError = !invalid && (result?.is_error === true || (result?.type === "result" && result.subtype !== "success"));
      response = result?.structured_output ??
        (typeof result?.result === "string" && !providerError ? JSON.parse(result.result) : undefined);
    }
  } catch {
    invalid = true;
  }

  return {
    response, cost, providerError, invalid: invalid || response === undefined,
    usage: usage && {
      input_tokens: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
      output_tokens: usage.output_tokens,
    },
  };
}

export async function completeWithCli<S extends z.ZodType>(
  backend: CliBackend,
  model: string,
  reasoningEffort: string | undefined,
  request: { system: string; user: string; schema: S; signal?: AbortSignal },
  tracker: CostTracker,
  timeoutMs = 90_000,
): Promise<LlmResult<z.output<S>>> {
  const { system, user, schema, signal } = request;
  const raw = z.toJSONSchema(schema, {
    override({ jsonSchema }) {
      // OpenAI Structured Outputs does not list URI as a supported format.
      // The original Zod schema still enforces the URL constraint.
      if (backend === "codex-cli" && jsonSchema.format === "uri") delete jsonSchema.format;
    },
  });
  const { $schema: _ignored, ...shape } = raw;
  const wrapped = shape.type !== "object";
  const outputSchema = JSON.stringify(wrapped ? {
    type: "object", properties: { result: shape }, required: ["result"], additionalProperties: false,
  } : shape);
  const command = cliCommands[backend];
  const instructions = `${system}\nReturn only JSON matching the output schema, without using tools.` +
    (wrapped ? ' Put the result inside the top-level "result" property.' : "");
  const prompt = backend === "codex-cli" ? `${instructions}\n\n${user}` : user;
  const usage = { input_tokens: 0, output_tokens: 0 };
  let costUsd = 0;
  let estimated = false;
  let sawUsage = false;
  const usageDetails = (): Omit<LlmResult<never>, "json"> => ({
    usage, cost_usd: Number(costUsd.toFixed(8)), cost_source: estimated ? "estimate" : "cli_reported",
  });

  const estimatedAttemptUsd = calculateCostUsd(model, {
    input_tokens: Buffer.byteLength(instructions + user + outputSchema) + 8192,
    output_tokens: 4096,
  });

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      tracker.assertWithinCap(estimatedAttemptUsd);
      const cwd = await mkdtemp(join(tmpdir(), "handoff-llm-"));
      try {
        let args: string[];
        if (backend === "codex-cli") {
          const schemaPath = join(cwd, "schema.json");
          await writeFile(schemaPath, outputSchema, { mode: 0o600 });
          args = [
            "exec", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules",
            "--skip-git-repo-check", "--ephemeral", "--model", model,
            "--config", 'approval_policy="never"', "--config", 'web_search="disabled"',
            "--config", "project_doc_max_bytes=0", "--config", "mcp_servers={}",
            "--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort ?? "low")}`,
            ...["shell_tool", "shell_snapshot", "code_mode_host", "apps", "plugins", "hooks",
              "browser_use", "in_app_browser", "computer_use", "image_generation", "view_image",
              "multi_agent", "multi_agent_v2", "goals", "skill_mcp_dependency_install"]
              .flatMap(feature => ["--disable", feature]),
            "--json", "--output-schema", schemaPath, "-",
          ];
        } else {
          args = [
            "-p", "--model", model, ...(reasoningEffort ? ["--effort", reasoningEffort] : []), "--safe-mode", "--restricted", "--tools", "",
            "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
            "--no-session-persistence", "--permission-mode", "manual", "--permission-prompts", "none",
            "--output-format", "json", "--json-schema", outputSchema, "--system-prompt", instructions,
            "--max-budget-usd", String(tracker.remainingUsd),
          ];
        }

        const release = tracker.reserve(estimatedAttemptUsd);
        const { stdout, code } = await runCli(command, args, cwd, prompt, timeoutMs, signal);
        const result = decode(backend, stdout);
        if (result.usage) {
          sawUsage = true;
          release();
          costUsd += tracker.record(model, result.usage, result.cost);
          usage.input_tokens += result.usage.input_tokens;
          usage.output_tokens += result.usage.output_tokens;
          estimated ||= result.cost === undefined;
        }
        if (result.providerError || (code !== 0 && !result.usage)) {
          throw cliError(`${command} failed (exit ${code ?? "by signal"}). Check its local sign-in and model availability.`);
        }

        const value = wrapped && result.response && typeof result.response === "object" && "result" in result.response
          ? result.response.result : result.response;
        const parsed = schema.safeParse(value);
        if (result.usage && !result.invalid && code === 0 && parsed.success) {
          return { json: parsed.data, ...usageDetails() };
        }
        if (attempt === 1) {
          throw cliError(`${command} did not return valid structured output and usage after two attempts`,
            result.invalid || !result.usage ? "INVALID_RESPONSE" : "VALIDATION_ERROR");
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  } catch (error) {
    if (sawUsage && !signal?.aborted && error instanceof LlmError) error.usageDetails = usageDetails();
    throw error;
  }
  throw cliError("No CLI response");
}
