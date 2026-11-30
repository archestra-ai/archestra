"use client";

import { type RefObject, useLayoutEffect, useRef } from "react";

/** When the step button disappears, start keyboard navigation at the new heading. */
export function useWizardStepFocus(
  step: string,
  form: RefObject<HTMLFormElement | null>,
) {
  const previous = useRef(step);
  useLayoutEffect(() => {
    if (previous.current === step) return;
    previous.current = step;
    const heading = form.current?.querySelector<HTMLElement>("h2, h3");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }, [step, form]);
}
