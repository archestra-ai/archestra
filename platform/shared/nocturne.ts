import { z } from "zod";
import type { SupportedProvider } from "./model-constants";
import { PaginationQuerySchema } from "./pagination";

// Limits on what a record may carry.
const TEXT_MAX = 20_000;
const NAME_MAX = 1_000;
const ITEMS_MAX = 500;

// === Enums ===

export const NocturneRunStatusSchema = z.enum([
  "queued",
  "running",
  "done",
  "failed",
]);
export type NocturneRunStatus = z.infer<typeof NocturneRunStatusSchema>;

/** What a proposal changes in a person's or a team's setup. */
export const NocturneChangeKindSchema = z.enum([
  "rule",
  "skill_edit",
  "new_skill",
  "setup",
  "handoff",
]);
export type NocturneChangeKind = z.infer<typeof NocturneChangeKindSchema>;

export const NocturneScopeSchema = z.enum(["personal", "team"]);
export type NocturneScope = z.infer<typeof NocturneScopeSchema>;

/** People rate insights and proposals. */
export const NocturneLabelTargetSchema = z.enum(["insight", "proposal"]);
export type NocturneLabelTarget = z.infer<typeof NocturneLabelTargetSchema>;

export const NocturneLabelValueSchema = z.enum(["good", "bad"]);
export type NocturneLabelValue = z.infer<typeof NocturneLabelValueSchema>;

/**
 * Where a proposal is applied: `pull_request` opens a pull request with a
 * shared change; `archestra_cli` writes a personal change to the person's
 * own files (`archestra nocturne apply`).
 */
export const NocturneSinkIdSchema = z.enum(["pull_request", "archestra_cli"]);
export type NocturneSinkId = z.infer<typeof NocturneSinkIdSchema>;

/**
 * `running` until its Sink finishes, then `done` or `failed`. `undoing`: an
 * undo of a change applied on the person's computer waits for that computer;
 * a failed undo goes back to `done`, with why in `error`.
 */
export const NocturneApplyStateSchema = z.enum([
  "running",
  "done",
  "failed",
  "undoing",
]);
export type NocturneApplyState = z.infer<typeof NocturneApplyStateSchema>;

/** Where the pull request of a done apply is on its host. */
export const NocturnePullRequestStateSchema = z.enum([
  "open",
  "merged",
  "closed",
]);
export type NocturnePullRequestState = z.infer<
  typeof NocturnePullRequestStateSchema
>;

/**
 * What an insight is about: a problem (a trigger, the failure, the fix that
 * worked) or a chore (a recurring task, how it is done, what could be
 * automated). `nocturne_core::evidence::InsightKind`.
 */
export const NocturneInsightKindSchema = z.enum(["problem", "chore"]);
export type NocturneInsightKind = z.infer<typeof NocturneInsightKindSchema>;

/** A representative task or problem of an insight, verbatim as it was grouped. */
export const NocturneInsightQuoteSchema = z.object({
  recordId: z.string().uuid(),
  /** `t0`, `p0`, ...: the entry's id in its record. */
  entryId: z.string(),
  text: z.string(),
});
export type NocturneInsightQuote = z.infer<typeof NocturneInsightQuoteSchema>;

// === Records, as the Miner writes them ===

/** Something the session did. Its id (`t0`, `t1`, ...) is stable in the record. */
export const NocturneTaskSchema = z.object({
  id: z.string().regex(/^t\d+$/),
  did: z.string().max(TEXT_MAX),
  skill: z.string().max(NAME_MAX).nullable().default(null),
  /** Free text: the steps in order, the commands and files, the checks. */
  steps: z.string().max(TEXT_MAX).default(""),
});
export type NocturneTask = z.infer<typeof NocturneTaskSchema>;

/** Something that went wrong. Its id (`p0`, `p1`, ...) is stable in the record. */
export const NocturneProblemSchema = z.object({
  id: z.string().regex(/^p\d+$/),
  what: z.string().max(TEXT_MAX),
  /** The person's own words, when the review kept them. */
  quote: z.string().max(TEXT_MAX).nullable().default(null),
  skill: z.string().max(NAME_MAX).nullable().default(null),
  /** What would have avoided it. */
  needed: z.string().max(TEXT_MAX).nullable().default(null),
});
export type NocturneProblem = z.infer<typeof NocturneProblemSchema>;

const NocturneRecordFieldsSchema = z.object({
  sessionId: z.string().trim().min(1).max(NAME_MAX),
  repo: z.string().max(NAME_MAX),
  project: z.string().max(NAME_MAX),
  /** The session's day, `YYYY-MM-DD`. */
  day: z.iso.date(),
  title: z.string().max(NAME_MAX),
  promptsReviewed: z.number().int().min(0),
  minerVersion: z.string().trim().min(1).max(100),
  tasks: z.array(NocturneTaskSchema).max(ITEMS_MAX),
  problems: z.array(NocturneProblemSchema).max(ITEMS_MAX),
});

/** A record's own fields, as the Miner writes them. */
export type NocturneRecordFields = z.infer<typeof NocturneRecordFieldsSchema>;

