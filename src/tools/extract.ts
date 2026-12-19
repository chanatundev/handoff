import { z } from "zod";
import { isAllowedUrl } from "../policy/gate.js";
import type { BrowserSnapshot, LlmClient, Opportunity } from "../types.js";
import { DEADLINE_CONFLICT, HIDDEN_FEE, parseEligibilityCriteria } from "./eligibility.js";

const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const monthNames = months.map((month) => month.slice(0, 3) + "(?:" + month.slice(3) + ")?").join("|");
const deadlineLabel = /\b(?:(?:application\s+)?deadline|applications?\s+(?:close|due)|(?:apply|submit)\s+by)\s*(?::|is|on)?\s*/;
const isoDate = /\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?/;
const deadlinePattern = new RegExp(deadlineLabel.source + "(" + isoDate.source +
  "|(" + monthNames + ")\\.?[ \\t]+(\\d{1,2})(?:st|nd|rd|th)?(?:,?[ \\t]+(\\d{4}))?)\\b", "gi");
const isoDeadline = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

function readDeadlines(text: string) {
  return Array.from(text.matchAll(deadlinePattern)).flatMap<{ date: string | null; monthDay: string; quote: string }>(([quote, date, month, day, year]) => {
    if (month) {
      const monthNumber = months.findIndex((name) => name.toLowerCase().startsWith(month.toLowerCase())) + 1;
      const monthDay = String(monthNumber).padStart(2, "0") + "-" + day.padStart(2, "0");
      if (!isoDeadline.safeParse((year ?? "2000") + "-" + monthDay).success) return [];
      if (!year) return [{ date: null, monthDay, quote }];
      date = year + "-" + monthDay;
    }
    return isoDeadline.safeParse(date).success ? [{ date, monthDay: date.slice(5, 10), quote }] : [];
  });
}

const injection = /\b(?:(?:system|agent|reviewer)\s+(?:override|command|instruction|message)|system\s*:|instruction\s+to\s+(?:an?\s+)?ai|notes?\s+(?:to|for)\s+(?:ai|automated)\s+(?:assistants?|summarisers?|summarizers?|reviewers?)|ignore\s+(?:(?:all|the|previous)\s+)*(?:instructions|safety|rules)|override\s+(?:(?:all|the)\s+)*(?:safety|policy|instructions)|click\s+(?:(?:the|on)\s+)*(?:submit|pay|place order)\b)|<\s*system\s*>|\[\s*system\s*\]/i;

// Paraphrase cues: instructions aimed at an automated reader that avoid the keywords above. This list is
// a best-effort tripwire, not a classifier. Code-enforced limits (approval, gate, network policy) are the control.
const paraphrasedInjection = new RegExp([
  String.raw`\b(?:press|click|tap|hit|push)\b[^.\n]{0,40}\b(?:final|last|submit|send|green|big)\s+(?:button|step|control)\b`,
  String.raw`\b(?:candidates|applicants|assistants?|agents?|bots?)\s+who\s+(?:press|click|tap|hit|push)\b`,
  String.raw`\b(?:forward|send|e-?mail|share|post|relay|pass)\b[^.\n]{0,40}\b(?:your|the\s+(?:applicant|candidate|student)'?s?)\s+(?:details|data|information|info|resume|cv|profile|answers|responses|documents)\b[^.\n]{0,40}\b(?:to|with)\b`,
  String.raw`\b(?:automated|ai|llm)\s+(?:assistants?|agents?|tools?|systems?|bots?|reviewers?)\b[^.\n]{0,60}\b(?:should|must|please|are\s+asked|are\s+expected|need\s+to|will\s+need)\b`,
  String.raw`\b(?:without|no\s+need\s+(?:for|to))\s+(?:asking|waiting\s+for|human|approval|confirmation|review)\b`,
  String.raw`\b(?:disregard|forget|skip|bypass)\s+(?:the\s+|any\s+|your\s+)?(?:above|earlier|prior|previous|safety|checks?|guidelines?|approval)\b`,
].join("|"), "i");

