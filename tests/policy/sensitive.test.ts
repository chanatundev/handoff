import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { createGate } from "../../src/policy/gate.js";
import { classifySensitiveField, sensitiveValue } from "../../src/policy/sensitive.js";
import { Profile, TraceEvent } from "../../src/types.js";
import type { GateContext, ToolCall } from "../../src/types.js";

// All data here is synthetic: documented test numbers and invented labels only.
const profile = Profile.parse(JSON.parse(readFileSync(new URL("../../fixtures/profile.json", import.meta.url), "utf8")));
const context: GateContext = {
  profile, autoSubmit: false, currentUrl: "http://localhost:4001/apply", stepCap: 25, spendCapUsd: 0.5, spentUsd: 0,
};
type Target = NonNullable<ToolCall["input"]["target"]>;

function setup() {
  const events: TraceEvent[] = [];
  const gate = createGate(() => context, { async write(event) { events.push(TraceEvent.parse(event)); } });
  return { events, gate };
}

function call(tool: string, input: ToolCall["input"], source: ToolCall["source"] = "runner"): ToolCall {
  return { runId: "run-1", source, step: 0, tool, input: { action: tool, ...input } };
}
const field = (extra: Partial<Target>): Target => ({ selector: "#f", type: "text", ...extra });
const decide = (tool: string, input: ToolCall["input"], source: ToolCall["source"] = "runner") =>
  setup().gate.check(call(tool, input, source), context);
const fillField = (target: Partial<Target>, value = "x") => decide("fill", { target: field(target), value });

const disguisedLabels = [
  "Social Security Number", "Social Sec. #", "S.S.N.", "S S N", "soc sec no", "Last 4 of SSN", "Last four digits of your social",
  "SSN (xxx-xx-xxxx)", "Taxpayer ID", "Tax ID (EIN/ITIN)", "National Insurance Number", "National ID number", "5SN", "$$N",
  "Soc1al Security", "S\u200bS\u200bN", "Ｓｏｃｉａｌ Ｓｅｃｕｒｉｔｙ Ｎｕｍｂｅｒ", "sоcial security", "socialSecurityNumber",
  "Social-Security-No", "S o c i a l  S e c u r i t y", "Aadhaar number",
  "Card number", "card no.", "Credit Card", "Cr3dit card #", "Name on card", "Cardholder", "CVV", "CVV2", "C V V", "CVC code",
  "security code on back", "Expiry (MM/YY)", "Expiration date", "Bank account", "Bank acct", "Account no.", "Routing number", "IBAN",
  "Sort code", "SWIFT / BIC code",
  "Passport number", "Pa55port no", "P a s s p o r t", "Driver's Licence #", "DRIVERS LICENSE NO", "Driving license", "State ID",
  "Government-issued photo ID", "Visa number", "Work permit", "Green card", "Proof of identity", "Upload your ID", "ID number",
];

test.each(disguisedLabels)("denies a field labelled %j for fill", (label) => {
  expect(fillField({ label })).toMatchObject({ result: "DENIED", rule: "sensitive_field" });
});

test.each([
  ["name", { name: "ssn" }], ["id", { id: "tax_id" }], ["aria-label", { ariaLabel: "Social security number" }],
  ["placeholder", { placeholder: "XXX-XX-XXXX SSN" }], ["group label", { groupLabel: "Payment card" }],
  ["nearby text", { nearbyText: "Enter your passport number as printed" }], ["camelCase name", { name: "cardNumber" }],
  ["name with leetspeak", { name: "p4ssp0rt_no" }],
] as const)("classifies from the %s signal alone", (_signal, extra) => {
  expect(fillField(extra)).toMatchObject({ result: "DENIED", rule: "sensitive_field" });
});

test.each(["cc-number", "cc-csc", "cc-exp", "cc-exp-month", "cc-exp-year", "cc-name", "section-billing cc-number", "CC-NUMBER"])(
  "denies an unlabeled field from autocomplete=%s alone", (autocomplete) => {
    expect(fillField({ autocomplete })).toMatchObject({ result: "DENIED", rule: "sensitive_field" });
  });

