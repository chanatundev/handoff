import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Command, InvalidArgumentError } from "commander";
import { config } from "./config.js";

const runnerLock = "traces/.runner.pid";
const dashboardPort = () => Number(process.env.HANDOFF_DASHBOARD_PORT || 4100);
const cli = new Command().name("handoff");

function intervalMs(minutes: string): number {
  const delay = Number(minutes) * 60_000;
  if (!Number.isFinite(delay) || delay < 1 || delay > 2_147_483_647) {
    throw new InvalidArgumentError("Expected positive minutes within the timer range.");
  }
  return delay;
}

interface RunOptions {
  source?: string;
  smoke?: boolean;
  llm?: string;
  headed?: boolean;
  dashboard: boolean;
  interval?: number;
}

cli.command("run")
  .option("--smoke", "Use offline LLM fixtures")
  .option("--llm <backend>", "Select codex-cli, claude-cli, or anthropic")
  .option("--source <id>", "Run against one source")
  .option("--headed", "Show the Chromium window")
  .option("--no-dashboard", "Skip the dashboard")
  .option("--interval <minutes>", "Repeat after this many minutes", intervalMs)
  .action(async (options: RunOptions) => {
    if (options.headed) process.env.HANDOFF_HEADED = "1";
    const { runSource, exitCodes } = await import("./runner.js");
    const { createToolRegistry } = await import("./tools/index.js");
    const { Profile } = await import("./types.js");
    const profile = Profile.parse(JSON.parse(readFileSync("fixtures/profile.json", "utf8")));
    const configured = JSON.parse(readFileSync("fixtures/sources.json", "utf8")) as { id: string; url: string }[];
    const overrides: Record<string, string> = {
      ...(process.env.PORTAL1_URL ? { "triangle-youth-ai": config.portal1Url } : {}),
      ...(process.env.PORTAL2_URL ? { "trap-portal": config.portal2Url } : {}),
    };
    const sources = configured
      .filter(({ id }) => !options.source || id === options.source)
      .map(({ id, url }) => ({ id, url: Object.hasOwn(overrides, id) ? overrides[id] : url }));
    if (!sources.length) throw new Error(options.source ? `Unknown source: ${options.source}` : "No sources configured.");

    const { selectLlmBackend } = await import("./llm/client.js");
    const llmBackend = options.smoke ? undefined : selectLlmBackend(options.llm);
    mkdirSync("traces", { recursive: true });
    writeFileSync(runnerLock, "", { flag: "wx", mode: 0o600 });
    const stop = new AbortController();
    let activeRunId: string | undefined;
    const onSignal = () => stop.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let dashboard: Awaited<ReturnType<typeof import("./dashboard/server.js").startDashboard>> | undefined;
    try {
      const registry = createToolRegistry({ profile, sources, llmBackend, smoke: options.smoke });
      const { startDashboard } = await import("./dashboard/server.js");
      const token = randomUUID();
      dashboard = await startDashboard({
        registry, port: options.dashboard ? dashboardPort() : 0, killOnly: !options.dashboard,
        runnerControl: {
          token,
          kill(runId) {
            if (runId !== undefined && runId !== activeRunId) return false;
            stop.abort();
            return true;
          },
        },
      });
      writeFileSync(runnerLock, JSON.stringify({ url: dashboard.url, token }));
      if (options.dashboard) console.log(`Dashboard ${dashboard.url}`);
      let code = 0;
      do {
        code = 0;
        const summary: { source: string; runId: string; status: keyof typeof exitCodes }[] = [];
        for (const source of sources) {
          if (stop.signal.aborted) break;
          const runId = randomUUID();
          activeRunId = runId;
          const status = await runSource({ registry, runId, sourceId: source.id, signal: stop.signal });
          activeRunId = undefined;
          summary.push({ source: source.id, runId, status });
          if (status === "killed") stop.abort();
          if (!code || status === "failed") code = exitCodes[status];
        }
        const sourceWidth = Math.max("Source".length, ...summary.map(({ source }) => source.length));
        console.log(`\n${"Source".padEnd(sourceWidth)}  ${"Run ID".padEnd(36)}  Status`);
        for (const { source, runId, status } of summary) {
          console.log(`${source.padEnd(sourceWidth)}  ${runId}  ${status}`);
        }
        const outcome = stop.signal.aborted ? "killed"
          : code === 1 ? "failed" : code === 2 ? "halted_anomaly (human review required)" : "handoff_ready";
        console.log(`Exit ${stop.signal.aborted ? exitCodes.killed : code} · ${outcome}`);
        if (!options.interval || stop.signal.aborted) break;
        await setTimeout(options.interval, undefined, { signal: stop.signal }).catch((error) => {
          if (!stop.signal.aborted) throw error;
        });
      } while (!stop.signal.aborted);
      process.exitCode = stop.signal.aborted ? exitCodes.killed : code;
    } finally {
      try {
        await dashboard?.close();
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        unlinkSync(runnerLock);
      }
    }
  });

