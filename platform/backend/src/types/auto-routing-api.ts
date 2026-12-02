import {
  AUTO_ROUTING_BACKFILL_MAX_COST_USD,
  AUTO_ROUTING_BACKFILL_SCORER_CALLS,
  SupportedProvidersSchema,
} from "@archestra/shared";
import { z } from "zod";
import {
  AutoRoutingBudgetPresetSchema,
  RouterDocumentSchema,
  RoutingBackfillBreakdownSchema,
  RoutingBackfillPhaseSchema,
  RoutingBackfillStatusSchema,
  RoutingDecisionReasonSchema,
  RoutingPlanRecordSchema,
  RoutingPlanStatusSchema,
  RoutingPlanTriggerSchema,
  RoutingVolumeSourceSchema,
  SelectRoutingDecisionSchema,
} from "@/types/auto-routing";

/** `routing_plans.budget_usd_per_day` is numeric(12, 2). */
const BudgetUsdPerDaySchema = z.number().min(0.01).max(9_999_999_999.99);

/** A union, not `.nullable()`, so the generated client keeps the null. */
const NullableBudgetPresetSchema = z.union([
  AutoRoutingBudgetPresetSchema,
  z.null(),
]);

export const AutoRoutingTierNameSchema = z.enum(["fast", "normal", "smart"]);

/** How much busier than the organization's past traffic a router is expected to be. */
const ExpectedTrafficFactorSchema = z.number().positive().max(100);

/** A usage window's arrival rate. */
const SimulatedTrafficSchema = z.object({
  sessionsPerDay: z.number().nonnegative(),
  tokensPerDay: z.number().nonnegative(),
});
export type SimulatedTraffic = z.infer<typeof SimulatedTrafficSchema>;

const AutoRoutingTierModelSchema = z.object({
  id: z.string().uuid(),
  provider: SupportedProvidersSchema,
  modelId: z.string(),
});

/** Whether the session scorer can score sessions, live or past, or why not. */
export const AutoRoutingScorerStateSchema = z.enum(["ready", "no_jev_key"]);
export type AutoRoutingScorerState = z.infer<
  typeof AutoRoutingScorerStateSchema
>;

const DecisionModelOptionSchema = z.object({
  id: z.string(),
  displayName: z.string(),
});

const AutoRoutingApiKeyRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
});

/** A tier's model and the organization-wide key it runs on. */
const AutoRoutingTierSettingResponseSchema = AutoRoutingTierModelSchema.extend({
  apiKey: AutoRoutingApiKeyRefSchema,
});

/** `auto`, or `auto:<name>`: lowercase letters, digits, dots, dashes and underscores. */
export const AUTO_ROUTER_NAME_PATTERN = /^auto(:[a-z0-9][a-z0-9._-]{0,62})?$/;

const AutoRouterNameSchema = z
  .string()
  .trim()
  .regex(
    AUTO_ROUTER_NAME_PATTERN,
    'An auto router is named "auto" or "auto:<name>", with lowercase letters, digits, dots, dashes or underscores after the colon.',
  );

