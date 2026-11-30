import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { fetchPostings } from "../../src/dashboard/sources.js";

test("Greenhouse accepts a posting with a null location name", async () => {
  const data = readFileSync("fixtures/ats/greenhouse-veracode-null-location.json", "utf8");
  const postings = await fetchPostings({ id: "veracode", name: "Veracode", kind: "greenhouse", target: "veracode", url: "https://www.veracode.com/", enabled: true, keywords: [], builtin: true }, async () => new Response(data));
  expect(postings).toHaveLength(1);
  expect(postings[0].location).toBe("");
});
