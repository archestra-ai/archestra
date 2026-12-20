import { z } from "zod";
import type { SupportedProvider } from "./model-constants";
import { PaginationQuerySchema } from "./pagination";

// Limits on what a record may carry.
const TEXT_MAX = 20_000;
const NAME_MAX = 1_000;
const ITEMS_MAX = 500;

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
  "handoff",
]);
export type DreamerChangeKind = z.infer<typeof DreamerChangeKindSchema>;

export const DreamerScopeSchema = z.enum(["personal", "team"]);
export type DreamerScope = z.infer<typeof DreamerScopeSchema>;

/** People rate insights and proposals. */
export const DreamerLabelTargetSchema = z.enum(["insight", "proposal"]);
export type DreamerLabelTarget = z.infer<typeof DreamerLabelTargetSchema>;

export const DreamerLabelValueSchema = z.enum(["good", "bad"]);
export type DreamerLabelValue = z.infer<typeof DreamerLabelValueSchema>;

/**
 * Where a proposal is applied: `pull_request` opens a pull request with a
 * shared change; `archestra_cli` writes a personal change to the person's
 * own files (`archestra dreamer apply`).
 */
export const DreamerSinkIdSchema = z.enum(["pull_request", "archestra_cli"]);
export type DreamerSinkId = z.infer<typeof DreamerSinkIdSchema>;

/**
 * `running` until its Sink finishes, then `done` or `failed`. `undoing`: an
 * undo of a change applied on the person's computer waits for that computer;
 * a failed undo goes back to `done`, with why in `error`.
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

// === Records, as the Miner writes them ===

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

/** A record's own fields, as the Miner writes them. */
export type DreamerRecordFields = z.infer<typeof DreamerRecordFieldsSchema>;

/** Which System-1 decision service answered: Typesafe's Jev, OpenRouter's decisions, or OpenAI. */
export const DreamerDecisionProviderSchema = z.enum([
  "jev",
  "openrouter",
  "openai",
]);
export type DreamerDecisionProvider = z.infer<
  typeof DreamerDecisionProviderSchema
>;

