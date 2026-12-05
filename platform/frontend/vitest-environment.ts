import { PropertySymbol } from "happy-dom";
import elementDefaultCss from "happy-dom/lib/css/declaration/computed-style/config/CSSComputedStyleElementDefault.js";
import { builtinEnvironments, type Environment } from "vitest/runtime";

/**
 * happy-dom, brought in line with what this suite was written against
 * (jsdom, as Vitest sets it up) where the two differ in ways a test cannot
 * work around by itself.
 */

// happy-dom brings its own fetch, which sends requests itself instead of
// through Node's: MSW's handlers and a test's fetch stubs would not see them
// all, and an unhandled one would reach the network. Node's own stay, as
// they do in Vitest's jsdom environment.
const NODE_GLOBALS = [
  "fetch",
  "Request",
  "Response",
  "Headers",
  "AbortController",
  "AbortSignal",
] as const;

const happyDom = builtinEnvironments["happy-dom"];

export default {
  name: "archestra-happy-dom",
  viteEnvironment: "client",
  async setup(global, options) {
    const fromNode = NODE_GLOBALS.map((key) => [key, global[key]] as const);
    const environment = await happyDom.setup(global, options);
    for (const [key, value] of fromNode) define(global, key, value);

    // An IntersectionObserver here never reports, so anything waiting on one
    // would wait forever; sendBeacon posts through happy-dom's own fetch.
    // Without them, code takes the path it has for a browser lacking them.
    delete global.IntersectionObserver;
    delete global.Navigator.prototype.sendBeacon;

    // A script that is not loaded is reported as failed. Nothing was
    // reported under jsdom, and a loader (Monaco's) turns the failure into
    // a rejected promise that no test handles.
    global.addEventListener(
      "error",
      (event: Event) => {
        if (event.target instanceof global.HTMLScriptElement)
          event.stopImmediatePropagation();
      },
      true,
    );

    // Declared on the window but never assigned; PostHog's recorder reads
    // its prototype.
    global.DOMTokenList ??= global.document.body.classList.constructor;

    // happy-dom says it is driven by automation, and analytics code
    // (PostHog) then drops every event as a bot's.
    Object.defineProperty(global.navigator, "webdriver", {
      configurable: true,
      value: false,
    });

    runFramesOnAClock(global);
    defaultInlineDisplay();
    for (const key of ["localStorage", "sessionStorage"]) {
      define(global, key, createStorage(global.Storage));
    }
    return environment;
  },
} satisfies Environment;

/**
 * happy-dom runs an animation frame as soon as the event loop turns. A
 * browser, and jsdom, wait for the next frame: code that puts work in a
 * frame so that a render lands first (moving focus to an element the render
 * creates) depends on that wait.
 */
function runFramesOnAClock(global: typeof globalThis): void {
  const { setTimeout, clearTimeout } = global;
  const frames = new Map<number, ReturnType<typeof setTimeout>>();
  let lastFrame = 0;
  global.requestAnimationFrame = (callback) => {
    const frame = ++lastFrame;
    frames.set(
      frame,
      setTimeout(() => {
        frames.delete(frame);
        callback(global.performance.now());
      }, FRAME_MS),
    );
    return frame;
  };
  global.cancelAnimationFrame = (frame) => {
    clearTimeout(frames.get(frame));
    frames.delete(frame);
  };
}

const FRAME_MS = 16;

/**
 * happy-dom lists an inline element's default style as an empty string and
 * then skips it as unset, so `display` computes to "" instead of "inline".
 * Testing Library puts a space between non-inline children when it builds
 * an accessible name: `<a><span>example/</span>policies</a>` would be named
 * "example/ policies".
 */
function defaultInlineDisplay(): void {
  const defaults = elementDefaultCss as Record<string, unknown>;
  if (typeof defaults.default !== "string") return;
  for (const [tag, css] of Object.entries(defaults)) {
    if (css === "") defaults[tag] = defaults.default;
  }
}

/**
 * happy-dom's storage copies each method onto the instance the first time it
 * is read, so `vi.spyOn(Storage.prototype, "getItem")` stops reaching it once
 * any earlier test or file in the worker has read that method. This one
 * keeps its methods on the prototype.
 */
function createStorage(Storage: { prototype: object }): Storage {
  const storage = Object.create(Storage.prototype);
  Object.defineProperty(storage, PropertySymbol.data, { value: {} });
  return storage;
}

function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
}
