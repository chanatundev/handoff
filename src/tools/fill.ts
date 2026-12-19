import { attachmentDigest, type ReplayField } from "../trace/replay.js";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { OffDomainNavigationError, SubmissionMismatchError, UntrustedNavigationError } from "../browser/worker.js";
import { detectPageAnomalies } from "./extract.js";
import { verifyApprovedForm, verifyApprovedSubmission } from "./form-check.js";
import { answerEntries, authorization, demographic, decline, fieldLabel, findAnswer, matchingOption, profileMapping } from "./application.js";
import { isAllowedUrl } from "../policy/gate.js";
import { classifySensitiveField } from "../policy/sensitive.js";
import {
  defaultSafetyLevel, type BrowserField, type BrowserSnapshot, type BrowserWorker, type FieldMapping, type Gate, type GateContext, type LlmClient,
  type Profile, type RunStatus, type SafetyLevel, type SubmissionContext, type SubmittedField, type ToolCall, type TraceEvent, type TraceWriter,
} from "../types.js";

export type FieldFill = FieldMapping;

export interface BlockedControl {
  selector: string;
  action: string;
  reason: string;
  rule?: string;
}

interface FillOptions {
  runId: string;
  worker: BrowserWorker;
  gate: Gate;
  llm?: LlmClient;
  approvalOf?: string;
  replay?: ReplayField[];
  recordFill?: (field: ReplayField) => void;
  trace: TraceWriter;
  profile: Profile;
  attachment?: string;
  draft?: { block: string; answer: string };
  startUrl: string;
  signal?: AbortSignal;
  source?: ToolCall["source"];
  firstStep?: number;
  stepDelayMs?: number;
  autoSubmit?: boolean;
  safetyLevel?: SafetyLevel;
  alreadyOpen?: boolean;
  submissionContext?: (requiredFieldsFilled: boolean, page: BrowserSnapshot) => SubmissionContext;
  application?: { organizer: string; title: string; links: Record<string, string> };
  opportunity?: string;
  draftQuestion?: (question: string, step: number, signal?: AbortSignal) => Promise<{ value: string; answerId?: string; held?: string } | undefined>;
  useAnswer?: (id: string) => void;
  smokeFields?: boolean;
}

export interface FillResult {
  filled: FieldFill[];
  blocked: BlockedControl[];
  pages: number;
  finalScreenshot: string | null;
  status: Exclude<RunStatus, "running">;
  submission?: { submittedAt: string; confirmationText: string; screenshotPath: string };
  anomalies?: string[];
  readyForApproval?: boolean;
}

type Target = NonNullable<ToolCall["input"]["target"]>;

const fillableTypes = new Set([
  "text", "combobox", "email", "number", "tel", "url", "search", "textarea", "select", "file",
  "date", "datetime-local", "month", "time", "week",
]);
const navigationTypes = new Set(["button", "submit", "image"]);
const otherControls = new Set(["reset", "checkbox", "radio"]);

