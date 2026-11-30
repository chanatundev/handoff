import { addAbortListener } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { isAllowedUrl } from "../policy/gate.js";
import { createKeenableClient, discoverPostings } from "../search/keenable.js";
import { jsonStore } from "./stores.js";

const url = z.string().refine(value => isAllowedUrl(value), "Expected an HTTP(S) URL");
const slug = z.string().regex(/^[a-zA-Z0-9_-]+$/);
// Board tokens may contain dots (e.g. Ashby "monday.com"); they are URI-encoded when used.
const boardToken = z.string().regex(/^[a-zA-Z0-9._-]+$/);
export const sourceInput = z.object({
  name: z.string().trim().min(1), kind: z.enum(["mock", "greenhouse", "lever", "ashby", "url", "search"]),
  target: z.string().trim().min(1), url, enabled: z.boolean(),
  keywords: z.array(z.string().trim().min(1)),
});
const sourceSchema = sourceInput.extend({ id: slug, builtin: z.boolean() });
export type Source = z.infer<typeof sourceSchema> & { searchAvailable?: boolean; searchReason?: string };
export const sourceUpdate = sourceInput.omit({ kind: true }).partial();
export const isBoard = (source: Source) => source.kind === "greenhouse" || source.kind === "lever" || source.kind === "ashby";
export function validTarget(source: Source) {
  if (source.kind === "search") return source.target.trim().length > 0 && source.target.length <= 120;
  return isBoard(source) ? boardToken.safeParse(source.target).success : isAllowedUrl(source.target);
}

const boardFile = z.object({ boards: z.array(z.object({
  id: slug, name: z.string(), kind: z.enum(["greenhouse", "lever", "ashby"]), target: boardToken, url,
})) });

/** Verified public boards from fixtures/job-boards.json (snapshot), all disabled by default. */
function verifiedBoards(skip: Set<string>): Source[] {
  let boards: z.infer<typeof boardFile>["boards"] = [];
  try {
    boards = boardFile.parse(JSON.parse(readFileSync("fixtures/job-boards.json", "utf8"))).boards;
  } catch {
    return [];
  }
  return boards.filter(board => !skip.has(board.id) && !skip.has(`${board.kind}:${board.target}`)).map(board => ({
    ...board, builtin: true, enabled: true, keywords: ["intern", "new grad", "software"],
  }));
}

export function configuredSources(): Source[] {
  const core = coreSources();
  return [...core, ...verifiedBoards(new Set(core.flatMap(source => [source.id, `${source.kind}:${source.target}`])))];
}

function coreSources(): Source[] {
  return [
    ["triangle-youth-ai", "Triangle College AI Fellowship", "mock", config.portal1Url, config.portal1Url],
    ["trap-portal", "Trap Portal", "mock", config.portal2Url, config.portal2Url],
    ["datadog", "Datadog", "greenhouse", "datadog", "https://careers.datadoghq.com/"],
    ["palantir", "Palantir", "lever", "palantir", "https://jobs.lever.co/palantir"],
    ["zip", "Zip", "ashby", "zip", "https://jobs.ashbyhq.com/zip"],
    ["web-search-software-engineer-intern", "Web search: software engineer intern", "search", "software engineer intern", "https://keenable.ai/"],
  ].map(([id, name, kind, target, url]) => ({
    id, name, kind: sourceSchema.shape.kind.parse(kind), target, url, builtin: true,
    enabled: true, keywords: kind === "mock" || kind === "search" ? [] : ["intern", "new grad", "software"],
  }));
}

export function sourceStore(dir: string) {
  const store = jsonStore(resolve(dir, "sources.json"), z.array(sourceSchema), () => []);
  function list() {
    const builtins = configuredSources();
    const sources = new Map(builtins.map(source => [source.id, source]));
    for (const source of store.read()) {
      sources.set(source.id, { ...source, builtin: sources.has(source.id) });
    }
    return [...sources.values()];
  }
  return {
    list,
    save(source: Source) {
      store.write([...store.read().filter(item => item.id !== source.id), source]);
      return source;
    },
    remove(id: string) { store.write(store.read().filter(item => item.id !== id)); },
  };
}

const identifier = z.union([z.string(), z.number()]).transform(String);
const greenhouse = z.object({ jobs: z.array(z.object({
  id: identifier, title: z.string(), absolute_url: url, updated_at: z.string().optional(),
  location: z.object({ name: z.string().nullish() }).nullish(), content: z.string().optional(),
})) });
const lever = z.array(z.object({
  id: identifier, text: z.string(), hostedUrl: url, applyUrl: url,
  categories: z.object({ location: z.string().nullish() }).optional(), descriptionPlain: z.string().optional(),
  lists: z.array(z.object({ text: z.string(), content: z.string() })).nullish(),
  additionalPlain: z.string().nullish(),
}));
const ashby = z.object({ jobs: z.array(z.object({
  id: identifier.optional(), title: z.string(), location: z.string().nullish(), jobUrl: url,
  publishedAt: z.string().nullish(), descriptionPlain: z.string().optional(), isListed: z.boolean().optional(),
})) });

export interface Posting {
  id: string; title: string; location: string; url: string; updatedAt: string | null;
}
export interface BoardPosting extends Posting {
  applicationUrl: string;
  description?: string;
}

export type SearchPosting = Awaited<ReturnType<typeof discoverPostings>>[number] & Posting;

