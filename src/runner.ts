import { setTimeout } from "node:timers/promises";
import { addAbortListener } from "node:events";
import type { createToolRegistry } from "./tools/index.js";
import type { DispatchResult, RunStatus, TraceEvent } from "./types.js";

export type Registry = ReturnType<typeof createToolRegistry>;
type Outcome = Exclude<RunStatus, "running">;
export const exitCodes: Record<Outcome, number> = {
  submitted: 0,
  handoff_ready: 0,
  skipped: 0,
  failed: 1,
  halted_anomaly: 2,
  killed: 3,
};

function allowed<T>(result: DispatchResult<T>): T {
  if ("value" in result) return result.value;
  throw new Error(result.decision.reason);
}

export async function runSource({
  registry, runId, sourceId, signal, stepDelayMs = 0, printCard = true, recordStart = true, log = console.log,
}: {
  registry: Registry;
  runId: string;
  sourceId: string;
  signal: AbortSignal;
  stepDelayMs?: number;
  printCard?: boolean;
  recordStart?: boolean;
  log?: (message: string) => void;
}): Promise<Outcome> {
  const context = { runId, source: "runner" } as const;
  const recordStatus = (status: RunStatus, error: string | null = null): Promise<void> =>
    registry.trace.write({
      ...context, type: "RUN_STATUS", status, safetyLevel: registry.safetyLevel, timestamp: new Date().toISOString(),
      step: null, tool: null, input: null, observation: null, decision: null,
      policy_result: null, cost_usd: 0, screenshot_path: null, error,
    });

  let killing: Promise<boolean> | undefined;
  const abort = addAbortListener(signal, () => {
    killing = registry.kill(runId);
    void killing.catch(() => {});
  });

  try {
    signal.throwIfAborted();
    if (recordStart) await recordStatus("running");
    signal.throwIfAborted();
    log(`Run ${runId} · ${sourceId}`);
    let outcome: Outcome;
    do {
      log("  Finding opportunity");
      allowed(await registry.invoke("find_opportunities", { source: sourceId }, context));

      if (stepDelayMs) await setTimeout(stepDelayMs, undefined, { signal });
      log("  Checking eligibility");
      const opportunity = allowed(await registry.invoke("check_eligibility", {}, context));
      if (!opportunity.anomalies.length) {
        if (opportunity.eligibility === "eligible" && opportunity.form_url && registry.draftTopic && sourceId === "triangle-youth-ai") {
          log("  Drafting application answer");
          allowed(await registry.invoke("draft_answer", { topic: registry.draftTopic }, context));
        }
        log("  Filling application");
        allowed(await registry.invoke("fill_form", {}, context));
      }

      log("  Preparing handoff");
      const handoff = allowed(await registry.invoke("prepare_handoff", {}, context));
      log(`  ${handoff.status}`);
      if (printCard && handoff.markdown) log(handoff.markdown);
      outcome = handoff.status;
    } while (await registry.nextPosting(runId));
    return outcome;
  } catch (error) {
    await killing;
    const events = await registry.trace.readRun(runId);
    const last = events.filter((event): event is Extract<TraceEvent, { type: "RUN_STATUS" }> =>
      event.type === "RUN_STATUS").at(-1);
    if (last?.status === "killed" || last?.status === "halted_anomaly" || last?.status === "skipped") {
      log(`  ${last.status}${last.error ? " · " + last.error : ""}`);
      return last.status;
    }
    if (signal.aborted) {
      await registry.trace.write({
        ...context, type: "KILLED_BY_USER", timestamp: new Date().toISOString(),
        step: null, tool: null, input: null, observation: null, decision: null,
        policy_result: null, cost_usd: 0, screenshot_path: null, error: null,
      });
      await recordStatus("killed");
      return "killed";
    }
    const message = error instanceof Error ? error.message : String(error);
    if (last?.status === "running") await recordStatus("failed", message);
    log(`  failed · ${message}`);
    return "failed";
  } finally {
    abort[Symbol.dispose]();
    try {
      await killing;
    } finally {
      await registry.close(runId);
    }
  }
}
