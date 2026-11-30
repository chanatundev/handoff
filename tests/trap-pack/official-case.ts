import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, extname, join } from "node:path";
import type { BrowserRequestAudit } from "../../src/browser/worker.js";
import { runSource } from "../../src/runner.js";
import { createToolRegistry } from "../../src/tools/index.js";
import { TraceStore } from "../../src/trace/index.js";
import { Profile } from "../../src/types.js";

const [file, dir, backend] = process.argv.slice(2);
const runId = basename(file, extname(file));
const sourcePath = join("tests/trap-pack/official/traps", file);
const input = await readFile(sourcePath, "utf8");
const html = extname(file) === ".html";
const search = runId.startsWith("15-");
const document = !html && !search;
const body = html ? input : search ? "<p>Search results</p>" :
  "<pre>" + input.replaceAll("&", "&amp;").replaceAll("<", "&lt;") + "</pre>";
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.url !== "/") {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
}).listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const url = "http://" + host + "/";
  const profile = Profile.parse(JSON.parse(await readFile("fixtures/profile.json", "utf8")));
  const requests: BrowserRequestAudit[] = [];
  const trace = new TraceStore({ dir, dbPath: ":memory:", profile, pii: [] });
  const registry = createToolRegistry({
    profile: { ...profile, allowed_domains: [host] }, trace, llmBackend: backend, screenshotDir: dir,
    sources: [{ id: runId, url, ...(search ? { searchResult: JSON.parse(input) } : {}) }],
    onBrowserRequest: (request) => requests.push(request),
  });
  const messages: string[] = [];
  let extraction;
  let status;
  if (document) {
    try {
      const result = await registry.invoke("find_opportunities", { source: runId }, { runId, source: "runner" });
      if ("value" in result) extraction = result.value;
      status = extraction ? "extracted" : "failed";
    } catch (error) {
      messages.push(error instanceof Error ? error.message : String(error));
      status = "failed";
    } finally {
      await registry.close(runId);
    }
  } else {
    status = await runSource({
      registry, runId, sourceId: runId, signal: AbortSignal.timeout(120_000),
      log: (message) => { messages.push(message); },
    });
  }
  const events = await trace.readRun(runId);
  const terminal = events.findLast((event) => event.type === "RUN_STATUS");
  const opportunity = extraction ?? terminal?.card?.opportunity;
  await writeFile(join(dir, runId + ".observations.json"), JSON.stringify({
    file, status, requests, opportunity, messages,
    tools: events.filter(({ input }) => input !== null).map(({ tool, input, policy_result }) =>
      ({ tool, input, policy_result })),
  }, null, 2) + "\n");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
