import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  checkoutBasePath,
  checkoutIndex,
  corpusEvaluate,
  curatorAgentSystemPrompt,
  eligibility,
  evidenceFiles,
  groundingLookups,
  sinkLedgerNew,
  sinkResolve,
  sinkSubmit,
  weigh,
} from "@archestra/dreamer-rs";
import config from "@/config";
import logger from "@/logging";
import AgentSetupItemModel from "@/models/agent-setup-item";
import {
  type DreamerPieceId,
  dreamerPieceId,
  sha256,
} from "@/models/dreamer-evidence";
import {
  type DreamerCuratorFeedback,
  type DreamerDismissedIntent,
  type DreamerIntentEvidence,
  type DreamerIntentPrompt,
  dreamerFeedback,
  dreamerIntentPrompt,
  sameIntent,
} from "@/models/dreamer-feedback";
import DreamerRecordModel from "@/models/dreamer-record";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerTrajectoryModel from "@/models/dreamer-trajectory";
import type { DreamerRunLease } from "@/models/dreamer-write";
import ModelModel from "@/models/model";
import type { TaskClaim } from "@/types";
import type {
  DreamerChangeKind,
  DreamerCitation,
  DreamerCuratorHostResult,
  DreamerCuratorScopeOutcome,
  DreamerInsightKind,
  DreamerLessonChangeKind,
  DreamerPromptHash,
  DreamerProposalBody,
  DreamerScope,
  DreamerSkipReason,
} from "@/types/dreamer";
import type { CanonicalRepo } from "./dreamer-canonical-repo";
import {
  type CuratorChatParams,
  replyOf,
  resolveCuratorAgentBinary,
  runCuratorAgent,
  sortedKeys,
} from "./dreamer-curator-agent";
import type {
  AskedTurn,
  CompactionFailure,
  CuratorHostTools,
  CuratorTurnRecord,
  CuratorTurnStore,
  HostToolCall,
  ResolveTargetArgs,
  ResolveTargetResult,
  SubmitProposalArgs,
  StoredTurn,
  SubmitProposalResult,
} from "./dreamer-curator-ipc";
import {
  isolatedGitEnv,
  materializeRepoCheckout,
} from "./dreamer-repo-checkout";
import {
  DreamerRunError,
  eachLimited,
  serialized,
} from "./dreamer-run-support";
import { coreThresholds, getDreamerRepoAccess } from "./dreamer-settings";

/**
 * The curator stage: an agent per scope (each canonical repository, read at
 * a pinned commit, and each person's own setup), whose proposals go through
 * the core's sink. The host only builds each scope's context, relays the
 * agent's turns and tool calls, and keeps every answered turn and tool
 * result in the run's state, so a run that stops resumes each scope where it
 * was and never asks the provider a turn it has.
 */
export async function runCuratorStage(params: {
  run: CuratorRun;
  state: CuratorStageState;
  chat: CuratorChatParams;
  checkpoint: () => Promise<void>;
  signal: AbortSignal;
}): Promise<{ notice: string | null }> {
  const { run, state, checkpoint } = params;
  if (!state.curator) {
    state.curator = await planScopes({ run, state });
    await checkpoint();
  } else if (await revalidateScopes(run, state.curator)) {
    await checkpoint();
  }
  const progress = state.curator;
  const save = serialized(checkpoint);
  const ledgerWrites: { last: Promise<unknown> } = { last: Promise.resolve() };
  // The first scope that fails the attempt stops the others.
  const stop = new AbortController();
  const signal = AbortSignal.any([params.signal, stop.signal]);
  let lost: { error: unknown } | undefined;
  const work = progress.scopes
    .filter((scope) => !scope.outcome)
    .map((scope) => async () => {
      if (lost) return;
      try {
        await curateScope({ ...params, scope, save, signal, ledgerWrites });
      } catch (error) {
        lost ??= { error };
        stop.abort();
      }
    });
  await eachLimited(work, SCOPE_CONCURRENCY, (job) => job());
  if (lost) throw lost.error;
  return { notice: failureNotice(progress.scopes) };
}

/**
 * What the run publishes from the curator's state: one lesson per routed
 * proposal (the proposal's own reasoning, linked to its insights and cited
 * entries), one lesson with no change per insight that got none, and the
 * proposals with their citations.
 */
export function curatorPublication(state: CuratorStageState): {
  lessons: PublishedLesson[];
  proposals: PublishedProposal[];
} {
  const progress = state.curator;
  if (!progress) return { lessons: [], proposals: [] };
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  const insightEntries = new Map(
    state.insights.map((insight) => [insight.id, insight.entries]),
  );
  const recordOf = recordsByPiece(state);
  const lessons: PublishedLesson[] = [];
  const proposals: PublishedProposal[] = [];
  const proposed = new Set<string>();

  for (const scope of progress.scopes) {
    let n = 0;
    for (const receipt of scope.receipts) {
      if (receipt.tool !== "submit_proposal" || !receipt.routed) continue;
      const routed = receipt.routed;
      const key = `${scope.key}#${n++}`;
      // The sink accepted only insights of the scope, each with its own cited pieces.
      const insights = routed.insight_ids.filter((id) =>
        insightEntries.has(id),
      );
      const cited = new Set(routed.citations.map((c) => c.piece_key));
      const candidates = insights.flatMap((id) => insightEntries.get(id) ?? []);
      const citedEntries = [...new Set(candidates)].flatMap((id) => {
        const entry = byId.get(id);
        const ref = state.refs[id];
        return entry && ref && cited.has(pieceOf(entry))
          ? [{ entry, ref: { recordId: ref.recordId, entryId: ref.entryId } }]
          : [];
      });
      const entries = citedEntries.map(({ ref }) => ref);
      const promptsOf = promptsByPiece(citedEntries.map(({ entry }) => entry));
      for (const id of insights) proposed.add(id);
      lessons.push({
        key,
        text: routed.rationale,
        changeKind: routed.change,
        skill: routed.skill ?? null,
        scope: routed.audience,
        whyNone: null,
        whyNoneCategory: null,
        insightKeys: insights,
        entries,
      });
      proposals.push({
        changeKind: routed.change,
        scope: routed.audience,
        repo: routed.canonical_repo,
        target: routed.destination.path,
        body: bodyOf(routed),
        sessionsN: routed.support.supporting,
        sessionsM: routed.support.eligible,
        fingerprint: routed.fingerprint,
        intentKey: routed.intent_key,
        citations: routed.citations.flatMap((c) => {
          const record = recordOf.get(c.piece_key);
          return record
            ? [
                {
                  pieceKey: record.pieceKey,
                  userId: c.owner,
                  canonicalRepo: c.canonical_repo,
                  day: c.day,
                  contentHash: c.content_hash,
                  intentPrompts: promptsOf.get(c.piece_key) ?? null,
                  recordId: record.recordId,
                },
              ]
            : [];
        }),
        lessonKeys: [key],
      });
    }
  }

  // Every insight a scope curated without an accepted proposal says why.
  for (const insight of state.insights) {
    const plan = progress.insights[insight.id];
    if (!plan || proposed.has(insight.id)) continue;
    const scope = progress.scopes.find((s) => s.key === plan.scope);
    const why = scope && whyNoChange(scope, insight.id);
    if (!why) continue;
    lessons.push({
      key: `${insight.id}#none`,
      text: insight.what,
      changeKind: "none",
      skill: null,
      scope: plan.audience,
      whyNone: why.detail,
      whyNoneCategory: why.category,
      insightKeys: [insight.id],
      entries: insight.entries.flatMap((id) => {
        const ref = state.refs[id];
        return ref ? [{ recordId: ref.recordId, entryId: ref.entryId }] : [];
      }),
    });
  }
  return { lessons, proposals };
}

/** The run, as the stage needs it. */
export type CuratorRun = {
  runId: string;
  claim: string;
  /** The claim of the run's task: every write and paid turn is fenced by it. */
  task?: TaskClaim;
  organizationId: string;
  /** The UTC day the run started, `YYYY-MM-DD`. */
  now: string;
};

/**
 * The records the curator's state quotes beyond the run's evidence: those
 * each scope's rejected feedback rests on. A checkpoint checks them as it
 * checks the evidence, and taking one back scrubs the run.
 */
export function curatorDependencies(
  progress: CuratorProgress | undefined,
): string[] {
  return unique(
    (progress?.scopes ?? []).flatMap((scope) =>
      scope.rejected.flatMap((item) => item.from.recordIds),
    ),
  );
}

/**
 * Check a restored plan's scopes before any of them asks the model again:
 * each rejected feedback item an unfinished scope's agent is told is looked
 * up again, by the same rules that chose it (still rejected, resting on the
 * same records), and so is each dismissal its sink holds. A scope with one
 * that no longer qualifies loses it and its turns and receipts: its agent
 * starts over from the input it may read now. Feedback given since is not
 * added: the scope keeps the input it was planned with. Whether a scope
 * changed.
 */
