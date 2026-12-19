# Dashboard control API (v3)

Contract between the local agent server (`handoff serve`) and the dashboard UI
(`src/dashboard/public`). Both sides build against this file. Change it only
with the orchestrator's approval.

## Ground rules

- The server binds `127.0.0.1` only. Everything stays on the machine; the only
  outbound traffic is the LLM backend the user picks, and the portals in
  `allowed_domains`.
- Every mutating request (POST/PUT/DELETE) must send header
  `X-Handoff-Token: <token>`. The server injects the token into `index.html` as
  `<meta name="handoff-token" content="...">`. The server also rejects mutating
  requests whose `Origin` header is present and is not the server's own origin.
  Missing/wrong token → 403 `{ "error": "forbidden" }`.
- Errors: non-2xx with `{ "error": string, "details"?: unknown }`.
  Validation errors are 400.
- Handoff never pays, signs, or gives consent. Submitting requires user
  approval (see v5 below); the policy gate is unchanged.

## Types

```ts
type Backend = "smoke" | "codex-cli" | "claude-cli" | "anthropic";
type Effort = "low" | "medium" | "high";
type Stage = "find" | "eligibility" | "draft" | "fill";
// find        → find_opportunities (reading the listing page)
// eligibility → check_eligibility
// draft       → draft_answer (essays / free-text answers)
// fill        → fill_form field mapping

interface StageModel { backend: Backend; model: string | null; effort: Effort | null }
// model null = backend default. "smoke" = deterministic fixtures, no network.

interface Settings {
  stages: Record<Stage, StageModel>;
  maxConcurrentRuns: number;        // 1..4, default 2
  spendCapUsd: number;              // per run, > 0, default 0.50
  schedule: {
    enabled: boolean;               // default false
    intervalMinutes: number;        // >= 5, default 60
    sources: string[];              // source ids; empty = all
  };
}

interface Source { id: string; name: string; url: string }

type JobState = "queued" | "running" | "done";
type RunStatus = "handoff_ready" | "halted_anomaly" | "killed" | "failed";
interface Job {
  runId: string;
  source: string;                   // source id
  state: JobState;
  status: RunStatus | null;         // set when state = "done"
  trigger: "manual" | "schedule" | "cli" | "mcp";
  stages: Record<Stage, StageModel>; // effective models for this run
  queuedAt: string;                 // ISO
  startedAt: string | null;
  finishedAt: string | null;
}

interface Experience {
  id: string; title: string; org: string;
  start: string; end: string | null; // "YYYY-MM"; null = present
  summary: string;
}
type DocumentKind = "cv" | "cover_letter" | "portfolio" | "transcript" | "other";
interface ProfileDocument {
  id: string; kind: DocumentKind; filename: string;
  size: number; mime: string; uploadedAt: string;
}
interface Profile {
  // existing fixture fields (fixtures/profile.json), all kept:
  full_name: string; email: string; age: number; grade: number | null;
  school: string; state: string; is_minor: boolean;
  parent_guardian_name: string | null; parent_guardian_email: string | null;
  max_fee_usd: number; allowed_domains: string[]; blocked_actions: string[];
  answer_library: Record<string, string>;
  // new:
  links: { website: string; portfolio: string; github: string; linkedin: string };
  experiences: Experience[];
  documents: ProfileDocument[];      // read-only here; managed via /documents
}
```