/** What one decision call cost: tokens, time and money (null when the provider reports none and no fallback price is known). */
export const DreamerDecisionCostSchema = z.object({
  latencyMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type DreamerDecisionCost = z.infer<typeof DreamerDecisionCostSchema>;

/**
 * Pre-Miner triage of one piece: what was asked, of which model, and the
 * outcome. Kept on the piece's record for debugging; a piece skipped for
 * privacy keeps no record, so none of this.
 */
export const DreamerTriageSchema = z.object({
  provider: DreamerDecisionProviderSchema,
  model: z.string(),
  specVersion: z.string(),
  renderVersion: z.string(),
  /** The low-signal threshold in force: both probabilities below it skip mining. */
  skipThreshold: z.number().min(0).max(1),
  /** The rendered piece's hash: the same text, spec and model are never asked twice. */
  contentHash: z.string(),
  outcome: z.discriminatedUnion("kind", [
    /** Both probabilities below the threshold: an empty record, still in the corpus. */
    z.object({ kind: z.literal("low_signal") }),
    /** Mined as before triage. */
    z.object({ kind: z.literal("mine") }),
    /** Longer than triage reads: mined, privacy left to the Miner. */
    z.object({ kind: z.literal("oversized") }),
    /**
     * The call failed or answered malformed probabilities: mined. `status`
     * and `detail` (the provider's sanitized error message) for an HTTP
     * failure only; absent in older records.
     */
    z.object({
      kind: z.literal("unanswered"),
      reason: z.string(),
      status: z.number().int().optional(),
      detail: z.string().optional(),
    }),
  ]),
  probabilities: z
    .object({
      friction: z.number().min(0).max(1),
      chore: z.number().min(0).max(1),
      sensitive: z.number().min(0).max(1),
    })
    .nullable(),
  cost: DreamerDecisionCostSchema.nullable(),
});
export type DreamerTriage = z.infer<typeof DreamerTriageSchema>;

/**
 * The post-Curator review score of a proposal: what was asked, of which
 * model, and the answers. `review_score` orders the review list; it never
 * hides a proposal. Snake case, as the rest of the body.
 */
export const DreamerDecisionScoreSchema = z.object({
  provider: DreamerDecisionProviderSchema,
  model: z.string(),
  spec_version: z.string(),
  /** `weight * actionable_quality * (1 - max(flags))`. */
  review_score: z.number().min(0),
  /** `sum(i * p_i) / 4` over the five quality levels, in [0, 1]. */
  actionable_quality: z.number().min(0).max(1),
  /** Probability of each quality level, lowest first. */
  distribution: z.array(z.number().min(0).max(1)),
  flags: z.object({
    generic_platitude: z.number().min(0).max(1),
    umbrella_or_bundled: z.number().min(0).max(1),
    short_lived_or_trivial: z.number().min(0).max(1),
    rewrites_unrelated_user_text: z.number().min(0).max(1),
  }),
  cost: DreamerDecisionCostSchema,
});
export type DreamerDecisionScore = z.infer<typeof DreamerDecisionScoreSchema>;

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
  /** The pre-Miner triage of the piece; null when none ran. Not shown in the UI. */
  triage: DreamerTriageSchema.nullable(),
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
  /**
   * What the run spent so far in USD, at the models' list prices. Only the
   * local app knows it; null when no price was known.
   */
  costUsd: z.number().nullable().optional(),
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
const DreamerSettingsFieldsSchema = z.object({
  minerLlmApiKeyId: z.string().uuid().nullable(),
  minerModelId: z.string().uuid().nullable(),
  runLlmApiKeyId: z.string().uuid().nullable(),
  runModelId: z.string().uuid().nullable(),
  /** Null: the Grouper uses the run's key. */
  grouperLlmApiKeyId: z.string().uuid().nullable(),
  /**
   * A model of the Grouper's key or, when that is null, of the run's key; null
   * with a null key is the run's model.
   */
  grouperModelId: z.string().uuid().nullable(),
  /** Mine through OpenRouter's Batch API, where OpenRouter serves the Miner's model. */
  minerBatch: z.boolean(),
  thresholds: DreamerThresholdsSchema,
});

export const PutDreamerSettingsBodySchema = DreamerSettingsFieldsSchema.refine(
  (body) =>
    !!body.minerLlmApiKeyId === !!body.minerModelId &&
    !!body.runLlmApiKeyId === !!body.runModelId &&
    (!body.grouperLlmApiKeyId || !!body.grouperModelId),
  "Choose a model with each LLM API key",
);
export type PutDreamerSettingsBody = z.infer<
  typeof PutDreamerSettingsBodySchema
>;

/** The longest steering a person or the organization gives the Curator. */
export const DREAMER_INSTRUCTIONS_MAX = 4_000;

/** Steering for the Curator, trimmed; the service stores empty as null. */
const DreamerInstructionsInputSchema = z
  .string()
  .trim()
  .max(DREAMER_INSTRUCTIONS_MAX)
  .nullable();

/** The providers that serve Dreamer's decisions in the Jev wire format. */
export const DREAMER_DECISION_PROVIDERS = [
  "jev",
  "openrouter",
  "openai",
] as const satisfies readonly SupportedProvider[];

/**
 * The organization's shared key for Dreamer's decisions, and a model of its
 * provider (null: the provider's default). Null: no decision call is made.
 */
export const DreamerDecisionSchema = z
  .object({
    llmApiKeyId: z.string().uuid(),
    modelId: z.string().uuid().nullable(),
  })
  .nullable();
export type DreamerDecision = z.infer<typeof DreamerDecisionSchema>;

/** The settings only organization admins write. */
export const DreamerAdminSettingsSchema = z.object({
  /** Organization-wide steering every Curator reads; null for none. */
  instructions: z.string().nullable(),
  decision: DreamerDecisionSchema,
});
export type DreamerAdminSettings = z.infer<typeof DreamerAdminSettingsSchema>;

export const PutDreamerAdminSettingsBodySchema =
  DreamerAdminSettingsSchema.extend({
    instructions: DreamerInstructionsInputSchema,
  });
export type PutDreamerAdminSettingsBody = z.infer<
  typeof PutDreamerAdminSettingsBodySchema
>;

export const DreamerSettingsSchema = DreamerSettingsFieldsSchema.extend(
  DreamerAdminSettingsSchema.shape,
).extend({
  /** The pipeline's own thresholds. */
  defaultThresholds: DreamerThresholdsSchema,
  updatedAt: z.date().nullable(),
});
export type DreamerSettings = z.infer<typeof DreamerSettingsSchema>;

/**
 * A person's own steering for the Curator of their personal scope. A run
 * keeps the copy it started with, in its brief, which Dreamer admins can
 * read in the curator trajectory.
 */
export const DreamerUserSettingsSchema = z.object({
  instructions: z.string().nullable(),
  updatedAt: z.date().nullable(),
});
export type DreamerUserSettings = z.infer<typeof DreamerUserSettingsSchema>;

export const PutDreamerUserSettingsBodySchema = z.object({
  instructions: DreamerInstructionsInputSchema,
});
export type PutDreamerUserSettingsBody = z.infer<
  typeof PutDreamerUserSettingsBodySchema
>;

// === Local settings ===

/**
 * The one person of the local app (`archestra` on a person's own computer):
 * the owner id its records, entries and people carry.
 */
export const DREAMER_LOCAL_OWNER = "me";

/**
 * The local app's thresholds. It runs for one person, so a team change needs
 * one person and has no threshold of its own.
 */
export const DreamerLocalThresholdsSchema = DreamerThresholdsSchema.omit({
  teamPeople: true,
});
export type DreamerLocalThresholds = z.infer<
  typeof DreamerLocalThresholdsSchema
>;

/** A model id as OpenRouter names it, such as `vendor/model`. */
const LocalModelSchema = z.string().trim().min(1).max(NAME_MAX).nullable();

const DreamerLocalSettingsFieldsSchema = z.object({
  minerModel: LocalModelSchema,
  grouperModel: LocalModelSchema,
  curatorModel: LocalModelSchema,
  /** Folders of repository checkouts the Curator reads. */
  repos: z.array(z.string().trim().min(1).max(NAME_MAX)).max(ITEMS_MAX),
  /** A run reads the sessions of this many last days. */
  windowDays: z.number().int().min(1).max(3650),
  /** Where the sessions are; null for Claude Code's own folder. */
  sessionsDir: z.string().trim().min(1).max(NAME_MAX).nullable(),
  thresholds: DreamerLocalThresholdsSchema,
});

/**
 * The decision model a local run asks to triage and score; its key is a file
 * of its own, never sent back.
 */
export const DreamerLocalDecisionsSchema = z.object({
  provider: DreamerDecisionProviderSchema,
  /** Null for the provider's default; only `jev` has one. */
  model: z.string().trim().min(1).max(NAME_MAX).nullable(),
  /** The provider's endpoint in place of its public one. */
  baseUrl: z.string().trim().url().max(NAME_MAX).nullable(),
});
export type DreamerLocalDecisions = z.infer<typeof DreamerLocalDecisionsSchema>;

/** The local app's settings. The keys are never sent back. */
export const DreamerLocalSettingsSchema =
  DreamerLocalSettingsFieldsSchema.extend({
    /** Null: no decision call is made. */
    decisions: DreamerLocalDecisionsSchema.nullable(),
    /**
     * The person's own steering, for their personal scope only; an
     * organization's steering is never copied to the device.
     */
    personalInstructions: z.string().nullable(),
    /** Whether a model key is saved. */
    hasKey: z.boolean(),
    /** Whether a decision key is saved. */
    hasDecisionKey: z.boolean(),
    /** The thresholds when nothing is saved. */
    defaultThresholds: DreamerLocalThresholdsSchema,
    /** `windowDays` when nothing is saved. */
    defaultWindowDays: z.number().int().min(1),
  });
export type DreamerLocalSettings = z.infer<typeof DreamerLocalSettingsSchema>;

/** A model a step of a local run can run on: what OpenRouter lists. */
export const DreamerLocalModelSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
});
export type DreamerLocalModel = z.infer<typeof DreamerLocalModelSchema>;

