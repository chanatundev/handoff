import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, expect, test, vi } from "vitest";
import type { AgentOptions } from "../../src/dashboard/control.js";
import { startDashboard } from "../../src/dashboard/server.js";
import { createScheduler } from "../../src/dashboard/jobs.js";
import { backends, defaultSettings, settingsStore } from "../../src/dashboard/stores.js";
import { TraceStore } from "../../src/trace/index.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(options: Pick<AgentOptions, "fetch" | "backend"> = {}, hmacKey?: string) {
  const dir = await mkdtemp(join(tmpdir(), "handoff-control-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const trace = new TraceStore({ hmacKey, dir: join(dir, "traces") });
  const run = vi.fn(async (_job, signal: AbortSignal) => {
    await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    return "killed" as const;
  });
  const server = await startDashboard({
    port: 0, registry: { trace, kill: async () => false }, agent: { dir, run, ...options },
  });
  cleanup.push(server.close);
  const http = request(server.url);
  const page = await http.get("/");
  const token = page.text.match(/<meta name="handoff-token" content="([^"]+)">/)?.[1] ?? "";
  return { dir, run, http, token, trace, url: server.url };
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

test("serves PDF documents inline for preview and as attachments otherwise", async () => {
  const { http } = await setup();
  const [doc] = (await http.get("/api/profile").expect(200)).body.documents;
  const inline = await http.get(`/api/profile/documents/${doc.id}?inline=1`).expect(200);
  expect(inline.headers["content-type"]).toContain("application/pdf");
  expect(inline.headers["content-disposition"]).toBe("inline");
  const download = await http.get(`/api/profile/documents/${doc.id}`).expect(200);
  expect(download.headers["content-disposition"]).toContain("attachment");
});

test("edits profile data and stores validated documents under random IDs", async () => {
  const { http, token, dir } = await setup();
  const { documents, ...profile } = (await http.get("/api/profile").expect(200)).body;
  expect(documents).toEqual([expect.objectContaining({ filename: "sample-resume.pdf" })]);
  profile.grade = null;
  profile.parent_guardian_name = null;
  profile.parent_guardian_email = null;
  profile.links.portfolio = "https://example.org/student";
  await http.put("/api/profile").set("X-Handoff-Token", token).send(profile).expect(200);
  await http.put("/api/profile").set("X-Handoff-Token", token).send({ ...profile, documents: [], answer_library: [], is_sample: true }).expect(200);
  await http.post("/api/profile/documents").set("X-Handoff-Token", token).field("kind", "cv")
    .attach("file", Buffer.from("not a PDF"), "resume.pdf").expect(400);
  const { body: doc } = await http.post("/api/profile/documents").set("X-Handoff-Token", token).field("kind", "cv")
    .attach("file", Buffer.from("%PDF-1.7\n"), "../../resume.pdf").expect(201);
  expect(doc).toMatchObject({ kind: "cv", filename: "resume.pdf", mime: "application/pdf" });
  expect(await readdir(join(dir, "documents"))).toEqual([`${doc.id}.pdf`]);
  const saved = (await http.get("/api/profile").expect(200)).body;
  expect(saved).toMatchObject({ ...profile, is_sample: false, documents: [...documents, doc] });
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

test("lists disabled official boards, validates source targets, filters postings, and queues exact IDs", async () => {
  const boardFetch = vi.fn(async () => Response.json([
    { id: "1", text: "Software Engineering Intern", applyUrl: "https://jobs.lever.co/acme/1/apply", hostedUrl: "https://jobs.lever.co/acme/1", categories: { location: "Raleigh" } },
    { id: "2", text: "Staff Accountant", applyUrl: "https://jobs.lever.co/acme/2/apply", hostedUrl: "https://jobs.lever.co/acme/2" },
  ]));
  const { http, token, run } = await setup({ fetch: boardFetch });
  const auth = { "X-Handoff-Token": token };
  const builtins = (await http.get("/api/sources").expect(200)).body;
  expect(builtins.filter(source => ["greenhouse", "lever", "ashby"].includes(source.kind)).length).toBeGreaterThan(100);
  expect(builtins.every(source => source.enabled)).toBe(true);
  expect(boardFetch).not.toHaveBeenCalled();
  await http.delete("/api/sources/palantir").set(auth).expect(400);
  await http.put("/api/sources/palantir").set(auth).send({ enabled: false }).expect(200);
  await http.post("/api/jobs").set(auth).send({ sources: ["palantir"] }).expect(400);
  await http.put("/api/sources/palantir").set(auth).send({ enabled: true }).expect(200);
  const input = { name: "Acme Labs", kind: "lever", target: "acme", url: "https://jobs.lever.co/acme", enabled: true, keywords: ["intern"] };
  await http.post("/api/sources").set(auth).send({ ...input, target: "../x" }).expect(400);
  const { body: source } = await http.post("/api/sources").set(auth).send(input).expect(201);
  expect(source).toEqual({ ...input, id: "acme-labs", builtin: false });
  expect(boardFetch).toHaveBeenCalledWith("https://api.lever.co/v0/postings/acme?mode=json", expect.objectContaining({ credentials: "omit" }));
  await http.get("/api/sources/acme-labs/postings").expect(200, { postings: [{
    id: "1", title: "Software Engineering Intern", location: "Raleigh", url: "https://jobs.lever.co/acme/1", updatedAt: null,
  }] });
  await http.post("/api/jobs").set(auth).send({
    sources: [source.id], postings: { [source.id]: ["1"] },
  }).expect(202);
  await vi.waitFor(() => expect(run.mock.calls[0]?.[3]).toMatchObject({ postingIds: ["1"], autoSubmit: false, maxSubmissionsPerDay: 5 }));
  await http.put("/api/sources/acme-labs").set(auth).send({ enabled: false }).expect(200, { ...source, enabled: false });
  await http.delete("/api/sources/acme-labs").set(auth).expect(204);
  await http.get("/api/sources/acme-labs/postings").expect(404);
});

test("skips unmatched boards before enqueue and honors explicit posting IDs", async () => {
  const { http, token, trace, run } = await setup({ fetch: async url => {
    const text = String(url).includes("palantir") ? "Staff Accountant" : "Early Career Engineer";
    const absoluteUrl = "https://job-boards.greenhouse.io/datadog/jobs/1";
    return Response.json(String(url).includes("palantir")
      ? [{ id: "1", text, hostedUrl: "https://jobs.lever.co/palantir/1", applyUrl: "https://jobs.lever.co/palantir/1/apply" }]
      : { jobs: [{ id: 1, title: text, absolute_url: absoluteUrl }] });
  } });
  const auth = { "X-Handoff-Token": token };
  const { body } = await http.post("/api/jobs").set(auth).send({ sources: ["palantir", "datadog"] }).expect(202);
  expect(body.skipped).toEqual([{ source: "palantir", reason: "No matching postings" }]);
  expect(body.jobs.map((job: { source: string }) => job.source)).toEqual(["datadog"]);
  expect(await trace.listRuns()).toEqual([body.jobs[0].runId]);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

  const explicit = await http.post("/api/jobs").set(auth)
    .send({ sources: ["palantir"], postings: { palantir: ["1"] } }).expect(202);
  expect(explicit.body.jobs.map((job: { source: string }) => job.source)).toEqual(["palantir"]);
  expect(explicit.body.skipped).toEqual([]);
});

test("kill all cancels a batch still checking its board feeds", async () => {
  const boardFetch = vi.fn<typeof fetch>(async (_url, options) => {
    const signal = options?.signal;
    if (!signal) throw new Error("Expected a cancellation signal");
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { http, token, run } = await setup({ fetch: boardFetch });
  const auth = { "X-Handoff-Token": token };
  const enqueuing = http.post("/api/jobs").set(auth).send({ sources: ["palantir"] }).expect(202).then(result => result.body);
  await vi.waitFor(() => expect(boardFetch).toHaveBeenCalledTimes(1));
  await http.post("/api/kill").set(auth).send({}).expect(204);
  expect(await enqueuing).toEqual({ jobs: [], skipped: [{ source: "palantir", reason: "Enqueue cancelled" }] });
  expect(run).not.toHaveBeenCalled();
});

test("manages answers independently and restores the sample profile and résumé", async () => {
  const { http, token } = await setup();
  const auth = { "X-Handoff-Token": token };
  const answer = { question: "Where are you based?", answer: "Chicago", category: "logistics", opportunity: null, tags: ["location"] };
  const { body: entry } = await http.post("/api/profile/answers").set(auth).send(answer).expect(201);
  expect(entry).toMatchObject({ ...answer, source: "user", updatedAt: expect.any(String), usedCount: 0 });
  const { body: profile } = await http.get("/api/profile").expect(200);
  const saved = (await http.put("/api/profile").set(auth).send({ ...profile, answer_library: [] }).expect(200)).body;
  expect(saved).toMatchObject({ is_sample: false, answer_library: expect.arrayContaining([entry]) });
  await http.get("/api/profile/answers?q=chicago&category=logistics&opportunity=null").expect(200, [entry]);
  await http.put(`/api/profile/answers/${entry.id}`).set(auth).send({ ...answer, answer: "Raleigh" }).expect(200);
  await http.delete(`/api/profile/answers/${entry.id}`).set(auth).expect(204);
  await http.get("/api/profile/answers?q=Where%20are%20you%20based").expect(200, []);
  const reset = (await http.post("/api/profile/reset-sample").set(auth).expect(200)).body;
  expect(reset).toMatchObject({ is_sample: true, age: 21, documents: [{ filename: "sample-resume.pdf" }] });
});

test("extracts from the sample PDF using the draft model and reports LinkedIn authwalls", async () => {
  const complete = vi.fn(async () => ({ json: {
    experiences: [{ title: "Software Engineering Intern", org: "Pine Street Labs", start: "2026-05", end: "2026-08", summary: "Queue dashboard" }],
    education: [],
  } }));
  const backend = vi.fn(() => ({ complete })) as unknown as NonNullable<AgentOptions["backend"]>;
  const noCookieFetch = vi.fn(async () => new Response("", { status: 302, headers: { location: "/authwall" } }));
  const { http, token } = await setup({ fetch: noCookieFetch, backend });
  const auth = { "X-Handoff-Token": token };
  const { body: settings } = await http.get("/api/settings").expect(200);
  settings.stages.draft = { backend: "claude-cli", model: "claude-haiku-5-5", effort: "medium" };
  await http.put("/api/settings").set(auth).send(settings).expect(200);
  const { body: profile } = await http.get("/api/profile").expect(200);
  const path = "/api/profile/experiences/extract";
  const { body: pdf } = await http.post(path).set(auth).send({ documentId: profile.documents[0].id, scope: "experiences" }).expect(202);
  await vi.waitFor(async () => {
    const { body } = await http.get(`${path}/${pdf.taskId}`).expect(200);
    expect(body).toMatchObject({ state: "done", experiences: [{ id: expect.any(String), org: "Pine Street Labs" }], education: [] });
  });
  expect(backend).toHaveBeenCalledWith(expect.objectContaining({ backend: "claude-cli", model: "claude-haiku-5-5", reasoningEffort: "medium" }));
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ user: expect.stringContaining("Avery Example") }));
  const { body: linkedin } = await http.post(path).set(auth).send({ linkedinUrl: "https://www.linkedin.com/in/example" }).expect(202);
  await vi.waitFor(async () => {
    const { body } = await http.get(`${path}/${linkedin.taskId}`).expect(200);
    expect(body).toMatchObject({ state: "failed", hint: "LinkedIn needs sign-in. Use More → Save to PDF on your profile and upload it, or use your CV." });
  });
  expect(noCookieFetch).toHaveBeenCalledWith("https://www.linkedin.com/in/example", expect.objectContaining({ credentials: "omit" }));
  expect((await http.get("/api/profile").expect(200)).body.experiences).toEqual(profile.experiences);
});

const searchInput = {
  name: "Web search: systems", kind: "search", target: "systems intern",
  url: "https://keenable.ai/", enabled: true, keywords: [],
};

test("creates, updates, and deletes search sources with bounded keyword targets", async () => {
  const { http, token } = await setup();
  const auth = { "X-Handoff-Token": token };
  const builtins = (await http.get("/api/sources").expect(200)).body;
  expect(builtins).toContainEqual(expect.objectContaining({ kind: "search", builtin: true, enabled: true }));
  for (const target of ["  ", "x".repeat(121)]) {
    await http.post("/api/sources").set(auth).send({ ...searchInput, target }).expect(400);
  }
  const { body: source } = await http.post("/api/sources").set(auth).send(searchInput).expect(201);
  expect(source).toMatchObject({ ...searchInput, searchAvailable: true });
  const path = "/api/sources/" + source.id;
  await http.put(path).set(auth).send({ target: "x".repeat(121) }).expect(400);
  const updated = (await http.put(path).set(auth).send({ target: "compiler intern" }).expect(200)).body;
  expect(updated).toMatchObject({ target: "compiler intern", searchAvailable: true });
  await http.delete(path).set(auth).expect(204);
  await http.get(path + "/postings").expect(404);
});

test("caps cached search listings at 25 and refreshes after 15 minutes", async () => {
  let generation = 0;
  const searchFetch = vi.fn(async () => Response.json({
    results: Array.from({ length: 30 }, (_, i) => ({
      title: "Systems intern " + generation, url: "https://boards.greenhouse.io/acme/jobs/" + i,
    })),
  }));
  const { http, token } = await setup({ fetch: searchFetch });
  const { body: source } = await http.post("/api/sources").set("X-Handoff-Token", token).send(searchInput).expect(201);
  const path = "/api/sources/" + source.id + "/postings";
  const time = vi.spyOn(Date, "now");
  cleanup.push(async () => { time.mockRestore(); });
  const now = Date.now();
  time.mockReturnValue(now);
  const { body } = await http.get(path).expect(200);
  expect(body.postings).toHaveLength(25);
  expect(body.postings[0]).toEqual({
    id: "greenhouse/acme/0", title: "Systems intern 0", location: "",
    url: "https://job-boards.greenhouse.io/acme/jobs/0", updatedAt: null,
  });
  generation++;
  time.mockReturnValue(now + 899_999);
  await http.get(path).expect(200, body);
  time.mockReturnValue(now + 900_000);
  const refreshed = (await http.get(path).expect(200)).body;
  expect(refreshed.postings[0].title).toBe("Systems intern 1");
});

test("reports a clear reason if keyless search is unavailable", async () => {
  vi.stubEnv("KEENABLE_API_KEY", "");
  cleanup.push(async () => { vi.unstubAllEnvs(); });
  const searchFetch = vi.fn(async () => Response.json({ results: [] }))
    .mockImplementationOnce(async () => new Response(null, { status: 404 }));
  const { http, token } = await setup({ fetch: searchFetch });
  const { body: source } = await http.post("/api/sources").set("X-Handoff-Token", token).send(searchInput).expect(201);
  const failure = (await http.get("/api/sources/" + source.id + "/postings").expect(502)).body;
  expect(failure.details).toMatch(/KEENABLE_API_KEY/);
  const list = (await http.get("/api/sources").expect(200)).body;
  expect(list).toContainEqual(expect.objectContaining({
    id: source.id, searchAvailable: false, searchReason: expect.stringMatching(/HTTP 404.*KEENABLE_API_KEY/),
  }));
  await http.get("/api/sources/" + source.id + "/postings").expect(200, { postings: [] });
  const recovered = (await http.get("/api/sources").expect(200)).body.find(item => item.id === source.id);
  expect(recovered.searchAvailable).toBe(true);
  expect(recovered).not.toHaveProperty("searchReason");
});

test("ships the verified job boards as enabled builtin sources", async () => {
  const { http } = await setup();
  const sources = (await http.get("/api/sources").expect(200)).body as { id: string; kind: string; enabled: boolean; builtin: boolean }[];
  const boards = sources.filter(source => ["greenhouse", "lever", "ashby"].includes(source.kind));
  expect(boards.length).toBeGreaterThan(100);
  expect(new Set(sources.map(source => source.id)).size).toBe(sources.length);
  expect(boards.every(board => board.builtin && board.enabled)).toBe(true);
});

test.each([undefined, 4])("migrates v4 opt-in once (version %s) and preserves a later explicit opt-in", async settingsVersion => {
  const { dir } = await setup();
  const path = join(dir, "settings.json");
  const old = { ...defaultSettings(), autoSubmit: true, maxSubmissionsPerDay: 7, settingsVersion };
  await writeFile(path, JSON.stringify(old));
  const store = settingsStore(dir);
  expect(store.read()).toMatchObject({ autoSubmit: false, maxSubmissionsPerDay: 7 });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ settingsVersion: 5, autoSubmit: false });
  store.write({ ...store.read(), autoSubmit: true });
  expect(settingsStore(dir).read().autoSubmit).toBe(true);
});

