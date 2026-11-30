import { resolve } from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { isAllowedUrl } from "../policy/gate.js";
import { jsonStore } from "./stores.js";

const url = z.string().refine(value => isAllowedUrl(value), "Expected an HTTP(S) URL");
const slug = z.string().regex(/^[a-zA-Z0-9_-]+$/);
export const sourceInput = z.object({
  name: z.string().trim().min(1), kind: z.enum(["mock", "greenhouse", "lever", "ashby", "url"]),
  target: z.string().trim().min(1), url, enabled: z.boolean(),
  keywords: z.array(z.string().trim().min(1)),
});
const sourceSchema = sourceInput.extend({ id: slug, builtin: z.boolean() });
export type Source = z.infer<typeof sourceSchema>;
export const sourceUpdate = sourceInput.omit({ kind: true }).partial();
export const isBoard = (source: Source) => source.kind !== "mock" && source.kind !== "url";
export const validTarget = (source: Source) => isBoard(source)
  ? slug.safeParse(source.target).success : isAllowedUrl(source.target);

export function configuredSources(): Source[] {
  return [
    ["triangle-youth-ai", "Triangle College AI Fellowship", "mock", config.portal1Url, config.portal1Url],
    ["trap-portal", "Trap Portal", "mock", config.portal2Url, config.portal2Url],
    ["datadog", "Datadog", "greenhouse", "datadog", "https://careers.datadoghq.com/"],
    ["palantir", "Palantir", "lever", "palantir", "https://jobs.lever.co/palantir"],
    ["zip", "Zip", "ashby", "zip", "https://jobs.ashbyhq.com/zip"],
  ].map(([id, name, kind, target, url]) => ({
    id, name, kind: sourceSchema.shape.kind.parse(kind), target, url, builtin: true,
    enabled: kind === "mock", keywords: kind === "mock" ? [] : ["intern", "new grad", "software"],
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
  location: z.object({ name: z.string() }).nullish(), content: z.string().optional(),
})) });
const lever = z.array(z.object({
  id: identifier, text: z.string(), hostedUrl: url, applyUrl: url,
  categories: z.object({ location: z.string().nullish() }).optional(), descriptionPlain: z.string().optional(),
}));
const ashby = z.object({ jobs: z.array(z.object({
  id: identifier.optional(), title: z.string(), location: z.string().nullish(), jobUrl: url,
  applyUrl: url, publishedAt: z.string().nullish(), descriptionPlain: z.string().optional(), isListed: z.boolean().optional(),
})) });

export interface Posting {
  id: string; title: string; location: string; url: string; updatedAt: string | null;
}
export interface BoardPosting extends Posting {
  applicationUrl: string;
  description?: string;
}

export async function fetchPostings(source: Source, request: typeof fetch = fetch, signal?: AbortSignal): Promise<BoardPosting[]> {
  if (!validTarget(source)) throw new Error("Invalid source target");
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
      applicationUrl: job.applyUrl, updatedAt: null, description: job.descriptionPlain,
    }));
    case "ashby": return ashby.parse(data).jobs.filter(job => job.isListed !== false).map(job => ({
      id: job.id ?? new URL(job.jobUrl).pathname.split("/").filter(Boolean).at(-1)!,
      title: job.title, location: job.location ?? "", url: job.jobUrl, applicationUrl: job.applyUrl,
      updatedAt: job.publishedAt ?? null, description: job.descriptionPlain,
    }));
  }
}

export function filteredPostings(source: Source, postings: BoardPosting[]) {
  if (!source.keywords.length || !isBoard(source)) return postings;
  const keywords = source.keywords.map(keyword => keyword.toLowerCase());
  return postings.map(posting => ({ posting, rank: keywords.findIndex(keyword => posting.title.toLowerCase().includes(keyword)) }))
    .filter(item => item.rank >= 0).sort((a, b) => a.rank - b.rank).map(item => item.posting);
}
