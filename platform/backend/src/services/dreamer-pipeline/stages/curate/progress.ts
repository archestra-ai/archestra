import type * as Wire from "@archestra/dreamer-rs/wire";
import type { DreamerChangeKind } from "@archestra/shared/dreamer";
import { type DreamerPieceId, dreamerPieceId } from "@/models/dreamer-evidence";
import type { DreamerDismissedIntent } from "@/models/dreamer-feedback";
import type {
  CompactionFailure,
  CuratorTurnRecord,
} from "../../../dreamer-curator-ipc";
import type { RunEntry } from "../../run/state";

/** The curator's progress in the run's state; scrubbed with it. */
export type CuratorProgress = {
  insights: Record<string, InsightPlan>;
  scopes: ScopeProgress[];
  /**
   * Each person's own setup, by user id, pinned once for every scope that
   * may take an edit to it: the state is written on every receipt.
   */
  setups: Record<string, PersonalSetup>;
};

export type InsightPlan = {
  weight: number;
  budget: number;
  /** Whose setup it may go to: the team's, or only its person's. */
  audience: Wire.Audience;
  /** The scope it went to; null when it is not eligible anywhere. */
  scope: string | null;
};

export type ScopeProgress = {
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
  /** The team floor the sink checks, pinned with the context. */
  teamPeople: number;
  /** Whose own setups (in `CuratorProgress.setups`) the sink sees. */
  owners: string[];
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

export type ScopeOutcome =
  | { kind: "done"; skipped: Wire.CuratorOutput["skipped"] }
  | { kind: "abstained"; reason: string }
  | { kind: "failed"; reason: string };

export type Receipt =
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
      result: Wire.SubmitProposalResult;
      routed: Wire.Routed | null;
      /** This scope's own ledger after this receipt; null when it did not change. */
      ledger: Wire.SinkLedger | null;
    };

export type PinnedInput = {
  corpus_stats: Wire.CorpusStats;
  insights: InsightBrief[];
  budgets: { batch_lines: number };
  rejected_feedback: RejectedFeedback["wire"][];
  dismissed_insight_keys: string[];
};

/** A rejected edit a scope's agent reads, and what it rests on. */
export type RejectedFeedback = {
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
export type InsightBrief = Wire.InsightIndexFacts & {
  weight: number;
  budget_lines: number;
};

/** A scope's pinned sink context: the owners' setups come from the progress. */
export type PinnedContext = Required<
  Omit<Wire.BatchContext, "personal" | "frozen">
>;

/** A person's own files, as the sink sees them, with their texts as frozen bases. */
export type PersonalSetup = {
  inventory: Wire.PersonalInventory;
  frozen: Wire.FrozenTarget[];
};

/**
 * A resolve answer as a receipt keeps it: an existing base by its hash. The
 * whole state is written on every receipt, so a base's text stays out of it
 * and comes again from the pinned checkout.
 */
export type KeptResolveResult =
  | Omit<Extract<Wire.ResolveTargetResult, { status: "resolved" }>, "base_text">
  | Extract<Wire.ResolveTargetResult, { status: "abstain" }>;

export type KeptResolved = Omit<Wire.Resolved, "base"> & {
  base:
    | { state: "existing"; text?: string; hash: string }
    | { state: "new" }
    | { state: "unread" };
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

/** The entry's piece: its session's, of its person. */
export function pieceOf(entry: RunEntry): DreamerPieceId {
  return dreamerPieceId({ userId: entry.person, pieceKey: entry.session });
}

export function destinationName(destination: Wire.Destination): string {
  return destination.kind === "repo"
    ? `repo:${destination.repo}:${destination.path}`
    : `personal:${destination.owner}:${destination.path}`;
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
