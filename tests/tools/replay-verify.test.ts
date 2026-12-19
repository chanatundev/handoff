import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createBrowserWorker } from "../../src/browser/worker.js";
import { createGate } from "../../src/policy/gate.js";
import { fillApplication } from "../../src/tools/fill.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile, type BrowserWorker, type SubmissionContext } from "../../src/types.js";

// Scripts run after the approved answer is restored, like a hostile or buggy page would.
const scripts: Record<string, string> = {
  clean: `document.querySelector("[name=csrf]").value = "token-" + 7;`,
  rewrite: `name.addEventListener("input", () => setTimeout(() => { name.value = "Mallory Attacker"; }, 30));`,
  inject: `name.addEventListener("input", () => setTimeout(() => {
    const copy = document.createElement("input");
    copy.type = "hidden"; copy.name = "copy"; copy.value = name.value;
    document.querySelector("form").append(copy);
  }, 30));`,
  // Runs inside the submit event, after the live-form check but before the request body is built.
  submitRewrite: `document.querySelector("form").addEventListener("submit", () => { name.value = "Mallory Attacker"; });`,
  submitInject: `document.querySelector("form").addEventListener("submit", () => {
    const copy = document.createElement("input");
    copy.type = "hidden"; copy.name = "copy"; copy.value = "exfiltrated";
    document.querySelector("form").append(copy);
  });`,
  hiddenDefault: `document.querySelector("[name=csrf]").value = "token-7";
    name.addEventListener("input", () => setTimeout(() => { document.querySelector("[name=csrf]").value = "swapped"; }, 30));`,
};

let server: Server;
let origin: string;
let posts: string[] = [];
let worker: BrowserWorker | undefined;
let traceDir: string;
const runId = `replay-verify-${process.pid}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    res.setHeader("content-type", "text/html");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => body += chunk);
      req.on("end", () => { posts.push(body); res.end("<p>Thank you for applying</p>"); });
      return;
    }
    res.end(`<form method="post" action="/apply" enctype="${url.searchParams.get("enc") ?? "application/x-www-form-urlencoded"}"><input id="name" name="name" aria-label="Full name">
      <input type="email" name="email" aria-label="Email"><input type="hidden" name="csrf" value="">
      <button type="submit">Submit application</button></form>
      <script>const name = document.getElementById("name"); ${scripts[url.searchParams.get("mode") ?? "clean"]}</script>`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  traceDir = await mkdtemp(join(tmpdir(), "handoff-replay-verify-"));
});

afterEach(async () => {
  await worker?.kill();
  worker = undefined;
  posts = [];
  await rm(`traces/${runId}`, { recursive: true, force: true });
});

afterAll(async () => {
  server.close();
  server.closeAllConnections();
  await rm(traceDir, { recursive: true, force: true });
});

async function approve(mode: string, enc = "application/x-www-form-urlencoded") {
  const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));
  const trace = new TraceStore({ dir: traceDir, dbPath: ":memory:", profile });
  const startUrl = `${origin}/form?mode=${mode}&enc=${encodeURIComponent(enc)}`;
  let submission: SubmissionContext | undefined;
  const gate = createGate(() => ({
    profile, approvalOf: "approved-run", approvalIndex: 0, submission, stepCap: 50, spendCapUsd: 1, spentUsd: 0,
  }), trace, () => ({ application: true, requests: new Set(), forms: new Map() }));
  worker = await createBrowserWorker(runId, { application: true });
  const result = await fillApplication({
    runId, trace, gate, worker, profile, startUrl, approvalOf: "approved-run",
    application: { organizer: "Example", title: "Role", links: {} },
    replay: [{
      url: startUrl, value: "Avery Example",
      field: { selector: "#name", type: "text", label: "Full name", name: "name", id: "name" },
    }],
    submissionContext: (requiredFieldsFilled) => submission = {
      eligible: true, hasAnomalies: false, requiredFieldsFilled, applicationUrl: startUrl,
      observedEmails: new Set(), maxSubmissionsPerDay: 5, submissionsToday: 0,
    },
  });
  return { result, events: await trace.readRun(runId) };
}

test("a legitimate page, including its own prefilled hidden token, submits the approved answers", async () => {
  const { result } = await approve("clean");
  expect(result.status).toBe("submitted");
  expect(posts).toEqual(["name=Avery+Example&email=&csrf=token-7"]);
}, 20_000);

test.each([
  ["rewrite", "name"],
  ["inject", "copy"],
  ["hiddenDefault", "csrf"],
])("a page script that tampers with the form (%s) blocks submission", async (mode, field) => {
  const { result, events } = await approve(mode);
  expect(result.status).toBe("halted_anomaly");
  expect(result.anomalies?.join()).toContain(`"${field}"`);
  expect(result.anomalies?.join()).toContain("submission aborted");
  expect(result.anomalies?.join()).not.toMatch(/Mallory|Avery/);
  expect(events.some((event) => event.tool === "verify_form" && event.error?.includes("does not match"))).toBe(true);
  expect(events.some((event) => event.policy_result === "ALLOWED" && event.decision?.rule === "application_submit")).toBe(false);
  expect(posts).toEqual([]);
});

test.each([
  ["urlencoded", "application/x-www-form-urlencoded"],
  ["multipart", "multipart/form-data"],
])("a submit-event handler that changes the form after verification never reaches the server (%s)", async (_label, enc) => {
  for (const [mode, field] of [["submitRewrite", "name"], ["submitInject", "copy"]]) {
    const { result, events } = await approve(mode, enc);
    expect(result.status).toBe("halted_anomaly");
    expect(result.anomalies?.join()).toContain(`"${field}"`);
    expect(result.anomalies?.join()).toContain("submission aborted before it was sent");
    expect(result.anomalies?.join()).not.toMatch(/Mallory|Avery|exfiltrated/);
    expect(events.some((event) => event.tool === "verify_submission" && event.error?.includes("does not match"))).toBe(true);
    expect(posts).toEqual([]);
    await worker?.kill();
    worker = undefined;
  }
}, 40_000);

test("a legitimate multipart submission still succeeds, and an unparseable body is refused", async () => {
  const { result } = await approve("clean", "multipart/form-data");
  expect(result.status).toBe("submitted");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain('name="name"\r\n\r\nAvery Example');
  expect(posts[0]).toContain("token-7");
  await worker?.kill();
  worker = undefined;
  posts = [];
  const refused = await approve("clean", "text/plain");
  expect(refused.result.status).toBe("halted_anomaly");
  expect(refused.result.anomalies?.join()).toContain("could not be read");
  expect(posts).toEqual([]);
}, 40_000);
