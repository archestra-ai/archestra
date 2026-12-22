import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneDecisionScore } from "@archestra/shared/nocturne";
import { z } from "zod";
import type { NocturneEvidenceVersion } from "@/models/nocturne-evidence";
import type { NocturnePromptHash } from "@/types/nocturne";
import { MinerBatchStateSchema } from "../../nocturne-miner-batch";
import type { CuratorProgress } from "../stages/curate/progress";

/**
 * A run saved by any other version of the job fails rather than resumes.
 * 5: the curator's receipts carry line budgets, other files and handoff scopes.
 * 6: a Grouper lane is one call, with its own unseen and earlier entries.
 * 7: curator receipts in tokens, landed proposals pinned with their records,
 *    handoffs keyed by their issue, repo skills by a free name.
 * 9: files no agent loads have no budget, scopes are published as they end,
 *    a person's own after the repositories'.
 */
export const STATE_VERSION = 9;

/** A record entry the run read: its record, its id there, and its content hash. */
export type EntryRef = z.infer<typeof EntryRefSchema>;

/** A core entry, with the prompts it comes from: the host's, the core never reads them. */
export type RunEntry = Wire.Entry & { prompt_hashes?: NocturnePromptHash[] };

/** An active insight of an earlier run, by the run's entry ids. */
export type StoredInsight = Omit<Wire.LaneInsight, "id">;

/** An insight the Curator reads. */
export type RunInsight = Wire.LaneInsight & {
  existing: boolean;
  /** Entries this run put in it: all an earlier insight gets stored. */
  added: string[];
  /** This run rewrote its description and quotes. */
  revised: boolean;
};

/** One lane of the Grouper: its core state, then its output. */
export type LaneProgress =
  | { state: string }
  | { output: Wire.GrouperLaneOutput };

export type GrouperStage = z.infer<typeof GrouperStageSchema>;
export type CuratorStage = z.infer<typeof CuratorStageSchema>;
/**
 * A finished run keeps which record entries runs went through so far:
 * `recordId:entryId:contentHash`.
 */
export type DoneState = z.infer<typeof DoneStateSchema>;

/** What a run keeps in `dreamer_runs.state`, at each of its stages. */
export type RunState = z.infer<typeof RunStateSchema>;

/** A run state saved by another version of the job: the run fails. */
export class NocturneUnknownStateError extends Error {
  override name = "NocturneUnknownStateError";
}

/** The state a run saved; `NocturneUnknownStateError` for any other shape. */
export function parseRunState(saved: unknown): RunState {
  const parsed = RunStateSchema.safeParse(saved);
  if (!parsed.success) throw new NocturneUnknownStateError();
  return parsed.data;
}

/** A link's key: a record entry as insights name it. */
export function linkKey(ref: { recordId: string; entryId: string }): string {
  return `${ref.recordId}:${ref.entryId}`;
}

export function seenKey(ref: EntryRef): string {
  return `${ref.recordId}:${ref.entryId}:${ref.contentHash}`;
}

// === internal ===

const EntryRefSchema = z.object({
  recordId: z.string(),
  entryId: z.string(),
  contentHash: z.string(),
});

/** What every stage after the Miner's keeps between its calls. */
const JobBaseSchema = z.object({
  version: z.literal(STATE_VERSION),
  /** The evidence version of each record the run read. */
  evidence: z.record(z.string(), z.custom<NocturneEvidenceVersion>()),
  /** The core's entry ids, each with the record entry it is. */
  refs: z.record(z.string(), EntryRefSchema),
  entries: z.array(z.custom<RunEntry>()),
  /** The entries of the records of the run's sessions: what it goes through. */
  sampled: z.array(z.string()),
  /** What the run's stages could not do, for the finished run to show. */
  notices: z.array(z.string()).optional(),
});

const GrouperStageSchema = JobBaseSchema.extend({
  stage: z.literal("grouper"),
  insights: z.record(z.string(), z.custom<StoredInsight>()),
  plan: z.custom<Wire.LanePlan>(),
  lanes: z.record(z.string(), z.custom<LaneProgress>()),
});

const CuratorStageSchema = JobBaseSchema.extend({
  stage: z.literal("curator"),
  insights: z.array(z.custom<RunInsight>()),
  /** The Curator's progress, from its first checkpoint on. */
  curator: z.custom<CuratorProgress>().optional(),
  /**
   * Review scores of the routed proposals, by scope key and call id, as they are
   * answered: a resumed run asks only for the rest. Numbers only, no text.
   */
  scores: z.record(z.string(), z.custom<NocturneDecisionScore>()).optional(),
});

const DoneStateSchema = z.object({
  // What a finished run saw reads the same since version 4.
  version: z.union([
    z.literal(4),
    z.literal(5),
    z.literal(6),
    z.literal(7),
    z.literal(8),
    z.literal(STATE_VERSION),
  ]),
  stage: z.literal("done"),
  seen: z.array(z.string()),
});

const RunStateSchema = z.discriminatedUnion("stage", [
  MinerBatchStateSchema,
  GrouperStageSchema,
  CuratorStageSchema,
  DoneStateSchema,
]);
