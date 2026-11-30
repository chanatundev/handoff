import { z } from "zod";

const searchResponse = z.object({
  results: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string().default("") })),
});

const pageResponse = z.object({
  results: z.tuple([z.union([
    z.object({ url: z.string(), error: z.object({ code: z.string() }) }),
    z.object({ url: z.string(), title: z.string().default(""), content: z.string() }),
  ])]),
});

const requestTimeoutMs = 15_000;

export function createKeenableClient(options: { apiKey?: string; fetch?: typeof globalThis.fetch }) {
  const fetch = options.fetch ?? globalThis.fetch;
  const key = options.apiKey?.trim();
  const authHeaders: Record<string, string> = key
    ? { "X-API-Key": key }
    : { "X-Keenable-Title": "Handoff" };

  async function request<T>(endpoint: "search" | "fetch", body: object, schema: z.ZodType<T>, caller?: AbortSignal): Promise<T> {
    const url = `https://api.keenable.ai/v1/${endpoint}${key ? "" : "/public"}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      caller?.throwIfAborted();
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      }).catch((error: unknown) => {
        caller?.throwIfAborted();
        if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError")) {
          throw new Error(`Keenable ${endpoint} request timed out`);
        }
        throw new Error(`Keenable ${endpoint} request failed`);
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status >= 500 && attempt === 0) continue;
        const label = `Keenable ${endpoint} returned HTTP ${response.status}`;
        if (response.status === 401) throw new Error(`${label}: check KEENABLE_API_KEY`);
        if (response.status === 429) {
          const retryAfter = response.headers.get("Retry-After") ?? "";
          const retryDate = new Date(retryAfter).toUTCString();
          const valid = /^\d+$/.test(retryAfter) || (retryDate !== "Invalid Date" && retryDate === retryAfter);
          throw new Error(`${label}: rate limit exceeded${valid ? ` (Retry-After: ${retryAfter})` : ""}`);
        }
        throw new Error(attempt === 0 ? label : `${label} after one retry`);
      }

      const payload: unknown = await response.json().catch(() => {
        caller?.throwIfAborted();
        if (timeout.aborted) throw new Error(`Keenable ${endpoint} request timed out`);
        return undefined;
      });
      const parsed = schema.safeParse(payload);
      if (!parsed.success) throw new Error(`Keenable ${endpoint} returned an invalid response`);
      return parsed.data;
    }
    throw new Error(`Keenable ${endpoint} retry exhausted`);
  }

  return {
    async search(query: string, { limit }: { limit: number }) {
      const { results } = await request("search", { query, max_results: limit }, searchResponse);
      return results;
    },
    async read(url: string, signal?: AbortSignal) {
      const { results: [page] } = await request("fetch", { urls: [url] }, pageResponse, signal);
      if ("error" in page) throw new Error("Keenable fetch could not read the page");
      return { url: page.url, title: page.title, markdown: page.content };
    },
  };
}

const atsHosts = {
  "boards.greenhouse.io": "greenhouse",
  "job-boards.greenhouse.io": "greenhouse",
  "jobs.lever.co": "lever",
  "jobs.ashbyhq.com": "ashby",
} as const;

type AtsHost = keyof typeof atsHosts;
type AtsPosting = {
  kind: (typeof atsHosts)[AtsHost];
  boardToken: string;
  postingId: string;
  url: string;
};

const boardPattern = "[A-Za-z0-9_-]+";
const boardTokenPattern = new RegExp(`^${boardPattern}$`);
const greenhousePath = new RegExp(`^/(${boardPattern})/jobs/(\\d+)/?$`);
const boardPath = new RegExp(`^/(${boardPattern})/?$`);
const uuidPattern = "[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}";
const leverPath = new RegExp(`^/(${boardPattern})/(${uuidPattern})(?:/apply)?/?$`);
const ashbyPath = new RegExp(`^/(${boardPattern})/(${uuidPattern})(?:/application)?/?$`);

export function parseAtsPostingUrl(input: string): AtsPosting | null {
  const url = URL.canParse(input) ? new URL(input) : null;
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) {
    return null;
  }
  const host = url.hostname as AtsHost;
  if (!Object.hasOwn(atsHosts, host)) return null;
  const kind = atsHosts[host];

  if (kind === "greenhouse") {
    let [, boardToken, postingId] = greenhousePath.exec(url.pathname) ?? [];
    if (!postingId) {
      if (/^\/embed\/job_app\/?$/.test(url.pathname)) {
        const tokens = url.searchParams.getAll("for");
        const ids = url.searchParams.getAll("token");
        if (tokens.length === 1 && ids.length === 1) [boardToken, postingId] = [tokens[0], ids[0]];
      } else {
        const board = boardPath.exec(url.pathname);
        const ids = url.searchParams.getAll("gh_jid");
        if (board && ids.length === 1) [boardToken, postingId] = [board[1], ids[0]];
      }
    }
    if (!boardToken || !postingId || !boardTokenPattern.test(boardToken) || !/^\d+$/.test(postingId)) {
      return null;
    }
    return { kind, boardToken, postingId, url: `https://job-boards.greenhouse.io/${boardToken}/jobs/${postingId}` };
  }

  const match = (kind === "lever" ? leverPath : ashbyPath).exec(url.pathname);
  if (!match) return null;
  const [, boardToken, rawId] = match;
  const postingId = rawId.toLowerCase();
  return { kind, boardToken, postingId, url: `https://${host}/${boardToken}/${postingId}` };
}

export async function discoverPostings(
  client: Pick<ReturnType<typeof createKeenableClient>, "search">,
  options: { keywords: string | readonly string[]; location?: string; limit: number },
): Promise<Array<AtsPosting & { title: string; company: string }>> {
  const { keywords, location, limit } = options;
  const terms = (typeof keywords === "string" ? keywords : keywords.join(" ")).trim();
  if (!terms || limit === 0) return [];
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Discovery limit must be a nonnegative integer");
  const query = [terms, location?.trim()].filter(Boolean).join(" ");
  const searchOptions = { limit: Math.min(limit, 50) };
  const postings = new Map<string, AtsPosting & { title: string; company: string }>();
  for (const host of Object.keys(atsHosts)) {
    const results = await client.search(`${query} site:${host}`, searchOptions);
    for (const { title, url } of results) {
      const posting = parseAtsPostingUrl(url);
      if (!posting) continue;
      const key = `${posting.kind}/${posting.boardToken.toLowerCase()}/${posting.postingId}`;
      if (!postings.has(key)) postings.set(key, { ...posting, title, company: posting.boardToken });
    }
  }
  return Array.from(postings.values()).slice(0, limit);
}
