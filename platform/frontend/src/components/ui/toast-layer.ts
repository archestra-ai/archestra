"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * How toasts and modal layers (dialogs, sheets) live together.
 *
 * Toasts render in their own layer at the end of `<body>`, outside every
 * dialog. Three things follow, and all are settled here so no dialog has to
 * handle them itself:
 *
 * - A click on a toast (its close button, an Undo action) is a click outside
 *   the dialog as far as Radix can tell, and would close the dialog and drop
 *   the form behind it. `DialogContent` and `SheetContent` ask
 *   {@link isToastTarget} and keep the dialog open.
 * - Toasts sit in the bottom-right corner, which is where wide dialogs and
 *   sheets keep their primary buttons. While a modal layer is open
 *   ({@link useModalLayerRoot}), `Toaster` asks {@link useToastPlacement}
 *   for a place the open layer does not occupy.
 * - A layer that fills the screen (any dialog on a phone) leaves no such
 *   place. The toasts then go to its top edge, and a layer with a control
 *   under them makes room for as long as they show
 *   ({@link roomForToasts}), so a toast never lies on something to press or
 *   type in.
 */
export function isToastTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest(TOAST_REGION_SELECTOR) !== null
  );
}

/**
 * The attribute `Toaster` puts on the element it wraps the toasts in. It is
 * the app's own mark, so finding the toasts does not depend on how the toast
 * library names its elements.
 */
export const TOAST_REGION_SLOT = "toast-region";

/**
 * For the root of a dialog or sheet: counts it as an open modal layer while it
 * is open, and returns the `onOpenChange` to hand to Radix in place of the
 * caller's own.
 *
 * It follows the open state, not the content's time in the DOM: the content
 * stays mounted through its exit animation, and a "Saved" toast raised as the
 * dialog closes would first show at the top and then jump to the corner.
 * An uncontrolled root (one opened by a trigger) reports its state only
 * through `onOpenChange`, which is why that is wrapped.
 */
export function useModalLayerRoot(params: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): (open: boolean) => void {
  const { open, defaultOpen = false, onOpenChange } = params;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = open ?? uncontrolledOpen;

  useEffect(() => {
    if (!isOpen) return;
    openLayers += 1;
    notify();
    return () => {
      openLayers -= 1;
      notify();
    };
  }, [isOpen]);

  return (next) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
}

/** Whether a dialog or sheet is open right now. */
export function useModalLayerOpen(): boolean {
  return (
    useSyncExternalStore(
      subscribe,
      () => openLayers,
      () => 0,
    ) > 0
  );
}

/**
 * For a sticky bottom action bar (`FloatingActionBar`, `WizardFooter`):
 * counts it while mounted so `useToastPlacement` steers toasts clear of its
 * buttons without moving the page (`keepLayersClearOfToasts` applies only to
 * modal dialog and sheet layers).
 */
export function useToastObstacle(): void {
  useEffect(() => {
    openObstacles += 1;
    notify();
    return () => {
      openObstacles -= 1;
      notify();
    };
  }, []);
}

export type ToastPosition =
  | "bottom-right"
  | "bottom-left"
  | "top-right"
  | "top-left"
  | "top-center";

