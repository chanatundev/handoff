import { describe, expect, it } from "vitest";
import { checkEligibility } from "../../src/tools/eligibility.js";
import { checkRequirements, deriveHold, exceedsExperience, requiredExperience } from "../../src/tools/requirements.js";
import { Opportunity } from "../../src/types.js";
import fixture from "../../fixtures/llm-smoke/triangle-youth-ai-extract.json";
import profile from "../../tests/fixtures/legacy-profile.json";

const now = new Date("2026-12-18T00:00:00Z");
const student = { education: [{ school: "State U", degree: "B.S.", field: "CS", start: "2023-08", end: "2027-05" }], experiences: [
  { title: "Intern", org: "A", start: "2025-06", end: "2025-08" },
] };
const run = (text: string, input: Parameters<typeof checkRequirements>[1] = student) => checkRequirements(text, input, now);
const verbatim = (text: string, result: ReturnType<typeof run>) =>
  result.findings.filter(f => f.outcome !== "eligible").every(f => text.includes(f.source_quote) && f.source_quote.length > 0);

describe("preferences next to a required number", () => {
  it.each([
    ["Minimum 3 years of experience required, 5 years preferred", 36],
    ["Experience: 3+ years required; 5+ preferred", 36],
    ["Experience: 5 years preferred but 3 required", 36],
    ["3 years of experience required, 5 years of experience is a plus", 36],
    ["5+ years of experience, preferred", undefined],
    ["Experience: 5 years preferred", undefined],
  ])("%s", (text, months) => {
    expect(requiredExperience(text)?.months).toBe(months);
  });
});

describe("bare required counts", () => {
  it.each([
    "Experience: 2 required certifications",
    "At least 3 required technologies, experience with each",
    "Experience with 3 required technologies",
  ])("%s is not a duration", (text) => {
    expect(requiredExperience(text)).toBeUndefined();
    expect(run(text).findings).toEqual([]);
  });
  it("still reads a bare count whose unit is stated in the segment", () => {
    expect(requiredExperience("Experience: 5 years preferred but 3 required")?.months).toBe(36);
    expect(requiredExperience("Experience: 6 months preferred but 3 required")?.months).toBe(3);
  });
});

describe("year-only experience dates", () => {
  it("year-only 2024 to 2025 against a 1-year requirement is uncertain, not eligible", () => {
    const input = { education: student.education, experiences: [{ title: "Dev", org: "A", start: "2024", end: "2025" }] };
    const result = run("1 year of experience required", input);
    expect(result.outcome).toBe("uncertain");
    expect(result.findings[0].detail).toMatch(/between 0\.1y and 2y/);
  });
  const input = (start: string, end: string) => ({ education: student.education, experiences: [{ title: "Dev", org: "A", start, end }] });
  it("is uncertain when only the widest reading meets the requirement", () => {
    expect(run("2 years of experience required", input("2023", "2024")).outcome).toBe("uncertain");
  });
  it("is eligible when the minimum reading already meets it", () => {
    expect(run("1 month of experience required", input("2023", "2024")).outcome).toBe("eligible");
  });
  it("is ineligible when even the widest reading falls short", () => {
    expect(run("3 years of experience required", input("2023", "2024")).outcome).toBe("ineligible");
  });
  it("keeps month-precise dates exact", () => {
    expect(run("1 year of experience required", input("2023-01", "2024-01")).outcome).toBe("eligible");
  });
});

