import { PaginationQuerySchema } from "@archestra/shared";
import { z } from "zod";

// Limits on what a record may carry. Defined first: the schemas below read
// them as the module loads.
const TEXT_MAX = 20_000;
const NAME_MAX = 1_000;
const ITEMS_MAX = 500;
const RECORDS_PER_REQUEST_MAX = 200;

// === Enums ===

export const DreamerRunStatusSchema = z.enum([
  "queued",
  "running",
  "done",
  "failed",
]);
export type DreamerRunStatus = z.infer<typeof DreamerRunStatusSchema>;

/** What a proposal changes in a person's or a team's setup. */
export const DreamerChangeKindSchema = z.enum([
  "rule",
  "skill_edit",
  "new_skill",
  "setup",
]);
export type DreamerChangeKind = z.infer<typeof DreamerChangeKindSchema>;

/** A lesson may also call for no change: then it says why in `whyNone`. */
export const DreamerLessonChangeKindSchema = z.enum([
  ...DreamerChangeKindSchema.options,
  "none",
]);
export type DreamerLessonChangeKind = z.infer<
  typeof DreamerLessonChangeKindSchema
>;

export const DreamerScopeSchema = z.enum(["personal", "team"]);
export type DreamerScope = z.infer<typeof DreamerScopeSchema>;

/** People rate insights and proposals; lessons are read inside a proposal. */
export const DreamerLabelTargetSchema = z.enum(["insight", "proposal"]);
export type DreamerLabelTarget = z.infer<typeof DreamerLabelTargetSchema>;

export const DreamerLabelValueSchema = z.enum(["good", "bad"]);
export type DreamerLabelValue = z.infer<typeof DreamerLabelValueSchema>;

/**
 * A Sink applies a proposal somewhere. `pull_request` opens a pull request
 * with a shared change in the repo it is for. `archestra_cli` is the
 * `archestra` program on the person's computer: it writes a personal change
 * to their own files (`archestra dreamer apply`) and says how it went.
 */
export const DreamerSinkIdSchema = z.enum(["pull_request", "archestra_cli"]);
export type DreamerSinkId = z.infer<typeof DreamerSinkIdSchema>;

/**
 * Where an apply is: `running` until its Sink finishes (a Sink that works in
 * the background stays here and is checked later), then `done` or `failed`.
 * `undoing`: the Undo button of a change applied on the person's computer was
 * clicked, and the undo waits for that computer. A failed undo goes back to
 * `done`, with why in `error`.
 */
export const DreamerApplyStateSchema = z.enum([
  "running",
  "done",
  "failed",
  "undoing",
]);
export type DreamerApplyState = z.infer<typeof DreamerApplyStateSchema>;

/** Where the pull request of a done apply is on its host. */
export const DreamerPullRequestStateSchema = z.enum([
  "open",
  "merged",
  "closed",
]);
export type DreamerPullRequestState = z.infer<
  typeof DreamerPullRequestStateSchema
>;

/**
 * What an insight is about: a problem (a trigger, the failure, the fix that
 * worked) or a chore (a recurring task, how it is done, what could be
 * automated). `dreamer_core::evidence::InsightKind`.
 */
export const DreamerInsightKindSchema = z.enum(["problem", "chore"]);
export type DreamerInsightKind = z.infer<typeof DreamerInsightKindSchema>;

/** A representative task or problem of an insight, verbatim as it was grouped. */
export const DreamerInsightQuoteSchema = z.object({
  recordId: z.string().uuid(),
  /** `t0`, `p0`, ...: the entry's id in its record. */
  entryId: z.string(),
  text: z.string(),
});
export type DreamerInsightQuote = z.infer<typeof DreamerInsightQuoteSchema>;

// === Records, as the CLI sends them ===

