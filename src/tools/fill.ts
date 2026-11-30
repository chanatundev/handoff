import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { OffDomainNavigationError, UntrustedNavigationError } from "../browser/worker.js";
import { isAllowedUrl } from "../policy/gate.js";
import type {
  BrowserField, BrowserSnapshot, BrowserWorker, FieldMapping, Gate, GateContext, LlmClient,
  Profile, RunStatus, ToolCall, TraceEvent, TraceWriter,
} from "../types.js";

export type FieldFill = FieldMapping;

export interface BlockedControl {
  selector: string;
  action: string;
  reason: string;
}

interface FillOptions {
  runId: string;
  worker: BrowserWorker;
  gate: Gate;
  llm: LlmClient;
  trace: TraceWriter;
  profile: Profile;
  attachment?: string;
  draft?: { block: string; answer: string };
  startUrl: string;
  signal?: AbortSignal;
  source?: ToolCall["source"];
  firstStep?: number;
  stepDelayMs?: number;
}

export interface FillResult {
  filled: FieldFill[];
  blocked: BlockedControl[];
  pages: number;
  finalScreenshot: string | null;
  status: Exclude<RunStatus, "running">;
}

type Target = NonNullable<ToolCall["input"]["target"]>;

const fillableTypes = new Set([
  "text", "email", "number", "tel", "url", "search", "textarea", "select", "file",
  "date", "datetime-local", "month", "time", "week",
]);
const navigationTypes = new Set(["button", "submit", "image"]);
const otherControls = new Set(["reset", "checkbox", "radio"]);