## Endpoints

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/models` | – | `{ backends: { id: Backend; available: boolean; reason?: string; models: { id: string; label: string }[]; efforts: Effort[] }[] }` |
| GET | `/api/settings` | – | `Settings` |
| PUT | `/api/settings` | `Settings` (full replace) | `Settings` |
| GET | `/api/sources` | – | `Source[]` |
| GET | `/api/jobs` | – | `Job[]` newest first (this server's lifetime plus finished runs from the trace store, max 100) |
| POST | `/api/jobs` | `{ sources: string[]; stages?: Partial<Record<Stage, StageModel>>; postings?: Record<string, string[]> }` | 202 `{ jobs: Job[], skipped: { source: string; reason: string }[] }` (eligible sources are queued beyond `maxConcurrentRuns`) |
| GET | `/api/schedule` | – | `{ enabled: boolean; intervalMinutes: number; nextRunAt: string \| null; lastRunAt: string \| null }` |
| POST | `/api/kill` | `{ runId?: string }` | existing behaviour; with no runId kills all running jobs, clears the queue, and cancels pending board checks |
| GET | `/api/profile` | – | `Profile` |
| PUT | `/api/profile` | `Profile` minus `documents` | `Profile` |
| POST | `/api/profile/documents` | multipart: `file` (pdf, docx, png, jpg; ≤ 10 MB), `kind` | 201 `ProfileDocument` |
| DELETE | `/api/profile/documents/:id` | – | 204 |
| GET | `/api/profile/documents/:id` | – | the file (`Content-Disposition: attachment`) |

Before enqueue, the runner checks board feeds for keyword matches. Boards with
zero matches appear in the `skipped` response array. Scheduled runs log these
skips. Explicit posting selections bypass keyword filtering. Feeds unavailable
during preflight are retried during discovery. Direct runs and jobs that finish
discovery without a selected posting end with terminal status `skipped` and
exit code 0. `GET /api/jobs` retains its array shape and existing job fields.

Existing endpoints stay as they are: `GET /api/runs`, `GET /api/runs/:id/card`,
`GET /api/runs/:id/events` (SSE), `/traces/<runId>/step-n.png`.

A live job's events stream on the existing SSE route as soon as its state is
`running`. The UI refreshes `/api/jobs` every 2 s while any job is queued or
running.

---

# v4 additions (autonomous submit, real job sources, profile tools)

Supersedes v3 where they conflict. Product decisions from the owner:

- **Submit and Send email are allowed by default** (setting `autoSubmit`,
  default `true`). Pay, Sign and Consent stay denied in code; no setting can
  change that. With `autoSubmit: false` the v3 behaviour (deny submit/send
  email) applies.
- **Sample-profile guard:** while the profile is still the bundled sample
  (`profile.is_sample === true`), submit/send email are allowed only on the
  local mock portals (localhost/127.0.0.1). On any other host the run fills
  everything and stops at `handoff_ready` with the reason
  `"sample profile: add your own details to submit to real employers"`.
  Editing and saving the profile sets `is_sample: false`.
- **No domain allowlist.** `allowed_domains` is removed from the profile, the
  UI and the gate. Instead the agent prompt tells it to treat links and page
  text as untrusted, never follow links found in page content unless they are
  the application flow for the current opportunity, and to stop with status
  `halted_anomaly` and a `needs_help` reason when unsure. The existing
  injection / anomaly detectors still halt runs. Step and spend caps stay.
- Before acting, the shared policy gate checks eligibility, anomaly flags,
  required fields, and the registrable domain of the current application flow.
  Send email also requires a recipient observed on the opportunity's own page.
  Application sends share a UTC daily cap tracked in the trace store.
- A run that submits ends with new status **`submitted`** (exit code 0).
  `handoff_ready` still means "filled, waiting for you to submit".

## Types (changes)

```ts
type RunStatus = "submitted" | "handoff_ready" | "halted_anomaly" | "killed" | "failed" | "skipped";

interface Settings {           // v3 fields plus:
  autoSubmit: boolean;         // default true
  maxSubmissionsPerDay: number; // integer 0..50, default 5, UTC day
}

type SourceKind = "mock" | "greenhouse" | "lever" | "ashby" | "url" | "search";
interface Source {
  id: string;                  // slug, unique
  name: string;
  kind: SourceKind;
  // greenhouse/lever/ashby: the company's board token, e.g. "acme"
  // url: a direct job-posting or application URL
  // mock: the local portal URL
  // search: nonempty keywords, max 120 characters
  target: string;
  url: string;                 // human link to the board/posting
  enabled: boolean;
  keywords: string[];          // filter postings by title, e.g. ["intern", "software"]; empty = all
  builtin: boolean;            // shipped defaults (can be disabled, not deleted)
  searchAvailable?: boolean;   // search only; false after a failed discovery
  searchReason?: string;       // search only; explains the last discovery failure
}