/** Something the session did. Its id (`t0`, `t1`, ...) is stable in the record. */
export const DreamerTaskSchema = z.object({
  id: z.string().regex(/^t\d+$/),
  did: z.string().max(TEXT_MAX),
  skill: z.string().max(NAME_MAX).nullable().default(null),
  /** Free text: the steps in order, the commands and files, the checks. */
  steps: z.string().max(TEXT_MAX).default(""),
});
export type DreamerTask = z.infer<typeof DreamerTaskSchema>;

/** Something that went wrong. Its id (`p0`, `p1`, ...) is stable in the record. */
export const DreamerProblemSchema = z.object({
  id: z.string().regex(/^p\d+$/),
  what: z.string().max(TEXT_MAX),
  /** The person's own words, when the review kept them. */
  quote: z.string().max(TEXT_MAX).nullable().default(null),
  skill: z.string().max(NAME_MAX).nullable().default(null),
  /** What would have avoided it. */
  needed: z.string().max(TEXT_MAX).nullable().default(null),
});
export type DreamerProblem = z.infer<typeof DreamerProblemSchema>;

const DreamerRecordFieldsSchema = z.object({
  sessionId: z.string().trim().min(1).max(NAME_MAX),
  repo: z.string().max(NAME_MAX),
  project: z.string().max(NAME_MAX),
  /** The session's day, `YYYY-MM-DD`. */
  day: z.iso.date(),
  title: z.string().max(NAME_MAX),
  promptsReviewed: z.number().int().min(0),
  minerVersion: z.string().trim().min(1).max(100),
  tasks: z.array(DreamerTaskSchema).max(ITEMS_MAX),
  problems: z.array(DreamerProblemSchema).max(ITEMS_MAX),
});

/**
 * One session's record. The user is the caller, never the body. A private
 * session never reaches Archestra: the CLI keeps it to itself, and a body that
 * still says `skipped` is refused rather than stored.
 */
export const DreamerRecordInputSchema = DreamerRecordFieldsSchema.extend({
  tasks: DreamerRecordFieldsSchema.shape.tasks.default([]),
  problems: DreamerRecordFieldsSchema.shape.problems.default([]),
  skipped: z
    .undefined({ error: "Do not send skipped sessions: they stay private" })
    .optional(),
}).superRefine((record, ctx) => {
  const ids = [...record.tasks, ...record.problems].map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({
      code: "custom",
      message: "Every task and problem id must be unique in its record",
    });
  }
});
export type DreamerRecordInput = z.infer<typeof DreamerRecordInputSchema>;

export const PostDreamerRecordsBodySchema = z
  .array(DreamerRecordInputSchema)
  .min(1)
  .max(RECORDS_PER_REQUEST_MAX)
  .superRefine((records, ctx) => {
    const sessions = records.map((record) => record.sessionId);
    if (new Set(sessions).size !== sessions.length) {
      ctx.addIssue({
        code: "custom",
        message: "Send each session once per request",
      });
    }
  });

export const PostDreamerRecordsResponseSchema = z.object({
  /** Sessions stored for the first time. */
  created: z.number().int(),
  /** Sessions sent before, whose record was replaced. */
  updated: z.number().int(),
});

// === Records, as the API returns them ===

export const DreamerRecordSummarySchema = DreamerRecordFieldsSchema.omit({
  tasks: true,
  problems: true,
}).extend({
  id: z.string().uuid(),
  day: z.string(),
  userId: z.string(),
  userName: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
  taskCount: z.number().int(),
  problemCount: z.number().int(),
});

/** The insight a task or problem of a record is in, when the viewer may see it. */
const DreamerEntryInsightSchema = z
  .object({ id: z.string().uuid(), what: z.string() })
  .nullable();

export const DreamerRecordSchema = DreamerRecordSummarySchema.extend({
  tasks: z.array(
    DreamerTaskSchema.extend({ insight: DreamerEntryInsightSchema }),
  ),
  problems: z.array(
    DreamerProblemSchema.extend({ insight: DreamerEntryInsightSchema }),
  ),
});
export type DreamerRecord = z.infer<typeof DreamerRecordSchema>;

