import type { LlmResult } from "../types.js";

export type LlmErrorCode =
  | "MISSING_API_KEY"
  | "SPEND_CAP_EXCEEDED"
  | "RATE_LIMIT"
  | "SERVER_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "VALIDATION_ERROR"
  | "INVALID_RESPONSE"
  | "FIXTURE_NOT_FOUND"
  | "PROVIDER_ERROR";

export interface LlmErrorOptions {
  code: LlmErrorCode;
  status?: number;
  retryable?: boolean;
  cause?: unknown;
}

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  usageDetails?: Omit<LlmResult<never>, "json">;

  constructor(message: string, options: LlmErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export interface SpendCapExceededOptions {
  spentUsd: number;
  spendCapUsd: number;
  estimatedCostUsd: number;
}

export class SpendCapExceededError extends LlmError {
  readonly spentUsd: number;
  readonly spendCapUsd: number;
  readonly estimatedCostUsd: number;

  constructor(options: SpendCapExceededOptions) {
    const message =
      `LLM spend cap exceeded: spent $${options.spentUsd.toFixed(6)} + ` +
      `estimated $${options.estimatedCostUsd.toFixed(6)} > cap $${options.spendCapUsd.toFixed(6)}`;
    super(message, { code: "SPEND_CAP_EXCEEDED", retryable: false });
    this.name = "SpendCapExceededError";
    this.spentUsd = options.spentUsd;
    this.spendCapUsd = options.spendCapUsd;
    this.estimatedCostUsd = options.estimatedCostUsd;
  }
}

export function getAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "APIUserAbortError";
}

/** Classify provider/network errors into a typed LlmError with retryability. */
export function normalizeProviderError(err: unknown): LlmError {
  if (err instanceof LlmError) {
    return err;
  }

  const record = (typeof err === "object" && err !== null ? err : {}) as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  const message = err instanceof Error ? err.message : String(err);
  const status = typeof record.status === "number" ? record.status : undefined;
  const code = typeof record.code === "string" ? record.code : undefined;

  if (status === 429 || name === "RateLimitError") {
    return new LlmError(`Anthropic rate limit (429): ${message}`, {
      code: "RATE_LIMIT",
      status: 429,
      retryable: true,
      cause: err,
    });
  }

  if (
    name === "APIConnectionTimeoutError" ||
    name === "RequestTimeoutError" ||
    name === "GatewayTimeoutError" ||
    status === 408 ||
    status === 504 ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return new LlmError(`Anthropic request timeout: ${message}`, {
      code: "TIMEOUT",
      status,
      retryable: true,
      cause: err,
    });
  }

  if (status !== undefined && status >= 500 && status < 600) {
    return new LlmError(`Anthropic server error (${status}): ${message}`, {
      code: "SERVER_ERROR",
      status,
      retryable: true,
      cause: err,
    });
  }

  if (
    name === "InternalServerError" ||
    name === "ServiceUnavailableError" ||
    name === "OverloadedError"
  ) {
    return new LlmError(`Anthropic server error: ${message}`, {
      code: "SERVER_ERROR",
      status,
      retryable: true,
      cause: err,
    });
  }

  if (
    name === "APIConnectionError" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND"
  ) {
    return new LlmError(`Anthropic connection error: ${message}`, {
      code: "NETWORK_ERROR",
      status,
      retryable: true,
      cause: err,
    });
  }

  return new LlmError(`Anthropic API error: ${message}`, {
    code: "PROVIDER_ERROR",
    status,
    retryable: false,
    cause: err,
  });
}
