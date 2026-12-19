import type { Opportunity, Profile } from "../types.js";

/**
 * Deterministic experience and graduation-window checks for job postings.
 *
 * Documented outcomes:
 * - No numeric experience / graduation rule in the posting: no finding (not a hold).
 * - "experience preferred", "nice to have", a seniority word in the title alone: not a requirement.
 * - Experience ranges ("2-4 years") use the lower bound as the requirement.
 * - Missing or unparseable profile dates, or an unparseable window: uncertain.
 * Every non-eligible finding carries a verbatim span of the posting.
 */
export type Outcome = "eligible" | "ineligible" | "uncertain";
export interface Finding {
  criterion: "experience_years" | "graduation_window" | "graduation_class" | "graduation_recency" | "enrollment";
  outcome: Outcome;
  /** Minimal profile facts only (for example "profile grad 2027-06 outside window 2026-12..2027-05"). */
  detail: string;
  source_quote: string;
}
export type Hold = { criterion: string; detail: string; source_quote: string | null };

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthWord = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const dateToken = new RegExp(`(${monthWord})\\.?,?\\s+(\\d{4})|(\\d{4})-(0[1-9]|1[0-2])|(0?[1-9]|1[0-2])/(\\d{4})|\\b(20\\d{2})\\b`, "gi");
const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const num = "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)";
const toNumber = (value: string) => numberWords[value.toLowerCase()] ?? Number(value);
const monthIndex = (year: number, month: number) => year * 12 + (month - 1);
const label = (index: number) => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;

interface Range { lo: number; hi: number }

function parseDates(segment: string): Range[] {
  return [...segment.matchAll(dateToken)].map((match) => {
    if (match[1]) {
      const month = monthNames.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
      return { lo: monthIndex(Number(match[2]), month), hi: monthIndex(Number(match[2]), month) };
    }
    if (match[3]) return { lo: monthIndex(Number(match[3]), Number(match[4])), hi: monthIndex(Number(match[3]), Number(match[4])) };
    if (match[5]) return { lo: monthIndex(Number(match[6]), Number(match[5])), hi: monthIndex(Number(match[6]), Number(match[5])) };
    return { lo: monthIndex(Number(match[7]), 1), hi: monthIndex(Number(match[7]), 12) };
  });
}

function parseProfileDate(value: string | null | undefined): Range | undefined {
  const match = /^(\d{4})(?:-(0[1-9]|1[0-2]))?$/.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const year = Number(match[1]);
  return match[2] ? { lo: monthIndex(year, Number(match[2])), hi: monthIndex(year, Number(match[2])) }
    : { lo: monthIndex(year, 1), hi: monthIndex(year, 12) };
}

/** Compare a profile date range with an inclusive [lo, hi] window. */
function against(date: Range, window: Range): Outcome {
  if (date.lo >= window.lo && date.hi <= window.hi) return "eligible";
  if (date.hi < window.lo || date.lo > window.hi) return "ineligible";
  return "uncertain";
}

function rangeLabel(range: Range) {
  return range.lo === range.hi ? label(range.lo) : String(Math.floor(range.lo / 12));
}

function segments(text: string) {
  const out: Array<{ text: string; start: number; preferred: boolean }> = [];
  let preferredSection = false;
  for (const match of text.matchAll(/[^\n.!?;•]+(?:[.!?](?=\d)[^\n.!?;•]*)*/g)) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const start = match.index + raw.indexOf(trimmed);
    const before = text.slice(0, start);
    const lineStart = before.lastIndexOf("\n") + 1;
    const line = text.slice(lineStart, text.indexOf("\n", start) < 0 ? text.length : text.indexOf("\n", start)).trim();
    if (line.length < 70 && /^[A-Za-z' /&-]+:?$/.test(line)) {
      if (/\b(?:preferred|nice[- ]to[- ]have|bonus|desired)\b/i.test(line)) preferredSection = true;
      else if (/\b(?:requirements?|qualifications?|must[- ]have|you have|what you)/i.test(line)) preferredSection = false;
    }
    out.push({ text: trimmed, start, preferred: preferredSection });
  }
  return out;
}

