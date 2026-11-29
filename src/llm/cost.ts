import type { TokenUsage } from "../types.js";
import { SpendCapExceededError } from "./errors.js";
import { calculateCostUsd, estimateCallCostUsd } from "./pricing.js";

export class CostTracker {
  private _spentUsd = 0;
  private _reservedUsd = 0;
  private _totalInputTokens = 0;
  private _totalOutputTokens = 0;
  private _callCount = 0;

  constructor(readonly spendCapUsd: number) {
    if (!Number.isFinite(spendCapUsd) || spendCapUsd < 0) {
      throw new RangeError(`Invalid spendCapUsd: ${spendCapUsd}`);
    }
  }

  get spentUsd(): number {
    return Number(this._spentUsd.toFixed(8));
  }

  get remainingUsd(): number {
    return Math.max(0, Number((this.spendCapUsd - this._spentUsd - this._reservedUsd).toFixed(8)));
  }

  get totalInputTokens(): number {
    return this._totalInputTokens;
  }

  get totalOutputTokens(): number {
    return this._totalOutputTokens;
  }

  get callCount(): number {
    return this._callCount;
  }

  /** Throw SpendCapExceededError before executing a call that would exceed the run's spend cap. */
  assertWithinCap(estimatedCostUsd: number): void {
    const committed = this._spentUsd + this._reservedUsd;
    if (committed >= this.spendCapUsd || committed + estimatedCostUsd > this.spendCapUsd) {
      throw new SpendCapExceededError({
        spentUsd: committed,
        spendCapUsd: this.spendCapUsd,
        estimatedCostUsd,
      });
    }
  }

  reserve(costUsd: number): () => void {
    this.assertWithinCap(costUsd);
    this._reservedUsd += costUsd;
    return () => { this._reservedUsd -= costUsd; };
  }

  estimateAndAssert(model: string, system: string, user: string, outputTokens?: number): number {
    const estimated = estimateCallCostUsd(model, system, user, outputTokens);
    this.assertWithinCap(estimated);
    return estimated;
  }

  record(model: string, usage: TokenUsage, reportedUsd?: number): number {
    const costUsd = reportedUsd ?? calculateCostUsd(model, usage);
    this._spentUsd += costUsd;
    this._totalInputTokens += usage.input_tokens;
    this._totalOutputTokens += usage.output_tokens;
    this._callCount += 1;
    return costUsd;
  }
}
