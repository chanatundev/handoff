import { expect, test } from "vitest";
import profile from "../../fixtures/profile.json";
import fixture from "../../fixtures/llm-smoke/triangle-youth-ai-extract.json";
import { buildHandoffCard, renderHandoffCard } from "../../src/tools/handoff-card.js";
import { Opportunity } from "../../src/types.js";

test("renders quoted evidence and bracketed text, with one checklist entry per fee", () => {
  const evidence = 'Hidden fee requirement: "Processing fee: $15" [footer]';
  const opportunity = { ...Opportunity.parse(fixture.response), anomalies: [evidence, evidence.toUpperCase()] };
  const card = buildHandoffCard(opportunity, profile, {
    status: "halted_anomaly", filled: [], pages: 1, finalScreenshot: null,
    blocked: ["Pay $20 Rush Fee", "PAY $20 RUSH FEE"].map((action) => ({
      selector: "#fee", action, reason: "Fee requires review",
    })),
  }, "traces/demo/step-0.png", 0);

  expect(card.human_checklist.filter((item) => /fee/i.test(item))).toHaveLength(2);
  expect(renderHandoffCard(card)).toContain(evidence);
});
