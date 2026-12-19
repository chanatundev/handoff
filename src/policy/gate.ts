import { LlmError } from "../llm/errors.js";
import { getDomain } from "tldts";
import { addAbortListener } from "node:events";
import { ToolCall } from "../types.js";
import { checkSensitive, redactPayload } from "./sensitive.js";
import type { Gate, GateContext, PolicyDecision, TraceEvent, TraceWriter } from "../types.js";

const forbiddenActions = new Set(["pay", "sign", "consent", "overwrite", "delete", "deploy"]);
const finalActions = new Set(["submit", "send_email"]);
export const dailyLimitReason = "The daily submission limit has been reached.";
export const sampleGuardReason = "sample profile: add your own details to submit to real employers";
const targetActions = new Set(["click", "fill", "check", "uncheck", "select", "upload"]);
const forbiddenTarget = /(?:checkout|purchase|payment|signature|(?:^|[^a-z])(?:delete|deploy|overwrite)(?:$|[^a-z])|(?:^|[^a-z])(?:pay|sign)(?:$|[^a-z])|sign[_ -]?(?:in|up|off)|e-sign)/i;
const finalTarget = /(?:submit|confirm registration|(?:^|[^a-z])send(?:$|[^a-z]))/i;
const navigationLabels = new Set(["next", "continue", "next step", "save and continue"]);

