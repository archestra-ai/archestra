"use client";

import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { useToastObstacle } from "@/components/ui/toast-layer";
import {
  VERSION_IN_FOOTER_CLASS,
  VERSION_SLOT_ATTRIBUTE,
  VERSION_SLOT_GENERATION_ATTRIBUTE,
} from "@/components/version";
import { cn } from "@/lib/utils/tailwind";

/**
 * Shared action row for full-page create/edit wizards. It sticks to the
 * bottom of the window, so it holds a slot the app's version line moves
 * into: otherwise the line would scroll away underneath it.
 *
 * `notice` sits above the buttons, inside the sticky bar, for a message the
 * buttons act on, such as a save that will restart a server.
 */
export function WizardFooter({
  children,
  className,
  notice,
}: {
  children: ReactNode;
  className?: string;
  notice?: ReactNode;
}) {
  useOffersVersionSlot();
  useToastObstacle();
  const footerRef = useRef<HTMLDivElement>(null);
  useOneActionPerClickGesture(footerRef);
  return (
    <div
      ref={footerRef}
      data-wizard-footer
      // The negative margin takes back the page's bottom padding, so at the
      // end of the scroll the bar still meets the window's edge, as it does
      // while it sticks, instead of floating on a strip of background.
      className="flex flex-col border-t bg-background sm:sticky sm:bottom-0 sm:z-10 sm:-mb-6"
    >
      {notice ? <div className="pt-4">{notice}</div> : null}
      {/* No side padding: the buttons line up with the edges of the fields
          above. */}
      <div
        className={cn(
          "flex min-w-0 flex-col items-stretch gap-2 py-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between lg:[&>*]:order-2 lg:[&>*:first-child]:order-0 [&>button]:w-full [&>div]:w-full [&>div]:flex-col [&>div>button]:w-full sm:[&>button]:w-auto sm:[&>div]:w-auto sm:[&>div]:flex-row sm:[&>div>button]:w-auto",
          className,
        )}
      >
        {children}
        {/* The version takes the space between the first button group and the
            rest, centred on the buttons' line, so it shows in screenshots
            without crowding them; it truncates rather than pushing them. Where
            the groups can wrap it gets its own line under the buttons. */}
        <div
          {...{ [VERSION_SLOT_ATTRIBUTE]: "" }}
          className="min-w-0 basis-full text-center empty:hidden lg:order-1! lg:flex-1 lg:basis-0 [&>div]:truncate"
        />
      </div>
    </div>
  );
}

/**
 * Tells the version line a footer slot is on screen. Counted, so one footer
 * unmounting does not send it back while another is still showing.
 */
function useOffersVersionSlot() {
  useEffect(() => {
    footersMounted += 1;
    // A footer replacing another leaves the class as it was, so the slot it
    // brings is announced with an attribute that changes on every mount.
    document.body.setAttribute(
      VERSION_SLOT_GENERATION_ATTRIBUTE,
      String(++generation),
    );
    document.body.classList.add(VERSION_IN_FOOTER_CLASS);
    return () => {
      footersMounted -= 1;
      if (footersMounted === 0) {
        document.body.classList.remove(VERSION_IN_FOOTER_CLASS);
      }
    };
  }, []);
}

/**
 * The rest of a click gesture that pressed one of the bar's buttons acts only
 * on that button.
 *
 * The bar sits under the page's content until the content outgrows the
 * window. A button that changes the content, such as a step button, therefore
 * moves the bar away from under the pointer, or leaves another button in its
 * place. The second click of a double click would then land on whatever is
 * there now: a checkbox of the next step, Cancel, or the button that creates
 * the thing. Nobody aimed at that, so it is ignored, wherever on the page it
 * lands.
 *
 * A click belongs to the gesture when:
 * - the browser counts it as a repeat (`detail` above 1), or
 * - for input that carries no click count, it comes within a moment at the
 *   very spot of the first click.
 *
 * A repeat on the button the gesture began on still acts: that button is
 * where it was, and clicking Next twice to go two steps on is deliberate.
 */
function useOneActionPerClickGesture(
  footerRef: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    const footer = footerRef.current;
    if (!footer) return;
    let first: {
      button: Element;
      /** Where the pointer was, or null for a click that has no position. */
      spot: { x: number; y: number } | null;
      at: number;
    } | null = null;

    const ignoreRepeat = (event: MouseEvent) => {
      if (!first) return;
      const sameSpot =
        !!first.spot &&
        Math.hypot(
          event.clientX - first.spot.x,
          event.clientY - first.spot.y,
        ) <= SAME_SPOT_PX;
      const soon = event.timeStamp - first.at <= SAME_GESTURE_MS;
      const onClickedButton =
        event.target instanceof Node && first.button.contains(event.target);
      if ((event.detail > 1 || (sameSpot && soon)) && !onClickedButton) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      // A pointer event carries no click count, so it cannot tell a new
      // gesture from a slow repeat: only a mouse event ends the watch.
      if (event.type !== "pointerdown") stopWatching();
    };
    const stopWatching = () => {
      first = null;
      for (const type of GESTURE_EVENTS) {
        document.removeEventListener(type, ignoreRepeat, true);
      }
    };
    const watchGesture = (event: MouseEvent) => {
      // `detail` 0 is a click from the keyboard: no pointer is involved.
      if (first || event.detail === 0) return;
      const button =
        event.target instanceof Element
          ? event.target.closest("button, a")
          : null;
      if (!button) return;
      first = {
        button,
        spot: pointerSpotOn(button, event),
        at: event.timeStamp,
      };
      for (const type of GESTURE_EVENTS) {
        document.addEventListener(type, ignoreRepeat, true);
      }
    };

    footer.addEventListener("click", watchGesture);
    return () => {
      footer.removeEventListener("click", watchGesture);
      // The next click may land on the replacement page. Retire the listener
      // after the double-click window even when the user stops clicking.
      if (first) setTimeout(stopWatching, SAME_GESTURE_MS);
    };
  }, [footerRef]);
}

/**
 * Where a click pressed the button, when the click says: a pointer's click is
 * inside the button it pressed. A click made by a script or by some assistive
 * tools reports a corner of the window instead; it has no spot to compare a
 * later click with, and only its click count can mark a repeat.
 */
function pointerSpotOn(
  button: Element,
  event: MouseEvent,
): { x: number; y: number } | null {
  const box = button.getBoundingClientRect();
  const inside =
    event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom;
  return inside && box.width > 0 && box.height > 0
    ? { x: event.clientX, y: event.clientY }
    : null;
}

const GESTURE_EVENTS = ["pointerdown", "mousedown", "click"] as const;
const SAME_GESTURE_MS = 500;
/** Two clicks of one gesture land on the same pixel, give or take one. */
const SAME_SPOT_PX = 2;

let footersMounted = 0;
let generation = 0;
