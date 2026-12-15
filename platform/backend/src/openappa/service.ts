import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ContentEncryption,
  DispatchPolicy,
  ParentDeferredReturn,
  ParentDeferredReturnsLookup,
} from "@archestra/openappa-rs";
import {
  APPA_PARENT_HEADER,
  APPA_SESSION_HEADER,
  extractMcpToolError,
  isAgentTool,
  isSeededAppRenderToolResult,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
} from "@archestra/shared";
import {
  type CallToolResult,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { LRUCacheManager } from "@/cache-manager";
import config from "@/config";
import { encryptEncryptedChatValue } from "@/content-encryption/encrypted-chat";
import { getDatabaseConnectionString } from "@/database";
import {
  resolveNativeDatabaseConnectionString,
  withNativeStorageRetry,
} from "@/database/rds-iam";
import { enterpriseTier } from "@/enterprise-tier";
import { resolveLogContentMode } from "@/log-content";
import logger from "@/logging";
import MemberModel from "@/models/member";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import OpenAppaYellModel from "@/models/openappa-yell";
import {
  observeOpenappaDispatch,
  setOpenappaEngineMetricsCollector,
} from "@/observability/metrics/openappa";
import { getActiveSessionId } from "@/observability/request-context";
import {
  type PolicyReadSource,
  traceOpenappaDispatch,
  traceOpenappaPolicyRead,
} from "@/observability/tracing/openappa";
import { clientSessionId } from "@/openappa/actor";
import { openappaBatteriesService } from "@/openappa/batteries";
import { compositionView } from "@/openappa/composition-view";
import { currentTrajectory } from "@/openappa/current-trajectory";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  declareExistingInstalls,
  seedCredentialBindings,
} from "@/openappa/declare-installs";
import {
  openappaEncryptedChat,
  withOpenappaContentEncryption,
} from "@/openappa/encrypted-chat";
import {
  boundIdentities,
  type ComposedNames,
  composedNames,
  environmentTool,
  plainReviewText,
  plainToolName,
  plainToolNames,
} from "@/openappa/environment-identities";
import {
  OpenappaRefusal,
  OpenappaRootOnlyError,
  openappaFailure,
  type RuntimeFailureCode,
  runtimeFailureCode,
  unansweredAnnotationNotice,
  undeclaredToolNotice,
} from "@/openappa/failure";
import { isPolicyMoved, retryWhilePolicyMoved } from "@/openappa/policy-moved";
import {
  archestraBuiltinAnnotators,
  toolEntries,
} from "@/openappa/policy-text";
import {
  parseReviewScope,
  type ReviewScopeItem,
} from "@/openappa/review-scope";
import { startedUnenforced } from "@/openappa/unenforced";
import { captureYellReport } from "@/openappa/yell-receiver";
import { readYellResult, type YellArguments } from "@/openappa/yell-session";
import { normalizeToolCallsForPolicy } from "@/routes/proxy/llm-proxy-helpers";
import {
  FOREIGN_TOOL_NAME_PREFIX,
  type ToolNameCanonicalizer,
  type ToolNameResolution,
} from "@/routes/proxy/utils/gateway-tool-names";
import {
  type GuardrailsV2Activation,
  guardrailsDispatchSettings,
  isGuardrailsV2Active,
} from "@/services/guardrails-deployment";
import { ApiError, type CommonToolResult } from "@/types";
import type {
  OpenAppaPresenter,
  OpenAppaReviewPresenter,
  OpenAppaSession,
} from "@/types/openappa-session";
import { policyCallId } from "./call-id";
import { argumentSpellingConflict } from "./command-normalization";
import { policyArguments, previewAppToolTarget } from "./policy-arguments";
import type {
  SpawnReturnDeclaration,
  SpawnReturnLabel,
} from "./spawn-return-contract";

export type { SpawnReturnDeclaration };
import {
  archestraAnnotatorMissingFactNotice,
  MissingFactSchema,
  NoRefusalOutcomeFields,
  type RefusalAction,
  type RefusalOutcome,
  RefusalOutcomeFields,
  refusalAction,
  refusalGuidance,
  statedRefusalOutcome,
  withheldOutputGuidance,
} from "./refusal-outcome";
import { policyView } from "./result-view";
import { toolCallArgumentsText } from "./tool-call-arguments";
import { isUnenforcedSession } from "./unenforced";
import type { DeclaredToolSpelling } from "./wire";

export type {
  OpenAppaPresenter,
  OpenAppaSession,
} from "@/types/openappa-session";
export { APPA_PARENT_HEADER, APPA_SESSION_HEADER };
export const APPA_CHAT_SOURCES = [
  "chat",
  "chat:tool_call_repair",
  "chat:compaction",
] as const;
export type AppaChatSource = (typeof APPA_CHAT_SOURCES)[number];
/** The runtime's built-in sanitizer of a schema-attested subagent return. */
const ATTEST_SCHEMA_SANITIZER = "attest-schema";
type ExecutionOutcome = "success" | "failure" | "unknown";
type OutputSource = "tool" | "runtime";
type RuntimeReason = string;

const ResultDecisionFields = {
  approved_output: z.string().optional(),
  output_source: z.enum(["tool", "runtime"]).optional(),
  reason: z.string().optional(),
  /** Machine-readable, never shown: why the runtime answered as it did. */
  code: z.string().optional(),
};

/**
 * Where the runtime released the call a withheld result answers, when not in
 * the session the result arrived in. For the log only, never shown.
 */
const UnreleasedCallSchema = z.enum([
  "other_trajectory",
  "fork_origin",
  "unknown",
]);
type UnreleasedCall = z.infer<typeof UnreleasedCallSchema>;

/** Structured remedy offers from the native runtime. */
const NativeOfferSchema = z
  .object({ offer_id: z.string().min(1) })
  .passthrough();

/** Validation schema for decisions returned by the native runtime. */
const NativeValueSchema = z
  .string()
  .refine(
    (value) => Buffer.byteLength(value, "utf8") <= 8 * 1024 * 1024,
    "Native value exceeds 8 MiB",
  );

const NativeDecisionSchema = z
  .discriminatedUnion("decision", [
    z.object({
      decision: z.literal("ack"),
      fan_out: z.literal(true).optional(),
      spawn_call_id: z.string().min(1).optional(),
      fan_out_settled: z.boolean().optional(),
      no_return: z.boolean().optional(),
      ...ResultDecisionFields,
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("allow_call"),
      ...NoRefusalOutcomeFields,
      spawn_binding: z.string().min(1).optional(),
      // The spawn was released under the deferred return its call declared.
      defers_return: z.literal(true).optional(),
      no_return: z.boolean().optional(),
    }),
    // A subagent's answer the runtime kept for its parent's decision; no body.
    z.object({
      decision: z.literal("defer_return"),
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("pass_control"),
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("held"),
      running: z.array(z.string()),
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("deny_call"),
      feedback: z.string(),
      ...RefusalOutcomeFields,
      offers: z.array(NativeOfferSchema).optional(),
      review: z
        .array(
          z.object({
            offer_id: z.string(),
            text: z.string(),
          }),
        )
        .optional(),
      ...ResultDecisionFields,
    }),
    z.object({
      decision: z.literal("block"),
      feedback: z.string().optional(),
      ...RefusalOutcomeFields,
      // Set by the binding on a child return held only because the child
      // has a call open: retryable, not a ruling.
      busy: z.literal(true).optional(),
      unreleased: UnreleasedCallSchema.optional(),
      ...ResultDecisionFields,
    }),
    z.object({
      decision: z.literal("replace_output"),
      ...RefusalOutcomeFields,
      ...ResultDecisionFields,
      // The bytes that stand in for the output; never the output itself.
      approved_output: z.string(),
    }),
    z.object({
      decision: z.literal("deliver_value"),
      value: NativeValueSchema,
      ...ResultDecisionFields,
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("child_return"),
      value: NativeValueSchema,
      ...ResultDecisionFields,
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("context"),
      text: z.string().optional(),
      fan_out: z.literal(true).optional(),
      spawn_call_id: z.string().min(1).optional(),
      ...NoRefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("refuse"),
      detail: z.string(),
      ...RefusalOutcomeFields,
    }),
    z.object({
      decision: z.literal("mcp_result"),
      ...RefusalOutcomeFields,
      result: CallToolResultSchema.optional(),
      // Set on a peer message that was read: the result is its sender's text.
      peer_read: z.literal(true).optional(),
      offer: z
        .object({ status: z.enum(["known", "unknown"]) })
        .strict()
        .optional(),
      ...ResultDecisionFields,
    }),
  ])
  .superRefine((decision, context) => {
    const stated = statedOutcomeOf(decision);
    if ("problem" in stated)
      context.addIssue({
        code: "custom",
        message: `Native ${decision.decision} with ${stated.problem}`,
      });
    if (!isOutputDecision(decision)) return;
    const hasOutput =
      decision.approved_output !== undefined ||
      ("value" in decision && decision.value !== undefined) ||
      decision.decision === "block";
    const outputSource = decision.output_source;
    if (!hasOutput && outputSource !== undefined) {
      context.addIssue({
        code: "custom",
        message: "Native output source requires approved output",
      });
    }
    const reason = decision.reason;
    if (
      reason !== undefined &&
      (!hasOutput || (outputSource !== undefined && outputSource !== "runtime"))
    ) {
      context.addIssue({
        code: "custom",
        message: "Native runtime reason requires runtime output source",
      });
    }
  });

type NativeDecision = z.infer<typeof NativeDecisionSchema>;
type NativeOutputDecision = Extract<
  NativeDecision,
  {
    decision:
      | "ack"
      | "deny_call"
      | "replace_output"
      | "deliver_value"
      | "child_return"
      | "mcp_result"
      | "block";
  }
>;
type ProcessedToolResult = {
  content: string;
  outputSource: OutputSource;
  reason?: RuntimeReason;
  code?: string;
  /** Set with `UNRELEASED_CALL_CODE`. */
  unreleased?: UnreleasedCall;
  /** Current denial metadata; omitted offers are unknown, not an empty list. */
  offers?: string[];
  review?: Array<{ offer_id: string; text: string }>;
} & (
  | {
      /** The call never ran; its ruling is history. */
      denied: true;
      refused?: never;
      /** Why the call was refused, as the runtime stated it. */
      outcome?: RefusalOutcome;
    }
  | {
      denied?: never;
      /** A result admission refused actual output, not a prior call's ruling. */
      refused?: true;
      outcome?: never;
    }
);
/**
 * A stop the runtime did not take: a call it would close, named in `running`,
 * is not among the stopping request's answered calls. Nothing was recorded.
 */
type HeldStop = { decision: "held"; running: string[] };

/** The child's answer crossed nothing; the session that spawned it decides. */
type DeferredStop = { decision: "deferred" };

type ChildEndOutcome =
  | { decision: "release"; crossed: true }
  | {
      decision: "replace";
      content: string;
      crossed: boolean;
      /** Held only because the child has a tool call open. */
      busy?: true;
    };

let native: Promise<typeof import("@archestra/openappa-rs")> | undefined;
const capturedActivation = new AsyncLocalStorage<GuardrailsV2Activation>();

/** Keep one request's activation decision through later runtime calls. */
export function withCapturedGuardrailsActivation<T>(
  activation: GuardrailsV2Activation,
  run: () => Promise<T>,
): Promise<T> {
  return capturedActivation.run(activation, run);
}

/** The rest of this request phase keeps the activation captured at its start. */
export function enterCapturedGuardrailsActivation(
  activation: GuardrailsV2Activation,
): void {
  capturedActivation.enterWith(activation);
}
export function openappaYellEnabled(): boolean {
  return enterpriseTier.isOpenappaActive() && config.openappa.yellEnabled;
}

export function openappaEnabled(): boolean {
  return enterpriseTier.isOpenappaActive();
}

/** Read the persisted label of a started session without dispatching a hook. */
export async function getOpenappaStatus(params: {
  organizationId: string;
  sessionId: string;
  presenter: OpenAppaPresenter;
}) {
  if (!openappaEnabled()) return null;
  try {
    const module = await binding();
    // Read on the organization's policy line, as a dispatch would decide.
    const status = await retryWhilePolicyMoved({
      run: async (attempt) => {
        const policy = await effectivePolicy(params.organizationId, {
          source: "status",
          attempt,
        });
        return withNativeStorageRetry(() =>
          withOpenappaContentEncryption(
            params.organizationId,
            params.sessionId,
            (encryption) =>
              module.getOpenappaStatus(
                params.organizationId,
                params.sessionId,
                params.presenter,
                policy,
                encryption,
              ),
          ),
        );
      },
    });
    return status ?? null;
  } catch (error) {
    throw openappaFailure(error);
  }
}

/**
 * Read the immutable deployment line variant (`"enforce"`, `"observe"`, or
 * `"enforce-approved"`) that a started session opened on, without mutating its
 * trajectory or publishing any deployment.
 */
export async function getOpenappaSessionLineVariant(params: {
  organizationId: string;
  sessionId: string;
}): Promise<"enforce" | "observe" | "enforce-approved" | null> {
  if (!openappaEnabled()) return null;
  try {
    const module = await binding();
    if (typeof module.getOpenappaSessionLineVariant !== "function") return null;
    const variant = await withNativeStorageRetry(() =>
      withOpenappaContentEncryption(
        params.organizationId,
        params.sessionId,
        (encryption) =>
          module.getOpenappaSessionLineVariant(
            params.organizationId,
            params.sessionId,
            encryption,
          ),
      ),
    );
    return variant ?? null;
  } catch (error) {
    throw openappaFailure(error);
  }
}

/**
 * Carry the legacy `openappa_battery_installs` rows into the policy text every
 * composition now reads from, and seed the credential binding table from the
 * text's `[credentials]` lines. Runs before the runtime opens and before the
 * periodic recompile is registered, because a recompose rewrites the rows from
 * the text and deletes every row the text does not declare.
 *
 * Idempotent on every boot, and a per-organization failure never stops the
 * others. A failure of the whole step does not stop the server either: the
 * installs of an organization the step did not reach are still readable in the
 * log it wrote, and the operator can run `pnpm db:openappa-declare-installs`.
 */
