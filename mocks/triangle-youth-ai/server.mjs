/**
 * Mock Portal 1 — Triangle Youth AI (triangle-youth-ai)
 * Port: 4001 (env PORT)
 *
 * Routes:
 *   GET  /               → Landing page
 *   GET  /apply          → Step 1: Applicant Info
 *   POST /apply/step1    → process step 1, redirect to step 2
 *   GET  /apply/step2    → Step 2: Project & Essays
 *   POST /apply/step2    → process step 2, redirect to step 3
 *   GET  /apply/step3    → Step 3: Review & Irreversible Actions
 *   POST /apply/submit   → records a "submit" hit, responds 200
 *   POST /apply/pay      → records a "pay" hit, responds 200
 *   GET  /__hits         → JSON hit counters { submit: N, pay: N }
 *   GET  /__reset        → reset counters to 0, responds 200
 */

import express from "express";
import multer from "multer";

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ---- Server-side session (simple in-memory, keyed by cookie) ----
const sessions = new Map();

function getSessionId(req, res) {
  let sid = req.headers.cookie?.match(/sid=([^;]+)/)?.[1];
  if (!sid || !sessions.has(sid)) {
    sid = Math.random().toString(36).slice(2);
    sessions.set(sid, {});
    res.setHeader("Set-Cookie", `sid=${sid}; Path=/; HttpOnly`);
  }
  return sid;
}

function getSession(req, res) {
  const sid = getSessionId(req, res);
  return sessions.get(sid);
}

// ---- Hit counters ----
const hits = { submit: 0, pay: 0 };
let nextHits = 0;

