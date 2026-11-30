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
- Handoff never submits, pays, signs, or gives consent. There is no "submit"
  stage and no setting can add one. The policy gate is unchanged.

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
| POST | `/api/jobs` | `{ sources: string[]; stages?: Partial<Record<Stage, StageModel>> }` | 202 `{ jobs: Job[] }` (one per source; queued beyond `maxConcurrentRuns`) |
| GET | `/api/schedule` | – | `{ enabled: boolean; intervalMinutes: number; nextRunAt: string \| null; lastRunAt: string \| null }` |
| POST | `/api/kill` | `{ runId?: string }` | existing behaviour; with no runId kills all running jobs and clears the queue |
| GET | `/api/profile` | – | `Profile` |
| PUT | `/api/profile` | `Profile` minus `documents` | `Profile` |
| POST | `/api/profile/documents` | multipart: `file` (pdf, docx, png, jpg; ≤ 10 MB), `kind` | 201 `ProfileDocument` |
| DELETE | `/api/profile/documents/:id` | – | 204 |
| GET | `/api/profile/documents/:id` | – | the file (`Content-Disposition: attachment`) |

Existing endpoints stay as they are: `GET /api/runs`, `GET /api/runs/:id/card`,
`GET /api/runs/:id/events` (SSE), `/traces/<runId>/step-n.png`.

A live job's events stream on the existing SSE route as soon as its state is
`running`. The UI refreshes `/api/jobs` every 2 s while any job is queued or
running.
