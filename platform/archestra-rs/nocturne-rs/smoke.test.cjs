"use strict";

const assert = require("node:assert/strict");
const { gzipSync } = require("node:zlib");
const native = require("./index.cjs");

// Every export takes and returns JSON strings, and a failure carries a coded
// error. The pipeline's behaviour lives in the nocturne_core cargo tests; this
// checks the boundary: each export is invoked (enforced at the end) and its
// JSON round-trips through the core's types.
const called = new Set();
const nocturne = new Proxy(native, {
  get(target, name) {
    called.add(name);
    return target[name];
  },
});

// --- Miner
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

const sessionJson = nocturne.readClaudeCodeSession("aaaa1111-2222", file);
assert.equal(JSON.parse(sessionJson).prompts, 2);
const pieces = JSON.parse(nocturne.sessionPieces(sessionJson));
assert.equal(pieces.length, 1);
const gzipPieces = JSON.parse(
  nocturne.readClaudeCodeGzipPieces("aaaa1111-2222", gzipSync(file)),
);
assert.deepEqual(gzipPieces, pieces);
const pieceJson = JSON.stringify(pieces[0]);

const thresholds = nocturne.defaultThresholds();
assert.equal(JSON.parse(thresholds).min_prompts, 2);

const plan = JSON.parse(nocturne.minerPlan(pieceJson, thresholds, null));
assert.equal(plan.plan, "fresh");
assert.deepEqual(plan.part, { from: 0, to: pieces[0].events.length });
assert.equal(plan.checkpoint.miner_version, nocturne.minerVersion());
const prompt = JSON.parse(
  nocturne.minerPrompt(pieceJson, JSON.stringify(plan.part), null),
);
assert.deepEqual(Object.keys(prompt).sort(), ["system", "user"]);
assert.ok(prompt.user.includes("and the lint"));
assert.ok(!prompt.system.includes("and the lint"));
assert.deepEqual(
  JSON.parse(nocturne.minerPlan(pieceJson, null, JSON.stringify(plan.checkpoint))),
  { plan: "up_to_date" },
);
// Under raised thresholds the piece is too short, unless a triage screens pieces first.
const raised = JSON.stringify({ min_prompts: 3 });
assert.equal(JSON.parse(nocturne.minerPlan(pieceJson, raised, null)).plan, "too_short");
assert.equal(JSON.parse(nocturne.minerPlan(pieceJson, raised, null, "off")).plan, "too_short");
assert.equal(JSON.parse(nocturne.minerPlan(pieceJson, raised, null, "active")).plan, "fresh");
assert.throws(() => nocturne.minerPlan(pieceJson, raised, null, "on"), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});

// A piece whose one prompt is the session's third: only U2 is its label.
const minedPiece = JSON.stringify({
  id: "s1-c1",
  cwd: "",
  title: "",
  start: null,
  end: null,
  prompts: 1,
  events: [{ role: "user", text: "fix the build" }],
  first_prompt: 2,
});
const minedPart = JSON.stringify({ from: 0, to: 1 });
const outcome = JSON.parse(
  nocturne.parseMinerAnswer(
    '{"tasks": [{"id": "", "did": "fixed the build", "from": ["U2", "U0"]}], "problems": []}',
    minedPiece,
    minedPart,
    null,
    JSON.stringify({ task: 3, problem: 0 }),
  ),
);
assert.equal(outcome.record.tasks[0].id, "t3");
assert.deepEqual(outcome.record.tasks[0].prompts, [2]);
assert.match(outcome.record.tasks[0].content_hash, /^[0-9a-f]{64}$/);
assert.deepEqual(outcome.record.next_ids, { task: 4, problem: 0 });
assert.deepEqual(JSON.parse(nocturne.parseMinerAnswer('{"skip": "finances"}', minedPiece, minedPart)), {
  skip: "finances",
});

// --- A run: its lanes planned and asked, the one lane answered, the insights handed on
const session = { run_id: "run-1", now: "2026-01-03", thresholds: JSON.parse(thresholds) };
const task = (k) => ({ id: `t${k}`, did: "fixed the build", steps: "", contentHash: `h${k}` });
const record = (tasks) => ({
  id: "r1",
  userId: "dev",
  sessionId: "aaaa1111-2222",
  repo: "",
  day: "2026-01-02",
  tasks,
  problems: [],
  version: "v1",
});
const start = (sampled) =>
  JSON.stringify({ start: { session, stored: [], sampled, places: [], seen: [], notices: [] } });
