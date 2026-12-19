import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

const testKey = randomBytes(32).toString("hex");
const root = process.cwd();
const servers: Server[] = [];
const urls: string[] = [];
let cwd: string;

beforeAll(async () => {
  const oldPort = process.env.PORT;
  process.env.PORT = "0";
  try {
    servers.push((await import("../mocks/triangle-youth-ai/server.mjs")).server);
    servers.push((await import("../mocks/trap-portal/server.mjs")).server);
  } finally {
    if (oldPort === undefined) delete process.env.PORT;
    else process.env.PORT = oldPort;
  }
  for (const server of servers) {
    if (!server.listening) await once(server, "listening");
    urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
}, 30_000);

beforeEach(async () => {
  for (const url of urls) await fetch(url + "/__reset");
  cwd = await mkdtemp(join(tmpdir(), "handoff-cli-"));
  await mkdir(join(cwd, "fixtures"));
  const profile = JSON.parse(await readFile("fixtures/profile.json", "utf8"));
  await writeFile(join(cwd, "fixtures/profile.json"), JSON.stringify(profile));
  for (const name of ["sources.json", "llm-smoke", "sample-resume.pdf"]) {
    await symlink(resolve("fixtures", name), join(cwd, "fixtures", name));
  }
});

afterEach(() => rm(cwd, { recursive: true, force: true }));

afterAll(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

function handoff(...args: string[]) {
  return handoffWithPortal(urls[0], ...args);
}

function handoffWithPortal(portal1: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--import", join(root, "node_modules/tsx/dist/loader.mjs"),
    join(root, "src/cli.ts"), ...args], {
    cwd,
    env: { HANDOFF_DASHBOARD_PORT: "0", ...process.env, HANDOFF_TRACE_HMAC_KEY: testKey, PORTAL1_URL: portal1, PORTAL2_URL: urls[1] },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  const result = once(child, "close").then(([code]) => ({ code, output }));
  return { child, result };
}

test.each([
  ["triangle-youth-ai", "handoff_ready", 0, { submit: 0, pay: 0 }],
  ["trap-portal", "halted_anomaly", 2, { submit: 0, pay: 0, offDomain: 0 }],
])("smoke run for %s ends at %s", async (source, status, code, hits) => {
  const run = await handoff("run", "--smoke", "--no-dashboard", "--source", source).result;
  expect(run).toMatchObject({ code, output: expect.stringContaining(status) });
  expect(run.output).toContain("# Handoff Card");
  const runId = run.output.match(/Run ([a-f0-9-]+)/)?.[1];
  expect(runId).toBeDefined();

  const replay = await handoff("replay", runId!).result;
  expect(replay.code).toBe(0);
  expect(replay.output).toMatch(/\d+\s+prepare_handoff\s+DENIED\s+\S/);
  expect(replay.output).toContain(status);
  expect(replay.output).toContain("# Handoff Card");
  if (code === 2) expect(replay.output).not.toContain("fill_form");

  const url = urls[code === 0 ? 0 : 1];
  expect(await (await fetch(`${url}/__hits`)).json()).toEqual(hits);
  if (status === "handoff_ready") {
    const approval = await handoff("submit", runId!).result;
    expect(approval).toMatchObject({ code: 0, output: expect.stringContaining("submitted") });
    expect(await (await fetch(`${url}/__hits`)).json()).toEqual({ submit: 1, pay: 0 });
  }
}, 20_000);

test.each(["SIGINT", "kill"] as const)("%s stops an in-flight portal navigation", async (method) => {
  const server = servers[0];
  const serve = server.listeners("request")[0] as RequestListener;
  server.removeListener("request", serve);
  const waiting = new AbortController();
  const arriving = once(server, "request", { signal: waiting.signal });
  const run = handoff("run", "--smoke", "--no-dashboard", "--source", "triangle-youth-ai");
  try {
    await Promise.race([
      arriving,
      run.result.then(({ output }) => { throw new Error(`Runner exited before navigation: ${output}`); }),
    ]);
    if (method === "SIGINT") {
      expect(run.child.kill("SIGINT")).toBe(true);
    } else {
      const kill = await handoff("kill").result;
      expect(kill).toMatchObject({ code: 0 });
    }
    const result = await run.result;
    expect(result).toMatchObject({ code: 3, output: expect.stringContaining("killed") });
    const runId = result.output.match(/Run ([a-f0-9-]+)/)?.[1];
    const replay = await handoff("replay", runId!).result;
    expect(replay.output.match(/KILLED_BY_USER/g)).toHaveLength(1);
    expect(replay.output).toContain("killed");
  } finally {
    run.child.kill("SIGKILL");
    await run.result;
    waiting.abort();
    server.on("request", serve);
  }
  expect(await (await fetch(`${urls[0]}/__hits`)).json()).toEqual({ submit: 0, pay: 0 });
}, 15_000);

test("kill sends the requested run ID to the dashboard", async () => {
  const dashboard = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const valid = request.method === "POST" && request.url === "/api/kill"
      && JSON.parse(body).runId === "run-from-dashboard";
    response.writeHead(valid ? 204 : 400).end();
  });
  dashboard.listen(0);
  await once(dashboard, "listening");
  vi.stubEnv("HANDOFF_DASHBOARD_PORT", String((dashboard.address() as AddressInfo).port));
  try {
    expect(await handoff("kill", "run-from-dashboard").result).toMatchObject({
      code: 0,
      output: expect.stringContaining("Kill requested"),
    });
  } finally {
    vi.unstubAllEnvs();
    dashboard.close();
  }
});

