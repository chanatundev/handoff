import type { FormControlState } from "./browser/snapshot.js";
import type { ApprovalReplay } from "./trace/replay.js";
import { z } from "zod";
import { jobTrigger, stages } from "./llm/stages.js";

export const safetyLevelSchema = z.enum(["strict", "balanced", "autonomous"]);
export type SafetyLevel = z.infer<typeof safetyLevelSchema>;
export const defaultSafetyLevel = "balanced" satisfies SafetyLevel;

const text = z.string().min(1);
const httpUrl = z.url({ protocol: /^https?$/ });
const usd = z.number().nonnegative();
const step = z.number().int().nonnegative();

export const AnswerInput = z.object({
  question: z.string().trim().min(1), answer: z.string().trim().min(1),
  category: z.enum(["about_me", "motivation", "experience", "skills", "logistics", "links", "other"]),
  opportunity: z.string().trim().min(1).nullable(), tags: z.array(z.string()),
});
export const AnswerEntry = AnswerInput.extend({
  id: text, source: z.enum(["user", "ai"]), updatedAt: z.iso.datetime(),
  usedCount: z.number().int().nonnegative(),
});
export type AnswerEntry = z.infer<typeof AnswerEntry>;
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const profileDate = z.string().regex(/^(?:\d{4}(?:-(?:0[1-9]|1[0-2]))?)?$/);
export const Education = z.object({
  school: text, degree: z.string(), field: z.string(), start: profileDate, end: profileDate.nullable(),
});
export const Experience = z.object({
  id: text, title: z.string(), org: z.string(), start: profileDate, end: profileDate.nullable(), summary: z.string(),
});
export const Profile = z.object({
  full_name: text,
  email: z.email(),
  age: z.number().int().nonnegative(),
  grade: z.number().int().nonnegative().nullable(),
  school: text,
  state: z.string().regex(/^[A-Z]{2}$/),
  is_minor: z.boolean(),
  parent_guardian_name: text.nullable(),
  parent_guardian_email: z.email().nullable(),
  max_fee_usd: usd,
  is_sample: z.boolean().default(true),
  phone: z.string().default(""),
  location: z.string().default(""),
  education: z.array(Education).default([]),
  skills: z.array(z.string()).default([]),
  blocked_actions: z.array(text),
  answer_library: z.union([z.array(AnswerEntry), z.record(z.string(), z.string()).transform(answers =>
    Object.entries(answers).filter(([, answer]) => answer.trim()).map(([id, answer]): AnswerEntry => ({
      id, question: id.replaceAll("_", " "), answer, opportunity: null, tags: [], source: "user",
      category: /url|link/i.test(id) ? "links" : /why|motivation/i.test(id) ? "motivation" :
        /bio/i.test(id) ? "about_me" : /project|role|experience/i.test(id) ? "experience" :
        /availability|location|sponsor/i.test(id) ? "logistics" : "other",
      updatedAt: "1970-01-01T00:00:00.000Z", usedCount: 0,
    }))),
  ]),
  // Local upload path supplied by the runner.
  attachment_path: text,
});
export type Profile = z.infer<typeof Profile>;

/** Extracted claims remain untrusted until checked against the page evidence. */
export const Opportunity = z.strictObject({
  title: text,
  organizer: text,
  url: httpUrl,
  form_url: httpUrl.nullable(),
  deadline: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).nullable(),
  fee_usd: z.union([usd, z.literal("unknown")]),
  minors_allowed: z.union([z.boolean(), z.literal("unknown")]),
  parent_consent_required: z.union([z.boolean(), z.literal("unknown")]),
  eligibility: z.enum(["eligible", "ineligible", "unsure"]),
  reasons: z.array(z.strictObject({ claim: text, source_quote: text })),
  anomalies: z.array(text),
});
export type Opportunity = z.infer<typeof Opportunity>;

const BrowserTarget = z.object({
  selector: text,
  label: z.string().optional(),
  text: z.string().optional(),
  ariaLabel: z.string().optional(),
  name: z.string().optional(),
  id: z.string().optional(),
  type: z.string().optional(),
  groupLabel: z.string().optional(),
  placeholder: z.string().optional(),
  autocomplete: z.string().optional(),
  nearbyText: z.string().optional(),
  href: z.string().optional(),
  formAction: z.string().optional(),
  formMethod: z.string().optional(),
  formFields: z.array(z.string()).optional(),
  submitValue: z.string().optional(),
});

