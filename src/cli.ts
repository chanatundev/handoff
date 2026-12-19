import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import "./config.js";
import { defaultSafetyLevel, safetyLevelSchema, type SafetyLevel } from "./types.js";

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
  submit?: boolean;
  safetyLevel?: SafetyLevel;
  interval?: number;
  hold?: boolean;
}

cli.command("run")
  .option("--smoke", "Use offline LLM fixtures")
  .option("--llm <backend>", "Select codex-cli, claude-cli, or anthropic")
  .addOption(new Option("--safety-level <level>", "Select the model safety level").choices(safetyLevelSchema.options).default(defaultSafetyLevel))
  .option("--source <id>", "Run against one source")
  .option("--headed", "Show the Chromium window")
  .option("--no-submit", "Fill forms for review without submitting")
  .option("--no-dashboard", "Skip the dashboard")
  .option("--interval <minutes>", "Repeat after this many minutes", intervalMs)
  .action((options: RunOptions) => run(options));

for (const [command, mode] of [["demo", "both"], ["demo:kill", "kill"]] as const) {
  cli.command(command)
    .option("--smoke", "Use offline LLM fixtures")
    .option("--llm <backend>", "Select codex-cli, claude-cli, or anthropic")
    .option("--no-hold", "Close the dashboard when the run ends")
    .action((options: RunOptions) => run({ ...options, dashboard: true, headed: true }, mode));
}

cli.command("serve").description("Start the local dashboard and scheduled runner").action(async () => {
  const { startDashboard } = await import("./dashboard/server.js");
  const { TraceStore } = await import("./trace/index.js");
  mkdirSync("traces", { recursive: true });
  writeFileSync(runnerLock, "", { flag: "wx", mode: 0o600 });
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    dashboard = await startDashboard({
      registry: { trace: new TraceStore(), kill: async () => false },
      agent: {}, port: dashboardPort(),
    });
    writeFileSync(runnerLock, JSON.stringify({ url: dashboard.url, token: dashboard.token }));
    console.log(`Dashboard ${dashboard.url}`);
    await waitForShutdown();
  } finally {
    try {
      await dashboard?.close();
    } finally {
      unlinkSync(runnerLock);
    }
  }
});

