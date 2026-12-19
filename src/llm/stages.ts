import { z } from "zod";

const backend = z.enum(["smoke", "codex-cli", "claude-cli", "anthropic"]);
export const efforts = ["low", "medium", "high"] as const;
export const jobTrigger = z.enum(["manual", "schedule", "cli", "mcp", "approval"]);
export const stageNames = ["find", "eligibility", "draft", "fill"] as const;
export type Stage = typeof stageNames[number];
const stageModel = z.strictObject({
  backend,
  model: z.string().trim().min(1).nullable(),
  effort: z.enum(efforts).nullable(),
});
export const stages = z.strictObject({
  find: stageModel, eligibility: stageModel, draft: stageModel, fill: stageModel,
});
export type StageModels = z.infer<typeof stages>;
export type StageModel = z.infer<typeof stageModel>;
export function uniformStages(model: StageModel): StageModels {
  return { find: model, eligibility: model, draft: model, fill: model };
}
