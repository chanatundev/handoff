import { month } from "../types.js";
import type { AnswerEntry, BrowserField, BrowserSnapshot, Profile } from "../types.js";

export const fieldLabel = (field: BrowserField) =>
  (["checkbox", "radio"].includes(field.type) ? field.groupLabel || field.label : field.label || field.groupLabel || "")
    .replace(/[✱*]$/, "").trim();
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
export const demographic = (field: BrowserField) =>
  /\b(?:eeo|demographic|equal opportunity|gender|ethnicity|race|disability|veteran|pronouns|sexual orientation|sex|self identification)\b/i
    .test(normalize([field.name, field.id, field.label, field.groupLabel].join(" ")));
export const authorization = (field: BrowserField) =>
  /consent|\bi (?:agree|accept|certify|acknowledge|authorize)\b|accept.*terms|signature|privacy.*acknowledg/i
    .test([field.name, field.id, field.label, field.groupLabel].join(" "));
export const decline = (label: string) => /(?:decline|do not (?:wish|want)|prefer not|choose not|don't wish|don’t wish)/i.test(label);

export function answerEntries(entries: AnswerEntry[], opportunity?: string) {
  return entries.filter(entry => entry.opportunity === null ||
    (opportunity !== undefined && normalize(entry.opportunity) === normalize(opportunity)));
}

export function findAnswer(entries: AnswerEntry[], question: string, opportunity?: string) {
  const matches = answerEntries(entries, opportunity).filter(entry =>
    entry.id === question || normalize(entry.question) === normalize(question));
  return matches.find(entry => entry.opportunity !== null) ?? matches[0];
}

export function matchingOption(field: BrowserField, value: string) {
  return field.options?.find(option => option.value && [option.value, option.label].some(text => normalize(text) === normalize(value)))?.value;
}

export function profileMapping(snapshot: BrowserSnapshot, profile: Profile, links: Record<string, string>) {
  const [first, ...last] = profile.full_name.trim().split(/\s+/);
  const education = profile.education[0];
  const degreeNames: Record<string, string> = { "B.S.": "Bachelor's Degree", "B.A.": "Bachelor's Degree", "M.S.": "Master's Degree" };
  const monthName = (value?: string) => month.safeParse(value).success
    ? new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(value + "-01T00:00:00Z"))
    : undefined;
  const facts: [RegExp, string | undefined][] = [
    [/^(?:first|given|preferred first) name$/, first],
    [/^(?:last|family|sur) ?name$/, last.join(" ")],
    [/^(?:full )?name$/, profile.full_name],
    [/^e ?mail(?: address)?$/, profile.email],
    [/^(?:mobile |telephone )?phone(?: number)?$/, profile.phone],
    [/^(?:current |home )?location$/, profile.location],
    [/^(?:school|university|college|school name)$/, profile.education[0]?.school ?? profile.school],
    [/^(?:major|field of study|discipline)$/, profile.education[0]?.field],
    [/^degree$/, education && (degreeNames[education.degree] ?? education.degree)],
    [/^start date month$/, monthName(education?.start)],
    [/^end date month$/, monthName(education?.end ?? undefined)],
    [/^start date year$/, education?.start.slice(0, 4)],
    [/^end date year$/, education?.end?.slice(0, 4)],
    [/^country$/, profile.phone.startsWith("+1 ") && /, [A-Z]{2}$/.test(profile.location) ? "United States" : undefined],
    [/^(?:urls )?linkedin(?: url| profile)?$/, links.linkedin],
    [/^(?:urls )?github(?: url| profile)?$/, links.github],
    [/^(?:urls )?portfolio(?: url)?$/, links.portfolio],
    [/^(?:personal )?website(?: url)?$/, links.website],
  ];
  return snapshot.fields.flatMap(field => {
    if (field.disabled || field.hidden || authorization(field) || demographic(field)) return [];
    const value = field.type === "file" && /resume|\bcv\b/i.test([field.label, field.name, field.id].join(" "))
      ? profile.attachment_path : facts.find(([pattern]) =>
        [field.name, field.id, field.label].some(text => text && pattern.test(normalize(text))))?.[1];
    const mapped = value && (field.type === "select" ? matchingOption(field, value) : value);
    return mapped ? [{ selector: field.selector, value: mapped }] : [];
  });
}
