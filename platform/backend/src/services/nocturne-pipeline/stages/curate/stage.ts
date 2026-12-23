import { rm } from "node:fs/promises";
import { curatorAgentSystemPrompt } from "@archestra/nocturne-rs";
import type * as Wire from "@archestra/nocturne-rs/wire";
import config from "@/config";
import logger from "@/logging";
import ModelModel from "@/models/model";
import type { CanonicalRepo } from "@/models/nocturne-canonical-repo";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneTrajectoryModel from "@/models/nocturne-trajectory";
import type {
  NocturneCuratorFailureReason,
  NocturneCuratorKeptOutcome,
  NocturneCuratorScopeFailure,
  NocturneCuratorScopeRef,
} from "@/types/nocturne";
import {
  type CuratorChatParams,
  type CuratorFailedAt,
  type CuratorRunFailure,
  type CuratorRunResult,
  resolveCuratorAgentBinary,
  runCuratorAgent,
} from "../../../nocturne-curator-agent";
import { NocturneModelFailed } from "../../../nocturne-llm";
import { materializeRepoCheckout } from "../../../nocturne-repo-checkout";
import {
  NocturneRunError,
  writeQueue,
  errorCode,
  errorName,
} from "../../../nocturne-run-support";
import { getNocturneRepoAccess } from "../../../nocturne-settings";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import { pool } from "../../run/pool";
import type { CuratorStage } from "../../run/state";
import { publishScope } from "../publish";
import { proposalScorer } from "../score";
import { type ScopeCheckout, shallowCommits, trackedFiles } from "./checkout";
import { runFacts, windowStart, writeEvidence } from "./evidence";
import { revalidateScopes } from "./feedback";
import { historyFiles, pinHistory } from "./history";
import { type LedgerWrites, ScopeHost } from "./host";
import { pinPending } from "./pending";
import { planScopes } from "./plan";
import {
  type CuratorProgress,
  curatorDependencies,
  type ScopeProgress,
  unique,
} from "./progress";
import { pinRunProposals } from "./run-proposals";

/**
 * The curator stage: an agent per scope (a canonical repository at a pinned
 * commit, or a person's own setup), its proposals going through the core's
 * sink. Every answered turn and tool result is kept in the run's state, so a
 * resumed scope never asks the provider a turn it has.
 *
 * The repositories' scopes run first, then each person's own, which is told
 * what those proposed: else both propose the same change. Each scope is
 * scored and published as it ends, finished or not.
 */
export async function curate(params: {
  run: RunContext;
  state: CuratorStage;
  chat: CuratorChatParams;
  signal: AbortSignal;
}): Promise<{ notice: string | null }> {
  const { run, state } = params;
  const checkpoint = () => run.checkpoint(state);
  if (!state.curator) {
    state.curator = await planScopes({ run, state });
    await checkpoint();
  } else if (await revalidateScopes(run, state.curator)) {
    await checkpoint();
  }
  const progress = state.curator;
  const write = writeQueue();
  const save = () => write(checkpoint);
  const score = proposalScorer({ run, state, save });
  const ledgerWrites: LedgerWrites = { last: Promise.resolve() };
  // The first scope that fails the attempt stops the others.
  const phase = (scopes: ScopeProgress[]) =>
    pool({
      items: scopes.filter((scope) => !scope.published),
      limit: SCOPE_CONCURRENCY,
      signal: params.signal,
      fn: async (scope, signal) => {
        if (!scope.outcome) {
          await curateScope({
            ...params,
            progress,
            scope,
            save,
            signal,
            ledgerWrites,
          });
        }
        await score(scope, signal);
        await write(() => publishScope({ run, state, scope }));
      },
    });
  await phase(progress.scopes.filter((scope) => scope.repo !== null));
  if (await pinRunProposals(run, progress)) await save();
  await phase(progress.scopes.filter((scope) => scope.repo === null));
  const end = nocturneCore.curatorEnd(progress.scopes.map(scopeEnd));
  if (end.kind === "failed") throw new NocturneRunError(end.error);
  return { notice: end.notice };
}

// === internal ===

const SCOPE_CONCURRENCY = 6;

/** How the scope ended, a failure in the run's own words. */
function scopeEnd({ key, repo, outcome }: ScopeProgress): Wire.ScopeEnd {
  switch (outcome?.kind) {
    case "done":
      return { kind: "done" };
    case "failed":
      return repo === null
        ? { kind: "personal_failed", why: failureWords(outcome.reason) }
        : { kind: "repo_failed", why: repoFailureWords(key, outcome) };
    default:
      return { kind: "abstained" };
  }
}

