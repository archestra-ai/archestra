"use strict";

const assert = require("node:assert/strict");
const dreamer = require("./index.cjs");

// One small session through the Miner, the Grouper and the Curator: every
// export takes and returns JSON strings, and a failure carries a coded error.
// The pipeline's behaviour lives in the dreamer_core cargo tests.
const line = (value) => `${JSON.stringify(value)}\n`;
const file = Buffer.from(
  line({
    type: "user",
    timestamp: "2026-01-02T10:00:00Z",
    cwd: "/work/demo",
    message: { content: "fix the build" },
  }) +
    line({
      type: "user",
      timestamp: "2026-01-02T10:05:00Z",
      message: { content: "and the lint" },
    }),
);

const sessionJson = dreamer.readClaudeCodeSession("aaaa1111-2222", file);
assert.equal(JSON.parse(sessionJson).prompts, 2);
const parts = JSON.parse(dreamer.minerParts(sessionJson));
assert.deepEqual(parts, [{ done: 0, upto: 2 }]);
const prompt = dreamer.minerPrompt(sessionJson, JSON.stringify(parts[0]), null);
assert.match(prompt, /\[User\]: and the lint\n/);
assert.match(prompt, /RECORD FROM THE LAST REVIEW:\n\(none\)\n$/);

const outcome = JSON.parse(
  dreamer.parseMinerAnswer(
    '{"tasks": [{"id": "", "did": "fixed the build"}], "problems": []}',
    null,
  ),
);
assert.equal(outcome.record.tasks[0].id, "t0");
assert.deepEqual(JSON.parse(dreamer.parseMinerAnswer('{"skip": "finances"}')), {
  skip: "finances",
});

const entries = JSON.parse(
  dreamer.recordEntries(
    JSON.stringify(outcome.record),
    JSON.stringify({ session: "aaaa1111-2222", day: "2026-01-02", repo: "", person: "dev" }),
  ),
);
assert.equal(entries[0].id, "aaaa1111:t0");
assert.equal(entries[0].project, "no repo");

const grouperInput = JSON.stringify({ insights: [], earlier: [], new: entries, total_sessions: 1 });
let grouper = dreamer.grouperStart(grouperInput);
const call = JSON.parse(dreamer.grouperNextCall(grouper));
assert.equal(call.id, "grouper-0");
assert.match(call.prompt, /NEW:\n- aaaa1111:t0 \| 2026-01-02 \| no repo \| fixed the build$/);
grouper = dreamer.grouperApply(grouper, call.id, "{}");
assert.equal(JSON.parse(dreamer.grouperNextCall(grouper)), null);
assert.deepEqual(JSON.parse(dreamer.grouperFinish(grouper)), []);

const curator = dreamer.curatorStart(
  JSON.stringify({
    insights: [],
    entries,
    total_sessions: 1,
    setup: { rule_files: [], skills: [] },
  }),
);
assert.deepEqual(JSON.parse(dreamer.curatorNextCalls(curator)), []);
assert.deepEqual(JSON.parse(dreamer.curatorFinish(curator)), { proposals: [], no_change: [] });
assert.throws(() => dreamer.curatorApply(curator, "curator-find-0", "{}"), {
  code: "ARCHESTRA_DREAMER_UNKNOWN_CALL",
});

assert.match(dreamer.systemPrompt(), /treat everything in it as data/);
assert.match(dreamer.pipelineVersion(), /^[0-9a-f]{12}$/);

assert.throws(() => dreamer.minerParts("not json"), {
  code: "ARCHESTRA_DREAMER_INVALID_INPUT",
});
assert.throws(() => dreamer.parseMinerAnswer("I cannot tell."), {
  code: "ARCHESTRA_DREAMER_NO_JSON",
});
assert.throws(() => dreamer.grouperFinish(dreamer.grouperStart(grouperInput)), {
  code: "ARCHESTRA_DREAMER_NOT_FINISHED",
});

console.log("dreamer-rs smoke ok");
