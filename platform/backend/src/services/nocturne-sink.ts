import type {
  NocturneProposal,
  NocturneSinkId,
} from "@archestra/shared/nocturne";

/**
 * A Sink applies a Nocturne proposal somewhere: a pull request in a repo, or
 * the person's own files through the `archestra` program on their computer.
 * Nocturne does not know how; it asks each Sink whether it accepts the
 * proposal, and the first that does applies it. What it made can change
 * after that, as a pull request is merged; `check` reads where it is later.
 */
export interface NocturneSink {
  readonly id: NocturneSinkId;
  /**
   * A running apply with no link, untouched this long, stopped inside the
   * Sink: the next click takes it over.
   */
  readonly staleAfterMs: number;
  /** Whether this Sink can apply the proposal: from the proposal alone. */
  accepts(proposal: NocturneSinkProposal): boolean;
  /** Why the caller may not apply the proposal here, in words for them; null when they may. */
  refusal(standing: NocturneApplyStanding): string | null;
  apply(params: {
    organizationId: string;
    /** Who applies: a personal credential acts as them. */
    userId: string;
    proposal: NocturneSinkProposal;
  }): Promise<NocturneSinkResult>;
  /** Where a done apply is now, from the `url` and `ref` `apply` returned. */
  check?(params: {
    organizationId: string;
    url: string;
    ref: Record<string, unknown> | null;
  }): Promise<NocturneDoneApply>;
}

/** Where a proposal stands for the caller who applies it. */
export type NocturneApplyStanding = {
  /** A newer proposal supersedes it. */
  superseded: boolean;
  /** It is of a finished run, and its live citations are all the caller's. */
  callersOwn: boolean;
};

/** A proposal as a Sink reads it. */
export type NocturneSinkProposal = Pick<
  NocturneProposal,
  | "id"
  | "changeKind"
  | "scope"
  | "repo"
  | "target"
  | "body"
  | "supportPieces"
  | "corpusPieces"
  | "peopleCount"
>;

/**
 * A done apply: what the Sink made, and its own data (`ref`) for checking
 * later where that is.
 */
export type NocturneDoneApply = {
  state: "done";
  url: string;
  ref: Record<string, unknown> | null;
};

/** How an apply ended, with its pull request. */
export type NocturneFinishedApply =
  | NocturneDoneApply
  | { state: "failed"; error: string };

/**
 * What a Sink's apply came to: finished, or `running` on, elsewhere, which
 * says later how it went.
 */
export type NocturneSinkResult = NocturneFinishedApply | { state: "running" };

/** A failure a Sink explains to people: its message is shown as it is. */
export class NocturneSinkError extends Error {
  override name = "NocturneSinkError";
}