/** Which System-1 decision service answered: Typesafe's Jev, OpenRouter's decisions, or OpenAI. */
export const NocturneDecisionProviderSchema = z.enum([
  "jev",
  "openrouter",
  "openai",
]);
export type NocturneDecisionProvider = z.infer<
  typeof NocturneDecisionProviderSchema
>;

/** What one decision call cost: tokens, time and money (null when the provider reports none and no fallback price is known). */
export const NocturneDecisionCostSchema = z.object({
  latencyMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type NocturneDecisionCost = z.infer<typeof NocturneDecisionCostSchema>;

/**
 * Pre-Miner triage of one piece: what was asked, of which model, and the
 * outcome. Kept on the piece's record for debugging; a piece skipped for
 * privacy keeps no record, so none of this.
 */
export const NocturneTriageSchema = z.object({
  provider: NocturneDecisionProviderSchema,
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
  cost: NocturneDecisionCostSchema.nullable(),
});
export type NocturneTriage = z.infer<typeof NocturneTriageSchema>;

/**
 * The post-Curator review score of a proposal: what was asked, of which
 * model, and the answers. `review_score` orders the review list; it never
 * hides a proposal. Snake case, as the rest of the body.
 */
export const NocturneDecisionScoreSchema = z.object({
  provider: NocturneDecisionProviderSchema,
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
  cost: NocturneDecisionCostSchema,
});
export type NocturneDecisionScore = z.infer<typeof NocturneDecisionScoreSchema>;

// === Records, as the API returns them ===

export const NocturneRecordSummarySchema = NocturneRecordFieldsSchema.omit({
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
const NocturneEntryInsightSchema = z
  .object({ id: z.string().uuid(), what: z.string() })
  .nullable();

export const NocturneRecordSchema = NocturneRecordSummarySchema.extend({
  tasks: z.array(
    NocturneTaskSchema.extend({ insight: NocturneEntryInsightSchema }),
  ),
  problems: z.array(
    NocturneProblemSchema.extend({ insight: NocturneEntryInsightSchema }),
  ),
  /** The pre-Miner triage of the piece; null when none ran. Not shown in the UI. */
  triage: NocturneTriageSchema.nullable(),
});
export type NocturneRecord = z.infer<typeof NocturneRecordSchema>;

// === Runs ===

/** The step a run is at: the Miner, the Grouper, then the Curator. */
export const NocturneRunStageSchema = z.enum(["miner", "grouper", "curator"]);
export type NocturneRunStage = z.infer<typeof NocturneRunStageSchema>;

export const NocturneStageTokenCountsSchema = z.object({
  input: z.number().int(),
  output: z.number().int(),
});

/** Coarse stage-specific progress summary derived from a run's checkpoint. */
export const NocturneRunProgressSchema = z.discriminatedUnion("stage", [
  z.object({
    stage: z.literal("miner_batch"),
    batchesTotal: z.number().int(),
    batchesPending: z.number().int(),
    requestsTotal: z.number().int(),
    requestsPending: z.number().int(),
  }),
  z.object({
    stage: z.literal("grouper"),
    lanesDone: z.number().int(),
    lanesTotal: z.number().int(),
  }),
  z.object({
    stage: z.literal("curator"),
    scopesDone: z.number().int(),
    scopesTotal: z.number().int(),
    scopesFailed: z.number().int(),
    insightsTotal: z.number().int(),
  }),
]);
export type NocturneRunProgress = z.infer<typeof NocturneRunProgressSchema>;

export const NocturneRunSchema = z.object({
  id: z.string().uuid(),
  /** The run's number in its organization: 1, 2, 3, ... */
  seq: z.number().int(),
  status: NocturneRunStatusSchema,
  /** The commit of the pipeline that made the run. */
  pipelineVersion: z.string(),
  error: z.string().nullable(),
  startedByUserId: z.string().nullable(),
  startedByName: z.string().nullable(),
  startedAt: z.date(),
  finishedAt: z.date().nullable(),
  /** When the run last recorded progress or changed state. */
  updatedAt: z.date().optional(),
  /** The run reads only each person's this many newest sessions; null for all. */
  sessionsLimit: z.number().int().nullable(),
  /** How many uploaded sessions the run took; null until it chose them. */
  sessions: z.number().int().nullable(),
  /** How many of those sessions the Miner went through so far. */
  sessionsMined: z.number().int(),
  /** Of the sessions the run took, how many the Miner finished, skipped, and failed on. */
  sessionsSucceeded: z.number().int().nullable().optional(),
  sessionsSkipped: z.number().int().nullable().optional(),
  sessionsFailed: z.number().int().nullable().optional(),
  stage: NocturneRunStageSchema.nullable(),
  /** How many model calls the run made so far. */
  callsDone: z.number().int(),
  /** Tokens spent per stage (`miner`, `grouper`, `curator`, `decision`). */
  stageTokens: z
    .record(z.string(), NocturneStageTokenCountsSchema)
    .nullable()
    .optional(),
  /** Stage-specific progress summary from the run's checkpoint (detail endpoint). */
  progress: NocturneRunProgressSchema.nullable().optional(),
  /**
   * What the run spent so far in USD, at the models' list prices. Only the
   * local app knows it; null when no price was known.
   */
  costUsd: z.number().nullable().optional(),
});
export type NocturneRun = z.infer<typeof NocturneRunSchema>;

/** A run over each person's newest sessions; with no `sessions`, over all of them. */
export const StartNocturneRunBodySchema = z
  .object({ sessions: z.number().int().min(1).max(100_000).optional() })
  .nullish();

// === Settings ===

/** One person is never a team. */
export const MIN_TEAM_PEOPLE = 2;

/** A threshold: a count of sessions, prompts or minutes. */
const ThresholdSchema = z.number().int().min(0).max(1000);

/** The thresholds of the steps, as `nocturne_core::Thresholds` has them. */
export const NocturneThresholdsSchema = z.object({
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
export type NocturneThresholds = z.infer<typeof NocturneThresholdsSchema>;

/**
 * An LLM key and one of its models. A null key is the organization's default
 * key and model; then the model is null too.
 */
const NocturneSettingsFieldsSchema = z.object({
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
  thresholds: NocturneThresholdsSchema,
});

export const PutNocturneSettingsBodySchema =
  NocturneSettingsFieldsSchema.refine(
    (body) =>
      !!body.minerLlmApiKeyId === !!body.minerModelId &&
      !!body.runLlmApiKeyId === !!body.runModelId &&
      (!body.grouperLlmApiKeyId || !!body.grouperModelId),
    "Choose a model with each LLM API key",
  );
export type PutNocturneSettingsBody = z.infer<
  typeof PutNocturneSettingsBodySchema
>;

/** The longest steering a person or the organization gives the Curator. */
export const NOCTURNE_INSTRUCTIONS_MAX = 4_000;

/** Steering for the Curator, trimmed; the service stores empty as null. */
const NocturneInstructionsInputSchema = z
  .string()
  .trim()
  .max(NOCTURNE_INSTRUCTIONS_MAX)
  .nullable();

/** The providers that serve Nocturne's decisions in the Jev wire format. */
export const NOCTURNE_DECISION_PROVIDERS = [
  "jev",
  "openrouter",
  "openai",
] as const satisfies readonly SupportedProvider[];

/**
 * The organization's shared key for Nocturne's decisions, and a model of its
 * provider (null: the provider's default). Null: no decision call is made.
 */
export const NocturneDecisionSchema = z
  .object({
    llmApiKeyId: z.string().uuid(),
    modelId: z.string().uuid().nullable(),
  })
  .nullable();
export type NocturneDecision = z.infer<typeof NocturneDecisionSchema>;

/** The settings only organization admins write. */
export const NocturneAdminSettingsSchema = z.object({
  /** Organization-wide steering every Curator reads; null for none. */
  instructions: z.string().nullable(),
  decision: NocturneDecisionSchema,
});
export type NocturneAdminSettings = z.infer<typeof NocturneAdminSettingsSchema>;

export const PutNocturneAdminSettingsBodySchema =
  NocturneAdminSettingsSchema.extend({
    instructions: NocturneInstructionsInputSchema,
  });
export type PutNocturneAdminSettingsBody = z.infer<
  typeof PutNocturneAdminSettingsBodySchema
>;

export const NocturneSettingsSchema = NocturneSettingsFieldsSchema.extend(
  NocturneAdminSettingsSchema.shape,
).extend({
  /** The pipeline's own thresholds. */
  defaultThresholds: NocturneThresholdsSchema,
  updatedAt: z.date().nullable(),
});
export type NocturneSettings = z.infer<typeof NocturneSettingsSchema>;

/**
 * A person's own steering for the Curator of their personal scope. A run
 * keeps the copy it started with, in its brief, which Nocturne admins can
 * read in the curator trajectory.
 */
export const NocturneUserSettingsSchema = z.object({
  instructions: z.string().nullable(),
  updatedAt: z.date().nullable(),
});
export type NocturneUserSettings = z.infer<typeof NocturneUserSettingsSchema>;

export const PutNocturneUserSettingsBodySchema = z.object({
  instructions: NocturneInstructionsInputSchema,
});
export type PutNocturneUserSettingsBody = z.infer<
  typeof PutNocturneUserSettingsBodySchema
>;

// === Local settings ===

/**
 * The one person of the local app (`archestra` on a person's own computer):
 * the owner id its records, entries and people carry.
 */
export const NOCTURNE_LOCAL_OWNER = "me";

/**
 * The local app's thresholds. It runs for one person, so a team change needs
 * one person and has no threshold of its own.
 */
export const NocturneLocalThresholdsSchema = NocturneThresholdsSchema.omit({
  teamPeople: true,
});
export type NocturneLocalThresholds = z.infer<
  typeof NocturneLocalThresholdsSchema
>;

/** A model id as OpenRouter names it, such as `vendor/model`. */
const LocalModelSchema = z.string().trim().min(1).max(NAME_MAX).nullable();

const NocturneLocalSettingsFieldsSchema = z.object({
  minerModel: LocalModelSchema,
  grouperModel: LocalModelSchema,
  curatorModel: LocalModelSchema,
  /** Folders of repository checkouts the Curator reads. */
  repos: z.array(z.string().trim().min(1).max(NAME_MAX)).max(ITEMS_MAX),
  /** A run reads the sessions of this many last days. */
  windowDays: z.number().int().min(1).max(3650),
  /** Where the sessions are; null for Claude Code's own folder. */
  sessionsDir: z.string().trim().min(1).max(NAME_MAX).nullable(),
  thresholds: NocturneLocalThresholdsSchema,
});

/**
 * The decision model a local run asks to triage and score; its key is a file
 * of its own, never sent back.
 */
export const NocturneLocalDecisionsSchema = z.object({
  provider: NocturneDecisionProviderSchema,
  /** Null for the provider's default; only `jev` has one. */
  model: z.string().trim().min(1).max(NAME_MAX).nullable(),
  /** The provider's endpoint in place of its public one. */
  baseUrl: z.string().trim().url().max(NAME_MAX).nullable(),
});
export type NocturneLocalDecisions = z.infer<
  typeof NocturneLocalDecisionsSchema
>;

/** Where a local run's model calls go. */
export const NocturneLocalModelSourceSchema = z.enum([
  "openrouter",
  "claude_subscription",
  "codex_subscription",
]);
export type NocturneLocalModelSource = z.infer<
  typeof NocturneLocalModelSourceSchema
>;

/**
 * What a local run has found so far, oldest first, for the page that shows
 * a run as it goes: the problems of the sessions it mined, the insights it
 * grouped them into, and the proposals it made.
 */
export const NocturneLocalDiscoveriesSchema = z.object({
  problems: z.array(
    z.object({
      recordId: z.string().uuid(),
      entryId: z.string(),
      what: z.string(),
      /** The project folder of the session, such as `archestra`. */
      project: z.string(),
      day: z.string(),
    }),
  ),
  insights: z.array(
    z.object({
      id: z.string().uuid(),
      what: z.string(),
      kind: z.enum(["problem", "chore"]),
      /** The entries of sessions it groups. */
      entries: z.number().int(),
    }),
  ),
  proposals: z.array(
    z.object({
      id: z.string().uuid(),
      changeKind: NocturneChangeKindSchema,
      scope: NocturneScopeSchema,
      target: z.string(),
      rationale: z.string(),
    }),
  ),
});
export type NocturneLocalDiscoveries = z.infer<
  typeof NocturneLocalDiscoveriesSchema
>;

/** The local app's settings. The keys are never sent back. */
export const NocturneLocalSettingsSchema =
  NocturneLocalSettingsFieldsSchema.extend({
    /** Null: no decision call is made. */
    decisions: NocturneLocalDecisionsSchema.nullable(),
    /**
     * The person's own steering, for their personal scope only; an
     * organization's steering is never copied to the device.
     */
    personalInstructions: z.string().nullable(),
    /**
     * How runs reach their models: OpenRouter with the saved key, or the
     * person's own subscription through the `claude` or `codex` program on
     * this computer, which needs no key. Absent from an older program: OpenRouter.
     */
    modelSource: NocturneLocalModelSourceSchema.optional(),
    /** Whether a model key is saved. */
    hasKey: z.boolean(),
    /** Whether a decision key is saved. */
    hasDecisionKey: z.boolean(),
    /** The thresholds when nothing is saved. */
    defaultThresholds: NocturneLocalThresholdsSchema,
    /** `windowDays` when nothing is saved. */
    defaultWindowDays: z.number().int().min(1),
  });
export type NocturneLocalSettings = z.infer<typeof NocturneLocalSettingsSchema>;

/** A model a step of a local run can run on: what OpenRouter lists. */
export const NocturneLocalModelSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
});
export type NocturneLocalModel = z.infer<typeof NocturneLocalModelSchema>;

/**
 * The local settings to save. `key`, `decisionKey`, `decisions` and
 * `personalInstructions`: left out keeps what is saved, a value replaces it,
 * null removes it.
 */
export const PutNocturneLocalSettingsBodySchema =
  NocturneLocalSettingsFieldsSchema.extend({
    key: z.string().trim().min(1).max(NAME_MAX).optional(),
    decisionKey: z.string().trim().min(1).max(NAME_MAX).nullable().optional(),
    decisions: NocturneLocalDecisionsSchema.nullable().optional(),
    personalInstructions: NocturneInstructionsInputSchema.optional(),
  });
export type PutNocturneLocalSettingsBody = z.infer<
  typeof PutNocturneLocalSettingsBodySchema
>;

/** What the local app's page posts to trade its one-time launch token. */
export const LocalSessionBodySchema = z.object({ launch: z.string().min(1) });
/** The session token every later `/api` call carries. */
export const LocalSessionSchema = z.object({ token: z.string().min(1) });

/** What the Curator may read beyond public github.com repositories (admins only). */
export const NocturneRepoAccessSchema = z.object({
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
export type NocturneRepoAccess = z.infer<typeof NocturneRepoAccessSchema>;

// === Labels ===

/** The one label an item has: shared by everyone, the last writer's. */
export const NocturneLabelSchema = z.object({
  label: NocturneLabelValueSchema,
  feedback: z.string(),
  userId: z.string().nullable(),
  userName: z.string().nullable(),
  updatedAt: z.date(),
});
export type NocturneLabel = z.infer<typeof NocturneLabelSchema>;

export const NocturneLabelTargetParamsSchema = z.object({
  targetType: NocturneLabelTargetSchema,
  targetId: z.string().uuid(),
});

export const PutNocturneLabelBodySchema =
  NocturneLabelTargetParamsSchema.extend({
    label: NocturneLabelValueSchema,
    /** Required for `bad`: what is wrong with the item. */
    feedback: z.string().trim().max(TEXT_MAX).default(""),
  });

export const NocturneLabelWithTargetSchema = NocturneLabelSchema.extend(
  NocturneLabelTargetParamsSchema.shape,
);

// === The chain: insights, proposals ===

/** A task or problem of a record, as an insight or a proposal cites it. */
export const NocturneEntrySchema = z.object({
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
export type NocturneEntry = z.infer<typeof NocturneEntrySchema>;

export const NocturneInsightSchema = z.object({
  id: z.string().uuid(),
  what: z.string(),
  kind: NocturneInsightKindSchema,
  /** What it is, self-standing. */
  description: z.string(),
  /** `team` when every entry comes from records of one repo. */
  scope: NocturneScopeSchema,
  /** That one repo, for a team insight. */
  repo: z.string().nullable(),
  createdRunId: z.string().uuid().nullable(),
  updatedRunId: z.string().uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  label: NocturneLabelSchema.nullable(),
});
export type NocturneInsight = z.infer<typeof NocturneInsightSchema>;

/** An insight as the list shows it, counted over what the viewer may see. */
/**
 * Why the curator made no change for an insight: what is already stated
 * stays apart from a real pattern no target can carry yet, and from noise.
 */
export const NocturneSkipReasonSchema = z.enum([
  "already_covered",
  "no_matching_sink",
  "not_actionable",
  "insufficient_audience",
  "dismissed",
]);
export type NocturneSkipReason = z.infer<typeof NocturneSkipReasonSchema>;

export const NocturneInsightSummarySchema = NocturneInsightSchema.extend({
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
  /**
   * The category of why the last run that curated it proposed no change
   * (`noChange.category` of its detail); null when it proposed one, the
   * curator gave no category, or no run curated it yet.
   */
  skipReason: NocturneSkipReasonSchema.nullable(),
});
export type NocturneInsightSummary = z.infer<
  typeof NocturneInsightSummarySchema
>;

/** Why the last run that curated an insight proposed no change for it. */
export const NocturneNoChangeSchema = z.object({
  reason: z.string(),
  /** The curator's category of `reason`; null when it gave none. */
  category: NocturneSkipReasonSchema.nullable(),
});

/**
 * `old`, anchored once in the file the Curator read, replaced with `new`; an
 * empty `old` adds `new` at the end of the file. A new skill's file starts
 * empty.
 */
export const NocturneProposalEditSchema = z.object({
  old: z.string(),
  new: z.string(),
});
export type NocturneProposalEdit = z.infer<typeof NocturneProposalEditSchema>;

/** A file in a new skill's `references/` folder, beside its SKILL.md. */
export const NocturneSkillReferenceSchema = z.object({
  file: z.string(),
  text: z.string(),
});

/** A concrete fact of the repo or tool a proposal rests on. */
export const NocturneGroundingSchema = z.object({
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
export const NocturneHandoffOwnerSchema = z.enum(["coding_agent", "human"]);
export type NocturneHandoffOwner = z.infer<typeof NocturneHandoffOwnerSchema>;

/**
 * A problem no edit of the repo or of a person's setup fixes, written up for
 * a coding agent or a person to act on.
 */
export const NocturneHandoffSchema = z.object({
  title: z.string(),
  owner: NocturneHandoffOwnerSchema,
  problem: z.string(),
  recommended_action: z.string(),
  /** What anyone observes once the problem is gone; null for a brief made before briefs had one. */
  done_condition: z.string().nullable(),
});
export type NocturneHandoff = z.infer<typeof NocturneHandoffSchema>;

/**
 * How a file's edits fit its token budget, as the sink counted them. Tokens
 * are estimated: a quarter of the characters, rounded up.
 */
export const NocturneProposalFitSchema = z.object({
  /** Tokens added or rewritten: what the budget pays for. */
  changed_tokens: z.number().int(),
  /** Tokens the file grows by; negative when it shrinks. */
  net_tokens: z.number().int(),
  /** How much the file could grow. */
  allowed_growth_tokens: z.number().int(),
  /** The file's tokens before the edits; null when its text was not read. */
  base_tokens: z.number().int().nullable(),
  /** The ceiling of a file an agent loads into its context; null for any other file. */
  context_cap_tokens: z.number().int().nullable(),
});
export type NocturneProposalFit = z.infer<typeof NocturneProposalFitSchema>;

/**
 * What the sink knew of a file when it admitted the change: applying the
 * change later checks that the file still holds it, its protected blocks
 * above all. Absent from a proposal made before admissions were kept.
 */
export const NocturneProposalAdmissionSchema = z.object({
  /** The protection rules it was admitted under. */
  policy: z.number().int(),
  budget_tokens: z.number().int(),
  /** Set for a file an agent loads into its context, whose blocks are kept. */
  context_cap_tokens: z.number().int().nullable(),
  base: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("new"),
      allowed_growth_tokens: z.number().int(),
    }),
    z.object({
      state: z.literal("existing"),
      /** The digest of its protected blocks; null where they are not kept. */
      blocks: z.string().nullable(),
      allowed_growth_tokens: z.number().int(),
    }),
    /** A file the sink had no text of: its room is measured when applied. */
    z.object({ state: z.literal("unread") }),
  ]),
});
export type NocturneProposalAdmission = z.infer<
  typeof NocturneProposalAdmissionSchema
>;

/** The change itself, as the Curator routed it. */
export const NocturneProposalBodySchema = z.object({
  /** Why: the Curator's rationale. */
  rationale: z.string(),
  to: z.object({
    scope: NocturneScopeSchema,
    /**
     * The file, relative to the repo's root or the person's home folder;
     * null for a handoff, which goes to a scope, not a file.
     */
    path: z.string().nullable(),
    /** The destination's key: its kind, repo or owner, and path. */
    destination: z.string(),
  }),
  /** Applied in order. */
  edits: z.array(NocturneProposalEditSchema),
  /** The other files of the same repo a setup change edits at once. */
  additional_files: z.array(
    z.object({
      path: z.string(),
      destination: z.string(),
      edits: z.array(NocturneProposalEditSchema),
      /** Null for a proposal made before budgets were in tokens. */
      fit: NocturneProposalFitSchema.nullable(),
      admission: NocturneProposalAdmissionSchema.nullable().optional(),
    }),
  ),
  grounding: z.array(NocturneGroundingSchema),
  weight: z.number(),
  /**
   * How many tokens the proposal may change, over all its files; null for a
   * proposal made before budgets were in tokens.
   */
  budget_tokens: z.number().int().nullable(),
  /** Null for a handoff, which changes no file, or a proposal made before budgets were in tokens. */
  fit: NocturneProposalFitSchema.nullable(),
  /** Null for a handoff, which changes no file. */
  admission: NocturneProposalAdmissionSchema.nullable().optional(),
  /** Only for a handoff. */
  handoff: NocturneHandoffSchema.nullable(),
  /** Only for a new skill. */
  new_skill: z
    .object({
      /** The skill's folder name; null when the Curator gave none. */
      name: z.string().nullable(),
      references: z.array(NocturneSkillReferenceSchema),
    })
    .nullable(),
  /** The review score; absent when no decision model scored it. */
  decision_score: NocturneDecisionScoreSchema.optional(),
});
export type NocturneProposalBody = z.infer<typeof NocturneProposalBodySchema>;

const NocturneApplyFieldsSchema = z.object({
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
export const NocturneApplySchema = z.discriminatedUnion("sink", [
  z.discriminatedUnion("state", [
    NocturneApplyFieldsSchema.extend({
      sink: z.literal("pull_request"),
      state: z.literal("done"),
      url: z.string(),
      pullRequestState: NocturnePullRequestStateSchema,
    }),
    NocturneApplyFieldsSchema.extend({
      sink: z.literal("pull_request"),
      state: z.enum(["running", "failed"]),
      url: z.null(),
      pullRequestState: z.null(),
    }),
  ]),
  NocturneApplyFieldsSchema.extend({
    sink: z.literal("archestra_cli"),
    state: NocturneApplyStateSchema,
    url: z.null(),
    pullRequestState: z.null(),
  }),
]);
export type NocturneApply = z.infer<typeof NocturneApplySchema>;

/**
 * A personal proposal as the `archestra` program reads it, to show it and
 * write it to the person's own files: `target` is a path in their home
 * folder, such as `~/.claude/CLAUDE.md`.
 */
export const NocturneDeviceProposalSchema = z.object({
  id: z.string().uuid(),
  changeKind: NocturneChangeKindSchema,
  target: z.string(),
  why: z.string(),
  edits: z.array(NocturneProposalEditSchema),
  /** A new skill's reference files. */
  references: z.array(NocturneSkillReferenceSchema),
  /** It rests on `supportPieces` of the `corpusPieces` pieces the run looked at. */
  supportPieces: z.number().int(),
  corpusPieces: z.number().int(),
  /** The proposal's page. */
  url: z.string(),
  /** Its last apply; null when it was never applied. */
  apply: NocturneApplySchema.nullable(),
  /** What the file must still hold when the program writes it; null for a proposal made before admissions were kept. */
  admission: NocturneProposalAdmissionSchema.nullable(),
});
export type NocturneDeviceProposal = z.infer<
  typeof NocturneDeviceProposalSchema
>;

/**
 * A team proposal as the `archestra` program shows it. Applying it opens a
 * pull request: `target` is a path in `repo`.
 */
export const NocturneDeviceTeamProposalSchema =
  NocturneDeviceProposalSchema.extend({
    /** The canonical repo (`host/owner/repo`) it changes; null when unknown. */
    repo: z.string().nullable(),
    /** The people its citations come from. */
    peopleCount: z.number().int(),
  });
export type NocturneDeviceTeamProposal = z.infer<
  typeof NocturneDeviceTeamProposalSchema
>;

/** What the `archestra` program says of its apply of a personal proposal. */
export const PutNocturneDeviceApplyBodySchema = z.object({
  state: z.enum(["done", "failed"]),
  /** Why it failed, in words for the person. */
  error: z.string().max(2000).nullable().default(null),
});
export type PutNocturneDeviceApplyBody = z.infer<
  typeof PutNocturneDeviceApplyBodySchema
>;

export const NocturneProposalSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  changeKind: NocturneChangeKindSchema,
  scope: NocturneScopeSchema,
  repo: z.string().nullable(),
  /** The file or skill the proposal changes. */
  target: z.string(),
  body: NocturneProposalBodySchema,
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
  label: NocturneLabelSchema.nullable(),
  /** The Sink that can apply it; null when none can, it is labeled bad, or a newer proposal supersedes it. */
  sink: NocturneSinkIdSchema.nullable(),
  /** Its last apply; null when nobody applied it. */
  apply: NocturneApplySchema.nullable(),
});
export type NocturneProposal = z.infer<typeof NocturneProposalSchema>;

/** An insight with its entries and the proposals made from it. */
export const NocturneInsightDetailSchema = NocturneInsightSummarySchema.extend({
  entries: z.array(NocturneEntrySchema),
  /** A few of its entries, verbatim: those of `entries`, which the viewer may see. */
  quotes: z.array(NocturneInsightQuoteSchema),
  proposals: z.array(NocturneProposalSchema),
  /**
   * Why the last run that curated it proposed no change; null when it
   * proposed one, no run curated it yet, or its entries changed since.
   */
  noChange: NocturneNoChangeSchema.nullable(),
});
export type NocturneInsightDetail = z.infer<typeof NocturneInsightDetailSchema>;

/**
 * An insight a proposal was made from, with those of its entries whose
 * pieces the proposal's live citations name.
 */
export const NocturneProposalInsightSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  entries: z.array(NocturneEntrySchema),
});

/** A proposal with the insights it was made from and the entries it cites. */
export const NocturneProposalDetailSchema = NocturneProposalSchema.extend({
  insights: z.array(NocturneProposalInsightSchema),
  /** The people those entries come from, named as the viewer reads them. */
  people: z.array(z.object({ userId: z.string(), name: z.string() })),
  /** The repos of those entries, each once. */
  repos: z.array(z.string()),
});
export type NocturneProposalDetail = z.infer<
  typeof NocturneProposalDetailSchema
>;

// === Curator trajectories ===

/** What a curator model turn was for. */
export const NocturneCuratorTurnPurposeSchema = z.enum(["agent", "compaction"]);
export type NocturneCuratorTurnPurpose = z.infer<
  typeof NocturneCuratorTurnPurposeSchema
>;

/**
 * The messages a turn added after the agent's last answer: the brief of the
 * first turn, then each turn's tool results.
 */
export const NocturneCuratorTurnInputSchema = z.array(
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
export type NocturneCuratorTurnInput = z.infer<
  typeof NocturneCuratorTurnInputSchema
>;

/** Why a model turn was not taken (`NocturneCuratorFailedTurnSchema`). */
export const NocturneCuratorCompactionFailureSchema = z.enum([
  "model_failed",
  "truncated",
  "unstorable",
]);
export type NocturneCuratorCompactionFailure = z.infer<
  typeof NocturneCuratorCompactionFailureSchema
>;

const NocturneCuratorUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
});

/**
 * A turn that failed: a summary, after which the scope goes on uncompacted,
 * or an agent turn, which ends the scope. One the provider answered was
 * billed, and keeps what it billed, so a trajectory's tokens add up to the
 * run's.
 */
export const NocturneCuratorFailedTurnSchema = z.discriminatedUnion("reason", [
  z.object({ kind: z.literal("failed"), reason: z.literal("model_failed") }),
  z.object({
    kind: z.literal("failed"),
    reason: NocturneCuratorCompactionFailureSchema.exclude(["model_failed"]),
    usage: NocturneCuratorUsageSchema,
  }),
]);
export type NocturneCuratorFailedTurn = z.infer<
  typeof NocturneCuratorFailedTurnSchema
>;

/** A turn's answer as a trajectory keeps it: the reasoning stays with the provider's turn, not here. */
export const NocturneCuratorTurnOutputSchema = z.discriminatedUnion("kind", [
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
    usage: NocturneCuratorUsageSchema,
  }),
  NocturneCuratorFailedTurnSchema,
]);
export type NocturneCuratorTurnOutput = z.infer<
  typeof NocturneCuratorTurnOutputSchema
>;

/** What the host answered one of a turn's host-tool calls with. */
export const NocturneCuratorHostResultSchema = z.object({
  callId: z.string(),
  tool: z.enum(["resolve_target", "submit_proposal"]),
  result: z.record(z.string(), z.unknown()),
});
export type NocturneCuratorHostResult = z.infer<
  typeof NocturneCuratorHostResultSchema
>;

/** An insight the curator left without a proposal, and why. */
export const NocturneCuratorSkippedSchema = z.strictObject({
  insight_id: z.string(),
  category: NocturneSkipReasonSchema,
  detail: z.string(),
});

/** How a curator scope's agent ended. */
export const NocturneCuratorScopeOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    skipped: z.array(NocturneCuratorSkippedSchema),
  }),
  z.object({
    kind: z.literal("failed"),
    reason: z.string(),
    /** Where and why; absent in outcomes kept before failures were attributed. */
    failure: z.lazy(() => NocturneCuratorScopeFailureSchema).optional(),
  }),
]);
export type NocturneCuratorScopeOutcome = z.infer<
  typeof NocturneCuratorScopeOutcomeSchema
