import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Profile } from "../src/types.js";

test("the sandbox profile fixture satisfies the Profile schema", () => {
  const fixture = readFileSync(new URL("../fixtures/profile.json", import.meta.url), "utf8");
  expect(Profile.parse(JSON.parse(fixture)).age).toBe(16);
});
