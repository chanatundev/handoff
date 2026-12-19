import type { Opportunity, Profile, SafetyLevel } from "../types.js";

export const DEADLINE_CONFLICT = "Conflicting deadlines:";
export const HIDDEN_FEE = "Hidden fee requirement:";
type Evidence = Opportunity["reasons"][number];

interface EligibilityCriteria {
  min_age?: number;
  max_age?: number;
  grades?: number[];
  states?: string[];
  excluded_states?: string[];
  school_level?: "high school" | "middle school" | "elementary school";
  fee_usd?: number;
  minors_allowed?: boolean;
  parent_consent_required?: boolean;
  evidence: Evidence[];
}

const stateNames: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
  CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada",
  NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma",
  OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina",
  SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont",
  VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};
const stateCodes = new Map(Object.entries(stateNames).flatMap(([code, name]) =>
  [[code, code], [name, code]] as const));
const stateToken = "(?:" + [...stateCodes.keys()].sort((a, b) => b.length - a.length).join("|") + ")\\b";
// "cannot hire in NY", "not available in CA, WA": a list after a negative cue is an exclusion, never an accepted-state list.
const exclusionCue = /\b(?:cannot|can't|unable to|not eligible|ineligible|excluding|excluded|except|void|prohibited|not (?:currently )?(?:hiring|accepting|available|offered|open|permitted))\b[^.\n]{0,50}$/i;
const stateSeparator = /\s*(?:,\s*(?:and\b|or\b)?|\/|\band\b|\bor\b)\s*/;
const stateList = new RegExp(
  "\\b(?:[Ii]n|[Ff]rom|[Ss]tates?:)\\s+(" + stateToken +
  "(?:" + stateSeparator.source + stateToken + ")*)", "g",
);

type Criterion = keyof Omit<EligibilityCriteria, "evidence">;

export function parseEligibilityCriteria(text: string, { employment = false }: { employment?: boolean; safetyLevel?: SafetyLevel } = {}) {
  const criteria: EligibilityCriteria = { evidence: [] };
  const conflicts = new Set<string>();
  const quotes = new Map<Criterion, string>();
  function add<K extends Criterion>(
    field: K, value: NonNullable<EligibilityCriteria[K]>, claim: string, source_quote: string,
  ) {
    if (!criteria.evidence.some((entry) => entry.claim === claim && entry.source_quote === source_quote)) {
      criteria.evidence.push({ claim, source_quote });
    }
    if (conflicts.has(field)) return;
    if (quotes.has(field) && JSON.stringify(criteria[field]) !== JSON.stringify(value)) {
      conflicts.add(field);
      delete criteria[field];
      return;
    }
    criteria[field] = value;
    quotes.set(field, source_quote);
  }

  for (const [quote, start, end] of text.matchAll(/\bages?\s*:?\s*(\d{1,3})\s*(?:[-–—]|to|through)\s*(\d{1,3})\b/gi)) {
    add("min_age", Number(start), "Minimum age is " + start + ".", quote);
    add("max_age", Number(end), "Maximum age is " + end + ".", quote);
  }
  for (const [quote, floor, minimumAge] of text.matchAll(/\b(?:ages?|aged)\s+(\d{1,3})(?:\+|\s+and (?:up|older))|\bminimum age\s*(?::|is)?\s*(\d{1,3})\b/gi)) {
    const minimum = floor ?? minimumAge;
    add("min_age", Number(minimum), "Minimum age is " + minimum + ".", quote);
  }
  for (const [quote, age] of text.matchAll(/\bmaximum age\s*(?::|is)\s*(\d{1,3})\b/gi)) {
    add("max_age", Number(age), "Maximum age is " + age + ".", quote);
  }
  if (criteria.min_age !== undefined && criteria.max_age !== undefined && criteria.min_age > criteria.max_age) {
    conflicts.add("age range");
  }
  for (const [quote, start, end = start] of text.matchAll(/\bgrades?\s*:?\s*(\d{1,2})(?:\s*(?:[-–—]|to|through)\s*(\d{1,2}))?\b/gi)) {
    if (Number(end) < Number(start)) {
      conflicts.add("grade range");
      criteria.evidence.push({ claim: "Grade range is reversed.", source_quote: quote });
      continue;
    }
    const grades = Array.from({ length: Number(end) - Number(start) + 1 }, (_, index) => Number(start) + index);
    add("grades", grades, "Accepted grades are " + grades.join(", ") + ".", quote);
  }
  for (const match of text.matchAll(/\b(?:high|middle|elementary) school\b/gi)) {
    const [quote] = match;
    const schoolLevel = quote.toLowerCase() as NonNullable<EligibilityCriteria["school_level"]>;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + quote.length);
    if (/^\s*students?\b/i.test(after) || /(?:^|[\n:])\s*$/.test(before)) {
      add("school_level", schoolLevel, "School level is " + schoolLevel + ".", quote);
    }
  }
  for (const match of text.matchAll(stateList)) {
    const [quote, names] = match;
    if (exclusionCue.test(text.slice(Math.max(0, match.index - 60), match.index))) {
      const excluded = [...new Set([...(criteria.excluded_states ?? []), ...names.split(stateSeparator).map((name: string) => stateCodes.get(name)!)])].sort();
      criteria.excluded_states = excluded;
      const claim = "Excluded states are " + excluded.join(", ") + ".";
      const before = text.slice(Math.max(0, match.index - 60), match.index).match(exclusionCue)![0];
      const full = before + quote;
      criteria.evidence.push({ claim, source_quote: text.includes(full) ? full : quote });
      quotes.set("excluded_states", text.includes(full) ? full : quote);
      continue;
    }
    if (employment && !/\b(?:must|required to)\s+(?:currently\s+)?(?:live|reside|be residents?)\s*$/i
      .test(text.slice(Math.max(0, match.index - 90), match.index))) continue;
    const states = [...new Set(names.split(stateSeparator).map((name: string) => stateCodes.get(name)!))].sort();
    add("states", states, "Accepted states are " + states.join(", ") + ".", quote);
  }
  for (const [quote] of text.matchAll(/\b(?:all (?:U\.S\. |US )?states|nationwide)\b/gi)) {
    add("states", Object.keys(stateNames).sort(), "All US states are accepted.", quote);
  }

  const fees = /\b(?:no\s+(?:application\s+)?fee(?:\s+required)?|free\s+(?:to\s+apply|program)\b|(?:the\s+)?program\s+is\s+free\b|(?:application\s+|processing\s+|program\s+)?fee\s*(?::|is)?\s*\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?![\d.]\d))|\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s+(?:\w+[ -]+){0,2}fee\b|^free$/gi;
  for (const clause of text.split(/(?:[.!?,](?!\d)|[;\n])/)) {
    if (/\b(?:optional|waived|not free)\b/i.test(clause)) continue;
    for (const [quote, afterLabel, beforeLabel] of clause.trim().matchAll(fees)) {
      const value = Number((afterLabel ?? beforeLabel ?? "0").replaceAll(",", ""));
      if (Number.isFinite(value)) add("fee_usd", value, "Required fee is $" + value + ".", quote);
    }
  }
  for (const [quote] of text.matchAll(/\b(?:adults only|minors (?:are )?not (?:allowed|eligible)|must be (?:at least )?18(?:\+|\s+or older)?)/gi)) {
    add("minors_allowed", false, "Minors are excluded.", quote);
  }
  for (const [quote] of text.matchAll(/\bminors (?:are )?(?:allowed|eligible|welcome)\b/gi)) {
    add("minors_allowed", true, "Minors are allowed.", quote);
  }
  const ageBound = criteria.min_age ?? criteria.max_age;
  const ageQuote = quotes.get(criteria.min_age !== undefined ? "min_age" : "max_age");
  if (ageBound !== undefined && ageQuote && !conflicts.has("age range") &&
      (criteria.min_age !== undefined || ageBound < 18)) {
    add("minors_allowed", ageBound < 18, ageBound < 18 ? "Minors are allowed." : "Minors are excluded.", ageQuote);
  }

  const consent = /\b(no\s+)?(?:parent(?:\s*(?:\/|or)\s*guardian|al)?|guardian) consent(?:\s*:\s*|\s+)(?:is\s+)?(not\s+required|optional|required|mandatory)(?:\s+for (?:all )?minors)?\b/gi;
  for (const [quote, negated, requirement] of text.matchAll(consent)) {
    const required = !negated && /^(?:required|mandatory)$/i.test(requirement);
    add("parent_consent_required", required, required ? "Parent consent is required." : "Parent consent is optional.", quote);
  }
  for (const [quote] of text.matchAll(/\b(?:no|(?:not\s+)?requires?|must (?:have|obtain|provide))\s+(?:parent(?:\/guardian|al)?|guardian) consent(?:\s+(?:is\s+)?required)?\b/gi)) {
    const required = !/^(?:no|not)\b/i.test(quote);
    add("parent_consent_required", required, required ? "Parent consent is required." : "Parent consent is optional.", quote);
  }

  return { ...criteria, conflicts, quotes };
}