function repoFailureWords(
  scopeKey: string,
  outcome: Extract<NocturneCuratorKeptOutcome, { kind: "failed" }>,
): string {
  const words = failureWords(outcome.reason);
  // An outcome kept before failures were attributed says only why.
  if (!outcome.failure) return `${scopeKey}: ${words}`;
  const { turn, purpose, detail } = outcome.failure;
  const at = `turn ${turn}${purpose === null ? "" : ` (${purpose})`}`;
  return `${scopeKey} at ${at}: ${words}${detail === null ? "" : ` (${detail})`}`;
}

/** A failure of the scope that ends it, as the run keeps it. */
function scopeFailure(
  scope: ScopeProgress,
  failure: ScopeFailure,
  at: CuratorFailedAt,
): NocturneCuratorScopeFailure {
  return {
    scope: scopeRef(scope),
    turn: at.ordinal,
    purpose: at.purpose,
    beforeAnsweredTurn: at.beforeAnsweredTurn,
    ...reasonOf(failure),
  };
}

/** The failures that end a scope; the others end the run or start the scope over. */
type ScopeFailure = Exclude<
  CuratorRunFailure,
  { kind: "store_failed" | "spawn_failed" | "started_over" }
>;

function scopeRef(scope: ScopeProgress): NocturneCuratorScopeRef {
  if (scope.repo !== null) return { kind: "repo", scopeKey: scope.key };
  if (scope.owner === null) {
    throw new NocturneRunError(
      "A curator scope has neither a repository nor a person",
    );
  }
  return { kind: "personal", userId: scope.owner };
}

/** Why, in the host's own words: never a provider's or the model's message. */
function reasonOf(failure: ScopeFailure): {
  reason: NocturneCuratorFailureReason;
  detail: string | null;
} {
  switch (failure.kind) {
    case "model_failed":
      return {
        reason: failure.kind,
        // Its message is built from status codes and error names alone.
        detail: bounded(
          failure.cause instanceof NocturneModelFailed
            ? failure.cause.message
            : errorTokens(failure.cause),
        ),
      };
    case "host_tool_failed":
      return {
        reason: failure.kind,
        detail: bounded(
          `${failure.tool}: ${errorTokens(failure.cause) ?? "failed"}`,
        ),
      };
    case "protocol":
      return { reason: failure.kind, detail: bounded(failure.detail) };
    case "exited":
      return {
        reason: failure.kind,
        detail: bounded(
          failure.signal !== null
            ? `signal ${failure.signal}`
            : `exit code ${failure.code}`,
        ),
      };
    case "truncated":
    case "timed_out":
    case "aborted":
    case "invalid_output":
    case "foreign_frame":
      return { reason: failure.kind, detail: null };
  }
}

function errorTokens(error: unknown): string | null {
  const said = [errorName(error), errorCode(error)].filter(
    (part) => part !== undefined,
  );
  return said.length > 0 ? said.join(", ") : null;
}

/** A detail's longest length: a protocol detail may name a tool the model made up. */
const DETAIL_MAX_CHARS = 200;

function bounded(detail: string | null): string | null {
  if (detail === null) return null;
  return detail.length > DETAIL_MAX_CHARS
    ? `${detail.slice(0, DETAIL_MAX_CHARS - 1)}…`
    : detail;
}

