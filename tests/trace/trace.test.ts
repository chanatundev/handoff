import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceStore } from '../../src/trace/index.js';
import type { TraceEvent } from '../../src/types.js';

it('persists redacted events separately and notifies only active subscribers', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
 const store = new TraceStore({ dir, pii: ['Avery Example', 'avery@example.com'] });
 const seen: TraceEvent[] = [];
 const unsubscribe = store.subscribe('one', e => seen.push(e));
 const event: TraceEvent = { type:'STEP', runId:'one', timestamp:'2026-01-01T00:00:00Z', step:1, tool:'fill', input:{ value:'avery@example.com' }, observation:'Hello Avery Example', decision:null, policy_result:null, cost_usd:0, screenshot_path:null, error:null };
 await store.write(event); unsubscribe(); unsubscribe();
 await store.write({...event, runId:'two'});
 expect((await store.readRun('one'))[0].observation).toBe('Hello [REDACTED]');
 expect(JSON.stringify(await store.readRun('one'))).not.toContain('avery@example.com');
 expect(readFileSync(join(dir,'one.jsonl'),'utf8')).not.toContain('Avery Example');
 expect(seen).toHaveLength(1);
 expect(await store.listRuns()).toHaveLength(2);
});
