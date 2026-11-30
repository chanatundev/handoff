import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { z } from "zod";
import { Profile, type Profile as RunnerProfile } from "../types.js";
import { cliOnPath } from "../llm/client.js";
import { efforts, stages, uniformStages, type StageModel } from "../llm/stages.js";

export function backends(env = process.env) {
  return [
    { id: "smoke", available: true, models: [], efforts: [] },
    { id: "codex-cli", available: cliOnPath("codex", env.PATH), reason: "codex was not found on PATH",
      models: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"], efforts },
    { id: "claude-cli", available: cliOnPath("claude", env.PATH), reason: "claude was not found on PATH",
      models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"], efforts },
    { id: "anthropic", available: Boolean(env.ANTHROPIC_API_KEY), reason: "ANTHROPIC_API_KEY is missing",
      models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"], efforts },
  ].map(({ id, available, reason, models, efforts }) => ({
    id: id as StageModel["backend"], available, ...(!available ? { reason } : {}),
    models: models.map(id => ({ id, label: id })), efforts,
  }));
}

export const settingsSchema = z.strictObject({
  stages,
  maxConcurrentRuns: z.number().int().min(1).max(4),
  spendCapUsd: z.number().positive(),
  schedule: z.strictObject({
    enabled: z.boolean(),
    intervalMinutes: z.number().min(5),
    sources: z.array(z.string()),
  }),
});
export type Settings = z.infer<typeof settingsSchema>;
export function defaultSettings(): Settings {
  const backend = backends().find(item => item.available && item.id !== "smoke");
  return {
    stages: uniformStages({
      backend: backend?.id ?? "smoke", model: backend?.models[0]?.id ?? null, effort: backend ? "low" : null,
    }),
    maxConcurrentRuns: 2, spendCapUsd: 0.5,
    schedule: { enabled: false, intervalMinutes: 60, sources: [] },
  };
}

function jsonStore<T>(path: string, schema: z.ZodType<T>, defaults: () => T) {
  function write(value: T) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return value;
  }
  function read() {
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return write(defaults());
    }
    return schema.parse(JSON.parse(content));
  }
  return { read, write };
}

export function settingsStore(dir: string) {
  return jsonStore(resolve(dir, "settings.json"), settingsSchema, defaultSettings);
}

const kinds = z.enum(["cv", "cover_letter", "portfolio", "transcript", "other"]);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const documents = z.strictObject({
  id: z.uuid(), kind: kinds, filename: z.string(), size: z.number().int().nonnegative(),
  mime: z.string(), uploadedAt: z.iso.datetime(),
});
export const profileInput = Profile.omit({ attachment_path: true }).extend({
  links: z.strictObject({ website: z.string(), portfolio: z.string(), github: z.string(), linkedin: z.string() }),
  experiences: z.array(z.strictObject({
    id: z.string(), title: z.string(), org: z.string(), start: month, end: month.nullable(), summary: z.string(),
  })),
});
const storedProfile = profileInput.extend({ documents: z.array(documents) });
export type ProfileDocument = z.infer<typeof documents>;
export type StoredProfile = z.infer<typeof storedProfile>;
const formats = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".png": "image/png",
  ".jpg": "image/jpeg",
} as const;
type Ext = keyof typeof formats;

function isDocx(data: Buffer): boolean {
  if (data.subarray(0, 4).toString("hex") !== "504b0304") return false;
  // Check the ZIP directory for the two required Word package entries without expanding the archive.
  const end = data.lastIndexOf(Buffer.from("504b0506", "hex"));
  if (end < 0 || end + 22 > data.length) return false;
  let offset = data.readUInt32LE(end + 16);
  const required = new Set(["[Content_Types].xml", "word/document.xml"]);
  for (let i = 0; i < data.readUInt16LE(end + 10) && offset + 46 <= end; i++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) return false;
    const length = data.readUInt16LE(offset + 28);
    required.delete(data.toString("utf8", offset + 46, offset + 46 + length));
    offset += 46 + length + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return offset === end && required.size === 0;
}

function matchesBytes(ext: Ext, data: Buffer) {
  switch (ext) {
    case ".pdf": return data.subarray(0, 5).toString() === "%PDF-";
    case ".png": return data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case ".jpg": return data.subarray(0, 3).toString("hex") === "ffd8ff";
    case ".docx": return isDocx(data);
  }
}

export const sampleResume = "fixtures/sample-resume.pdf";

export function profileStore(dir: string) {
  const root = resolve(dir, "documents");
  const store = jsonStore(resolve(dir, "profile.json"), storedProfile, () => {
    const { attachment_path: _, ...fixture } = Profile.parse(JSON.parse(readFileSync("fixtures/profile.json", "utf8")));
    return { ...fixture, links: { website: "", portfolio: "", github: "", linkedin: "" }, experiences: [], documents: [] };
  });

  function documentPath(doc: ProfileDocument) {
    const ext = extname(doc.filename).toLowerCase();
    if (!Object.hasOwn(formats, ext)) throw new Error("Invalid stored document extension");
    return resolve(root, doc.id + ext);
  }
  function locate(doc: ProfileDocument) {
    const path = documentPath(doc);
    try {
      return realpathSync(path) === path ? path : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  return {
    read: store.read,
    replace(profile: z.infer<typeof profileInput>) {
      return store.write({ ...profile, documents: store.read().documents });
    },
    add(file: Express.Multer.File, kind: unknown) {
      const parsed = kinds.safeParse(kind);
      const filename = basename(file.originalname.replaceAll("\\", "/")).replace(/[\x00-\x1f\x7f]/g, "");
      const ext = extname(filename).toLowerCase() as Ext;
      if (!parsed.success || !Object.hasOwn(formats, ext) || !matchesBytes(ext, file.buffer)) return;
      const profile = store.read();
      const doc = {
        id: randomUUID(), kind: parsed.data, filename,
        size: file.size, mime: formats[ext], uploadedAt: new Date().toISOString(),
      };
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (realpathSync(root) !== root) throw new Error("Invalid documents directory");
      const path = documentPath(doc);
      writeFileSync(path, file.buffer, { flag: "wx", mode: 0o600 });
      try {
        store.write({ ...profile, documents: [...profile.documents, doc] });
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
      return doc;
    },
    get(id: string) {
      const doc = store.read().documents.find(doc => doc.id === id);
      const path = doc && locate(doc);
      return path && { doc, path };
    },
    remove(id: string) {
      const profile = store.read();
      const doc = profile.documents.find(doc => doc.id === id);
      if (!doc) return false;
      const path = locate(doc);
      store.write({ ...profile, documents: profile.documents.filter(doc => doc.id !== id) });
      if (path) rmSync(path, { force: true });
      return true;
    },
    forRun() {
      const { documents, links, experiences, ...profile } = store.read();
      const cv = documents.filter(doc => doc.kind === "cv").at(-1);
      const attachment = cv ? locate(cv) : undefined;
      const runnerProfile: RunnerProfile = {
        ...profile, attachment_path: attachment ?? sampleResume,
      };
      return {
        profile: runnerProfile, attachment, draftContext: { links, experiences },
        pii: [
          ...Object.values(links), ...experiences.flatMap(item => [item.id, item.title, item.org, item.start, item.end, item.summary]),
          ...documents.map(doc => doc.filename), attachment,
        ],
      };
    },
  };
}