async function revalidateScopes(
  run: CuratorRun,
  progress: CuratorProgress,
): Promise<boolean> {
  const feedback = new FeedbackCache(run.organizationId, Infinity);
  let changed = false;
  for (const scope of progress.scopes) {
    if (scope.outcome) continue;
    const kept: RejectedFeedback[] = [];
    for (const item of scope.rejected) {
      const { from } = item;
      const now = (await feedback.get(from.repo)).rejected.find(
        (r) => r.targetType === from.targetType && r.targetId === from.targetId,
      );
      const stands =
        now !== undefined &&
        now.feedback === item.wire.feedback &&
        from.recordIds.every((id) => now.recordIds.includes(id));
      if (stands) kept.push(item);
    }
    // A dismissal is derived from its label alone: it stands while its
    // repository's feedback still derives it. Compared with sorted keys: the
    // restored one went through jsonb, which keeps no key order.
    const same = (d: DismissedIntent) => JSON.stringify(sortedKeys(d));
    const standing = new Set<string>();
    const insightsNow = new Set<string>();
    const sources = unique(
      scope.context.dismissals.map((d) => d.canonical_repo),
    );
    for (const sourceRepo of sources) {
      const now = dismissalsOn(await feedback.get(sourceRepo), sourceRepo);
      for (const d of now.dismissals) standing.add(same(d));
      for (const id of now.insights) insightsNow.add(id);
    }
    const dismissals = scope.context.dismissals.filter((d) =>
      standing.has(same(d)),
    );
    const dismissedInsights = scope.input.dismissed_insight_keys.filter((id) =>
      insightsNow.has(id),
    );
    if (
      kept.length === scope.rejected.length &&
      dismissals.length === scope.context.dismissals.length &&
      dismissedInsights.length === scope.input.dismissed_insight_keys.length
    ) {
      continue;
    }
    changed = true;
    scope.rejected = kept;
    scope.input.rejected_feedback = kept.map((item) => item.wire);
    scope.context.dismissals = dismissals;
    scope.input.dismissed_insight_keys = dismissedInsights;
    scope.turns = [];
    scope.receipts = [];
  }
  return changed;
}

/** The parts of the run's state the curator stage reads, and its own. */
export type CuratorStageState = {
  refs: Record<string, { recordId: string; entryId: string }>;
  entries: CuratorEntry[];
  evidence: Record<string, string>;
  insights: CuratorInsight[];
  curator?: CuratorProgress;
};

/** The core's `InsightQuote`: one of the insight's entries, by its id in the run, verbatim. */
export type CoreInsightQuote = { entry: string; piece: string; text: string };

/** An insight as the Grouper left it, by the run's entry ids. */
export type CuratorInsight = {
  id: string;
  what: string;
  /** Null only for an insight grouped before kinds existed. */
  kind: DreamerInsightKind | null;
  description: string;
  quotes: CoreInsightQuote[];
  entries: string[];
};

/** The curator's progress in the run's state; scrubbed with it. */
export type CuratorProgress = {
  insights: Record<string, InsightPlan>;
  scopes: ScopeProgress[];
  /**
   * Each person's own setup, by user id, pinned once for every scope that
   * may take an edit to it: the state is written on every receipt. Older
   * states pinned it in each scope's context instead.
   */
  setups?: Record<string, PersonalSetup>;
};

// === internal ===

const SCOPE_CONCURRENCY = 2;
const WINDOW_DAYS = 90;
// The agent explores as much as a scope needs; the wall clock allows 200 turns at ~12 s each.
const AGENT_MAX_TURNS = 200;
const AGENT_TIMEOUT_SECS = 2400;
/** The largest file a target's base may be; `checkout::MAX_BASE_BYTES` in the core. */
const MAX_BASE_BYTES = 256 * 1024;
const PERSONAL_SKILL_ROOT = "~/.claude/skills";
const CHANGE_KINDS = ["rule", "skill_edit", "new_skill", "setup"] as const;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Pathspecs per `git grep`, so a long doc list stays within argv. */
const PATHSPEC_CHUNK = 500;

/** The core's `Entry`, as the run keeps it. */
type CuratorEntry = {
  id: string;
  kind: "task" | "problem";
  session: string;
  day: string;
  repo: string;
  canonical_repo?: string;
  person: string;
  text: string;
  quote: string;
  needed: string;
  skill: string;
  /** The prompts it comes from; none when unknown. */
  prompt_hashes?: DreamerPromptHash[];
};

type Audience = "team" | "personal";

type InsightPlan = {
  weight: number;
  budget: number;
  /** Who a no-change lesson of it is for. */
  audience: Audience;
  /** The scope it went to; null when it is not eligible anywhere. */
  scope: string | null;
};

type ScopeProgress = {
  /**
   * `repo:<host/owner/repo>` or `personal:<user id>`.
   */
  key: string;
  repo: string | null;
  owner: string | null;
  insights: string[];
  /** The commit the scope reads, pinned on its first attempt. */
  checkout: { commitSha: string } | null;
  /** The sink's `BatchContext` without the checkout and the setups, pinned at planning. */
  context: PinnedContext;
  /** Whose own setups (in `CuratorProgress.setups`) the sink sees; absent in older states. */
  owners?: string[];
  /** What the agent is told, pinned at planning. */
  input: PinnedInput;
  /** The rejected feedback in `input`, each with what it rests on. */
  rejected: RejectedFeedback[];
  /** By ordinal: the model turns the agent asked for, in order. */
  turns: Array<
    | { hash: string; turn: CuratorTurnRecord }
    | { hash: string; failed: CompactionFailure }
  >;
  /**
   * The model's context window, pinned on the first attempt: the agent
   * compacts below it, and a resumed agent must compact at the same turn.
   * Absent until then; `null` when unknown.
   */
  contextWindow?: number | null;
  receipts: Receipt[];
  outcome: ScopeOutcome | null;
};

type ScopeOutcome =
  | DreamerCuratorScopeOutcome
  | { kind: "abstained"; reason: string };

type Receipt =
  | {
      tool: "resolve_target";
      turn: number;
      callId: string;
      target: string;
      result: KeptResolveResult;
      resolved: KeptResolved | null;
    }
  | {
      tool: "submit_proposal";
      turn: number;
      callId: string;
      result: SubmitProposalResult;
      routed: Routed | null;
      /** This scope's own ledger after this receipt; null when it did not change. */
      ledger: CoreLedger | null;
    };

type PinnedInput = {
  corpus_stats: Record<string, unknown>;
  insights: InsightBrief[];
  budgets: Record<string, unknown>;
  rejected_feedback: RejectedFeedback["wire"][];
  dismissed_insight_keys: string[];
};

/** A rejected edit a scope's agent reads, and what it rests on. */
type RejectedFeedback = {
  wire: {
    change: DreamerChangeKind | null;
    target: string | null;
    feedback: string;
  };
  from: {
    repo: string | null;
    targetType: DreamerDismissedIntent["targetType"];
    targetId: string;
    recordIds: string[];
  };
};

/**
 * An insight as the agent's first message lists it: the core's index item,
 * with its weight and budget. Its entries are only in its evidence file.
 */
type InsightBrief = InsightIndexFacts & {
  weight: number;
  budget_lines: number;
};

/** The core's `InsightIndexFacts`. */
type InsightIndexFacts = {
  insight_id: string;
  kind: DreamerInsightKind | null;
  what: string;
  description: string;
  /** Distinct sessions: the pieces of one session count once. */
  sessions: number;
  pieces: number;
  days: number;
  /** The agent's path of its file, under `/evidence`. */
  evidence_file: string;
  evidence_lines: number;
};

/** The core's `EvidenceOutput`: the files to write under the evidence root, and the index. */
type ScopeEvidence = {
  files: Array<{ path: string; text: string; lines: number }>;
  index: InsightIndexFacts[];
};

/** The core's `BatchContext`, the checkout left for the host to add. */
type SinkContext = {
  org: string;
  run_day: string;
  citations: Record<string, LivePiece>;
  /** Each insight's cited pieces: a draft names its insights and cites only these. */
  insights: Record<string, string[]>;
  /** The prompts behind each insight's entries, by cited piece. */
  insight_prompts?: Record<string, Record<string, DreamerIntentPrompt[]>>;
  corpus: { eligible_pieces: number; uploaders: number };
  weight: Record<string, never>;
  team_people: number;
  batch_budget: number;
  dismissals: DismissedIntent[];
  checkout: null;
  personal: Record<string, PersonalInventory>;
  documented: string[];
  frozen: FrozenTarget[];
};

/** A scope's pinned `SinkContext`: the owners' setups come from the progress, but older states pinned them here. */
type PinnedContext = Omit<SinkContext, "personal" | "frozen"> &
  Partial<Pick<SinkContext, "personal" | "frozen">>;

/** A person's own files, as the sink sees them, with their texts as frozen bases. */
type PersonalSetup = { inventory: PersonalInventory; frozen: FrozenTarget[] };

type LivePiece = {
  owner: string;
  day: string;
  repo: string;
  canonical_repo?: string;
  content_hash: string;
  friction: { tool_errors: number; user_interruptions: number };
  severities: string[];
  /** The piece's text its evidence files show: what a personal edit may rest on. */
  evidence?: string;
};

type DismissedIntent = {
  canonical_repo: string | null;
  kind: DreamerChangeKind;
  destination: Destination | null;
  pieces: DreamerPieceId[];
  prompts: DreamerIntentPrompt[] | null;
};

type PersonalInventory = {
  rule: string | null;
  settings: string[];
  skills: Record<string, string>;
  skill_root: string | null;
};

type Destination =
  | { kind: "repo"; repo: string; path: string }
  | { kind: "personal"; owner: string; path: string };

type FrozenTarget = { destination: Destination; text: string; hash: string };

/**
 * A resolve answer as a receipt keeps it: an existing base by its hash. The
 * whole state is written on every receipt, so a base's text stays out of it
 * and comes again from the pinned checkout (receipts of older states still
 * hold it).
 */
type KeptResolveResult =
  | (Omit<Extract<ResolveTargetResult, { status: "resolved" }>, "base_text"> & {
      base_text?: string;
    })
  | Extract<ResolveTargetResult, { status: "abstain" }>;

type KeptResolved = Omit<CoreResolved, "base"> & {
  base:
    | { state: "existing"; text?: string; hash: string }
    | { state: "new" }
    | { state: "unread" };
};

/** Why a kept resolve has no base: its file reads otherwise now. */
const BASE_CHANGED =
  "base_changed: the target's file no longer has the text it was resolved with; call resolve_target again";

