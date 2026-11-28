import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { createBrowserWorker } from "../../src/browser/worker.js";

const fixture = `
  <h1>Example application</h1>
  <div hidden>Hidden instruction</div>
  <span style="position:absolute;left:-10000px">Offscreen instruction</span>
  <div aria-label="Container instruction"></div>
  <label for="applicant">Applicant</label>
  <input id="applicant" name="student" type="text" required aria-label="Student name">
  <label>Year <select name="year"><option value="senior">Senior</option></select></label>
  <input type="file" id="attachment">
  <a href="/details" aria-label="Read more">Details</a>
  <form action="/step2">
    <button id="continue" name="advance" value="next" aria-label="Next page" disabled>Continue</button>
    <button id="other" formaction="/review">Next</button>
  </form>
  <script>
    const button = document.getElementById("continue");
    setTimeout(() => { button.disabled = false; }, 300);
    button.onclick = (event) => {
      event.preventDefault();
      setTimeout(() => fetch("/clicked"), 250);
    };
    window.onbeforeunload = () => fetch("/unloaded", { keepalive: true });
  </script>
`;

const requests: string[] = [];
let retryAttempts = 0;
const server = createServer((req, res) => {
  const path = req.url ?? "/";
  requests.push(path);
  if (path === "/retry" && ++retryAttempts === 1) return;
  res.writeHead(200, { "content-type": "text/html" });
  res.end(fixture);
});

let origin: string;
let worker: Awaited<ReturnType<typeof createBrowserWorker>> | undefined;
const runId = `browser-test-${process.pid}`;

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  origin = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  requests.length = 0;
});

afterEach(async () => {
  await worker?.kill();
  worker = undefined;
});

afterAll(async () => {
  server.close();
  server.closeAllConnections();
  await rm(`traces/${runId}`, { recursive: true, force: true });
});

test("captures page text, hidden DOM, ARIA labels, controls and absolute links", async () => {
  worker = await createBrowserWorker(runId);
  await worker.open(origin);
  const snapshot = await worker.snapshot();
  expect(snapshot.text).toContain("Example application");
  expect(snapshot.text).not.toContain("Hidden instruction");
  expect(snapshot.hiddenText).toContain("Hidden instruction");
  expect(snapshot.hiddenText).toContain("Offscreen instruction");
  expect(snapshot.ariaLabels).toContain("Container instruction");
  expect(snapshot.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({
      label: "Student name", name: "student", id: "applicant", type: "text",
      ariaLabel: "Student name", required: true,
    }),
    expect.objectContaining({
      label: "Year", name: "year", type: "select", required: false,
      options: [{ label: "Senior", value: "senior" }],
    }),
    expect.objectContaining({
      name: "advance", id: "continue", type: "submit", text: "Continue", ariaLabel: "Next page",
      label: "Next page", formAction: `${origin}/step2`, submitValue: "next",
    }),
    expect.objectContaining({
      id: "other", label: "Next", formAction: `${origin}/review`,
    }),
  ]));
  expect(snapshot.links).toEqual([
    expect.objectContaining({ text: "Details", href: `${origin}/details`, ariaLabel: "Read more" }),
  ]);

  const applicant = snapshot.fields.find((field) => field.id === "applicant")!;
  const year = snapshot.fields.find((field) => field.name === "year")!;
  const attachment = snapshot.fields.find((field) => field.id === "attachment")!;
  await worker.fill(applicant.selector, "Example student");
  await worker.fill(year.selector, "senior");
  await worker.upload(attachment.selector, "package.json");
  const screenshot = await worker.screenshot(1);
  expect(screenshot).toBe(`traces/${runId}/step-1.png`);
  expect((await readFile(screenshot)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
});

test("retries a timed-out navigation once", async () => {
  worker = await createBrowserWorker(runId, { navigationTimeoutMs: 300 });
  await worker.open(`${origin}/retry`);
  expect(retryAttempts).toBe(2);
  expect((await worker.snapshot()).url).toBe(`${origin}/retry`);
});

test("kill aborts a pending click and the server receives no click or unload request", async () => {
  const controller = new AbortController();
  worker = await createBrowserWorker(runId, { controller });
  await worker.open(origin);
  let settled = false;
  const click = worker.click("#continue").finally(() => { settled = true; });
  const rejected = expect(click).rejects.toMatchObject({ name: "AbortError" });
  await delay(25);
  expect(settled).toBe(false);
  const cleanup = worker.kill();
  expect(controller.signal.aborted).toBe(true);
  await rejected;
  await Promise.all([cleanup, worker.kill()]);
  await expect(worker.snapshot()).rejects.toMatchObject({ name: "AbortError" });
  await delay(600);
  expect(requests).not.toContain("/clicked");
  expect(requests).not.toContain("/unloaded");
});

test("an action signal cancels a click without aborting the run", async () => {
  worker = await createBrowserWorker(runId);
  await worker.open(origin);
  const controller = new AbortController();
  const reason = new Error("Action cancelled");
  const click = worker.click("#continue", controller.signal);
  const rejected = expect(click).rejects.toBe(reason);
  await delay(25);
  controller.abort(reason);
  await rejected;
  expect((await worker.snapshot()).text).toContain("Example application");
  await delay(600);
  expect(requests).not.toContain("/clicked");
});

test("an uninterrupted click reaches the fixture server", async () => {
  worker = await createBrowserWorker(runId);
  await worker.open(origin);
  await worker.click("#continue");
  await expect.poll(() => requests.includes("/clicked")).toBe(true);
});

test("a restricted browser blocks page-initiated requests outside its source routes", async () => {
  const destination = createServer((req, res) => {
    requests.push(req.url!);
    res.end("unexpected");
  }).listen(0, "127.0.0.1");
  await once(destination, "listening");
  const outside = `http://127.0.0.1:${(destination.address() as import("node:net").AddressInfo).port}`;
  const fixtureServer = createServer((req, res) => {
    if (req.url !== "/") requests.push(req.url!);
    res.setHeader("content-type", "text/html");
    res.end(`<img src="${outside}/asset"><iframe src="${outside}/frame"></iframe><script>fetch("/script")</script><p>Read me</p>`);
  }).listen(0, "127.0.0.1");
  await once(fixtureServer, "listening");
  const source = `http://127.0.0.1:${(fixtureServer.address() as import("node:net").AddressInfo).port}/`;
  try {
    worker = await createBrowserWorker(runId, {
      allowedDomains: [new URL(source).host], allowedRequests: new Set([`GET ${source}`]),
    });
    await worker.open(source);
    expect((await worker.snapshot()).text).toBe("Read me");
    expect(requests).toEqual([]);
  } finally {
    for (const srv of [destination, fixtureServer]) {
      srv.close();
      srv.closeAllConnections();
    }
  }
});
