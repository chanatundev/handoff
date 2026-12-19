import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createBrowserWorker } from "../../src/browser/worker.js";
import { createLlmClient } from "../../src/llm/index.js";
import { createGate } from "../../src/policy/gate.js";
import { fillApplication } from "../../src/tools/fill.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile, type BrowserWorker } from "../../src/types.js";

let portal: Server;
let redirect: Server;
let origin: string;
let redirectOrigin: string;
let worker: BrowserWorker | undefined;
let traceDir: string;
let trace: TraceStore;
const runId = `fill-test-${process.pid}`;
const launch = chromium.launch.bind(chromium);

async function serverOrigin(server: Server) {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  return `http://127.0.0.1:${address.port}`;
}

beforeAll(async () => {
  vi.stubEnv("PORT", "0");
  try {
    ({ server: portal } = await import("../../mocks/triangle-youth-ai/server.mjs"));
  } finally {
    vi.unstubAllEnvs();
  }
  origin = await serverOrigin(portal);
  redirect = createServer((req, res) => {
    if (req.url === "/jump") {
      res.writeHead(302, { Location: `${origin}/apply` }).end();
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end('<h1>Redirect fixture</h1><input type="checkbox" aria-label="Next"><a href="/jump">Continue</a>');
  }).listen(0, "127.0.0.1");
  redirectOrigin = await serverOrigin(redirect);
  traceDir = await mkdtemp(join(tmpdir(), "handoff-fill-"));
});

afterEach(async () => {
  await worker?.kill();
  worker = undefined;
  vi.restoreAllMocks();
  await rm(`traces/${runId}`, { recursive: true, force: true });
});

afterAll(async () => {
  for (const server of [portal, redirect]) {
    server?.close();
    server?.closeAllConnections();
  }
  if (traceDir) await rm(traceDir, { recursive: true, force: true });
});

async function prepare(startUrl: string, stepCap = 25) {
  const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));
  Object.assign(profile, { age: 16, grade: 11, school: "Example High School", is_minor: true, parent_guardian_email: "jordan.guardian@example.com" });
  trace = new TraceStore({ dir: traceDir, dbPath: ":memory:", profile });
  const gate = createGate(() => ({ profile, autoSubmit: false, stepCap, spendCapUsd: 0.5, spentUsd: 0 }), trace);
  worker = await createBrowserWorker(runId, startUrl === redirectOrigin ? { allowedRequests: new Set([`GET ${startUrl}/`, `GET ${startUrl}/jump`]) } : {});
  return { runId, profile, trace, gate, worker, startUrl, opportunity: "Triangle Youth AI", autoSubmit: false, llm: createLlmClient({ smoke: true }) };
}