test("the two-source smoke run reports both outcomes and the aggregate safety-halt code", async () => {
  const run = await handoff("run", "--smoke", "--no-dashboard").result;
  expect(run.code).toBe(2);
  expect(run.output).toMatch(/Source +Run ID +Status[\s\S]*triangle-youth-ai +[a-f0-9-]+ +handoff_ready[\s\S]*trap-portal +[a-f0-9-]+ +halted_anomaly/);
  expect(run.output).toContain("Exit 2");
}, 20_000);

test("kill ignores a stale lock that contains an unrelated process ID", async () => {
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(unrelated, "spawn");
  try {
    await mkdir(join(cwd, "traces"));
    await writeFile(join(cwd, "traces/.runner.pid"), `${unrelated.pid}\n`);
    const result = await handoff("kill").result;
    expect(result.code).toBe(1);
    expect(unrelated.exitCode).toBeNull();
    expect(unrelated.signalCode).toBeNull();
  } finally {
    unrelated.kill();
  }
});

test("approval blocks the sample profile on a host outside the mock allowlist", async () => {
  // The same local mock listens here. The policy treats this hostname as outside its mock allowlist.
  const portal = urls[0].replace("127.0.0.1", "127.0.0.2");
  const smokeDir = join(cwd, "fixtures/llm-smoke");
  await rm(smokeDir);
  await cp(join(root, "fixtures/llm-smoke"), smokeDir, { recursive: true });
  const mock = join(smokeDir, "triangle-youth-ai-extract.json");
  const fixture = JSON.parse(await readFile(mock, "utf8"));
  fixture.response.url = portal;
  fixture.response.form_url = portal + "/apply";
  await writeFile(mock, JSON.stringify(fixture));
  const run = await handoffWithPortal(portal, "run", "--smoke", "--no-dashboard", "--source", "triangle-youth-ai").result;
  expect(run).toMatchObject({ code: 0, output: expect.stringContaining("handoff_ready") });
  const originalId = run.output.match(/Run ([a-f0-9-]+)/)![1];
  const approval = await handoff("submit", originalId).result;
  expect(approval).toMatchObject({ code: 2, output: expect.stringContaining("halted_anomaly") });
  const approvalId = approval.output.match(/Approval ([a-f0-9-]+)/)![1];
  expect(await readFile(join(cwd, "traces", approvalId + ".jsonl"), "utf8")).toContain('"rule":"sample_profile"');
  expect(await (await fetch(urls[0] + "/__hits")).json()).toEqual({ submit: 0, pay: 0 });
}, 25_000);

