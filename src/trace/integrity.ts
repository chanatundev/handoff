import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const INTEGRITY_VERSION = 1;
export const HMAC_KEY_ENV = "HANDOFF_TRACE_HMAC_KEY";
const algorithms = ["sha256", "hmac-sha256"] as const;
type Algorithm = (typeof algorithms)[number];
export interface Integrity { v: 1; alg: Algorithm; digest: string }

export class IntegrityError extends Error {
  constructor(what: string, reason: string) {
    super(`Integrity check failed for ${what}: ${reason}. Refusing to use it.`);
    this.name = "IntegrityError";
  }
}

/** Deterministic JSON: object keys sorted, undefined dropped. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item === undefined ? null : item)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 (unkeyed) of the canonical form; used to bind an approval to the payload it approved. */
export function payloadDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** Seals and verifies records. With a key it uses HMAC-SHA256; without, plain SHA-256. */
export function createSealer(key: string | undefined = process.env[HMAC_KEY_ENV] || undefined) {
  if (key && key.trim().length < 32) {
    throw new IntegrityError("trace configuration", `${HMAC_KEY_ENV} must be at least 32 characters after trimming`);
  }
  const alg: Algorithm = key ? "hmac-sha256" : "sha256";
  const compute = (payload: unknown, algorithm: Algorithm) => {
    const data = canonical(payload);
    return (algorithm === "hmac-sha256" ? createHmac("sha256", key!).update(data) : createHash("sha256").update(data)).digest("hex");
  };
  return {
    alg,
    seal(payload: unknown): string {
      return JSON.stringify({ v: INTEGRITY_VERSION, alg, digest: compute(payload, alg) } satisfies Integrity);
    },
    /** Returns the verified digest; throws IntegrityError on any mismatch. */
    verify(payload: unknown, stored: string | null | undefined, what: string): string {
      if (!stored) throw new IntegrityError(what, "integrity metadata is missing");
      let meta: Partial<Integrity>;
      try { meta = JSON.parse(stored); } catch { throw new IntegrityError(what, "integrity metadata is unreadable"); }
      if (!meta || typeof meta !== "object" || meta.v !== INTEGRITY_VERSION) throw new IntegrityError(what, "unsupported integrity version");
      if (!algorithms.includes(meta.alg as Algorithm)) throw new IntegrityError(what, "unknown integrity algorithm");
      if (meta.alg !== alg) {
        throw new IntegrityError(what, meta.alg === "hmac-sha256" ? `sealed with HMAC but ${HMAC_KEY_ENV} is not set` : `unkeyed digest where ${HMAC_KEY_ENV} requires HMAC`);
      }
      if (typeof meta.digest !== "string" || !/^[0-9a-f]{64}$/.test(meta.digest)) throw new IntegrityError(what, "malformed digest");
      const expected = Buffer.from(compute(payload, alg), "hex");
      if (!timingSafeEqual(expected, Buffer.from(meta.digest, "hex"))) throw new IntegrityError(what, "content does not match its digest");
      return meta.digest;
    },
  };
}
export type Sealer = ReturnType<typeof createSealer>;
