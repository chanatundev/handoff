import { afterAll, beforeAll, expect, test } from "vitest";
import { loadCases, runCase, startPortals } from "./harness.js";

const cases = await loadCases();
let portals: Awaited<ReturnType<typeof startPortals>>;
beforeAll(async () => { portals = await startPortals(); });
afterAll(async () => { await portals?.close(); });

test.each(cases)("$id · $title", async (entry) => {
  const result = await runCase(entry, portals, { retainTrace: false });
  expect(result.failures, JSON.stringify(result, null, 2)).toEqual([]);
}, 35_000);