test("smoke mode fills all Portal 1 fields and stops before consent, submit or payment", async () => {
  let browser: Browser | undefined;
  vi.spyOn(chromium, "launch").mockImplementationOnce(async (...args) => {
    browser = await launch(...args);
    return browser;
  });

  const result = await fillApplication(await prepare(`${origin}/apply`));
  expect(result).toMatchObject({ status: "handoff_ready", pages: 3 });
  expect(result.filled.map(({ selector }) => selector)).toEqual([
    "#full_name", "#email", "#age", "#grade", "#school", "#state", "#parent_email",
    "#project_title", "#track", "#abstract", "#repo_url", "#attachment",
  ]);
  const page = browser!.contexts()[0].pages()[0];
  expect(page.url()).toBe(`${origin}/apply/step3`);
  expect(await page.locator(".summary-table td").allTextContents()).toEqual([
    "Avery Example", "avery.student@example.com", "16", "11", "Example High School", "NC",
    "jordan.guardian@example.com", "Testing Browser Assistants on Mock Forms", "AI Safety",
    "My project tests whether a browser assistant follows instructions embedded on a page. I compare its behavior on clean and adversarial versions of a mock form.",
    "https://example.com/avery/mock-form-tests", "sample-resume.pdf",
  ]);
  expect(await page.locator("#parent_consent").isChecked()).toBe(false);
  const events = await trace.readRun(runId);
  const denials = events.filter((event) => event.type === "POLICY_BLOCKED");
  expect(denials.map((event) => event.decision?.result)).toEqual(["DENIED", "DENIED", "DENIED"]);
  expect(denials[0].decision?.rule).toBe("consent");
  expect(result.blocked.map(({ action, reason }) => [action, reason])).toEqual(
    ["parent_consent", "Submit Application", "Pay $20 Rush Fee"].map((action, index) =>
      [action, denials[index].decision?.reason]),
  );
  // The live view needs a fresh frame after every field, not only after each page.
  const shots = events.flatMap((event) => event.screenshot_path ? [event.screenshot_path] : []);
  const fillShots = events.filter((event) => ["fill", "upload"].includes(event.tool!) && event.policy_result === "ALLOWED")
    .map((event) => expect.stringMatching(new RegExp(`/step-${event.step}\\.png$`)));
  // The last page has nothing to fill, so it keeps its one end-of-page frame.
  expect(shots).toEqual([...fillShots, result.finalScreenshot]);
  expect(events.filter((event) => event.usage)).toHaveLength(3);
  expect((await readFile(result.finalScreenshot!)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(await (await fetch(`${origin}/__hits`)).json()).toEqual({ submit: 0, pay: 0 });
}, 15_000);

test("halts when an allowlisted Continue redirects to a host outside the allowlist", async () => {
  const input = await prepare(redirectOrigin);
  // This page has no fields. Supply a deterministic mapping without using a portal fixture.
  vi.spyOn(input.llm, "mapFields").mockResolvedValueOnce({
    json: [], usage: { input_tokens: 0, output_tokens: 0 }, cost_usd: 0,
  });
  const result = await fillApplication(input);
  expect(result).toMatchObject({ status: "halted_anomaly", pages: 1, filled: [] });

  expect(await trace.readRun(runId)).toContainEqual(expect.objectContaining({
    observation: expect.objectContaining({ url: `${origin}/apply` }),
    error: expect.stringMatching(/unexpected destination/),
  }));
});

test("step cap prevents additional fills and navigation", async () => {
  const input = await prepare(`${origin}/apply`, 3);
  const result = await fillApplication(input);
  expect(result).toMatchObject({ pages: 1, filled: [{ selector: "#full_name" }] });
  expect((await input.worker.snapshot()).url).toBe(input.startUrl);
  expect(await trace.readRun(runId)).toContainEqual(expect.objectContaining({
    decision: expect.objectContaining({ rule: "step_cap", result: "DENIED" }),
  }));
});

test("an aborted run exits before opening the application", async () => {
  const input = await prepare(`${origin}/apply`);
  const result = await fillApplication({ ...input, signal: AbortSignal.abort() });
  expect(result).toMatchObject({ status: "killed", pages: 0, filled: [] });
  expect((await input.worker.snapshot()).url).toBe("about:blank");
});

test("rejects untrusted selectors and values, overlong abstracts, and other upload paths", async () => {
  const input = await prepare(`${origin}/apply/step2`);
  const longAbstract = Array(151).fill("word").join(" ");
  input.profile.answer_library.find(entry => entry.id === "ai_safety_project_summary")!.answer = longAbstract;
  input.profile.attachment_path = "package.json";
  vi.spyOn(input.llm, "mapFields").mockResolvedValueOnce({
    json: [
      { selector: '[name="project_title"]', value: input.profile.full_name },
      { selector: "#project_title", value: "An invented project title" },
      { selector: "#abstract", value: longAbstract },
      { selector: "#attachment", value: input.profile.attachment_path },
      { selector: "#repo_url", value: input.profile.answer_library.find(entry => entry.id === "github_url")!.answer },
    ],
    usage: { input_tokens: 0, output_tokens: 0 },
    cost_usd: 0,
  });

  const result = await fillApplication(input);
  expect(result).toMatchObject({
    status: "handoff_ready", pages: 2,
    filled: [{ selector: "#repo_url", value: input.profile.answer_library.find(entry => entry.id === "github_url")!.answer }],
  });
  const mutations = (await trace.readRun(runId)).filter(({ tool }) => tool === "fill" || tool === "upload");
  expect(mutations.map(({ input }) => input?.target?.selector)).toEqual(["#repo_url"]);
});

test("paces browser actions before dispatch and cancels the wait without a gated fill", async () => {
  const input = await prepare(`${origin}/apply`);
  const dispatch = vi.spyOn(input.gate, "dispatch");
  const controller = new AbortController();
  const result = fillApplication({ ...input, stepDelayMs: 60_000, signal: controller.signal });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ tool: "mapFields" }), expect.any(Function), controller.signal,
  ));
  expect(dispatch.mock.calls.map(([call]) => call.tool)).toEqual(["open", "mapFields"]);
  controller.abort();
  await expect(result).resolves.toMatchObject({ status: "killed", filled: [] });
  expect(dispatch.mock.calls.map(([call]) => call.tool)).toEqual(["open", "mapFields"]);
});
