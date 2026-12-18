import type {
  DreamerChangeKind,
  DreamerScope,
  DreamerSinkId,
} from "@archestra/shared/dreamer";
import { z } from "zod";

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
  body: DreamerProposalChange;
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

/**
 * The fields of a proposal's body a Sink reads, as the Curator writes them
 * (`bodyOf` in `dreamer-pipeline/stages/publish.ts`). A field
 * that is missing or of another shape reads as empty.
 */
export const DreamerProposalChangeSchema = z.object({
  /** Why: the Curator's rationale. */
  lesson: z.string().catch(""),
  /** The text the edits add. */
  text: z.string().catch(""),
  /**
   * Each `old` text, anchored once in the file the Curator read, replaced
   * with its `new` one; an empty `old` adds `new` at the end of the file.
   */
  edits: z.array(z.object({ old: z.string(), new: z.string() })).catch([]),
  new_skill: z
    .object({
      name: z.string().nullable().catch(null),
      /** Files in the new skill's `references/` folder. */
      references: z
        .array(z.object({ file: z.string(), text: z.string() }))
        .catch([]),
    })
    .nullable()
    .catch(null),
});
type DreamerProposalChange = z.infer<typeof DreamerProposalChangeSchema>;