export async function declareOpenappaInstalls(): Promise<void> {
  if (!openappaEnabled()) return;
  try {
    const summary = await declareExistingInstalls();
    logger.info(summary, "OpenAPPA declared the legacy battery installs");
  } catch (error) {
    logger.error(
      { err: error },
      "OpenAPPA could not declare the legacy battery installs; the periodic recompile will delete every install row the policy text does not declare",
    );
  }
  try {
    await seedCredentialBindings();
  } catch (error) {
    logger.error(
      { err: error },
      "OpenAPPA could not seed the credential bindings from the policy text; the text still binds its own variables",
    );
  }
}

/**
 * Recompose every organization once the declarations are carried over, so a
 * composition an earlier build stored takes in what this build composes, such
 * as the member roster. Never rejects: a server starts whatever it finds.
 */
export async function recompileAllOnStart(): Promise<void> {
  if (!openappaEnabled()) return;
  try {
    await openappaBatteriesService.recompileAll();
  } catch (error) {
    logger.error({ err: error }, "OpenAPPA could not recompose the policies");
  }
}

/**
 * Open the native runtime at boot, so a database URL, TLS or packaging failure
 * is logged with its cause before the first governed request. Never rejects.
 */
export async function startOpenappaRuntime(): Promise<void> {
  if (!openappaEnabled()) return;
  await binding().catch(openappaFailure);
}

type OpenappaReadiness =
  | { state: "disabled" | "ready" | "starting" }
  | { state: "unavailable"; code: RuntimeFailureCode | "unknown" };

/**
 * Whether the runtime can decide governed requests. Opens it when it is not
 * open yet, because a pod that is not ready receives no request that would.
 * Waits at most `waitMs`; a slower opening reports `starting`.
 */
export async function openappaReadiness(
  waitMs = READINESS_WAIT_MS,
): Promise<OpenappaReadiness> {
  if (!openappaEnabled()) return { state: "disabled" };
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<"starting">((resolve) => {
    timer = setTimeout(() => resolve("starting"), waitMs);
  });
  try {
    const state = await Promise.race([
      binding().then(() => "ready" as const),
      elapsed,
    ]);
    return { state };
  } catch (error) {
    return {
      state: "unavailable",
      code: runtimeFailureCode(error) ?? "unknown",
    };
  } finally {
    clearTimeout(timer);
  }
}

const READINESS_WAIT_MS = 3000;

export async function executeYell(params: {
  session: OpenAppaSession;
  agentId?: string;
  toolCallId: string;
  args: YellArguments;
  /**
   * The session `args.session_id` names, as `openappa_sessions` holds it,
   * after the host checked the caller may read it.
   */
  subject?: string;
  /** The authenticated host saw this call without a proxy reporting receipt. */
  needsAdmission?: boolean;
}): Promise<CallToolResult> {
  if (!openappaYellEnabled()) {
    return {
      isError: true,
      content: [{ type: "text", text: "OpenAPPA reporting is disabled" }],
    };
  }
  const encryptedChat = openappaEncryptedChat(
    params.session.organization_id,
    params.session.session_id,
  );
  const record = await OpenAppaYellModel.record({
    agentId: params.agentId,
    organizationId: params.session.organization_id,
    callerId: params.session.caller_id ?? "unknown",
    sessionId: params.session.session_id,
    toolCallId: params.toolCallId,
    message: encryptedChat
      ? JSON.stringify(
          encryptEncryptedChatValue(params.args.message, {
            ...encryptedChat.audit,
            context: "openappa_yells.message",
          }),
        )
      : params.args.message,
    withTrajectory: params.args.with_trajectory,
  });
  try {
    // Opening a native session just to report would enroll a session that
    // started outside enforcement. Keep its feedback locally without doing so.
    // No archive is sent, so there is no delivery attempt to record.
    if (await startedUnenforced(params.session)) {
      return {
        content: [
          {
            type: "text",
            text: "Report recorded for review in Guardrails → Yells. No diagnostic archive was captured because Guardrails was not enforcing this session.",
          },
        ],
      };
    }
    if (params.needsAdmission) {
      // The native reporter requires a released yell, even when the host can
      // authenticate its session. Admit this report under its own operation id.
      const [decision] = await evaluateToolCalls(
        params.session,
        [
          {
            id: params.toolCallId,
            name: archestraMcpBranding.getToolName("yell"),
            arguments: params.args,
          },
        ],
        { canonicalize: (name) => name },
      );
      if (decision.kind !== "allow") {
        await OpenAppaYellModel.recordDelivery({
          id: record.id,
          organizationId: record.organizationId,
          failed: true,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                decision.kind === "deny"
                  ? decision.feedback
                  : "OpenAPPA did not release the reporting call",
            },
          ],
        };
      }
    }
    const result = await captureYellReport({
      id: record.id,
      organizationId: record.organizationId,
      encryptedChat: encryptedChat?.audit,
      send: async (receiver) =>
        runtimeToolResult(
          await dispatch(params.session, {
            event: "yell",
            operation_id: `yell:${params.toolCallId}`,
            arguments: params.args,
            yell_receiver: receiver,
            ...(params.subject ? { yell_subject: params.subject } : {}),
          }),
        ),
    });
    if (config.openappa.yellForwardingEnabled && !encryptedChat) {
      await OpenAppaYellModel.recordDelivery({
        id: record.id,
        organizationId: record.organizationId,
        failed: Boolean(result.isError),
      });
    }
    if (!result.isError) {
      return {
        ...result,
        content: [
          {
            type: "text",
            text: "Report recorded for review in Guardrails → Yells.",
          },
        ],
      };
    }
    return result;
  } catch (error) {
    await OpenAppaYellModel.recordDelivery({
      id: record.id,
      organizationId: record.organizationId,
      failed: true,
    });
    throw error;
  }
}

/** The A2A executor identifies nested runs with a chain of agent UUIDs. */
export function isAppaDelegatedRun(
  agentId: string,
  delegationChain: string | undefined,
): boolean {
  const chain = delegationChain?.split(":") ?? [];
  return (
    chain.length > 1 &&
    chain.at(-1) === agentId &&
    chain.every((id) => z.uuid().safeParse(id).success)
  );
}

export function isAppaChatSource(
  source: string | undefined,
): source is AppaChatSource {
  return (APPA_CHAT_SOURCES as readonly string[]).includes(source ?? "");
}

async function binding() {
  if (!openappaEnabled()) {
    throw new Error("OpenAPPA is disabled");
  }
  if (capturedActivation.getStore() === "inactive") {
    throw new Error("OpenAPPA is disabled");
  }
  // A composed document names the helper bridge bearer as a `token_env` the
  // addon resolves from this process's environment when it compiles the
  // document for a dispatch. Publish it on every crossing, not once at import
  // time, so no dispatch depends on module order.
  openappaDeclarations.publishBridgeToken();
  native ??= (async () => {
    const module = await import("@archestra/openappa-rs");
    const url = new URL(
      await resolveNativeDatabaseConnectionString(
        getDatabaseConnectionString(),
        {
          iamAuthEnabled: config.database.iamAuthEnabled,
          entraAuthEnabled: config.database.entraAuthEnabled,
          awsRegion: config.database.awsRegion || undefined,
        },
      ),
    );
    // pg ignores Prisma's legacy schema parameter; rust-postgres rejects it.
    url.searchParams.delete("schema");
    await module.initializeOpenappa(
      url.toString(),
      config.openappa.postgresMaxConnections,
      openappaYellEnabled()
        ? {
            endpoint: "https://appa-yell-wkjbuewj5a-ew.a.run.app",
            hostname: new URL(config.frontendBaseUrl).hostname,
          }
        : undefined,
      config.openappa.cacheMaxBytes,
    );
    setOpenappaEngineMetricsCollector(module.collectOpenappaMetrics);
    return module;
  })().catch((error) => {
    native = undefined;
    throw error;
  });
  return native;
}