export const AutoRouterResponseSchema = z.object({
  id: z.string().uuid(),
  /** The model name clients request. */
  name: z.string(),
  /** The organization's switch: no router routes while it is off. */
  enabled: z.boolean(),
  /** The custom budget; fits use it only while `budgetPreset` is null. */
  budgetUsdPerDay: z.number().nullable(),
  /** Set when every fit derives the budget from this preset and the current usage. */
  budgetPreset: NullableBudgetPresetSchema,
  tiers: z.object({
    fast: AutoRoutingTierSettingResponseSchema.nullable(),
    normal: AutoRoutingTierSettingResponseSchema.nullable(),
    smart: AutoRoutingTierSettingResponseSchema.nullable(),
  }),
  /** The model that scores the router's sessions, and the key it is asked with; a null key is the organization's primary key of the provider. */
  decisionModel: z.object({
    apiKeyId: z.string().uuid().nullable(),
    model: z.string(),
  }),
  /** Set to also learn from the organization's scored past sessions. */
  learnFromPastSessions: z.boolean(),
  /** Learns from them: set to, and its decision model is the default one, whose scores they carry. */
  readsPastSessions: z.boolean(),
  /** Scales the past sessions' volume while a fit plans for it, until the router's own traffic spans a week. */
  expectedTrafficFactor: z.number().positive(),
  /** The traffic a fit started now plans for. */
  traffic: z.object({
    /** `history` while the router's own traffic spans less than a week and past sessions stand in for it. */
    volumeSource: RoutingVolumeSourceSchema,
    /** The organization's past traffic the router reads, before the factor; null when it reads none. */
    pastBaseline: SimulatedTrafficSchema.nullable(),
  }),
  /** Virtual keys that may call the router by name; set from each key. */
  virtualApiKeyIds: z.array(z.string().uuid()),
  /** Where the router is picked: agents set to it, and whether the organization default is. */
  usage: z.object({
    agentCount: z.number().int().nonnegative(),
    organizationDefault: z.boolean(),
  }),
  generation: z.number().int(),
  plannedGeneration: z.number().int(),
  status: z.object({
    activePlan: z
      .object({ id: z.string().uuid(), createdAt: z.date() })
      .nullable(),
    /** Sessions a fit started now would read (scored by the running scorer version, idle for a day), against the fit's minimum. */
    coldStart: z.object({
      scorerVersionId: z.string().uuid(),
      sessions: z.number().int().nonnegative(),
      required: z.number().int().positive(),
      /** The organization's past sessions among `sessions`; 0 while the router waits on its own. */
      pastSessions: z.number().int().nonnegative(),
    }),
    /** Error of the newest fit outcome, when it failed. */
    lastFitError: z.string().nullable(),
    scorer: AutoRoutingScorerStateSchema,
    /** The key that scores sessions: the router's, else the organization's primary one; null without either. */
    scorerApiKey: AutoRoutingApiKeyRefSchema.nullable(),
  }),
});
export type AutoRouterResponse = z.infer<typeof AutoRouterResponseSchema>;

/** The organization's switch, and what a router may be built from. */
export const AutoRoutingStateResponseSchema = z.object({
  enabled: z.boolean(),
  /** The keys a tier may run on: those shared with the whole organization. */
  eligibleApiKeyIds: z.array(z.string().uuid()),
  /** Providers whose models score sessions, with the organization-wide keys to ask them with. */
  decisionProviders: z.array(
    z.object({
      provider: SupportedProvidersSchema,
      models: z.array(DecisionModelOptionSchema),
      /** A router must name one of its keys: the provider has no organization default to fall back on. */
      requiresKey: z.boolean(),
      apiKeys: z.array(
        AutoRoutingApiKeyRefSchema.extend({
          /** The key's own decision models, in place of the provider's (an Azure key's Microsoft-Decision deployments). */
          models: z.array(DecisionModelOptionSchema).optional(),
        }),
      ),
    }),
  ),
  /** The decision model past sessions are scored with, so the only one that reads them. */
  defaultDecisionModel: z.string(),
});
export type AutoRoutingStateResponse = z.infer<
  typeof AutoRoutingStateResponseSchema
>;

export const UpdateAutoRoutingStateBodySchema = z.strictObject({
  enabled: z.boolean(),
});

/**
 * Outcome of the fit a settings change or re-plan ran; a fit that lost to a
 * concurrent one reports the winner's. `unchanged`: a re-plan found nothing
 * new since the active plan, so it ran no fit.
 */
export const AutoRoutingFitResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active"), planId: z.string().uuid() }),
  z.object({ status: z.literal("unchanged"), planId: z.string().uuid() }),
  z.object({
    status: z.literal("cold_start"),
    planId: z.string().uuid().nullable(),
  }),
  z.object({
    status: z.literal("failed"),
    planId: z.string().uuid().nullable(),
    error: z.string(),
  }),
]);
export type AutoRoutingFitResult = z.infer<typeof AutoRoutingFitResultSchema>;

/** `fit` is null when no fit ran: auto routing is off for the organization. */
export const AutoRouterChangeResponseSchema = AutoRouterResponseSchema.extend({
  fit: AutoRoutingFitResultSchema.nullable(),
});
export type AutoRouterChangeResponse = z.infer<
  typeof AutoRouterChangeResponseSchema
>;

const AutoRoutingTierBodySchema = z.strictObject({
  modelId: z.string().uuid(),
  /** An organization-wide key serving the model. */
  providerApiKeyId: z.string().uuid(),
});