// === Runs ===

/** The step a run is at: the Miner, the Grouper, then the Curator. */
export const DreamerRunStageSchema = z.enum(["miner", "grouper", "curator"]);
export type DreamerRunStage = z.infer<typeof DreamerRunStageSchema>;

export const DreamerRunSchema = z.object({
  id: z.string().uuid(),
  /** The run's number in its organization: 1, 2, 3, ... */
  seq: z.number().int(),
  status: DreamerRunStatusSchema,
  /** The commit of the pipeline that made the run. */
  pipelineVersion: z.string(),
  error: z.string().nullable(),
  startedByUserId: z.string().nullable(),
  startedByName: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
  /** The run reads only each person's this many newest sessions; null for all. */
  sessionsLimit: z.number().int().nullable(),
  /** How many uploaded sessions the run took; null until it chose them. */
  sessions: z.number().int().nullable(),
  /** How many of those sessions the Miner went through so far. */
  sessionsMined: z.number().int(),
  stage: DreamerRunStageSchema.nullable(),
  /** How many model calls the run made so far. */
  callsDone: z.number().int(),
});
export type DreamerRun = z.infer<typeof DreamerRunSchema>;

/** A run over each person's newest sessions; with no `sessions`, over all of them. */
export const StartDreamerRunBodySchema = z
  .object({ sessions: z.number().int().min(1).max(100_000).optional() })
  .nullish();

// === Settings ===

/** One person is never a team. */
export const MIN_TEAM_PEOPLE = 2;

/** A threshold: a count of sessions, prompts or minutes. */
const ThresholdSchema = z.number().int().min(0).max(1000);

/** The thresholds of the steps, as `dreamer_core::Thresholds` has them. */
export const DreamerThresholdsSchema = z.object({
  /** A session gets a record from this many typed prompts, */
  minPrompts: ThresholdSchema,
  /** and when it lasted this many minutes. */
  minMinutes: ThresholdSchema,
  /** A new insight: entries from this many sessions. */
  insightSessions: ThresholdSchema,
  /**
   * A change is for the team when its cases come from this many people: at
   * least 2, since one person's habit is not the team's.
   */
  teamPeople: ThresholdSchema.min(MIN_TEAM_PEOPLE),
});
export type DreamerThresholds = z.infer<typeof DreamerThresholdsSchema>;

/**
 * An LLM key and one of its models. A null key is the organization's default
 * key and model; then the model is null too.
 */
export const PutDreamerSettingsBodySchema = z
  .object({
    minerLlmApiKeyId: z.string().uuid().nullable(),
    minerModelId: z.string().uuid().nullable(),
    runLlmApiKeyId: z.string().uuid().nullable(),
    runModelId: z.string().uuid().nullable(),
    /**
     * The Grouper's model, one of the run's key (the organization's default
     * key when the run has none); null for the run's model.
     */
    grouperModelId: z.string().uuid().nullable(),
    /**
     * Mine through OpenRouter's Batch API, where the Miner's model is served
     * by OpenRouter.
     */
    minerBatch: z.boolean(),
    thresholds: DreamerThresholdsSchema,
  })
  .refine(
    (body) =>
      !!body.minerLlmApiKeyId === !!body.minerModelId &&
      !!body.runLlmApiKeyId === !!body.runModelId,
    "Choose a model with each LLM API key",
  );
export type PutDreamerSettingsBody = z.infer<
  typeof PutDreamerSettingsBodySchema
>;

