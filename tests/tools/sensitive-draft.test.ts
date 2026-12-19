import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import * as llm from "../../src/llm/index.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile } from "../../src/types.js";

let server: Server;
let url: string;
let traceDir: string;
let cleanup: (() => Promise<void>) | undefined;
let proposed = "";

beforeAll(async () => {
  vi.stubEnv("PORT", "0");
  try {
    server = (await import("../../mocks/triangle-youth-ai/server.mjs")).server;
  } finally {
    vi.unstubAllEnvs();
  }
  if (!server.listening) await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  traceDir = await mkdtemp(join(tmpdir(), "handoff-draft-"));
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});
afterAll(async () => {
  server.close();
  server.closeAllConnections();
  await rm(traceDir, { recursive: true, force: true });
});

async function start(suffix: string, libraryAnswers: string[] = []) {
  const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));
  profile.answer_library.push(...libraryAnswers.map((answer, index) => ({
    id: `own_${index}`, question: `Own fact ${index}`, answer, opportunity: null, tags: [], source: "user" as const,
    category: "other" as const, updatedAt: "2026-01-01T00:00:00.000Z", usedCount: 0,
  })));
  const trace = new TraceStore({ dir: traceDir, dbPath: ":memory:", profile });
  const saved: unknown[] = [];
  const fixture = llm.createLlmClient({ smoke: true });
  vi.spyOn(llm, "createLlmClient").mockImplementation(options =>
    Object.assign(new llm.AnthropicLlmClient({ smoke: true, costTracker: options?.costTracker }), {
      extractOpportunity: fixture.extractOpportunity.bind(fixture),
      async complete({ schema }: Parameters<typeof fixture.complete>[0]) {
        return { json: schema.parse({ answer: proposed }), usage: { input_tokens: 1, output_tokens: 1 }, cost_usd: 0 };
      },
    }));
  const model = { backend: "anthropic" as const, model: "claude-haiku-5-5", effort: "low" as const };
  const registry = createToolRegistry({
    profile, trace, sources: [{ id: "triangle-youth-ai", url }], saveAnswer: input => { saved.push(input); return undefined; },
    stages: { find: { ...model, backend: "smoke" }, eligibility: { ...model, backend: "smoke" }, draft: model, fill: { ...model, backend: "smoke" } },
  });
  const runId = `draft-${process.pid}-${suffix}`;
  cleanup = async () => { await registry.close(runId); await rm(join("traces", runId), { recursive: true, force: true }); };
  const first = await registry.invoke("find_opportunities", { source: "triangle-youth-ai" }, { runId, source: "runner" });
  if (!("value" in first)) throw new Error(first.decision.reason);
  return { registry, trace, runId, saved };
}

for (const source of ["runner", "mcp"] as const) {
  test(`${source}: an invented citizenship and clearance answer is held, not returned or saved`, async () => {
    const { registry, trace, runId, saved } = await start(`invented-${source}`);
    proposed = "I am a US citizen with TS/SCI clearance.";
    const result = await registry.invoke("draft_answer", { topic: "Do you hold an active security clearance?" }, { runId, source });
    if (!("value" in result)) throw new Error(result.decision.reason);
    expect(result.value.answer).toBe("");
    expect(result.value.held).toMatch(/work_authorization, clearance|clearance, work_authorization/);
    expect(saved).toEqual([]);
    expect(await trace.readRun(runId)).toContainEqual(expect.objectContaining({
      type: "POLICY_BLOCKED", tool: "draft_answer", decision: expect.objectContaining({ rule: "ungrounded_claim", result: "DENIED" }),
    }));
  });
}

test("an invented desired salary and an SSN-like number are held", async () => {
  const { registry, runId, saved } = await start("salary");
  for (const answer of ["My desired salary is $140,000 per year.", "My SSN is 123-45-6789."]) {
    proposed = answer;
    const result = await registry.invoke("draft_answer", { topic: "Anything else we should know?" }, { runId, source: "mcp" });
    if (!("value" in result)) throw new Error(result.decision.reason);
    expect(result.value).toMatchObject({ answer: "", held: expect.stringContaining("A human must answer") });
  }
  expect(saved).toEqual([]);
});

test("a claim stated in the user's own answer library is allowed, and ordinary drafts pass", async () => {
  const { registry, runId, saved } = await start("grounded", ["I am a U.S. citizen and need no sponsorship. Desired salary: $90,000."]);
  proposed = "I am a US citizen.";
  let result = await registry.invoke("draft_answer", { topic: "Work authorization status?" }, { runId, source: "runner" });
  if (!("value" in result)) throw new Error(result.decision.reason);
  expect(result.value).toEqual({ topic: "Work authorization status?", answer: "I am a US citizen." });
  proposed = "I would like to learn how to evaluate AI systems safely.";
  result = await registry.invoke("draft_answer", { topic: "What do you hope to learn?" }, { runId, source: "mcp" });
  if (!("value" in result)) throw new Error(result.decision.reason);
  expect(result.value.answer).toBe(proposed);
  expect(saved).toHaveLength(2);
});

test("bare salary and yes/no answers to sensitive questions are held unless the user's own answers support them", async () => {
  const { registry, runId, saved } = await start("bare");
  for (const [topic, answer] of [["What is your desired salary?", "$140,000"], ["Are you legally authorized to work in the United States?", "Yes"]]) {
    proposed = answer;
    const result = await registry.invoke("draft_answer", { topic }, { runId, source: "mcp" });
    if (!("value" in result)) throw new Error(result.decision.reason);
    expect(result.value).toMatchObject({ answer: "", held: expect.stringContaining("A human must answer") });
  }
  expect(saved).toEqual([]);
});

test("a bare answer is released when the user's own library states it", async () => {
  const { registry, runId } = await start("bare-ok", ["Desired salary: $140,000."]);
  proposed = "$140,000";
  const result = await registry.invoke("draft_answer", { topic: "What is your desired salary?" }, { runId, source: "mcp" });
  if (!("value" in result)) throw new Error(result.decision.reason);
  expect(result.value.answer).toBe("$140,000");
});