const AutoRouterTiersBodySchema = z.strictObject({
  fast: AutoRoutingTierBodySchema,
  normal: AutoRoutingTierBodySchema,
  smart: AutoRoutingTierBodySchema,
});

const AutoRouterDecisionModelBodySchema = z.strictObject({
  /** An organization-wide key of a decisions provider; null asks with the organization's primary one. */
  apiKeyId: z.string().uuid().nullable(),
  model: z.string().trim().min(1).max(200),
});

/** A router is created complete: its tiers, and a budget or a preset. */
export const CreateAutoRouterBodySchema = z.strictObject({
  name: AutoRouterNameSchema,
  budgetUsdPerDay: BudgetUsdPerDaySchema.optional(),
  budgetPreset: AutoRoutingBudgetPresetSchema.optional(),
  tiers: AutoRouterTiersBodySchema,
  /** Defaults to the default decision model on the organization's primary key. */
  decisionModel: AutoRouterDecisionModelBodySchema.optional(),
  /** Defaults to true. */
  learnFromPastSessions: z.boolean().optional(),
  /** Defaults to 1. */
  expectedTrafficFactor: ExpectedTrafficFactorSchema.optional(),
});
export type CreateAutoRouterBody = z.infer<typeof CreateAutoRouterBodySchema>;

export const UpdateAutoRouterBodySchema = z.strictObject({
  name: AutoRouterNameSchema.optional(),
  /** Without `budgetPreset`, also switches to this custom budget. */
  budgetUsdPerDay: BudgetUsdPerDaySchema.optional(),
  /** Null switches to the custom budget. */
  budgetPreset: NullableBudgetPresetSchema.optional(),
  tiers: AutoRouterTiersBodySchema.optional(),
  decisionModel: AutoRouterDecisionModelBodySchema.optional(),
  learnFromPastSessions: z.boolean().optional(),
  expectedTrafficFactor: ExpectedTrafficFactorSchema.optional(),
});
export type UpdateAutoRouterBody = z.infer<typeof UpdateAutoRouterBodySchema>;

export const AutoRoutingPlanSummarySchema = z.object({
  id: z.string().uuid(),
  createdAt: z.date(),
  trigger: RoutingPlanTriggerSchema,
  status: RoutingPlanStatusSchema,
  generation: z.number().int(),
  inputWatermark: z.date(),
  /** Null when the fit was for a budget preset and resolved no budget (cold start, failure). */
  budgetUsdPerDay: z.number().nullable(),
  scorerVersion: RoutingPlanRecordSchema.shape.scorerVersion,
  coreVersion: z.string(),
  planFormatVersion: z.number().int(),
  summary: RouterDocumentSchema.nullable(),
  diagnostics: RouterDocumentSchema.nullable(),
  error: z.string().nullable(),
  /** Sessions this plan routed. */
  decisionCount: z.number().int().nonnegative(),
});

export type AutoRoutingPlanSummary = z.infer<
  typeof AutoRoutingPlanSummarySchema
>;

/** Adds the router-core plan document (size and long-share coefficients, policy) and the tiers it was fitted for. */
export const AutoRoutingPlanDetailSchema = AutoRoutingPlanSummarySchema.extend({
  tiersFingerprint: RouterDocumentSchema,
  plan: RouterDocumentSchema.nullable(),
});
export type AutoRoutingPlanDetail = z.infer<typeof AutoRoutingPlanDetailSchema>;

/** Usage windows the router page offers. */
export const AutoRoutingUsageQuerySchema = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((days) => days === 7 || days === 14, "days must be 7 or 14")
    .default(7),
});

/** What an auto router routed over a recent window, per tier, with the all-smart counterfactual. */
export const AutoRoutingUsageResponseSchema = z.object({
  windowDays: z.number().int().positive(),
  /** Sessions with at least one request in the window. */
  sessions: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  /** What the routed requests were billed: metered requests only, subscription-covered ones cost nothing. */
  costUsd: z.number(),
  /** The billed requests' tokens priced at the current smart model's list price; null without a smart model. */
  allSmartCostUsd: z.number().nullable(),
  tiers: z.array(
    z.object({
      tier: AutoRoutingTierNameSchema,
      sessions: z.number().int().nonnegative(),
      requests: z.number().int().nonnegative(),
      costUsd: z.number(),
    }),
  ),
});
export type AutoRoutingUsage = z.infer<typeof AutoRoutingUsageResponseSchema>;