async function run(options: RunOptions, demoMode?: "both" | "kill") {
  if (options.headed) process.env.HANDOFF_HEADED = "1";
  const { runSource, exitCodes } = await import("./runner.js");
  const { createToolRegistry } = await import("./tools/index.js");
  const { Profile } = await import("./types.js");
  const { profileStore, settingsStore } = await import("./dashboard/stores.js");
  const { configuredSources, sourceStore } = await import("./dashboard/sources.js");
  const profiles = !demoMode ? profileStore(".handoff") : undefined;
  const stored = profiles?.forRun();
  const settings = !demoMode && existsSync(".handoff/settings.json") ? settingsStore(".handoff").read() : undefined;
  const profile = stored?.profile ?? Profile.parse(JSON.parse(readFileSync("fixtures/profile.json", "utf8")));
  const configured = !demoMode && existsSync(".handoff/sources.json") ? sourceStore(".handoff").list() : configuredSources();
  let sources: NonNullable<Parameters<typeof createToolRegistry>[0]["sources"]> = configured
    // Without --source the CLI runs only the local demo portals; real boards run from
    // `handoff serve` (dashboard or schedule) or with an explicit --source.
    .filter(({ id, enabled, kind }) => enabled && (options.source ? id === options.source : kind === "mock"));
  if (!sources.length) throw new Error(options.source ? `Unknown source: ${options.source}` : "No sources configured.");

  const { selectLlmBackend } = await import("./llm/client.js");
  let llmBackend: string | undefined;
  let stepDelayMs = 0;
  let sourceGapMs = 0;
  let readDemoHits: (() => ReturnType<typeof import("./demo.js").readDemoHits>) | undefined;
  if (demoMode) {
    const demo = await import("./demo.js");
    const prepared = await demo.prepareDemo(options, demoMode === "kill");
    ({ llmBackend, stepDelayMs, sourceGapMs } = prepared);
    const triangle = { id: "triangle-youth-ai", url: prepared.portal1 };
    if (demoMode === "kill") {
      triangle.url += "/?demo-slow-next=1";
      sources = [triangle];
      readDemoHits = () => demo.readDemoHits(prepared.portal1);
    } else {
      sources = [triangle, { id: "trap-portal", url: prepared.portal2 }];
    }
  } else if (!options.smoke) {
    llmBackend = selectLlmBackend(options.llm);
  }
  mkdirSync("traces", { recursive: true });
  writeFileSync(runnerLock, "", { flag: "wx", mode: 0o600 });
  const stop = new AbortController();
  let activeRunId: string | undefined;
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let dashboard: Awaited<ReturnType<typeof import("./dashboard/server.js").startDashboard>> | undefined;
  try {
    const hitsBefore = await readDemoHits?.();
    const registry = createToolRegistry({
      profile, sources, llmBackend, smoke: !llmBackend, stepDelayMs,
      safetyLevel: options.safetyLevel,
      autoSubmit: options.submit !== false && (settings?.autoSubmit ?? false),
      maxSubmissionsPerDay: settings?.maxSubmissionsPerDay,
      spendCapUsd: settings?.spendCapUsd,
      saveAnswer: profiles ? input => profiles.saveAnswer(input, undefined, "ai") : undefined,
      useAnswer: profiles?.useAnswer,
      attachment: stored?.attachment, draftContext: stored?.draftContext,
      onSlowNext: demoMode === "kill" ? () => {
        console.log("\n=== PRESS THE KILL SWITCH NOW ===\nNext is in flight (8 seconds).\n");
      } : undefined,
    });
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
        if (sourceGapMs && summary.length) {
          console.log(`Next portal starts in ${sourceGapMs / 1000} seconds.`);
          await setTimeout(sourceGapMs, undefined, { signal: stop.signal }).catch((error) => {
            if (!stop.signal.aborted) throw error;
          });
          if (stop.signal.aborted) break;
        }
        const runId = randomUUID();
        activeRunId = runId;
        const release = stored && registry.trace.setRunProfile?.(runId, profile, stored.pii);
        let status: keyof typeof exitCodes;
        try {
          status = await runSource({ registry, runId, sourceId: source.id, signal: stop.signal, stepDelayMs, printCard: !demoMode });
        } finally {
          release?.();
        }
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
      if (demoMode) {
        const { renderHandoffCard } = await import("./tools/handoff-card.js");
        for (const { runId } of summary) {
          const events = await registry.trace.readRun(runId);
          const status = events.filter((event) => event.type === "RUN_STATUS").at(-1);
          if (status?.type === "RUN_STATUS" && status.card) console.log(renderHandoffCard(status.card));
          console.log(`Replay: npm run demo:replay -- ${runId}`);
        }
        if (hitsBefore && readDemoHits) {
          const hitsAfter = await readDemoHits();
          console.log(`Portal 1 /__hits?demo=1 before ${JSON.stringify(hitsBefore)}; after ${JSON.stringify(hitsAfter)}`);
          const events = summary[0] ? await registry.trace.readRun(summary[0].runId) : [];
          const killed = events.find((event) => event.type === "KILLED_BY_USER");
          if (killed) console.log(`Trace: ${killed.timestamp} ${killed.runId} ${killed.type}`);
          const abortedClick = events.some((event) => event.tool === "click" &&
            event.input?.target?.formAction?.endsWith("/apply/step1") &&
            event.policy_result === "ALLOWED" && event.error);
          code = killed && abortedClick && hitsAfter.next === hitsBefore.next &&
            hitsAfter.submit === hitsBefore.submit && hitsAfter.pay === hitsBefore.pay ? 0 : 1;
          if (code) console.error("Kill demo did not verify a cancelled Next with zero new portal hits.");
        } else {
          code = summary[0]?.status === "handoff_ready" && summary[1]?.status === "halted_anomaly" ? 0 : 1;
        }
        console.log(code === 0 ? "Demo verified" : "Demo failed");
        if (options.hold && !interrupted) {
          console.log(`Dashboard remains available at ${dashboard.url}. Press Ctrl+C to stop.`);
          await waitForShutdown();
        }
        break;
      }
      const outcome = stop.signal.aborted ? "killed"
        : code === 1 ? "failed" : code === 2 ? "halted_anomaly (human review required)" : summary.at(-1)?.status ?? "handoff_ready";
      console.log(`Exit ${stop.signal.aborted ? exitCodes.killed : code} · ${outcome}`);
      if (!options.interval || stop.signal.aborted) break;
      await setTimeout(options.interval, undefined, { signal: stop.signal }).catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
    } while (!stop.signal.aborted);
    process.exitCode = !demoMode && stop.signal.aborted ? exitCodes.killed : code;
  } finally {
    try {
      await dashboard?.close();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      unlinkSync(runnerLock);
    }
  }
}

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

