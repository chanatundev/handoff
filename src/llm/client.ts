import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { config } from "../config.js";
import {
  Opportunity,
  Profile as ProfileSchema,
  type BrowserSnapshot,
  type FieldMapping,
  type LlmClient,
  type LlmResult,
  type Profile,
  type SafetyLevel,
  type TokenUsage,
} from "../types.js";
import { cliCommands, cliModels, completeWithCli, type CliBackend } from "./cli.js";
import { CostTracker } from "./cost.js";
import { calculateCostUsd } from "./pricing.js";
import {
  LlmError,
  isAbortError,
  normalizeProviderError,
} from "./errors.js";
import {
  FieldMappingsSchema,
  buildExtractOpportunityPrompt,
  buildMapFieldsPrompt,
} from "./prompts.js";
import {
  defaultSmokeFixturesDir,
  loadSmokeFixtures,
  resolveSmokeFixture,
  type SmokeFixture,
  type SmokePromptKind,
} from "./smoke.js";

const OUTPUT_TOOL_NAME = "emit_json";
const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_BASE_DELAY_MS = 500;

export interface AnthropicMessagesLike {
  create(
    params: Anthropic.MessageCreateParamsNonStreaming,
    options?: { signal?: AbortSignal },
  ): Promise<Anthropic.Message>;
}

export interface AnthropicClientLike {
  messages: AnthropicMessagesLike;
}

export interface LlmClientOptions {
  safetyLevel?: SafetyLevel;
  backend?: string;
  reasoningEffort?: string;
  cliTimeoutMs?: number;
  apiKey?: string;
  model?: string;
  spendCapUsd?: number;
  smoke?: boolean;
  smokeFixturesDir?: string;
  adaptSmokeProfile?: boolean;
  maxTokens?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  /** Optional injectable SDK client for testing without network calls. */
  anthropicClient?: AnthropicClientLike;
  /** Optional shared CostTracker instance for the run. */
  costTracker?: CostTracker;
}

function buildToolInputSchema(schema: z.ZodType): {
  inputSchema: Anthropic.Tool.InputSchema;
  wrapped: boolean;
} {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = raw;

  if (rest.type === "object") {
    return {
      inputSchema: rest as Anthropic.Tool.InputSchema,
      wrapped: false,
    };
  }

  return {
    inputSchema: {
      type: "object",
      properties: { result: rest },
      required: ["result"],
      additionalProperties: false,
    },
    wrapped: true,
  };
}

