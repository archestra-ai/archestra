/**
 * Records the coverage map's input (see coverage-map.ts) when
 * ARCHESTRA_TEST_COVERAGE_MAP names an output file: the nightly full run sets
 * it, every other run leaves this file inert. It is the first setup file of
 * every project, so its top level runs before the other setup files and the
 * test file load their modules, and its beforeAll runs before theirs.
 *
 * Function coverage (no block counts) from this worker's V8 profiler: each
 * take returns what ran since the previous take and resets the counters.
 */
import { appendFileSync } from "node:fs";
import type { Profiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { afterAll, beforeAll, expect } from "vitest";
import type { CoverageRecord } from "./coverage-map";

const output = process.env.ARCHESTRA_TEST_COVERAGE_MAP;

if (output) {
  const state = globalThis as { __archestraCoverageSession?: Session };
  const session = await coverageSession(state);
  // Whatever ran between test files (the previous file's teardown) belongs to
  // no test.
  await session.post("Profiler.takePreciseCoverage");
  let loaded: string[] = [];

  beforeAll(async () => {
    // Module loading for this file: setup files, the test file's imports.
    loaded = executedFunctions(
      (await session.post("Profiler.takePreciseCoverage")).result,
    );
  });

  afterAll(async () => {
    const ran = executedFunctions(
      (await session.post("Profiler.takePreciseCoverage")).result,
    );
    const testPath = expect.getState().testPath;
    if (!testPath) return;
    const record: CoverageRecord = {
      test: testPath.replace(/^.*\/platform\/backend\//, ""),
      ran,
      loaded,
    };
    appendFileSync(output, `${JSON.stringify(record)}\n`);
  });
}

async function coverageSession(state: {
  __archestraCoverageSession?: Session;
}): Promise<Session> {
  if (state.__archestraCoverageSession) return state.__archestraCoverageSession;
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", {
    callCount: true,
    detailed: false,
  });
  state.__archestraCoverageSession = session;
  return session;
}

/** "file#name" for each backend or shared function with a call. */
function executedFunctions(scripts: Profiler.ScriptCoverage[]): string[] {
  const out = new Set<string>();
  for (const script of scripts) {
    const path = script.url.replace(/[?#].*$/, "");
    const match = path.match(
      /\/platform\/((?:backend\/src|shared)\/.+\.tsx?)$/,
    );
    if (!match || /\.test\.tsx?$/.test(path) || path.includes("/src/test/")) {
      continue;
    }
    const length = Math.max(
      ...script.functions.map((fn) => fn.ranges[0].endOffset),
    );
    for (const fn of script.functions) {
      const range = fn.ranges[0];
      if (range.count === 0) continue;
      // The module body and the module runner's wrapper around it: anonymous
      // functions spanning the whole script.
      if (
        fn.functionName === "" &&
        range.endOffset - range.startOffset >= length * 0.9
      ) {
        continue;
      }
      out.add(`${match[1]}#${fn.functionName}`);
    }
  }
  return [...out];
}
