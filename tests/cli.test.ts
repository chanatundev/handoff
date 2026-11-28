import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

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
  cwd = await mkdtemp(join(tmpdir(), "handoff-cli-"));
  await mkdir(join(cwd, "fixtures"));
  const profile = JSON.parse(await readFile("fixtures/profile.json", "utf8"));
  profile.allowed_domains = urls.map((url) => new URL(url).host);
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
  const child = spawn(process.execPath, ["--import", join(root, "node_modules/tsx/dist/loader.mjs"),
    join(root, "src/cli.ts"), ...args], {
    cwd,
    env: { HANDOFF_DASHBOARD_PORT: "0", ...process.env, PORTAL1_URL: urls[0], PORTAL2_URL: urls[1] },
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
    expect(replay.output).toContain("KILLED_BY_USER");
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