describe("experience requirements", () => {
  it.each([
    ["5+ years of experience in backend development.", 60],
    ["A minimum of 3 years' experience building services", 36],
    ["At least five years of relevant experience.", 60],
    ["2-4 years of professional experience", 24],
  ])("ineligible for %s", (text, months) => {
    expect(requiredExperience(text)?.months).toBe(months);
    const result = run(text);
    expect(result.outcome).toBe("ineligible");
    expect(result.hold).toMatchObject({ criterion: "experience_years", source_quote: text.replace(/\.$/, "") });
    expect(result.hold!.detail).toMatch(/required/);
    expect(result.hold!.detail).not.toContain("State U");
    expect(verbatim(text, result)).toBe(true);
  });

  it("is eligible when the profile documents enough experience, and for a range's lower bound", () => {
    const experienced = { ...student, experiences: [{ title: "Eng", org: "B", start: "2020-01", end: null }] };
    expect(run("5+ years of experience", experienced).outcome).toBe("eligible");
    expect(run("1-3 years of experience", experienced).outcome).toBe("eligible");
  });

  it("ignores preferences, company boilerplate, and seniority in the title alone", () => {
    const text = "Senior-sounding role.\nExperience preferred.\nPreferred qualifications:\n5+ years of experience with Rust\nWe have 20 years of experience helping customers.";
    expect(run(text).findings).toEqual([]);
    expect(run("Nice to have: 8 years of experience").findings).toEqual([]);
    expect(exceedsExperience({ title: "Senior Engineer", description: "Build things." }, student.experiences, now)).toBe(true);
    expect(exceedsExperience({ title: "Software Engineer Intern", description: "Build things." }, student.experiences, now)).toBe(false);
    expect(exceedsExperience({ title: "Engineer", description: "5+ years of experience." }, student.experiences, now)).toBe(true);
  });

  it("is uncertain when the profile has undated experience or no experience data", () => {
    const text = "3+ years of experience";
    expect(run(text, { education: student.education }).outcome).toBe("uncertain");
    expect(run(text, { ...student, experiences: [{ start: "", end: null }] }).outcome).toBe("uncertain");
    expect(run(text, { ...student, experiences: [] }).outcome).toBe("ineligible");
  });
});

describe("graduation requirements", () => {
  it("accepts a grad date inside the window and rejects one outside it with minimal data", () => {
    const text = "Open to students graduating between Dec 2026 and Jun 2027.";
    expect(run(text).outcome).toBe("eligible");
    const late = run(text, { ...student, education: [{ ...student.education[0], end: "2027-06" }, ] });
    expect(late.outcome).toBe("eligible");
    const out = run("Open to students graduating between Dec 2026 and May 2027.", { ...student, education: [{ ...student.education[0], end: "2027-06" }] });
    expect(out.outcome).toBe("ineligible");
    expect(out.hold).toMatchObject({
      criterion: "graduation_window", detail: "profile grad 2027-06 outside window 2026-12..2027-05",
      source_quote: "graduating between Dec 2026 and May 2027",
    });
  });

  it("holds as uncertain for an unparseable window or a missing profile grad date", () => {
    const vague = "Candidates graduating between spring and fall are welcome.";
    const unparseable = run(vague);
    expect(unparseable).toMatchObject({ outcome: "uncertain", hold: { source_quote: "graduating between spring and fall are welcome" } });
    expect(verbatim(vague, unparseable)).toBe(true);
    const text = "Must be graduating between Dec 2026 and Jun 2027";
    const missing = run(text, { education: [], experiences: [] });
    expect(missing.outcome).toBe("uncertain");
    expect(missing.hold?.detail).toMatch(/graduation date missing/);
    expect(verbatim(text, missing)).toBe(true);
  });

  it("checks class years, recency, and enrollment", () => {
    expect(run("Class of 2027 only").outcome).toBe("eligible");
    expect(run("Open to the class of 2026 or 2028").outcome).toBe("ineligible");
    expect(run("Recent graduates within 12 months of graduation").outcome).toBe("uncertain");
    expect(run("Recent graduates within 12 months", { education: [{ ...student.education[0], end: "2026-05" }] }).outcome).toBe("eligible");
    expect(run("Recent graduates within 6 months", { education: [{ ...student.education[0], end: "2025-05" }] }).outcome).toBe("ineligible");
    expect(run("Recent graduates welcome").outcome).toBe("uncertain");
    expect(run("Must be currently enrolled in a degree program").outcome).toBe("eligible");
    expect(run("Must be currently enrolled", { education: [{ ...student.education[0], end: "2025-05" }] }).outcome).toBe("ineligible");
    expect(run("Must be currently enrolled", { education: [] }).outcome).toBe("uncertain");
  });

  describe("alternative audiences are best-of, not cumulative", () => {
    const text = "Open to students currently enrolled or recent graduates within 12 months.";
    const grad = (end: string) => ({ education: [{ ...student.education[0], end }] });
    it("is eligible when a graduate of 7 months ago meets the recent-graduate alternative", () => {
      const result = run(text, grad("2026-05"));
      expect(result.outcome).toBe("eligible");
      expect(result.hold).toBeUndefined();
    });
    it("is eligible when currently enrolled", () => {
      expect(run(text).outcome).toBe("eligible");
    });
    it("is ineligible when neither alternative holds", () => {
      const result = run(text, grad("2024-05"));
      expect(result.outcome).toBe("ineligible");
      expect(verbatim(text, result)).toBe(true);
    });
    it("is uncertain when one alternative is uncertain and none eligible", () => {
      expect(run("Either currently enrolled or recent graduates welcome", grad("2024-05")).outcome).toBe("uncertain");
    });
    it("stays cumulative for separate sentences", () => {
      expect(run("Must be currently enrolled. Recent graduates within 12 months.", grad("2026-05")).outcome).toBe("ineligible");
    });
  });

  it("treats a year-only grad date that straddles a window as uncertain", () => {
    expect(run("graduating between Dec 2026 and Jun 2027", { education: [{ ...student.education[0], end: "2027" }] }).outcome).toBe("uncertain");
  });
});