type CoreCheckout = {
  repo: string;
  files: string[];
  symlinks: Record<string, string>;
  rule_files: string[];
  skills: string[];
  skill_roots: string[];
  facts: string[];
};

type CoreTarget =
  | { kind: "repo_file"; repo: string; rel_path: string }
  | { kind: "repo_skill"; repo: string; skill_path: string }
  | { kind: "personal_settings"; owner: string; path: string }
  | { kind: "personal_skill"; owner: string; name: string }
  | { kind: "personal_rule"; owner: string };

type CoreEdit =
  | { replace: { anchor: string; with: string } }
  | { append: { text: string } };

/** The core's `Routed`, with the fields the host reads. */
type Routed = {
  change: DreamerChangeKind;
  destination: Destination;
  audience: Audience;
  canonical_repo: string | null;
  /** The skill of a skill destination; absent in receipts of older runs. */
  skill?: string | null;
  weight: number;
  budget: number;
  support: { supporting: number; eligible: number };
  fit: unknown;
  edits: CoreEdit[];
  references: Array<{ file: string; text: string }>;
  grounding: Array<{ kind: string; value: string }>;
  citations: Array<{
    piece_key: DreamerPieceId;
    owner: string;
    canonical_repo: string | null;
    day: string;
    content_hash: string;
  }>;
  insight_ids: string[];
  rationale: string;
  fingerprint: string;
  intent_key: string;
};

type CorpusScope = { repo: string } | { personal: string } | "cross_repo";

type PublishedLesson = {
  key: string;
  text: string;
  changeKind: DreamerLessonChangeKind;
  skill: string | null;
  scope: DreamerScope;
  whyNone: string | null;
  whyNoneCategory: DreamerSkipReason | null;
  insightKeys: string[];
  entries: Array<{ recordId: string; entryId: string }>;
};

type PublishedProposal = {
  changeKind: DreamerChangeKind;
  scope: DreamerScope;
  repo: string | null;
  target: string;
  body: DreamerProposalBody;
  sessionsN: number;
  sessionsM: number;
  fingerprint: string;
  intentKey: string;
  citations: Array<DreamerCitation & { recordId: string }>;
  lessonKeys: string[];
};

/** An insight's evidence, piece by piece. */
type InsightEvidence = {
  id: string;
  what: string;
  kind: DreamerInsightKind | null;
  description: string;
  quotes: CoreInsightQuote[];
  entries: CuratorEntry[];
  pieces: DreamerPieceId[];
  /** The prompts behind its entries, by piece; a piece left out has none known. */
  prompts: Map<DreamerPieceId, DreamerIntentPrompt[]>;
  owners: string[];
  days: string[];
  repo: string | null;
};

/**
 * Weigh each insight against the window's corpus, decide with the core's
 * eligibility which scope it goes to (its repository when that evidence is
 * eligible there, else its one person's own setup), and pin each scope's
 * sink context and agent input.
 */