export interface ToastPlacement {
  position: ToastPosition;
  /**
   * The open layer leaves no corner free, so the toasts share its top edge.
   * `Toaster` then keeps the stack one toast high and clear of the layer's
   * close button, and the layer makes room when a control of it would be
   * covered all the same ({@link roomForToasts}).
   */
  crowded: boolean;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Where toasts go while dialogs or sheets are open, given where those are.
 *
 * The corner toasts normally use comes first, so a toast moves only when the
 * layer would otherwise be under it: a narrow dialog leaves the bottom-right
 * corner free and nothing changes; a sheet on the right sends toasts to the
 * left. Only a layer that reaches every corner (a wide, tall dialog, or any
 * dialog on a phone) leaves no free place. The toasts then go to the top
 * edge, where most layers have a title and a close button, which `Toaster`
 * steers clear of; a layer that has something else there moves out of the way
 * ({@link roomForToasts}).
 *
 * A layer with no size has not been laid out (or cannot be measured), so it
 * counts as covering everything.
 */
export function chooseToastPlacement(params: {
  viewport: { width: number; height: number };
  layers: Box[];
}): ToastPlacement {
  const { viewport, layers } = params;
  if (layers.length === 0) return DEFAULT_TOAST_PLACEMENT;
  const measured = layers.every(
    (layer) => layer.right > layer.left && layer.bottom > layer.top,
  );
  if (measured) {
    for (const position of FREE_PLACE_ORDER) {
      const area = toastArea(position, viewport);
      if (!layers.some((layer) => overlaps(layer, area))) {
        return { position, crowded: false };
      }
    }
  }
  return { position: "top-center", crowded: true };
}

/**
 * How far down the top edge of an open layer has to move so that the toasts
 * shown along it cover none of the layer's controls: nothing when no control
 * is under them, which is the usual case (a title, and a close button the
 * toasts stop short of).
 *
 * The layer gives up that strip for as long as the toasts show and takes it
 * back afterwards. Its bottom edge stays where it is, so the buttons in its
 * footer do not move under the pointer.
 */
export function roomForToasts(params: {
  /** The box around every toast on screen; null when there is none. */
  toasts: Box | null;
  layer: Box;
  /** Everything in the layer that can be pressed or typed in. */
  controls: Box[];
}): number {
  const { toasts, layer, controls } = params;
  if (!toasts) return 0;
  const reserved = { ...toasts, bottom: toasts.bottom + TOAST_CLEARANCE };
  if (!controls.some((control) => overlaps(control, reserved))) return 0;
  return Math.max(0, reserved.bottom - layer.top);
}

/** Where toasts go right now; see {@link chooseToastPlacement}. */
export function useToastPlacement(): ToastPlacement {
  const layerCount = useSyncExternalStore(
    subscribe,
    () => openLayers,
    () => 0,
  );
  const obstacleCount = useSyncExternalStore(
    subscribe,
    () => openObstacles,
    () => 0,
  );
  const [placement, setPlacement] = useState(DEFAULT_TOAST_PLACEMENT);

  useEffect(() => {
    if (layerCount === 0 && obstacleCount === 0) {
      setPlacement(DEFAULT_TOAST_PLACEMENT);
      return;
    }
    let cancelled = false;
    const watched = new Set<Element>();
    const update = () => {
      if (cancelled) return;
      const viewport = {
        width: window.innerWidth,
        height: window.innerHeight,
      };
      if (layerCount > 0) {
        const layers = Array.from(
          document.querySelectorAll(OPEN_LAYER_SELECTOR),
        );
        // The content mounts a moment after the root reports "open".
        if (layers.length === 0) return;
        for (const layer of layers) {
          if (watched.has(layer)) continue;
          watched.add(layer);
          resizeObserver?.observe(layer);
          // The layer zooms or slides in: its box is final once that ends.
          const animations = layer.getAnimations?.() ?? [];
          if (animations.length > 0) {
            void Promise.allSettled(
              animations.map((animation) => animation.finished),
            ).then(update);
          }
        }
        const next = chooseToastPlacement({
          viewport,
          // Where each layer stands on its own: one that has moved out from
          // under the toasts must not count as having left them a free place.
          layers: layers.map(
            (layer) =>
              movedLayers.get(layer as HTMLElement)?.box ??
              layer.getBoundingClientRect(),
          ),
        });
        setPlacement((current) =>
          current.position === next.position && current.crowded === next.crowded
            ? current
            : next,
        );
        return;
      }

      const obstacles = Array.from(
        document.querySelectorAll(OBSTACLE_SELECTOR),
      );
      for (const obstacle of obstacles) {
        if (watched.has(obstacle)) continue;
        watched.add(obstacle);
        resizeObserver?.observe(obstacle);
      }
      const visibleBoxes = obstacles
        .map((obstacle) => obstacle.getBoundingClientRect())
        .filter(
          (box) =>
            box.width > 0 &&
            box.height > 0 &&
            box.bottom > 0 &&
            box.top < viewport.height &&
            box.right > 0 &&
            box.left < viewport.width,
        );
      const next = chooseToastPlacement({
        viewport,
        layers: visibleBoxes,
      });
      setPlacement((current) =>
        current.position === next.position && current.crowded === next.crowded
          ? current
          : next,
      );
    };
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    update();
    const frame = requestAnimationFrame(update);
    const settled = setTimeout(update, LAYER_SETTLE_MS);
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, {
      capture: true,
      passive: true,
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      clearTimeout(settled);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
    };
  }, [layerCount, obstacleCount]);

  const { crowded } = placement;
  useEffect(() => {
    // `layerCount` is here so that a second layer (a confirmation over a
    // dialog) is measured too.
    if (!crowded || layerCount === 0) return;
    return keepLayersClearOfToasts();
  }, [crowded, layerCount]);

  return placement;
}

/**
 * While toasts share the top edge of the open layers: follows the toasts as
 * they come, go and fan out under the pointer, and moves the top edge of
 * every layer that has a control under them ({@link roomForToasts}). Returns
 * the function that stops it and gives the layers their place back.
 */
function keepLayersClearOfToasts(): () => void {
  const release = (layer: HTMLElement) => {
    const style = movedLayers.get(layer);
    if (!style) return;
    layer.style.marginTop = style.marginTop;
    layer.style.maxHeight = style.maxHeight;
    layer.style.transition = style.transition;
    movedLayers.delete(layer);
  };
  const makeRoom = (toasts: Box | null) => {
    const layers = toasts
      ? Array.from(document.querySelectorAll<HTMLElement>(OPEN_LAYER_SELECTOR))
      : [];
    for (const layer of movedLayers.keys()) {
      if (!layers.includes(layer)) release(layer);
    }
    for (const layer of layers) {
      const style = movedLayers.get(layer) ?? {
        marginTop: layer.style.marginTop,
        maxHeight: layer.style.maxHeight,
        transition: layer.style.transition,
      };
      // Dialogs animate every change of style. Here that would put the
      // measurements below in the middle of a movement, so the layer's
      // changes are immediate for as long as this function looks after it.
      layer.style.transition = "none";
      // Measured from where the layer stands on its own.
      layer.style.marginTop = style.marginTop;
      layer.style.maxHeight = style.maxHeight;
      const box = layer.getBoundingClientRect();
      const room = roomForToasts({
        toasts,
        layer: box,
        controls: Array.from(
          layer.querySelectorAll(CONTROL_SELECTOR),
          (control) => control.getBoundingClientRect(),
        ).filter((control) => control.width > 0 && control.height > 0),
      });
      if (room <= 0) {
        // Back in its own place above; nothing more to look after.
        layer.style.transition = style.transition;
        movedLayers.delete(layer);
        continue;
      }
      movedLayers.set(layer, {
        ...style,
        box: {
          left: box.left,
          top: box.top,
          right: box.right,
          bottom: box.bottom,
        },
      });
      // Shorter by the strip, then down by whatever is still missing: a
      // layer centred on the screen moves half of the way by getting
      // shorter, one pinned to the top none of it.
      layer.style.maxHeight = `${Math.max(box.height - room, 0)}px`;
      const missing = box.top + room - layer.getBoundingClientRect().top;
      const margin = Number.parseFloat(getComputedStyle(layer).marginTop) || 0;
      layer.style.marginTop = `${margin + missing}px`;
    }
  };
  const restore = () => {
    for (const layer of Array.from(movedLayers.keys())) release(layer);
  };

  // A toast slides in and out, and the stack opens and closes, over a few
  // hundred milliseconds: follow its box frame by frame for that long after
  // anything about the toasts changed, and act only when the box did.
  let frame = 0;
  let followUntil = 0;
  let madeRoomFor: string | null = null;
  const tick = () => {
    frame = 0;
    const toasts = measureToasts();
    const key = toasts
      ? [toasts.left, toasts.top, toasts.right, toasts.bottom]
          .map(Math.round)
          .join()
      : "";
    if (key !== madeRoomFor) {
      madeRoomFor = key;
      makeRoom(toasts);
    }
    if (performance.now() < followUntil) frame = requestAnimationFrame(tick);
  };
  const follow = () => {
    followUntil = performance.now() + LAYER_SETTLE_MS;
    if (frame === 0) frame = requestAnimationFrame(tick);
  };
  const measureAgain = () => {
    madeRoomFor = null;
    follow();
  };

  const observer =
    typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(follow);
  for (const region of document.querySelectorAll(TOAST_REGION_SELECTOR)) {
    observer?.observe(region, {
      childList: true,
      subtree: true,
      attributes: true,
    });
  }
  window.addEventListener("resize", measureAgain);
  follow();
  // The layer zooms or slides in: its box is final once that ends.
  const settled = setTimeout(measureAgain, LAYER_SETTLE_MS);

  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", measureAgain);
    clearTimeout(settled);
    if (frame !== 0) cancelAnimationFrame(frame);
    restore();
  };
}