function extractRawJsonFromMessage(message: Anthropic.Message, wrapped: boolean): unknown {
  const toolBlock = message.content.find(
    (block): block is Anthropic.ToolUseBlock =>
      block.type === "tool_use" && block.name === OUTPUT_TOOL_NAME,
  );

  if (toolBlock) {
    const input = toolBlock.input;
    if (wrapped && typeof input === "object" && input !== null && "result" in input) {
      return (input as Record<string, unknown>).result;
    }
    return input;
  }

  const textBlock = message.content.find(
    (block): block is Anthropic.TextBlock => block.type === "text",
  );
  if (textBlock) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (wrapped && typeof parsed === "object" && parsed !== null && "result" in parsed) {
        return (parsed as Record<string, unknown>).result;
      }
      return parsed;
    } catch (err) {
      throw new LlmError("Anthropic response text was not valid JSON", {
        code: "INVALID_RESPONSE",
        cause: err,
      });
    }
  }

  throw new LlmError("Anthropic response contained neither tool_use nor text output", {
    code: "INVALID_RESPONSE",
  });
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class HandoffLlmClient implements LlmClient {
  readonly model: string;
  readonly smoke: boolean;
  readonly costTracker: CostTracker;

  private readonly apiKey?: string;
  private readonly maxTokens: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly smokeFixturesDir: string;
  private readonly providedClient?: AnthropicClientLike;

  private sdkClient?: AnthropicClientLike;
  private smokeFixtures?: SmokeFixture[];

  constructor(
    private readonly options: LlmClientOptions = {},
    private readonly cliBackend?: CliBackend,
  ) {
    this.apiKey = options.apiKey ?? config.anthropicApiKey;
    this.model = options.model ?? (process.env.HANDOFF_MODEL ||
      (cliBackend ? cliModels[cliBackend] : config.model));
    this.smoke = options.smoke ?? false;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.smokeFixturesDir = options.smokeFixturesDir ?? defaultSmokeFixturesDir();
    this.providedClient = options.anthropicClient;
    this.costTracker =
      options.costTracker ?? new CostTracker(options.spendCapUsd ?? config.spendCapUsd);
  }

  private getClient(): AnthropicClientLike {
    if (this.providedClient) {
      return this.providedClient;
    }
    if (this.sdkClient) {
      return this.sdkClient;
    }
    if (!this.apiKey) {
      throw new LlmError(
        "ANTHROPIC_API_KEY is not set. Provide it in the environment or pass --smoke.",
        { code: "MISSING_API_KEY", retryable: false },
      );
    }
    // Disable SDK-level retries so our retry loop, AbortSignal, and cost tracker stay in control.
    this.sdkClient = new Anthropic({ apiKey: this.apiKey, maxRetries: 0 });
    return this.sdkClient;
  }

  private getSmokeFixtures(): SmokeFixture[] {
    if (!this.smokeFixtures) {
      this.smokeFixtures = loadSmokeFixtures(this.smokeFixturesDir);
    }
    return this.smokeFixtures;
  }

  async complete<S extends z.ZodType>(request: {
    system: string;
    user: string;
    schema: S;
    signal?: AbortSignal;
  }): Promise<LlmResult<z.output<S>>> {
    return this.executeComplete(request);
  }

  async extractOpportunity(
    snapshot: BrowserSnapshot,
    signal?: AbortSignal,
  ): Promise<LlmResult<Opportunity>> {
    const { system, user } = buildExtractOpportunityPrompt(snapshot, this.options.safetyLevel);
    return this.executeComplete(
      { system, user, schema: Opportunity, signal },
      "extractOpportunity",
    );
  }

  async mapFields(
    snapshot: BrowserSnapshot,
    profile: Profile,
    signal?: AbortSignal,
  ): Promise<LlmResult<FieldMapping[]>> {
    const { system, user } = buildMapFieldsPrompt(snapshot, profile, this.options.safetyLevel);
    const result = await this.executeComplete({ system, user, schema: FieldMappingsSchema, signal }, "mapFields");
    if (!this.smoke || !this.options.adaptSmokeProfile) return result;

    const baseline = ProfileSchema.parse(JSON.parse(readFileSync("fixtures/profile.json", "utf8")));
    const identity = new Map([
      ["Avery Example", profile.full_name], ["avery.student@example.com", profile.email],
      ["16", String(profile.age)], ["11", profile.grade?.toString() ?? ""],
      ["Example High School", profile.school], ["NC", profile.state],
      ["jordan.guardian@example.com", profile.parent_guardian_email ?? ""],
      ["fixtures/sample-resume.pdf", profile.attachment_path],
    ]);
    for (const entry of baseline.answer_library) {
      identity.set(entry.answer, profile.answer_library.find(item => item.id === entry.id)?.answer ?? "");
    }
    return { ...result, json: result.json.map(({ selector, value }) => ({
      selector, value: identity.get(value) ?? value,
    })) };
  }

  private async executeComplete<S extends z.ZodType>(
    request: {
      system: string;
      user: string;
      schema: S;
      signal?: AbortSignal;
    },
    explicitKind?: SmokePromptKind,
  ): Promise<LlmResult<z.output<S>>> {
    const { system, user, schema, signal } = request;

    if (signal?.aborted) {
      throw signal.reason;
    }

    if (this.smoke) {
      this.costTracker.estimateAndAssert(this.model, system, user);
      if (process.env.HANDOFF_SMOKE_API_ERROR === "503") {
        let attempts = 0;
        await this.callWithRetries({
          messages: { async create() {
            attempts++;
            throw Object.assign(new Error(`Simulated smoke provider failure after ${attempts} attempts`), { status: 503 });
          } },
        }, { model: this.model, max_tokens: this.maxTokens, system, messages: [{ role: "user", content: user }] }, signal);
      }
      const fixture = resolveSmokeFixture(this.getSmokeFixtures(), system, user, explicitKind);
      const parsed = schema.safeParse(fixture.response);
      if (!parsed.success) {
        throw new LlmError(
          `Smoke fixture "${fixture.key}" failed schema validation: ${parsed.error.message}`,
          { code: "VALIDATION_ERROR", cause: parsed.error },
        );
      }
      const costUsd = this.costTracker.record(this.model, fixture.usage);
      return {
        json: parsed.data,
        usage: fixture.usage,
        cost_usd: costUsd,
      };
    }

    if (this.cliBackend) {
      return completeWithCli(this.cliBackend, this.model,
        this.options.reasoningEffort ?? (this.cliBackend === "codex-cli" ? process.env.HANDOFF_REASONING_EFFORT || undefined : undefined),
        request, this.costTracker, this.options.cliTimeoutMs);
    }

    const { inputSchema, wrapped } = buildToolInputSchema(schema);
    const client = this.getClient();
    const message = await this.callWithRetries(
      client,
      {
        model: this.model,
        max_tokens: this.maxTokens,
        system,
        messages: [{ role: "user", content: user }],
        tools: [
          {
            name: OUTPUT_TOOL_NAME,
            description: "Emit the structured JSON result matching the required schema.",
            input_schema: inputSchema,
          },
        ],
        tool_choice: { type: "tool", name: OUTPUT_TOOL_NAME },
        ...(["low", "medium", "high"].includes(this.options.reasoningEffort ?? "") ? {
          output_config: { effort: this.options.reasoningEffort as "low" | "medium" | "high" },
        } : {}),
      },
      signal,
    );

    const usage: TokenUsage = {
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
    };
    const costUsd = this.costTracker.record(this.model, usage);
    signal?.throwIfAborted();

    const rawJson = extractRawJsonFromMessage(message, wrapped);
    const validated = schema.safeParse(rawJson);
    if (!validated.success) {
      throw new LlmError(`LLM output failed schema validation: ${validated.error.message}`, {
        code: "VALIDATION_ERROR",
        cause: validated.error,
      });
    }

    return {
      json: validated.data,
      usage,
      cost_usd: costUsd,
    };
  }

  private async callWithRetries(
    client: AnthropicClientLike,
    params: Anthropic.MessageCreateParamsNonStreaming,
    signal?: AbortSignal,
  ): Promise<Anthropic.Message> {
    let lastError: LlmError | undefined;
    // Allow one token per serialized byte plus room for provider-added framing.
    const attemptCost = this.smoke ? 0 : calculateCostUsd(this.model, {
      input_tokens: Buffer.byteLength(JSON.stringify(params)) + 1024,
      output_tokens: params.max_tokens,
    });

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason;
      }

      const release = this.smoke ? undefined : this.costTracker.reserve(attemptCost);
      try {
        const response = await client.messages.create(params, signal ? { signal } : undefined);
        release?.();
        return response;
      } catch (err) {
        // Keep the reservation when the provider did not return token usage.
        if (signal?.aborted) {
          throw signal.reason;
        }
        if (isAbortError(err)) {
          throw err;
        }

        const normalized = normalizeProviderError(err);
        lastError = normalized;

        if (!normalized.retryable || attempt === this.maxRetries) {
          throw normalized;
        }

        const jitter = 0.75 + Math.random() * 0.5;
        const delayMs = Math.round(this.baseDelayMs * Math.pow(2, attempt) * jitter);
        await sleepWithSignal(delayMs, signal);
      }
    }

    throw lastError ?? new LlmError("LLM request failed", { code: "PROVIDER_ERROR" });
  }
}

