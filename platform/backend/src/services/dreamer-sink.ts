import { z } from "zod";
import type {
  DreamerApplyState,
  DreamerChangeKind,
  DreamerScope,
  DreamerSinkId,
} from "@/types/dreamer";

/**
 * A Sink applies a Dreamer proposal somewhere: a pull request in a repo, and
 * later a person's own files or a coding agent. Dreamer does not know how;
 * it asks each Sink whether it accepts the proposal, and the first that does
 * applies it. A Sink finishes in `apply` (done or failed, with a link) or
 * works in the background (running, with a link); then `check` reads where
 * it is later. The pull request Sink finishes in `apply`, so nothing calls
 * `check` yet.
 */
export interface DreamerSink {
  readonly id: DreamerSinkId;
  /** Whether this Sink can apply the proposal: from the proposal alone. */
  accepts(proposal: DreamerSinkProposal): boolean;
  apply(params: {
    organizationId: string;
    /** Who applies: a personal credential acts as them. */
    userId: string;
    proposal: DreamerSinkProposal;
  }): Promise<DreamerSinkResult>;
  /** Where a running apply is now, from what `apply` returned in `ref`. */
  check?(params: {
    organizationId: string;
    ref: Record<string, unknown> | null;
  }): Promise<DreamerSinkResult>;
}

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

export interface DreamerSinkResult {
  state: DreamerApplyState;
  url: string | null;
  error?: string | null;
  /** The Sink's own data for `check`. */
  ref?: Record<string, unknown> | null;
}

/** A failure a Sink explains to people: its message is shown as it is. */
export class DreamerSinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DreamerSinkError";
  }
}

/**
 * The fields of a proposal's body a Sink reads, as the Curator writes them
 * (`bodyOf` in `services/dreamer-curator.ts`). A field that is missing or of
 * another shape reads as empty.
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
export type DreamerProposalChange = z.infer<typeof DreamerProposalChangeSchema>;
