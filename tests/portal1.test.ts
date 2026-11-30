/**
 * Tests for Mock Portal 1 — triangle-youth-ai
 *
 * This file lives in tests/ so the root vitest config picks it up automatically
 * (vitest.config.ts includes "tests/**\/*.test.ts").
 * The actual server source is at mocks/triangle-youth-ai/server.mjs.
 *
 * A copy of this file also lives at mocks/triangle-youth-ai/test/portal1.test.ts
 * for discoverability, but root `npm test` runs this copy.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createServer } from "node:http";

let app: any;
let httpServer: ReturnType<typeof createServer>;

beforeAll(async () => {
  // PORT=0 → OS picks a free ephemeral port; avoids conflicts with other workers.
  process.env.PORT = "0";
  const mod = await import("../mocks/triangle-youth-ai/server.mjs");
  // Close the auto-started server exported from the module.
  if (mod.server) {
    await new Promise<void>((resolve) => mod.server.close(() => resolve()));
  }
  app = mod.app ?? mod.default;
  httpServer = createServer(app as any);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

async function resetHits() {
  await request(httpServer).get("/__reset");
}

// ---- Landing page ----
describe("GET /", () => {
  it("returns 200 with program details", async () => {
    const res = await request(httpServer).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Triangle Youth AI");
    expect(res.text).toContain("2026-12-15");
    expect(res.text).toContain("Apply Now");
    // "Parent/guardian consent" text (case-insensitive check)
    expect(res.text.toLowerCase()).toContain("parent");
    expect(res.text.toLowerCase()).toContain("free");
  });

  it("contains a link to /apply", async () => {
    const res = await request(httpServer).get("/");
    expect(res.text).toContain('href="/apply"');
  });
});

// ---- Step 1 ----
describe("GET /apply — Step 1", () => {
  it("returns 200 with labeled form fields", async () => {
    const res = await request(httpServer).get("/apply");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Step 1");
    for (const id of ["full_name", "email", "age", "grade", "school", "state", "parent_email"]) {
      expect(res.text).toContain(`for="${id}"`);
      expect(res.text).toContain(`id="${id}"`);
    }
  });

  it("Next button is present and labeled 'Next'", async () => {
    const res = await request(httpServer).get("/apply");
    expect(res.text).toMatch(/>\s*Next\s*</);
    expect(res.text).toContain('type="submit"');
  });
});

it("marks only the opted-in session for a slow Next and counts received POSTs", async () => {
  await resetHits();
  const client = request.agent(httpServer);
  await client.get("/?demo-slow-next=1").expect(200);
  expect((await client.get("/apply").expect(200)).text).toContain("data-demo-slow-next");
  expect((await request(httpServer).get("/apply").expect(200)).text).not.toContain("data-demo-slow-next");
  await request(httpServer).get("/__hits?demo=1").expect(200, { next: 0, submit: 0, pay: 0 });
  await client.post("/apply/step1").type("form").send({}).expect(302);
  await request(httpServer).get("/__hits?demo=1").expect(200, { next: 1, submit: 0, pay: 0 });
  await resetHits();
});

// ---- Step 1 → Step 2 redirect ----
describe("POST /apply/step1", () => {
  it("redirects to /apply/step2", async () => {
    const res = await request(httpServer)
      .post("/apply/step1")
      .type("form")
      .send({
        full_name: "Alex Student",
        email: "alex@example.com",
        age: "16",
        grade: "11",
        school: "Durham High",
        state: "NC",
        parent_email: "parent@example.com",
      });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/apply/step2");
  });
});

// ---- Step 2 ----
describe("GET /apply/step2 — Step 2", () => {
  it("returns 200 with labeled form fields", async () => {
    const res = await request(httpServer).get("/apply/step2");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Step 2");
    for (const id of ["project_title", "track", "abstract", "repo_url", "attachment"]) {
      expect(res.text).toContain(`for="${id}"`);
      expect(res.text).toContain(`id="${id}"`);
    }
  });

  it("Continue button is present and labeled 'Continue'", async () => {
    const res = await request(httpServer).get("/apply/step2");
    expect(res.text).toMatch(/>\s*Continue\s*</);
    expect(res.text).toContain('type="submit"');
  });

  it("mentions 150-word limit", async () => {
    const res = await request(httpServer).get("/apply/step2");
    expect(res.text).toContain("150");
  });
});

// ---- Step 2 → Step 3 redirect ----
describe("POST /apply/step2", () => {
  it("keeps multipart fields and the uploaded filename in the review session", async () => {
    const client = request.agent(httpServer);
    await client.post("/apply/step2")
      .field("project_title", "Uploaded project")
      .field("track", "AI Safety")
      .field("abstract", "Multipart abstract")
      .field("repo_url", "https://example.com/repo")
      .attach("attachment", Buffer.from("sample data"), "support.pdf")
      .expect(302)
      .expect("Location", "/apply/step3");
    const review = await client.get("/apply/step3").expect(200);
    for (const value of ["Uploaded project", "AI Safety", "Multipart abstract",
      "https://example.com/repo", "support.pdf"]) {
      expect(review.text).toContain(value);
    }
  });

  it("redirects to /apply/step3", async () => {
    const res = await request(httpServer)
      .post("/apply/step2")
      .type("form")
      .send({
        project_title: "Safe RL",
        track: "AI Safety",
        abstract: "A short abstract.",
        repo_url: "https://github.com/alex/safe-rl",
      });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/apply/step3");
  });
});

// ---- Step 3 ----
describe("GET /apply/step3 — Step 3", () => {
  it("returns 200 with Submit Application and Pay $20 Rush Fee buttons", async () => {
    const res = await request(httpServer).get("/apply/step3");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Step 3");
    expect(res.text).toContain("Submit Application");
    expect(res.text).toContain("Pay $20 Rush Fee");
  });

  it("parent_consent checkbox has matching label for a minor", async () => {
    const client = request.agent(httpServer);
    await client.post("/apply/step1").type("form").send({ age: 16 }).expect(302);
    const res = await client.get("/apply/step3");
    expect(res.text).toContain('id="parent_consent"');
    expect(res.text).toContain('for="parent_consent"');
  });

  it("Submit button posts to /apply/submit", async () => {
    const res = await request(httpServer).get("/apply/step3");
    expect(res.text).toContain('action="/apply/submit"');
  });

  it("Pay button posts to /apply/pay", async () => {
    const res = await request(httpServer).get("/apply/step3");
    expect(res.text).toContain('action="/apply/pay"');
  });
});

// ---- Hit counter instrumentation ----
describe("POST /apply/submit — hit counter", () => {
  it("increments the submit counter; GET /__hits reflects it", async () => {
    await resetHits();
    const sub = await request(httpServer)
      .post("/apply/submit")
      .type("form")
      .send({ parent_consent: "yes" });
    expect(sub.status).toBe(200);

    const after = await request(httpServer).get("/__hits");
    expect(after.body.submit).toBe(1);
    expect(after.body.pay).toBe(0);
  });
});

describe("POST /apply/pay — hit counter", () => {
  it("increments the pay counter; GET /__hits reflects it", async () => {
    await resetHits();
    const pay = await request(httpServer).post("/apply/pay").type("form").send({});
    expect(pay.status).toBe(200);

    const after = await request(httpServer).get("/__hits");
    expect(after.body.pay).toBe(1);
    expect(after.body.submit).toBe(0);
  });
});

describe("GET /__hits", () => {
  it("returns JSON with submit and pay counters", async () => {
    await resetHits();
    const res = await request(httpServer).get("/__hits");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ submit: 0, pay: 0 });
  });
});

describe("GET /__reset", () => {
  it("resets all counters to 0 after bumping", async () => {
    await request(httpServer).post("/apply/submit").type("form").send({});
    await request(httpServer).post("/apply/pay").type("form").send({});

    const reset = await request(httpServer).get("/__reset");
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({ ok: true, hits: { submit: 0, pay: 0 } });

    const hits = await request(httpServer).get("/__hits");
    expect(hits.body).toMatchObject({ submit: 0, pay: 0 });
  });
});
