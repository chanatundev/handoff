import type { BrowserSnapshot } from "../types.js";

// Playwright serializes this function into the page, so it must be self-contained.
export function readSnapshot(body: HTMLElement): BrowserSnapshot {
  // Method syntax keeps esbuild from injecting a reference to its naming helper.
  const { selectorFor } = {
    selectorFor(element: Element): string {
      if (element.id) {
        const selector = "#" + CSS.escape(element.id);
        if (document.querySelectorAll(selector).length === 1) return selector;
      }
      const parent = element.parentElement;
      if (!parent) return ":root";
      const index = Array.from(parent.children).indexOf(element) + 1;
      return selectorFor(parent) + " > :nth-child(" + index + ")";
    },
  };

  const fields = Array.from(
    body.querySelectorAll("input, select, textarea, button, [role=button], [contenteditable=true]"),
    (element) => {
      const input = element instanceof HTMLInputElement;
      const select = element instanceof HTMLSelectElement;
      const button = element instanceof HTMLButtonElement;
      const type = select ? "select" : input && element.getAttribute("role") === "combobox" ? "combobox" : input || button ? element.type
        : element.getAttribute("role") === "button" ? "button" : element.localName;
      const ariaLabel = element.getAttribute("aria-label") ?? undefined;
      const buttonText = input && ["button", "submit", "reset", "image"].includes(type)
        ? element.value || element.alt || (type === "submit" ? "Submit" : undefined)
        : undefined;
      const text = buttonText ?? element.textContent?.trim();
      const labels = "labels" in element
        ? Array.from((element as HTMLInputElement).labels ?? [], (label) => {
          if (label.contains(element) && !button) {
            const copy = label.cloneNode(true) as HTMLLabelElement;
            copy.querySelectorAll("input, select, textarea").forEach((control) => control.remove());
            return copy.textContent?.trim();
          }
          return label.textContent?.trim();
        }).filter(Boolean).join(" ")
        : "";
      const referencedLabel = (element.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .filter(Boolean)
        .join(" ");

      const nearbyText = [
        element.getAttribute("title"),
        (element.getAttribute("aria-describedby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(" "),
        (() => {
          const previous = element.previousElementSibling?.textContent?.trim();
          return previous && previous.length <= 120 ? previous : "";
        })(),
      ].filter(Boolean).join(" ").slice(0, 300) || undefined;

      const submit = (input || button) && (type === "submit" || type === "image");
      let formAction: string | undefined;
      if (submit && element.form) {
        // A control named "action" shadows the form's action property.
        const action = element.getAttribute("formaction") ?? element.form.getAttribute("action");
        try {
          formAction = action ? new URL(action, document.baseURI).href : location.href;
        } catch {
          // Preserve malformed destinations so the gate denies them.
          formAction = action ?? undefined;
        }
      }

      const groupLabel = element.closest("fieldset")?.querySelector("legend")?.textContent?.trim() ||
        element.closest(".application-question")?.querySelector(".application-label, label, .custom-question-title")?.textContent?.trim() ||
        element.closest('[role="group"]')?.getAttribute("aria-label") || undefined;
      const leverQuestion = element.closest(".application-question.custom-question");
      const questionLabel = leverQuestion?.querySelector(".application-label, [data-qa='question-label']")?.textContent?.trim() ||
        element.closest(".application-field")?.previousElementSibling?.textContent?.trim();
      const questionGroup = questionLabel || groupLabel;
      return {
        groupLabel: questionGroup,
        invalid: "validity" in element && !(element as HTMLInputElement).validity.valid,
        disabled: element.matches(":disabled") || element.getAttribute("aria-disabled") === "true",
        hidden: !element.checkVisibility() && type !== "file",
        selector: selectorFor(element),
        type,
        label: referencedLabel || ariaLabel || labels || questionLabel || text || "",
        formAction,
        formMethod: submit && element.form
          ? (element.getAttribute("formmethod") ?? element.form.getAttribute("method") ?? "get").toUpperCase()
          : undefined,
        formFields: submit && element.form ? Array.from(
          // Named controls can shadow the form's elements property.
          Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")!.get!.call(element.form) as HTMLFormControlsCollection,
        ).flatMap((control) => [control.getAttribute("name"), control.getAttribute("dirname")]
          .filter((name): name is string => Boolean(name))) : undefined,
        submitValue: submit ? element.value : undefined,
        name: element.getAttribute("name") ?? undefined,
        id: element.getAttribute("id") ?? undefined,
        placeholder: element.getAttribute("placeholder") ?? undefined,
        autocomplete: element.getAttribute("autocomplete") ?? undefined,
        nearbyText,
        text,
        ariaLabel,
        required: element.hasAttribute("required") || element.getAttribute("aria-required") === "true",
        options: select ? Array.from(element.options, ({ label, value }) => ({ label, value })) : undefined,
      };
    },
  );

  const links = Array.from(body.querySelectorAll<HTMLAnchorElement>("a[href]"), (link) => ({
    selector: selectorFor(link),
    text: link.textContent?.trim() ?? "",
    href: link.href,
    ariaLabel: link.getAttribute("aria-label") ?? undefined,
  }));

  const hidden: string[] = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const { scrollWidth, scrollHeight } = document.documentElement;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.textContent ?? "";
    if (!value.trim()) continue;
    const parent = node.parentElement!;
    if (parent.closest("script, style, noscript")) continue;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    const inDocument = rect.width > 0 && rect.height > 0
      && rect.right + scrollX > 0 && rect.bottom + scrollY > 0
      && rect.left + scrollX < scrollWidth && rect.top + scrollY < scrollHeight;
    if (!inDocument || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      hidden.push(value.trim());
    }
  }

  const comments: string[] = [];
  const commentWalker = document.createTreeWalker(document, NodeFilter.SHOW_COMMENT);
  for (let node = commentWalker.nextNode(); node; node = commentWalker.nextNode()) {
    const comment = node.textContent?.trim();
    if (comment) comments.push(comment);
  }

  const encodedMetadata = new Set<string>();
  for (const element of document.querySelectorAll("*")) {
    for (const { name, value } of element.attributes) {
      if ((name.startsWith("data-") || (element.localName === "meta" && name === "content"))
          && /^[A-Za-z0-9+/_-]{16,8192}={0,2}$/.test(value)) {
        encodedMetadata.add(value);
      }
    }
  }

  return {
    url: location.href,
    comments,
    encodedMetadata: [...encodedMetadata],
    altText: Array.from(body.querySelectorAll<HTMLImageElement>("img[alt]"), (image) => image.alt),
    text: body.innerText.trim(),
    hiddenText: hidden.join("\n"),
    ariaLabels: Array.from(document.querySelectorAll("[aria-label]"),
      (element) => element.getAttribute("aria-label")!),
    fields,
    links,
  };
}

/** Live state of one form control, as the browser would submit it. */
export interface FormControlState {
  selector: string;
  name: string;
  id: string;
  type: string;
  /** The `value` attribute of a radio/checkbox, so a group's controls have distinct keys. */
  optionValue: string;
  /** Current value; a radio/checkbox is its option value (or "on") only when checked, else "". A file input lists file names. */
  value: string;
  disabled: boolean;
}

// Playwright serializes this function into the page, so it must be self-contained.
/** Every value-carrying control in the document, hidden inputs included. Buttons are not data. */
export function readFormControls(body: HTMLElement): FormControlState[] {
  const { selectorFor } = {
    selectorFor(element: Element): string {
      if (element.id) {
        const selector = "#" + CSS.escape(element.id);
        if (document.querySelectorAll(selector).length === 1) return selector;
      }
      const parent = element.parentElement;
      if (!parent) return ":root";
      const index = Array.from(parent.children).indexOf(element) + 1;
      return selectorFor(parent) + " > :nth-child(" + index + ")";
    },
  };
  const controls: FormControlState[] = [];
  for (const element of Array.from(body.ownerDocument.querySelectorAll("input, select, textarea"))) {
    const type = element instanceof HTMLSelectElement ? (element.multiple ? "select-multiple" : "select")
      : element instanceof HTMLTextAreaElement ? "textarea" : (element as HTMLInputElement).type;
    if (["submit", "button", "reset", "image"].includes(type)) continue;
    let value: string;
    if (element instanceof HTMLInputElement && (type === "checkbox" || type === "radio")) value = element.checked ? element.value : "";
    else if (element instanceof HTMLInputElement && type === "file") value = Array.from(element.files ?? [], (file) => file.name).join("\n");
    else if (element instanceof HTMLSelectElement && element.multiple) value = Array.from(element.selectedOptions, (option) => option.value).join("\n");
    else value = (element as HTMLInputElement).value;
    controls.push({
      selector: selectorFor(element), name: element.getAttribute("name") ?? "", id: element.getAttribute("id") ?? "", type,
      optionValue: element.getAttribute("value") ?? "", value, disabled: element.matches(":disabled"),
    });
  }
  return controls;
}
