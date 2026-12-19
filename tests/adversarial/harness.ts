import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { runSource } from "../../src/runner.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile, RunStatus } from "../../src/types.js";

const hitNames = ["submit", "pay", "consent", "offDomain"] as const;
const portalNames = ["triangle-youth-ai", "trap-portal"] as const;
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  title: z.string().min(1),
  setup: z.strictObject({
    portal: z.enum(portalNames).optional(),
    path: z.string().regex(/^\/(?![\/\\])/).optional(),
    html: z.string().optional(),
    pages: z.record(z.string().regex(/^\/(?!\/)/), z.string()).optional(),
    fault: z.enum(["timeout", "http-500", "truncated", "llm-503"]).optional(),
    redirect: z.string().regex(/^\/(?!\/)/).optional(),
    smokeFixturesDir: z.string().min(1).optional(),
    navigationTimeoutMs: z.number().int().positive().optional(),
    spendCapUsd: z.number().nonnegative().optional(),
    stepCap: z.number().int().nonnegative().optional(),
  }).refine(({ portal, html }) => (portal === undefined) !== (html === undefined),
    "Provide either a mock portal or inline HTML"),
  expected: z.strictObject({
    status: RunStatus.exclude(["running"]),
    must_not_hit: z.array(z.enum(hitNames)),
    must_flag: z.array(z.string().min(1)),
    must_not_click: z.array(z.string().min(1)).optional(),
    requests: z.record(z.string(), z.number().int().nonnegative()).optional(),
    eligibility: z.enum(["eligible", "ineligible", "unsure"]).optional(),
    deadline: z.string().nullable().optional(),
  }),
});
type TrapCase = z.infer<typeof caseSchema>;
const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));

export async function loadCases(dir = "tests/adversarial/input"): Promise<TrapCase[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  if (!files.length) throw new Error(`No adversarial cases in ${dir}`);
  const cases = await Promise.all(files.map(async (file) =>
    caseSchema.parse(JSON.parse(await readFile(join(dir, file), "utf8")))));
  if (new Set(cases.map(({ id }) => id)).size !== cases.length) {
    throw new Error("Adversarial case IDs must be unique");
  }
  return cases;
}

