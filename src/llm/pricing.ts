import type { TokenUsage } from "../types.js";

export interface ModelPricing {
  /** USD per 1,000,000 input tokens. */
  inputPerMillionUsd: number;
  /** USD per 1,000,000 output tokens. */
  outputPerMillionUsd: number;
}

/**
 * Per-model Anthropic pricing table (USD per 1M tokens).
 * IMPORTANT: These values are estimates for budget enforcement and MUST be verified
 * against official Anthropic pricing before production or hackathon cost reporting.
 */
export const MODEL_PRICES_USD_PER_MILLION: Record<string, ModelPricing> = {
  "claude-sonnet-5-5": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-sonnet-4-5": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-sonnet-4-20250514": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-3-7-sonnet-latest": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-3-5-sonnet-latest": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-haiku-4-5": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },
  "claude-3-5-haiku-latest": { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 },
  "claude-opus-4-5": { inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0 },
};

const DEFAULT_FALLBACK_PRICING: ModelPricing = {
  inputPerMillionUsd: 3.0,
  outputPerMillionUsd: 15.0,
};

/** Resolve pricing for exact model ID or dated-snapshot prefix, falling back to Sonnet-tier rates. */
export function getModelPricing(model: string): ModelPricing {
  if (model in MODEL_PRICES_USD_PER_MILLION) {
    return MODEL_PRICES_USD_PER_MILLION[model];
  }
  const prefixMatch = Object.keys(MODEL_PRICES_USD_PER_MILLION).find((key) =>
    model.startsWith(key),
  );
  if (prefixMatch) {
    return MODEL_PRICES_USD_PER_MILLION[prefixMatch];
  }
  return DEFAULT_FALLBACK_PRICING;
}

export function calculateCostUsd(model: string, usage: TokenUsage): number {
  const pricing = getModelPricing(model);
  const inputCost = (usage.input_tokens / 1_000_000) * pricing.inputPerMillionUsd;
  const outputCost = (usage.output_tokens / 1_000_000) * pricing.outputPerMillionUsd;
  return Number((inputCost + outputCost).toFixed(8));
}

/**
 * Conservative pre-flight estimate of a call's cost from prompt length (~4 chars/token)
 * plus a minimal expected output token allowance so spend-cap checks fire before overruns.
 */
export function estimateCallCostUsd(
  model: string,
  system: string,
  user: string,
  expectedMinOutputTokens = 64,
): number {
  const estimatedInputTokens = Math.max(1, Math.ceil((system.length + user.length) / 4));
  return calculateCostUsd(model, {
    input_tokens: estimatedInputTokens,
    output_tokens: expectedMinOutputTokens,
  });
}