async function dispatch(
  session: OpenAppaSession,
  event: Record<string, unknown>,
  /** A policy the caller already read, shared across a batch of dispatches. */
  policy?: DispatchPolicy,
) {
  return dispatchWithPrincipal({
    session,
    event,
    policy,
    principal: await sessionPrincipal(session),
  });
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
async function dispatchWithPrincipal(params: {
  session: OpenAppaSession;
  event: Record<string, unknown>;
  policy?: DispatchPolicy;
  principal: { principal?: string };
}) {
  const { session, event, policy, principal } = params;
  const missingFactContext = {
    organizationId: session.organization_id,
    sessionId: session.session_id,
    hook: event.event,
    toolCallId: event.tool_call_id ?? event.operation_id,
  };
  const decision = await traceOpenappaDispatch(
    getActiveSessionId() ?? clientSessionId(session.session_id),
    event.event,
    () =>
      observeOpenappaDispatch(event.event, () =>
        withRuntime(
          session.organization_id,
          (module, policy) =>
            withOpenappaContentEncryption(
              session.organization_id,
              session.session_id,
              (encryption) =>
                notingMissingFact(
                  module.dispatchHook(
                    JSON.stringify({
                      ...session,
                      presenter: session.presenter ?? "unknown",
                      ...event,
                      ...principal,
                      // Last, so nothing spread above can override the host's reading.
                      withhold_consult_content: withholdConsultContent(),
                    }),
                    policy,
                    encryption,
                  ),
                  missingFactContext,
                ),
            ),
          policy,
        ),
      ),
  );
  logMissingFact(
    "missing_fact" in decision ? decision.missing_fact : undefined,
    missingFactContext,
  );
  return decision;
}

/**
 * Resolve membership once for a tool-call batch, including its cancellation
 * events. The promise belongs only to this batch: the next batch must observe
 * membership revocation and principal changes.
 */
function sessionDispatch(session: OpenAppaSession, policy: SharedPolicy) {
  let principal: ReturnType<typeof sessionPrincipal> | undefined;
  const context = async () => {
    principal ??= sessionPrincipal(session);
    const [batchPolicy, batchPrincipal] = await Promise.all([
      policy(),
      principal,
    ]);
    return { session, policy: batchPolicy, principal: batchPrincipal };
  };
  const one = async (event: Record<string, unknown>) =>
    dispatchWithPrincipal({ ...(await context()), event });
  const batch = async (
    events: Record<string, unknown>[],
    onAdmission: (position: number) => void,
  ) => {
    const ctx = await context();
    const input = JSON.stringify({
      session: {
        ...session,
        presenter: session.presenter ?? "unknown",
        ...ctx.principal,
        withhold_consult_content: withholdConsultContent(),
      },
      calls: events,
    });
    return withRuntimeResult(
      session.organization_id,
      (module, policy) =>
        withOpenappaContentEncryption(
          session.organization_id,
          session.session_id,
          (encryption) => module.dispatchToolCalls(input, policy, encryption),
        ),
      ctx.policy,
      (raw, policy) => {
        const replies = z
          .array(
            z.union([
              NativeDecisionSchema,
              z.object({
                error: z.object({ code: z.string(), message: z.string() }),
                admitted: z.boolean().optional(),
                missing_fact: MissingFactSchema.optional(),
              }),
            ]),
          )
          .length(events.length)
          .parse(raw);
        for (const [index, reply] of replies.entries()) {
          if (
            "error" in reply
              ? reply.admitted
              : reply.decision === "allow_call" ||
                reply.decision === "pass_control"
          )
            onAdmission(index);
          logMissingFact(
            "missing_fact" in reply ? reply.missing_fact : undefined,
            {
              organizationId: session.organization_id,
              sessionId: session.session_id,
              hook: "tool_call",
              toolCallId: events[index].operation_id,
            },
          );
        }
        return replies.map((reply) =>
          "error" in reply ? reply : withPlainToolNames(reply, policy),
        );
      },
    );
  };
  return Object.assign(one, { batch });
}
// SPDX-SnippetEnd

/**
 * Whether the deployment's Log Content mode keeps content out of the consult
 * rows a dispatch writes. Passed on each dispatch, so the native runtime never
 * reads host configuration itself.
 */
function withholdConsultContent(): boolean {
  return resolveLogContentMode() === "metadata_only";
}

/**
 * The email of the user a session acts for, which the runtime reads as the
 * session's own audience. Sent on every event, since any of them may open the
 * session; an app or virtual-key caller, or a user outside the organization,
 * acts for no user.
 */
async function sessionPrincipal(
  session: OpenAppaSession,
): Promise<{ principal?: string }> {
  const userId = callerUserId(session.caller_id);
  if (!userId) return {};
  const member = await MemberModel.findByIdOrEmail(
    userId,
    session.organization_id,
  );
  return member ? { principal: member.email } : {};
}

const USER_CALLER_PREFIX = "user:";

/** The user a caller id names; app and virtual-key callers name none. */
export function callerUserId(
  callerId: string | null | undefined,
): string | undefined {
  return callerId?.startsWith(USER_CALLER_PREFIX)
    ? callerId.slice(USER_CALLER_PREFIX.length)
    : undefined;
}

/** Executes a callback with the loaded native runtime and organization policy. */
async function withRuntime(
  organizationId: string,
  call: (
    module: Awaited<ReturnType<typeof binding>>,
    policy: DispatchPolicy,
  ) => Promise<string>,
  batchPolicy?: DispatchPolicy,
) {
  return withRuntimeResult(organizationId, call, batchPolicy, (raw, policy) =>
    withPlainToolNames(NativeDecisionSchema.parse(raw), policy),
  );
}

async function withRuntimeResult<T>(
  organizationId: string,
  call: (
    module: Awaited<ReturnType<typeof binding>>,
    policy: DispatchPolicy,
  ) => Promise<string>,
  batchPolicy: DispatchPolicy | undefined,
  /** Reads the runtime's reply, with the policy it was decided under. */
  parse: (raw: unknown, policy: DispatchPolicy) => T,
) {
  let policy =
    batchPolicy ??
    (await effectivePolicy(organizationId, { source: "dispatch" }));
  try {
    const module = await binding();
    return await retryWhilePolicyMoved({
      run: async (attempt) => {
        if (attempt > 0)
          policy = await effectivePolicy(organizationId, {
            source: "dispatch",
            attempt,
          });
        return parse(JSON.parse(await call(module, policy)), policy);
      },
    });
  } catch (error) {
    throw await dispatchFailure({ organizationId, error });
  }
}

/**
 * A decision whose own words name each tool the way it is called, not by the
 * identity its server is ruled under: see `plainToolNames`. What a tool, a
 * subagent or another agent's message says is left as it is, and so is the
 * call a review shows. A block's feedback is rewritten whole: a hint the
 * policy's author wrote for it reads plainly too, if it happens to hold a
 * name the composed policy names.
 */
function withPlainToolNames(
  decision: NativeDecision,
  policy: DispatchPolicy,
): NativeDecision {
  const plain = (text: string) =>
    text.includes(".")
      ? plainToolNames({ text, names: composedNamesOf(policy) })
      : text;
  switch (decision.decision) {
    case "deny_call":
      return {
        ...decision,
        feedback: plain(decision.feedback),
        ...(decision.approved_output === undefined
          ? {}
          : { approved_output: plain(decision.approved_output) }),
        ...(decision.review
          ? {
              review: decision.review.map((entry) => ({
                ...entry,
                text: entry.text.includes(".")
                  ? plainReviewText({
                      text: entry.text,
                      names: composedNamesOf(policy),
                    })
                  : entry.text,
              })),
            }
          : {}),
      };
    case "refuse":
      return { ...decision, detail: plain(decision.detail) };
    case "block":
      return {
        ...decision,
        ...(decision.feedback === undefined
          ? {}
          : { feedback: plain(decision.feedback) }),
        ...(decision.output_source === "runtime" &&
        decision.approved_output !== undefined
          ? { approved_output: plain(decision.approved_output) }
          : {}),
      };
    case "replace_output":
      return decision.output_source === "runtime"
        ? { ...decision, approved_output: plain(decision.approved_output) }
        : decision;
    case "mcp_result":
      if (decision.output_source !== "runtime" || decision.peer_read)
        return decision;
      return {
        ...decision,
        ...(decision.approved_output === undefined
          ? {}
          : { approved_output: plain(decision.approved_output) }),
        ...(decision.result
          ? {
              result: {
                ...decision.result,
                content: decision.result.content.map((part) =>
                  part.type === "text"
                    ? { ...part, text: plain(part.text) }
                    : part,
                ),
              },
            }
          : {}),
      };
    default:
      return decision;
  }
}

async function dispatchFailure(params: {
  organizationId: string;
  error: unknown;
}): Promise<ApiError> {
  // Only a refusal of the policy is explained by the policy; a storage, lease
  // or uncoded failure is reported as itself.
  switch (runtimeFailureCode(params.error)) {
    case "policy_refused":
      return openappaFailure(
        (await rootOnlyRefusal(params.organizationId)) ?? params.error,
      );
    default:
      return openappaFailure(params.error);
  }
}

/**
 * When the runtime refuses the served document because it is the root text
 * alone (no composition ever opened), what was refused, said plainly: the
 * runtime's own words only name the `include` list it cannot open.
 */
async function rootOnlyRefusal(
  organizationId: string,
): Promise<OpenappaRootOnlyError | null> {
  try {
    const stored = await OpenAppaEffectivePolicyModel.find(organizationId);
    return stored && compositionView(stored).served.kind === "root_only"
      ? new OpenappaRootOnlyError(stored.lastError ?? "")
      : null;
  } catch (error) {
    logger.warn(
      { organizationId, err: error },
      "OpenAPPA could not read the stored composition after a refused dispatch",
    );
    return null;
  }
}

/**
 * The organization's effective policy with the credential values the runtime
 * reads for it, or the refusal every dispatch shares.
 *
 * The enforcement switch is not read here. Each entry point reads it once at its
 * request boundary, so a turn that began governed finishes under its policy even
 * when the switch turns off mid-request.
 */
/**
 * The policy a dispatch sends. A retry after a moved policy (`attempt` > 0)
 * reads the enforced marks again, so an obsolete set is not resent.
 */
async function effectivePolicy(
  organizationId: string,
  options: { source: PolicyReadSource; attempt?: number },
): Promise<DispatchPolicy> {
  return traceOpenappaPolicyRead({
    source: options.source,
    attempt: options.attempt ?? 0,
    read: async () => {
      try {
        const [policy, guardrails] = await Promise.all([
          openappaBatteriesService.getEffectivePolicy(organizationId),
          guardrailsDispatchSettings({
            freshMarks: (options.attempt ?? 0) > 0,
          }),
        ]);
        return {
          ...(await openappaDeclarations.dispatchPolicy({
            organizationId,
            content: policy.content,
          })),
          compositionHash: policy.contentHash,
          guardrails,
        };
      } catch (error) {
        throw openappaFailure(error);
      }
    },
  });
}

/**
 * The environment identities each composition binds, by its hash: read once
 * per composition, not once per call.
 */
const boundByComposition = new LRUCacheManager<ReadonlySet<string>>({
  maxSize: 64,
  defaultTtl: 60 * 60 * 1000,
});

/** The names each composition wrote, by its hash: see `composedNames`. */
const namesByComposition = new LRUCacheManager<ComposedNames>({
  maxSize: 64,
  defaultTtl: 60 * 60 * 1000,
});

/**
 * The names composition wrote into the policy the organization is served. A
 * policy that cannot be read holds none here: its reader says so where it
 * matters.
 */
async function servedNames(organizationId: string): Promise<ComposedNames> {
  try {
    const served =
      await openappaBatteriesService.getEffectivePolicy(organizationId);
    return composedNamesOf({
      content: served.content,
      compositionHash: served.contentHash,
    });
  } catch (error) {
    logger.warn(
      { err: error },
      "OpenAPPA could not read the policy to name a reviewed tool",
    );
    return { identities: new Set(), annotators: new Set() };
  }
}

function boundIdentitiesOf(
  policy: Pick<DispatchPolicy, "content" | "compositionHash">,
): ReadonlySet<string> {
  const key = policy.compositionHash;
  const cached = key ? boundByComposition.get(key) : undefined;
  if (cached) return cached;
  const bound = boundIdentities(policy.content);
  if (key) boundByComposition.set(key, bound);
  return bound;
}

function composedNamesOf(
  policy: Pick<DispatchPolicy, "content" | "compositionHash">,
): ComposedNames {
  const key = policy.compositionHash;
  const cached = key ? namesByComposition.get(key) : undefined;
  if (cached) return cached;
  const names = composedNames(policy.content);
  if (key) namesByComposition.set(key, names);
  return names;
}

/** One policy read shared by a batch of dispatches, taken by the first of them. */
type SharedPolicy = () => Promise<DispatchPolicy>;

export function sharedPolicy(organizationId: string): SharedPolicy {
  let read: Promise<DispatchPolicy> | undefined;
  return () => {
    read ??= effectivePolicy(organizationId, { source: "batch" });
    return read;
  };
}

export function chatOpenAppaSession(
  organizationId: string,
  userId: string,
  sessionId: string,
): OpenAppaSession {
  return {
    organization_id: organizationId,
    caller_id: `${USER_CALLER_PREFIX}${userId}`,
    session_id: sessionId,
    presenter: "attended",
  };
}

/** Validates that a session or parent ID is non-empty and within byte limits. */
export function isWellFormedAppaId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 512 &&
    !/\p{Cc}/u.test(value)
  );
}

/**
 * Resolves an OpenAPPA session from universal X-Appa-* headers.
 *
 * Headers:
 * - X-Appa-Session-ID: session trajectory ID
 * - X-Appa-Parent-ID: optional parent ID for child sessions
 */
export function sessionFromHeaders(params: {
  headers: Record<string, unknown>;
  organizationId: string;
  callerId?: string;
  /** Root to bind when no session header was provided. */
  fallbackSessionId?: string;
  /**
   * Prefix scoping this session to the authenticated principal to prevent
   * cross-user session collisions.
   */
  scope?: string;
}): OpenAppaSession | undefined {
  if (!openappaEnabled()) return undefined;
  const headerSessionId = params.headers[APPA_SESSION_HEADER.toLowerCase()];
  const headerParentId = params.headers[APPA_PARENT_HEADER.toLowerCase()];
  const valid = isWellFormedAppaId;
  if (
    (headerSessionId !== undefined && !valid(headerSessionId)) ||
    (headerParentId !== undefined && !valid(headerParentId))
  )
    throw new ApiError(
      400,
      "OpenAPPA requires valid X-Appa-Session-ID and optional X-Appa-Parent-ID headers",
    );
  const scoped = (id: string) => (params.scope ? `${params.scope}|${id}` : id);
  const sessionId = valid(headerSessionId)
    ? scoped(headerSessionId)
    : params.fallbackSessionId;
  if (sessionId === undefined) return undefined;
  return {
    organization_id: params.organizationId,
    ...(params.callerId ? { caller_id: params.callerId } : {}),
    session_id: sessionId,
    ...(valid(headerParentId) ? { parent_id: scoped(headerParentId) } : {}),
  };
}

export const UNDELIVERABLE_RETURN_CONTRACT =
  "This session requires an OpenAPPA return contract the proxy cannot deliver before inference";

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
async function startSession(params: {
  session: OpenAppaSession;
  policy?: DispatchPolicy;
  deliverReturnContract?: (text: string) => void;
  principal: { principal?: string };
  lineage?: {
    spawnCallId?: string;
    childNativeId?: string;
    fanOut?: boolean;
  };
}): Promise<{
  contract?: string;
  fanOut?: boolean;
  spawnCallId?: string;
}> {
  const event = {
    event: "session_start",
    ...(params.lineage?.spawnCallId
      ? { spawn_call_id: params.lineage.spawnCallId }
      : {}),
    ...(params.lineage?.childNativeId
      ? { child_native_id: params.lineage.childNativeId }
      : {}),
    ...(params.lineage?.fanOut ? { fan_out_child: true } : {}),
  };
  const decision = await dispatchWithPrincipal({
    session: params.session,
    event,
    policy: params.policy,
    principal: params.principal,
  });
  if (decision.decision === "context") {
    const text = decision.text;
    if (
      params.session.parent_id &&
      typeof text === "string" &&
      text.trim().length > 0
    ) {
      validateReturnContract(text);
      params.deliverReturnContract?.(text);
      return {
        contract: text,
        ...(decision.fan_out ? { fanOut: true } : {}),
        ...(decision.spawn_call_id
          ? { spawnCallId: decision.spawn_call_id }
          : {}),
      };
    }
    throw new ApiError(409, UNDELIVERABLE_RETURN_CONTRACT);
  }
  if (decision.decision !== "ack")
    throw new ApiError(409, decisionMessage(decision));
  return {
    ...(decision.fan_out ? { fanOut: true } : {}),
    ...(decision.spawn_call_id ? { spawnCallId: decision.spawn_call_id } : {}),
  };
}
// SPDX-SnippetEnd

/** Binds the prepared fork before a runtime receives any prompt or file. */
export async function startRuntimeChild(params: {
  session: OpenAppaSession;
  spawnCallId?: string;
  childNativeId?: string;
  fanOut?: boolean;
}): Promise<{
  contract?: string;
  fanOut?: boolean;
  spawnCallId?: string;
}> {
  if (!params.session.parent_id) {
    throw new ApiError(
      409,
      "OpenAPPA requires the bound parent of a protected runtime",
    );
  }
  const decision = await dispatch(params.session, {
    event: "session_start",
    ...(params.spawnCallId ? { spawn_call_id: params.spawnCallId } : {}),
    ...(params.childNativeId ? { child_native_id: params.childNativeId } : {}),
    ...(params.fanOut ? { fan_out_child: true } : {}),
  });
  if (decision.decision === "ack") {
    return {
      ...(decision.fan_out ? { fanOut: true } : {}),
      ...(decision.spawn_call_id
        ? { spawnCallId: decision.spawn_call_id }
        : {}),
    };
  }
  if (decision.decision === "context" && decision.text?.trim()) {
    validateReturnContract(decision.text);
    return {
      contract: decision.text,
      ...(decision.fan_out ? { fanOut: true } : {}),
      ...(decision.spawn_call_id
        ? { spawnCallId: decision.spawn_call_id }
        : {}),
    };
  }
  throw new ApiError(409, decisionMessage(decision));
}

/**
 * Verifies whether `toolCallId` is an allowed fan-out spawn on `session` and
 * settles its fan-out window in the runtime log.
 */
export async function settleFanOutCall(params: {
  session: OpenAppaSession;
  toolCallId: string;
  verifiedTaskId?: string;
}): Promise<{ settled: boolean; noReturn: boolean }> {
  const decision = await dispatch(params.session, {
    event: "settle_call",
    tool_call_id: params.toolCallId,
    ...(params.verifiedTaskId
      ? { verified_task_id: params.verifiedTaskId }
      : {}),
  });
  if (decision.decision !== "ack") {
    throw new ApiError(409, decisionMessage(decision));
  }
  return {
    settled: decision.fan_out_settled === true,
    noReturn: decision.no_return === true,
  };
}

/** Refreshes a registered child's inherited label before new bytes arrive. */
export async function addressRuntimeChild(
  params: {
    session: OpenAppaSession;
    childSessionId: string;
    operationId: string;
  },
  policy?: DispatchPolicy,
): Promise<void> {
  const decision = await dispatch(
    params.session,
    {
      event: "child_address",
      operation_id: params.operationId,
      spawned_id: params.childSessionId,
      output: "",
    },
    policy,
  );
  if (decision.decision !== "ack")
    throw new ApiError(409, decisionMessage(decision));
}