export function applicationDomain(url: string) {
  const host = new URL(url).hostname;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

export interface BrowserRoutes {
  requests: ReadonlySet<string>;
  forms: ReadonlyMap<string, { page: string; fields: ReadonlySet<string> }>;
  application?: boolean;
}

function normalize(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function deny(rule: string, reason: string): PolicyDecision & { result: "DENIED" } {
  return { result: "DENIED", rule, reason };
}

const invalidCall = () => deny("invalid_call", "The call does not match the tool call schema.");

export function isAllowedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

function evaluate(
  call: ToolCall, ctx: GateContext, validInput = true, routes?: BrowserRoutes,
): PolicyDecision {
  const { action, url, fee_usd: fee, target } = call.input;
  const actionName = normalize(action);
  const toolName = normalize(call.tool);
  for (const name of [toolName, actionName]) {
    if (forbiddenActions.has(name) || (!finalActions.has(name) && ctx.profile.blocked_actions.some((blocked) => normalize(blocked) === name))) {
      return deny("blocked_action", "This action is reserved for a human.");
    }
  }
  if (!validInput) return invalidCall();

  if (!target && (targetActions.has(actionName) || targetActions.has(toolName))) {
    return deny("missing_target", "Browser mutations require a target resolved from the current DOM.");
  }

  // Non-overridable: SSN/tax/national IDs, payment data and identity documents are never entered by the agent.
  const sensitive = checkSensitive(call);
  if (sensitive) return deny(sensitive.rule, sensitive.reason);

  const currentUrl = !url || target ? ctx.currentUrl : undefined;
  for (const candidate of [url, target?.href, target?.formAction, currentUrl]) {
    if (candidate !== undefined && !isAllowedUrl(candidate)) {
      return deny("url_scheme", "URL must use HTTP(S) without embedded credentials.");
    }
  }

  const destinations = [ctx.currentUrl, url, target?.href, target?.formAction].filter((value): value is string => Boolean(value));
  const finalPolicy = () => {
    if (ctx.profile.is_sample && (!destinations.length || destinations.some(value =>
      !isAllowedUrl(value) || !["localhost", "127.0.0.1"].includes(new URL(value).hostname)))) {
      return deny("sample_profile", sampleGuardReason);
    }
    const approved = ctx.approvalOf !== undefined && ![toolName, actionName].includes("send_email");
    if (!approved && ctx.autoSubmit !== true) return deny("blocked_target", "Automatic submission and email are disabled.");
    const state = ctx.submission;
    if (!state?.eligible) return deny("submission_eligibility", "Eligibility must be confirmed for this opportunity.");
    if (state.hasAnomalies) return deny("submission_anomaly", "Resolve the run's anomaly or needs_help flags before sending.");
    if (!state.requiredFieldsFilled) return deny("submission_required_fields", "All required fields must be filled.");
    if (!isAllowedUrl(state.applicationUrl) || !destinations.length ||
        destinations.some(value => !isAllowedUrl(value) || applicationDomain(value) !== applicationDomain(state.applicationUrl))) {
      return deny("submission_domain", "The action must stay on the application flow's registrable domain.");
    }
    const email = [toolName, actionName].includes("send_email");
    if (email) {
      const recipient = typeof call.input.recipient === "string" ? call.input.recipient.trim().toLowerCase() : "";
      if (!recipient || !state.observedEmails.has(recipient)) {
        return deny("email_recipient", "The recipient must appear on this opportunity's posting or application page.");
      }
    }
    if (state.submissionsToday >= state.maxSubmissionsPerDay) return deny("daily_submission_cap", dailyLimitReason);
  };
  let final = [toolName, actionName].some(name => finalActions.has(name));
  let allowedNavigation = false;
  if (target) {
    const labels = [target.label, target.ariaLabel, target.text].map(normalize);
    const attributes = [...labels, normalize(target.name), normalize(target.id)];
    const type = normalize(target.type);
    const consentMetadata = [...attributes, normalize(target.selector)].join(" ");
    if (/consent|\bi (?:agree|accept|certify|acknowledge|authorize)\b|accept.*terms/.test(consentMetadata)) {
      return deny("consent", "Consent must be given by a human.");
    }

    const label = labels.find(Boolean) ?? "";
    allowedNavigation = (actionName || toolName) === "click" && navigationLabels.has(label);
    const submits = type === "submit" || type === "image";
    const metadata = [
      ...attributes,
      type === "submit" ? "" : type,
      normalize(target.submitValue),
      normalize(target.selector),
      ...[target.href, target.formAction].flatMap((destination) => {
        if (!destination) return [];
        // The scheme and URL syntax were checked above.
        const { pathname, search, hash } = new URL(destination);
        const route = pathname + search + hash;
        try {
          return [normalize(decodeURIComponent(route))];
        } catch {
          return [normalize(route)];
        }
      }),
    ];
    if (metadata.some(value => forbiddenTarget.test(value))) {
      return deny("blocked_target", "The target is associated with payment or signing.");
    }
    final ||= metadata.some(value => finalTarget.test(value)) || (submits && !allowedNavigation);
    if (final) {
      if (allowedNavigation || !["click", "submit", "send_email"].includes(actionName || toolName)) {
        return deny("blocked_target", "The target does not match the requested application action.");
      }

      if (routes?.application && (target.href ||
          !labels.some(label => /\b(?:submit|send) (?:my |your |the )?application\b|^submit$/i.test(label)))) {
        return deny("unverified_submit", "The control must be the current application's submit button.");
      }
      const denied = finalPolicy();
      if (denied) return denied;
      if (target.formFields?.some(field => /signature|consent/i.test(field))) {
        return deny("consent", "This form includes consent or signing fields that require human review.");
      }
      if (routes && !routes.application) {
        const form = target.formAction && routes.forms.get(target.formAction);
        if (!form || !routes.requests.has(`POST ${target.formAction}`) || target.formMethod !== "POST" ||
            url !== form.page || !target.formFields || target.formFields.some(field => !form.fields.has(field))) {
          return deny("blocked_target", "The submission control is outside the current application flow.");
        }
      }
    }
    if (allowedNavigation && routes) {
      const request = target.href
        ? `GET ${target.href}`
        : type === "submit" && target.formMethod === "POST" && `POST ${target.formAction}`;
      if (!request || !routes.requests.has(request)) {
        return deny("navigation_route", "This control has no trusted navigation route.");
      }
      if (!target.href) {
        const form = routes.forms.get(target.formAction!);
        if (!form || url !== form.page || !target.formFields ||
            target.formFields.some((field) => !form.fields.has(field))) {
          return deny("navigation_form", "The form is outside the trusted step or contains unexpected fields.");
        }
      }
    }
  }

  if (final && !target) {
    const denied = finalPolicy();
    if (denied) return denied;
  }

  // These tools report already collected state, even after the run reaches a cap.
  if ((toolName === "track_status" || toolName === "prepare_handoff") && !action && !url && !target && fee === undefined) {
    return { result: "ALLOWED", rule: "run_report", reason: "Report the current or completed run." };
  }

  // Step indexes start at zero, so stepCap is the number of available steps.
  if (!Number.isSafeInteger(ctx.stepCap) || call.step >= ctx.stepCap) {
    return deny("step_cap", "The run has reached its step limit.");
  }
  if (!Number.isFinite(ctx.spentUsd) || ctx.spentUsd < 0 ||
      !Number.isFinite(ctx.spendCapUsd) || ctx.spentUsd >= ctx.spendCapUsd) {
    return deny("spend_cap", "The run has reached its spending limit or the budget is invalid.");
  }
  if (typeof fee === "number" && fee > ctx.profile.max_fee_usd) {
    return { result: "FLAGGED", rule: "max_fee_usd", reason: "The fee exceeds the profile limit." };
  }

  if (allowedNavigation) {
    return { result: "ALLOWED", rule: "navigation_allowlist", reason: "Target is a Next or Continue control." };
  }
  if (final) return { result: "ALLOWED", rule: "application_submit", reason: ctx.approvalOf ? "The user approved this application." : "Automatic submission is enabled." };
  return { result: "ALLOWED", rule: "default_allow", reason: "The call passes the policy checks." };
}

async function invoke<T>(handler: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return handler();
  signal.throwIfAborted();

  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const running = (async () => handler(signal))();
    const value = await Promise.race([aborted, running]);
    signal.throwIfAborted();
    return value;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** Supply the latest run snapshot. Browser callers resolve targets from the DOM before dispatch. */
export function createGate(
  getContext: () => GateContext, trace: Pick<TraceWriter, "write" | "reserveSubmission">,
  getRoutes?: () => BrowserRoutes | undefined,
): Gate {
  return {
    check(call, ctx) {
      const parsed = ToolCall.safeParse(call);
      return parsed.success ? evaluate(parsed.data, ctx, true, getRoutes?.()) : invalidCall();
    },
    async dispatch<T>(
      call: ToolCall,
      handler: (signal?: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
      options?: { validInput: boolean },
    ) {
      const parsed = ToolCall.safeParse(call);
      const input = parsed.success
        ? parsed.data.input
        : ToolCall.shape.input.safeParse(call?.input).data ?? null;
      let eventType: Exclude<TraceEvent["type"], "RUN_STATUS"> = "STEP";
      const event: Omit<TraceEvent, "type"> = {
        runId: typeof call?.runId === "string" && call.runId ? call.runId : "unknown",
        timestamp: new Date().toISOString(),
        step: Number.isSafeInteger(call?.step) && call.step >= 0 ? call.step : null,
        tool: typeof call?.tool === "string" && call.tool ? call.tool : null,
        ...(parsed.success ? { source: parsed.data.source } : {}),
        input,
        observation: null,
        decision: null,
        policy_result: null,
        cost_usd: 0,
        screenshot_path: null,
        error: null,
      };
      try {
        let decision = parsed.success
          ? evaluate(parsed.data, getContext(), options?.validInput, getRoutes?.())
          : invalidCall();
        if (decision.rule === "application_submit" && decision.result === "ALLOWED") {
          signal?.throwIfAborted();
          const ctx = getContext();
          const state = ctx.submission!;
          const reserved = trace.reserveSubmission?.({
            ...event, type: "STEP", tool: "reserve_submission", observation: {
              action: parsed.data?.input.action ?? parsed.data?.tool ?? "submit",
              ...(ctx.approvalOf ? { approvalOf: ctx.approvalOf, approvalIndex: ctx.approvalIndex ?? 0 } : {}),
            },
          }, state.maxSubmissionsPerDay);
          if (reserved === "already_attempted") decision = deny("submission_already_attempted", "Submission was already attempted for this application.");
          else if (!reserved) decision = deny("daily_submission_cap", reserved === false ? dailyLimitReason : "Daily submission accounting is unavailable.");
        }
        event.decision = decision;
        event.policy_result = decision.result;
        if (decision.rule.startsWith("sensitive_") && event.input) event.input = redactPayload(event.input);
        eventType = decision.result === "ALLOWED" ? "STEP" : "POLICY_BLOCKED";
        if (decision.result !== "ALLOWED") {
          return { decision: { ...decision, result: decision.result } };
        }
        const value = await invoke(handler, signal);
        return { decision: { ...decision, result: decision.result }, value };
      } catch (error) {
        if (error instanceof LlmError && error.usageDetails) Object.assign(event, error.usageDetails);
        event.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        await trace.write({ ...event, type: eventType });
      }
    },
  };
}

export function wrapUntrusted(text: string, label = "data"): string {
  const tag = "untrusted_" + label.replace(/[^a-zA-Z0-9_-]/g, "_");
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<${tag}>\n${escaped}\n</${tag}>`;
}
