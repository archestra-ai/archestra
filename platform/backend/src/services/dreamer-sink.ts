import type {
  DreamerChangeKind,
  DreamerProposalBody,
  DreamerScope,
  DreamerSinkId,
} from "@archestra/shared/dreamer";

/**
 * A Sink applies a Dreamer proposal somewhere: a pull request in a repo, or
 * the person's own files through the `archestra` program on their computer.
 * Dreamer does not know how; it asks each Sink whether it accepts the
 * proposal, and the first that does applies it.
 */
export interface DreamerSink {
  readonly id: DreamerSinkId;
  /**
   * A running apply with no link, untouched this long, stopped inside the
   * Sink: the next click takes it over.
   */
  readonly staleAfterMs: number;
  /** Whether this Sink can apply the proposal: from the proposal alone. */
  accepts(proposal: DreamerSinkProposal): boolean;
  /** Why the caller may not apply the proposal here, in words for them; null when they may. */
  refusal(standing: DreamerApplyStanding): string | null;
  apply(params: {
    organizationId: string;
    /** Who applies: a personal credential acts as them. */
    userId: string;
    proposal: DreamerSinkProposal;
  }): Promise<DreamerSinkResult>;
}

/** Where a proposal stands for the caller who applies it. */
export type DreamerApplyStanding = {
  /** A newer proposal supersedes it. */
  superseded: boolean;
  /** It is of a finished run, and its live citations are all the caller's. */
  callersOwn: boolean;
};

/** A proposal as a Sink reads it. */
export interface DreamerSinkProposal {
  id: string;
  changeKind: DreamerChangeKind;
  scope: DreamerScope;
  /** The canonical repo (`host/owner/repo`) all its citations bind to, or null. */
  repo: string | null;
  /** The file it changes, relative to the repo's root, as the Curator resolved it. */
  target: string;
  body: DreamerProposalBody;
  /** It rests on `supportPieces` of the `corpusPieces` pieces the run looked at. */
  supportPieces: number;
  corpusPieces: number;
  peopleCount: number;
}

/** How an apply ended, with its link. */
export type DreamerFinishedApply =
  | { state: "done"; url: string | null }
  | { state: "failed"; error: string };

/**
 * What a Sink's apply came to: finished, or `running` on, elsewhere, which
 * says later how it went.
 */
export type DreamerSinkResult = DreamerFinishedApply | { state: "running" };

/** A failure a Sink explains to people: its message is shown as it is. */
export class DreamerSinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DreamerSinkError";
  }
}