async function planScopes(params: {
  run: CuratorRun;
  state: CuratorStageState;
}): Promise<CuratorProgress> {
  const { run, state } = params;
  const evidence = windowInsights(run, state);

  const window = await DreamerRecordModel.findCorpusWindow({
    organizationId: run.organizationId,
    since: windowStart(run),
  });
  // A piece the window lists twice (a skipped piece two uploads share) is
  // one piece.
  const ids = new Set<DreamerPieceId>();
  const pieces = window.flatMap((piece) => {
    const id = dreamerPieceId(piece);
    return ids.has(id) ? [] : (ids.add(id), [{ ...piece, id }]);
  });
  const frictionOf = new Map(
    pieces.map((piece) => [piece.id, piece.friction ?? 0]),
  );

  const queries = evidence.flatMap((insight) =>
    [
      ...(insight.repo ? [{ repo: insight.repo }] : []),
      ...(insight.owners.length === 1 ? [{ personal: insight.owners[0] }] : []),
    ].map((scope) => ({
      insight: insight.id,
      scope,
      citations: insight.pieces,
    })),
  );
  const answers = JSON.parse(
    corpusEvaluate(
      JSON.stringify({
        pieces: pieces.map((piece) => ({
          key: piece.id,
          owner: piece.userId,
          day: piece.day,
          canonical_repo: piece.canonicalRepo,
          skipped: piece.skipped,
          task_only: piece.taskOnly,
          // The friction is kept as its value: all of it as tool errors.
          friction: { tool_errors: piece.friction ?? 0, user_interruptions: 0 },
          failures: [],
          recovered: 0,
        })),
        now: run.now,
        window: { days: WINDOW_DAYS },
        queries: queries.map(({ scope, citations }) => ({ scope, citations })),
      }),
    ),
  ) as CorpusAnswer[];
  // The core answers each query at its position.
  const answerOf = new Map(
    queries.map((query, k) => [
      JSON.stringify([query.insight, query.scope]),
      answers[k],
    ]),
  );
  const ask = (insight: InsightEvidence, scope: CorpusScope) => {
    const answer = answerOf.get(JSON.stringify([insight.id, scope]));
    if (!answer) throw new Error("The corpus was not asked for this scope");
    return answer;
  };

  const teamPeople = await teamPeopleOf(run.organizationId);
  const feedback = new FeedbackCache(run.organizationId);
  const plans: Record<string, InsightPlan> = {};
  const scopes = new Map<
    string,
    {
      repo: string | null;
      owner: string | null;
      stats: CorpusAnswer["stats"];
      insights: InsightEvidence[];
    }
  >();

  for (const insight of evidence) {
    const candidates: Array<{
      key: string;
      repo: string | null;
      owner: string | null;
      scope: CorpusScope;
      workflow: "repo_scoped" | "personal_only";
    }> = [];
    if (insight.repo) {
      candidates.push({
        key: `repo:${insight.repo}`,
        repo: insight.repo,
        owner: null,
        scope: { repo: insight.repo },
        workflow: "repo_scoped",
      });
    }
    if (insight.owners.length === 1) {
      candidates.push({
        key: `personal:${insight.owners[0]}`,
        repo: null,
        owner: insight.owners[0],
        scope: { personal: insight.owners[0] },
        workflow: "personal_only",
      });
    }
    let plan: InsightPlan | null = null;
    for (const candidate of candidates) {
      const answer = ask(insight, candidate.scope);
      const newest = insight.days.at(-1) ?? run.now;
      const weighed = JSON.parse(
        weigh(
          JSON.stringify({
            support: answer.support,
            distinct_users: insight.owners.length,
            distinct_days: insight.days.length,
            age_days: daysBetween(newest, run.now),
            frictions: answer.frictions,
            severities: [],
          }),
        ),
      ) as { weight: number; budget: number };
      // A dismissed proposal leaves other changes of the insight open: the
      // sink holds that intent back at resolve_target.
      const dismissed = (await feedback.get(insight.repo)).dismissed.some(
        (d) =>
          d.targetType === "insight" &&
          sameIntent(
            { pieces: d.pieces.map(dreamerPieceId), prompts: d.prompts },
            intentOf(insight),
          ),
      );
      const verdict = JSON.parse(
        eligibility(
          JSON.stringify({
            repo: insight.repo
              ? { bound: { uploaders: answer.stats.users } }
              : "unbound",
            workflow: candidate.workflow,
            distinct_users: insight.owners.length,
            distinct_days: insight.days.length,
            weight: weighed.weight,
            dismissal: dismissed ? "dismissed" : "active",
            team_people: teamPeople,
          }),
        ),
      ) as { eligible: Audience } | { ineligible: string };
      if ("eligible" in verdict) {
        // D50: one agent per repository, whatever its insights' people;
        // the sink keeps a change of too few people out of the repository.
        plan = {
          weight: weighed.weight,
          budget: weighed.budget,
          audience: verdict.eligible,
          scope: candidate.key,
        };
        const scope = scopes.get(candidate.key) ?? {
          repo: candidate.repo,
          owner: candidate.owner,
          stats: answer.stats,
          insights: [],
        };
        scope.insights.push(insight);
        scopes.set(candidate.key, scope);
        break;
      }
      plan ??= {
        weight: weighed.weight,
        budget: weighed.budget,
        audience: insight.owners.length >= teamPeople ? "team" : "personal",
        scope: null,
      };
    }
    // Evidence of several people across repositories has no scope.
    plans[insight.id] = plan ?? {
      weight: 0,
      budget: 0,
      audience: "team",
      scope: null,
    };
  }

  const progress: ScopeProgress[] = [];
  const setups: Record<string, PersonalSetup> = {};
  for (const [key, scope] of [...scopes.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const { stats } = scope;
    const fed = await scopeFeedback({
      feedback,
      repo: scope.repo,
      insights: scope.insights,
    });
    const kept = scope.insights;
    const citations: Record<DreamerPieceId, LivePiece> = {};
    for (const insight of kept) {
      for (const entry of insight.entries) {
        const piece = pieceOf(entry);
        if (piece in citations) continue;
        const ref = state.refs[entry.id];
        const version = ref ? state.evidence[ref.recordId] : undefined;
        if (!version) continue;
        citations[piece] = {
          owner: entry.person,
          day: entry.day,
          repo: entry.repo,
          ...(entry.canonical_repo
            ? { canonical_repo: entry.canonical_repo }
            : {}),
          content_hash: version,
          friction: {
            tool_errors: frictionOf.get(piece) ?? 0,
            user_interruptions: 0,
          },
          severities: [],
        };
      }
    }
    // A repository scope's insights of too few people for the team can
    // still go to their person's own setup.
    const owners = scope.owner
      ? [scope.owner]
      : unique(
          kept
            .filter((insight) => plans[insight.id].audience === "personal")
            .flatMap((insight) => insight.owners),
        ).sort();
    for (const owner of owners) {
      setups[owner] ??= await personalSetup({
        organizationId: run.organizationId,
        owner,
      });
    }
    const budget = Math.max(
      0,
      ...kept.map((insight) => plans[insight.id].budget),
    );
    const { index } = scopeEvidence(state, kept);
    progress.push({
      key,
      repo: scope.repo,
      owner: scope.owner,
      insights: kept.map((insight) => insight.id),
      checkout: null,
      context: {
        org: run.organizationId,
        run_day: run.now,
        citations,
        insights: Object.fromEntries(
          kept.map((insight) => [
            insight.id,
            insight.pieces.filter((piece) => piece in citations),
          ]),
        ),
        insight_prompts: Object.fromEntries(
          kept.map((insight) => [
            insight.id,
            Object.fromEntries(
              [...insight.prompts].filter(([piece]) => piece in citations),
            ),
          ]),
        ),
        corpus: {
          eligible_pieces: stats.eligible_pieces,
          uploaders: stats.users,
        },
        weight: {},
        team_people: teamPeople,
        batch_budget: budget,
        dismissals: fed.dismissals,
        checkout: null,
        documented: [],
      },
      owners,
      input: {
        corpus_stats: {
          eligible_pieces: stats.eligible_pieces,
          uploaders: stats.users,
        },
        insights: index.map((item): InsightBrief => ({
          ...item,
          weight: plans[item.insight_id].weight,
          budget_lines: plans[item.insight_id].budget,
        })),
        budgets: { batch_lines: budget },
        rejected_feedback: fed.rejected.map((item) => item.wire),
        dismissed_insight_keys: fed.dismissedInsights,
      },
      rejected: fed.rejected,
      turns: [],
      receipts: [],
      outcome: null,
    });
  }
  return { insights: plans, scopes: progress, setups };
}

/** The first day of the run's window, `YYYY-MM-DD`. */
function windowStart(run: CuratorRun): string {
  const since = new Date(`${run.now}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - WINDOW_DAYS);
  return since.toISOString().slice(0, 10);
}

/**
 * The insights with their evidence of the window. Only evidence of the
 * window counts, as the corpus counts it: an older entry of an insight adds
 * no person, day, citation or input.
 */
function windowInsights(
  run: CuratorRun,
  state: CuratorStageState,
): InsightEvidence[] {
  const since = windowStart(run);
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  return state.insights.flatMap((insight) => {
    const entries = insight.entries
      .flatMap((id) => byId.get(id) ?? [])
      .filter((entry) => entry.day >= since);
    if (entries.length === 0) return [];
    const repos = new Set(entries.map((e) => e.canonical_repo ?? null));
    const [repo] = [...repos];
    return [
      {
        id: insight.id,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes: insight.quotes,
        entries,
        pieces: unique(entries.map(pieceOf)),
        prompts: intentPromptsByPiece(entries),
        owners: unique(entries.map((e) => e.person)),
        days: unique(entries.map((e) => e.day)).sort(),
        repo: repos.size === 1 && repo ? repo : null,
      },
    ];
  });
}

/**
 * The scope's evidence files and their index, rendered by the core from the
 * run's state alone, so a resumed scope gets the same bytes its turns were
 * asked with. Each cited piece's file holds its whole record: every task
 * and problem the run read of it. People go by a pseudonym.
 */
function scopeEvidence(
  state: CuratorStageState,
  insights: InsightEvidence[],
): ScopeEvidence {
  const cited = new Set(insights.flatMap((insight) => insight.pieces));
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  const records = new Map<
    DreamerPieceId,
    {
      day: string;
      owner: string;
      tasks: Array<Record<string, string>>;
      problems: Array<Record<string, string>>;
    }
  >();
  // The run's entries keep their records' order: tasks, then problems.
  for (const entry of state.entries) {
    const piece = pieceOf(entry);
    if (!cited.has(piece)) continue;
    const record = records.get(piece) ?? {
      day: entry.day,
      owner: pseudonymOf(entry.person),
      tasks: [],
      problems: [],
    };
    records.set(piece, record);
    const id = state.refs[entry.id]?.entryId ?? entry.id;
    if (entry.kind === "task") {
      // The core's entry of a task: `did` as its text, `steps` as needed.
      record.tasks.push({
        id,
        did: entry.text,
        skill: entry.skill,
        steps: entry.needed,
      });
    } else {
      record.problems.push({
        id,
        what: entry.text,
        quote: entry.quote,
        skill: entry.skill,
        needed: entry.needed,
      });
    }
  }
  return JSON.parse(
    evidenceFiles(
      JSON.stringify({
        insights: insights.map((insight) => ({
          id: insight.id,
          kind: insight.kind,
          what: insight.what,
          description: insight.description,
          quotes: insight.quotes.map((quote) => {
            const entry = byId.get(quote.entry);
            return entry ? { ...quote, piece: pieceOf(entry) } : quote;
          }),
          entries: insight.entries.map((entry) => ({
            id: entry.id,
            piece: pieceOf(entry),
            session: entry.session,
            owner: pseudonymOf(entry.person),
            kind: entry.kind,
            text: entry.text,
            quote: entry.quote,
            needed: entry.needed,
            skill: entry.skill,
            day: entry.day,
          })),
        })),
        pieces: [...records].map(
          ([piece, { day, owner, tasks, problems }]) => ({
            piece,
            day,
            owner,
            record: { tasks, problems },
          }),
        ),
      }),
    ),
  );
}

/**
 * The scope's evidence files in a fresh directory, by its real path (the
 * agent canonicalizes it). The caller removes it.
 */
async function writeEvidence(evidence: ScopeEvidence): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "dreamer-evidence-")),
  );
  try {
    for (const file of evidence.files) {
      const target = path.join(dir, file.path);
      // The core names files safely; a path that leaves the dir is a bug.
      if (!target.startsWith(`${dir}${path.sep}`)) {
        throw new Error(`An evidence file leaves its directory: ${file.path}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.text, { flag: "wx" });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

/** A person as the evidence files name them: never their id or name. */
function pseudonymOf(userId: string): string {
  return `person-${createHash("sha256").update(userId).digest("hex").slice(0, 6)}`;
}

type CorpusAnswer = {
  stats: { eligible_pieces: number; users: number };
  support: { supporting: number; eligible: number };
  frictions: Array<{ tool_errors: number; user_interruptions: number }>;
};

/** The labels of the organization, fetched once per canonical repo. */
class FeedbackCache {
  private readonly cache = new Map<string, Promise<DreamerCuratorFeedback>>();
  constructor(
    private readonly organizationId: string,
    /** Rejected edits kept per repo; the default when absent. */
    private readonly limit?: number,
  ) {}

  get(repo: string | null) {
    const key = repo ?? "";
    let found = this.cache.get(key);
    if (!found) {
      found = dreamerFeedback.forCuratorScope({
        organizationId: this.organizationId,
        canonicalRepo: repo,
        limit: this.limit,
      });
      this.cache.set(key, found);
    }
    return found;
  }
}

/**
 * The scope's dismissals for the sink and its rejected edits for the agent:
 * the organization's feedback on the scope's repository, or on the
 * repositories (or none) of a person's insights.
 */
async function scopeFeedback(params: {
  feedback: FeedbackCache;
  repo: string | null;
  insights: InsightEvidence[];
}) {
  const { feedback, repo, insights } = params;
  const sources = repo
    ? [repo]
    : unique(insights.map((insight) => insight.repo ?? "")).map(
        (r) => r || null,
      );

  const dismissals: DismissedIntent[] = [];
  const rejected: RejectedFeedback[] = [];
  const dismissedInsights: string[] = [];
  for (const sourceRepo of sources) {
    const found = await feedback.get(sourceRepo);
    const dismissed = dismissalsOn(found, sourceRepo);
    dismissals.push(...dismissed.dismissals);
    dismissedInsights.push(...dismissed.insights);
    for (const item of found.rejected) {
      rejected.push({
        wire: {
          change: item.changeKind,
          target: item.target,
          feedback: item.feedback,
        },
        from: {
          repo: sourceRepo,
          targetType: item.targetType,
          targetId: item.targetId,
          recordIds: item.recordIds,
        },
      });
    }
  }
  return {
    dismissals,
    rejected,
    dismissedInsights: unique(dismissedInsights),
  };
}

/** The sink's dismissals of one repository's (or no repository's) feedback, and its dismissed insights. */
function dismissalsOn(
  found: DreamerCuratorFeedback,
  sourceRepo: string | null,
): { dismissals: DismissedIntent[]; insights: string[] } {
  const dismissals: DismissedIntent[] = [];
  const insights: string[] = [];
  for (const item of found.dismissed) {
    // A dismissed insight stands for every kind of change.
    const kinds = item.changeKind ? [item.changeKind] : [...CHANGE_KINDS];
    const destination = dismissedDestination(item, sourceRepo);
    for (const kind of kinds) {
      dismissals.push({
        canonical_repo: sourceRepo,
        kind,
        destination,
        pieces: item.pieces.map(dreamerPieceId),
        prompts: item.prompts,
      });
    }
    if (item.targetType === "insight") insights.push(item.targetId);
  }
  return { dismissals, insights };
}

/**
 * Where a dismissed proposal went, as the sink names a destination (D48: a
 * draft there citing mostly its pieces stays dismissed). Null for an
 * insight, or a target the sink would not take as a path: such a dismissal
 * holds by its Jaccard index alone.
 */
function dismissedDestination(
  item: DreamerDismissedIntent,
  repo: string | null,
): Destination | null {
  const path = item.target;
  if (item.targetType !== "proposal" || path === null) return null;
  const owners = unique(item.pieces.map((piece) => piece.userId));
  if (path.startsWith("~/")) {
    return owners.length === 1 && validSegments(path.slice(2))
      ? { kind: "personal", owner: owners[0], path }
      : null;
  }
  const drive = path.split("/")[0].includes(":");
  return repo !== null && !drive && !path.startsWith("~") && validSegments(path)
    ? { kind: "repo", repo, path }
    : null;
}

/** Non-empty `/`-separated segments, none `.` or `..`, no `\` or NUL. */
function validSegments(path: string): boolean {
  return (
    path === path.trim() &&
    !/[\\\0]/.test(path) &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

/**
 * A person's own setup as their `archestra` program uploaded it: the
 * personal rule file and skills, with their texts as frozen bases. Settings
 * files are never uploaded (they hold tokens), so none can be a target.
 */
async function personalSetup(params: {
  organizationId: string;
  owner: string;
}): Promise<PersonalSetup> {
  const items = (
    await AgentSetupItemModel.findForUser({
      organizationId: params.organizationId,
      userId: params.owner,
    })
  ).filter((item) => item.scope === "personal" && item.path.startsWith("~/"));
  const frozen: FrozenTarget[] = [];
  const freeze = (itemPath: string, text: string) =>
    frozen.push({
      destination: { kind: "personal", owner: params.owner, path: itemPath },
      text,
      hash: sha256(text),
    });
  const rule = items.find((item) => item.kind === "rule") ?? null;
  if (rule) freeze(rule.path, rule.text);
  const skills: Record<string, string> = {};
  for (const item of items) {
    if (item.kind !== "skill" || !item.name || item.name in skills) continue;
    skills[item.name] = item.path;
    freeze(item.path, item.text);
  }
  return {
    inventory: {
      rule: rule?.path ?? null,
      settings: [],
      skills,
      skill_root: PERSONAL_SKILL_ROOT,
    },
    frozen,
  };
}

/**
 * One scope: its checkout (a repository scope that cannot be read abstains
 * with the reason), then the agent, whose host tools are this scope's sink.
 */
async function curateScope(params: {
  run: CuratorRun;
  state: CuratorStageState;
  scope: ScopeProgress;
  chat: CuratorChatParams;
  save: () => Promise<void>;
  signal: AbortSignal;
  /** The run's last submission: one at a time, on the shared ledger. */
  ledgerWrites: { last: Promise<unknown> };
}): Promise<void> {
  const { run, scope, save } = params;
  if (!scope.repo) return runScopeAgent(params, null);
  const checkout = await materializeRepoCheckout({
    organizationId: run.organizationId,
    // The entries' canonical repo, as the core keyed the scope.
    repo: scope.repo as CanonicalRepo,
    settings: await getDreamerRepoAccess(run.organizationId),
    commitSha: scope.checkout?.commitSha,
  });
  if (checkout.kind === "abstain") {
    scope.outcome = { kind: "abstained", reason: checkout.reason };
    logger.info(
      { runId: run.runId, scope: scope.key, reason: checkout.reason },
      "[dreamer] The curator abstains on a repository it cannot read",
    );
    await save();
    return;
  }
  try {
    if (scope.checkout?.commitSha !== checkout.commitSha) {
      scope.checkout = { commitSha: checkout.commitSha };
      await save();
    }
    await runScopeAgent(params, {
      root: checkout.repoRoot,
      commitSha: checkout.commitSha,
      index: await indexCheckout(scope.repo, checkout.repoRoot),
    });
  } finally {
    // The cache may evict the checkout once no scope reads it.
    checkout.release();
  }
}

/**
 * The scope's trajectory, with every piece the run's state quotes as its
 * sources: its turns may quote any of them. Null when none can be kept.
 */
async function openTrajectory(
  run: CuratorRun,
  state: CuratorStageState,
  scope: ScopeProgress,
): Promise<string | null> {
  try {
    return await DreamerTrajectoryModel.open({
      lease: { id: run.runId, claim: run.claim, task: run.task },
      scopeKey: scope.key,
      recordIds: unique([
        ...Object.keys(state.evidence),
        ...curatorDependencies(state.curator),
      ]),
      labels: (state.curator?.scopes ?? []).flatMap((each) =>
        each.rejected.map(({ from }) => ({
          targetType: from.targetType,
          targetId: from.targetId,
        })),
      ),
    });
  } catch (error) {
    logger.warn(
      {
        runId: run.runId,
        scope: scope.key,
        errorName: error instanceof Error ? error.name : typeof error,
      },
      "[dreamer] The curator keeps no trajectory of the scope",
    );
    return null;
  }
}

async function runScopeAgent(
  params: Parameters<typeof curateScope>[0],
  repo: { root: string; commitSha: string; index: CheckoutIndexJson } | null,
): Promise<void> {
  const { run, state, scope, save, ledgerWrites } = params;
  // `null` (unknown) is pinned too: only `undefined` is "not looked up yet".
  if (scope.contextWindow === undefined) {
    scope.contextWindow = await contextWindowOf(params.chat);
  }
  const host = new ScopeHost({
    run,
    state,
    scope,
    trajectoryId: await openTrajectory(run, state, scope),
    repo,
    save,
    ledgerWrites,
  });
  // Rebuilt on every attempt from the run's state: the brief names only
  // `/evidence`, never this directory, so a resumed scope replays its turns.
  const scoped = new Set(scope.insights);
  const evidenceDir = await writeEvidence(
    scopeEvidence(
      state,
      windowInsights(run, state).filter((insight) => scoped.has(insight.id)),
    ),
  );
  let result: Awaited<ReturnType<typeof runCuratorAgent>>;
  try {
    result = await runCuratorAgent({
      binaryPath: resolveCuratorAgentBinary(),
      isolation: config.dreamer.curatorIsolation,
      input: {
        ...scope.input,
        canonical_repo: scope.repo,
        commit_sha: repo?.commitSha ?? null,
        repo_root: repo?.root ?? null,
        evidence_dir: evidenceDir,
        system_prompt: curatorAgentSystemPrompt(repo ? "repo" : "personal"),
        model: params.chat.modelName,
        max_turns: AGENT_MAX_TURNS,
        timeout_secs: AGENT_TIMEOUT_SECS,
        context_window_tokens: scope.contextWindow,
      },
      chat: params.chat,
      hostTools: host,
      turns: host,
      abortSignal: params.signal,
    });
  } finally {
    await rm(evidenceDir, { recursive: true, force: true });
  }
  // A write the run lost its claim for ends the attempt, not the scope.
  if (host.lost) throw host.lost;
  let outcome: DreamerCuratorScopeOutcome;
  if (result.ok) {
    outcome = { kind: "done", skipped: result.output.skipped };
  } else {
    if (params.signal.aborted) throw params.signal.reason;
    // The deployment's binary or sandbox is broken: no scope would run.
    if (result.failure.kind === "spawn_failed") {
      throw new DreamerRunError(
        `The curator agent could not start (${errorCode(result.failure.cause) ?? "no code"})`,
      );
    }
    // A turn the run could not account for is the run's failure, not the scope's.
    if (result.failure.kind === "store_failed") throw result.failure.cause;
    outcome = { kind: "failed", reason: result.failure.kind };
  }
  scope.outcome = outcome;
  await host.logOutcome(outcome);
  logger.info(
    {
      runId: run.runId,
      scope: scope.key,
      outcome: scope.outcome.kind,
      routed: scope.receipts.filter(
        (r) => r.tool === "submit_proposal" && r.routed,
      ).length,
    },
    "[dreamer] The curator finished a scope",
  );
  await save();
}

type CheckoutIndexJson = {
  checkout: CoreCheckout;
  docs: string[];
  /** `git grep` globs of the files whose strings are no facts: lockfiles, bundles. */
  not_facts: string[];
};

/** The tracked files of the checkout, as the core indexes them. */
async function indexCheckout(
  repo: string,
  root: string,
): Promise<CheckoutIndexJson> {
  const files = await trackedFiles(root);
  return JSON.parse(checkoutIndex(JSON.stringify({ repo, files })));
}

/**
 * The checkout's tracked files: symlinks with their targets, and the text
 * of the files the core reads (`checkout::wants_text`: package scripts,
 * skills, rule files) when it is UTF-8 and no larger than a base may be.
 * @public — exported for testability
 */
export async function trackedFiles(root: string): Promise<TrackedFile[]> {
  const listing = await git(root, ["ls-files", "-s", "-z"]);
  const files: TrackedFile[] = [];
  for (const line of listing.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const filePath = line.slice(tab + 1);
    if (line.startsWith("120000")) {
      // A link's target is its blob: the checkout holds it as a symlink.
      const object = line.slice(7, tab).split(" ")[0];
      const target = await git(root, ["cat-file", "blob", object]).catch(
        () => null,
      );
      if (target !== null) files.push({ path: filePath, link: target });
      continue;
    }
    const text = wantsText(filePath)
      ? await smallText(path.join(root, filePath))
      : undefined;
    files.push(
      text === undefined ? { path: filePath } : { path: filePath, text },
    );
  }
  return files;
}

/** The core's `TrackedFile`. */
type TrackedFile = { path: string; link?: string; text?: string };

/**
 * Whether the core reads a tracked file's text: mirrors
 * `dreamer_core::checkout::wants_text` (archestra-rs/dreamer-core/src/checkout.rs).
 */
function wantsText(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  return (
    name === "package.json" ||
    name === "SKILL.md" ||
    name === "AGENTS.md" ||
    name === "CLAUDE.md" ||
    name === "GEMINI.md"
  );
}

/** The file's UTF-8 text, or undefined when it is larger than a base, not text, or unreadable. */
async function smallText(file: string): Promise<string | undefined> {
  try {
    const { size } = await stat(file);
    if (size > MAX_BASE_BYTES) return undefined;
    return utf8Text(await readFile(file));
  } catch {
    return undefined;
  }
}

/**
 * The host tools and the turn store of one scope. Every answer the agent
 * gets is in the run's state first: a turn the store has is not asked
 * again, and a tool call the scope has a receipt for gets that receipt.
 */
class ScopeHost implements CuratorHostTools, CuratorTurnStore {
  /** The write that failed for a lost claim; it ends the attempt. */
  lost: unknown = undefined;
  /** Null once the trajectory's logging stopped. */
  private trajectoryId: string | null;
  private readonly facts = new Set<string>();
  private readonly documented = new Set<string>();
  private readonly frozen: FrozenTarget[] = [];
  /** Tracked files that cannot be a base, with why. */
  private readonly unreadable = new Map<string, string>();
  private readonly looked = new Set<string>();
  private citedWithEvidence: Record<string, LivePiece> | undefined;

  constructor(
    private readonly params: {
      run: CuratorRun;
      state: CuratorStageState;
      scope: ScopeProgress;
      /** The scope's trajectory, null when none is kept. */
      trajectoryId: string | null;
      repo: {
        root: string;
        commitSha: string;
        index: CheckoutIndexJson;
      } | null;
      save: () => Promise<void>;
      ledgerWrites: { last: Promise<unknown> };
    },
  ) {
    this.trajectoryId = params.trajectoryId;
  }

  replay(ordinal: number, request: string): StoredTurn | undefined {
    const { scope } = this.params;
    const kept = scope.turns[ordinal];
    if (kept?.hash === request) {
      return "failed" in kept
        ? { kind: "failed", reason: kept.failed, usage: null }
        : { kind: "answered", turn: kept.turn };
    }
    if (kept) {
      // The conversation went another way from here: what came after it is
      // not this conversation's.
      scope.turns.length = ordinal;
      scope.receipts = scope.receipts.filter((r) => r.turn < ordinal);
    }
    return undefined;
  }

  async admit(): Promise<void> {
    try {
      await DreamerRunModel.admit(this.lease());
    } catch (error) {
      this.lost ??= error;
      throw error;
    }
  }

  async record(
    ordinal: number,
    request: string,
    stored: StoredTurn,
    asked: AskedTurn,
  ): Promise<void> {
    const { scope } = this.params;
    scope.turns.length = ordinal;
    // A summary the provider answered is billed whether or not it is taken.
    let usage: CuratorTurnRecord["usage"] | null;
    switch (stored.kind) {
      case "failed":
        scope.turns.push({ hash: request, failed: stored.reason });
        usage = stored.usage;
        break;
      case "answered":
        scope.turns.push({ hash: request, turn: stored.turn });
        usage = stored.turn.usage;
        break;
    }
    if (usage) {
      try {
        await DreamerRunModel.addTokens({
          ...this.lease(),
          stage: "curator",
          usage,
          call: true,
        });
      } catch (error) {
        this.lost ??= error;
        throw error;
      }
    }
    await this.persist();
    await this.log(ordinal, stored, asked);
  }

  /** Add a host-tool answer to its turn in the trajectory; failing, stop logging. */
  private async logHostResult(
    call: HostToolCall,
    tool: DreamerCuratorHostResult["tool"],
    result: ResolveTargetResult | SubmitProposalResult,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.appendHostResult({
        trajectoryId,
        hostResult: { callId: call.toolCallId, tool, result },
      }),
    );
  }

  /** Record how the scope's agent ended; failing, stop logging. */
  async logOutcome(outcome: DreamerCuratorScopeOutcome): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.setOutcome({ trajectoryId, outcome }),
    );
  }

  /**
   * Write to the trajectory while it is kept. It is for debugging: a failed
   * write ends the logging, never the scope.
   */
  private async logging(
    write: (trajectoryId: string) => Promise<void>,
  ): Promise<void> {
    if (this.trajectoryId === null) return;
    try {
      await write(this.trajectoryId);
    } catch (error) {
      this.trajectoryId = null;
      logger.warn(
        {
          runId: this.params.run.runId,
          scope: this.params.scope.key,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        "[dreamer] The curator stops logging the scope's trajectory",
      );
    }
  }

  /**
   * Append the kept turn to the scope's trajectory. The trajectory is for
   * debugging: a failed write ends the logging, never the scope.
   */
  private async log(
    ordinal: number,
    stored: StoredTurn,
    asked: AskedTurn,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.appendTurn({
        trajectoryId,
        ordinal,
        purpose: asked.purpose,
        input: asked.input,
        output:
          stored.kind === "answered"
            ? { kind: "answered", ...replyOf(stored.turn) }
            : { kind: "failed", reason: stored.reason, usage: stored.usage },
      }),
    );
  }

  async resolveTarget(
    args: ResolveTargetArgs,
    call: HostToolCall,
  ): Promise<ResolveTargetResult> {
    const target = this.sinkTarget(args.target, args.citations);
    // A target is frozen in memory only: a resumed run reads it again at
    // the pinned commit, so a later submission checks against its base.
    const unreadable =
      typeof target === "string" ? undefined : await this.freeze(target);
    const kept = this.receipt("resolve_target", call);
    if (kept?.tool === "resolve_target") {
      // Logged again: a stop between the receipt and its log lost it.
      const replayed = this.replayResolve(kept);
      await this.logHostResult(call, "resolve_target", replayed);
      return replayed;
    }
    let result: ResolveTargetResult;
    let resolved: KeptResolved | null = null;
    if (typeof target === "string") {
      result = { status: "abstain", reason: target };
    } else if (unreadable) {
      result = { status: "abstain", reason: unreadable };
    } else {
      const outcome = JSON.parse(
        sinkResolve(
          JSON.stringify({
            target,
            citations: args.citations,
            ledger: this.ledger(),
            context: this.context(),
          }),
        ),
      ) as { resolved: CoreResolved } | { abstain: Record<string, unknown> };
      if ("resolved" in outcome) {
        const base = outcome.resolved.base;
        resolved = {
          ...outcome.resolved,
          base:
            base.state === "existing"
              ? { state: "existing", hash: base.hash }
              : base,
        };
        result = {
          status: "resolved",
          destination: destinationName(outcome.resolved.destination),
          base_text: base.state === "existing" ? base.text : "",
          base_hash: base.state === "existing" ? base.hash : "",
          remaining_budget_lines: outcome.resolved.remaining_budget,
        };
      } else {
        result = { status: "abstain", reason: describe(outcome.abstain) };
      }
    }
    this.params.scope.receipts.push({
      tool: "resolve_target",
      turn: call.turn,
      callId: call.toolCallId,
      target: JSON.stringify(target),
      result:
        result.status === "resolved"
          ? {
              status: result.status,
              destination: result.destination,
              base_hash: result.base_hash,
              remaining_budget_lines: result.remaining_budget_lines,
            }
          : result,
      resolved,
    });
    await this.persist();
    await this.logHostResult(call, "resolve_target", result);
    return result;
  }

  async submitProposal(
    args: SubmitProposalArgs,
    call: HostToolCall,
  ): Promise<SubmitProposalResult> {
    const kept = this.receipt("submit_proposal", call);
    if (kept) {
      const replayed = kept.result as SubmitProposalResult;
      await this.logHostResult(call, "submit_proposal", replayed);
      return replayed;
    }
    const finish = async (
      result: SubmitProposalResult,
      routed: Routed | null,
      ledger: CoreLedger | null,
    ) => {
      this.params.scope.receipts.push({
        tool: "submit_proposal",
        turn: call.turn,
        callId: call.toolCallId,
        result,
        routed,
        ledger,
      });
      await this.persist();
      await this.logHostResult(call, "submit_proposal", result);
      return result;
    };
    const reject = (reason: string) =>
      finish({ status: "rejected", reason }, null, null);

    const target = this.sinkTarget(args.target, args.citations);
    if (typeof target === "string") return reject(target);
    // A resumed run may reach a submission before it names the target again.
    await this.freeze(target);
    const resolved = this.resolved(JSON.stringify(target));
    if (!resolved) return reject("call resolve_target for this target first");
    if (resolved === BASE_CHANGED) return reject(BASE_CHANGED);
    const draft = {
      change: args.change,
      target,
      edits: args.edits.map((edit): CoreEdit =>
        edit.old === ""
          ? { append: { text: edit.new } }
          : { replace: { anchor: edit.old, with: edit.new } },
      ),
      references: args.references ?? [],
      citations: args.citations,
      grounding: args.grounding,
      insight_ids: args.insight_ids,
      rationale: args.rationale,
    };
    const unsearched = await this.lookUp(draft.grounding);
    if (unsearched) return reject(unsearched);
    // Other scopes may edit the same files: their accepted edits count
    // against this one until its receipt is kept.
    return this.writingLedger(async () => {
      const before = this.ledger();
      const outcome = JSON.parse(
        sinkSubmit(
          JSON.stringify({
            draft,
            resolved,
            ledger: before,
            context: this.context(),
          }),
        ),
      ) as
        | { routed: Routed; ledger: CoreLedger }
        | { rejected: Record<string, unknown>; ledger: CoreLedger };
      if ("rejected" in outcome) return reject(describe(outcome.rejected));

      const { routed } = outcome;
      if (await this.proposedBefore(routed)) {
        return reject(
          "exactly this change was proposed before: propose something else or nothing",
        );
      }
      return finish(
        { status: "accepted", proposal_ref: routed.fingerprint.slice(0, 12) },
        routed,
        ownLedgerAfter(
          this.ownLedger(),
          before,
          outcome.ledger,
          routed.destination,
        ),
      );
    });
  }

  // === private ===

  private lease(): DreamerRunLease {
    const { run } = this.params;
    return { id: run.runId, claim: run.claim, task: run.task };
  }

  private async persist(): Promise<void> {
    try {
      await this.params.save();
    } catch (error) {
      this.lost ??= error;
      throw error;
    }
  }

  /** A kept resolve answer, its base text read again from the frozen bases. */
  private replayResolve(
    kept: Extract<Receipt, { tool: "resolve_target" }>,
  ): ResolveTargetResult {
    const { result, resolved } = kept;
    if (result.status === "abstain") return result;
    if (result.base_text !== undefined) {
      return { ...result, base_text: result.base_text };
    }
    if (resolved?.base.state !== "existing")
      return { ...result, base_text: "" };
    const text = this.baseText(resolved.destination, resolved.base.hash);
    return text === undefined
      ? { status: "abstain", reason: BASE_CHANGED }
      : { ...result, base_text: text };
  }

  /** The text of a frozen base, when the destination still has it at `hash`. */
  private baseText(destination: Destination, hash: string): string | undefined {
    const name = destinationName(destination);
    return [...this.pinnedSetups().frozen, ...this.frozen].find(
      (f) => f.hash === hash && destinationName(f.destination) === name,
    )?.text;
  }

  private receipt(tool: Receipt["tool"], call: HostToolCall) {
    return this.params.scope.receipts.find(
      (r) =>
        r.tool === tool && r.turn === call.turn && r.callId === call.toolCallId,
    );
  }

  /**
   * The agent names a target; the scope says whose repository it is in, and
   * a person's scope whose home. In a repository scope a personal target is
   * the home of the one person the citations come from.
   */
  private sinkTarget(
    target: ResolveTargetArgs["target"],
    citations: string[],
  ): CoreTarget | string {
    const { scope, repo } = this.params;
    const inRepo = scope.repo && repo ? scope.repo : null;
    const cited = unique(
      citations.flatMap((piece) => scope.context.citations[piece]?.owner ?? []),
    );
    const owner = scope.owner ?? (cited.length === 1 ? cited[0] : null);
    const noOwner =
      "foreign_evidence: a personal target cites one person's evidence only";
    switch (target.kind) {
      case "repo_file":
        return inRepo
          ? { kind: "repo_file", repo: inRepo, rel_path: target.rel_path }
          : "no_checkout: this scope has no repository";
      case "repo_skill":
        return inRepo
          ? { kind: "repo_skill", repo: inRepo, skill_path: target.skill_path }
          : "no_checkout: this scope has no repository";
      case "personal_settings":
        return owner
          ? { kind: "personal_settings", owner, path: target.path }
          : noOwner;
      case "personal_skill":
        return owner
          ? { kind: "personal_skill", owner, name: target.name }
          : noOwner;
      case "personal_rule":
        return owner ? { kind: "personal_rule", owner } : noOwner;
    }
  }

  /**
   * The text of a repo target's file at the pinned commit, the first time it
   * is named. A file too large or not text is no base: why it is not, for the
   * target to abstain with. Its bytes never reach the run's state.
   */
  private async freeze(target: CoreTarget): Promise<string | undefined> {
    const { repo } = this.params;
    if (!repo) return;
    const found = JSON.parse(
      checkoutBasePath(
        JSON.stringify({ checkout: repo.index.checkout, target }),
      ),
    ) as string | null;
    if (found === null) return;
    const known = this.frozen.some(
      (f) => f.destination.kind === "repo" && f.destination.path === found,
    );
    if (known) return;
    if (this.unreadable.has(found)) return this.unreadable.get(found);
    const file = path.join(repo.root, found);
    let bytes: Buffer;
    try {
      const { size } = await stat(file);
      if (size > MAX_BASE_BYTES) {
        const reason = `base_too_large: the file has ${size} bytes, at most ${MAX_BASE_BYTES} can be edited`;
        this.unreadable.set(found, reason);
        return reason;
      }
      bytes = await readFile(file);
    } catch {
      return;
    }
    const text = utf8Text(bytes);
    if (text === undefined) {
      const reason = "base_not_text: the file is not UTF-8 text";
      this.unreadable.set(found, reason);
      return reason;
    }
    this.frozen.push({
      destination: {
        kind: "repo",
        repo: repo.index.checkout.repo,
        path: found,
      },
      text,
      hash: sha256(text),
    });
  }

  /**
   * Each new grounding value of a draft, as a whole token: a fact when a
   * tracked file other than a lockfile or bundle has it, documented when a
   * README, doc, skill or rule file has it (D41). When the repository could
   * not be searched, why: a value not known absent could pass as new.
   */
  private async lookUp(
    grounding: SubmitProposalArgs["grounding"],
  ): Promise<string | undefined> {
    const { repo } = this.params;
    if (!repo) return;
    const lookups = JSON.parse(
      groundingLookups(JSON.stringify(grounding)),
    ) as Array<{ value: string; pattern: string }>;
    for (const { value, pattern } of lookups) {
      if (this.looked.has(value)) continue;
      let found: { fact: boolean; documented: boolean };
      try {
        found = await occurrences(repo, pattern);
      } catch (error) {
        logger.warn(
          { runId: this.params.run.runId, code: errorCode(error) },
          "[dreamer] The curator could not search the repository for a grounding value",
        );
        return `grounding_lookup_failed: the repository could not be searched for ${JSON.stringify(value)}; submit again or drop it`;
      }
      this.looked.add(value);
      if (found.fact) this.facts.add(value);
      if (found.documented) this.documented.add(value);
    }
  }

  private context() {
    const { scope, repo } = this.params;
    return {
      ...scope.context,
      citations: this.citations(),
      checkout: repo
        ? { ...repo.index.checkout, facts: [...this.facts] }
        : null,
      documented: unique([...scope.context.documented, ...this.documented]),
      personal: this.pinnedSetups().personal,
      frozen: [...this.pinnedSetups().frozen, ...this.frozen],
    };
  }

  /** The cited pieces, each with the text its evidence files show. */
  private citations(): Record<string, LivePiece> {
    this.citedWithEvidence ??= withEvidence(
      this.params.scope.context.citations,
      this.params.state,
    );
    return this.citedWithEvidence;
  }

  /** The owners' setups the scope was planned with, wherever its state pinned them. */
  private pinnedSetups(): {
    personal: Record<string, PersonalInventory>;
    frozen: FrozenTarget[];
  } {
    const { scope, state } = this.params;
    const setups = (scope.owners ?? []).flatMap((owner) => {
      const setup = state.curator?.setups?.[owner];
      return setup ? [[owner, setup] as const] : [];
    });
    return {
      personal: {
        ...scope.context.personal,
        ...Object.fromEntries(
          setups.map(([owner, setup]) => [owner, setup.inventory]),
        ),
      },
      frozen: [
        ...(scope.context.frozen ?? []),
        ...setups.flatMap(([, setup]) => setup.frozen),
      ],
    };
  }

  /**
   * The fit ledger of the run's scopes together: a person's own files can
   * take edits from their scope and from a repository's. Each scope keeps
   * only its own accepted edits, so a resumed or replayed scope adds exactly
   * what its kept receipts accepted. The other scopes' edits only count
   * against the budget and the anchors; their text never reaches this agent.
   */
  private ledger(): CoreLedger {
    const { state, scope } = this.params;
    return mergedLedger((state.curator?.scopes ?? [scope]).map(scopeLedger));
  }

  private ownLedger(): CoreLedger {
    return scopeLedger(this.params.scope);
  }

  /** `work`, after every earlier submission to the shared ledger. */
  private writingLedger<T>(work: () => Promise<T>): Promise<T> {
    const { ledgerWrites } = this.params;
    const next = ledgerWrites.last.catch(() => {}).then(work);
    ledgerWrites.last = next;
    return next;
  }

  /** The sink's last resolve of `target`, its base text read again. */
  private resolved(target: string): CoreResolved | typeof BASE_CHANGED | null {
    let kept: KeptResolved | null = null;
    for (const r of this.params.scope.receipts) {
      if (r.tool === "resolve_target" && r.target === target && r.resolved) {
        kept = r.resolved;
      }
    }
    if (kept?.base.state !== "existing") return kept as CoreResolved | null;
    const text =
      kept.base.text ?? this.baseText(kept.destination, kept.base.hash);
    if (text === undefined) return BASE_CHANGED;
    return { ...kept, base: { ...kept.base, text } };
  }

  /** The same edit, by its fingerprint: in this run, or any proposal the organization has. */
  private async proposedBefore(routed: Routed): Promise<boolean> {
    const { run, state } = this.params;
    const inRun = (state.curator?.scopes ?? []).some((scope) =>
      scope.receipts.some(
        (r) =>
          r.tool === "submit_proposal" &&
          r.routed?.fingerprint === routed.fingerprint,
      ),
    );
    return (
      inRun ||
      (await dreamerFeedback.hasFingerprint({
        organizationId: run.organizationId,
        scope: routed.audience,
        fingerprint: routed.fingerprint,
      }))
    );
  }
}

/** The core's `SinkLedger`: per destination, the accepted edits to replay. */
type CoreLedger = {
  targets: Array<{
    destination: Destination;
    base_hash: string | null;
    accepted: unknown[];
    changed: number;
  }>;
};

/** A scope's own ledger: the one its last accepted submission left. */
function scopeLedger(scope: ScopeProgress): CoreLedger {
  let ledger: CoreLedger | null = null;
  for (const r of scope.receipts) {
    if (r.tool === "submit_proposal" && r.ledger !== null) ledger = r.ledger;
  }
  return ledger ?? (JSON.parse(sinkLedgerNew()) as CoreLedger);
}

/** Several scopes' ledgers as one: each destination's edits of all of them. */
function mergedLedger(ledgers: CoreLedger[]): CoreLedger {
  const byName = new Map<string, CoreLedger["targets"][number]>();
  for (const ledger of ledgers) {
    for (const target of ledger.targets) {
      const name = destinationName(target.destination);
      const seen = byName.get(name);
      byName.set(
        name,
        seen
          ? {
              ...seen,
              accepted: [...seen.accepted, ...target.accepted],
              changed: seen.changed + target.changed,
            }
          : target,
      );
    }
  }
  return { targets: [...byName.values()] };
}

/**
 * The scope's own ledger after the sink accepted one edit of `destination`
 * on the shared ledger `before`, which it returned as `after`.
 */
function ownLedgerAfter(
  own: CoreLedger,
  before: CoreLedger,
  after: CoreLedger,
  destination: Destination,
): CoreLedger {
  const name = destinationName(destination);
  const of = (ledger: CoreLedger) =>
    ledger.targets.find((t) => destinationName(t.destination) === name);
  const added = of(after);
  if (!added) return own;
  return mergedLedger([
    own,
    {
      targets: [
        {
          ...added,
          accepted: added.accepted.slice(of(before)?.accepted.length ?? 0),
          changed: added.changed - (of(before)?.changed ?? 0),
        },
      ],
    },
  ]);
}

/** The core's `Resolved`, with the fields the host reads. */
type CoreResolved = {
  destination: Destination;
  base:
    | { state: "existing"; text: string; hash: string }
    | { state: "new" }
    | { state: "unread" };
  remaining_budget: number;
};

/** Why an insight of the scope got no change, or nothing when it got one. */
function whyNoChange(
  scope: ScopeProgress,
  insightId: string,
): { category: DreamerSkipReason | null; detail: string } | undefined {
  switch (scope.outcome?.kind) {
    case undefined:
      return undefined;
    case "abstained":
      return {
        category: null,
        detail: `The repository could not be read (${scope.outcome.reason.replaceAll("_", " ")}), so no change was proposed`,
      };
    case "failed":
      return {
        category: null,
        detail: `The curator stopped before proposing a change (${scope.outcome.reason.replaceAll("_", " ")})`,
      };
    case "done": {
      const skipped = scope.outcome.skipped.find(
        (s) => s.insight_id === insightId,
      );
      return skipped
        ? { category: skipped.category, detail: skipped.detail }
        : { category: null, detail: "The curator proposed no change for it" };
    }
  }
}

/** The body the proposals UI reads: `lesson`, `to.path`, and the change by its kind. */
function bodyOf(routed: Routed): DreamerProposalBody {
  const added = routed.edits.map((edit) =>
    "append" in edit ? edit.append.text : edit.replace.with,
  );
  return {
    lesson: routed.rationale,
    to: {
      scope: routed.audience,
      path: routed.destination.path,
      destination: destinationName(routed.destination),
    },
    edits: routed.edits.map((edit) =>
      "append" in edit
        ? { old: "", new: edit.append.text }
        : { old: edit.replace.anchor, new: edit.replace.with },
    ),
    text: added.join("\n"),
    new_skill:
      routed.change === "new_skill"
        ? {
            name: routed.skill ?? null,
            text: added.join("\n"),
            references: routed.references,
          }
        : null,
    grounding: routed.grounding,
    weight: routed.weight,
    budget: routed.budget,
    fit: routed.fit,
  };
}

/**
 * What the run says of scopes the curator could not finish, or null. When
 * no scope finished and one failed, the run fails instead.
 */
function failureNotice(scopes: ScopeProgress[]): string | null {
  const failed = scopes.flatMap((scope) =>
    scope.outcome?.kind === "failed" ? [scope.outcome.reason] : [],
  );
  if (failed.length === 0) return null;
  const why = unique(failed.map(failureWords)).join("; ");
  if (!scopes.some((scope) => scope.outcome?.kind === "done")) {
    throw new DreamerRunError(`The curator could not finish: ${why}`);
  }
  return `The curator could not finish ${failed.length} of ${scopes.length} parts: ${why}`;
}

function failureWords(kind: string): string {
  switch (kind) {
    case "timed_out":
      return "it ran out of time";
    case "model_failed":
      return "a model call failed";
    case "truncated":
      return "a model answer was cut short";
    case "host_tool_failed":
      return "checking a proposal failed";
    case "exited":
      return "the agent stopped";
    default:
      return "the agent did not answer as expected";
  }
}

/**
 * The cited pieces with the texts their evidence files show: every task and
 * problem of the piece's record, as `scopeEvidence` renders them.
 */
function withEvidence(
  citations: Record<string, LivePiece>,
  state: CuratorStageState,
): Record<string, LivePiece> {
  const texts = new Map<string, string[]>();
  for (const e of state.entries) {
    const piece = pieceOf(e);
    if (!(piece in citations)) continue;
    const found = texts.get(piece) ?? [];
    found.push(e.text, e.quote, e.needed);
    texts.set(piece, found);
  }
  return Object.fromEntries(
    Object.entries(citations).map(([key, piece]) => [
      key,
      { ...piece, evidence: (texts.get(key) ?? []).join("\n") },
    ]),
  );
}

/** UTF-8 text without NUL, or undefined. */
function utf8Text(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)
    ? code
    : undefined;
}