export class AnthropicLlmClient extends HandoffLlmClient {
  constructor(options: LlmClientOptions = {}) {
    super(options);
  }
}

export type LlmBackend = CliBackend | "anthropic";

export function cliOnPath(command: string, path = ""): boolean {
  return path.split(delimiter).filter(isAbsolute).some(dir => {
    const file = join(dir, command);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function selectLlmBackend(override?: string, env = process.env): LlmBackend {
  const selected = override ?? (env.HANDOFF_LLM_BACKEND || undefined);
  if (selected !== undefined) {
    if (selected === "codex-cli" || selected === "claude-cli" || selected === "anthropic") return selected;
    throw new Error(`Unknown LLM backend "${selected}". Expected codex-cli, claude-cli, or anthropic.`);
  }
  if (cliOnPath(cliCommands["codex-cli"], env.PATH)) return "codex-cli";
  if (cliOnPath(cliCommands["claude-cli"], env.PATH)) return "claude-cli";
  if (env.ANTHROPIC_API_KEY) return "anthropic";
  throw new Error("No LLM backend available. Install and sign in to codex or claude, set ANTHROPIC_API_KEY, or pass --smoke.");
}

export function createLlmClient(options: LlmClientOptions = {}): HandoffLlmClient {
  if (options.smoke) return new AnthropicLlmClient(options);
  const backend = selectLlmBackend(options.backend ??
    (options.anthropicClient || options.apiKey ? "anthropic" : undefined));
  return backend === "anthropic" ? new AnthropicLlmClient(options) : new HandoffLlmClient(options, backend);
}