/**
 * The local settings to save. `key`, `decisionKey`, `decisions` and
 * `personalInstructions`: left out keeps what is saved, a value replaces it,
 * null removes it.
 */
export const PutDreamerLocalSettingsBodySchema =
  DreamerLocalSettingsFieldsSchema.extend({
    key: z.string().trim().min(1).max(NAME_MAX).optional(),
    decisionKey: z.string().trim().min(1).max(NAME_MAX).nullable().optional(),
    decisions: DreamerLocalDecisionsSchema.nullable().optional(),
    personalInstructions: DreamerInstructionsInputSchema.optional(),
  });
export type PutDreamerLocalSettingsBody = z.infer<
  typeof PutDreamerLocalSettingsBodySchema
>;

/** What the local app's page posts to trade its one-time launch token. */
export const LocalSessionBodySchema = z.object({ launch: z.string().min(1) });
/** The session token every later `/api` call carries. */
export const LocalSessionSchema = z.object({ token: z.string().min(1) });

/** What the Curator may read beyond public github.com repositories (admins only). */
export const DreamerRepoAccessSchema = z.object({
  /**
   * The organization's GitHub App or token: it reads the listed repositories
   * and opens pull requests in them. Null: public repos only, no pull request.
   */
  githubAppConfigId: z.string().uuid().nullable(),
  /**
   * The only repositories the App reads, as canonical `host/owner/repo`: a
   * session can name any repo. Null: public github.com repositories only;
   * empty: none.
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

// === The chain: insights, proposals ===

/** A task or problem of a record, as an insight or a proposal cites it. */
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
  kind: DreamerInsightKindSchema,
  /** What it is, self-standing. */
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

/** An insight as the list shows it, counted over what the viewer may see. */
export const DreamerInsightSummarySchema = DreamerInsightSchema.extend({
  taskCount: z.number().int(),
  problemCount: z.number().int(),
  /** The sessions its entries come from; a session's pieces count once. */
  sessions: z.number().int(),
  /** The pieces its entries come from: one record each. */
  pieces: z.number().int(),
  /** `corpusPieces` of the run that last changed it; null when that run made no proposal. */
  corpusPieces: z.number().int().nullable(),
  /** The proposals made from it. */
  proposalCount: z.number().int(),
  /** All the people its entries come from, not only those the viewer may see. */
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

/** Why the last run that curated an insight proposed no change for it. */
export const DreamerNoChangeSchema = z.object({
  reason: z.string(),
  /** The curator's category of `reason`; null when it gave none. */
  category: DreamerSkipReasonSchema.nullable(),
});

/**
 * `old`, anchored once in the file the Curator read, replaced with `new`; an
 * empty `old` adds `new` at the end of the file. A new skill's file starts
 * empty.
 */
export const DreamerProposalEditSchema = z.object({
  old: z.string(),
  new: z.string(),
});
export type DreamerProposalEdit = z.infer<typeof DreamerProposalEditSchema>;

/** A file in a new skill's `references/` folder, beside its SKILL.md. */
export const DreamerSkillReferenceSchema = z.object({
  file: z.string(),
  text: z.string(),
});

/** A concrete fact of the repo or tool a proposal rests on. */
export const DreamerGroundingSchema = z.object({
  kind: z.enum([
    "path",
    "command",
    "script",
    "env",
    "flag",
    "skill",
    "table",
    "route",
    /** A phrase of the cited sessions: a handoff to a person may rest on it alone. */
    "evidence",
  ]),
  value: z.string(),
});

/** Whom a handoff is for. */
export const DreamerHandoffOwnerSchema = z.enum(["coding_agent", "human"]);
export type DreamerHandoffOwner = z.infer<typeof DreamerHandoffOwnerSchema>;

/**
 * A problem no edit of the repo or of a person's setup fixes, written up for
 * a coding agent or a person to act on.
 */
export const DreamerHandoffSchema = z.object({
  title: z.string(),
  owner: DreamerHandoffOwnerSchema,
  problem: z.string(),
  recommended_action: z.string(),
  /** What anyone observes once the problem is gone; null for a brief made before briefs had one. */
  done_condition: z.string().nullable(),
});
export type DreamerHandoff = z.infer<typeof DreamerHandoffSchema>;

/**
 * How a file's edits fit its token budget, as the sink counted them. Tokens
 * are estimated: a quarter of the characters, rounded up.
 */
export const DreamerProposalFitSchema = z.object({
  /** Tokens added or rewritten: what the budget pays for. */
  changed_tokens: z.number().int(),
  /** Tokens the file grows by; negative when it shrinks. */
  net_tokens: z.number().int(),
  /** How much the file could grow. */
  allowed_growth_tokens: z.number().int(),
  /** The file's tokens before the edits. */
  base_tokens: z.number().int(),
  /** The ceiling of a file an agent loads into its context; null for any other file. */
  context_cap_tokens: z.number().int().nullable(),
});
export type DreamerProposalFit = z.infer<typeof DreamerProposalFitSchema>;

/** The change itself, as the Curator routed it. */
export const DreamerProposalBodySchema = z.object({
  /** Why: the Curator's rationale. */
  rationale: z.string(),
  to: z.object({
    scope: DreamerScopeSchema,
    /**
     * The file, relative to the repo's root or the person's home folder;
     * null for a handoff, which goes to a scope, not a file.
     */
    path: z.string().nullable(),
    /** The destination's key: its kind, repo or owner, and path. */
    destination: z.string(),
  }),
  /** Applied in order. */
  edits: z.array(DreamerProposalEditSchema),
  /** The other files of the same repo a setup change edits at once. */
  additional_files: z.array(
    z.object({
      path: z.string(),
      destination: z.string(),
      edits: z.array(DreamerProposalEditSchema),
      /** Null for a proposal made before budgets were in tokens. */
      fit: DreamerProposalFitSchema.nullable(),
    }),
  ),
  grounding: z.array(DreamerGroundingSchema),
  weight: z.number(),
  /**
   * How many tokens the proposal may change, over all its files; null for a
   * proposal made before budgets were in tokens.
   */
  budget_tokens: z.number().int().nullable(),
  /** Null for a handoff, which changes no file, or a proposal made before budgets were in tokens. */
  fit: DreamerProposalFitSchema.nullable(),
  /** Only for a handoff. */
  handoff: DreamerHandoffSchema.nullable(),
  /** Only for a new skill. */
  new_skill: z
    .object({
      /** The skill's folder name; null when the Curator gave none. */
      name: z.string().nullable(),
      references: z.array(DreamerSkillReferenceSchema),
    })
    .nullable(),
  /** The review score; absent when no decision model scored it. */
  decision_score: DreamerDecisionScoreSchema.optional(),
});
export type DreamerProposalBody = z.infer<typeof DreamerProposalBodySchema>;

const DreamerApplyFieldsSchema = z.object({
  /** Why it failed, or why the last undo of a done apply failed. */
  error: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

/**
 * A proposal's apply: which Sink took it and where it is. Only an opened
 * pull request has a link, and where that pull request was when last
 * checked; a change on the person's computer has neither.
 */
export const DreamerApplySchema = z.discriminatedUnion("sink", [
  z.discriminatedUnion("state", [
    DreamerApplyFieldsSchema.extend({
      sink: z.literal("pull_request"),
      state: z.literal("done"),
      url: z.string(),
      pullRequestState: DreamerPullRequestStateSchema,
    }),
    DreamerApplyFieldsSchema.extend({
      sink: z.literal("pull_request"),
      state: z.enum(["running", "failed"]),
      url: z.null(),
      pullRequestState: z.null(),
    }),
  ]),
  DreamerApplyFieldsSchema.extend({
    sink: z.literal("archestra_cli"),
    state: DreamerApplyStateSchema,
    url: z.null(),
    pullRequestState: z.null(),
  }),
]);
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
  why: z.string(),
  edits: z.array(DreamerProposalEditSchema),
  /** A new skill's reference files. */
  references: z.array(DreamerSkillReferenceSchema),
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
  /** All the people its live citations come from, not only those the viewer may see. */
  peopleCount: z.number().int(),
  /**
   * One of its live citations is the viewer's: only then is a change on the
   * person's computer (`archestra_cli`) theirs to apply or undo.
   */
  fromViewer: z.boolean(),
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
   * proposed one, no run curated it yet, or its entries changed since.
   */
  noChange: DreamerNoChangeSchema.nullable(),
});
export type DreamerInsightDetail = z.infer<typeof DreamerInsightDetailSchema>;

/**
 * An insight a proposal was made from, with those of its entries whose
 * pieces the proposal's live citations name.
 */
export const DreamerProposalInsightSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  entries: z.array(DreamerEntrySchema),
});

/** A proposal with the insights it was made from and the entries it cites. */
export const DreamerProposalDetailSchema = DreamerProposalSchema.extend({
  insights: z.array(DreamerProposalInsightSchema),
  /** The people those entries come from, named as the viewer reads them. */
  people: z.array(z.object({ userId: z.string(), name: z.string() })),
  /** The repos of those entries, each once. */
  repos: z.array(z.string()),
});
export type DreamerProposalDetail = z.infer<typeof DreamerProposalDetailSchema>;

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

/** Why a model turn was not taken (`DreamerCuratorFailedTurnSchema`). */
export const DreamerCuratorCompactionFailureSchema = z.enum([
  "model_failed",
  "truncated",
  "unstorable",
]);
export type DreamerCuratorCompactionFailure = z.infer<
  typeof DreamerCuratorCompactionFailureSchema
>;

const DreamerCuratorUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
});

