import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { z } from "zod";
import { defaultSafetyLevel, safetyLevelSchema, AnswerInput, Experience, Profile, type AnswerEntry, type Profile as RunnerProfile } from "../types.js";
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
  safetyLevel: safetyLevelSchema.default(defaultSafetyLevel),
  autoSubmit: z.boolean().default(false),
  maxSubmissionsPerDay: z.number().int().min(0).max(50).default(5),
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
    safetyLevel: defaultSafetyLevel, autoSubmit: false, maxSubmissionsPerDay: 5, maxConcurrentRuns: 2, spendCapUsd: 0.5,
    schedule: { enabled: false, intervalMinutes: 60, sources: [] },
  };
}

export function jsonStore<T>(path: string, schema: z.ZodType<T, unknown>, defaults: () => T) {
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
  const version = 5;
  const diskSchema = settingsSchema.extend({ settingsVersion: z.number().int().optional() });
  const store = jsonStore(resolve(dir, "settings.json"), diskSchema, () => ({ ...defaultSettings(), settingsVersion: version }));
  function write(settings: Settings) {
    store.write({ ...settings, settingsVersion: version });
    return settings;
  }
  return {
    write,
    read() {
      const { settingsVersion, ...settings } = store.read();
      if (settingsVersion === undefined || settingsVersion < version) {
        return write({ ...settings, autoSubmit: false });
      }
      return settings;
    },
  };
}