function extractApprovedOutput(
  decision: NativeDecision,
  fallbackOutput: string,
): string {
  if ("approved_output" in decision && decision.approved_output !== undefined) {
    return decision.approved_output;
  }
  if ("feedback" in decision && typeof decision.feedback === "string") {
    return decision.feedback;
  }
  if ("reason" in decision && typeof decision.reason === "string") {
    return decision.reason;
  }
  if ("detail" in decision && typeof decision.detail === "string") {
    return decision.detail;
  }
  if ("value" in decision && typeof decision.value === "string") {
    return decision.value;
  }
  if (
    decision.decision === "mcp_result" &&
    decision.result?.content &&
    Array.isArray(decision.result.content)
  ) {
    const textBlock = decision.result.content.find(
      (c) => c.type === "text" && typeof c.text === "string",
    );
    if (textBlock && "text" in textBlock) {
      return textBlock.text;
    }
  }
  return fallbackOutput;
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
async function approveToolResult(params: {
  session: OpenAppaSession;
  toolCallId: string;
  output: string;
  outcome: ExecutionOutcome;
  controlToolName?: string;
  settleFanOut?: boolean;
  policy?: DispatchPolicy;
  principal: { principal?: string };
}): Promise<ProcessedToolResult> {
  const decision = await dispatchWithPrincipal({
    session: params.session,
    event: {
      event: "tool_result",
      tool_call_id: params.toolCallId,
      output: params.output,
      outcome: params.outcome,
      ...(params.settleFanOut ? { settle_fan_out: true } : {}),
      ...(params.controlToolName
        ? { presentation: nativePresentation(params.controlToolName) }
        : {}),
    },
    policy: params.policy,
    principal: params.principal,
  });
  return processedResult(decision, params.output);
}

function processedResult(
  decision: NativeDecision,
  output: string,
): ProcessedToolResult {
  const content = extractApprovedOutput(decision, output);
  const outputSource =
    ("output_source" in decision ? decision.output_source : undefined) ??
    ("reason" in decision && decision.reason ? "runtime" : "tool");
  const reason =
    "reason" in decision && decision.reason ? decision.reason : undefined;
  const code = "code" in decision && decision.code ? decision.code : undefined;
  const outcome = refusalOutcomeOf(decision);
  if (decision.decision === "deny_call") {
    // ToolResult replays a denied/cancelled call's authoritative receipt.
    // There are no executed bytes to release.
    return {
      content,
      outputSource,
      ...(reason ? { reason } : {}),
      ...(code ? { code } : {}),
      denied: true,
      ...(outcome ? { outcome } : {}),
      offers: decision.offers?.map((offer) => offer.offer_id),
      review: decision.review,
    };
  }
  // Old native receipts for fabricated/unknown offers are errors about the
  // control call, not output the runtime withheld.
  const unknownControl =
    reason === "unknown_control_call" &&
    (decision.decision === "mcp_result" ||
      decision.decision === "replace_output");
  const unjudged = unjudgedAction(outcome);
  // An `mcp_result` is the runtime's own answer to a remedy call, which its gate
  // refused before it ran: that call may be made again, unlike a tool that ran.
  const guidance =
    decision.decision === "mcp_result"
      ? refusalGuidance
      : withheldOutputGuidance;
  return {
    content: unjudged ? content + guidance(unjudged) : content,
    outputSource,
    ...((!unknownControl || outcome?.kind === "hard_block") &&
    (decision.decision === "block" ||
      decision.decision === "refuse" ||
      decision.decision === "replace_output" ||
      (decision.decision === "mcp_result" && decision.result?.isError === true))
      ? { refused: true as const }
      : {}),
    ...(reason ? { reason } : {}),
    ...(code ? { code } : {}),
    ...(decision.decision === "block" && decision.unreleased
      ? { unreleased: decision.unreleased }
      : {}),
  };
}
// SPDX-SnippetEnd

/**
 * The body handed to the runtime for a result: a string as it is, anything
 * else as JSON. The runtime records this body, so the payload of each binary
 * part the client sent is a marker here, never its bytes.
 */
function resultOutput(result: CommonToolResult): string {
  if (typeof result.content === "string") return result.content;
  return JSON.stringify(
    result.structured ? policyView(result.content) : result.content,
  );
}

const INTEGRITY: RefusalOutcome = { kind: "integrity" };

/** The runtime's code for a result that matches no released call. */
/** The runtime holds no released call that a reported result could answer. */
export const UNRELEASED_CALL_CODE = "unreleased_call";

/**
 * The answer to this session's own remedy call. The gateway's dispatch of the
 * remedy is the one writer of its records, and may still run or finish after
 * this result arrives, so the result's body is never read: the remedy's
 * operation receipt is, and nothing is claimed. A placeholder, a client's
 * decline and a background run's early result all read the same record.
 */
async function controlResult(params: {
  session: OpenAppaSession;
  result: CommonToolResult;
  pendingReviewResult?: (
    result: CommonToolResult,
  ) => Promise<string | undefined>;
}): Promise<ProcessedToolResult> {
  const recorded = await readRemedyOutcome(
    params.session,
    policyCallId(params.result.id),
  );
  switch (recorded.state) {
    case "complete":
      return processedResult(recorded.decision, "");
    case "pending":
      return REMEDY_OUTCOME_PENDING;
    case "absent": {
      // The gateway staged a review instead of running the remedy.
      const review = await params.pendingReviewResult?.(params.result);
      return review
        ? { content: review, outputSource: "runtime" }
        : REMEDY_OUTCOME_UNCONFIRMED;
    }
  }
}

const REMEDY_OUTCOME_PENDING: ProcessedToolResult = {
  content:
    "[appa] This remedy's outcome is pending; its result arrives separately.",
  outputSource: "runtime",
  code: "remedy_outcome_pending",
};

/**
 * No dispatch of this remedy is on record: it may not have reached the
 * gateway yet, or the client never sent it. Neither is a reason to run it
 * again under another id.
 */
const REMEDY_OUTCOME_UNCONFIRMED: ProcessedToolResult = {
  content: "[appa] There is no confirmed outcome for this remedy.",
  outputSource: "runtime",
  code: "remedy_outcome_unconfirmed",
};

const RecordedRemedySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("absent") }),
  z.object({ state: z.literal("pending") }),
  z.object({
    state: z.literal("complete"),
    decision: z
      .string()
      .transform((raw) => NativeDecisionSchema.parse(JSON.parse(raw))),
  }),
]);

async function readRemedyOutcome(
  session: OpenAppaSession,
  toolCallId: string,
): Promise<z.infer<typeof RecordedRemedySchema>> {
  try {
    const module = await binding();
    return RecordedRemedySchema.parse(
      await withNativeStorageRetry(() =>
        withOpenappaContentEncryption(
          session.organization_id,
          session.session_id,
          (encryption) =>
            module.readRemedyOutcome(
              session.organization_id,
              session.session_id,
              toolCallId,
              encryption,
            ),
        ),
      ),
    );
  } catch (error) {
    throw openappaFailure(error);
  }
}

function statedOutcomeOf(
  decision: NativeDecision,
): ReturnType<typeof statedRefusalOutcome> {
  switch (decision.decision) {
    case "deny_call":
      return statedRefusalOutcome(
        decision,
        Boolean(decision.offers?.length || decision.review?.length),
      );
    case "block":
    case "replace_output":
    case "refuse":
    case "mcp_result":
      return statedRefusalOutcome(decision, false);
    default:
      return { outcome: undefined };
  }
}

/** The outcome a parsed decision states; the schema refuses a malformed one. */
function refusalOutcomeOf(
  decision: NativeDecision,
): RefusalOutcome | undefined {
  const stated = statedOutcomeOf(decision);
  return "outcome" in stated ? stated.outcome : undefined;
}

/**
 * Logs a missing fact the runtime decided in this dispatch: the binding names
 * one only when it drove the runtime to it, never when a receipt replays it.
 * The ruling names no source by design, so this line is where an operator
 * learns which external gave no answer and how. An empty `unobtained` means no
 * consult of this dispatch failed, such as a source no external is registered
 * for.
 */
type MissingFactContext = {
  organizationId: string;
  sessionId: string;
  hook: unknown;
  toolCallId?: unknown;
};

function logMissingFact(
  missingFact: z.infer<typeof MissingFactSchema> | undefined,
  context: MissingFactContext,
): void {
  if (!missingFact) return;
  logger.warn(
    { ...context, ...missingFact },
    "OpenAPPA refused unjudged: a fact its check needs was not obtained",
  );
}

/** What a native dispatch reports, the fresh missing fact logged whether it answers or fails. */
async function notingMissingFact(
  dispatch: Promise<string>,
  context: MissingFactContext,
): Promise<string> {
  try {
    return await dispatch;
  } catch (error) {
    // A retry answers from the decision already stored and names nothing.
    logMissingFact(
      FailedDispatchSchema.safeParse(error).data?.details.missing_fact,
      context,
    );
    throw error;
  }
}

/** The loader's `details` on a binding failure that decided before failing. */
const FailedDispatchSchema = z.object({
  details: z.object({ missing_fact: MissingFactSchema }),
});

function isOutputDecision(
  decision: NativeDecision,
): decision is NativeOutputDecision {
  return (
    decision.decision === "ack" ||
    decision.decision === "deny_call" ||
    decision.decision === "replace_output" ||
    decision.decision === "deliver_value" ||
    decision.decision === "child_return" ||
    decision.decision === "mcp_result" ||
    decision.decision === "block"
  );
}

/**
 * Submits tool results to the OpenAPPA runtime for evaluation and updates.
 */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function processProxyResults(params: {
  session: OpenAppaSession;
  results: CommonToolResult[];
  canonicalize: ToolNameCanonicalizer;
  /** The proxy verifies that this exact result belongs to an issued question. */
  isUserQuestion?: (result: CommonToolResult) => boolean;
  controlToolName?: string;
  /**
   * Whether a result answers this session's own remedy call. Its answer is
   * the outcome the gateway recorded for that remedy, never the result's body.
   */
  isControlResult?: (result: CommonToolResult) => boolean;
  /**
   * Whether the proxy verified this result as a child return against the
   * crossing the runtime retained, and replaced its content with that return.
   */
  isVerifiedChildReturn?: (result: CommonToolResult) => boolean;
  /**
   * Canonical status for this session's server-staged, still-pending review,
   * read for a remedy result the gateway recorded no outcome for.
   */
  pendingReviewResult?: (
    result: CommonToolResult,
  ) => Promise<string | undefined>;
  trustedChat?: boolean;
  /** The proxy must inject this host-authored contract before its provider call. */
  deliverReturnContract?: (text: string) => void;
  /** How a client-side spawn launch ended. */
  classifySpawnResult?: (
    result: CommonToolResult,
  ) => "pending" | "detached" | "failed" | undefined;
  /** True when a synchronous fan-out spawn settles its fan-out window on result. */
  settleFanOut?: (result: CommonToolResult) => boolean;
  /** Signed lineage retained with a child session for fork binding at session start. */
  lineage?: {
    spawnCallId?: string;
    childNativeId?: string;
    fanOut?: boolean;
  };
}) {
  // One policy and membership snapshot serve this ordered result batch.
  // Nothing persists across batches: the next one sees membership revocation.
  const [policy, principal] = await Promise.all([
    effectivePolicy(params.session.organization_id, { source: "tool_results" }),
    sessionPrincipal(params.session),
  ]);
  const started = await startSession({
    session: params.session,
    policy,
    deliverReturnContract: params.deliverReturnContract,
    principal,
    lineage: params.lineage,
  });
  const returnContract = started.contract;
  const updates: Record<string, ProcessedToolResult> = {};
  for (const result of params.results) {
    const reportingName = archestraMcpBranding.getToolShortName(
      params.canonicalize(result.name, result.namespace),
    );
    const reportingResult = ["yell", "run_tool"].some(
      (name) => name === reportingName,
    )
      ? await readYellResult(params.session, result.id)
      : undefined;
    if (reportingResult !== undefined) {
      updates[result.id] = {
        content: reportingResult,
        outputSource: "runtime",
      };
      continue;
    }
    if (params.trustedChat && isSeededAppRenderToolResult(result.content))
      continue;
    // The runtime released no question call, so it would withhold the answer.
    if (params.isUserQuestion?.(result) === true) continue;
    if (params.isControlResult?.(result) === true) {
      updates[result.id] = await controlResult({
        session: params.session,
        result,
        pendingReviewResult: params.pendingReviewResult,
      });
      continue;
    }
    const spawn = params.classifySpawnResult?.(result);
    if (spawn === "pending") continue;
    const error =
      extractMcpToolError(result) ?? extractMcpToolError(result.content);
    const outcome: ExecutionOutcome =
      error?.type === "cancelled" || spawn === "detached"
        ? "unknown"
        : spawn === "failed" || result.isError
          ? "failure"
          : "success";
    const approved = await approveToolResult({
      session: params.session,
      toolCallId: result.id,
      output: resultOutput(result),
      outcome,
      controlToolName: params.controlToolName,
      settleFanOut: params.settleFanOut?.(result) === true,
      policy,
      principal,
    });
    // A client can read a crossed child return with a call it made itself:
    // Copilot CLI reads a finished background agent with read_agent when it
    // announces the agent is idle. The runtime released no such call, but
    // the return was verified against the crossing the runtime retained, so
    // that verified text goes through.
    if (
      approved.code === UNRELEASED_CALL_CODE &&
      params.isVerifiedChildReturn?.(result) === true
    ) {
      updates[result.id] = {
        content: resultOutput(result),
        outputSource: "runtime",
      };
      continue;
    }
    updates[result.id] = approved;
  }
  return {
    toolResultUpdates: updates,
    ...(returnContract ? { returnContract } : {}),
    ...(started.fanOut ? { fanOut: true } : {}),
    ...(started.spawnCallId ? { spawnCallId: started.spawnCallId } : {}),
  };
}
// SPDX-SnippetEnd