const started = nocturne.runAdvance(start([record([task(3)])]));
const [checkpoint, ask] = JSON.parse(started.commands);
assert.equal(checkpoint, "checkpoint");
const run = JSON.parse(started.run);
assert.equal(run.stage, "grouper");
assert.deepEqual(run.sampled, ["aaaa1111:t3"]);
assert.deepEqual(run.refs["aaaa1111:t3"], { recordId: "r1", entryId: "t3", contentHash: "h3" });
assert.equal(run.plan.lanes[0].repo, "cross_repo");
assert.equal(ask.ask.call.id, `grouper:${run.plan.lanes[0].id}:0`);
assert.deepEqual(Object.keys(ask.ask.call.prompt).sort(), ["system", "user"]);
const answered = (call, text) => JSON.stringify({ answered: { call, text } });
// An answer with no JSON object is asked once more.
const again = nocturne.runAdvance(answered(ask.ask.call.id, "No."), started.run, started.memo);
assert.equal(JSON.parse(again.commands)[0].ask.again, "no_json");
const grouped = nocturne.runAdvance(answered(ask.ask.call.id, "{}"), again.run, again.memo);
assert.deepEqual(JSON.parse(grouped.commands), ["checkpoint"]);
assert.deepEqual(JSON.parse(grouped.run).insights, []);
assert.equal(JSON.parse(grouped.run).stage, "curator");
assert.throws(() => nocturne.runAdvance(answered("grouper:x:0", "{}"), started.run, started.memo), {
  code: "ARCHESTRA_NOCTURNE_UNKNOWN_CALL",
});
// More unseen entries than one call takes: the texts to embed, whose vectors travel packed
// beside the JSON, here from a view into a larger buffer: two topics by parity of the entry,
// so each lane is one topic.
const many = Array.from({ length: 121 }, (_, k) => task(k));
const pooled = nocturne.runAdvance(start([record(many)]));
const { items } = JSON.parse(pooled.commands)[0].embed;
assert.equal(items.length, 121);
assert.deepEqual(items[0], { ...items[0], id: { unseen: "aaaa1111:t0" }, record: "r1" });
const backing = new Float32Array(1 + 121 * 2);
const packed = backing.subarray(1);
many.forEach((_, k) => packed.set(k % 2 === 0 ? [1, 0] : [0, 1], k * 2));
const embeddedEvent = JSON.stringify({
  embedded: { items: items.map(({ id }) => ({ id, len: 2 })) },
});
const embedded = JSON.parse(nocturne.runAdvance(embeddedEvent, null, pooled.memo, packed).run);
const topicOf = (id) => Number(id.split(":t")[1]) % 2;
assert.equal(embedded.plan.lanes.length, 2);
for (const lane of embedded.plan.lanes) {
  assert.equal(new Set(lane.unseen.map(topicOf)).size, 1);
}
// Values that do not match the items they name are refused.
assert.throws(() => nocturne.runAdvance(embeddedEvent, null, pooled.memo, new Float32Array(3)), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});
// An insight too large for a call on its own fails the run with what a person reads.
const hugeInsight = {
  id: "huge",
  what: "huge",
  kind: "problem",
  description: "x".repeat(400_000),
  quotes: [],
  entries: [{ recordId: "r0", entryId: "p0" }],
};
const huge = nocturne.runAdvance(
  JSON.stringify({
    start: {
      session,
      stored: [hugeInsight],
      sampled: [record([task(3)])],
      places: [{ id: "r0", canonicalRepo: null, day: "2026-01-02" }],
      seen: [],
      notices: [],
    },
  }),
);
const failed = nocturne.runAdvance(JSON.stringify({ embedded: { items: [] } }), null, huge.memo);
assert.match(JSON.parse(failed.commands)[0].fail.message, /too long to fit in a single grouping request/);

// --- Corpus, weight, eligibility
const REPO = "github.com/archestra-ai/archestra";
const friction = { tool_errors: 1, user_interruptions: 1 };
const facts = (key, owner, day) => ({
  key,
  owner,
  day,
  canonical_repo: REPO,
  skipped: false,
  task_only: false,
  friction,
  failures: [],
  recovered: 0,
});
const [answer] = JSON.parse(
  nocturne.corpusEvaluate(
    JSON.stringify({
      pieces: [facts("a1", "alice", "2026-12-10"), facts("b1", "bob", "2026-12-14")],
      now: "2026-12-16",
      queries: [{ scope: { repo: REPO }, citations: ["a1", "zz"] }],
    }),
  ),
);
assert.deepEqual(answer.support, { supporting: 1, eligible: 2 });
assert.equal(answer.stats.users, 2);
assert.deepEqual(answer.frictions, [friction]);