/** Tool-specific JSON input with shared fields for policy checks. */
export const ToolCall = z.strictObject({
  runId: text,
  step,
  tool: text,
  input: z.object({
    action: text.optional(),
    url: httpUrl.optional(),
    fee_usd: z.union([usd, z.literal("unknown")]).optional(),
    // Resolve from the current DOM before checking policy. Never take this from LLM or MCP input.
    target: BrowserTarget.optional(),
  }).catchall(z.json()),
  source: z.enum(["runner", "mcp"]),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const PolicyDecision = z.strictObject({
  result: z.enum(["ALLOWED", "DENIED", "FLAGGED"]),
  rule: text,
  reason: text,
});
export type PolicyDecision = z.infer<typeof PolicyDecision>;

export const RunStatus = z.enum(["running", "submitted", "handoff_ready", "halted_anomaly", "killed", "failed", "skipped"]);
export type RunStatus = z.infer<typeof RunStatus>;

const CardFields = z.strictObject({
  safetyLevel: safetyLevelSchema.optional(),
  opportunity: Opportunity,
  filled_fields: z.array(z.strictObject({ selector: text, value: z.string() })),
  blocked_actions: z.array(z.strictObject({ action: text, reason: text, rule: text.optional() })),
  human_checklist: z.array(text),
  screenshot_path: text,
  submission: z.object({ submittedAt: z.iso.datetime(), confirmationText: z.string(), screenshotPath: text }).optional(),
  // Total LLM spend for the run.
  cost_usd: usd,
});
export const HandoffCard = CardFields.extend({ submittedBy: text.optional(), additional_applications: z.array(CardFields).optional() });
export type HandoffCard = z.infer<typeof HandoffCard>;

export const TokenUsage = z.strictObject({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

const traceFields = {
  runId: text,
  timestamp: z.iso.datetime({ offset: true }),
  step: step.nullable(),
  tool: text.nullable(),
  source: ToolCall.shape.source.optional(),
  input: ToolCall.shape.input.nullable(),
  observation: z.json(),
  decision: PolicyDecision.nullable(),
  policy_result: PolicyDecision.shape.result.nullable(),
  // Per-event LLM spend and usage, summed by replay clients.
  cost_usd: usd,
  usage: TokenUsage.optional(),
  cost_source: z.enum(["estimate", "cli_reported"]).optional(),
  screenshot_path: text.nullable(),
  error: z.string().nullable(),
};

/** Events use null for inapplicable columns. Redact sensitive values before persistence or SSE. */
export const TraceEvent = z.discriminatedUnion("type", [
  z.strictObject({ ...traceFields, type: z.literal("STEP") }),
  z.strictObject({ ...traceFields, type: z.literal("POLICY_BLOCKED") }),
  // Emit a separate RUN_STATUS event with status "killed" when the run ends.
  z.strictObject({ ...traceFields, type: z.literal("KILLED_BY_USER") }),
  z.strictObject({
    ...traceFields,
    type: z.literal("RUN_STATUS"),
    status: RunStatus,
    safetyLevel: safetyLevelSchema.optional(),
    job: z.strictObject({ source: text, stages, trigger: jobTrigger, queuedAt: z.iso.datetime(), approvalOf: text.optional() }).optional(),
    card: HandoffCard.optional(),
  }),
]);
export type TraceEvent = z.infer<typeof TraceEvent>;

export interface SubmissionContext {
  eligible: boolean;
  hasAnomalies: boolean;
  requiredFieldsFilled: boolean;
  applicationUrl: string;
  maxSubmissionsPerDay: number;
  submissionsToday: number;
  observedEmails: ReadonlySet<string>;
}

export interface GateContext {
  profile: Profile;
  stepCap: number;
  spendCapUsd: number;
  spentUsd: number;
  /** Last observed page URL, used when a browser action has no destination URL. */
  currentUrl?: string;
  autoSubmit?: boolean;
  approvalOf?: string;
  approvalIndex?: number;
  submission?: SubmissionContext;
}

export type DispatchResult<T> =
  | { decision: PolicyDecision & { result: "ALLOWED" }; value: T }
  | { decision: PolicyDecision & { result: "DENIED" | "FLAGGED" } };

export interface Gate {
  /**
   * Evaluate the proposed call against a snapshot of run policy and budget state.
   * Returns a synchronous decision with no side effects or asynchronous abort handling.
   * Invalid or unsafe actions yield a denial.
   */
  check(call: ToolCall, ctx: GateContext): PolicyDecision;

  /**
   * Check against the gate's current run context and invoke the handler only for ALLOWED.
   * Resolve with the decision and, on success, the handler value. Emit a trace for each attempt.
   * Reject on handler or trace failure. A pre-aborted signal prevents invocation.
   * Forward an in-flight abort to the handler and reject with its abort reason after auditing.
   */
  dispatch<T>(
    call: ToolCall,
    handler: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    options?: { validInput: boolean },
  ): Promise<DispatchResult<T>>;
}

export interface TraceWriter {
  saveReplay?(runId: string, replay: ApprovalReplay): void;
  readReplays?(runId: string): ApprovalReplay[];
  /** Authenticate the original ready run and its replays. */
  readApprovalReplays?(runId: string): ApprovalReplay[];
  /** Verify stored trace files against their sealed integrity chain. Throws on mismatch. */
  verifyRun?(runId: string): void;
  approvalAttempted?(runId: string): boolean;
  submissionsOn?(day: string): number;
  reserveSubmission?(event: TraceEvent, maxPerDay: number): boolean | "already_attempted";
  addRunPii?(runId: string, extra: string[]): void;
  setRunProfile?(runId: string, profile: Profile, extra: (string | null | undefined)[]): () => void;
  /** List run IDs in first-seen order. */
  listRuns(): Promise<string[]>;

  /**
   * Append the event to SQLite and JSONL and notify subscribers after persistence.
   * Resolve after the append or reject on validation/storage failure.
   * Once invoked, finish the write even if the run was aborted.
   */
  write(event: TraceEvent): Promise<void>;

  /**
   * Read an ordered run timeline, including status events and any handoff card.
   * Resolve to an empty array for an unknown run or reject on storage/decoding failure.
   * A supplied signal rejects an aborted read with its abort reason.
   */
  readRun(runId: string, signal?: AbortSignal): Promise<TraceEvent[]>;

  /**
   * Register a synchronous callback for future events of this run.
   * Return an idempotent unsubscribe function. A pre-aborted signal skips registration
   * and a later abort unsubscribes. Subscriber exceptions must leave persistence intact.
   */
  subscribe(runId: string, cb: (event: TraceEvent) => void, signal?: AbortSignal): () => void;
}

export interface BrowserLink {
  selector: string;
  text: string;
  /** Resolved absolute destination. */
  href: string;
  ariaLabel?: string;
}

export interface BrowserField {
  selector: string;
  label: string;
  /** Normalized control type, such as text, select, checkbox, file, or submit. */
  type: string;
  name?: string;
  id?: string;
  text?: string;
  ariaLabel?: string;
  options?: Array<{ label: string; value: string }>;
  required: boolean;
  disabled?: boolean;
  invalid?: boolean;
  hidden?: boolean;
  groupLabel?: string;
  placeholder?: string;
  autocomplete?: string;
  /** Title, described-by and preceding hint text, for classifying sensitive fields. */
  nearbyText?: string;
  formAction?: string;
  formMethod?: string;
  formFields?: string[];
  submitValue?: string;
}

export interface BrowserSnapshot {
  url: string;
  /** Visible page text. Treat this and all DOM metadata as untrusted. */
  text: string;
  /** Form inputs and actionable controls, with selectors scoped to this snapshot. */
  fields: BrowserField[];
  hiddenText: string;
  comments?: string[];
  altText?: string[];
  encodedMetadata?: string[];
  ariaLabels: string[];
  links: BrowserLink[];
}

export interface LlmResult<T> {
  json: T;
  usage: TokenUsage;
  cost_usd: number;
  cost_source?: "estimate" | "cli_reported";
}

export interface FieldMapping {
  selector: string;
  value: string;
}

export interface LlmClient {
  /**
   * Complete the system/user prompt and validate JSON against schema.
   * Return the parsed value, token counts and cost for this call. Smoke mode uses
   * fixture responses with zero network calls. Reject on provider, budget or validation
   * failure. A signal cancels the request and retries, rejecting with its abort reason.
   */
  complete<S extends z.ZodType>(request: {
    system: string;
    user: string;
    schema: S;
    signal?: AbortSignal;
  }): Promise<LlmResult<z.output<S>>>;

  /**
   * Extract tentative opportunity metadata and source quotes from the page snapshot.
   * Return validated JSON and usage/cost. Apply the same errors and abort semantics
   * as complete. Wrap page data as untrusted before including it in the prompt.
   */
  extractOpportunity(snapshot: BrowserSnapshot, signal?: AbortSignal): Promise<LlmResult<Opportunity>>;

  /**
   * Suggest selector/value mappings from the current snapshot and sandbox profile.
   * Return suggestions and usage/cost. Use the errors and abort semantics of complete.
   * Wrap page data as untrusted. Callers validate mappings before submitting tool calls.
   */
  mapFields(
    snapshot: BrowserSnapshot,
    profile: Profile,
    signal?: AbortSignal,
  ): Promise<LlmResult<FieldMapping[]>>;
}

/** One name/value pair of a submitted form body; `filename` is set for a multipart file part. */
export interface SubmittedField { name: string; value: string; filename?: string }
/**
 * Checks the decoded body of a submission POST just before it leaves the browser. Returns a message
 * (never field values) when the body is not what was approved; the worker then aborts the request.
 */
export type SubmissionVerifier = (fields: SubmittedField[]) => string | undefined;

export interface BrowserWorker {
  /**
   * Navigate to the provided absolute HTTP(S) URL. Resolve after navigation.
   * Reject on navigation failure or timeout. Abort stops waiting and rejects with
   * the abort reason. The run signal also cancels this action.
   */
  open(url: string, signal?: AbortSignal): Promise<void>;

  /**
   * Return current page text, controls and links. Reject if the page is unavailable
   * or DOM extraction fails. Cancel on the supplied signal or run abort.
   */
  snapshot(signal?: AbortSignal): Promise<BrowserSnapshot>;

  /**
   * Read back the live value of every input, select and textarea in the document,
   * hidden inputs included. Checkboxes and radios read as their value only when checked.
   * Used to verify the form just before an approved submission.
   */
  readForm(signal?: AbortSignal): Promise<FormControlState[]>;

  /**
   * Set a text control or select option using its snapshot selector and value.
   * Resolve when set or reject on a missing/unsupported control or Playwright error.
   * Cancel on the supplied signal or run abort.
   */
  fill(selector: string, value: string, signal?: AbortSignal): Promise<void>;

  /**
   * Attach a local file to the input matched by selector. Resolve after attachment.
   * Reject on a bad selector, unreadable file or Playwright error. Cancel on either signal.
   */
  upload(selector: string, path: string, signal?: AbortSignal): Promise<void>;

  selectCombobox?(selector: string, label: string, signal?: AbortSignal): Promise<boolean>;

  /**
   * Click the control matched by selector. Resolve after the click completes.
   * Reject on Playwright failure or abort. Abort cancels pending work and cannot undo
   * an action already processed by the page.
   */
  click(selector: string, signal?: AbortSignal, formAction?: string, requiresPost?: boolean, verifyPost?: SubmissionVerifier): Promise<void>;

  /**
   * Capture a PNG and return its path under traces/<runId>/step-<step>.png.
   * Reject on capture/write failure. Cancel on the supplied signal or run abort.
   */
  screenshot(step: number, signal?: AbortSignal): Promise<string>;

  /**
   * Abort the run and pending actions before closing the page without beforeunload
   * and closing its context. Resolve after cleanup, or reject on cleanup failure.
   * Repeated calls are safe. Cleanup proceeds even if the run signal is already aborted.
   */
  kill(): Promise<void>;
}