const kinds = z.enum(["cv", "cover_letter", "portfolio", "transcript", "other"]);
const documents = z.strictObject({
  id: z.uuid(), kind: kinds, filename: z.string(), size: z.number().int().nonnegative(),
  mime: z.string(), uploadedAt: z.iso.datetime(),
});
const links = z.object({ website: z.string(), portfolio: z.string(), github: z.string(), linkedin: z.string() });
const profileFields = Profile.extend({ links, experiences: z.array(Experience) });
export const profileInput = profileFields.omit({ attachment_path: true, is_sample: true, answer_library: true });
export const starterAnswer = AnswerInput.pick({ question: true, answer: true, tags: true }).extend({
  category: z.enum(["about_me", "experience", "skills"]),
});
export const extractionReview = z.object({
  profile: z.object({
    full_name: z.string().trim(),
    email: z.string().trim().pipe(z.union([z.email(), z.literal("")])),
    phone: z.string().trim(),
    location: z.string().trim(),
    links: links.partial(),
    experiences: z.array(Experience.omit({ id: true }).extend({ id: z.string().optional() })),
    education: Profile.shape.education.unwrap(),
    skills: z.array(z.string().trim().min(1)),
    is_sample: z.boolean(),
  }).partial(),
  answers: z.array(starterAnswer.extend({ opportunity: z.null(), source: z.literal("ai") })).max(6),
});
const storedProfile = profileFields.omit({ attachment_path: true }).extend({ documents: z.array(documents) });
export const answerInput = AnswerInput;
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
  const sampleId = "00000000-0000-4000-8000-000000000001";
  function sample() {
    const doc: ProfileDocument = {
      id: sampleId, kind: "cv", filename: "sample-resume.pdf", size: readFileSync(sampleResume).length,
      mime: formats[".pdf"], uploadedAt: new Date().toISOString(),
    };
    return storedProfile.parse({ ...JSON.parse(readFileSync("fixtures/profile.json", "utf8")), documents: [doc] });
  }
  const store = jsonStore(resolve(dir, "profile.json"), storedProfile, sample);

  function documentPath(doc: ProfileDocument) {
    const ext = extname(doc.filename).toLowerCase();
    if (!Object.hasOwn(formats, ext)) throw new Error("Invalid stored document extension");
    return resolve(root, doc.id + ext);
  }
  function locate(doc: ProfileDocument) {
    if (doc.id === sampleId) return resolve(sampleResume);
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
      const current = store.read();
      return store.write({ ...current, ...profile, is_sample: false });
    },
    applyExtraction({ profile, answers }: z.infer<typeof extractionReview>) {
      const current = store.read();
      const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
      const key = (...parts: string[]) => JSON.stringify(parts.map(normalize));
      const { links, experiences = [], education = [], skills, is_sample, ...contact } = profile;
      const merged = { ...current };
      for (const field of Object.keys(contact) as (keyof typeof contact)[]) {
        const value = contact[field];
        if (value) merged[field] = value;
      }
      for (const field of Object.keys(links ?? {}) as (keyof typeof current.links)[]) {
        const value = links?.[field]?.trim();
        if (value) merged.links[field] = value;
      }
      if (skills?.length) merged.skills = [...new Map(skills.map(skill => [normalize(skill), skill])).values()];
      const dateMatches = (a: string, b: string) => !a || !b || a.startsWith(b) || b.startsWith(a);
      for (const item of experiences) {
        const duplicate = merged.experiences.some(existing => key(existing.title, existing.org) === key(item.title, item.org) &&
          dateMatches(existing.start, item.start));
        if (!duplicate && (item.title.trim() || item.org.trim())) merged.experiences.push({ ...item, id: randomUUID() });
      }
      for (const item of education) {
        const duplicate = merged.education.some(existing => key(existing.school, existing.degree, existing.field) ===
          key(item.school, item.degree, item.field) && dateMatches(existing.start, item.start));
        if (!duplicate && item.school.trim()) merged.education.push(item);
      }
      for (const answer of answers) {
        if (merged.answer_library.some(entry => entry.opportunity === null &&
          key(entry.question, entry.answer) === key(answer.question, answer.answer))) continue;
        merged.answer_library.push({ ...answer, id: randomUUID(), updatedAt: new Date().toISOString(), usedCount: 0 });
      }
      if (is_sample === true) {
        merged.is_sample = true;
      } else if (current.is_sample && contact.full_name && contact.email) {
        const bundled = sample();
        merged.is_sample = normalize(merged.full_name) === normalize(bundled.full_name) ||
          normalize(merged.email) === normalize(bundled.email);
      }
      return store.write(merged);
    },
    reset() {
      const previous = store.read();
      const updated = store.write(sample());
      for (const doc of previous.documents) {
        const path = doc.id === sampleId ? undefined : locate(doc);
        if (path) rmSync(path, { force: true });
      }
      return updated;
    },
    saveAnswer(input: z.infer<typeof AnswerInput>, id?: string, source: AnswerEntry["source"] = "user") {
      const current = store.read();
      const previous = current.answer_library.find(item => item.id === id);
      if (id && !previous) return;
      const entry: AnswerEntry = {
        ...input, id: previous?.id ?? randomUUID(), source: previous?.source ?? source,
        updatedAt: new Date().toISOString(), usedCount: previous?.usedCount ?? 0,
      };
      store.write({ ...current, answer_library: [...current.answer_library.filter(item => item.id !== entry.id), entry] });
      return entry;
    },
    useAnswer(id: string) {
      const current = store.read();
      const entry = current.answer_library.find(item => item.id === id);
      if (entry) {
        entry.usedCount++;
        store.write(current);
      }
    },
    removeAnswer(id: string) {
      const current = store.read();
      const answer_library = current.answer_library.filter(item => item.id !== id);
      if (answer_library.length === current.answer_library.length) return false;
      store.write({ ...current, answer_library });
      return true;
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
      return path ? { doc, path } : undefined;
    },
    remove(id: string) {
      const profile = store.read();
      const doc = profile.documents.find(doc => doc.id === id);
      if (!doc) return false;
      const path = locate(doc);
      store.write({ ...profile, documents: profile.documents.filter(doc => doc.id !== id) });
      if (path && doc.id !== sampleId) rmSync(path, { force: true });
      return true;
    },
    forRun() {
      const { documents, links, experiences, ...profile } = store.read();
      const cv = documents.filter(doc => doc.kind === "cv" && (profile.is_sample || doc.id !== sampleId)).at(-1);
      const attachment = cv ? locate(cv) : undefined;
      const runnerProfile: RunnerProfile = {
        ...profile, attachment_path: attachment ?? (profile.is_sample ? sampleResume : ""),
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
