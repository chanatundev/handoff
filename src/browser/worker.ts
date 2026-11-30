import { addAbortListener } from "node:events";
import { join } from "node:path";
import { chromium } from "playwright";
import type { BrowserContext, Page, Request } from "playwright";
import { applicationDomain, isAllowedUrl } from "../policy/gate.js";
import type { BrowserWorker } from "../types.js";
import { readSnapshot } from "./snapshot.js";

export interface BrowserRequestAudit {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  postDataEntries?: { bytes?: string }[];
  blocked: boolean;
}

interface WorkerOptions {
  screenshotDir?: string;
  onRequest?: (request: BrowserRequestAudit) => void;
  controller?: AbortController;
  navigationTimeoutMs?: number;
  allowedRequests?: ReadonlySet<string>;
  application?: boolean;
  onSnapshotHtml?: (html: string, url: string) => void;
  onSlowNext?: () => void;
  onNavigationRetry?: (url: string, error: string) => Promise<void>;
}

export class OffDomainNavigationError extends Error {
  constructor(readonly url: string) {
    super("Navigation attempted an unexpected destination. " + url);
  }
}

export class UntrustedNavigationError extends Error {
  constructor(readonly url: string) {
    super("Navigation attempted an untrusted request. " + url);
  }
}

export class PortalResponseError extends Error {
  constructor(readonly status: number, url: string) {
    super(`Portal returned HTTP ${status}: ${url}`);
  }
}