const preferredWord = /\b(?:preferred|preferably|nice[- ]to[- ]have|bonus|a plus|is a plus|ideally|desired|optional)\b/i;

function unionMonths(spans: Range[]) {
  spans.sort((a, b) => a.lo - b.lo);
  let months = 0;
  let cursor = -Infinity;
  for (const span of spans) {
    const from = Math.max(span.lo, cursor);
    if (span.hi >= from) months += span.hi - from;
    cursor = Math.max(cursor, span.hi);
  }
  return months;
}

/**
 * Months of experience the profile documents, with unknown=true if a stint cannot be dated.
 * `months` is the conservative minimum the dates guarantee (a year-only start counts from
 * December, a year-only end up to January); `maxMonths` is the most they could allow
 * (start year from January, end year through December, inclusive).
 */
export function profileExperienceMonths(experiences: readonly object[] | undefined, now: Date) {
  if (!experiences) return { months: 0, maxMonths: 0, unknown: true };
  const nowIndex = monthIndex(now.getUTCFullYear(), now.getUTCMonth() + 1);
  const least: Range[] = [];
  const most: Range[] = [];
  let unknown = false;
  for (const item of experiences as Array<{ start?: string; end?: string | null }>) {
    const start = parseProfileDate(item.start);
    const end = item.end ? parseProfileDate(item.end) : { lo: nowIndex, hi: nowIndex };
    if (!start || !end) { unknown = true; continue; }
    if (end.hi >= start.lo) most.push({ lo: start.lo, hi: Math.min(end.hi + (end.hi > end.lo ? 1 : 0), nowIndex) });
    if (end.lo >= start.hi) least.push({ lo: start.hi, hi: Math.min(end.lo, nowIndex) });
  }
  return { months: unionMonths(least), maxMonths: unionMonths(most), unknown };
}

export interface RequiredExperience { months: number; quote: string }

/** Clauses of a sentence; a preference word only discounts the clause it appears in. */
function clauses(text: string) {
  const parts = text.split(/,|\s+(?:but|while|whereas|though|although)\s+/i);
  const out: Array<{ text: string; preferred: boolean }> = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const preferred = preferredWord.test(part);
    // A bare ", preferred" / ", a plus" has no number of its own and qualifies the clause before it.
    const bare = preferred && !/\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(part) &&
      part.replace(preferredWord, " ").split(/\s+/).filter((word) => !/^(?:is|are|be|a|an|and|but|or|if|not|\W*)$/i.test(word)).length === 0;
    if (bare && out.length) out[out.length - 1].preferred = true;
    else out.push({ text: part, preferred });
  }
  return out;
}

/** Strictest numeric experience requirement stated in the posting, ignoring preferences. */
export function requiredExperience(text: string): RequiredExperience | undefined {
  return experienceRules(text).best;
}

