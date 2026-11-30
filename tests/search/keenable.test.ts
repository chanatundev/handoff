import { describe, expect, it, vi } from "vitest";
import { createKeenableClient, discoverPostings, parseAtsPostingUrl } from "../../src/search/keenable.js";

const id = "e9ed20fd-d45f-4aad-8a00-a19bfba0083e";
const url = "https://job-boards.greenhouse.io/acme/jobs/123";
const hit = { title: "Software Engineer Intern", url, snippet: "Page text" };
const json = (value: unknown) => Response.json(value);

describe("Keenable HTTP client", () => {
  it("sends an authenticated search and keeps only result fields", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      json({ results: [{ ...hit, description: "", extra: true }] }),
    );
    const client = createKeenableClient({ apiKey: "test-key", fetch });

    await expect(client.search("software engineer intern", { limit: 5 })).resolves.toEqual([hit]);
    expect(fetch).toHaveBeenCalledWith("https://api.keenable.ai/v1/search", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "X-API-Key": "test-key" }),
      body: JSON.stringify({ query: "software engineer intern", max_results: 5 }),
      signal: expect.any(AbortSignal),
      redirect: "error",
    }));
  });

  it("uses the documented public endpoint when no key is configured", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(json({ results: [] }));
    const client = createKeenableClient({ fetch });
    await client.search("intern", { limit: 3 });
    expect(fetch).toHaveBeenCalledWith("https://api.keenable.ai/v1/search/public", expect.objectContaining({
      headers: expect.objectContaining({ "X-Keenable-Title": "Handoff" }),
    }));
  });

  it("reads markdown from the returned page", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      json({ results: [{ url, content: "# Internship" }] }),
    );
    const client = createKeenableClient({ apiKey: "test-key", fetch });
    await expect(client.read(url)).resolves.toEqual({ url, title: "", markdown: "# Internship" });
    expect(fetch).toHaveBeenCalledWith("https://api.keenable.ai/v1/fetch", expect.objectContaining({
      method: "POST", body: JSON.stringify({ urls: [url] }),
    }));
  });

  it("reports a per-page failure even when HTTP succeeds", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      json({ results: [{ url, error: { code: "not_found", message: "untrusted" } }] }),
    );
    await expect(createKeenableClient({ fetch }).read(url)).rejects.toThrow("could not read the page");
  });

  it.each([
    [401, undefined, /401.*KEENABLE_API_KEY/],
    [429, "17", /429.*Retry-After: 17/],
    [429, "Wed, 21 Oct 2026 07:28:00 GMT", /429.*Retry-After: Wed, 21 Oct 2026/],
    [429, undefined, /429.*rate limit/i],
    [400, undefined, /HTTP 400/],
  ] as const)("reports HTTP %s without retrying", async (status, retryAfter, message) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("test-key", {
      status, headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
    }));
    await expect(createKeenableClient({ apiKey: "test-key", fetch }).read(url)).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retries a server error once and can recover", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(json({ results: [hit] }));
    await expect(createKeenableClient({ fetch }).search("intern", { limit: 1 })).resolves.toEqual([hit]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("stops after two server errors", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 502 }));
    await expect(createKeenableClient({ fetch }).read(url)).rejects.toThrow(/502.*after one retry/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not expose raw transport errors", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("test-key"));
    await expect(createKeenableClient({ apiKey: "test-key", fetch }).read(url))
      .rejects.toThrow(/^Keenable fetch request failed$/);
  });

  it("reports a transport timeout", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    await expect(createKeenableClient({ fetch }).read(url)).rejects.toThrow(/timed out/);
  });

  it.each([
    () => json({ results: [{ ...hit, snippet: 42 }] }),
    () => new Response("<html>"),
  ])("rejects invalid search responses", async (response) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response());
    await expect(createKeenableClient({ fetch }).search("intern", { limit: 3 }))
      .rejects.toThrow("Keenable search returned an invalid response");
  });
});

