import { describe, expect, it, vi } from "vitest";
import { disposeTerminal } from "./exec-terminal.utils";

function fakeTerminal(mouseTrackingMode: string, element?: HTMLElement) {
  const order: string[] = [];
  element?.addEventListener("mouseup", () => order.push("mouseup"));
  return {
    order,
    terminal: {
      element,
      modes: { mouseTrackingMode },
      dispose: vi.fn(() => order.push("dispose")),
    },
  };
}

describe("disposeTerminal", () => {
  it("releases the mouse before disposing a terminal that tracks it", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const reachedDocument = vi.fn();
    document.addEventListener("mouseup", reachedDocument);

    const { terminal, order } = fakeTerminal("drag", element);
    disposeTerminal(terminal);

    // The release bubbles to the document, where xterm's leftover listener is.
    expect(reachedDocument).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["mouseup", "dispose"]);
    document.removeEventListener("mouseup", reachedDocument);
    element.remove();
  });

  it("only disposes a terminal that does not track the mouse", () => {
    const element = document.createElement("div");
    const { terminal, order } = fakeTerminal("none", element);
    disposeTerminal(terminal);
    expect(order).toEqual(["dispose"]);
  });

  it("only disposes a terminal that was never opened", () => {
    const { terminal, order } = fakeTerminal("any");
    disposeTerminal(terminal);
    expect(order).toEqual(["dispose"]);
  });
});
