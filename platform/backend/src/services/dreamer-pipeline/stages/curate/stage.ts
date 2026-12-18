import {
  type CuratorChatParams,
  resolveCuratorAgentBinary,
  runCuratorAgent,
} from "../../../dreamer-curator-agent";
import {
  DreamerRunError,
  serialized,
  errorCode,
} from "../../../dreamer-run-support";
import type { RunContext } from "../../run/context";
import { pool } from "../../run/pool";
import type { CuratorStage } from "../../run/state";
import { revalidateScopes } from "./feedback";
import { type LedgerWrites, ScopeHost } from "./host";
import { planScopes } from "./plan";
import {
  curatorDependencies,
  type ScopeProgress,
  unique,
} from "./progress";

import { rm } from "node:fs/promises";
import { curatorAgentSystemPrompt } from "@archestra/dreamer-rs";
import config from "@/config";
import logger from "@/logging";
import type { CanonicalRepo } from "@/models/dreamer-canonical-repo";
import DreamerTrajectoryModel from "@/models/dreamer-trajectory";
import ModelModel from "@/models/model";
import { materializeRepoCheckout } from "../../../dreamer-repo-checkout";
import { getDreamerRepoAccess } from "../../../dreamer-settings";
import { dreamerCore } from "../../core";
import { type ScopeCheckout, trackedFiles } from "./checkout";
import { scopeEvidence, windowInsights, writeEvidence } from "./evidence";

/**
 * The curator stage: an agent per scope (each canonical repository, read at
 * a pinned commit, and each person's own setup), whose proposals go through
 * the core's sink. The host only builds each scope's context, relays the
 * agent's turns and tool calls, and keeps every answered turn and tool
 * result in the run's state, so a run that stops resumes each scope where it
 * was and never asks the provider a turn it has.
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
  const save = serialized(checkpoint);
  const ledgerWrites: LedgerWrites = { last: Promise.resolve() };
  // The first scope that fails the attempt stops the others.
  await pool({
    items: progress.scopes.filter((scope) => !scope.outcome),
    limit: SCOPE_CONCURRENCY,
    signal: params.signal,
    fn: (scope, signal) =>
      curateScope({ ...params, scope, save, signal, ledgerWrites }),
  });
  return { notice: failureNotice(progress.scopes) };
}

// === internal ===

const SCOPE_CONCURRENCY = 2;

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
      index: dreamerCore.checkoutIndex({
        repo: scope.repo,
        files: await trackedFiles(checkout.repoRoot),
      }),
    });
  } finally {
    // The cache may evict the checkout once no scope reads it.
    checkout.release();
  }
}

// The agent explores as much as a scope needs; the wall clock allows 200 turns at ~12 s each.
const AGENT_MAX_TURNS = 200;
const AGENT_TIMEOUT_SECS = 2400;

type ScopeParams = {
  run: RunContext;
  state: CuratorStage;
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
    return await DreamerTrajectoryModel.open({
      lease: run.lease,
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
  params: ScopeParams,
  repo: ScopeCheckout | null,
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
  if (result.ok) {
    scope.outcome = { kind: "done", skipped: result.output.skipped };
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
    scope.outcome = { kind: "failed", reason: result.failure.kind };
  }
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