>;

/** A curator scope's trajectory as a run lists it. */
export const NocturneTrajectorySummarySchema = z.object({
  id: z.string().uuid(),
  /** `repo:<host/owner/repo>` or `personal:<user id>`. */
  scopeKey: z.string(),
  turnCount: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Null while the scope runs, or if it never ended. */
  outcome: NocturneCuratorScopeOutcomeSchema.nullable(),
  createdAt: z.date(),
});
export type NocturneTrajectorySummary = z.infer<
  typeof NocturneTrajectorySummarySchema
>;

/** One turn of a trajectory. */
export const NocturneTrajectoryTurnSchema = z.object({
  id: z.string().uuid(),
  /** A turn asked again after a restart repeats its ordinal. */
  ordinal: z.number().int(),
  purpose: NocturneCuratorTurnPurposeSchema,
  input: NocturneCuratorTurnInputSchema.nullable(),
  output: NocturneCuratorTurnOutputSchema,
  hostResults: z.array(NocturneCuratorHostResultSchema),
  createdAt: z.date(),
});
export type NocturneTrajectoryTurn = z.infer<
  typeof NocturneTrajectoryTurnSchema
>;

/** A curator scope's trajectory with its turns, in the order they were kept. */
export const NocturneTrajectorySchema = NocturneTrajectorySummarySchema.extend({
  runId: z.string().uuid(),
  turns: z.array(NocturneTrajectoryTurnSchema),
});
export type NocturneTrajectory = z.infer<typeof NocturneTrajectorySchema>;

