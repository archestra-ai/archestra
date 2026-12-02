"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Tells whether the person has typed text into a dialog that is still on
 * screen, so a dialog nobody wired an `isDirty` for still asks before Escape
 * or a stray click outside drops it.
 *
 * Typed text is the work that cannot be redone with a click, so that is what
 * counts: text inputs and text areas inside `ref`'s element whose text differs
 * from what it was when the person first put the cursor in. A field that was
 * typed in and cleared again, a field that has left the screen (the form was
 * submitted and replaced), and a search or filter box (`data-filter-input`)
 * do not count. Switches, selects and checkboxes do not count either.
 *
 * `read()` answers at the moment it is asked, from the fields themselves, so
 * a form the caller reset after saving reads as clean.
 */
export function useTypedText(active: boolean) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const textBefore = useRef(new Map<TextField, string>());

  useEffect(() => {
    const fields = textBefore.current;
    if (!active || !container) {
      fields.clear();
      return;
    }
    // Focus comes before the first keystroke, so this is the text the person
    // started from, whether the form opened empty or filled.
    const remember = (event: Event) => {
      const field = asTextField(event.target);
      if (field && !fields.has(field)) fields.set(field, field.value);
    };
    // A field changed without ever being focused (autofill) started empty.
    const rememberEdited = (event: Event) => {
      const field = asTextField(event.target);
      if (field && !fields.has(field)) fields.set(field, "");
    };
    container.addEventListener("focusin", remember);
    container.addEventListener("input", rememberEdited);
    return () => {
      container.removeEventListener("focusin", remember);
      container.removeEventListener("input", rememberEdited);
      fields.clear();
    };
  }, [active, container]);

  const read = useCallback(() => {
    for (const [field, before] of textBefore.current) {
      if (field.isConnected && field.value.trim() !== before.trim()) {
        return true;
      }
    }
    return false;
  }, []);

  return { ref: setContainer, read };
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

const TEXT_INPUT_TYPES = new Set([
  "text",
  "email",
  "url",
  "tel",
  "password",
  "number",
]);

const FILTER_PROMPT = /^\s*(search|filter)\b/i;

function asTextField(target: EventTarget | null): TextField | null {
  if (
    !(
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(target.type))
    )
  ) {
    return null;
  }
  if (target.readOnly || target.disabled) return null;
  // Not form data: a box that filters a list, a combobox's own search field,
  // and the hidden text area a code editor types through. Search boxes built
  // on a plain input are known by their prompt ("Search tools...").
  if (
    target.closest(
      '[data-filter-input], [cmdk-input], [role="combobox"], [role="searchbox"], .monaco-editor',
    ) ||
    FILTER_PROMPT.test(target.placeholder)
  ) {
    return null;
  }
  return target;
}