/**
 * A turn that failed: a summary, after which the scope goes on uncompacted,
 * or an agent turn, which ends the scope. One the provider answered was
 * billed, and keeps what it billed, so a trajectory's tokens add up to the
 * run's.
 */
export const DreamerCuratorFailedTurnSchema = z.discriminatedUnion("reason", [
  z.object({ kind: z.literal("failed"), reason: z.literal("model_failed") }),
  z.object({
    kind: z.literal("failed"),
    reason: DreamerCuratorCompactionFailureSchema.exclude(["model_failed"]),
    usage: DreamerCuratorUsageSchema,
  }),
]);
export type DreamerCuratorFailedTurn = z.infer<
  typeof DreamerCuratorFailedTurnSchema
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
    usage: DreamerCuratorUsageSchema,
  }),
  DreamerCuratorFailedTurnSchema,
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
  z.object({
    kind: z.literal("failed"),
    reason: z.string(),
    /** Where and why; absent in outcomes kept before failures were attributed. */
    failure: z.lazy(() => DreamerCuratorScopeFailureSchema).optional(),
  }),
]);
export type DreamerCuratorScopeOutcome = z.infer<
  typeof DreamerCuratorScopeOutcomeSchema
>;

/** A curator scope's trajectory as a run lists it. */
export const DreamerTrajectorySummarySchema = z.object({
  id: z.string().uuid(),
  /** `repo:<host/owner/repo>` or `personal:<user id>`. */
  scopeKey: z.string(),
  turnCount: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Null while the scope runs, or if it never ended. */
  outcome: DreamerCuratorScopeOutcomeSchema.nullable(),
  createdAt: z.date(),
});
export type DreamerTrajectorySummary = z.infer<
  typeof DreamerTrajectorySummarySchema
