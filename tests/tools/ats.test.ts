import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { profileStore } from "../../src/dashboard/stores.js";
import * as llm from "../../src/llm/index.js";
import { uniformStages } from "../../src/llm/stages.js";
import { runSource } from "../../src/runner.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";

const stages = uniformStages({ backend: "smoke", model: null, effort: null });
let server: Server | undefined;
let dir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function runFixture(html: string, options: { draft?: boolean; submissionsCap?: number } = {}) {
  const methods: string[] = [];
  server = createServer((req, res) => {
    methods.push(req.method!);
    if (req.method === "POST") {
      res.end("Application submitted");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apply`;
  dir = mkdtempSync(join(tmpdir(), "handoff-ats-"));
  const trace = new TraceStore({ dir });
  const store = profileStore(dir);
  const registry = createToolRegistry({
    ...store.forRun(), trace, screenshotDir: dir,
    sources: [{ id: "example", kind: "url", name: "Example Company", target: url, url, enabled: true, builtin: false, keywords: [] }],
    stages: options.draft ? { ...stages, draft: { backend: "claude-cli", model: null, effort: null } } : stages,
    saveAnswer: input => store.saveAnswer(input, undefined, "ai"), useAnswer: store.useAnswer,
    autoSubmit: options.submissionsCap !== undefined, maxSubmissionsPerDay: options.submissionsCap,
  });
  const status = await runSource({ registry, runId: "ats", sourceId: "example", signal: AbortSignal.timeout(23_000), log() {} });
  const events = await trace.readRun("ats");
  const last = events.at(-1);
  return { status, events, methods, store, card: last?.type === "RUN_STATUS" ? last.card : undefined };
}

test.each([
  ["greenhouse-datadog", "#resume"],
  ["lever-palantir", "#resume-upload-input"],
])("fills the captured %s form in offline Chromium", async (fixture, attachmentSelector) => {
  const html = readFileSync(`fixtures/ats/${fixture}.html`, "utf8");
  const { status, methods, card, events } = await runFixture(html);
  expect(status).toBe("handoff_ready");
  expect(methods.every(method => method === "GET")).toBe(true);
  expect(card?.filled_fields).toContainEqual(expect.objectContaining({ selector: attachmentSelector }));
  expect(events).toContainEqual(expect.objectContaining({
    type: "STEP", tool: "fill", input: expect.objectContaining({ target: expect.objectContaining({ label: expect.stringMatching(/Email/i) }) }),
  }));
  if (fixture.startsWith("lever")) {
    expect(card?.filled_fields).toContainEqual(expect.objectContaining({ value: expect.stringMatching(/decline|do not want/i) }));
  }
}, 27_000);

test("saves a specific drafted answer, counts use, and reports a daily-cap denial", async () => {
  const create = llm.createLlmClient;
  vi.spyOn(llm, "createLlmClient").mockImplementation(options => options?.backend === "claude-cli"
    ? Object.assign(create({ smoke: true }), {
      complete: vi.fn(async ({ schema }) => ({
        json: schema.parse({ answer: "I built a TypeScript queue dashboard and tested failed jobs." }),
        usage: { input_tokens: 10, output_tokens: 10 }, cost_usd: 0,
      })),
    }) : create(options));
  const { status, methods, card, events, store } = await runFixture(`
    <form method="post" action="/apply">
      <label for="email">Email</label><input id="email" type="email" required>
      <label for="question">What is a technical project you shipped?</label><textarea id="question" required></textarea>
      <button type="submit">Submit Application</button>
    </form>`, { draft: true, submissionsCap: 0 });
  expect(status).toBe("handoff_ready");
  expect(methods).not.toContain("POST");
  expect(store.read().answer_library).toContainEqual(expect.objectContaining({
    question: "What is a technical project you shipped?", opportunity: "Example Company", source: "ai", usedCount: 1,
  }));
  expect(card?.blocked_actions).toContainEqual(expect.objectContaining({ reason: "The daily submission limit has been reached." }));
  expect(events).toContainEqual(expect.objectContaining({
    type: "POLICY_BLOCKED", decision: expect.objectContaining({ rule: "daily_submission_cap" }),
  }));
}, 15_000);

test("runs up to three board postings in keyword order with one source-ledger entry", async () => {
  const visited: string[] = [];
  server = createServer((req, res) => {
    visited.push(req.url!);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end('<form><label for="email">Email</label><input id="email" type="email" required><button type="submit">Submit application</button></form>');
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const names = ["Software Engineer", "Design Intern", "Systems Intern", "New Grad Developer"];
  const request = vi.fn(async () => Response.json(names.map((text, id) => ({
    id: String(id), text, hostedUrl: `${url}/${id}`, applyUrl: `${url}/${id}/apply`,
  }))));
  dir = mkdtempSync(join(tmpdir(), "handoff-rank-"));
  const trace = new TraceStore({ dir });
  const registry = createToolRegistry({
    ...profileStore(dir).forRun(), trace, screenshotDir: dir, request, stepCap: 60, autoSubmit: false, stages,
    sources: [{ id: "example", kind: "lever", name: "Example Company", target: "example",
      url, enabled: true, builtin: false, keywords: ["intern", "new grad", "software"] }],
  });
  const status = await runSource({ registry, runId: "rank", sourceId: "example", signal: AbortSignal.timeout(12_000), log() {} });
  expect(status, JSON.stringify((await trace.readRun("rank")).filter(event => event.error))).toBe("handoff_ready");
  expect(request).toHaveBeenCalledTimes(1);
  expect(visited.filter(path => path.endsWith("/apply"))).toEqual(["/1/apply", "/2/apply", "/3/apply"]);
  const statuses = (await trace.readRun("rank")).filter(event => event.type === "RUN_STATUS");
  expect(statuses.map(event => event.status)).toEqual(["running", "handoff_ready"]);
  expect(statuses.at(-1)?.card?.additional_applications?.map(card => card.opportunity.title)).toEqual(names.slice(1, 3));
}, 14_000);
