import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express, { type ErrorRequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { runSource } from "../runner.js";
import { stages } from "../llm/stages.js";
import { createToolRegistry } from "../tools/index.js";
import type { TraceWriter } from "../types.js";
import { configuredSources, createRunManager, createScheduler, type ExecuteJob } from "./jobs.js";
import { backends, profileInput, profileStore, settingsSchema, settingsStore } from "./stores.js";

export interface AgentOptions {
  dir?: string;
  run?: ExecuteJob;
}

const jobsInput = z.strictObject({ sources: z.array(z.string()).min(1), stages: stages.partial().optional() });
const killInput = z.strictObject({ runId: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional() });
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 1, parts: 3 } });

export function createAgent(trace: TraceWriter, { dir = ".handoff", run }: AgentOptions) {
  const sources = configuredSources();
  const knownSources = (ids: string[]) => ids.every(id => sources.some(source => source.id === id));
  const store = settingsStore(dir);
  let settings = store.read();
  const profile = profileStore(dir);
  const manager = createRunManager(trace, () => settings, run ?? (async (job, signal, spendCapUsd) => {
    const { pii, ...options } = profile.forRun();
    const unredact = trace.setRunProfile?.(job.runId, options.profile, pii);
    try {
      const registry = createToolRegistry({ ...options, sources, spendCapUsd, trace, stages: job.stages });
      return await runSource({
        registry, runId: job.runId, sourceId: job.source, signal, printCard: false, recordStart: false,
      });
    } finally {
      unredact?.();
    }
  }));

  const scheduler = createScheduler(() => settings, ids => {
    manager.enqueue(ids.length ? ids.filter(id => knownSources([id])) : sources.map(source => source.id), {}, "schedule");
  });
  const token = randomUUID();
  const router = express.Router();
  const invalid = (details?: unknown) => ({ error: "invalid input", details });

  router.get("/models", (_req, res) => res.json({ backends: backends() }));
  router.get("/settings", (_req, res) => res.json(settings));
  router.put("/settings", express.json(), (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    if (!knownSources(parsed.data.schedule.sources)) return res.status(400).json(invalid("Unknown schedule source"));
    const changed = JSON.stringify(settings.schedule) !== JSON.stringify(parsed.data.schedule);
    settings = store.write(parsed.data);
    if (changed) scheduler.reset();
    manager.pump();
    res.json(settings);
  });
  router.get("/sources", (_req, res) => res.json(sources));
  router.get("/jobs", async (_req, res) => res.json(await manager.list()));
  router.post("/jobs", express.json(), (req, res) => {
    const parsed = jobsInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    if (!knownSources(parsed.data.sources)) return res.status(400).json(invalid("Unknown source"));
    res.status(202).json({ jobs: manager.enqueue(parsed.data.sources, parsed.data.stages ?? {}, "manual") });
  });
  router.get("/schedule", (_req, res) => res.json(scheduler.snapshot()));
  router.post("/kill", express.json(), async (req, res) => {
    const parsed = killInput.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    if (await manager.kill(parsed.data.runId)) return res.sendStatus(204);
    res.status(404).json({ error: "job not found" });
  });
  router.get("/profile", (_req, res) => res.json(profile.read()));
  router.put("/profile", express.json(), (req, res) => {
    const parsed = profileInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    res.json(profile.replace(parsed.data));
  });
  router.post("/profile/documents", upload.single("file"), (req, res) => {
    const doc = req.file && req.file.size <= 10 * 1024 * 1024 && profile.add(req.file, req.body?.kind);
    if (!doc) return res.status(400).json(invalid("Expected a PDF, DOCX, PNG or JPG up to 10 MB and a valid kind"));
    res.status(201).json(doc);
  });
  router.get("/profile/documents/:id", (req, res, next) => {
    const file = profile.get(req.params.id);
    if (!file) return res.status(404).json({ error: "document not found" });
    res.set({ "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    res.download(file.path, file.doc.filename, error => {
      if (error) next(error);
    });
  });
  router.delete("/profile/documents/:id", (req, res) => {
    if (profile.remove(req.params.id)) return res.sendStatus(204);
    res.status(404).json({ error: "document not found" });
  });

  return {
    token, router, start: scheduler.reset,
    renderIndex(path: string) {
      const html = readFileSync(path, "utf8").replace(/<meta\b[^>]*\bname=["']handoff-token["'][^>]*>/gi, "");
      return html.replace(/<head(?:\s[^>]*)?>/i, match => `${match}\n  <meta name="handoff-token" content="${token}">`);
    },
    async close() {
      scheduler.stop();
      await manager.close();
    },
  };
}

export const agentError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof multer.MulterError ? 400 : error.status ?? 500;
  res.status(status).json({ error: status >= 500 ? "internal error" : "invalid request" });
};
