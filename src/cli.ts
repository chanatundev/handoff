import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Command, InvalidArgumentError } from "commander";
import { config } from "./config.js";

const pidPath = "traces/.runner.pid";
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
  headed?: boolean;
  dashboard: boolean;
  interval?: number;
}

cli.command("run")
  .option("--smoke", "Use offline LLM fixtures")
  .option("--source <id>", "Run against one source")
  .option("--headed", "Show the Chromium window")
  .option("--no-dashboard", "Skip the dashboard")
  .option("--interval <minutes>", "Repeat after this many minutes", intervalMs)
  .action(async (options: RunOptions) => {
    // Playwright reads PWDEBUG when first imported.
    if (options.headed) process.env.PWDEBUG = "1";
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

    mkdirSync("traces", { recursive: true });
    writeFileSync(pidPath, `${process.pid}\n`, { flag: "wx" });
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let dashboard: Awaited<ReturnType<typeof import("./dashboard/server.js").startDashboard>> | undefined;
    try {
      const registry = createToolRegistry({ profile, sources, smoke: options.smoke });
      if (options.dashboard) {
        const { startDashboard } = await import("./dashboard/server.js");
        dashboard = await startDashboard({ registry, port: dashboardPort() });
        console.log(`Dashboard ${dashboard.url}`);
      }
      let code = 0;
      do {
        code = 0;
        for (const source of sources) {
          if (stop.signal.aborted) break;
          const runId = randomUUID();
          writeFileSync(pidPath, `${process.pid}\n${runId}\n`);
          const status = await runSource({ registry, runId, sourceId: source.id, signal: stop.signal });
          if (status === "killed") stop.abort();
          if (!code || status === "failed") code = exitCodes[status];
        }
        writeFileSync(pidPath, `${process.pid}\n`);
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
        unlinkSync(pidPath);
      }
    }
  });

function readRunner(): { pid: number; runId?: string } | undefined {
  try {
    const [pidText, runId] = readFileSync(pidPath, "utf8").trim().split(/\r?\n/);
    const pid = Number(pidText);
    if (Number.isSafeInteger(pid) && pid > 1) return { pid, runId };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

cli.command("kill [runId]").action(async (runId?: string) => {
  const runner = readRunner();
  const target = runId ?? runner?.runId;
  let response: Response | undefined;
  try {
    response = await fetch(`http://localhost:${dashboardPort()}/api/kill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: target }),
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
  if (!runner || (runId && runId !== runner.runId)) {
    throw new Error(`No matching local runner${response ? ` (dashboard HTTP ${response.status})` : ""}.`);
  }
  process.kill(runner.pid, "SIGTERM");
  console.log("Kill requested");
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
