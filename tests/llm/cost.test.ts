import { describe, expect, test } from "vitest";
import {
  CostTracker,
  MODEL_PRICES_USD_PER_MILLION,
  SpendCapExceededError,
  calculateCostUsd,
  getModelPricing,
} from "../../src/llm/index.js";

describe("pricing & CostTracker", () => {
  test("has pricing for default claude-sonnet-5-5 model and falls back for unknown models", () => {
    expect(MODEL_PRICES_USD_PER_MILLION["claude-sonnet-5-5"]).toBeDefined();
    expect(getModelPricing("claude-sonnet-5-5")).toEqual(
      MODEL_PRICES_USD_PER_MILLION["claude-sonnet-5-5"],
    );
    expect(getModelPricing("claude-sonnet-5-5-20261101")).toEqual(
      MODEL_PRICES_USD_PER_MILLION["claude-sonnet-5-5"],
    );
    expect(getModelPricing("claude-unknown-future").inputPerMillionUsd).toBeGreaterThan(0);
  });

  test("calculates USD cost from input and output tokens", () => {
    const cost = calculateCostUsd("claude-sonnet-5-5", {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    });
    expect(cost).toBe(18);
  });

  test("accumulates spend and throws SpendCapExceededError before exceeding cap", () => {
    const tracker = new CostTracker(0.01);
    tracker.assertWithinCap(0.005);
    const recorded = tracker.record("claude-sonnet-5-5", {
      input_tokens: 1000,
      output_tokens: 400,
    });
    // 1000 * 3 / 1e6 + 400 * 15 / 1e6 = 0.003 + 0.006 = 0.009
    expect(recorded).toBeCloseTo(0.009, 8);
    expect(tracker.spentUsd).toBeCloseTo(0.009, 8);
    expect(tracker.remainingUsd).toBeCloseTo(0.001, 8);
    expect(tracker.callCount).toBe(1);

    expect(() => tracker.assertWithinCap(0.002)).toThrow(SpendCapExceededError);
  });
});
