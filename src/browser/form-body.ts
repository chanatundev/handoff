import type { SubmittedField } from "../types.js";

/**
 * Decode a form submission body. Only urlencoded and multipart bodies are understood; anything else,
 * or a body that does not parse cleanly, returns undefined so the caller can fail closed.
 */
export function parseFormBody(contentType: string | undefined, body: Buffer): SubmittedField[] | undefined {
  const type = contentType?.split(";")[0].trim().toLowerCase();
  if (type === "application/x-www-form-urlencoded") {
    return [...new URLSearchParams(body.toString("utf8"))].map(([name, value]) => ({ name, value }));
  }
  const boundary = type === "multipart/form-data" ? /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType!) : null;
  if (!boundary) return undefined;
  const delimiter = "--" + (boundary[1] ?? boundary[2]);
  // latin1 keeps bytes 1:1 so binary file content cannot shift the part boundaries.
  const parts = body.toString("latin1").split(delimiter);
  const utf8 = (text: string) => Buffer.from(text, "latin1").toString("utf8");
  if (parts.shift()?.trim() !== "" || !parts.length || !/^--\s*$/.test(parts.pop()!)) return undefined;
  const fields: SubmittedField[] = [];
  for (const part of parts) {
    const split = part.indexOf("\r\n\r\n");
    if (!part.startsWith("\r\n") || split < 0) return undefined;
    const disposition = part.slice(2, split).split("\r\n").find((line) => /^content-disposition:/i.test(line));
    const name = disposition && /[;\s]name="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1];
    if (name === undefined || name === null || !disposition) return undefined;
    const filename = /[;\s]filename="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1];
    const value = part.slice(split + 4).replace(/\r\n$/, "");
    fields.push({ name: utf8(name), value: filename === undefined ? utf8(value) : value, ...(filename === undefined ? {} : { filename: utf8(filename) }) });
  }
  return fields;
}
