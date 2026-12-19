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
  const blockedActions = (fill?.blocked ?? []).map(({ action, reason, rule }) => ({ action, reason, ...(rule ? { rule } : {}) }));
  const checklist: string[] = [];
  if (opportunity.anomalies.length || fill?.status === "halted_anomaly") {
    checklist.push("Review the eligibility and safety findings and verify the opportunity's requirements independently.");
  } else if (!fill?.submission) {
    if (opportunity.parent_consent_required === true || blockedActions.some(({ action }) => /parent.*consent/i.test(action))) {
      checklist.push("Ask your parent or guardian to review the application, then tick parent consent with their permission.");
    }
    if (fill?.filled.some(({ selector }) => /abstract/i.test(selector))) {
      checklist.push("Review the abstract and confirm it is at most 150 words.");
    }
    const sampleGuard = blockedActions.find(({ reason }) => reason.startsWith("sample profile:"));
    if (sampleGuard) checklist.push(sampleGuard.reason);
    else if (fill?.readyForApproval) checklist.push("Ready to submit. Approve this application to send it.");
    else checklist.push("Review the blocked actions before submitting.");
  }
  if (typeof opportunity.fee_usd === "number" && opportunity.fee_usd > profile.max_fee_usd) {
    checklist.push(`Review the flagged application fee of $${opportunity.fee_usd} before deciding whether to proceed.`);
  }
  for (const anomaly of opportunity.anomalies.filter((evidence) => evidence.toLowerCase().startsWith(HIDDEN_FEE.toLowerCase()))) {
    checklist.push(`Verify the flagged fee before proceeding (${anomaly}).`);
  }
  for (const { action } of blockedActions.filter(({ action }) => /pay|fee/i.test(action))) {
    checklist.push(`Review this fee before deciding whether to pay it yourself (${action}).`);
  }

  for (const { action, rule } of blockedActions.filter(({ rule }) => rule?.startsWith("sensitive_") || rule === "ungrounded_claim")) {
    checklist.push(rule === "ungrounded_claim"
      ? `Answer this question yourself; the agent could not support an answer from your CV or saved answers (${action}).`
      : `Enter this yourself; the agent never fills ID, tax, payment or identity-document fields (${action}).`);
  }

  const uniqueChecklist = new Map<string, string>();
  for (const item of checklist) {
    const key = item.toLowerCase();
    if (!uniqueChecklist.has(key)) uniqueChecklist.set(key, item);
  }

  return HandoffCard.parse({
    opportunity,
    filled_fields: fill?.filled ?? [],
    blocked_actions: blockedActions,
    human_checklist: [...uniqueChecklist.values()],
    screenshot_path: screenshotPath,
    cost_usd: costUsd,
    ...(fill?.submission ? { submission: fill.submission } : {}),
  });
}

function markdownText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/[\\`*_]/gu, "\\$&")
    .replace(/[&<>]/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!)
    .replace(/\]\(/gu, "]\\(")
    .replace(/\]\[/gu, "]\\[");
}

export function renderHandoffCard(card: HandoffCard): string {
  const { opportunity, filled_fields, blocked_actions, human_checklist, screenshot_path, cost_usd } = card;
  return [
    `# Handoff Card — ${markdownText(opportunity.title)}`,
    "",
    `Final screenshot: ${markdownText(screenshot_path)}`,
    ...(card.safetyLevel ? [`Safety level: ${card.safetyLevel}`] : []),
    `Total LLM cost: $${cost_usd.toFixed(6)}`,
    "",
    ...(card.submission ? [
      `Submitted at ${card.submission.submittedAt}`,
      markdownText(card.submission.confirmationText),
      "",
    ] : []),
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