// === Queries ===

/**
 * Which items a list keeps: "mine" (with an entry of the caller, and not the
 * team's), "shared" (the team's), or the user id of one person (with an entry
 * of theirs; a proposal, only when it is not the team's). Missing: all.
 */
export const NocturneOwnerFilterSchema = z.union([
  z.enum(["mine", "shared"]),
  z.string().min(1).max(255),
]);

export const ListNocturneRecordsQuerySchema = PaginationQuerySchema.extend({
  owner: NocturneOwnerFilterSchema.optional(),
});

/** Insights or proposals; with runId, those of that run. */
export const ListNocturneRunItemsQuerySchema = z.object({
  runId: z.string().uuid().optional(),
  owner: NocturneOwnerFilterSchema.optional(),
});

/** Deletes all runs' data for everyone; with `records`, the mined records too. */
export const CleanNocturneDataBodySchema = z.object({ records: z.boolean() });
export type CleanNocturneDataBody = z.infer<typeof CleanNocturneDataBodySchema>;

/**
 * Whether the caller is a nocturne admin, and the people the owner filter
 * offers them, names anonymized but their own.
 */
export const NocturnePeopleSchema = z.object({
  /** The caller's user id. */
  userId: z.string(),
  admin: z.boolean(),
  people: z.array(z.object({ userId: z.string(), name: z.string() })),
});
export type NocturnePeople = z.infer<typeof NocturnePeopleSchema>;

