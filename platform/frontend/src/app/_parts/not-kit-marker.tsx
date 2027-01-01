"use client";

import type React from "react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Chip } from "@/components/kit/chip";
import { useFeature } from "@/lib/config/config.query";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { OWN_BOX_CLASS, OWN_LOOK_CLASS } from "./not-kit-jsx";

/**
 * In internal builds, a "Not kit" chip on every page that is not built from
 * the design kit, so what is left to redesign shows while clicking around. A
 * page outside `/next` is not; a `/next` page is not either while it still
 * draws an old component, or styles something itself. Clicking the chip
 * outlines both on the page, and clicking again hides the outlines.
 *
 * Kit components mark their elements `data-kit`; the old shadcn components
 * (`components/ui`) set `data-slot` without it, and the dev server tags
 * every element written outside the kit `data-old-ui` (`not-kit-plugin.ts`). What a `/next` page
 * styles itself, on plain markup or over a kit component's own look, carries
 * the classes of `not-kit-jsx.ts`. The sidebar, tooltips and toasts belong to the app shell, not to the page, so they are left out.
 *
 * Internal builds are the dev server and deployments with the feedback
 * overlay on. Elsewhere the chip is not drawn: fixed in the bottom-right
 * corner, it covers the primary action of full-page forms (their footer
 * buttons sit there), so people and E2E tests could not click it.
 */
export function NotKitMarker() {
  const pathname = usePathname();
  const oldPage = isNotKitPage(pathname);
  // The feedback button (`DevFeedbackOverlay`) holds the bottom-right
  // corner, and its comment bar grows left from it, so the chip sits above.
  const feedbackOn = useFeature("devFeedbackEnabled");
  const shown = import.meta.env.DEV || feedbackOn === true;
  const hasNotKitParts = useNotKitPartsOnPage(shown);
  const [outlined, setOutlined] = useState(false);
  if (!shown || (!oldPage && !hasNotKitParts)) return null;
  return (
    <div
      data-testid="not-kit-marker"
      className={cn(
        "fixed right-4 z-50",
        feedbackOn ? "bottom-14" : "bottom-4",
      )}
      // The kit palette is on only under /next, so the marker brings its
      // own amber for the old pages too.
      style={MARKER_COLORS}
    >
      {outlined && <OutlineBoxes />}
      {/* On, the chip gets the dashed outline the old components get. */}
      <Chip
        tone="warning"
        dot
        style={outlined ? CHIP_OUTLINE : undefined}
        onClick={() => setOutlined((value) => !value)}
      >
        Not kit
      </Chip>
    </div>
  );
}

export function isNotKitPage(pathname: string): boolean {
  return pathname !== "/next" && !pathname.startsWith("/next/");
}

/** The old components on the page, outside the app shell. */
export function oldPartsIn(root: ParentNode): Element[] {
  const parts = [...root.querySelectorAll(OLD_PART)].filter(
    (element) => !element.matches(SHELL_PART) && !element.closest(SHELL),
  );
  // Only the outermost element of each old component, so a component is
  // one box, not one inside every other.
  const found = new Set(parts);
  return parts.filter((element) => {
    for (let up = element.parentElement; up; up = up.parentElement) {
      if (found.has(up)) return false;
    }
    return true;
  });
}

/**
 * What a `/next` page styles itself, outside the app shell. Every one, also
 * inside another: a page's own box would otherwise hide what is in it.
 */
export function ownLooksIn(root: ParentNode): Element[] {
  return [...root.querySelectorAll(OWN_LOOK)].filter(
    (element) => !element.closest(SHELL),
  );
}

// === Internal helpers

const OWN_LOOK = `.${OWN_LOOK_CLASS}, .${OWN_BOX_CLASS}[data-kit]`;

// shadcn parts, and any element written outside the kit
// (`not-kit-plugin.ts`).
const OLD_PART = "[data-slot]:not([data-kit]), [data-old-ui]";

/**
 * Not worth a box of their own: the sidebar layout's parts, and the backdrop
 * of an old dialog, which is as big as the window and already has the
 * dialog's box on it.
 */
const SHELL_PART = '[data-slot^="sidebar"], [data-slot$="-overlay"]';

/** Shell regions whose insides are not the page's. */
const SHELL = [
  '[data-slot="sidebar"]',
  '[data-slot="tooltip-content"]',
  "[data-sonner-toaster]",
].join(",");

const OUTLINED = "data-not-kit";

const OPEN_DIALOG = '[role$="dialog"][data-state="open"]';

/** Radix puts this on everything outside an open modal dialog. */
const BEHIND_DIALOG = "[data-aria-hidden]";

const OUTLINE_COLOR = "#b46600";

const MARKER_COLORS = {
  "--warning": "#7b3900",
  "--warning-bg": "#fff8ee",
  "--warning-icon": OUTLINE_COLOR,
} as React.CSSProperties;

/** The chip while outlines show, drawn like the outlined components. */
const CHIP_OUTLINE: React.CSSProperties = {
  outline: `1px dashed ${OUTLINE_COLOR}`,
  outlineOffset: 2,
};

/**
 * A dashed box over each marked element, in a layer above the page: an
 * outline on the element itself is hidden wherever its children paint over
 * it (a positioned panel with a background). Follows scrolling and layout
 * every frame while shown. The boxes sit in the body, not in the marker: its
 * own layer is no higher than a dialog's, which would cover them. While a
 * dialog is open, what is behind it gets no box, or it would cross the dialog.
 */
function OutlineBoxes() {
  const [boxes, setBoxes] = useState<DOMRect[]>([]);
  useEffect(() => {
    let frame = 0;
    let last = "";
    const measure = () => {
      const covered = document.querySelector(OPEN_DIALOG) !== null;
      const rects = [...document.querySelectorAll(`[${OUTLINED}]`)]
        .filter((element) => !covered || !element.closest(BEHIND_DIALOG))
        .map((element) => element.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0);
      const key = rects
        .map((rect) => `${rect.x},${rect.y},${rect.width},${rect.height}`)
        .join(";");
      if (key !== last) {
        last = key;
        setBoxes(rects);
      }
      frame = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(frame);
  }, []);
  return createPortal(
    <>
      {boxes.map((box) => (
        <div
          key={`${box.x},${box.y},${box.width},${box.height}`}
          aria-hidden
          className="pointer-events-none fixed z-[2147482999]"
          style={{
            left: box.x,
            top: box.y,
            width: box.width,
            height: box.height,
            outline: `1px dashed ${OUTLINE_COLOR}`,
            outlineOffset: -1,
          }}
        />
      ))}
    </>,
    document.body,
  );
}

/**
 * Watches the page for what is not kit, marking each element found. Rechecked
 * on each change to the document, at most once a frame.
 */
function useNotKitPartsOnPage(enabled: boolean): boolean {
  const [found, setFound] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      for (const element of document.querySelectorAll(`[${OUTLINED}]`)) {
        element.removeAttribute(OUTLINED);
      }
      const parts = [
        ...oldPartsIn(document.body),
        ...ownLooksIn(document.body),
      ];
      for (const element of parts) element.setAttribute(OUTLINED, "");
      setFound(parts.length > 0);
    };
    const observer = new MutationObserver((records) => {
      // Our own outline changes are not page changes.
      if (records.every((record) => record.attributeName === OUTLINED)) return;
      if (!frame) frame = requestAnimationFrame(check);
    });
    check();
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "data-slot", "data-kit", OUTLINED],
    });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      for (const element of document.querySelectorAll(`[${OUTLINED}]`)) {
        element.removeAttribute(OUTLINED);
      }
    };
  }, [enabled]);
  return found;
}