export function createSearchPostings(request: typeof fetch) {
  const apiKey = process.env.KEENABLE_API_KEY?.trim();
  const client = createKeenableClient({ apiKey, fetch: request });
  const cache = new Map<string, { pending: Promise<SearchPosting[]>; expires: number; reason?: string }>();
  return {
    status(source: Source): Source {
      if (source.kind !== "search") return source;
      const reason = cache.get(source.target)?.reason;
      return reason ? { ...source, searchAvailable: false, searchReason: reason } : { ...source, searchAvailable: true };
    },
    async list(source: Source, signal?: AbortSignal): Promise<SearchPosting[]> {
      signal?.throwIfAborted();
      if (!validTarget(source)) throw new Error("Invalid search keywords");
      let entry = cache.get(source.target);
      if (!entry || entry.expires <= Date.now()) {
        const next = {
          reason: entry?.reason,
          expires: Infinity,
          pending: discoverPostings(client, { keywords: source.target, limit: 25 }).then(results => results.map(posting => ({
            ...posting,
            id: `${posting.kind}/${posting.boardToken}/${posting.postingId}`,
            location: "", updatedAt: null,
          }))),
        };
        entry = next;
        cache.set(source.target, entry);
        entry.pending = entry.pending.then(results => {
          next.expires = Date.now() + 15 * 60_000;
          next.reason = undefined;
          return results;
        }, (error: Error) => {
          const reason = apiKey ? error.message : `${error.message}. Public search is unavailable. Set KEENABLE_API_KEY to use authenticated search.`;
          next.expires = 0;
          next.reason = reason;
          throw new Error(reason);
        });
      }
      if (!signal) return entry.pending;
      // Cancelling one run leaves the shared discovery request available to other callers.
      let listener: ReturnType<typeof addAbortListener> | undefined;
      try {
        const cancelled = new Promise<never>((_resolve, reject) => {
          listener = addAbortListener(signal, () => reject(signal.reason));
        });
        return await Promise.race([entry.pending, cancelled]);
      } finally {
        listener?.[Symbol.dispose]();
      }
    },
    async read(source: Source, url: string, signal?: AbortSignal) {
      if (source.kind !== "search" && !(isBoard(source) && apiKey)) return undefined;
      const page = await client.read(url, signal).catch(() => {
        signal?.throwIfAborted();
        return undefined;
      });
      return page?.markdown;
    },
  };
}

export async function fetchPostings(source: Source, request: typeof fetch = fetch, signal?: AbortSignal): Promise<BoardPosting[]> {
  if (source.kind === "search" || !validTarget(source)) throw new Error("Invalid board or URL source");
  const token = encodeURIComponent(source.target);
  const endpoints = {
    greenhouse: `https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`,
    lever: `https://api.lever.co/v0/postings/${token}?mode=json`,
    ashby: `https://api.ashbyhq.com/posting-api/job-board/${token}`,
  };
  if (source.kind === "mock" || source.kind === "url") {
    return [{ id: source.id, title: source.name, location: "", url: source.target, applicationUrl: source.target, updatedAt: null }];
  }
  const timeout = AbortSignal.timeout(15_000);
  const response = await request(endpoints[source.kind], {
    redirect: "error", credentials: "omit", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`Board API returned HTTP ${response.status}`);
  const data: unknown = await response.json();
  switch (source.kind) {
    case "greenhouse": return greenhouse.parse(data).jobs.map(job => ({
      id: job.id, title: job.title, location: job.location?.name ?? "", url: job.absolute_url,
      applicationUrl: `https://job-boards.greenhouse.io/embed/job_app?for=${token}&token=${encodeURIComponent(job.id)}`,
      updatedAt: job.updated_at ?? null, description: job.content,
    }));
    case "lever": return lever.parse(data).map(job => ({
      id: job.id, title: job.text, location: job.categories?.location ?? "", url: job.hostedUrl,
      applicationUrl: job.applyUrl, updatedAt: null,
      description: [job.descriptionPlain, ...(job.lists ?? []).flatMap(section => [section.text, section.content]),
        job.additionalPlain].filter(Boolean).join("\n") || undefined,
    }));
    case "ashby": return ashby.parse(data).jobs.filter(job => job.isListed !== false).map(job => {
      const [, postingId] = new URL(job.jobUrl).pathname.split("/").filter(Boolean);
      if (!postingId) throw new Error("Ashby job URL has no posting ID");
      return {
        id: job.id ?? decodeURIComponent(postingId), title: job.title, location: job.location ?? "", url: job.jobUrl,
        applicationUrl: `https://jobs.ashbyhq.com/${token}/${encodeURIComponent(decodeURIComponent(postingId))}/application`,
        updatedAt: job.publishedAt ?? null, description: job.descriptionPlain,
      };
    });
  }
}

export function filteredPostings<T extends Posting>(source: Source, postings: T[]) {
  if (!source.keywords.length || !(isBoard(source) || source.kind === "search")) return postings;
  const keywords = source.keywords.map(keyword => {
    const normalized = keyword.toLowerCase().replace(/[\s-]+/g, " ");
    let pattern: string;
    switch (normalized) {
      case "intern":
      case "internship":
        pattern = "intern(?:s|ships?)?";
        break;
      case "new grad":
      case "new graduate":
        pattern = "(?:(?:new|university|college)[ -]+grad(?:uate)?s?|early[ -]+career)";
        break;
      default:
        pattern = normalized.split(" ").map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[ -]+");
    }
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "iu");
  });
  return postings.map(posting => ({ posting, rank: keywords.findIndex(keyword => keyword.test(posting.title)) }))
    .filter(item => item.rank >= 0).sort((a, b) => a.rank - b.rank).map(item => item.posting);
}