function experienceRules(text: string) {
  const mandatory = /\b(?:must|required|mandatory|minimum|at least|requires?)\b/i;
  const duration = /\b(?:years?|yrs?|months?|mos?|yoe|decades?)\b/i;
  const ambiguous = /\d+\.\d+|\b(?:more than|over|several|multiple|half|dozen|decades?)\b/i;
  let unresolved: string | undefined;
  let best: RequiredExperience | undefined;
  const pattern = new RegExp(`\\b${num}(?:\\s*\\+|\\s*(?:-|–|—|to)\\s*${num}\\s*\\+?|\\s+or\\s+more)?\\s*[-\\s]?(year|yr|month)s?['’]?\\b`, "gi");
  // "3 required" with the unit stated elsewhere in the sentence ("5 years preferred but 3 required").
  const bareRequired = new RegExp(`\\b${num}\\s*\\+?\\s+(?:is\\s+|are\\s+)?(?:required|minimum|mandatory|a must)\\b(?!\\s*[-\\s]?(?:year|yr|month))`, "gi");
  for (const segment of segments(text)) {
    if (segment.preferred && !mandatory.test(segment.text)) continue;
    const experience = /\b(?:experience|exp|yoe)\b/i.test(segment.text);
    const workDuration = /\b(?:years?|yrs?|months?)\s+(?:of\s+)?(?:working|building|developing|designing|managing|using|coding|programming|in|with|as|professional|industry|software|hands-on)\b/i;
    if (!experience && !workDuration.test(segment.text)) continue;
    if (/\b(?:we|our)\b/i.test(segment.text) && !/\b(?:you|candidates?|applicants?|must|requires?|required|minimum|at least|looking for|seeking)\b/i.test(segment.text)) continue;
    // A bare "3 required" borrows the unit stated elsewhere in the segment; with no unit it is not a duration.
    const unit = /\b(year|yr|month)s?\b/i.exec(segment.text)?.[1];
    const consider = (months: number, quote: string) => {
      if (months && (!best || months > best.months)) best = { months, quote };
    };
    for (const clause of clauses(segment.text)) {
      if (clause.preferred && !mandatory.test(clause.text)) continue;
      const positive = clause.text.replace(/\b(?:not required|no minimum)\b/gi, "");
      if (positive !== clause.text && !mandatory.test(positive)) continue;
      const matches = [...clause.text.matchAll(pattern)];
      if (duration.test(clause.text) && (ambiguous.test(clause.text) || !matches.length)) {
        unresolved ??= segment.text;
      }
      for (const match of matches) {
        consider(toNumber(match[1]) * (/^m/i.test(match[3]) ? 1 : 12), segment.text);
      }
      for (const match of unit ? clause.text.matchAll(bareRequired) : []) {
        consider(toNumber(match[1]) * (/^m/i.test(unit!) ? 1 : 12), segment.text);
      }
    }
  }
  return { best, unresolved };
}

function enrolledStatus(education: Profile["education"], nowIndex: number): { enrolled: Outcome; grad?: Range } {
  const entries = education.map((entry) => ({ start: parseProfileDate(entry.start), end: entry.end ? parseProfileDate(entry.end) : null }));
  const dated = entries.flatMap(({ end }) => end ? [end] : []);
  const grad = dated.length ? dated.reduce((a, b) => (b.hi > a.hi ? b : a)) : undefined;
  const current = entries.some(({ start, end }) => (end === null ? start !== undefined : end !== undefined && end.hi >= nowIndex) && (!start || start.lo <= nowIndex));
  if (current) return { enrolled: "eligible", grad };
  return { enrolled: grad ? "ineligible" : "uncertain", grad };
}

