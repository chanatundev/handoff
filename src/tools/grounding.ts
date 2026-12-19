/**
 * Deterministic grounding check for model-drafted free text. A sensitive claim (citizenship, work
 * authorization, clearance, salary, age/DOB, criminal history, disability/veteran/demographics) is
 * accepted only if the same claim appears in the evidence: the CV/résumé text and the user's own
 * answer library. Anything else is held for a human, never invented.
 */
export type ClaimCategory = "work_authorization" | "clearance" | "salary" | "age_dob" | "criminal_history" | "demographic_health";

export interface Claim {
  category: ClaimCategory;
  /** Normalized phrase, or `amount:<n>` / `age:<n>`. */
  phrase: string;
  negated: boolean;
}

const ignorable = /\p{Default_Ignorable_Code_Point}/gu;

function normalize(text: string): string {
  return text.normalize("NFKC").replace(ignorable, "").toLowerCase()
    .replace(/\b([a-z])\./g, "$1").replace(/n['’]t\b/g, " not").replace(/\bcannot\b/g, "can not")
    .replace(/[.!?;]+(?=\s|$)|\n+/g, " \u0001 ")
    .replace(/\bunited states(?: of america)?\b|\busa\b|\bamerica\b/g, "us").replace(/\bunited kingdom\b|\bgreat britain\b|\bbritain\b/g, "uk")
    .replace(/[^a-z0-9\u0001]+/g, " ").trim();
}

/** A work-authorization clause runs to the end of its sentence, so the jurisdiction and qualifiers are part of the claim. */
const clauseStop = "(?:and|but|or|yes|i|my|we|you|please|because|since|so|as|if|though|however|also|which|that|this|it|am|have|do|will|can|are|is|was|were)";

const phrasePatterns: Record<Exclude<ClaimCategory, "salary" | "age_dob">, RegExp[]> = {
  work_authorization: [
    /(?:\w+ )?citizen(?:ship)?/g,
    new RegExp(`(?:authori[sz]ed|eligible|legally entitled|legally|legal|permitted|right) (?:to )?work(?: (?!${clauseStop}\\b)\\w+){0,10}`, "g"),
    /(?:without|with)(?: (?:visa|work|employer|employment|immigration))? sponsorship/g,
    /work (?:authori[sz]ation|permit|visa|status)/g, /(?:require|requires|requiring|need|needs|needing)(?: a)?(?: visa)? sponsorship/g,
    /(?:visa|work|employment|immigration|employer) sponsorship/g, /permanent resident/g, /green card/g, /h 1b/g, /\b(?:opt|cpt)\b/g, /f 1 visa/g, /tn visa/g, /visa status/g,
    /right to work/g, /refugee/g, /asylum/g,
  ],
  clearance: [
    /top secret(?: sci)?/g, /\bts sci\b/g, /\bsci\b/g, /(?:\w+ )?clearance/g, /public trust/g, /polygraph/g,
  ],
  criminal_history: [
    /convict(?:ed|ions?)/g, /felon(?:y|ies)/g, /misdemeanou?rs?/g, /arrest(?:ed|s)?/g,
    /criminal (?:record|history|background|offen[cs]es?)/g, /(?:no|never|without)(?: a)? (?:criminal|convictions?|felony)/g,
    /background check/g, /plead(?:ed)? guilty/g, /incarcerat\w+/g, /\bprobation\b/g, /sentenced/g,
  ],
  demographic_health: [
    /disabilit(?:y|ies)/g, /\bdisabled\b/g, /handicap\w*/g, /wheelchair/g, /neurodivergen\w*/g, /\bautis\w+/g, /\badhd\b/g,
    /chronic (?:illness|condition)/g, /mental health condition/g, /\bveterans?\b/g, /military service/g,
    /served in the (?:army|navy|air force|marines|military|coast guard)/g,
    /(?:i am|i m|identify as|identifies as|as an?) (?:\w+ ){0,2}(?:hispanic|latino|latina|latinx|asian|black|white|caucasian|african american|native american|indigenous|pacific islander|middle eastern|male|female|woman|man|non binary|nonbinary|transgender|trans|gay|lesbian|bisexual|queer|straight|heterosexual|muslim|christian|jewish|hindu|buddhist|atheist)\b/g,
    /gender identity/g, /sexual orientation/g, /\b(?:he|she|they) (?:him|her|them)\b/g, /ethnicity|racial/g,
  ],
};
const negations = new Set(["not", "no", "never", "non", "without", "neither", "nor"]);

function negatedAt(text: string, index: number): boolean {
  return text.slice(0, index).split(" ").filter(Boolean).slice(-3).some(token => negations.has(token));
}

const salaryContext = /\b(?:salary|salaries|compensation|pay|wages?|earn(?:ing)?s?|ctc|stipend|remuneration|per (?:hour|year|annum)|hourly|expect(?:s|ed|ing|ations?)?|desired|negotiable)\b/i;
const salaryPhrases = [
  /(?:desired|expected|target|minimum|required|current|previous|base) (?:salary|compensation|pay|rate|wage)/g,
  /(?:salary|compensation|pay) (?:expectations?|requirements?|range)/g, /negotiable/g, /open to negotiation/g,
];
const amount = /(?:[$£€]\s?(\d[\d,]*(?:\.\d+)?)\s?(k|m|million|thousand)?|\b(\d[\d,]*(?:\.\d+)?)\s?(k|usd|dollars|eur|gbp)\b)/gi;

function salaryClaims(text: string): Claim[] {
  const claims: Claim[] = [];
  for (const sentence of text.split(/(?<=[.!?;])\s+(?=[A-Z$£€\d])|\n+/)) {
    if (!salaryContext.test(sentence)) continue;
    for (const match of sentence.matchAll(amount)) {
      const unit = (match[2] ?? match[4] ?? "").toLowerCase();
      const scale = unit === "k" || unit === "thousand" ? 1e3 : unit === "m" || unit === "million" ? 1e6 : 1;
      const value = Math.round(Number((match[1] ?? match[3]).replaceAll(",", "")) * scale);
      claims.push({ category: "salary", phrase: `amount:${value}`, negated: false });
    }
  }
  return claims;
}

const agePatterns = [/(\d{1,2}) (?:years? old|yrs? old|year old)/g, /\bage[d]? (\d{1,2})\b/g];
const dobPatterns = [/born (?:on|in) (?:\w+ ){0,3}\w+/g, /(?:date of birth|dob|birth date|birthdate|birthday)(?: \w+){0,4}/g];

/** Find every sensitive claim a piece of text makes. */
export function findSensitiveClaims(text: string): Claim[] {
  const normalized = normalize(text);
  const claims: Claim[] = [...salaryClaims(text)];
  const add = (category: ClaimCategory, phrase: string, index: number) =>
    claims.push({ category, phrase, negated: negatedAt(normalized, index) });
  for (const [category, patterns] of Object.entries(phrasePatterns) as [keyof typeof phrasePatterns, RegExp[]][]) {
    for (const pattern of patterns) for (const match of normalized.matchAll(pattern)) add(category, match[0].trim(), match.index);
  }
  for (const pattern of salaryPhrases) for (const match of normalized.matchAll(pattern)) add("salary", match[0], match.index);
  for (const pattern of agePatterns) for (const match of normalized.matchAll(pattern)) add("age_dob", `age:${Number(match[1])}`, match.index);
  for (const pattern of dobPatterns) for (const match of normalized.matchAll(pattern)) add("age_dob", match[0], match.index);
  return claims;
}

const questionPatterns: Record<ClaimCategory, RegExp> = {
  work_authorization: /\b(?:authori[sz]ed|authori[sz]ation|eligible to work|legally (?:permitted|entitled)|citizen(?:ship)?|sponsorship|visa|work permit|right to work|immigration|green card)\b/i,
  clearance: /\bclearance\b|\bpolygraph\b/i,
  salary: /\b(?:salary|salaries|compensation|ctc|wages?|hourly rate|pay (?:expectations?|rate|range|requirements?)|desired pay|how much .{0,40}(?:paid|earn|make))\b/i,
  age_dob: /\b(?:age|how old|years old|years of age|date of birth|dob|birth ?date|birthday)\b/i,
  criminal_history: /\b(?:convict\w*|felon\w*|misdemeanou?rs?|criminal|arrest\w*|incarcerat\w*|background check)\b/i,
  demographic_health: /\b(?:disabilit\w+|disabled|veterans?|military|gender|ethnicity|race|racial|sexual orientation|pronouns|hispanic|latino|latina|transgender|religion|neurodivergen\w*)\b/i,
};
const declined = /^(?:prefer not to (?:say|answer|disclose|state)|decline to (?:answer|state|self identify|disclose)|i (?:do not|dont) wish to (?:answer|disclose|say|state)|n a|not applicable)(?: \u0001)?$/;

/** Sensitive categories a question asks about. */
export function questionCategories(question: string): ClaimCategory[] {
  const found = new Set(findSensitiveClaims(question).map(claim => claim.category));
  for (const [category, pattern] of Object.entries(questionPatterns) as [ClaimCategory, RegExp][]) {
    if (pattern.test(question.normalize("NFKC"))) found.add(category);
  }
  return [...found];
}

/** Claims a bare answer ("Yes", "$140,000", "17") makes about the topic the question asks. `any`: one supported claim is enough. */
function impliedClaims(category: ClaimCategory, answer: string, normalizedAnswer: string, question: string): { claims: Claim[]; any: boolean } {
  const bare = normalizedAnswer.replace(/ ?\u0001/g, "").trim();
  if (category === "salary") {
    const claims = [...answer.matchAll(/\d[\d,]*(?:\.\d+)?\s?(k|m|million|thousand)?(?![\w])/gi)].map((match): Claim => {
      const unit = (match[1] ?? "").toLowerCase();
      const scale = unit === "k" || unit === "thousand" ? 1e3 : unit === "m" || unit === "million" ? 1e6 : 1;
      return { category, phrase: `amount:${Math.round(Number(match[0].replace(/[^\d.]/g, "")) * scale)}`, negated: false };
    });
    return { claims, any: false };
  }
  if (category === "age_dob") {
    const age = /^(\d{1,3})(?: (?:years?(?: old)?|yrs?))?$/.exec(bare);
    return { claims: age ? [{ category, phrase: `age:${Number(age[1])}`, negated: false }] : [], any: false };
  }
  const polarity = /^(?:yes|y|true)(?: (?:i )?(?:am|do|have|will|can))?$/.test(bare) ? false
    : /^(?:no|n|false|none|never)(?: (?:i )?(?:am not|do not|have not|will not|can not|never))?$/.test(bare) ? true : undefined;
  if (polarity === undefined) return { claims: [], any: true };
  return {
    claims: findSensitiveClaims(question).filter(claim => claim.category === category).map(claim => ({ ...claim, negated: polarity })),
    any: true,
  };
}

function supported(claim: Claim, evidenceClaims: Claim[], evidence: string): boolean {
  if (/^(?:amount|age):/.test(claim.phrase)) return evidenceClaims.some(({ phrase }) => phrase === claim.phrase);
  const haystack = " " + evidence + " ";
  for (let at = haystack.indexOf(" " + claim.phrase + " "); at >= 0; at = haystack.indexOf(" " + claim.phrase + " ", at + 1)) {
    if (negatedAt(evidence, at) === claim.negated) return true;
  }
  return false;
}

/**
 * Sensitive claims in `answer` that the evidence does not contain. Empty means grounded.
 * With the `question`, a sensitive topic (authorization, clearance, salary, age, criminal record,
 * disability/demographics) needs an answer the evidence explicitly supports, bare numbers and
 * yes/no included; an answer that states nothing checkable about the topic is held, unless it declines.
 */
export function ungroundedClaims(answer: string, evidence: string, question?: string): Claim[] {
  const evidenceClaims = findSensitiveClaims(evidence);
  const normalizedEvidence = normalize(evidence);
  const answerClaims = findSensitiveClaims(answer);
  const seen = new Set<string>();
  const out = answerClaims.filter(claim => {
    const key = claim.category + "|" + claim.phrase + "|" + claim.negated;
    if (seen.has(key)) return false;
    seen.add(key);
    return !supported(claim, evidenceClaims, normalizedEvidence);
  });
  if (!question) return out;
  const normalizedAnswer = normalize(answer);
  if (declined.test(normalizedAnswer)) return out;
  for (const category of questionCategories(question)) {
    if (answerClaims.some(claim => claim.category === category)) continue;
    const { claims, any } = impliedClaims(category, answer, normalizedAnswer, question);
    const ok = claims.length > 0 && (any ? claims.some(claim => supported(claim, evidenceClaims, normalizedEvidence))
      : claims.every(claim => supported(claim, evidenceClaims, normalizedEvidence)));
    if (!ok) out.push(...(claims.length ? claims : [{ category, phrase: "unverifiable answer", negated: false }]));
  }
  return out;
}