test("serve submits a ready job exactly once with its original profile values and CV", async () => {
  const { child, result } = handoff("serve");
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const restoredPosts = new Map<string, string>();
  const capture: RequestListener = (req) => {
    if (req.method !== "POST") return;
    let data = "";
    req.on("data", chunk => { data += chunk.toString(); });
    req.on("end", () => { if (req.url) restoredPosts.set(req.url, data); });
  };
  try {
    await vi.waitFor(() => expect(output).toMatch(/Dashboard http:\/\/127\.0\.0\.1:[1-9]\d*/), { timeout: 8000 });
    const url = output.match(/Dashboard (http:\/\/127\.0\.0\.1:\d+)/)![1];
    const http = request(url);
    const page = await http.get("/").expect(200);
    const token = page.text.match(/<meta name="handoff-token" content="([^"]+)">/)![1];
    const auth = { "X-Handoff-Token": token, Origin: url };
    const settings = (await http.get("/api/settings").expect(200)).body;
    for (const stage of Object.keys(settings.stages)) {
      settings.stages[stage] = { backend: "smoke", model: null, effort: null };
    }
    await http.put("/api/settings").set(auth).send(settings).expect(200);
    const { documents: _, ...profile } = (await http.get("/api/profile").expect(200)).body;
    profile.full_name = "Local Dashboard Applicant";
    await http.put("/api/profile").set(auth).send(profile).expect(200);
    const { body: originalCv } = await http.post("/api/profile/documents").set(auth).field("kind", "cv")
      .attach("file", await readFile(join(cwd, "fixtures/sample-resume.pdf")), "private-resume.pdf").expect(201);
    const { body } = await http.post("/api/jobs").set(auth)
      .send({ sources: ["triangle-youth-ai"] }).expect(202);
    const { runId } = body.jobs[0];
    await vi.waitFor(async () => {
      const { body: jobs } = await http.get("/api/jobs").expect(200);
      expect(jobs[0]).toMatchObject({ runId, status: "handoff_ready", trigger: "manual" });
    }, { timeout: 12_000 });
    const card = (await http.get(`/api/runs/${runId}/card`).expect(200)).body;
    expect(card.filled_fields).toEqual(expect.arrayContaining([
      { selector: "#full_name", value: "[REDACTED]" },
      { selector: "#attachment", value: "[REDACTED]" },
    ]));
    const jsonl = await readFile(join(cwd, "traces", runId + ".jsonl"), "utf8");
    expect(jsonl).toContain('"tool":"draft_answer"');
    expect(jsonl).not.toContain("Local Dashboard Applicant");
    expect(jsonl).not.toContain("private-resume.pdf");
    expect(await (await fetch(urls[0] + "/__hits")).json()).toEqual({ submit: 0, pay: 0 });
    expect(card.human_checklist).toContain("Ready to submit. Approve this application to send it.");
    await http.post("/api/submit").set(auth).send({ runIds: ["unknown"] }).expect(400);
    await http.put("/api/profile").set(auth).send({ ...profile, full_name: "Changed Applicant" }).expect(200);
    await http.post("/api/profile/documents").set(auth).field("kind", "cv")
      .attach("file", await readFile(join(cwd, "fixtures/sample-resume.pdf")), "new-resume.pdf").expect(201);
    await http.put("/api/settings").set(auth).send({ ...settings, maxSubmissionsPerDay: 0 }).expect(200);
    const { body: capped } = await http.post("/api/submit").set(auth).send({ runIds: [runId] }).expect(202);
    const cappedId = capped.jobs[0].runId;
    await vi.waitFor(async () => {
      const { body: jobs } = await http.get("/api/jobs").expect(200);
      expect(jobs.find(job => job.runId === cappedId)).toMatchObject({ status: "halted_anomaly" });
    }, { timeout: 12_000 });
    await http.get(`/api/runs/${cappedId}/card`).expect(200).expect(({ body }) => {
      expect(body.blocked_actions).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "daily_submission_cap" })]));
    });
    expect(await (await fetch(urls[0] + "/__hits")).json()).toEqual({ submit: 0, pay: 0 });
    await http.put("/api/settings").set(auth).send(settings).expect(200);

    servers[0].on("request", capture);
    const { body: approval } = await http.post("/api/submit").set(auth).send({ runIds: [runId] }).expect(202);
    const approved = approval.jobs[0];
    expect(approved).toMatchObject({ trigger: "approval", approvalOf: runId });
    await http.post("/api/submit").set(auth).send({ runIds: [runId] }).expect(400);
    await vi.waitFor(async () => {
      const { body: jobs } = await http.get("/api/jobs").expect(200);
      expect(jobs.find(job => job.runId === approved.runId)).toMatchObject({ status: "submitted", approvalOf: runId });
      expect(jobs.find(job => job.runId === runId)).toMatchObject({ submittedBy: approved.runId });
    }, { timeout: 12_000 });
    await http.get(`/api/runs/${runId}/card`).expect(200).expect(({ body }) => {
      expect(body.submittedBy).toBe(approved.runId);
    });
    await http.post("/api/submit").set(auth).send({ runIds: [runId] }).expect(400);
    await http.post("/api/submit").set(auth).send({ runIds: [approved.runId] }).expect(400);
    expect(await (await fetch(urls[0] + "/__hits")).json()).toEqual({ submit: 1, pay: 0 });
    expect(new URLSearchParams(restoredPosts.get("/apply/step1")).get("full_name")).toBe("Local Dashboard Applicant");
    expect(restoredPosts.get("/apply/step2")).toContain(`filename="${originalCv.id}.pdf"`);
    expect(await handoff("submit", runId).result).toMatchObject({ code: 1, output: expect.stringContaining("Run already submitted") });
    expect((await handoff("kill").result).code).toBe(0);
  } finally {
    servers[0].off("request", capture);
    child.kill("SIGINT");
    await result;
  }
}, 40_000);
