import type { ApprovalReplay } from "./replay.js";
import { addAbortListener } from 'node:events';
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, readFileSync, closeSync, openSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TraceEvent as EventSchema, type HandoffCard, type TraceEvent, type TraceWriter, type Profile } from '../types.js';

function profilePii(profile: Profile) {
  return [profile.full_name, profile.email, profile.phone, profile.location, profile.parent_guardian_name, profile.parent_guardian_email];
}

function orderedPii(values: (string | null | undefined)[]) {
  return [...new Set(values.filter((value): value is string => Boolean(value?.trim())))].sort((a, b) => b.length - a.length);
}

export class TraceStore implements TraceWriter {
  private db: Database.Database;
  private listeners = new Map<string, Set<(event: TraceEvent) => void>>();
  private dir: string;
  private pii: string[];
  private runPii = new Map<string, string[]>();
  constructor(options: { dir?: string; dbPath?: string; profile?: Profile; pii?: string[] } = {}) {
    this.dir = options.dir ?? 'traces';
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dbPath = options.dbPath ?? join(this.dir, 'handoff.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.exec('CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, event TEXT NOT NULL)');
    const profile = options.profile ?? JSON.parse(readFileSync('fixtures/profile.json', 'utf8')) as Profile;
    this.pii = orderedPii(options.pii ?? profilePii(profile));
  }
  setRunProfile(runId: string, profile: Profile, extra: (string | null | undefined)[]): () => void {
    this.runPii.set(runId, orderedPii([...profilePii(profile), ...extra]));
    return () => { this.runPii.delete(runId); };
  }
  addRunPii(runId: string, extra: string[]): void {
    const current = this.runPii.get(runId);
    if (current) this.runPii.set(runId, orderedPii([...current, ...extra]));
  }
  saveReplay(runId: string, replay: ApprovalReplay): void {
    // Older installations may have created the database with the default umask.
    // Keep raw replay values in a separate private file alongside the redacted audit.
    const path = join(this.dir, 'approval-replays.sqlite');
    closeSync(openSync(path, 'a', 0o600));
    const db = new Database(path);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS replays (run_id TEXT NOT NULL, replay TEXT NOT NULL)');
      db.prepare('INSERT INTO replays (run_id, replay) VALUES (?, ?)').run(runId, JSON.stringify(replay));
    } finally {
      db.close();
    }
  }

  readReplays(runId: string): ApprovalReplay[] {
    const path = join(this.dir, 'approval-replays.sqlite');
    if (!existsSync(path)) return [];
    const db = new Database(path, { readonly: true });
    try {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'replays'").get();
      if (!exists) return [];
      const rows = db.prepare('SELECT replay FROM replays WHERE run_id = ? ORDER BY rowid').all(runId) as { replay: string }[];
      return rows.map(({ replay }) => JSON.parse(replay));
    } finally {
      db.close();
    }
  }

  approvalAttempted(runId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM events WHERE
      json_extract(event, '$.tool') = 'reserve_submission' AND json_extract(event, '$.observation.approvalOf') = ? LIMIT 1`).get(runId));
  }

  submissionsOn(day: string): number {
    const row = this.db.prepare(`SELECT count(*) AS total FROM events
      WHERE json_extract(event, '$.tool') = 'reserve_submission'
        AND substr(json_extract(event, '$.timestamp'), 1, 10) = ?`).get(day) as { total: number };
    return row.total;
  }

  reserveSubmission(event: TraceEvent, maxPerDay: number): boolean | "already_attempted" {
    return this.db.transaction(() => {
      const approval = event.observation;
      if (approval && typeof approval === 'object' && 'approvalOf' in approval && 'approvalIndex' in approval &&
          this.db.prepare(`SELECT 1 FROM events WHERE json_extract(event, '$.tool') = 'reserve_submission'
            AND json_extract(event, '$.observation.approvalOf') = ?
            AND json_extract(event, '$.observation.approvalIndex') = ? LIMIT 1`).get(approval.approvalOf, approval.approvalIndex)) {
        return 'already_attempted' as const;
      }
      if (this.submissionsOn(event.timestamp.slice(0, 10)) >= maxPerDay) return false;
      this.append(event);
      return true;
    }).immediate();
  }

  async write(event: TraceEvent): Promise<void> {
    this.append(event);
  }

  private append(event: TraceEvent): void {
    const parsed = EventSchema.parse(event);
    if (!/^[a-zA-Z0-9_-]+$/.test(parsed.runId)) throw new Error('Invalid run ID');
    const pii = this.runPii.get(parsed.runId) ?? this.pii;
    const redact = (value: unknown): unknown => {
      if (typeof value === 'string') {
        return pii.reduce((s, p) => p.length >= 3 ? s.split(p).join('[REDACTED]') :
          s === p ? '[REDACTED]' : s, value);
      }
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,redact(v)]));
      return value;
    };
    const redactedUrl = (url: string) => redact(url) === url ? url : "https://redacted.invalid/";
    const input = redact(parsed.input) as typeof parsed.input;
    if (input && parsed.input?.url) input.url = redactedUrl(parsed.input.url);
    function redactCard(card: HandoffCard): HandoffCard {
      const { additional_applications, ...fields } = card;
      return {
        ...redact(fields) as typeof fields,
        safetyLevel: card.safetyLevel,
        screenshot_path: card.screenshot_path,
        opportunity: {
          ...redact(card.opportunity) as typeof card.opportunity,
          url: redactedUrl(card.opportunity.url),
          form_url: redact(card.opportunity.form_url) === card.opportunity.form_url ? card.opportunity.form_url : null,
          deadline: redact(card.opportunity.deadline) === card.opportunity.deadline ? card.opportunity.deadline : null,
          eligibility: card.opportunity.eligibility,
          minors_allowed: card.opportunity.minors_allowed,
          parent_consent_required: card.opportunity.parent_consent_required,
        },
        ...(card.submission ? { submission: {
          ...card.submission, confirmationText: redact(card.submission.confirmationText) as string,
        } } : {}),
        ...(additional_applications ? { additional_applications: additional_applications.map(redactCard) } : {}),
      };
    }
    const card = parsed.type === 'RUN_STATUS' ? parsed.card : undefined;
    const internalEvent = parsed.type === 'STEP' && (parsed.tool === 'reserve_submission' || parsed.tool === 'approval_submitted');
    const safe = EventSchema.parse({
      ...parsed,
      tool: internalEvent ? parsed.tool : redact(parsed.tool),
      input,
      observation: internalEvent ? parsed.observation : redact(parsed.observation),
      decision: parsed.decision && { ...parsed.decision, reason: redact(parsed.decision.reason) },
      error: redact(parsed.error),
      ...(card ? { card: redactCard(card) } : {}),
    });
    const json = JSON.stringify(safe);
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO runs (run_id) VALUES (?)').run(safe.runId);
      this.db.prepare('INSERT INTO events (run_id, event) VALUES (?, ?)').run(safe.runId, json);
      appendFileSync(join(this.dir, `${safe.runId}.jsonl`), json + '\n');
    })();
    for (const cb of this.listeners.get(safe.runId) ?? []) { try { cb(safe); } catch { /* subscriber isolation */ } }
  }
  async readRun(runId: string, signal?: AbortSignal): Promise<TraceEvent[]> {
    signal?.throwIfAborted();
    return (this.db.prepare('SELECT event FROM events WHERE run_id = ? ORDER BY id').all(runId) as {event:string}[]).map(row => EventSchema.parse(JSON.parse(row.event)));
  }
  async listRuns(): Promise<string[]> {
    return (this.db.prepare('SELECT run_id FROM runs ORDER BY rowid').all() as {run_id:string}[]).map(row => row.run_id);
  }
  subscribe(runId: string, cb: (event: TraceEvent) => void, signal?: AbortSignal): () => void {
    if (signal?.aborted) return () => {};
    const listeners = this.listeners.get(runId) ?? new Set();
    const listener = (event: TraceEvent) => cb(event);
    listeners.add(listener);
    this.listeners.set(runId, listeners);
    const unsubscribe = () => {
      if (!listeners.delete(listener)) return;
      if (!listeners.size) this.listeners.delete(runId);
      abortListener?.[Symbol.dispose]();
    };
    const abortListener = signal ? addAbortListener(signal, unsubscribe) : undefined;
    return unsubscribe;
  }
}
