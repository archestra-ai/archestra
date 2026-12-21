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

const entries = JSON.parse(
  nocturne.recordEntries(
    JSON.stringify(outcome.record),
    JSON.stringify({ session: "aaaa1111-2222", day: "2026-01-02", repo: "", person: "dev" }),
  ),
);
assert.equal(entries[0].id, "aaaa1111:t3");
assert.equal(entries[0].content_hash, outcome.record.tasks[0].content_hash);

// --- Grouper: plan the lanes, run the one lane, reconcile
const lanesOutcome = nocturne.lanesPlan(
  JSON.stringify({ unseen: entries, earlier: [], insights: [], now: "2026-01-03" }),
);
const planned = JSON.parse(lanesOutcome).plan;
const lanePlan = JSON.stringify(planned);
const lanes = planned.lanes;
assert.equal(lanes.length, 1);
assert.equal(lanes[0].repo, "cross_repo");
assert.deepEqual(lanes[0].unseen, [entries[0].id]);
// More unseen entries than one call takes: the first pass asks for the texts to embed, the
// final pass without any vector splits them by id.
const many = Array.from({ length: 121 }, (_, k) => ({ ...entries[0], id: `aaaa1111:t${k}` }));
const firstPass = JSON.parse(
  nocturne.lanesPlan(JSON.stringify({ unseen: many, earlier: [], insights: [], now: "2026-01-03" })),
);
assert.equal(firstPass.embeddings_required.length, 121);
assert.deepEqual(firstPass.embeddings_required[0].id, { unseen: "aaaa1111:t0" });
const finalPass = JSON.parse(
  nocturne.lanesPlan(
    JSON.stringify({
      unseen: many,
      earlier: [],
      insights: [],
      now: "2026-01-03",
      embeddings: { final: [] },
    }),
  ),
);
assert.equal(finalPass.plan.lanes.length, 2);
assert.equal(finalPass.plan.lanes.flatMap((lane) => lane.unseen).length, 121);
// The final pass's vectors travel packed beside the JSON, here from a view into a larger
// buffer: two topics by parity of the entry, so each lane is one topic.
const backing = new Float32Array(1 + 121 * 2);
const packed = backing.subarray(1);
many.forEach((_, k) => packed.set(k % 2 === 0 ? [1, 0] : [0, 1], k * 2));
const embedded = JSON.parse(
  nocturne.lanesPlan(
    JSON.stringify({
      unseen: many,
      earlier: [],
      insights: [],
      now: "2026-01-03",
      embeddings: { final: many.map(({ id }) => ({ id: { unseen: id }, len: 2 })) },
    }),
    packed,
  ),
);
const topicOf = (id) => Number(id.split(":t")[1]) % 2;
assert.equal(embedded.plan.lanes.length, 2);
for (const lane of embedded.plan.lanes) {
  assert.equal(new Set(lane.unseen.map(topicOf)).size, 1);
}
// Values that do not match the items they name are refused.
assert.throws(
  () =>
    nocturne.lanesPlan(
      JSON.stringify({
        unseen: many,
        earlier: [],
        insights: [],
        now: "2026-01-03",
        embeddings: { final: [{ id: { unseen: many[0].id }, len: 2 }] },
      }),
      new Float32Array(3),
    ),
  { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" },
);

// An insight too large for a call on its own fails the plan with its own code.
assert.throws(
  () =>
    nocturne.lanesPlan(
      JSON.stringify({
        unseen: entries,
        earlier: [],
        insights: [
          {
            id: "huge",
            canonical_repo: null,
            newest_day: "2026-01-02",
            kind: "problem",
            what: "huge",
            description: "x".repeat(400_000),
            entries: 1,
          },
        ],
        now: "2026-01-03",
        embeddings: { final: [] },
      }),
    ),
  { code: "ARCHESTRA_NOCTURNE_LANE_TOO_LARGE" },
);

let grouper = nocturne.grouperStart(
  JSON.stringify({
    lane: lanes[0].id,
    insights: [],
    secondary_insights: [],
    members: [],
    earlier: [],
    unseen: entries,
  }),
);
const call = JSON.parse(nocturne.grouperNextCall(grouper));
assert.equal(call.id, `grouper:${lanes[0].id}:0`);
assert.deepEqual(Object.keys(call.prompt).sort(), ["system", "user"]);
grouper = nocturne.grouperApply(grouper, call.id, "{}");
assert.equal(JSON.parse(nocturne.grouperNextCall(grouper)), null);
const laneOutput = JSON.parse(nocturne.grouperFinish(grouper));
assert.deepEqual(laneOutput, { lane: lanes[0].id, insights: [], entries: {} });
assert.deepEqual(
  JSON.parse(nocturne.lanesReconcile(lanePlan, JSON.stringify([laneOutput]), thresholds)),
  [],
);
assert.throws(() => nocturne.lanesReconcile(lanePlan, "[]"), {
  code: "ARCHESTRA_NOCTURNE_LANES",
});
const consolidateItems = JSON.stringify([
  { id: "i-1", existing: true, kind: "problem", what: "flaky test", description: "d1", entries_count: 3 },
  { id: "i-2", existing: false, kind: "problem", what: "flaky test dup", description: "d2", entries_count: 2 },
]);
const consolidateCall = JSON.parse(nocturne.grouperConsolidateCall(consolidateItems));
assert.equal(consolidateCall.id, "grouper:consolidate:0");
assert.deepEqual(
  JSON.parse(nocturne.grouperConsolidateApply(consolidateItems, '{"merges": [{"keep": "C1", "drop": ["C2"]}]}')),
  [{ keep: "i-1", drop: "i-2" }],
);

// A Grouper state persisted by the v1 pipeline is refused with a coded error,
// so the host starts the stage again instead of resuming a mixed state.
const legacyGrouper =
  '{"entries":{"aaaa1111:t0":{"id":"aaaa1111:t0","kind":"task","session":"aaaa1111-2222","day":"2026-01-01","repo":"","project":"no repo","person":"dev","text":"released","quote":"","needed":"","skill":""}},"insights":[{"id":"I001","what":"releases","entries":["aaaa1111:t0"]}],"batches":[["bbbb1111:t0"]],"done":0,"total_sessions":2,"last_id":1,"thresholds":{"min_prompts":2,"min_minutes":1,"insight_sessions":2,"team_people":2}}';
assert.throws(() => nocturne.grouperNextCall(legacyGrouper), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});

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
assert.throws(
  () =>
    nocturne.grouperFinish(
      nocturne.grouperStart(
        JSON.stringify({
          lane: "x#e",
          insights: [],
          secondary_insights: [],
          members: [],
          earlier: [],
          unseen: entries,
        }),
      ),
    ),
  { code: "ARCHESTRA_NOCTURNE_NOT_FINISHED" },
);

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