export const DreamerSettingsSchema = z.object({
  minerLlmApiKeyId: z.string().uuid().nullable(),
  minerModelId: z.string().uuid().nullable(),
  runLlmApiKeyId: z.string().uuid().nullable(),
  runModelId: z.string().uuid().nullable(),
  grouperModelId: z.string().uuid().nullable(),
  minerBatch: z.boolean(),
  thresholds: DreamerThresholdsSchema,
  /** The pipeline's own thresholds. */
  defaultThresholds: DreamerThresholdsSchema,
  updatedAt: z.date().nullable(),
});
export type DreamerSettings = z.infer<typeof DreamerSettingsSchema>;

/**
 * What the Curator may read beyond public github.com repositories: the
 * organization's GitHub App, and the repositories it may read with it. Only
 * organization admins read or change it.
 */
export const DreamerRepoAccessSchema = z.object({
  /**
   * A GitHub App or a GitHub token of the organization: it reads the listed
   * repositories and opens the pull requests of shared changes in them. Null
   * reads public repos only, and opens no pull request.
   */
  githubAppConfigId: z.string().uuid().nullable(),
  /**
   * The only repositories the App reads, as canonical `host/owner/repo`; a
   * session can name any repo, so the App never reads one not listed. Null
   * or empty (stored as null): public github.com repositories only,
   * anonymously.
   */
  repoAllowlist: z
    .array(z.string().min(1).max(NAME_MAX))
    .max(ITEMS_MAX)
    .nullable(),
});
export type DreamerRepoAccess = z.infer<typeof DreamerRepoAccessSchema>;

// === Labels ===

/** The one label an item has: shared by everyone, the last writer's. */
export const DreamerLabelSchema = z.object({
  label: DreamerLabelValueSchema,
  feedback: z.string(),
  userId: z.string().nullable(),
  userName: z.string().nullable(),
  updatedAt: z.date(),
});
export type DreamerLabel = z.infer<typeof DreamerLabelSchema>;

export const DreamerLabelTargetParamsSchema = z.object({
  targetType: DreamerLabelTargetSchema,
  targetId: z.string().uuid(),
});

export const PutDreamerLabelBodySchema = DreamerLabelTargetParamsSchema.extend({
  label: DreamerLabelValueSchema,
  /** Required for `bad`: what is wrong with the item. */
  feedback: z.string().trim().max(TEXT_MAX).default(""),
});

export const DreamerLabelWithTargetSchema = DreamerLabelSchema.extend(
  DreamerLabelTargetParamsSchema.shape,
);

// === The chain: insights, lessons, proposals ===

/** A task or problem of a record, as an insight, lesson or proposal cites it. */
export const DreamerEntrySchema = z.object({
  recordId: z.string().uuid(),
  /** `t0`, `p0`, ...: the entry's id in its record. */
  entryId: z.string(),
  kind: z.enum(["task", "problem"]),
  /** What the task did, or what the problem was. */
  text: z.string(),
  quote: z.string().nullable(),
  skill: z.string().nullable(),
  needed: z.string().nullable(),
  /** A task's steps; null for a problem. */
  steps: z.string().nullable(),
  sessionId: z.string(),
  title: z.string(),
  day: z.string(),
  /** The record's repo as canonical `host/owner/repo`; its raw remote when it has no canonical form. */
  repo: z.string(),
  userId: z.string(),
  userName: z.string(),
});
export type DreamerEntry = z.infer<typeof DreamerEntrySchema>;

export const DreamerInsightSchema = z.object({
  id: z.string().uuid(),
  what: z.string(),
  /** Null for an insight grouped before kinds existed. */
  kind: DreamerInsightKindSchema.nullable(),
  /** What it is, self-standing; empty for an insight grouped before descriptions existed. */
  description: z.string(),
  /** `team` when every entry comes from records of one repo. */
  scope: DreamerScopeSchema,
  /** That one repo, for a team insight. */
  repo: z.string().nullable(),
  createdRunId: z.string().uuid().nullable(),
  updatedRunId: z.string().uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  label: DreamerLabelSchema.nullable(),
});
export type DreamerInsight = z.infer<typeof DreamerInsightSchema>;

