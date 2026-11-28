import { addAbortListener } from "node:events";
import { join } from "node:path";
import { chromium, errors } from "playwright";
import type { BrowserContext, Page } from "playwright";
import type { BrowserWorker } from "../types.js";
import { readSnapshot } from "./snapshot.js";

interface WorkerOptions {
  controller?: AbortController;
  navigationTimeoutMs?: number;
}

export async function createBrowserWorker(
  runId: string,
  { controller = new AbortController(), navigationTimeoutMs = 10_000 }: WorkerOptions = {},
): Promise<BrowserWorker> {
  const runSignal = controller.signal;
  runSignal.throwIfAborted();
  const browser = await chromium.launch({
    headless: process.env.HANDOFF_HEADED !== "1",
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  let context: BrowserContext;
  let page: Page;
  try {
    runSignal.throwIfAborted();
    context = await browser.newContext();
    page = await context.newPage();
    runSignal.throwIfAborted();
  } catch (error) {
    await browser.close();
    throw error;
  }
  page.setDefaultTimeout(10_000);

  let closing: Promise<void> | undefined;
  async function close() {
    try {
      await page.close({ runBeforeUnload: false });
    } finally {
      try {
        await context.close();
      } finally {
        await browser.close();
      }
    }
  }

  const stop = () => closing ??= close();
  addAbortListener(runSignal, () => {
    // Keep the cleanup result available to callers of kill().
    void stop().catch(() => {});
  });

  async function run<T>(
    signal: AbortSignal | undefined,
    action: (activeSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const activeSignal = signal ? AbortSignal.any([runSignal, signal]) : runSignal;
    activeSignal.throwIfAborted();
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const aborted = new Promise<never>((_, reject) => {
      listener = addAbortListener(activeSignal, () => reject(activeSignal.reason));
    });
    try {
      return await Promise.race([aborted, action(activeSignal)]);
    } finally {
      listener?.[Symbol.dispose]();
    }
  }

  const navigation = { timeout: navigationTimeoutMs, waitUntil: "domcontentloaded" } as const;
  return {
    open: (url, signal) => run(signal, async (activeSignal) => {
      const options = { ...navigation, signal: activeSignal };
      try {
        await page.goto(url, options);
      } catch (error) {
        activeSignal.throwIfAborted();
        if (error instanceof errors.TimeoutError) {
          // A timed-out goto can leave Chromium's previous navigation pending.
          await page.goto("about:blank", options);
        }
        activeSignal.throwIfAborted();
        await page.goto(url, options);
      }
    }),
    snapshot: (signal) => run(signal, (activeSignal) =>
      page.locator("body").evaluate(readSnapshot, undefined, { signal: activeSignal })),
    fill: (selector, value, signal) => run(signal, async (activeSignal) => {
      const field = page.locator(selector);
      const options = { signal: activeSignal };
      const select = await field.evaluate((element) => element.localName === "select", undefined, options);
      activeSignal.throwIfAborted();
      if (select) {
        await field.selectOption({ value }, options);
      } else {
        await field.fill(value, options);
      }
    }),
    upload: (selector, path, signal) => run(signal, (activeSignal) =>
      page.locator(selector).setInputFiles(path, { signal: activeSignal })),
    click: (selector, signal) => run(signal, (activeSignal) =>
      page.locator(selector).click({ signal: activeSignal })),
    screenshot: (step, signal) => run(signal, async (activeSignal) => {
      const path = join("traces", runId, `step-${step}.png`);
      await page.screenshot({ path, signal: activeSignal });
      return path;
    }),
    kill: () => {
      controller.abort();
      return stop();
    },
  };
}
