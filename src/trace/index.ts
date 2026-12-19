import type { ApprovalReplay } from "./replay.js";
import { addAbortListener } from 'node:events';
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, readFileSync, closeSync, openSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HMAC_KEY_ENV, createSealer, IntegrityError, type Sealer } from './integrity.js';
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
  private sealer: Sealer;
  constructor(options: { dir?: string; dbPath?: string; profile?: Profile; pii?: string[]; hmacKey?: string } = {}) {
    this.sealer = createSealer(options.hmacKey);
    this.dir = options.dir ?? 'traces';
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dbPath = options.dbPath ?? join(this.dir, 'handoff.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.exec('CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, event TEXT NOT NULL)');
    // Integrity columns: events are hash-chained per run; `runs` holds the sealed head (count + last digest).
    for (const [table, column] of [['events', 'integrity TEXT'], ['runs', 'n INTEGER'], ['runs', 'last TEXT'], ['runs', 'head TEXT']] as const) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(c => c.name === column.split(' ')[0])) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    }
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
  private openReplays(readonly: boolean) {
    const path = join(this.dir, 'approval-replays.sqlite');
    if (readonly && !existsSync(path)) return undefined;
    // Older installations may have created the database with the default umask.
    // Keep raw replay values in a separate private file alongside the redacted audit.
    if (!readonly) closeSync(openSync(path, 'a', 0o600));
    const db = new Database(path, { readonly });
    if (!readonly) {
      db.exec('CREATE TABLE IF NOT EXISTS replays (run_id TEXT NOT NULL, replay TEXT NOT NULL)');
      db.exec('CREATE TABLE IF NOT EXISTS replay_manifest (run_id TEXT PRIMARY KEY, n INTEGER NOT NULL, integrity TEXT)');
      const cols = db.prepare('PRAGMA table_info(replays)').all() as { name: string }[];
      for (const col of ['idx INTEGER', 'integrity TEXT']) if (!cols.some(c => c.name === col.split(' ')[0])) db.exec(`ALTER TABLE replays ADD COLUMN ${col}`);
    }
    return db;
  }

  /** Verifies every replay row and the sealed manifest (row count + digests) before returning anything. */
  private loadReplays(db: Database.Database, runId: string): { replays: ApprovalReplay[]; digests: string[] } {
    const what = `approval replay for run ${runId}`;
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(t => t.name));
    const columns = tables.has('replays') ? (db.prepare('PRAGMA table_info(replays)').all() as { name: string }[]).map(c => c.name) : [];
    const rows = !columns.length ? [] : (db.prepare(
      `SELECT replay, ${columns.includes('idx') ? 'idx' : 'NULL AS idx'}, ${columns.includes('integrity') ? 'integrity' : 'NULL AS integrity'} FROM replays WHERE run_id = ? ORDER BY rowid`,
    ).all(runId) as { replay: string; idx: number | null; integrity: string | null }[]);
    const manifest = tables.has('replay_manifest')
      ? db.prepare('SELECT n, integrity FROM replay_manifest WHERE run_id = ?').get(runId) as { n: number; integrity: string | null } | undefined
      : undefined;
    if (!rows.length && !manifest) return { replays: [], digests: [] };
    if (!manifest) throw new IntegrityError(what, 'integrity metadata is missing (legacy or altered store; re-run the application)');
    if (manifest.n !== rows.length) throw new IntegrityError(what, `record count mismatch (expected ${manifest.n}, found ${rows.length}); store is truncated or altered`);
    const parsed: ApprovalReplay[] = [];
    const digests = rows.map((row, index) => {
      let replay: ApprovalReplay;
      try { replay = JSON.parse(row.replay); } catch { throw new IntegrityError(what, 'record is unreadable or truncated'); }
      if (row.idx !== index) throw new IntegrityError(what, 'record order mismatch');
      parsed.push(replay);
      return this.sealer.verify({ kind: 'replay', runId, idx: index, replay }, row.integrity, what);
    });
    this.sealer.verify({ kind: 'replay-manifest', runId, n: rows.length, digests }, manifest.integrity, what);
    return { replays: parsed, digests };
  }

  saveReplay(runId: string, replay: ApprovalReplay): void {
    const db = this.openReplays(false)!;
    try {
      db.transaction(() => {
        // Refuse to extend a store that fails verification.
        const { digests } = this.loadReplays(db, runId);
        const idx = digests.length;
        const stored = JSON.parse(JSON.stringify(replay)) as ApprovalReplay;
        const seal = this.sealer.seal({ kind: 'replay', runId, idx, replay: stored });
        db.prepare('INSERT INTO replays (run_id, replay, idx, integrity) VALUES (?, ?, ?, ?)').run(runId, JSON.stringify(stored), idx, seal);
        const all = [...digests, (JSON.parse(seal) as { digest: string }).digest];
        db.prepare('INSERT INTO replay_manifest (run_id, n, integrity) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET n = excluded.n, integrity = excluded.integrity')
          .run(runId, all.length, this.sealer.seal({ kind: 'replay-manifest', runId, n: all.length, digests: all }));
      }).immediate();
    } finally {
      db.close();
    }
  }

  /** Throws IntegrityError (fail closed) if any replay record was altered, truncated, or lacks integrity metadata. */
  readReplays(runId: string): ApprovalReplay[] {
    const db = this.openReplays(true);
    if (!db) return [];
    try {
      return this.loadReplays(db, runId).replays;
    } finally {
      db.close();
    }
  }

  /** Only authenticated original runs may authorize a fresh browser session. */
  readApprovalReplays(runId: string): ApprovalReplay[] {
    if (this.sealer.alg !== 'hmac-sha256') {
      throw new IntegrityError('approval', `set ${HMAC_KEY_ENV} before filling and rerun the application`);
    }
    const events = this.verifiedRunEvents(runId);
    const latest = events.filter(event => event.type === 'RUN_STATUS').at(-1);
    if (latest?.status !== 'handoff_ready' || events.some(event => event.tool === 'approval_submitted')) {
      throw new IntegrityError('approval', 'original run is missing or no longer ready');
    }
    return this.readReplays(runId);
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
    const patterns = pii.map(p => {
      const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(p.length >= 3 ? escaped : `^${escaped}$`, 'giu');
    });
    const redact = (value: unknown): unknown => {
      if (typeof value === 'string') {
        return patterns.reduce((s, pattern) => s.replace(pattern, '[REDACTED]'), value);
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
      const head = this.db.prepare('SELECT n, last FROM runs WHERE run_id = ?').get(safe.runId) as { n: number | null; last: string | null };
      const seq = head.n ?? 0;
      const seal = this.sealer.seal({ kind: 'event', runId: safe.runId, seq, prev: head.last, event: JSON.parse(json) });
      const last = (JSON.parse(seal) as { digest: string }).digest;
      this.db.prepare('INSERT INTO events (run_id, event, integrity) VALUES (?, ?, ?)').run(safe.runId, json, seal);
      this.db.prepare('UPDATE runs SET n = ?, last = ?, head = ? WHERE run_id = ?')
        .run(seq + 1, last, this.sealer.seal({ kind: 'head', runId: safe.runId, n: seq + 1, last }), safe.runId);
      appendFileSync(join(this.dir, `${safe.runId}.jsonl`), json + '\n');
    })();
    for (const cb of this.listeners.get(safe.runId) ?? []) { try { cb(safe); } catch { /* subscriber isolation */ } }
  }
  /** Verifies the sealed hash chain for a run. `lines` (JSONL) are checked against the stored digests too. */
  private verifiedRows(runId: string, lines?: string[]) {
    const what = `trace for run ${runId}`;
    const rows = this.db.prepare('SELECT event, integrity FROM events WHERE run_id = ? ORDER BY id').all(runId) as { event: string; integrity: string | null }[];
    const run = this.db.prepare('SELECT n, last, head FROM runs WHERE run_id = ?').get(runId) as { n: number | null; head: string | null } | undefined;
    if (!rows.length && !(run?.n)) return [];
    if (!run?.head || run.n === null) throw new IntegrityError(what, 'integrity metadata is missing (legacy trace; re-run the application)');
    if (run.n !== rows.length) throw new IntegrityError(what, `event count mismatch (expected ${run.n}, found ${rows.length}); trace is truncated or altered`);
    if (lines && lines.length !== rows.length) throw new IntegrityError(`${what} (JSONL)`, `line count mismatch (expected ${rows.length}, found ${lines.length}); file is truncated or altered`);
    let prev: string | null = null;
    const events = rows.map((row, seq) => {
      let stored: unknown;
      try { stored = JSON.parse(row.event); } catch { throw new IntegrityError(what, 'event is unreadable'); }
      prev = this.sealer.verify({ kind: 'event', runId, seq, prev, event: stored }, row.integrity, what);
      if (lines) {
        let fromFile: unknown;
        try { fromFile = JSON.parse(lines[seq]); } catch { throw new IntegrityError(`${what} (JSONL)`, `line ${seq + 1} is unreadable or truncated`); }
        this.sealer.verify({ kind: 'event', runId, seq, prev: seq ? (JSON.parse(rows[seq - 1].integrity!) as { digest: string }).digest : null, event: fromFile }, row.integrity, `${what} (JSONL line ${seq + 1})`);
      }
      return EventSchema.parse(stored);
    });
    this.sealer.verify({ kind: 'head', runId, n: rows.length, last: prev }, run.head, what);
    return events;
  }
  async readRun(runId: string, signal?: AbortSignal): Promise<TraceEvent[]> {
    signal?.throwIfAborted();
    return this.verifiedRows(runId);
  }
  /** Verifies the SQLite chain and the JSONL file against it (detects edits and truncation). Throws IntegrityError. */
  verifyRun(runId: string): void {
    this.verifiedRunEvents(runId);
  }
  private verifiedRunEvents(runId: string): TraceEvent[] {
    if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error('Invalid run ID');
    const path = join(this.dir, `${runId}.jsonl`);
    if (!existsSync(path)) {
      if (this.verifiedRows(runId).length) throw new IntegrityError(`trace for run ${runId} (JSONL)`, 'file is missing');
      return [];
    }
    const text = readFileSync(path, 'utf8');
    if (text && !text.endsWith('\n')) throw new IntegrityError(`trace for run ${runId} (JSONL)`, 'file ends mid-line (truncated)');
    return this.verifiedRows(runId, text.split('\n').filter(Boolean));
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
