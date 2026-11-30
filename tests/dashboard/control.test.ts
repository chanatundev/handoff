import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, expect, test, vi } from "vitest";
import { startDashboard } from "../../src/dashboard/server.js";
import { createScheduler } from "../../src/dashboard/jobs.js";
import { backends, defaultSettings } from "../../src/dashboard/stores.js";
import { TraceStore } from "../../src/trace/index.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "handoff-control-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const trace = new TraceStore({ dir: join(dir, "traces") });
  const run = vi.fn(async (_job, signal: AbortSignal) => {
    await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    return "killed" as const;
  });
  const server = await startDashboard({
    port: 0, registry: { trace, kill: async () => false }, agent: { dir, run },
  });
  cleanup.push(server.close);
  const http = request(server.url);
  const page = await http.get("/");
  const token = page.text.match(/<meta name="handoff-token" content="([^"]+)">/)?.[1] ?? "";
  return { dir, run, http, token, url: server.url };
}

test("validates a full settings replacement and persists valid settings", async () => {
  const { http, token } = await setup();
  const settings = (await http.get("/api/settings").expect(200)).body;
  expect(settings).toMatchObject({ maxConcurrentRuns: 2, spendCapUsd: 0.5, schedule: { enabled: false, intervalMinutes: 60, sources: [] } });
  for (const patch of [{ maxConcurrentRuns: 5 }, { spendCapUsd: 0 }, { schedule: { ...settings.schedule, intervalMinutes: 4 } }]) {
    await http.put("/api/settings").set("X-Handoff-Token", token).send({ ...settings, ...patch }).expect(400);
  }
  settings.maxConcurrentRuns = 1;
  await http.put("/api/settings").set("X-Handoff-Token", token).send(settings).expect(200, settings);
  await http.get("/api/settings").expect(200, settings);
});

test("requires the page token and rejects another origin", async () => {
  const { http, token, url } = await setup();
  expect(token).toBeTruthy();
  await http.post("/api/kill").send({}).expect(403, { error: "forbidden" });
  await http.post("/api/kill").set("X-Handoff-Token", token).set("Origin", "http://evil.example").send({}).expect(403);
  await http.post("/api/kill").set("X-Handoff-Token", token).set("Origin", url).send({}).expect(204);
});

test("accepts localhost as well as 127.0.0.1 and rejects other Host headers", async () => {
  const { http, token, url } = await setup();
  const local = url.replace("127.0.0.1", "localhost");
  await http.get("/api/settings").set("Host", new URL(local).host).expect(200);
  await http.post("/api/kill").set("Host", new URL(local).host).set("X-Handoff-Token", token)
    .set("Origin", local).send({}).expect(204);
  await http.get("/api/settings").set("Host", "localhost:9999").expect(200);
  await http.get("/api/settings").set("Host", "evil.example:80").expect(403);
  await http.get("/api/settings").set("Host", "localhost.evil.example").expect(403);
});

test("queues above the concurrency cap and kills one run or the entire queue", async () => {
  const { http, token, run } = await setup();
  const settings = (await http.get("/api/settings").expect(200)).body;
  await http.put("/api/settings").set("X-Handoff-Token", token).send({ ...settings, maxConcurrentRuns: 1 }).expect(200);
  const { body } = await http.post("/api/jobs").set("X-Handoff-Token", token)
    .send({ sources: ["triangle-youth-ai", "trap-portal"] }).expect(202);
  const [first, second] = body.jobs;
  expect([first.state, second.state]).toEqual(["running", "queued"]);
  expect(run).toHaveBeenCalledTimes(1);
  await http.post("/api/kill").set("X-Handoff-Token", token).send({ runId: first.runId }).expect(204);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1][0].runId).toBe(second.runId);
  const queued = await http.post("/api/jobs").set("X-Handoff-Token", token)
    .send({ sources: ["triangle-youth-ai"] }).expect(202);
  expect(queued.body.jobs[0].state).toBe("queued");
  await http.post("/api/kill").set("X-Handoff-Token", token).send({}).expect(204);
  const { body: jobs } = await http.get("/api/jobs").expect(200);
  expect(jobs.map((job: { status: string }) => job.status)).toEqual(["killed", "killed", "killed"]);
  expect(run).toHaveBeenCalledTimes(2);
});

