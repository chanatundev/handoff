import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express, { type ErrorRequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { runApproval } from "../tools/approve.js";
import { runSource } from "../runner.js";
import { stages, type StageModels } from "../llm/stages.js";
import { createToolRegistry } from "../tools/index.js";
import { safetyLevelSchema, type SafetyLevel, type TraceWriter } from "../types.js";
import { createRunManager, createScheduler, type ExecuteJob } from "./jobs.js";
import { createSearchPostings, fetchPostings, filteredPostings, isBoard, sourceInput, sourceStore, sourceUpdate, validTarget, type BoardPosting, type Posting } from "./sources.js";
import { extractProfile, extractionInput, extractionTasks } from "./extraction.js";
import { createLlmClient } from "../llm/index.js";
import { answerInput, backends, extractionReview, profileInput, profileStore, settingsSchema, settingsStore } from "./stores.js";

export interface AgentOptions {
  dir?: string;
  schedule?: boolean;
  run?: ExecuteJob;
  fetch?: typeof fetch;
  backend?: typeof createLlmClient;
}

const jobsInput = z.strictObject({ sources: z.array(z.string()).min(1), safetyLevel: safetyLevelSchema.optional(), stages: stages.partial().optional(), postings: z.record(z.string(), z.array(z.string().min(1)).min(1).max(3)).optional() });
const approvalInput = z.strictObject({ runIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]+$/)).min(1).max(50) });
const killInput = z.strictObject({ runId: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional() });
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 1, parts: 3 } });