export function checkRequirements(
  text: string,
  input: { education: Profile["education"]; experiences?: readonly object[] },
  now = new Date(),
): { outcome: Outcome; findings: Finding[]; hold?: Finding } {
  const findings: Finding[] = [];
  const nowIndex = monthIndex(now.getUTCFullYear(), now.getUTCMonth() + 1);
  const { enrolled, grad } = enrolledStatus(input.education, nowIndex);
  const gradLabel = grad ? rangeLabel(grad) : undefined;

  const { best: required, unresolved } = experienceRules(text);
  if (unresolved) findings.push({
    criterion: "experience_years", outcome: "uncertain", source_quote: unresolved,
    detail: "experience duration needs review",
  });
  if (required) {
    const { months, maxMonths, unknown } = profileExperienceMonths(input.experiences, now);
    const years = (value: number) => (value / 12).toFixed(1).replace(/\.0$/, "");
    // Year-only profile dates make the span a range: meeting the requirement only at the maximum is uncertain.
    const outcome: Outcome = months >= required.months ? "eligible"
      : unknown || maxMonths >= required.months ? "uncertain" : "ineligible";
    findings.push({
      criterion: "experience_years", outcome, source_quote: required.quote,
      detail: outcome === "uncertain"
        ? unknown ? `profile experience dates unavailable; posting requires ${years(required.months)}y`
          : `profile experience between ${years(months)}y and ${years(maxMonths)}y (year-only dates); posting requires ${years(required.months)}y`
        : `profile experience ${years(months)}y ${outcome === "eligible" ? ">=" : "<"} required ${years(required.months)}y`,
    });
  }

  // Where in the posting each audience finding was found, so alternatives can be recombined below.
  const positions = new Map<Finding, number>();
  let at = 0;
  const add = (criterion: Finding["criterion"], outcome: Outcome, detail: string, source_quote: string) => {
    const finding = { criterion, outcome, detail, source_quote };
    positions.set(finding, at);
    findings.push(finding);
  };
  const gradCue = /\b(?:graduating|expected graduation|graduation(?: date| year)?|grad date|graduated(?!\s+within)|(?:will|to|must) graduate|graduates?\s+(?:between|by|before|after|in|from|no|on))\b[^\n.;!?]{0,100}/gi;
  for (const match of text.matchAll(gradCue)) {
    at = match.index;
    const quote = match[0].trim().replace(/[,\s]+$/, "");
    const dates = parseDates(quote);
    const word = /\b(between|from|by|before|after|during|in|within)\b/i.exec(quote.replace(/^\S+\s+/, ""))?.[1]?.toLowerCase();
    const timing = /\b(?:must|spring|summer|fall|winter|prior|later|earlier|next|last)\b/i;
    if (!dates.length && !word && !timing.test(quote)) continue;
    let window: Range | undefined;
    if (/\b(?:spring|summer|fall|winter|earlier|later|prior|not)\b/i.test(quote) || dates.length > 2) {
      add("graduation_window", "uncertain", "graduation boundary needs review", quote);
      continue;
    }
    if (dates.length === 2 && (word === "between" || word === "from" || /(?:-|–|—|\bto\b|\bthrough\b|\band\b)/i.test(quote))) window = { lo: dates[0].lo, hi: dates[1].hi };
    else if (dates.length === 1 && (word === "by" || word === "before")) window = { lo: -Infinity, hi: word === "before" ? dates[0].lo - 1 : dates[0].hi };
    else if (dates.length === 1 && word === "after") window = { lo: dates[0].hi + 1, hi: Infinity };
    else if (dates.length === 1 && (word === "in" || word === "during")) window = dates[0];
    if (!window || window.lo > window.hi) { add("graduation_window", "uncertain", "graduation window in posting could not be parsed", quote); continue; }
    const windowLabel = `${Number.isFinite(window.lo) ? label(window.lo) : ""}..${Number.isFinite(window.hi) ? label(window.hi) : ""}`;
    if (!grad) { add("graduation_window", "uncertain", `profile graduation date missing; window ${windowLabel}`, quote); continue; }
    const outcome = against(grad, window);
    add("graduation_window", outcome, `profile grad ${gradLabel} ${outcome === "eligible" ? "inside" : outcome === "ineligible" ? "outside" : "partly overlaps"} window ${windowLabel}`, quote);
  }

  // A date preceding the audience noun is outside the forward-looking window parser.
  for (const match of text.matchAll(/\b(?:20\d\d|spring|summer|fall|winter)\s+(?:college\s+)?(?:graduates?|grads?|graduation|graduating class)\b/gi)) {
    at = match.index;
    add("graduation_class", "uncertain", "graduation cohort needs review", match[0]);
  }

  for (const match of text.matchAll(/\bclass of (\d{4})(?:\s*(?:,|\/|or|and)\s*(?:the )?(?:class of )?(\d{4}))*/gi)) {
    at = match.index;
    const years = [...match[0].matchAll(/\d{4}/g)].map((item) => Number(item[0]));
    if (!grad) { add("graduation_class", "uncertain", `profile graduation date missing; class of ${years.join("/")}`, match[0]); continue; }
    const inClass = years.some((year) => grad.lo >= monthIndex(year, 1) && grad.hi <= monthIndex(year, 12));
    const straddles = !inClass && years.some((year) => grad.lo <= monthIndex(year, 12) && grad.hi >= monthIndex(year, 1));
    add("graduation_class", inClass ? "eligible" : straddles ? "uncertain" : "ineligible",
      `profile grad ${gradLabel} ${inClass ? "in" : straddles ? "may be in" : "not in"} class of ${years.join("/")}`, match[0]);
  }

  const recency = /\b(?:recent (?:graduates?|grads?)|(?:graduated|graduates?)\s+within)\b[^\n.;!?]{0,80}/gi;
  for (const match of text.matchAll(recency)) {
    at = match.index;
    const quote = match[0].trim().replace(/[,\s]+$/, "");
    const span = new RegExp(`within\\s+(?:the\\s+(?:last|past)\\s+)?${num}\\s+(month|year)s?`, "i").exec(quote);
    if (!span) { add("graduation_recency", "uncertain", "recent-graduate window not stated numerically", quote); continue; }
    const limit = toNumber(span[1]) * (/^y/i.test(span[2]) ? 12 : 1);
    if (!grad) { add("graduation_recency", "uncertain", `profile graduation date missing; within ${limit}mo`, quote); continue; }
    const outcome: Outcome = grad.hi >= nowIndex ? "uncertain" : nowIndex - grad.hi <= limit ? "eligible" : "ineligible";
    add("graduation_recency", outcome,
      outcome === "uncertain" ? `profile grad ${gradLabel} not yet reached; within ${limit}mo`
        : `profile grad ${gradLabel} ${outcome === "eligible" ? "within" : "beyond"} ${limit}mo`, quote);
  }

  for (const match of text.matchAll(/\b(?:currently enrolled|must be (?:a )?(?:currently )?enrolled|current(?:ly)? (?:a )?student)\b[^\n.;!?]{0,60}/gi)) {
    at = match.index;
    const quote = match[0].trim().replace(/[,\s]+$/, "");
    add("enrollment", enrolled, enrolled === "eligible" ? "profile enrolled" : enrolled === "ineligible"
      ? `profile grad ${gradLabel} already passed` : "profile enrollment unknown", quote);
  }

  // Audience alternatives joined by "or"/"either" are best-of, not cumulative: "currently enrolled or recent graduates".
  const ranked: Outcome[] = ["eligible", "uncertain", "ineligible"];
  const audience = findings.filter((finding) => positions.has(finding)).sort((a, b) => positions.get(a)! - positions.get(b)!);
  const groups: Finding[][] = [];
  for (const finding of audience) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    // A class list ("2026 or 2028") has its own "or"; only the text after it can join two requirements.
    const from = previous ? positions.get(previous)! + (previous.criterion === "graduation_class" ? previous.source_quote.length : 0) : 0;
    const between = previous ? text.slice(from, positions.get(finding)!) : "";
    if (group && /\b(?:or|either)\b/i.test(between) && !/[.;!?\n]/.test(between)) group.push(finding);
    else groups.push([finding]);
  }
  for (const group of groups) {
    if (group.length < 2) continue;
    const best = group.reduce((a, b) => ranked.indexOf(b.outcome) < ranked.indexOf(a.outcome) ? b : a).outcome;
    const keep = best === "ineligible" ? group : [group.find((finding) => finding.outcome === best)!];
    for (const finding of group) if (!keep.includes(finding)) findings.splice(findings.indexOf(finding), 1);
  }

  const order: Outcome[] = ["ineligible", "uncertain"];
  for (const outcome of order) {
    const hold = findings.find((finding) => finding.outcome === outcome);
    if (hold) return { outcome, findings, hold };
  }
  return { outcome: "eligible", findings };
}