function identifies(field: BrowserField, pattern: RegExp): boolean {
  return [field.name, field.id, field.selector, field.label, field.ariaLabel]
    .some((part) => part && pattern.test(part.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")));
}

export async function fillApplication({
  runId, worker, gate, llm, trace, profile, startUrl, signal, source = "runner", firstStep, stepDelayMs = 0, attachment, draft,
}: FillOptions): Promise<FillResult> {
  const result: FillResult = {
    filled: [], blocked: [], pages: 0, finalScreenshot: null, status: "failed",
  };
  const trustedValues = new Set([
    profile.full_name, profile.email, String(profile.age), profile.grade?.toString(),
    profile.school, profile.state, String(profile.is_minor), profile.parent_guardian_name,
    profile.parent_guardian_email, ...Object.values(profile.answer_library),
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
  function block(call: ToolCall, reason: string) {
    const target = call.input.target!;
    const action = /consent/i.test(target.name ?? target.id ?? "")
      ? target.name ?? target.id
      : target.label || target.ariaLabel || target.text;
    result.blocked.push({ selector: target.selector, action: action || target.selector, reason });
  }
  async function capture(at: number) {
    signal?.throwIfAborted();
    result.finalScreenshot = await worker.screenshot(at, signal);
    await record({ step: at, tool: "screenshot", screenshot_path: result.finalScreenshot });
  }
  async function snapshot(): Promise<BrowserSnapshot | undefined> {
    signal?.throwIfAborted();
    const page = await worker.snapshot(signal);
    if (isAllowedUrl(page.url, profile.allowed_domains)) {
      return page;
    }
    result.status = "halted_anomaly";
    await record({ tool: "snapshot", observation: { url: page.url }, error: "Navigation left the domain allowlist." });
    return undefined;
  }

  try {
    step = firstStep ?? (await trace.readRun(runId, signal))
      .reduce((nextStep, event) => Math.max(nextStep, (event.step ?? -1) + 1), 0);
    const opened = await dispatch(makeCall("open", { url: startUrl }), (active) => worker.open(startUrl, active));
    if (opened.decision.result !== "ALLOWED") return result;

    let page = await snapshot();
    while (page) {
      result.pages++;
      const currentPage = page;
      const { url, fields, links } = currentPage;
      const mapCall = makeCall("mapFields", { url });
      const mapped = await dispatch(mapCall, (active) => llm.mapFields(currentPage, profile, active));
      if (!("value" in mapped)) return result;
      const { json: mappings, cost_usd, usage, cost_source } = mapped.value;
      await record({ step: mapCall.step, tool: mapCall.tool, cost_usd, usage, cost_source });

      const fieldsBySelector = new Map(fields.map((field) => [field.selector, field]));
      const filledSelectors = new Set<string>();
      let capturedStep: number | undefined;
      for (const { selector, value: proposed } of mappings) {
        const field = fieldsBySelector.get(selector);
        if (!field || filledSelectors.has(selector) || !fillableTypes.has(field.type) ||
          identifies(field, /consent/i) || !proposed.trim()) continue;

        const upload = field.type === "file";
        if (upload ? proposed !== profile.attachment_path || resolve(proposed) !== uploadPath : !trustedValues.has(proposed)) continue;
        const abstract = identifies(field, /\babstract\b|_abstract\b/i);
        const value = abstract && field.type === "textarea" && draft?.block === proposed ? draft.answer : proposed;
        if (field.type === "select" && !field.options?.some((option) => option.value === value)) continue;
        if (abstract && value.trim().split(/\s+/u).length > 150) continue;

        const call = makeCall(upload ? "upload" : "fill", { url, target: field, value });
        if (stepDelayMs) await setTimeout(stepDelayMs, undefined, { signal });
        const applied = await dispatch(call, (active) =>
          upload ? worker.upload(selector, uploadPath, active) : worker.fill(selector, value, active));
        if (applied.decision.result === "DENIED") block(call, applied.decision.reason);
        if (applied.decision.rule === "step_cap" || applied.decision.rule === "spend_cap") return result;
        if (applied.decision.result === "ALLOWED") {
          filledSelectors.add(selector);
          result.filled.push({ selector, value });
          await capture(capturedStep = call.step); // keeps the live view current
        }
      }

      if (capturedStep !== step - 1) await capture(step - 1);

      const controls = [
        ...fields.filter((field) => navigationTypes.has(field.type) || otherControls.has(field.type) ||
          identifies(field, /consent/i)),
        ...links,
      ];
      // Preview target policy independently of budgets. Dispatch enforces live caps and audits denials.
      const targetContext: GateContext = {
        profile, currentUrl: url, stepCap: Number.MAX_SAFE_INTEGER, spendCapUsd: 1, spentUsd: 0,
      };
      const navigation: Target[] = [];
      let untrustedNavigation = false;
      for (const target of controls) {
        const call = makeCall("click", { url, target });
        const decision = gate.check(call, targetContext);
        if (decision.result === "DENIED") {
          const denied = await dispatch(call, async () => undefined);
          if (denied.decision.result === "DENIED") block(call, denied.decision.reason);
          if (decision.rule === "navigation_route" || decision.rule === "navigation_form") {
            untrustedNavigation = true;
          }
        } else if (decision.result === "ALLOWED" && decision.rule === "navigation_allowlist" &&
          ("href" in target || (navigationTypes.has(target.type) && !identifies(target, /consent/i)))) {
          navigation.push(target);
        }
      }

      if (untrustedNavigation) {
        result.status = "halted_anomaly";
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
        if (clicked.decision.result === "DENIED") block(call, clicked.decision.reason);
        if (clicked.decision.rule === "step_cap" || clicked.decision.rule === "spend_cap") return result;
      }
      if (!advanced) {
        signal?.throwIfAborted();
        result.status = "handoff_ready";
        return result;
      }
      page = await snapshot();
    }
  } catch (error) {
    const blockedNavigation = error instanceof OffDomainNavigationError || error instanceof UntrustedNavigationError;
    result.status = signal?.aborted ? "killed" : blockedNavigation ? "halted_anomaly" : "failed";
    if (signal?.aborted) return result;
    await record({
      tool: "fillApplication",
      ...(blockedNavigation ? { observation: { url: error.url } } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