/**
 * An insight as the insights list shows it. Counted over the entries and
 * proposals the viewer may see.
 */
export const DreamerInsightSummarySchema = DreamerInsightSchema.extend({
  taskCount: z.number().int(),
  problemCount: z.number().int(),
  /**
   * The sessions its entries come from: the pieces a session was cut into
   * at its compactions count once.
   */
  sessions: z.number().int(),
  /** The pieces its entries come from: one record each. */
  pieces: z.number().int(),
  /**
   * The pieces the run that last changed it looked at: that run's
   * proposals' `corpusPieces`. Null when that run made no proposal.
   */
  corpusPieces: z.number().int().nullable(),
  /** The proposals made from it. */
  proposalCount: z.number().int(),
  /**
   * The people its entries come from: all of them, not only those the viewer
   * may see.
   */
  peopleCount: z.number().int(),
});
export type DreamerInsightSummary = z.infer<typeof DreamerInsightSummarySchema>;

/**
 * Why the curator made no change for an insight: what is already stated
 * stays apart from a real pattern no target can carry yet, and from noise.
 */
export const DreamerSkipReasonSchema = z.enum([
  "already_covered",
  "no_matching_sink",
  "not_actionable",
  "insufficient_audience",
  "dismissed",
]);
export type DreamerSkipReason = z.infer<typeof DreamerSkipReasonSchema>;

/** A lesson, as a proposal shows it under each insight it came from. */
export const DreamerLessonSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  text: z.string(),
  changeKind: DreamerLessonChangeKindSchema,
  skill: z.string().nullable(),
  scope: DreamerScopeSchema,
  whyNone: z.string().nullable(),
  /** The curator's category of `whyNone`; null when the curator gave none. */
  whyNoneCategory: DreamerSkipReasonSchema.nullable(),
  /** The lesson's own cases: the tasks and problems it cites. */
  entries: z.array(DreamerEntrySchema),
});
export type DreamerLesson = z.infer<typeof DreamerLessonSchema>;

/** The change itself; its fields depend on `changeKind`. */
export const DreamerProposalBodySchema = z.record(z.string(), z.unknown());
export type DreamerProposalBody = z.infer<typeof DreamerProposalBodySchema>;

