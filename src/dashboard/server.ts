import { submittedBy } from "../trace/replay.js";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { createToolRegistry } from "../tools/index.js";
import { agentError, createAgent, type AgentOptions } from "./control.js";
import type { TraceEvent } from "../types.js";

type ToolRegistry = ReturnType<typeof createToolRegistry>;

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const runIdPattern = /^[a-zA-Z0-9_-]+$/;
const screenshotRoute = /^\/traces\/([a-zA-Z0-9_-]+)\/step-(0|[1-9][0-9]*)\.png$/;

export async function startDashboard(opts: {
  registry: Pick<ToolRegistry, "trace" | "kill">;
  port: number;
  host?: "127.0.0.1";
  agent?: AgentOptions;
  killOnly?: boolean;
  runnerControl?: { token: string; kill(runId?: string): boolean };
}): Promise<{ url: string; token?: string; close(): Promise<void> }> {
  const { registry, port, host = "127.0.0.1" } = opts;
  const { trace } = registry;
  if (host !== "127.0.0.1") throw new Error("Dashboard requires the IPv4 loopback address.");
  const app = express();
  const agent = opts.agent && createAgent(trace, opts.agent);
  let url: string;
  if (agent) {
    app.use((req, res, next) => {
      // DNS-rebinding guard: only loopback host names. Any port is fine, since
      // SSH tunnels and port forwards often remap the local port.
      const loopback = (value: string | undefined) => {
        if (!value) return false;
        try {
          const { hostname } = new URL(value.includes("://") ? value : `http://${value}`);
          return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
        } catch {
          return false;
        }
      };
      if (!loopback(req.get("Host"))) return res.status(403).json({ error: "forbidden" });
      res.set("Cache-Control", "no-store");
      if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) {
        const origin = req.get("Origin");
        const cliKill = req.method === "POST" && req.path === "/api/kill" && origin === undefined &&
          req.get("X-Handoff-Control") === agent.token;
        const sameOrigin = origin === undefined || origin === `http://${req.get("Host")}`;
        if (!sameOrigin || (!cliKill && req.get("X-Handoff-Token") !== agent.token)) {
          return res.status(403).json({ error: "forbidden" });
        }
      }
      next();
    });
    app.get(["/", "/index.html"], (_req, res) => {
      res.type("html").send(agent.renderIndex(join(projectRoot, "src/dashboard/public/index.html")));
    });
    app.use("/api", agent.router);
  }

  app.use((req, res, next) => {
    if (opts.killOnly && (req.method !== "POST" || req.path !== "/api/kill")) {
      res.sendStatus(404);
      return;
    }
    next();
  });
  app.use(express.static(join(projectRoot, "src/dashboard/public")));
  app.get("/fixtures/sample-events.jsonl", (_req, res) => {
    res.sendFile("sample-events.jsonl", { root: join(projectRoot, "fixtures") });
  });
  app.get(screenshotRoute, async (req, res) => {
    const runId = req.params[0];
    const step = Number(req.params[1]);
    if (!Number.isSafeInteger(step)) {
      res.sendStatus(404);
      return;
    }
    const root = resolve("traces");
    const file = join(runId, `step-${step}.png`);
    const path = join(root, file);
    if (await realpath(path).catch(() => null) !== path) {
      res.sendStatus(404);
      return;
    }
    res.sendFile(file, { root });
  });

  app.get("/api/runs", async (_req, res) => {
    res.json(await trace.listRuns());
  });
  app.get("/api/runs/:id/card", async (req, res) => {
    if (!runIdPattern.test(req.params.id)) {
      res.sendStatus(404);
      return;
    }
    const events = await trace.readRun(req.params.id);
    const event = events.slice().reverse().find((event) => event.type === "RUN_STATUS" && event.card);
    if (event?.type === "RUN_STATUS") res.json({ ...event.card, submittedBy: submittedBy(events) });
    else res.sendStatus(404);
  });
  app.get("/api/runs/:id/events", async (req, res) => {
    const { id } = req.params;
    if (!runIdPattern.test(id)) {
      res.sendStatus(404);
      return;
    }

    const send = (event: TraceEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    let pending: TraceEvent[] | undefined = [];
    // TraceStore takes its snapshot synchronously. Subscribe in the same turn,
    // and buffer live events until the snapshot has been sent.
    const history = trace.readRun(id);
    const unsubscribe = trace.subscribe(id, (event) => {
      if (pending) pending.push(event);
      else send(event);
    });
    res.once("close", unsubscribe);

    let events: TraceEvent[];
    try {
      events = await history;
    } catch (error) {
      unsubscribe();
      throw error;
    }
    if (res.destroyed) return;
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    res.flushHeaders();
    for (const event of events) send(event);
    for (const event of pending) send(event);
    pending = undefined;

    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
    res.once("close", () => clearInterval(heartbeat));
  });
  app.post("/api/kill", express.json(), async (req, res) => {
    const runId: unknown = req.body?.runId;
    const token = req.get("x-handoff-control");
    if (token !== undefined || opts.killOnly) {
      if (!opts.runnerControl || !token || token !== opts.runnerControl.token) {
        res.sendStatus(403);
        return;
      }
      if (runId !== undefined && (typeof runId !== "string" || !runIdPattern.test(runId))) {
        res.sendStatus(400);
        return;
      }
      res.sendStatus(opts.runnerControl.kill(runId) ? 204 : 404);
      return;
    }
    if (typeof runId !== "string" || !runIdPattern.test(runId)) {
      res.sendStatus(400);
      return;
    }
    res.sendStatus(await registry.kill(runId) ? 204 : 404);
  });

  if (agent) {
    app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));
    app.use(agentError);
  }
  const server = createServer(app);
  const listening = once(server, "listening");
  server.listen(port, host);
  await listening;
  const address = server.address() as AddressInfo;
  url = `http://${host}:${address.port}`;
  agent?.start();
  let closing: Promise<void> | undefined;
  return {
    url, token: agent?.token,
    close() {
      return closing ??= new Promise<void>((done, reject) => {
        server.close((error) => {
          void Promise.resolve(agent?.close()).then(() => error ? reject(error) : done(), reject);
        });
        // EventSource connections otherwise keep the HTTP server open.
        server.closeAllConnections();
      });
    },
  };
}
