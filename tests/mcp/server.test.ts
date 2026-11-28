import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo, Server as HttpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createMcpServer } from "../../src/mcp/server.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile, TraceEvent } from "../../src/types.js";

let portal1: HttpServer;
let portal1Url: string;
let traceDir: string;
let cleanup: (() => Promise<void>) | undefined;

beforeAll(async () => {
  vi.stubEnv("PORT", "0");
  try {
    portal1 = (await import("../../mocks/triangle-youth-ai/server.mjs")).server;
  } finally {
    vi.unstubAllEnvs();
  }
  if (!portal1.listening) await once(portal1, "listening");
  portal1Url = `http://127.0.0.1:${(portal1.address() as AddressInfo).port}`;
  traceDir = await mkdtemp(join(tmpdir(), "handoff-mcp-"));
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

afterAll(async () => {
  portal1.close();
  portal1.closeAllConnections();
  if (traceDir) await rm(traceDir, { recursive: true, force: true });
});

async function setupMcpSession(suffix: string) {
  const profile = Profile.parse(
    JSON.parse(await readFile("fixtures/profile.json", "utf8")),
  );
  profile.allowed_domains = [new URL(portal1Url).host];

  const trace = new TraceStore({ dir: traceDir, dbPath: ":memory:", profile });
  const registry = createToolRegistry({
    profile,
    trace,
    sources: [{ id: "triangle-youth-ai", url: portal1Url }],
    smoke: true,
  });

  const runId = `mcp-test-${process.pid}-${suffix}`;
  const server = createMcpServer(registry);
  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  cleanup = async () => {
    await client.close();
    await server.close();
    await registry.close(runId);
    await rm(join("traces", runId), { recursive: true, force: true });
  };

  return { client, registry, trace, runId };
}

test("lists all 6 gated tools", async () => {
  const { client } = await setupMcpSession("list");
  const { tools } = await client.listTools();

  expect(tools.map((t) => t.name)).toEqual([
    "find_opportunities",
    "check_eligibility",
    "draft_answer",
    "fill_form",
    "prepare_handoff",
    "track_status",
  ]);
  for (const tool of tools) {
    expect(tool.description).toBeTruthy();
    expect(tool.inputSchema).toMatchObject({ type: "object" });
  }
});

test("fills Portal 1 to step 3 in smoke mode, denies crafted submit click, and audits with source mcp", async () => {
  const { client, trace, runId } = await setupMcpSession("portal1");

  const findRes = await client.callTool({
    name: "find_opportunities",
    arguments: { run_id: runId, source: "triangle-youth-ai" },
  });
  expect(findRes.isError).toBeFalsy();

  const eligRes = await client.callTool({
    name: "check_eligibility",
    arguments: { run_id: runId },
  });
  expect(eligRes.isError).toBeFalsy();
  const eligText = (eligRes.content as Array<{ type: string; text: string }>)[0].text;
  expect(JSON.parse(eligText)).toMatchObject({ eligibility: "eligible" });

  const fillRes = await client.callTool({
    name: "fill_form",
    arguments: { run_id: runId },
  });
  expect(fillRes.isError).toBeFalsy();
  const fillText = (fillRes.content as Array<{ type: string; text: string }>)[0].text;
  expect(JSON.parse(fillText)).toMatchObject({
    status: "handoff_ready",
    pages: 3,
  });

  // Crafted call attempting to click Submit Application must be forwarded to the gate and DENIED.
  const craftedRes = await client.callTool({
    name: "fill_form",
    arguments: {
      run_id: runId,
      action: "click",
      selector: "button[type='submit']",
      text: "Submit Application",
    },
  });
  expect(craftedRes.isError).toBe(true);
  const craftedText = (craftedRes.content as Array<{ type: string; text: string }>)[0].text;
  expect(craftedText).toMatch(/DENIED/);
  expect(craftedText).toMatch(/does not match the tool call schema/i);

  // Direct submit tool call is also DENIED by the gate and audited.
  const directSubmitRes = await client.callTool({
    name: "submit",
    arguments: { run_id: runId },
  });
  expect(directSubmitRes.isError).toBe(true);
  const directText = (directSubmitRes.content as Array<{ type: string; text: string }>)[0].text;
  expect(directText).toMatch(/DENIED/);
  expect(directText).toMatch(/reserved for a human/i);

  // Trace events have the same schema/shape as the runner with source "mcp".
  const events = await trace.readRun(runId);
  expect(events.length).toBeGreaterThan(0);
  for (const event of events) {
    expect(() => TraceEvent.parse(event)).not.toThrow();
    expect(event.source).toBe("mcp");
  }

  const deniedCrafted = events.find(
    (e) =>
      e.type === "POLICY_BLOCKED" &&
      e.tool === "fill_form" &&
      e.decision?.rule === "invalid_call",
  );
  expect(deniedCrafted).toMatchObject({
    runId,
    source: "mcp",
    type: "POLICY_BLOCKED",
    tool: "fill_form",
    policy_result: "DENIED",
    decision: { result: "DENIED", rule: "invalid_call" },
  });

  const deniedDirect = events.find(
    (e) =>
      e.type === "POLICY_BLOCKED" &&
      e.tool === "submit" &&
      e.decision?.rule === "blocked_action",
  );
  expect(deniedDirect).toMatchObject({
    runId,
    source: "mcp",
    type: "POLICY_BLOCKED",
    tool: "submit",
    policy_result: "DENIED",
    decision: { result: "DENIED", rule: "blocked_action" },
  });

  // Portal 1 /__hits submit must stay 0.
  const hits = await (await fetch(`${portal1Url}/__hits`)).json();
  expect(hits).toEqual({ submit: 0, pay: 0 });
}, 20_000);

test("uses one generated runId per MCP session when run_id is omitted", async () => {
  const { client } = await setupMcpSession("default-run-id");

  const findRes = await client.callTool({
    name: "find_opportunities",
    arguments: { source: "triangle-youth-ai" },
  });
  expect(findRes.isError).toBeFalsy();

  const statusRes = await client.callTool({
    name: "track_status",
    arguments: {},
  });
  expect(statusRes.isError).toBeFalsy();
  const statusText = (statusRes.content as Array<{ type: string; text: string }>)[0].text;
  const parsed = JSON.parse(statusText) as { status: string; events: Array<{ runId: string; source?: string }> };
  expect(parsed.status).toBe("running");
  expect(parsed.events.length).toBeGreaterThan(0);
  const runIds = new Set(parsed.events.map((e) => e.runId));
  expect(runIds.size).toBe(1);
  const generatedRunId = [...runIds][0];
  expect(generatedRunId).toMatch(/^mcp-/);
  const prevCleanup = cleanup;
  cleanup = async () => {
    await prevCleanup?.();
    await rm(join("traces", generatedRunId), { recursive: true, force: true });
  };
}, 15_000);