/** A proposal's apply: which Sink took it, where it is, and its link. */
export const DreamerApplySchema = z.object({
  sink: DreamerSinkIdSchema,
  state: DreamerApplyStateSchema,
  /** What the Sink made, such as the pull request; null until there is one. */
  url: z.string().nullable(),
  /** Where its pull request was when last checked; null when it has none. */
  pullRequestState: DreamerPullRequestStateSchema.nullable(),
  /** Why it failed, or why the last undo of a done apply failed. */
  error: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type DreamerApply = z.infer<typeof DreamerApplySchema>;

/**
 * A personal proposal as the `archestra` program reads it, to show it and
 * write it to the person's own files: `target` is a path in their home
 * folder, such as `~/.claude/CLAUDE.md`.
 */
export const DreamerDeviceProposalSchema = z.object({
  id: z.string().uuid(),
  changeKind: DreamerChangeKindSchema,
  target: z.string(),
  /** Why: the Curator's rationale. */
  why: z.string(),
  /**
   * Each `old` text replaced with its `new` one, in order; an empty `old`
   * adds `new` at the end of the file. A new skill's file starts empty.
   */
  edits: z.array(z.object({ old: z.string(), new: z.string() })),
  /** A new skill's files in `references/` beside its SKILL.md. */
  references: z.array(z.object({ file: z.string(), text: z.string() })),
  /** It rests on `supportPieces` of the `corpusPieces` pieces the run looked at. */
  supportPieces: z.number().int(),
  corpusPieces: z.number().int(),
  /** The proposal's page. */
  url: z.string(),
  /** Its last apply; null when it was never applied. */
  apply: DreamerApplySchema.nullable(),
});
export type DreamerDeviceProposal = z.infer<typeof DreamerDeviceProposalSchema>;

/**
 * A team proposal as the `archestra` program shows it. Applying it opens a
 * pull request: `target` is a path in `repo`.
 */
export const DreamerDeviceTeamProposalSchema =
  DreamerDeviceProposalSchema.extend({
    /** The canonical repo (`host/owner/repo`) it changes; null when unknown. */
    repo: z.string().nullable(),
    /** The people its citations come from. */
    peopleCount: z.number().int(),
  });
export type DreamerDeviceTeamProposal = z.infer<
  typeof DreamerDeviceTeamProposalSchema
>;

/** What the `archestra` program says of its apply of a personal proposal. */
export const PutDreamerDeviceApplyBodySchema = z.object({
  state: z.enum(["done", "failed"]),
  /** Why it failed, in words for the person. */
  error: z.string().max(2000).nullable().default(null),
});
export type PutDreamerDeviceApplyBody = z.infer<
  typeof PutDreamerDeviceApplyBodySchema
>;

export const DreamerProposalSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  changeKind: DreamerChangeKindSchema,
  scope: DreamerScopeSchema,
  repo: z.string().nullable(),
  /** The file or skill the proposal changes. */
  target: z.string(),
  body: DreamerProposalBodySchema,
  /** The pieces (a session's parts between compactions) that back it. */
  supportPieces: z.number().int(),
  /** The pieces the run looked at. */
  corpusPieces: z.number().int(),
  /**
   * The people its entries come from, through its lessons and their
   * insights: all of them, not only those the viewer may see.
   */
  peopleCount: z.number().int(),
  lessonIds: z.array(z.string().uuid()),
  label: DreamerLabelSchema.nullable(),
  /** The Sink that can apply it; null when none can, it is labeled bad, or a newer proposal supersedes it. */
  sink: DreamerSinkIdSchema.nullable(),
  /** Its last apply; null when nobody applied it. */
  apply: DreamerApplySchema.nullable(),
});
export type DreamerProposal = z.infer<typeof DreamerProposalSchema>;

/** An insight with its entries and the proposals made from it. */
export const DreamerInsightDetailSchema = DreamerInsightSummarySchema.extend({
  entries: z.array(DreamerEntrySchema),
  /** A few of its entries, verbatim: those of `entries`, which the viewer may see. */
  quotes: z.array(DreamerInsightQuoteSchema),
  proposals: z.array(DreamerProposalSchema),
  /**
   * Why the last run that curated it proposed no change; null when it
   * proposed one, or no run curated it yet.
   */
  noChange: z
    .object({
      reason: z.string(),
      /** The curator's category of `reason`; null when it gave none. */
      category: DreamerSkipReasonSchema.nullable(),
    })
    .nullable(),
});
export type DreamerInsightDetail = z.infer<typeof DreamerInsightDetailSchema>;

/** An insight behind a proposal, with the proposal's lessons that came from it. */
export const DreamerProposalInsightSchema = DreamerInsightSchema.extend({
  lessons: z.array(DreamerLessonSchema),
});

/**
 * A proposal with the chain behind it, nested as it is read: insight, then
 * each lesson of the proposal that came from it, then that lesson's cases. A
 * lesson that came from several insights is under each of them.
 */
export const DreamerProposalDetailSchema = DreamerProposalSchema.extend({
  insights: z.array(DreamerProposalInsightSchema),
  /**
   * The people the entries the viewer may see come from, through its lessons
   * and their insights, with names as the viewer reads them.
   */
  people: z.array(z.object({ userId: z.string(), name: z.string() })),
  /** The repos of those entries, each once. */
  repos: z.array(z.string()),
});
export type DreamerProposalDetail = z.infer<typeof DreamerProposalDetailSchema>;

// === Queries ===

/**
 * Which items a list keeps: "mine" (with an entry of the caller, and not the
 * team's), "shared" (the team's), or the user id of one person (with an entry
 * of theirs). Missing: all.
 */
