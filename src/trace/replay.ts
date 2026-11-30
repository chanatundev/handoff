import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BrowserField, Opportunity, TraceEvent } from "../types.js";

export interface ReplayField {
  url: string;
  field: Pick<BrowserField, "selector" | "type" | "label" | "groupLabel" | "name" | "id">;
  value: string;
  uploadDigest?: string;
}

export interface ApprovalReplay {
  opportunity: Opportunity;
  application: boolean;
  isSample: boolean;
  requests: string[];
  forms: [string, { page: string; fields: string[] }][];
  fields: ReplayField[];
}

export function attachmentDigest(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function submittedBy(events: TraceEvent[]) {
  const event = events.find(item => item.type === "STEP" && item.tool === "approval_submitted");
  const data = event?.observation;
  if (data && typeof data === "object" && "submittedBy" in data && typeof data.submittedBy === "string") {
    return data.submittedBy;
  }
}
