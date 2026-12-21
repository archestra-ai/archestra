import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneChangeKind } from "@archestra/shared/nocturne";
import {
  type NocturnePieceId,
  nocturnePieceId,
} from "@/models/nocturne-evidence";
import type { NocturneDismissedIntent } from "@/models/nocturne-feedback";
import type { NocturneCuratorKeptOutcome } from "@/types/nocturne";
import type {
  CompactionFailure,
  CuratorTurnRecord,
} from "../../../nocturne-curator-ipc";
import type { RunEntry } from "../../run/state";

/** The curator's progress in the run's state; scrubbed with it. */
export type CuratorProgress = {
  scopes: ScopeProgress[];
  /**
   * Each person's own setup, by user id, pinned once for every scope that
   * may take an edit to it: the state is written on every receipt.
   */
  setups: Record<string, PersonalSetup>;
};

export type ScopeProgress = {
  /** `repo:<host/owner/repo>` or `personal:<user id>`. */
  key: string;
  repo: string | null;
  owner: string | null;
  insights: string[];
  /** The commit the scope reads, pinned on its first attempt. */
  checkout: { commitSha: string } | null;
  /** The sink's `BatchContext` without the checkout and the setups, pinned at planning. */
  context: PinnedContext;
  /** Whose own setups (in `CuratorProgress.setups`) the sink sees. */
  owners: string[];
  /** A person's own scope only: the canonical repos they worked in during the window. */
  repos: string[];
  /** What the agent is told, pinned at planning, but its rejected feedback and landed proposals. */
  input: PinnedInput;
  /** The rejected feedback the agent is told, each with what it rests on. */
  rejected: RejectedFeedback[];
  /** The landed proposals the agent is told, each with what it rests on. */
  landed: LandedProposal[];
  /**
   * A person's own scope only: what the run's repository scopes proposed
   * that reaches them, pinned once those have ended, so a resumed agent is
   * told the same.
   */
  runProposals?: Wire.CuratorRunProposal[];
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
  /** Its decisions are stored, in the transaction that saved this. */
  published?: boolean;
};

type ScopeOutcome =
  | NocturneCuratorKeptOutcome
  | { kind: "abstained"; reason: string };

export type Receipt =
  | {
      tool: "resolve_target";
      turn: number;
      callId: string;
      target: string;
      result: KeptResolveResult;
      resolved: KeptResolved | null;
      /** A handoff target's resolve: a scope, no file. */
      resolvedScope?: Wire.ResolvedScope | null;
    }
  | {
      tool: "submit_proposal";
      turn: number;
      callId: string;
      result: Wire.SubmitProposalResult;
      routed: Wire.Routed | null;
      /** This scope's own ledger after this receipt; null when it did not change. */
      ledger: Wire.SinkLedger | null;
    };

/**
 * The steering is frozen with the rest when the run plans its scopes, so a
 * change applies from the next run; a scope planned before steering existed
 * has none.
 */
type PinnedInput = Pick<
  Wire.CuratorInput,
  "org_instructions" | "personal_instructions"
> & {
  corpus_stats: Wire.CorpusStats;
  insights: InsightBrief[];
  /** `team_people`: the distinct people a repository change needs, which the sink checks. */
  budgets: { batch_budget_tokens: number; team_people: number };
  dismissed_insight_keys: string[];
};

/** A rejected edit a scope's agent reads, and what it rests on. */
export type RejectedFeedback = {
  wire: {
    change: NocturneChangeKind | null;
    target: string | null;
    feedback: string;
  };
  from: {
    repo: string | null;
    targetType: NocturneDismissedIntent["targetType"];
    targetId: string;
    recordIds: string[];
  };
};

/**
 * A landed proposal the agent reads, and what it rests on: its rationale may
 * quote its records, so they are checked and withdrawn with the run's
 * evidence, and its cited pieces, which a superseded cut outlives its record
 * in, so a resumed scope drops it once one is withdrawn.
 */
export type LandedProposal = {
  wire: Wire.CuratorMergedProposal;
  proposalId: string;
  recordIds: string[];
  pieces: NocturnePieceId[];
};

/**
 * An insight as the agent's first message lists it: the core's index item,
 * with its weight, and how many people it comes from and so whom a change
 * for it may reach. Its entries are only in its evidence file. What it may
 * change depends on the target too: only `resolve_target` says.
 */
export type InsightBrief = Wire.InsightIndexFacts & {
  weight: number;
  people: number;
  audience: Wire.Audience;
};

/** A scope's pinned sink context: the owners' setups come from the progress. */
type PinnedContext = Required<Omit<Wire.BatchContext, "personal" | "frozen">>;

/** A person's own files, as the sink sees them, with their texts as frozen bases. */
export type PersonalSetup = {
  inventory: Wire.PersonalInventory;
  frozen: Wire.FrozenTarget[];
  /**
   * When each frozen file last changed on the person's computer, by path, as
   * their program read it with that text. A file sent without one, and a
   * setup pinned before these were kept, have none.
   */
  modified?: Record<string, string>;
};

/**
 * A resolve answer as a receipt keeps it: an existing base by its hash. The
 * whole state is written on every receipt, so a base's text stays out of it
 * and comes again from the pinned checkout.
 */
export type KeptResolveResult =
  | Omit<Extract<Wire.ResolveTargetResult, { status: "resolved" }>, "base_text">
  | Extract<
      Wire.ResolveTargetResult,
      { status: "resolved_scope" } | { status: "abstain" }
    >;

export type KeptResolved = Omit<Wire.Resolved, "base"> & {
  base:
    | { state: "existing"; hash: string }
    | { state: "new" }
    | { state: "unread" };
};

/**
 * The records the curator's state quotes beyond the run's evidence: those
 * each scope's rejected feedback and landed proposals rest on. A checkpoint
 * checks them as it checks the evidence, taking one back scrubs the run,
 * and the scope's trajectory counts them among its sources.
 */
export function curatorDependencies(
  progress: CuratorProgress | undefined,
): string[] {
  return unique(
    (progress?.scopes ?? []).flatMap((scope) => [
      ...scope.rejected.flatMap((item) => item.from.recordIds),
      ...scope.landed.flatMap((item) => item.recordIds),
    ]),
  );
}

/** The entry's piece: its session's, of its person. */
export function pieceOf(entry: RunEntry): NocturnePieceId {
  return nocturnePieceId({ userId: entry.person, pieceKey: entry.session });
}

export function destinationName(destination: Wire.Destination): string {
  switch (destination.kind) {
    case "repo":
      return `repo:${destination.repo}:${destination.path}`;
    case "personal":
      return `personal:${destination.owner}:${destination.path}`;
    case "repo_scope":
      return `repo:${destination.repo}`;
    case "personal_scope":
      return `personal:${destination.owner}`;
  }
}

/**
 * The scope asks the model from its first turn again: what it was told
 * changed, so no kept turn or tool answer is this conversation's.
 */
export function startOver(scope: ScopeProgress): void {
  scope.turns = [];
  scope.receipts = [];
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