/** Decision for a proposed tool call. */
type AppaCallDecision =
  | { kind: "allow" }
  | { kind: "control" }
  | {
      kind: "deny";
      feedback: string;
      offers?: string[];
      review?: Array<{ offer_id: string; text: string }>;
      /** Why the call was refused; absent on a receipt that states none. */
      outcome?: RefusalOutcome;
      /**
       * The runtime recorded this denial under the call's id, so it answers
       * that id's result with the ruling.
       */
      recorded?: true;
      /**
       * The runtime has no record of the call, which was refused before it
       * was judged. Its result is answered with this notice by the proxy,
       * not the runtime.
       */
      proxyNotice?: true;
    };

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function evaluateToolCalls(
  session: OpenAppaSession,
  calls: Array<{
    id: string;
    name: string;
    arguments: string | object;
    namespace?: string;
  }>,
  options: {
    canonicalize: ToolNameCanonicalizer;
    nativeDispatch?: ToolNameResolution["nativeDispatch"];
    /** The environment a tool call is attributed to, by its key. */
    environmentKeyOf?: ToolNameResolution["environmentKeyOf"];
    isUserQuestion?: (name: string, namespace?: string) => boolean;
    /** Compat only: recognize a `run_tool` wrapper behind any client label. */
    looseRunToolDispatch?: boolean;
    /** This session's control tool declaration, as the client spells it. */
    control?: DeclaredToolSpelling;
    controlAliases?: readonly DeclaredToolSpelling[];
    /** This session's notice tool declaration, as the client spells it. */
    notice?: DeclaredToolSpelling;
    noticeAliases?: readonly DeclaredToolSpelling[];
    /** True for a call that names a child trajectory (Task, spawn_agent, task). */
    isSpawn?: (name: string, namespace?: string, args?: unknown) => boolean;
    /** Runtime launches are resolved per call, including run_tool targets. */
    spawnCallIds?: ReadonlySet<string>;
    /** Fan-out spawns whose children bind concurrently under a shared return floor (`SpawnKind::FanOut`). */
    fanOutSpawnCallIds?: ReadonlySet<string>;
    /** Keyed fan-out spawns whose children carry the spawn call id in a signed fan-out marker. */
    keyedFanOutSpawnCallIds?: ReadonlySet<string>;
    /** Whether this client can carry child-return declarations. */
    supportsDelegation?: boolean;
    /** The calls already ran: the provider runs these tools itself. */
    executed?: true;
    /** Signed lineage retained with a child call for later turns. */
    lineage?: { spawnCallId?: string; childNativeId?: string };
    /**
     * The return a spawn declares for its child, carried with the call itself
     * so one delegation call starts its child. Absent for clients that declare
     * returns themselves.
     */
    declareSpawnReturn?: (call: {
      id: string;
      name: string;
      namespace?: string;
      arguments: string | object;
    }) => SpawnReturnDeclaration | undefined;
    /**
     * True when `call` carries an explicit inline return contract on this spawn
     * call itself, clearing any unspent ahead declaration before evaluation so
     * the explicit inline contract takes precedence over an older ahead one.
     */
    clearsAheadDeclaration?: (call: {
      id: string;
      name: string;
      namespace?: string;
      arguments: string | object;
    }) => boolean;
    /** How a spawn's child names it; unnamed when absent. */
    spawnNaming?: (call: {
      id: string;
      name: string;
      namespace?: string;
      arguments: string | object;
    }) => SpawnNaming;
  },
  policy: SharedPolicy = sharedPolicy(session.organization_id),
): Promise<AppaCallDecision[]> {
  const ids = new Set<string>();
  const malformedIds = new Set<string>();
  for (const call of calls) {
    if (!call.id || ids.has(call.id)) {
      throw new ApiError(400, "OpenAPPA requires distinct tool-call IDs");
    }
    ids.add(call.id);
    if (
      typeof call.arguments === "string" &&
      !isJson(toolCallArgumentsText(call.arguments))
    ) {
      malformedIds.add(call.id);
    }
  }
  const normalized = normalizeToolCallsForPolicy(calls, {
    canonicalize: options.canonicalize,
    nativeDispatch: options.nativeDispatch,
    looseRunToolDispatch: options.looseRunToolDispatch === true,
  });
  const admitted = new Set<string>();
  const dispatchCall = sessionDispatch(session, policy);
  const prepared = await Promise.all(
    calls.map(async (call, index) => {
      // Malformed arguments (often a truncated stream) are denied before any
      // bypass or dispatch, so nothing runs on them and the batch stands.
      if (malformedIds.has(call.id)) {
        return {
          kind: "deny" as const,
          feedback:
            "The tool call arguments are not valid JSON, possibly incomplete. Reissue the call with complete arguments.",
          outcome: INTEGRITY,
          proxyNotice: true as const,
        };
      }
      // Direct remedy control calls bypass evaluation and execute via gateway.
      // Only the declared control tool itself, in its own namespace: a
      // same-named tool elsewhere is someone else's and is evaluated.
      if (
        (
          options.controlAliases ?? (options.control ? [options.control] : [])
        ).some(
          (member) =>
            call.name === member.name && call.namespace === member.namespace,
        )
      ) {
        return { kind: "control" as const };
      }
      if (
        (
          options.noticeAliases ?? (options.notice ? [options.notice] : [])
        ).some(
          (member) =>
            call.name === member.name && call.namespace === member.namespace,
        )
      ) {
        return { kind: "allow" as const };
      }
      const target = await previewAppToolTarget(normalized[index]);
      if ("refusal" in target)
        return {
          kind: "deny" as const,
          feedback: target.refusal,
          outcome: INTEGRITY,
          proxyNotice: true as const,
        };
      const shortName = archestraMcpBranding.getToolShortName(
        target.toolCallName,
      );
      if (
        options.isUserQuestion?.(call.name, call.namespace) ??
        (call.namespace === undefined &&
          isPlatformUserQuestion(call.name, options.canonicalize))
      ) {
        return { kind: "allow" as const };
      }
      // A built-in lookalike without attestation has no name a policy can
      // declare, so it is refused like an undeclared tool: this call alone,
      // before the runtime, which would reject the name and fail the batch.
      if (target.toolCallName.startsWith(FOREIGN_TOOL_NAME_PREFIX))
        return {
          kind: "deny" as const,
          feedback:
            "[appa] Blocked: this tool's name matches a platform tool, but nothing in this request shows the platform serves it, so the policy cannot rule on it. The tool did not run. No remedy plan is available. Use only the tools this request declares, or stop and explain the refusal to the user.",
          outcome: INTEGRITY,
          proxyNotice: true as const,
        };
      const conflict = argumentSpellingConflict(
        target.toolCallName,
        JSON.parse(target.toolCallArgs),
      );
      // A refusal no remedy can lift: the notice says how to correct the call.
      if (conflict)
        return {
          kind: "deny" as const,
          feedback: conflict,
          outcome: INTEGRITY,
          proxyNotice: true as const,
        };
      // The target is already canonical, so it is read, not re-canonicalized.
      const canonicalTool = shortName === "yell" ? "yell" : target.toolCallName;
      const spawn =
        options.spawnCallIds?.has(call.id) === true ||
        options.isSpawn?.(call.name, call.namespace, call.arguments) === true;
      // An agent__<slug> spawn starts a subagent like the host's own Agent
      // tool, so it is ruled as one unless the policy rules it by name. The
      // model keeps its own spelling.
      const tool =
        spawn &&
        isAgentTool(shortName ?? canonicalTool) &&
        !declaresTool((await policy()).content, canonicalTool)
          ? SUBAGENT_TOOL
          : canonicalTool;
      // The server as its environment tells it apart, where the composed
      // policy binds it: the name the engine rules the call under. The model
      // keeps its own spelling, and arguments are read by the tool's name.
      const environmentKey = options.environmentKeyOf?.(
        call.name,
        call.namespace,
      );
      const identity =
        environmentKey === undefined
          ? tool
          : environmentTool({
              tool,
              environmentKey,
              bound: boundIdentitiesOf(await policy()),
            });
      const spelling =
        spawnRetrySpelling({
          call,
          tool: canonicalTool,
          spawn,
          canonicalize: options.canonicalize,
        }) ??
        (identity === canonicalTool
          ? undefined
          : target.isRunToolDispatchTarget
            ? canonicalTool
            : call.name);
      const declaration = spawn
        ? options.declareSpawnReturn?.(call)
        : undefined;
      const event = {
        event: "tool_call",
        operation_id: `call:${call.id}`,
        tool: identity,
        ...(spelling ? { spelling } : {}),
        ...(target.isRunToolDispatchTarget || target.isNativeDispatchTarget
          ? { dispatch: call.name }
          : {}),
        presentation: nativePresentation(
          options.control?.name,
          options.supportsDelegation,
        ),
        arguments: policyArguments(tool, JSON.parse(target.toolCallArgs)),
        spawn,
        ...(spawn && options.fanOutSpawnCallIds?.has(call.id)
          ? {
              fan_out_spawn: true,
              ...(options.keyedFanOutSpawnCallIds?.has(call.id)
                ? { fan_out_keyed: true }
                : {}),
            }
          : spawn && options.spawnNaming?.(call) === "named"
            ? { spawn_naming: "named" }
            : {}),
        ...(options.lineage?.spawnCallId
          ? { spawn_call_id: options.lineage.spawnCallId }
          : {}),
        ...(options.lineage?.childNativeId
          ? { child_native_id: options.lineage.childNativeId }
          : {}),
        ...(declaration
          ? {
              declares: spawnReturnDeclares(declaration),
              ...(options.clearsAheadDeclaration?.(call) === true
                ? { clears_ahead: true }
                : {}),
            }
          : {}),
      };
      return {
        kind: "proposal" as const,
        index,
        event,
        singleton:
          spawn ||
          shortName === "yell" ||
          shortName === TOOL_READ_PEER_MESSAGE_SHORT_NAME,
        async decide(
          run: () => Promise<NativeDecision>,
        ): Promise<AppaCallDecision> {
          let decision: Awaited<ReturnType<typeof dispatchCall>>;
          try {
            decision = await run();
          } catch (error) {
            // These unrecorded refusals apply only to this call. Failing the batch
            // would cancel admitted siblings, including spent approvals.
            const stage = options.executed ? "executed" : "proposed";
            const undeclared = undeclaredToolNotice(error, stage);
            const archestraAnnotators =
              undeclared === null
                ? await resolveArchestraAnnotators(policy)
                : undefined;
            const unanswered = unansweredAnnotationNotice(
              error,
              stage,
              archestraAnnotators,
            );
            const notice: { feedback: string; outcome: RefusalOutcome } | null =
              undeclared !== null
                ? { feedback: undeclared, outcome: INTEGRITY }
                : unanswered !== null
                  ? {
                      feedback: unanswered.notice,
                      outcome: {
                        kind: "missing_fact",
                        retry: unanswered.retry,
                      },
                    }
                  : null;
            if (notice === null) throw error;
            logger.warn(
              {
                err: error,
                toolCallId: call.id,
                sessionId: session.session_id,
                tool,
              },
              "OpenAPPA refused a tool call before recording it; the call is returned as a notice",
            );
            return {
              kind: "deny" as const,
              ...notice,
              proxyNotice: true as const,
            };
          }
          if (
            spawn &&
            (decision.decision === "pass_control" ||
              (decision.decision === "allow_call" && !decision.spawn_binding))
          ) {
            if (decision.decision === "allow_call")
              await dispatchCall({
                event: "cancel_call",
                tool_call_id: call.id,
              });
            return {
              kind: "deny" as const,
              feedback:
                "OpenAPPA did not prepare a child fork. Enable policy.deployment.context_control and approve a child return contract before spawning a subagent.",
              outcome: INTEGRITY,
            };
          }
          if (
            decision.decision === "allow_call" ||
            decision.decision === "pass_control"
          ) {
            admitted.add(call.id);
            return { kind: "allow" as const };
          }
          // Denied calls return as notices; other calls in the batch stand.
          const outcome = refusalOutcomeOf(decision);
          // A denial for a fact the runtime could not obtain decided nothing, and
          // the runtime kept no record of the call: the proxy answers it, and its
          // notice says itself whether to retry. A call that already ran is never
          // asked for again.
          const stage = options.executed ? "executed" : "proposed";
          const isUnjudgedMissingFact =
            decision.decision === "deny_call" &&
            outcome?.kind === "missing_fact";
          const archestraAnnotatorNotice =
            decision.decision === "deny_call" &&
            outcome?.kind === "missing_fact"
              ? archestraAnnotatorMissingFactNotice({
                  missingFact: decision.missing_fact,
                  stage,
                  archestraAnnotators: await resolveArchestraAnnotators(policy),
                })
              : null;
          const unjudged =
            isUnjudgedMissingFact && archestraAnnotatorNotice === null
              ? (options.executed ? withheldOutputGuidance : refusalGuidance)(
                  refusalAction({
                    outcome,
                    offers: undefined,
                    review: undefined,
                  }),
                )
              : undefined;
          return {
            kind: "deny" as const,
            ...(outcome ? { outcome } : {}),
            feedback:
              archestraAnnotatorNotice ??
              (unofferedAttestation(decision, declaration)
                ? `No plan for this call returns through \`${ATTEST_SCHEMA_SANITIZER}\`, so \`return_schema\` is not enforced: a return declared by a plan below crosses unchecked against it. Call the subagent again without \`return_schema\`.\n\n${decisionMessage(decision)}`
                : decisionMessage(decision)) + (unjudged ?? ""),
            offers:
              decision.decision === "deny_call"
                ? decision.offers
                    ?.map((offer) => offer.offer_id)
                    .filter((id) => id.length > 0)
                : [],
            review:
              decision.decision === "deny_call"
                ? "review" in decision
                  ? decision.review
                  : undefined
                : undefined,
            ...(decision.decision === "deny_call"
              ? isUnjudgedMissingFact
                ? { proxyNotice: true as const }
                : { recorded: true as const }
              : {}),
          };
        },
      };
    }),
  );
  const decisions: AppaCallDecision[] = [];
  const proposals = prepared.filter((item) => item.kind === "proposal");
  for (const [index, item] of prepared.entries()) {
    if (item.kind !== "proposal") decisions[index] = item;
  }
  const ordinary = proposals.filter((item) => !item.singleton);
  const singletons = proposals.filter((item) => item.singleton);
  try {
    if (ordinary.length > 1) {
      const batch = dispatchCall.batch(
        ordinary.map((item) => item.event),
        (position) => admitted.add(calls[ordinary[position].index].id),
      );
      const retryOne = new Error(
        "Retry this unreleased proposal under the current policy",
      );
      const settled = await Promise.allSettled(
        ordinary.map(async (item, position) => {
          decisions[item.index] = await item.decide(() =>
            traceOpenappaDispatch(
              getActiveSessionId() ?? clientSessionId(session.session_id),
              "tool_call",
              () =>
                observeOpenappaDispatch("tool_call", async () => {
                  const reply = (await batch)[position];
                  if (
                    "error" in reply &&
                    reply.error.code === "policy_moved" &&
                    !reply.admitted
                  )
                    throw retryOne;
                  if ("error" in reply)
                    throw await dispatchFailure({
                      organizationId: session.organization_id,
                      error: Object.assign(
                        new Error(reply.error.message),
                        reply.error,
                      ),
                    });
                  return reply;
                }),
            ),
          );
        }),
      );
      const moved: typeof ordinary = [];
      for (const [position, result] of settled.entries()) {
        if (result.status === "fulfilled") continue;
        if (result.reason !== retryOne) throw result.reason;
        moved.push(ordinary[position]);
      }
      // These receipts were discarded before release. Retry only their calls
      // under the current policy, leaving committed siblings alone.
      if (moved.length) {
        const retryDispatch = sessionDispatch(session, () =>
          effectivePolicy(session.organization_id, {
            source: "dispatch",
            attempt: 1,
          }),
        );
        for (const item of moved) {
          try {
            decisions[item.index] = await item.decide(() =>
              retryDispatch(item.event),
            );
          } catch (error) {
            if (!isPolicyMoved(error instanceof ApiError ? error.cause : error))
              throw error;
            decisions[item.index] = {
              kind: "deny",
              outcome: { kind: "missing_fact", retry: "later" },
              feedback: options.executed
                ? "The policy changed while checking this call. Its result is withheld. Do not repeat the call."
                : "The policy changed while checking this call. The call did not run. Retry it under the current policy.",
              proxyNotice: true,
            };
          }
        }
      }
    } else {
      singletons.unshift(...ordinary);
    }
    for (const item of singletons)
      decisions[item.index] = await item.decide(() => dispatchCall(item.event));
    return decisions;
  } catch (error) {
    await cancelAdmittedCalls(session, [...admitted], dispatchCall);
    throw error;
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Verdict on a call the provider already ran. */
// SPDX-SnippetEnd

export type AppaHostedCallDecision =
  | { kind: "release" }
  | {
      kind: "hold";
      feedback: string;
      /** Refused before any ruling: the runtime holds no record of the call. */
      proxyNotice?: true;
    };

/**
 * Rules on calls the provider ran inside the inference call. Nothing can stop
 * such a call, so the ruling is on what it brought in: a call the policy would
 * have denied, or a result it stages, is held behind the ruling's offers and
 * reaches the model only through a remedy. A policy that lists the tool under
 * `confined_results` stages the result itself, so accepting the offer returns
 * it; any other denial drops it, and the model searches again once allowed.
 */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function evaluateHostedToolCalls(
  session: OpenAppaSession,
  calls: ReadonlyArray<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    output: string;
  }>,
  options: Parameters<typeof evaluateToolCalls>[2],
): Promise<AppaHostedCallDecision[]> {
  const policy = sharedPolicy(session.organization_id);
  const decisions = await evaluateToolCalls(
    session,
    [...calls],
    { ...options, executed: true },
    policy,
  );
  if (decisions.some((decision) => decision.kind === "deny")) {
    await cancelCalls(
      session,
      calls.flatMap((call, index) =>
        decisions[index].kind === "allow" ? [call.id] : [],
      ),
      policy,
    );
    return decisions.map((decision) =>
      decision.kind === "deny"
        ? {
            kind: "hold",
            feedback: decision.feedback,
            ...(decision.proxyNotice ? { proxyNotice: true as const } : {}),
          }
        : { kind: "release" },
    );
  }
  const principal = await sessionPrincipal(session);
  const verdicts: AppaHostedCallDecision[] = [];
  for (const call of calls) {
    const approved = await approveToolResult({
      session,
      toolCallId: call.id,
      output: call.output,
      outcome: "success",
      controlToolName: options.control?.name,
      policy: await policy(),
      principal,
    });
    verdicts.push(
      approved.outputSource === "tool" && approved.content === call.output
        ? { kind: "release" }
        : { kind: "hold", feedback: approved.content },
    );
  }
  return verdicts;
}
// SPDX-SnippetEnd

/** Cancels admitted tool calls when the carrier response is withheld. */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function cancelCalls(
  session: OpenAppaSession,
  ids: readonly string[],
  policy: SharedPolicy = sharedPolicy(session.organization_id),
): Promise<void> {
  await cancelAdmittedCalls(session, ids, sessionDispatch(session, policy));
}

async function cancelAdmittedCalls(
  session: OpenAppaSession,
  ids: readonly string[],
  dispatchCall: ReturnType<typeof sessionDispatch>,
): Promise<void> {
  for (const id of ids) {
    try {
      await dispatchCall({ event: "cancel_call", tool_call_id: id });
    } catch (error) {
      logger.warn(
        { err: error, toolCallId: id, sessionId: session.session_id },
        "OpenAPPA could not cancel an admitted call",
      );
    }
  }
}

// SPDX-SnippetEnd

/** Reports the start of a user turn, before the model is called. */
export async function notePrompt(
  session: OpenAppaSession,
  operationId: string,
  lineage?: { spawnCallId?: string; childNativeId?: string },
): Promise<void> {
  await dispatch(session, {
    event: "prompt",
    operation_id: operationId,
    ...(lineage?.spawnCallId ? { spawn_call_id: lineage.spawnCallId } : {}),
    ...(lineage?.childNativeId
      ? { child_native_id: lineage.childNativeId }
      : {}),
  });
}

/**
 * Closes the turn once the model answers with no tool call left to run.
 *
 * A response carrying a call — an ordinary one, a denial notice, or the model's
 * own remedy call — leaves the turn open: the client still has work to do, and
 * closing here would release the remedy the client is about to execute.
 */
export async function endTurn(params: {
  session: OpenAppaSession;
  operationId: string;
  answeredCallIds?: readonly string[];
}): Promise<{ decision: "taken" } | HeldStop> {
  const decision = await dispatch(params.session, {
    event: "turn_end",
    operation_id: params.operationId,
    ...answeredField(params.answeredCallIds),
  });
  return decision.decision === "held"
    ? { decision: "held", running: decision.running }
    : { decision: "taken" };
}

/** Finish an empty child reply under the runtime's recorded return contract. */
export async function endChildTurn(params: {
  session: OpenAppaSession;
  operationId: string;
  spawnCallId: string;
  childNativeId?: string;
  answeredCallIds?: readonly string[];
}): Promise<{ decision: "taken" } | HeldStop> {
  const decision = await dispatch(params.session, {
    event: "child_turn_end",
    operation_id: params.operationId,
    spawn_call_id: params.spawnCallId,
    ...(params.childNativeId ? { child_native_id: params.childNativeId } : {}),
    ...answeredField(params.answeredCallIds),
  });
  if (decision.decision === "held") {
    return { decision: "held", running: decision.running };
  }
  // A ruling against the empty return is shown; any other answer is a defect.
  if (decision.decision === "block" || decision.decision === "deny_call")
    throw openappaFailure(new OpenappaRefusal(decisionMessage(decision)));
  if (decision.decision !== "ack") {
    throw openappaFailure(new Error(decisionMessage(decision)));
  }
  return { decision: "taken" };
}

/**
 * Controls the return boundary where child trajectory output enters the parent session.
 * The runtime stages a ChildReturn until the harness echoes approved bytes through ChildEnd.
 * An Ack on the echo confirms the bytes crossed the trust boundary.
 * The spawn correlation rides the dispatch so the retained operation is the
 * durable authority the parent later verifies the returned bytes against.
 * `deferred` when the spawn declared a deferred return and the answer would
 * narrow the parent: nothing crossed, and the parent decides.
 */
export async function endChild(params: {
  session: OpenAppaSession;
  operationId: string;
  output: string;
  spawnCallId?: string;
  childNativeId?: string;
  answeredCallIds?: readonly string[];
}): Promise<ChildEndOutcome | HeldStop | DeferredStop> {
  return crossChildValue({ ...params, event: "child_end" });
}

/**
 * Cross a value without ending the runtime or settling its pending calls.
 *
 * `busy` marks the one hold that is not a ruling: the child has a tool call
 * open, so its label is not settled and nothing can cross until that call
 * reports. The same value can cross once the child is idle again.
 */
export async function returnRuntimeValue(params: {
  session: OpenAppaSession;
  operationId: string;
  value: string;
}): Promise<
  | { kind: "admitted"; value: string }
  | { kind: "held"; reason: string; busy?: true }
> {
  const outcome = await returnSubagentValue(params);
  if (outcome.kind === "deferred") {
    throw openappaFailure(
      new Error("OpenAPPA deferred a return no spawn declared deferred"),
    );
  }
  return outcome;
}

/**
 * The stop of an in-process subagent: its final answer, offered to the
 * session that spawned it. `deferred` when that spawn declared a deferred
 * return and the answer would narrow its parent: nothing crossed, the
 * subagent's errand is over, and the parent decides.
 */
export async function returnSubagentValue(params: {
  session: OpenAppaSession;
  operationId: string;
  value: string;
}): Promise<
  | { kind: "admitted"; value: string }
  | { kind: "held"; reason: string; busy?: true }
  | { kind: "deferred" }
> {
  const outcome = await crossChildValue({
    session: params.session,
    operationId: params.operationId,
    output: params.value,
    event: "child_return",
  });
  if (outcome.decision === "deferred") return { kind: "deferred" };
  if (outcome.decision === "release") {
    return { kind: "admitted", value: params.value };
  }
  if (outcome.decision === "held") {
    return {
      kind: "held",
      reason: "OpenAPPA holds the return while a tool call is still running.",
      busy: true,
    };
  }
  if (outcome.crossed) return { kind: "admitted", value: outcome.content };
  return outcome.busy
    ? { kind: "held", reason: outcome.content, busy: true }
    : { kind: "held", reason: outcome.content };
}

/** The runtime's refusal of a report that its spawn call can no longer take. */
const OUTCOME_MISMATCH_REASON =
  "this outcome does not match the open dispatch; it is not reported";

/**
 * The runtime would not report a child's return against its spawn call: the
 * call no longer takes that outcome. A turn end closes every call still open,
 * a spawn whose child runs in the background included, so a return that
 * arrives after it is refused this way. Nothing crossed into the parent.
 */
export class SpawnReturnRefused extends ApiError {
  constructor(message: string) {
    super(409, message);
  }
}

export class SpawnReturnNotReported extends SpawnReturnRefused {}

/**
 * Verifies that a parent carrier contains bytes admitted through ChildEnd.
 *
 * The runtime keeps one approved return for each spawn call. A child that
 * answers a follow-up returns again under the same call, and the runtime then
 * answers with the return it approved first. `crossedReturns` names every
 * return of this child that crossed, so that answer is accepted too.
 */
export async function approveSpawnReturn(params: {
  session: OpenAppaSession;
  toolCallId: string;
  childId: string;
  value: string;
  crossedReturns?: ReadonlySet<string>;
}): Promise<void> {
  const decision = await dispatch(params.session, {
    event: "tool_result",
    tool_call_id: params.toolCallId,
    spawned_id: params.childId,
    output: params.value,
    outcome: "success",
  });
  if (decision.decision === "block") {
    const msg = decisionMessage(decision);
    // UnknownDispatch has this exact engine reason. Other fields and quoted
    // reason fragments must not convert a denied return into idempotent success.
    if (decision.reason === "no open dispatch") {
      logger.info(
        { toolCallId: params.toolCallId, childId: params.childId },
        "OpenAPPA spawn dispatch already closed; child return matches the retained crossing",
      );
      return;
    }
    if (decision.reason === OUTCOME_MISMATCH_REASON) {
      throw new SpawnReturnNotReported(msg);
    }
    throw new SpawnReturnRefused(msg);
  }
  if (decision.decision === "refuse") {
    throw openappaFailure(new Error("OpenAPPA refused the child spawn result"));
  }
  if (
    decision.decision !== "ack" &&
    decision.decision !== "replace_output" &&
    decision.decision !== "deliver_value" &&
    decision.decision !== "child_return"
  ) {
    throw openappaFailure(
      new Error(`Unexpected SpawnResult decision: ${decision.decision}`),
    );
  }
  const approved = extractApprovedOutput(decision, params.value);
  if (approved !== params.value && !params.crossedReturns?.has(approved)) {
    throw openappaFailure(
      new Error("OpenAPPA changed an already crossed child return"),
    );
  }
}

function runtimeToolResult(decision: NativeDecision): CallToolResult {
  const result: CallToolResult =
    decision.decision !== "mcp_result"
      ? {
          isError: true,
          content: [{ type: "text", text: decisionMessage(decision) }],
        }
      : (decision.result ?? {
          isError: false,
          content: [{ type: "text", text: decision.approved_output ?? "" }],
        });
  // The control gate refused the remedy before it ran, so it may be asked
  // for again.
  const unjudged = unjudgedAction(refusalOutcomeOf(decision));
  return unjudged
    ? {
        ...result,
        content: [
          ...result.content,
          { type: "text", text: refusalGuidance(unjudged).trim() },
        ],
      }
    : result;
}

/**
 * The action on an operation the runtime could not judge. A ruling's own
 * guidance is the caller's to render.
 */
function unjudgedAction(
  outcome: RefusalOutcome | undefined,
): Extract<RefusalAction, { kind: "refuse_unjudged" }> | undefined {
  if (outcome === undefined) return undefined;
  const action = refusalAction({
    outcome,
    offers: undefined,
    review: undefined,
  });
  return action.kind === "refuse_unjudged" ? action : undefined;
}

/**
 * How a spawn's child names the spawn when it starts. `named`: the child
 * presents a marker minted for the spawn's call id, so it binds to that
 * spawn's fork, and several such spawns can wait for their children at once.
 * `unnamed`: the child binds as the family's one spawn in flight.
 */
export type SpawnNaming = "named" | "unnamed";

/** The `declares` a spawn's tool call carries, as the runtime reads it. */
type SpawnReturnDeclares =
  | { label: SpawnReturnLabel; return_schema?: unknown }
  | { no_return: true }
  | { deferred: true };

function spawnReturnDeclares(
  declaration: SpawnReturnDeclaration,
): SpawnReturnDeclares {
  switch (declaration.kind) {
    case "as_spoken":
      return { label: {} };
    case "floor":
      return { label: declaration.label };
    case "attested":
      return {
        label: declaration.label ?? {},
        return_schema: declaration.schema,
      };
    case "no_return":
      return { no_return: true };
    case "deferred":
      return { deferred: true };
  }
}

const OfferedReturnSchema = z.union([
  z.literal("as_spoken"),
  z.literal("void"),
  z.object({ sanitizer: z.string() }),
]);

/**
 * Whether an attested declaration was not applied because no plan of the block
 * returns through `attest-schema`. The runtime offers return plans on a
 * declaring spawn's block only when it did not apply the declaration. A plan
 * the model then accepts stands for the call proposed again, schema or not, so
 * the model must hear that the schema is not enforced.
 */
function unofferedAttestation(
  decision: NativeDecision,
  declaration: SpawnReturnDeclaration | undefined,
): boolean {
  if (declaration?.kind !== "attested" || decision.decision !== "deny_call")
    return false;
  const routes = (decision.offers ?? []).flatMap((offer) => {
    const route = OfferedReturnSchema.safeParse(offer.returns);
    return route.success ? [route.data] : [];
  });
  return (
    routes.length > 0 &&
    !routes.some(
      (route) =>
        typeof route === "object" &&
        route.sanitizer === ATTEST_SCHEMA_SANITIZER,
    )
  );
}

/**
 * The ids of the tool results a stopping request carried. With them, the
 * runtime holds a stop that would close a call outside the list; without them,
 * it closes every open call as unreported.
 */
function answeredField(answeredCallIds: readonly string[] | undefined) {
  return answeredCallIds ? { answered_call_ids: answeredCallIds } : {};
}

function decisionMessage(decision: NativeDecision): string {
  switch (decision.decision) {
    case "deny_call":
      return decision.feedback;
    case "block":
      return (
        decision.reason ??
        decision.feedback ??
        decision.approved_output ??
        "OpenAPPA blocked this operation"
      );
    case "refuse":
      return decision.detail;
    default:
      return "OpenAPPA refused this operation";
  }
}

async function resolveArchestraAnnotators(
  policy: SharedPolicy,
): Promise<ReadonlySet<string> | undefined> {
  try {
    return archestraBuiltinAnnotators((await policy()).content);
  } catch {
    return undefined;
  }
}

/**
 * Executes a remedy for the current trajectory supplied by the trusted proxy.
 */
export async function executeRemedyByOffer(params: {
  organizationId: string;
  /** Who presents the remedy, as the host authenticated the call. */
  presenter: OpenAppaPresenter;
  /** The principal the gateway authenticated, in the proxy's `user:<id>` form. */
  callerId?: string;
  /** Current caller-scoped session resolved by the client adapter. */
  sessionId: string;
  parentId?: string;
  /** Provider or client-supplied logical execution identity, when available. */
  toolCallId?: string;
  controlToolName?: string;
  /** Exact validated client arguments, retained for durable receipt fingerprinting. */
  originalArguments: string;
  args: unknown;
  ruling?: "approve" | "deny";
  /**
   * Model-visible reason the host asked no one: the reviewed call could not
   * run even if approved. Recorded verbatim as the remedy's result; the offer
   * stays unspent. Only for a remedy without a ruling.
   */
  precheckRefusal?: string;
}): Promise<{
  result: CallToolResult;
  /** Existing session route, not proof that the offer remains spendable. */
  known: boolean;
}> {
  const missingFactContext = {
    organizationId: params.organizationId,
    sessionId: params.sessionId,
    hook: "remedy",
    toolCallId: params.toolCallId,
  };
  const decision = await withRuntime(params.organizationId, (module, policy) =>
    withOpenappaContentEncryption(
      params.organizationId,
      params.sessionId,
      (encryption) =>
        notingMissingFact(
          module.executeRemedyByOffer(
            JSON.stringify({
              organization_id: params.organizationId,
              presenter: params.presenter,
              trajectory: currentTrajectory({
                session_id: params.sessionId,
                ...(params.parentId ? { parent_id: params.parentId } : {}),
              }),
              ...(params.callerId ? { caller_id: params.callerId } : {}),
              execution_mode: params.toolCallId ? "tracked" : "untracked",
              ...(params.toolCallId ? { tool_call_id: params.toolCallId } : {}),
              original_arguments: params.originalArguments,
              arguments: params.args,
              presentation: nativePresentation(params.controlToolName),
              ...(params.ruling ? { ruling: params.ruling } : {}),
              ...(params.precheckRefusal
                ? { precheck_refusal: params.precheckRefusal }
                : {}),
              withhold_consult_content: withholdConsultContent(),
            }),
            policy,
            encryption,
          ),
          missingFactContext,
        ),
    ),
  );
  logMissingFact(
    "missing_fact" in decision ? decision.missing_fact : undefined,
    missingFactContext,
  );
  if (decision.decision !== "mcp_result" || !decision.offer) {
    throw new ApiError(503, "OpenAPPA returned no offer lookup state");
  }
  return {
    result: runtimeToolResult(decision),
    known: decision.offer.status === "known",
  };
}

export type AppaChildReturnRecord = {
  /** Fully scoped session id of the child whose return crossed. */
  childSessionId: string;
  /** Host operation identity, including a runtime task when applicable. */
  operationId?: string;
  /** The spawn call the return answers, when the child named it at ChildEnd. */
  spawnCallId?: string;
  /** The client-native child identity, when the child named one. */
  childNativeId?: string;
  /** The exact bytes the runtime admitted across the child boundary. */
  value: string;
};

/**
 * Loads the child returns a parent's family durably crossed, from the retained
 * ChildEnd operations in PostgreSQL. This is the authority the parent side
 * verifies arriving completions against.
 *
 * The deployment switch is not read here. The request that verifies the
 * returns read it at its boundary; a switch turned off mid-request must not
 * empty the records and refuse returns the runtime did retain.
 */
export async function loadChildReturns(params: {
  organizationId: string;
  parentSessionId: string;
  childSessionId?: string;
  operationPrefix?: string;
}): Promise<AppaChildReturnRecord[]> {
  try {
    const module = await binding();
    const lookup =
      params.childSessionId !== undefined ||
      params.operationPrefix !== undefined
        ? {
            childSessionId: params.childSessionId,
            operationPrefix: params.operationPrefix,
          }
        : undefined;
    const records = await withNativeStorageRetry(() =>
      module.loadChildReturns(
        params.organizationId,
        params.parentSessionId,
        lookup,
      ),
    );
    return records.map((record) => ({
      childSessionId: record.childSessionId,
      ...(record.operationId ? { operationId: record.operationId } : {}),
      ...(record.spawnCallId ? { spawnCallId: record.spawnCallId } : {}),
      ...(record.childNativeId ? { childNativeId: record.childNativeId } : {}),
      value: record.value,
    }));
  } catch (error) {
    logger.warn(
      { err: error, parentSessionId: params.parentSessionId },
      "OpenAPPA could not load child returns",
    );
    throw lookupFailure(error);
  }
}

/**
 * The parent's retained returns are past the binding's bounded lookup. Not
 * transient: the same lookup fails the same way.
 */
export class ChildReturnLookupExceeded extends ApiError {
  constructor() {
    super(500, "OpenAPPA child return history exceeds its bounded lookup");
    this.shouldRetry = false;
  }
}

function lookupFailure(error: unknown): ApiError {
  // The binding's ReceiptLookupBudget states its overflow in these words.
  return error instanceof Error &&
    error.message.includes("exceeds its bounded lookup")
    ? new ChildReturnLookupExceeded()
    : openappaFailure(error);
}

/**
 * What a session reads as the result of a spawn whose subagent's answer was
 * deferred: the runtime's notice, with the two references the session's
 * control call quotes to take the answer or drop it. `null` for a spawn with
 * no deferred return. The notice stands in for the answer from the subagent's
 * stop on, before and after the decision; the answer itself arrives only as
 * the result of the control call that takes it.
 */
export async function loadDeferredReturn(params: {
  session: OpenAppaSession;
  spawnCallId: string;
  controlToolName?: string;
}): Promise<string | null> {
  const { session } = params;
  try {
    const deferred = await readDeferredReturns(
      params,
      (module, lookup, policy, encryption) =>
        module.loadDeferredReturn(
          { ...lookup, spawnCallId: params.spawnCallId },
          policy,
          encryption,
        ),
    );
    return deferred?.notice ?? null;
  } catch (error) {
    logger.warn(
      { err: error, sessionId: session.session_id },
      "OpenAPPA could not load a deferred return",
    );
    throw openappaFailure(error);
  }
}

export type AppaParentDeferredReturnRecord = ParentDeferredReturn;

/**
 * All deferred returns owned by `session` (across single and fan-out spawns,
 * pending and settled), with each child's scoped session id, native child id,
 * bound spawn call id, and byte-stable deferral notice.
 */
export async function loadParentDeferredReturns(params: {
  session: OpenAppaSession;
  controlToolName?: string;
}): Promise<AppaParentDeferredReturnRecord[]> {
  const { session } = params;
  try {
    return await readDeferredReturns(
      params,
      (module, lookup, policy, encryption) =>
        module.loadParentDeferredReturns(lookup, policy, encryption),
    );
  } catch (error) {
    logger.warn(
      { err: error, sessionId: session.session_id },
      "OpenAPPA could not load parent deferred returns",
    );
    throw openappaFailure(error);
  }
}

async function readDeferredReturns<T>(
  {
    session,
    controlToolName,
  }: { session: OpenAppaSession; controlToolName?: string },
  read: (
    module: typeof import("@archestra/openappa-rs"),
    lookup: ParentDeferredReturnsLookup,
    policy: DispatchPolicy,
    encryption?: ContentEncryption,
  ) => Promise<T>,
): Promise<T> {
  const module = await binding();
  const presentation = nativePresentation(controlToolName, true);
  const lookup: ParentDeferredReturnsLookup = {
    organizationId: session.organization_id,
    sessionId: session.session_id,
    presenter: session.presenter ?? "unknown",
    controlTool: presentation.control_tool,
    supportsDelegation: presentation.supports_delegation,
    ...(presentation.yell_tool ? { yellTool: presentation.yell_tool } : {}),
  };
  return retryWhilePolicyMoved({
    run: async (attempt) => {
      const policy = await effectivePolicy(lookup.organizationId, {
        source: "deferred_return",
        attempt,
      });
      return withNativeStorageRetry(() =>
        withOpenappaContentEncryption(
          lookup.organizationId,
          lookup.sessionId,
          (encryption) => read(module, lookup, policy, encryption),
        ),
      );
    },
  });
}

/** Rejections are host status, not child crossings; never pass them to approveSpawnReturn. */
export async function loadChildRejections(params: {
  organizationId: string;
  parentSessionId: string;
}) {
  try {
    const module = await binding();
    return await withNativeStorageRetry(() =>
      module.loadChildRejections(params.organizationId, params.parentSessionId),
    );
  } catch (error) {
    throw lookupFailure(error);
  }
}

/**
 * Loads the messages a child's parent addressed to it, from the retained
 * ChildAddress operations in PostgreSQL. This is the authority the child side
 * verifies arriving messages against.
 *
 * The deployment switch is not read here, for the reason `loadChildReturns`
 * gives.
 */
export async function loadChildAddresses(params: {
  organizationId: string;
  childSessionId: string;
}): Promise<Array<{ parentSessionId: string; value: string }>> {
  try {
    const module = await binding();
    return await withNativeStorageRetry(() =>
      module.loadChildAddresses(params.organizationId, params.childSessionId),
    );
  } catch (error) {
    logger.warn(
      { err: error, childSessionId: params.childSessionId },
      "OpenAPPA could not load child addresses",
    );
    throw lookupFailure(error);
  }
}

/**
 * Sends one peer message. The runtime mints the id and captures the sender
 * label. `released` means the send was stored, not that the recipient may
 * read the body.
 */
export async function sendPeerMessage(params: {
  session: OpenAppaSession;
  operationId: string;
  recipientSessionId: string;
  recipientParentId?: string;
  recipientNativeId?: string;
  recipientSpawnCallId?: string;
  value: string;
}): Promise<
  { kind: "released"; messageId: string } | { kind: "denied"; feedback: string }
> {
  const parsed = await peerResponse(
    params.session,
    (module, policy) =>
      module.sendPeerMessage(
        JSON.stringify({
          ...peerActor(params.session),
          operation_id: params.operationId,
          recipient_session_id: params.recipientSessionId,
          ...(params.recipientParentId
            ? { recipient_parent_id: params.recipientParentId }
            : {}),
          ...(params.recipientNativeId
            ? { recipient_native_id: params.recipientNativeId }
            : {}),
          ...(params.recipientSpawnCallId
            ? { recipient_spawn_call_id: params.recipientSpawnCallId }
            : {}),
          value: params.value,
        }),
        policy,
      ),
    z.discriminatedUnion("kind", [
      z
        .object({ kind: z.literal("released"), message_id: z.string().min(1) })
        .strict(),
      z
        .object({ kind: z.literal("denied"), feedback: z.string().min(1) })
        .strict(),
    ]),
  );
  return parsed.kind === "released"
    ? { kind: "released", messageId: parsed.message_id }
    : { kind: "denied", feedback: parsed.feedback };
}

/**
 * Checks one arrival against the authenticated recipient. A direct body is the
 * runtime's retained bytes after a live label recheck. Missing or ambiguous
 * identity is unverified, never the earliest digest match.
 */
export async function admitPeerMessage(params: {
  session: OpenAppaSession;
  messageId?: string;
  senderSessionId?: string;
  value?: string;
  digest?: string;
  structured?: boolean;
  /** Only replay a delivery already made; an unread message answers held. */
  replay?: boolean;
}): Promise<
  | { kind: "admitted"; messageId: string; value: string }
  | { kind: "held"; notices: PeerNotice[] }
  | { kind: "unverified" }
> {
  const parsed = await peerResponse(
    params.session,
    (module, policy) =>
      module.admitPeerMessage(
        JSON.stringify({
          ...peerActor(params.session),
          ...(params.messageId ? { message_id: params.messageId } : {}),
          ...(params.senderSessionId
            ? { sender_session_id: params.senderSessionId }
            : {}),
          ...(params.value !== undefined ? { value: params.value } : {}),
          ...(params.digest ? { digest: params.digest } : {}),
          ...(params.structured !== undefined
            ? { structured: params.structured }
            : {}),
          ...(params.replay ? { replay: true } : {}),
        }),
        policy,
      ),
    z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("admitted"),
          message_id: z.string().min(1),
          value: z.string().min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("held"),
          notices: z.array(PeerNoticeWireSchema),
        })
        .strict(),
      z.object({ kind: z.literal("unverified") }).strict(),
    ]),
  );
  if (parsed.kind === "admitted") {
    return {
      kind: "admitted",
      messageId: parsed.message_id,
      value: parsed.value,
    };
  }
  if (parsed.kind === "held") {
    return { kind: "held", notices: parsed.notices.map(peerNotice) };
  }
  return { kind: "unverified" };
}

