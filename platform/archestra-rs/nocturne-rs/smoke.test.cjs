"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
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

const pieces = JSON.parse(
  nocturne.readClaudeCodeGzipPieces("aaaa1111-2222", gzipSync(file)),
);
assert.deepEqual([pieces.length, pieces[0].prompts], [1, 2]);
const pieceJson = JSON.stringify(pieces[0]);

const { meta } = pieces[0];
assert.deepEqual([meta.day, meta.friction, meta.prompt_hashes.length], ["2026-01-02", 0, 2]);

const seen = { prior: ["old"], own: [{ recordId: "r2", entryId: "t0", contentHash: "h" }] };
assert.deepEqual(JSON.parse(nocturne.runSeen(JSON.stringify(seen))), ["old", "r2:t0:h"]);

const naming = { kind: "p", before: [{ id: "p0", hash: "a" }], after: [{ id: "p0", hash: "b" }], floor: 1 };
assert.deepEqual(JSON.parse(nocturne.nameEntries(JSON.stringify(naming))), { ids: ["p1"], next: 2 });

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
const { settled: outcome } = JSON.parse(
  nocturne.minerAnswer(
    1,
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
assert.deepEqual(
  JSON.parse(nocturne.minerAnswer(1, '{"skip": "finances"}', minedPiece, minedPart)),
  { settled: { skip: "finances" } },
);
assert.equal(
  JSON.parse(nocturne.minerAnswer(1, "I cannot tell.", minedPiece, minedPart)),
  "ask_again",
);

// --- A run: its lanes planned and asked, the one lane answered, the insights handed on
const session = { id_seed: "run-1", now: "2026-01-03", thresholds: JSON.parse(thresholds) };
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

// --- The Curator's plan, its evidence files and what the run publishes
const REPO = "github.com/archestra-ai/archestra";
const friction = { tool_errors: 1, user_interruptions: 1 };
const people = [["alice", "2026-12-10"], ["bob", "2026-12-14"]];
const planned = {
  evidence: { "r-alice": "v1", "r-bob": "v1" },
  refs: Object.fromEntries(
    people.map(([person]) => [
      `${person}:p0`,
      { recordId: `r-${person}`, entryId: "p0", contentHash: "h" },
    ]),
  ),
  entries: people.map(([person, day]) => ({
    id: `${person}:p0`,
    kind: "problem",
    session: `s-${person}`,
    day,
    repo: "git@github.com:archestra-ai/archestra.git",
    canonical_repo: REPO,
    project: "archestra",
    person,
    text: "The queue was skipped",
    quote: "use the queue",
    needed: "",
    skill: "",
    content_hash: "h",
  })),
  insights: [
    {
      id: "i-1",
      kind: "problem",
      what: "The merge queue is skipped",
      description: "",
      quotes: [],
      entries: ["alice:p0", "bob:p0"],
      existing: false,
      added: [],
      revised: false,
    },
  ],
};
const badLabel = {
  targetType: "proposal",
  targetId: "p-1",
  feedback: "not this",
  canonicalRepo: REPO,
  pieces: [{ userId: "alice", pieceKey: "other", promptHashes: null }],
  changeKind: "rule",
  target: "AGENTS.md",
  scope: "team",
  additionalTargets: [],
  intentKey: null,
  fingerprint: null,
  insightWhat: null,
  recordIds: [],
};
const planOf = (request) =>
  JSON.parse(nocturne.curatorPlan(JSON.stringify({ org: "org-1", run_day: "2026-12-16", ...request }), 2));
const corpus = people.map(([userId, day]) => ({
  userId,
  pieceKey: `s-${userId}`,
  day,
  canonicalRepo: REPO,
  skipped: false,
  friction: 3,
  skills: ["release"],
  problems: 1,
  blamed: ["release"],
  loads: { skills: ["release"], folders: ["work/archestra"] },
}));
const curatorPlan = planOf({ run: planned, corpus, labels: [badLabel] });
const [scopePlan] = curatorPlan.scopes;
assert.deepEqual([scopePlan.key, scopePlan.insights], [`repo:${REPO}`, ["i-1"]]);
assert.deepEqual(curatorPlan.worked, { alice: [REPO], bob: [REPO] });
const heldFeedback = {
  dismissals: scopePlan.context.dismissals,
  rejected: scopePlan.rejected,
  dismissed_insight_keys: [],
};
assert.equal(heldFeedback.rejected[0].wire.feedback, "not this");
const standing = (labels) =>
  JSON.parse(nocturne.standingFeedback(JSON.stringify(labels), JSON.stringify(heldFeedback)));
assert.deepEqual(standing([badLabel]), heldFeedback);
assert.deepEqual(standing([]).dismissals, []);
assert.throws(() => nocturne.curatorPlan("{}", 2), { code: "ARCHESTRA_NOCTURNE_INVALID_INPUT" });

const evidenceRequest = JSON.stringify({
  run: planned,
  since: "2026-09-17",
  insights: scopePlan.input.insights,
});
const evidenceJson = nocturne.scopeEvidence(evidenceRequest);
const { files, texts } = JSON.parse(evidenceJson);
assert.deepEqual(
  files.map(({ path }) => path),
  ["i-1.md", ...Object.keys(texts).map((piece) => `pieces/${piece}.md`), "INDEX.md"],
);
assert.equal(nocturne.scopeEvidence(evidenceRequest), evidenceJson);
const stored = {
  changeKind: "rule",
  scope: "team",
  repo: REPO,
  target: "AGENTS.md",
  body: { rationale: "two  lines\nhere", handoff: null },
  citations: null,
};
const toTell = { stored: [stored], people: { alice: [REPO], bob: [] } };
assert.deepEqual(JSON.parse(nocturne.runProposals(JSON.stringify(toTell))), {
  alice: [
    { repo: REPO, change: "rule", target: "AGENTS.md", rationale_excerpt: "two lines here" },
  ],
  bob: [],
});
assert.equal(nocturne.excerpt("two  lines\nhere"), "two lines here");
// An open proposal answers its insight while what it was made from is the same, else it is told.
const settlePending = (basis) =>
  JSON.parse(
    nocturne.settlePending(
      JSON.stringify({
        run: planned,
        repo: REPO,
        owner: null,
        insights: ["i-1"],
        stored: [
          {
            id: "p-1",
            change: { ...stored, body: { ...stored.body, basis } },
            insights: ["i-1"],
            current: null,
          },
        ],
      }),
    ),
  );
const basis = { pipeline: nocturne.pipelineVersion(), base: null, entries: { "i-1": 2 } };
assert.deepEqual(settlePending(basis), { kept: ["i-1"], told: [] });
assert.deepEqual(settlePending({ ...basis, pipeline: "older" }), {
  kept: [],
  told: [
    {
      proposal_id: "p-1",
      insight_ids: ["i-1"],
      change: "rule",
      target: "AGENTS.md",
      rationale_excerpt: "two lines here",
      text_excerpt: "",
      has_policy: false,
    },
  ],
});
const history = JSON.parse(
  nocturne.history(
    JSON.stringify({
      repo: REPO,
      owner: null,
      stored: [
        {
          id: "p-1",
          day: "2026-12-10",
          change: stored,
          insights: ["i-1"],
          rating: { label: "bad", feedback: "too vague" },
          fate: "pull_request_closed",
        },
      ],
    }),
  ),
);
assert.deepEqual(history.told, ["p-1"]);
assert.deepEqual(history.decided, { "i-1": ["/evidence/history/p-1.md"] });
assert.deepEqual(
  history.files.map(({ path }) => path),
  ["history/INDEX.md", "history/p-1.md"],
);
assert.ok(history.files[1].text.includes("too vague"));
assert.deepEqual(
  JSON.parse(
    nocturne.curatorDecisions(
      JSON.stringify({
        run: planned,
        scope: { ...scopePlan, receipts: [], outcome: { kind: "failed", reason: "timed_out" } },
        scores: {},
      }),
    ),
  ),
  [
    {
      kind: "no_change",
      insightId: "i-1",
      reason: "The curator stopped before proposing a change (timed out)",
      category: null,
    },
  ],
);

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
  skill_pieces: { "archestra-merge-queue": 3 },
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

// --- Checkout index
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
const guidance = JSON.parse(
  nocturne.guidance(
    JSON.stringify({ repo: REPO, index: { ...index, guidance: { "AGENTS.md": 12 } }, corpus }),
  ),
);
assert.deepEqual(guidance.rules, { pieces: 2, loaded: {} });
assert.equal(guidance.file.path, "GUIDANCE.md");
assert.ok(guidance.file.text.includes("| AGENTS.md | 12 | 2 | 2 |"));

// --- Curator tools: each step answers the call or names the facts it needs first
const BASE = "# Merge queue\n\n1. Open the PR.\n2. Wait for CI.\n";
const { checkout: _checkout, frozen: _frozen, ...pinned } = context;
const receipts = [];
const toolFacts = { bases: [], git: [], pending_handoff: null, proposed_before: null };
const toolStep = (call, scope = {}) =>
  JSON.parse(
    nocturne.curatorTool(
      JSON.stringify({
        scope: {
          context: { ...pinned, checkout: null },
          checkout: { commit: "a".repeat(40), index, shallow: [] },
          owner: null,
          modified: {},
          ...scope,
        },
        run: [receipts],
        at: 0,
        facts: toolFacts,
        turn: receipts.length,
        call_id: "call-1",
        call,
      }),
      2,
    ),
  );
const target = { kind: "repo_skill", skill_path: SKILL };
const citations = ["a1", "a2", "b1"];
const resolve = { resolve_target: { target, citations } };
assert.deepEqual(toolStep(resolve), { need: { bases: [SKILL] } });
toolFacts.bases.push({ path: SKILL, text: BASE, unfit: null });
const { done: resolved } = toolStep(resolve);
assert.equal(resolved.result.base_text, BASE);
assert.equal(resolved.receipt.result.base_text, null);
assert.equal(resolved.receipt.resolved.audience, "team");
const submit = (grounding) => ({
  submit_proposal: {
    change: "skill_edit",
    target,
    edits: [{ old: "2. Wait for CI.\n", new: "2. Wait for CI.\n3. Run `pnpm enqueue`.\n" }],
    citations,
    grounding,
    insight_ids: ["i-1"],
    rationale: "seen three times",
  },
});
assert.equal(toolStep(submit([])).done.refused, "not_resolved");
receipts.push(resolved.receipt);
assert.equal(toolStep(submit([])).done.refused, "no_grounding");
// Answers each need as a repository whose lines are older than the evidence would.
const submitted = (() => {
  for (;;) {
    const step = toolStep(submit([{ kind: "skill", value: "archestra-merge-queue" }]));
    if (step.done) return step.done;
    if (step.need.git) {
      toolFacts.git.push(...step.need.git.map(({ args }) => ({ args, code: args[0] === "grep" ? 1 : 128, stdout: "" })));
    } else {
      assert.ok(step.need.proposed_before.fingerprint);
      toolFacts.proposed_before = false;
    }
  }
})();
assert.equal(submitted.result.status, "accepted");
assert.match(submitted.receipt.routed.fingerprint, /^[0-9a-f]{64}$/);
assert.equal(submitted.receipt.ledger.targets.length, 1);
// A host that does not say which pieces hold problems is refused, not trusted.
const { insight_problems: _, ...unknownProblems } = pinned;
assert.throws(() => toolStep(resolve, { context: { ...unknownProblems, checkout: null } }), {
  code: "ARCHESTRA_NOCTURNE_INVALID_INPUT",
});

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
assert.throws(() => nocturne.minerAnswer(2, "I cannot tell.", minedPiece, minedPart), {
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
      empty: { task: 3, problem: 0 },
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
      empty: { task: 3, problem: 0 },
      answer: { answered: { answers, cost } },
    }),
  ),
);
assert.equal(settled.verdict, "settled");
assert.deepEqual(settled.outcome.record.next_ids, { task: 3, problem: 0 });
assert.deepEqual(
  JSON.parse(
    nocturne.curatorEnd(JSON.stringify([{ kind: "personal_failed", why: "it ran out of time" }])),
  ),
  {
    kind: "failed",
    error: "The curator could not finish: 1 personal part: it ran out of time",
  },
);
const done = planned.entries.map((entry) => ({ ...entry, kind: "task" }));
// The core's id of a person's piece (`nocturne_core::piece_id`).
const pieceId = (...named) =>
  createHash("sha256").update(JSON.stringify(named)).digest("hex").slice(0, 16);
const idle = [
  {
    path: "AGENTS.md",
    section: { id: "abc123", tokens: 400, opens: "# Release notes" },
    loaded: 8,
    used: 0,
    idle_in: people.map(([person]) => pieceId(person, `s-${person}`)),
  },
];
const [unused] = JSON.parse(
  nocturne.loadInsights(
    JSON.stringify({ org: "org-1", repo: REPO, idle, entries: done }),
    2,
  ),
);
assert.equal(unused.kind, "load");
const amended = nocturne.policyWithRules(
  "[policy]\nversion = 2\n",
  JSON.stringify({ rules: '[[policy.tool]]\nname = "Bash"\n', risk: "", allowed: "" }),
);
assert.match(amended, /version = 2[\s\S]*name = "Bash"/);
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
