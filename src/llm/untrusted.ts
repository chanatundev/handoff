/**
 * Local untrusted-data wrapper for page text and DOM metadata sent to the LLM.
 * Escapes closing boundary tags so untrusted content cannot break out of the data block.
 * Note: T3 (`src/policy/`) also defines a `wrapUntrusted` helper; unify imports once waves merge.
 */
export function wrapUntrusted(text: string, label = "page_data"): string {
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_");
  const openTag = `<untrusted_${safeLabel}>`;
  const closeTag = `</untrusted_${safeLabel}>`;
  const escaped = text.replaceAll(closeTag, `&lt;/untrusted_${safeLabel}&gt;`);
  return `${openTag}\n${escaped}\n${closeTag}`;
}