export function createAgent(trace: TraceWriter, { dir = ".handoff", run, fetch: request = fetch, backend, schedule = true }: AgentOptions) {
  const sources = sourceStore(dir);
  const search = createSearchPostings(request);
  const knownSources = (ids: string[]) => ids.every(id => sources.list().some(source => source.id === id));
  const extracts = extractionTasks();
  const store = settingsStore(dir);
  let settings = store.read();
  const profile = profileStore(dir);
  const manager = createRunManager(trace, () => settings, run ?? (async (job, signal, spendCapUsd, { autoSubmit, maxSubmissionsPerDay, safetyLevel, postingIds, boardPostings, approvedDigest }) => {
    const { pii, ...options } = profile.forRun();
    const unredact = trace.setRunProfile?.(job.runId, options.profile, pii);
    try {
      if (job.approvalOf) return await runApproval({
        runId: job.runId, approvalOf: job.approvalOf, trace, profile: options.profile,
        signal, spendCapUsd, safetyLevel, maxSubmissionsPerDay: settings.maxSubmissionsPerDay, approvedDigest,
      });
      const source = sources.list().find(item => item.id === job.source && item.enabled);
      if (!source) throw new Error("Source is unavailable");
      const registry = createToolRegistry({
        ...options, sources: [source], postingIds, boardPostings, request, search, autoSubmit, maxSubmissionsPerDay, safetyLevel, spendCapUsd, trace, stages: job.stages,
        saveAnswer: input => profile.saveAnswer(input, undefined, "ai"),
        useAnswer: profile.useAnswer,
      });
      return await runSource({
        registry, runId: job.runId, sourceId: job.source, signal, printCard: false, recordStart: false,
      });
    } finally {
      unredact?.();
    }
  }));

  let pendingEnqueues = new AbortController();
  const lookup = (id: string) => sources.list().find(source => source.id === id);
  async function queueSources(ids: string[], overrides: Partial<StageModels>,
    trigger: "manual" | "schedule", postingIds?: Record<string, string[]>, safetyLevel?: SafetyLevel) {
    const catalog = new Map(sources.list().map(source => [source.id, source]));
    const boards = new Map<string, BoardPosting[]>();
    const skipped: { source: string; reason: string }[] = [];
    const pending = pendingEnqueues.signal;
    const deadline = AbortSignal.any([pending, AbortSignal.timeout(5_000)]);
    for (let offset = 0; offset < ids.length && !deadline.aborted; offset += 12) {
      await Promise.all(ids.slice(offset, offset + 12).map(async id => {
        const source = catalog.get(id);
        if (!source?.enabled || !isBoard(source) || postingIds?.[id]) return;
        try {
          boards.set(id, filteredPostings(source, await fetchPostings(source, request, deadline)));
        } catch {
          // The job will retry discovery and record the error if the feed is still unavailable.
        }
      }));
    }
    if (pending.aborted) {
      return { jobs: [], skipped: ids.map(source => ({ source, reason: "Enqueue cancelled" })) };
    }
    const latest = new Map(sources.list().map(source => [source.id, source]));
    const selected = ids.filter(id => {
      const current = latest.get(id);
      if (!current?.enabled) {
        skipped.push({ source: id, reason: "Source is unavailable" });
        return false;
      }
      const original = catalog.get(id);
      if (current.target !== original?.target || JSON.stringify(current.keywords) !== JSON.stringify(original.keywords)) {
        boards.delete(id);
      }
      if (boards.get(id)?.length !== 0) return true;
      skipped.push({ source: id, reason: "No matching postings" });
      return false;
    });
    return { jobs: manager.enqueue(selected, overrides, trigger, postingIds, boards, safetyLevel), skipped };
  }
  const scheduler = createScheduler(() => settings, ids => {
    const selected = sources.list().filter(source => source.enabled && (!ids.length || ids.includes(source.id)));
    void queueSources(selected.map(source => source.id), {}, "schedule").then(({ skipped }) => {
      if (skipped.length) console.log("Skipped scheduled sources:", skipped);
    }).catch(error => console.error("Could not queue scheduled sources:", error));
  });
  const token = randomUUID();
  const router = express.Router();
  const invalid = (details?: unknown) => ({ error: "invalid input", details });

  router.get("/models", (_req, res) => res.json({ backends: backends() }));
  router.get("/settings", (_req, res) => res.json(settings));
  router.put("/settings", express.json(), (req, res) => {
    const parsed = settingsSchema.safeParse({
      safetyLevel: settings.safetyLevel, autoSubmit: settings.autoSubmit, maxSubmissionsPerDay: settings.maxSubmissionsPerDay, ...req.body,
    });
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    if (!knownSources(parsed.data.schedule.sources)) return res.status(400).json(invalid("Unknown schedule source"));
    const changed = JSON.stringify(settings.schedule) !== JSON.stringify(parsed.data.schedule);
    settings = store.write(parsed.data);
    if (changed && schedule) scheduler.reset();
    manager.pump();
    res.json(settings);
  });
  router.get("/sources", (_req, res) => res.json(sources.list().map(search.status)));
  router.post("/sources", express.json(), async (req, res) => {
    const parsed = sourceInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const base = parsed.data.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "source";
    const source = { ...parsed.data, id: base, builtin: false };
    if (!validTarget(source)) return res.status(400).json(invalid("Invalid source target"));
    try { if (isBoard(source)) await fetchPostings(source, request); }
    catch (error) { return res.status(400).json(invalid(String(error))); }
    for (let n = 2; lookup(source.id); n++) source.id = `${base}-${n}`;
    res.status(201).json(search.status(sources.save(source)));
  });
  router.put("/sources/:id", express.json(), async (req, res) => {
    const existing = lookup(req.params.id);
    if (!existing) return res.status(404).json({ error: "source not found" });
    const parsed = sourceUpdate.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const source = { ...existing, ...parsed.data };
    if (!validTarget(source)) return res.status(400).json(invalid("Invalid source target"));
    try { if (isBoard(source) && source.target !== existing.target) await fetchPostings(source, request); }
    catch (error) { return res.status(400).json(invalid(String(error))); }
    const latest = lookup(req.params.id);
    if (!latest) return res.status(404).json({ error: "source not found" });
    res.json(search.status(sources.save({ ...latest, ...parsed.data })));
  });
  router.delete("/sources/:id", (req, res) => {
    const source = lookup(req.params.id);
    if (!source) return res.status(404).json({ error: "source not found" });
    if (source.builtin) return res.status(400).json(invalid("Built-in sources cannot be deleted"));
    sources.remove(source.id);
    res.sendStatus(204);
  });
  router.get("/sources/:id/postings", async (req, res) => {
    const source = lookup(req.params.id);
    if (!source) return res.status(404).json({ error: "source not found" });
    try {
      const list = filteredPostings<Posting>(source, source.kind === "search" ? await search.list(source) : await fetchPostings(source, request));
      res.json({ postings: list.slice(0, 50).map(({ id, title, location, url, updatedAt }) => ({ id, title, location, url, updatedAt })) });
    } catch (error) {
      res.status(502).json({ error: source.kind === "search" ? "Could not load search postings" : "Could not load board postings", details: String(error) });
    }
  });
  router.get("/jobs", async (_req, res) => res.json(await manager.list()));
  router.post("/jobs", express.json(), async (req, res) => {
    const parsed = jobsInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const selected = [...new Set(parsed.data.sources)];
    if (!selected.every(id => lookup(id)?.enabled)) return res.status(400).json(invalid("Unknown or disabled source"));
    const postingIds = parsed.data.postings;
    if (postingIds && Object.keys(postingIds).some(id => !selected.includes(id))) {
      return res.status(400).json(invalid("Posting selections must belong to selected sources"));
    }
    res.status(202).json(await queueSources(selected, parsed.data.stages ?? {}, "manual", postingIds, parsed.data.safetyLevel));
  });
  router.post("/submit", express.json(), async (req, res) => {
    const parsed = approvalInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const ids = [...new Set(parsed.data.runIds)];
    if (ids.length !== parsed.data.runIds.length) return res.status(400).json(invalid("Duplicate run ids"));
    const result = await manager.approve(ids);
    if (result.integrity) return res.status(409).json({ error: result.integrity, integrity: false });
    if (result.conflict) return res.status(409).json({ error: result.conflict });
    if (result.error) return res.status(400).json(invalid(result.error));
    res.status(202).json({ jobs: result.jobs });
  });
  router.get("/schedule", (_req, res) => res.json(scheduler.snapshot()));
  router.post("/kill", express.json(), async (req, res) => {
    const parsed = killInput.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    if (parsed.data.runId === undefined) {
      pendingEnqueues.abort();
      pendingEnqueues = new AbortController();
    }
    if (await manager.kill(parsed.data.runId)) return res.sendStatus(204);
    res.status(404).json({ error: "job not found" });
  });
  router.get("/profile", (_req, res) => res.json(profile.read()));
  router.put("/profile", express.json(), (req, res) => {
    const parsed = profileInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    res.json(profile.replace(parsed.data));
  });
  router.post("/profile/reset-sample", (_req, res) => res.json(profile.reset()));
  router.get("/profile/answers", (req, res) => {
    const { q, category, opportunity } = req.query;
    const query = typeof q === "string" ? q.trim().toLowerCase() : "";
    res.json(profile.read().answer_library.filter(entry =>
      (!category || entry.category === category) &&
      (!opportunity || (opportunity === "null" ? entry.opportunity === null : entry.opportunity?.toLowerCase() === String(opportunity).toLowerCase())) &&
      (!query || [entry.question, entry.answer, entry.opportunity, ...entry.tags].some(value => value?.toLowerCase().includes(query)))));
  });
  router.post("/profile/answers", express.json(), (req, res) => {
    const parsed = answerInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    res.status(201).json(profile.saveAnswer(parsed.data));
  });
  router.put("/profile/answers/:id", express.json(), (req, res) => {
    const parsed = answerInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const entry = profile.saveAnswer(parsed.data, req.params.id);
    if (!entry) return res.status(404).json({ error: "answer not found" });
    res.json(entry);
  });
  router.delete("/profile/answers/:id", (req, res) => {
    if (!profile.removeAnswer(req.params.id)) return res.status(404).json({ error: "answer not found" });
    res.sendStatus(204);
  });
  router.post("/profile/experiences/extract", express.json({ limit: "700kb" }), (req, res) => {
    const parsed = extractionInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    const { stages, spendCapUsd } = settings;
    const taskId = extracts.start(signal =>
      extractProfile(parsed.data, stages.draft, spendCapUsd, profile.get, request, backend, signal));
    res.status(202).json({ taskId });
  });
  router.get("/profile/experiences/extract/:taskId", (req, res) => {
    const task = extracts.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: "task not found" });
    res.json(task);
  });
  router.post("/profile/apply-extraction", express.json({ limit: "700kb" }), (req, res) => {
    const parsed = extractionReview.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(invalid(parsed.error.issues));
    res.json(profile.applyExtraction(parsed.data));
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
    const previewable = ["application/pdf", "image/png", "image/jpeg"].includes(file.doc.mime);
    if (req.query.inline === "1" && previewable) {
      // Inline preview for the dashboard. Images get a sandbox CSP; Chrome refuses to
      // render PDFs in a sandboxed document, and its PDF viewer runs no page scripts anyway.
      res.set("Content-Disposition", "inline");
      if (file.doc.mime !== "application/pdf") res.set("Content-Security-Policy", "sandbox");
      res.type(file.doc.mime);
      // The path is built from a server-generated id, so hidden parent folders (.handoff, ~/.x) are fine.
      return res.sendFile(file.path, { dotfiles: "allow" }, error => {
        if (error) next(error);
      });
    }
    res.download(file.path, file.doc.filename, { dotfiles: "allow" }, error => {
      if (error) next(error);
    });
  });
  router.delete("/profile/documents/:id", (req, res) => {
    if (profile.remove(req.params.id)) return res.sendStatus(204);
    res.status(404).json({ error: "document not found" });
  });

  return {
    token, router, start() { if (schedule) scheduler.reset(); },
    renderIndex(path: string) {
      const html = readFileSync(path, "utf8").replace(/<meta\b[^>]*\bname=["']handoff-token["'][^>]*>/gi, "");
      return html.replace(/<head(?:\s[^>]*)?>/i, match => `${match}\n  <meta name="handoff-token" content="${token}">`);
    },
    async close() {
      scheduler.stop();
      pendingEnqueues.abort();
      await Promise.all([manager.close(), extracts.close()]);
    },
  };
}

export const agentError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof multer.MulterError ? 400 : error.status ?? 500;
  res.status(status).json({ error: status >= 500 ? "internal error" : "invalid request" });
};
