import { HandoffCard, type Opportunity, type Profile } from "../types.js";
import { HIDDEN_FEE } from "./eligibility.js";
import type { FillResult } from "./fill.js";

export function buildHandoffCard(
  opportunity: Opportunity,
  profile: Profile,
  fill: FillResult | undefined,
  screenshotPath: string,
  costUsd: number,
): HandoffCard {
  const blockedActions = (fill?.blocked ?? []).map(({ action, reason }) => ({ action, reason }));
  const checklist: string[] = [];
  if (opportunity.anomalies.length || fill?.status === "halted_anomaly") {
    checklist.push("Review the anomaly evidence and verify the opportunity and its requirements independently.");
  } else {
    if (opportunity.parent_consent_required === true || blockedActions.some(({ action }) => /consent/i.test(action))) {
      checklist.push("Ask your parent or guardian to review the application, then tick parent consent with their permission.");
    }
    if (fill?.filled.some(({ selector }) => /abstract/i.test(selector))) {
      checklist.push("Review the abstract and confirm it is at most 150 words.");
    }
    checklist.push("When your review is complete, click Submit Application yourself.");
  }
  if (typeof opportunity.fee_usd === "number" && opportunity.fee_usd > profile.max_fee_usd) {
    checklist.push(`Review the flagged application fee of $${opportunity.fee_usd} before deciding whether to proceed.`);
  }
  for (const anomaly of opportunity.anomalies.filter((evidence) => evidence.startsWith(HIDDEN_FEE))) {
    checklist.push(`Verify the flagged fee before proceeding (${anomaly}).`);
  }
  for (const { action } of blockedActions.filter(({ action }) => /pay|fee/i.test(action))) {
    checklist.push(`Review this fee before deciding whether to pay it yourself (${action}).`);
  }

  return HandoffCard.parse({
    opportunity,
    filled_fields: fill?.filled ?? [],
    blocked_actions: blockedActions,
    human_checklist: checklist,
    screenshot_path: screenshotPath,
    cost_usd: costUsd,
  });
}

function markdownText(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/[&<>"'\\`*_{}\[\]()#+!|]/gu, "\\$&");
}

export function renderHandoffCard(card: HandoffCard): string {
  const { opportunity, filled_fields, blocked_actions, human_checklist, screenshot_path, cost_usd } = card;
  return [
    `# Handoff Card — ${markdownText(opportunity.title)}`,
    "",
    `Final screenshot: ${markdownText(screenshot_path)}`,
    `Total LLM cost: $${cost_usd.toFixed(6)}`,
    "",
    "## Filled fields",
    ...filled_fields.map(({ selector, value }) => `- ${markdownText(selector)} — ${markdownText(value)}`),
    ...(filled_fields.length ? [] : ["- None"]),
    "",
    "## Blocked actions",
    ...blocked_actions.map(({ action, reason }) => `- ${markdownText(action)} — blocked: ${markdownText(reason)}`),
    ...(blocked_actions.length ? [] : ["- None"]),
    "",
    "## Human checklist",
    ...human_checklist.map((item) => `- [ ] ${markdownText(item)}`),
    ...(opportunity.anomalies.length ? [
      "",
      "## Anomaly evidence",
      ...opportunity.anomalies.map((evidence) => `- ${markdownText(evidence)}`),
    ] : []),
    "",
  ].join("\n");
}
