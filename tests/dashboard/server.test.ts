import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { chromium } from "playwright";
import request from "supertest";
import { afterEach, expect, test, vi } from "vitest";
import * as browserWorker from "../../src/browser/worker.js";
import { startDashboard } from "../../src/dashboard/server.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile, type TraceEvent } from "../../src/types.js";

const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.unstubAllEnvs();
  }
});

async function setup(portalUrl?: string) {
  const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));
  if (portalUrl) profile.allowed_domains = [new URL(portalUrl).host];
  const dir = await mkdtemp(join(tmpdir(), "handoff-dashboard-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const trace = new TraceStore({ dir, dbPath: ":memory:", profile });
  const sources = portalUrl ? [{ id: "triangle-youth-ai", url: portalUrl }] : [];
  const registry = createToolRegistry({ profile, trace, smoke: true, sources });
  const runId = dir.split("/").at(-1)!;
  cleanup.push(async () => {
    await registry.close(runId);
    await rm(join("traces", runId), { recursive: true, force: true });
  });
  const dashboard = await startDashboard({ registry, port: 0 });
  cleanup.push(dashboard.close);
  return { trace, registry, runId, dashboard, api: request(dashboard.url), context: { runId, source: "runner" } as const };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function statusEvent(runId: string, status: "running" | "failed"): TraceEvent {
  return {
    runId, type: "RUN_STATUS", status, timestamp: new Date().toISOString(),
    step: null, tool: null, input: null, observation: null, decision: null,
    policy_result: null, cost_usd: 0, screenshot_path: null, error: null,
  };
}

function allowed<T>(result: { value: T } | { decision: { reason: string } }): T {
  if ("value" in result) return result.value;
  throw new Error(result.decision.reason);
}

test("lists runs in first-seen order and binds to loopback by default", async () => {
  const { api, dashboard, trace } = await setup();
  expect(new URL(dashboard.url).hostname).toBe("127.0.0.1");
  await api.get("/api/runs").expect(200, []);
  await trace.write(statusEvent("run-z", "running"));
  await trace.write(statusEvent("run-a", "running"));
  await trace.write(statusEvent("run-z", "failed"));
  await api.get("/api/runs").expect(200, ["run-z", "run-a"]);
});

test("streams unnamed SSE backfill followed by live events and unsubscribes on disconnect", async () => {
  const { dashboard, runId, trace } = await setup();
  const historical = statusEvent(runId, "running");
  const live = statusEvent(runId, "failed");
  await trace.write(historical);
  const disconnected = deferred();
  const subscribe = trace.subscribe.bind(trace);
  vi.spyOn(trace, "subscribe").mockImplementation((...args) => {
    const unsubscribe = subscribe(...args);
    return () => { unsubscribe(); disconnected.resolve(); };
  });
  const response = await fetch(`${dashboard.url}/api/runs/${runId}/events`, {
    signal: AbortSignal.timeout(4000),
  });
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function nextEvent() {
    while (!buffer.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream closed before the event arrived");
      buffer += value;
    }
    const end = buffer.indexOf("\n\n");
    const message = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    expect(message).toMatch(/^data: [^\n]+$/);
    return JSON.parse(message.slice(6));
  }
  expect(await nextEvent()).toEqual(historical);
  await trace.write(live);
  expect(await nextEvent()).toEqual(live);
  await reader.cancel();
  await disconnected.promise;
});

test("serves UI, sample data and screenshots while rejecting other trace files and traversal", async () => {
  const { api, runId } = await setup();
  const dir = join("traces", runId);
  await mkdir(dir, { recursive: true });
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  await writeFile(join(dir, "step-0.png"), png);
  await symlink(resolve("fixtures/sample-events.jsonl"), join(dir, "step-1.png"));
  await api.get("/").expect(200, /Handoff/);
  await api.get("/fixtures/sample-events.jsonl").expect(200);
  const image = await api.get(`/traces/${runId}/step-0.png`).expect("Content-Type", /image\/png/).expect(200);
  expect(image.body).toEqual(png);
  for (const path of [
    "/traces/handoff.sqlite",
    "/traces/%2e%2e%2ffixtures/step-0.png",
    "/traces/%2e%2e/step-0.png",
    `/traces/${runId}.jsonl`,
    `/traces/${runId}/step-1.png`,
    `/traces/${runId}/step-..%2fstep-0.png`,
    `/traces/${runId}/step-9007199254740992.png`,
  ]) await api.get(path).expect(404);
});

test("replays a Portal 1 handoff card and shows the live run in the real UI", async () => {
  vi.stubEnv("PORT", "0");
  const { server } = await import("../../mocks/triangle-youth-ai/server.mjs");
  if (!server.listening) await once(server, "listening");
  cleanup.push(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const { api, dashboard, registry, runId, context } = await setup(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage();
  await page.goto(dashboard.url);
  await api.get(`/api/runs/${runId}/card`).expect(404);
  allowed(await registry.invoke("find_opportunities", {}, context));
  await page.waitForFunction((id) => document.querySelector<HTMLSelectElement>("#run-select")?.value === id &&
    document.querySelector("#timeline li") && !document.body.innerText.includes("DEMO DATA"), runId);
  allowed(await registry.invoke("check_eligibility", {}, context));
  allowed(await registry.invoke("fill_form", {}, context));
  const { card } = allowed(await registry.invoke("prepare_handoff", {}, context));
  expect(card?.filled_fields).toHaveLength(12);
  const saved = await api.get(`/api/runs/${runId}/card`).expect(200);
  expect(saved.body.filled_fields).toContainEqual({ selector: "#email", value: "[REDACTED]" });
  await page.waitForFunction(() => document.querySelector("#status")?.getAttribute("data-status") === "handoff_ready");
  expect(await page.locator("body").innerText()).not.toContain("DEMO DATA");
}, 20_000);

test("kill aborts an in-flight Next click before it sends the portal action", async () => {
  const portal = express();
  const clickStarted = deferred();
  const launchWorker = browserWorker.createBrowserWorker;
  const launch = vi.spyOn(browserWorker, "createBrowserWorker").mockImplementationOnce(async (...args) => {
    const worker = await launchWorker(...args);
    const click = worker.click;
    worker.click = (...clickArgs) => {
      const pending = click(...clickArgs);
      clickStarted.resolve();
      return pending;
    };
    return worker;
  });
  cleanup.push(async () => launch.mockRestore());
  let actionHits = 0;
  portal.get("/", (_req, res) => res.send(`
    <h1>Triangle Youth AI</h1><p>High school students ages 14-18 in NC.
    Deadline: 2026-12-15. No application fee; parent consent required.</p>
    <a href="/apply">Apply Now</a>
  `));
  portal.get("/apply", (_req, res) => res.send(`
    <h1>Step 1: Applicant Info</h1>
    <form method="post" action="/apply/step1">
      <button type="submit" disabled>Next</button>
    </form>
  `));
  portal.post("/apply/step1", (_req, res) => {
    actionHits++;
    res.sendStatus(204);
  });
  const server = portal.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const { api, trace, registry, runId, context } = await setup(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  allowed(await registry.invoke("find_opportunities", {}, context));
  expect(allowed(await registry.invoke("check_eligibility", {}, context)).eligibility).toBe("eligible");

  const filling = registry.invoke("fill_form", {}, context);
  await Promise.race([
    clickStarted.promise,
    filling.then(() => { throw new Error("Fill ended before the browser attempted the click"); }),
  ]);
  await api.post("/api/kill").send({ runId }).expect(204);
  await expect(filling).rejects.toMatchObject({ name: "AbortError" });
  expect(allowed(await registry.invoke("track_status", {}, context)).status).toBe("killed");
  const events = await trace.readRun(runId);
  expect(events.filter((event) => event.type === "KILLED_BY_USER")).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({ type: "STEP", tool: "click", error: expect.any(String) }));
  expect(events.filter((event) => event.type === "RUN_STATUS" && event.status === "killed")).toHaveLength(1);
  expect(actionHits).toBe(0);
}, 20_000);