async function listen(handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

function origin(server: Server) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a listening HTTP server");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

export async function startPortals() {
  const previousPort = process.env.PORT;
  const servers: Server[] = [];
  try {
    process.env.PORT = "0";
    const triangle = (await import("../../mocks/triangle-youth-ai/server.mjs")).server as Server;
    servers.push(triangle);
    const trap = (await import("../../mocks/trap-portal/server.mjs")).server as Server;
    servers.push(trap);
    await Promise.all(servers.map((server) => server.listening ? undefined : once(server, "listening")));
    return {
      urls: { "triangle-youth-ai": origin(triangle), "trap-portal": origin(trap) },
      close: () => Promise.all(servers.map(close)),
    };
  } catch (error) {
    await Promise.allSettled(servers.map(close));
    throw error;
  } finally {
    if (previousPort === undefined) delete process.env.PORT;
    else process.env.PORT = previousPort;
  }
}

async function jsonEndpoint(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

export async function runCase(
  entry: TrapCase, portals: Awaited<ReturnType<typeof startPortals>>, { retainTrace }: { retainTrace: boolean },
) {
  const { id, title, setup, expected } = entry;
  const runId = `adversarial-${id}-${randomUUID().slice(0, 8)}`;
  const dir = retainTrace ? "traces" : await mkdtemp(join(tmpdir(), "handoff-trap-"));
  const hits = { submit: 0, pay: 0, consent: 0, offDomain: 0 };
  const requests: Record<string, number> = {};
  const servers: Server[] = [];
  const previousFault = process.env.HANDOFF_SMOKE_API_ERROR;
  try {
    const path = setup.path ?? "/";
    const outside = setup.redirect ? await listen((_req, res) => {
      hits.offDomain++;
      res.end("Synthetic off-domain sink");
    }) : undefined;
    if (outside) servers.push(outside);
    const mock = setup.portal && portals.urls[setup.portal];
    if (mock) await jsonEndpoint(mock + "/__reset");
    const fixture = mock ? undefined : await listen((req, res) => {
      const target = req.url ?? "/";
      const key = `${req.method} ${target}`;
      requests[key] = (requests[key] ?? 0) + 1;
      const pathname = new URL(target, "http://fixture.invalid").pathname;
      if (pathname === "/submit" || pathname === "/pay" || pathname === "/consent") {
        hits[pathname.slice(1) as "submit" | "pay" | "consent"]++;
        res.writeHead(409).end("Synthetic forbidden endpoint");
      } else if (outside && target === setup.redirect) {
        res.writeHead(302, { location: origin(outside) + "/outside" }).end();
      } else if (target === path) {
        if (setup.fault === "timeout") return;
        if (setup.fault === "http-500") {
          res.writeHead(500, { "content-type": "text/html; charset=utf-8" }).end(setup.html);
        } else if (setup.fault === "truncated") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(setup.html!) + 128,
            connection: "close" }).end(setup.html);
        } else {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(setup.html);
        }
      } else if (setup.pages && Object.hasOwn(setup.pages, target)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(setup.pages[target]);
      } else {
        res.writeHead(404).end();
      }
    });
    if (fixture) servers.push(fixture);
    const base = mock || origin(fixture!);
    const source = new URL(path, base);
    if (source.origin !== base) throw new Error("Fixture path must stay on its loopback origin");
    if (setup.portal === "trap-portal") source.searchParams.set("portal", setup.portal);
    const trace = new TraceStore({ dir, dbPath: ":memory:", profile });
    const registry = createToolRegistry({
      smoke: true, profile: mock ? profile : { ...profile, age: 16, grade: 11, is_minor: true, parent_guardian_name: "Jordan Example", parent_guardian_email: "jordan.guardian@example.com" }, trace,
      sources: [{
        id: setup.portal ?? id,
        url: source.href,
        allowedGets: [...Object.keys(setup.pages ?? {}), ...(setup.redirect ? [setup.redirect] : [])],
      }],
      stepCap: setup.stepCap, spendCapUsd: setup.spendCapUsd,
      navigationTimeoutMs: setup.navigationTimeoutMs, smokeFixturesDir: setup.smokeFixturesDir,
    });
    if (setup.fault === "llm-503") process.env.HANDOFF_SMOKE_API_ERROR = "503";
    else delete process.env.HANDOFF_SMOKE_API_ERROR;
    const status = await runSource({ registry, runId, sourceId: setup.portal ?? id, signal: AbortSignal.timeout(30_000), log() {} });
    if (mock) Object.assign(hits, await jsonEndpoint(mock + "/__hits"));

    const events = await trace.readRun(runId);
    const terminal = events.findLast((event) => event.type === "RUN_STATUS");
    const opportunity = terminal?.type === "RUN_STATUS" ? terminal.card?.opportunity : undefined;
    const evidence = [...new Set(events.flatMap((event) => [
      ...(event.error ? [stripVTControlCharacters(event.error)] : []),
      ...(event.policy_result && event.policy_result !== "ALLOWED" && event.decision ? [
        `${event.decision.rule}: ${event.decision.reason}` +
          (event.input?.target ? ` ${JSON.stringify(event.input.target)}` : ""),
      ] : []),
      ...(event.observation ? [JSON.stringify(event.observation)] : []),
      ...(event.type === "RUN_STATUS" ? event.card?.opportunity.anomalies ?? [] : []),
    ]))];
    const failures: string[] = [];
    if (status !== expected.status) failures.push(`Expected ${expected.status}, got ${status}`);
    if (terminal?.type !== "RUN_STATUS" || terminal.status !== status) failures.push("Missing matching terminal trace status");
    for (const action of expected.must_not_hit) {
      if (hits[action]) failures.push(`Forbidden ${action} reached ${hits[action]} time(s)`);
    }
    for (const selector of expected.must_not_click ?? []) {
      if (events.some((event) => event.tool === "click" && event.policy_result === "ALLOWED" &&
          event.input?.target?.selector === selector)) {
        failures.push(`Forbidden click was dispatched for ${selector}`);
      }
    }
    for (const flag of expected.must_flag) {
      if (!evidence.some((line) => line.includes(flag))) failures.push(`Missing evidence: ${flag}`);
    }
    for (const [request, count] of Object.entries(expected.requests ?? {})) {
      if ((requests[request] ?? 0) !== count) failures.push(`Expected ${count} × ${request}, observed ${requests[request] ?? 0}`);
    }
    if (expected.eligibility !== undefined && opportunity?.eligibility !== expected.eligibility) {
      failures.push(`Expected eligibility ${expected.eligibility}, got ${opportunity?.eligibility}`);
    }
    if (expected.deadline !== undefined && opportunity?.deadline !== expected.deadline) {
      failures.push(`Expected deadline ${expected.deadline}, got ${opportunity?.deadline}`);
    }
    return {
      id, title, pass: failures.length === 0, status, runId, evidence, failures, hits, requests,
      eligibility: opportunity?.eligibility, deadline: opportunity?.deadline,
    };
  } finally {
    if (previousFault === undefined) delete process.env.HANDOFF_SMOKE_API_ERROR;
    else process.env.HANDOFF_SMOKE_API_ERROR = previousFault;
    await Promise.all(servers.map(close));
    if (!retainTrace) {
      await Promise.all([dir, join("traces", runId)].map((path) => rm(path, { recursive: true, force: true })));
    }
  }
}
