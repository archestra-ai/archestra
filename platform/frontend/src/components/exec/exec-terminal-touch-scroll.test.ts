import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachTerminalTouchScroll } from "./exec-terminal-touch-scroll";

describe("attachTerminalTouchScroll", () => {
  let element: HTMLDivElement;
  let screen: HTMLDivElement;
  let wheels: WheelEvent[];
  let enabled: boolean;
  let detach: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    element = document.createElement("div");
    screen = document.createElement("div");
    element.append(screen);
    document.body.append(element);
    wheels = [];
    screen.addEventListener("wheel", (event) => wheels.push(event));
    enabled = true;
    detach = attachTerminalTouchScroll({
      element,
      wheelTarget: () => screen,
      enabled: () => enabled,
    });
  });

  afterEach(() => {
    detach();
    element.remove();
    vi.useRealTimers();
  });

  it("turns a vertical drag into pixel wheel events on the screen", () => {
    touch("touchstart", 300, 0);
    const first = touch("touchmove", 280, 16);
    touch("touchmove", 250, 32);

    // 20px then 30px up: the content scrolls down by the same distance.
    expect(wheels.map((wheel) => wheel.deltaY)).toEqual([20, 30]);
    expect(wheels[0].deltaMode).toBe(WheelEvent.DOM_DELTA_PIXEL);
    expect(wheels[0].bubbles).toBe(true);
    // The page underneath stays put while the terminal scrolls.
    expect(first.defaultPrevented).toBe(true);
  });

  it("leaves a tap alone so it still focuses the terminal", () => {
    touch("touchstart", 300, 0);
    const move = touch("touchmove", 296, 16);
    const end = touch("touchend", 296, 32, []);

    expect(wheels).toHaveLength(0);
    expect(move.defaultPrevented).toBe(false);
    expect(end.defaultPrevented).toBe(false);
  });

  it("suppresses the click after a drag and keeps scrolling after a flick", () => {
    touch("touchstart", 300, 0);
    touch("touchmove", 260, 16);
    const end = touch("touchend", 260, 32, []);
    expect(end.defaultPrevented).toBe(true);

    const afterDrag = wheels.length;
    vi.advanceTimersByTime(200);
    expect(wheels.length).toBeGreaterThan(afterDrag);
    expect(wheels.slice(afterDrag).every((wheel) => wheel.deltaY > 0)).toBe(
      true,
    );
  });

  it("does nothing in Select text mode", () => {
    enabled = false;
    touch("touchstart", 300, 0);
    const move = touch("touchmove", 200, 16);

    expect(wheels).toHaveLength(0);
    expect(move.defaultPrevented).toBe(false);
  });

  it("ignores two-finger gestures", () => {
    touch("touchstart", 300, 0, [300, 320]);
    touch("touchmove", 200, 16, [200, 220]);

    expect(wheels).toHaveLength(0);
  });

  it("stops listening once detached", () => {
    detach();
    touch("touchstart", 300, 0);
    touch("touchmove", 200, 16);

    expect(wheels).toHaveLength(0);
  });

  function touch(
    type: "touchstart" | "touchmove" | "touchend",
    clientY: number,
    timeStamp: number,
    fingers: number[] = [clientY],
  ): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", {
      value: fingers.map((y) => ({ clientX: 40, clientY: y })),
    });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    element.dispatchEvent(event);
    return event;
  }
});
