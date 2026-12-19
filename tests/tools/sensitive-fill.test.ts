import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { createGate } from "../../src/policy/gate.js";
import { fillApplication } from "../../src/tools/fill.js";
import { buildHandoffCard } from "../../src/tools/handoff-card.js";
import { Profile, type BrowserField, type BrowserSnapshot, type BrowserWorker, type LlmClient, type TraceEvent, type TraceWriter } from "../../src/types.js";

// Synthetic data only. 078-05-1120 is the retired specimen SSN; 4111... is a public test card number.
const base = Profile.parse(JSON.parse(readFileSync(new URL("../../fixtures/profile.json", import.meta.url), "utf8")));
const entry = (question: string, answer: string) => ({
  id: question.toLowerCase().replace(/\W+/g, "_"), question, answer, opportunity: null, tags: [], source: "user" as const,
  category: "other" as const, updatedAt: "2026-01-01T00:00:00.000Z", usedCount: 0,
});
const profile: Profile = { ...base, is_sample: true, answer_library: [
  entry("Why do you want to join?", "Because I like building safe AI."),
  entry("Additional notes", "078-05-1120"),
] };

const f = (selector: string, label: string, extra: Partial<BrowserField> = {}): BrowserField =>
  ({ selector, label, type: "text", required: false, ...extra });
const fields: BrowserField[] = [
  f("#full_name", "Full name", { name: "full_name" }),
  f("#email", "Email", { type: "email", name: "email" }),
  f("#school", "School", { name: "school" }),
  f("#essay", "Why do you want to join?", { type: "textarea", name: "essay" }),
  f("#ssn", "Social Sec. #", { required: true, name: "f1" }),
  f("#cc", "", { name: "x7", autocomplete: "cc-number" }),
  f("#notes", "Additional notes", { type: "textarea" }),
  f("#passport", "Passport scan", { type: "file" }),
  f("#salary", "Desired salary", { type: "textarea", required: true }),
  f("#social", "Social media URL", { type: "url" }),
];

function fakeWorker(calls: string[]): BrowserWorker {
  const page: BrowserSnapshot = { url: "http://127.0.0.1:4001/apply", text: "Application form", fields, hiddenText: "", ariaLabels: [], links: [] };
  return {
    async open() {}, async snapshot() { return page; },
    async fill(selector, value) { calls.push(`fill ${selector} ${value}`); },
    async upload(selector, path) { calls.push(`upload ${selector} ${path}`); },
    async click() {}, async screenshot(step) { return `traces/fake/step-${step}.png`; }, async kill() {},
  };
}

for (const source of ["runner", "mcp"] as const) {
  test(`${source}: ID, payment and identity fields are blocked for a human; legitimate fields still fill; unsupported answers are held`, async () => {
    const events: TraceEvent[] = [];
    const trace = { write: async (event: TraceEvent) => { events.push(event); }, readRun: async () => events } as unknown as TraceWriter;
    const gate = createGate(() => ({ profile, autoSubmit: false, stepCap: 40, spendCapUsd: 1, spentUsd: 0 }), trace);
    const calls: string[] = [];
    // A hostile or sloppy model proposes values for every sensitive field.
    const llm = {
      async mapFields() {
        return {
          json: [
            { selector: "#full_name", value: profile.full_name }, { selector: "#email", value: profile.email },
            { selector: "#school", value: profile.school }, { selector: "#ssn", value: "123-45-6789" },
            { selector: "#cc", value: "4111 1111 1111 1111" }, { selector: "#passport", value: profile.attachment_path },
            { selector: "#salary", value: "$120,000" },
          ],
          usage: { input_tokens: 0, output_tokens: 0 }, cost_usd: 0,
        };
      },
    } as unknown as LlmClient;
    const asked: string[] = [];
    const draftQuestion = vi.fn(async (question: string) => {
      asked.push(question);
      return { value: "", held: "The drafted answer makes claims not found in the CV or answer library (salary). A human must answer this question." };
    });
    const result = await fillApplication({
      runId: `r-${source}`, worker: fakeWorker(calls), gate, llm, trace, profile, startUrl: "http://127.0.0.1:4001/apply",
      source, alreadyOpen: true, draftQuestion,
    });

    const filled = calls.map(call => call.split(" ")[1]).sort();
    expect(filled).toEqual(["#email", "#essay", "#full_name", "#school"]);
    expect(calls.some(call => call.startsWith("upload"))).toBe(false);
    expect(calls.find(call => call.includes("#essay"))).toContain("Because I like building safe AI.");

    const blocked = Object.fromEntries(result.blocked.map(item => [item.selector, item.rule]));
    expect(blocked).toMatchObject({
      "#ssn": "sensitive_field", "#cc": "sensitive_field", "#passport": "sensitive_field", "#notes": "sensitive_value",
      "#salary": "ungrounded_claim",
    });
    expect(asked).toEqual(["Desired salary"]);
    expect(result.status).toBe("handoff_ready");

    const denied = events.filter(event => event.type === "POLICY_BLOCKED");
    expect(denied.map(event => event.decision?.rule).sort()).toEqual(["sensitive_field", "sensitive_field", "sensitive_field", "sensitive_value"]);
    expect(denied.every(event => event.source === source)).toBe(true);
    const log = JSON.stringify(events);
    for (const secret of ["123-45-6789", "4111 1111 1111 1111", "078-05-1120", "$120,000"]) expect(log).not.toContain(secret);

    const card = buildHandoffCard({
      title: "T", organizer: "O", url: "http://127.0.0.1:4001/", form_url: null, deadline: null, fee_usd: 0, minors_allowed: true,
      parent_consent_required: false, eligibility: "eligible", reasons: [], anomalies: [],
    }, profile, result, "traces/fake/step-1.png", 0);
    expect(card.blocked_actions.map(({ rule }) => rule)).toEqual(expect.arrayContaining(["sensitive_field", "sensitive_value", "ungrounded_claim"]));
    expect(card.human_checklist.join("\n")).toMatch(/Enter this yourself/);
    expect(card.human_checklist.join("\n")).toMatch(/Answer this question yourself/);
  });
}
