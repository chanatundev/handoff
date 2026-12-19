import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceStore } from '../../src/trace/index.js';
import type { TraceEvent } from '../../src/types.js';

let dir: string;
let store: TraceStore;
const event: TraceEvent = {
  type: 'STEP', runId: 'one', timestamp: '2026-01-01T00:00:00Z', step: 1,
  tool: 'fill', input: null, observation: null, decision: null, policy_result: null,
  cost_usd: 0, screenshot_path: null, error: null,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  store = new TraceStore({ dir, pii: ['Avery Example', 'avery@example.com'] });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('writes the same redacted event to SQLite, JSONL and subscribers', async () => {
  const seen = vi.fn();
  store.subscribe('one', seen);
  await store.write({
    ...event,
    input: { value: 'avery@example.com' },
    observation: { nested: ['Hello Avery Example'], count: 1 },
    error: 'Could not fill avery@example.com',
  });
  const redacted = {
    ...event,
    input: { value: '[REDACTED]' },
    observation: { nested: ['Hello [REDACTED]'], count: 1 },
    error: 'Could not fill [REDACTED]',
  };
  expect(await store.readRun('one')).toEqual([redacted]);
  expect(JSON.parse(readFileSync(join(dir, 'one.jsonl'), 'utf8'))).toEqual(redacted);
  expect(seen).toHaveBeenCalledWith(redacted);
});

it('keeps concurrent run timelines separate and ordered across reopening', async () => {
  const other = { ...event, runId: 'two' };
  const done = { ...event, type: 'RUN_STATUS', status: 'handoff_ready' } as const;
  await Promise.all([store.write(event), store.write(other), store.write(done)]);
  const reopened = new TraceStore({ dir });
  expect(await reopened.listRuns()).toEqual(['one', 'two']);
  expect(await reopened.readRun('one')).toEqual([event, done]);
  expect(await reopened.readRun('two')).toEqual([other]);
  expect(await reopened.readRun('unknown')).toEqual([]);
  expect(readFileSync(join(dir, 'one.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    .toEqual([event, done]);
});

it('isolates subscribers and supports unsubscribe and abort', async () => {
  const seen = vi.fn();
  const aborted = vi.fn();
  const other = vi.fn();
  const controller = new AbortController();
  store.subscribe('one', () => { throw new Error('subscriber failed'); });
  const unsubscribe = store.subscribe('one', seen);
  store.subscribe('one', aborted, controller.signal);
  store.subscribe('two', other);

  await store.write(event);
  unsubscribe();
  unsubscribe();
  controller.abort();
  store.subscribe('one', aborted, controller.signal);
  await store.write(event);

  expect(seen).toHaveBeenCalledTimes(1);
  expect(aborted).toHaveBeenCalledTimes(1);
  expect(other).not.toHaveBeenCalled();
  expect(await store.readRun('one')).toHaveLength(2);
  await expect(store.readRun('one', controller.signal)).rejects.toBe(controller.signal.reason);
});

it('keeps newer subscriptions when an old unsubscribe is called again', async () => {
  const unsubscribe = store.subscribe('one', vi.fn());
  unsubscribe();
  const newer = vi.fn();
  store.subscribe('one', newer);
  unsubscribe();
  await store.write(event);
  expect(newer).toHaveBeenCalledWith(event);
});

it('redacts sandbox identity in the persisted handoff card', async () => {
  await store.write({
    ...event, type: 'RUN_STATUS', status: 'handoff_ready',
    card: {
      opportunity: {
        title: 'Program for Avery Example', organizer: 'Example', url: 'http://localhost/',
        form_url: null, deadline: null, fee_usd: 0, minors_allowed: true, parent_consent_required: true,
        eligibility: 'eligible', reasons: [], anomalies: [],
      },
      filled_fields: [{ selector: '#email', value: 'avery@example.com' }],
      blocked_actions: [], human_checklist: [], screenshot_path: 'traces/one/step-1.png', cost_usd: 0,
    },
  });
  const jsonl = readFileSync(join(dir, 'one.jsonl'), 'utf8');
  expect(jsonl).not.toContain('Avery Example');
  expect(jsonl).not.toContain('avery@example.com');
  expect(jsonl).toContain('Program for [REDACTED]');
});

it("reserves the UTC daily cap across trace-store connections", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-submit-cap-"));
  try {
    const first = new TraceStore({ dir });
    const second = new TraceStore({ dir });
    const reservation = {
      type: "STEP", runId: "cap", timestamp: "2026-11-30T23:59:59.000Z", tool: "reserve_submission", step: 1,
      input: null, observation: null, decision: null, policy_result: null, cost_usd: 0, screenshot_path: null, error: null,
    } as const;
    expect(first.reserveSubmission(reservation, 1)).toBe(true);
    expect(second.reserveSubmission({ ...reservation, runId: "next" }, 1)).toBe(false);
    expect(second.submissionsOn("2026-11-30")).toBe(1);
    expect(first.submissionsOn("2026-12-01")).toBe(0);
    expect(await second.readRun("next")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