export async function createBrowserWorker(
  runId: string,
  {
    controller = new AbortController(), navigationTimeoutMs = 10_000,
    allowedRequests, application, onSnapshotHtml, onNavigationRetry, onSlowNext, onRequest, screenshotDir = "traces",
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
  let blockedNavigation: OffDomainNavigationError | UntrustedNavigationError | undefined;
  let allowedPost: string | undefined;
  let openedUrl: string | undefined;
  let submittingDomain: string | undefined;
  let sentSubmission = false;
  try {
    runSignal.throwIfAborted();
    context = await browser.newContext({
      serviceWorkers: "block", javaScriptEnabled: !allowedRequests || Boolean(application),
    });
    page = await context.newPage();
    if (allowedRequests || application) {
      const cdp = await context.newCDPSession(page);
      const { frameTree } = await cdp.send("Page.getFrameTree");
      // The request interceptor checks redirect hops before Chromium can send them.
      cdp.on("Fetch.requestPaused", (event) => {
        const { requestId, request, frameId, resourceType, responseStatusCode, responseHeaders, responseStatusText } = event;
        const mainDocument = frameId === frameTree.frame.id && resourceType === "Document";
        let command: Promise<unknown>;
        if (responseStatusCode && responseHeaders) {
          command = cdp.send("Fetch.continueResponse", {
            requestId, responseCode: responseStatusCode, responsePhrase: responseStatusText,
            responseHeaders: [...responseHeaders, {
              name: "Content-Security-Policy",
              value: "sandbox allow-forms allow-same-origin; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
            }],
          });
        } else {
          const destination = isAllowedUrl(request.url) ? new URL(request.url) : null;
          const read = request.method === "GET" || request.method === "HEAD";
          const submissionFlow = destination && submittingDomain &&
            applicationDomain(destination.href) === submittingDomain &&
            !/(?:^|[/_-])(?:pay|payment|checkout|sign|consent|delete|deploy|overwrite)(?:[/_-]|$)/i.test(destination.pathname);
          const permittedWrite = request.method === "POST" && (application
            ? Boolean(!sentSubmission && submissionFlow && (request.url === allowedPost ||
                /(?:^|[/_-])(?:applications?|apply|submit)(?:[/_-]|$)/i.test(destination.pathname)))
            : request.url === allowedPost);
          const trusted = application
            ? read ? (!mainDocument || request.url === openedUrl ||
                Boolean(sentSubmission && submissionFlow)) : permittedWrite
            : mainDocument && allowedRequests?.has(`${request.method} ${request.url}`) && (read || permittedWrite);
          if (mainDocument && !runSignal.aborted) {
            if (!destination || (!trusted && openedUrl && destination.origin !== new URL(openedUrl).origin)) {
              blockedNavigation ??= new OffDomainNavigationError(request.url);
            } else if (!trusted) blockedNavigation ??= new UntrustedNavigationError(request.url);
          }
          const blocked = !destination || !trusted || runSignal.aborted;
          onRequest?.({
            url: request.url, method: request.method, headers: request.headers,
            postData: request.postData, postDataEntries: request.postDataEntries, blocked,
          });
          if (!blocked) {
            if (request.method === "POST") {
              allowedPost = undefined;
              sentSubmission = true;
            }
            command = cdp.send("Fetch.continueRequest", { requestId, interceptResponse: Boolean(allowedRequests && !application) });
          } else {
            command = cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          }
        }
        void command.catch(() => {}); // Closing the browser cancels paused requests.
      });
      await cdp.send("Fetch.enable", { patterns: [{}] });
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
      if (!isAllowedUrl(url)) throw new OffDomainNavigationError(url);
      openedUrl = new URL(url).href;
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
    snapshot: (signal) => run(signal, async (activeSignal) => {
      if (application) await page.locator("input[type=email], input[name=email], #email").first()
        .waitFor({ state: "visible", timeout: Math.min(navigationTimeoutMs, 5_000), signal: activeSignal }).catch(() => {});
      const snapshot = await page.locator("body").evaluate(readSnapshot, undefined, { signal: activeSignal });
      if (onSnapshotHtml) onSnapshotHtml(await page.content(), snapshot.url);
      return snapshot;
    }),
    fill: (selector, value, signal) => run(signal, async (activeSignal) => {
      const field = page.locator(selector);
      const options = { signal: activeSignal };
      const select = await field.evaluate((element) => element.localName === "select", undefined, options);
      activeSignal.throwIfAborted();
      const type = await field.getAttribute("type", options);
      if (type === "radio" || type === "checkbox") {
        await field.check(options);
      } else if (select) {
        await field.selectOption({ value }, options);
      } else {
        await field.fill(value, options);
      }
    }),
    selectCombobox: (selector, label, signal) => run(signal, async (activeSignal) => {
      const field = page.locator(selector);
      const options = { signal: activeSignal, timeout: 1_200 };
      await field.fill(label, options);
      const option = page.getByRole("option", { name: label, exact: true }).first();
      try {
        await option.waitFor({ ...options, state: "visible" });
      } catch (error) {
        activeSignal.throwIfAborted();
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        await field.fill("", options);
        await field.press("Escape", options);
        return false;
      }
      await option.click(options);
      return true;
    }),
    upload: (selector, path, signal) => run(signal, (activeSignal) =>
      page.locator(selector).setInputFiles(path, { signal: activeSignal })),
    click: (selector, signal, formAction, requiresPost) => run(signal, async (activeSignal) => {
      const button = page.locator(selector);
      if (application && formAction && applicationDomain(formAction) !== applicationDomain(page.url())) {
        throw new UntrustedNavigationError(formAction);
      }
      const slow = onSlowNext && formAction && new URL(formAction).pathname === "/apply/step1" &&
        await button.getAttribute("data-demo-slow-next") !== null;
      activeSignal.throwIfAborted();
      allowedPost = formAction;
      sentSubmission = false;
      if (application) submittingDomain = applicationDomain(page.url());
      try {
        // The mock opts in to holding the press. The native submit occurs on release.
        const click = button.click({ signal: activeSignal, ...(slow ? { delay: 8000 } : {}) });
        if (slow) onSlowNext();
        await click;
        if (application) {
          await page.getByText(/application (?:was |has been )?(?:received|submitted)|thank you for (?:applying|your application)/i)
            .first().waitFor({ timeout: navigationTimeoutMs, signal: activeSignal }).catch(() => {});
        }
        if (requiresPost && !sentSubmission) throw new UntrustedNavigationError(formAction ?? page.url());
      } finally {
        allowedPost = undefined;
        submittingDomain = undefined;
        sentSubmission = false;
      }
    }),
    screenshot: (step, signal) => run(signal, async (activeSignal) => {
      const path = join(screenshotDir, runId, `step-${step}.png`);
      await page.screenshot({ path, signal: activeSignal });
      return path;
    }),
    kill: () => {
      controller.abort();
      return stop();
    },
  };
}