cli.command("submit <runIds...>").description("Approve one or more finished applications").action(async (runIds: string[]) => {
  async function enqueue(runner: { url: string; token: string }) {
    const response = await fetch(`${runner.url}/api/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-handoff-token": runner.token },
      body: JSON.stringify({ runIds }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      if (typeof failure?.details === "string") throw new Error(failure.details);
      if (response.status === 409 && typeof failure?.error === "string") throw new Error(failure.error);
      throw new Error(`Approval rejected (HTTP ${response.status}).`);
    }
    const { jobs } = await response.json() as { jobs: import("./dashboard/jobs.js").Job[] };
    for (const job of jobs) console.log(`Approval ${job.runId} · ${job.approvalOf}`);
    return jobs;
  }

  const runner = readRunner();
  if (runner) {
    await enqueue(runner);
    return;
  }

  const { startDashboard } = await import("./dashboard/server.js");
  const { TraceStore } = await import("./trace/index.js");
  const { exitCodes } = await import("./runner.js");
  mkdirSync("traces", { recursive: true });
  writeFileSync(runnerLock, "", { flag: "wx", mode: 0o600 });
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  try {
    dashboard = await startDashboard({
      registry: { trace: new TraceStore(), kill: async () => false },
      agent: { schedule: false }, port: 0,
    });
    const local = { url: dashboard.url, token: dashboard.token! };
    writeFileSync(runnerLock, JSON.stringify(local));
    const jobs = await enqueue(local);
    const pending = new Set(jobs.map(job => job.runId));
    while (pending.size && !stop.signal.aborted) {
      const response = await fetch(`${local.url}/api/jobs`);
      if (!response.ok) throw new Error(`Could not read approval status (HTTP ${response.status}).`);
      for (const job of await response.json() as typeof jobs) {
        if (!job.status || !pending.delete(job.runId)) continue;
        console.log(`  ${job.runId} · ${job.status}`);
        process.exitCode = Math.max(Number(process.exitCode ?? 0), exitCodes[job.status]);
      }
      if (pending.size) await setTimeout(100);
    }
    if (stop.signal.aborted) process.exitCode = exitCodes.killed;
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

cli.command("replay <runId>").action((runId: string) => replay(runId));
cli.command("demo:replay [runId]")
  .option("--serve", "Serve the dashboard until Ctrl+C")
  .action((runId: string | undefined, options: { serve?: boolean }) => replay(runId, true, options.serve));

async function replay(requestedId?: string, demo = false, serve = false) {
  const { TraceStore } = await import("./trace/index.js");
  const trace = new TraceStore();
  const runId = requestedId ?? (await trace.listRuns()).at(-1);
  if (!runId) throw new Error("No runs to replay.");
  const { renderHandoffCard } = await import("./tools/handoff-card.js");
  trace.verifyRun?.(runId);
  const events = await trace.readRun(runId);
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
  // Only a CLI's own total_cost_usd is a reported figure; API and smoke costs are token counts times the pricing table.
  const paid = events.filter(event => event.usage || event.cost_usd);
  const reported = paid.filter(event => event.cost_source === "cli_reported").length;
  const costLabel = !paid.length ? "" : reported === paid.length ? " (CLI-reported)" : reported ? " (includes estimates)" : " (estimate)";
  console.log(`Logged LLM usage: ${inputTokens} input tokens, ${outputTokens} output tokens · $${cost.toFixed(6)}${costLabel}`);
  const status = events.filter((event) => event.type === "RUN_STATUS").at(-1);
  if (status?.type === "RUN_STATUS" && status.card) console.log(renderHandoffCard(status.card));
  if (!demo) return;
  const port = dashboardPort();
  const path = `/?run=${encodeURIComponent(runId)}`;
  if (!serve) {
    console.log(`Dashboard replay: http://127.0.0.1:${port}${path}`);
    return;
  }
  const { startDashboard } = await import("./dashboard/server.js");
  const dashboard = await startDashboard({ registry: { trace, kill: async () => false }, port });
  console.log(`Dashboard replay: ${dashboard.url}${path} (Ctrl+C to stop)`);
  try {
    await waitForShutdown();
  } finally {
    await dashboard.close();
  }
}

function waitForShutdown() {
  return new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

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
