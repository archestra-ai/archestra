import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeTerminal } from "./exec-terminal.utils";

function fakeTerminal(mouseTrackingMode: string, element?: HTMLElement) {
  const order: string[] = [];
  const onMouseUp = () => order.push("mouseup");
  document.addEventListener("mouseup", onMouseUp);
  cleanups.push(() => document.removeEventListener("mouseup", onMouseUp));
  return {
    order,
    terminal: {
      element,
      modes: { mouseTrackingMode },
      dispose: vi.fn(() => order.push("dispose")),
    },
  };
}

/**
 * The `mouseup` listeners xterm keeps on the document. jsdom measures no
 * character size, so a leftover listener cannot throw here as it does in a
 * browser; the test checks that none is left instead.
 */
function trackDocumentMouseUpListeners() {
  const live = new Set<EventListenerOrEventListenerObject>();
  const add = document.addEventListener.bind(document);
  const remove = document.removeEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation(
    (type, listener, options) => {
      if (type === "mouseup" && listener) live.add(listener);
      add(type, listener, options);
    },
  );
  vi.spyOn(document, "removeEventListener").mockImplementation(
    (type, listener, options) => {
      if (type === "mouseup" && listener) live.delete(listener);
      remove(type, listener, options);
    },
  );
  cleanups.push(() => {
    for (const listener of live) remove("mouseup", listener);
  });
  return live;
}

async function openMouseTrackingTerminal(container: HTMLElement) {
  const terminal = new Terminal();
  terminal.open(container);
  // DECSET 1002: report presses, releases and drags, as tmux asks for.
  await new Promise<void>((resolve) => terminal.write("\x1b[?1002h", resolve));
  return terminal;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("disposeTerminal", () => {
  it("releases the mouse before disposing a terminal that tracks it", () => {
    const element = document.createElement("div");
    document.body.append(element);

    const { terminal, order } = fakeTerminal("drag", element);
    disposeTerminal(terminal);

    // The release reaches the document, where xterm's leftover listener is.
    expect(order).toEqual(["mouseup", "dispose"]);
  });

  it("releases the mouse of a terminal already removed from the page", () => {
    const element = document.createElement("div");

    const { terminal, order } = fakeTerminal("drag", element);
    disposeTerminal(terminal);

    expect(order).toEqual(["mouseup", "dispose"]);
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

  it.each([
    ["while it is on the page", false],
    ["after it left the page, as on unmount", true],
  ])(
    "leaves no xterm listener on the document when disposed mid-press %s",
    async (_, detachFirst) => {
      const live = trackDocumentMouseUpListeners();
      const container = document.createElement("div");
      document.body.append(container);
      const terminal = await openMouseTrackingTerminal(container);

      container
        .querySelector(".xterm-screen")
        ?.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, buttons: 1 }),
        );
      expect(live.size).toBe(1);

      if (detachFirst) container.remove();
      disposeTerminal(terminal);

      expect(live.size).toBe(0);
    },
  );
});