export const AutoRoutingPlansQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * The scorer clips the text to its head and tail before asking, so longer
 * input changes nothing but the omitted-length note; this bounds the body
 * while still accepting a long pasted first message.
 */
export const AUTO_ROUTING_PREVIEW_MAX_CHARS = 20_000;

export const AutoRoutingPreviewBodySchema = z.union([
  z.strictObject({
    text: z.string().trim().min(1).max(AUTO_ROUTING_PREVIEW_MAX_CHARS),
  }),
  z.strictObject({
    request: z
      .record(z.string(), z.unknown())
      .describe(
        "An opening Chat Completions, Responses or Anthropic Messages request body. Only its opening user text, system instructions and tool metadata are scored; the request is not executed.",
      ),
    client: z.string().trim().min(1).max(256).optional(),
  }),
]);
export type AutoRoutingPreviewBody = z.infer<
  typeof AutoRoutingPreviewBodySchema
>;

/** Persisted provenance, not a fresh scorer invocation or a synthesized explanation. */
export const InteractionAutoRoutingResponseSchema = z.object({
  decision: SelectRoutingDecisionSchema.omit({
    organizationId: true,
    sessionKey: true,
  })
    .extend({
      tier: AutoRoutingTierNameSchema,
      model: AutoRoutingTierModelSchema,
      router: z.object({ id: z.string().uuid(), name: z.string() }),
      scorerVersion: z
        .object({
          id: z.string().uuid(),
          name: z.string(),
          model: z.string(),
          specHash: z.string(),
        })
        .nullable(),
    })
    .nullable(),
});

/**
 * Scales the fitted window's unscaled sessions/day and tokens/day alike, in
 * place of the router's expected traffic factor: a what-if on the window,
 * never combined with the factor.
 */
const VolumeMultiplierSchema = ExpectedTrafficFactorSchema.describe(
  "Scales the fitted usage window's unscaled volume; the router's expected traffic factor is not applied on top",
);

/** An unsaved expected traffic factor, applied as a fit applies the router's: to past traffic only. */
const SimulatedTrafficFactorSchema = ExpectedTrafficFactorSchema.describe(
  "An expected traffic factor to simulate in place of the router's, applied as a fit applies it: only while past sessions size the plan",
);

/**
 * At a budget, or at the budget a preset resolves to on the current usage;
 * at a raw volume multiplier or at unsaved settings' expected traffic factor.
 */
export const AutoRoutingSimulateBodySchema = z.union([
  z.strictObject({
    budgetUsdPerDay: BudgetUsdPerDaySchema,
    volumeMultiplier: VolumeMultiplierSchema,
  }),
  z.strictObject({
    budgetPreset: AutoRoutingBudgetPresetSchema,
    volumeMultiplier: VolumeMultiplierSchema,
  }),
  z.strictObject({
    budgetUsdPerDay: BudgetUsdPerDaySchema,
    expectedTrafficFactor: SimulatedTrafficFactorSchema,
  }),
  z.strictObject({
    budgetPreset: AutoRoutingBudgetPresetSchema,
    expectedTrafficFactor: SimulatedTrafficFactorSchema,
  }),
]);

/**
 * A fit at the given budget and scaled volume that publishes nothing.
 * `summary` is router-core's plan summary and `tiersFingerprint` the tiers it
 * was fitted for, as a plan's; `infeasible` gives the cheapest routing's
 * USD/day, rounded up to the cent.
 */
export const AutoRoutingSimulateResponseSchema = z.discriminatedUnion(
  "status",
  [
    z.object({
      status: z.literal("feasible"),
      /** The budget planned for: the requested one, or what the preset resolved to. */
      budgetUsdPerDay: z.number(),
      summary: RouterDocumentSchema,
      tiersFingerprint: RouterDocumentSchema,
      baseline: SimulatedTrafficSchema,
    }),
    z.object({
      status: z.literal("infeasible"),
      minBudgetUsdPerDay: z.number(),
      baseline: SimulatedTrafficSchema,
    }),
    z.object({
      status: z.literal("cold_start"),
      sessions: z.number().int().nonnegative(),
      required: z.number().int().positive(),
      pastSessions: z.number().int().nonnegative(),
    }),
  ],
);
export type AutoRoutingSimulateResponse = z.infer<
  typeof AutoRoutingSimulateResponseSchema
