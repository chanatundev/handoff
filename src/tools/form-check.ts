import { basename } from "node:path";
import type { FormControlState } from "../browser/snapshot.js";
import type { ReplayField } from "../trace/replay.js";
import type { SubmittedField } from "../types.js";

/**
 * Fail-closed check that the live form holds exactly what the user approved.
 *
 * Rule: every approved field on this page must read back as its approved value, and any other
 * enabled field holding a value must hold the same value it had when the page first loaded in
 * this run (`baseline`, read before any answer was restored). That keeps legitimate prefilled
 * state such as CSRF tokens, default selects and pre-checked boxes, and rejects an answer a page
 * script rewrote, a field a script added, and a default a script changed. Controls are matched by
 * name, id, type, option value and occurrence, not position, so an inserted element does not
 * shift the baseline. Combobox widgets may render their selection outside the input, so an empty
 * input is accepted for those; any other text must equal the approved value.
 *
 * Returns a message naming the offending fields (never their values), or undefined when clean.
 */
export function verifyApprovedForm(
  live: readonly FormControlState[],
  baseline: readonly FormControlState[] | undefined,
  approved: readonly ReplayField[],
): string | undefined {
  if (!baseline) return "the form's initial state was not recorded";
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n").trim();
  const describe = (control: Pick<FormControlState, "name" | "id" | "selector">) => control.name || control.id || control.selector;
  const keyed = (controls: readonly FormControlState[]) => {
    const seen = new Map<string, number>();
    return controls.map((control) => {
      const base = [control.name, control.id, control.type, control.optionValue].join("\u0000");
      const index = seen.get(base) ?? 0;
      seen.set(base, index + 1);
      return { control, key: `${base}\u0000${index}` };
    });
  };
  const initial = new Map(keyed(baseline).map(({ control, key }) => [key, control.value]));
  const problems: string[] = [];
  const approvedSelectors = new Set<string>();
  for (const { field, value } of approved) {
    approvedSelectors.add(field.selector);
    const control = live.find((candidate) => candidate.selector === field.selector);
    if (!control) { problems.push(`approved field "${field.name || field.id || field.label}" is missing`); continue; }
    const matches = field.type === "radio" || field.type === "checkbox" ? control.value !== ""
      : field.type === "file" ? control.value.split("\n").includes(basename(value))
        : field.type === "combobox" ? control.value === "" || normalize(control.value) === normalize(value)
          : normalize(control.value) === normalize(value);
    if (!matches) problems.push(`approved field "${describe(control)}" no longer holds the approved value`);
  }
  for (const { control, key } of keyed(live)) {
    if (approvedSelectors.has(control.selector) || control.disabled || control.value === "") continue;
    if (initial.get(key) !== control.value) problems.push(`field "${describe(control)}" holds a value that was not approved`);
  }
  return problems.length ? [...new Set(problems)].slice(0, 8).join("; ") : undefined;
}

/**
 * The same rule as verifyApprovedForm, applied to the body that is about to be POSTed: a page script can
 * still rewrite a field or append one between the live-form check and the request. Approved fields must be
 * sent with the approved value (`live` supplies the checked option value of a radio or checkbox); any
 * other non-empty field must carry a value it had in `baseline`. Returns a message naming fields (never values), or undefined.
 */
export function verifyApprovedSubmission(
  submitted: readonly SubmittedField[],
  baseline: readonly FormControlState[] | undefined,
  approved: readonly ReplayField[],
  live: readonly FormControlState[],
): string | undefined {
  if (!baseline) return "the form's initial state was not recorded";
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n").trim();
  const sentValue = (entry: SubmittedField) => entry.filename ?? entry.value;
  const initial = new Map<string, Set<string>>();
  for (const control of baseline) {
    if (control.value === "") continue;
    const values = initial.get(control.name) ?? initial.set(control.name, new Set()).get(control.name)!;
    for (const value of control.value.split("\n")) values.add(normalize(value));
  }
  const fields = submitted;
  const problems: string[] = [];
  const allowed = new Map<string, Set<string>>();
  for (const { field, value } of approved) {
    if (!field.name) continue; // a control without a name is never submitted
    const sent = fields.filter((entry) => entry.name === field.name);
    const accepted = allowed.get(field.name) ?? allowed.set(field.name, new Set()).get(field.name)!;
    let ok: boolean;
    if (field.type === "radio" || field.type === "checkbox") {
      const checked = live.find((control) => control.selector === field.selector)?.value ?? "";
      accepted.add(normalize(checked));
      ok = checked !== "" && sent.some((entry) => normalize(entry.value) === normalize(checked));
    } else if (field.type === "file") {
      accepted.add(basename(value));
      ok = sent.some((entry) => sentValue(entry) === basename(value));
    } else {
      accepted.add(normalize(value));
      if (field.type === "combobox") accepted.add("");
      ok = field.type === "combobox" ? sent.every((entry) => entry.value === "" || normalize(entry.value) === normalize(value))
        : sent.length > 0 && sent.every((entry) => normalize(entry.value) === normalize(value));
    }
    if (!ok) problems.push(`approved field "${field.name}" was not submitted with the approved value`);
  }
  for (const entry of fields) {
    const value = sentValue(entry);
    if (value === "" || allowed.get(entry.name)?.has(normalize(value)) || initial.get(entry.name)?.has(normalize(value))) continue;
    problems.push(`field "${entry.name}" holds a value that was not approved`);
  }
  return problems.length ? [...new Set(problems)].slice(0, 8).join("; ") : undefined;
}
