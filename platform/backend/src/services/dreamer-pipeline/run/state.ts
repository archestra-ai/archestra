import type * as Wire from "@archestra/dreamer-rs/wire";
import type { DreamerInsightKind } from "@archestra/shared/dreamer";
import { z } from "zod";
import type { DreamerEvidenceVersion } from "@/models/dreamer-evidence";
import type { DreamerPromptHash } from "@/types/dreamer";
import {
  type MinerBatchState,
  MinerBatchStateSchema,
} from "../../dreamer-miner-batch";
import type { CuratorProgress } from "../stages/curate/progress";

/** A run saved by any other version of the job fails rather than resumes. */
export const STATE_VERSION = 4;

/** A record entry the run read: its record, its id there, and its content hash. */
export type EntryRef = z.infer<typeof EntryRefSchema>;

/** A core entry, with the prompts it comes from: the host's, the core never reads them. */
export type RunEntry = Wire.Entry & { prompt_hashes?: DreamerPromptHash[] };

/** An insight, by the run's entry ids. */
export type Insight = {
  id: string;
  what: string;
  kind: DreamerInsightKind;
  description: string;
  quotes: Wire.InsightQuote[];
  entries: string[];
};

/** An active insight of an earlier run, by the run's entry ids. */
export type StoredInsight = Omit<Insight, "id">;

/** An insight the Curator reads. */
export type RunInsight = Insight & {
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
export type RunState =
  | MinerBatchState
  | GrouperStage
  | CuratorStage
  | DoneState;

/** A run state saved by another version of the job: the run fails. */
export class DreamerUnknownStateError extends Error {
  override name = "DreamerUnknownStateError";
}

/** The state a run saved; `DreamerUnknownStateError` for any other shape. */
export function parseRunState(saved: unknown): RunState {
  const parsed = RunStateSchema.safeParse(saved);
  if (!parsed.success) throw new DreamerUnknownStateError();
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
  now: z.string(),
  /** The evidence version of each record the run read. */
  evidence: z.record(z.string(), z.custom<DreamerEvidenceVersion>()),
  /** The core's entry ids, each with the record entry it is. */
  refs: z.record(z.string(), EntryRefSchema),
  entries: z.array(z.custom<RunEntry>()),
  /** The entries of the records of the run's sessions: what it goes through. */
  sampled: z.array(z.string()),
  /** The records of the run's sessions. */
  totalSessions: z.number(),
  /** Whose sessions the run took. */
  people: z.array(z.string()),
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
});

const DoneStateSchema = z.object({
  version: z.literal(STATE_VERSION),
  stage: z.literal("done"),
  seen: z.array(z.string()),
});

const RunStateSchema = z.discriminatedUnion("stage", [
  MinerBatchStateSchema,
  GrouperStageSchema,
  CuratorStageSchema,
  DoneStateSchema,
]);