export const DreamerOwnerFilterSchema = z.union([
  z.enum(["mine", "shared"]),
  z.string().min(1).max(255),
]);

export const ListDreamerRecordsQuerySchema = PaginationQuerySchema.extend({
  owner: DreamerOwnerFilterSchema.optional(),
});

/** Insights or proposals; with runId, those of that run. */
export const ListDreamerRunItemsQuerySchema = z.object({
  runId: z.string().uuid().optional(),
  owner: DreamerOwnerFilterSchema.optional(),
});

/**
 * Whether the caller is a dreamer admin, and the people the owner filter
 * offers them, names anonymized but their own.
 */
export const DreamerPeopleSchema = z.object({
  /** The caller's user id. */
  userId: z.string(),
  admin: z.boolean(),
  people: z.array(z.object({ userId: z.string(), name: z.string() })),
});
export type DreamerPeople = z.infer<typeof DreamerPeopleSchema>;

// === Evidence ===

/**
 * A piece of evidence: a record's `sessionId` of one person. Two people may
 * name a session alike, so a piece is never named by its key alone; its
 * organization is that of the row that holds the reference.
 */
export type DreamerPieceRef = {
  userId: string;
  pieceKey: string;
};

/**
 * A piece as a snapshot (a proposal's citation, a label's piece) keeps it:
 * with the hashes of the prompts its record held, so a retraction of those
 * prompts finds it after the record is gone or cut anew. Null or absent when
 * unknown (a CLI's record, or a snapshot from before they were kept): any
 * retraction of its session takes it.
 */
export type DreamerPieceSnapshot = DreamerPieceRef & {
  promptHashes?: DreamerPromptHash[] | null;
  /**
   * The prompts the item's own entries of the piece come from: what tells
   * two items of one long session apart (`sameIntent`). Null or absent when
   * unknown.
   */
  intentPrompts?: DreamerPromptHash[] | null;
};

/**
 * One piece a proposal rests on, as it stood when the proposal was written.
 * A proposal's citations are null until snapshotted and `[]` once every
 * piece is retracted.
 */
export type DreamerCitation = DreamerPieceSnapshot & {
  /** The record's repo in canonical form; null when it has none or is unknown. */
  canonicalRepo: string | null;
  day: string;
  /** The hash of the cited entries; null for legacy snapshots. */
  contentHash: string | null;
};

/**
 * A task or problem as a record stores it: with the hash of its content, so
 * a link to it holds only while the entry still says the same, and the
 * hashes of the prompts it comes from when the Miner named them.
 */
export type DreamerStoredTask = DreamerTask & {
  contentHash?: string;
  promptHashes?: DreamerPromptHash[];
};
export type DreamerStoredProblem = DreamerProblem & {
  contentHash?: string;
  promptHashes?: DreamerPromptHash[];
};

/**
 * The next free entry number of a record, per kind (`t`, `p`): an id once
 * given is never given to another entry of the record.
 */
export type DreamerEntryIdFloor = { t: number; p: number };

/**
 * A prompt of an uploaded session, wherever the session is cut
 * (`dreamerPromptHash` in models/dreamer-evidence.ts): a prompt typed twice
 * ("continue") hashes apart.
 */
export type DreamerPromptHash = string & {
  readonly __brand: "DreamerPromptHash";
};

/** Why a piece may never be evidence again: its owner deleted it, or the Miner skipped it as private. */
export type DreamerTombstoneReason = "deleted" | "skipped";

/** The tokens a run spent per stage. */
export type DreamerStageTokens = Partial<
  Record<DreamerRunStage, { input: number; output: number }>
>;

// === Curator trajectories ===

/** What a curator model turn was for. */
export const DreamerCuratorTurnPurposeSchema = z.enum(["agent", "compaction"]);
export type DreamerCuratorTurnPurpose = z.infer<
  typeof DreamerCuratorTurnPurposeSchema