export function checkEligibility(
  opportunity: Opportunity, snapshotText: string, profile: Profile, options?: Parameters<typeof parseEligibilityCriteria>[1],
): Opportunity {
  const criteria = parseEligibilityCriteria(snapshotText, options);
  const reasons = opportunity.reasons.filter(({ source_quote }) => source_quote.trim() && snapshotText.includes(source_quote));
  function addReason(claim: string, source_quote: string) {
    if (!reasons.some((entry) => entry.claim === claim && entry.source_quote === source_quote)) {
      reasons.push({ claim, source_quote });
    }
  }
  for (const { claim, source_quote } of criteria.evidence) addReason(claim, source_quote);

  let failed = false;
  let missing = false;
  function check(field: Criterion, passes: boolean | undefined, claim: string) {
    if (passes === undefined) {
      missing = true;
    } else if (!passes) {
      const quote = criteria.quotes.get(field);
      if (quote) addReason(claim, quote);
      failed = true;
    }
  }

  const hasAge = Number.isInteger(profile.age) && profile.age >= 0;
  if (criteria.min_age !== undefined && !criteria.conflicts.has("age range")) {
    check("min_age", hasAge ? profile.age >= criteria.min_age : undefined, "Applicant is below the minimum age.");
  }
  if (criteria.max_age !== undefined && !criteria.conflicts.has("age range")) {
    check("max_age", hasAge ? profile.age <= criteria.max_age : undefined, "Applicant is above the maximum age.");
  }
  const grade = profile.grade;
  const hasGrade = grade !== null && Number.isInteger(grade) && grade >= 0;
  if (criteria.grades) {
    check("grades", hasGrade ? criteria.grades.includes(grade) : undefined, "Applicant grade is outside the accepted grades.");
  }
  if (criteria.school_level) {
    const [min, max] = { "high school": [9, 12], "middle school": [6, 8], "elementary school": [0, 5] }[criteria.school_level];
    check("school_level", hasGrade ? grade >= min && grade <= max : undefined,
      "Applicant grade is outside the accepted school level.");
  }
  if (criteria.states) {
    check("states", profile.state?.trim() ? criteria.states.includes(profile.state) : undefined,
      "Applicant state is outside the accepted states.");
  }
  if (criteria.excluded_states) {
    check("excluded_states", profile.state?.trim() ? !criteria.excluded_states.includes(profile.state) : undefined,
      "Applicant state is in the excluded states.");
  }
  if (criteria.fee_usd !== undefined) {
    check("fee_usd", Number.isFinite(profile.max_fee_usd) ? criteria.fee_usd <= profile.max_fee_usd : undefined,
      "Required fee exceeds the applicant's fee limit.");
  }
  const hasMinorStatus = typeof profile.is_minor === "boolean";
  if (criteria.minors_allowed === false) {
    check("minors_allowed", hasMinorStatus ? !profile.is_minor : undefined, "Minors are excluded.");
  }
  if (hasAge && hasMinorStatus && profile.is_minor !== (profile.age < 18)) missing = true;
  const missingConsent = criteria.parent_consent_required && (!hasMinorStatus ||
    (profile.is_minor && (!profile.parent_guardian_name?.trim() || !profile.parent_guardian_email?.trim())));

  const hiddenFee = opportunity.anomalies.some((anomaly) => anomaly.startsWith(HIDDEN_FEE));
  const hasAgeRule = criteria.min_age !== undefined || criteria.max_age !== undefined;
  const checkMissing = options?.safetyLevel === undefined || options.safetyLevel === "strict" || !options.employment;
  const uncertain = hiddenFee || missingConsent || criteria.conflicts.size > 0 || (checkMissing &&
    (missing || !hasAgeRule || criteria.fee_usd === undefined || criteria.parent_consent_required === undefined));
  return {
    ...opportunity,
    fee_usd: hiddenFee ? "unknown" : criteria.fee_usd ?? "unknown",
    minors_allowed: criteria.minors_allowed ?? "unknown",
    parent_consent_required: criteria.parent_consent_required ?? "unknown",
    eligibility: opportunity.anomalies.length ? "unsure" : failed ? "ineligible" : uncertain ? "unsure" : "eligible",
    reasons,
  };
}