assert.deepEqual(JSON.parse(nocturne.windowInsights(JSON.stringify({since:"2026-01-01",entries:[],insights:[]}))),[]);
assert.deepEqual(JSON.parse(nocturne.planScopes(JSON.stringify({now:"2026-01-01",window:{days:90},pieces:[],insights:[]}),1)),[]);
assert.equal(JSON.parse(nocturne.runLimits()).agent_turns,200);
assert.equal(nocturne.landedExcerpt("  one   two "),"one two");
assert.deepEqual(JSON.parse(nocturne.planFeedback(JSON.stringify({repo:null,owner:null,handoffs_only:null,labels:[]}))),{insights:[],dismissals:[]});
assert.deepEqual(JSON.parse(nocturne.scopeLedger(JSON.stringify({kind:"merge",ledgers:[]}))),{targets:[]});
assert.deepEqual(JSON.parse(nocturne.assignNames(JSON.stringify({reserved:[],names:["a:p0","a:p0"]}))),["a:p0","a~2:p0"]);
const sample=[{link:"a",hash:"0"}];
assert.deepEqual(JSON.parse(nocturne.partitionSample(JSON.stringify({grouped:[],seen:[],sample}))),{unseen:[0],earlier:[]});
assert.deepEqual(JSON.parse(nocturne.rememberEntries("[]",JSON.stringify(sample))),["a:0"]);
assert.deepEqual(JSON.parse(nocturne.afterTriage(JSON.stringify({verdict:{verdict:"private"},next_ids:{task:0,problem:0}}))),{command:"withdraw"});
const ownerBinding=(cited)=>JSON.parse(nocturne.bindTarget(JSON.stringify({target:{kind:"personal_rule"},owner:null,repo:null,cited})));
assert.deepEqual(ownerBinding(["one","one"]),{kind:"personal_rule",owner:"one"});
assert.match(ownerBinding(["one","two"]),/^foreign_evidence/);
const advance = (command, event) =>
  JSON.parse(nocturne.advanceRun(JSON.stringify(command), JSON.stringify(event)));
assert.deepEqual(advance({ kind: "open" }, { kind: "insights", count: 0 }),
  { kind: "score", notice: null });
assert.throws(() => advance({ kind: "prepare" }, { kind: "published" }), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});
const failed = { kind: "failed", personal: true, reason: "timeout" };
const finish = (scopes) =>
  JSON.parse(nocturne.finishCuration(JSON.stringify(scopes)));
