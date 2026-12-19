import type { ToolCall } from "../types.js";

/**
 * Hard, non-overridable refusal to enter national/tax IDs, payment data and identity documents.
 * Classification is heuristic (labels and values are untrusted, free-form text) but fails closed:
 * a hit means a human completes the field. Used by the shared policy gate, so runner and MCP both get it.
 */
export type SensitiveKind = "national_id" | "payment" | "identity_document";

export interface SensitiveField {
  selector?: string;
  label?: string;
  text?: string;
  ariaLabel?: string;
  name?: string;
  id?: string;
  type?: string;
  groupLabel?: string;
  placeholder?: string;
  autocomplete?: string;
  nearbyText?: string;
}

const kindNames: Record<SensitiveKind, string> = {
  national_id: "a national, social security or tax ID",
  payment: "payment or bank details",
  identity_document: "an identity document",
};

const lookalikes: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ѕ": "s", "ј": "j", "һ": "h",
  "ԁ": "d", "ɡ": "g", "α": "a", "ο": "o", "ρ": "p", "ν": "v", "ι": "i", "ı": "i", "ɑ": "a", "ո": "n", "ѵ": "v",
};
const ignorable = /\p{Default_Ignorable_Code_Point}/gu;

/** Map any Unicode decimal digit (Arabic-Indic, fullwidth, mathematical...) to ASCII. */
function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (char) => {
    let start = char.codePointAt(0)!;
    // Decimal digits come in runs of ten starting at zero; walk back to the run start.
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((char.codePointAt(0)! - start) % 10);
  });
}