function identifies(field: BrowserField, pattern: RegExp): boolean {
  return [field.name, field.id, field.selector, field.label, field.ariaLabel]
    .some((part) => part && pattern.test(part.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")));
}

export async function fillApplication({
  runId, worker, gate, llm, trace, profile, startUrl, signal, source = "runner", firstStep, stepDelayMs = 0, attachment, draft, autoSubmit, safetyLevel = defaultSafetyLevel, alreadyOpen, submissionContext, application, opportunity, draftQuestion, useAnswer, smokeFields, approvalOf, replay, recordFill,
}: FillOptions): Promise<FillResult> {
  const result: FillResult = {
    filled: [], blocked: [], pages: 0, finalScreenshot: null, status: "failed",
  };
  const trustedValues = new Set([
    profile.full_name, profile.email, String(profile.age), profile.grade?.toString(),
    profile.school, profile.state, String(profile.is_minor), profile.parent_guardian_name,
    profile.parent_guardian_email, profile.phone, profile.location, ...Object.values(application?.links ?? {}),
    ...profile.education.flatMap(entry => [entry.school, entry.degree, entry.field, entry.start, entry.end]),

  ]);
  const uploadPath = resolve(attachment ?? "fixtures/sample-resume.pdf");
  let step = 0;

  const makeCall = (tool: string, input: { url: string; target?: Target; value?: string }): ToolCall => ({
    runId, step, tool, input: { action: tool, ...input }, source,
  });
  async function dispatch<T>(call: ToolCall, handler: (active?: AbortSignal) => Promise<T>) {
    signal?.throwIfAborted();
    step++;
    return gate.dispatch(call, handler, signal);
  }
  function record(event: Partial<Extract<TraceEvent, { type: "STEP" | "KILLED_BY_USER" }>>) {
    return trace.write({
      runId, source, timestamp: new Date().toISOString(), step: null, tool: null,
      input: null, observation: null, decision: null, policy_result: null,
      cost_usd: 0, screenshot_path: null, error: null, type: "STEP", ...event,
    });
  }
  function block(call: ToolCall, reason: string, rule: string) {
    const target = call.input.target!;
    const action = /consent/i.test(target.name ?? target.id ?? "")
      ? target.name ?? target.id
      : target.label || target.ariaLabel || target.text;
    result.blocked.push({ selector: target.selector, action: action || target.placeholder || target.selector, reason, rule });
  }
  async function capture(at: number) {
    signal?.throwIfAborted();
    result.finalScreenshot = await worker.screenshot(at, signal);
    await record({ step: at, tool: "screenshot", screenshot_path: result.finalScreenshot });
  }
  async function snapshot(): Promise<BrowserSnapshot | undefined> {
    signal?.throwIfAborted();
    const page = await worker.snapshot(signal);
    if (isAllowedUrl(page.url)) {
      return page;
    }
    result.status = "halted_anomaly";
    await record({ tool: "snapshot", observation: { url: page.url }, error: "needs_help: navigation left the current application flow." });
    return undefined;
  }

  try {
    step = firstStep ?? (await trace.readRun(runId, signal))
      .reduce((nextStep, event) => Math.max(nextStep, (event.step ?? -1) + 1), 0);
    if (!alreadyOpen) {
      const opened = await dispatch(makeCall("open", { url: startUrl }), active => worker.open(startUrl, active));
      if (opened.decision.result !== "ALLOWED") return result;
    }

    let page = await snapshot();
    const remaining = new Set(replay);
    const missingRequired = new Map<string, BrowserField>();
    while (page) {
      result.pages++;
      const currentPage = page;
      const { url, fields } = currentPage;
      // The page's own state before any approved answer is restored; see verifyApprovedForm.
      const initialForm = approvalOf ? await worker.readForm(signal) : undefined;
      const anomalies = detectPageAnomalies(currentPage);
      if (anomalies.length) {
        result.anomalies = anomalies;
        result.status = "halted_anomaly";
        await capture(step);
        return result;
      }
      const fieldsBySelector = new Map(fields.map(field => [field.selector, field]));
      const filledSelectors = new Set<string>();
      const accepted = new Map<string, { value: string; answerId?: string; recorded?: ReplayField }>();
      // National/tax IDs, payment data and identity documents are never filled: the gate denies each one,
      // which records a blocked action in the trace and the Handoff Card for the human to complete.
      const sensitiveSelectors = new Set<string>();
      if (!replay) {
        for (const field of fields) {
          if (field.disabled || field.hidden || !classifySensitiveField(field) ||
              !(fillableTypes.has(field.type) || ["radio", "checkbox"].includes(field.type))) continue;
          sensitiveSelectors.add(field.selector);
          const call = makeCall(field.type === "file" ? "upload" : "fill", { url, target: field });
          const denied = await dispatch(call, async () => undefined);
          if (denied.decision.result === "DENIED") block(call, denied.decision.reason, denied.decision.rule);
          if (denied.decision.rule === "step_cap" || denied.decision.rule === "spend_cap") return result;
        }
      }
      if (replay) {
        for (const recorded of remaining) {
          if (recorded.url !== url) continue;
          const { selector, type, label, groupLabel, name, id } = recorded.field;
          const field = fieldsBySelector.get(selector);
          if (field && field.type === type && field.label === label && field.groupLabel === groupLabel &&
              field.name === name && field.id === id) {
            accepted.set(selector, { value: recorded.value, recorded });
          }
        }
      } else {
        const mapCall = makeCall("mapFields", { url });
        const entries = answerEntries(profile.answer_library, opportunity);
        const mockQuestions: Record<string, string> = {
          project_title: "Project Title", track: "Track", repo_url: "GitHub URL",
          ...(!draftQuestion && { abstract: "What does your AI safety project test?" }),
        };
        const questionFor = (field: BrowserField) =>
          (!application && opportunity === "Triangle Youth AI" ? mockQuestions[field.name ?? ""] : undefined) ?? fieldLabel(field);
        const mapped = await dispatch(mapCall, async (active) => {
          if (application && smokeFields) return { json: [], cost_usd: 0, usage: undefined, cost_source: undefined };
          return llm!.mapFields(currentPage, { ...profile, answer_library: application ? [] : entries }, active);
        });
        if (!("value" in mapped)) return result;
        const { json: mappings, cost_usd, usage, cost_source } = mapped.value;
        await record({ step: mapCall.step, tool: mapCall.tool, cost_usd, usage, cost_source });

        if (application) {
          for (const { selector, value } of profileMapping(currentPage, profile, application.links)) {
            accepted.set(selector, { value });
          }
        }
        const answerFields = application || draftQuestion ? [...fields] : [];
        if (safetyLevel !== "strict") answerFields.sort((a, b) => Number(b.required) - Number(a.required));
        for (const field of answerFields) {
          if (field.disabled || field.hidden || authorization(field) || accepted.has(field.selector) || sensitiveSelectors.has(field.selector)) continue;
          if (application && demographic(field)) {
            const value = field.options?.find(option => option.value && decline(option.label))?.value;
            if (value) accepted.set(field.selector, { value });
            else if (["radio", "checkbox"].includes(field.type) && decline(field.label)) {
              accepted.set(field.selector, { value: field.label });
            }
            continue;
          }
          const question = questionFor(field);
          if (!question || field.type === "file" ||
              (!fillableTypes.has(field.type) && !(application && ["radio", "checkbox"].includes(field.type)))) continue;
          const answer = findAnswer(entries, question, opportunity);
          if (answer) {
            const value = field.type === "select" ? matchingOption(field, answer.answer) :
              ["radio", "checkbox"].includes(field.type) ? (field.label.trim().toLowerCase() === answer.answer.toLowerCase() ? answer.answer : undefined) :
              answer.answer;
            if (value) accepted.set(field.selector, { value, answerId: answer.id });
          } else if (draftQuestion && (field.required || safetyLevel !== "strict") && (field.type === "textarea" ||
              field.type === "text" && /[?]|^(?:describe|tell us|explain|please (?:describe|share|list))/i.test(question))) {
            const call = makeCall("draft_answer", { url });
            const drafted = await dispatch(call, active => draftQuestion(question, call.step, active));
            const draftOutcome = "value" in drafted ? drafted.value : undefined;
            if (draftOutcome?.held) {
              result.blocked.push({ selector: field.selector, action: question, reason: draftOutcome.held, rule: "ungrounded_claim" });
            } else if (draftOutcome?.value) accepted.set(field.selector, draftOutcome);
          }
        }
        for (const { selector, value } of mappings) {
          const field = fieldsBySelector.get(selector);
          if (!field || accepted.has(selector) || authorization(field) || sensitiveSelectors.has(selector) || (application && demographic(field))) continue;
          if (application && field.required) continue;
          const answer = !application && findAnswer(entries, questionFor(field), opportunity);
          if (field.type === "file" ? value === profile.attachment_path && resolve(value) === uploadPath : trustedValues.has(value)) {
            accepted.set(selector, { value });
          } else if (answer && answer.answer === value) {
            accepted.set(selector, { value, answerId: answer.id });
          }
        }
      }
      let capturedStep: number | undefined;
      for (const [selector, { value: proposed, answerId, recorded }] of accepted) {
        const field = fieldsBySelector.get(selector);
        if (!field || field.disabled || field.hidden ||
          (!replay && safetyLevel === "strict" && !field.required && !(application && demographic(field))) ||
          (!fillableTypes.has(field.type) && !(application && ["radio", "checkbox"].includes(field.type))) ||
          authorization(field) || sensitiveSelectors.has(selector) || !proposed.trim()) continue;

        const upload = field.type === "file";
        if (upload && !recorded && (proposed !== profile.attachment_path || resolve(proposed) !== uploadPath)) continue;
        const path = recorded?.value ?? uploadPath;
        const digest = upload && (recordFill || recorded) ? attachmentDigest(path) : undefined;
        if (upload && recorded && digest !== recorded.uploadDigest) continue;
        const abstract = identifies(field, /\babstract\b|_abstract\b/i);
        const value = abstract && field.type === "textarea" && draft?.block === proposed ? draft.answer : proposed;
        if (field.type === "select" && !field.options?.some((option) => option.value === value)) continue;
        if (abstract && value.trim().split(/\s+/u).length > 150) continue;

        const call = makeCall(upload ? "upload" : "fill", { url, target: field, value });
        if (stepDelayMs) await setTimeout(stepDelayMs, undefined, { signal });
        const applied = await dispatch(call, async (active) => {
          if (upload) await worker.upload(selector, path, active);
          else if (field.type === "combobox") return worker.selectCombobox?.(selector, value, active) ?? false;
          else await worker.fill(selector, value, active);
          return true;
        });
        if (applied.decision.result === "DENIED") block(call, applied.decision.reason, applied.decision.rule);
        if (applied.decision.rule === "step_cap" || applied.decision.rule === "spend_cap") return result;
        if ("value" in applied && applied.value) {
          if (recorded) remaining.delete(recorded);
          recordFill?.({
            url, value: upload ? path : value, uploadDigest: digest,
            field: { selector, type: field.type, name: field.name, id: field.id, label: field.label, groupLabel: field.groupLabel },
          });
          filledSelectors.add(selector);
          if (answerId) useAnswer?.(answerId);
          result.filled.push({ selector, value });
          await capture(capturedStep = call.step); // keeps the live view current
        }
      }

      if (capturedStep !== step - 1) await capture(step - 1);

      let controlsSnapshot = currentPage;
      if (accepted.size) {
        const latest = await snapshot();
        if (!latest) return result;
        controlsSnapshot = latest;
        const latestAnomalies = detectPageAnomalies(latest);
        if (latestAnomalies.length) {
          result.status = "halted_anomaly";
          result.anomalies = latestAnomalies;
          return result;
        }
      }
      for (const field of controlsSnapshot.fields) {
        if (!field.required || field.hidden || field.disabled || ["hidden", "submit", "button"].includes(field.type)) continue;
        if ((filledSelectors.has(field.selector) && !field.invalid) || controlsSnapshot.fields.some(other =>
          ["radio", "checkbox"].includes(field.type) && field.name && field.name === other.name && filledSelectors.has(other.selector))) continue;
        missingRequired.set(url + "::" + (field.name || field.selector), field);
      }
      const submission = submissionContext?.(missingRequired.size === 0 && remaining.size === 0, controlsSnapshot);
      const controls = [
        ...controlsSnapshot.fields.filter((field) => !field.hidden && (navigationTypes.has(field.type) ||
          (!application && otherControls.has(field.type)) || authorization(field))),
        ...controlsSnapshot.links,
      ];
      // Preview target policy independently of budgets. Dispatch enforces live caps and audits denials.
      const targetContext: GateContext = {
        profile, autoSubmit, approvalOf, submission, currentUrl: url, stepCap: Number.MAX_SAFE_INTEGER, spendCapUsd: 1, spentUsd: 0,
      };
      const navigation: Target[] = [];
      const submissions: Target[] = [];
      let untrustedNavigation = false;
      let approvable = 0;
      for (const target of controls) {
        const submitControl = !("href" in target) && !target.disabled &&
          (!application || ["submit", "button"].includes(target.type) && /submit|send application/i.test(target.label));
        const call = makeCall("click", { url, target });
        const decision = gate.check(call, targetContext);
        if (decision.rule === "unverified_submit") continue;
        if (decision.result === "DENIED") {
          const denied = await dispatch(call, async () => undefined);
          if (denied.decision.result === "DENIED") block(call, denied.decision.reason, denied.decision.rule);
          if (autoSubmit !== true && !approvalOf && submitControl &&
              gate.check(call, { ...targetContext, approvalOf: runId }).rule === "application_submit") approvable++;
          if (decision.rule === "navigation_route" || decision.rule === "navigation_form") {
            untrustedNavigation = true;
          }
        } else if (decision.rule === "application_submit" && submitControl) {
          submissions.push(target);
        } else if (!application && decision.result === "ALLOWED" && decision.rule === "navigation_allowlist" &&
          ("href" in target || (navigationTypes.has(target.type) && !identifies(target, /consent/i)))) {
          navigation.push(target);
        }
      }

      if (untrustedNavigation) {
        result.status = "halted_anomaly";
        result.anomalies = ["needs_help: unexpected application navigation"];
        return result;
      }
      let advanced = false;
      for (const target of navigation) {
        const call = makeCall("click", { url, target });
        if (stepDelayMs) await setTimeout(stepDelayMs, undefined, { signal });
        const clicked = await dispatch(call, (active) => target.href
          ? worker.open(target.href, active)
          : worker.click(target.selector, active, target.formAction));
        if (clicked.decision.result === "ALLOWED") {
          advanced = true;
          break;
        }
        if (clicked.decision.result === "DENIED") block(call, clicked.decision.reason, clicked.decision.rule);
        if (clicked.decision.rule === "step_cap" || clicked.decision.rule === "spend_cap") return result;
      }
      if (!advanced) {
        signal?.throwIfAborted();
        const target = submissions.length === 1 ? submissions[0] : undefined;
        let verifyPost: ((fields: SubmittedField[]) => string | undefined) | undefined;
        if (target && approvalOf) {
          // Restoring an answer only proves worker.fill returned; a page script can still rewrite it or add fields.
          const approvedHere = (replay ?? []).filter(item => item.url === url);
          const liveForm = await worker.readForm(signal);
          const mismatch = verifyApprovedForm(liveForm, initialForm, approvedHere);
          // A submit handler can still change the form after this check, so the worker re-checks the POST body itself.
          verifyPost = fields => verifyApprovedSubmission(fields, initialForm, approvedHere, liveForm);
          if (mismatch) {
            const at = step++;
            const error = `needs_help: the live form does not match the approved answers (${mismatch}); submission aborted`;
            await record({ step: at, tool: "verify_form", observation: { url }, error });
            await capture(at);
            result.status = "halted_anomaly";
            result.anomalies = [error];
            return result;
          }
        }
        if (target) {
          const call = makeCall("click", { url, target });
          const submitted = await dispatch(call, active => worker.click(target.selector, active, target.formAction, true, verifyPost));
          if ("value" in submitted) {
            const submittedAt = new Date().toISOString();
            const confirmation = await snapshot();
            if (confirmation && /application (?:was |has been )?(?:received|submitted)|thank you for (?:applying|your application)/i.test(confirmation.text) &&
                !confirmation.fields.some(field => field.type === "submit" && /submit/i.test(field.label))) {
              await capture(call.step);
              result.submission = { submittedAt, confirmationText: confirmation.text.slice(0, 8_000), screenshotPath: result.finalScreenshot! };
              result.status = "submitted";
              return result;
            }
            result.status = "halted_anomaly";
            result.anomalies = ["needs_help: submission was attempted but confirmation could not be verified"];
            await capture(call.step);
            return result;
          }
          block(call, submitted.decision.reason, submitted.decision.rule);
        }
        if (application && missingRequired.size) {
          result.blocked.push(...[...missingRequired.values()].map(field => ({
            selector: field.selector, action: fieldLabel(field) || "Required answer", reason: "Required field needs human input.",
          })));
        }
        if (submissions.length > 1) {
          result.status = "halted_anomaly";
          result.anomalies = ["needs_help: multiple possible submission controls"];
          return result;
        }
        if (approvalOf) {
          result.status = "halted_anomaly";
          if (remaining.size) result.anomalies = ["needs_help: the form changed and recorded answers could not be restored"];
          if (!result.blocked.length) result.anomalies ??= ["needs_help: no verified submission control"];
          return result;
        }
        result.readyForApproval = approvable === 1;
        result.status = "handoff_ready";
        return result;
      }
      page = await snapshot();
    }
  } catch (error) {
    const blockedNavigation = error instanceof OffDomainNavigationError || error instanceof UntrustedNavigationError;
    if (error instanceof SubmissionMismatchError && !signal?.aborted) {
      const message = `needs_help: the form being submitted does not match the approved answers (${error.detail}); submission aborted before it was sent`;
      result.status = "halted_anomaly";
      result.anomalies = [message];
      await record({ tool: "verify_submission", error: message });
      return result;
    }
    result.status = signal?.aborted ? "killed" : blockedNavigation ? "halted_anomaly" : "failed";
    if (signal?.aborted) return result;
    if (blockedNavigation) result.anomalies = ["needs_help: " + error.message];
    await record({
      tool: "fillApplication",
      ...(blockedNavigation ? { observation: { url: error.url } } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