const weighed = JSON.parse(
  nocturne.weigh(
    JSON.stringify({
      support: { supporting: 3, eligible: 20 },
      distinct_users: 2,
      distinct_days: 3,
      age_days: 2,
      frictions: [friction],
    }),
  ),
);
assert.ok(weighed.weight > 0 && weighed.weight <= 1);
assert.ok(Number.isInteger(weighed.budget_tokens));
assert.deepEqual(
  JSON.parse(
    nocturne.eligibility(
      JSON.stringify({
        repo: { bound: { uploaders: 2 } },
        workflow: "repo_scoped",
        distinct_users: 2,
        distinct_days: 3,
        weight: weighed.weight,
        dismissal: "active",
        team_people: 2,
      }),
    ),
  ),
  { eligible: "team" },
);
assert.throws(() => nocturne.weigh("{}"), { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" });

// --- Sink: resolve, then submit against the returned base
const SKILL = ".agents/skills/archestra-merge-queue/SKILL.md";
const live = (owner, day) => ({
  owner,
  day,
  repo: "git@github.com:archestra-ai/archestra.git",
  friction,
});
const context = {
  org: "org-1",
  run_day: "2026-12-16",
  citations: {
    a1: live("alice", "2026-12-10"),
    a2: live("alice", "2026-12-12"),
    b1: live("bob", "2026-12-14"),
  },
  insights: { "i-1": ["a1", "a2", "b1"] },
  insight_problems: { "i-1": ["b1"] },
  corpus: { eligible_pieces: 20, uploaders: 2 },
  weight: {},
  batch_budget_tokens: 600,
  checkout: {
    repo: REPO,
    files: ["AGENTS.md", "README.md", SKILL],
    rule_files: ["AGENTS.md"],
    skills: [SKILL],
    skill_roots: [".agents/skills"],
    facts: ["pnpm enqueue"],
  },
  frozen: [
    {
      destination: { kind: "repo", repo: REPO, path: SKILL },
      text: "# Merge queue\n\n1. Open the PR.\n2. Wait for CI.\n",
      hash: "h-skill",
    },
  ],
};
const target = { kind: "repo_skill", repo: REPO, skill_path: SKILL };
const citations = ["a1", "a2", "b1"];
const ledger = JSON.parse(nocturne.sinkLedgerNew());
assert.deepEqual(ledger, { targets: [] });
const sink = (name, request) =>
  JSON.parse(nocturne[name](JSON.stringify({ ledger, context, team_people: 2, ...request })));
const { resolved } = sink("sinkResolve", { target, citations });
assert.equal(resolved.audience, "team");
const draft = {
  change: "skill_edit",
  target,
  edits: [
    {
      replace: {
        anchor: "2. Wait for CI.\n",
        with: "2. Wait for CI.\n3. Run `pnpm enqueue`.\n",
      },
    },
  ],
  citations,
  grounding: [{ kind: "skill", value: "archestra-merge-queue" }],
  insight_ids: ["i-1"],
  rationale: "seen three times",
};
const submitted = sink("sinkSubmit", { draft, receipt: { file: { resolved } } });
assert.match(submitted.routed.fingerprint, /^[0-9a-f]{64}$/);
assert.match(submitted.routed.intent_key, /^[0-9a-f]{64}$/);
assert.equal(submitted.ledger.targets.length, 1);
const ungrounded = sink("sinkSubmit", { draft: { ...draft, grounding: [] }, receipt: { file: { resolved } } });
assert.equal(ungrounded.rejected.code, "no_grounding");
assert.deepEqual(ungrounded.ledger, ledger);
assert.equal(sink("sinkResolve", { target, citations: [] }).abstain.code, "no_citations");

// --- Later edits: blame's porcelain of a routed draft's lines
const blamed = `${"a".repeat(40)} 1 1 1\ncommitter-time 1772411400\nfilename AGENTS.md\n\trule\n`;
const laterEdit = (evidence_day, porcelain) =>
  JSON.parse(
    nocturne.laterEditCheck(
      JSON.stringify({ evidence_day, shallow: [], blames: [{ path: "AGENTS.md", porcelain }] }),
    ),
  );
assert.equal(laterEdit("2026-03-01", blamed).code, "touched_lines_edited_after_evidence");
assert.equal(laterEdit("2026-03-02", blamed), null);
assert.equal(laterEdit("2026-01-01", null), null);
// A host that does not say which pieces hold problems is refused, not trusted.
const { insight_problems: _, ...unknownProblems } = context;
assert.throws(
  () =>
    nocturne.sinkResolve(
      JSON.stringify({ ledger, context: unknownProblems, team_people: 2, target, citations }),
    ),
  { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" },
);

// --- Checkout index, base path and grounding lookups
const index = JSON.parse(
  nocturne.checkoutIndex(
    JSON.stringify({
      repo: REPO,
      files: [
        { path: "AGENTS.md" },
        { path: "CLAUDE.md", link: "AGENTS.md" },
        { path: "README.md" },
        { path: SKILL },
      ],
    }),
  ),
);
assert.deepEqual(index.checkout.rule_files, ["AGENTS.md"]);
assert.deepEqual(index.checkout.symlinks, { "CLAUDE.md": "AGENTS.md" });
assert.deepEqual(index.checkout.skill_roots, [".agents/skills"]);
assert.deepEqual(index.docs, [SKILL, "AGENTS.md", "README.md"]);
assert.equal(
  JSON.parse(
    nocturne.checkoutBasePath(
      JSON.stringify({
        checkout: index.checkout,
        target: { kind: "repo_file", repo: REPO, rel_path: "CLAUDE.md" },
      }),
    ),
  ),
  "AGENTS.md",
);
assert.deepEqual(
  JSON.parse(
    nocturne.groundingLookups(
      JSON.stringify([
        { kind: "command", value: "`pnpm enqueue`" },
        { kind: "path", value: "./AGENTS.md" },
      ]),
    ),
  ).map(({ value }) => value),
  // Paths and skills are looked up in the docs as well, in one spelling.
  ["AGENTS.md", "pnpm enqueue"],
);

// --- Curator evidence files
const evidenceInput = JSON.stringify({
  insights: [
    {
      id: "i-1",
      kind: "chore",
      what: "releases",
      description: "how a release goes",
      quotes: [{ entry: "aaaa1111:t3", piece: "a1", text: "fixed the build" }],
      entries: [
        {
          id: "aaaa1111:t3",
          piece: "a1",
          session: "aaaa1111-2222-c1",
          owner: "dev",
          kind: "task",
          text: "fixed the build",
          quote: "",
          needed: "",
          skill: "",
          day: "2026-01-02",
        },
      ],
    },
  ],
  pieces: [{ piece: "a1", day: "2026-01-02", owner: "dev", record: outcome.record }],
});
const evidenceJson = nocturne.evidenceFiles(evidenceInput);
const rendered = JSON.parse(evidenceJson);
assert.deepEqual(
  rendered.files.map(({ path }) => path),
  ["i-1.md", "pieces/a1.md"],
);
assert.equal(rendered.index[0].evidence_file, "/evidence/i-1.md");
assert.equal(rendered.index[0].evidence_lines, rendered.files[0].lines);
assert.deepEqual([rendered.index[0].sessions, rendered.index[0].pieces], [1, 1]);
assert.equal(nocturne.evidenceFiles(evidenceInput), evidenceJson);

const indexed = JSON.parse(evidenceJson).index[0];
const brief = JSON.parse(
  nocturne.curatorBrief(
    JSON.stringify([
      { ...indexed, insight_id: "light", weight: 1, budget_tokens: 5 },
      { ...indexed, insight_id: "heavy", weight: 2, budget_tokens: 5 },
    ]),
  ),
);
assert.deepEqual(brief.insights.map((insight) => insight.insight_id), ["heavy", "light"]);
assert.match(brief.index, /^# Evidence Index \(2 insights/);

// --- Applying edits: each anchor on the file as it is, not on another edit's text
const applyEdits = (file, edits) => JSON.parse(nocturne.applyEdits(JSON.stringify({ file, edits })));
const alphaBeta = [
  { replace: { anchor: "Alpha one", with: "Alpha Beta" } },
  { replace: { anchor: "Beta", with: "Gamma" } },
];
assert.deepEqual(applyEdits("Alpha one\nBeta two\n", alphaBeta), {
  applied: { text: "Alpha Beta\nGamma two\n", stale: [] },
});
assert.deepEqual(applyEdits("Alpha one, Beta two\n", alphaBeta), {
  rejected: { overlapping_edits: { first: 0, second: 1 } },
});

// --- Canonical repos, frozen-target hashes and person aliases
const repoCases = require("../nocturne-core/src/canonical_repo_cases.json");
const canonicalRepo = (request) => JSON.parse(nocturne.canonicalRepo(JSON.stringify(request)));
for (const { raw, expected } of repoCases) {
  assert.equal(canonicalRepo({ remote: raw }), expected, raw);
  if (expected !== null) {
    assert.equal(canonicalRepo({ canonical: expected }), expected, expected);
  }
}
// A stored value is checked, not parsed again: a raw remote or another spelling is no value.
for (const stored of ["git@github.com:archestra-ai/archestra.git", "GitHub.com/archestra-ai/archestra"]) {
  assert.equal(canonicalRepo({ canonical: stored }), null, stored);
}
// Expected values from Node's `createHash("sha256")`.
assert.equal(
  nocturne.frozenTargetHash("zażółć gęślą jaźń\r\n"),
  "d4e24117580060d7f62aef89f6abd1c2af797135389eef842278d4e523c01d65",
);
for (const [raw, personal, path] of [
  [" ~/a/b ", true, "~/a/b"],
  ["~/a/../b", true, null],
  ["./a/b", false, "a/b"],
  ["~/a", false, null],
]) {
  assert.equal(nocturne.sinkPath(raw, personal), path, raw);
}
assert.deepEqual(JSON.parse(nocturne.personAlias("Łukasz Ćwik 日本")), {
  pseudonym: "person-e1f639",
  display_name: "Person e1f639",
});

// --- Prompts and versions
const repoPrompt = nocturne.curatorAgentSystemPrompt("repo");
const personalPrompt = nocturne.curatorAgentSystemPrompt("personal");
assert.ok(repoPrompt.length > 0 && personalPrompt.length > 0);
assert.notEqual(repoPrompt, personalPrompt);
assert.throws(() => nocturne.curatorAgentSystemPrompt("team"), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});
assert.match(nocturne.pipelineVersion(), /^[0-9a-f]{12}$/);
assert.match(nocturne.minerVersion(), /^[0-9a-f]{12}$/);
assert.notEqual(nocturne.minerVersion(), nocturne.pipelineVersion());

// --- Coded errors
assert.throws(() => nocturne.minerPlan("not json"), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});
assert.throws(() => nocturne.parseMinerAnswer("I cannot tell.", minedPiece, minedPart), {
  code: "ARCHESTRA_NOCTURNE_NO_JSON",
});
// --- Decisions
const spec = JSON.parse(nocturne.decisionSpec());
assert.equal(spec.default_jev_model, "jev-1.16.0");
const triage = JSON.parse(
  nocturne.triagePlan(
    JSON.stringify({
      provider: "jev",
      model: spec.default_jev_model,
      render_version: "r",
      rendered: "user: hi",
      kept: null,
      may_leave_empty: true,
    }),
  ),
);
assert.equal(triage.kind, "ask");
const answers = JSON.parse(
  nocturne.parseDecisionAnswers(
    JSON.stringify({
      questions: triage.questions,
      answers: Object.fromEntries(
        Object.keys(triage.questions).map((name) => [name, { type: "noul", noul: 0.1 }]),
      ),
    }),
  ),
).answers;
const cost = { latencyMs: 1, inputTokens: 1, outputTokens: 0, costUsd: null };
const settled = JSON.parse(
  nocturne.triageSettle(
    JSON.stringify({
      identity: triage.identity,
      may_leave_empty: true,
      answer: { answered: { answers, cost } },
    }),
  ),
);
assert.equal(settled.verdict, "low_signal");
assert.throws(() => nocturne.scoreAsk("{}"), { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" });
assert.throws(
  () =>
    nocturne.scoreSettle(
      JSON.stringify({ provider: "jev", model: "m", weight: 1, answers: {}, cost }),
    ),
  { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" },
);
assert.deepEqual(
  nocturne.reviewOrder(
    JSON.stringify([
      { id: "a", weight: 0.2, review_score: null, support_pieces: 1 },
      { id: "b", weight: 0.1, review_score: 0.5, support_pieces: 1 },
    ]),
  ),
  [1, 0],
);

assert.deepEqual([...called].sort(), Object.keys(native).sort(), "every export is invoked");
console.log("nocturne-rs smoke ok");
