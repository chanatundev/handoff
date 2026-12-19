import { createBrowserWorker } from "../browser/worker.js";
import { config } from "../config.js";
import { createGate } from "../policy/gate.js";
import type { HandoffCard, Profile, SafetyLevel, SubmissionContext, TraceWriter } from "../types.js";
import { IntegrityError, payloadDigest } from "../trace/integrity.js";
import type { ApprovalReplay } from "../trace/replay.js";
import { fillApplication, type FillResult } from "./fill.js";
import { buildHandoffCard } from "./handoff-card.js";

export async function runApproval({
  runId, approvalOf, trace, profile: currentProfile, signal, spendCapUsd, maxSubmissionsPerDay, safetyLevel, approvedDigest,
}: {
  runId: string;
  approvalOf: string;
  trace: TraceWriter;
  profile: Profile;
  signal: AbortSignal;
  spendCapUsd: number;
  maxSubmissionsPerDay: number;
  safetyLevel?: SafetyLevel;
  /** Digest of the replay payload the user approved; the submission refuses anything else. */
  approvedDigest?: string;
}): Promise<FillResult["status"]> {
  let replays: ApprovalReplay[] = [];
  let payload: string | undefined;
  let error: string | null = null;
  try {
    if (!trace.readApprovalReplays) throw new IntegrityError("approval", "authenticated replay unavailable");
    replays = trace.readApprovalReplays(approvalOf);
    payload = payloadDigest({ runId: approvalOf, replays });
    if (!approvedDigest || payload !== approvedDigest) {
      replays = [];
      error = "Approval refused: the recorded application changed after it was approved (or was never bound to an approval). Review and approve again.";
    }
  } catch (cause) {
    if (!(cause instanceof IntegrityError)) throw cause;
    replays = [];
    error = cause.message;
  }
  const cards: HandoffCard[] = [];
  let outcome: FillResult["status"] = "failed";
  error ??= replays.length ? null : "This run has no recorded application values. Run the application again.";
  const baseEvent = {
    runId, source: "runner", step: null, tool: null, input: null, observation: null,
    decision: null, policy_result: null, cost_usd: 0, screenshot_path: null,
  } as const;
  trace.addRunPii?.(runId, replays.flatMap(replay => replay.fields.map(field => field.value)));
  for (const [approvalIndex, replay] of replays.entries()) {
    signal.throwIfAborted();
    const op = replay.opportunity;
    if (!op.form_url) break;
    const profile = { ...currentProfile, is_sample: replay.isSample || currentProfile.is_sample };
    const routes = {
      application: replay.application,
      requests: new Set(replay.requests),
      forms: new Map(replay.forms.map(([url, form]) => [url, { page: form.page, fields: new Set(form.fields) }])),
    };
    let submission: SubmissionContext | undefined;
    const gate = createGate(() => ({
      profile, approvalOf, approvalIndex, submission, spendCapUsd, spentUsd: 0, stepCap: config.stepCap,
    }), trace, () => routes);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const worker = await createBrowserWorker(runId, {
        controller, application: replay.application, allowedRequests: replay.application ? undefined : routes.requests,
      });
      try {
        const fill = await fillApplication({
          runId, trace, gate, worker, profile, signal, approvalOf, replay: replay.fields, startUrl: op.form_url,
          application: replay.application ? { organizer: op.organizer, title: op.title, links: {} } : undefined,
          submissionContext(requiredFieldsFilled) {
            return submission = {
              eligible: op.eligibility === "eligible", hasAnomalies: op.anomalies.length > 0, requiredFieldsFilled,
              applicationUrl: op.form_url!, observedEmails: new Set(), maxSubmissionsPerDay,
              submissionsToday: trace.submissionsOn?.(new Date().toISOString().slice(0, 10)) ?? 0,
            };
          },
        });
        outcome = fill.status;
        if (fill.finalScreenshot) {
          cards.unshift({ ...buildHandoffCard({ ...op, anomalies: [...op.anomalies, ...(fill.anomalies ?? [])] },
            profile, fill, fill.finalScreenshot, 0), safetyLevel });
        }
      } finally {
        await worker.kill();
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (outcome !== "submitted") break;
  }
  const card = cards.shift();
  if (card && cards.length) card.additional_applications = cards;
  if (outcome === "submitted") {
    await trace.write({
      ...baseEvent, type: "STEP", runId: approvalOf, tool: "approval_submitted",
      observation: { submittedBy: runId, payloadDigest: payload ?? null }, timestamp: new Date().toISOString(), error: null,
    });
  } else if (outcome === "killed") {
    await trace.write({ ...baseEvent, type: "KILLED_BY_USER", timestamp: new Date().toISOString(), error: null });
  } else if (outcome === "failed" && !error) {
    error = "Approval could not restore the application. See the trace for details.";
  }
  await trace.write({
    ...baseEvent, type: "RUN_STATUS", status: outcome, safetyLevel, timestamp: new Date().toISOString(), error,
    ...(card ? { card } : {}),
  });
  return outcome;
}