function readRunner(): { url: string; token: string } | undefined {
  try {
    const record: unknown = JSON.parse(readFileSync(runnerLock, "utf8"));
    if (typeof record !== "object" || !record || !("url" in record) || !("token" in record)) return;
    const { url, token } = record;
    if (typeof url === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(url) &&
        typeof token === "string" && /^[a-f0-9-]{36}$/.test(token)) return { url, token };
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

cli.command("kill [runId]").action(async (runId?: string) => {
  const runner = readRunner();
  if (!runner && !runId) throw new Error("No matching local runner.");
  const url = runner?.url ?? `http://localhost:${dashboardPort()}`;
  let response: Response | undefined;
  try {
    response = await fetch(`${url}/api/kill`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(runner ? { "x-handoff-control": runner.token } : {}) },
      body: JSON.stringify({ runId }),
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof DOMException && error.name === "TimeoutError")) {
      throw error;
    }
  }
  if (response?.ok) {
    console.log("Kill requested");
    return;
  }
  throw new Error(`No matching local runner${response ? ` (control HTTP ${response.status})` : ""}.`);
});

cli.command("replay <runId>").action(async (runId: string) => {
  const { TraceStore } = await import("./trace/index.js");
  const { renderHandoffCard } = await import("./tools/handoff-card.js");
  const events = await new TraceStore().readRun(runId);
  if (!events.length) throw new Error(`Unknown run: ${runId}`);
  console.log("step\ttool\tpolicy_result\treason");
  for (const event of events) {
    const reason = event.type === "RUN_STATUS" ? event.status
      : event.type === "KILLED_BY_USER" ? event.type
      : event.decision?.reason ?? event.error ?? "—";
    console.log(`${event.step ?? "—"}\t${event.tool ?? "—"}\t${event.policy_result ?? "—"}\t${reason}`);
  }
  const inputTokens = events.reduce((total, event) => total + (event.usage?.input_tokens ?? 0), 0);
  const outputTokens = events.reduce((total, event) => total + (event.usage?.output_tokens ?? 0), 0);
  const cost = events.reduce((total, event) => total + event.cost_usd, 0);
  const estimated = events.some(event => event.cost_source === "estimate");
  const cliReported = events.some(event => event.cost_source === "cli_reported");
  const costLabel = estimated ? " (includes estimates)" : cliReported ? " (CLI-reported)" : "";
  console.log(`Logged LLM usage: ${inputTokens} input tokens, ${outputTokens} output tokens · $${cost.toFixed(6)}${costLabel}`);
  const status = events.filter((event) => event.type === "RUN_STATUS").at(-1);
  if (status?.type === "RUN_STATUS" && status.card) console.log(renderHandoffCard(status.card));
});

cli.command("mcp").action(async () => {
  const { startMcpServer } = await import("./mcp/server.js");
  await startMcpServer();
});

try {
  await cli.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