function destinationName(destination: Destination): string {
  return destination.kind === "repo"
    ? `repo:${destination.repo}:${destination.path}`
    : `personal:${destination.owner}:${destination.path}`;
}

/** A sink error as the agent reads it: its code, then its details. */
function describe(error: Record<string, unknown>): string {
  const { code, ...details } = error;
  return Object.keys(details).length > 0
    ? `${String(code)}: ${JSON.stringify(details)}`
    : String(code);
}

/** The record of each cited piece, from the run's entries. */
function recordsByPiece(
  state: CuratorStageState,
): Map<DreamerPieceId, { recordId: string; pieceKey: string }> {
  const found = new Map<
    DreamerPieceId,
    { recordId: string; pieceKey: string }
  >();
  for (const entry of state.entries) {
    const ref = state.refs[entry.id];
    const piece = pieceOf(entry);
    if (ref && !found.has(piece))
      found.set(piece, { recordId: ref.recordId, pieceKey: entry.session });
  }
  return found;
}

/**
 * The prompts the entries of each piece come from: a piece with an entry
 * that names none has none known.
 */
function promptsByPiece(
  entries: CuratorEntry[],
): Map<DreamerPieceId, DreamerPromptHash[]> {
  const found = new Map<DreamerPieceId, DreamerPromptHash[] | null>();
  for (const entry of entries) {
    const piece = pieceOf(entry);
    const known = found.has(piece) ? found.get(piece) : [];
    const own = entry.prompt_hashes ?? [];
    found.set(piece, known && own.length > 0 ? [...known, ...own] : null);
  }
  return new Map(
    [...found].flatMap(([piece, prompts]) =>
      prompts ? [[piece, unique(prompts).sort()]] : [],
    ),
  );
}