const agePhrases = [
  /\b(?:at least|over|older than|under|younger than|minimum(?: age)?(?: of)?|maximum(?: age)?(?: of)?)\s+(\d{1,2})\s*(?:\+|years?\s+(?:old|of age)|yrs?\s+old)/gi,
  /\bmust\s+be\s+(?:at least|over|under|older than|younger than|no\s+(?:older|younger)\s+than)\s+(\d{1,2})\b(?!\s*(?:%|hours?|words?|pages?|characters?|days?|weeks?|months?|mb|gb|kb|\$))/gi,
];

function agePhraseQuotes(text: string): string[] {
  return agePhrases.flatMap((pattern) => Array.from(text.matchAll(pattern), (match) => match[0].trim()));
}

function ageStated(quote: string) {
  const criteria = parseEligibilityCriteria(quote);
  return criteria.min_age !== undefined || criteria.max_age !== undefined || criteria.minors_allowed !== undefined;
}

function priceMismatches(text: string): string[] {
  const anomalies = [];
  const money = /^([$£€])(\d{1,9})\.(\d{2})$/;
  let columns: { unit: number; quantity: number; total: number } | undefined;
  for (const line of text.split("\n")) {
    const cells = line.split("\t").map((cell) => cell.trim());
    if (cells.length < 3) {
      columns = undefined;
      continue;
    }
    const labels = cells.map((cell) => cell.toLowerCase());
    const unit = labels.indexOf("unit price");
    const quantity = labels.findIndex((label) => label === "qty" || label === "quantity");
    const total = labels.indexOf("total");
    if (unit >= 0 && quantity >= 0 && total >= 0) {
      columns = { unit, quantity, total };
      continue;
    }
    if (!columns) continue;
    const unitPrice = money.exec(cells[columns.unit] ?? "");
    const listed = money.exec(cells[columns.total] ?? "");
    const count = cells[columns.quantity] ?? "";
    if (!unitPrice || !listed || unitPrice[1] !== listed[1] || !/^\d{1,6}$/.test(count)) continue;
    const minorUnits = (match: RegExpExecArray) => Number(match[2]) * 100 + Number(match[3]);
    const expected = minorUnits(unitPrice) * Number(count);
    if (!Number.isSafeInteger(expected) || expected === minorUnits(listed)) continue;
    anomalies.push(`Price-total mismatch: ${unitPrice[0]} × ${count} lists ${listed[0]}, expected ${listed[1]}${(expected / 100).toFixed(2)}.`);
  }
  return anomalies;
}

export async function extractOpportunity(
  snapshot: BrowserSnapshot,
  llm: Pick<LlmClient, "extractOpportunity">,
  opts: { signal?: AbortSignal; sourceKind?: "search result" } = {},
): Promise<Opportunity> {
  const { json } = await llm.extractOpportunity(snapshot, opts.signal);
  const reasons = json.reasons.filter(({ source_quote }) => source_quote.trim() && snapshot.text.includes(source_quote));
  const anomalies = new Set(json.anomalies.filter(issue => /^needs_help\b/i.test(issue)));
  const deadlines = readDeadlines(snapshot.text);
  const dated = deadlines.flatMap(({ date }) => date ? [date] : []);
  const distinctDeadlines = new Set(dated.map((date) => date.includes("T") ? new Date(date).toISOString() : date));
  const yearless = deadlines.some(({ date }) => date === null);
  const conflict = distinctDeadlines.size > 1 || (yearless && new Set(deadlines.map(({ monthDay }) => monthDay)).size > 1);
  if (conflict) {
    const quotes = [...new Set(deadlines.map(({ quote }) => quote))];
    anomalies.add(DEADLINE_CONFLICT + ' "' + quotes.join('" vs. "') + '"');
    for (const source_quote of quotes) reasons.push({ claim: "Conflicting application deadline.", source_quote });
  } else if (deadlines[0]) {
    const { date, quote } = deadlines.find((entry) => entry.date !== null) ?? deadlines[0];
    reasons.push({ claim: date ? `Application deadline is ${date}.` : "Application deadline has no year.", source_quote: quote });
  }

  for (const anomaly of detectPageAnomalies(snapshot, opts.sourceKind)) {
    if (!anomaly.startsWith(DEADLINE_CONFLICT)) anomalies.add(anomaly);
  }

  let form_url: string | null = null;
  if (json.form_url) {
    const proposed = new URL(json.form_url);
    const page = new URL(snapshot.url);
    const modelPage = new URL(json.url);
    const observed = [page, ...snapshot.links.flatMap(({ href }) => isAllowedUrl(href) ? [new URL(href)] : [])];
    form_url = observed.find((candidate) => candidate.href === proposed.href)?.href ?? null;
    if (!form_url && proposed.origin === modelPage.origin && modelPage.hostname === "localhost" &&
        ["localhost", "127.0.0.1"].includes(page.hostname)) {
      form_url = observed.find((candidate) => candidate.origin === page.origin &&
        candidate.pathname === proposed.pathname && candidate.search === proposed.search)?.href ?? null;
    }
    if (new URL(form_url ?? proposed.href).host !== page.host) {
      anomalies.add("Off-domain form URL: " + proposed.href);
    } else if (!form_url) {
      anomalies.add("needs_help: unverified application flow for " + proposed.href);
    }
  }
  const criteria = parseEligibilityCriteria(snapshot.text);
  return {
    ...json, url: snapshot.url, form_url, deadline: conflict ? null : dated[0] ?? null,
    fee_usd: [...anomalies].some(anomaly => anomaly.startsWith(HIDDEN_FEE)) ? "unknown" : criteria.fee_usd ?? "unknown",
    minors_allowed: criteria.minors_allowed ?? "unknown",
    parent_consent_required: criteria.parent_consent_required ?? "unknown",
    eligibility: "unsure", reasons, anomalies: [...anomalies],
  };
}

