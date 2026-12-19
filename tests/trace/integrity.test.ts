import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceStore } from '../../src/trace/index.js';
import { IntegrityError, payloadDigest } from '../../src/trace/integrity.js';
import { createRunManager } from '../../src/dashboard/jobs.js';
import { uniformStages } from '../../src/llm/stages.js';
import { runApproval } from '../../src/tools/approve.js';
import type { ApprovalReplay } from '../../src/trace/replay.js';
import type { TraceEvent } from '../../src/types.js';

let dir: string;
const pii = ['Avery Example'];
const event = (step: number, extra: Partial<TraceEvent> = {}): TraceEvent => ({
  type: 'STEP', runId: 'one', timestamp: '2026-01-01T00:00:00Z', step, tool: 'fill', input: null, observation: null,
  decision: null, policy_result: null, cost_usd: 0, screenshot_path: null, error: null, ...extra,
} as TraceEvent);
const ready = { ...event(9), type: 'RUN_STATUS', status: 'handoff_ready' } as TraceEvent;
const replay = (answer = 'I love robotics'): ApprovalReplay => ({
  opportunity: {} as never, application: true, isSample: true, requests: [], forms: [],
  fields: [{ url: 'https://example.com', field: { selector: '#why', type: 'text' }, value: answer }],
});
const open = (hmacKey?: string) => new TraceStore({ dir, pii, hmacKey });
const edit = (file: string, sql: string, ...args: unknown[]) => { const db = new Database(join(dir, file)); db.prepare(sql).run(...args); db.close(); };
async function seeded(hmacKey?: string) {
  const store = open(hmacKey);
  await store.write(event(1)); await store.write(event(2)); await store.write(ready);
  store.saveReplay('one', replay());
  return store;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'handoff-integrity-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('round-trips events, JSONL and replays with plain SHA-256 metadata', async () => {
  const store = await seeded();
  expect(await store.readRun('one')).toHaveLength(3);
  expect(() => store.verifyRun('one')).not.toThrow();
  expect(store.readReplays('one')).toEqual([replay()]);
  const db = new Database(join(dir, 'handoff.sqlite'));
  const { integrity } = db.prepare('SELECT integrity FROM events LIMIT 1').get() as { integrity: string };
  db.close();
  expect(JSON.parse(integrity)).toMatchObject({ v: 1, alg: 'sha256', digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(() => store.readApprovalReplays('one')).toThrow(/HANDOFF_TRACE_HMAC_KEY/);
  expect(await open().readRun('one')).toHaveLength(3); // survives reopen
});

it('rejects an altered stored event', async () => {
  const store = await seeded();
  edit('handoff.sqlite', "UPDATE events SET event = replace(event, 'fill', 'fil1') WHERE id = 1");
  await expect(store.readRun('one')).rejects.toThrow(IntegrityError);
});

it('rejects a tampered JSONL byte and a truncated JSONL file', async () => {
  const store = await seeded();
  const path = join(dir, 'one.jsonl');
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original.replace('"fill"', '"fil1"'));
  expect(() => store.verifyRun('one')).toThrow(/does not match/);
  writeFileSync(path, original.split('\n').slice(0, 2).join('\n') + '\n');
  expect(() => store.verifyRun('one')).toThrow(/line count mismatch/);
  writeFileSync(path, original);
  truncateSync(path, statSync(path).size - 10);
  expect(() => store.verifyRun('one')).toThrow(/truncated/);
  writeFileSync(path, original);
  expect(() => store.verifyRun('one')).not.toThrow();
});

it('rejects deleted trailing events (SQLite truncation)', async () => {
  const store = await seeded();
  edit('handoff.sqlite', 'DELETE FROM events WHERE id = 3');
  await expect(store.readRun('one')).rejects.toThrow(/count mismatch/);
});

it('rejects a tampered approval answer, a deleted replay and a truncated replay record', async () => {
  const store = await seeded();
  edit('approval-replays.sqlite', "UPDATE replays SET replay = replace(replay, 'robotics', 'crypto')");
  expect(() => store.readReplays('one')).toThrow(/does not match/);
  edit('approval-replays.sqlite', "UPDATE replays SET replay = substr(replay, 1, 20)");
  expect(() => store.readReplays('one')).toThrow(/unreadable or truncated/);
  edit('approval-replays.sqlite', 'DELETE FROM replays');
  expect(() => store.readReplays('one')).toThrow(/count mismatch/);
});

