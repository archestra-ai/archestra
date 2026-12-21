// The backend reaches the addons through an ESM dynamic `import()` and a named
// destructure. The CJS smoke (`require`) does not exercise that interop path,
// so this mirrors it: every named export must be exposed to ESM (via
// cjs-module-lexer) and callable with the coded error body crossing over.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const mod = await import("./index.cjs");
const cjsKeys = Object.keys(createRequire(import.meta.url)("./index.cjs")).sort();
const esmKeys = Object.keys(mod)
  .filter((k) => k !== "default" && k !== "module.exports")
  .sort();
assert.deepEqual(esmKeys, cjsKeys, "every CJS export is a named ESM export");

// Invoke each one: infallible exports return a value, fallible ones taking
// JSON refuse a non-JSON argument with the coded error.
const infallible = {
  runLimits:[],
  landedExcerpt:["text"],
  defaultThresholds: [],
  minerConcurrency: [],
  grouperConcurrency: [],
  sinkLedgerNew: [],
  pipelineVersion: [],
  minerVersion: [],
  decisionSpec: [],
  curatorAgentSystemPrompt: ["repo"],
  frozenTargetHash: ["text"],
  sinkPath: ["a", false],
  personAlias: ["user"],
  readClaudeCodeSession: ["s1", Buffer.from("")],
  parseMinerAnswer: [
    '{"tasks": []}',
    JSON.stringify({ id: "s1", cwd: "", title: "", start: null, end: null, prompts: 0, events: [] }),
    JSON.stringify({ from: 0, to: 0 }),
  ],
};
// A fallible export whose later arguments are no strings gets only its JSON.
const jsonOnly = new Set(["lanesPlan"]);
// Exports whose invalid-input test needs non-string argument types (e.g. Buffer).
const customFail = {
  afterLanes: ["not json", "[]", []],
  prepareLanes: ["not json", "[]", "[]", "{}"],
  planScopes:["not json",2],
  planCandidate: ["not json", 2],
  readClaudeCodeGzipPieces: ["s1", Buffer.from("not gzip")],
};
for (const name of esmKeys) {
  const fn = mod[name];
  assert.equal(typeof fn, "function", name);
  if (name in infallible) {
    assert.notEqual(fn(...infallible[name]), undefined, name);
    continue;
  }
  const args =
    name in customFail
      ? customFail[name]
      : jsonOnly.has(name)
        ? ["not json"]
        : ["not json", "not json", "not json"];
  assert.throws(() => fn(...args), (error) => {
    assert.match(error.code, /^ARCHESTRA_NOCTURNE_/, name);
    return true;
  });
}

console.log("nocturne-rs esm smoke ok");