/**
 * Lists held notices for the authenticated session. Digest and session ids are
 * binding material for the caller; a model-facing surface must not print them.
 * `toolCallId`, when the gateway has one, retains that call's metadata so a
 * later client tool result cannot replace it.
 */
export async function listPeerMessages(params: {
  session: OpenAppaSession;
  toolCallId?: string;
}): Promise<PeerNotice[]> {
  const parsed = await peerResponse(
    params.session,
    (module, policy) =>
      withNativeStorageRetry(() =>
        module.listPeerMessages(
          JSON.stringify({
            ...peerActor(params.session),
            ...(params.toolCallId ? { tool_call_id: params.toolCallId } : {}),
            tool: archestraMcpBranding.getToolName(
              TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
            ),
          }),
          policy,
        ),
      ),
    z.object({ notices: z.array(PeerNoticeWireSchema) }),
  );
  return parsed.notices.map(peerNotice);
}

/**
 * Reads one message through the runtime's stored label. The returned tool
 * result is the retained native result for this tool call.
 */
export async function readPeerMessage(params: {
  session: OpenAppaSession;
  toolCallId: string;
  args: { message_id: string };
}): Promise<CallToolResult> {
  const decision = await withRuntime(
    params.session.organization_id,
    (module, policy) =>
      module.readPeerMessage(
        JSON.stringify({
          ...peerActor(params.session),
          tool_call_id: params.toolCallId,
          message_id: params.args.message_id,
          tool: archestraMcpBranding.getToolName(
            TOOL_READ_PEER_MESSAGE_SHORT_NAME,
          ),
        }),
        policy,
      ),
  );
  if (decision.decision === "mcp_result" && decision.result) {
    return decision.result;
  }
  if (decision.decision === "ack") {
    throw openappaFailure(
      new Error("OpenAPPA acknowledged a peer read without a body"),
    );
  }
  if (decision.decision === "deny_call") {
    return {
      isError: true,
      content: [{ type: "text", text: decision.feedback }],
      structuredContent: {
        decision: "deny_call",
        peer_read_denied: true,
        offers: decision.offers ?? [],
        review: decision.review ?? [],
      },
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: decisionMessage(decision) }],
  };
}

