import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { fetchPostings, filteredPostings } from "../../src/dashboard/sources.js";

test("Greenhouse accepts a posting with a null location name", async () => {
  const data = readFileSync("fixtures/ats/greenhouse-veracode-null-location.json", "utf8");
  const postings = await fetchPostings({ id: "veracode", name: "Veracode", kind: "greenhouse", target: "veracode", url: "https://www.veracode.com/", enabled: true, keywords: [], builtin: true }, async () => new Response(data));
  expect(postings).toHaveLength(1);
  expect(postings[0].location).toBe("");
});

const ashby = { id: "acme", name: "Acme", kind: "ashby" as const, target: "acme", url: "https://jobs.ashbyhq.com/acme", enabled: true, keywords: ["intern", "new grad", "software"], builtin: true };

test("matches keyword alternatives case-insensitively and preserves keyword priority", () => {
  const titles = ["Software Engineer", "UNIVERSITY GRAD", "Internal Auditor", "Engineering Internships",
    "New-Graduate Developer", "Early Career Engineer", "Softwarehouse Associate", "Staff Accountant"];
  const postings = titles.map(title => ({ id: title, title, url: ashby.url, location: "", updatedAt: null }));
  expect(filteredPostings(ashby, postings).map(posting => posting.title)).toEqual([
    titles[3], titles[1], titles[4], titles[5], titles[0],
  ]);
});

test("constructs the canonical Ashby application URL from the job page, without requiring applyUrl", async () => {
  const jobUrl = "https://jobs.ashbyhq.com/acme/posting-id?utm_source=board";
  const jobs = [{ title: "Software Engineer", jobUrl }, { title: "Intern", jobUrl, applyUrl: "https://example.com/stale" }];
  const postings = await fetchPostings(ashby, async () => Response.json({ jobs }));
  expect(postings).toEqual(jobs.map(({ title }) => expect.objectContaining({
    id: "posting-id", title, url: jobUrl, applicationUrl: "https://jobs.ashbyhq.com/acme/posting-id/application",
  })));
});
