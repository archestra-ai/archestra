"use client";

import { type RefObject, useLayoutEffect, useRef } from "react";

/** When the step button disappears, start keyboard navigation at the new heading. */
export function useWizardStepFocus(
  step: string,
  container: RefObject<HTMLElement | null>,
) {
  const previous = useRef(step);
  useLayoutEffect(() => {
    if (previous.current === step) return;
    previous.current = step;
    const heading = container.current?.querySelector<HTMLElement>(
      ":scope > div:not([hidden]) h2, :scope > div:not([hidden]) h3, h2, h3",
    );
    if (heading) {
      heading.tabIndex = -1;
      heading.classList.add("outline-none");
      heading.focus({ preventScroll: true });
    }
  }, [step, container]);
}
