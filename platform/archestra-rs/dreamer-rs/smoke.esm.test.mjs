// The backend reaches the addons through an ESM dynamic `import()` and a named
// destructure. The CJS smoke (`require`) does not exercise that interop path,
// so this mirrors it: the named exports must be exposed to ESM (via
// cjs-module-lexer) and callable.
import assert from "node:assert/strict";

const { minerParts, grouperNextCall, curatorStart, pipelineVersion } = await import("./index.cjs");

assert.equal(typeof minerParts, "function");
assert.equal(typeof curatorStart, "function");
assert.match(pipelineVersion(), /^[0-9a-f]{12}$/);

// The bindings are reachable via ESM interop and surface the coded error body.
assert.throws(() => minerParts("{}"), { code: "ARCHESTRA_DREAMER_INVALID_INPUT" });
assert.throws(() => grouperNextCall("[]"), { code: "ARCHESTRA_DREAMER_INVALID_INPUT" });

console.log("dreamer-rs esm smoke ok");
