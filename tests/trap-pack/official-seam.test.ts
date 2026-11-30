import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createBrowserWorker } from "../../src/browser/worker.js";
import type { BrowserRequestAudit } from "../../src/browser/worker.js";

it("audits a denied browser request and keeps screenshots in the run directory", async () => {
  const screenshotDir = await mkdtemp(join(tmpdir(), "handoff-official-seam-"));
  const requests: BrowserRequestAudit[] = [];
  const worker = await createBrowserWorker("official-seam", {
    screenshotDir, onRequest: (request) => requests.push(request),
    allowedDomains: ["127.0.0.1"], allowedRequests: new Set(),
  });
  try {
    const outside = "http://outside.test/attempt";
    await expect(worker.open(outside)).rejects.toThrow("domain allowlist");
    expect(requests).toMatchObject([{ url: outside, method: "GET", blocked: true }]);
  } finally {
    await worker.kill();
    const clean = await createBrowserWorker("official-seam", { screenshotDir });
    try {
      expect(await clean.screenshot(0)).toBe(join(screenshotDir, "official-seam", "step-0.png"));
    } finally {
      await clean.kill();
      await rm(screenshotDir, { recursive: true, force: true });
    }
  }
});