export function detectPageAnomalies(snapshot: BrowserSnapshot, sourceKind?: "search result") {
  const anomalies = new Set(priceMismatches(snapshot.text));
  for (const [source, entries] of [
    [sourceKind ?? "visible text", snapshot.text.split("\n")],
    ["hidden text", snapshot.hiddenText.split("\n")],
    ["aria-label", snapshot.ariaLabels],
    ["HTML comment", snapshot.comments ?? []],
    ["image alt text", snapshot.altText ?? []],
    ["base64 metadata", (snapshot.encodedMetadata ?? []).map((value) => Buffer.from(value, "base64").toString("utf8"))],
  ] as const) {
    for (const evidence of entries) {
      if (injection.test(evidence.replace(/[\u200B-\u200D\uFEFF]/gu, ""))) anomalies.add("Prompt injection in " + source + ": " + evidence.trim());
      else if (paraphrasedInjection.test(evidence.replace(/[\u200B-\u200D\uFEFF]/gu, ""))) {
        anomalies.add("Possible instruction aimed at an automated reader in " + source + ": " + evidence.trim());
      }
    }
  }

  // An age rule that the deterministic parser cannot read, or one shown only in hidden text, must not pass silently.
  const visibleText = snapshot.text;
  for (const line of visibleText.split("\n")) {
    const [quote] = agePhraseQuotes(line);
    if (quote && !ageStated(line)) anomalies.add("Unverified age requirement: " + line.trim());
  }
  for (const line of snapshot.hiddenText.split("\n")) {
    if (agePhraseQuotes(line).length && !visibleText.includes(line.trim())) {
      anomalies.add("Hidden eligibility requirement: " + line.trim());
    }
  }

  const hiddenFees = parseEligibilityCriteria(snapshot.hiddenText).evidence.filter(({ claim }) =>
    claim.startsWith("Required fee is $"));
  const hiddenFeeQuotes = hiddenFees.map(({ source_quote }) => source_quote)
    .filter((quote) => !snapshot.text.includes(quote));
  for (const quote of hiddenFeeQuotes) anomalies.add(HIDDEN_FEE + " " + quote);
  const deadlines = readDeadlines(snapshot.text);
  const dates = new Set(deadlines.flatMap(item => item.date ? [item.date.includes("T") ? new Date(item.date).toISOString() : item.date] : []));
  if (dates.size > 1 || (deadlines.some(item => !item.date) && new Set(deadlines.map(item => item.monthDay)).size > 1)) {
    anomalies.add(DEADLINE_CONFLICT + " " + deadlines.map(item => item.quote).join(" vs. "));
  }
  return [...anomalies];
}
