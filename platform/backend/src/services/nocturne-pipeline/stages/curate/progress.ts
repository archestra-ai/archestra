import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturnePieceId } from "@/models/nocturne-evidence";
import type { NocturneCuratorKeptOutcome } from "@/types/nocturne";
import type {
  CuratorTurnRecord,
  SurvivedFailure,
} from "../../../nocturne-curator-ipc";

/** The curator's progress in the run's state; scrubbed with it. */
export type CuratorProgress = {
  scopes: ScopeProgress[];
  /**
   * Each person's own setup, by user id, pinned once for every scope that
   * may take an edit to it: the state is written on every receipt.
   */
  setups: Record<string, PersonalSetup>;
};

/** A scope as the core planned it, and how far its agent came. */
export type ScopeProgress = Omit<Wire.ScopePlan, "input"> & {
  /** The commit the scope reads, pinned on its first attempt. */
  checkout: { commitSha: string } | null;
  /** What the agent is told, pinned at planning, but its rejected feedback and landed proposals. */
  input: PinnedInput;
  /** The landed proposals the agent is told, each with what it rests on. */
  landed: LandedProposal[];
  /**
   * A person's own scope only: what the run's repository scopes proposed
   * that reaches them, pinned once those have ended, so a resumed agent is
   * told the same.
   */
  runProposals?: Wire.CuratorRunProposal[];
  /**
   * The earlier runs' open proposals the agent is told of, pinned on its
   * first attempt (`pinPending`).
   */
  pending?: PendingProposal[];
  /**
   * How often sessions loaded the repository's rule files and skills, pinned
   * on the first attempt; null for a person's own scope.
   */
  guidance?: Wire.Guidance | null;
  /**
   * The earlier proposals people decided on, pinned on the first attempt
   * (`pinHistory`).
   */
  history?: DecidedProposal[];
  /** The model turns the agent and its subagents asked for, each lane's in order. */
  turns: KeptTurn[];
  /**
   * The model's context window, pinned on the first attempt: the agent
   * compacts below it, and a resumed agent must compact at the same turn.
   * Absent until then; `null` when unknown.
   */
  contextWindow?: number | null;
  /** Its tool calls' answers, without the texts of the bases: the whole state is written on every receipt. */
  receipts: Wire.Receipt[];
  outcome: ScopeOutcome | null;
  /** Its decisions are stored, in the transaction that saved this. */
  published?: boolean;
};

export type KeptTurn = {
  lane: Wire.AgentLane;
  /** Its number in the scope, which its receipts name. */
  ordinal: number;
  hash: string;
} & ({ turn: CuratorTurnRecord } | { failed: SurvivedFailure });

type ScopeOutcome =
  | NocturneCuratorKeptOutcome
  | { kind: "abstained"; reason: string };

/**
 * The steering is frozen with the rest when the run plans its scopes, so a
 * change applies from the next run; a scope planned before steering existed
 * has none.
 */
type PinnedInput = Wire.ScopeInput &
  Pick<Wire.CuratorInput, "org_instructions" | "personal_instructions">;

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

/** An open proposal the agent reads, and what it rests on, as a landed one does. */
export type PendingProposal = {
  wire: Wire.CuratorPendingProposal;
  recordIds: string[];
  pieces: NocturnePieceId[];
};

/** An earlier proposal people decided on, and what it rests on, as a landed one does. */
export type DecidedProposal = {
  proposalId: string;
  rating: Wire.StoredRating | null;
  fate: Wire.Fate | null;
  recordIds: string[];
  pieces: NocturnePieceId[];
};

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
 * The records the curator's state quotes beyond the run's evidence: those
 * each scope's rejected feedback, landed, open and decided proposals rest on. A checkpoint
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
      ...(scope.pending ?? []).flatMap((item) => item.recordIds),
      ...(scope.history ?? []).flatMap((item) => item.recordIds),
    ]),
  );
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