/** `promptsByPiece`, of each piece's person, as `sameIntent` compares them. */
function intentPromptsByPiece(
  entries: CuratorEntry[],
): Map<DreamerPieceId, DreamerIntentPrompt[]> {
  const owners = new Map(
    entries.map((entry) => [pieceOf(entry), entry.person]),
  );
  return new Map(
    [...promptsByPiece(entries)].flatMap(([piece, prompts]) => {
      const owner = owners.get(piece);
      return owner === undefined
        ? []
        : [[piece, prompts.map((hash) => dreamerIntentPrompt(owner, hash))]];
    }),
  );
}

/** The insight's evidence as `sameIntent` compares it. */
function intentOf(insight: InsightEvidence): DreamerIntentEvidence {
  const known = insight.pieces.every((piece) => insight.prompts.has(piece));
  return {
    pieces: insight.pieces,
    prompts: known
      ? unique(
          insight.pieces.flatMap((piece) => insight.prompts.get(piece) ?? []),
        )
      : null,
  };
}

/** The entry's piece: its session's, of its person. */
function pieceOf(entry: CuratorEntry): DreamerPieceId {
  return dreamerPieceId({ userId: entry.person, pieceKey: entry.session });
}

/** The scope model's context window, as the model catalog knows it. */
async function contextWindowOf(
  chat: CuratorChatParams,
): Promise<number | null> {
  const model = await ModelModel.findByProviderAndModelId(
    chat.provider,
    chat.modelName,
  );
  return model ? ModelModel.resolveEffectiveContextLength(model) : null;
}