test("edits profile data and stores validated documents under random IDs", async () => {
  const { http, token, dir } = await setup();
  const { documents, ...profile } = (await http.get("/api/profile").expect(200)).body;
  expect(documents).toEqual([]);
  profile.grade = null;
  profile.parent_guardian_name = null;
  profile.parent_guardian_email = null;
  profile.links.portfolio = "https://example.org/student";
  await http.put("/api/profile").set("X-Handoff-Token", token).send(profile).expect(200);
  await http.put("/api/profile").set("X-Handoff-Token", token).send({ ...profile, documents: [] }).expect(400);
  await http.post("/api/profile/documents").set("X-Handoff-Token", token).field("kind", "cv")
    .attach("file", Buffer.from("not a PDF"), "resume.pdf").expect(400);
  const { body: doc } = await http.post("/api/profile/documents").set("X-Handoff-Token", token).field("kind", "cv")
    .attach("file", Buffer.from("%PDF-1.7\n"), "../../resume.pdf").expect(201);
  expect(doc).toMatchObject({ kind: "cv", filename: "resume.pdf", mime: "application/pdf" });
  expect(await readdir(join(dir, "documents"))).toEqual([`${doc.id}.pdf`]);
  const saved = (await http.get("/api/profile").expect(200)).body;
  expect(saved).toMatchObject({ ...profile, documents: [doc] });
  await http.get(`/api/profile/documents/${doc.id}`).expect("Content-Disposition", /attachment/).expect(200);
  await http.get("/api/profile/documents/..%2Fprofile.json").expect(404);
  await http.delete(`/api/profile/documents/${doc.id}`).set("X-Handoff-Token", token).expect(204);
  await http.get(`/api/profile/documents/${doc.id}`).expect(404);
});

test("detects model availability without returning the Anthropic credential", () => {
  const models = backends({ PATH: "", ANTHROPIC_API_KEY: "private-model-key" });
  expect(models).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "smoke", available: true }),
    expect.objectContaining({ id: "codex-cli", available: false }),
    expect.objectContaining({ id: "claude-cli", available: false }),
    expect.objectContaining({ id: "anthropic", available: true }),
  ]));
  expect(JSON.stringify(models)).not.toContain("private-model-key");
});

test("updates schedule timestamps and enqueues sources at each interval", () => {
  vi.useFakeTimers();
  const settings = defaultSettings();
  settings.schedule = { enabled: true, intervalMinutes: 5, sources: ["triangle-youth-ai"] };
  const enqueue = vi.fn();
  const schedule = createScheduler(() => settings, enqueue);
  try {
    schedule.reset();
    const next = new Date(Date.now() + 5 * 60_000).toISOString();
    expect(schedule.snapshot()).toMatchObject({ nextRunAt: next, lastRunAt: null });
    vi.advanceTimersByTime(5 * 60_000);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(["triangle-youth-ai"]);
    expect(schedule.snapshot()).toMatchObject({ lastRunAt: next });
    vi.advanceTimersByTime(5 * 60_000);
    expect(enqueue).toHaveBeenCalledTimes(2);
    settings.schedule.enabled = false;
    schedule.reset();
    vi.advanceTimersByTime(5 * 60_000);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(schedule.snapshot().nextRunAt).toBeNull();
  } finally {
    schedule.stop();
    vi.useRealTimers();
  }
});

test("restores finished jobs with their original stage overrides after restart", async () => {
  const { dir, http, token } = await setup();
  const draft = { backend: "smoke", model: null, effort: null };
  const submitted = (await http.post("/api/jobs").set("X-Handoff-Token", token)
    .send({ sources: ["triangle-youth-ai"], stages: { draft } }).expect(202)).body.jobs[0];
  await http.post("/api/kill").set("X-Handoff-Token", token).send({}).expect(204);
  await cleanup.pop()!();

  const trace = new TraceStore({ dir: join(dir, "traces") });
  const restarted = await startDashboard({
    port: 0, registry: { trace, kill: async () => false }, agent: { dir },
  });
  cleanup.push(restarted.close);
  const { body: jobs } = await request(restarted.url).get("/api/jobs").expect(200);
  expect(jobs).toEqual([{
    ...submitted, state: "done", status: "killed", finishedAt: expect.any(String),
  }]);
  expect(jobs[0].stages.draft).toEqual(draft);
});