test("rejects a running original and kills a queued approval before execution", async () => {
  const { http, token, trace, run } = await setup({}, "k".repeat(32));
  const auth = { "X-Handoff-Token": token };
  const settings = (await http.get("/api/settings").expect(200)).body;
  await http.put("/api/settings").set(auth).send({ ...settings, maxConcurrentRuns: 1 }).expect(200);
  const { body } = await http.post("/api/jobs").set(auth).send({ sources: ["triangle-youth-ai"] }).expect(202);
  const active = body.jobs[0].runId;
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await http.post("/api/submit").set(auth).send({ runIds: [active] }).expect(400);
  await trace.write({
    type: "RUN_STATUS", runId: "ready", status: "handoff_ready", timestamp: new Date().toISOString(),
    step: null, tool: null, input: null, observation: null, decision: null, policy_result: null,
    cost_usd: 0, screenshot_path: null, error: null,
  });
  await http.post("/api/submit").set(auth).send({ runIds: ["ready", "unknown"] }).expect(400);
  await http.post("/api/submit").set(auth).send({ runIds: ["ready", "ready"] }).expect(400);
  const approve = () => http.post("/api/submit").set(auth).send({ runIds: ["ready"] });
  await approve().expect(409, { error: "This run has no recorded application values. Please re-run this application first." });
  const readReplays = vi.spyOn(trace, "readReplays").mockReturnValue([
    { opportunity: {} as never, application: true, isSample: true, requests: [], forms: [], fields: [] },
  ]);
  await approve().expect(409);
  expect((await http.get("/api/jobs")).body).toHaveLength(2);
  readReplays.mockReturnValue([{
    opportunity: {} as never, application: true, isSample: true, requests: [], forms: [],
    fields: [{ url: "https://example.com", field: { selector: "#name", type: "text" }, value: "Avery Example" }],
  }]);
  const { body: approval } = await approve().expect(202);
  expect(approval.jobs[0]).toMatchObject({ state: "queued", trigger: "approval", approvalOf: "ready" });
  await http.post("/api/kill").set(auth).send({ runId: approval.jobs[0].runId }).expect(204);
  await http.post("/api/kill").set(auth).send({}).expect(204);
  expect(run).toHaveBeenCalledTimes(1);
  expect((await http.get("/api/jobs").expect(200)).body).toContainEqual(expect.objectContaining({
    runId: approval.jobs[0].runId, status: "killed", approvalOf: "ready",
  }));
});