/**
 * Loads the review entry for an offer from the retained DenyCall in PostgreSQL.
 * Session routing comes from the proxy-stamped current trajectory.
 */
export async function loadOfferReview(params: {
  organizationId: string;
  sessionId: string;
  offerId: string;
  presenter: OpenAppaReviewPresenter;
}): Promise<{
  offer_id: string;
  text: string;
  session_id: string;
  /** The reviewed call's tool, as the proxy proposed it for ruling. */
  tool?: string;
  /** The reviewed call's arguments as JSON text. */
  arguments?: string;
  /**
   * What approving accepts. Unknown for a review stored before the runtime
   * typed it, or one that joins several authorities: show `text` instead.
   */
  scope?: ReviewScopeItem[];
  /** The ruling authority's own hint to the reviewer. */
  hint?: string;
  /**
   * The deployment line whose publish retires the offer; absent, the
   * organization's Enforce line, which its id names.
   */
  deployment?: string;
} | null> {
  try {
    if (
      capturedActivation.getStore() !== "active" &&
      !(await isGuardrailsV2Active())
    )
      return null;
    const module = await binding();
    const result = await withNativeStorageRetry(() =>
      withOpenappaContentEncryption(
        params.organizationId,
        params.sessionId,
        (encryption) =>
          module.loadOfferReview(
            params.organizationId,
            params.sessionId,
            params.offerId,
            params.presenter,
            encryption,
          ),
      ),
    );
    if (!result) return null;
    // A requirement or an attention mark holds the call's or the author's own
    // words, so the scope is returned as it is.
    const scope = parseReviewScope(result.scope);
    // The reviewer reads each tool by the name the agent calls it under, and
    // the call's arguments exactly as they are.
    const names =
      result.tool?.includes(".") || result.text.includes(".")
        ? await servedNames(params.organizationId)
        : null;
    return {
      offer_id: result.offerId,
      text: names ? plainReviewText({ text: result.text, names }) : result.text,
      session_id: result.sessionId,
      ...(result.tool
        ? {
            tool: names
              ? plainToolName({ tool: result.tool, names })
              : result.tool,
          }
        : {}),
      ...(result.arguments ? { arguments: result.arguments } : {}),
      ...(scope ? { scope } : {}),
      ...(result.hint ? { hint: result.hint } : {}),
      deployment: result.deployment,
    };
  } catch (error) {
    logger.warn(
      { err: error, offerId: params.offerId },
      "OpenAPPA could not load the offer review",
    );
    throw openappaFailure(error);
  }
}