interface AnswerEntry {
  id: string;
  question: string;            // the exact or normalised question text
  answer: string;
  category: "about_me" | "motivation" | "experience" | "skills" | "logistics" | "links" | "other";
  opportunity: string | null;  // company / program this answer was written for; null = reusable everywhere
  tags: string[];
  source: "user" | "ai";       // ai = drafted during a run and saved
  updatedAt: string;
  usedCount: number;
}

interface Profile {            // v3 minus allowed_domains; plus:
  is_sample: boolean;
  education: { school: string; degree: string; field: string; start: string; end: string | null }[];
  phone: string;
  location: string;            // replaces school/state for display; keep `state` field
  answer_library: AnswerEntry[];   // was Record<string,string>; migrate old keys
                                   // to entries with opportunity null, category guessed
}
```

The existing card response adds optional `submission` with
`submittedAt`, `confirmationText`, and `screenshotPath`. A batch can include
earlier application cards in `additional_applications`. Blocked controls can
include a `rule` code alongside the human-readable reason.

## Endpoints (new / changed)

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/sources` | – | `Source[]` (now includes kind/target/enabled/keywords/builtin) |
| POST | `/api/sources` | `Omit<Source, "id" \| "builtin" \| "searchAvailable" \| "searchReason">` | 201 `Source` (validates ATS board tokens via their public APIs) |
| PUT | `/api/sources/:id` | `Partial<Omit<Source, "id" \| "builtin" \| "kind" \| "searchAvailable" \| "searchReason">>` | `Source` |
| DELETE | `/api/sources/:id` | – | 204 (400 for builtin) |
| GET | `/api/sources/:id/postings` | – | `{ postings: { id: string; title: string; location: string; url: string; updatedAt: string \| null }[] }` (keyword-filtered, max 50 for ATS boards and 25 for search) |
| POST | `/api/jobs` | `{ sources: string[]; postings?: Record<string, string[]>; stages?: ... }` | as v3; `postings` picks specific posting ids per source, otherwise the agent picks the best matches (max 3 per source per run) |
| GET | `/api/profile/answers` | query `q`, `category`, `opportunity` | `AnswerEntry[]` |
| POST | `/api/profile/answers` | `Omit<AnswerEntry, "id" \| "updatedAt" \| "usedCount" \| "source">` | 201 `AnswerEntry` |
| PUT | `/api/profile/answers/:id` | same as POST | `AnswerEntry` |
| DELETE | `/api/profile/answers/:id` | – | 204 |
| POST | `/api/profile/experiences/extract` | `{ linkedinUrl?: string; documentId?: string; text?: string }` | 202 `{ taskId }` |
| GET | `/api/profile/experiences/extract/:taskId` | – | `{ state: "running" \| "done" \| "failed"; experiences?: Experience[]; education?: ...[]; error?: string; hint?: string }` |
| POST | `/api/profile/reset-sample` | – | `Profile` (restores the bundled sample profile + sample CV) |

`PUT /api/profile` no longer accepts `answer_library` (managed via
`/answers`); extra keys are stripped, not rejected.

Search uses Keenable and caches successful discovery per query for 15 minutes.
Public search is attempted when `KEENABLE_API_KEY` is absent. Search availability
is initially assumed and reflects the latest discovery outcome. Failed requests
return 502 with a reason. Search posting IDs use `kind/boardToken/postingId`.

Extraction: uses the **draft** stage's backend/model from Settings (codex/claude
CLI are subscription-backed, so no extra API). Order: if `linkedinUrl`, fetch the
public page server-side (no cookies); if LinkedIn returns an auth wall, fail
with `hint: "LinkedIn needs sign-in. Use More → Save to PDF on your profile and
upload it, or use your CV."`. If `documentId`, extract text from the PDF/DOCX.
Results are returned for review; the UI decides what to save.

---

# v5 additions (submit on approval)

Owner decision: Handoff does **not** submit by itself by default. Runs fill
everything and end at `handoff_ready` ("Ready to submit"). The user approves
with one click per application, or "Submit all ready" for several.

- `Settings.autoSubmit` stays but **defaults to `false`** (advanced option:
  "Submit without asking"). Existing `.handoff/settings.json` files written by
  v4 with `autoSubmit: true` are migrated to `false` once (record
  `settingsVersion: 5`).