/** The box around every toast that can be seen, or null when there is none. */
function measureToasts(): Box | null {
  let box: Box | null = null;
  for (const toast of document.querySelectorAll(TOAST_SELECTOR)) {
    const rect = toast.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // One that is fading in, or waiting behind the visible ones.
    if (getComputedStyle(toast).opacity === "0") continue;
    box = box
      ? {
          left: Math.min(box.left, rect.left),
          top: Math.min(box.top, rect.top),
          right: Math.max(box.right, rect.right),
          bottom: Math.max(box.bottom, rect.bottom),
        }
      : {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        };
  }
  return box;
}

const TOAST_REGION_SELECTOR = `[data-slot="${TOAST_REGION_SLOT}"]`;
/** A toast is a list item of the region's list. */
const TOAST_SELECTOR = `${TOAST_REGION_SELECTOR} ol > li`;
/** What a toast must not cover in an open layer. */
const CONTROL_SELECTOR =
  'button, input, select, textarea, a[href], [role="tab"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [contenteditable="true"]';
/** Free space kept between the toasts and the layer below them. */
const TOAST_CLEARANCE = 8;
const OPEN_LAYER_SELECTOR =
  '[data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"]';
const OBSTACLE_SELECTOR =
  '[data-slot="floating-action-bar"], [data-wizard-footer]';