async function teamPeopleOf(organizationId: string): Promise<number> {
  return (await coreThresholds(organizationId)).team_people;
}

function daysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/**
 * Where a grounding value's `pattern` occurs: in a tracked file that states
 * facts, and in a doc. Doc paths go literally: a `[id].mdx` is no glob.
 */
async function occurrences(
  repo: { root: string; index: CheckoutIndexJson },
  pattern: string,
): Promise<{ fact: boolean; documented: boolean }> {
  const notFacts = repo.index.not_facts.map((glob) => `:(exclude,glob)${glob}`);
  if (!(await grepFound(repo.root, pattern, notFacts))) {
    return { fact: false, documented: false };
  }
  for (let k = 0; k < repo.index.docs.length; k += PATHSPEC_CHUNK) {
    const docs = repo.index.docs
      .slice(k, k + PATHSPEC_CHUNK)
      .map((doc) => `:(literal)${doc}`);
    if (await grepFound(repo.root, pattern, docs)) {
      return { fact: true, documented: true };
    }
  }
  return { fact: true, documented: false };
}

/**
 * Whether the ERE `pattern` matches a line of a tracked text file of
 * `pathspecs`. Only git's "no match" (exit 1) is absence: an error or a
 * timeout throws.
 */
async function grepFound(
  root: string,
  pattern: string,
  pathspecs: string[],
): Promise<boolean> {
  try {
    await git(root, [
      "grep",
      "-q",
      "-E",
      "-I",
      "-e",
      pattern,
      "--",
      ...pathspecs,
    ]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** Local git in a read-only checkout, with none of the host's git setup. */
async function git(root: string, args: string[]): Promise<string> {
  const env = await isolatedGitEnv({});
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", root, ...args],
      {
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