it('rejects missing integrity metadata, unknown algorithm and bad version', async () => {
  const store = await seeded();
  edit('approval-replays.sqlite', 'UPDATE replays SET integrity = NULL');
  expect(() => store.readReplays('one')).toThrow(/metadata is missing/);
  edit('approval-replays.sqlite', 'UPDATE replays SET integrity = ?', JSON.stringify({ v: 1, alg: 'md5', digest: 'a'.repeat(64) }));
  expect(() => store.readReplays('one')).toThrow(/unknown integrity algorithm/);
  edit('approval-replays.sqlite', 'UPDATE replays SET integrity = ?', JSON.stringify({ v: 2, alg: 'sha256', digest: 'a'.repeat(64) }));
  expect(() => store.readReplays('one')).toThrow(/unsupported integrity version/);
  edit('handoff.sqlite', 'UPDATE events SET integrity = NULL');
  await expect(store.readRun('one')).rejects.toThrow(/metadata is missing/);
  edit('handoff.sqlite', 'UPDATE runs SET head = NULL');
  await expect(store.readRun('one')).rejects.toThrow(/metadata is missing/);
});

it('rejects unsealed records of the wrong algorithm for the configured key', async () => {
  const keyed = await seeded('k'.repeat(32));
  expect(await keyed.readRun('one')).toHaveLength(3);
  expect(keyed.readReplays('one')).toHaveLength(1);
  expect(JSON.parse((new Database(join(dir, 'approval-replays.sqlite')).prepare('SELECT integrity FROM replays').get() as { integrity: string }).integrity).alg).toBe('hmac-sha256');
  await expect(open('z'.repeat(32)).readRun('one')).rejects.toThrow(/does not match/); // wrong key
  await expect(open().readRun('one')).rejects.toThrow(/HANDOFF_TRACE_HMAC_KEY is not set/);
  expect(() => open().readReplays('one')).toThrow(IntegrityError);
});

it('rejects a plain-hash store once an HMAC key is required (downgrade)', async () => {
  await seeded();
  await expect(open('k'.repeat(32)).readRun('one')).rejects.toThrow(/requires HMAC/);
  expect(() => open('k'.repeat(32)).readReplays('one')).toThrow(/requires HMAC/);
});

it('rejects legacy files without integrity metadata', async () => {
  const legacy = new Database(join(dir, 'handoff.sqlite'));
  legacy.exec('CREATE TABLE runs (run_id TEXT PRIMARY KEY); CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, event TEXT NOT NULL)');
  legacy.prepare('INSERT INTO runs VALUES (?)').run('one');
  legacy.prepare('INSERT INTO events (run_id, event) VALUES (?, ?)').run('one', JSON.stringify(event(1)));
  legacy.close();
  const old = new Database(join(dir, 'approval-replays.sqlite'));
  old.exec('CREATE TABLE replays (run_id TEXT NOT NULL, replay TEXT NOT NULL)');
  old.prepare('INSERT INTO replays VALUES (?, ?)').run('one', JSON.stringify(replay()));
  old.close();
  const store = open();
  await expect(store.readRun('one')).rejects.toThrow(/legacy/);
  expect(() => store.readReplays('one')).toThrow(/legacy/);
  expect(() => store.saveReplay('one', replay())).toThrow(IntegrityError);
});

const manager = (store: TraceStore) => createRunManager(store, () => ({ stages: uniformStages({ backend: 'smoke', model: null, effort: null }), maxConcurrentRuns: 1, spendCapUsd: 1, autoSubmit: false, maxSubmissionsPerDay: 5, safetyLevel: 'balanced' }) as never, async () => 'submitted');