assert.equal(finish([]).kind, "none");
assert.equal(finish([failed]).kind, "failed");
assert.deepEqual(finish([failed, failed, { kind: "done" }]), {
  kind: "some",
  message:
    "The curator could not finish 2 of 3 parts: 2 personal parts: timeout",
});

// Shared stage decisions exercise the same wire as the hosted runner.
const submission = {
  handoff: true,
  personal: true,
  handed_off: false,
  pending: null,
  proposed: null,
};
const check = () =>
  JSON.parse(nocturne.checkSubmission(JSON.stringify(submission)));
assert.equal(check().command, "check_pending");
submission.pending = false;
assert.equal(check().command, "check_fingerprint");
submission.proposed = true;
assert.equal(check().code, "duplicate_proposal");
const rejectMiner=(retried,failure)=>JSON.parse(nocturne.minerRejected(JSON.stringify({retried,failure}))).kind;
assert.equal(rejectMiner(false,"no_json"),"retry");
assert.equal(rejectMiner(true,"no_json"),"skip_session");
assert.equal(rejectMiner(false,"provider"),"skip_session");
assert.equal(nocturne.minerConcurrency(), 20);
assert.equal(nocturne.grouperConcurrency(), 12);
const review = (checkpoint) =>
  JSON.parse(
    nocturne.reviewPiece(
      pieceJson,
      JSON.stringify({
        checkpoint,
        thresholds: JSON.parse(thresholds),
        record: null,
        triage: "off",
        floor: { task: 3, problem: 4 },
      }),
    ),
  );
assert.deepEqual(review(null).prompt, prompt);
assert.deepEqual(review(null).floor, { task: 3, problem: 4 });
assert.equal(review(plan.checkpoint).command, "reuse");
const assigned = JSON.parse(
  nocturne.assignEntries(
    JSON.stringify({
      before: [{ id: "p0", hash: "a" }],
      after: [{ id: "p0", hash: "b" }],
      kind: "p",
      floor: 1,
    }),
  ),
);
assert.deepEqual(assigned, { ids: ["p1"], kept: [], floor: 2 });
const states = JSON.parse(
  nocturne.prepareLanes(lanePlan, JSON.stringify(entries), "[]", thresholds),
);
assert.ok(
  JSON.parse(nocturne.grouperNextCall(states[lanes[0].id])).prompt.user,
);
const reject = (previous, rejected) =>
  JSON.parse(
    nocturne.groupRejected(JSON.stringify({ id: "lane", previous, rejected })),
  );
assert.deepEqual(reject(null, "length"), { kind: "retry", previous: "length" });
assert.equal(reject("length", "no_json").kind, "fail");
const seed = {
  id: "i-1",
  kind: "problem",
  what: "fix",
  description: "build",
  quotes: [],
  entries: ["e1"],
};
const active = JSON.parse(
  nocturne.afterLanes(JSON.stringify([seed]), "[]", []),
);
assert.deepEqual(active, [
  { ...seed, existing: true, added: [], revised: false },
]);
const more = [
  ...active,
  { ...active[0], existing: false, id: "i-2", entries: ["e2"], added: ["e2"] },
];
const tasks = JSON.parse(
  nocturne.planConsolidation(
    JSON.stringify({
      lane_repos: ["cross_repo", "cross_repo"],
      entry_repos: { e1: null, e2: null },
      insights: more,
    }),
  ),
);
assert.equal(tasks.length, 1);
const folded = JSON.parse(
  nocturne.finishConsolidation(
    JSON.stringify(more),
    JSON.stringify([{ keep: "i-1", drop: "i-2", description: null }]),
  ),
);
assert.deepEqual(
  folded.map((i) => [i.id, i.entries]),
  [["i-1", ["e1", "e2"]]],
);
const intent = JSON.stringify({ pieces: ["a"], prompts: null });
assert.equal(nocturne.sameIntent(intent, intent), true);
const candidate = JSON.stringify({
  inputs: {
    support: { supporting: 3, eligible: 20 },
    distinct_users: 2,
    distinct_days: 3,
    age_days: 2,
    frictions: [friction],
  },
  repo: { bound: { uploaders: 2 } },
  workflow: "repo_scoped",
  dismissal: "active",
});
assert.deepEqual(JSON.parse(nocturne.planCandidate(candidate, 2)), {
  ...weighed,
  audience: "team",
});
const brief = nocturne.orderBrief(
  JSON.stringify([{ ...rendered.index[0], ...weighed }]),
);
assert.ok(nocturne.renderEvidenceIndex(brief).includes("/evidence/i-1.md"));

assert.deepEqual(
  [...called].sort(),
  Object.keys(native).sort(),
  "every export is invoked",
);
console.log("nocturne-rs smoke ok");