function failureWords(kind: string): string {
  switch (kind) {
    case "timed_out":
      return "it stopped making progress";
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
 * One scope: its checkout (a repository scope that cannot be read abstains
 * with the reason), then the agent, whose host tools are this scope's sink.
 */
async function curateScope(params: ScopeParams): Promise<void> {
  const { run, scope, save } = params;
  if (!scope.repo) return runScopeAgent(params, null);
  const checkout = await materializeRepoCheckout({
    organizationId: run.organizationId,
    // The entries' canonical repo, as the core keyed the scope.
    repo: scope.repo as CanonicalRepo,
    settings: await getNocturneRepoAccess(run.organizationId),
    commitSha: scope.checkout?.commitSha,
    // No draft cites evidence older than the window: blame reads back to it.
    historySince: new Date(`${windowStart(run)}T00:00:00Z`),
  });
  if (checkout.kind === "abstain") {
    scope.outcome = { kind: "abstained", reason: checkout.reason };
    logger.info(
      { runId: run.runId, scope: scope.key, reason: checkout.reason },
      "[nocturne] The curator abstains on a repository it cannot read",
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
      commit: checkout.commitSha,
      shallow: await shallowCommits(checkout.repoRoot),
      index: nocturneCore.checkoutIndex({
        repo: scope.repo,
        files: await trackedFiles(checkout.repoRoot),
      }),
    });
  } finally {
    // The cache may evict the checkout once no scope reads it.
    checkout.release();
  }
}

// The agent explores as much as a scope needs. The longest it went between two decisions was 3 min.
const AGENT_MAX_TURNS = 200;
const AGENT_TIMEOUT_SECS = 1200;

type ScopeParams = {
  run: RunContext;
  state: CuratorStage;
  progress: CuratorProgress;
  scope: ScopeProgress;
  chat: CuratorChatParams;
  save: () => Promise<void>;
  signal: AbortSignal;
  ledgerWrites: LedgerWrites;
};

/**
 * The scope's trajectory, with every piece the run's state quotes as its
 * sources: its turns may quote any of them. Null when none can be kept.
 */
async function openTrajectory(
  run: RunContext,
  state: CuratorStage,
  scope: ScopeProgress,
): Promise<string | null> {
  try {
    return await NocturneTrajectoryModel.open({
      lease: run.lease,
      scopeKey: scope.key,
      recordIds: unique([
        ...Object.keys(state.evidence),
        ...curatorDependencies(state.curator),
      ]),
      labels: (state.curator?.scopes ?? []).flatMap((each) => [
        ...each.rejected.map(({ from }) => ({
          targetType: from.targetType,
          targetId: from.targetId,
        })),
        ...(each.history ?? []).map(({ proposalId }) => ({
          targetType: "proposal" as const,
          targetId: proposalId,
        })),
      ]),
      proposalIds: (state.curator?.scopes ?? []).flatMap((each) => [
        ...each.landed.map((item) => item.proposalId),
        ...(each.pending ?? []).map((item) => item.wire.proposal_id),
        ...(each.history ?? []).map((item) => item.proposalId),
      ]),
    });
  } catch (error) {
    logger.warn(
      { runId: run.runId, scope: scope.key, errorName: errorName(error) },
      "[nocturne] The curator keeps no trajectory of the scope",
    );
    return null;
  }
}

async function runScopeAgent(
  params: ScopeParams,
  repo: ScopeCheckout | null,
): Promise<void> {
  const { scope, chat } = params;
  // `null` (unknown) is pinned too: only `undefined` is "not looked up yet".
  if (scope.contextWindow === undefined) {
    const model = await ModelModel.findByProviderAndModelId(
      chat.provider,
      chat.modelName,
    );
    scope.contextWindow = model
      ? ModelModel.resolveEffectiveContextLength(model)
      : null;
  }
  const contextWindow = scope.contextWindow;
  if (scope.pending === undefined) {
    await pinPending({ ...params, repo });
    await params.save();
  }
  if (scope.history === undefined) {
    await pinHistory(params.run, scope);
    await params.save();
  }
  if (scope.guidance === undefined) {
    scope.guidance = await guidanceOf(params.run, scope, repo);
    await params.save();
  }
  if (scope.insights.length === 0) {
    scope.outcome = { kind: "done", skipped: [] };
    await params.save();
    return;
  }
  // A quoted proposal taken back while the agent runs starts the scope over
  // without it: each start has one fewer. So does a resumed agent that leaves
  // its kept turns: it then has none. So this ends.
  for (;;) {
    const { host, result } = await startScopeAgent(params, repo, contextWindow);
    if (!result.ok && result.failure.kind === "started_over") continue;
    return endScopeAgent(params, host, result);
  }
}

async function guidanceOf(
  run: RunContext,
  scope: ScopeProgress,
  repo: ScopeCheckout | null,
): Promise<Wire.Guidance | null> {
  if (!repo || !scope.repo) return null;
  const guidance = nocturneCore.guidance({
    repo: scope.repo,
    index: repo.index,
    corpus: await NocturneRecordModel.findCorpusWindow({
      organizationId: run.organizationId,
      since: windowStart(run),
    }),
  });
  scope.context.rule_loads = guidance.rules;
  return guidance;
}

async function startScopeAgent(
  params: ScopeParams,
  repo: ScopeCheckout | null,
  contextWindow: number | null,
): Promise<{ host: ScopeHost; result: CuratorRunResult }> {
  const { run, state, scope, chat } = params;
  // Rebuilt on every attempt from the run's state: the brief names only
  // `/evidence`, never this directory, so a resumed scope replays its turns.
  const history = await historyFiles(run, scope);
  const insights = scope.input.insights.map((insight) => {
    const decided = history.decided[insight.insight_id];
    return decided ? { ...insight, decided } : insight;
  });
  const { files, texts } = nocturneCore.scopeEvidence({
    run: runFacts(state),
    since: windowStart(run),
    insights,
  });
  const host = new ScopeHost({
    ...params,
    repo,
    texts,
    trajectoryId: await openTrajectory(run, state, scope),
  });
  const evidenceDir = await writeEvidence([
    ...files,
    ...history.files,
    ...(scope.guidance ? [scope.guidance.file] : []),
  ]);
  const result = await runCuratorAgent({
    binaryPath: resolveCuratorAgentBinary(),
    isolation: config.nocturne.curatorIsolation,
    input: {
      ...scope.input,
      insights,
      rejected_feedback: scope.rejected.map((item) => item.wire),
      merged_proposals: scope.landed.map((item) => item.wire),
      run_proposals: scope.runProposals ?? [],
      pending_proposals: (scope.pending ?? []).map((item) => item.wire),
      // A repository scope's brief is shared: only a person's own brief
      // names the repository skills they uploaded.
      repo_skill_names: scope.owner
        ? (params.progress.setups[scope.owner]?.inventory.repo_skills ?? [])
        : [],
      // A scope planned before steering was frozen has none.
      org_instructions: scope.input.org_instructions ?? null,
      personal_instructions: scope.input.personal_instructions ?? null,
      canonical_repo: scope.repo,
      commit_sha: repo?.commit ?? null,
      repo_root: repo?.root ?? null,
      evidence_dir: evidenceDir,
      system_prompt:
        curatorAgentSystemPrompt(repo ? "repo" : "personal") +
        (scope.guidance?.costliest ?? ""),
      model: chat.modelName,
      max_turns: AGENT_MAX_TURNS,
      timeout_secs: AGENT_TIMEOUT_SECS,
      context_window_tokens: contextWindow,
    },
    chat,
    hostTools: host,
    turns: host,
    abortSignal: params.signal,
  }).finally(() => rm(evidenceDir, { recursive: true, force: true }));
  // A write the run lost its claim for ends the attempt, not the scope.
  if (host.lost) throw host.lost;
  return { host, result };
}

async function endScopeAgent(
  params: ScopeParams,
  host: ScopeHost,
  result: CuratorRunResult,
): Promise<void> {
  const { run, scope, save } = params;
  if (!result.ok) {
    if (params.signal.aborted) throw params.signal.reason;
    // The deployment's binary or sandbox is broken: no scope would run.
    if (result.failure.kind === "spawn_failed") {
      throw new NocturneRunError(
        `The curator agent could not start (${errorCode(result.failure.cause) ?? "no code"})`,
      );
    }
    // A turn the run could not account for is the run's failure, not the scope's.
    if (result.failure.kind === "store_failed") throw result.failure.cause;
  }
  const outcome: NocturneCuratorKeptOutcome = result.ok
    ? { kind: "done", skipped: result.output.skipped }
    : scopeFailed(scope, result.failure, result.at);
  scope.outcome = outcome;
  await host.logOutcome(outcome);
  logger.info(
    {
      runId: run.runId,
      scope: scope.key,
      outcome: scope.outcome.kind,
      ...(outcome.kind === "failed" ? { failure: outcome.failure } : {}),
      routed: scope.receipts.filter(
        (r) => r.tool === "submit_proposal" && r.routed,
      ).length,
    },
    "[nocturne] The curator finished a scope",
  );
  await save();
}

function scopeFailed(
  scope: ScopeProgress,
  failure: CuratorRunFailure,
  at: CuratorFailedAt,
): NocturneCuratorKeptOutcome {
  switch (failure.kind) {
    // Handled before an outcome is kept: they never end a scope.
    case "store_failed":
    case "spawn_failed":
    case "started_over":
      throw new NocturneRunError(
        `The curator scope ended unexpectedly (${failure.kind})`,
      );
    default:
      return {
        kind: "failed",
        reason: failure.kind,
        failure: scopeFailure(scope, failure, at),
      };
  }
}