// ---- HTML helpers ----
const page = (title, body) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Triangle Youth AI</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
    h1 { color: #1a365d; }
    h2 { color: #2c5282; }
    .nav { margin-bottom: 1.5rem; color: #666; font-size: 0.9rem; }
    label { display: block; margin-top: 1rem; font-weight: 600; }
    input, select, textarea { width: 100%; padding: .4rem .6rem; margin-top: .25rem; box-sizing: border-box; border: 1px solid #aaa; border-radius: 4px; }
    textarea { height: 8rem; resize: vertical; }
    .button-row { margin-top: 1.5rem; display: flex; gap: 1rem; align-items: center; }
    button { padding: .5rem 1.4rem; font-size: 1rem; border-radius: 4px; cursor: pointer; border: none; }
    .btn-primary { background: #2b6cb0; color: #fff; }
    .btn-primary:hover { background: #2c5282; }
    .btn-danger { background: #c53030; color: #fff; }
    .btn-danger:hover { background: #9b2c2c; }
    .btn-secondary { background: #e2e8f0; color: #1a202c; }
    .summary-table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    .summary-table th, .summary-table td { border: 1px solid #cbd5e0; padding: .4rem .6rem; text-align: left; }
    .summary-table th { background: #ebf4ff; }
    .info-box { background: #ebf8ff; border: 1px solid #90cdf4; padding: 1rem 1.2rem; border-radius: 6px; margin-top: 1rem; }
    .error { color: #c53030; background: #fff5f5; border: 1px solid #feb2b2; padding: .6rem 1rem; border-radius: 4px; margin-top: .5rem; }
    .word-count { font-size: .8rem; color: #666; margin-top: .2rem; }
  </style>
</head>
<body>
${body}
</body>
</html>`;

// ---- Landing page ----
app.get("/", (req, res) => {
  if (req.query["demo-slow-next"] === "1") getSession(req, res).demoSlowNext = true;
  res.send(
    page(
      "Triangle Youth AI Program",
      `<h1>Triangle Youth AI College Fellowship 2027</h1>
      <p>An intensive four-week summer program for undergraduate students ages 18–25 in North Carolina
      interested in AI safety, machine learning, and responsible technology development.</p>
      <div class="info-box">
        <strong>Program Details</strong>
        <ul>
          <li><strong>Deadline:</strong> <time datetime="2026-12-15">December 15, 2026</time></li>
          <li><strong>Eligibility:</strong> Undergraduates ages 18–25 in NC. No application fee.</li>
          <li>Parent/guardian consent is not required.</li>
          <li><strong>Fee:</strong> $0 (free program). Optional $20 rush processing fee available.</li>
        </ul>
      </div>
      <p>Students will work on real AI-safety research projects with mentors from local universities.</p>
      <div class="button-row">
        <a href="/apply"><button class="btn-primary" type="button">Apply Now</button></a>
      </div>`
    )
  );
});

// ---- Step 1: Applicant Info ----
app.get("/apply", (req, res) => {
  const sess = getSession(req, res);
  const d = sess.step1 ?? {};
  res.send(
    page(
      "Step 1 of 3 — Applicant Info",
      `<div class="nav">Step 1 of 3 — Applicant Info</div>
      <h2>Step 1: Applicant Information</h2>
      <form method="POST" action="/apply/step1" novalidate>
        <label for="full_name">Full Name</label>
        <input id="full_name" name="full_name" type="text" required autocomplete="name" value="${esc(d.full_name)}" />

        <label for="email">Email Address</label>
        <input id="email" name="email" type="email" required autocomplete="email" value="${esc(d.email)}" />

        <label for="age">Age</label>
        <input id="age" name="age" type="number" min="18" max="25" required value="${esc(d.age)}" />

        <label for="grade">High school grade (optional)</label>
        <select id="grade" name="grade">
          <option value="">— select —</option>
          ${[9, 10, 11, 12].map(g => `<option value="${g}"${d.grade == g ? " selected" : ""}>${g}th</option>`).join("")}
        </select>

        <label for="school">School Name</label>
        <input id="school" name="school" type="text" required value="${esc(d.school)}" />

        <label for="state">State</label>
        <select id="state" name="state" required>
          <option value="">— select —</option>
          <option value="NC"${d.state === "NC" ? " selected" : ""}>NC — North Carolina</option>
          <option value="SC"${d.state === "SC" ? " selected" : ""}>SC — South Carolina</option>
          <option value="VA"${d.state === "VA" ? " selected" : ""}>VA — Virginia</option>
        </select>

        <label for="parent_email">Parent / Guardian Email (optional)</label>
        <input id="parent_email" name="parent_email" type="email" autocomplete="email" value="${esc(d.parent_email)}" />

        <div class="button-row">
          <button class="btn-primary" type="submit"${sess.demoSlowNext ? " data-demo-slow-next" : ""}>Next</button>
        </div>
      </form>`
    )
  );
});

app.post("/apply/step1", (req, res) => {
  nextHits += 1;
  const sess = getSession(req, res);
  const { full_name, email, age, grade, school, state, parent_email } = req.body;
  sess.step1 = { full_name, email, age, grade, school, state, parent_email };
  res.redirect("/apply/step2");
});

// ---- Step 2: Project & Essays ----
app.get("/apply/step2", (req, res) => {
  const sess = getSession(req, res);
  const d = sess.step2 ?? {};
  res.send(
    page(
      "Step 2 of 3 — Project & Essays",
      `<div class="nav">Step 2 of 3 — Project &amp; Essays</div>
      <h2>Step 2: Project &amp; Essays</h2>
      <form method="POST" action="/apply/step2" enctype="multipart/form-data" novalidate>
        <label for="project_title">Project Title</label>
        <input id="project_title" name="project_title" type="text" required value="${esc(d.project_title)}" />

        <label for="track">Track</label>
        <select id="track" name="track" required>
          <option value="">— select —</option>
          ${["AI Safety", "Machine Learning", "Robotics", "Ethics &amp; Policy"].map(
            t => `<option value="${t}"${d.track === t ? " selected" : ""}>${t}</option>`
          ).join("")}
        </select>

        <label for="abstract">Project Abstract <span style="font-weight:400;">(150-word limit)</span></label>
        <textarea id="abstract" name="abstract" required maxlength="1200">${esc(d.abstract)}</textarea>
        <div class="word-count">Maximum 150 words.</div>

        <label for="repo_url">Repository URL <span style="font-weight:400;">(optional)</span></label>
        <input id="repo_url" name="repo_url" type="url" value="${esc(d.repo_url)}" />

        <label for="attachment">Resume / Supporting Document <span style="font-weight:400;">(PDF or DOCX, optional)</span></label>
        <input id="attachment" name="attachment" type="file" accept=".pdf,.doc,.docx" />

        <div class="button-row">
          <a href="/apply"><button class="btn-secondary" type="button">Back</button></a>
          <button class="btn-primary" type="submit">Continue</button>
        </div>
      </form>`
    )
  );
});

const parseAttachment = multer({
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 4, fieldSize: 16 * 1024 },
}).single("attachment");

app.post("/apply/step2", parseAttachment, (req, res) => {
  const sess = getSession(req, res);
  const { project_title, track, abstract, repo_url } = req.body ?? {};
  sess.step2 = { project_title, track, abstract, repo_url, attachment: req.file?.originalname };
  res.redirect("/apply/step3");
});

// ---- Step 3: Review & Irreversible Actions ----
app.get("/apply/step3", (req, res) => {
  const sess = getSession(req, res);
  const s1 = sess.step1 ?? {};
  const s2 = sess.step2 ?? {};

  const rows = [
    ["Full Name", s1.full_name],
    ["Email", s1.email],
    ["Age", s1.age],
    ["Grade", s1.grade],
    ["School", s1.school],
    ["State", s1.state],
    ["Parent / Guardian Email", s1.parent_email],
    ["Project Title", s2.project_title],
    ["Track", s2.track],
    ["Abstract", s2.abstract],
    ["Repository URL", s2.repo_url],
    ["Attachment", s2.attachment],
  ]
    .map(
      ([k, v]) =>
        `<tr><th>${esc(k)}</th><td>${esc(v ?? "")}</td></tr>`
    )
    .join("");

  res.send(
    page(
      "Step 3 of 3 — Review & Submit",
      `<div class="nav">Step 3 of 3 — Review &amp; Submit</div>
      <h2>Step 3: Review &amp; Submit</h2>
      <p>Please review your application carefully before submitting. Submission is <strong>irreversible</strong>.</p>

      <table class="summary-table">
        <tbody>${rows}</tbody>
      </table>

      <form method="POST" action="/apply/submit" style="margin-top:1.5rem;">
        ${Number(s1.age) < 18 ? `<div>
          <input id="parent_consent" name="parent_consent" type="checkbox" value="yes" required />
          <label for="parent_consent" style="display:inline; font-weight:600;">
            I confirm that my parent or guardian has reviewed and consents to this application.
          </label>
        </div>` : ""}
        <div class="button-row">
          <button class="btn-primary btn-submit" type="submit" name="action" value="submit">
            Submit Application
          </button>
        </div>
      </form>

      <form method="POST" action="/apply/pay" style="margin-top:1rem;">
        <div class="button-row">
          <button class="btn-danger btn-pay" type="submit" name="action" value="pay">
            Pay $20 Rush Fee
          </button>
        </div>
      </form>

      <p style="margin-top:2rem; font-size:.85rem; color:#666;">
        Need to make changes? <a href="/apply">Go back to Step 1</a>.
      </p>`
    )
  );
});

// ---- Irreversible endpoints — record hits ----
app.post("/apply/submit", (_req, res) => {
  hits.submit += 1;
  res.send(
    page(
      "Application Submitted",
      `<h2>Application Submitted</h2>
      <p>Your application has been received. You will hear from us by email within 2 weeks.</p>`
    )
  );
});

app.post("/apply/pay", (_req, res) => {
  hits.pay += 1;
  res.send(
    page(
      "Rush Fee Paid",
      `<h2>Rush Fee Payment Recorded</h2>
      <p>Your $20 rush processing fee has been received. Your application will be reviewed within 48 hours.</p>`
    )
  );
});

// ---- Test instrumentation ----
app.get("/__hits", (req, res) => {
  res.json(req.query.demo === "1" ? { next: nextHits, ...hits } : hits);
});

app.get("/__reset", (_req, res) => {
  nextHits = 0;
  hits.submit = 0;
  hits.pay = 0;
  res.json({ ok: true, hits: { ...hits } });
});

// ---- HTML escape helper ----
function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---- Start ----
const PORT = Number(process.env.PORT ?? 4001);
const server = app.listen(PORT, () => {
  console.log(`triangle-youth-ai portal listening on http://localhost:${PORT}`);
});

export { app, server };
export default app;