>;

export const AutoRoutingDiagnosticsQuerySchema = z.object({
  /** Defaults to the active plan's budget. */
  budgetUsdPerDay: z.coerce.number().min(0.01).max(9_999_999_999.99).optional(),
});

const TierTripleSchema = z.tuple([z.number(), z.number(), z.number()]);

/**
 * How the size model predicts sessions it was not fitted on: none without a
 * holdout (a client with too few sessions), nor when that fit failed.
 * `plotted` and `excluded` count the displayed held-out sessions with and
 * without a positive predicted and realized size.
 */
const AutoRoutingSizeFitSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    testSessions: z.number().int().nonnegative(),
    plotted: z.number().int().nonnegative(),
    excluded: z.number().int().nonnegative(),
    spearman: z.number().nullable(),
    medianRealizedOverPredicted: z.number().nullable(),
  }),
  z.object({ status: z.literal("no_holdout") }),
  z.object({ status: z.literal("failed") }),
]);
export type AutoRoutingSizeFit = z.infer<typeof AutoRoutingSizeFitSchema>;

/**
 * The current fit history re-solved at `budgetUsdPerDay` without publishing.
 * Each displayed session carries its Jev reading, realized tokens, the size
 * predicted by a fit on each client's earliest 70% of sessions (null for
 * those training sessions), its per-token tier prices and the tier the
 * re-solved policy routes it to (a tie drawn with probability q).
 */
export const AutoRoutingDiagnosticsResponseSchema = z.discriminatedUnion(
  "status",
  [
    z.object({
      status: z.literal("ready"),
      budgetUsdPerDay: z.number(),
      savedBudgetUsdPerDay: z.number(),
      lamStar: z.number(),
      q: z.number(),
      /** Over the whole history, not only the displayed sessions. */
      tierSessionShare: TierTripleSchema,
      sizeFit: AutoRoutingSizeFitSchema,
      sessions: z.array(
        z.object({
          tierNeeded: TierTripleSchema,
          pLong: z.number(),
          realizedTokens: z.number(),
          predictedTokens: z.number().nullable(),
          usdPerToken: TierTripleSchema,
          tier: AutoRoutingTierNameSchema,
        }),
      ),
    }),
    z.object({
      status: z.literal("infeasible"),
      budgetUsdPerDay: z.number(),
      savedBudgetUsdPerDay: z.number(),
      minBudgetUsdPerDay: z.number(),
    }),
    z.object({ status: z.literal("cold_start") }),
    /** The past sessions the active plan was fitted on are no longer retained. */
    z.object({ status: z.literal("basis_unavailable") }),
  ],
);
export type AutoRoutingDiagnostics = z.infer<
  typeof AutoRoutingDiagnosticsResponseSchema
>;

export const AutoRoutingPreviewResponseSchema = z.object({
  tierNeeded: z.tuple([z.number(), z.number(), z.number()]),
  pLong: z.number(),
  reason: RoutingDecisionReasonSchema.exclude(["scorer_error"]),
  planId: z.string().uuid().nullable(),
  chosen: z.object({
    tier: AutoRoutingTierNameSchema,
    model: AutoRoutingTierModelSchema,
  }),
  propensity: z.number(),
  /** The chosen tier's predicted session cost in USD; null unless planned. */
  expectedCostUsd: z.number().nullable(),
  scorerCostUsd: z.number().nullable(),
});
export type AutoRoutingPreviewResponse = z.infer<
  typeof AutoRoutingPreviewResponseSchema
>;

/** Most past sessions one backfill scores. */
export const AUTO_ROUTING_BACKFILL_MAX_SESSIONS = 5000;

/** Starts scoring what `scoreOffer` named; refused with a 409 once it names something else. */
export const AutoRoutingScanBackfillBodySchema = z.strictObject({
  /** The organization's newest backfill as the caller saw it, or null when it saw none; refused with a 409 once another is newer. */
  latestBackfillId: z.string().uuid().nullable(),
});

