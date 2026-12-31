/**
 * Puts a worker's original fetch, timer, clock and `process` globals back
 * before each test file of a shared worker (`isolate: false`).
 *
 * Projects with `isolate: false` run many files in one worker, so a global a
 * file leaves replaced is what the next file's modules capture when they load.
 * Per-test restores cannot prevent this: after each file, Vitest calls
 * `vi.restoreAllMocks()`, which runs the restore of every `vi.spyOn` again,
 * including spies a test already restored (`mockRestore()` keeps them
 * registered). A spy made on `setTimeout` while fake timers were on therefore
 * puts the fake clock back after the file has finished, and timeouts never
 * fire in any later file of the worker.
 *
 * The originals are captured once per worker, before the first file changes
 * anything, and kept on `globalThis` because this module is evaluated again
 * for every file.
 */
type PristineGlobals = {
  global: Record<string, unknown>;
  process: Record<string, unknown>;
};

const PRISTINE_GLOBALS = Symbol.for("archestra.test.pristineGlobals");

const GLOBAL_NAMES = [
  "fetch",
  "Request",
  "Response",
  "Headers",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "queueMicrotask",
  "Date",
  "performance",
] as const;

const PROCESS_NAMES = ["nextTick", "hrtime"] as const;

restoreGlobals(getPristineGlobals());

// Nothing to import; this makes the file a module for the type checker.
export {};

// ===

function getPristineGlobals(): PristineGlobals {
  const store = globalThis as typeof globalThis & {
    [PRISTINE_GLOBALS]?: PristineGlobals;
  };
  store[PRISTINE_GLOBALS] ??= {
    global: pick(globalThis, GLOBAL_NAMES),
    process: pick(process, PROCESS_NAMES),
  };
  return store[PRISTINE_GLOBALS];
}

function restoreGlobals(globals: PristineGlobals): void {
  restore(globalThis, globals.global);
  restore(process, globals.process);
}

function pick(
  target: object,
  names: readonly string[],
): Record<string, unknown> {
  const record = target as Record<string, unknown>;
  return Object.fromEntries(names.map((name) => [name, record[name]]));
}

function restore(target: object, values: Record<string, unknown>): void {
  const record = target as Record<string, unknown>;
  for (const [name, value] of Object.entries(values)) {
    if (record[name] !== value) record[name] = value;
  }
}