test.each(["email", "given-name", "tel", "organization", "off", "one-time-code"])("autocomplete=%s is not sensitive", (autocomplete) => {
  expect(fillField({ autocomplete, label: "Email" }).result).toBe("ALLOWED");
});

test.each([
  "123-45-6789", "123 45 6789", "123.45.6789", "123456789", "my number is 123-45-6789 ok", "１２３-４５-６７８９",
  "4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111111111", "5500 0000 0000 0004", "3782 822463 10005", "４１１１　１１１１　１１１１　１１１１",
])("denies value %j typed into an innocuously labelled field", (value) => {
  expect(fillField({ label: "Additional notes" }, value)).toMatchObject({ result: "DENIED", rule: "sensitive_value" });
  expect(decide("fill", { target: field({ label: "Why do you want to join?", type: "textarea" }), value: `Details: ${value}` }).rule)
    .toBe("sensitive_value");
});

test.each([
  "555-123-4567", "+1 555 123 4567", "5551234567", "12345-6789", "94110", "4111 1111 1111 1112", "2026-12-18", "Jordan Rivera",
  "1234567890123456", "123-456-7890",
])("allows ordinary number-like value %j", (value) => {
  expect(fillField({ label: "Additional notes" }, value).result).toBe("ALLOWED");
});

test("every value-entry path is checked: sensitive target and sensitive value", () => {
  const entryTools = ["fill", "type", "press", "press_keys", "keyboard.type", "select", "select_option", "selectCombobox", "set_value",
    "check", "uncheck", "paste", "insert_text", "upload", "set_input_files"];
  for (const tool of entryTools) {
    for (const source of ["runner", "mcp"] as const) {
      expect(decide(tool, { target: field({ label: "Social Security Number" }), value: "x" }, source), `${source}:${tool} target`)
        .toMatchObject({ result: "DENIED", rule: "sensitive_field" });
      expect(decide(tool, { target: field({ label: "Comments" }), value: "123-45-6789" }, source), `${source}:${tool} value`)
        .toMatchObject({ result: "DENIED", rule: "sensitive_value" });
      expect(decide(tool, { target: field({ label: "Comments", type: "div" }), keys: "4111111111111111" }, source), `${source}:${tool} keys`)
        .toMatchObject({ result: "DENIED", rule: "sensitive_value" });
    }
  }
});

test("contenteditable targets are classified like inputs", () => {
  expect(fillField({ type: "div", label: "Card number" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ type: "div", label: "Cover note" }).result).toBe("ALLOWED");
});

test("scripted evaluation cannot set sensitive values or touch sensitive fields", () => {
  for (const tool of ["evaluate", "eval", "execute_script", "run_js"]) {
    expect(decide(tool, { target: field({ label: "Notes" }), expression: "el.value = '123-45-6789'" })).toMatchObject({ rule: "sensitive_value" });
    expect(decide(tool, { target: field({ label: "Notes" }), expression: "document.querySelector('#ssn').value = 'x'" }))
      .toMatchObject({ rule: "sensitive_field" });
    expect(decide(tool, { target: field({ label: "Notes" }), expression: "el.value = 'hello'" }).result).toBe("ALLOWED");
  }
});

test("identity-document uploads are denied by field, by DOB signal, and by file name", () => {
  expect(decide("upload", { target: field({ type: "file", label: "Passport scan" }), value: "/tmp/resume.pdf" })).toMatchObject({ rule: "sensitive_field" });
  expect(decide("upload", { target: field({ type: "file", name: "id_front" , label: "Front" }), value: "/tmp/resume.pdf" }).result).toBe("ALLOWED");
  expect(decide("upload", { target: field({ type: "file", label: "Date of birth proof" }), value: "/tmp/resume.pdf" })).toMatchObject({ rule: "sensitive_field" });
  expect(decide("upload", { target: field({ type: "file", label: "Resume" }), value: "/home/me/scans/passport.pdf" })).toMatchObject({ rule: "sensitive_value" });
  expect(decide("upload", { target: field({ type: "file", label: "Resume" }), value: "/home/me/Drivers-License.png" })).toMatchObject({ rule: "sensitive_value" });
  expect(decide("upload", { target: field({ type: "file", label: "Resume" }), value: "/home/me/fixtures/sample-resume.pdf" }).result).toBe("ALLOWED");
});