>;

/** One turn of a trajectory. */
export const DreamerTrajectoryTurnSchema = z.object({
  id: z.string().uuid(),
  /** A turn asked again after a restart repeats its ordinal. */
  ordinal: z.number().int(),
  purpose: DreamerCuratorTurnPurposeSchema,
  input: DreamerCuratorTurnInputSchema.nullable(),
  output: DreamerCuratorTurnOutputSchema,
  hostResults: z.array(DreamerCuratorHostResultSchema),
  createdAt: z.date(),
});
export type DreamerTrajectoryTurn = z.infer<typeof DreamerTrajectoryTurnSchema>;

/** A curator scope's trajectory with its turns, in the order they were kept. */
export const DreamerTrajectorySchema = DreamerTrajectorySummarySchema.extend({
  runId: z.string().uuid(),
  turns: z.array(DreamerTrajectoryTurnSchema),
});
export type DreamerTrajectory = z.infer<typeof DreamerTrajectorySchema>;

// === Queries ===

/**
 * Which items a list keeps: "mine" (with an entry of the caller, and not the
 * team's), "shared" (the team's), or the user id of one person (with an entry
 * of theirs; a proposal, only when it is not the team's). Missing: all.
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

/** Deletes all runs' data for everyone; with `records`, the mined records too. */
export const CleanDreamerDataBodySchema = z.object({ records: z.boolean() });
export type CleanDreamerDataBody = z.infer<typeof CleanDreamerDataBodySchema>;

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

