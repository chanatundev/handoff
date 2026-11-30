import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { createToolRegistry } from "../tools/index.js";
import type { TraceEvent } from "../types.js";

type ToolRegistry = ReturnType<typeof createToolRegistry>;

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const runIdPattern = /^[a-zA-Z0-9_-]+$/;
const screenshotRoute = /^\/traces\/([a-zA-Z0-9_-]+)\/step-(0|[1-9][0-9]*)\.png$/;

export async function startDashboard(opts: {
  registry: Pick<ToolRegistry, "trace" | "kill">;
  port: number;
  host?: string;
  killOnly?: boolean;
  runnerControl?: { token: string; kill(runId?: string): boolean };
}): Promise<{ url: string; close(): Promise<void> }> {
  const { registry, port, host = "127.0.0.1" } = opts;
  const { trace } = registry;
  const app = express();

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
    if (event?.type === "RUN_STATUS") res.json(event.card);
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

  const server = createServer(app);
  const listening = once(server, "listening");
  server.listen(port, host);
  await listening;
  const address = server.address() as AddressInfo;
  const hostname = isIP(host) === 6 ? `[${host}]` : host;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${hostname}:${address.port}`,
    close() {
      return closing ??= new Promise<void>((done, reject) => {
        server.close((error) => error ? reject(error) : done());
        // EventSource connections otherwise keep the HTTP server open.
        server.closeAllConnections();
      });
    },
  };
}