>;

/**
 * The messages a turn added after the agent's last answer: the brief of the
 * first turn, then each turn's tool results.
 */
export const DreamerCuratorTurnInputSchema = z.array(
  z.discriminatedUnion("role", [
    z.object({ role: z.literal("user"), content: z.string() }),
    z.object({
      role: z.literal("tool"),
      toolCallId: z.string(),
      name: z.string(),
      content: z.string(),
      isError: z.boolean(),
    }),
  ]),
);
export type DreamerCuratorTurnInput = z.infer<
  typeof DreamerCuratorTurnInputSchema
>;

/** Why a summary turn was not taken; the scope goes on uncompacted. */
export const DreamerCuratorCompactionFailureSchema = z.enum([
  "model_failed",
  "truncated",
  "unstorable",
]);
export type DreamerCuratorCompactionFailure = z.infer<
  typeof DreamerCuratorCompactionFailureSchema
>;

/** A turn's answer as a trajectory keeps it: the reasoning stays with the provider's turn, not here. */
export const DreamerCuratorTurnOutputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("answered"),
    content: z.string(),
    toolCalls: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      }),
    ),
    usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
  }),
  z.object({
    kind: z.literal("failed"),
    reason: DreamerCuratorCompactionFailureSchema,
    /** What the provider billed for the call, when it answered. */
    usage: z
      .object({ inputTokens: z.number(), outputTokens: z.number() })
      .nullable()
      .optional(),
  }),
]);
export type DreamerCuratorTurnOutput = z.infer<
  typeof DreamerCuratorTurnOutputSchema
>;

/** What the host answered one of a turn's host-tool calls with. */
export const DreamerCuratorHostResultSchema = z.object({
  callId: z.string(),
  tool: z.enum(["resolve_target", "submit_proposal"]),
  result: z.record(z.string(), z.unknown()),
});
export type DreamerCuratorHostResult = z.infer<
  typeof DreamerCuratorHostResultSchema
>;

/** An insight the curator left without a proposal, and why. */
export const DreamerCuratorSkippedSchema = z.strictObject({
  insight_id: z.string(),
  category: DreamerSkipReasonSchema,
  detail: z.string(),
});

/** How a curator scope's agent ended. */
export const DreamerCuratorScopeOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    skipped: z.array(DreamerCuratorSkippedSchema),
  }),
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type DreamerCuratorScopeOutcome = z.infer<
  typeof DreamerCuratorScopeOutcomeSchema
>;

/** A curator scope's trajectory as a run lists it. */
export const DreamerTrajectorySummarySchema = z.object({
  id: z.string().uuid(),
  scopeKey: z.string(),
  turnCount: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  outcome: DreamerCuratorScopeOutcomeSchema.nullable(),
  createdAt: z.coerce.date(),
});
export type DreamerTrajectorySummary = z.infer<
  typeof DreamerTrajectorySummarySchema
>;

/** One turn of a trajectory. */
export const DreamerTrajectoryTurnSchema = z.object({
  id: z.string().uuid(),
  ordinal: z.number().int(),
  purpose: DreamerCuratorTurnPurposeSchema,
  input: DreamerCuratorTurnInputSchema.nullable(),
  output: DreamerCuratorTurnOutputSchema,
  hostResults: z.array(DreamerCuratorHostResultSchema),
  createdAt: z.coerce.date(),
});
export type DreamerTrajectoryTurn = z.infer<typeof DreamerTrajectoryTurnSchema>;

/** A curator scope's trajectory with its turns, in the order they were kept. */
export const DreamerTrajectorySchema = DreamerTrajectorySummarySchema.extend({
  runId: z.string().uuid(),
  turns: z.array(DreamerTrajectoryTurnSchema),
});
export type DreamerTrajectory = z.infer<typeof DreamerTrajectorySchema>;