/**
 * A type as its JSON carries it: the schemas above give dates as `Date`
 * (what the backend writes), and the response body has their ISO strings.
 */
export type DreamerJson<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? DreamerJson<U>[]
    : T extends object
      ? { [K in keyof T]: DreamerJson<T[K]> }
      : T;

/** A curator scope as a failure names it: a repository's by its key, a person's by their id. */
export const DreamerCuratorScopeRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repo"), scopeKey: z.string() }),
  z.object({ kind: z.literal("personal"), userId: z.string() }),
]);
export type DreamerCuratorScopeRef = z.infer<
  typeof DreamerCuratorScopeRefSchema
>;

/** Why a curator scope ended without finishing. */
export const DreamerCuratorFailureReasonSchema = z.enum([
  "model_failed",
  "truncated",
  "timed_out",
  "aborted",
  "exited",
  "invalid_output",
  "protocol",
  "host_tool_failed",
  "foreign_frame",
]);
export type DreamerCuratorFailureReason = z.infer<
  typeof DreamerCuratorFailureReasonSchema
>;

/** Where in its conversation, and why, a curator scope failed. */
export const DreamerCuratorScopeFailureSchema = z.object({
  scope: DreamerCuratorScopeRefSchema,
  /**
   * Zero-based ordinal of the model turn the failure is of: the call in
   * flight or the last one, left unanswered; the answered turn whose
   * host-tool call failed; or, with every call answered, the next one.
   */
  turn: z.number().int().nonnegative(),
  /** The purpose of that turn; null when every call asked was answered. */
  purpose: DreamerCuratorTurnPurposeSchema.nullable(),
  /** No model turn of the attempt, replayed or asked, had been answered. */
  beforeAnsweredTurn: z.boolean(),
  reason: DreamerCuratorFailureReasonSchema,
  /**
   * How, in the host's own words (status codes, error names, exit codes),
   * bounded: never a provider's or the model's text, which may quote prompts.
   */
  detail: z.string().max(200).nullable(),
});
export type DreamerCuratorScopeFailure = z.infer<
  typeof DreamerCuratorScopeFailureSchema
>;
