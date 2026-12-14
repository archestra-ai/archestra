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

export const DreamerLabelTargetSchema = z.enum([
  "insight",
  "lesson",
  "proposal",
]);
export type DreamerLabelTarget = z.infer<typeof DreamerLabelTargetSchema>;

export const DreamerLabelValueSchema = z.enum(["good", "bad"]);
export type DreamerLabelValue = z.infer<typeof DreamerLabelValueSchema>;

// === Records, as the CLI sends them ===

/** Something the session did. Its id (`t0`, `t1`, ...) is stable in the record. */
export const DreamerTaskSchema = z.object({
  id: z.string().regex(/^t\d+$/),
  did: z.string().max(TEXT_MAX),
  skill: z.string().max(NAME_MAX).nullable().default(null),
  steps: z.array(z.string().max(TEXT_MAX)).max(ITEMS_MAX).default([]),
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
  /** Why a private session was skipped; null for a reviewed one. */
  skipped: z.string().max(TEXT_MAX).nullable(),
});

/** One session's record. The user is the caller, never the body. */
export const DreamerRecordInputSchema = DreamerRecordFieldsSchema.extend({
  tasks: DreamerRecordFieldsSchema.shape.tasks.default([]),
  problems: DreamerRecordFieldsSchema.shape.problems.default([]),
  skipped: DreamerRecordFieldsSchema.shape.skipped.default(null),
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
});

export const DreamerRecordSchema = DreamerRecordSummarySchema.extend({
  tasks: z.array(DreamerTaskSchema),
  problems: z.array(DreamerProblemSchema),
});
export type DreamerRecord = z.infer<typeof DreamerRecordSchema>;

// === Runs ===

export const DreamerRunSchema = z.object({
  id: z.string().uuid(),
  status: DreamerRunStatusSchema,
  pipelineVersion: z.string(),
  error: z.string().nullable(),
  startedByUserId: z.string().nullable(),
  startedByName: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
});
export type DreamerRun = z.infer<typeof DreamerRunSchema>;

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
  steps: z.array(z.string()),
  sessionId: z.string(),
  title: z.string(),
  day: z.string(),
  repo: z.string(),
  userId: z.string(),
  userName: z.string(),
});
export type DreamerEntry = z.infer<typeof DreamerEntrySchema>;

/**
 * How an item of the run being read compares with the run it is compared
 * with: `new` only in this run, `same` in both, `gone` only in the other.
 */
export const DreamerComparisonSchema = z.enum(["new", "same", "gone"]);
export type DreamerComparison = z.infer<typeof DreamerComparisonSchema>;

export const DreamerInsightSchema = z.object({
  id: z.string().uuid(),
  what: z.string(),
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

export const DreamerInsightDetailSchema = DreamerInsightSchema.extend({
  entries: z.array(DreamerEntrySchema),
});
export type DreamerInsightDetail = z.infer<typeof DreamerInsightDetailSchema>;

export const DreamerLessonSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  text: z.string(),
  changeKind: DreamerLessonChangeKindSchema,
  skill: z.string().nullable(),
  scope: DreamerScopeSchema,
  whyNone: z.string().nullable(),
  insightIds: z.array(z.string().uuid()),
  label: DreamerLabelSchema.nullable(),
  /** Present when the list was asked to compare with another run. */
  comparison: DreamerComparisonSchema.optional(),
});
export type DreamerLesson = z.infer<typeof DreamerLessonSchema>;

export const DreamerLessonDetailSchema = DreamerLessonSchema.extend({
  insights: z.array(DreamerInsightDetailSchema),
  /** Entries the lesson cites directly, besides those of its insights. */
  entries: z.array(DreamerEntrySchema),
});
export type DreamerLessonDetail = z.infer<typeof DreamerLessonDetailSchema>;

/** The change itself; its fields depend on `changeKind`. */
export const DreamerProposalBodySchema = z.record(z.string(), z.unknown());
export type DreamerProposalBody = z.infer<typeof DreamerProposalBodySchema>;

export const DreamerProposalSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  changeKind: DreamerChangeKindSchema,
  scope: DreamerScopeSchema,
  repo: z.string().nullable(),
  /** The file or skill the proposal changes. */
  target: z.string(),
  body: DreamerProposalBodySchema,
  sessionsN: z.number().int(),
  sessionsM: z.number().int(),
  lessonIds: z.array(z.string().uuid()),
  label: DreamerLabelSchema.nullable(),
  /** Present when the list was asked to compare with another run. */
  comparison: DreamerComparisonSchema.optional(),
});
export type DreamerProposal = z.infer<typeof DreamerProposalSchema>;

export const DreamerProposalDetailSchema = DreamerProposalSchema.extend({
  lessons: z.array(DreamerLessonDetailSchema),
});
export type DreamerProposalDetail = z.infer<typeof DreamerProposalDetailSchema>;

// === Queries ===

/** `all=true` lists everyone's items; it counts only for `dreamer:admin`. */
const DreamerAllQuerySchema = z.object({
  all: z.stringbool().optional(),
});

export const ListDreamerRecordsQuerySchema = DreamerAllQuerySchema.extend(
  PaginationQuerySchema.shape,
);

export const ListDreamerInsightsQuerySchema = DreamerAllQuerySchema.extend({
  runId: z.string().uuid().optional(),
});

export const ListDreamerRunItemsQuerySchema = DreamerAllQuerySchema.extend({
  runId: z.string().uuid().optional(),
  /** Mark each item `new`, `same` or `gone` against this run. Needs runId. */
  compareRunId: z.string().uuid().optional(),
});
