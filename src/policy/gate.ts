import { LlmError } from "../llm/errors.js";
import { addAbortListener } from "node:events";
import { ToolCall } from "../types.js";
import type { Gate, GateContext, PolicyDecision, TraceEvent, TraceWriter } from "../types.js";

const forbiddenActions = new Set(["submit", "pay", "sign", "send_email", "overwrite"]);
const targetActions = new Set(["click", "fill", "check", "uncheck", "select", "upload"]);
const forbiddenTarget = /(submit|pay|checkout|purchase|sign|confirm registration|send)/i;
const navigationLabels = new Set(["next", "continue", "next step", "save and continue"]);

export interface BrowserRoutes {
  requests: ReadonlySet<string>;
  forms: ReadonlyMap<string, { page: string; fields: ReadonlySet<string> }>;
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

export function isAllowedUrl(value: string, allowedDomains: string[]): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password &&
      allowedDomains.some((domain) => domain.toLowerCase() === url.host);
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
    if (forbiddenActions.has(name) || ctx.profile.blocked_actions.some((blocked) => normalize(blocked) === name)) {
      return deny("blocked_action", "This action is reserved for a human.");
    }
  }
  if (!validInput) return invalidCall();

  if (!target && (targetActions.has(actionName) || targetActions.has(toolName))) {
    return deny("missing_target", "Browser mutations require a target resolved from the current DOM.");
  }

  const currentUrl = !url || target ? ctx.currentUrl : undefined;
  for (const candidate of [url, target?.href, target?.formAction, currentUrl]) {
    if (candidate !== undefined && !isAllowedUrl(candidate, ctx.profile.allowed_domains)) {
      return deny("allowed_domains", "URL must use HTTP(S) and an allowlisted host and port.");
    }
  }

  let allowedNavigation = false;
  if (target) {
    const labels = [target.label, target.ariaLabel, target.text].map(normalize);
    const attributes = [...labels, normalize(target.name), normalize(target.id)];
    const type = normalize(target.type);
    const consentMetadata = [...attributes, normalize(target.selector)].join(" ");
    if (/consent/.test(consentMetadata)) {
      return deny("consent", "Parent or guardian consent must be given by a human.");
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
        // The URL allowlist above already validated the scheme, host and syntax.
        const { pathname, search, hash } = new URL(destination);
        const route = pathname + search + hash;
        try {
          return [normalize(decodeURIComponent(route))];
        } catch {
          return [normalize(route)];
        }
      }),
    ];
    if (metadata.some((value) => forbiddenTarget.test(value)) || (submits && !allowedNavigation)) {
      return deny("blocked_target", "The target is associated with an irreversible action.");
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
  getContext: () => GateContext, trace: Pick<TraceWriter, "write">,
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
        const decision = parsed.success
          ? evaluate(parsed.data, getContext(), options?.validInput, getRoutes?.())
          : invalidCall();
        event.decision = decision;
        event.policy_result = decision.result;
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
