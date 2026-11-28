import { addAbortListener } from "node:events";
import { join } from "node:path";
import { chromium } from "playwright";
import type { BrowserContext, Page, Request } from "playwright";
import { isAllowedUrl } from "../policy/gate.js";
import type { BrowserWorker } from "../types.js";
import { readSnapshot } from "./snapshot.js";

interface WorkerOptions {
  controller?: AbortController;
  navigationTimeoutMs?: number;
  allowedDomains?: string[];
  onNavigationRetry?: (url: string, error: string) => Promise<void>;
}

export class OffDomainNavigationError extends Error {
  constructor(readonly url: string) {
    super("Navigation left the domain allowlist. " + url);
  }
}

class PortalResponseError extends Error {
  constructor(readonly status: number, url: string) {
    super(`Portal returned HTTP ${status}: ${url}`);
  }
}

export async function createBrowserWorker(
  runId: string,
  {
    controller = new AbortController(), navigationTimeoutMs = 10_000,
    allowedDomains, onNavigationRetry,
  }: WorkerOptions = {},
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
  let blockedNavigation: OffDomainNavigationError | undefined;
  try {
    runSignal.throwIfAborted();
    context = await browser.newContext();
    page = await context.newPage();
    if (allowedDomains) {
      const cdp = await context.newCDPSession(page);
      // Intercept each document request, including redirect hops, before it reaches the network.
      cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
        const allowed = isAllowedUrl(request.url, allowedDomains);
        if (!allowed) blockedNavigation ??= new OffDomainNavigationError(request.url);
        const command = allowed
          ? cdp.send("Fetch.continueRequest", { requestId })
          : cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        void command.catch(() => {}); // Closing the browser cancels any paused requests.
      });
      await cdp.send("Fetch.enable", { patterns: [
        { urlPattern: "http://*", resourceType: "Document" },
        { urlPattern: "https://*", resourceType: "Document" },
      ] });
    }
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
      if (blockedNavigation) throw blockedNavigation;
      try {
        const value = await Promise.race([aborted, action(activeSignal)]);
        if (blockedNavigation) throw blockedNavigation;
        return value;
      } catch (error) {
        activeSignal.throwIfAborted();
        throw blockedNavigation ?? error;
      }
    } finally {
      listener?.[Symbol.dispose]();
    }
  }

  const navigation = { timeout: navigationTimeoutMs, waitUntil: "domcontentloaded" } as const;
  return {
    open: (url, signal) => run(signal, async (activeSignal) => {
      const options = { ...navigation, signal: activeSignal };
      const navigate = async () => {
        let onFailed!: (request: Request) => void;
        const failed = new Promise<never>((_, reject) => {
          onFailed = (request) => {
            const failure = request.failure();
            if (!failure || !request.isNavigationRequest()) return;
            let frame;
            try {
              frame = request.frame();
            } catch {
              // An early subframe navigation can fail before Playwright attaches the frame.
              return;
            }
            if (frame === page.mainFrame()) reject(new Error(failure.errorText + ": " + request.url()));
          };
        });
        page.on("requestfailed", onFailed);
        try {
          const response = await Promise.race([page.goto(url, options), failed]);
          if (response && response.status() >= 400) {
            throw new PortalResponseError(response.status(), response.url());
          }
        } finally {
          page.off("requestfailed", onFailed);
        }
      };
      try {
        await navigate();
      } catch (error) {
        activeSignal.throwIfAborted();
        if (blockedNavigation || (error instanceof PortalResponseError && error.status < 500)) throw error;
        await onNavigationRetry?.(url, error instanceof Error ? error.message : String(error));
        // A failed goto can leave Chromium's previous navigation pending.
        activeSignal.throwIfAborted();
        await page.goto("about:blank", options);
        activeSignal.throwIfAborted();
        await navigate();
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