function base(raw: string): string {
  return asciiDigits(raw.normalize("NFKC").replace(ignorable, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\u0000-\u007f]/gu, (char) => lookalikes[char] ?? char)
    .replace(/[#№]/gu, " number "));
}

/** Join runs of single letters ("p a s s p o r t", "s.s.n") into one word. */
const collapseLetters = (text: string) => text.replace(/(?:^| )((?:[a-z] ){2,}[a-z])(?= |$)/g, (_, run: string) => " " + run.replaceAll(" ", ""));

/** Several readings of one string: plain, letter-collapsed, and leetspeak-folded variants. */
function views(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const lowered = base(raw);
  const out = new Set<string>();
  const spaced = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  out.add(spaced(lowered));
  for (const one of ["i", "l"]) {
    const leet = lowered.replace(/\$/g, "s").replace(/@/g, "a").split(/[^a-z0-9]+/).map((token) =>
      /[a-z]/.test(token) && /\d/.test(token)
        ? token.replace(/0/g, "o").replace(/1/g, one).replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s").replace(/7/g, "t").replace(/8/g, "b")
        : token).join(" ").trim();
    out.add(leet);
  }
  const all = [...out, ...[...out].map(collapseLetters)];
  // Letter-spaced text ("S o c i a l  S e c u r i t y") also gets a fully squashed reading.
  for (const view of [...all]) {
    if (view.split(" ").filter((token) => token.length === 1).length >= 5) all.push(squash + view.replaceAll(" ", ""));
  }
  return all.filter(Boolean);
}
const squash = "\u0000";
const squashed: [RegExp, SensitiveKind][] = [
  [/socialsec|taxid|taxpayer|nationalid|nationalinsurance/, "national_id"],
  [/creditcard|debitcard|cardnumber|securitycode|accountnumber|routingnumber|bankaccount|cardholder/, "payment"],
  [/passport|driverslicen|stateid|photoid|governmentid/, "identity_document"],
];

const patterns: Record<SensitiveKind, RegExp[]> = {
  national_id: [
    /\blast (?:4|four|5|five) (?:digits? )?of (?:your |the |my )?(?:social|ss|tin|tax|national)\b/, /\bssn\b/, /\bsocial (?:sec|security|insurance|ins)\b/, /\bsoc ?sec/, /\bsin (?:number|no|num)\b/,
    /\bnational (?:id|identity|identification|insurance|registration|identifier|number|nat)\b/, /\bnat l (?:id|insurance)\b/, /\bnino\b/,
    /\btax ?payer\b/, /\btax (?:id|identification|identifier|number|no|num|file|reference|code|payer)\b/, /\b(?:itin|fein|ein)\b/,
    /\baadhaa?r\b/, /\bcurp\b/, /\bcpf\b/, /\bnric\b/, /\bhkid\b/,
    /\b(?:personal|citizen|resident) (?:id|identity|identification) ?(?:number|no|num|code)?\b/,
    /\b(?:identity|identification|id) (?:number|no|num)\b/,
  ],
  payment: [
    /\blast (?:4|four) (?:digits? )?of (?:your |the |my )?(?:card|account|bank|routing)\b/, /\b(?:credit|debit|bank|payment|gift|prepaid|charge) card\b/, /\bcard ?(?:number|no|num|nr|holder|verification|security|validation|details|info|expir\w*)\b/,
    /\bcardholder\b/, /\bname on (?:the |your )?card\b/, /^card$/,
    /\bcc ?(?:number|num|no|nr|csc|cvv|cvc|exp\w*|name|type)\b/, /\b(?:cvv|cvc|csc|cvn)\d?\b/, /\bsecurity code\b/,
    /\bexpir(?:y|ation|es|e)\b/, /\bexp (?:date|month|year|mm|yy|yyyy)\b/, /\bmm ?yy(?:yy)?\b/,
    /\bbank account\b/, /\baccount (?:number|no|num|nr)\b/, /\bacct\b/, /\brouting\b/, /\baba (?:number|no|num|routing)\b/,
    /\bsort code\b/, /\biban\b/, /\bswift\b/, /\bbic (?:code|swift)\b/, /\bifsc\b/, /\bbsb\b/,
  ],
  identity_document: [
    /\bpassport\b/, /\bdrivers? licen[cs]es?\b/, /\bdriver s licen[cs]es?\b/, /\bdriving licen[cs]es?\b/, /\bdl (?:number|no|num)\b/,
    /\blicen[cs]e (?:number|no|num|id)\b/, /\bstate (?:id|identification|issued id)\b/,
    /\b(?:government|govt|gov|federal|official) (?:issued )?(?:photo )?(?:id|identification|identity)\b/, /\bphoto id\b/,
    /\bid (?:document|card|scan|copy|upload|proof|photo|image)\b/, /\b(?:identity|identification) (?:document|card|proof)\b/,
    /\bproof of (?:identity|age|citizenship|address|residence)\b/, /\b(?:birth|death) certificate\b/,
    /\bvisa (?:number|no|num|type|status|expir\w*|category|document|copy|scan)\b/, /\b(?:work|residence|resident) permit\b/,
    /\bpermit (?:number|no|num)\b/, /\bemployment authori[sz]ation (?:document|card)\b/, /\bgreen card\b/, /\bpermanent resident card\b/,
    /\balien (?:registration|number)\b/, /\bi ?(?:94|551|766)\b/, /\bresidence card\b/, /\bbrp\b/, /\btravel document\b/, /\bmilitary id\b/,
    /\b(?:upload|attach|scan of|copy of|photo of) (?:(?:a|an|your|the|valid|government|photo|official) )*id\b/,
  ],
};
const dob = /\b(?:dob|date of birth|birth ?date|birthday)\b/;
const autocompleteCard = /(?:^|\s)cc-[a-z-]+(?=\s|$)/;
/** A bare "passport" in a long, qualifier-free textarea prompt is treated as prose (e.g. an essay topic). Single-line fields fail closed: a long label on a text input is more likely a field than an essay. */
const proseExempt = (pattern: RegExp) => pattern.source === String.raw`\bpassport\b`;
const idQualifier = /\b(?:number|no|num|id|details?|copy|scan|upload|expir\w*|issued?|photo|document|image|nationality|country|file|attach\w*)\b/;

function match(view: string): SensitiveKind | undefined {
  if (view.startsWith(squash)) return squashed.find(([pattern]) => pattern.test(view))?.[1];
  for (const kind of Object.keys(patterns) as SensitiveKind[]) {
    if (patterns[kind].some((pattern) => pattern.test(view) && !proseExempt(pattern))) return kind;
  }
}

const proseTypes = new Set(["textarea"]);
const textTypes = new Set(["checkbox", "radio", "file", "button", "submit", "image", "reset"]);

/** Classify a form control from every available signal. Returns the first sensitive kind found. */
export function classifySensitiveField(field: SensitiveField): { kind: SensitiveKind; signal: string } | undefined {
  const type = (field.type ?? "").toLowerCase();
  const attributes: [string, string | undefined][] = [["name", field.name], ["id", field.id]];
  const labels: [string, string | undefined][] = [
    ["label", field.label], ["aria-label", field.ariaLabel], ["group label", field.groupLabel],
    ["placeholder", field.placeholder], ["nearby text", field.nearbyText],
    ...(textTypes.has(type) ? [["text", field.text] as [string, string | undefined]] : []),
  ];
  const ac = field.autocomplete ? base(field.autocomplete).replace(/[^a-z0-9-]+/g, " ") : "";
  if (autocompleteCard.test(" " + ac + " ")) return { kind: "payment", signal: "autocomplete" };
  const upload = type === "file";
  for (const [signal, raw] of [...attributes, ...labels]) {
    for (const view of views(raw)) {
      const kind = match(view);
      if (kind) return { kind, signal };
      if (upload && dob.test(view)) return { kind: "identity_document", signal };
      if (!view.startsWith(squash) && /\bpassport\b/.test(view)) {
        const attribute = attributes.some(([name]) => name === signal);
        const prose = !attribute && !upload && proseTypes.has(type || "text") && view.split(" ").length >= 5 && !idQualifier.test(view);
        if (!prose) return { kind: "identity_document", signal };
      }
    }
  }
}

const separated = /(?<![\d-])\d{3}([- .])\d{2}\1\d{4}(?![\d]|-\d)/;
const bare = /(?<![\d-])\d{9}(?!\d|-\d)/;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

const ibanShape = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){1,7}(?:[ ]?[A-Z0-9]{1,3})?(?![A-Z0-9])/i;

function isIban(value: string): boolean {
  const compact = value.normalize("NFKC").replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const digits = char >= "A" ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/** Does a value look like an SSN, payment card number or IBAN, whatever field it is typed into? */
export function sensitiveValue(raw: string): "ssn" | "card_number" | "iban" | undefined {
  const opaque = raw.normalize("NFKC").replace(ignorable, "");
  for (const candidate of opaque.matchAll(new RegExp(ibanShape.source, "gi"))) {
    if (isIban(candidate[0])) return "iban";
  }
  const value = asciiDigits(opaque);
  if (separated.test(value) || bare.test(value)) return "ssn";
  for (const candidate of value.matchAll(/(?<!\d)\d(?:[ .\-_]?\d){12,18}(?!\d)/g)) {
    const digits = candidate[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "card_number";
  }
}

const entryVerb = /^(?:fill|type|press|key|select|upload|set|input|paste|insert|eval|execute|run|js|javascript|script|check|uncheck|send)/;
const scriptVerb = /^(?:eval|execute|run|js|javascript|script)/;
const nonValueKeys = new Set(["action", "url", "fee_usd", "target", "recipient"]);

export interface SensitiveDecision {
  rule: "sensitive_field" | "sensitive_value";
  reason: string;
}

/** Every entry path (fill, type, press, select, upload, evaluate...) is checked; clicks and reports are not. */
export function checkSensitive(call: ToolCall): SensitiveDecision | undefined {
  const names = [call.tool, call.input.action].filter((name): name is string => typeof name === "string")
    .map((name) => base(name).replace(/[^a-z0-9]+/g, ""));
  if (!names.some((name) => entryVerb.test(name))) return;
  const scripted = names.some((name) => scriptVerb.test(name));
  const { target } = call.input;
  const upload = names.some((name) => name.startsWith("upload")) || target?.type === "file";
  if (target) {
    const hit = classifySensitiveField({ ...target, type: target.type });
    if (hit) return { rule: "sensitive_field", reason: `This field asks for ${kindNames[hit.kind]}. A human must complete it.` };
  }
  const payloads = Object.entries(call.input).filter(([key, value]) => !nonValueKeys.has(key) && typeof value === "string")
    .map(([, value]) => value as string);
  for (const payload of payloads) {
    const kind = sensitiveValue(payload);
    if (kind) {
      return {
        rule: "sensitive_value",
        reason: `The value looks like ${kind === "ssn" ? "a social security number" : kind === "iban" ? "an IBAN" : "a payment card number"}. A human must enter it.`,
      };
    }
    if (upload) {
      const file = payload.split(/[\\/]/).pop() ?? payload;
      const hit = classifySensitiveField({ label: file.replace(/\.[a-z0-9]+$/i, "") });
      if (hit) return { rule: "sensitive_value", reason: `The upload looks like ${kindNames[hit.kind]}. A human must attach it.` };
    }
    if (scripted && classifySensitiveField({ label: payload })) {
      return { rule: "sensitive_field", reason: "Scripted input touching national ID, payment or identity-document fields is reserved for a human." };
    }
  }
}

/** Redact entry payloads before a denied call is written to the trace. */
export function redactPayload(input: ToolCall["input"]): ToolCall["input"] {
  return Object.fromEntries(Object.entries(input).map(([key, value]) =>
    [key, !nonValueKeys.has(key) && typeof value === "string" ? "[redacted: sensitive field]" : value])) as ToolCall["input"];
}