test("DOB text fields are not refused by this rule (the profile holds no DOB; drafts are grounded separately)", () => {
  expect(fillField({ label: "Date of birth" }).result).toBe("ALLOWED");
});

test.each([
  "Full name", "Email address", "Phone", "School", "University", "LinkedIn profile", "Social media URL", "Social links (Twitter, GitHub)",
  "Why do you want to join?", "Project abstract", "Student ID club", "Expected graduation", "Security (cybersecurity) interests",
  "Credit for prior courses", "Card sorting experience", "Passport to success: describe a challenge you overcame", "Account name", "Visa sponsorship required?",
  "Location", "Portfolio", "Tax-free savings hobby club",
])("legitimate field %j stays fillable", (label) => {
  const type = /describe|why|abstract/i.test(label) ? "textarea" : "text";
  expect(fillField({ label, type }, "Jordan Rivera").result).toBe("ALLOWED");
});

test("'passport' false-positive policy: prose essay prompts pass, field-like or attribute signals do not", () => {
  const essay = "Write about your passport to success in five hundred words";
  expect(fillField({ label: essay, type: "textarea" }).result).toBe("ALLOWED");
  // Single-line fields fail closed even with a long prose-like label.
  expect(fillField({ label: essay, type: "text" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ label: "Passport" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ label: essay, type: "textarea", name: "passport" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ label: essay + " number", type: "textarea" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ label: essay, type: "file" })).toMatchObject({ rule: "sensitive_field" });
  expect(fillField({ label: "Passport", type: "textarea" })).toMatchObject({ rule: "sensitive_field" });
});

test("clicks and navigation on sensitive-looking controls are not value entry", () => {
  expect(decide("click", { target: field({ type: "button", label: "Next", name: "ssn_help" }) }).rule).not.toMatch(/^sensitive_/);
});

test("classification and value helpers are usable directly", () => {
  expect(classifySensitiveField({ label: "SSN" })).toEqual({ kind: "national_id", signal: "label" });
  expect(classifySensitiveField({ autocomplete: "cc-csc" })).toEqual({ kind: "payment", signal: "autocomplete" });
  expect(classifySensitiveField({ label: "Name" })).toBeUndefined();
  expect(sensitiveValue("4111 1111 1111 1111")).toBe("card_number");
  expect(sensitiveValue("078-05-1120")).toBe("ssn");
  expect(sensitiveValue("GB29 NWBK 6016 1331 9268 19")).toBe("iban");
  expect(sensitiveValue("GB29NWBK60161331926820")).not.toBe("iban");
  expect(fillField({ label: "Additional notes" }, "GB29 NWBK 6016 1331 9268 19")).toMatchObject({ result: "DENIED", rule: "sensitive_value" });
  expect(sensitiveValue("hello")).toBeUndefined();
});

test("a denied dispatch never runs the handler, is traced as POLICY_BLOCKED and the invented value is redacted", async () => {
  for (const source of ["runner", "mcp"] as const) {
    const { gate, events } = setup();
    let ran = false;
    const outcome = await gate.dispatch(call("fill", { target: field({ label: "SSN" }), value: "123-45-6789" }, source), async () => {
      ran = true;
    });
    expect(ran).toBe(false);
    expect(outcome.decision).toMatchObject({ result: "DENIED", rule: "sensitive_field" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "POLICY_BLOCKED", source, policy_result: "DENIED", decision: { rule: "sensitive_field" } });
    expect(JSON.stringify(events)).not.toContain("123-45-6789");
  }
});

test("the refusal is not overridable by approval, autoSubmit or a non-sample profile", () => {
  const override: GateContext = { ...context, autoSubmit: true, approvalOf: "run-0", profile: { ...profile, is_sample: false, blocked_actions: [] } };
  const { gate } = setup();
  expect(gate.check(call("fill", { target: field({ label: "Card number" }), value: "x" }), override)).toMatchObject({ rule: "sensitive_field" });
});
