import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Profile } from "../src/types.js";

test("the sandbox profile fixture satisfies the Profile schema", () => {
  const fixture = readFileSync(new URL("../fixtures/profile.json", import.meta.url), "utf8");
  expect(Profile.parse(JSON.parse(fixture)).age).toBe(21);
});

test("migrates legacy library records and drops the domain allowlist", () => {
  const legacy = JSON.parse(readFileSync(new URL("fixtures/legacy-profile.json", import.meta.url), "utf8"));
  const profile = Profile.parse(legacy);
  expect(profile).not.toHaveProperty("allowed_domains");
  expect(profile.is_sample).toBe(true);
  expect(profile.answer_library).toHaveLength(8);
  expect(profile.answer_library).toContainEqual(expect.objectContaining({
    id: "github_url", category: "links", opportunity: null, usedCount: 0, source: "user",
  }));
  expect(Profile.parse(profile)).toEqual(profile);
});