describe("hold records", () => {
  const opportunity = Opportunity.parse(fixture.response);
  const base = { ...profile, max_fee_usd: 20 };

  it("records the residency quote for an accepted-state list", () => {
    const page = "Ages 14–18 in NC and VA. Fee: $20. No parent consent required.";
    const result = checkEligibility(opportunity, page, { ...base, state: "CA" });
    expect(result.eligibility).toBe("ineligible");
    const hold = deriveHold(result, undefined, undefined);
    expect(hold).toMatchObject({ criterion: "Applicant state is outside the accepted states.", source_quote: "in NC and VA" });
  });

  it("treats a list after a negative cue as excluded states with the quote", () => {
    const page = "Ages 14–18. We cannot accept applicants in CA, NY. Fee: $20. No parent consent required.";
    expect(checkEligibility(opportunity, page, { ...base, state: "NC" }).eligibility).toBe("eligible");
    const result = checkEligibility(opportunity, page, { ...base, state: "NY" });
    expect(result.eligibility).toBe("ineligible");
    const hold = deriveHold(result, undefined, undefined);
    expect(hold?.criterion).toBe("Applicant state is in the excluded states.");
    expect(page).toContain(hold!.source_quote!);
    expect(hold!.source_quote).toMatch(/cannot accept applicants in CA, NY/);
  });

  it("returns a null quote only when the posting states no deciding criterion", () => {
    const unsure = { ...opportunity, eligibility: "unsure" as const, reasons: [], anomalies: [] };
    expect(deriveHold(unsure, undefined, undefined)).toMatchObject({ source_quote: null });
    expect(deriveHold({ ...unsure, eligibility: "eligible" }, undefined, undefined)).toBeUndefined();
  });
});

it("ignores form questions that merely mention graduating", () => {
  expect(run("Will this be your final internship before graduating?").findings).toEqual([]);
});

describe("reworded mandatory qualifications", () => {
  it.each([
    "We require 4 years of experience",
    "3+ years building distributed systems",
    "Minimum 3 years of software development",
    "Minimum 5 yrs exp",
    "Must graduate before May 2027",
    "Graduation after 2027",
    "Must have graduated by 2025",
  ])("rejects %s", text => {
    const result = run(text);
    expect(result.outcome).toBe("ineligible");
    expect(text).toContain(result.hold!.source_quote);
  });

  it.each([
    "Several years of experience required",
    "Required: 5+ YOE",
    "2028 graduates only",
    "Expected graduation no earlier than Fall 2027",
    "1 month of experience. Minimum eleven years of industry experience",
  ])("holds unresolved wording in %s", text => {
    const result = run(text);
    expect(result.outcome).toBe("uncertain");
    expect(text).toContain(result.hold!.source_quote);
  });

  it("keeps an explicit minimum even under a preference heading", () => {
    expect(run("Preferred qualifications:\nMust have 4 years of experience").outcome).toBe("ineligible");
    expect(run("5+ YOE preferred").findings).toEqual([]);
  });
});