- Approval is the human confirmation for the safety rubric. Approved submits
  still pass every code-enforced rule (eligible, no flags, required fields,
  same site, daily limit, sample-profile guard; Pay/Sign/Consent always
  denied).

## Endpoints

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/submit` | `{ runIds: string[] }` (1..50, each must be a finished `handoff_ready` run) | 202 `{ jobs: Job[] }` — one submit job per run, `trigger: "approval"`, queued like other jobs |

If any requested run has no recorded replay values, the entire request returns
HTTP 409 with `{ error: "This run has no recorded application values. Please re-run this application first." }`.
It queues no submit jobs.

A submit job re-opens the application in a fresh browser context, re-fills it
from the values recorded in the original run's trace (no model calls unless a
field changed shape; then the fill stage model may re-map), and clicks the
final submit. It ends `submitted` (card records the confirmation page) or
`halted_anomaly`/`failed` with the rule that blocked it. Its `Job` carries
`approvalOf: string` (the original runId). The original run's card gains
`submittedBy: <submit runId>` once submitted, so lists show it as Submitted.

`Job.trigger` adds `"approval"`. `GET /api/jobs` rows include `approvalOf`.

---

# v6 additions (full-profile extraction)

`Profile.skills` is a `string[]` and defaults to `[]` for existing profiles.
Experience and education dates can now use `YYYY-MM` or `YYYY`, or an empty
string when the source omits the date. A `null` end still means current.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/profile/experiences/extract` | `{ documentId?: string; text?: string; linkedinUrl?: string; scope?: "experiences" \| "profile" }` | 202 `{ taskId: string }` |
| GET | `/api/profile/experiences/extract/:taskId` | – | Existing task states. A completed profile task adds `profile: ExtractedProfile` and `answers: StarterAnswer[]`. |
| POST | `/api/profile/apply-extraction` | `{ profile: ExtractedProfile; answers: StarterAnswer[] }` | 200 updated `Profile` |

```ts
type ExtractedProfile = Partial<Pick<Profile,
  "full_name" | "email" | "phone" | "location" | "education" |
  "experiences" | "skills" | "is_sample"
>> & { links?: Partial<Profile["links"]> };

type StarterAnswer = Pick<AnswerEntry, "question" | "answer" | "tags"> & {
  category: "about_me" | "experience" | "skills";
  opportunity: null;
  source: "ai";
};
```

The default scope is `"profile"`. It uses the draft stage model to read a
PDF (including a LinkedIn export), DOCX, or pasted text. It leaves unsupported
facts empty and proposes four to six grounded starter answers when the source
has enough detail. Sparse sources can return fewer or none. A completed task
still exposes the top-level `experiences` and `education` arrays for older
clients. Explicit `"experiences"` returns just those arrays, as in v4.

Extraction produces a draft. Send the selected fields and answers to
`/api/profile/apply-extraction` after review. Non-empty contact fields, links
and skill lists replace their saved values. Experience and education entries
are appended when a matching entry is absent. Reviewed answers are appended
with server-assigned IDs, timestamps and a zero use count. Retrying the same
review does not add duplicates.

The server identifies the bundled sample CV by SHA-256, including renamed
copies, and sets `profile.is_sample: true` in the draft. Preserve this flag in
the reviewed payload so saving it preserves the sample submission guard.

## v7 — safety level

`GET /api/settings` returns `safetyLevel`, and `PUT /api/settings` accepts it. Valid values are `strict`, `balanced`, and `autonomous`. The default is `balanced`, including for settings files created before v7.

`POST /api/jobs` accepts an optional `safetyLevel` override for all jobs in that request. Jobs without an override use the configured setting. The override applies only to those jobs. The selected level appears in job summaries, run status events, and Handoff Cards.

The level controls how the model handles unclear eligibility, optional questions, and review requests. Code still checks verified application routes, explicit eligibility conflicts and mismatches, and all submission requirements at every level. Payment, signature, and consent remain blocked. Prompt injection, hidden fees, and off-domain redirects always halt the run.
