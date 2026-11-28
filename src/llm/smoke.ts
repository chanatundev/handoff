import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { TokenUsage } from "../types.js";
import { LlmError } from "./errors.js";

export type SmokePromptKind = "extractOpportunity" | "mapFields" | "generic";

export interface SmokeMatchRule {
  kind: SmokePromptKind;
  /** Substrings that must all appear in the prompt user/system text (case-insensitive). */
  includesAll?: string[];
  /** Substrings where at least one must appear in the prompt user/system text (case-insensitive). */
  includesAny?: string[];
}

export interface SmokeFixture {
  key: string;
  match: SmokeMatchRule;
  usage: TokenUsage;
  response: unknown;
}

const SmokeFixtureSchema = z.object({
  key: z.string().min(1),
  match: z.object({
    kind: z.enum(["extractOpportunity", "mapFields", "generic"]),
    includesAll: z.array(z.string()).optional(),
    includesAny: z.array(z.string()).optional(),
  }),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
  response: z.unknown(),
});

export function defaultSmokeFixturesDir(): string {
  return resolve(process.cwd(), "fixtures", "llm-smoke");
}

export function loadSmokeFixtures(dir = defaultSmokeFixturesDir()): SmokeFixture[] {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch (err) {
    throw new LlmError(`Failed to read smoke fixtures directory: ${dir}`, {
      code: "FIXTURE_NOT_FOUND",
      cause: err,
    });
  }

  return files.map((file) => {
    const raw = readFileSync(join(dir, file), "utf8");
    const parsed = SmokeFixtureSchema.parse(JSON.parse(raw));
    return parsed;
  });
}

export function detectPromptKind(system: string, user: string): SmokePromptKind {
  const combined = `${system}\n${user}`.toLowerCase();
  if (combined.includes("extract opportunity metadata") || combined.includes("extract the opportunity json")) {
    return "extractOpportunity";
  }
  if (combined.includes("map form fields") || combined.includes("trusted student profile")) {
    return "mapFields";
  }
  return "generic";
}

function matchesRule(rule: SmokeMatchRule, kind: SmokePromptKind, haystack: string): boolean {
  if (rule.kind !== kind && rule.kind !== "generic") {
    return false;
  }
  if (rule.includesAll && !rule.includesAll.every((needle) => haystack.includes(needle.toLowerCase()))) {
    return false;
  }
  if (
    rule.includesAny &&
    rule.includesAny.length > 0 &&
    !rule.includesAny.some((needle) => haystack.includes(needle.toLowerCase()))
  ) {
    return false;
  }
  return true;
}

export function resolveSmokeFixture(
  fixtures: SmokeFixture[],
  system: string,
  user: string,
  explicitKind?: SmokePromptKind,
): SmokeFixture {
  const kind = explicitKind ?? detectPromptKind(system, user);
  const haystack = `${system}\n${user}`.toLowerCase();

  const exact = fixtures.find((fixture) => fixture.match.kind === kind && matchesRule(fixture.match, kind, haystack));
  if (exact) {
    return exact;
  }

  const fallback = fixtures.find((fixture) => fixture.match.kind === "generic" && matchesRule(fixture.match, kind, haystack));
  if (fallback) {
    return fallback;
  }

  throw new LlmError(`No smoke fixture matched prompt kind "${kind}"`, {
    code: "FIXTURE_NOT_FOUND",
  });
}
