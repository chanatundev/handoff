import { submittedBy } from "../trace/replay.js";
import { IntegrityError, payloadDigest } from "../trace/integrity.js";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { configuredSources, type BoardPosting } from "./sources.js";
import { uniformStages, type jobTrigger, type StageModels } from "../llm/stages.js";
import type { RunStatus, SafetyLevel, TraceWriter } from "../types.js";
import type { Settings } from "./stores.js";

export { configuredSources } from "./sources.js";

type Outcome = Exclude<RunStatus, "running">;
export interface Job {
  runId: string;
  source: string;
  state: "queued" | "running" | "done";
  status: Outcome | null;
  trigger: z.infer<typeof jobTrigger>;
  approvalOf?: string;
  submittedBy?: string;
  stages: StageModels;
  safetyLevel?: SafetyLevel;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export type ExecuteJob = (job: Job, signal: AbortSignal, spendCapUsd: number, options: { postingIds?: string[]; boardPostings?: BoardPosting[]; autoSubmit: boolean; maxSubmissionsPerDay: number; safetyLevel: SafetyLevel; approvedDigest?: string }) => Promise<Outcome>;
const isoNow = () => new Date().toISOString();
const historyLimit = 100;
const legacyStages = uniformStages({ backend: "smoke", model: null, effort: null });

export function createRunManager(trace: TraceWriter, settings: () => Settings, run: ExecuteJob) {
  const approvals = new Set<string>();
  const jobs = new Map<string, Job>();
  const queue: { job: Job & { safetyLevel: SafetyLevel }; spendCapUsd: number; autoSubmit: boolean; maxSubmissionsPerDay: number; approvedDigest?: string; postingIds?: string[]; boardPostings?: BoardPosting[] }[] = [];
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let closed = false;

  async function recordStatus(job: Job, status: RunStatus) {
    await trace.write({
      type: "RUN_STATUS", runId: job.runId, timestamp: (status === "running" ? job.startedAt : job.finishedAt) ?? isoNow(), source: "runner", status, safetyLevel: job.safetyLevel,
      job: { source: job.source, stages: job.stages, trigger: job.trigger, queuedAt: job.queuedAt, approvalOf: job.approvalOf },
      step: null, tool: null, input: null, observation: null, decision: null, policy_result: null,
      cost_usd: 0, screenshot_path: null, error: null,
    });
  }

  function finish(job: Job, status: Outcome) {
    if (job.approvalOf) {
      approvals.delete(job.approvalOf);
      const original = jobs.get(job.approvalOf);
      if (original && status === "submitted") original.submittedBy = job.runId;
    }
    Object.assign(job, { state: "done", status, finishedAt: isoNow() });
    const finished = [...jobs.values()].filter(item => item.state === "done");
    for (const old of finished.slice(0, Math.max(0, finished.length - historyLimit))) jobs.delete(old.runId);
  }

  function pump() {
    if (closed || !queue.length) return;
    const limit = settings().maxConcurrentRuns;
    while (queue.length && active.size < limit) {
      const { job, spendCapUsd, autoSubmit, maxSubmissionsPerDay, approvedDigest, postingIds, boardPostings } = queue.shift()!;
      const controller = new AbortController();
      Object.assign(job, { state: "running", startedAt: isoNow() });
      const done = (async () => {
        let outcome: Outcome = "failed";
        try {
          await recordStatus(job, "running");
          controller.signal.throwIfAborted();
          outcome = await run(structuredClone(job), controller.signal, spendCapUsd, { autoSubmit, maxSubmissionsPerDay, safetyLevel: job.safetyLevel, approvedDigest, postingIds, boardPostings });
          // The runner normally writes its own final status and handoff card.
          const last = (await trace.readRun(job.runId)).filter(event => event.type === "RUN_STATUS").at(-1);
          if (last?.status !== outcome) await recordStatus(job, outcome);
        } catch {
          outcome = controller.signal.aborted ? "killed" : "failed";
          await recordStatus(job, outcome).catch(() => {});
        } finally {
          finish(job, outcome);
          active.delete(job.runId);
          pump();
        }
      })();
      active.set(job.runId, { controller, done });
    }
  }

  async function kill(id?: string) {
    const running = id === undefined ? [...active.values()] : [active.get(id)].filter(item => item !== undefined);
    const index = id === undefined ? -1 : queue.findIndex(({ job }) => job.runId === id);
    const cancelled = id === undefined ? queue.splice(0) : index < 0 ? [] : queue.splice(index, 1);
    for (const item of running) item.controller.abort();
    await Promise.all([
      ...running.map(item => item.done),
      ...cancelled.map(async ({ job }) => { finish(job, "killed"); await recordStatus(job, "killed"); }),
    ]);
    return id === undefined || running.length + cancelled.length > 0;
  }

  function enqueue(items: { source: string; stages: StageModels; approvalOf?: string; approvedDigest?: string; postingIds?: string[]; boardPostings?: BoardPosting[]; safetyLevel?: SafetyLevel }[], trigger: Job["trigger"]) {
    if (closed) return [];
    const { spendCapUsd, autoSubmit, maxSubmissionsPerDay, safetyLevel: configuredLevel } = settings();
    const created = items.map(({ source, stages, approvalOf, approvedDigest, postingIds, boardPostings, safetyLevel = configuredLevel }) => {
      const job = {
        runId: randomUUID(), source, trigger, stages, approvalOf, safetyLevel,
        state: "queued", status: null, queuedAt: isoNow(), startedAt: null, finishedAt: null,
      } satisfies Job;
      if (approvalOf) approvals.add(approvalOf);
      jobs.set(job.runId, job);
      queue.push({ job, spendCapUsd, autoSubmit, maxSubmissionsPerDay, approvedDigest, postingIds, boardPostings });
      return job;
    });
    pump();
    return structuredClone(created);
  }

  return {
    pump, kill,
    async close() {
      closed = true;
      await kill();
    },
    enqueue(sources: string[], overrides: Partial<StageModels>, trigger: Job["trigger"], postings?: Record<string, string[]>, boards?: Map<string, BoardPosting[]>, safetyLevel?: SafetyLevel) {
      const stages = { ...settings().stages, ...overrides };
      return enqueue(sources.map(source => ({ source, stages, postingIds: postings?.[source], boardPostings: boards?.get(source), safetyLevel })), trigger);
    },
    async approve(runIds: string[]) {
      const selected: { source: string; stages: StageModels; approvalOf: string; approvedDigest?: string; safetyLevel?: SafetyLevel }[] = [];
      for (const id of runIds) {
        let events;
        try {
          trace.verifyRun?.(id);
          events = await trace.readRun(id);
        } catch (error) {
          if (error instanceof IntegrityError) return { integrity: error.message };
          throw error;
        }
        const statuses = events.filter(event => event.type === "RUN_STATUS");
        const last = statuses.at(-1);
        if (!last) return { error: `Unknown run: ${id}` };
        if (last.status === "submitted" || submittedBy(events)) return { error: `Run already submitted: ${id}` };
        if (last.status !== "handoff_ready" || (jobs.has(id) && jobs.get(id)?.state !== "done")) {
          return { error: `Run is not ready for approval: ${id}` };
        }
        const meta = statuses.find(event => event.job)?.job;
        const discovery = events.find(event => event.tool === "find_opportunities" && typeof event.input?.source === "string");
        const source = meta?.source ?? String(discovery?.input?.source ?? "unknown");
        selected.push({ source, stages: meta?.stages ?? settings().stages, approvalOf: id, safetyLevel: statuses.find(event => event.safetyLevel)?.safetyLevel });
      }
      // Check again after all trace reads, then enqueue synchronously to exclude concurrent approvals.
      for (const id of runIds) {
        if (approvals.has(id)) return { error: `Run already queued for approval: ${id}` };
        if (trace.approvalAttempted?.(id)) return { error: `Submission already attempted for run: ${id}` };
      }
      // Bind each approval to the exact verified replay payload that is being approved.
      for (const item of selected) {
        let replays;
        try {
          if (!trace.readApprovalReplays) throw new IntegrityError("approval", "authenticated replay unavailable");
          replays = trace.readApprovalReplays(item.approvalOf);
          if (replays.length) item.approvedDigest = payloadDigest({ runId: item.approvalOf, replays });
        } catch (error) {
          if (error instanceof IntegrityError) return { integrity: error.message };
          throw error;
        }
        if (!replays.length || replays.some(replay => !replay.fields.length)) {
          return { conflict: "This run has no recorded application values. Please re-run this application first." };
        }
      }
      return { jobs: enqueue(selected, "approval") };
    },
    async list() {
      const merged = [...jobs.values()];
      const seen = new Set(jobs.keys());
      const sources = configuredSources();
      let historical = 0;
      for (const runId of (await trace.listRuns()).reverse()) {
        if (historical >= historyLimit) break;
        if (seen.has(runId) || jobs.has(runId)) continue;
        const events: Awaited<ReturnType<TraceWriter["readRun"]>> = await trace.readRun(runId).catch(error => { if (error instanceof IntegrityError) return []; throw error; });
        const statuses = events.filter(event => event.type === "RUN_STATUS");
        const last = statuses.at(-1);
        if (!last || last.status === "running") continue;
        const start = statuses.find(event => event.status === "running");
        const meta = statuses.find(event => event.job)?.job;
        const discovery = events.find(event => event.tool === "find_opportunities" && event.input?.url);
        const source = meta?.source ?? (typeof discovery?.input?.source === "string" ? discovery.input.source : undefined)
          ?? sources.find(source => source.url === discovery?.input?.url)?.id ?? "unknown";
        merged.push({
          runId, source, state: "done", status: last.status, stages: meta?.stages ?? legacyStages,
          trigger: meta?.trigger ?? (events.some(event => event.source === "mcp") ? "mcp" : "cli"),
          safetyLevel: start?.safetyLevel ?? last.safetyLevel, approvalOf: meta?.approvalOf, submittedBy: submittedBy(events),
          queuedAt: meta?.queuedAt ?? events[0].timestamp,
          startedAt: start?.timestamp ?? (meta ? null : events[0].timestamp), finishedAt: last.timestamp,
        });
        historical++;
      }
      return merged.reverse().sort((a, b) => b.queuedAt.localeCompare(a.queuedAt)).slice(0, historyLimit);
    },
  };
}

export function createScheduler(settings: () => Settings, enqueue: (sources: string[]) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next: number | null = null;
  let lastRunAt: string | null = null;
  let schedule = settings().schedule;
  function arm() {
    if (next === null) return;
    timer = setTimeout(() => {
      if (next !== null && Date.now() < next) return arm();
      lastRunAt = isoNow();
      enqueue(schedule.sources);
      reset();
    }, Math.min(Math.max(next - Date.now(), 0), 2_147_483_647));
  }
  function stop() {
    clearTimeout(timer);
    next = null;
  }
  function reset() {
    stop();
    schedule = settings().schedule;
    if (schedule.enabled) {
      next = Math.min(Date.now() + schedule.intervalMinutes * 60_000, 8.64e15);
      arm();
    }
  }
  return {
    reset, stop,
    snapshot: () => ({
      enabled: schedule.enabled, intervalMinutes: schedule.intervalMinutes,
      nextRunAt: next === null ? null : new Date(next).toISOString(), lastRunAt,
    }),
  };
}
