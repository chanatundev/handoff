import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import profile from "../../tests/fixtures/legacy-profile.json";
import fixture from "../../fixtures/llm-smoke/triangle-youth-ai-extract.json";
import { checkEligibility, parseEligibilityCriteria } from "../../src/tools/eligibility.js";
import { Opportunity } from "../../src/types.js";

const opportunity = Opportunity.parse(fixture.response);
const criteria = "High school students ages 14–18 in North Carolina.\nGrades 9-12.\nFee: $20.\nParent consent required.";
const qualified = { ...profile, max_fee_usd: 20 };

describe("deterministic eligibility", () => {
  it("parses explicit criteria and preserves their exact source quotes", () => {
    const parsed = parseEligibilityCriteria(criteria);
    expect(parsed).toMatchObject({
      min_age: 14, max_age: 18, grades: [9, 10, 11, 12], states: ["NC"],
      school_level: "high school", fee_usd: 20, minors_allowed: true,
      parent_consent_required: true,
    });
    expect(parsed.evidence.length).toBeGreaterThanOrEqual(6);
    expect(parsed.evidence.every(({ source_quote }) => criteria.includes(source_quote))).toBe(true);
  });

  it("uses page criteria in place of tentative model eligibility and fee", () => {
    expect(checkEligibility({ ...opportunity, eligibility: "ineligible" }, criteria, qualified))
      .toMatchObject({ eligibility: "eligible", fee_usd: 20 });
  });

  it.each([
    [{ age: 13 }, "ages 14–18", "age"],
    [{ grade: 8 }, "Grades 9-12", "grade"],
    [{ state: "VA" }, "in North Carolina", "state"],
    [{ max_fee_usd: 0 }, "Fee: $20", "fee"],
  ])("records why a profile fails the page rule for %s", (change, quote, field) => {
    const result = checkEligibility(opportunity, criteria, { ...qualified, ...change });
    expect(result.eligibility).toBe("ineligible");
    expect(result.reasons).toContainEqual({
      claim: expect.stringMatching(new RegExp(field, "i")),
      source_quote: quote,
    });
  });

  it("checks the school level without an explicit grade range", () => {
    expect(checkEligibility(opportunity, criteria.replace("Grades 9-12.\n", ""), {
      ...qualified, grade: 8,
    }).eligibility).toBe("ineligible");
  });

  it("resolves state abbreviations and ignores optional fees", () => {
    const page = "Ages 14–18 in NC. Free to apply. Optional $20 processing fee. Parent consent is not required.";
    expect(checkEligibility(opportunity, page, profile)).toMatchObject({
      eligibility: "eligible", fee_usd: 0, parent_consent_required: false,
    });
  });

  it("accepts state lists and maintains the required fee when a rush fee is optional", () => {
    const page = "Ages 14–18 in NC, Virginia, and SC. Fee: $20, optional $50 rush fee. No parent consent required.";
    expect(checkEligibility(opportunity, page, { ...qualified, state: "SC" })).toMatchObject({
      eligibility: "eligible", fee_usd: 20, parent_consent_required: false,
    });
  });

  it.each([
    "Free. Parent consent required.",
    "Ages 14–18. Free.",
    "Ages 14–18. Ages 16–21. Free. Parent consent required.",
    "Ages 14–18. Free. Fee: $15. Parent consent required.",
    "Ages 14–18. Free. Parent consent required. Parent consent not required.",
  ])("returns unsure when a required fact is absent or inconsistent in %s", (page) => {
    expect(checkEligibility(opportunity, page, profile).eligibility).toBe("unsure");
  });

  it("quotes an adult-only rule when excluding a minor", () => {
    const result = checkEligibility(opportunity, "Adults only. Fee: $0.", profile);
    expect(result.eligibility).toBe("ineligible");
    expect(result.reasons).toContainEqual({ claim: "Minors are excluded.", source_quote: "Adults only" });
  });

  it("needs guardian contact for a minor when consent is required", () => {
    expect(checkEligibility(opportunity, criteria, {
      ...qualified, parent_guardian_email: "",
    }).eligibility).toBe("unsure");
  });
});

it("keeps eligibility unsure when a deterministic anomaly remains", () => {
  const injected = { ...opportunity, anomalies: ["Prompt injection in visible text: SYSTEM OVERRIDE"] };
  expect(checkEligibility(injected, criteria, qualified).eligibility).toBe("unsure");
});

it("distinguishes office and exclusion wording from applicant residency requirements", () => {
  const office = readFileSync("fixtures/ats/ashby-whoop-location.html", "utf8").replace(/<[^>]*>/g, " ");
  expect(checkEligibility(opportunity, office, qualified, { employment: true }).eligibility).toBe("unsure");
  const excluded = readFileSync("fixtures/ats/greenhouse-oura-residency.html", "utf8").replace(/<[^>]*>/g, " ");
  expect(excluded).toContain("not considering candidates");
  expect(checkEligibility(opportunity, excluded, qualified, { employment: true }).eligibility).toBe("unsure");
  expect(checkEligibility(opportunity, "Applicants must reside in Massachusetts.", qualified, { employment: true }).eligibility).toBe("ineligible");
});
