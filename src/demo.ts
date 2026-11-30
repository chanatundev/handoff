import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright";
import { selectLlmBackend } from "./llm/client.js";

function portalUrl(number: 1 | 2) {
  const name = `HANDOFF_DEMO_PORTAL${number}_PORT`;
  const port = process.env[name] || String(4000 + number);
  if (!/^[1-9]\d*$/.test(port) || Number(port) > 65_535) throw new Error(`Invalid port in ${name}.`);
  return `http://localhost:${port}`;
}

export async function prepareDemo(options: { smoke?: boolean; llm?: string }, kill: boolean) {
  if (spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status !== 0 ||
      spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    throw new Error("Demo requires Docker Compose and a reachable Docker daemon.");
  }
  await access(chromium.executablePath(), constants.X_OK).catch(() => {
    throw new Error("Install Playwright Chromium with npx playwright install chromium.");
  });
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error("Headed Chromium requires a display. On headless Linux use xvfb-run -a.");
  }
  const portal1 = portalUrl(1);
  const portal2 = portalUrl(2);

  const requested = options.llm ?? process.env.HANDOFF_LLM_BACKEND;
  const codexReady = () => spawnSync("codex", ["login", "status"], {
    stdio: "ignore", timeout: 5000,
  }).status === 0;
  const backend = options.smoke ? "smoke" : requested || (!kill && codexReady() ? "codex-cli" : "smoke");
  const llmBackend = backend === "smoke" ? undefined : selectLlmBackend(backend);
  if (requested && llmBackend === "codex-cli" && !codexReady()) {
    throw new Error("Sign in to Codex CLI or pass --smoke.");
  }
  if (llmBackend === "claude-cli" &&
      spawnSync("claude", ["auth", "status"], { stdio: "ignore", timeout: 5000 }).status !== 0) {
    throw new Error("Sign in to Claude Code or pass --smoke.");
  }
  if (llmBackend === "anthropic" && !process.env.ANTHROPIC_API_KEY) {
    throw new Error("Set ANTHROPIC_API_KEY or pass --smoke.");
  }
  const stepDelayMs = delayFromEnv("HANDOFF_DEMO_STEP_DELAY_MS", 1200);
  const sourceGapMs = delayFromEnv("HANDOFF_DEMO_SOURCE_GAP_MS", 15_000);
  console.log(`Demo backend ${llmBackend ?? "smoke (offline fixtures)"} · ${stepDelayMs} ms between browser actions`);
  const compose = spawnSync("docker", ["compose", "up", "-d", "--build"], { stdio: "inherit" });
  if (compose.status !== 0) throw new Error("docker compose up -d --build failed.");
  await Promise.all([waitForPortal(portal1), waitForPortal(portal2)]);
  return { llmBackend, stepDelayMs, sourceGapMs, portal1, portal2 };
}

function delayFromEnv(name: string, fallback: number) {
  const ms = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
    throw new Error(`${name} must be a nonnegative integer within the timer range.`);
  }
  return ms;
}

async function waitForPortal(url: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (response?.ok) {
      await response.body?.cancel();
      return;
    }
    await setTimeout(250);
  }
  throw new Error(`Portal did not become ready at ${url}. Check docker compose logs.`);
}

export async function readDemoHits(portal1: string): Promise<{ next: number; submit: number; pay: number }> {
  const response = await fetch(`${portal1}/__hits?demo=1`, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error(`Reading Portal 1 /__hits failed (HTTP ${response.status}).`);
  return response.json();
}