const DEFAULT_TOAST_PLACEMENT: ToastPlacement = {
  position: "bottom-right",
  crowded: false,
};
/** Free places in order of preference: the usual corner first. */
const FREE_PLACE_ORDER: ToastPosition[] = [
  "bottom-right",
  "bottom-left",
  "top-right",
  "top-left",
  "top-center",
];
/** sonner's toast width, and its distance from the viewport edge. */
const TOAST_WIDTH = 356;
const TOAST_OFFSET = 24;
/**
 * Room for the three toasts `Toaster` shows while a layer is open, each with
 * a message of three lines.
 */
const TOAST_STACK_HEIGHT = 310;
/** Below this width sonner draws toasts across the whole viewport. */
const FULL_WIDTH_TOASTS_BELOW = 600;
/** Longest enter animation of a layer (sheets slide in for 500 ms). */
const LAYER_SETTLE_MS = 600;

function toastArea(
  position: ToastPosition,
  viewport: { width: number; height: number },
): Box {
  const [vertical, horizontal] = position.split("-");
  const fullWidth = viewport.width <= FULL_WIDTH_TOASTS_BELOW;
  const left = fullWidth
    ? 0
    : horizontal === "left"
      ? TOAST_OFFSET
      : horizontal === "right"
        ? viewport.width - TOAST_OFFSET - TOAST_WIDTH
        : (viewport.width - TOAST_WIDTH) / 2;
  const right = fullWidth ? viewport.width : left + TOAST_WIDTH;
  const top =
    vertical === "top"
      ? 0
      : viewport.height - TOAST_OFFSET - TOAST_STACK_HEIGHT;
  const bottom =
    vertical === "top" ? TOAST_OFFSET + TOAST_STACK_HEIGHT : viewport.height;
  return { left, top, right, bottom };
}

function overlaps(a: Box, b: Box): boolean {
  return (
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  );
}

/**
 * The layers that have made room for toasts: the inline styles to give back
 * to each, and the box it has when left alone.
 */
const movedLayers = new Map<
  HTMLElement,
  { marginTop: string; maxHeight: string; transition: string; box: Box }
>();

let openLayers = 0;
let openObstacles = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) listener();
}
