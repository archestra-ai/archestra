/**
 * Scrolls the terminal with a finger drag on a phone or tablet.
 *
 * xterm scrolls only from wheel events. Inside tmux the history is tmux's,
 * not xterm's: it scrolls when the terminal sends mouse wheel reports, and a
 * touch drag produces none, so on a phone the terminal could not scroll at
 * all. This turns a vertical drag into the pixel wheel events a trackpad
 * sends. xterm then reports them to tmux, or scrolls its own buffer, exactly
 * as it does for a desktop wheel.
 *
 * A tap is left alone, so it still focuses the terminal and opens the
 * keyboard. Only a drag past a few pixels scrolls, and the page underneath
 * does not move while it does.
 */
export function attachTerminalTouchScroll({
  element,
  wheelTarget,
  enabled,
}: {
  /** The element that receives the touches. */
  element: HTMLElement;
  /** Where the synthetic wheel events go: xterm's screen. */
  wheelTarget: () => HTMLElement | null;
  /** False in Select text mode, where touches keep their browser defaults. */
  enabled: () => boolean;
}): () => void {
  let tracking = false;
  let scrolling = false;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let lastTime = 0;
  // Pixels per millisecond, positive when the content moves up.
  let velocity = 0;
  let momentumFrame: number | null = null;

  const stopMomentum = () => {
    if (momentumFrame !== null) cancelAnimationFrame(momentumFrame);
    momentumFrame = null;
  };

  const scrollBy = (deltaY: number) => {
    if (deltaY === 0) return;
    wheelTarget()?.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: lastX,
        clientY: lastY,
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  const onTouchStart = (event: TouchEvent) => {
    stopMomentum();
    tracking = event.touches.length === 1 && enabled();
    scrolling = false;
    if (!tracking) return;
    const touch = event.touches[0];
    startY = lastY = touch.clientY;
    lastX = touch.clientX;
    lastTime = event.timeStamp;
    velocity = 0;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking || event.touches.length !== 1 || !enabled()) return;
    const touch = event.touches[0];
    if (!scrolling && Math.abs(touch.clientY - startY) < TOUCH_SLOP_PX) return;
    scrolling = true;
    // The terminal scrolls instead of the page, and xterm's own gesture
    // handling does not scroll its buffer a second time.
    event.preventDefault();
    event.stopPropagation();
    const deltaY = lastY - touch.clientY;
    const elapsed = Math.max(event.timeStamp - lastTime, 1);
    velocity = 0.8 * (deltaY / elapsed) + 0.2 * velocity;
    lastX = touch.clientX;
    lastY = touch.clientY;
    lastTime = event.timeStamp;
    scrollBy(deltaY);
  };

  const onTouchEnd = (event: TouchEvent) => {
    if (!tracking) return;
    tracking = false;
    if (!scrolling) return;
    scrolling = false;
    // A drag is not a tap: no click, so no focus and no keyboard.
    if (event.cancelable) event.preventDefault();
    // Keep going after a flick, slowing down, as a native list does.
    let speed = velocity;
    const step = () => {
      if (Math.abs(speed) < MOMENTUM_STOP_SPEED || !enabled()) {
        momentumFrame = null;
        return;
      }
      scrollBy(speed * FRAME_MS);
      speed *= MOMENTUM_DECAY;
      momentumFrame = requestAnimationFrame(step);
    };
    momentumFrame = requestAnimationFrame(step);
  };

  const onTouchCancel = () => {
    tracking = false;
    scrolling = false;
  };

  // Not passive: a drag must be able to stop the page from scrolling.
  const options = { passive: false } as const;
  element.addEventListener("touchstart", onTouchStart, options);
  element.addEventListener("touchmove", onTouchMove, options);
  element.addEventListener("touchend", onTouchEnd, options);
  element.addEventListener("touchcancel", onTouchCancel);

  return () => {
    stopMomentum();
    element.removeEventListener("touchstart", onTouchStart);
    element.removeEventListener("touchmove", onTouchMove);
    element.removeEventListener("touchend", onTouchEnd);
    element.removeEventListener("touchcancel", onTouchCancel);
  };
}

/** How far a finger moves before a tap becomes a scroll. */
const TOUCH_SLOP_PX = 8;
const FRAME_MS = 16;
const MOMENTUM_DECAY = 0.95;
const MOMENTUM_STOP_SPEED = 0.05;
