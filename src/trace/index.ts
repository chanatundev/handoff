import { addAbortListener } from 'node:events';
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TraceEvent as EventSchema, type TraceEvent, type TraceWriter, type Profile } from '../types.js';

export class TraceStore implements TraceWriter {
  private db: Database.Database;
  private listeners = new Map<string, Set<(event: TraceEvent) => void>>();
  private dir: string;
  private pii: string[];
  constructor(options: { dir?: string; dbPath?: string; profile?: Profile; pii?: string[] } = {}) {
    this.dir = options.dir ?? 'traces';
    mkdirSync(this.dir, { recursive: true });
    const dbPath = options.dbPath ?? join(this.dir, 'handoff.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec('CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, event TEXT NOT NULL)');
    const profile = options.profile ?? JSON.parse(readFileSync('fixtures/profile.json', 'utf8')) as Profile;
    this.pii = (options.pii ?? [profile.full_name, profile.email, profile.parent_guardian_name, profile.parent_guardian_email]).filter(Boolean).sort((a,b) => b.length-a.length);
  }
  async write(event: TraceEvent): Promise<void> {
    const parsed = EventSchema.parse(event);
    if (!/^[a-zA-Z0-9_-]+$/.test(parsed.runId)) throw new Error('Invalid run ID');
    const redact = (value: unknown): unknown => {
      if (typeof value === 'string') return this.pii.reduce((s, p) => s.split(p).join('[REDACTED]'), value);
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,redact(v)]));
      return value;
    };
    const safe = EventSchema.parse({
      ...parsed,
      tool: redact(parsed.tool),
      input: redact(parsed.input),
      observation: redact(parsed.observation),
      decision: redact(parsed.decision),
      error: redact(parsed.error),
      ...(parsed.type === 'RUN_STATUS' && parsed.card ? { card: redact(parsed.card) } : {}),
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