test("reviews and merges full smoke extraction from a renamed copy of the sample CV", async () => {
  const { http, token } = await setup();
  const auth = { "X-Handoff-Token": token };
  const settings = (await http.get("/api/settings").expect(200)).body;
  settings.stages.draft = { backend: "smoke", model: null, effort: null };
  await http.put("/api/settings").set(auth).send(settings).expect(200);
  const original = (await http.get("/api/profile").expect(200)).body;
  await http.put("/api/profile").set(auth).send({ ...original, full_name: "Other User", email: "other@example.org", phone: "555-1234" }).expect(200);
  const { body: upload } = await http.post("/api/profile/documents").set(auth)
    .field("kind", "cv").attach("file", "fixtures/sample-resume.pdf", "renamed.pdf").expect(201);
  const path = "/api/profile/experiences/extract";
  const { body: { taskId } } = await http.post(path).set(auth).send({ documentId: upload.id }).expect(202);
  let draft: { profile: Record<string, unknown>; answers: unknown[] };
  await vi.waitFor(async () => {
    const { body } = await http.get(`${path}/${taskId}`).expect(200);
    expect(body).toMatchObject({
      state: "done", profile: {
        full_name: "Avery Example", email: "avery.student@example.com", is_sample: true,
        skills: expect.arrayContaining(["TypeScript"]), experiences: expect.arrayContaining([expect.objectContaining({ org: "Pine Street Labs" })]),
      },
    });
    draft = body;
  });
  expect(draft!.answers.length).toBeGreaterThanOrEqual(4);
  expect(draft!.answers).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: "ai", opportunity: null }),
  ]));
  expect((await http.get("/api/profile")).body.full_name).toBe("Other User");
  const body = { profile: { ...draft!.profile, phone: "", links: { github: "" } }, answers: draft!.answers };
  const { body: saved } = await http.post("/api/profile/apply-extraction").set(auth).send(body).expect(200);
  expect(saved).toMatchObject({ is_sample: true, phone: "555-1234", full_name: "Avery Example" });
  expect(saved.experiences.filter((item: { org: string }) => item.org === "Pine Street Labs")).toHaveLength(1);
  expect(saved.education).toHaveLength(1);
  const { body: again } = await http.post("/api/profile/apply-extraction").set(auth).send(body).expect(200);
  expect(again).toEqual(saved);
});