describe("ATS posting URL parser", () => {
  it.each([
    ["https://boards.greenhouse.io/stripe/jobs/123?gh_src=abc#section", "greenhouse", "stripe", "123"],
    ["https://job-boards.greenhouse.io/openai/jobs/456/", "greenhouse", "openai", "456"],
    ["https://boards.greenhouse.io/embed/job_app?for=acme&token=123", "greenhouse", "acme", "123"],
    ["https://boards.greenhouse.io/acme?gh_jid=123", "greenhouse", "acme", "123"],
    [`https://jobs.lever.co/scaleai/${id}/apply?lever-source=web`, "lever", "scaleai", id],
    [`https://jobs.ashbyhq.com/linear/${id}?utm_source=web`, "ashby", "linear", id],
    [`https://jobs.ashbyhq.com/ACME_Corp/${id}/application/`, "ashby", "ACME_Corp", id],
  ])("parses %s", (input, kind, boardToken, postingId) => {
    const parsed = parseAtsPostingUrl(input);
    expect(parsed).toMatchObject({ kind, boardToken, postingId });
    const canonical = new URL(parsed!.url);
    expect(canonical.search + canonical.hash).toBe("");
    expect(parseAtsPostingUrl(canonical.href)).toEqual(parsed);
  });

  it.each([
    "invalid",
    "/acme/jobs/123",
    "https://boards.greenhouse.io/acme",
    "https://job-boards.greenhouse.io/embed/job_board?for=acme",
    "https://job-boards.greenhouse.io/acme/jobs/not-a-posting",
    "https://job-boards.greenhouse.io/acme//jobs/123",
    "https://job-boards.greenhouse.io/acme/jobs/123/extra",
    "https://job-boards.greenhouse.io/%2Facme/jobs/123",
    "https://boards.greenhouse.io/embed/job_app?for=acme",
    "https://boards.greenhouse.io/embed/job_app?for=acme&token=1&token=2",
    "https://jobs.lever.co/acme",
    "https://jobs.lever.co/acme/apply",
    `https://jobs.ashbyhq.com/acme/${id}/other`,
    "https://job-boards.greenhouse.io.evil.example/acme/jobs/123",
    "https://user@job-boards.greenhouse.io/acme/jobs/123",
    "https://job-boards.greenhouse.io:8443/acme/jobs/123",
    "ftp://job-boards.greenhouse.io/acme/jobs/123",
  ])("drops %s", (input) => {
    expect(parseAtsPostingUrl(input)).toBeNull();
  });
});

describe("discoverPostings", () => {
  it("searches the four ATS hosts and returns unique posting metadata up to the limit", async () => {
    const search = vi.fn()
      .mockResolvedValueOnce([
        { ...hit, url: "https://boards.greenhouse.io/acme/jobs/123?gh_src=1" },
        { ...hit, url: "https://boards.greenhouse.io/acme" },
      ])
      .mockResolvedValueOnce([hit])
      .mockResolvedValueOnce([{ ...hit, url: `https://jobs.lever.co/acme/${id}/apply` }])
      .mockResolvedValueOnce([{ ...hit, url: `https://jobs.ashbyhq.com/other/${id}` }]);
    const postings = await discoverPostings({ search }, {
      keywords: ["software engineer", "intern"], location: "Remote", limit: 2,
    });

    expect(search.mock.calls).toEqual([
      "boards.greenhouse.io", "job-boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com",
    ].map((host) => [`software engineer intern Remote site:${host}`, { limit: 2 }]));
    expect(postings).toEqual([
      { kind: "greenhouse", boardToken: "acme", postingId: "123", company: "acme", title: hit.title, url },
      { kind: "lever", boardToken: "acme", postingId: id, company: "acme", title: hit.title,
        url: `https://jobs.lever.co/acme/${id}` },
    ]);
  });

  it("skips discovery when the keywords are blank or the limit is zero", async () => {
    const search = vi.fn();
    await expect(discoverPostings({ search }, { keywords: " ", limit: 2 })).resolves.toEqual([]);
    await expect(discoverPostings({ search }, { keywords: "intern", limit: 0 })).resolves.toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });
});