export const AutoRoutingScoreBackfillBodySchema = z.strictObject({
  backfillId: z.string().uuid(),
  scorerVersionId: z.string().uuid(),
  maxSessions: z
    .number()
    .int()
    .min(1)
    .max(AUTO_ROUTING_BACKFILL_MAX_SESSIONS)
    .default(3000),
  maxCostUsd: z
    .number()
    .positive()
    .max(AUTO_ROUTING_BACKFILL_MAX_COST_USD)
    .describe(
      `Spending limit for the scorer calls in USD; may be exceeded by at most ${AUTO_ROUTING_BACKFILL_SCORER_CALLS} × the per-call cost of the calls in flight`,
    ),
});
export type AutoRoutingScoreBackfillBody = z.infer<
  typeof AutoRoutingScoreBackfillBodySchema
>;

export const AutoRoutingBackfillQuerySchema = z.object({
  /** The router whose fit after the newest scoring run `awaitingFit` and `fitBlockedReason` describe. */
  routerId: z.string().uuid().optional(),
});

export const AutoRoutingCancelBackfillQuerySchema = z.object({
  /** The phase the caller saw the backfill in; a backfill since moved on to another phase is not cancelled. */
  phase: RoutingBackfillPhaseSchema,
});

export const AutoRoutingBackfillResponseSchema = z.object({
  /** The organization's newest backfill. */
  backfill: z
    .object({
      id: z.string().uuid(),
      status: RoutingBackfillStatusSchema,
      phase: RoutingBackfillPhaseSchema,
      windowStart: z.date(),
      cutoff: z.date(),
      /** Past sessions eligible for history, counted when the scan finished. */
      eligibleSessions: z.number().int().nonnegative(),
      eligibleTokens: z.number().nonnegative(),
      breakdown: RoutingBackfillBreakdownSchema,
      /** Whether it scores with the running scorer version; null before scoring starts. */
      scorerCurrent: z.boolean().nullable(),
      maxSessions: z.number().int().nullable(),
      maxCostUsd: z.number().nullable(),
      spentCostUsd: z.number(),
      progress: z
        .object({
          sample: z.number().int(),
          scored: z.number().int(),
          noText: z.number().int(),
          failed: z.number().int(),
        })
        .nullable(),
      error: z.string().nullable(),
      completedAt: z.date().nullable(),
      /** The requested router's fit its completion requested has no outcome yet and will run. */
      awaitingFit: z.boolean(),
      /** Why the requested router's fit its completion requested will not run while settings stay as they are. */
      fitBlockedReason: z.string().nullable(),
    })
    .nullable(),
  /** What scoring the latest scan with the running scorer version would take; null when nothing is left to score. */
  scoreOffer: z
    .object({
      /** The scan and scorer version scoring would use; a score request names both. */
      backfillId: z.string().uuid(),
      scorerVersionId: z.string().uuid(),
      /** That scan's window, which scoring reads. */
      windowStart: z.date(),
      cutoff: z.date(),
      sessions: z.number().int().positive(),
      remaining: z.number().int().positive(),
      /** The most scored sessions the sample can yield: those scored and those left; skipped and failed ones never count. */
      usableSessions: z.number().int().positive(),
      estimatedCostUsd: z.number(),
      suggestedMaxCostUsd: z.number(),
      /** The sessions were scored before by another scorer version. */
      rescore: z.boolean(),
    })
    .nullable(),
  /** Scored past sessions a router needs before they start it sooner than its own sessions would. */
  pastSessionsNeeded: z.number().int().nonnegative(),
  /**
   * Whether scoring can start: the organization-wide Jev key a run pays with
   * resolves. Null while a job runs, since none can start until it ends.
   */
  payer: z.union([AutoRoutingScorerStateSchema, z.null()]),
  /** The organization's newest backfills, newest first: what scanning and scoring did. */
  history: z.array(
    z.object({
      id: z.string().uuid(),
      status: RoutingBackfillStatusSchema,
      phase: RoutingBackfillPhaseSchema,
      createdAt: z.date(),
      completedAt: z.date().nullable(),
      /** Who started it; null when it started on its own or the user is gone. */
      startedByName: z.string().nullable(),
      /** Past sessions the scan found in its window. */
      foundSessions: z.number().int().nonnegative(),
      /** Sessions this job scored; null for a scan that was never scored. */
      scoredSessions: z.number().int().nonnegative().nullable(),
      spentCostUsd: z.number(),
      maxCostUsd: z.number().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type AutoRoutingBackfillResponse = z.infer<
  typeof AutoRoutingBackfillResponseSchema
>;