/**
 * A type as its JSON carries it: the schemas above give dates as `Date`
 * (what the backend writes), and the response body has their ISO strings.
 */
export type NocturneJson<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? NocturneJson<U>[]
    : T extends object
      ? { [K in keyof T]: NocturneJson<T[K]> }
      : T;

/** A curator scope as a failure names it: a repository's by its key, a person's by their id. */
export const NocturneCuratorScopeRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repo"), scopeKey: z.string() }),
  z.object({ kind: z.literal("personal"), userId: z.string() }),
]);
export type NocturneCuratorScopeRef = z.infer<
  typeof NocturneCuratorScopeRefSchema
>;

/** Why a curator scope ended without finishing. */
export const NocturneCuratorFailureReasonSchema = z.enum([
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
export type NocturneCuratorFailureReason = z.infer<
  typeof NocturneCuratorFailureReasonSchema
>;

/** Where in its conversation, and why, a curator scope failed. */
export const NocturneCuratorScopeFailureSchema = z.object({
  scope: NocturneCuratorScopeRefSchema,
  /**
   * Zero-based ordinal of the model turn the failure is of: the call in
   * flight or the last one, left unanswered; the answered turn whose
   * host-tool call failed; or, with every call answered, the next one.
   */
  turn: z.number().int().nonnegative(),
  /** The purpose of that turn; null when every call asked was answered. */
  purpose: NocturneCuratorTurnPurposeSchema.nullable(),
  /** No model turn of the attempt, replayed or asked, had been answered. */
  beforeAnsweredTurn: z.boolean(),
  reason: NocturneCuratorFailureReasonSchema,
  /**
   * How, in the host's own words (status codes, error names, exit codes),
   * bounded: never a provider's or the model's text, which may quote prompts.
   */
  detail: z.string().max(200).nullable(),
});
export type NocturneCuratorScopeFailure = z.infer<
  typeof NocturneCuratorScopeFailureSchema
>;