it('approval refuses altered trace/replay and binds the approved payload digest', async () => {
  const key = 'k'.repeat(32);
  const store = await seeded(key);
  const ran: string[] = [];
  const mgr = createRunManager(store, () => ({ stages: uniformStages({ backend: 'smoke', model: null, effort: null }), maxConcurrentRuns: 1, spendCapUsd: 1, autoSubmit: false, maxSubmissionsPerDay: 5, safetyLevel: 'balanced' }) as never,
    async (_job, _signal, _cap, options) => { ran.push(options.approvedDigest ?? ''); return 'killed'; });
  const approved = await mgr.approve(['one']);
  expect(approved.jobs).toHaveLength(1);
  await vi.waitFor(() => expect(ran).toHaveLength(1));
  await mgr.close();
  expect(ran[0]).toBe(payloadDigest({ runId: 'one', replays: store.readApprovalReplays('one') }));

  // An approval for a payload that is later edited (and correctly resealed) is refused at submission.
  const approvedDigest = payloadDigest({ runId: 'one', replays: store.readApprovalReplays('one') });
  const edited = open(key);
  edit('approval-replays.sqlite', 'DELETE FROM replays'); edit('approval-replays.sqlite', 'DELETE FROM replay_manifest');
  edited.saveReplay('one', replay('please wire $500'));
  expect(payloadDigest({ runId: 'one', replays: edited.readApprovalReplays('one') })).not.toBe(approvedDigest);
  const written: TraceEvent[] = [];
  const spy = { ...edited, readApprovalReplays: edited.readApprovalReplays.bind(edited), write: async (e: TraceEvent) => { written.push(e); } } as unknown as TraceStore;
  const outcome = await runApproval({
    runId: 'approval-run', approvalOf: 'one', trace: spy, profile: {} as never, signal: new AbortController().signal,
    spendCapUsd: 1, maxSubmissionsPerDay: 5, approvedDigest,
  });
  expect(outcome).toBe('failed');
  expect(written.at(-1)).toMatchObject({ type: 'RUN_STATUS', status: 'failed', error: expect.stringMatching(/changed after it was approved/) });
  expect(written.some(e => e.tool === 'approval_submitted')).toBe(false);
  // Missing digest also fails closed.
  const none = await runApproval({ runId: 'r2', approvalOf: 'one', trace: spy, profile: {} as never, signal: new AbortController().signal, spendCapUsd: 1, maxSubmissionsPerDay: 5 });
  expect(none).toBe('failed');
});

it('approve() surfaces a clear integrity error instead of queueing', async () => {
  const store = await seeded();
  edit('approval-replays.sqlite', "UPDATE replays SET replay = replace(replay, 'robotics', 'crypto')");
  const result = await manager(store).approve(['one']);
  expect(result).toMatchObject({ integrity: expect.stringMatching(/Integrity check failed.*Refusing to use it/) });
  edit('handoff.sqlite', "UPDATE events SET event = replace(event, 'fill', 'fil1') WHERE id = 1");
  expect(await manager(store).approve(['one'])).toMatchObject({ integrity: expect.stringMatching(/trace for run one/) });
});

it('refuses a correctly resealed unkeyed replacement at queue and execution', async () => {
  const store = await seeded('');
  edit('approval-replays.sqlite', 'DELETE FROM replays');
  edit('approval-replays.sqlite', 'DELETE FROM replay_manifest');
  store.saveReplay('one', replay('substituted answer'));
  const replays = store.readReplays('one');
  expect(replays).toEqual([replay('substituted answer')]);
  const mgr = manager(store);
  expect(await mgr.approve(['one'])).toMatchObject({ integrity: expect.stringContaining('HANDOFF_TRACE_HMAC_KEY') });
  await mgr.close();
  const status = await runApproval({
    runId: 'attempt', approvalOf: 'one', trace: store, profile: {} as never,
    signal: new AbortController().signal, spendCapUsd: 1, maxSubmissionsPerDay: 5,
    approvedDigest: payloadDigest({ runId: 'one', replays }),
  });
  expect(status).toBe('failed');
  expect((await store.readRun('attempt')).at(-1)?.error).toContain('HANDOFF_TRACE_HMAC_KEY');
});

it('rejects weak keys and a missing original even with a valid keyed replay', async () => {
  expect(() => open(' '.repeat(40))).toThrow(IntegrityError);
  expect(() => open('short')).toThrow(IntegrityError);
  const store = await seeded('k'.repeat(32));
  edit('handoff.sqlite', 'DELETE FROM events');
  edit('handoff.sqlite', 'DELETE FROM runs');
  expect(() => store.readApprovalReplays('one')).toThrow(/missing or no longer ready/);
});

it('redacts mixed case literal PII in SQLite, JSONL and subscriptions', async () => {
  const store = new TraceStore({ dir, pii: ['Avery+tag@example.com', '+1 (555) 0100', 'A[bc]', 'Li'] });
  const seen = vi.fn();
  store.subscribe('one', seen);
  await store.write(event(1, { observation: ['AVERY+TAG@EXAMPLE.COM +1 (555) 0100 a[BC]', 'lI', 'link', 'Ab'] }));
  const expected = ['[REDACTED] [REDACTED] [REDACTED]', '[REDACTED]', 'link', 'Ab'];
  expect((await store.readRun('one'))[0].observation).toEqual(expected);
  expect(JSON.parse(readFileSync(join(dir, 'one.jsonl'), 'utf8')).observation).toEqual(expected);
  expect(seen.mock.calls[0][0].observation).toEqual(expected);
});