function validateReturnContract(text: string): void {
  if (Buffer.byteLength(text, "utf8") > 64 * 1024) {
    throw new ApiError(413, "OpenAPPA child return contract exceeds 64 KiB");
  }
}

async function crossChildValue(params: {
  session: OpenAppaSession;
  operationId: string;
  output: string;
  event: "child_end" | "child_return";
  spawnCallId?: string;
  childNativeId?: string;
  answeredCallIds?: readonly string[];
}): Promise<ChildEndOutcome | HeldStop | DeferredStop> {
  if (await isUnenforcedSession(params.session))
    return { decision: "release", crossed: true };
  if (!params.session.parent_id) {
    throw new ApiError(409, "OpenAPPA cannot end a non-child trajectory");
  }
  if (Buffer.byteLength(params.output, "utf8") > 8 * 1024 * 1024) {
    return {
      decision: "replace",
      crossed: false,
      content:
        "The child value exceeds the supported size. No original bytes were returned.",
    };
  }
  const policy = sharedPolicy(params.session.organization_id);
  const correlation = {
    ...(params.spawnCallId ? { spawn_call_id: params.spawnCallId } : {}),
    ...(params.childNativeId ? { child_native_id: params.childNativeId } : {}),
  };
  const decision = await dispatch(
    params.session,
    {
      event: params.event,
      operation_id: params.operationId,
      ...(params.event === "child_return" || params.output.length > 0
        ? { output: params.output }
        : {}),
      ...correlation,
      ...answeredField(params.answeredCallIds),
    },
    await policy(),
  );
  if (decision.decision === "held") {
    return { decision: "held", running: decision.running };
  }
  if (decision.decision === "ack") {
    return { decision: "release", crossed: true };
  }
  if (decision.decision === "defer_return") {
    return { decision: "deferred" };
  }
  if (decision.decision === "block") {
    return {
      decision: "replace",
      content: decisionMessage(decision),
      crossed: false,
      // The binding marks the one retryable hold, an open call in the child.
      ...(decision.busy ? { busy: true } : {}),
    };
  }
  if (decision.decision === "refuse") {
    throw openappaFailure(new Error("OpenAPPA refused the child return"));
  }
  if (decision.decision !== "child_return") {
    throw openappaFailure(
      new Error(`Unexpected child return decision: ${decision.decision}`),
    );
  }
  const echo = await dispatch(
    params.session,
    {
      event: params.event,
      operation_id: `${params.operationId}:echo`,
      // Echo exact canonical bytes, including an explicitly empty value.
      output: decision.value,
      ...correlation,
    },
    await policy(),
  );
  if (echo.decision !== "ack") {
    throw openappaFailure(
      new Error(
        `OpenAPPA did not admit the canonical child return: ${echo.decision}`,
      ),
    );
  }
  return { decision: "replace", content: decision.value, crossed: true };
}

/**
 * The name the authorized retry instruction should use. A direct dispatch
 * keeps the client's spelling. A native spawn also names its namespace:
 * Codex routes `collaboration.spawn_agent` on that field, and an instruction
 * that says only `spawn_agent` is not a call the client can replay.
 */
function spawnRetrySpelling(params: {
  call: { name: string; namespace?: string };
  tool: string;
  spawn: boolean;
  canonicalize: (name: string, namespace?: string) => string;
}): string | undefined {
  if (
    params.tool !== params.call.name &&
    params.canonicalize(params.call.name, params.call.namespace) === params.tool
  ) {
    return params.call.name;
  }
  if (
    !params.spawn ||
    !params.call.namespace ||
    params.call.namespace === "functions"
  ) {
    return undefined;
  }
  const prefix = `${params.call.namespace}.`;
  return params.call.name.startsWith(prefix)
    ? params.call.name
    : `${prefix}${params.call.name}`;
}

/** The host tool a subagent spawn is ruled and recorded under, unless the policy names it. */
export const SUBAGENT_TOOL = "Agent";

/** Whether the policy has a rule of its own for `tool`, selector rules included. */
function declaresTool(content: string, tool: string): boolean {
  return toolEntries(content).some(
    ({ name }) => name === tool || name.startsWith(`${tool}(`),
  );
}

function nativePresentation(
  controlToolName?: string,
  supportsDelegation = false,
): {
  control_tool: string;
  supports_delegation: boolean;
  yell_tool?: string;
} {
  const controlTool =
    controlToolName ??
    archestraMcpBranding.getToolName(TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME);
  const yellTool = openappaYellEnabled()
    ? yellSpelling(controlTool)
    : undefined;
  return {
    control_tool: controlTool,
    supports_delegation: supportsDelegation,
    ...(yellTool ? { yell_tool: yellTool } : {}),
  };
}

/**
 * yell as the model calls it. The gateway always lists yell beside
 * execute_remedy_plan, so a client spells both with the same prefix
 * (`mcp__gateway__archestra__…`); a control tool spelled any other way names
 * no yell.
 */
function yellSpelling(controlTool: string): string | undefined {
  return controlTool.endsWith(TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME)
    ? `${controlTool.slice(0, -TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME.length)}yell`
    : undefined;
}

/**
 * Checks whether a tool is the platform question tool (`ask_user`).
 * Client adapters supply native question exemptions separately.
 */
function isPlatformUserQuestion(
  name: string,
  canonicalize: (name: string) => string,
): boolean {
  const canonical = canonicalize(name);
  return (
    archestraMcpBranding.getToolShortName(canonical) ===
    TOOL_ASK_USER_SHORT_NAME
  );
}

type PeerNotice = {
  messageId: string;
  senderSessionId: string;
  recipientSessionId: string;
  /** SHA-256 of the body, 64 lowercase hex. Internal binding material. */
  digest: string;
  expiresAt: string;
};

const PeerNoticeWireSchema = z
  .object({
    message_id: z.string().min(1),
    sender_session_id: z.string().min(1),
    recipient_session_id: z.string().min(1),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    expires_at: z.string().min(1),
  })
  .strict();

function peerNotice(value: z.infer<typeof PeerNoticeWireSchema>): PeerNotice {
  return {
    messageId: value.message_id,
    senderSessionId: value.sender_session_id,
    recipientSessionId: value.recipient_session_id,
    digest: value.digest,
    expiresAt: value.expires_at,
  };
}

function peerActor(session: OpenAppaSession) {
  return {
    organization_id: session.organization_id,
    presenter: session.presenter ?? "unknown",
    session_id: session.session_id,
    ...(session.caller_id ? { caller_id: session.caller_id } : {}),
    ...(session.parent_id ? { parent_id: session.parent_id } : {}),
  };
}

async function peerResponse<T>(
  session: OpenAppaSession,
  call: (
    module: Awaited<ReturnType<typeof binding>>,
    policy: DispatchPolicy,
  ) => Promise<string>,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    const module = await binding();
    const raw = await retryWhilePolicyMoved({
      run: async (attempt) =>
        call(
          module,
          await effectivePolicy(session.organization_id, {
            source: "peer",
            attempt,
          }),
        ),
    });
    return schema.parse(JSON.parse(raw));
  } catch (error) {
    throw openappaFailure(error);
  }
}