/** The deciding criterion and verbatim quote for a hold, or a null quote when the posting states none. */
export function deriveHold(opportunity: Opportunity, hold: Hold | undefined, reason: string | undefined): Hold | undefined {
  if (opportunity.eligibility === "eligible" && !opportunity.anomalies.length) return undefined;
  if (hold) return hold;
  const match = (claim: string) => reason ? claim === reason : /^(?:Applicant |Required fee exceeds |Minors are excluded)/.test(claim);
  const found = opportunity.reasons.filter(({ claim }) => match(claim)).at(-1);
  if (found) return { criterion: found.claim, detail: found.claim, source_quote: found.source_quote };
  return { criterion: reason ?? "eligibility could not be confirmed", detail: reason ?? "no deciding criterion stated in the posting", source_quote: null };
}

/** Postings whose stated experience (or seniority-only title) exceeds the profile rank below those that fit. */
export function exceedsExperience(
  posting: { title: string; description?: string },
  experiences: readonly object[] | undefined,
  now = new Date(),
): boolean {
  if (!experiences) return false;
  const { maxMonths: months } = profileExperienceMonths(experiences, now);
  const required = requiredExperience(posting.description ?? "");
  if (required && required.months > months) return true;
  return months < 36 && /\b(?:senior|sr\.?|staff|principal|director|head of|vp)\b/i.test(posting.title);
}