test("a sparse smoke source yields no unsupported profile facts or starter answers", async () => {
  const { http, token } = await setup();
  const auth = { "X-Handoff-Token": token };
  const settings = (await http.get("/api/settings").expect(200)).body;
  settings.stages.draft = { backend: "smoke", model: null, effort: null };
  await http.put("/api/settings").set(auth).send(settings).expect(200);
  const path = "/api/profile/experiences/extract";
  const { body: { taskId } } = await http.post(path).set(auth).send({ text: "Résumé" }).expect(202);
  await vi.waitFor(async () => {
    const { body } = await http.get(`${path}/${taskId}`).expect(200);
    expect(body).toMatchObject({
      state: "done", profile: { full_name: "", email: "", skills: [], experiences: [], education: [] }, answers: [],
    });
  });
});

test("migrates safetyLevel and threads a per-job override without changing settings", async () => {
  const { dir, http, token, run, trace } = await setup();
  const settings = (await http.get("/api/settings").expect(200)).body;
  expect(settings.safetyLevel).toBe("balanced");
  const { safetyLevel: _legacy, ...legacy } = settings;
  await writeFile(join(dir, "settings.json"), JSON.stringify({ ...legacy, settingsVersion: 5 }));
  expect(settingsStore(dir).read().safetyLevel).toBe("balanced");
  await http.put("/api/settings").set("X-Handoff-Token", token).send({ ...settings, safetyLevel: "strict" }).expect(200);
  for (const level of ["autonomous", undefined]) {
    const expected = level ?? "strict";
    const response = await http.post("/api/jobs").set("X-Handoff-Token", token)
      .send({ sources: ["triangle-youth-ai"], safetyLevel: level }).expect(202);
    const id = response.body.jobs[0].runId;
    await vi.waitFor(() => expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId: id }), expect.anything(), expect.any(Number),
      expect.objectContaining({ safetyLevel: expected }),
    ));
    expect((await trace.readRun(id))[0]).toMatchObject({ status: "running", safetyLevel: expected });
  }
  await http.post("/api/jobs").set("X-Handoff-Token", token)
    .send({ sources: ["triangle-youth-ai"], safetyLevel: "invalid" }).expect(400);
  expect((await http.get("/api/settings")).body.safetyLevel).toBe("strict");
});
