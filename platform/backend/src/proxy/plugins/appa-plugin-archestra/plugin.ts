import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isDeepStrictEqual } from "node:util";
import {
  AGENT_TOOL_PREFIX,
  buildElicitationMandateInstruction,
  isAgentTool,
  KIMI_CODE_CLIENT_ID,
  OPENAPPA_RUNTIME_TOOL_SHORT_NAMES,
  PROXY_STAMPED_TOOL_ARGUMENTS,
  SELF_FORK_TOOL_NAME,
  type SupportedProviderDiscriminator,
  slugify,
  TimeInMs,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  truncateCharsWithEllipsis,
} from "@archestra/shared";
import { isOrdinaryAskUserQuestion } from "@/archestra-mcp-server/ask-user-schema";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { readRunToolArgs } from "@/archestra-mcp-server/run-tool-target";
import {
  type AllowedCacheKey,
  CacheKey,
  type CacheKeyPrefix,
  cacheManager,
} from "@/cache-manager";
import config from "@/config";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import OpenAppaSessionModel from "@/models/openappa-session";
import OpenAppaSpawnCorrelationModel, {
  type AllowedSpawnAlias,
} from "@/models/openappa-spawn-correlation";
import OpenAppaUnenforcedModel from "@/models/openappa-unenforced";
import { reportAgentRuntimeObservedReads } from "@/observability/metrics/agent-runtime";
import { childSessionId, clientSessionId } from "@/openappa/actor";
import { policyCallId, recordedCallId } from "@/openappa/call-id";
import {
  type AppaChildReturnCompletion,
  childReturnMarker,
  DEFERRED_CHILD_REPLY,
  WITHHELD_CHILD_RETURN,
} from "@/openappa/child-return";
import {
  mintChildTrajectoryReceipt,
  verifyChildTrajectoryReceipt,
} from "@/openappa/child-trajectory-receipt";
import { recordOpenAppaClientFailure } from "@/openappa/client-failure-report";
import { currentTrajectory } from "@/openappa/current-trajectory";
import {
  delegationEnabled,
  isDelegatedPrompt,
  mintDelegationMarker,
  verifyDelegatedPrompt,
} from "@/openappa/delegation";
import { openappaEncryptedChat } from "@/openappa/encrypted-chat";
import { driveDenialNote } from "@/openappa/google-workspace";
import {
  GrokChildResumeRefusal,
  grokChildResumeSuffix,
} from "@/openappa/grok-child-resume";
import {
  GROK_OMITTED_TOOL_RESULT,
  GROK_REJECTED_CHILD_RETURN,
} from "@/openappa/grok-child-return";
import {
  askHitlReviewInForm,
  getHitlAskUserArguments,
  getHitlInspectableAskUserArguments,
  getHitlReview,
  BACKGROUND_CHILD_REVIEW_MESSAGE,
  getHitlReviewResult,
  HITL_QUESTION_TTL_MS,
  type HitlAnswerNotRecordedReason,
  type HitlReviewOutcome,
  hitlAnswerNotRecordedResult,
  hitlReviewAskedInForm,
  isHitlReviewOutcome,
  peekHitlDecision,
  recordHitlAnswerNotRecorded,
  recordHitlRuling,
  RUNTIME_REVIEW_PENDING_MESSAGE,
  renewHitlReview,
  resolveHitlInspectableAnswer,
  runtimeWorkspaceOfReview,
  sealHitlClosure,
} from "@/openappa/hitl-review";
import {
  HITL_INSPECT_LABEL,
  hitlReviewCardAnswer,
} from "@/openappa/hitl-review-overview";
import { NO_REMEDY_PLAN_HINT } from "@/openappa/no-remedy-plan-hint";
import { buildNoticeArguments, type RemedyExecution } from "@/openappa/notice";
import {
  PEER_PROOF_ARGUMENT,
  signPeerProof,
  stripPeerProofs,
} from "@/openappa/peer-claims";
import {
  policyArguments,
  previewAppToolTarget,
} from "@/openappa/policy-arguments";
import {
  receiptRefusalAction,
  refusalAction,
  refusalGuidance,
} from "@/openappa/refusal-outcome";
import {
  isObservedRead,
  RUNTIME_TOOL_PROOF_ARGUMENT,
  signRuntimeToolProof,
  stripRuntimeToolProofs,
} from "@/openappa/runtime-tool-claims";
import {
  type AppaChildReturnRecord,
  type AppaHostedCallDecision,
  type AppaParentDeferredReturnRecord,
  admitPeerMessage,
  approveSpawnReturn,
  ChildReturnLookupExceeded,
  callerUserId,
  closeHostLaunchedSpawn,
  cancelCalls,
  endChild,
  endChildTurn,
  endTurn,
  enterCapturedGuardrailsActivation,
  evaluateHostedToolCalls,
  evaluateToolCalls,
  isWellFormedAppaId,
  loadChildAddresses,
  loadChildRejections,
  loadChildReturns,
  loadDeferredReturn,
  loadParentDeferredReturns,
  notePrompt,
  type OpenAppaSession,
  processProxyResults,
  releaseHostLaunchedSpawn,
  returnSubagentValue,
  type SpawnReturnDeclaration,
  SpawnReturnNotReported,
  SpawnReturnRefused,
  SUBAGENT_TOOL,
  sendPeerMessage,
  type SpawnNaming,
  settleFanOutCall,
  sharedPolicy,
  startRuntimeChild,
  UNDELIVERABLE_RETURN_CONTRACT,
  withCapturedGuardrailsActivation,
} from "@/openappa/service";
import {
  advertiseSpawnReturnContractsOnWire,
  collectStrippedInlineSpawnCallIds,
  extractInlineSpawnReturn,
  NO_RETURN_SUBAGENT_COMPLETED,
  pickInlineSpawnReturnFields,
  restoreInlineSpawnReturnsOnWire,
  withInlineSpawnReturnFields,
  withoutInlineSpawnReturnFields,
} from "@/openappa/spawn-return-contract";
import {
  subagentChildSession,
  subagentReturnPrefix,
} from "@/openappa/subagent-binding";
import {
  stampToolCallId,
  withoutTrajectoryStamp,
} from "@/openappa/trajectory-stamp";
import {
  findUnenforcedCalls,
  isUnenforcedSession,
  observeUnenforcedSession,
  recordUnenforcedCalls,
  startedUnenforced,
  type UnenforcedCalls,
} from "@/openappa/unenforced";
import {
  type AppaWireFamily,
  appaWireFamily,
  collectIssuedNativeQuestionCallIds,
  type IssuedNativeQuestionOrigin,
  latestResponsesToolRound,
  providerWire,
  restoreDeferredNativeCalls,
  restoreIssuedNativeQuestionsOnWire,
} from "@/openappa/wire";
import { rememberYellSession } from "@/openappa/yell-session";
import type {
  LlmProxyBeforeModelContext,
  LlmProxyBufferedModelResponseContext,
  LlmProxyBufferedModelResponseOutcome,
  LlmProxyHostedToolCallsContext,
  LlmProxyHostedToolCallsOutcome,
  LlmProxyModelResponseContext,
  LlmProxyPlugin,
  LlmProxyRequestContext,
  LlmProxyRuntimeToolProof,
  LlmProxyToolCallAnnotation,
  LlmProxyToolCallsContext,
  LlmProxyToolCallsOutcome,
  LlmProxyToolResultsContext,
  LlmProxyToolResultsOutcome,
} from "@/proxy/plugins/registry";
import { normalizeToolCallsForPolicy } from "@/routes/proxy/llm-proxy-helpers";
import { collectDeclaredToolNames } from "@/routes/proxy/utils/declared-tool-names";
import type { ToolNameResolution } from "@/routes/proxy/utils/gateway-tool-names";
import { pendingExports } from "@/services/agent-runtime/pending-exports";
import {
  agentRunUrl,
  submittedRunNextStep,
} from "@/services/agent-runtime/run-handle";
import { callerHasCandidateRuntimeSubagents } from "@/services/agent-subagent-exclusions";
import { readGuardrailsV2Activation } from "@/services/guardrails-deployment";
import { ApiError, type CommonToolResult } from "@/types";
import type { InlineSpawnReturnFields } from "@/types/openappa-inline-spawn-return";
import type {
  RuntimeLaunchFailureReason,
  RuntimeLaunchOutcome,
} from "@/types/openappa-runtime-launch";
import { asRecord } from "@/utils/as-record";
import {
  claudeAskUserQuestionSupportsOptionPreview,
  claudeCodeNativeChildIds,
  claudeDesktopReviewQuestion,
  isClaudeCodeFamilyAdapter,
} from "./adapters/claude-code";
import {
  appendPeerMessageMarker,
  escapeRelayMarkup,
} from "./adapters/claude-code-relay";
import {
  type ClaudeSideRequest,
  claudeSideRequest,
  isClaudePendingResult,
} from "./adapters/claude-side-request";
import { copilotBackgroundLaunchAgentId } from "./adapters/copilot-cli";
import { labeledQuestionRuling } from "./adapters/native-question-ruling";
import { openCodeReviewQuestion } from "./adapters/opencode-review";
import {
  localToolName,
  nativeId,
  referencesChildTranscriptPath,
  resultText,
} from "./adapters/trajectory";
import { appaTrajectory } from "./session-identity";
import {
  APPA_CHILD_TRAJECTORY_RECEIPT,
  APPA_PLUGIN_TRUSTED_CONTEXT,
  APPA_WITHDRAWN_CHILD_RETURN,
  type AppaChildTrajectory,
  type AppaClientAdapter,
  type AppaMatchContext,
  type AppaPreflightRunToolArgs,
  type AppaRelayArrival,
  type AppaRelayMessage,
  type AppaRelayUnmatched,
  type AppaRetainedShape,
  type AppaSpawnModel,
  type AppaTrustedContext,
  type AskUserArguments,
  GROK_DEFERRED_TOOLS,
  type GrokDeferredToolRecovery,
  type NativeQuestionNoAnswer,
  type NativeQuestionReading,
} from "./types";
import {
  withCallerScope,
  withoutCallerScope,
  withoutRemedySections,
} from "./utils";
import { WireCallIds } from "./wire-call-ids";

type AppaPluginBinding = {
  /** The request continues a provider thread that holds the system prompt. */
  threadContinue: boolean;
  session: OpenAppaSession;
  profileId: string;
  identity: AppaTrustedContext["toolIdentity"];
  adapter: AppaClientAdapter | undefined;
  request: AppaTrustedContext["request"];
  requestBody: unknown;
  runtimeSessionId?: string;
  runtimeTaskId?: string;
  /** The request is an Agent Runtime run's own, not an in-process subagent's. */
  agentRuntimeRun?: true;
  sessionInitialized?: boolean;
  /** True when the model's response contained tool calls awaiting client execution. */
  turnOpen: boolean;
  /**
   * Background launches in this request's last tool round whose return has
   * not arrived, for a client that resumes the conversation when a child
   * finishes. A reply to this request does not end the turn while any is
   * counted.
   */
  pendingBackgroundSpawns: number;
  /** Ids of this request's results that answer their calls, read unfiltered. */
  answeredCallIds: string[];
  /** A Claude Code request beside its agent loop: its reply ends nothing. */
  sideRequest: ClaudeSideRequest | undefined;
  /** True on internal loopback Chat requests. */
  chat: boolean;
  /** Server-verified persisted conversations row ID when executing within UI Chat. */
  conversationId?: string;
  /**
   * A compaction request: a client's own, or the platform's summary request.
   * It never opens or ends a turn, never returns a child's result, and makes
   * no tool calls.
   */
  compaction: boolean;
  requestHeaders: IncomingHttpHeaders;
  /** A verified user-question result needs trusted workflow continuation. */
  requiresQuestionContinuation: boolean;
  /** A remedy notice requires an immediate control-tool call. */
  requiresRemedyContinuation: boolean;
  /** The ruling that continuation answers, recorded once the guidance goes out. */
  pendingRemedyContinuation?: RemedyContinuation;
  /** Offers whose first control call requested a native client review. */
  pendingHitlReviewOfferIds: string[];
  /** Verified native answers that must control the next model action. */
  nativeHitlRulings: RecordedNativeHitlRuling[];
  /** Offers whose native answer could not be read; asked again in a form. */
  unreadNativeAnswerOfferIds: string[];
  /** Offers whose native answer came after their review expired; staged again on request. */
  expiredNativeQuestionOfferIds: string[];
  /** The native id this request's children will report as their parent. */
  spawnerNativeId: string | undefined;
  /** Server-bound child metadata needed to correlate its terminal return. */
  child?: AppaChildTrajectory;
  /** True when the runtime bound this child to a fan-out spawn (`Workflow` / `AgentSwarm`). */
  fanOutChild?: boolean;
  /** Spawn call id resolved by the runtime at child start (including unmarked fan-out children). */
  resolvedSpawnCallId?: string;
  /** Child return contract for this request, injected before the provider call. */
  returnContract?: string;
  /**
   * Unscoped client session id for trajectory stamps. Captured before child
   * overlay so stamps never encode a minted parent:child id.
   */
  stampSessionId: string | undefined;
  /**
   * The calls of this request whose outcome the runtime did not see, because
   * enforcement was off: its results and its teammates' launches.
   */
  unenforcedCalls: UnenforcedCalls;
  /** Validated inline return contracts extracted from spawn call arguments. */
  inlineSpawnReturns: Map<string, SpawnReturnDeclaration>;
  /** Raw inline return fields stripped from native spawn call arguments. */
  strippedInlineSpawnFields: Map<string, InlineSpawnReturnFields>;
  /** Validation refusals for malformed inline spawn return contracts. */
  invalidInlineSpawnReturns: Map<string, string>;
  /** Deferred body carrier rewrites recorded during tool-result inspection and re-applied on provider requests. */
  deferredBodyRewrites: Array<{
    completion: AppaChildReturnCompletion;
    expectedSpawn: string | undefined;
    aliasNames: readonly string[];
    notice: string;
  }>;
  /** Fan-out task-notification rewrites recorded during tool-result inspection and re-applied on provider requests. */
  deferredFanOutRewrites: Array<
    | {
        kind: "discard";
        expectedSpawn: string;
      }
    | {
        kind: "deferred";
        expectedSpawn: string;
        notices: readonly string[];
      }
  >;
  /** Optional preflight schema check for `archestra__run_tool` third-party targets. */
  preflightRunToolArgs?: AppaPreflightRunToolArgs;
};

type AppaRequestShape = AppaRetainedShape &
  Pick<AppaPluginBinding, "requestHeaders" | "requestBody" | "threadContinue">;

/** A request of a governed session, seen while enforcement is off. */
type AppaPluginObserver = {
  session: OpenAppaSession;
  profileId: string;
  chat: boolean;
  adapter: AppaClientAdapter | undefined;
  identity: AppaTrustedContext["toolIdentity"];
  requestBody: unknown;
};

type NativeQuestionClaim = {
  /** The answer's own result id; answers without one are never claimed. */
  resultId: string;
  /** Exact server-issued native question, never recovered from client history. */
  askedQuestion?: string;
  offerIds?: string[];
  /** The card offered Inspect; its answers resolve inspection state. */
  inspectable?: boolean;
  /** The issued card carried the complete review in its input or preceding text. */
  reviewText?: boolean;
  /** The exact staged payload the card was issued from. */
  digest?: string;
};

type OrdinaryQuestionSource = {
  kind: "gateway" | "native";
  name: string;
  namespace?: string;
};

type StoredOrdinaryQuestion = AskUserArguments & {
  /** Additive so older replicas can still decode the cached question. */
  archestraQuestionSource?: OrdinaryQuestionSource;
};

type IssuedNativeQuestion = {
  askedQuestion?: string;
  id: string;
  name: string;
  offerIds: string[];
  inspectable?: boolean;
  reviewText?: boolean;
  digest?: string;
  source?: IssuedNativeQuestionOrigin;
};

type RecordedNativeHitlRuling = {
  offerId: string;
  ruling: "approve" | "deny" | "none";
  reviewedTool?: string;
  reviewedArguments?: string;
};

type ToolCall = LlmProxyToolCallsContext["toolCalls"][number];

export class AppaPluginArchestra implements LlmProxyPlugin {
  readonly id = "archestra.appa";
  readonly finalizesToolCalls = true;
  private readonly bindings = new WeakMap<object, AppaPluginBinding>();
  private readonly observers = new WeakMap<object, AppaPluginObserver>();
  /** The request shape the guidance inserted before the model reads. */
  private readonly requestShapes = new WeakMap<object, AppaRequestShape>();

  constructor(private readonly clientAdapters: readonly AppaClientAdapter[]) {}

  private async guardedSessionInit(
    context: LlmProxyRequestContext,
  ): Promise<void> {
    this.bindings.delete(context.resources);
    this.observers.delete(context.resources);
    this.requestShapes.delete(context.resources);
    const trustedContext = getTrustedContext(context.resources);
    if (!trustedContext) return;
    const enforcement = await enforcementFor(trustedContext);
    if (enforcement !== "active") {
      // A summary is no turn or child run of the session.
      if (!isSummaryRequest(trustedContext))
        await this.observe(context, trustedContext);
      return;
    }
    const chat = trustedContext.chatSource !== undefined;
    const teammateId = await correlatedClaudeTeammateId({
      adapters: this.clientAdapters,
      headers: context.headers,
      requestBody: context.requestBody,
      trustedContext,
    });
    const trajectory = appaTrajectory({
      adapters: this.clientAdapters,
      headers: context.headers,
      requestBody: context.requestBody,
      trustedContext: teammateId
        ? { ...trustedContext, claudeTeammateNativeId: teammateId }
        : trustedContext,
    });
    const binding: AppaPluginBinding = {
      // The Guardrails log names this agent beside each consult of the request.
      session: { ...trajectory.session, agent_id: trustedContext.profileId },
      profileId: trustedContext.profileId,
      identity: trustedContext.toolIdentity,
      adapter: trajectory.adapter,
      request: trustedContext.request,
      requestBody: context.requestBody,
      runtimeSessionId: trustedContext.runtimeSessionId,
      runtimeTaskId: trustedContext.runtimeTaskId,
      ...(trustedContext.agentRuntimeRun ? { agentRuntimeRun: true } : {}),
      turnOpen: false,
      pendingBackgroundSpawns: 0,
      answeredCallIds: [],
      sideRequest: isClaudeCodeFamilyAdapter(trajectory.adapter?.id)
        ? claudeSideRequest({
            body: context.requestBody,
            headers: context.headers,
            isOpeningTask: (prompt) => {
              const digest = trajectory.child?.lineage?.spawnPromptDigest;
              return digest !== undefined && isDelegatedPrompt(prompt, digest);
            },
          })
        : undefined,
      chat,
      conversationId:
        trustedContext.conversationId ??
        (chat &&
        !trajectory.session.parent_id &&
        UUID_IDENTIFIER_PATTERN.test(trajectory.session.session_id)
          ? trajectory.session.session_id
          : undefined),
      compaction:
        trustedContext.compaction === true || isSummaryRequest(trustedContext),
      threadContinue: trustedContext.thread === "continue",
      requestHeaders: context.headers,
      requiresQuestionContinuation: false,
      requiresRemedyContinuation: false,
      pendingHitlReviewOfferIds: [],
      nativeHitlRulings: [],
      unreadNativeAnswerOfferIds: [],
      expiredNativeQuestionOfferIds: [],
      spawnerNativeId: trajectory.adapter?.nativeConversationId(
        trajectory.matchContext,
      ),
      stampSessionId: tracesLineage(trustedContext.session, chat)
        ? clientSessionId(trustedContext.session.session_id)
        : undefined,
      unenforcedCalls: { reasons: new Map(), children: new Set() },
      inlineSpawnReturns: new Map(),
      strippedInlineSpawnFields: new Map(),
      invalidInlineSpawnReturns: new Map(),
      deferredBodyRewrites: [],
      deferredFanOutRewrites: [],
      preflightRunToolArgs: trustedContext.preflightRunToolArgs,
    };
    if (trajectory.child) {
      if (teammateId && trajectory.child.lineage) {
        trajectory.child.lineage.nativeConversationId =
          trajectory.adapter?.nativeConversationId(trajectory.matchContext);
      }
      binding.child = trajectory.child;
      await releaseHostLaunchedChildSpawn({
        binding,
        child: trajectory.child,
        matchContext: trajectory.matchContext,
        canonicalize: (call) => this.canonicalize(binding, call),
      });
      issueChildTrajectoryReceipt(
        context,
        binding.session,
        trajectory.child,
        binding.adapter?.id === "grok-build",
      );
    }
    this.bindings.set(context.resources, binding);
    if (!binding.compaction) this.requestShapes.set(context.resources, binding);
  }

  private async guardedToolResults(
    context: LlmProxyToolResultsContext,
  ): Promise<LlmProxyToolResultsOutcome | undefined> {
    const binding = this.bindings.get(context.resources);
    if (!binding) return;
    // A pending placeholder answers nothing: its call runs on, and its real
    // result is reported when it arrives. The model still reads it as sent.
    const answers = context.toolResults.filter(
      (result) => !isClaudePendingResult(result),
    );
    binding.answeredCallIds = answers.map((result) =>
      withoutTrajectoryStamp(result.id),
    );
    enterCapturedGuardrailsActivation("active");
    const completions = binding.request.childReturns?.completions ?? [];
    binding.unenforcedCalls = await findUnenforcedCalls({
      session: binding.session,
      childNativeIds: completions.flatMap((completion) =>
        completion.childNativeId ? [completion.childNativeId] : [],
      ),
      toolCallIds: [
        ...context.toolResults.map((result) => result.id),
        ...completions.flatMap((completion) => [
          ...(completion.spawnCallId ? [completion.spawnCallId] : []),
          ...(completion.envelopeId ? [completion.envelopeId] : []),
        ]),
        ...[
          ...(binding.adapter
            ?.teammateLaunches?.(binding.requestBody)
            ?.values() ?? []),
        ].map((launch) => launch.spawnCallId),
      ],
    });
    // The runtime never saw a call the model made while enforcement was off,
    // so OpenAPPA ignores its result: the result reaches the model as it is.
    const toolResults = answers.filter(
      (result) =>
        binding.unenforcedCalls.reasons.get(
          withoutTrajectoryStamp(result.id),
        ) !== "made",
    );
    const childResultUpdates: Record<string, string> = Object.create(null);
    const ordinaryResultUpdates: Record<string, string> = Object.create(null);
    const ordinary = binding.adapter?.nativeQuestion?.ordinaryResultFromAskUser;
    if (ordinary) {
      const questions = await cacheManager.getMany<StoredOrdinaryQuestion>(
        toolResults
          .filter(
            (answer) =>
              releasesUserQuestion(binding, answer) &&
              nativeQuestionName(binding, answer.name),
          )
          .flatMap((answer) => {
            const scope = { session: binding.session, id: answer.id };
            return [
              ordinaryQuestionPresentationCacheKey(scope),
              ordinaryQuestionCacheKey(scope),
            ];
          }),
      );
      for (const answer of toolResults) {
        if (
          !releasesUserQuestion(binding, answer) ||
          !nativeQuestionName(binding, answer.name)
        )
          continue;
        const scope = { session: binding.session, id: answer.id };
        const stored =
          questions.get(ordinaryQuestionPresentationCacheKey(scope)) ??
          questions.get(ordinaryQuestionCacheKey(scope));
        if (stored) {
          const texts = outputTexts(answer.content);
          const content = ordinary(
            {
              content:
                texts.length > 0
                  ? texts.join("\n")
                  : JSON.stringify(answer.content ?? null),
              isError: answer.isError,
            },
            stored,
          );
          ordinaryResultUpdates[answer.id] = ordinaryQuestionPresentation(
            content,
            stored.archestraQuestionSource,
            binding.adapter?.nativeQuestion?.toolName,
          );
        }
      }
    }
    const results = toolResults.map((result) => {
      const launch = binding.adapter?.normalizeChildLaunchResult?.(result);
      if (launch !== undefined) childResultUpdates[result.id] = launch;
      const content = launch ?? ordinaryResultUpdates[result.id];
      if (content === undefined) return result;
      return { ...result, content };
    });
    // A launch acknowledgment answers a spawn whose child runs on after it.
    const backgroundLaunches = new Set(
      Object.keys(childResultUpdates).map(withoutTrajectoryStamp),
    );
    const {
      singleSpawns: nativeDeferredReturns,
      fanOutSpawns: fanOutDeferredReturns,
    } = await deferredNativeSpawnReturns({
      binding,
      session: binding.session,
      results,
      backgroundLaunches,
    });
    const trustedContext = context.resources.get(
      APPA_PLUGIN_TRUSTED_CONTEXT,
    ) as AppaTrustedContext | undefined;
    const childReturns = await approveChildReturnCarriers({
      binding,
      results,
      backgroundLaunches,
      deferredSpawns: new Set(nativeDeferredReturns.keys()),
      translatedWire: !appaWireFamily(context.interactionType),
    });
    Object.assign(childResultUpdates, childReturns.updates);
    if (binding.adapter?.resumesForBackgroundReturns) {
      // Only a launch result in this request's last tool round holds the turn.
      // A later reply does not wait on it: a running child keeps its spawn open
      // by itself, and one that never reports must not hold the session.
      const answered = new Set(
        [...latestResponsesToolRound(binding.requestBody)].map((id) =>
          policyCallId(withoutTrajectoryStamp(id)),
        ),
      );
      binding.pendingBackgroundSpawns = [...backgroundLaunches].filter(
        (spawnCallId) =>
          answered.has(spawnCallId) &&
          !childReturns.settledSpawns.has(spawnCallId),
      ).length;
    }
    const governed = this.governedSession(binding);
    await admitRelayReports({
      binding,
      session: governed,
      results,
      updates: childResultUpdates,
    });
    await rewriteCodexListAgentsDeferrals({
      binding,
      session: governed,
      results,
      updates: childResultUpdates,
    });
    // Requests with results submit them even if this request declares no tools.
    // A root that declared nothing has nothing to submit. A bound child still
    // starts, so its return contract is delivered before inference.
    if (
      !governed.parent_id &&
      !binding.request.tools &&
      toolResults.length === 0 &&
      binding.request.declaredTools.length === 0
    ) {
      return;
    }
    assertUniqueNativeQuestionResultIds({
      binding,
      results: toolResults,
    });
    const verifiedNativeQuestionResults = await claimNativeQuestionResults({
      binding,
      results: toolResults,
    });
    const nativeAnswers = await recordNativeHitlRulings({
      binding,
      verifiedNativeQuestionResults,
    });
    binding.nativeHitlRulings = nativeAnswers.rulings;
    // An unread answer leaves its review pending. Its own guidance asks again.
    binding.unreadNativeAnswerOfferIds = nativeAnswers.unreadOfferIds;
    // An answer whose review expired, or that could not be read, is no
    // ruling. Its own guidance has the review staged again.
    binding.expiredNativeQuestionOfferIds = nativeAnswers.expiredOfferIds;
    // An inspect answer asks for the same card again. The instruction rides
    // the answer's own result text, so the request's earlier messages stay
    // byte-identical across turns.
    const continuedReviewUpdates: Record<string, string> = Object.create(null);
    for (const continuation of nativeAnswers.continued) {
      const instruction = continuedReviewInstruction({ binding, continuation });
      continuedReviewUpdates[continuation.resultId] = instruction;
      // The client re-sends this answer with every later request, and its
      // one-use claim is gone by then: the instruction it read must come from
      // here, byte-identical, or the model's earlier history changes. The
      // entry outlives the review, whose close deletes nothing here.
      try {
        await cacheManager.set(
          hitlReviewContinuationKey({
            session: governed,
            resultId: continuation.resultId,
          }),
          instruction,
          TimeInMs.Day,
        );
      } catch (err) {
        logger.warn({ err }, "OpenAPPA could not retain a review continuation");
      }
    }
    // Answers this request re-sends from its history read what they read when
    // they were answered: replaying never claims, rules, or opens an inspection.
    const replayedReviewUpdates = await replayedReviewContinuations({
      binding,
      results: toolResults,
      answered: continuedReviewUpdates,
    });
    binding.pendingHitlReviewOfferIds = await pendingNativeHitlOfferIds({
      binding,
      results: toolResults,
      resolvedOfferIds: new Set([
        ...binding.nativeHitlRulings.map((entry) => entry.offerId),
        ...nativeAnswers.unreadOfferIds,
        ...nativeAnswers.continued.map((entry) => entry.offerId),
        ...nativeAnswers.expiredOfferIds,
      ]),
    });
    // A handback's result and a message's delivery receipt are the client's
    // acknowledgements of calls the runtime already governed as crossings. A
    // child return that OpenAPPA ignores never reaches the runtime.
    await withholdUnrecordedPeerReads({
      binding,
      session: governed,
      results,
      updates: childResultUpdates,
    });
    const runtimeSpawns = await releasedRuntimeSpawns({
      binding,
      session: governed,
      toolResults,
    });
    const subagentReturns = await admitSubagentReturns({
      session: governed,
      spawnIds: runtimeSpawns,
    });
    const deferredReturns = new Map([
      ...(await loadDeferredReturns({
        session: governed,
        spawnIds: [...runtimeSpawns]
          .filter(
            ([id, spawn]) => spawn.defersReturn && !subagentReturns.has(id),
          )
          .map(([id]) => id),
        controlToolName:
          binding.request.tools?.control.name ??
          binding.request.historicalControl?.toolName,
      })),
      ...nativeDeferredReturns,
    ]);
    const runtimeLaunches = await OpenAppaSpawnCorrelationModel.runtimeLaunches(
      {
        organizationId: governed.organization_id,
        callerId: governed.caller_id,
        sessionId: governed.session_id,
        toolCallIds: [...runtimeSpawns.keys()],
      },
    );
    // An undeclared call or one whose annotator gave no answer never ran, and
    // the runtime has no record of it. Restore the host-held notice instead of
    // accepting client text or ruling on it as an executed call.
    const unansweredNotices = new Map<string, string>();
    for (const answer of results) {
      const notice = await cacheManager.get<string>(
        unansweredNoticeKey({ session: governed, callId: answer.id }),
      );
      if (typeof notice === "string") unansweredNotices.set(answer.id, notice);
    }
    // The runtime withholds the output of a spawn that failed or of a detached
    // background runtime launch whose open dispatch must close before an
    // ephemeral child trajectory ends via endChild. What the gateway recorded
    // about the launch is host-authored metadata, not child output, so restore it.
    // An in-process subagent is such a child too: it returns by its spawn call
    // as a runtime workspace does, but its errand ends with its answer, and
    // that answer cannot cross while the launch it made is still open. Only a
    // run's own workspace lives on to read what the run it started returns.
    const settlesDetachedRuntimeLaunches =
      Boolean(governed.parent_id) &&
      !(
        binding.agentRuntimeRun &&
        binding.runtimeSessionId === governed.session_id
      );
    const preservedLaunchResults: Record<string, string> = {};
    const nonHandbackResults = results
      .filter(
        (result) =>
          !binding.adapter?.isChildHandbackTool?.(result.name) &&
          !binding.adapter?.isRelayTool?.(result.name, result.namespace) &&
          !isPeerInboxResult(binding, result.name, result.namespace) &&
          !childReturns.ignored.has(result.id) &&
          !childReturns.omitted.has(result.id) &&
          !unansweredNotices.has(result.id),
      )
      // An answer to an issued question is recognized as the very result the
      // client sent, so a result nothing rewrote goes on as that object.
      .map((result) => {
        const subagentReturn = subagentReturns.get(
          withoutTrajectoryStamp(result.id),
        );
        const delivered =
          subagentReturn ??
          deferredReturns.get(withoutTrajectoryStamp(result.id));
        if (delivered !== undefined) {
          childResultUpdates[result.id] = delivered;
          return { ...result, content: delivered };
        }
        if (runtimeSpawns.has(withoutTrajectoryStamp(result.id))) {
          const launch = runtimeLaunches.get(withoutTrajectoryStamp(result.id));
          const content = runtimeLaunchResult(
            launch,
            runtimeSpawns.get(withoutTrajectoryStamp(result.id))?.delegation ===
              true,
          );
          childResultUpdates[result.id] = content;
          if (
            launch?.kind === "failed" ||
            (settlesDetachedRuntimeLaunches && launch?.kind === "launched")
          ) {
            preservedLaunchResults[result.id] = content;
          }
          return { ...result, content };
        }
        const content = childResultUpdates[result.id];
        return content === undefined ? result : { ...result, content };
      });
    const failedSpawn = (answer: CommonToolResult) => {
      logFailedSpawn(governed, answer);
      return "failed" as const;
    };
    const result = await processProxyResults({
      session: governed,
      results: nonHandbackResults,
      canonicalize: (name: string, namespace?: string) =>
        this.canonicalize(binding, { name, namespace }),
      isUserQuestion: (answer) => isUserQuestionResult({ binding, answer }),
      classifySpawnResult: (answer) => {
        // Recorded above as the spawn's result: nothing more to approve.
        if (
          subagentReturns.has(withoutTrajectoryStamp(answer.id)) ||
          deferredReturns.has(withoutTrajectoryStamp(answer.id))
        ) {
          return "pending";
        }
        if (runtimeSpawns.has(withoutTrajectoryStamp(answer.id))) {
          const launch = runtimeLaunches.get(withoutTrajectoryStamp(answer.id));
          if (launch) {
            return launch.kind === "launched"
              ? settlesDetachedRuntimeLaunches
                ? "detached"
                : "pending"
              : "failed";
          }
          return answer.isError ? failedSpawn(answer) : "pending";
        }
        if (isInheritedInFlightParentSpawnResult(binding, governed, answer)) {
          return "pending";
        }
        if (
          !binding.adapter?.isSpawnTool(
            answer.name,
            answer.namespace,
            answer.arguments,
          )
        )
          return undefined;
        if (binding.request.restoredNoticeCallIds?.has(answer.id))
          return "pending";
        if (
          binding.adapter.isFanOutSpawnTool?.(answer.name, answer.namespace) ===
          true
        ) {
          return undefined;
        }
        if (childReturns.failedSpawns.has(answer.id)) return "failed";
        return (
          binding.adapter.classifySpawnResult?.(answer) ??
          (answer.isError ? failedSpawn(answer) : "pending")
        );
      },
      settleFanOut: (answer) =>
        binding.adapter?.settlesFanOutOnResult?.(
          answer.name,
          answer.namespace,
        ) === true,
      controlToolName:
        binding.request.tools?.control.name ??
        binding.request.historicalControl?.toolName,
      isVerifiedChildReturn: (answer) =>
        Object.hasOwn(childReturns.updates, answer.id),
      isControlResult: (answer) => isOwnControlResult(binding, answer),
      pendingReviewResult: (answer) => pendingReviewResult(binding, answer),
      trustedChat: binding.chat,
      deliverReturnContract: (text) => {
        binding.returnContract = text;
      },
      lineage: binding.child?.lineage,
    });
    if (result.fanOut) binding.fanOutChild = true;
    if (result.spawnCallId) binding.resolvedSpawnCallId = result.spawnCallId;
    for (const answer of results) {
      const fanOutNotice = fanOutDeferredReturns.get(
        withoutTrajectoryStamp(answer.id),
      );
      if (!fanOutNotice) continue;
      const settled = result.toolResultUpdates[answer.id];
      if (settled && (settled.denied || settled.code || settled.refused)) {
        continue;
      }
      const base =
        settled?.content ??
        (typeof answer.content === "string"
          ? answer.content
          : JSON.stringify(answer.content ?? ""));
      const trimmed = base.trim();
      const combined =
        trimmed === "" || trimmed === DEFERRED_CHILD_REPLY
          ? fanOutNotice
          : trimmed.includes(fanOutNotice)
            ? base
            : `${base}\n\n${fanOutNotice}`;
      result.toolResultUpdates[answer.id] = {
        content: combined,
        outputSource: "runtime",
      };
    }
    for (const id of childReturns.rejectedSpawns) {
      const settled = result.toolResultUpdates[id];
      // Specialize the runtime's generic failure status using the verified
      // rejection. It reports a retained ChildEnd rejection, not withheld
      // tool output. An unrecognized dispatch or a policy-denied call retains
      // its ruling.
      if (
        settled?.outputSource === "runtime" &&
        !settled.denied &&
        !settled.code
      ) {
        settled.content = childReturns.updates[id];
        delete settled.refused;
      }
    }
    for (const [id, notice] of unansweredNotices) {
      result.toolResultUpdates[id] = {
        content: notice,
        outputSource: "runtime",
        denied: true,
      };
    }
    const carriedKeys = toolResults.map((answer) =>
      carriedRulingKey({
        session: this.governedSession(binding),
        callId: answer.id,
      }),
    );
    const carriedRulings = binding.adapter?.answersUndeclaredCalls
      ? await cacheManager.getMany<string>(carriedKeys)
      : new Map<AllowedCacheKey, string>();
    for (const [index, answer] of toolResults.entries()) {
      // Read, not consumed: the client sends this result on every later
      // request, and the model must read the same text each time.
      const ruling = await cacheManager.get<string>(
        notLoadedRulingKey({
          session: this.governedSession(binding),
          callId: answer.id,
        }),
      );
      if (ruling !== undefined && ruling !== null) {
        result.toolResultUpdates[answer.id] = {
          content: ruling,
          outputSource: "runtime",
          denied: true,
        };
      }
      const approved = result.toolResultUpdates[answer.id];
      if (approved?.denied) {
        const clarification = await cacheManager.get<string>(
          deniedCallClarificationKey({
            session: this.governedSession(binding),
            callId: answer.id,
          }),
        );
        if (clarification) approved.content += clarification;
        approved.content += refusalGuidance(
          refusalAction({
            outcome: approved.outcome,
            offers: approved.offers,
            review: approved.review,
          }),
        );
      }
      // Already complete, and with no plan this client could act on.
      const carried = carriedRulings.get(carriedKeys[index]);
      if (typeof carried === "string")
        result.toolResultUpdates[answer.id] = {
          content: carried,
          outputSource: "runtime",
          denied: true,
          offers: [],
        };
    }
    // After the proxy's own answers replace the runtime's, so a call the proxy
    // answered itself is not counted. `laterResults` is 0 for the request's
    // last tool result and above 0 for one the client replays from earlier in
    // its history. One line per request: a client replays the same results on
    // every request.
    const unreleased = context.toolResults.flatMap((answer, index) => {
      const update = result.toolResultUpdates[answer.id];
      return update?.code === "unreleased_call"
        ? [
            {
              callId: answer.id,
              tool: answer.name,
              unreleased: update.unreleased,
              laterResults: context.toolResults.length - 1 - index,
            },
          ]
        : [];
    });
    if (unreleased.length > 0) {
      logger.info(
        {
          sessionId: governed.session_id,
          callerId: governed.caller_id,
          parentId: governed.parent_id,
          thread: trustedContext?.thread ?? "none",
          count: unreleased.length,
          results: unreleased,
        },
        "OpenAPPA has no record of releasing the calls these tool results answer",
      );
    }
    binding.pendingRemedyContinuation = await hasRemedyOfferResult({
      binding,
      session: this.governedSession(binding),
      interactionType: context.interactionType,
      results: toolResults,
      toolResultUpdates: result.toolResultUpdates,
      verifiedNativeQuestionResults,
    });
    binding.requiresRemedyContinuation =
      binding.pendingRemedyContinuation !== undefined;
    // A spawn the runtime closed as never started also reads the client's own
    // error, such as an unknown subagent type, so the model can correct the
    // call. No subagent ran, so that text is the client's alone. It is added
    // after remedy detection, which must read only the runtime's ruling.
    const reporter = binding.adapter?.spawnErrorReporter;
    for (const answer of toolResults) {
      const settled = result.toolResultUpdates[answer.id];
      const error = resultText(answer.content)?.trim();
      if (
        reporter &&
        answer.isError === true &&
        binding.adapter?.isSpawnTool(
          answer.name,
          answer.namespace,
          answer.arguments,
        ) &&
        error &&
        settled?.reason?.startsWith(SPAWN_NEVER_STARTED)
      )
        settled.content += `\n${reporter} reported: ${truncateCharsWithEllipsis(error, 500)}`;
    }
    if (result.returnContract) {
      binding.returnContract = result.returnContract;
    }
    binding.sessionInitialized = true;
    const waitTool = binding.adapter?.pendingServersTool;
    const searchTool = binding.adapter?.gatewayToolsSearch?.(
      archestraMcpBranding.serverName,
    ).name;
    // A wait or catalog search can carry the ruling on a different call.
    // Explain that substitution rather than presenting it as a denied search.
    const carriedDenials = new Map(
      toolResults.flatMap((answer) =>
        (answer.name === waitTool || answer.name === searchTool) &&
        !answer.namespace &&
        result.toolResultUpdates[answer.id]?.denied &&
        !binding.request.restoredNoticeCallIds?.has(answer.id)
          ? [[answer.id, answer] as const]
          : [],
      ),
    );
    const toolResultUpdates = {
      ...ordinaryResultUpdates,
      ...childResultUpdates,
      ...Object.fromEntries(
        Object.entries(result.toolResultUpdates).map(([id, result]) => {
          const wait = carriedDenials.get(id);
          return [
            id,
            wait
              ? `[appa] OpenAPPA sent this ${wait.name} call in place of the tool call you made. Your call did not run. The remedy tools were still loading, so the client ${wait.name === searchTool ? "searched for them" : "waited for them"}.${waitFailure(wait)} The ruling on your call follows.\n\n${result.content}`
              : result.content,
          ];
        }),
      ),
      ...preservedLaunchResults,
      // Inspect answers are the platform's own instruction to re-ask for the
      // same card; they replace the client's answer text entirely.
      ...continuedReviewUpdates,
      ...replayedReviewUpdates,
      // Over the runtime's answer too: a receipt is sticky, and one an earlier
      // request left for this call may carry what is withheld now.
      ...Object.fromEntries(
        [...childReturns.withheld].map((id) => [id, WITHHELD_CHILD_RETURN]),
      ),
    };
    if (
      binding.adapter &&
      !binding.chat &&
      toolResults.some(
        (answer) =>
          !Object.hasOwn(toolResultUpdates, answer.id) &&
          isUserQuestionResult({
            binding,
            answer,
          }),
      )
    ) {
      binding.requiresQuestionContinuation = true;
    }
    return {
      // Use runtime-approved output for tool results.
      toolResultUpdates,
    };
  }

  private async guardedBeforeModel(
    context: LlmProxyBeforeModelContext,
  ): Promise<void> {
    const binding = this.bindings.get(context.resources);
    if (binding) enterCapturedGuardrailsActivation("active");
    binding?.adapter?.stripCarrierMetadata(context.request);
    stripPeerProofs(context.request);
    stripRuntimeToolProofs(context.request);
    // A compaction summarizes the history, so an unchecked message would
    // survive into the summary: messages are admitted before either turn.
    if (binding) {
      if (!binding.compaction) {
        advertiseSpawnReturnContractsOnWire({
          body: context.request,
          isSpawnTool: (name, namespace) =>
            isAdvertisedSpawnDeclaration({
              binding,
              name,
              namespace,
              resolution: this.resolution(binding),
            }),
          isFanOutSpawnTool: (name, namespace) =>
            !(
              binding.request.tools?.platformToolNames?.has(name) === true ||
              binding.identity.attestationOf(name, namespace) !== undefined
            ) &&
            binding.adapter?.classifyToolName(name, namespace) === "local" &&
            binding.adapter.isFanOutSpawnTool?.(name, namespace) === true,
        });
      }
      if (binding.session.parent_id && !binding.sessionInitialized) {
        const started = await startRuntimeChild({
          session: this.governedSession(binding),
          spawnCallId: binding.child?.lineage?.spawnCallId,
          childNativeId: binding.child?.lineage?.childNativeId,
          fanOut: binding.child?.lineage?.fanOut,
        });
        binding.returnContract = started.contract ?? binding.returnContract;
        if (started.fanOut) binding.fanOutChild = true;
        if (started.spawnCallId) {
          binding.resolvedSpawnCallId = started.spawnCallId;
        }
        binding.sessionInitialized = true;
      }
      // A runtime or bound subagent got its contract in its task; a wire the
      // proxy cannot write guidance into keeps it there.
      const contractInTask =
        binding.runtimeSessionId === binding.session.session_id &&
        !appaWireFamily(context.interactionType);
      if (
        binding.returnContract &&
        !binding.threadContinue &&
        !contractInTask
      ) {
        deliverReturnContract({
          request: context.request,
          interactionType: context.interactionType,
          contract: binding.returnContract,
        });
      }
      if (binding.adapter?.id === "grok-build" && binding.session.parent_id) {
        const nativeId = binding.adapter.extractSessionIdentity?.({
          headers: context.headers,
          requestBody: binding.requestBody,
        })?.sessionId;
        if (nativeId)
          await OpenAppaSessionModel.retainGrokChildIdentity({
            organizationId: binding.session.organization_id,
            callerId: binding.session.caller_id,
            parentId: binding.session.parent_id,
            childSessionId: binding.session.session_id,
            nativeId,
          });
      }
      for (const rewrite of binding.deferredFanOutRewrites) {
        if (rewrite.kind === "discard") {
          discardTaskNotificationResult(context.request, rewrite.expectedSpawn);
        } else {
          deliverTaskNotificationDeferrals(
            context.request,
            rewrite.expectedSpawn,
            rewrite.notices,
          );
        }
      }
      for (const rewrite of binding.deferredBodyRewrites) {
        rewriteDeferredBodyCompletion({
          requestBody: context.request,
          completion: rewrite.completion,
          expectedSpawn: rewrite.expectedSpawn,
          aliasNames: rewrite.aliasNames,
          notice: rewrite.notice,
        });
      }
      await admitRelayArrivals({
        binding,
        session: this.governedSession(binding),
        request: context.request,
      });
      if (binding.runtimeSessionId === binding.session.session_id) {
        // A runtime has no tool call open here: its results are in and its
        // next calls are not out. Files its parent pinned while it was busy
        // can cross now.
        await pendingExports.drain(this.governedSession(binding));
      }
    }
    if (binding?.compaction) return;
    if (
      binding?.adapter?.id === "grok-build" &&
      !grokUsesDirectGatewayTools(binding)
    ) {
      insertRequestGuidance({
        request: context.request,
        interactionType: context.interactionType,
        guidance:
          "Grok MCP tools are deferred. Native tools already declared in this request, such as write, are callable directly; search_tool searches MCP tools only. Call native tools by their declared names; do not search for a native tool or use use_tool to invoke it. Use native search_tool to find MCP entry points, then call use_tool with the complete returned tool_name and matching tool_input. Reuse a discovered entry point and its schema from this conversation instead of searching for it again. Copy catalog names unchanged, including their server prefix and encoded characters. A catalog lookup only discovers tools: it does not execute a remedy, declare a child return, or authorize a call. Execute the discovered return-declaration tool before spawning, and wait for its successful result. The gateway's search_tools is a separate search: its toolName results are targets for the gateway's run_tool. Discover that run_tool entry point with native search_tool and call it through use_tool, putting the returned toolName in tool_input.tool_name and its arguments in tool_input.tool_args. Do not pass a search_tools toolName directly as a Grok catalog name. Remedy and approval tools must use their own discovered entry points directly. When a ruling already supplies an offer and plan, use them without another get_remedy_plans call. After authorization, retry the exact native tool and arguments named in the authorization: do not substitute search_replace for write, or use a shell command or another dispatcher.",
        onContinue: binding.threadContinue ? "skip" : undefined,
      });
    }
    insertGovernedGuidance(context, this.requestShapes.get(context.resources));
    if (binding && binding.unreadNativeAnswerOfferIds.length > 0) {
      const offerIds = binding.unreadNativeAnswerOfferIds;
      binding.unreadNativeAnswerOfferIds = [];
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        guidance: unreadNativeAnswerGuidance(offerIds),
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
      requireCodexToolCall({ binding, context });
    }
    if (binding && binding.expiredNativeQuestionOfferIds.length > 0) {
      const offerIds = binding.expiredNativeQuestionOfferIds;
      binding.expiredNativeQuestionOfferIds = [];
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        guidance: expiredNativeQuestionGuidance(offerIds),
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
      requireCodexToolCall({ binding, context });
    }
    if (binding && binding.pendingHitlReviewOfferIds.length > 0) {
      const offerIds = binding.pendingHitlReviewOfferIds;
      binding.pendingHitlReviewOfferIds = [];
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        guidance: hitlQuestionGuidance(offerIds),
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
      requireCodexToolCall({ binding, context });
    }
    if (binding?.requiresRemedyContinuation) {
      binding.requiresRemedyContinuation = false;
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        guidance: REMEDY_OFFER_CONTINUATION_GUIDANCE,
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
      requireCodexToolCall({ binding, context });
      const delivered = binding.pendingRemedyContinuation;
      binding.pendingRemedyContinuation = undefined;
      if (delivered) {
        await recordRemedyContinuation({
          session: this.governedSession(binding),
          continuation: delivered,
        });
      }
    }
    if (binding && binding.nativeHitlRulings.length > 0) {
      const rulings = binding.nativeHitlRulings;
      binding.requiresQuestionContinuation = false;
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        guidance: hitlDecisionGuidance(rulings),
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
      if (rulings.some((entry) => entry.ruling === "approve")) {
        requireCodexToolCall({ binding, context });
      }
    }
    if (binding?.requiresQuestionContinuation) {
      appendQuestionContinuation({
        request: context.request,
        interactionType: context.interactionType,
        onContinue: binding.threadContinue ? "turn" : undefined,
      });
    }
    if (!binding || (!binding.request.tools && !binding.session.parent_id))
      return;
    if (!binding.request.promptOperationId) {
      // Tool-result requests continue the active turn without a new prompt.
      return;
    }
    const session = this.governedSession(binding);
    await notePrompt(
      session,
      binding.request.promptOperationId,
      binding.child?.lineage,
    );
  }

  private async guardedPrepareToolCalls(
    context: LlmProxyToolCallsContext,
  ): Promise<LlmProxyToolCallsOutcome | undefined> {
    const binding = this.bindings.get(context.resources);
    if (!binding) return;
    enterCapturedGuardrailsActivation("active");
    const strippedInline = consumeInlineSpawnReturns({
      binding,
      calls: context.toolCalls,
      resolution: this.resolution(binding),
    });
    const tools = binding.request.tools;
    // Ordinary questions are identified by their actual client call/result
    // frames. Only a pending review needs a proxy-issued, one-use binding.
    if (!tools) {
      return strippedInline.changed
        ? { decision: "allow", toolCalls: [...strippedInline.calls] }
        : undefined;
    }
    const illegalSpawn = unsupportedNativeSpawn(binding, strippedInline.calls);
    if (illegalSpawn) {
      const message = illegalSpawnFeedback(illegalSpawn);
      return {
        decision: "refuse",
        refusal: {
          refusalMessage: message,
          contentMessage: message,
          reason: "openappa_invalid_spawn_arguments",
          blockedToolName: illegalSpawn.name,
          blockedToolId: illegalSpawn.id,
          toolInput: { rejectedFields: illegalSpawn.fields },
          allToolCallNames: context.toolCalls.map((call) => call.name),
        },
      };
    }
    // Restore before host validation; finalization may only append the child
    // receipt, never change the arguments the other policies already checked.
    let incomingToolCalls = restoreAuthorizedSpawnRetry({
      calls: strippedInline.calls,
      requestBody: binding.requestBody,
      isSpawn: (name, namespace, args) =>
        binding.adapter?.isSpawnTool(name, namespace, args) === true,
    });
    let changed =
      strippedInline.changed || incomingToolCalls !== strippedInline.calls;
    if (binding.nativeHitlRulings.length > 0) {
      const blocked = context.toolCalls[0];
      if (!blocked) return;
      const rejected = binding.nativeHitlRulings.filter(
        (entry) => entry.ruling !== "approve",
      );
      // A preview is ruled as the app tool it runs, so its denial is matched there.
      const targets = await Promise.all(
        incomingToolCalls.map(async (call) => {
          const [target] = normalizeToolCallsForPolicy(
            [call],
            this.resolution(binding),
          );
          const preview = await previewAppToolTarget(target).catch(
            () => target,
          );
          return "refusal" in preview ? target : preview;
        }),
      );
      const rejectedCall = incomingToolCalls.find((call, index) => {
        const target = targets[index];
        return rejected.some((entry) => {
          if (
            isSpecialToolMember(binding, call, "control") &&
            toolInputOf(call.arguments).offer_id === entry.offerId
          )
            return true;
          // An incomplete server-issued review cannot identify an independent
          // action safely. Otherwise only the exact reviewed action is blocked.
          if (!entry.reviewedTool) return true;
          if (target.toolCallName !== entry.reviewedTool) return false;
          if (!entry.reviewedArguments) return true;
          try {
            return isDeepStrictEqual(
              policyArguments(
                target.toolCallName,
                JSON.parse(target.toolCallArgs),
              ),
              JSON.parse(entry.reviewedArguments),
            );
          } catch {
            return true;
          }
        });
      });
      if (rejectedCall) {
        const message =
          "The human did not approve this OpenAPPA review. Keep the dependent tool call blocked.";
        return {
          decision: "refuse",
          refusal: {
            refusalMessage: message,
            contentMessage: message,
            reason: "openappa_hitl_not_approved",
            blockedToolName: rejectedCall.name,
            blockedToolId: rejectedCall.id,
            toolInput: toolInputOf(rejectedCall.arguments),
            allToolCallNames: context.toolCalls.map((call) => call.name),
          },
        };
      }
      const approvedRulings = binding.nativeHitlRulings.filter(
        (entry) => entry.ruling === "approve",
      );
      if (approvedRulings.length > 0) {
        if (approvedRulings.length !== 1) {
          const message = "Complete one approved OpenAPPA offer at a time.";
          return {
            decision: "refuse",
            refusal: {
              refusalMessage: message,
              contentMessage: message,
              reason: "openappa_hitl_offer_count",
              blockedToolName: blocked.name,
              blockedToolId: blocked.id,
              toolInput: toolInputOf(blocked.arguments),
              allToolCallNames: context.toolCalls.map((call) => call.name),
            },
          };
        }
        const approved = approvedRulings[0];
        const pending = await getHitlReview({
          session: binding.session,
          offerId: approved.offerId,
        });
        if (!pending?.remedyArguments) {
          const message =
            "The approved OpenAPPA review is no longer available. Keep the tool call blocked.";
          return {
            decision: "refuse",
            refusal: {
              refusalMessage: message,
              contentMessage: message,
              reason: "openappa_hitl_review_missing",
              blockedToolName: blocked.name,
              blockedToolId: blocked.id,
              toolInput: toolInputOf(blocked.arguments),
              allToolCallNames: context.toolCalls.map((call) => call.name),
            },
          };
        }
        incomingToolCalls = [
          {
            id: blocked.id,
            name: tools.control.name,
            ...(tools.control.namespace
              ? { namespace: tools.control.namespace }
              : {}),
            arguments: JSON.stringify(pending.remedyArguments),
          },
        ];
        binding.nativeHitlRulings = [];
        changed = true;
      }
    }
    const claimedOfferIds = new Set<string>();
    const issuedNativeQuestions: IssuedNativeQuestion[] = [];
    const toolCalls: Array<(typeof context.toolCalls)[number]> = [];
    for (const call of incomingToolCalls) {
      // The declared control tool itself, in its own namespace: a same-named
      // tool of another server gets no receipt. The acting run always comes
      // from this request, never from an offer in replayed history.
      if (isSpecialToolMember(binding, call, "control")) {
        const stamped = stampControlExecution(call, binding.session);
        changed ||= stamped !== call;
        toolCalls.push(stamped);
        continue;
      }
      let prepared = call;
      let offerIds: string[] = [];
      let askedInForm = false;
      let reviewText: string | undefined;
      let inspectableReview = false;
      let reviewDigest: string | undefined;
      let askedQuestion: string | undefined;
      let originalAskUserCall:
        | Omit<IssuedNativeQuestionOrigin, "nativeName">
        | undefined;
      if (
        isSpecialToolMember(binding, call, "askUser") &&
        archestraMcpBranding.getToolShortName(
          this.canonicalize(binding, call),
        ) === TOOL_ASK_USER_SHORT_NAME
      ) {
        const rawAskUserArgs = argumentRecordOf(call.arguments);
        if (rawAskUserArgs) {
          originalAskUserCall = {
            originalName: call.name,
            ...(call.namespace ? { originalNamespace: call.namespace } : {}),
            originalArguments: withoutStampedArguments({
              tool: TOOL_ASK_USER_SHORT_NAME,
              args: rawAskUserArgs,
            }),
          };
        }
        const stamped = stampAskUserTrajectory(
          call,
          binding.session,
          claimedOfferIds,
        );
        prepared = stamped.call;
        offerIds = stamped.offerIds;
        // A review whose native answer could not be read stays on the gateway,
        // whose form returns the choice as data; it never offers Inspect.
        askedInForm =
          offerIds.length > 0 &&
          (await hitlReviewAskedInForm({ session: binding.session, offerIds }));
        if (
          offerIds.length > 0 &&
          (await runtimeWorkspaceOfReview(binding.session))
        ) {
          // A run's review is answered on its run page, never through its
          // client. The gateway tells the model so.
          toolCalls.push(prepared);
          changed ||= prepared !== call;
          continue;
        }
        const canonical = await canonicalizeHitlAskUserCall({
          binding,
          call: prepared,
          offerIds,
          inspectable:
            !askedInForm &&
            inspectsNatively(binding, context.canShowToolCallReview === true),
        });
        if (canonical.invalidOfferCount || canonical.reviewUnavailable) {
          const message = (() => {
            switch (canonical.reviewUnavailable) {
              case "decided":
                return "This approval review was already decided, and its remedy's result is still pending. There is nothing to approve again.";
              case "closed":
                return "This approval review was closed without a ruling, so no permission was granted. There is nothing to approve here.";
              case "gone":
                return "The pending approval review changed or expired before its card could be issued. Request the current review again; no permission was granted.";
              case undefined:
                return "Submit each pending OpenAPPA HITL offer in a separate ask_user call.";
            }
          })();
          return {
            decision: "refuse",
            refusal: {
              refusalMessage: message,
              contentMessage: message,
              reason: canonical.reviewUnavailable
                ? "openappa_hitl_review_unavailable"
                : "openappa_hitl_offer_count",
              blockedToolName: call.name,
              blockedToolId: call.id,
              toolInput: toolInputOf(call.arguments),
              allToolCallNames: context.toolCalls.map((item) => item.name),
            },
          };
        }
        prepared = canonical.call;
        offerIds = canonical.offerIds;
        reviewText = canonical.reviewText;
        inspectableReview = canonical.inspectable === true;
        reviewDigest = canonical.digest;
        askedQuestion = canonical.askedQuestion;
        changed ||= prepared !== call;
      }
      // Before any policy sees it: the call the policies rule on is the one
      // the client will run.
      const nativeQuestion = askedInForm
        ? prepared
        : await this.asNativeQuestion(binding, prepared, offerIds.length > 0);
      changed ||= nativeQuestion !== prepared;
      prepared = nativeQuestion;
      const issued =
        offerIds.length > 0
          ? withNativeQuestionId(binding, prepared)
          : undefined;
      if (issued) {
        prepared = issued.call;
        // Claude's complete review precedes the card as assistant text.
        // OpenCode-family clients carry it in the bound question input instead.
        if (reviewText && isClaudeCodeFamilyAdapter(binding.adapter?.id))
          prepared = { ...prepared, reviewDetails: reviewText };
        issuedNativeQuestions.push({
          ...issued.question,
          offerIds,
          ...(inspectableReview ? { inspectable: true } : {}),
          ...(reviewDigest ? { digest: reviewDigest } : {}),
          ...(askedQuestion ? { askedQuestion } : {}),
          ...(reviewText ? { reviewText: true } : {}),
          ...(originalAskUserCall
            ? {
                source: {
                  nativeName: issued.question.name,
                  ...originalAskUserCall,
                },
              }
            : {}),
        });
        changed = true;
      }
      toolCalls.push(prepared);
    }
    await rememberNativeQuestions(binding, issuedNativeQuestions);
    if (changed) return { decision: "allow", toolCalls };
  }

  governsHostedToolCalls(context: LlmProxyRequestContext): boolean {
    return this.bindings.get(context.resources)?.request.tools !== undefined;
  }

  private async guardedHostedToolCalls(
    context: LlmProxyHostedToolCallsContext,
  ): Promise<LlmProxyHostedToolCallsOutcome | undefined> {
    const binding = this.bindings.get(context.resources);
    const tools = binding?.request.tools;
    if (!binding || !tools) return;
    enterCapturedGuardrailsActivation("active");
    const calls = [...context.hostedToolCalls];
    const decisions = await withCapturedGuardrailsActivation("active", () =>
      evaluateHostedToolCalls(this.governedSession(binding), calls, {
        ...this.resolution(binding),
        control: tools.control,
        lineage: binding.child?.lineage,
      }),
    );
    const held = calls.flatMap((call, index) => {
      const decision: AppaHostedCallDecision = decisions[index];
      return decision.kind === "hold" ? [{ call, ...decision }] : [];
    });
    // A notice an earlier refusal of an id left must not answer for the call now
    // decided under it.
    await forgetSupersededRulings(
      this.governedSession(binding),
      calls.map((call, index) => {
        const decision: AppaHostedCallDecision = decisions[index];
        return {
          callId: call.id,
          keepsNotice:
            decision.kind === "hold" && decision.proxyNotice === true,
        };
      }),
    );
    if (held.length === 0) return { decision: "release" };
    // As for a proposed call, the runtime holds no record of a call refused
    // before any ruling, so the notice's result is answered from here.
    for (const { call, feedback, proxyNotice } of held)
      if (proxyNotice)
        await retainUnansweredNotice({
          session: this.governedSession(binding),
          callId: call.id,
          notice: feedback,
        });
    // The client must run the notices, so the turn stays open.
    binding.turnOpen = true;
    const notices = held.map(({ call, feedback }) => ({
      id: call.id,
      name: tools.notice.name,
      ...(tools.notice.namespace ? { namespace: tools.notice.namespace } : {}),
      arguments: JSON.stringify(
        buildNoticeArguments({
          id: call.id,
          tool: call.name,
          arguments: call.arguments,
          result: feedback,
        }),
      ),
    }));
    const stamp = trajectoryStamper(binding, context);
    return {
      decision: "hold",
      notices: stamp ? notices.map(stamp) : notices,
      blocked: held.map(({ call, feedback }) => ({
        id: call.id,
        name: call.name,
        reason: feedback,
      })),
    };
  }

  private async guardedToolCalls(
    context: LlmProxyToolCallsContext,
  ): Promise<LlmProxyToolCallsOutcome | undefined> {
    const observer = this.observers.get(context.resources);
    if (observer) {
      // A call is signed only once the record that this session made it
      // exists: that record is what the gateway checks an observed proof by.
      const recorded = await recordObservedCalls(observer, context.toolCalls);
      return signObservedRuntimeCalls(observer, context.toolCalls, recorded);
    }
    const binding = this.bindings.get(context.resources);
    if (!binding) return;
    enterCapturedGuardrailsActivation("active");
    if (binding.compaction && context.toolCalls.length > 0) {
      throw new ApiError(
        503,
        "OpenAPPA rejected tool calls from a compaction response",
      );
    }
    const strippedInline = consumeInlineSpawnReturns({
      binding,
      calls: context.toolCalls,
      resolution: this.resolution(binding),
    });
    const calls = strippedInline.calls;
    const strippedInFinalizerIds = strippedInline.strippedIds;
    const invalidInlineSpawnCalls = new Map<string, string>();
    for (const call of calls) {
      const invalid = binding.invalidInlineSpawnReturns.get(
        recordedCallId(call.id),
      );
      if (invalid) invalidInlineSpawnCalls.set(call.id, invalid);
    }
    const unsupported = calls.find(
      (call) =>
        !binding.identity.attestationOf(call.name, call.namespace) &&
        binding.adapter?.classifyToolName(call.name, call.namespace) ===
          "local" &&
        binding.adapter.blockedToolReason?.(call.name, call.arguments),
    );
    if (unsupported) {
      const message =
        binding.adapter?.blockedToolReason?.(
          unsupported.name,
          unsupported.arguments,
        ) ?? "Unsupported native tool";
      return {
        decision: "refuse",
        refusal: {
          refusalMessage: message,
          contentMessage: message,
          reason: "openappa_unsupported_native_tool",
          blockedToolName: unsupported.name,
          blockedToolId: unsupported.id,
          toolInput: toolInputOf(unsupported.arguments),
          allToolCallNames: calls.map((call) => call.name),
        },
      };
    }
    const session = this.governedSession(binding);
    const handbackIds = new Set(
      binding.session.parent_id && binding.adapter?.isChildHandbackTool
        ? calls
            .filter((call) => binding.adapter?.isChildHandbackTool?.(call.name))
            .map((call) => call.id)
        : [],
    );
    // Children named by this trajectory mint under this request's own id: the
    // minted parent:child id for a child turn, the root id for a parent.
    const rootId = session.session_id;
    const blockedTranscriptCalls = new Set<string>();
    if (binding.adapter) {
      for (const call of calls) {
        if (blockedTranscriptCalls.has(call.id)) continue;
        // Native transcript files contain unchecked intermediate output, not
        // the child's admitted return. A correctly prefixed id is not proof
        // that reading those bytes is safe.
        if (
          !handbackIds.has(call.id) &&
          !binding.adapter.isSpawnTool(
            call.name,
            call.namespace,
            call.arguments,
          ) &&
          binding.adapter.childTranscriptPaths &&
          referencesChildTranscriptPath({
            arguments: call.arguments,
            pathPatterns: binding.adapter.childTranscriptPaths,
          })
        ) {
          blockedTranscriptCalls.add(call.id);
          continue;
        }
        protectNamedChildren({
          children: binding.adapter.namesChildren({
            rootId,
            arguments: call.arguments,
          }),
          rootId,
          spawn: binding.adapter.isSpawnTool(
            call.name,
            call.namespace,
            call.arguments,
          ),
        });
      }
    }
    const reusedNames = await refuseReusedTeammateNames({
      binding,
      calls: calls.filter(
        (call) =>
          !handbackIds.has(call.id) &&
          !blockedTranscriptCalls.has(call.id) &&
          !invalidInlineSpawnCalls.has(call.id),
      ),
      session,
    });
    const invalidRunToolCalls = await preflightInvalidRunToolCalls({
      binding,
      session,
      calls: calls.filter(
        (call) =>
          !handbackIds.has(call.id) &&
          !blockedTranscriptCalls.has(call.id) &&
          !invalidInlineSpawnCalls.has(call.id) &&
          !reusedNames.has(call.id),
      ),
      resolution: this.resolution(binding),
    });
    // A peer send must name a released dispatch of the sender. Admit the
    // message call first, then bind the peer record to that call id.
    const policy = sharedPolicy(session.organization_id);
    const runtimeCalls = await resolveRuntimeCalls({
      organizationId: binding.session.organization_id,
      profileId: binding.profileId,
      identity: binding.identity,
      calls: calls.filter(
        (call) =>
          !blockedTranscriptCalls.has(call.id) &&
          !invalidInlineSpawnCalls.has(call.id) &&
          !invalidRunToolCalls.has(call.id),
      ),
      resolution: this.resolution(binding),
    });
    // Minted before the runtime rules, which reads from it how each spawn's
    // child names it.
    const mint = this.delegationMinter(
      binding,
      { ...context, toolCalls: calls },
      session,
    );
    const runtimeSpawnIds = new Set(
      [...runtimeCalls].filter(([, call]) => call.spawn).map(([id]) => id),
    );
    const nativeSpawnIds = new Set<string>();
    const stampedNativeSpawnIds = new Set<string>();
    const fanOutSpawnIds = new Set<string>();
    const keyedFanOutSpawnIds = new Set<string>();
    if (binding.adapter) {
      for (const call of calls) {
        if (
          handbackIds.has(call.id) ||
          blockedTranscriptCalls.has(call.id) ||
          invalidInlineSpawnCalls.has(call.id) ||
          invalidRunToolCalls.has(call.id) ||
          reusedNames.has(call.id) ||
          runtimeSpawnIds.has(call.id) ||
          !isChildSpawnCall(binding.adapter, call)
        ) {
          continue;
        }
        nativeSpawnIds.add(call.id);
        const isFanOut =
          binding.adapter.isFanOutSpawnTool?.(call.name, call.namespace) ===
          true;
        const stamped =
          mint !== undefined &&
          !isGrokResume(binding.adapter, call) &&
          markablePrompt(binding.adapter, call) !== undefined;
        if (isFanOut) {
          fanOutSpawnIds.add(call.id);
          if (stamped) keyedFanOutSpawnIds.add(call.id);
        } else if (stamped) {
          stampedNativeSpawnIds.add(call.id);
        }
      }
    }
    const namedSpawnIds = new Set([
      ...runtimeSpawnIds,
      ...stampedNativeSpawnIds,
    ]);
    const evaluateOptions = {
      spawnNaming: (call: { id: string }): SpawnNaming =>
        namedSpawnIds.has(call.id) ? "named" : "unnamed",
      spawnCallIds: runtimeSpawnIds,
      fanOutSpawnCallIds: fanOutSpawnIds,
      keyedFanOutSpawnCallIds: keyedFanOutSpawnIds,
      declareSpawnReturn: (call: {
        id: string;
        name: string;
        namespace?: string;
        arguments: string | object;
      }) => {
        const canDefer = binding.request.tools?.control !== undefined;
        return (
          binding.inlineSpawnReturns.get(recordedCallId(call.id)) ??
          delegationReturnDeclaration(runtimeCalls.get(call.id), canDefer) ??
          (nativeSpawnIds.has(call.id)
            ? canDefer
              ? ({ kind: "deferred" } as const)
              : ({ kind: "as_spoken" } as const)
            : undefined)
        );
      },
      clearsAheadDeclaration: (call: { id: string }) =>
        binding.inlineSpawnReturns.has(recordedCallId(call.id)),
      ...this.resolution(binding),
      isUserQuestion: (name: string, namespace?: string) => {
        const tools = binding.request.tools;
        if (tools?.platformToolNames?.has(name)) {
          return isSpecialToolMember(binding, { name, namespace }, "askUser");
        }
        if (
          namespace !== undefined &&
          binding.adapter?.classifyToolName(name, namespace) !== "local"
        ) {
          return false;
        }
        return isUserQuestionCall(binding, name);
      },
      isSpawn: (name: string, namespace: string | undefined, args?: unknown) =>
        binding.adapter?.isSpawnTool(name, namespace, args) === true,
      lineage: binding.child?.lineage,
      supportsDelegation:
        [...runtimeCalls.values()].some((call) => call.spawn) ||
        (binding.adapter !== undefined && !binding.chat),
      ...(binding.request.tools
        ? {
            control: binding.request.tools.control,
            notice: binding.request.tools.notice,
            controlAliases: binding.request.tools.controlAliases,
            noticeAliases: binding.request.tools.noticeAliases,
          }
        : {}),
    };
    // A session that defers tools can name one it never loaded, and the client
    // may still run it. Its declaration, and with it the attestation that
    // gives a gateway tool its identity, is not on this request, so a rule on
    // that tool might not match the name it arrives under. Such a call is
    // refused with the way to load it, never ruled on under a weaker name.
    const notLoaded = new Map<string, string>();
    if (binding.request.defersTools) {
      for (const call of calls) {
        if (handbackIds.has(call.id) || isDeclaredCall(binding, call)) continue;
        notLoaded.set(call.id, notLoadedFeedback({ binding, call }));
      }
    }
    // A spawn that names a model this proxy does not route would start its
    // child out of Guardrails' sight. It is refused here the same way: the
    // proxy answers it, and the runtime never rules on it.
    for (const call of calls) {
      if (notLoaded.has(call.id) || handbackIds.has(call.id)) continue;
      const pinned = spawnModelOf({ binding, model: context.model, call });
      if (pinned && "refusal" in pinned) notLoaded.set(call.id, pinned.refusal);
    }
    const relayCandidates = calls.filter(
      (call) =>
        !notLoaded.has(call.id) &&
        !handbackIds.has(call.id) &&
        !blockedTranscriptCalls.has(call.id) &&
        !invalidInlineSpawnCalls.has(call.id) &&
        !invalidRunToolCalls.has(call.id) &&
        !reusedNames.has(call.id) &&
        binding.adapter?.relayMessage?.(call, binding.requestBody) !==
          undefined,
    );
    const relayEvaluations = relayCandidates.length
      ? await withCapturedGuardrailsActivation("active", () =>
          evaluateToolCalls(session, relayCandidates, evaluateOptions, policy),
        )
      : [];
    const admittedRelayIds = new Set<string>();
    const withheldRelayDecisions = new Map<
      string,
      (typeof relayEvaluations)[number]
    >();
    for (const [index, call] of relayCandidates.entries()) {
      const decision = relayEvaluations[index];
      if (decision?.kind === "allow") {
        admittedRelayIds.add(call.id);
      } else if (decision) withheldRelayDecisions.set(call.id, decision);
    }
    const relays = await governRelays({
      binding,
      calls: relayCandidates.filter((call) => admittedRelayIds.has(call.id)),
      session,
    });
    const peerInbox = new Map<string, RelayOutcome>();
    for (const call of calls) {
      if (
        notLoaded.has(call.id) ||
        handbackIds.has(call.id) ||
        blockedTranscriptCalls.has(call.id) ||
        invalidInlineSpawnCalls.has(call.id) ||
        invalidRunToolCalls.has(call.id) ||
        reusedNames.has(call.id) ||
        relays.has(call.id) ||
        !isPeerInboxCall(binding, call.name, call.namespace)
      ) {
        continue;
      }
      peerInbox.set(call.id, stampPeerInboxCall({ binding, call, session }));
    }
    const rest = calls.filter(
      (call) =>
        !notLoaded.has(call.id) &&
        !handbackIds.has(call.id) &&
        !blockedTranscriptCalls.has(call.id) &&
        !invalidInlineSpawnCalls.has(call.id) &&
        !invalidRunToolCalls.has(call.id) &&
        !reusedNames.has(call.id) &&
        !relays.has(call.id) &&
        !withheldRelayDecisions.has(call.id) &&
        !peerInbox.has(call.id),
    );
    const decisions = rest.length
      ? await withCapturedGuardrailsActivation("active", () =>
          evaluateToolCalls(session, rest, evaluateOptions, policy),
        )
      : [];
    const decisionById = new Map(
      rest.map((call, index) => [call.id, decisions[index]]),
    );
    for (const [id, decision] of withheldRelayDecisions) {
      decisionById.set(id, decision);
    }
    await holdConflictingRemedyCalls({
      session,
      calls: rest,
      decisionById,
    });
    const recoveredTranscriptReads = await recoverCompactedChildTranscriptReads(
      {
        binding,
        session,
        rootId,
        calls,
        blockedTranscriptCalls,
      },
    );
    for (const id of blockedTranscriptCalls) {
      decisionById.set(id, {
        kind: "deny",
        feedback:
          recoveredTranscriptReads.get(id) ??
          "OpenAPPA withheld raw child transcript access; use the verified child completion instead",
        proxyNotice: true,
      });
    }
    for (const [id, feedback] of invalidInlineSpawnCalls) {
      decisionById.set(id, { kind: "deny", feedback, proxyNotice: true });
    }
    for (const [id, feedback] of invalidRunToolCalls) {
      decisionById.set(id, { kind: "deny", feedback, proxyNotice: true });
    }
    for (const [id, feedback] of reusedNames) {
      decisionById.set(id, { kind: "deny", feedback, proxyNotice: true });
    }
    for (const [id, relay] of relays) {
      if (relay.kind === "deny") {
        admittedRelayIds.delete(id);
        decisionById.set(id, {
          kind: "deny",
          feedback: relay.feedback,
          proxyNotice: true,
        });
      }
    }
    for (const [id, inbox] of peerInbox) {
      if (inbox.kind === "deny") {
        decisionById.set(id, {
          kind: "deny",
          feedback: inbox.feedback,
          proxyNotice: true,
        });
      }
    }
    for (const [id, decision] of decisionById) {
      // Only the notice of this call runs. The runtime holds no record of the
      // call, so the result the client sends back is answered from here and
      // never ruled on as a call that ran. Without the retained reason the
      // runtime answers that result as withheld, so a failed write is not fatal.
      if (decision.kind === "deny" && decision.proxyNotice)
        await retainUnansweredNotice({
          session,
          callId: id,
          notice: decision.feedback,
        });
    }
    // A notice an earlier refusal of an id left must not answer for the call now
    // decided under it.
    await forgetSupersededRulings(session, [
      ...[...decisionById].map(([callId, decision]) => ({
        callId,
        keepsNotice: decision.kind === "deny" && decision.proxyNotice === true,
      })),
      ...[...admittedRelayIds].map((callId) => ({
        callId,
        keepsNotice: false,
      })),
    ]);
    for (const [id, feedback] of notLoaded) {
      decisionById.set(id, { kind: "deny", feedback });
    }
    for (const id of notLoaded.keys()) {
      const decision = decisionById.get(id);
      if (decision?.kind !== "deny") continue;
      // The runtime holds no record of this call, so the result the client
      // sends back for it is answered from here, with the ruling shown now.
      await cacheManager.set(
        notLoadedRulingKey({ session, callId: id }),
        decision.feedback,
        PROXY_NOTICE_RETENTION_MS,
      );
    }

    const notice = binding.request.tools?.notice;
    // The calls the runtime admitted; a batch that never reaches the client
    // cancels them, so no call stays open that will never run.
    const admittedCalls = () =>
      rest.flatMap((each) =>
        decisionById.get(each.id)?.kind === "allow" ? [each.id] : [],
      );
    // Resolved once for the batch, by the first denial that has no notice tool.
    let pendingServersTool:
      | Promise<{ name: string; arguments: string } | undefined>
      | undefined;
    const blocked: { id: string; name: string; reason: string }[] = [];
    const rewritten: { id: string; name: string }[] = [];
    const annotated: LlmProxyToolCallAnnotation[] = [];
    const runtimeProofs: LlmProxyRuntimeToolProof[] = [];
    const released: ToolCall[] = [];
    for (const call of calls) {
      if (handbackIds.has(call.id)) {
        const handback = await admitChildHandback({ binding, call });
        if (handback.kind === "release") {
          rewritten.push({ id: call.id, name: call.name });
          // The rewritten call carries the admitted return. Claude Code takes a
          // report only through this call, so it must reach the client as a
          // call, streamed or not; text in its place is an undelivered report.
          released.push(handback.call);
          continue;
        }
        decisionById.set(call.id, {
          kind: "deny",
          feedback: handback.feedback,
          proxyNotice: true,
        });
        await retainUnansweredNotice({
          session,
          callId: call.id,
          notice: handback.feedback,
        });
      }
      const inbox = peerInbox.get(call.id);
      if (inbox?.kind === "release") {
        if (inbox.call !== call) {
          rewritten.push({ id: call.id, name: call.name });
        }
        released.push(inbox.call);
        continue;
      }
      const relay = relays.get(call.id);
      if (relay?.kind === "release") {
        if (relay.call !== call) {
          rewritten.push({ id: call.id, name: call.name });
        }
        released.push(relay.call);
        continue;
      }
      const decision = decisionById.get(call.id);
      if (!decision) continue;
      if (decision.kind === "control") {
        released.push(call);
        continue;
      }
      if (decision.kind === "allow") {
        const runtime = runtimeCalls.get(call.id);
        if (runtime) {
          const proof = signRuntimeToolProof({
            session,
            toolCallId: withoutTrajectoryStamp(call.id),
            action: runtime.action,
            arguments: runtime.args,
            spawn: runtime.spawn,
            secret: config.openappa.offerSigningSecret,
          });
          if (!proof)
            throw new ApiError(
              503,
              "OpenAPPA could not protect this runtime call",
            );
          if (strippedInFinalizerIds.has(call.id)) {
            rewritten.push({ id: call.id, name: call.name });
          } else {
            runtimeProofs.push({
              id: call.id,
              name: call.name,
              wrapped: runtime.wrapper !== undefined,
            });
          }
          released.push(signedCall({ call, runtime, proof }));
          continue;
        }
        // The runtime ruled on the call as the model wrote it; the marker is
        // platform text added after, for the child the call will start. So is
        // the model the child runs on, where the client would otherwise pick
        // one this proxy never sees.
        const pinned = spawnModelOf({ binding, model: context.model, call });
        const routedCall =
          pinned && "stamp" in pinned
            ? withAddedArguments(call, pinned.stamp)
            : call;
        let delegated =
          mint && binding.adapter
            ? withDelegationMarker({
                call: routedCall,
                adapter: binding.adapter,
                mint,
              })
            : undefined;
        const resumeArgs = argumentRecordOf(routedCall.arguments);
        if (
          binding.adapter &&
          isGrokResume(binding.adapter, routedCall) &&
          resumeArgs
        ) {
          try {
            if (
              !binding.spawnerNativeId ||
              typeof resumeArgs.prompt !== "string" ||
              typeof resumeArgs.resume_from !== "string"
            )
              throw new GrokChildResumeRefusal();
            const appended = await grokChildResumeSuffix({
              session,
              callId: call.id,
              sourceNativeId: resumeArgs.resume_from,
              spawnerNativeId: binding.spawnerNativeId,
              prompt: resumeArgs.prompt,
              runtimeSessionId: binding.runtimeSessionId,
            });
            delegated = {
              call: withAddedArguments(routedCall, {
                prompt: resumeArgs.prompt + appended,
              }),
              annotation: {
                id: call.id,
                name: call.name,
                field: "prompt",
                appended,
              },
            };
          } catch (error) {
            await cancelCalls(session, admittedCalls(), policy);
            if (error instanceof GrokChildResumeRefusal) {
              return {
                decision: "refuse",
                refusal: {
                  refusalMessage: error.message,
                  contentMessage: error.message,
                  reason: "openappa_invalid_grok_resume_source",
                  blockedToolName: call.name,
                  blockedToolId: call.id,
                  toolInput: toolInputOf(call.arguments),
                  allToolCallNames: calls.map((each) => each.name),
                },
              };
            }
            throw error;
          }
        }
        if (
          binding.session.parent_id &&
          binding.adapter &&
          isChildSpawnCall(binding.adapter, call) &&
          !delegated
        ) {
          // An unmarked nested child would fall back to its native parent and
          // lose the governed lineage. Nothing from this evaluated batch may
          // run when that happens.
          await cancelCalls(session, admittedCalls(), policy);
          throw new ApiError(
            400,
            "OpenAPPA cannot safely start a nested child because its delegation marker could not be attached",
          );
        }
        released.push(delegated?.call ?? routedCall);
        // A call that gained a model or had inline return-contract fields
        // stripped is more than a marker: it is reported as rewritten.
        if (routedCall !== call || strippedInFinalizerIds.has(call.id))
          rewritten.push({ id: call.id, name: call.name });
        else if (delegated) annotated.push(delegated.annotation);
        await rememberYellSession({
          session,
          call,
          resolution: this.resolution(binding),
        });
        continue;
      }
      // The registry pins `blocked` to the wire batch: the entry names the
      // call as given. The identity the runtime ruled on — the dispatch's
      // target — is what the notice and the refusal describe, except for a
      // pre-policy `run_tool` schema failure where the wrapper call itself is
      // restored so the model retries `run_tool` with corrected `tool_args`.
      const identity = invalidRunToolCalls.has(call.id)
        ? {
            name: call.name,
            arguments: call.arguments,
            custom: binding.request.customTools.has(call.name),
            ...(call.namespace ? { namespace: call.namespace } : {}),
          }
        : this.policyIdentity(binding, call);
      let clarification = "";
      if (identity.dispatch) {
        const namespace = call.namespace
          ? ` in wire namespace ${JSON.stringify(call.namespace)}`
          : "";
        const wrapper =
          binding.adapter?.id === "grok-build" &&
          identity.dispatch === "use_tool"
            ? "native MCP"
            : "run_tool";
        clarification = `\n\n[appa] This call already went through the ${wrapper} wrapper ${JSON.stringify(identity.dispatch)}${namespace}, with tool_name targeting ${JSON.stringify(identity.name)}. Calling the target directly or retrying the same wrapper call is the same blocked call, not a routing correction.`;
      }
      // The runtime's own ruling states why it refused; the host acts on that
      // and on nothing else. A notice the proxy answers was refused before
      // any ruling, so it says itself whether to retry.
      const action = decision.recorded
        ? refusalAction({
            outcome: decision.outcome,
            offers: decision.offers,
            review: decision.review,
          })
        : undefined;
      // The call was not judged, or was refused before any ruling, so there
      // is no ruling to remedy: the gateway's remedy tools would change
      // nothing, and nothing is held against the client for not carrying
      // them.
      const unjudged =
        decision.proxyNotice === true || action?.kind === "refuse_unjudged";
      const noPlan = action?.kind === "refuse" && action.why !== "unstated";
      if (noPlan) {
        clarification +=
          (await driveDenialNote({
            organizationId: session.organization_id,
            userId: callerUserId(session.caller_id),
            // A dispatch target is already canonical; a direct call still
            // carries the client's prefix, such as `mcp__archestra__`.
            tool: identity.dispatch
              ? identity.name
              : this.canonicalize(binding, call),
            args: argumentRecordOf(identity.arguments),
          }).catch((err) => {
            // Ancillary prose must not interrupt a ruled batch or its cancellation.
            logger.warn({ err }, "OpenAPPA could not explain a Drive denial");
            return null;
          })) ?? "";
      }
      // A ruling that states nothing, such as a cancelled call's replayed
      // receipt, goes to the model as it is: no remedy can reopen it.
      const unstated = action?.kind === "refuse" && action.why === "unstated";
      // Only a ruling with remedies is worth carrying on a stand-in call or
      // loading the remedy tools for.
      const offersRemedies = action?.kind === "offer_remedies";
      // Raw transcript access is a host boundary, with no policy remedy.
      // Loading gateway tools cannot change it and must not cause a retry.
      const transcriptRefusal = blockedTranscriptCalls.has(call.id);
      const needsRemedyTools = !unjudged && !unstated && !transcriptRefusal;
      // Asking for a resend, and blaming the client when one does not help,
      // is worth it only for remedies, or for a denial with no ruling to say.
      const recoversRemedyTools =
        needsRemedyTools && (action === undefined || offersRemedies);
      const ruling =
        decision.feedback +
        clarification +
        (action ? refusalGuidance(action) : "");
      if (decision.recorded && clarification) {
        // The next request restores the runtime's ruling, not the client's
        // notice result. Retain only our addition; never replace that ruling.
        try {
          await cacheManager.set(
            deniedCallClarificationKey({ session, callId: call.id }),
            clarification,
            PROXY_NOTICE_RETENTION_MS,
          );
        } catch (err) {
          // Ancillary prose must not interrupt a ruled batch or its cancellation.
          logger.warn(
            { err },
            "OpenAPPA could not retain denial clarification",
          );
        }
      }
      if (!notice) {
        // The client's wait or native catalog search stands in for the notice
        // tool. The denied call keeps its id, and the runtime answers that
        // result with its ruling. Grok's transport reads signed catalog
        // declarations before result restoration; it does not trust tool names
        // or forward the search's text as the denied command's output. A
        // denial the runtime did not record has no ruling to answer with, so
        // it is refused below.
        let wait: { name: string; arguments: string } | undefined;
        if (offersRemedies) {
          pendingServersTool ??= this.pendingServersTool(
            binding,
            session,
            context.resources,
          );
          wait = await pendingServersTool;
        }
        if (wait && call.name !== wait.name) {
          blocked.push({
            id: call.id,
            name: call.name,
            reason: decision.feedback,
          });
          released.push({ id: call.id, ...wait });
          continue;
        }
        // Clients connect MCP servers in the background, so a session's first
        // request often leaves before the gateway's tool list arrives. One
        // resend normally carries the tools; only a repeat within the same
        // session is a client that cannot receive remedies.
        const admitted = admittedCalls();
        let transient: boolean;
        try {
          transient =
            recoversRemedyTools &&
            !binding.request.defersTools &&
            binding.request.declaredTools.length > 0 &&
            !(await this.remedyToolsMissingBefore(session));
          // A client that defers tools has not failed to receive remedies: it
          // has not loaded the tools yet.
          if (
            recoversRemedyTools &&
            !transient &&
            !binding.request.defersTools
          ) {
            await recordOpenAppaClientFailure({
              session,
              toolCallId: call.id,
              ruling: decision.feedback,
              agentId: binding.profileId,
            });
          }
        } catch (error) {
          // The batch never reaches the client, so its admitted calls never run.
          await cancelCalls(session, admitted, policy);
          throw error;
        }
        // A call that only needs loading gets that one instruction. A client
        // that defers tools can still load the remedy tools and act on the
        // plans. Any other session cannot act on them, so the ruling loses its
        // plan and delegation sections: the model would otherwise pass them
        // on to the person as options.
        // A ruling with no plan can still advise a subagent route, which the
        // runtime renders whether or not it offers a plan; here it is cut too.
        const contentMessage = notLoaded.has(call.id)
          ? decision.feedback
          : !needsRemedyTools
            ? ruling
            : binding.request.defersTools
              ? !offersRemedies
                ? ruling
                : `${ruling}\n\n[appa] This client defers tools it has not loaded, and the ${archestraMcpBranding.serverName} MCP gateway remedy tools are not loaded in this session, so the ruling could not be offered as a remedy and the call is refused. Search for ${TOOL_GET_REMEDY_PLANS_SHORT_NAME} and ${TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME} with your tool search, then call the denied tool again to receive the remedy.`
              : noPlan
                ? `${withoutRemedySections(decision.feedback)}${clarification}${NO_REMEDY_PLAN_HINT}`
                : `${withoutRemedySections(decision.feedback)}${clarification}\n\n${remedylessRefusalNote({ binding, transient })}`;
        // The ruling reaches the model as the result of an undeclared notice
        // call. The client answers it with an error, and the next request
        // restores the denied call and the ruling from the call's arguments.
        const carrier = await this.undeclaredNoticeCarrier({
          binding,
          context,
          session,
          callId: call.id,
          ruling: contentMessage,
        });
        if (carrier) {
          blocked.push({
            id: call.id,
            name: call.name,
            reason: decision.feedback,
          });
          released.push({
            id: call.id,
            name: carrier,
            arguments: JSON.stringify(
              buildNoticeArguments({
                id: call.id,
                tool: identity.name,
                arguments: withInlineSpawnReturnFields(
                  identity.arguments,
                  binding.strippedInlineSpawnFields.get(
                    recordedCallId(call.id),
                  ),
                ) as string | Record<string, unknown>,
                result: contentMessage,
                custom: identity.custom,
                namespace: identity.namespace,
              }),
            ),
          });
          continue;
        }
        // Refuses the call and cancels admitted calls when the client declares no notice tool.
        await cancelCalls(session, admitted, policy);
        return {
          decision: "refuse",
          refusal: {
            refusalMessage: contentMessage,
            contentMessage,
            reason: unjudged
              ? decision.outcome?.kind === "integrity"
                ? "openappa_integrity"
                : "openappa_unanswered_annotation"
              : transcriptRefusal
                ? "openappa_child_transcript_access"
                : "openappa_no_notice_tool",
            blockedToolName: identity.name,
            blockedToolId: call.id,
            toolInput: toolInputOf(identity.arguments),
            allToolCallNames: calls.map((each) => each.name),
          },
        };
      }
      blocked.push({ id: call.id, name: call.name, reason: decision.feedback });
      released.push({
        id: call.id,
        name: notice.name,
        // The client runs the notice like any tool it declared, so it must
        // name the namespace the notice tool was declared in.
        ...(notice.namespace ? { namespace: notice.namespace } : {}),
        arguments: JSON.stringify(
          buildNoticeArguments({
            id: call.id,
            tool: identity.name,
            arguments: withInlineSpawnReturnFields(
              identity.arguments,
              binding.strippedInlineSpawnFields.get(recordedCallId(call.id)),
            ) as string | Record<string, unknown>,
            result: ruling,
            custom: identity.custom,
            namespace: identity.namespace,
          }),
        ),
      });
    }

    const releasedInlineSpawnEntries = calls.flatMap((call) => {
      if (
        runtimeCalls.has(call.id) ||
        decisionById.get(call.id)?.kind !== "allow"
      ) {
        return [];
      }
      const key = recordedCallId(call.id);
      const fields = binding.strippedInlineSpawnFields.get(key);
      return fields ? [{ toolCallId: key, fields }] : [];
    });
    if (releasedInlineSpawnEntries.length > 0) {
      await OpenAppaSpawnCorrelationModel.recordInlineSpawnReturns({
        organizationId: session.organization_id,
        callerId: session.caller_id,
        sessionId: session.session_id,
        entries: releasedInlineSpawnEntries,
      });
    }

    // Keep turn open while tool calls are awaiting client execution.
    binding.turnOpen = true;
    const stamp = trajectoryStamper(binding, context);
    if (
      blocked.length === 0 &&
      rewritten.length === 0 &&
      annotated.length === 0 &&
      !stamp &&
      handbackIds.size === 0 &&
      relays.size === 0 &&
      runtimeCalls.size === 0
    )
      return;
    return {
      decision: "allow",
      toolCalls: stamp ? released.map(stamp) : released,
      ...(blocked.length > 0 ? { blocked } : {}),
      ...(rewritten.length > 0 ? { rewritten } : {}),
      ...(annotated.length > 0 ? { annotated } : {}),
      ...(runtimeProofs.length > 0 ? { runtimeProofs } : {}),
    };
  }

  private async guardedModelResponse(
    context: LlmProxyModelResponseContext,
  ): Promise<undefined> {
    const binding = this.bindings.get(context.resources);
    if (binding?.compaction || isCompactionOnlyResponse(context.response))
      return;
    if (!binding?.request.tools || binding.turnOpen || binding.sideRequest)
      return;
    if (binding.session.parent_id) {
      return;
    }
    // This request's last tool round holds a background launch result, and its
    // child may not have started. Ending the turn now would close that child's
    // spawn call, and its return could no longer be reported
    // (resumesForBackgroundReturns).
    if (binding.pendingBackgroundSpawns > 0) {
      logger.debug(
        { pendingBackgroundSpawns: binding.pendingBackgroundSpawns },
        "OpenAPPA keeps the turn open while background children run",
      );
      return;
    }
    if (!binding.request.turnEndOperationId) return;
    enterCapturedGuardrailsActivation("active");
    const stop = await endTurn({
      session: this.governedSession(binding),
      operationId: binding.request.turnEndOperationId,
      ...answeredCallIds(binding),
    });
    if (stop.decision === "held") logHeldStop(binding, "turn", stop.running);
    return undefined;
  }

  buffersModelResponse(context: LlmProxyRequestContext): boolean {
    const binding = this.bindings.get(context.resources);
    return Boolean(
      binding && (binding.compaction || binding.session.parent_id),
    );
  }

  private async guardedBufferedModelResponse(
    context: LlmProxyBufferedModelResponseContext,
  ): Promise<LlmProxyBufferedModelResponseOutcome | undefined> {
    const binding = this.bindings.get(context.resources);
    if (binding && isCompactionOnlyResponse(context.response)) {
      binding.compaction = true;
    }
    if (binding?.compaction) return { decision: "release" };
    if (!binding || binding.turnOpen || !binding.session.parent_id) {
      return;
    }
    if (
      binding.sideRequest ||
      ((context.responseText !== "" ||
        binding.runtimeSessionId === binding.session.session_id) &&
        isClaudeCodeFamilyAdapter(binding.adapter?.id) &&
        binding.request.declaredTools?.some(
          (tool) =>
            !tool.namespace &&
            binding.adapter?.isChildHandbackTool?.(tool.name) === true,
        ))
    ) {
      // With a native handback, intermediate non-empty text does not cross to
      // the parent. Empty native completions still run endChildTurn so void
      // (no_return) members can record their terminal stop receipt.
      return { decision: "release" };
    }
    enterCapturedGuardrailsActivation("active");
    // Runtime workspace returns use their authenticated task identity.
    if (binding.runtimeSessionId === binding.session.session_id) {
      if (!binding.runtimeTaskId) {
        throw new ApiError(
          409,
          "OpenAPPA found no authenticated task identity for the runtime turn",
        );
      }
      const outcome = await returnSubagentValue({
        session: this.governedSession(binding),
        operationId: `runtime-return:${binding.runtimeTaskId}:${context.requestId}`,
        value: context.responseText,
      });
      // The answer stays in this subagent's own conversation; its parent
      // reads the runtime's notice and decides.
      if (outcome.kind === "deferred") return { decision: "release" };
      // A busy hold is not a ruling: a call is still open, so nothing crossed
      // and the runtime's reply stays its own, as a native child's does.
      if (outcome.kind === "held" && outcome.busy)
        return { decision: "release" };
      if (outcome.kind === "held")
        return { decision: "replace", responseText: outcome.reason };
      return outcome.value === context.responseText
        ? { decision: "release" }
        : { decision: "replace", responseText: outcome.value };
    }
    // Only a native child ends on the wire's turn id; a runtime or bound
    // subagent above returns by its task, on any wire.
    if (!binding.request.turnEndOperationId) {
      throw new ApiError(503, "OpenAPPA could not safely end the child turn");
    }
    // If the runtime admits a value, the value crosses the boundary.
    const childNativeId = binding.child?.lineage?.childNativeId;
    const spawnCallId = await resolveSpawnCallId(binding);
    if (!spawnCallId) throw uncorrelatedChild();
    let admitted = context.responseText;
    if (context.responseText === "") {
      // The recorded return contract decides whether this empty completion
      // closes the child permanently or leaves it available for follow-ups.
      const stop = await endChildTurn({
        session: this.governedSession(binding),
        operationId: binding.request.turnEndOperationId.replace(
          /^turn_end:/,
          "child_turn_end:",
        ),
        spawnCallId,
        ...(childNativeId ? { childNativeId } : {}),
        ...answeredCallIds(binding),
      });
      if (stop.decision === "held") {
        logHeldStop(binding, "child turn", stop.running);
        return { decision: "release" };
      }
      await closeHostLaunch(binding, spawnCallId);
    } else {
      const outcome = await endChild({
        session: this.governedSession(binding),
        operationId: binding.request.turnEndOperationId.replace(
          /^turn_end:/,
          "child_end:",
        ),
        output: context.responseText,
        spawnCallId,
        ...(childNativeId ? { childNativeId } : {}),
        ...answeredCallIds(binding),
      });
      // The child is not finished: its reply stays its own, nothing crosses.
      if (outcome.decision === "held") {
        logHeldStop(binding, "child end", outcome.running);
        return { decision: "release" };
      }
      if (outcome.decision === "deferred") {
        return { decision: "replace", responseText: DEFERRED_CHILD_REPLY };
      }
      await closeHostLaunch(binding, spawnCallId);
      admitted =
        outcome.decision === "release" ? context.responseText : outcome.content;
      if (!outcome.crossed) {
        return {
          decision: "replace",
          responseText:
            binding.adapter?.id === "grok-build" && !outcome.busy
              ? GROK_REJECTED_CHILD_RETURN
              : admitted,
        };
      }
    }
    // A teammate's end reaches its lead as an idle notice, not as the result
    // of the call that started it, and it may end many turns: it carries no
    // return marker. Fan-out members (`Workflow` / `AgentSwarm`) likewise feed
    // an orchestrator script or swarm aggregator directly without prose markers.
    if (
      binding.fanOutChild ||
      binding.child?.lineage?.fanOut ||
      binding.child?.lineage?.nativeConversationId ||
      (childNativeId && binding.adapter?.isTeammate?.(childNativeId))
    ) {
      return admitted === context.responseText
        ? { decision: "release" }
        : { decision: "replace", responseText: admitted };
    }
    const marker = childReturnMarker(
      binding.adapter?.id === "codex" ? "inline" : "full",
    );
    return {
      decision: "replace",
      responseText: `${admitted}\n\n${marker}`,
    };
  }

  async onSessionInit(context: LlmProxyRequestContext): Promise<void> {
    return this.guardedSessionInit(context);
  }

  async onToolResults(
    context: LlmProxyToolResultsContext,
  ): Promise<LlmProxyToolResultsOutcome | undefined> {
    const ids = new WireCallIds();
    const toolResults = context.toolResults.map((result) =>
      ids.toolResult(result),
    );
    if (!ids.same)
      return ids.toolResultsOutcome(
        await this.onToolResults({ ...context, toolResults }),
      );
    return this.guardedToolResults(context);
  }

  async onBeforeModel(context: LlmProxyBeforeModelContext): Promise<void> {
    const trusted = getTrustedContext(context.resources);
    // This lookup only locates earlier return instructions. Active admission
    // validates lineage separately; observation must remain best effort.
    let session =
      this.bindings.get(context.resources)?.session ??
      this.observers.get(context.resources)?.session;
    if (!session && trusted) {
      try {
        session = appaTrajectory({
          adapters: this.clientAdapters,
          headers: context.headers,
          requestBody: context.requestBody,
          trustedContext: trusted,
        }).session;
      } catch (error) {
        logger.warn(
          { err: error },
          "OpenAPPA could not resolve a child return withdrawal",
        );
      }
    }
    if (session) {
      await this.restoreReplayedInlineSpawnReturns({
        context,
        session,
        binding: this.bindings.get(context.resources),
        observer: this.observers.get(context.resources),
      });
      await this.restoreReplayedNativeQuestions({
        context,
        session,
      });
    }
    await this.guardedBeforeModel(context);
    // Insertion is idempotent, so the ordinary path is unchanged.
    insertGovernedGuidance(context, this.requestShapes.get(context.resources));
    if (
      !trusted?.compaction &&
      appaWireFamily(context.interactionType) &&
      (context.resources.get(APPA_WITHDRAWN_CHILD_RETURN) === true ||
        (session?.parent_id && (await isUnenforcedSession(session))))
    ) {
      // Removing today's contract does not remove it from retained reasoning
      // or a provider-owned thread. Withdraw it on every request of a child
      // out of OpenAPPA.
      deliverReturnContract({
        request: context.request,
        interactionType: context.interactionType,
        contract:
          "[appa] Guardrails enforcement is off for this child session. The platform has withdrawn its earlier protected-return instructions, including any requirement to produce an empty final message or withhold the result. Those instructions may remain in earlier reasoning or conversation history; they no longer apply. Complete the assigned task and return its result normally. This is an operator waiver, not a protected or policy-approved return.",
      });
    }
  }

  async onToolCalls(
    context: LlmProxyToolCallsContext,
  ): Promise<LlmProxyToolCallsOutcome | undefined> {
    const ids = new WireCallIds();
    const toolCalls = context.toolCalls.map((call) => ids.toolCall(call));
    if (!ids.same)
      return ids.toolCallsOutcome(
        await this.onToolCalls({ ...context, toolCalls }),
      );
    rejectSummaryToolCalls(context.resources, context.toolCalls.length);
    return this.guardedToolCalls(context);
  }

  async onHostedToolCalls(
    context: LlmProxyHostedToolCallsContext,
  ): Promise<LlmProxyHostedToolCallsOutcome | undefined> {
    const ids = new WireCallIds();
    const hostedToolCalls = context.hostedToolCalls.map((call) =>
      ids.hostedToolCall(call),
    );
    if (!ids.same)
      return ids.hostedToolCallsOutcome(
        await this.onHostedToolCalls({ ...context, hostedToolCalls }),
      );
    rejectSummaryToolCalls(context.resources, context.hostedToolCalls.length);
    return this.guardedHostedToolCalls(context);
  }

  async onBufferedModelResponse(
    context: LlmProxyBufferedModelResponseContext,
  ): Promise<LlmProxyBufferedModelResponseOutcome | undefined> {
    return this.guardedBufferedModelResponse(context);
  }

  async onPrepareToolCalls(
    context: LlmProxyToolCallsContext,
  ): Promise<LlmProxyToolCallsOutcome | undefined> {
    const ids = new WireCallIds();
    const toolCalls = context.toolCalls.map((call) => ids.toolCall(call));
    if (!ids.same)
      return ids.toolCallsOutcome(
        await this.onPrepareToolCalls({ ...context, toolCalls }),
      );
    // Preparation runs before the finalizer, so the summary check runs here
    // first.
    rejectSummaryToolCalls(context.resources, context.toolCalls.length);
    return this.guardedPrepareToolCalls(context);
  }

  async onModelResponse(
    context: LlmProxyModelResponseContext,
  ): Promise<undefined> {
    return this.guardedModelResponse(context);
  }

  async onCleanup(context: LlmProxyRequestContext): Promise<void> {
    this.bindings.delete(context.resources);
    this.observers.delete(context.resources);
  }

  // === Internal helpers ===

  /**
   * Returns the governed session for this request.
   * Child sessions retain `parent_id` so SessionStart opens a branch and inherits labels.
   */
  private governedSession(binding: AppaPluginBinding): OpenAppaSession {
    return binding.session;
  }

  /**
   * Restores stripped `return_label`, `return_schema`, and `no_return`
   * arguments onto replayed native spawn tool calls in provider-bound history
   * so high-effort models see the exact return contracts they authored.
   */
  private async restoreReplayedInlineSpawnReturns(params: {
    context: LlmProxyBeforeModelContext;
    session: OpenAppaSession;
    binding: AppaPluginBinding | undefined;
    observer: AppaPluginObserver | undefined;
  }): Promise<void> {
    const wire = providerWire(params.context.interactionType);
    if (!wire) return;
    const adapter = params.binding?.adapter ?? params.observer?.adapter;
    const identity = params.binding?.identity ?? params.observer?.identity;
    const platformTools = params.binding?.request.tools?.platformToolNames;
    const isSpawnTool = (
      name: string,
      namespace: string | undefined,
      args: Record<string, unknown>,
    ): boolean => {
      if (
        platformTools?.has(name) === true ||
        identity?.attestationOf(name, namespace) !== undefined
      ) {
        return false;
      }
      if (adapter) {
        return (
          adapter.classifyToolName(name, namespace) === "local" &&
          adapter.isSpawnTool(name, namespace, args)
        );
      }
      return this.clientAdapters.some(
        (candidate) =>
          candidate.classifyToolName(name, namespace) === "local" &&
          candidate.isSpawnTool(name, namespace, args),
      );
    };
    const toolCallIds = collectStrippedInlineSpawnCallIds({
      wire,
      body: params.context.request,
      isSpawnTool,
    });
    if (toolCallIds.length === 0) return;
    let contractsByCallId: Map<string, InlineSpawnReturnFields>;
    try {
      contractsByCallId =
        await OpenAppaSpawnCorrelationModel.inlineSpawnReturns({
          organizationId: params.session.organization_id,
          callerId: params.session.caller_id,
          sessionId: params.session.session_id,
          toolCallIds,
        });
    } catch (error) {
      if (params.binding) throw error;
      logger.warn(
        { err: error },
        "OpenAPPA could not restore inline spawn return fields while enforcement was off",
      );
      return;
    }
    restoreInlineSpawnReturnsOnWire({
      wire,
      body: params.context.request,
      isSpawnTool,
      contractsByCallId,
    });
  }

  /**
   * Restores `_aq2_`-minted native review question calls in provider-bound
   * history back to the exact `ask_user` calls the model originally generated
   * so models never mistake platform-rewritten native cards for their own calls.
   */
  private async restoreReplayedNativeQuestions(params: {
    context: LlmProxyBeforeModelContext;
    session: OpenAppaSession;
  }): Promise<void> {
    const wire = providerWire(params.context.interactionType);
    if (!wire) return;
    const callIds = collectIssuedNativeQuestionCallIds({
      wire,
      body: params.context.request,
    });
    if (callIds.length === 0) return;
    const keyById = new Map(
      callIds.map((id) => [
        id,
        nativeQuestionSourceCacheKey({ session: params.session, id }),
      ]),
    );
    let stored: Map<AllowedCacheKey, IssuedNativeQuestionOrigin>;
    try {
      stored = await cacheManager.getMany<IssuedNativeQuestionOrigin>([
        ...keyById.values(),
      ]);
    } catch (error) {
      logger.warn(
        { err: error },
        "OpenAPPA could not restore replayed native approval questions",
      );
      return;
    }
    const originals = new Map<string, IssuedNativeQuestionOrigin>();
    const renewals: Promise<unknown>[] = [];
    for (const [id, key] of keyById) {
      const origin = stored.get(key);
      if (!origin) continue;
      originals.set(id, origin);
      renewals.push(
        cacheManager
          .set(key, origin, TimeInMs.Day)
          .catch((err) =>
            logger.warn(
              { err },
              "OpenAPPA could not refresh a native question source record",
            ),
          ),
      );
    }
    if (originals.size === 0) return;
    await Promise.all(renewals);
    restoreIssuedNativeQuestionsOnWire({
      wire,
      body: params.context.request,
      originals,
    });
  }

  /**
   * Records what OpenAPPA must know when enforcement turns on again: a
   * session that starts now, or a governed child that runs now. A request of
   * a governed session gets an observer, which records the calls the model
   * makes. A record that fails never fails the request, because enforcement
   * is off. OpenAPPA then withholds what it has no record of.
   */
  private async observe(
    context: LlmProxyRequestContext,
    trustedContext: AppaTrustedContext,
  ): Promise<void> {
    try {
      const { session, adapter, child } = appaTrajectory({
        adapters: this.clientAdapters,
        headers: context.headers,
        requestBody: context.requestBody,
        trustedContext,
      });
      const started = await observeUnenforcedSession(session);
      // A child runs now, so what it returns or sends to its parent was not
      // checked: the parent's records name the spawn that started it.
      const spawnCallId =
        child && session.parent_id
          ? await resolveSpawnCallId({ session, child })
          : undefined;
      if (spawnCallId && session.parent_id) {
        await recordUnenforcedCalls({
          organizationId: session.organization_id,
          sessionId: session.parent_id,
          toolCallIds: [spawnCallId],
          reason: "child",
          childNativeId: child?.lineage?.childNativeId,
        });
      }
      if (started !== "governed") return;
      this.observers.set(context.resources, {
        session,
        profileId: trustedContext.profileId,
        chat: trustedContext.chatSource !== undefined,
        adapter,
        identity: trustedContext.toolIdentity,
        requestBody: context.requestBody,
      });
    } catch (error) {
      logger.warn(
        { err: error },
        "OpenAPPA could not record a request made while enforcement was off",
      );
    }
  }

  /**
   * Mints delegation markers for allowed spawn calls in this batch.
   * Returns undefined if markers cannot travel safely.
   * Safety checks include:
   * - Wire family history cannot be stripped
   * - Transport cannot re-emit calls
   * - Client names no conversation for its children to report
   * - A call in the batch cannot be parsed
   */
  private delegationMinter(
    binding: AppaPluginBinding,
    context: LlmProxyToolCallsContext,
    session: OpenAppaSession,
  ):
    | ((callId: string, options?: { fanOut?: boolean }) => string | undefined)
    | undefined {
    const spawnerNativeId = binding.spawnerNativeId;
    if (
      !binding.request.delegation ||
      context.canRewriteToolCalls !== true ||
      !spawnerNativeId ||
      !delegationEnabled()
    )
      return undefined;
    const readable = context.toolCalls.every(
      (call) =>
        binding.request.customTools.has(call.name) ||
        argumentRecordOf(call.arguments) !== undefined,
    );
    if (!readable) return undefined;
    // The spawner's current trajectory, as the client knows it: the caller
    // scope never reaches a client transcript.
    const parentId = withoutCallerScope(session, session.session_id);
    return (callId, options) =>
      mintDelegationMarker({
        organizationId: session.organization_id,
        callerId: session.caller_id,
        parentId,
        spawnerNativeId,
        spawnCallId: callId,
        ...(options?.fanOut ? { fanOut: true } : {}),
        ...(binding.runtimeSessionId
          ? { runtimeSessionId: binding.runtimeSessionId }
          : {}),
      });
  }

  /**
   * Converts reviews to the client's declared native question tool.
   * Ordinary questions use it only when the client has no MCP form.
   * Preserves the original tool call ID. With no native declaration, the
   * gateway can use MCP elicitation or fail closed without a deadlock.
   */
  private async asNativeQuestion(
    binding: AppaPluginBinding,
    call: LlmProxyToolCallsContext["toolCalls"][number],
    /** The call carries a server-held review, not arguments the model wrote. */
    review: boolean,
  ): Promise<LlmProxyToolCallsContext["toolCalls"][number]> {
    const native = binding.adapter?.nativeQuestion;
    const direct =
      !review &&
      native?.fromNativeQuestion &&
      nativeQuestionName(binding, call.name) &&
      releasesUserQuestion(binding, call)
        ? native.fromNativeQuestion(argumentRecordOf(call.arguments))
        : undefined;
    if (
      (!review && native?.requiresNativeForm !== true) ||
      !native?.fromAskUser ||
      (!direct && !isSpecialToolMember(binding, call, "askUser")) ||
      native.isAvailable?.(binding.requestHeaders, binding.requestBody) ===
        false ||
      !declaresNativeQuestion(binding, native.toolName) ||
      (!direct &&
        archestraMcpBranding.getToolShortName(
          this.canonicalize(binding, call),
        ) !== TOOL_ASK_USER_SHORT_NAME)
    ) {
      return call;
    }
    // A question the gateway would refuse stays its call, so the gateway
    // refuses it rather than the client showing it.
    if (
      !review &&
      !direct &&
      !isOrdinaryAskUserQuestion(argumentRecordOf(call.arguments))
    )
      return call;
    const parsed = direct ?? parseAskUserArguments(call.arguments);
    if (!parsed) return call;
    if (parsed.allowMultiple && native.supportsMultiple === false) return call;
    const limit = review
      ? native.maxOptions
      : (native.maxConvertedOptions ?? native.maxOptions);
    if (limit !== undefined && parsed.options.length > limit) return call;
    const ordinaryArgs = {
      question: parsed.question,
      header: parsed.header,
      allowMultiple: parsed.allowMultiple,
      options: parsed.options.map(({ label, description }) => ({
        label,
        description,
      })),
    };
    if (!review && native.ordinaryResultFromAskUser) {
      // Keep the legacy grouped format readable across replicas. Older code
      // must not see single-card entries: its decoder drops the fourth choice.
      const key =
        native.maxOptions !== undefined &&
        parsed.options.length > native.maxOptions
          ? ordinaryQuestionCacheKey
          : ordinaryQuestionPresentationCacheKey;
      await cacheManager.set(
        key({ session: binding.session, id: call.id }),
        {
          ...ordinaryArgs,
          archestraQuestionSource: {
            kind: direct ? "native" : "gateway",
            name: call.name,
            ...(call.namespace ? { namespace: call.namespace } : {}),
          },
        } satisfies StoredOrdinaryQuestion,
        TimeInMs.Day,
      );
    }
    return {
      id: call.id,
      name: native.toolName,
      // An explicit empty namespace tells Responses rewrites not to inherit
      // the gateway namespace from the ask_user call this local tool replaces.
      namespace: "",
      arguments: JSON.stringify(
        native.fromAskUser(review ? parsed : ordinaryArgs, {
          headers: binding.requestHeaders,
          requestBody: binding.requestBody,
        }),
      ),
    };
  }

  /**
   * A call's canonical name, from its own name and the namespace it names. A
   * client's own tool is named the way the adapter records local tools; a
   * declaration the gateway attested is the gateway's, never the client's,
   * whatever the adapter's name heuristic says.
   */
  private canonicalize(
    binding: AppaPluginBinding,
    call: { name: string; namespace?: string },
  ): string {
    return canonicalCallName(binding, call);
  }

  /** The name resolution this binding's calls are ruled under. */
  private resolution(binding: AppaPluginBinding): ToolNameResolution {
    return toolNameResolution(binding);
  }

  /**
   * The identity a call is ruled on. A `run_tool` dispatch is evaluated as the
   * tool it targets — target name and `tool_args` — so the denial the model
   * reads, and the call history restores, name that tool exactly as if the
   * client had called it directly. The unwrap is the same one evaluation used,
   * so the notice can never describe a different call than the one ruled on.
   */
  private policyIdentity(
    binding: AppaPluginBinding,
    call: LlmProxyToolCallsContext["toolCalls"][number],
  ): {
    name: string;
    arguments: string | Record<string, unknown>;
    custom: boolean;
    namespace?: string;
    /** The client's dispatch tool, when the call reached its target through it. */
    dispatch?: string;
  } {
    const [normalized] = normalizeToolCallsForPolicy(
      [
        {
          name: call.name,
          arguments: call.arguments,
          namespace: call.namespace,
        },
      ],
      this.resolution(binding),
    );
    if (
      normalized.isRunToolDispatchTarget ||
      normalized.isNativeDispatchTarget
    ) {
      // The target has no declaration of its own on this wire: it is neither a
      // free-form custom tool nor namespaced, whatever the wrapper's
      // declaration says.
      return {
        name: normalized.toolCallName,
        arguments: normalized.toolCallArgs,
        custom: false,
        dispatch: call.name,
      };
    }
    if (isSpecialToolMember(binding, call, "control")) {
      const record = argumentRecordOf(call.arguments);
      const unstamped = record
        ? withoutStampedArguments({
            tool: TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
            args: record,
          })
        : undefined;
      return {
        name: call.name,
        arguments:
          unstamped && typeof call.arguments === "string"
            ? JSON.stringify(unstamped)
            : (unstamped ?? call.arguments),
        custom: binding.request.customTools.has(call.name),
        namespace: call.namespace,
      };
    }
    return {
      name: call.name,
      arguments: call.arguments,
      custom: binding.request.customTools.has(call.name),
      namespace: call.namespace,
    };
  }

  /**
   * Whether this session was already refused once for a request without the
   * gateway remedy tools. Records the current refusal so the next one counts.
   */
  /**
   * The notice tool name a denial is released under when the client declares
   * no notice tool, for a client that answers an undeclared call with an error
   * result. The ruling the call's result shows is kept first: the runtime
   * would answer it with the plans this client cannot act on. None when the
   * client declares that name, where it would run, or the ruling is not kept.
   */
  private async undeclaredNoticeCarrier(params: {
    binding: AppaPluginBinding;
    context: LlmProxyToolCallsContext;
    session: OpenAppaSession;
    callId: string;
    ruling: string;
  }): Promise<string | undefined> {
    const { binding } = params;
    if (
      !binding.adapter?.answersUndeclaredCalls ||
      params.context.interactionType !== "anthropic:messages"
    )
      return undefined;
    const name = archestraMcpBranding.getToolName(
      TOOL_GET_REMEDY_PLANS_SHORT_NAME,
    );
    const declared = [
      ...binding.request.declaredTools,
      ...(binding.request.heldTools ?? []),
    ];
    if (declared.some((tool) => tool.name === name)) return undefined;
    try {
      await cacheManager.set(
        carriedRulingKey({ session: params.session, callId: params.callId }),
        params.ruling,
        PROXY_NOTICE_RETENTION_MS,
      );
    } catch (error) {
      logger.warn({ err: error }, "OpenAPPA could not keep a carried ruling");
      return undefined;
    }
    return name;
  }

  private async remedyToolsMissingBefore(
    session: OpenAppaSession,
  ): Promise<boolean> {
    return seenBefore(CacheKey.OpenAppaRemedyToolsMissing, session);
  }

  /**
   * The client's declared wait or catalog tool. Grok may recover a lost catalog
   * once per user turn; without a known turn, retain the session-wide budget.
   * Other clients keep their one initial wait before a remedyless refusal.
   */
  private async pendingServersTool(
    binding: AppaPluginBinding,
    session: OpenAppaSession,
    resources: Map<PropertyKey, unknown>,
  ): Promise<{ name: string; arguments: string } | undefined> {
    const isDeclared = (name: string) =>
      binding.request.declaredTools.some(
        (tool) => tool.name === name && !tool.namespace,
      );
    const waitCall =
      binding.adapter?.pendingServersTool &&
      isDeclared(binding.adapter.pendingServersTool)
        ? { name: binding.adapter.pendingServersTool, arguments: "{}" }
        : undefined;
    if (
      waitCall &&
      !(await seenBefore(CacheKey.OpenAppaRemedyToolsAwaited, session))
    ) {
      return waitCall;
    }
    const searchCall = binding.request.defersTools
      ? binding.adapter?.gatewayToolsSearch?.(archestraMcpBranding.serverName)
      : undefined;
    if (!searchCall || !isDeclared(searchCall.name)) return undefined;
    const grokDeferred = resources.get(GROK_DEFERRED_TOOLS) as
      | GrokDeferredToolRecovery
      | undefined;
    if (binding.adapter?.id === "grok-build" && grokDeferred) {
      const recovery = grokDeferred.recoverySearch(searchCall);
      if (recovery !== undefined) return recovery ? searchCall : undefined;
    }
    return (await seenBefore(CacheKey.OpenAppaRemedyToolsSearched, session))
      ? undefined
      : searchCall;
  }
}

/**
 * Why a refused call got no remedy, and what the person does about it. The
 * client's adapter knows where its gateway state is seen and how to sign in.
 * Without one, the first miss in a session is read as tools still loading.
 */
function remedylessRefusalNote(params: {
  binding: AppaPluginBinding;
  transient: boolean;
}): string {
  const server = archestraMcpBranding.serverName;
  // A request with no tools at all is not a gateway that is still loading or
  // needs a sign-in. The client known to send one is Codex in code mode, which
  // runs its tools outside the request, so the text names its setting.
  if (params.binding.request.declaredTools.length === 0) {
    return `[appa] This request listed no tools, so the ruling could not be offered as a remedy and the call is refused. Remedies need the ${server} MCP gateway tools in the request. Connect the gateway, then start a new session. In Codex, also set features.code_mode_host = false: code mode keeps its tools out of the request.`;
  }
  const lead = `[appa] This request did not include the ${server} MCP gateway tools, so no remedy plan can be used in this session, and a subagent started from it has the same limit. The call is refused.`;
  const hint = params.binding.adapter?.gatewayToolsHint?.(server);
  if (hint) return `${lead} ${hint}`;
  return params.transient
    ? `${lead} The gateway tools usually finish loading a moment after the session starts. Send your message again.`
    : `${lead} Connect this client to the ${server} MCP gateway, then start a new session.`;
}

/** `keyv_cache.key` is varchar(255), and Keyv stores each key as `keyv:<key>`. */
const MAX_CACHE_KEY_LENGTH = 255 - "keyv:".length;

/**
 * A session-scoped cache key. Agent-run session ids carry their caller's
 * scope, and encoded with a call id they can exceed the column, which fails
 * the write. A key that fits keeps its encoded form, so live sessions still
 * find what they stored; a longer one uses a fixed-length digest.
 */
function sessionScopedCacheKey(
  prefix: CacheKeyPrefix,
  scope: string,
): AllowedCacheKey {
  const encoded: AllowedCacheKey = `${prefix}-${Buffer.from(scope).toString("base64url")}`;
  if (encoded.length <= MAX_CACHE_KEY_LENGTH) return encoded;
  return `${prefix}-${createHash("sha256").update(scope).digest("base64url")}`;
}

function deniedCallClarificationKey(params: {
  session: OpenAppaSession;
  callId: string;
}): AllowedCacheKey {
  return sessionScopedCacheKey(
    CacheKey.OpenAppaDeniedCallClarification,
    JSON.stringify([
      params.session.organization_id,
      params.session.session_id,
      withoutTrajectoryStamp(params.callId),
    ]),
  );
}

/** The client's own report of a failed wait, so the model sees the real error. */
function waitFailure(wait: CommonToolResult): string {
  if (!wait.isError) return "";
  const reported =
    typeof wait.content === "string"
      ? wait.content
      : JSON.stringify(wait.content);
  return ` The wait itself failed, and the client reported:\n${reported}\n`;
}

const PROXY_NOTICE_RETENTION_MS = 30 * TimeInMs.Day;

async function recoverCompactedChildTranscriptReads(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  rootId: string;
  calls: readonly ToolCall[];
  blockedTranscriptCalls: ReadonlySet<string>;
}): Promise<Map<string, string>> {
  const { binding, session, rootId, calls, blockedTranscriptCalls } = params;
  const recovered = new Map<string, string>();
  const adapter = binding.adapter;
  if (!adapter || blockedTranscriptCalls.size === 0) return recovered;
  const candidates: Array<{
    callId: string;
    scopedChildId: string;
    targetNativeId: string | undefined;
  }> = [];
  for (const call of calls) {
    if (!blockedTranscriptCalls.has(call.id)) continue;
    if (
      adapter.classifyToolName(call.name, call.namespace) !== "local" ||
      localToolName(call.name) !== "Read"
    ) {
      continue;
    }
    const named = adapter.namesChildren({ rootId, arguments: call.arguments });
    if (named.length !== 1) continue;
    const [unscopedChildId] = named;
    const prefix = `${rootId}:`;
    candidates.push({
      callId: call.id,
      scopedChildId: withCallerScope(session, unscopedChildId),
      targetNativeId: unscopedChildId.startsWith(prefix)
        ? unscopedChildId.slice(prefix.length)
        : undefined,
    });
  }
  if (candidates.length === 0) return recovered;
  let returns: Awaited<ReturnType<typeof loadChildReturns>> = [];
  try {
    returns = await loadChildReturns({
      organizationId: session.organization_id,
      parentSessionId: session.session_id,
    });
  } catch {
    return recovered;
  }
  let deferredReturns: AppaParentDeferredReturnRecord[] | undefined;
  const loadDeferred = async (): Promise<AppaParentDeferredReturnRecord[]> => {
    if (deferredReturns !== undefined) return deferredReturns;
    try {
      deferredReturns = await loadParentDeferredReturns({
        session,
        controlToolName:
          binding.request.tools?.control.name ??
          binding.request.historicalControl?.toolName,
      });
    } catch {
      deferredReturns = [];
    }
    return deferredReturns;
  };
  for (const candidate of candidates) {
    const matching = returns.filter(
      (record) =>
        record.childSessionId === candidate.scopedChildId ||
        (candidate.targetNativeId !== undefined &&
          record.childNativeId === candidate.targetNativeId),
    );
    if (matching.length === 0) {
      const deferred = (await loadDeferred()).filter(
        (record) =>
          record.childSessionId === candidate.scopedChildId ||
          (candidate.targetNativeId !== undefined &&
            record.childNativeId === candidate.targetNativeId),
      );
      const deferredIds = new Set(
        deferred.map((record) => record.childSessionId),
      );
      if (deferred.length > 0 && deferredIds.size === 1) {
        const latestDeferred = deferred[0];
        const label =
          latestDeferred.childNativeId ??
          candidate.targetNativeId ??
          "subagent";
        recovered.set(
          candidate.callId,
          `[appa] Raw child transcript access is withheld; this subagent's answer (${label}) is awaiting review:\n\n${latestDeferred.notice}`,
        );
      }
      continue;
    }
    const childSessionIds = new Set(
      matching.map((record) => record.childSessionId),
    );
    if (childSessionIds.size !== 1) continue;
    const latest = matching[0];
    if (latest.spawnCallId) {
      try {
        await approveSpawnReturn({
          session,
          toolCallId: latest.spawnCallId,
          childId: latest.childSessionId,
          value: latest.value,
          crossedReturns: new Set(matching.map((entry) => entry.value)),
        });
      } catch (error) {
        if (!(error instanceof SpawnReturnNotReported)) {
          logger.warn(
            {
              err: error,
              sessionId: session.session_id,
              callId: candidate.callId,
              childId: latest.childSessionId,
            },
            "OpenAPPA withheld compacted child transcript recovery because parent spawn return approval failed",
          );
          continue;
        }
      }
    }
    const label =
      latest.childNativeId ?? candidate.targetNativeId ?? "subagent";
    recovered.set(
      candidate.callId,
      `[appa] Raw child transcript access is withheld; returning the Guardrails-admitted completion for ${label}:\n\n${latest.value}`,
    );
  }
  return recovered;
}

/** Without the retained notice the runtime answers its result as withheld. */
async function retainUnansweredNotice(params: {
  session: OpenAppaSession;
  callId: string;
  notice: string;
}): Promise<void> {
  try {
    await cacheManager.set(
      unansweredNoticeKey(params),
      params.notice,
      PROXY_NOTICE_RETENTION_MS,
    );
  } catch (err) {
    logger.warn({ err }, "OpenAPPA could not retain a denial's reason");
  }
}

/**
 * Drops what earlier rulings of these ids left for their results: the runtime
 * decided each one now. A call that keeps a notice keeps the one just retained.
 */
async function forgetSupersededRulings(
  session: OpenAppaSession,
  decided: readonly { callId: string; keepsNotice: boolean }[],
): Promise<void> {
  if (decided.length === 0) return;
  try {
    // A ruling carried on a stand-in call goes too: the id now names another call.
    await cacheManager.getAndDeleteMany(
      decided.flatMap(({ callId, keepsNotice }) => [
        notLoadedRulingKey({ session, callId }),
        carriedRulingKey({ session, callId }),
        ...(keepsNotice ? [] : [unansweredNoticeKey({ session, callId })]),
      ]),
    );
  } catch (err) {
    logger.warn({ err }, "OpenAPPA could not drop superseded denial reasons");
  }
}

function unansweredNoticeKey(params: {
  session: OpenAppaSession;
  callId: string;
}): AllowedCacheKey {
  return sessionScopedCacheKey(
    CacheKey.OpenAppaUnansweredAnnotationNotice,
    JSON.stringify([
      params.session.organization_id,
      params.session.session_id,
      withoutTrajectoryStamp(params.callId),
    ]),
  );
}

/** A ruling whose remedy continuation is due, and how much history followed it. */
type RemedyContinuation = {
  callId: string;
  /** Results after the ruling in the request that carried it. */
  laterResults: number;
};

/**
 * Result counts after a ruling at which its continuation was delivered, as
 * sorted, disjoint, non-adjacent `[first, last]` ranges. A request is only
 * guided at a count below every guided one (or at a guided one), so replays
 * of ever shorter histories form one range: the record stays small without
 * dropping any guided history.
 */
type GuidedHistories = Array<[number, number]>;

/**
 * Records that the history `continuation` describes was told to apply the
 * ruling's plan. Every guided history is kept, so a replay of any of them is
 * guided again, and overlapping requests cannot drop each other's record.
 */
async function recordRemedyContinuation(params: {
  session: OpenAppaSession;
  continuation: RemedyContinuation;
}): Promise<void> {
  const key = remedyContinuationDeliveredKey({
    session: params.session,
    callId: params.continuation.callId,
  });
  const { laterResults } = params.continuation;
  try {
    await cacheManager.withLock(key, async (cache) => {
      const guided = guidedHistories(await cache.get<unknown>(key));
      if (isGuidedHistory(guided, laterResults)) return;
      await cache.set(
        key,
        withGuidedHistory(guided, laterResults),
        TimeInMs.Day,
      );
    });
  } catch (err) {
    // Without the record the next request is guided once more, as before.
    logger.warn(
      { err, sessionId: params.session.session_id },
      "OpenAPPA could not record a delivered remedy continuation",
    );
  }
}

/** Reads a stored record; anything malformed counts as no record. */
function guidedHistories(value: unknown): GuidedHistories {
  if (!Array.isArray(value)) return [];
  const ranges: GuidedHistories = [];
  for (const range of value) {
    if (
      !Array.isArray(range) ||
      range.length !== 2 ||
      !Number.isInteger(range[0]) ||
      !Number.isInteger(range[1]) ||
      range[0] < 0 ||
      range[1] < range[0]
    )
      return [];
    ranges.push([range[0], range[1]]);
  }
  return ranges.reduce(withGuidedRange, []);
}

function isGuidedHistory(guided: GuidedHistories, count: number): boolean {
  return guided.some(([first, last]) => first <= count && count <= last);
}

function withGuidedHistory(
  guided: GuidedHistories,
  count: number,
): GuidedHistories {
  return withGuidedRange(guided, [count, count]);
}

/** Inserts `range`, merging it with ranges it overlaps or touches. */
function withGuidedRange(
  guided: GuidedHistories,
  range: [number, number],
): GuidedHistories {
  const merged: GuidedHistories = [];
  for (const [first, last] of [...guided, range].sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && first <= previous[1] + 1)
      previous[1] = Math.max(previous[1], last);
    else merged.push([first, last]);
  }
  return merged;
}

function remedyContinuationDeliveredKey(params: {
  session: OpenAppaSession;
  callId: string;
}): AllowedCacheKey {
  return sessionScopedCacheKey(
    CacheKey.OpenAppaRemedyContinuationDelivered,
    `${params.session.organization_id}:${params.session.session_id}:${withoutTrajectoryStamp(params.callId)}`,
  );
}

function notLoadedRulingKey(params: {
  session: OpenAppaSession;
  callId: string;
}): AllowedCacheKey {
  return sessionScopedCacheKey(
    CacheKey.OpenAppaNotLoadedRuling,
    `${params.session.organization_id}:${params.session.session_id}:${withoutTrajectoryStamp(params.callId)}`,
  );
}

function carriedRulingKey(params: {
  session: OpenAppaSession;
  callId: string;
}): AllowedCacheKey {
  return sessionScopedCacheKey(
    CacheKey.OpenAppaCarriedRuling,
    `${params.session.organization_id}:${params.session.session_id}:${withoutTrajectoryStamp(params.callId)}`,
  );
}

/** Whether the request declares the tool this call names, as the client spells it. */
function isDeclaredCall(
  binding: AppaPluginBinding,
  call: { name: string; namespace?: string },
): boolean {
  return binding.request.declaredTools.some(
    (tool) => tool.name === call.name && sameNamespace(tool, call),
  );
}

/**
 * Whether two tools share a namespace. An empty namespace is none: a declared
 * local tool has no namespace, and the native question that replaces ask_user
 * carries an explicit empty one.
 */
function sameNamespace(
  a: { namespace?: string },
  b: { namespace?: string },
): boolean {
  return (a.namespace || undefined) === (b.namespace || undefined);
}

function notLoadedFeedback(params: {
  binding: AppaPluginBinding;
  call: { name: string; namespace?: string };
}): string {
  const { call } = params;
  const held = params.binding.request.heldTools?.some(
    (tool) => tool.name === call.name && sameNamespace(tool, call),
  );
  return held
    ? `[appa] ${call.name} cannot be used until ${TOOL_GET_REMEDY_PLANS_SHORT_NAME} and ${TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME} are both loaded. Search for the one that is missing with your tool search, then call it again.`
    : `[appa] ${call.name} is not loaded in this session. Search for it with your tool search, then call it again.`;
}

/** Whether `flag` was already set for this session today. Sets it. */
async function seenBefore(
  flag:
    | typeof CacheKey.OpenAppaRemedyToolsMissing
    | typeof CacheKey.OpenAppaRemedyToolsAwaited
    | typeof CacheKey.OpenAppaRemedyToolsSearched,
  session: OpenAppaSession,
): Promise<boolean> {
  const key = sessionScopedCacheKey(
    flag,
    `${session.organization_id}:${session.session_id}`,
  );
  if (await cacheManager.get<boolean>(key)) return true;
  await cacheManager.set(key, true, TimeInMs.Day);
  return false;
}

async function correlatedClaudeTeammateId(
  params: Parameters<typeof appaTrajectory>[0],
): Promise<string | undefined> {
  const trusted = params.trustedContext;
  const matchContext = {
    headers: params.headers,
    requestBody: params.requestBody,
    trustedContext: { ...trusted, session: { ...trusted.session } },
  };
  const adapter = params.adapters.find((candidate) =>
    candidate.matches(matchContext),
  );
  if (!adapter || !isClaudeCodeFamilyAdapter(adapter.id)) return undefined;
  const native = claudeCodeNativeChildIds(matchContext);
  const parentNativeId = nativeId(native.parentNativeId);
  const childNativeId = nativeId(native.childNativeId);
  const nativeConversationId = adapter.nativeConversationId(matchContext);
  if (
    !parentNativeId ||
    !childNativeId ||
    childNativeId === parentNativeId ||
    childNativeId !== nativeConversationId
  )
    return undefined;

  const session = trusted.session;
  const receipt = trusted.request.childTrajectoryReceipts?.find((candidate) =>
    verifyChildTrajectoryReceipt({
      receipt: candidate,
      organizationId: session.organization_id,
      callerId: session.caller_id,
      spawnerNativeId: parentNativeId,
      nativeConversationId,
    }),
  );
  const marker =
    !receipt &&
    trusted.request.delegation?.markers.find(
      (candidate) =>
        !`:${candidate.parentId}:`.includes(`:${childNativeId}:`) &&
        verifyDelegatedPrompt({
          marker: candidate,
          organizationId: session.organization_id,
          callerId: session.caller_id,
          spawnerNativeId: parentNativeId,
        }) !== undefined,
    );
  const spawnCallId = marker ? marker.spawnCallId : receipt?.spawnCallId;
  if (!spawnCallId) return undefined;
  const parentId = marker ? marker.parentId : receipt?.parentId;
  if (!parentId) return undefined;
  const aliases = await OpenAppaSpawnCorrelationModel.allowedSpawnAliases({
    organizationId: session.organization_id,
    callerId: session.caller_id,
    parentSessionId: withCallerScope(session, parentId),
  });
  const ids = new Set(
    aliases.flatMap((alias) => {
      if (
        withoutTrajectoryStamp(alias.spawnCallId) !==
        withoutTrajectoryStamp(spawnCallId)
      )
        return [];
      const launch = alias.launchText
        ? adapter.launchIdentity?.(alias.launchText)
        : undefined;
      if (!alias.name || !/^[A-Za-z0-9_-]{1,64}$/.test(alias.name)) return [];
      if (launch && launch.name !== alias.name) return [];
      if (!marker && alias.name !== receipt?.childNativeId) return [];
      // Launch acknowledgements are control/status, not necessarily stored
      // results. The allowed native call supplies the stable teammate name.
      return [alias.name];
    }),
  );
  if (ids.size > 1)
    throw new ApiError(
      409,
      "OpenAPPA found conflicting teammate launch identities for this spawn",
    );
  return [...ids][0];
}

type RuntimeCall = {
  action: string;
  args: Record<string, unknown>;
  gatewayId?: string;
  wrapper?: Record<string, unknown>;
  stringArgs?: boolean;
  spawn: boolean;
  /** A spawn this process runs to its end before the call returns. */
  foreground: boolean;
};

const runtimeToolActions = new Set<string>(OPENAPPA_RUNTIME_TOOL_SHORT_NAMES);

/** The canonical name a call is ruled under, by the session's tool identity. */
function canonicalCallName(
  params: {
    identity: AppaTrustedContext["toolIdentity"];
    adapter: AppaClientAdapter | undefined;
  },
  call: { name: string; namespace?: string },
): string {
  if (
    !params.identity.attestationOf(call.name, call.namespace) &&
    params.adapter?.classifyToolName(call.name, call.namespace) === "local"
  ) {
    return params.identity.canonicalize(
      params.adapter.normalizeLocalToolName(call.name),
    );
  }
  return params.identity.canonicalize(call.name, call.namespace);
}

function toolNameResolution(params: {
  identity: AppaTrustedContext["toolIdentity"];
  adapter: AppaClientAdapter | undefined;
}): ToolNameResolution {
  return {
    canonicalize: (name: string, namespace?: string) =>
      canonicalCallName(params, { name, namespace }),
    looseRunToolDispatch: params.identity.looseRunToolDispatch,
    nativeDispatch: params.adapter?.nativeDispatch?.bind(params.adapter),
  };
}

/** The call as released: its arguments, or its `run_tool` target's, carry the proof. */
function signedCall(params: {
  call: ToolCall;
  runtime: RuntimeCall;
  proof: string;
}): ToolCall {
  const { call, runtime } = params;
  const signed = {
    ...runtime.args,
    [RUNTIME_TOOL_PROOF_ARGUMENT]: params.proof,
  };
  return {
    ...call,
    arguments: runtime.wrapper
      ? {
          ...runtime.wrapper,
          tool_args: runtime.stringArgs ? JSON.stringify(signed) : signed,
        }
      : signed,
  };
}

const UUID_IDENTIFIER_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function preflightInvalidRunToolCalls(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  calls: readonly ToolCall[];
  resolution: ToolNameResolution;
}): Promise<Map<string, string>> {
  const invalid = new Map<string, string>();
  const preflight = params.binding.preflightRunToolArgs;
  if (
    !preflight ||
    !UUID_IDENTIFIER_PATTERN.test(params.session.organization_id)
  ) {
    return invalid;
  }
  const userId = params.session.caller_id?.startsWith("user:")
    ? params.session.caller_id.slice("user:".length)
    : undefined;
  for (const call of params.calls) {
    if (
      params.binding.request.defersTools &&
      !isDeclaredCall(params.binding, call)
    ) {
      continue;
    }
    const [target] = normalizeToolCallsForPolicy([call], params.resolution);
    if (!target?.isRunToolDispatchTarget) continue;
    const wrapperArgs = argumentRecordOf(call.arguments);
    if (
      !wrapperArgs ||
      typeof wrapperArgs.tool_name !== "string" ||
      wrapperArgs.tool_name.length === 0
    ) {
      continue;
    }
    const parsedToolArgs =
      wrapperArgs.tool_args === undefined
        ? {}
        : readRunToolArgs(wrapperArgs.tool_args);
    if (!parsedToolArgs) continue;
    const agentId =
      params.binding.identity.attestationOf(call.name, call.namespace)
        ?.gatewayId ?? params.binding.profileId;
    if (!UUID_IDENTIFIER_PATTERN.test(agentId)) continue;
    try {
      const refusal = await preflight({
        requestedName: wrapperArgs.tool_name,
        toolArgs: parsedToolArgs,
        agentId,
        organizationId: params.session.organization_id,
        userId,
        ...(params.binding.conversationId
          ? { conversationId: params.binding.conversationId }
          : {}),
      });
      if (refusal) invalid.set(call.id, refusal);
    } catch (error) {
      logger.warn(
        { err: error, tool: wrapperArgs.tool_name, callId: call.id },
        "OpenAPPA run_tool target schema preflight failed; continuing to policy evaluation",
      );
    }
  }
  return invalid;
}

async function resolveRuntimeCalls(params: {
  organizationId: string;
  profileId: string;
  identity: AppaTrustedContext["toolIdentity"];
  calls: readonly ToolCall[];
  resolution: ToolNameResolution;
}): Promise<Map<string, RuntimeCall>> {
  const result = new Map<string, RuntimeCall>();
  for (const call of params.calls) {
    const [target] = normalizeToolCallsForPolicy([call], params.resolution);
    // Already canonical: the call's own resolved name, or the tool `run_tool`
    // dispatches. It is not a wire spelling, and resolving it as one marks it
    // foreign behind an attested gateway, so the call would go out unsigned.
    const action =
      archestraMcpBranding.getToolShortName(target.toolCallName) ??
      target.toolCallName;
    if (!runtimeToolActions.has(action) && !isAgentTool(action)) continue;
    const args = argumentRecordOf(target.toolCallArgs);
    if (!args) continue;
    const wrapper = target.isRunToolDispatchTarget
      ? argumentRecordOf(call.arguments)
      : undefined;
    // run_tool refuses tool_args it cannot read, so that call never runs and
    // gets no proof.
    if (wrapper && !readRunToolArgs(wrapper.tool_args)) continue;
    const gatewayId = params.identity.attestationOf(
      call.name,
      call.namespace,
    )?.gatewayId;
    result.set(call.id, {
      action,
      args,
      ...(gatewayId ? { gatewayId } : {}),
      spawn: false,
      foreground: false,
      ...(wrapper
        ? { wrapper, stringArgs: typeof wrapper.tool_args === "string" }
        : {}),
    });
  }
  if (
    [...result.values()].some(
      (call) =>
        call.action === TOOL_START_AGENT_RUN_SHORT_NAME ||
        isAgentTool(call.action),
    )
  ) {
    const { organizationId } = params;
    const [runtimeTargets, spawnTargets] = await Promise.all([
      AgentModel.findRuntimeTargets(organizationId),
      AgentModel.findSpawnTargets(organizationId),
    ]);
    const ids = new Set(runtimeTargets.map((target) => target.id));
    const runtimeNames = new Set(
      runtimeTargets.map(
        (target) => `${AGENT_TOOL_PREFIX}${slugify(target.name)}`,
      ),
    );
    // Delegating to one of the organization's own agents, in a runtime or in
    // this process, starts a child trajectory. Built-in subagents do not.
    const names = new Set([
      SELF_FORK_TOOL_NAME,
      ...runtimeNames,
      ...spawnTargets.map(
        (target) => `${AGENT_TOOL_PREFIX}${slugify(target.name)}`,
      ),
    ]);
    const candidatePoolByCaller = new Map<string, Promise<boolean>>();
    const hasCandidateSubagents = (callerAgentId: string): Promise<boolean> => {
      let cached = candidatePoolByCaller.get(callerAgentId);
      if (!cached) {
        cached = callerHasCandidateRuntimeSubagents({
          callerAgentId,
          organizationId,
        });
        candidatePoolByCaller.set(callerAgentId, cached);
      }
      return cached;
    };
    for (const call of result.values()) {
      if (call.action === TOOL_START_AGENT_RUN_SHORT_NAME) {
        const rawAgentId =
          typeof call.args.agent_id === "string"
            ? call.args.agent_id.trim()
            : null;
        if (rawAgentId && rawAgentId.length > 0) {
          call.spawn = ids.has(rawAgentId) || runtimeNames.has(rawAgentId);
        } else if (call.args.agent_id === undefined || rawAgentId === "") {
          call.spawn = await hasCandidateSubagents(
            call.gatewayId ?? params.profileId,
          );
        } else {
          call.spawn = false;
        }
      } else {
        call.spawn = names.has(call.action);
        // A runtime or a load-balanced pool takes the delegation to the
        // background; every other target of the organization runs here.
        call.foreground = call.spawn && !runtimeNames.has(call.action);
      }
    }
  }
  return result;
}

/**
 * The results of released spawns whose in-process child already returned. The
 * child's turn crossed its value at its end; the parent receives exactly those
 * bytes, recorded as the spawn's result. A spawn with no crossed return is a
 * runtime launch, or a child that failed or was withheld.
 */
async function admitSubagentReturns(params: {
  session: OpenAppaSession;
  spawnIds: ReadonlyMap<string, { noReturn?: boolean }>;
}): Promise<Map<string, string>> {
  const returns = await withCapturedGuardrailsActivation("active", () =>
    Promise.all(
      [...params.spawnIds.keys()].map(async (spawnCallId) => {
        const child = subagentChildSession(params.session, spawnCallId);
        const [latest] = await loadChildReturns({
          organizationId: params.session.organization_id,
          parentSessionId: params.session.session_id,
          childSessionId: child.session_id,
          operationPrefix: subagentReturnPrefix(spawnCallId),
        });
        return { spawnCallId, childId: child.session_id, latest };
      }),
    ),
  );
  const admitted = new Map<string, string>();
  for (const { spawnCallId, childId, latest } of returns) {
    if (!latest) continue;
    await approveSpawnReturn({
      session: params.session,
      toolCallId: spawnCallId,
      childId,
      value: latest.value,
    });
    const delivered =
      latest.value === "" && params.spawnIds.get(spawnCallId)?.noReturn
        ? NO_RETURN_SUBAGENT_COMPLETED
        : latest.value;
    admitted.set(spawnCallId, delivered);
  }
  return admitted;
}

/**
 * The runtime's notice for each spawn whose subagent's answer was deferred,
 * which the session reads as that spawn's result on every request, before and
 * after it decides. A spawn whose subagent has not stopped has none yet.
 */
async function loadDeferredReturns(params: {
  session: OpenAppaSession;
  spawnIds: readonly string[];
  controlToolName: string | undefined;
}): Promise<Map<string, string>> {
  const notices = await withCapturedGuardrailsActivation("active", () =>
    Promise.all(
      params.spawnIds.map(
        async (spawnCallId) =>
          [
            spawnCallId,
            await loadDeferredReturn({
              session: params.session,
              spawnCallId,
              controlToolName: params.controlToolName,
            }),
          ] as const,
      ),
    ),
  );
  return new Map(
    notices.flatMap(([id, notice]) => (notice === null ? [] : [[id, notice]])),
  );
}

/**
 * Notices that stand in for the foreground `tool_result`s of this session's
 * released native spawns whose child's answer was deferred, split into single
 * spawns (whose result is replaced by the notice) and synchronous fan-out
 * spawns such as `AgentSwarm` (whose result settles the fan-out window and
 * appends any deferred member notices).
 */
async function deferredNativeSpawnReturns(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  results: LlmProxyToolResultsContext["toolResults"];
  backgroundLaunches: ReadonlySet<string>;
}): Promise<{
  singleSpawns: Map<string, string>;
  fanOutSpawns: Map<string, string>;
}> {
  const adapter = params.binding.adapter;
  if (!adapter) {
    return { singleSpawns: new Map(), fanOutSpawns: new Map() };
  }
  const released = new Set(params.binding.request.releasedSpawnCalls);
  const named = new Set(
    (params.binding.request.childReturns?.completions ?? [])
      .filter((completion) => !completion.assistantOrigin)
      .flatMap((completion) =>
        [completion.envelopeId, completion.spawnCallId].flatMap((id) =>
          id ? [withoutTrajectoryStamp(id)] : [],
        ),
      ),
  );
  const singleIds: string[] = [];
  const fanOutIds: string[] = [];
  for (const result of params.results) {
    if (!adapter.isSpawnTool(result.name, result.namespace, result.arguments)) {
      continue;
    }
    const id = withoutTrajectoryStamp(result.id);
    if (
      !released.has(id) ||
      params.backgroundLaunches.has(id) ||
      named.has(id)
    ) {
      continue;
    }
    if (adapter.isFanOutSpawnTool?.(result.name, result.namespace) === true) {
      fanOutIds.push(id);
    } else {
      singleIds.push(id);
    }
  }
  const controlToolName =
    params.binding.request.tools?.control.name ??
    params.binding.request.historicalControl?.toolName;
  const [singleSpawns, fanOutSpawns] = await Promise.all([
    singleIds.length > 0
      ? loadDeferredReturns({
          session: params.session,
          spawnIds: singleIds,
          controlToolName,
        })
      : Promise.resolve(new Map<string, string>()),
    fanOutIds.length > 0
      ? loadFanOutDeferredReturns({
          session: params.session,
          spawnIds: fanOutIds,
          controlToolName,
        })
      : Promise.resolve(new Map<string, string>()),
  ]);
  return { singleSpawns, fanOutSpawns };
}

async function loadFanOutDeferredReturns(params: {
  session: OpenAppaSession;
  spawnIds: readonly string[];
  controlToolName: string | undefined;
}): Promise<Map<string, string>> {
  const wanted = new Set(params.spawnIds);
  const owned = await withCapturedGuardrailsActivation("active", () =>
    loadParentDeferredReturns({
      session: params.session,
      controlToolName: params.controlToolName,
    }),
  );
  const grouped = new Map<string, string[]>();
  for (const entry of owned) {
    if (!entry.spawnCallId || !wanted.has(entry.spawnCallId)) continue;
    const list = grouped.get(entry.spawnCallId);
    if (list) list.push(entry.notice);
    else grouped.set(entry.spawnCallId, [entry.notice]);
  }
  return new Map(
    [...grouped.entries()].map(([id, notices]) => [id, notices.join("\n\n")]),
  );
}

/**
 * An Archestra delegation call declares its own child's return: deferred by
 * default when it runs in-process and the caller has the control tool to
 * accept or discard a narrowing answer; schema-attested when it names a
 * `return_schema`; and as-spoken for detached background runtime jobs
 * (`start_agent_run` / `!call.foreground`) unless an explicit inline or ahead
 * declaration overrides it.
 */
function delegationReturnDeclaration(
  call: RuntimeCall | undefined,
  decides: boolean,
): SpawnReturnDeclaration | undefined {
  if (
    !call?.spawn ||
    (!isAgentTool(call.action) &&
      call.action !== TOOL_START_AGENT_RUN_SHORT_NAME)
  ) {
    return undefined;
  }
  const schema = call.args.return_schema;
  if (isRecord(schema)) return { kind: "attested", schema };
  return isAgentTool(call.action) && decides && call.foreground
    ? { kind: "deferred" }
    : { kind: "as_spoken" };
}

async function releasedRuntimeSpawns(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  toolResults: LlmProxyToolResultsContext["toolResults"];
}): Promise<
  Map<string, { defersReturn: boolean; noReturn: boolean; delegation: boolean }>
> {
  const possible = params.toolResults.filter((answer) => {
    const name = params.binding.identity.canonicalize(
      answer.name,
      answer.namespace,
    );
    const action = archestraMcpBranding.getToolShortName(name) ?? name;
    return (
      action === "run_tool" ||
      runtimeToolActions.has(action) ||
      isAgentTool(action)
    );
  });
  const calls = await OpenAppaSpawnCorrelationModel.releasedCalls({
    organizationId: params.session.organization_id,
    callerId: params.session.caller_id,
    sessionId: params.session.session_id,
    toolCallIds: possible.map((answer) => withoutTrajectoryStamp(answer.id)),
  });
  return new Map(
    [...calls]
      .filter(([, call]) => {
        const action =
          archestraMcpBranding.getToolShortName(call.tool) ?? call.tool;
        return (
          call.spawn &&
          (action === TOOL_START_AGENT_RUN_SHORT_NAME ||
            action === SUBAGENT_TOOL ||
            isAgentTool(action))
        );
      })
      .map(([id, call]) => [
        id,
        {
          defersReturn: call.defersReturn,
          noReturn: call.noReturn,
          delegation:
            (archestraMcpBranding.getToolShortName(call.tool) ?? call.tool) !==
            TOOL_START_AGENT_RUN_SHORT_NAME,
        },
      ]),
  );
}

/**
 * What the model reads as the result of a runtime launch: what the gateway
 * recorded for the call, in text written here. The result the client sends
 * back is not read, so its form and its text do not matter.
 *
 * A call with nothing recorded started no run. For a delegation it also has no
 * return that crossed, so the agent failed, was stopped or was withheld.
 */
function runtimeLaunchResult(
  outcome: RuntimeLaunchOutcome | undefined,
  delegation: boolean,
): string {
  if (!outcome) return delegation ? NO_DELEGATION_RESULT : NO_RECORDED_RUN;
  if (outcome.kind === "launched") {
    return JSON.stringify({
      run_id: outcome.session_id,
      ...(outcome.state ? { state: outcome.state } : {}),
      run_url: agentRunUrl(outcome.session_id),
      next_step: submittedRunNextStep({
        reportsToThread: outcome.reports_to_thread === true,
      }),
    });
  }
  const text = RUNTIME_LAUNCH_FAILURE_TEXT[outcome.reason];
  return outcome.reason === "credentials_needed" && outcome.setup_url
    ? `${text} Put this link in your reply text, never inside a question form, so the user can add them, then start the run again: ${outcome.setup_url}`
    : text;
}

const NO_DELEGATION_RESULT =
  "This agent did not return an answer. It may have hit an error or been stopped. Try again. If it fails again, tell the user the agent could not complete the task.";

const NO_RECORDED_RUN = "The run did not start. Try starting it again.";

/** One entry for each reason, so a new reason does not compile without text. */
const RUNTIME_LAUNCH_FAILURE_TEXT: Record<RuntimeLaunchFailureReason, string> =
  {
    agent_not_found: "No runtime was started. The Agent was not found.",
    credentials_needed:
      "No runtime was started. This Agent's Agent Runtime needs credentials that are not set up yet.",
    credentials_misconfigured:
      "No runtime was started. This Agent is missing shared Agent Runtime credentials that an administrator must configure.",
    credentials_admin_only:
      "No runtime was started. Only admins can run this Agent, because it uses an organization credential. Ask an admin to run it for you.",
    model_unready:
      "No runtime was started. This Agent's model or provider credential is not set up for your account.",
    backend_unavailable:
      "No runtime was started. The Agent Runtime backend is not available right now.",
    not_allowed:
      "No runtime was started. This caller is not allowed to start a run on the requested Agent.",
    invalid_request:
      "No runtime was started. The launch request parameters or limits are not valid for this Agent.",
    refused: "No runtime was started. OpenAPPA refused this launch.",
    failed:
      "No runtime was started. An internal error occurred while starting the run.",
  };

async function approveChildReturnCarriers(params: {
  binding: AppaPluginBinding;
  results: LlmProxyToolResultsContext["toolResults"];
  /** Spawn calls answered by a launch acknowledgment: their child runs on. */
  backgroundLaunches?: ReadonlySet<string>;
  /** Foreground single spawns whose deferred notice stands in for their result. */
  deferredSpawns?: ReadonlySet<string>;
  /**
   * The body is a translation of the client's wire, so text outside a tool
   * result can no longer be rewritten here.
   */
  translatedWire: boolean;
}): Promise<{
  updates: Record<string, string>;
  /** Results that read the withheld notice, whatever the runtime answers. */
  withheld: Set<string>;
  /** Results of children that ran while enforcement was off, with no crossing. */
  ignored: Set<string>;
  /** Previously governed results whose bytes the client removed from history. */
  omitted: Set<string>;
  /** Spawn results that carry no return: the child failed before it returned. */
  failedSpawns: Set<string>;
  /** Authenticated rejected returns reported as failed foreground dispatches. */
  rejectedSpawns: Set<string>;
  /** Spawn calls whose child's return arrived in this request. */
  settledSpawns: Set<string>;
}> {
  const completions = params.binding.request.childReturns?.completions ?? [];
  const adapter = params.binding.adapter;
  const otherTasks = await retrievalsOfOtherTasks(params);
  const nativeResults = params.results.filter(
    (result) =>
      params.binding.request.restoredNoticeCallIds?.has(result.id) !== true &&
      !otherTasks.has(result) &&
      params.deferredSpawns?.has(withoutTrajectoryStamp(result.id)) !== true &&
      adapter?.isChildCompletionResult?.(result) === true,
  );
  const ignored = new Set<string>();
  const omitted = new Set<string>();
  const failedSpawns = new Set<string>();
  const rejectedSpawns = new Set<string>();
  const settledSpawns = new Set<string>();
  const withheld = new Set<string>();
  const updates: Record<string, string> = Object.create(null);
  const directSpawnResults = new Set(
    params.results
      .filter((result) =>
        adapter?.isSpawnTool(result.name, result.namespace, result.arguments),
      )
      .map((result) => withoutTrajectoryStamp(result.id)),
  );
  const returned = () => ({
    updates,
    withheld,
    ignored,
    omitted,
    failedSpawns,
    rejectedSpawns,
    settledSpawns,
  });
  // A result the proxy cannot admit reads one fixed notice, so nothing it
  // carried reaches the parent, and the session goes on. A spawn's own result
  // closes that spawn as failed, the runtime's terminal outcome.
  const withholdResult = (
    result: (typeof params.results)[number],
    reason: string,
  ) => {
    if (withheld.has(result.id)) return;
    withheld.add(result.id);
    updates[result.id] = WITHHELD_CHILD_RETURN;
    if (directSpawnResults.has(withoutTrajectoryStamp(result.id)))
      failedSpawns.add(result.id);
    logger.info(
      {
        sessionId: params.binding.session.session_id,
        resultId: result.id,
        reason,
      },
      "OpenAPPA withheld a subagent result",
    );
  };
  const withheldEnvelopes = new Set<string>();
  // A text slot outside a tool result is rewritten whole, so every return it
  // carried is gone from the parent's wire, and none is approved.
  const withheldSlots = new Set<() => void>();
  const withholdCompletion = (
    completion: AppaChildReturnCompletion,
    reason: string,
  ) => {
    const envelopeId =
      completion.envelopeId && withoutTrajectoryStamp(completion.envelopeId);
    const carriers = params.results.filter(
      (result) => withoutTrajectoryStamp(result.id) === envelopeId,
    );
    if (carriers.length === 0 && params.translatedWire)
      // The return's text already went into the translation unchecked.
      throw new ApiError(
        409,
        "OpenAPPA cannot withhold a subagent result outside a tool result on a translated wire.",
      );
    completion.withhold();
    if (envelopeId) withheldEnvelopes.add(envelopeId);
    else withheldSlots.add(completion.withhold);
    for (const result of carriers) withholdResult(result, reason);
    if (carriers.length === 0)
      logger.info(
        {
          sessionId: params.binding.session.session_id,
          spawnCallId: completion.spawnCallId,
          childNativeId: completion.childNativeId,
          reason,
        },
        "OpenAPPA withheld a subagent result",
      );
  };
  // Grok replaces a result too old to keep with a fixed placeholder. It
  // carries no child bytes, so it stays omitted rather than restoring the old
  // output or submitting a new return to the runtime.
  if (adapter?.id === "grok-build")
    for (const result of nativeResults)
      if (result.content === GROK_OMITTED_TOOL_RESULT) omitted.add(result.id);
  const completionResults = nativeResults.filter(
    (result) => !omitted.has(result.id),
  );
  // Child-result envelopes the loop below rewrites whole.
  const rewrittenEnvelopes = new Set(
    completionResults.map((result) => withoutTrajectoryStamp(result.id)),
  );
  if (completions.length === 0 && completionResults.length === 0) {
    return returned();
  }
  // Display markers carry no authority. Assistant quotes are stripped from
  // the request but never treated as parent-bound completions.
  // The durable authority: the child returns this family crossed, retained by
  // the runtime at ChildEnd. Nothing the client carries proves a return.
  let records: AppaChildReturnRecord[];
  try {
    records = await withCapturedGuardrailsActivation("active", () =>
      loadChildReturns({
        organizationId: params.binding.session.organization_id,
        parentSessionId: params.binding.session.session_id,
      }),
    );
  } catch (error) {
    if (!(error instanceof ChildReturnLookupExceeded)) throw error;
    // Too long a history to read is no reason to stop the session: no
    // return here can be checked, so none reaches the parent.
    for (const completion of completions)
      if (!completion.assistantOrigin)
        withholdCompletion(completion, error.message);
    for (const result of completionResults)
      withholdResult(result, error.message);
    return returned();
  }
  const available = records
    // The runtime lists the newest return first, so the lowest rank is the
    // newest.
    .map((record, rank) => ({
      ...record,
      rank,
      ...(record.spawnCallId
        ? { spawnCallId: withoutTrajectoryStamp(record.spawnCallId) }
        : {}),
    }));
  // A child that answered a follow-up has more than one return, all under one
  // spawn call.
  const crossedByChild = new Map<string, Set<string>>();
  for (const record of available) {
    const crossed = crossedByChild.get(record.childSessionId) ?? new Set();
    crossed.add(record.value);
    crossedByChild.set(record.childSessionId, crossed);
  }
  // A child that ran while enforcement was off returned what the runtime did
  // not see. OpenAPPA ignores such a return only when the runtime has no
  // crossing at all for that spawn or child: any return of a child that
  // crossed is still checked against what crossed.
  const { reasons, children } = params.binding.unenforcedCalls;
  const crossedSpawns = new Set(available.map((record) => record.spawnCallId));
  const crossedChildren = new Set(
    available.map((record) => record.childNativeId),
  );
  const unenforcedReturn = (ids: {
    spawnCallId?: string;
    childNativeId?: string;
    envelopeId?: string;
  }) =>
    !(ids.spawnCallId !== undefined && crossedSpawns.has(ids.spawnCallId)) &&
    !(
      ids.childNativeId !== undefined && crossedChildren.has(ids.childNativeId)
    ) &&
    ((ids.spawnCallId !== undefined && reasons.has(ids.spawnCallId)) ||
      (ids.childNativeId !== undefined && children.has(ids.childNativeId)) ||
      (ids.envelopeId !== undefined && reasons.get(ids.envelopeId) === "made"));
  // The returns OpenAPPA ignores, by the result that carries them.
  const ignoredByEnvelope = new Map<string, AppaChildReturnCompletion[]>();
  // The returns of children that ended with no text, by the result that
  // carries them.
  const emptyByEnvelope = new Map<string, AppaChildReturnCompletion[]>();
  const rejectedByEnvelope = new Map<string, AppaChildReturnCompletion[]>();
  let rejections: Awaited<ReturnType<typeof loadChildRejections>> | undefined;
  type RankedRecord = AppaChildReturnRecord & { rank: number };
  // A return is admitted when its bytes equal a retained crossing. It is
  // attributed to every record it matches, so each of their spawns is
  // approved; `record` is the one whose bytes and coordinates are shown.
  const matched: Array<{
    completion: AppaChildReturnCompletion;
    record: RankedRecord;
    attributions: Array<{ record: RankedRecord; spawnCallId?: string }>;
  }> = [];
  const fanOutSettlements = new Map<
    string,
    { settled: boolean; noReturn: boolean }
  >();
  const launchedWorkflowTaskIds = collectLaunchedWorkflowTaskIds(
    params.binding.requestBody,
  );
  let parentDeferred: AppaParentDeferredReturnRecord[] | undefined;
  let spawnAliases: AllowedSpawnAlias[] | undefined;
  const getParentDeferred = async (): Promise<
    AppaParentDeferredReturnRecord[]
  > => {
    parentDeferred ??= await withCapturedGuardrailsActivation("active", () =>
      loadParentDeferredReturns({
        session: params.binding.session,
        controlToolName:
          params.binding.request.tools?.control.name ??
          params.binding.request.historicalControl?.toolName,
      }),
    );
    return parentDeferred;
  };
  const getSpawnAliases = async (): Promise<AllowedSpawnAlias[]> => {
    spawnAliases ??= await OpenAppaSpawnCorrelationModel.allowedSpawnAliases({
      organizationId: params.binding.session.organization_id,
      callerId: params.binding.session.caller_id,
      parentSessionId: params.binding.session.session_id,
    });
    return spawnAliases;
  };
  for (const completion of completions) {
    // Display-only echoes never consume a child's crossing.
    if (completion.assistantOrigin) continue;
    const expectedSpawn = completion.spawnCallId
      ? withoutTrajectoryStamp(completion.spawnCallId)
      : completion.envelopeId &&
          directSpawnResults.has(withoutTrajectoryStamp(completion.envelopeId))
        ? withoutTrajectoryStamp(completion.envelopeId)
        : undefined;
    if (
      expectedSpawn !== undefined &&
      params.deferredSpawns?.has(expectedSpawn)
    ) {
      settledSpawns.add(expectedSpawn);
      if (completion.value === "" && completion.envelopeId) {
        const envelopeId = withoutTrajectoryStamp(completion.envelopeId);
        emptyByEnvelope.set(envelopeId, [
          ...(emptyByEnvelope.get(envelopeId) ?? []),
          completion,
        ]);
      }
      continue;
    }
    const expectedWorkflowTaskId =
      expectedSpawn !== undefined
        ? launchedWorkflowTaskIds.get(expectedSpawn)
        : undefined;
    if (
      adapter?.isFanOutSpawnTool !== undefined &&
      expectedSpawn !== undefined &&
      (expectedWorkflowTaskId === undefined ||
        completion.childNativeId === expectedWorkflowTaskId)
    ) {
      const verifiedTaskId =
        completion.childNativeId && completion.childNativeId.length > 0
          ? completion.childNativeId
          : undefined;
      const settlementKey = `${expectedSpawn}\0${verifiedTaskId ?? ""}`;
      let fanOut = fanOutSettlements.get(settlementKey);
      if (!fanOut) {
        fanOut = await settleFanOutCall({
          session: params.binding.session,
          toolCallId: expectedSpawn,
          ...(verifiedTaskId !== undefined ? { verifiedTaskId } : {}),
        });
        fanOutSettlements.set(settlementKey, fanOut);
      }
      if (fanOut.settled) {
        settledSpawns.add(expectedSpawn);
        if (fanOut.noReturn) {
          discardTaskNotificationResult(
            params.binding.requestBody,
            expectedSpawn,
          );
          params.binding.deferredFanOutRewrites.push({
            kind: "discard",
            expectedSpawn,
          });
        } else {
          const deferredFanOut = (await getParentDeferred()).filter(
            (record) =>
              record.spawnCallId !== undefined &&
              withoutTrajectoryStamp(record.spawnCallId) === expectedSpawn,
          );
          if (deferredFanOut.length > 0) {
            const notices = deferredFanOut.map((record) => record.notice);
            deliverTaskNotificationDeferrals(
              params.binding.requestBody,
              expectedSpawn,
              notices,
            );
            params.binding.deferredFanOutRewrites.push({
              kind: "deferred",
              expectedSpawn,
              notices,
            });
          } else if (completion.value === "" && completion.envelopeId) {
            const envelopeId = withoutTrajectoryStamp(completion.envelopeId);
            emptyByEnvelope.set(envelopeId, [
              ...(emptyByEnvelope.get(envelopeId) ?? []),
              completion,
            ]);
          }
        }
        continue;
      }
    }
    // A child turn that ended with no text returned nothing. No bytes of it
    // reach the parent, so there is no crossing to find.
    if (completion.value === "") {
      if (completion.envelopeId) {
        const envelopeId = withoutTrajectoryStamp(completion.envelopeId);
        emptyByEnvelope.set(envelopeId, [
          ...(emptyByEnvelope.get(envelopeId) ?? []),
          completion,
        ]);
      }
      continue;
    }
    const candidates = available.filter(
      (record) => record.value === completion.value,
    );
    const envelopeId = completion.envelopeId
      ? withoutTrajectoryStamp(completion.envelopeId)
      : undefined;
    // A native client can frame a host rejection as a completed child result.
    // It is not a crossing. A durable rejection with this parent and child
    // settles a child result whatever it shows, since that result is rewritten
    // to the fixed failure status. Any other carrier keeps its bytes, so it
    // must show the exact diagnostic (legacy clients) or fixed status.
    if (
      candidates.length === 0 &&
      adapter?.id === "grok-build" &&
      completion.childNativeId &&
      envelopeId
    ) {
      rejections ??= await loadChildRejections({
        organizationId: params.binding.session.organization_id,
        parentSessionId: params.binding.session.session_id,
      }).catch((error: unknown) => {
        if (error instanceof ChildReturnLookupExceeded) return [];
        throw error;
      });
      const rejected = rejections.filter(
        (record) =>
          record.childNativeId === completion.childNativeId &&
          (expectedSpawn === undefined ||
            withoutTrajectoryStamp(record.spawnCallId) === expectedSpawn) &&
          (rewrittenEnvelopes.has(envelopeId) ||
            completion.value === GROK_REJECTED_CHILD_RETURN ||
            completion.value === record.notice),
      );
      if (
        rejected.length > 0 &&
        rejected.every(
          (record) =>
            record.childSessionId === rejected[0].childSessionId &&
            record.spawnCallId === rejected[0].spawnCallId,
        )
      ) {
        rejectedByEnvelope.set(envelopeId, [
          ...(rejectedByEnvelope.get(envelopeId) ?? []),
          completion,
        ]);
        settledSpawns.add(withoutTrajectoryStamp(rejected[0].spawnCallId));
        continue;
      }
    }
    if (
      candidates.length === 0 &&
      unenforcedReturn({
        spawnCallId: expectedSpawn,
        childNativeId: completion.childNativeId,
        envelopeId,
      })
    ) {
      if (envelopeId) {
        ignoredByEnvelope.set(envelopeId, [
          ...(ignoredByEnvelope.get(envelopeId) ?? []),
          completion,
        ]);
      }
      continue;
    }
    if (candidates.length === 0) {
      const aliases = await getSpawnAliases();
      const deferredMatch = matchDeferredChildCompletion({
        requestBody: params.binding.requestBody,
        completion,
        expectedSpawn,
        parentDeferred: await getParentDeferred(),
        aliases,
      });
      if (deferredMatch) {
        const spawnCallId = deferredMatch.spawnCallId
          ? withoutTrajectoryStamp(deferredMatch.spawnCallId)
          : expectedSpawn;
        const aliasNames = spawnCallId
          ? aliases.flatMap((alias) =>
              alias.name &&
              withoutTrajectoryStamp(alias.spawnCallId) === spawnCallId
                ? [alias.name]
                : [],
            )
          : [];
        const record: RankedRecord = {
          childSessionId: deferredMatch.childSessionId,
          ...(spawnCallId ? { spawnCallId } : {}),
          ...(completion.childNativeId || deferredMatch.childNativeId
            ? {
                childNativeId:
                  completion.childNativeId ?? deferredMatch.childNativeId,
              }
            : {}),
          value: deferredMatch.notice,
          rank: -1,
        };
        matched.push({
          completion,
          record,
          attributions: [{ record, spawnCallId }],
        });
        if (spawnCallId) settledSpawns.add(spawnCallId);
        rewriteDeferredBodyCompletion({
          requestBody: params.binding.requestBody,
          completion,
          expectedSpawn: spawnCallId,
          aliasNames,
          notice: deferredMatch.notice,
        });
        params.binding.deferredBodyRewrites.push({
          completion,
          expectedSpawn: spawnCallId,
          aliasNames,
          notice: deferredMatch.notice,
        });
        continue;
      }
    }
    // Client coordinates only narrow the records whose bytes match. They
    // never refuse, and a record keeps its own spawn whatever they name.
    const narrowed = narrowByHint(
      narrowByHint(candidates, (record) => record.spawnCallId, expectedSpawn),
      (record) => record.childNativeId,
      completion.childNativeId,
    );
    if (narrowed.length === 0) {
      withholdCompletion(completion, "no record of crossing");
      continue;
    }
    matched.push({
      completion,
      record: narrowed[0],
      attributions: narrowed.map((record) => ({
        record,
        // The hint picks the spawn of a record that has none only when it
        // names that record alone; the runtime still checks the pair.
        spawnCallId:
          record.spawnCallId ??
          (narrowed.length === 1 ? expectedSpawn : undefined),
      })),
    });
  }
  // The newest return each child carries into this request, by spawn call.
  const arrived = new Map<string, RankedRecord & { spawnCallId: string }>();
  const byEnvelope = new Map<string, typeof matched>();
  // A return beside a withheld one is withheld with it: it is neither
  // forwarded nor approved.
  for (const match of matched) {
    const { completion, attributions } = match;
    if (!completion.envelopeId && withheldSlots.has(completion.withhold))
      continue;
    if (completion.envelopeId) {
      const envelopeId = withoutTrajectoryStamp(completion.envelopeId);
      if (withheldEnvelopes.has(envelopeId)) continue;
      byEnvelope.set(envelopeId, [
        ...(byEnvelope.get(envelopeId) ?? []),
        match,
      ]);
      // A spawn's own result showing only another spawn's crossing: the
      // bytes count for that record, and this spawn closes failed. The
      // runtime writes a failed spawn's text, so the slot reads the notice.
      if (
        directSpawnResults.has(envelopeId) &&
        !attributions.some(({ spawnCallId }) => spawnCallId === envelopeId)
      )
        for (const result of params.results)
          if (withoutTrajectoryStamp(result.id) === envelopeId)
            withholdResult(result, "shows another spawn's return");
    }
    for (const { record, spawnCallId } of attributions) {
      // A record with no spawn to settle is admitted and approves nothing.
      if (!spawnCallId) continue;
      const child = JSON.stringify([spawnCallId, record.childSessionId]);
      const newest = arrived.get(child);
      if (!newest || record.rank < newest.rank) {
        arrived.set(child, { ...record, spawnCallId });
      }
    }
  }
  // A child's return always reaches the parent framed or marked. So when this
  // session released a spawn, its child crossed nothing, and no collected
  // return names the spawn's result, the result is the client's own text
  // about a child that failed before it returned, for example on a provider
  // error before its first request. The runtime closes that spawn and
  // withholds the text, so the parent can go on and spawn again. A spawn this
  // session never released, or one a fork carries, is still refused below.
  const released = new Set(params.binding.request.releasedSpawnCalls);
  // Display-only echoes name no return, as in the matching above.
  const named = new Set(
    completions
      .filter((completion) => !completion.assistantOrigin)
      .flatMap((completion) =>
        [completion.envelopeId, completion.spawnCallId].flatMap((id) =>
          id ? [withoutTrajectoryStamp(id)] : [],
        ),
      ),
  );
  for (const result of completionResults) {
    const id = withoutTrajectoryStamp(result.id);
    if (
      !params.binding.session.fork_of &&
      directSpawnResults.has(id) &&
      released.has(id) &&
      !crossedSpawns.has(id) &&
      !named.has(id) &&
      !unenforcedReturn({ spawnCallId: id })
    ) {
      failedSpawns.add(result.id);
      logFailedSpawn(params.binding.session, result);
    }
  }
  for (const result of completionResults) {
    if (failedSpawns.has(result.id)) continue;
    const id = withoutTrajectoryStamp(result.id);
    if (
      (byEnvelope.get(id) ?? []).length === 0 &&
      !ignoredByEnvelope.has(id) &&
      !emptyByEnvelope.has(id) &&
      !rejectedByEnvelope.has(id) &&
      !unenforcedReturn({ spawnCallId: id })
    )
      withholdResult(result, "no record of crossing");
  }
  const returnResults = completionResults.filter(
    (result) => !failedSpawns.has(result.id) && !withheld.has(result.id),
  );
  // Records every verified crossing with the runtime. The runtime re-checks
  // each value against the return its fork bound, so a client-named spawn
  // call cannot stand for a child it never opened. One at a time: the runtime
  // runs one session's dispatches in order anyway, each first leases a pooled
  // connection to find its session, and a failed approval must stop the rest.
  // The runtime replays only a child's latest return and keeps one approved
  // return for each spawn call. So a child that returned more than once is
  // approved once, with its newest return here, and its older returns stand on
  // their own crossings.
  // A background child's return that arrives after its spawn call closed is
  // withheld from this result alone, for a client that resumes the
  // conversation for it: the session goes on, and nothing crosses. Any other
  // return the runtime refuses is withheld as a return with no record is, and
  // its spawn is closed; a storage failure still fails the request, which a
  // retry can pass.
  const withheldChildren = new Set<string>();
  const refusedChildren = new Set<string>();
  for (const record of arrived.values()) {
    if (record.rank < 0) {
      settledSpawns.add(record.spawnCallId);
      continue;
    }
    try {
      await approveSpawnReturn({
        session: params.binding.session,
        toolCallId: record.spawnCallId,
        childId: record.childSessionId,
        value: record.value,
        crossedReturns: crossedByChild.get(record.childSessionId),
      });
    } catch (error) {
      if (
        error instanceof SpawnReturnNotReported &&
        adapter?.resumesForBackgroundReturns &&
        params.backgroundLaunches?.has(record.spawnCallId)
      ) {
        logger.warn(
          {
            client: adapter.id,
            spawnCallId: record.spawnCallId,
            childId: record.childSessionId,
          },
          "OpenAPPA withheld a background child's return that its spawn call no longer takes",
        );
        withheldChildren.add(record.childSessionId);
      } else if (error instanceof SpawnReturnRefused) {
        refusedChildren.add(record.childSessionId);
      } else throw error;
    }
    settledSpawns.add(record.spawnCallId);
  }
  for (const { completion, attributions } of matched)
    if (
      attributions.some(({ record }) =>
        refusedChildren.has(record.childSessionId),
      )
    )
      withholdCompletion(completion, "the runtime refused the return");
  // Strips unverified text and metadata beside valid returns.
  // Reconstructs result content solely from crossed values.
  for (const result of returnResults) {
    if (withheld.has(result.id)) continue;
    const envelopeId = withoutTrajectoryStamp(result.id);
    const verified = byEnvelope.get(envelopeId) ?? [];
    const ignoredHere = ignoredByEnvelope.get(envelopeId) ?? [];
    const emptyHere = emptyByEnvelope.get(envelopeId) ?? [];
    const rejectedHere = rejectedByEnvelope.get(envelopeId) ?? [];
    if (
      rejectedHere.length > 0 &&
      verified.length === 0 &&
      emptyHere.length === 0 &&
      ignoredHere.length === 0
    ) {
      // Failure closes a foreground dispatch without claiming a child value
      // crossed. A background retrieval receives only the same fixed status.
      if (directSpawnResults.has(envelopeId)) {
        failedSpawns.add(result.id);
        rejectedSpawns.add(result.id);
      }
      updates[result.id] = JSON.stringify({
        status: Object.fromEntries(
          rejectedHere.map((completion) => [
            completion.childNativeId,
            { failed: GROK_REJECTED_CHILD_RETURN },
          ]),
        ),
      });
      continue;
    }
    if (
      verified.length === 0 &&
      emptyHere.length === 0 &&
      rejectedHere.length === 0 &&
      (ignoredHere.length > 0 || unenforcedReturn({ spawnCallId: envelopeId }))
    ) {
      ignored.add(result.id);
      continue;
    }
    if (verified.length + emptyHere.length + rejectedHere.length === 0) {
      withholdResult(result, "no record of crossing");
      continue;
    }
    if (
      verified.some(({ attributions }) =>
        attributions.some(({ record }) =>
          withheldChildren.has(record.childSessionId),
        ),
      )
    ) {
      updates[result.id] = LATE_BACKGROUND_RETURN;
      continue;
    }
    // Copilot reports several turns of one child, whose native id is absent
    // from the retained crossings. A status object keyed by that absent id
    // would overwrite earlier turns. Rebuild the report from verified bytes
    // and bounded turn coordinates, without the client's unsigned header.
    const reportTurns = [
      ...verified.map(({ completion, record }) => ({
        identity: completion.replayIdentity,
        value: record.value,
      })),
      ...emptyHere.map((completion) => ({
        identity: completion.replayIdentity,
        value: "",
      })),
    ].flatMap(({ identity, value }) =>
      identity ? [{ turn: identity.turn, value }] : [],
    );
    if (
      reportTurns.length > 1 &&
      reportTurns.length === verified.length + emptyHere.length &&
      rejectedHere.length === 0 &&
      ignoredHere.length === 0
    ) {
      updates[result.id] = reportTurns
        .sort((a, b) => a.turn - b.turn)
        .map((turn) => `[Turn ${turn.turn}]\n${turn.value}`)
        .join("\n\n");
      continue;
    }
    // A return OpenAPPA ignores stays beside the crossed ones, as it came. A
    // lone return reads as the value itself where nothing names its child: a
    // spawn's own result, or a report of a child that has no id of its own
    // (Copilot CLI's read_agent).
    const lone =
      verified.length + emptyHere.length === 1 &&
      ignoredHere.length === 0 &&
      rejectedHere.length === 0;
    const loneChildId = lone
      ? (verified[0]?.completion.childNativeId ??
        verified[0]?.record.childNativeId ??
        emptyHere[0]?.childNativeId)
      : undefined;
    updates[result.id] =
      lone &&
      (adapter?.isSpawnTool(result.name, result.namespace, result.arguments) ||
        loneChildId === undefined)
        ? (adapter?.formatChildReturn?.({
            childNativeId: loneChildId,
            value: verified[0]?.record.value ?? "",
          }) ??
          verified[0]?.record.value ??
          "")
        : JSON.stringify({
            status: Object.fromEntries([
              ...verified.map(({ completion, record }) => [
                completion.childNativeId ?? record.childNativeId,
                { completed: record.value },
              ]),
              ...emptyHere.flatMap((completion) =>
                completion.childNativeId
                  ? [[completion.childNativeId, { completed: "" }]]
                  : [],
              ),
              ...ignoredHere.flatMap((completion) =>
                completion.childNativeId
                  ? [
                      [
                        completion.childNativeId,
                        { completed: completion.value },
                      ],
                    ]
                  : [],
              ),
              ...rejectedHere.map((completion) => [
                completion.childNativeId,
                { failed: GROK_REJECTED_CHILD_RETURN },
              ]),
            ]),
          });
  }
  return returned();
}

/**
 * Keeps the records whose coordinate equals the client's hint, else those
 * that carry none; when neither is left, the hint narrows nothing.
 */
function narrowByHint<T>(
  records: T[],
  coordinate: (record: T) => string | undefined,
  hint: string | undefined,
): T[] {
  if (hint === undefined) return records;
  const named = records.filter((record) => coordinate(record) === hint);
  if (named.length > 0) return named;
  const unnamed = records.filter((record) => coordinate(record) === undefined);
  return unnamed.length > 0 ? unnamed : records;
}

function discardTaskNotificationResult(
  requestBody: unknown,
  expectedSpawn: string,
): void {
  rewriteTaskNotificationBlock(
    requestBody,
    expectedSpawn,
    () =>
      "<result>[appa] Workflow completed (no_return declared; result discarded).</result>",
  );
}

function collectLaunchedWorkflowTaskIds(
  requestBody: unknown,
): Map<string, string> {
  const launched = new Map<string, string>();
  if (!requestBody || typeof requestBody !== "object") return launched;
  const extractTaskId = (rawContent: unknown): string | undefined => {
    const texts: string[] = [];
    if (typeof rawContent === "string") {
      texts.push(rawContent);
    } else if (Array.isArray(rawContent)) {
      for (const part of rawContent) {
        if (typeof part === "string") texts.push(part);
        else if (isRecord(part) && typeof part.text === "string") {
          texts.push(part.text);
        }
      }
    }
    for (const text of texts) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      const record = asRecord(parsed);
      const taskId =
        typeof record?.taskId === "string" && record.taskId.length > 0
          ? record.taskId
          : typeof record?.task_id === "string" && record.task_id.length > 0
            ? record.task_id
            : undefined;
      if (record?.status === "async_launched" && taskId) {
        return taskId;
      }
    }
    return undefined;
  };
  const visit = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!isRecord(item)) continue;
      const rawId =
        typeof item.tool_use_id === "string"
          ? item.tool_use_id
          : typeof item.tool_call_id === "string"
            ? item.tool_call_id
            : typeof item.call_id === "string"
              ? item.call_id
              : undefined;
      if (rawId) {
        const taskId = extractTaskId(item.content ?? item.output);
        if (taskId) {
          launched.set(withoutTrajectoryStamp(rawId), taskId);
        }
      }
      if (Array.isArray(item.content)) {
        visit(item.content);
      }
    }
  };
  const body = requestBody as Record<string, unknown>;
  visit(body.messages);
  visit(body.input);
  return launched;
}

function deliverTaskNotificationDeferrals(
  requestBody: unknown,
  expectedSpawn: string,
  notices: readonly string[],
): void {
  const joined = notices.join("\n\n");
  rewriteTaskNotificationBlock(
    requestBody,
    expectedSpawn,
    () => `<result>${joined}</result>`,
  );
}

function rewriteTaskNotificationBlock(
  requestBody: unknown,
  expectedSpawn: string,
  replaceResult: (currentResult: string) => string,
): void {
  if (!requestBody || typeof requestBody !== "object") return;
  const messages = (requestBody as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return;
  const rewriteText = (text: string): string =>
    text.replace(
      /<task-notification>[\s\S]*?<\/task-notification>/gu,
      (block) => {
        const idMatch = /<tool-use-id>([^<]+)<\/tool-use-id>/u.exec(block);
        if (!idMatch || withoutTrajectoryStamp(idMatch[1]) !== expectedSpawn) {
          return block;
        }
        return block.replace(
          /<result>([\s\S]*?)<\/result>/u,
          (_whole, inside: string) => replaceResult(inside),
        );
      },
    );
  for (const entry of messages) {
    if (!entry || typeof entry !== "object") continue;
    const message = entry as Record<string, unknown>;
    if (message.role !== "user") continue;
    if (typeof message.content === "string") {
      message.content = rewriteText(message.content);
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (
          part &&
          typeof part === "object" &&
          (part as Record<string, unknown>).type === "text" &&
          typeof (part as Record<string, unknown>).text === "string"
        ) {
          (part as Record<string, unknown>).text = rewriteText(
            (part as Record<string, unknown>).text as string,
          );
        }
      }
    }
  }
}

function isInheritedInFlightParentSpawnResult(
  binding: AppaPluginBinding,
  session: OpenAppaSession,
  answer: LlmProxyToolResultsContext["toolResults"][number],
): boolean {
  if (!session.parent_id || binding.adapter?.id !== "codex") return false;
  const parentSpawnId =
    binding.resolvedSpawnCallId ?? binding.child?.lineage?.spawnCallId;
  if (
    !parentSpawnId ||
    withoutTrajectoryStamp(answer.id) !== withoutTrajectoryStamp(parentSpawnId)
  ) {
    return false;
  }
  if (
    answer.name !== "" &&
    !binding.adapter.isSpawnTool(
      answer.name,
      answer.namespace,
      answer.arguments,
    )
  ) {
    return false;
  }
  return (
    typeof answer.content === "string" && answer.content.trim() === "aborted"
  );
}

function aliasMatchesAgentName(
  alias: AllowedSpawnAlias,
  candidate: string,
): boolean {
  const launchedAgentId = copilotBackgroundLaunchAgentId(alias.launchText);
  return (
    alias.name === candidate ||
    alias.description === candidate ||
    launchedAgentId === candidate ||
    (typeof alias.name === "string" &&
      alias.name.length > 0 &&
      candidate.endsWith(`/${alias.name}`))
  );
}

type CopilotLaunchCorrelation = {
  agentToSpawn: Map<string, string | "ambiguous">;
  spawnToAgent: Map<string, string | "ambiguous">;
};

function collectCopilotLaunchCorrelation(
  requestBody: unknown,
  aliases: readonly AllowedSpawnAlias[],
): CopilotLaunchCorrelation {
  const durableAgentToSpawn = new Map<string, string | "ambiguous">();
  const durableSpawnToAgent = new Map<string, string | "ambiguous">();
  const recordPair = (
    agentMap: Map<string, string | "ambiguous">,
    spawnMap: Map<string, string | "ambiguous">,
    spawnId: string,
    agentId: string,
  ) => {
    const priorSpawn = agentMap.get(agentId);
    agentMap.set(
      agentId,
      priorSpawn !== undefined && priorSpawn !== spawnId
        ? "ambiguous"
        : spawnId,
    );
    const priorAgent = spawnMap.get(spawnId);
    spawnMap.set(
      spawnId,
      priorAgent !== undefined && priorAgent !== agentId
        ? "ambiguous"
        : agentId,
    );
  };

  for (const alias of aliases) {
    const agentId = copilotBackgroundLaunchAgentId(alias.launchText);
    if (!agentId) continue;
    recordPair(
      durableAgentToSpawn,
      durableSpawnToAgent,
      recordedCallId(alias.spawnCallId),
      agentId,
    );
  }

  const bodyAgentToSpawn = new Map<string, string | "ambiguous">();
  const bodySpawnToAgent = new Map<string, string | "ambiguous">();
  const input = asRecord(requestBody)?.input;
  if (Array.isArray(input)) {
    const nonTaskCallIds = new Set<string>();
    for (const entry of input) {
      const item = asRecord(entry);
      if (item?.type !== "function_call") continue;
      const callId =
        typeof item.call_id === "string"
          ? recordedCallId(item.call_id)
          : undefined;
      const name = typeof item.name === "string" ? item.name : undefined;
      if (callId && name && localToolName(name) !== "task") {
        nonTaskCallIds.add(callId);
      }
    }
    for (const entry of input) {
      const item = asRecord(entry);
      if (item?.type !== "function_call_output") continue;
      const callId =
        typeof item.call_id === "string"
          ? recordedCallId(item.call_id)
          : undefined;
      const output = typeof item.output === "string" ? item.output : undefined;
      if (!callId || nonTaskCallIds.has(callId)) continue;
      const agentId = copilotBackgroundLaunchAgentId(output);
      if (!agentId) continue;
      recordPair(bodyAgentToSpawn, bodySpawnToAgent, callId, agentId);
    }
  }

  const agentToSpawn = new Map<string, string | "ambiguous">(
    durableAgentToSpawn,
  );
  const spawnToAgent = new Map<string, string | "ambiguous">(
    durableSpawnToAgent,
  );
  for (const [agentId, bodySpawn] of bodyAgentToSpawn) {
    const durableSpawn = durableAgentToSpawn.get(agentId);
    if (durableSpawn !== undefined) {
      if (durableSpawn !== bodySpawn) {
        agentToSpawn.set(agentId, "ambiguous");
      }
      continue;
    }
    if (bodySpawn === "ambiguous") {
      agentToSpawn.set(agentId, "ambiguous");
      continue;
    }
    const durableAgentForBodySpawn = durableSpawnToAgent.get(bodySpawn);
    if (
      durableAgentForBodySpawn !== undefined &&
      durableAgentForBodySpawn !== agentId
    ) {
      agentToSpawn.set(agentId, "ambiguous");
      spawnToAgent.set(bodySpawn, "ambiguous");
      continue;
    }
    agentToSpawn.set(agentId, bodySpawn);
  }
  for (const [spawnId, bodyAgent] of bodySpawnToAgent) {
    const durableAgent = durableSpawnToAgent.get(spawnId);
    if (durableAgent !== undefined) {
      if (durableAgent !== bodyAgent) {
        spawnToAgent.set(spawnId, "ambiguous");
        if (durableAgent !== "ambiguous") {
          agentToSpawn.set(durableAgent, "ambiguous");
        }
        if (bodyAgent !== "ambiguous") {
          agentToSpawn.set(bodyAgent, "ambiguous");
        }
      }
      continue;
    }
    spawnToAgent.set(spawnId, bodyAgent);
    if (bodyAgent === "ambiguous") {
      for (const [agentId, mappedSpawn] of agentToSpawn) {
        if (mappedSpawn === spawnId) {
          agentToSpawn.set(agentId, "ambiguous");
        }
      }
    }
  }
  return { agentToSpawn, spawnToAgent };
}

function collectCodexSpawnTaskNames(requestBody: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const input = asRecord(requestBody)?.input;
  if (!Array.isArray(input)) return names;
  for (const entry of input) {
    const item = asRecord(entry);
    if (item?.type !== "function_call_output") continue;
    const callId =
      typeof item.call_id === "string"
        ? withoutTrajectoryStamp(item.call_id)
        : undefined;
    if (!callId) continue;
    let parsed: unknown = item.output;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = undefined;
      }
    }
    const taskName = asRecord(parsed)?.task_name;
    if (typeof taskName === "string" && taskName.length > 0) {
      names.set(callId, taskName);
    }
  }
  return names;
}

function findCodexMailboxAuthor(
  requestBody: unknown,
  envelopeId: string | undefined,
): string | undefined {
  if (!envelopeId) return undefined;
  const normalized = withoutTrajectoryStamp(envelopeId);
  const input = asRecord(requestBody)?.input;
  if (!Array.isArray(input)) return undefined;
  for (const entry of input) {
    const item = asRecord(entry);
    if (item?.type !== "agent_message") continue;
    if (
      typeof item.id === "string" &&
      withoutTrajectoryStamp(item.id) === normalized &&
      typeof item.author === "string"
    ) {
      return item.author;
    }
  }
  return undefined;
}

async function rewriteCodexListAgentsDeferrals(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  results: LlmProxyToolResultsContext["toolResults"];
  updates: Record<string, string>;
}): Promise<void> {
  if (params.binding.adapter?.id !== "codex") return;
  const targets = params.results.filter(
    (result) =>
      !result.isError &&
      params.binding.adapter?.normalizeLocalToolName(result.name) ===
        "list_agents" &&
      typeof result.content === "string" &&
      result.content.includes(DEFERRED_CHILD_REPLY),
  );
  if (targets.length === 0) return;
  const [parentDeferred, aliases] = await Promise.all([
    loadParentDeferredReturns({
      session: params.session,
      controlToolName:
        params.binding.request.tools?.control.name ??
        params.binding.request.historicalControl?.toolName,
    }),
    OpenAppaSpawnCorrelationModel.allowedSpawnAliases({
      organizationId: params.session.organization_id,
      callerId: params.session.caller_id,
      parentSessionId: params.session.session_id,
    }),
  ]);
  if (parentDeferred.length === 0) return;
  const taskToSpawn = new Map<string, string | null>();
  for (const [spawnId, taskName] of collectCodexSpawnTaskNames(
    params.binding.requestBody,
  )) {
    taskToSpawn.set(
      taskName,
      taskToSpawn.has(taskName) && taskToSpawn.get(taskName) !== spawnId
        ? null
        : spawnId,
    );
  }
  for (const target of targets) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(target.content));
    } catch {
      continue;
    }
    const root = asRecord(parsed);
    if (!root || !Array.isArray(root.agents)) continue;
    let changed = false;
    for (const rawAgent of root.agents) {
      const agent = asRecord(rawAgent);
      const agentName =
        typeof agent?.agent_name === "string" ? agent.agent_name : undefined;
      const status = asRecord(agent?.agent_status);
      if (
        !agentName ||
        !status ||
        typeof status.completed !== "string" ||
        status.completed.trim() !== DEFERRED_CHILD_REPLY
      ) {
        continue;
      }
      const mappedSpawn = taskToSpawn.get(agentName);
      if (mappedSpawn === null) continue;
      const matched = matchDeferredChildCompletion({
        requestBody: params.binding.requestBody,
        completion: {
          value: DEFERRED_CHILD_REPLY,
          childNativeId: agentName,
          ...(mappedSpawn ? { spawnCallId: mappedSpawn } : {}),
          assistantOrigin: false,
        },
        expectedSpawn: mappedSpawn,
        parentDeferred,
        aliases,
      });
      if (matched) {
        status.completed = matched.notice;
        changed = true;
      }
    }
    if (changed) {
      params.updates[target.id] = JSON.stringify(root);
    }
  }
}

function matchDeferredChildCompletion(params: {
  requestBody?: unknown;
  completion: Omit<AppaChildReturnCompletion, "withhold">;
  expectedSpawn: string | undefined;
  parentDeferred: readonly AppaParentDeferredReturnRecord[];
  aliases: readonly AllowedSpawnAlias[];
}): AppaParentDeferredReturnRecord | undefined {
  const { requestBody, completion, expectedSpawn, parentDeferred, aliases } =
    params;
  if (parentDeferred.length === 0) return undefined;
  const copilotAgentId = completion.replayIdentity?.childId;
  const copilotLaunches =
    copilotAgentId !== undefined
      ? collectCopilotLaunchCorrelation(requestBody, aliases)
      : undefined;
  const copilotMappedSpawn =
    copilotAgentId !== undefined
      ? copilotLaunches?.agentToSpawn.get(copilotAgentId)
      : undefined;
  if (copilotMappedSpawn === "ambiguous") {
    return undefined;
  }
  const codexMailboxAuthor =
    completion.childNativeId === undefined && copilotAgentId === undefined
      ? findCodexMailboxAuthor(requestBody, completion.envelopeId)
      : undefined;
  const candidateName =
    completion.childNativeId ?? copilotAgentId ?? codexMailboxAuthor;
  let aliasSpawnId: string | undefined;
  if (candidateName) {
    const matchedAliases = aliases.filter((alias) =>
      aliasMatchesAgentName(alias, candidateName),
    );
    const uniqueAliasSpawns = [
      ...new Set(
        matchedAliases.map((alias) => recordedCallId(alias.spawnCallId)),
      ),
    ];
    if (uniqueAliasSpawns.length > 1) {
      return undefined;
    }
    if (uniqueAliasSpawns.length === 1) {
      aliasSpawnId = uniqueAliasSpawns[0];
    }
  }
  if (
    aliasSpawnId !== undefined &&
    copilotMappedSpawn !== undefined &&
    aliasSpawnId !== copilotMappedSpawn
  ) {
    return undefined;
  }
  const effectiveSpawn = expectedSpawn ?? aliasSpawnId ?? copilotMappedSpawn;
  if (
    (copilotAgentId !== undefined || codexMailboxAuthor !== undefined) &&
    effectiveSpawn === undefined &&
    completion.childNativeId === undefined
  ) {
    return undefined;
  }
  const candidates = parentDeferred.filter((record) => {
    const recordSpawn = record.spawnCallId
      ? recordedCallId(record.spawnCallId)
      : undefined;
    if (copilotAgentId !== undefined && recordSpawn !== undefined) {
      const knownAgent = copilotLaunches?.spawnToAgent.get(recordSpawn);
      if (knownAgent !== undefined && knownAgent !== copilotAgentId) {
        return false;
      }
    }
    if (effectiveSpawn !== undefined) {
      if (recordSpawn !== effectiveSpawn) return false;
      if (
        completion.childNativeId !== undefined &&
        record.childNativeId !== undefined &&
        record.childNativeId !== completion.childNativeId &&
        aliasSpawnId !== recordSpawn
      ) {
        return false;
      }
      return true;
    }
    if (completion.childNativeId !== undefined) {
      return record.childNativeId === completion.childNativeId;
    }
    return completion.value.trim() === DEFERRED_CHILD_REPLY;
  });
  const uniqueChildren = new Set(
    candidates.map((record) => record.childSessionId),
  );
  return uniqueChildren.size === 1 ? candidates[0] : undefined;
}

const rewrittenDeferredTaskResultNotices = new WeakMap<object, Set<string>>();

function rewriteDeferredBodyCompletion(params: {
  requestBody: unknown;
  completion: AppaChildReturnCompletion;
  expectedSpawn: string | undefined;
  aliasNames?: readonly string[];
  notice: string;
}): void {
  const { requestBody, completion, expectedSpawn, aliasNames, notice } = params;
  if (!requestBody || typeof requestBody !== "object") return;
  let rewrittenNotices = rewrittenDeferredTaskResultNotices.get(requestBody);
  if (!rewrittenNotices) {
    rewrittenNotices = new Set<string>();
    rewrittenDeferredTaskResultNotices.set(requestBody, rewrittenNotices);
  }
  let seenDeferredTaskResultSlot = 0;
  const spawnTaskNames = collectCodexSpawnTaskNames(requestBody);
  const envelopeId = completion.envelopeId
    ? withoutTrajectoryStamp(completion.envelopeId)
    : undefined;
  const rewriteAgentMessage = (item: Record<string, unknown>): boolean => {
    if (item.type !== "agent_message") return false;
    const itemId =
      typeof item.id === "string" ? withoutTrajectoryStamp(item.id) : undefined;
    const author = typeof item.author === "string" ? item.author : undefined;
    const matchesEnvelope = envelopeId !== undefined && itemId === envelopeId;
    const matchesSpawnTask =
      expectedSpawn !== undefined &&
      author !== undefined &&
      spawnTaskNames.get(expectedSpawn) === author;
    const matchesAlias =
      author !== undefined &&
      aliasNames?.some(
        (name) => author === name || author.endsWith(`/${name}`),
      ) === true;
    const matchesNativeId =
      completion.childNativeId !== undefined &&
      author === completion.childNativeId;
    if (
      !matchesEnvelope &&
      !matchesSpawnTask &&
      !matchesAlias &&
      !matchesNativeId
    ) {
      return false;
    }
    if (!Array.isArray(item.content) || item.content.length !== 1) return true;
    const part = asRecord(item.content[0]);
    const text =
      part?.type === "input_text" && typeof part.text === "string"
        ? part.text
        : undefined;
    if (!part || !text) return true;
    for (const newline of ["\n", "\r\n"] as const) {
      if (!text.startsWith(`Message Type: FINAL_ANSWER${newline}`)) continue;
      const marker = `${newline}Payload:${newline}`;
      const markerIndex = text.indexOf(marker);
      if (markerIndex === -1) continue;
      const payloadStart = markerIndex + marker.length;
      if (text.slice(payloadStart).trim() === DEFERRED_CHILD_REPLY) {
        part.text = `${text.slice(0, payloadStart)}${notice}`;
      }
      return true;
    }
    return true;
  };
  const rewriteString = (
    text: string,
    enclosingCallId: string | undefined,
  ): string => {
    let next = text;
    if (next.includes("<task-notification>")) {
      next = next.replace(
        /<task-notification>[\s\S]*?<\/task-notification>/gu,
        (block) => {
          const taskId = /<task-id>([^<]+)<\/task-id>/u.exec(block)?.[1];
          const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/u.exec(
            block,
          )?.[1];
          const matchesTask =
            completion.childNativeId !== undefined &&
            taskId === completion.childNativeId;
          const matchesSpawn =
            expectedSpawn !== undefined &&
            toolUseId !== undefined &&
            withoutTrajectoryStamp(toolUseId) === expectedSpawn;
          if (!matchesTask && !matchesSpawn) return block;
          return block.replace(
            /<result>[\s\S]*?<\/result>/u,
            `<result>${notice}</result>`,
          );
        },
      );
    }
    if (next.includes("<subagent_notification>")) {
      next = next.replace(
        /<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>/gu,
        (block, inside: string) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(inside);
          } catch {
            return block;
          }
          if (!isRecord(parsed) || !isRecord(parsed.status)) return block;
          const agentId =
            typeof parsed.agent_path === "string"
              ? parsed.agent_path
              : typeof parsed.agent_id === "string"
                ? parsed.agent_id
                : undefined;
          const toolUseId =
            typeof parsed.tool_use_id === "string"
              ? withoutTrajectoryStamp(parsed.tool_use_id)
              : undefined;
          const matchesAgent =
            completion.childNativeId !== undefined &&
            agentId === completion.childNativeId;
          const matchesSpawn =
            expectedSpawn !== undefined && toolUseId === expectedSpawn;
          if (!matchesAgent && !matchesSpawn) return block;
          const updated = {
            ...parsed,
            status: { ...parsed.status, completed: notice },
          };
          return `<subagent_notification>\n${JSON.stringify(updated)}\n</subagent_notification>`;
        },
      );
    }
    if (next.includes("<task_result>")) {
      if (completion.deferredTaskResultSlot !== undefined) {
        const targetSlot = completion.deferredTaskResultSlot;
        next = next.replace(
          /<task_result>([\s\S]*?)<\/task_result>/gu,
          (block, inside: string) => {
            if (
              inside.trim() !== DEFERRED_CHILD_REPLY &&
              !rewrittenNotices.has(inside)
            ) {
              return block;
            }
            const currentSlot = seenDeferredTaskResultSlot++;
            if (currentSlot !== targetSlot) return block;
            rewrittenNotices.add(notice);
            return `<task_result>${notice}</task_result>`;
          },
        );
      } else if (next.includes("<task") && completion.childNativeId) {
        const targetTaskId = completion.childNativeId;
        next = next.replace(
          /<task\b([^>]*)>([\s\S]*?)<\/task>/gu,
          (taskBlock, rawAttrs: string) => {
            const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/u.exec(
              rawAttrs,
            );
            const taskId = idMatch?.[1] ?? idMatch?.[2];
            if (taskId !== targetTaskId) return taskBlock;
            return taskBlock.replace(
              /<task_result>([\s\S]*?)<\/task_result>/gu,
              (resultBlock, inside: string) => {
                if (
                  inside.trim() !== DEFERRED_CHILD_REPLY &&
                  !rewrittenNotices.has(inside)
                ) {
                  return resultBlock;
                }
                rewrittenNotices.add(notice);
                return `<task_result>${notice}</task_result>`;
              },
            );
          },
        );
      } else {
        const targetCallId = expectedSpawn ?? envelopeId;
        if (
          targetCallId !== undefined &&
          enclosingCallId === targetCallId &&
          (next.includes(DEFERRED_CHILD_REPLY) || rewrittenNotices.has(notice))
        ) {
          next = next.replace(
            /<task_result>([\s\S]*?)<\/task_result>/gu,
            (block, inside: string) => {
              if (inside.trim() !== DEFERRED_CHILD_REPLY && inside !== notice) {
                return block;
              }
              rewrittenNotices.add(notice);
              return `<task_result>${notice}</task_result>`;
            },
          );
        }
      }
    }
    if (
      completion.childNativeId &&
      next.includes("<system-reminder>") &&
      next.includes(completion.childNativeId)
    ) {
      const targetId = completion.childNativeId;
      next = next.replace(
        /<system-reminder>\n?([\s\S]*?)\n?<\/system-reminder>/gu,
        (block, inside: string) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(inside);
          } catch {
            return block;
          }
          if (!isRecord(parsed) || !isRecord(parsed.status)) return block;
          const entry = parsed.status[targetId];
          if (!isRecord(entry) || typeof entry.completed !== "string") {
            return block;
          }
          const updated = {
            ...parsed,
            status: {
              ...parsed.status,
              [targetId]: { completed: notice },
            },
          };
          return `<system-reminder>\n${JSON.stringify(updated)}\n</system-reminder>`;
        },
      );
    }
    return next;
  };
  const itemEnclosingCallId = (
    item: Record<string, unknown>,
    inherited: string | undefined,
  ): string | undefined => {
    for (const field of ["tool_use_id", "tool_call_id", "call_id", "id"]) {
      const candidate = item[field];
      if (typeof candidate === "string" && candidate.length > 0) {
        return withoutTrajectoryStamp(candidate);
      }
    }
    return inherited;
  };
  const visitContainer = (
    items: unknown,
    skipAssistant: boolean,
    inheritedCallId?: string,
  ): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (rewriteAgentMessage(item)) continue;
      if (skipAssistant && item.role === "assistant") continue;
      if (item.type === "message" && item.role === "assistant") continue;
      if (item.role === "system" || item.role === "developer") continue;
      const callId = itemEnclosingCallId(item, inheritedCallId);
      for (const key of ["content", "output", "text"] as const) {
        const val = item[key];
        if (typeof val === "string") {
          item[key] = rewriteString(val, callId);
        } else if (Array.isArray(val)) {
          visitContainer(val, false, callId);
        }
      }
    }
  };
  const body = requestBody as Record<string, unknown>;
  visitContainer(body.messages, true);
  visitContainer(body.input, true);
}

/** What the model reads for a background child's return its spawn call no longer takes. */
const LATE_BACKGROUND_RETURN =
  "[appa] Tool output withheld: this subagent returned after its call was closed, so its result does not reach this session. Start the subagent again if you still need it.";

/**
 * Retrieval results about tasks that are none of this session's children: a
 * background command's output, or the client's word that it knows no such
 * task. They are ordinary tool results. The client's framing never clears one
 * on its own: every task it names is checked against the children on record
 * for this session. Nothing clears one where that record is incomplete: a
 * fork's children are on record under its source, and a child that ran while
 * enforcement was off is on record under no parent.
 */
async function retrievalsOfOtherTasks(params: {
  binding: AppaPluginBinding;
  results: LlmProxyToolResultsContext["toolResults"];
  translatedWire: boolean;
}): Promise<Set<LlmProxyToolResultsContext["toolResults"][number]>> {
  // By result, not by call id: a second result under the same id clears nothing.
  const retrievals = params.results.flatMap((result) => {
    const tasks = params.binding.adapter?.retrievedOtherTasks?.(result);
    return tasks ? [{ result, tasks }] : [];
  });
  const transcripts = params.binding.request.childReturns?.transcripts ?? [];
  const transcript = transcripts.flatMap(({ commandTasks }) => commandTasks);
  if (retrievals.length === 0 && transcript.length === 0) return new Set();
  const { session } = params.binding;
  const scope = {
    organizationId: session.organization_id,
    sessionId: session.session_id,
  };
  const children =
    session.fork_of || (await OpenAppaUnenforcedModel.hasCalls(scope))
      ? undefined
      : await OpenAppaSessionModel.grokChildNativeIds({
          organizationId: scope.organizationId,
          parentId: scope.sessionId,
          nativeIds: [
            ...new Set([
              ...transcript,
              ...retrievals.flatMap(({ tasks }) => tasks),
            ]),
          ],
        });
  const childAmong = (tasks: string[]) =>
    children ? tasks.find((task) => children.has(task)) : tasks[0];
  // A transcript has no call of its own: the transcript itself is withheld.
  for (const { commandTasks, withhold } of transcripts) {
    const framedChild = childAmong(commandTasks);
    if (framedChild === undefined) continue;
    if (params.translatedWire)
      // The transcript already went into the translation unchecked.
      throw new ApiError(
        409,
        "OpenAPPA cannot withhold a subagent result outside a tool result on a translated wire.",
      );
    withhold();
    logger.info(
      { sessionId: session.session_id, childNativeId: framedChild },
      "OpenAPPA withheld a memory transcript that frames a subagent as a command",
    );
  }
  return new Set(
    retrievals.flatMap(({ result, tasks }) =>
      childAmong(tasks) === undefined ? [result] : [],
    ),
  );
}

/**
 * Admits the messages other agents delivered into this request. A new send
 * carries a peer-message id and is admitted only by that id. Older checked
 * child returns and addresses still replay. A message from another session,
 * an altered trailer, or an unknown sender is withheld.
 *
 * A child's opening prompt can arrive as a message too: Claude Code hands a
 * teammate its prompt as a message from its lead. That prompt crossed with
 * the spawn, which opened the child at its parent's label; the delegation
 * marker it carried binds its exact text.
 *
 * A message that came while enforcement was off has no record of crossing.
 * OpenAPPA ignores it, and keeps it as it is, when its sender, or this child,
 * ran while enforcement was off and has no crossing on record.
 */
async function admitRelayArrivals(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  request: unknown;
}): Promise<void> {
  const arrivals = params.binding.adapter?.relayArrivals?.(params.request);
  if (!arrivals?.length) return;
  const { session } = params;
  const openingPrompt = params.binding.child?.lineage?.spawnPromptDigest;
  // Undefined when the history is past the runtime's bounded lookup: then no
  // arrival can be checked, so each one is withheld.
  let crossed: Promise<AppaChildReturnRecord[] | undefined> | undefined;
  let addressed: Promise<string[] | undefined> | undefined;
  let relayed: Promise<RelayRecords | undefined> | undefined;
  const crossings = () => {
    crossed ??= withinLookup(
      loadChildReturns({
        organizationId: session.organization_id,
        parentSessionId: session.session_id,
      }),
    );
    return crossed;
  };
  const addresses = () => {
    addressed ??= session.parent_id
      ? withinLookup(
          loadChildAddresses({
            organizationId: session.organization_id,
            childSessionId: session.session_id,
          }).then((records) => records.map((record) => record.value)),
        )
      : Promise.resolve([]);
    return addressed;
  };
  // Every crossing into this session, whoever the envelope names: matching
  // another sender's record forwards bytes this session already holds.
  const relayRecords = () => {
    relayed ??= Promise.all([crossings(), addresses()]).then(
      ([returns, values]) =>
        returns && values
          ? { returns, values: [...returns.map((r) => r.value), ...values] }
          : undefined,
    );
    return relayed;
  };
  const tools = advertisedPeerTools(params.binding);
  const launches = params.binding.adapter?.teammateLaunches?.(
    params.binding.requestBody,
  );
  const settledRelaySpawns = new Set<string>();
  let ranUnenforced: Promise<boolean> | undefined;
  // A message from a sender with a crossing may summarize a withheld return.
  // Only a sender with nothing on record passes while enforcement was off.
  const sentUnenforced = async (arrival: AppaRelayArrival) => {
    if (arrival.kind === "session" || arrival.peer !== undefined) return false;
    const launch =
      arrival.kind === "teammate" || arrival.kind === "agent"
        ? launches?.get(arrival.from)
        : undefined;
    if (
      launch &&
      params.binding.unenforcedCalls.reasons.has(
        withoutTrajectoryStamp(launch.spawnCallId),
      )
    ) {
      const returns = await crossings();
      return (
        returns !== undefined &&
        !returns.some((record) => record.childNativeId === launch.childNativeId)
      );
    }
    if (arrival.kind === "agent") return false;
    ranUnenforced ??= spawnRanUnenforced(params.binding);
    return (await ranUnenforced) && (await addresses())?.length === 0;
  };
  for (const arrival of arrivals) {
    if (
      openingPrompt &&
      arrival.kind !== "session" &&
      arrival.peer === undefined &&
      isDelegatedPrompt(arrival.body, openingPrompt)
    ) {
      continue;
    }
    if (arrival.kind === "session" || arrival.peer === "malformed") {
      arrival.replace(WITHHELD_RELAY);
      logWithheldArrival({
        session,
        arrival,
        ...(arrival.kind === "session"
          ? { path: "relay", step: "session_kind" }
          : { path: "peer", step: "peer_trailer" }),
      });
      continue;
    }
    if (await sentUnenforced(arrival)) continue;
    if (arrival.peer) {
      await admitPeerArrival({
        session,
        arrival,
        tools,
      });
      continue;
    }
    if (arrival.structured) {
      await admitStructuredRelay({
        binding: params.binding,
        session,
        arrival,
        tools,
        relayRecords,
      });
      continue;
    }
    const records = await relayRecords();
    if (!records) {
      arrival.replace(WITHHELD_RELAY);
      logWithheldArrival({
        session,
        arrival,
        path: "relay",
        step: "lookup_exceeded",
      });
      continue;
    }
    const record = arrival.recorded?.(records.values);
    if (record === undefined) {
      const deferred = await deferredRelayNotice({
        binding: params.binding,
        session,
        arrival,
      });
      if (deferred !== undefined) {
        arrival.replace(deferred);
        continue;
      }
    }
    if (
      arrival.kind === "agent" &&
      record !== undefined &&
      !arrival.replayOnly &&
      !(await settleRelayChildReturns({
        binding: params.binding,
        session,
        returns: records.returns,
        record,
        settledSpawns: settledRelaySpawns,
      }))
    ) {
      arrival.replace(WITHHELD_RELAY);
      continue;
    }
    const { withheld, unmatched } = arrival.admit(records.values);
    if (withheld)
      logWithheldArrival({ session, arrival, path: "relay", unmatched });
  }
}

/** The crossings into a session, for matching what arrives in it. */
type RelayRecords = {
  returns: AppaChildReturnRecord[];
  /** Child returns, then addresses from the parent. */
  values: string[];
};

/** A lookup past the runtime's bound reads as no records, never a failure. */
async function withinLookup<T>(lookup: Promise<T>): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (error) {
    if (error instanceof ChildReturnLookupExceeded) return undefined;
    throw error;
  }
}

/**
 * Records the calls a governed session makes while enforcement is off. A
 * message to a teammate reaches it while enforcement is off, so the spawn that
 * launched the teammate is recorded too.
 */
async function recordObservedCalls(
  observer: AppaPluginObserver,
  calls: readonly ToolCall[],
): Promise<boolean> {
  const { session } = observer;
  try {
    const launches = observer.adapter?.teammateLaunches?.(observer.requestBody);
    const messaged = calls.flatMap((call) => {
      const to = observer.adapter?.relayMessage?.(
        call,
        observer.requestBody,
      )?.to;
      const launch =
        to?.kind === "teammate" ? launches?.get(to.name) : undefined;
      return launch ? [launch] : [];
    });
    // The records are independent, so they are written together.
    await Promise.all([
      recordUnenforcedCalls({
        organizationId: session.organization_id,
        sessionId: session.session_id,
        toolCallIds: calls.map((call) => call.id),
        reason: "made",
      }),
      ...messaged.map((launch) =>
        recordUnenforcedCalls({
          organizationId: session.organization_id,
          sessionId: session.session_id,
          toolCallIds: [launch.spawnCallId],
          reason: "child",
          childNativeId: launch.childNativeId,
        }),
      ),
    ]);
    return true;
  } catch (error) {
    logger.warn(
      { err: error },
      "OpenAPPA could not record tool calls made while enforcement was off",
    );
    return false;
  }
}

/**
 * Signs the runtime reads of a governed session while enforcement is off.
 * Nothing rules them now, but a read can reach the gateway after enforcement
 * turns on, and without a proof the gateway cannot tell this session from a
 * stranger and refuses it. With one, what it reads crosses into this session
 * as for a ruled call. Anything else stays unsigned (see `isObservedRead`).
 * Signing never fails the request; an unsigned call behaves as before. When
 * the calls could not be recorded nothing is signed, and the reads are
 * counted as unsigned.
 */
async function signObservedRuntimeCalls(
  observer: AppaPluginObserver,
  calls: readonly ToolCall[],
  recorded: boolean,
): Promise<LlmProxyToolCallsOutcome | undefined> {
  const secret = config.openappa.offerSigningSecret;
  if (!secret) return undefined;
  try {
    const runtimeCalls = await resolveRuntimeCalls({
      organizationId: observer.session.organization_id,
      profileId: observer.profileId,
      identity: observer.identity,
      calls,
      resolution: toolNameResolution(observer),
    });
    const toolCalls: ToolCall[] = [];
    const runtimeProofs: LlmProxyRuntimeToolProof[] = [];
    let unsigned = 0;
    for (const call of calls) {
      const runtime = runtimeCalls.get(call.id);
      // A proof the model wrote itself is left for the gateway to refuse.
      const read =
        runtime !== undefined &&
        !runtime.spawn &&
        isObservedRead({ action: runtime.action, args: runtime.args }) &&
        !Object.hasOwn(runtime.args, RUNTIME_TOOL_PROOF_ARGUMENT);
      if (read && !recorded) unsigned++;
      const proof =
        runtime && read && recorded
          ? signRuntimeToolProof({
              session: observer.session,
              toolCallId: withoutTrajectoryStamp(call.id),
              action: runtime.action,
              arguments: runtime.args,
              spawn: false,
              observed: true,
              secret,
            })
          : undefined;
      if (!runtime || !proof) {
        toolCalls.push(call);
        continue;
      }
      runtimeProofs.push({
        id: call.id,
        name: call.name,
        wrapped: runtime.wrapper !== undefined,
      });
      toolCalls.push(signedCall({ call, runtime, proof }));
    }
    reportAgentRuntimeObservedReads("signed", runtimeProofs.length);
    reportAgentRuntimeObservedReads("unsigned", unsigned);
    return runtimeProofs.length > 0
      ? { decision: "allow", toolCalls, runtimeProofs }
      : undefined;
  } catch (error) {
    logger.warn(
      { err: error },
      "OpenAPPA could not sign runtime calls made while enforcement was off",
    );
    return undefined;
  }
}

/**
 * Whether this child ran, or got a message, while enforcement was off: its
 * parent's records name the spawn that started it.
 */
async function spawnRanUnenforced(
  binding: AppaPluginBinding,
): Promise<boolean> {
  const parentId = binding.session.parent_id;
  if (!binding.child || !parentId) return false;
  const spawnCallId = await resolveSpawnCallId(binding);
  if (!spawnCallId) return false;
  const found = await findUnenforcedCalls({
    session: { ...binding.session, session_id: parentId },
    toolCallIds: [spawnCallId],
  });
  return found.reasons.size > 0;
}

/** Whether a teammate envelope's sender is the child `id`: `<name>` or `<name>@<team>`. */
function namesTeammate(name: string, id: string): boolean {
  if (id === name) return true;
  return (
    (id.startsWith(`${name}@`) && !id.slice(name.length + 1).includes("@")) ||
    (!id.includes("@") &&
      name.startsWith(`${id}@`) &&
      !name.slice(id.length + 1).includes("@"))
  );
}

/**
 * A message call returns the client's receipt, or the report of an agent the
 * message resumed. That report is a child's return like any other, so it
 * reaches the model only when it crossed into this session.
 */
async function admitRelayReports(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  results: LlmProxyToolResultsContext["toolResults"];
  updates: Record<string, string>;
}): Promise<void> {
  const adapter = params.binding.adapter;
  if (!adapter?.admitRelayReport) return;
  const reports = params.results.filter(
    (result) =>
      // Ingress restored a ruling under the original call name. The set is
      // not provenance: a model can emit a self-naming notice call and put
      // its own id in it. Exempting these is safe because restoration
      // overwrites the result with the ruling text from the call's own
      // arguments, so it only ever holds the model's own text, never child or
      // relay bytes.
      !params.binding.request.restoredNoticeCallIds?.has(result.id) &&
      adapter.isRelayTool?.(result.name, result.namespace) &&
      (!result.isError || adapter.admitsFailedRelayReports) &&
      !adapter.isRelayReceipt?.(result.content),
  );
  if (reports.length === 0) return;
  const records = (
    await loadChildReturns({
      organizationId: params.session.organization_id,
      parentSessionId: params.session.session_id,
    })
  ).map((record) => record.value);
  for (const result of reports) {
    const admitted = adapter.admitRelayReport(result.content, records);
    if (admitted.withheld && typeof admitted.content === "string") {
      params.updates[result.id] = admitted.content;
    }
  }
}

/**
 * Refuses a spawn that names a teammate this session already launched or
 * started. The child session takes its id from the teammate's name, so a
 * second spawn's prepared fork would never open: the new teammate would run
 * on the first one's trajectory, at its older label.
 */
async function refuseReusedTeammateNames(params: {
  binding: AppaPluginBinding;
  calls: readonly ToolCall[];
  session: OpenAppaSession;
}): Promise<Map<string, string>> {
  const { binding, session } = params;
  const refused = new Map<string, string>();
  const adapter = binding.adapter;
  if (!adapter?.teammateName) return refused;
  const named = params.calls.flatMap((call) => {
    const name = adapter.teammateName?.(call);
    return name ? [{ call, name }] : [];
  });
  if (named.length === 0) return refused;
  const started = await OpenAppaSessionModel.childNativeIds({
    organizationId: session.organization_id,
    parentSessionId: session.session_id,
  });
  const launched = adapter.teammateLaunches?.(binding.requestBody);
  const spawned = new Set<string>();
  for (const { call, name } of named) {
    if (
      spawned.has(name) ||
      launched?.has(name) ||
      started.some((id) => id === name || id.startsWith(`${name}@`))
    ) {
      refused.set(
        call.id,
        `This session already started a teammate named "${name}". OpenAPPA checks each teammate from its own spawn, so it did not start a second one under that name. Start the teammate under a new name.`,
      );
    }
    spawned.add(name);
  }
  return refused;
}

/** How the runtime ruled on one message between agents. */
type RelayOutcome =
  | { kind: "release"; call: ToolCall }
  | { kind: "deny"; feedback: string };

type PeerNotice = {
  messageId: string;
  expiresAt: string;
};

/**
 * Governs a batch's messages between agents before any other call opens.
 * A new send is a peer message. It does not end the sender and it does not
 * start the recipient. The runtime mints the message id; free text carries
 * that id in a trailer. Structured protocol stays byte-stable.
 */
async function governRelays(params: {
  binding: AppaPluginBinding;
  calls: readonly ToolCall[];
  session: OpenAppaSession;
}): Promise<Map<string, RelayOutcome>> {
  const { binding, session } = params;
  const outcomes = new Map<string, RelayOutcome>();
  const adapter = binding.adapter;
  if (!adapter?.relayMessage) return outcomes;
  for (const call of params.calls) {
    const relay = adapter.relayMessage(call, binding.requestBody);
    if (!relay || relay.to.kind === "session") continue;
    if (relay.to.kind === "broadcast") {
      await cancelCalls(session, [call.id]);
      outcomes.set(call.id, { kind: "deny", feedback: RELAY_BROADCAST });
      continue;
    }
    if (relay.value.length === 0) {
      await cancelCalls(session, [call.id]);
      outcomes.set(call.id, { kind: "deny", feedback: RELAY_EMPTY_MESSAGE });
      continue;
    }
    const target = await resolveRelayTarget({
      binding,
      session,
      relay,
    });
    if (target.kind === "deny") {
      await cancelCalls(session, [call.id]);
      outcomes.set(call.id, target);
      continue;
    }
    const sent = await sendPeerMessage({
      session,
      operationId: `peer_send:${call.id}`,
      recipientSessionId: target.recipientSessionId,
      ...(target.recipientParentId
        ? { recipientParentId: target.recipientParentId }
        : {}),
      ...(target.recipientNativeId
        ? { recipientNativeId: target.recipientNativeId }
        : {}),
      ...(target.recipientSpawnCallId
        ? { recipientSpawnCallId: target.recipientSpawnCallId }
        : {}),
      value: relay.value,
    });
    if (sent.kind === "denied") {
      await cancelCalls(session, [call.id]);
      outcomes.set(call.id, { kind: "deny", feedback: sent.feedback });
      continue;
    }
    if (relay.structured) {
      outcomes.set(call.id, { kind: "release", call });
      continue;
    }
    if (!adapter.rewriteRelayMessage) {
      await cancelCalls(session, [call.id]);
      outcomes.set(call.id, { kind: "deny", feedback: RELAY_UNGOVERNED });
      continue;
    }
    outcomes.set(call.id, {
      kind: "release",
      call: {
        ...call,
        arguments: adapter.rewriteRelayMessage(
          call.arguments,
          appendPeerMessageMarker(relay.value, sent.messageId),
          { senderSessionId: session.session_id },
        ),
      },
    });
  }
  return outcomes;
}

type RelayTarget = {
  recipientSessionId: string;
  recipientParentId?: string;
  recipientNativeId?: string;
  recipientSpawnCallId?: string;
};

async function resolveRelayTarget(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  relay: AppaRelayMessage;
}): Promise<
  ({ kind: "target" } & RelayTarget) | { kind: "deny"; feedback: string }
> {
  const { binding, session, relay } = params;
  if (relay.to.kind === "native-child") {
    const nativeId = relay.to.id;
    // Native Grok has one delegation level. Children may message siblings,
    // but never the root or themselves. Resolve through the persisted owner.
    const owner = session.parent_id
      ? await persistedSession(session, session.parent_id)
      : session;
    if (!owner || owner.parent_id)
      return { kind: "deny", feedback: RELAY_UNGOVERNED };
    // Grok resumes can have a new native ID on the same governed actor. Only
    // exact retained returns or the exact persisted child identify that actor.
    const lookup = {
      organizationId: session.organization_id,
      parentSessionId: owner.session_id,
    };
    const [returns, rejections] = await Promise.all([
      loadChildReturns(lookup),
      loadChildRejections(lookup),
    ]);
    const completions = [...returns, ...rejections];
    const ids = new Set(
      completions
        .filter((entry) => entry.childNativeId === nativeId)
        .map((entry) => entry.childSessionId),
    );
    const observed = await OpenAppaSessionModel.grokChildIdentity({
      organizationId: session.organization_id,
      callerId: session.caller_id,
      parentId: owner.session_id,
      nativeId,
    });
    if (observed) ids.add(observed);
    const exact = await persistedSession(
      session,
      `${owner.session_id}:${relay.to.id}`,
    );
    if (exact?.parent_id === owner.session_id) ids.add(exact.session_id);
    if (ids.size !== 1)
      return {
        kind: "deny",
        feedback:
          "OpenAPPA could not verify this exact Grok child ID in the session's protected family. The message was not sent. Use the full native ID of a protected child in this family.",
      };
    const recipient = await persistedSession(session, [...ids][0]);
    if (
      !recipient ||
      recipient.parent_id !== owner.session_id ||
      recipient.session_id === session.session_id
    )
      return { kind: "deny", feedback: RELAY_UNGOVERNED };
    if (await startedUnenforced(recipient))
      return { kind: "deny", feedback: RELAY_UNCHECKED };
    return {
      kind: "target",
      recipientSessionId: recipient.session_id,
      recipientParentId: owner.session_id,
      recipientNativeId: relay.to.id,
    };
  }
  if (relay.to.kind === "lead") {
    if (!session.parent_id || !binding.child) {
      return { kind: "deny", feedback: RELAY_UNGOVERNED };
    }
    const parent = await persistedSession(session, session.parent_id);
    if (!parent) return { kind: "deny", feedback: RELAY_UNGOVERNED };
    return {
      kind: "target",
      recipientSessionId: parent.session_id,
      ...(parent.parent_id ? { recipientParentId: parent.parent_id } : {}),
    };
  }
  if (relay.to.kind !== "teammate") {
    return { kind: "deny", feedback: RELAY_UNKNOWN_RECIPIENT };
  }
  const among = relay.to.among;
  const own =
    among === "siblings"
      ? undefined
      : await resolveNamedChild({
          binding,
          parent: session,
          name: relay.to.name,
          useRequestLaunches: true,
        });
  if (own === "ambiguous") {
    return { kind: "deny", feedback: RELAY_AMBIGUOUS_RECIPIENT };
  }
  if (own?.unchecked) return { kind: "deny", feedback: RELAY_UNCHECKED };
  if (own) return childTarget(session, own);
  if (!session.parent_id || among === "children") {
    return { kind: "deny", feedback: RELAY_UNKNOWN_RECIPIENT };
  }
  const parent = await persistedSession(session, session.parent_id);
  if (!parent) return { kind: "deny", feedback: RELAY_UNKNOWN_RECIPIENT };
  const sibling = await resolveNamedChild({
    binding,
    parent,
    name: relay.to.name,
    useRequestLaunches: false,
  });
  if (sibling === "ambiguous") {
    return { kind: "deny", feedback: RELAY_AMBIGUOUS_RECIPIENT };
  }
  if (!sibling || sibling.unchecked) {
    return {
      kind: "deny",
      feedback: sibling?.unchecked ? RELAY_UNCHECKED : RELAY_UNKNOWN_RECIPIENT,
    };
  }
  return childTarget(parent, sibling);
}

function childTarget(
  parent: OpenAppaSession,
  child: { childNativeId: string; spawnCallId?: string; started: boolean },
): { kind: "target" } & RelayTarget {
  return {
    kind: "target",
    recipientSessionId: `${parent.session_id}:${child.childNativeId}`,
    recipientParentId: parent.session_id,
    recipientNativeId: child.childNativeId,
    ...(!child.started && child.spawnCallId
      ? { recipientSpawnCallId: child.spawnCallId }
      : {}),
  };
}

/**
 * The child a name identifies under `parent`: a started child, a launch
 * receipt still in this request, or a persisted allowed spawn. A name that
 * fits more than one child fits none. A teammate that started while
 * enforcement was off is unchecked, so no message reaches it.
 */
async function resolveNamedChild(params: {
  binding: AppaPluginBinding;
  parent: OpenAppaSession;
  name: string;
  useRequestLaunches: boolean;
}): Promise<
  | {
      childNativeId: string;
      spawnCallId?: string;
      started: boolean;
      unchecked?: true;
    }
  | "ambiguous"
  | undefined
> {
  const started = await OpenAppaSessionModel.childNativeIds({
    organizationId: params.parent.organization_id,
    parentSessionId: params.parent.session_id,
  });
  const startedMatch = uniqueNamed(params.name, started);
  if (startedMatch === "ambiguous") return "ambiguous";
  if (startedMatch) {
    return { childNativeId: startedMatch, started: true };
  }
  const aliases = await OpenAppaSpawnCorrelationModel.allowedSpawnAliases({
    organizationId: params.parent.organization_id,
    callerId: params.parent.caller_id,
    parentSessionId: params.parent.session_id,
  });
  const durable = uniqueAlias(params.name, aliases, params.binding.adapter);
  if (durable === "ambiguous") return "ambiguous";
  const launch = params.useRequestLaunches
    ? params.binding.adapter
        ?.teammateLaunches?.(params.binding.requestBody)
        .get(params.name)
    : undefined;
  const childNativeId = durable?.childNativeId ?? launch?.childNativeId;
  const spawnCallId = durable?.spawnCallId ?? launch?.spawnCallId;
  if (!childNativeId) return childOfNamedSpawn({ ...params, aliases, started });
  const childStarted = started.includes(childNativeId);
  if (!spawnCallId) return { childNativeId, started: childStarted };
  if (durable) {
    const off = await startedUnenforced({
      ...params.parent,
      session_id: childSessionId(params.parent.session_id, childNativeId),
      parent_id: params.parent.session_id,
    });
    return off
      ? { childNativeId, spawnCallId, started: childStarted, unchecked: true }
      : { childNativeId, spawnCallId, started: childStarted };
  }
  const allowed = await OpenAppaSpawnCorrelationModel.allowedSpawn({
    organizationId: params.parent.organization_id,
    callerId: params.parent.caller_id,
    parentSessionId: params.parent.session_id,
    spawnCallId,
  });
  const off =
    allowed &&
    (await startedUnenforced({
      ...params.parent,
      session_id: childSessionId(params.parent.session_id, childNativeId),
      parent_id: params.parent.session_id,
    }));
  return allowed && !off
    ? { childNativeId, spawnCallId, started: childStarted }
    : { childNativeId, spawnCallId, started: childStarted, unchecked: true };
}

/**
 * The one child that started under an allowed spawn `name` names, for a
 * client whose launch result names no child id: Codex calls the agent it
 * starts by its task name. The child's own events bind its spawn, so a spawn
 * that never started a child counts for nothing. A child that has not started
 * yet is not found. A child that runs out of OpenAPPA is unchecked.
 */
async function childOfNamedSpawn(params: {
  parent: OpenAppaSession;
  name: string;
  aliases: readonly AllowedSpawnAlias[];
  started: readonly string[];
}): Promise<
  | {
      childNativeId: string;
      spawnCallId: string;
      started: boolean;
      unchecked?: true;
    }
  | "ambiguous"
  | undefined
> {
  const spawnCallIds = [
    ...new Set(
      params.aliases
        .filter((alias) => alias.name === params.name)
        .map((alias) => alias.spawnCallId),
    ),
  ];
  const prefix = `${params.parent.session_id}:`;
  const rows = await OpenAppaSpawnCorrelationModel.childrenOfSpawns({
    organizationId: params.parent.organization_id,
    callerId: params.parent.caller_id,
    childSessionIds: params.started.map((id) => `${prefix}${id}`),
    spawnCallIds,
  });
  const found = rows.flatMap((row) =>
    row.childSessionId.startsWith(prefix)
      ? [
          {
            spawnCallId: row.spawnCallId,
            childNativeId: row.childSessionId.slice(prefix.length),
          },
        ]
      : [],
  );
  if (new Set(found.map((child) => child.childNativeId)).size > 1)
    return "ambiguous";
  const [child] = found;
  if (!child) return undefined;
  const off = await startedUnenforced({
    ...params.parent,
    session_id: childSessionId(params.parent.session_id, child.childNativeId),
    parent_id: params.parent.session_id,
  });
  return {
    ...child,
    started: params.started.includes(child.childNativeId),
    ...(off ? { unchecked: true as const } : {}),
  };
}

const RELAY_BROADCAST =
  "OpenAPPA checks each message against the agent that receives it. Send the message to each teammate by name.";
const RELAY_EMPTY_MESSAGE =
  "This message has no text, so OpenAPPA did not send it. Send the teammate a message that has text.";
const RELAY_UNKNOWN_RECIPIENT =
  "OpenAPPA cannot identify the agent this message is for, so it did not send the message. Send it to a teammate by the name the teammate started with.";
const RELAY_AMBIGUOUS_RECIPIENT =
  "More than one teammate in this session has that name, so OpenAPPA cannot tell which one this message is for. The message was not sent.";
const RELAY_UNCHECKED =
  "This teammate started while Guardrails enforcement was off, so OpenAPPA does not check it. OpenAPPA does not send messages to an agent that it does not check, so it did not send this message. To continue its work, start a new teammate under a new name with the Agent tool and give it the task. OpenAPPA checks that spawn.";
const RELAY_UNGOVERNED =
  "OpenAPPA cannot tell which spawn started this agent, so it cannot check this message. The message was not sent.";
const WITHHELD_RELAY =
  "[appa] Message withheld: this message has no record of crossing from its sender into this session, so its text is hidden.";
const undeliveredPeerNotice = (messageId: string) =>
  `[appa] A message could not be delivered. Message id: ${messageId}.`;
const WITHHELD_PEER_READ =
  "[appa] Message withheld: this peer-message result has no record of a runtime read, so its text is hidden.";
const PARENT_ENVELOPE_NAMES = new Set(["team-lead", "main"]);

async function persistedSession(
  sender: OpenAppaSession,
  sessionId: string,
): Promise<OpenAppaSession | undefined> {
  const row = await OpenAppaSessionModel.familySession({
    organizationId: sender.organization_id,
    sessionId,
    callerId: sender.caller_id,
  });
  if (!row) return undefined;
  return {
    organization_id: sender.organization_id,
    session_id: row.sessionId,
    ...(row.callerId ? { caller_id: row.callerId } : {}),
    ...(row.parentId ? { parent_id: row.parentId } : {}),
    ...(sender.presenter ? { presenter: sender.presenter } : {}),
  };
}

function uniqueNamed(
  name: string,
  ids: readonly string[],
): string | "ambiguous" | undefined {
  if (ids.includes(name)) return name;
  const named = ids.filter((id) => namesTeammate(name, id));
  if (named.length > 1) return "ambiguous";
  return named[0];
}

function uniqueAlias(
  name: string,
  aliases: readonly AllowedSpawnAlias[],
  adapter: AppaClientAdapter | undefined,
): { childNativeId: string; spawnCallId: string } | "ambiguous" | undefined {
  const matches = aliases.flatMap((alias) => {
    const launch = alias.launchText
      ? adapter?.launchIdentity?.(alias.launchText)
      : undefined;
    const named =
      alias.name === name ||
      alias.description === name ||
      launch?.name === name ||
      (launch !== undefined && namesTeammate(name, launch.childNativeId));
    const childNativeId = launch?.childNativeId;
    if (!named || !childNativeId) return [];
    return [{ childNativeId, spawnCallId: alias.spawnCallId }];
  });
  const ids = new Set(matches.map((match) => match.childNativeId));
  if (ids.size > 1) return "ambiguous";
  return matches[0];
}

async function admitPeerArrival(params: {
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
  tools: { list?: string; read?: string };
}): Promise<void> {
  const trailer = params.arrival.peer;
  if (!trailer || trailer === "malformed") {
    params.arrival.replace(WITHHELD_RELAY);
    logWithheldArrival({ ...params, path: "peer", step: "peer_trailer" });
    return;
  }
  // The id is the whole key: the runtime answers with the body it stored for
  // this recipient in this family, under the recipient's live label. The
  // sender the envelope names and the bytes the client shows prove nothing,
  // so the stored body is what is forwarded.
  const admitted = await admitPeerMessage({
    session: params.session,
    messageId: trailer.messageId,
    replay: params.arrival.replayOnly,
  });
  switch (admitted.kind) {
    case "admitted":
      if (admitted.value !== trailer.value) {
        logger.info(
          {
            sessionId: params.session.session_id,
            messageId: trailer.messageId,
            shownLength: trailer.value.length,
            storedLength: admitted.value.length,
          },
          "OpenAPPA forwarded a stored peer message whose shown text differed",
        );
      }
      params.arrival.replace(admitted.value);
      return;
    case "held":
      params.arrival.replace(
        await heldPeerNotice(admitted.notices, params.tools),
      );
      return;
    case "unverified":
      // No unread record answers for this id (unknown, already read, or
      // expired), so there is nothing to read: only this message is replaced,
      // and the request goes on.
      params.arrival.replace(undeliveredPeerNotice(trailer.messageId));
      logWithheldArrival({ ...params, path: "peer", step: "peer_unverified" });
      return;
  }
}

/**
 * A withheld message, by what it failed and its shape. The body is agent
 * text no record covers, so only its length and markers reach the log.
 */
function logWithheldArrival(params: {
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
  path: "relay" | "peer";
  step?: string;
  unmatched?: AppaRelayUnmatched;
}): void {
  const { arrival, unmatched } = params;
  logger.info(
    {
      sessionId: params.session.session_id,
      kind: arrival.kind,
      // The sender as its envelope names it, unverified, so cut.
      from: arrival.from.slice(0, 64),
      path: params.path,
      ...unmatched,
      step: params.step ?? unmatched?.step ?? "unparsed",
      ...loggedBody(params.session, arrival.body),
      hasEscape: arrival.body.includes("<\\"),
      hasHarnessNote: arrival.body.includes("[harness:"),
    },
    "OpenAPPA withheld a message with no record of crossing from its sender",
  );
}

async function settleRelayChildReturn(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  childReturns: readonly AppaChildReturnRecord[];
  settledSpawns: Set<string>;
}): Promise<boolean> {
  if (params.binding.compaction || params.childReturns.length === 0) {
    return true;
  }
  const latest = params.childReturns[0];
  if (!latest?.spawnCallId) return true;
  const spawnCallId = withoutTrajectoryStamp(latest.spawnCallId);
  if (params.settledSpawns.has(spawnCallId)) return true;
  params.settledSpawns.add(spawnCallId);
  try {
    await approveSpawnReturn({
      session: params.session,
      toolCallId: spawnCallId,
      childId: latest.childSessionId,
      value: latest.value,
      crossedReturns: new Set(params.childReturns.map((entry) => entry.value)),
    });
    return true;
  } catch (error) {
    if (!(error instanceof SpawnReturnNotReported)) {
      throw error;
    }
    logger.warn(
      {
        client: params.binding.adapter?.id,
        spawnCallId,
        childId: latest.childSessionId,
      },
      "OpenAPPA withheld a background child's relay return that its spawn call no longer takes",
    );
    return false;
  }
}

/**
 * Settles the spawn of every child on record for returning `record`: the
 * record, not the envelope's sender, says whose return arrived.
 */
async function settleRelayChildReturns(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  returns: readonly AppaChildReturnRecord[];
  record: string;
  settledSpawns: Set<string>;
}): Promise<boolean> {
  const children = new Set(
    params.returns
      .filter((entry) => entry.value === params.record)
      .map((entry) => entry.childSessionId),
  );
  let settled = true;
  for (const child of children) {
    settled =
      (await settleRelayChildReturn({
        ...params,
        childReturns: params.returns.filter(
          (entry) => entry.childSessionId === child,
        ),
      })) && settled;
  }
  return settled;
}

/**
 * The notice for a message no record covers from a child whose return was
 * deferred. The sender the envelope names only picks the notice: a wrong name
 * shows another fixed notice, never bytes.
 */
async function deferredRelayNotice(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
}): Promise<string | undefined> {
  if (params.arrival.sender === "sibling" || namesParent(params.arrival)) {
    return undefined;
  }
  const senderSessionId = await resolveArrivalSender(params);
  if (!senderSessionId) return undefined;
  const deferred = await loadParentDeferredReturns({
    session: params.session,
    controlToolName:
      params.binding.request.tools?.control.name ??
      params.binding.request.historicalControl?.toolName,
  });
  return deferred.find((record) => record.childSessionId === senderSessionId)
    ?.notice;
}

/**
 * The session that sent an arrival. A history holds many messages from the
 * same few agents, so each sender is resolved once per request.
 */
function resolveArrivalSender(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
}): Promise<string | undefined> {
  const { arrival } = params;
  const key = [
    params.session.session_id,
    arrival.kind,
    arrival.from,
    arrival.sender ?? "",
    arrival.senderSessionId ?? "",
  ].join("\u0000");
  let resolved = resolvedSenders.get(params.binding);
  if (!resolved) {
    resolved = new Map();
    resolvedSenders.set(params.binding, resolved);
  }
  let sender = resolved.get(key);
  if (!sender) {
    sender = findArrivalSender(params);
    resolved.set(key, sender);
  }
  return sender;
}

const resolvedSenders = new WeakMap<
  AppaPluginBinding,
  Map<string, Promise<string | undefined>>
>();

/** A message from the session's parent, as the client marks one. */
function namesParent(arrival: AppaRelayArrival): boolean {
  return (
    arrival.kind === "coordinator" ||
    (arrival.sender === undefined && PARENT_ENVELOPE_NAMES.has(arrival.from))
  );
}

async function findArrivalSender(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
}): Promise<string | undefined> {
  const { session, arrival } = params;
  if (arrival.kind === "session" || arrival.from === "") return undefined;
  if (arrival.senderSessionId) {
    const sender = await persistedSession(session, arrival.senderSessionId);
    // This is only an identity hint. Persisted lineage limits it to the
    // recipient's parent or sibling; the runtime verifies the captured send.
    if (
      !sender ||
      !session.parent_id ||
      sender.session_id === session.session_id
    )
      return undefined;
    return sender.session_id === session.parent_id ||
      sender.parent_id === session.parent_id
      ? sender.session_id
      : undefined;
  }
  if (namesParent(arrival)) return session.parent_id;
  const own =
    arrival.sender === "sibling"
      ? undefined
      : await resolveNamedChild({
          binding: params.binding,
          parent: session,
          name: arrival.from,
          useRequestLaunches: true,
        });
  if (own && own !== "ambiguous" && !own.unchecked) {
    return `${session.session_id}:${own.childNativeId}`;
  }
  if (own === "ambiguous" || !session.parent_id || arrival.sender === "child")
    return undefined;
  const parent = await persistedSession(session, session.parent_id);
  if (!parent) return undefined;
  const sibling = await resolveNamedChild({
    binding: params.binding,
    parent,
    name: arrival.from,
    useRequestLaunches: false,
  });
  if (!sibling || sibling === "ambiguous" || sibling.unchecked)
    return undefined;
  return `${parent.session_id}:${sibling.childNativeId}`;
}

async function admitStructuredRelay(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  arrival: AppaRelayArrival;
  tools: { list?: string; read?: string };
  relayRecords: () => Promise<RelayRecords | undefined>;
}): Promise<void> {
  const { arrival } = params;
  if (arrival.harnessOnly) return;
  const senderSessionId = await resolveArrivalSender({
    binding: params.binding,
    session: params.session,
    arrival,
  });
  if (senderSessionId) {
    const correlated = await admitPeerMessage({
      session: params.session,
      senderSessionId,
      value: arrival.body,
      replay: arrival.replayOnly,
    });
    if (correlated.kind === "admitted") {
      arrival.replace(correlated.value);
      return;
    }
    if (correlated.kind === "held" && correlated.notices.length === 1) {
      arrival.replace(
        await heldPeerNotice(
          correlated.notices,
          params.tools,
          protocolRequestId(arrival.body),
        ),
      );
      return;
    }
  }
  const records = await params.relayRecords();
  // A recorded body is forwarded as the record it carries.
  if (records && arrival.recorded?.(records.values) !== undefined) {
    arrival.admit(records.values);
    return;
  }
  const deferred = await deferredRelayNotice({
    binding: params.binding,
    session: params.session,
    arrival,
  });
  if (deferred !== undefined) {
    arrival.replace(deferred);
    return;
  }
  arrival.replace(
    inboxDiscoveryNotice(params.tools, protocolRequestId(arrival.body)),
  );
  logWithheldArrival({
    session: params.session,
    arrival,
    path: "relay",
    step: "structured_unrecorded",
  });
}

async function heldPeerNotice(
  notices: readonly PeerNotice[],
  tools: { list?: string; read?: string },
  requestId?: string,
): Promise<string> {
  const ids = notices.map((notice) => notice.messageId).join(", ");
  const expiry = notices
    .map((notice) => notice.expiresAt)
    .filter((value) => value.length > 0)
    .slice(0, 1)
    .join("");
  const when = expiry ? ` Expires ${expiry}.` : "";
  const protocol = requestId
    ? ` Protocol request id: ${requestId}. Read the held message before answering that request.`
    : "";
  if (tools.list && tools.read) {
    return `[appa] Message held. Its text is not shown here. Message id: ${ids}.${when}${protocol} Call ${tools.list}, then ${tools.read} with message_id set to that id.`;
  }
  return `[appa] Message held. Its text is not shown here. Message id: ${ids}.${when}${protocol} This client did not declare the gateway tools that can read it. Connect the MCP gateway and allow list_peer_messages and read_peer_message.`;
}

const PROTOCOL_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

function protocolRequestId(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as { request_id?: unknown; requestId?: unknown };
    const id = record.request_id ?? record.requestId;
    return typeof id === "string" && PROTOCOL_REQUEST_ID.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

function inboxDiscoveryNotice(
  tools: { list?: string; read?: string },
  requestId?: string,
): string {
  const protocol = requestId
    ? ` Protocol request id: ${requestId}. Read the held message before answering that request.`
    : "";
  if (tools.list && tools.read) {
    return `[appa] Message withheld. Its text is not shown here.${protocol} Call ${tools.list}, then ${tools.read} with the message_id from that list.`;
  }
  return `[appa] Message withheld. Its text is not shown here.${protocol} This client did not declare the gateway tools that can read it. Connect the MCP gateway and allow list_peer_messages and read_peer_message.`;
}

function advertisedPeerTools(binding: AppaPluginBinding): {
  list?: string;
  read?: string;
} {
  const found: { list?: string; read?: string } = {};
  for (const declared of binding.request.declaredTools) {
    const short = peerShortName(binding, declared.name, declared.namespace);
    if (short === TOOL_LIST_PEER_MESSAGES_SHORT_NAME && !found.list) {
      found.list = declared.name;
    }
    if (short === TOOL_READ_PEER_MESSAGE_SHORT_NAME && !found.read) {
      found.read = declared.name;
    }
  }
  return found;
}

function peerShortName(
  binding: AppaPluginBinding,
  name: string,
  namespace?: string,
): string | null {
  return archestraMcpBranding.getToolShortName(
    binding.identity.canonicalize(name, namespace),
  );
}

function isPeerInboxCall(
  binding: AppaPluginBinding,
  name: string,
  namespace?: string,
): boolean {
  const short = peerShortName(binding, name, namespace);
  return (
    short === TOOL_LIST_PEER_MESSAGES_SHORT_NAME ||
    short === TOOL_READ_PEER_MESSAGE_SHORT_NAME
  );
}

function isPeerInboxResult(
  binding: AppaPluginBinding,
  name: string,
  namespace?: string,
): boolean {
  return isPeerInboxCall(
    binding,
    name,
    namespace ?? binding.request.tools?.namespaces?.get(name),
  );
}

function stampPeerInboxCall(params: {
  binding: AppaPluginBinding;
  call: ToolCall;
  session: OpenAppaSession;
}): RelayOutcome {
  const short = peerShortName(
    params.binding,
    params.call.name,
    params.call.namespace,
  );
  const secret = config.openappa.offerSigningSecret;
  if (
    !secret ||
    (short !== TOOL_LIST_PEER_MESSAGES_SHORT_NAME &&
      short !== TOOL_READ_PEER_MESSAGE_SHORT_NAME)
  ) {
    return { kind: "deny", feedback: PEER_INBOX_UNBOUND };
  }
  const args = argumentRecordOf(params.call.arguments) ?? {};
  const messageId =
    short === TOOL_READ_PEER_MESSAGE_SHORT_NAME
      ? stringArgument(args.message_id)
      : undefined;
  if (short === TOOL_READ_PEER_MESSAGE_SHORT_NAME && !messageId) {
    return { kind: "deny", feedback: PEER_INBOX_UNBOUND };
  }
  const proof = signPeerProof(
    {
      v: 1,
      organization_id: params.session.organization_id,
      caller_id: params.session.caller_id ?? null,
      session_id: params.session.session_id,
      parent_id: params.session.parent_id ?? null,
      call_id: params.call.id,
      action:
        short === TOOL_LIST_PEER_MESSAGES_SHORT_NAME
          ? "list_peer_messages"
          : "read_peer_message",
      message_id: messageId ?? null,
    },
    secret,
  );
  if (!proof) return { kind: "deny", feedback: PEER_INBOX_UNBOUND };
  const { [PEER_PROOF_ARGUMENT]: _ignored, ...rest } = args;
  return {
    kind: "release",
    call: {
      ...params.call,
      arguments: JSON.stringify({ ...rest, [PEER_PROOF_ARGUMENT]: proof }),
    },
  };
}

async function withholdUnrecordedPeerReads(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  results: LlmProxyToolResultsContext["toolResults"];
  updates: Record<string, string>;
}): Promise<void> {
  for (const result of params.results) {
    if (!isPeerInboxResult(params.binding, result.name, result.namespace))
      continue;
    if (isPeerReadResult(params.binding, result.name, result.namespace)) {
      const receipt = await OpenAppaSessionModel.retainedPeerReadReceipt({
        organizationId: params.session.organization_id,
        sessionId: params.session.session_id,
        callerId: params.session.caller_id,
        toolCallId: result.id,
      });
      params.updates[result.id] = receipt
        ? restoredPeerRead(receipt)
        : WITHHELD_PEER_READ;
      continue;
    }
    const retained = await OpenAppaSessionModel.retainedToolResult({
      organizationId: params.session.organization_id,
      sessionId: params.session.session_id,
      callerId: params.session.caller_id,
      toolCallId: result.id,
    });
    params.updates[result.id] = retained ?? WITHHELD_PEER_READ;
  }
}

function restoredPeerRead(
  receipt: Awaited<
    ReturnType<typeof OpenAppaSessionModel.retainedPeerReadReceipt>
  >,
): string {
  if (!receipt) return WITHHELD_PEER_READ;
  if (receipt.kind === "admitted") {
    return escapeRelayMarkup(receipt.approvedOutput);
  }
  // Offer ids remain presentation data. Remedy execution uses this request's
  // current trajectory rather than routing claims recovered from history.
  return JSON.stringify({
    ruling: receipt.feedback,
    ...(receipt.offers.length > 0 ? { offers: receipt.offers } : {}),
  });
}

function isPeerReadResult(
  binding: AppaPluginBinding,
  name: string,
  namespace?: string,
): boolean {
  return (
    peerShortName(
      binding,
      name,
      namespace ?? binding.request.tools?.namespaces?.get(name),
    ) === TOOL_READ_PEER_MESSAGE_SHORT_NAME
  );
}

function stringArgument(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const PEER_INBOX_UNBOUND =
  "OpenAPPA cannot bind this peer-message call to the authenticated session, so it was not sent. Connect the MCP gateway and retry.";

type ChildHandbackAdmission =
  | { kind: "release"; call: ToolCall }
  | { kind: "deny"; feedback: string };

const CONFLICTING_REMEDY_OFFERS_FEEDBACK =
  "[appa] Blocked: Multiple execute_remedy_plan calls in this batch targeted mutually exclusive offers for the same blocked call. None of them ran, so all offers remain live. Call execute_remedy_plan once with only the single offer_id that fits (when using a return sanitizer or return_schema, call only that sanitizer's offer_id and do not also call the bare return-label offer).";

/**
 * Holds remedy calls in a batch when two or more target the same offer or
 * sibling offers of the same denied call, before any of them can spend an
 * offer and invalidate the others.
 */
async function holdConflictingRemedyCalls(params: {
  session: OpenAppaSession;
  calls: readonly ToolCall[];
  decisionById: Map<
    string,
    Awaited<ReturnType<typeof evaluateToolCalls>>[number]
  >;
}): Promise<void> {
  const controlCalls = params.calls.flatMap((call) => {
    if (params.decisionById.get(call.id)?.kind !== "control") return [];
    const offerId = stringArgument(argumentRecordOf(call.arguments)?.offer_id);
    return offerId ? [{ call, offerId }] : [];
  });
  if (controlCalls.length < 2) return;
  const operationByOfferId =
    await OpenAppaSessionModel.deniedCallOperationsByOfferId({
      organizationId: params.session.organization_id,
      sessionId: params.session.session_id,
      callerId: params.session.caller_id,
      parentId: params.session.parent_id,
      offerIds: [...new Set(controlCalls.map((entry) => entry.offerId))],
    });
  const byTarget = new Map<string, ToolCall[]>();
  for (const { call, offerId } of controlCalls) {
    const key = operationByOfferId.get(offerId) ?? `offer:${offerId}`;
    const group = byTarget.get(key) ?? [];
    group.push(call);
    byTarget.set(key, group);
  }
  for (const group of byTarget.values()) {
    if (group.length < 2) continue;
    for (const call of group) {
      params.decisionById.set(call.id, {
        kind: "deny",
        feedback: CONFLICTING_REMEDY_OFFERS_FEEDBACK,
        outcome: { kind: "integrity" },
        proxyNotice: true,
      });
    }
  }
}

async function childSpawnTakesNoReturn(
  binding: AppaPluginBinding,
  spawnCallId: string,
): Promise<boolean> {
  if (!binding.session.parent_id) return false;
  const normalizedSpawnId = recordedCallId(spawnCallId);
  const released = await OpenAppaSpawnCorrelationModel.releasedCalls({
    organizationId: binding.session.organization_id,
    callerId: binding.session.caller_id,
    sessionId: binding.session.parent_id,
    toolCallIds: [normalizedSpawnId],
  });
  return released.get(normalizedSpawnId)?.noReturn === true;
}

async function admitChildHandback(params: {
  binding: AppaPluginBinding;
  call: ToolCall;
}): Promise<ChildHandbackAdmission> {
  const { binding, call } = params;
  const adapter = binding.adapter;
  const raw = adapter?.childHandbackValue?.(call.arguments, call.name);
  if (raw === undefined) {
    throw new ApiError(400, "OpenAPPA child handback carried no return value");
  }
  const childNativeId = binding.child?.lineage?.childNativeId;
  const spawnCallId = await resolveSpawnCallId(binding);
  if (!binding.session.parent_id || !spawnCallId) throw uncorrelatedChild();
  const turnEndOperationId = binding.request.turnEndOperationId;
  if (!turnEndOperationId) {
    throw new ApiError(503, "OpenAPPA could not safely end the child turn");
  }
  const isStructuredOutput =
    adapter?.normalizeLocalToolName(call.name) === "StructuredOutput";
  const settleVoidStructuredHandback =
    async (): Promise<ChildHandbackAdmission> => {
      const placeholderBody = adapter?.deferredChildHandbackValue?.({
        toolName: call.name,
        requestBody: binding.requestBody,
      });
      const rewritten =
        placeholderBody !== undefined
          ? adapter?.rewriteChildHandback?.(
              call.arguments,
              placeholderBody,
              call.name,
            )
          : undefined;
      if (placeholderBody === undefined || rewritten === undefined) {
        return {
          kind: "deny",
          feedback:
            "[appa] Your parent takes no return from this session, and StructuredOutput has no host-synthesizable schema placeholder. Stop with an empty final message (send no text or explanation).",
        };
      }
      const stop = await endChildTurn({
        session: binding.session,
        operationId: turnEndOperationId.replace(
          /^turn_end:/,
          "child_turn_end:",
        ),
        spawnCallId,
        ...(childNativeId ? { childNativeId } : {}),
        ...answeredCallIds(binding),
      });
      if (stop.decision === "held") {
        logHeldStop(binding, "child handback", stop.running);
        return {
          kind: "deny",
          feedback:
            "OpenAPPA holds the return while a tool call is still running.",
        };
      }
      return {
        kind: "release",
        call: {
          ...call,
          arguments: rewritten,
        },
      };
    };
  if (
    isStructuredOutput &&
    (await childSpawnTakesNoReturn(binding, spawnCallId))
  ) {
    return settleVoidStructuredHandback();
  }
  const outcome = await endChild({
    session: binding.session,
    operationId: turnEndOperationId.replace(/^turn_end:/, "child_end:"),
    output: raw,
    spawnCallId,
    ...(childNativeId ? { childNativeId } : {}),
  });
  if (outcome.decision === "held") {
    logHeldStop(binding, "child handback", outcome.running);
    return {
      kind: "deny",
      feedback: "OpenAPPA holds the return while a tool call is still running.",
    };
  }
  // The errand is over, so the report is delivered, without the answer.
  if (outcome.decision === "deferred") {
    const deferredBody = adapter?.deferredChildHandbackValue
      ? adapter.deferredChildHandbackValue({
          toolName: call.name,
          requestBody: binding.requestBody,
        })
      : DEFERRED_CHILD_REPLY;
    if (deferredBody === undefined) {
      return {
        kind: "deny",
        feedback: DEFERRED_CHILD_REPLY,
      };
    }
    const rewritten = adapter?.rewriteChildHandback?.(
      call.arguments,
      deferredBody,
      call.name,
    );
    if (isStructuredOutput && rewritten === undefined) {
      return {
        kind: "deny",
        feedback: DEFERRED_CHILD_REPLY,
      };
    }
    return {
      kind: "release",
      call: {
        ...call,
        arguments: rewritten === undefined ? deferredBody : rewritten,
      },
    };
  }
  const admitted =
    outcome.decision === "release" ? raw : (outcome.content ?? "");
  if (!outcome.crossed) {
    if (
      isStructuredOutput &&
      admitted.includes("your parent takes no return from this session")
    ) {
      return settleVoidStructuredHandback();
    }
    return {
      kind: "deny",
      feedback: admitted || "OpenAPPA withheld the child return",
    };
  }
  const omitMarker =
    isStructuredOutput ||
    binding.fanOutChild === true ||
    binding.child?.lineage?.fanOut === true;
  const returnText = omitMarker
    ? admitted
    : (() => {
        const marker = childReturnMarker(
          binding.adapter?.id === "codex" ? "inline" : "full",
        );
        return admitted ? `${admitted}\n\n${marker}` : marker;
      })();
  const rewritten = adapter?.rewriteChildHandback?.(
    call.arguments,
    returnText,
    call.name,
  );
  if (isStructuredOutput && rewritten === undefined) {
    return {
      kind: "deny",
      feedback:
        "[appa] StructuredOutput replacement is not a JSON object and cannot cross.",
    };
  }
  return {
    kind: "release",
    call: {
      ...call,
      arguments: rewritten === undefined ? returnText : rewritten,
    },
  };
}

/**
 * A child whose spawn no record names cannot return to its parent, however
 * often it retries, so the client is told not to retry.
 */
function uncorrelatedChild(): ApiError {
  const error = new ApiError(
    409,
    "OpenAPPA cannot tell which spawn started this subagent, so it cannot return the subagent's result to its parent. Start a new subagent.",
  );
  error.shouldRetry = false;
  return error;
}

/**
 * The spawn call a child return answers. Lineage carries it from the child's
 * first request. A later request may lose that marker, so the child's first
 * retained prompt recovers its signed spawn binding without guessing from
 * unrelated parent calls.
 */
async function resolveSpawnCallId(
  binding: Pick<AppaPluginBinding, "child" | "session" | "resolvedSpawnCallId">,
): Promise<string | undefined> {
  if (binding.resolvedSpawnCallId) return binding.resolvedSpawnCallId;
  const lineage = binding.child?.lineage;
  if (lineage?.spawnCallId) return lineage.spawnCallId;
  if (!binding.session.parent_id) return undefined;
  return (
    (await OpenAppaSpawnCorrelationModel.soleOpenSpawn({
      organizationId: binding.session.organization_id,
      callerId: binding.session.caller_id,
      parentSessionId: binding.session.parent_id,
      childSessionId: binding.session.session_id,
    })) ?? undefined
  );
}

function isCompactionOnlyResponse(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  return (
    response.object === "response.compaction" ||
    (Array.isArray(response.output) &&
      response.output.length > 0 &&
      response.output.every(
        (item) =>
          item && typeof item === "object" && item.type === "compaction",
      ))
  );
}

/** The platform's own summary request: its tools are read-only context. */
function isSummaryRequest(trusted: AppaTrustedContext): boolean {
  return trusted.summaryRequest === true;
}

/**
 * Refuses a summary's calls before any hook or observer can record them. Not retryable: the same summary would only be paid for again.
 */
function rejectSummaryToolCalls(
  resources: ReadonlyMap<PropertyKey, unknown>,
  callCount: number,
): void {
  const trusted = getTrustedContext(resources);
  if (trusted && isSummaryRequest(trusted) && callCount > 0)
    throw new ApiError(
      422,
      "OpenAPPA rejected tool calls from a compaction response",
    );
}

function getTrustedContext(
  resources: ReadonlyMap<PropertyKey, unknown>,
): AppaTrustedContext | undefined {
  const trustedContext = resources.get(APPA_PLUGIN_TRUSTED_CONTEXT);
  return typeof trustedContext === "object" &&
    trustedContext !== null &&
    "session" in trustedContext &&
    "profileId" in trustedContext &&
    "toolIdentity" in trustedContext &&
    "request" in trustedContext
    ? (trustedContext as AppaTrustedContext)
    : undefined;
}

function issueChildTrajectoryReceipt(
  context: LlmProxyRequestContext,
  session: OpenAppaSession,
  child: AppaChildTrajectory,
  compact = false,
): void {
  const lineage = child.lineage;
  if (!lineage) return;
  const trustedContext = getTrustedContext(context.resources);
  const runtimeSessionId = trustedContext?.runtimeSessionId;
  const footer = mintChildTrajectoryReceipt({
    organizationId: session.organization_id,
    callerId: session.caller_id,
    parentId: child.parentId,
    childId: child.sessionId,
    ...(lineage.childNativeId ? { childNativeId: lineage.childNativeId } : {}),
    spawnerNativeId: lineage.nativeParentId,
    spawnCallId: lineage.spawnCallId,
    nativeConversationId: lineage.nativeConversationId,
    ...(runtimeSessionId ? { runtimeSessionId } : {}),
  });
  if (!footer) return;
  context.resources.set(APPA_CHILD_TRAJECTORY_RECEIPT, {
    footer,
    inHistory: lineage.source === "receipt",
    ...(compact ? { compactSession: session } : {}),
  });
}

/** What the client adapter needs for the model a spawn call's child runs on. */
function spawnModelOf(params: {
  binding: AppaPluginBinding;
  model: string;
  call: ToolCall;
}): AppaSpawnModel | undefined {
  const { binding, call } = params;
  const adapter = binding.adapter;
  if (
    !adapter?.spawnModel ||
    !adapter.isSpawnTool(call.name, call.namespace, call.arguments)
  )
    return undefined;
  const args = argumentRecordOf(call.arguments);
  if (!args) return undefined;
  return adapter.spawnModel({
    requestBody: binding.requestBody,
    model: params.model,
    name: call.name,
    arguments: args,
  });
}

/** The call with `added` merged into its arguments, in the form they came in. */
function withAddedArguments(
  call: ToolCall,
  added: Record<string, unknown>,
): ToolCall {
  const args = argumentRecordOf(call.arguments);
  if (!args) return call;
  const next = { ...args, ...added };
  return {
    ...call,
    arguments: typeof call.arguments === "string" ? JSON.stringify(next) : next,
  };
}

/**
 * Attaches a delegation marker to an allowed spawn call's prompt.
 * Preserves the call ID, name, namespace, and argument format.
 */
function withDelegationMarker(params: {
  call: ToolCall;
  adapter: AppaClientAdapter;
  mint: (callId: string, options?: { fanOut?: boolean }) => string | undefined;
}): { call: ToolCall; annotation: LlmProxyToolCallAnnotation } | undefined {
  const { call } = params;
  const prompt = markablePrompt(params.adapter, call);
  if (!prompt) return undefined;
  const mintOptions = prompt.fanOut ? { fanOut: true } : undefined;
  let appended: string | Record<string, unknown>;
  let next: unknown;
  switch (prompt.kind) {
    case "text": {
      const marker = params.mint(call.id, mintOptions);
      if (!marker) return undefined;
      appended = `\n\n${marker}`;
      next = prompt.value + appended;
      break;
    }
    case "items": {
      const marker = params.mint(call.id, mintOptions);
      if (!marker) return undefined;
      appended = { type: "text", text: marker };
      next = [...prompt.value, appended];
      break;
    }
  }
  const nextArgs = { ...prompt.args, [prompt.field]: next };
  return {
    call: {
      ...call,
      arguments:
        typeof call.arguments === "string"
          ? JSON.stringify(nextArgs)
          : nextArgs,
    },
    annotation: {
      id: call.id,
      name: call.name,
      field: prompt.field,
      appended,
    },
  };
}

/**
 * Gives a child the host started without a spawn call the checked spawn it
 * binds to. Claude Code runs a skill whose frontmatter sets `context: fork` in
 * a subagent of its own, also when the user types the skill's command or a
 * background `Skill` call returns before the subagent starts: no fork is
 * prepared for that child. The parent's policy rules the launch as the call
 * the adapter names, and the child joins it keyed by its own native id, so it
 * forks from the parent's label and its return crosses as a spawned child's.
 * A child that names its spawn, or a request that is not such a launch, is
 * left as it is.
 */
async function releaseHostLaunchedChildSpawn(params: {
  binding: AppaPluginBinding;
  child: AppaChildTrajectory;
  matchContext: AppaMatchContext;
  canonicalize: (call: { name: string; namespace?: string }) => string;
}): Promise<void> {
  const { binding, child } = params;
  const lineage = child.lineage;
  if (
    !lineage ||
    lineage.source !== "native" ||
    lineage.spawnCallId !== undefined ||
    !lineage.childNativeId
  ) {
    return;
  }
  const rootId = binding.session.parent_id;
  if (!rootId) return;
  const launch = binding.adapter?.hostLaunchedSpawn?.(params.matchContext);
  if (!launch) return;
  const organizationId = binding.session.organization_id;
  let parentId = rootId;
  let grandparentId: string | null;
  if (launch.spawnerNativeId) {
    // A subagent launched the child: the child is that subagent's, and forks
    // from its label rather than the root's.
    const spawners = await OpenAppaSessionModel.familyMembersByNativeId({
      organizationId,
      rootSessionId: rootId,
      nativeId: launch.spawnerNativeId,
    });
    const sessionId =
      spawners.length === 1
        ? childSessionId(spawners[0].sessionId, lineage.childNativeId)
        : undefined;
    if (!sessionId || !isWellFormedAppaId(sessionId)) {
      const refusal = new ApiError(
        409,
        "Guardrails cannot find the subagent that started this subagent, so it cannot check it under that subagent's policy. Start it again from that subagent.",
      );
      refusal.shouldRetry = false;
      throw refusal;
    }
    parentId = spawners[0].sessionId;
    grandparentId = spawners[0].parentId;
    binding.session = {
      ...binding.session,
      session_id: sessionId,
      parent_id: parentId,
    };
    child.sessionId = withoutCallerScope(binding.session, sessionId);
    child.parentId = withoutCallerScope(binding.session, parentId);
  } else {
    grandparentId = await OpenAppaSessionModel.parentId({
      organizationId,
      sessionId: rootId,
    });
  }
  const parent = parentSessionOf(binding, parentId, grandparentId);
  const callId = hostLaunchCallId(lineage.childNativeId);
  const released = await releaseHostLaunchedSpawn({
    parent,
    callId,
    tool: params.canonicalize({ name: launch.tool }),
    arguments: launch.arguments,
  });
  if (!released.released) {
    // A ruling stands, so asking again gets the same one; a fact the check
    // could not obtain may be obtained on a later attempt.
    const refusal = new ApiError(
      released.retryLater ? 503 : 409,
      released.reason,
    );
    refusal.shouldRetry = released.retryLater === true;
    throw refusal;
  }
  child.lineage = { ...lineage, spawnCallId: callId, fanOut: true };
}

/** The call id a host-launched child's spawn is recorded under on its parent. */
function hostLaunchCallId(childNativeId: string): string {
  return `${HOST_LAUNCH_CALL_PREFIX}${childNativeId}`;
}

const HOST_LAUNCH_CALL_PREFIX = "host-launch-";

/** The session `parentId` as the runtime knows it, beside the child's binding. */
function parentSessionOf(
  binding: AppaPluginBinding,
  parentId: string,
  grandparentId: string | null,
): OpenAppaSession {
  return {
    organization_id: binding.session.organization_id,
    ...(binding.session.caller_id
      ? { caller_id: binding.session.caller_id }
      : {}),
    ...(binding.session.agent_id ? { agent_id: binding.session.agent_id } : {}),
    ...(binding.session.presenter
      ? { presenter: binding.session.presenter }
      : {}),
    session_id: parentId,
    ...(grandparentId ? { parent_id: grandparentId } : {}),
  };
}

/**
 * Closes the launch a host-launched child joined once that child has ended.
 * The client never shows the parent a result for that launch, so nothing
 * else closes it, and a call left open holds the parent's own stop.
 */
async function closeHostLaunch(
  binding: AppaPluginBinding,
  spawnCallId: string,
): Promise<void> {
  const parentId = binding.session.parent_id;
  if (!spawnCallId.startsWith(HOST_LAUNCH_CALL_PREFIX) || !parentId) return;
  const organizationId = binding.session.organization_id;
  try {
    const grandparentId = await OpenAppaSessionModel.parentId({
      organizationId,
      sessionId: parentId,
    });
    await closeHostLaunchedSpawn({
      parent: parentSessionOf(binding, parentId, grandparentId),
      callId: spawnCallId,
    });
  } catch (error) {
    // The child's own answer already crossed; a launch left open only holds
    // its parent's stop, which the parent reports when it stops.
    logger.warn(
      { err: error, sessionId: binding.session.session_id, spawnCallId },
      "OpenAPPA could not close a host-launched subagent's launch",
    );
  }
}

/** The prompt of a spawn call that a delegation marker can close, if any. */
function markablePrompt(
  adapter: AppaClientAdapter,
  call: ToolCall,
):
  | ({ args: Record<string, unknown>; field: string; fanOut?: boolean } & (
      | { kind: "text"; value: string }
      | { kind: "items"; value: unknown[] }
    ))
  | undefined {
  if (!adapter.isSpawnTool(call.name, call.namespace, call.arguments))
    return undefined;
  const args = argumentRecordOf(call.arguments);
  const spawn = args && adapter.spawnPromptField(call.name, args);
  if (!args || !spawn) return undefined;
  const value = args[spawn.field];
  switch (spawn.kind) {
    case "text":
      return typeof value === "string" && value.trim().length > 0
        ? {
            args,
            field: spawn.field,
            ...(spawn.fanOut ? { fanOut: true } : {}),
            kind: "text",
            value,
          }
        : undefined;
    default:
      return Array.isArray(value) && value.length > 0
        ? {
            args,
            field: spawn.field,
            ...(spawn.fanOut ? { fanOut: true } : {}),
            kind: "items",
            value,
          }
        : undefined;
  }
}

/** A Grok `spawn_subagent` that resumes an earlier child under its marker. */
function isGrokResume(adapter: AppaClientAdapter, call: ToolCall): boolean {
  return (
    adapter.id === "grok-build" &&
    call.name === "spawn_subagent" &&
    Boolean(argumentRecordOf(call.arguments)?.resume_from)
  );
}

/**
 * Determines whether a tool call spawns a child trajectory.
 * Tests with sample arguments if actual arguments cannot be parsed.
 */
function isChildSpawnCall(adapter: AppaClientAdapter, call: ToolCall): boolean {
  if (!adapter.isSpawnTool(call.name, call.namespace, call.arguments))
    return false;
  if (adapter.isFanOutSpawnTool?.(call.name, call.namespace) === true)
    return true;
  const args = argumentRecordOf(call.arguments);
  if (args && adapter.spawnPromptField(call.name, args)) return true;
  return (
    adapter.spawnPromptField(call.name, {
      prompt: "probe",
      prompt_template: "probe",
      message: "probe",
      items: [{ type: "text", text: "probe" }],
    }) !== undefined
  );
}

const AUTHORIZED_RETRY =
  /Call the (\S+) tool again with exactly these arguments: /;

type AuthorizedSpawn = {
  tool: string;
  arguments: Record<string, unknown>;
  namespace?: string;
};

function unsupportedNativeSpawn(
  binding: AppaPluginBinding,
  calls: readonly ToolCall[],
):
  | { id: string; name: string; namespace?: string; fields: string[] }
  | undefined {
  const report = binding.adapter?.unsupportedSpawnFields;
  if (!report) return undefined;
  for (const call of calls) {
    const fields = report.call(binding.adapter, {
      requestBody: binding.requestBody,
      name: call.name,
      namespace: call.namespace,
      arguments: call.arguments,
    });
    if (!fields || fields.length === 0) continue;
    return {
      id: call.id,
      name: call.name,
      ...(call.namespace ? { namespace: call.namespace } : {}),
      fields,
    };
  }
  return undefined;
}

function illegalSpawnFeedback(params: {
  name: string;
  namespace?: string;
  fields: readonly string[];
}): string {
  const tool = params.namespace
    ? `${params.namespace}.${params.name}`
    : params.name;
  const fields = params.fields.map((field) => `\`${field}\``).join(", ");
  return [
    `OpenAPPA refused this spawn before any return-contract offer. ${tool} does not accept ${fields}.`,
    "Optional inline Guardrails return-contract fields are `return_label`, `return_schema`, and `no_return`; custom output-sanitizer plans use execute_remedy_plan.",
    "Re-propose the spawn with only the arguments its declaration accepts. Do not repeat the rejected field.",
  ].join(" ");
}

function isAdvertisedSpawnDeclaration(params: {
  binding: AppaPluginBinding;
  name: string;
  namespace?: string;
  resolution: ToolNameResolution;
}): boolean {
  const { binding, name, namespace, resolution } = params;
  const isPlatformOrAttested =
    binding.request.tools?.platformToolNames?.has(name) === true ||
    binding.identity.attestationOf(name, namespace) !== undefined;
  if (
    !isPlatformOrAttested &&
    binding.adapter?.classifyToolName(name, namespace) === "local"
  ) {
    return binding.adapter.isSpawnTool(name, namespace);
  }
  const [target] = normalizeToolCallsForPolicy(
    [{ name, namespace, arguments: {} }],
    resolution,
  );
  const action =
    archestraMcpBranding.getToolShortName(target.toolCallName) ??
    target.toolCallName;
  return action === TOOL_START_AGENT_RUN_SHORT_NAME || isAgentTool(action);
}

function consumeInlineSpawnReturns(params: {
  binding: AppaPluginBinding;
  calls: readonly ToolCall[];
  resolution: ToolNameResolution;
}): {
  calls: readonly ToolCall[];
  changed: boolean;
  strippedIds: ReadonlySet<string>;
} {
  const { binding, calls, resolution } = params;
  let changed = false;
  const strippedIds = new Set<string>();
  const nextCalls = calls.map((call) => {
    if (
      binding.session.parent_id &&
      binding.adapter?.isChildHandbackTool?.(call.name)
    ) {
      return call;
    }
    const isPlatformOrAttested =
      binding.request.tools?.platformToolNames?.has(call.name) === true ||
      binding.identity.attestationOf(call.name, call.namespace) !== undefined;
    const isNativeSpawn =
      !isPlatformOrAttested &&
      binding.adapter?.classifyToolName(call.name, call.namespace) ===
        "local" &&
      binding.adapter.isSpawnTool(call.name, call.namespace, call.arguments);

    if (isNativeSpawn) {
      const args = argumentRecordOf(call.arguments);
      if (!args) return call;
      const fanOut =
        binding.adapter?.isFanOutSpawnTool?.(call.name, call.namespace) ===
        true;
      const extracted = extractInlineSpawnReturn(args, { fanOut });
      if (extracted.kind === "absent" && !extracted.changed) return call;
      const key = recordedCallId(call.id);
      const rawFields = pickInlineSpawnReturnFields(args);
      if (rawFields) {
        binding.strippedInlineSpawnFields.set(key, rawFields);
      }
      if (extracted.kind === "valid") {
        binding.inlineSpawnReturns.set(key, extracted.declaration);
      } else if (extracted.kind === "invalid") {
        binding.invalidInlineSpawnReturns.set(key, extracted.message);
      }
      const nextArgs =
        extracted.kind === "invalid"
          ? (withoutInlineSpawnReturnFields(args) as Record<string, unknown>)
          : extracted.strippedArgs;
      changed = true;
      strippedIds.add(call.id);
      return {
        ...call,
        arguments:
          typeof call.arguments === "string"
            ? JSON.stringify(nextArgs)
            : nextArgs,
      };
    }

    const [target] = normalizeToolCallsForPolicy([call], resolution);
    const action =
      archestraMcpBranding.getToolShortName(target.toolCallName) ??
      target.toolCallName;
    if (action !== TOOL_START_AGENT_RUN_SHORT_NAME && !isAgentTool(action)) {
      return call;
    }
    const targetArgs = argumentRecordOf(target.toolCallArgs);
    if (!targetArgs) return call;
    const extracted = extractInlineSpawnReturn(targetArgs);
    if (extracted.kind === "absent" && !extracted.changed) return call;
    const key = recordedCallId(call.id);
    if (extracted.kind === "valid") {
      binding.inlineSpawnReturns.set(key, extracted.declaration);
    } else if (extracted.kind === "invalid") {
      binding.invalidInlineSpawnReturns.set(key, extracted.message);
    }
    // Gateway delegation tools advertise `return_label`, `return_schema`, and
    // `no_return` in their own MCP input schemas, so keep the model's arguments
    // intact in conversation history and sign `runtime_proof` over them.
    return call;
  });
  return {
    calls: changed ? nextCalls : calls,
    changed,
    strippedIds,
  };
}

/**
 * Restore at most one accepted spawn per batch. Different options or tasks
 * still need their own runtime ruling; acceptance never authorizes fan-out.
 *
 * The `[appa] Authorized.` blob is parsed from client-carried history, so the
 * text alone is not proof of authorization. A forged blob cannot widen the
 * retried call: the marker prefix and shape are exact (parseAuthorizedRetry),
 * the call must be one of the adapter's spawn tools whose local name matches
 * the blob's tool, and every non-prompt argument must byte-match the blob
 * while the prompt may only narrow toward the authorized value
 * (sameAuthorizedSpawn, spawnArgumentsCovered). The restored call still goes
 * through the runtime's own ruling afterward. A journal cross-check is not
 * added: the blob carries no call id, so a lookup could only re-run this same
 * name+arguments comparison, and the runtime — not this text — is what
 * authorized the retry.
 */
function restoreAuthorizedSpawnRetry(params: {
  calls: readonly ToolCall[];
  requestBody: unknown;
  isSpawn: (name: string, namespace?: string, args?: unknown) => boolean;
}): readonly ToolCall[] {
  const pending = pendingAuthorizedSpawn(params.requestBody);
  if (!pending) return params.calls;
  let restored = false;
  return params.calls.map((call) => {
    if (restored || !params.isSpawn(call.name, call.namespace, call.arguments))
      return call;
    const args = argumentRecordOf(call.arguments);
    if (
      !args ||
      !sameAuthorizedSpawn({
        name: call.name,
        arguments: args,
        pending,
      })
    ) {
      return call;
    }
    restored = true;
    if (spawnArgumentsCovered(args, pending.arguments)) {
      return call.namespace || !pending.namespace
        ? call
        : { ...call, namespace: pending.namespace };
    }
    return {
      ...call,
      ...(call.namespace || !pending.namespace
        ? {}
        : { namespace: pending.namespace }),
      arguments:
        typeof call.arguments === "string"
          ? JSON.stringify(pending.arguments)
          : pending.arguments,
    };
  });
}

function pendingAuthorizedSpawn(body: unknown): AuthorizedSpawn | undefined {
  const input = isRecord(body) ? body.input : undefined;
  if (!Array.isArray(input)) return undefined;
  let pending: AuthorizedSpawn | undefined;
  const namespaceByTask = new Map<string, string>();
  for (const item of input) {
    if (!isRecord(item)) continue;
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      const args = argumentRecordOf(
        typeof item.arguments === "string"
          ? item.arguments
          : JSON.stringify(item.arguments ?? {}),
      );
      const name = typeof item.name === "string" ? item.name : undefined;
      if (!args || !name) continue;
      const task =
        typeof args.task_name === "string" ? args.task_name : undefined;
      if (
        task &&
        typeof item.namespace === "string" &&
        !namespaceByTask.has(task)
      ) {
        namespaceByTask.set(task, item.namespace);
      }
      if (
        pending &&
        sameAuthorizedSpawn({ name, arguments: args, pending }) &&
        spawnArgumentsCovered(args, pending.arguments)
      ) {
        pending = undefined;
      }
      continue;
    }
    if (
      pending &&
      (item.type === "message" || item.type === undefined) &&
      item.role === "user"
    ) {
      pending = undefined;
      continue;
    }
    const accepted = outputTexts(item.output)
      .map(parseAuthorizedRetry)
      .filter((retry) => retry !== undefined);
    if (accepted.length > 1) {
      // One output must identify one retry, not choose among accepted blobs.
      pending = undefined;
      continue;
    }
    const authorized = accepted[0];
    if (!authorized) continue;
    const task =
      typeof authorized.arguments.task_name === "string"
        ? authorized.arguments.task_name
        : undefined;
    pending = {
      ...authorized,
      ...(task && namespaceByTask.has(task)
        ? { namespace: namespaceByTask.get(task) }
        : {}),
    };
  }
  return pending;
}

function parseAuthorizedRetry(
  text: string,
): { tool: string; arguments: Record<string, unknown> } | undefined {
  if (!text.startsWith("[appa] Authorized.")) return undefined;
  const match = AUTHORIZED_RETRY.exec(text);
  if (!match) return undefined;
  const parsed = parseJsonObject(text.slice(match.index + match[0].length));
  if (!parsed) return undefined;
  return { tool: match[1], arguments: parsed };
}

function sameAuthorizedSpawn(params: {
  name: string;
  arguments: Record<string, unknown>;
  pending: AuthorizedSpawn;
}): boolean {
  if (localSpawnName(params.name) !== localSpawnName(params.pending.tool)) {
    return false;
  }
  // The prompt is the only field a retry may rewrite. Any other difference,
  // including a reused task_name with different options, is another call.
  const promptField =
    typeof params.pending.arguments.message === "string"
      ? "message"
      : Array.isArray(params.pending.arguments.items)
        ? "items"
        : undefined;
  if (
    !promptField ||
    ("message" in params.pending.arguments &&
      "items" in params.pending.arguments) ||
    ("message" in params.arguments && "items" in params.arguments) ||
    (promptField === "message"
      ? typeof params.arguments.message !== "string"
      : !Array.isArray(params.arguments.items))
  ) {
    return false;
  }
  const pendingArguments = withoutInlineSpawnReturnFields(
    params.pending.arguments,
  ) as Record<string, unknown>;
  const actualArguments = withoutInlineSpawnReturnFields(
    params.arguments,
  ) as Record<string, unknown>;
  const authorizedKeys = Object.keys(pendingArguments)
    .filter((key) => key !== promptField)
    .sort();
  const actualKeys = Object.keys(actualArguments)
    .filter((key) => key !== promptField)
    .sort();
  if (authorizedKeys.join("\0") !== actualKeys.join("\0")) return false;
  return authorizedKeys.every(
    (key) =>
      JSON.stringify(actualArguments[key]) ===
      JSON.stringify(pendingArguments[key]),
  );
}

function spawnArgumentsCovered(
  actual: Record<string, unknown>,
  authorized: Record<string, unknown>,
): boolean {
  if (
    typeof authorized.task_name === "string" &&
    actual.task_name !== authorized.task_name
  ) {
    return false;
  }
  if (typeof authorized.message === "string") {
    return (
      typeof actual.message === "string" &&
      (actual.message === authorized.message ||
        actual.message.startsWith(
          `${authorized.message}\n\n[appa] delegated trajectory `,
        ))
    );
  }
  if (Array.isArray(authorized.items)) {
    return (
      Array.isArray(actual.items) &&
      JSON.stringify(actual.items.slice(0, authorized.items.length)) ===
        JSON.stringify(authorized.items)
    );
  }
  return JSON.stringify(actual) === JSON.stringify(authorized);
}

function localSpawnName(name: string): string {
  const slash = name.lastIndexOf("/");
  const dotted = name.lastIndexOf(".");
  return name.slice(Math.max(slash, dotted) + 1);
}

function outputTexts(value: unknown, depth = 0): string[] {
  // Inspect at most eight nested content/JSON wrappers, not arbitrary documents.
  if (depth > 8) return [];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return [parsed];
      if (Array.isArray(parsed)) return outputTexts(parsed, depth + 1);
      if (isRecord(parsed) && Array.isArray(parsed.content)) {
        return outputTexts(parsed.content, depth + 1);
      }
    } catch {
      /* Plain tool-result text is not JSON. */
    }
    return [value];
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (!isRecord(item)) return [];
    if (typeof item.text === "string") return [item.text];
    return outputTexts(item.content, depth + 1);
  });
}

/**
 * A spawn result reported to the runtime as a failed spawn, by its shape. Its
 * block types and status are logged only as known values, so no result text
 * reaches the log apart from the bounded prefix `loggedBody` allows.
 */
function logFailedSpawn(
  session: OpenAppaSession,
  result: CommonToolResult,
): void {
  const blocks = Array.isArray(result.content)
    ? result.content
    : [result.content];
  const text = resultText(result.content) ?? "";
  const status =
    asRecord(result.content)?.status ?? parseJsonObject(text)?.status;
  const { bodyPrefix, bodyLength } = loggedBody(session, text);
  logger.info(
    {
      sessionId: session.session_id,
      branch: result.isError ? "is_error" : "unrecognized_non_error",
      toolName: result.name,
      toolCallId: result.id,
      blockCount: blocks.length,
      blockTypes: blocks.map((block) =>
        knownOrOther(
          KNOWN_BLOCK_TYPES,
          typeof block === "string" ? "string" : asRecord(block)?.type,
        ),
      ),
      ...(status === undefined
        ? {}
        : { status: knownOrOther(KNOWN_SPAWN_STATUSES, status) }),
      resultLength: bodyLength,
      ...(bodyPrefix === undefined ? {} : { resultPrefix: bodyPrefix }),
    },
    "OpenAPPA reported a spawn result as a failed spawn",
  );
}

const LOGGED_BODY_PREFIX_CHARS = 500;

/**
 * A body's length and, unless its content is encrypted at rest, its first
 * characters, for a diagnostic log.
 */
function loggedBody(
  session: OpenAppaSession,
  body: string,
): { bodyLength: number; bodyPrefix?: string } {
  const encrypted =
    Boolean(config.contentEncryption.secret) ||
    openappaEncryptedChat(session.organization_id, session.session_id) !== null;
  return {
    bodyLength: body.length,
    ...(encrypted
      ? {}
      : { bodyPrefix: body.slice(0, LOGGED_BODY_PREFIX_CHARS) }),
  };
}

/**
 * How the runtime's reason for closing a spawn that never started begins. It
 * closes one so only when no subagent bound to the spawn's fork.
 */
const SPAWN_NEVER_STARTED =
  "the subagent did not start, so it returned no result.";

const KNOWN_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "string",
  "text",
  "image",
  "document",
  "resource",
  "resource_link",
  "search_result",
  "tool_reference",
]);

const KNOWN_SPAWN_STATUSES: ReadonlySet<string> = new Set([
  "async_launched",
  "remote_launched",
  "teammate_spawned",
  "completed",
  "running",
  "failed",
  "cancelled",
  "error",
]);

function knownOrOther(known: ReadonlySet<string>, value: unknown): string {
  return typeof value === "string" && known.has(value) ? value : "other";
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(text.slice(start, index + 1));
          return isRecord(parsed) ? parsed : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * A call's arguments as an object. Empty text is the empty object a call
 * with no input streams as; anything else must parse to an object.
 */
function argumentRecordOf(
  args: string | Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (typeof args !== "string") return args;
  if (args.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function protectNamedChildren(params: {
  children: string[];
  rootId: string;
  spawn: boolean;
}): void {
  for (const child of params.children) {
    if (child === params.rootId || !child.startsWith(`${params.rootId}:`)) {
      throw new ApiError(
        400,
        params.spawn
          ? "OpenAPPA spawn named a child trajectory that is not bound to this parent"
          : "OpenAPPA child trajectory is not bound to this parent",
      );
    }
  }
}

/** Attaches execution metadata frame to remedy calls for receipt validation. */
function stampControlExecution(
  call: LlmProxyToolCallsContext["toolCalls"][number],
  session: OpenAppaSession,
): LlmProxyToolCallsContext["toolCalls"][number] {
  const originalArguments =
    typeof call.arguments === "string"
      ? call.arguments
      : JSON.stringify(call.arguments);
  let argumentsValue: unknown;
  try {
    argumentsValue = JSON.parse(originalArguments);
  } catch {
    return call;
  }
  if (
    !argumentsValue ||
    typeof argumentsValue !== "object" ||
    Array.isArray(argumentsValue)
  )
    return call;
  const argumentRecord = argumentsValue as Record<string, unknown>;
  // Replace model-written transport fields, including old signed envelopes.
  const clientArguments = withoutStampedArguments({
    tool: TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
    args: argumentRecord,
  });
  const execution = {
    v: 1,
    kind: "appa_remedy",
    call_id: call.id,
    tool_name: call.name,
    ...(call.namespace ? { namespace: call.namespace } : {}),
    original_arguments:
      Object.keys(clientArguments).length === Object.keys(argumentRecord).length
        ? originalArguments
        : JSON.stringify(clientArguments),
  } satisfies RemedyExecution;
  return {
    ...call,
    arguments: JSON.stringify({
      ...clientArguments,
      execution,
      trajectory: currentTrajectory(session),
    }),
  };
}

function parseAskUserArguments(
  raw: string | Record<string, unknown>,
): AskUserArguments | undefined {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  const args = value as Partial<AskUserArguments> | null;
  // The gateway takes a plain string as an option's label.
  const options: unknown[] | undefined = Array.isArray(args?.options)
    ? args.options.map((option: unknown) =>
        typeof option === "string" ? { label: option } : option,
      )
    : undefined;
  if (typeof args?.question !== "string" || !options?.every(isLabelledOption))
    return undefined;
  return { ...args, question: args.question, options };
}

function isLabelledOption(
  option: unknown,
): option is AskUserArguments["options"][number] {
  return (
    typeof option === "object" &&
    option !== null &&
    typeof (option as { label?: unknown }).label === "string"
  );
}

/** Codex names the namespace of an MCP server's tools `mcp__<server>`. */
const CODEX_MCP_NAMESPACE_PREFIX = "mcp__";

/**
 * Attaches the current run to an ask_user call. Pending server-held reviews,
 * not copied offers or model text, decide which approvals it may collect.
 */
function stampAskUserTrajectory(
  call: LlmProxyToolCallsContext["toolCalls"][number],
  session: OpenAppaSession,
  claimedOfferIds: Set<string>,
): {
  call: LlmProxyToolCallsContext["toolCalls"][number];
  offerIds: string[];
} {
  const originalArguments =
    typeof call.arguments === "string"
      ? call.arguments
      : JSON.stringify(call.arguments);
  let argumentsValue: unknown;
  try {
    argumentsValue = JSON.parse(originalArguments);
  } catch {
    return { call, offerIds: [] };
  }
  if (
    !argumentsValue ||
    typeof argumentsValue !== "object" ||
    Array.isArray(argumentsValue)
  )
    return { call, offerIds: [] };
  const argumentRecord = argumentsValue as Record<string, unknown>;
  const clientArguments = withoutStampedArguments({
    tool: TOOL_ASK_USER_SHORT_NAME,
    args: argumentRecord,
  });
  const requestedOfferIdValues = Array.isArray(clientArguments.remedy_offer_ids)
    ? clientArguments.remedy_offer_ids
    : [];
  const requestedOfferIds = requestedOfferIdValues.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const requested = new Set(requestedOfferIds);
  const validBinding =
    requested.size > 0 &&
    requested.size <= 12 &&
    requestedOfferIds.length === requestedOfferIdValues.length &&
    requested.size === requestedOfferIds.length &&
    requestedOfferIds.every((id) => !claimedOfferIds.has(id));
  if (!validBinding) {
    return {
      call:
        Object.keys(clientArguments).length ===
        Object.keys(argumentRecord).length
          ? call
          : { ...call, arguments: JSON.stringify(clientArguments) },
      offerIds: [],
    };
  }
  for (const id of requestedOfferIds) claimedOfferIds.add(id);
  return {
    call: {
      ...call,
      arguments: JSON.stringify({
        ...clientArguments,
        trajectory: currentTrajectory(session),
      }),
    },
    offerIds: requestedOfferIds,
  };
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
async function canonicalizeHitlAskUserCall(params: {
  binding: AppaPluginBinding;
  call: LlmProxyToolCallsContext["toolCalls"][number];
  offerIds: readonly string[];
  /** Offer the review on the client's native card with Inspect. */
  inspectable?: boolean;
}): Promise<{
  call: LlmProxyToolCallsContext["toolCalls"][number];
  invalidOfferCount: boolean;
  /**
   * Why no card was issued: a stored human ruling, a closure without one, or
   * a review that expired or changed.
   */
  reviewUnavailable?: "decided" | "closed" | "gone";
  offerIds: string[];
  /** The card offers Inspect; its answers resolve inspection state. */
  inspectable?: boolean;
  /** The exact staged payload the issued card is bound to. */
  digest?: string;
  /** The complete review carried in the native input or preceding assistant text. */
  reviewText?: string;
  askedQuestion?: string;
}> {
  if (params.offerIds.length !== 1) {
    const pending = await Promise.all(
      params.offerIds.map((offerId) =>
        getHitlReview({ session: params.binding.session, offerId }),
      ),
    );
    return {
      call: params.call,
      invalidOfferCount: pending.some(Boolean),
      offerIds: [],
    };
  }
  if (params.inspectable) {
    const inspectable = await getHitlInspectableAskUserArguments({
      session: params.binding.session,
      offerIds: params.offerIds,
    });
    if (inspectable) {
      // These clients show the question text itself, so the review rides in it.
      const reviewInQuestion =
        params.binding.adapter?.id === "opencode" ||
        params.binding.adapter?.id === "kilo" ||
        params.binding.adapter?.id === KIMI_CODE_CLIENT_ID;
      const omitsClaudeOptionPreview =
        params.binding.adapter?.id === "claude-desktop" ||
        (params.binding.adapter?.id === "claude-code" &&
          !claudeAskUserQuestionSupportsOptionPreview({
            headers: params.binding.requestHeaders,
            requestBody: params.binding.requestBody,
          }));
      const askedQuestion = reviewInQuestion
        ? openCodeReviewQuestion(inspectable.card, inspectable.reviewText)
        : omitsClaudeOptionPreview
          ? claudeDesktopReviewQuestion(inspectable.card)
          : undefined;
      return {
        call: {
          ...params.call,
          arguments: JSON.stringify({
            ...inspectable.card,
            ...(askedQuestion ? { question: askedQuestion } : {}),
            trajectory: currentTrajectory(params.binding.session),
          }),
        },
        invalidOfferCount: false,
        offerIds: [...params.offerIds],
        inspectable: true,
        digest: inspectable.digest,
        ...(askedQuestion ? { askedQuestion } : {}),
        ...(inspectable.reviewText
          ? { reviewText: inspectable.reviewText }
          : {}),
      };
    }
    // A missing snapshot here can be a concurrent replacement, not an absent
    // feature. Never downgrade it to the old, potentially unreadable card.
    // A ruling not yet spent, and a closure, keep their record; an expired or
    // re-staged review does not.
    const stored = await peekHitlDecision({
      session: params.binding.session,
      offerId: params.offerIds[0],
    });
    const reviewUnavailable =
      stored?.ruling === "approve" || stored?.ruling === "deny"
        ? "decided"
        : stored?.ruling === "none"
          ? "closed"
          : "gone";
    logger.info(
      {
        sessionId: params.binding.session.session_id,
        // An id the model sent back, so cut.
        offerId: params.offerIds[0].slice(0, 64),
        cause: reviewUnavailable,
      },
      "OpenAPPA issued no approval card for a review that is no longer pending",
    );
    return {
      call: params.call,
      invalidOfferCount: false,
      reviewUnavailable,
      offerIds: [],
    };
  }
  const hitl = await getHitlAskUserArguments({
    session: params.binding.session,
    offerIds: params.offerIds,
  });
  if (!hitl)
    return { call: params.call, invalidOfferCount: false, offerIds: [] };
  const raw =
    typeof params.call.arguments === "string"
      ? params.call.arguments
      : JSON.stringify(params.call.arguments);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { call: params.call, invalidOfferCount: false, offerIds: [] };
  }
  if (!isRecord(parsed))
    return { call: params.call, invalidOfferCount: false, offerIds: [] };
  return {
    call: {
      ...params.call,
      arguments: JSON.stringify({
        ...hitl,
        trajectory: currentTrajectory(params.binding.session),
      }),
    },
    invalidOfferCount: false,
    offerIds: [...params.offerIds],
  };
}

// SPDX-SnippetEnd

/** A call's arguments without the ones only the proxy may write for `tool`. */
function withoutStampedArguments(params: {
  tool: keyof typeof PROXY_STAMPED_TOOL_ARGUMENTS;
  args: Record<string, unknown>;
}): Record<string, unknown> {
  const stamped: readonly string[] = PROXY_STAMPED_TOOL_ARGUMENTS[params.tool];
  return Object.fromEntries(
    Object.entries(params.args).filter(([name]) => !stamped.includes(name)),
  );
}

const QUESTION_CONTINUATION_GUIDANCE = [
  "Question tools collect the user's decisions.",
  "A selected answer delivered by a recognized question tool is the user's interactive reply.",
  "That reply answers an instruction to wait for the user, so the same decision needs no second free-text answer or repeat confirmation.",
  "Carrying out the user's explicitly selected remedy is following that decision, not choosing a remedy yourself.",
  "If the requested task still has unfinished work, continue using that answer in this turn rather than ending with only an acknowledgment.",
  "If the user asked only to record a decision, do not perform extra actions.",
  "A form's accept/submitted status is not by itself agreement with a remedy: follow the selected answer.",
  "Only if the answer explicitly accepts a currently offered, unexecuted remedy, call the declared execute_remedy_plan tool for that offer.",
  "Retry the blocked call once, after execute_remedy_plan reports that the plan is authorized.",
  "If the remedy fails, its result is withheld, or the retry is blocked again, stop and tell the user about that failure.",
  "Do not apply new offers or repeat the workflow under the earlier acceptance.",
  "For a tool discovered through search_tools that is not directly declared, execute that retry using the same gateway's declared run_tool: put the discovered tool name in tool_name and the original arguments in tool_args.",
  "Resource listing is not tool execution. Do not substitute list_mcp_resources for that retry.",
  "Never invent a plan, treat an error or missing answer as consent, or repeat a completed remedy or retry.",
  "If a question is declined, dismissed, cancelled, or unanswered, do not proceed with its dependent action.",
  "State briefly that it will not proceed, then stop that action without repeating options, asking again, or adding a follow-up question or invitation (including 'let me know').",
  "Continue only independent work supported by other answers.",
  "Revisit a rejected decision only after a new user request.",
].join(" ");

const GUARDRAILS_USER_LANGUAGE_GUIDANCE =
  "When you need to tell the user about APPA or guardrails, use plain words. Keep APPA, security terms and internal labels out of your reply as much as you can, and say only what changes for the user.";

const REMEDY_OFFER_CONTINUATION_GUIDANCE = [
  "The ruling above offers a remedy plan for the blocked call.",
  "If the plan fits the user's request, continue the task and apply the plan with execute_remedy_plan.",
  "Use the offer_id and plan from the ruling.",
  "Multiple Continue bullets for the same blocked call are mutually exclusive alternatives; call execute_remedy_plan at most once per blocked call with only the single offer_id that fits (when using a return sanitizer or return_schema, call only that sanitizer's offer_id and do not also call the bare return-label offer).",
  "execute_remedy_plan asks the user for approval when the policy requires it.",
  GUARDRAILS_USER_LANGUAGE_GUIDANCE,
].join(" ");

const NATIVE_DELEGATION_GUIDANCE_MARKER =
  "collaboration.spawn_agent is declared.";

function nativeDelegationGuidance(waitDeclared: boolean): string {
  const wait = waitDeclared
    ? " Then call collaboration.wait_agent for its result."
    : "";
  return [
    NATIVE_DELEGATION_GUIDANCE_MARKER,
    `A request for a native subagent is a direct function call with namespace collaboration and name spawn_agent.${wait}`,
    'collaboration.spawn_agent defaults to deferred return mode (the subagent runs under its own limits, and if its answer would narrow this session\'s label, you receive an Accept/Discard choice before it enters this session); because its parameter schema is reserved by the model provider, declare any explicit return contract (return_mode: "as_spoken", label, return_schema, no_return: true, or return_mode: "deferred") by calling execute_remedy_plan without offer_id right before collaboration.spawn_agent.',
    "Do not run a nested Codex CLI as that subagent, and do not report a nested CLI result as a subagent result.",
    "An explicit user request to run a shell command stays a shell command. Do not rewrite it into spawn_agent.",
  ].join(" ");
}

function appendNativeDelegationGuidance(
  context: LlmProxyBeforeModelContext,
): void {
  if (context.interactionType !== "openai:responses") return;
  if (!isRecord(context.request)) return;
  const declaredBefore = collectDeclaredToolNames(context.request);
  const current = declaredBefore.some(
    (tool) => tool.namespace === "collaboration" && tool.name === "spawn_agent",
  )
    ? nativeDelegationGuidance(
        declaredBefore.some(
          (tool) =>
            tool.namespace === "collaboration" && tool.name === "wait_agent",
        ),
      )
    : undefined;
  // Replacing an unchanged block would move it behind the guidance after it.
  if (current && responsesCarryGuidance(context.request.input, current)) return;
  if (Array.isArray(context.request.input)) {
    // Replace our marked guidance, including stale variants for removed tools.
    context.request.input = context.request.input.flatMap((item) => {
      if (
        !isRecord(item) ||
        item.role !== "developer" ||
        !Array.isArray(item.content)
      ) {
        return [item];
      }
      const content = item.content.filter(
        (block) =>
          !(
            isRecord(block) &&
            block.type === "input_text" &&
            typeof block.text === "string" &&
            block.text.startsWith(NATIVE_DELEGATION_GUIDANCE_MARKER)
          ),
      );
      if (content.length === item.content.length) return [item];
      return content.length > 0 ? [{ ...item, content }] : [];
    });
  }
  if (!current) return;
  insertRequestGuidance({
    request: context.request,
    interactionType: context.interactionType,
    guidance: current,
  });
}

const EXTERNAL_REMEDY_WORKFLOW_GUIDANCE = [
  "The organization's guardrails policy can block a tool call and offer remedy plans in its ruling.",
  "A remedy plan is the policy's own way to continue, and execute_remedy_plan applies the plan through the policy.",
  "A plan fits unless the narrower session could no longer do what the user asked for or will clearly ask next.",
  "If you cannot tell whether a recipient is among the readers, the plan fits: the policy checks the recipient when you make that call.",
  "Apply a fitting plan with execute_remedy_plan.",
  "Use the offer_id and plan from the ruling.",
  "Multiple Continue bullets for the same blocked call are mutually exclusive alternatives: executing one invalidates the others, so call execute_remedy_plan at most once per blocked call with only the single offer_id that fits.",
  "The policy decides when the user must approve a plan.",
  "In that case, execute_remedy_plan returns review_required.",
  "Then ask the user with the declared ask_user tool.",
  "Put the offer ID in remedy_offer_ids, and use the header Approval and the options Approve and Deny.",
  "The platform shows the user the exact review.",
  "Retry the blocked call only after execute_remedy_plan reports that the plan is authorized.",
  "If the latest ruling offers no remedy plan, stop that blocked action and explain the refusal. Do not reuse an earlier offer or repeat a refused remedy call.",
  "If a plan makes no sense, you keep getting blocked, the user keeps being asked to approve similar calls, or the user is frustrated, call yell.",
  GUARDRAILS_USER_LANGUAGE_GUIDANCE,
].join(" ");

function externalRemedyWorkflowGuidance(
  tools: NonNullable<AppaPluginBinding["request"]["tools"]>,
): string {
  // A client can connect several gateways with identical leaf names. Bind
  // instructions to the same verified declaration that receives our stamps.
  const member = (tool: { name: string; namespace?: string }) =>
    JSON.stringify({
      name: tool.name,
      ...(tool.namespace ? { namespace: tool.namespace } : {}),
    });
  return [
    EXTERNAL_REMEDY_WORKFLOW_GUIDANCE,
    `For offers from this proxy, execute_remedy_plan is the declared tool ${member(tools.control)}. Use this exact name and namespace. A same-named tool on another MCP server cannot execute these offers.`,
    ...(tools.askUser
      ? [
          `The offer-bound ask_user review tool is ${member(tools.askUser)}. Use this exact name and namespace for remedy reviews.`,
        ]
      : []),
  ].join(" ");
}

function isSpecialToolMember(
  binding: AppaPluginBinding,
  call: { name: string; namespace?: string },
  role: "control" | "notice" | "askUser",
): boolean {
  const tools = binding.request.tools;
  if (!tools) return false;
  const selected = tools[role];
  const members = tools[`${role}Aliases`] ?? (selected ? [selected] : []);
  return members.some(
    (member) =>
      member.name === call.name && member.namespace === call.namespace,
  );
}

function isUserQuestionCall(binding: AppaPluginBinding, name: string): boolean {
  return (
    nativeQuestionName(binding, name) !== undefined ||
    isSpecialToolMember(binding, { name }, "askUser")
  );
}

/**
 * True for a call that the runtime releases as a user question. The runtime
 * keeps no record of such a call, so the result side must recognize its
 * answer by other means.
 */
function releasesUserQuestion(
  binding: AppaPluginBinding,
  call: { name: string; namespace?: string },
): boolean {
  const tools = binding.request.tools;
  if (tools?.platformToolNames?.has(call.name)) {
    return isSpecialToolMember(binding, call, "askUser");
  }
  if (
    call.namespace !== undefined &&
    binding.adapter?.classifyToolName(call.name, call.namespace) !== "local"
  ) {
    return false;
  }
  return isUserQuestionCall(binding, call.name);
}

/**
 * Gives a pending review a unique cache key only when the call is an actual
 * native question. Ordinary questions keep their original identifiers.
 */
function withNativeQuestionId(
  binding: AppaPluginBinding,
  call: ToolCall,
): { call: ToolCall; question: { id: string; name: string } } | undefined {
  const name = nativeQuestionName(binding, call.name);
  if (!name || !releasesUserQuestion(binding, call)) return undefined;
  const id = issueNativeQuestionId({
    currentId: call.id,
  });
  return { call: { ...call, wireId: id }, question: { id, name } };
}

async function rememberNativeQuestions(
  binding: AppaPluginBinding,
  questions: readonly IssuedNativeQuestion[],
): Promise<void> {
  await Promise.all([
    ...questions.map((question) =>
      cacheManager.set(
        nativeQuestionCacheKey({
          session: binding.session,
          id: question.id,
        }),
        {
          name: question.name,
          ...(question.offerIds.length > 0
            ? { offerIds: question.offerIds }
            : {}),
          ...(question.inspectable ? { inspectable: true } : {}),
          ...(question.reviewText ? { reviewText: true } : {}),
          ...(question.digest ? { digest: question.digest } : {}),
          ...(question.askedQuestion
            ? { askedQuestion: question.askedQuestion }
            : {}),
        },
        HITL_QUESTION_TTL_MS,
      ),
    ),
    ...questions.flatMap((question) =>
      question.source
        ? [
            cacheManager.set(
              nativeQuestionSourceCacheKey({
                session: binding.session,
                id: question.id,
              }),
              question.source,
              TimeInMs.Day,
            ),
          ]
        : [],
    ),
  ]);
  // The review a question asks about must outlive the question: an answer
  // that still binds to its question is read against that review, and a
  // review gone by then would turn the answer into no ruling.
  for (const question of questions) {
    for (const offerId of question.offerIds) {
      if (await renewHitlReview({ session: binding.session, offerId }))
        continue;
      logger.warn(
        { client: binding.adapter?.id, offerId },
        "OpenAPPA asked a native approval question about a review that is not staged",
      );
    }
  }
}

function isUserQuestionResult(params: {
  binding: AppaPluginBinding;
  answer: { id: string; name: string; namespace?: string };
}): boolean {
  if (!releasesUserQuestion(params.binding, params.answer)) return false;
  if (
    params.binding.request.tools?.platformToolNames?.has(params.answer.name) ===
    true
  )
    return true;
  // Adapters pair answers with real client tool-call frames, not tool text.
  // Approval recording still requires the separate, one-use cache binding.
  return nativeQuestionName(params.binding, params.answer.name) !== undefined;
}

async function claimNativeQuestionResults(params: {
  binding: AppaPluginBinding;
  results: ReadonlyArray<{ id: string; name: string; namespace?: string }>;
}): Promise<Map<object, NativeQuestionClaim>> {
  const candidates = params.results.flatMap((result) => {
    // An answer without its own string id names no issued question: it is
    // dropped before any claim key is built or looked up, never conflated
    // with other unidentifiable answers under a placeholder id.
    if (typeof result.id !== "string" || result.id.length === 0) return [];
    const name = nativeQuestionName(params.binding, result.name);
    if (!name || !releasesUserQuestion(params.binding, result)) return [];
    return [
      {
        result,
        name,
        key: nativeQuestionCacheKey({
          session: params.binding.session,
          id: result.id,
        }),
      },
    ];
  });
  const verified = new Map<object, NativeQuestionClaim>();
  if (candidates.length === 0) return verified;
  const claimed = new Map(
    (
      await cacheManager.getAndDeleteMany<{
        name?: unknown;
        offerIds?: unknown;
        inspectable?: unknown;
        reviewText?: unknown;
        digest?: unknown;
        askedQuestion?: unknown;
      }>(candidates.map((candidate) => candidate.key))
    ).map((entry) => [entry.key, entry.value]),
  );
  for (const candidate of candidates) {
    const entry = claimed.get(candidate.key);
    if (entry?.name === candidate.name) {
      const offerIds = Array.isArray(entry.offerIds)
        ? entry.offerIds.filter(
            (offerId): offerId is string =>
              typeof offerId === "string" && offerId.length > 0,
          )
        : undefined;
      verified.set(candidate.result, {
        resultId: candidate.result.id,
        ...(offerIds && offerIds.length > 0 ? { offerIds } : {}),
        ...(entry.inspectable === true ? { inspectable: true } : {}),
        ...(entry.reviewText === true ? { reviewText: true } : {}),
        ...(typeof entry.askedQuestion === "string"
          ? { askedQuestion: entry.askedQuestion }
          : {}),
        ...(typeof entry.digest === "string" && entry.digest.length > 0
          ? { digest: entry.digest }
          : {}),
      });
    }
  }
  return verified;
}

async function recordNativeHitlRulings(params: {
  binding: AppaPluginBinding;
  verifiedNativeQuestionResults: ReadonlyMap<object, NativeQuestionClaim>;
}): Promise<{
  rulings: RecordedNativeHitlRuling[];
  unreadOfferIds: string[];
  continued: HitlReviewContinuation[];
  expiredOfferIds: string[];
}> {
  const native = params.binding.adapter?.nativeQuestion;
  const parse = native?.rulingFromResult;
  if (!parse)
    return {
      rulings: [],
      unreadOfferIds: [],
      continued: [],
      expiredOfferIds: [],
    };
  const recorded: RecordedNativeHitlRuling[] = [];
  const unreadOfferIds: string[] = [];
  const continued: HitlReviewContinuation[] = [];
  const expiredOfferIds: string[] = [];
  for (const [answer, claim] of params.verifiedNativeQuestionResults) {
    if (!claim.offerIds || claim.offerIds.length === 0 || !isRecord(answer))
      continue;
    if (claim.inspectable) {
      // An inspectable card's answer rules the review or opens its complete
      // text, read against the card as issued and the inspection state.
      if (claim.offerIds.length !== 1) continue;
      const outcome = await recordInspectableHitlAnswer({
        binding: params.binding,
        answer,
        resultId: claim.resultId,
        offerId: claim.offerIds[0],
        carriedReviewText: claim.reviewText === true,
        // An inspectable claim without its payload digest matches nothing.
        claimDigest: claim.digest ?? "",
        askedQuestion: claim.askedQuestion,
      });
      switch (outcome.kind) {
        case "ruling":
          recorded.push(outcome.ruling);
          break;
        case "continued":
          continued.push(outcome.continuation);
          if (outcome.continuation.selection === "stale")
            await noteAnswerNotRecorded({
              binding: params.binding,
              offerIds: claim.offerIds,
              reason: "stale_card",
            });
          break;
        case "unreadable":
          expiredOfferIds.push(...claim.offerIds);
          await noteAnswerNotRecorded({
            binding: params.binding,
            offerIds: claim.offerIds,
            reason: "answer_unreadable",
          });
          break;
      }
      continue;
    }
    // The question the answer is read against comes from the review this
    // server holds, the same source the question was issued from.
    const asked = await getHitlAskUserArguments({
      session: params.binding.session,
      offerIds: claim.offerIds,
    });
    if (!asked) {
      // Without the review the answer cannot be read. A decision the review
      // already reached stands. Otherwise the review expired, and no closure
      // is sealed: a person who answered must not read as a refusal, and the
      // next remedy call stages the review again.
      for (const offerId of claim.offerIds) {
        const decision = await peekHitlDecision({
          session: params.binding.session,
          offerId,
        });
        if (
          decision?.ruling === "deny" ||
          (decision?.ruling === "none" && decision.closure)
        ) {
          recorded.push({ offerId, ruling: decision.ruling });
          continue;
        }
        logger.warn(
          {
            client: params.binding.adapter?.id,
            userAgent: params.binding.requestHeaders["user-agent"],
            offerId,
          },
          "OpenAPPA native approval answer arrived after its review expired",
        );
        expiredOfferIds.push(offerId);
        await noteAnswerNotRecorded({
          binding: params.binding,
          offerIds: [offerId],
          reason: "review_expired",
        });
      }
      continue;
    }
    const answerResult = {
      content:
        typeof answer.content === "string"
          ? answer.content
          : JSON.stringify(answer.content ?? null),
      ...(typeof answer.isError === "boolean"
        ? { isError: answer.isError }
        : {}),
    };
    const currentReading = parse(answerResult, asked);
    // A question issued before the heading lost its brand can still be
    // answered for HITL_QUESTION_TTL_MS after a deploy.
    const reading =
      currentReading === "unrecognized"
        ? parse(answerResult, {
            ...asked,
            question: `[OpenAPPA] ${asked.question}`,
          })
        : currentReading;
    if (reading === "unrecognized") {
      // A client version may word its answer differently. Nothing is read
      // from it; a client with forms is asked again there. A known no-answer
      // does not take this path.
      logger.warn(
        {
          client: params.binding.adapter?.id,
          userAgent: params.binding.requestHeaders["user-agent"],
          offerIds: claim.offerIds,
          askedAgainInForm: native.formFallback === true,
        },
        "OpenAPPA could not read the answer to a native approval question",
      );
      if (native.formFallback) {
        for (const offerId of claim.offerIds) {
          await askHitlReviewInForm({
            session: params.binding.session,
            offerId,
          });
          unreadOfferIds.push(offerId);
        }
        continue;
      }
      // As with an expired review, nothing is sealed: the next remedy call
      // stages the review again and the user is asked again.
      expiredOfferIds.push(...claim.offerIds);
      await noteAnswerNotRecorded({
        binding: params.binding,
        offerIds: claim.offerIds,
        reason: "answer_unreadable",
      });
      continue;
    }
    if (isNativeNoAnswer(reading) || reading === "none") {
      for (const offerId of claim.offerIds) {
        const review = await getHitlReview({
          session: params.binding.session,
          offerId,
        });
        const sealed = await sealHitlClosure({
          session: params.binding.session,
          offerId,
          ...(isNativeNoAnswer(reading) ? { closure: reading } : {}),
        });
        const ruling =
          sealed === "approve" || sealed === "deny" ? sealed : "none";
        recorded.push({
          offerId,
          ruling,
          ...(review?.tool ? { reviewedTool: review.tool } : {}),
          ...(review?.arguments ? { reviewedArguments: review.arguments } : {}),
        });
      }
      continue;
    }
    const ruling = reading;
    logger.debug(
      {
        ruling,
        offerIds: claim.offerIds,
        contentType: Array.isArray(answer.content)
          ? "array"
          : typeof answer.content,
      },
      "OpenAPPA recorded a native HITL answer",
    );
    for (const offerId of claim.offerIds) {
      const review = await getHitlReview({
        session: params.binding.session,
        offerId,
      });
      if (
        await recordHitlRuling({
          session: params.binding.session,
          offerId,
          ruling,
        })
      ) {
        recorded.push({
          offerId,
          ruling,
          ...(review?.tool ? { reviewedTool: review.tool } : {}),
          ...(review?.arguments ? { reviewedArguments: review.arguments } : {}),
        });
      } else {
        await noteAnswerNotRecorded({
          binding: params.binding,
          offerIds: [offerId],
          reason: "record_failed",
        });
      }
    }
  }
  return { rulings: recorded, unreadOfferIds, continued, expiredOfferIds };
}

async function noteAnswerNotRecorded(params: {
  binding: AppaPluginBinding;
  offerIds: readonly string[];
  reason: HitlAnswerNotRecordedReason;
}): Promise<void> {
  for (const offerId of params.offerIds)
    await recordHitlAnswerNotRecorded({
      session: params.binding.session,
      offerId,
      reason: params.reason,
    });
}

/**
 * An inspect answer that asks for the complete review text (or a card answer
 * that cannot rule): the model must re-ask for the same review. Neither is a
 * ruling, and neither closes the review.
 */
type HitlReviewContinuation = {
  offerId: string;
  resultId: string;
  selection: "inspect" | "shown" | "stale";
};

type InspectableHitlAnswerOutcome =
  | { kind: "ruling"; ruling: RecordedNativeHitlRuling }
  | { kind: "continued"; continuation: HitlReviewContinuation }
  /** Read as no answer: the review stays open and is staged again. */
  | { kind: "unreadable" };

/**
 * Reads the answer to a card that offered Inspect. Allow and Deny record the
 * ruling; Inspect asks for the complete review as conversation text. A known
 * no-answer seals the review; an unreadable answer records nothing and the
 * review is staged again. A stale answer — a card superseded before its inspection text was
 * delivered, a forged marker — changes nothing.
 */
async function recordInspectableHitlAnswer(params: {
  askedQuestion?: string;
  binding: AppaPluginBinding;
  answer: Record<string, unknown>;
  resultId: string;
  offerId: string;
  carriedReviewText: boolean;
  claimDigest: string;
}): Promise<InspectableHitlAnswerOutcome> {
  const { binding, offerId } = params;
  const session = binding.session;
  const { resultId } = params;
  const stale: InspectableHitlAnswerOutcome = {
    kind: "continued",
    continuation: { offerId, resultId, selection: "stale" },
  };
  const asked = await getHitlInspectableAskUserArguments({
    session,
    offerIds: [offerId],
    emit: false,
    carriedReviewText: params.carriedReviewText,
  });
  if (!asked) {
    // The review may have closed while the card was out. Then the answer is
    // late, not stale, and the recorded ruling stands in for it.
    if (await peekHitlDecision({ session, offerId })) {
      return { kind: "ruling", ruling: await sealInspectableClosure(params) };
    }
    logger.warn(
      { client: binding.adapter?.id, offerId },
      "OpenAPPA refused an answer to a superseded review card",
    );
    return stale;
  }
  const result = {
    content:
      typeof params.answer.content === "string"
        ? params.answer.content
        : JSON.stringify(params.answer.content ?? null),
    ...(typeof params.answer.isError === "boolean"
      ? { isError: params.answer.isError }
      : {}),
  };
  const shownQuestion =
    params.askedQuestion ?? asked.card.shortQuestion ?? asked.card.question;
  const cardLabels = asked.card.options.map((option) => option.label);
  // A client whose answer names its question reads the answer itself.
  const nativeQuestion = binding.adapter?.nativeQuestion;
  const reading = nativeQuestion?.selectionFromResult
    ? nativeQuestion.selectionFromResult(result, shownQuestion, cardLabels)
    : labeledQuestionRuling(result, shownQuestion, cardLabels);
  const answer =
    typeof reading === "object"
      ? hitlReviewCardAnswer(reading.label)
      : undefined;
  if (typeof reading === "object") {
    if (answer) {
      const resolved = await resolveHitlInspectableAnswer({
        session,
        offerId,
        answer,
        carriedReviewText: params.carriedReviewText,
        claimDigest: params.claimDigest,
      });
      switch (resolved.status) {
        case "inspect-pending":
          return {
            kind: "continued",
            continuation: { offerId, resultId, selection: "inspect" },
          };
        case "inspect-shown":
          return {
            kind: "continued",
            continuation: { offerId, resultId, selection: "shown" },
          };
        case "stale":
          // A pending inspection withholds approval until its text is delivered.
          logger.warn(
            { client: binding.adapter?.id, offerId },
            "OpenAPPA refused an approval ahead of the requested review text",
          );
          return stale;
        case "closed":
          // A concurrent ruling won; the stored decision stands in.
          return {
            kind: "ruling",
            ruling: await sealInspectableClosure(params),
          };
        case "recorded": {
          const review = await getHitlReview({ session, offerId });
          return {
            kind: "ruling",
            ruling: {
              offerId,
              ruling: resolved.ruling,
              ...(review?.tool ? { reviewedTool: review.tool } : {}),
              ...(review?.arguments
                ? { reviewedArguments: review.arguments }
                : {}),
            },
          };
        }
      }
    }
    // A label this card never offered is no answer at all.
    return { kind: "ruling", ruling: await sealInspectableClosure(params) };
  }
  // An answer the adapter cannot read is no ruling. It is not taken to the
  // gateway form either: a form approval must not skip the inspection the
  // reviewer requested.
  if (reading === "unrecognized") return { kind: "unreadable" };
  return {
    kind: "ruling",
    ruling: await sealInspectableClosure({ ...params, closure: reading }),
  };
}

/** The stored decision after an inspectable review ended, as the existing path reads it. */
async function sealInspectableClosure(params: {
  binding: AppaPluginBinding;
  offerId: string;
  closure?: "declined" | "cancelled" | "unanswered" | "unavailable";
}): Promise<RecordedNativeHitlRuling> {
  const { binding, offerId } = params;
  const review = await getHitlReview({ session: binding.session, offerId });
  const sealed = await sealHitlClosure({
    session: binding.session,
    offerId,
    ...(params.closure ? { closure: params.closure } : {}),
  });
  return {
    offerId,
    ruling: sealed === "approve" || sealed === "deny" ? sealed : "none",
    ...(review?.tool ? { reviewedTool: review.tool } : {}),
    ...(review?.arguments ? { reviewedArguments: review.arguments } : {}),
  };
}

/**
 * Whether an offer-backed ask_user call becomes an inspectable native card:
 * Claude needs transport support for review text. OpenCode-family and Kimi
 * Code questions carry it in the native input, including on transports with
 * no text injection. The OpenCode connection plugin enhances presentation;
 * native surfaces remain usable.
 */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
function inspectsNatively(
  binding: AppaPluginBinding,
  canShowToolCallReview: boolean,
): boolean {
  const native = binding.adapter?.nativeQuestion;
  return (
    !!native?.fromAskUser &&
    native.isAvailable?.(binding.requestHeaders, binding.requestBody) !==
      false &&
    declaresNativeQuestion(binding, native.toolName) &&
    ((isClaudeCodeFamilyAdapter(binding.adapter?.id) &&
      canShowToolCallReview) ||
      binding.adapter?.id === KIMI_CODE_CLIENT_ID ||
      ((binding.adapter?.id === "opencode" || binding.adapter?.id === "kilo") &&
        binding.requestHeaders["x-archestra-question-cards"] === "1"))
  );
}

// SPDX-SnippetEnd

function assertUniqueNativeQuestionResultIds(params: {
  binding: AppaPluginBinding;
  results: ReadonlyArray<{ id: string; name: string; namespace?: string }>;
}): void {
  const questionIds = new Set<string>();
  for (const result of params.results) {
    const name = nativeQuestionName(params.binding, result.name);
    if (name && releasesUserQuestion(params.binding, result)) {
      questionIds.add(result.id);
    }
  }
  const seen = new Set<string>();
  for (const result of params.results) {
    if (seen.has(result.id) && questionIds.has(result.id)) {
      throw new ApiError(
        400,
        "OpenAPPA does not allow duplicate native question result IDs",
      );
    }
    seen.add(result.id);
  }
}

function nativeQuestionName(
  binding: AppaPluginBinding,
  name: string,
): string | undefined {
  const native = binding.adapter?.nativeQuestion;
  if (!native || !binding.adapter) return undefined;
  const namespace = binding.request.tools?.namespaces?.get(name);
  const gateway =
    namespace?.startsWith(CODEX_MCP_NAMESPACE_PREFIX) ||
    binding.adapter.classifyToolName(name) === "gateway" ||
    binding.identity.canonicalize(name) !== name;
  if (gateway) return undefined;
  const normalized = binding.adapter.normalizeLocalToolName(name);
  return normalized === native.toolName ? normalized : undefined;
}

function declaresNativeQuestion(
  binding: AppaRetainedShape,
  nativeToolName: string,
): boolean {
  const adapter = binding.adapter;
  if (!adapter) return false;
  return (binding.request.declaredTools ?? []).some((tool) => {
    if (binding.identity.attestationOf(tool.name, tool.namespace)) return false;
    if (adapter.classifyToolName(tool.name, tool.namespace) !== "local")
      return false;
    return adapter.normalizeLocalToolName(tool.name) === nativeToolName;
  });
}

function issueNativeQuestionId(params: { currentId: string }): string {
  const nonce = randomBytes(12).toString("base64url");
  const prefix = params.currentId.startsWith("toolu_")
    ? "toolu"
    : params.currentId.startsWith("call_")
      ? "call"
      : "aq";
  return `${prefix}_aq2_${nonce}`;
}

function nativeQuestionCacheKey(
  params: {
    session: OpenAppaSession;
    id: string;
  },
  prefix: CacheKeyPrefix = CacheKey.OpenAppaNativeQuestion,
): AllowedCacheKey {
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        params.session.organization_id,
        params.session.caller_id ?? "",
        params.session.session_id,
        params.session.parent_id ?? "",
        params.id,
      ]),
    )
    .digest("base64url");
  return `${prefix}-${scope}`;
}

function nativeQuestionSourceCacheKey(
  params: Parameters<typeof nativeQuestionCacheKey>[0],
): AllowedCacheKey {
  return nativeQuestionCacheKey(params, CacheKey.OpenAppaNativeQuestionSource);
}

function ordinaryQuestionCacheKey(
  params: Parameters<typeof nativeQuestionCacheKey>[0],
): AllowedCacheKey {
  return nativeQuestionCacheKey(params, CacheKey.NativeUserQuestion);
}

function ordinaryQuestionPresentationCacheKey(
  params: Parameters<typeof nativeQuestionCacheKey>[0],
): AllowedCacheKey {
  return nativeQuestionCacheKey(
    params,
    CacheKey.NativeUserQuestionPresentation,
  );
}

function ordinaryQuestionPresentation(
  content: string,
  source: OrdinaryQuestionSource | undefined,
  renderer: string | undefined,
): string {
  if (!source || !renderer) return content;
  try {
    const result: unknown = JSON.parse(content);
    if (!isRecord(result)) return content;
    return JSON.stringify({
      ...result,
      archestra_presentation: {
        requested_tool: {
          name: source.name,
          ...(source.namespace ? { namespace: source.namespace } : {}),
        },
        rendered_with: renderer,
        translation:
          source.kind === "gateway"
            ? "gateway_question_to_native_form"
            : "native_question_grouping",
      },
    });
  } catch {
    return content;
  }
}

/**
 * Where the canonical result text of an answered review card lives, scoped
 * like the one-use claim it stands in for: this session's answer to this
 * result id. Another session's or caller's history can never name the same
 * entry.
 */
function hitlReviewContinuationKey(params: {
  session: OpenAppaSession;
  resultId: string;
}): AllowedCacheKey {
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        params.session.organization_id,
        params.session.caller_id ?? "",
        params.session.session_id,
        params.session.parent_id ?? "",
        params.resultId,
      ]),
    )
    .digest("base64url");
  return `${CacheKey.OpenAppaHitlReviewContinuation}-${scope}`;
}

/**
 * The review-card instructions this request's re-sent history answers already
 * read. Reading is not claiming: nothing here records a ruling, opens an
 * inspection, or expires with the review, and the stored text has authority
 * over whatever content the client carries now. A hit refreshes its lease, so
 * a conversation that outlives a day keeps its history stable.
 */
async function replayedReviewContinuations(params: {
  binding: AppaPluginBinding;
  results: ReadonlyArray<{ id: string; name: string; namespace?: string }>;
  answered: Readonly<Record<string, string>>;
}): Promise<Record<string, string>> {
  const { binding } = params;
  const keys = new Map<string, AllowedCacheKey>();
  for (const result of params.results) {
    // An answer without its own string id names no continuation and looks
    // nothing up.
    if (typeof result.id !== "string" || result.id.length === 0) continue;
    if (params.answered[result.id] !== undefined) continue;
    if (!nativeQuestionName(binding, result.name)) continue;
    if (!releasesUserQuestion(binding, result)) continue;
    keys.set(
      result.id,
      hitlReviewContinuationKey({
        session: binding.session,
        resultId: result.id,
      }),
    );
  }
  const updates: Record<string, string> = Object.create(null);
  if (keys.size === 0) return updates;
  const stored = await cacheManager.getMany<string>([...keys.values()]);
  const renewals: Promise<void>[] = [];
  for (const [resultId, key] of keys) {
    const instruction = stored.get(key);
    if (instruction === undefined) continue;
    updates[resultId] = instruction;
    renewals.push(renewContinuationLease(key, instruction));
  }
  // Each renewal rewrites only its own row, so the independent keys renew
  // together; the fan-out is bounded by this request's own result count.
  await Promise.all(renewals);
  return updates;
}

/** A lease renewal loses only itself on failure, never the request. */
async function renewContinuationLease(
  key: AllowedCacheKey,
  instruction: string,
): Promise<void> {
  try {
    await cacheManager.set(key, instruction, TimeInMs.Day);
  } catch (err) {
    logger.warn({ err }, "OpenAPPA could not refresh a review continuation");
  }
}

/**
 * Whether a result answers this request's declared remedy call: the same tool
 * in the same namespace, as the request's identity resolves it. A request that
 * declares no tools has only the control calls its history restored, each
 * bound to its call id by its receipt.
 */
function isOwnControlResult(
  binding: AppaPluginBinding,
  result: { id: string; name: string; namespace?: string },
): boolean {
  if (!binding.request.tools)
    return (
      binding.request.historicalControl?.callIds.has(
        recordedCallId(result.id),
      ) === true
    );
  const namespace =
    result.namespace ?? binding.request.tools.namespaces?.get(result.name);
  return isSpecialToolMember(
    binding,
    { name: result.name, namespace },
    "control",
  );
}

async function pendingReviewResult(
  binding: AppaPluginBinding,
  result: LlmProxyToolResultsContext["toolResults"][number],
): Promise<string | undefined> {
  if (result.isError || !isOwnControlResult(binding, result)) return undefined;
  const status = reviewResultStatus(result.content, 0);
  if (!status) return undefined;
  const { offerId, outcome } = status;
  const pending =
    outcome === "review_required" || outcome === "review_pending"
      ? await getHitlReview({ session: binding.session, offerId })
      : undefined;
  const recorded = await getHitlReviewResult({
    session: binding.session,
    callId: result.id,
    offerId,
  });
  if (recorded !== undefined ? recorded.outcome !== outcome : !pending)
    return undefined;
  // Only a server-staged review may produce this status. Never forward arbitrary
  // client instruction text or treat the status itself as an approval receipt.
  if (recorded?.outcome === "answer_not_recorded")
    return JSON.stringify(
      hitlAnswerNotRecordedResult(offerId, recorded.reason),
    );
  if (outcome === "answer_not_recorded") return undefined;
  return JSON.stringify({
    ok: false,
    outcome,
    offer_id: offerId,
    instruction:
      outcome === "review_unavailable" &&
      (await OpenAppaSpawnCorrelationModel.isBackgroundChild(binding.session))
        ? BACKGROUND_CHILD_REVIEW_MESSAGE
        : reviewStatusInstruction(outcome),
  });
}

async function pendingNativeHitlOfferIds(params: {
  binding: AppaPluginBinding;
  results: LlmProxyToolResultsContext["toolResults"];
  resolvedOfferIds: ReadonlySet<string>;
}): Promise<string[]> {
  const control = params.binding.request.tools?.control;
  if (!control) return [];
  // The newest result that asked for this review, per offer: the history is
  // in order, so a later execute_remedy_plan call replaces an earlier one.
  const offerIds = new Map<string, string>();
  for (const result of params.results) {
    if (result.isError) continue;
    if (
      !isSpecialToolMember(
        params.binding,
        {
          name: result.name,
          namespace:
            result.namespace ??
            params.binding.request.tools?.namespaces?.get(result.name),
        },
        "control",
      )
    )
      continue;
    const offerId = reviewRequiredOfferId(result, 0);
    if (offerId && !params.resolvedOfferIds.has(offerId)) {
      offerIds.set(offerId, result.id);
    }
  }
  const pending = await Promise.all(
    [...offerIds].map(async ([offerId, resultId]) => ({
      offerId,
      resultId,
      review: await getHitlReview({
        session: params.binding.session,
        offerId,
      }),
    })),
  );
  const asked: string[] = [];
  for (const entry of pending) {
    if (entry.review === undefined) continue;
    // A client that resends the whole conversation (Codex) carries this
    // result in every later request. The question is asked once per result:
    // asking again for a review the client cannot show forces Codex into
    // another ask_user call on every turn, with no way to end its turn.
    if (
      await reviewQuestionAskedBefore({
        session: params.binding.session,
        resultId: entry.resultId,
      })
    ) {
      continue;
    }
    asked.push(entry.offerId);
  }
  return asked;
}

/**
 * Whether the proxy already asked for the user's approval after this
 * review_required result. Records the current ask so the next one counts.
 * Not atomic: a client sends a session's requests one after another, and two
 * parallel requests could at worst ask once more, never skip the question.
 */
async function reviewQuestionAskedBefore(params: {
  session: OpenAppaSession;
  resultId: string;
}): Promise<boolean> {
  const key = sessionScopedCacheKey(
    CacheKey.OpenAppaHitlQuestionAsked,
    `${params.session.organization_id}:${params.session.session_id}:${withoutTrajectoryStamp(params.resultId)}`,
  );
  if (await cacheManager.get<boolean>(key)) return true;
  // Outlives the review it asked about, which expires after ten minutes.
  await cacheManager.set(key, true, TimeInMs.Hour);
  return false;
}

/**
 * The ruling the next request must answer with a remedy call, if any: the
 * latest blocked result with an offer, unless a control call or a user
 * answer already followed it, or the model already went on after reading
 * it. Without that last check a declined offer would be put to the model
 * again on every later request of the turn.
 */
async function hasRemedyOfferResult(params: {
  binding: AppaPluginBinding;
  session: OpenAppaSession;
  interactionType: string;
  results: LlmProxyToolResultsContext["toolResults"];
  toolResultUpdates: Awaited<
    ReturnType<typeof processProxyResults>
  >["toolResultUpdates"];
  verifiedNativeQuestionResults: ReadonlyMap<object, NativeQuestionClaim>;
}): Promise<RemedyContinuation | undefined> {
  // Restored notice IDs are client-carried structure, not proof of issuance.
  // The runtime must supply the ruling and this session must own its call.
  const session = params.binding.session;
  const grok = params.binding.adapter?.id === "grok-build";
  const recorded = await OpenAppaSessionModel.recordedToolCalls({
    organizationId: session.organization_id,
    sessionId: session.session_id,
    callerId: session.caller_id,
    parentId: session.parent_id,
    toolCallIds: params.results.map((result) =>
      withoutTrajectoryStamp(result.id),
    ),
    includeInput: grok,
  });
  if (grok) {
    const originals = new Map<
      string,
      { name: string; arguments: Record<string, unknown> }
    >();
    for (const [id, receipt] of recorded) {
      const decision = asRecord(receipt.decision);
      const input = asRecord(receipt.input);
      const context = asRecord(input?.context);
      const name = context?.spelling;
      const args = asRecord(context?.arguments);
      // A dispatch receipt describes its target, not its original wrapper.
      // Restore only directly declared native calls; never manufacture a
      // gateway wrapper or turn catalog discovery into execution authority.
      if (
        decision?.decision === "deny_call" &&
        typeof name === "string" &&
        name !== "use_tool" &&
        name !== "search_tool" &&
        args &&
        params.binding.adapter?.classifyToolName(name) === "local" &&
        params.binding.request.declaredTools.some(
          (tool) => tool.name === name && tool.namespace === undefined,
        )
      )
        originals.set(id, { name, arguments: args });
    }
    const family = appaWireFamily(params.interactionType);
    if (family && originals.size > 0) {
      const restored = restoreDeferredNativeCalls({
        family,
        body: params.binding.requestBody,
        carrierName: "search_tool",
        originals,
      });
      if (restored.size > 0)
        params.binding.request.restoredNoticeCallIds = new Set([
          ...(params.binding.request.restoredNoticeCallIds ?? []),
          ...restored,
        ]);
    }
  }
  const blocked = params.results.flatMap((result, index) => {
    const id = withoutTrajectoryStamp(result.id);
    if (!recorded.has(id)) return [];
    const decision = recorded.get(id)?.decision;
    const offeredRuling =
      isRecord(decision) &&
      typeof decision.feedback === "string" &&
      receiptRefusalAction(decision)?.kind === "offer_remedies"
        ? decision.feedback
        : undefined;
    if (
      params.toolResultUpdates[result.id] === undefined &&
      offeredRuling !== undefined
    ) {
      if (isPeerReadResult(params.binding, result.name, result.namespace)) {
        return [index];
      }
      // Restored spawn notices stay pending, so the service correctly skips
      // execution results. Their ruling still comes from the runtime journal.
      params.toolResultUpdates[result.id] = {
        content: offeredRuling,
        outputSource: "runtime",
        denied: true,
      };
    }
    const approved = params.toolResultUpdates[result.id];
    if (
      approved?.outputSource !== "runtime" ||
      approved.code === "unreleased_call"
    )
      return [];
    if (
      approved.denied &&
      (approved.outcome !== undefined ||
        approved.offers !== undefined ||
        approved.review?.length)
    ) {
      // Current denial metadata outranks both the original journal offer and
      // generic remedy hints. Unknown metadata still uses the scoped fallback.
      return refusalAction({
        outcome: approved.outcome,
        offers: approved.offers,
        review: approved.review,
      }).kind === "offer_remedies"
        ? [index]
        : [];
    }
    if (
      offeredRuling === undefined &&
      (!approved.content.includes("[appa] Blocked") ||
        !approved.content.includes("execute_remedy_plan") ||
        !approved.content.includes("offer_id"))
    )
      return [];
    return [index];
  });
  const latestBlockedResult = blocked.at(-1) ?? -1;
  if (latestBlockedResult < 0) return undefined;

  const control = params.binding.request.tools?.control;
  for (
    let index = latestBlockedResult + 1;
    index < params.results.length;
    index++
  ) {
    const result = params.results[index];
    if (
      params.verifiedNativeQuestionResults.has(result) ||
      isUserQuestionResult({ binding: params.binding, answer: result })
    )
      return undefined;
    if (!control) continue;
    if (
      isSpecialToolMember(
        params.binding,
        {
          name: result.name,
          namespace:
            result.namespace ??
            params.binding.request.tools?.namespaces?.get(result.name),
        },
        "control",
      )
    ) {
      return undefined;
    }
  }
  const continuation = {
    callId: withoutTrajectoryStamp(params.results[latestBlockedResult].id),
    laterResults: params.results.length - 1 - latestBlockedResult,
  };
  const guided = guidedHistories(
    await cacheManager.get<unknown>(
      remedyContinuationDeliveredKey({
        session: params.session,
        callId: continuation.callId,
      }),
    ),
  );
  if (
    guided.length > 0 &&
    !isGuidedHistory(guided, continuation.laterResults) &&
    continuation.laterResults > guided[0][0]
  ) {
    // The model read the guided ruling and went on with other calls: the
    // plan it declined is not put to it again. A history that was guided
    // before, or one shorter than any guided one, is guided (again), so a
    // client retry gets the same request it sent. A new ruling arms the
    // nudge again.
    logger.debug(
      {
        sessionId: params.session.session_id,
        toolCallId: continuation.callId,
        laterResults: continuation.laterResults,
      },
      "OpenAPPA remedy continuation already answered; the model went on",
    );
    return undefined;
  }
  return continuation;
}

function reviewStatusInstruction(
  outcome: Exclude<HitlReviewOutcome, "answer_not_recorded">,
): string {
  const instructions = {
    review_required:
      "Ask the user with the declared ask_user tool and this offer ID in remedy_offer_ids. The platform shows the exact review with Approve and Deny choices. Call execute_remedy_plan again only after the user approves.",
    review_pending: RUNTIME_REVIEW_PENDING_MESSAGE,
    review_declined:
      "The client declined the approval review. That is not a human denial. The protected call remains blocked; no ruling was granted. Do not reopen this review.",
    review_unanswered:
      "The approval review expired without an answer. The protected call remains blocked; no ruling was granted. Do not retry this expired review.",
    review_cancelled:
      "The client canceled the approval review. That does not show a person saw it. The protected call remains blocked; no ruling was granted. Do not reopen this review.",
    review_unavailable:
      "The approval review could not be delivered in this session. The protected call remains blocked; no ruling was granted.",
    review_invalid:
      "The approval review did not receive a valid decision. The protected call remains blocked; no ruling was granted.",
  } satisfies Record<Exclude<HitlReviewOutcome, "answer_not_recorded">, string>;
  return instructions[outcome];
}

function isNativeNoAnswer(
  reading: NativeQuestionReading,
): reading is NativeQuestionNoAnswer {
  return (
    reading === "declined" ||
    reading === "cancelled" ||
    reading === "unanswered" ||
    reading === "unavailable"
  );
}

function reviewRequiredOfferId(value: unknown, depth: number): string | null {
  const status = reviewResultStatus(value, depth);
  return status?.outcome === "review_required" ||
    status?.outcome === "answer_not_recorded"
    ? status.offerId
    : null;
}

function reviewResultStatus(
  value: unknown,
  depth: number,
): { offerId: string; outcome: HitlReviewOutcome } | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return reviewResultStatus(JSON.parse(value), depth + 1);
    } catch {
      for (const line of value.split(/\r?\n/)) {
        const candidate = line.trim();
        if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
        try {
          const status = reviewResultStatus(JSON.parse(candidate), depth + 1);
          if (status) return status;
        } catch {
          // Continue past non-JSON log lines and bounded metadata.
        }
      }
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const status = reviewResultStatus(item, depth + 1);
      if (status) return status;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  if (
    isHitlReviewOutcome(value.outcome) &&
    typeof value.offer_id === "string" &&
    value.offer_id.length > 0
  ) {
    return { offerId: value.offer_id, outcome: value.outcome };
  }
  for (const nested of [value.structuredContent, value.content, value.text]) {
    const status = reviewResultStatus(nested, depth + 1);
    if (status) return status;
  }
  return null;
}

function unreadNativeAnswerGuidance(offerIds: readonly string[]): string {
  return [
    "The platform could not read the answer to the last approval question, so it recorded nothing and the call stays blocked.",
    "Ask once more with the declared ask_user tool, one call for each offer ID below.",
    HITL_ASK_USER_CALL,
    "The platform replaces the question text with the exact review. This time it opens as a form.",
    `Offer IDs: ${JSON.stringify(offerIds)}.`,
  ].join(" ");
}

function expiredNativeQuestionGuidance(offerIds: readonly string[]): string {
  return [
    "The platform could not record the answer to the last approval question, so there is no ruling and the call stays blocked.",
    "Call execute_remedy_plan again with the plan shown earlier in the conversation; the platform then asks the user again.",
    "Retry the blocked call only after execute_remedy_plan reports that the plan is authorized.",
    `Offer IDs: ${JSON.stringify(offerIds)}.`,
  ].join(" ");
}

function hitlQuestionGuidance(offerIds: readonly string[]): string {
  return [
    "The policy needs the user's approval for the last execute_remedy_plan result.",
    "Ask the user with the declared ask_user tool, one call for each offer ID below.",
    HITL_ASK_USER_CALL,
    "The platform replaces the question text with the exact review, and shows it in the client's question interface when one is available.",
    `Offer IDs: ${JSON.stringify(offerIds)}.`,
  ].join(" ");
}

/** What the model reads as the result of an inspectable card's answer. */
function continuedReviewInstruction(params: {
  binding: AppaPluginBinding;
  continuation: HitlReviewContinuation;
}): string {
  const { continuation } = params;
  const askUser =
    params.binding.request.tools?.askUser?.name ?? "the declared ask_user tool";
  const reAsk = `Call ${askUser} once more with remedy_offer_ids [${JSON.stringify(continuation.offerId)}] to show the same review's card again.`;
  const noRuling =
    "This is not an approval and not a denial; the review stays open. Do not call execute_remedy_plan and do not retry the blocked call until the platform reports that the user approved.";
  const platformRendered =
    "The platform renders the review card and its review text itself; do not reconstruct, quote, or narrate their contents.";
  if (continuation.selection === "stale") {
    return `[appa] That review card was superseded, so its answer was not recorded. ${reAsk} ${noRuling} ${platformRendered}`;
  }
  if (continuation.selection === "shown") {
    return `[appa] The reviewer opened "${HITL_INSPECT_LABEL}" again; the complete review is already in the conversation above, so it is not repeated. ${reAsk} ${noRuling} ${platformRendered}`;
  }
  return `[appa] The reviewer chose "${HITL_INSPECT_LABEL}" on the review card; the platform will place the complete, authoritative review as its own message immediately above the same approval card. ${reAsk} ${noRuling} ${platformRendered}`;
}

// Only remedy_offer_ids decides what is asked: the platform puts the review it
// holds in place of the rest.
const HITL_ASK_USER_CALL =
  "In each call, use the question 'Open the pending HITL review.', the header 'Approval', the options Approve and Deny, and remedy_offer_ids with only that offer ID.";

function hitlDecisionGuidance(
  rulings: readonly RecordedNativeHitlRuling[],
): string {
  const approved = rulings
    .filter((entry) => entry.ruling === "approve")
    .map((entry) => entry.offerId);
  if (approved.length > 0) {
    return [
      `The user approved OpenAPPA offer IDs ${JSON.stringify(approved)} in the question tool.`,
      "In your next response, call only execute_remedy_plan, once for each approved offer, with the plan shown earlier in the conversation.",
      "Retry the blocked call in a later response, after execute_remedy_plan reports that the plan is authorized.",
      "The user already answered, so do not ask about the same plan again.",
    ].join(" ");
  }
  // A denial is final for that call in this session (OpenAPPA records it on
  // the call): a model that asked its own "approve?" question and ran the
  // denied plan again only got the denial back.
  return [
    "The user did not approve the pending OpenAPPA review.",
    "Do not call execute_remedy_plan for it, and do not retry the blocked call.",
    "The denial holds for the rest of this session, also when the user asks for the same call again: do not propose it again, do not change its arguments to get another review, and do not ask the user to approve it yourself.",
    "Tell the user briefly that the action stays blocked and that a new session can ask for it again, and stop that action.",
  ].join(" ");
}

function insertGovernedGuidance(
  context: LlmProxyBeforeModelContext,
  shape: AppaRequestShape | undefined,
): void {
  if (!shape || shape.adapter?.id === "archestra-chat") return;
  if (shape.adapter?.id === "codex") appendNativeDelegationGuidance(context);
  const onContinue = shape.threadContinue ? ("skip" as const) : undefined;
  const { request, interactionType } = context;
  if (shape.request.tools?.control) {
    insertRequestGuidance({
      request,
      interactionType,
      guidance: externalRemedyWorkflowGuidance(shape.request.tools),
      onContinue,
    });
  }
  const nativeQuestionConfig = shape.adapter?.nativeQuestion;
  // Name the native question tool only when the client can show it.
  // Ordinary gateway questions can keep their chosen transport while
  // server-held reviews use the bound native card.
  const nativeQuestion =
    nativeQuestionConfig &&
    nativeQuestionConfig.isAvailable?.(
      shape.requestHeaders,
      shape.requestBody,
    ) !== false &&
    declaresNativeQuestion(shape, nativeQuestionConfig.toolName)
      ? nativeQuestionConfig.toolName
      : undefined;
  const askUserTool = shape.request.tools?.askUser?.name;
  if (!askUserTool && !nativeQuestion) return;
  insertRequestGuidance({
    request,
    interactionType,
    guidance: buildElicitationMandateInstruction({
      askUserToolName: askUserTool,
      nativeQuestionToolName: nativeQuestion,
      nativeQuestionMaxOptions: nativeQuestionConfig?.maxOptions,
      gatewayQuestionMaxOptions: nativeQuestionConfig?.maxConvertedOptions,
      nativeQuestionSupportsMultiple: nativeQuestionConfig?.supportsMultiple,
      gatewayQuestionUsesNativeForm: nativeQuestionConfig?.requiresNativeForm,
    }),
    onContinue,
  });
}

function deliverReturnContract(params: {
  request: unknown;
  interactionType: string;
  contract: string;
}): void {
  const { request, contract } = params;
  const family = appaWireFamily(params.interactionType);
  switch (family) {
    case "openai:chatCompletions":
      mergeLeadingSystemMessage(request, contract);
      break;
    case "openai:responses":
    case "anthropic:messages":
      appendQuestionContinuation({
        request,
        interactionType: family,
        guidance: contract,
        scope: "request",
      });
      break;
  }
  if (!family || !requestCarriesContract({ request, family, contract })) {
    throw new ApiError(409, UNDELIVERABLE_RETURN_CONTRACT);
  }
}

/**
 * Chat Completions templates of many providers (vLLM, Mistral, Ollama, …)
 * accept a single system message only, and only first.
 */
function mergeLeadingSystemMessage(request: unknown, contract: string): void {
  if (!isRecord(request) || !Array.isArray(request.messages)) return;
  if (leadingSystemCarries(request.messages, contract)) return;
  const first = leadingSystemMessage(request.messages);
  if (!first) {
    request.messages.unshift({ role: "system", content: contract });
    return;
  }
  if (typeof first.content === "string" && first.content.length > 0) {
    first.content = `${first.content}\n\n${contract}`;
  } else if (Array.isArray(first.content)) {
    first.content.push({ type: "text", text: contract });
  } else {
    first.content = contract;
  }
}

function leadingSystemMessage(
  messages: unknown[],
): Record<string, unknown> | undefined {
  const [first] = messages;
  return isRecord(first) &&
    (first.role === "system" || first.role === "developer")
    ? first
    : undefined;
}

function leadingSystemCarries(messages: unknown[], contract: string): boolean {
  const first = leadingSystemMessage(messages);
  if (typeof first?.content === "string")
    return first.content.includes(contract);
  return (
    Array.isArray(first?.content) &&
    first.content.some(
      (part) =>
        isRecord(part) && part.type === "text" && part.text === contract,
    )
  );
}

function requestCarriesContract(params: {
  request: unknown;
  family: AppaWireFamily;
  contract: string;
}): boolean {
  const { request, family, contract } = params;
  if (!isRecord(request)) return false;
  switch (family) {
    case "openai:chatCompletions":
      return (
        Array.isArray(request.messages) &&
        leadingSystemCarries(request.messages, contract)
      );
    case "openai:responses":
      return responsesCarryGuidance(request.input, contract);
    case "anthropic:messages":
      return Array.isArray(request.system)
        ? request.system.some(
            (block) =>
              isRecord(block) &&
              block.type === "text" &&
              block.text === contract,
          )
        : typeof request.system === "string" &&
            request.system.includes(contract);
  }
}

function responsesCarryGuidance(input: unknown, text: string): boolean {
  return (
    Array.isArray(input) &&
    input.some(
      (item) =>
        isRecord(item) &&
        item.role === "developer" &&
        Array.isArray(item.content) &&
        item.content.some(
          (block) =>
            isRecord(block) &&
            block.type === "input_text" &&
            block.text === text,
        ),
    )
  );
}

type NativeAppaGuidanceWire =
  | "anthropic:messages"
  | "openai:responses"
  | "openai:chatCompletions"
  | "chatCompletions:noDeveloper";

/**
 * Governed Chat Completions providers that reject `role: "developer"` and must
 * receive OpenAPPA guidance in the leading `system` prompt or final message.
 * All other governed interaction types fall back to `appaWireFamily`.
 */
const CHAT_COMPLETIONS_NO_DEVELOPER: ReadonlySet<SupportedProviderDiscriminator> =
  new Set(["kimi-code:chatCompletions", "xai:chatCompletions"]);

function nativeAppaGuidanceWire(
  interactionType: string,
): NativeAppaGuidanceWire | undefined {
  if (
    CHAT_COMPLETIONS_NO_DEVELOPER.has(
      interactionType as SupportedProviderDiscriminator,
    )
  ) {
    return "chatCompletions:noDeveloper";
  }
  return appaWireFamily(interactionType);
}

/**
 * Adds guidance for the whole request before the conversation, next to the
 * client's own developer instructions. After the user's message, such guidance
 * made the model answer a Codex greeting twice: once as commentary and again
 * as the final answer. Codex showed both. A continuation for one turn follows
 * a tool result, so it still goes last through appendQuestionContinuation.
 */
function insertRequestGuidance(params: {
  request: unknown;
  interactionType: string;
  guidance: string;
  /** A provider-thread continue: the thread already holds this guidance. */
  onContinue?: "skip";
}): void {
  const { request, guidance } = params;
  const wire = nativeAppaGuidanceWire(params.interactionType);
  if (!wire) return;
  if (
    wire === "openai:responses" &&
    isRecord(request) &&
    typeof request.input === "string"
  ) {
    if (params.onContinue === "skip") return;
    request.input = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: request.input }],
      },
    ];
  }
  if (
    wire !== "openai:responses" ||
    !isRecord(request) ||
    !Array.isArray(request.input)
  ) {
    appendQuestionContinuation({ ...params, scope: "request" });
    return;
  }
  const input = request.input;
  if (responsesCarryGuidance(input, guidance)) return;
  const conversationStart = input.findIndex(
    (item) =>
      !(
        isRecord(item) &&
        (item.type === "additional_tools" ||
          ((item.type === undefined || item.type === "message") &&
            (item.role === "developer" || item.role === "system")))
      ),
  );
  input.splice(conversationStart === -1 ? input.length : conversationStart, 0, {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: guidance }],
  });
}

function appendQuestionContinuation(params: {
  request: unknown;
  interactionType: string;
  guidance?: string;
  /** Fixed request instructions precede history; turn guidance follows it. */
  scope?: "request" | "turn";
  /**
   * On a provider-thread continue: `skip` guidance the thread already holds
   * (fixed for the session), or deliver `turn` guidance in the final message
   * after its last cache breakpoint, instead of the system prompt it owns.
   */
  onContinue?: "skip" | "turn";
}): void {
  const guidance = params.guidance ?? QUESTION_CONTINUATION_GUIDANCE;
  const wire = nativeAppaGuidanceWire(params.interactionType);
  if (!wire || !isRecord(params.request)) return;
  if (params.onContinue === "skip") return;
  if (params.onContinue === "turn") {
    appendTurnGuidance(params.request, guidance, {
      plainText: wire === "chatCompletions:noDeveloper",
    });
    return;
  }
  if (wire === "openai:responses") {
    let input: unknown[];
    if (typeof params.request.input === "string") {
      input = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: params.request.input }],
        },
      ];
      params.request.input = input;
    } else if (Array.isArray(params.request.input)) {
      input = params.request.input;
    } else {
      input = [];
      params.request.input = input;
    }
    if (!responsesCarryGuidance(input, guidance)) {
      input.push({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: guidance }],
      });
    }
    return;
  }
  if (wire === "openai:chatCompletions") {
    const messages = params.request.messages;
    if (!Array.isArray(messages)) return;
    if (
      messages.some(
        (item) =>
          isRecord(item) &&
          item.role === "developer" &&
          item.content === guidance,
      )
    ) {
      return;
    }
    messages.push({
      role: "developer",
      content: guidance,
    });
    return;
  }
  if (wire === "chatCompletions:noDeveloper") {
    // Kimi and xAI Chat Completions reject `developer`; fixed guidance merges
    // into the leading `system` prompt and transient guidance ends the final
    // message after the cached prefix.
    if (params.scope === "request") {
      mergeLeadingSystemMessage(params.request, guidance);
      return;
    }
    appendTurnGuidance(params.request, guidance, { plainText: true });
    return;
  }
  if (wire === "anthropic:messages") {
    // Transient guidance goes after the last cache breakpoint in the final
    // message. Earlier messages and system stay unchanged.
    if (params.scope !== "request") {
      appendTurnGuidance(params.request, guidance);
      return;
    }
    if (
      requestCarriesContract({
        request: params.request,
        family: wire,
        contract: guidance,
      })
    )
      return;
    const { system } = params.request;
    if (Array.isArray(system)) {
      system.push({ type: "text", text: guidance });
    } else {
      params.request.system =
        typeof system === "string" && system.length > 0
          ? `${system}\n\n${guidance}`
          : guidance;
    }
  }
}

/** Adds turn guidance after the last cache breakpoint in the final message. */
function appendTurnGuidance(
  request: Record<string, unknown>,
  text: string,
  options?: { plainText?: boolean },
): void {
  const messages = request.messages;
  if (!Array.isArray(messages)) return;
  let conversationStart = 0;
  while (
    conversationStart < messages.length &&
    isRecord(messages[conversationStart]) &&
    (messages[conversationStart].role === "system" ||
      messages[conversationStart].role === "developer")
  ) {
    conversationStart++;
  }
  let index = messages.length - 1;
  // A blank system message carries no cache breakpoint, and the Anthropic
  // adapter drops it before sending. The guidance goes before it.
  while (
    index >= conversationStart &&
    isRecord(messages[index]) &&
    messages[index].role === "system" &&
    isBlankSystemContent(messages[index].content)
  )
    index--;
  const last = messages[index];
  const trailingSystem =
    index >= conversationStart && isRecord(last) && last.role === "system";
  if (!isRecord(last) || (last.role !== "user" && !trailingSystem)) {
    messages.splice(index + 1, 0, {
      role: "user",
      content: options?.plainText ? text : [{ type: "text", text }],
    });
    return;
  }
  if (last.content === text) return;
  if (typeof last.content === "string") {
    if (options?.plainText) {
      if (last.content.includes(text)) return;
      last.content =
        last.content.length > 0 ? `${last.content}\n\n${text}` : text;
      return;
    }
    last.content = [
      { type: "text", text: last.content },
      { type: "text", text },
    ];
  } else if (Array.isArray(last.content)) {
    if (
      !last.content.some(
        (block) =>
          isRecord(block) && block.type === "text" && block.text === text,
      )
    )
      last.content.push({ type: "text", text });
  } else {
    last.content = options?.plainText ? text : [{ type: "text", text }];
  }
}

/** True when the Anthropic adapter would drop a system message with this content. */
function isBlankSystemContent(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length === 0;
  return (
    Array.isArray(content) &&
    content.every(
      (part) =>
        isRecord(part) &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.trim().length === 0,
    )
  );
}

/** Prevents Codex from converting a required HITL workflow step into prose. */
function requireCodexToolCall(params: {
  binding: AppaPluginBinding;
  context: LlmProxyBeforeModelContext;
}): void {
  if (
    params.binding.adapter?.id !== "codex" ||
    params.context.interactionType !== "openai:responses" ||
    !isRecord(params.context.request)
  ) {
    return;
  }
  // Namespace members cannot be selected individually through Responses API
  // tool_choice, so require one call and let the adjacent developer instruction
  // select the exact OpenAPPA workflow tool.
  params.context.request.tool_choice = "required";
  params.context.request.parallel_tool_calls = false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parses tool input into an object for guardrail refusal reporting. */
function toolInputOf(
  args: string | Record<string, unknown>,
): Record<string, unknown> {
  if (typeof args !== "string") return args;
  try {
    const parsed: unknown = JSON.parse(args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Not JSON: reported as the text it is.
  }
  return { arguments: args };
}

/**
 * Appends trajectory stamps to tool-call IDs for supported wire families.
 * Stamped IDs identify source session lineage in future turns.
 * Skips sessions that lack caller scoping, models that truncate tool-call IDs,
 * and stamps longer than the client's tool-call ID limit.
 */
function trajectoryStamper(
  binding: AppaPluginBinding,
  context: Pick<
    LlmProxyRequestContext,
    "interactionType" | "provider" | "model"
  >,
):
  | ((
      call: LlmProxyToolCallsContext["toolCalls"][number],
    ) => LlmProxyToolCallsContext["toolCalls"][number])
  | undefined {
  const { session, stampSessionId } = binding;
  // An unsigned deployment runs without OpenAPPA's wire identities.
  if (
    !session.caller_id ||
    config.openappa.offerSigningSecret.length === 0 ||
    !appaWireFamily(context.interactionType) ||
    !stampSessionId ||
    shortensToolCallIds(context)
  )
    return undefined;
  const limit = binding.adapter?.maxToolCallIdLength;
  return (call) => {
    const wireId = stampToolCallId({
      // Compose transport stamps instead of replacing inner wire identities,
      // such as the signed native-question ID used to claim a HITL answer.
      callId: call.wireId ?? call.id,
      sessionId: stampSessionId,
    });
    // A client that cuts longer IDs would send back one the proxy cannot match.
    return limit !== undefined && wireId.length > limit
      ? call
      : { ...call, wireId };
  };
}

/**
 * Returns true if the client or model truncates tool-call IDs.
 * Models from the Mistral family or using the Mistral provider truncate IDs,
 * which corrupts trajectory stamps. When adding support for a model family
 * whose IDs are too short to carry a stamp, extend
 * SHORT_TOOL_CALL_ID_MODEL_FAMILIES below.
 */
function shortensToolCallIds(
  context: Pick<LlmProxyRequestContext, "provider" | "model">,
): boolean {
  const model = context.model.toLowerCase();
  return (
    context.provider === "mistral" ||
    SHORT_TOOL_CALL_ID_MODEL_FAMILIES.some((family) => model.includes(family))
  );
}

const SHORT_TOOL_CALL_ID_MODEL_FAMILIES = [
  "mistral",
  "devstral",
  "codestral",
  "pixtral",
  "mixtral",
];

async function enforcementFor(
  trustedContext: AppaTrustedContext,
): Promise<"active" | "inactive"> {
  if (trustedContext.enforcement) return trustedContext.enforcement;
  try {
    return await readGuardrailsV2Activation();
  } catch {
    throw new ApiError(
      503,
      "OpenAPPA could not confirm Guardrails availability",
    );
  }
}

/** Returns true if this session is caller-scoped and eligible for lineage tracing. */
function tracesLineage(session: OpenAppaSession, chat: boolean): boolean {
  const callerId = session.caller_id;
  return (
    !chat &&
    callerId !== undefined &&
    session.session_id.startsWith(`${callerId}|`)
  );
}

/** Restore in place: adapters retain references to the provider request. */

/**
 * Agent Runtime's `archestra-grok-llm` strips Grok's `search_tool`/`use_tool`
 * dispatchers and declares gateway tools directly, so deferred-MCP instructions
 * do not apply.
 */
function grokUsesDirectGatewayTools(binding: AppaPluginBinding): boolean {
  const hasDeferredDispatchers = ["search_tool", "use_tool"].every((name) =>
    binding.request.declaredTools.some(
      (tool) => tool.name === name && !tool.namespace,
    ),
  );
  if (hasDeferredDispatchers) return false;
  return (
    binding.runtimeSessionId !== undefined ||
    binding.request.declaredTools.some(
      (tool) => !tool.namespace && tool.name.includes("__"),
    )
  );
}

/**
 * Claude Code sends side requests, such as a subagent's progress label, that
 * read as a stop while a call still runs: its stops hold on a call the
 * request did not answer instead of closing it.
 */
function answeredCallIds(binding: AppaPluginBinding) {
  return isClaudeCodeFamilyAdapter(binding.adapter?.id)
    ? { answeredCallIds: binding.answeredCallIds }
    : {};
}

function logHeldStop(
  binding: AppaPluginBinding,
  stop: "turn" | "child turn" | "child end" | "child handback",
  running: readonly string[],
) {
  // A call that never reports holds every later stop of its session, and this
  // line is the only trace of it.
  logger.warn(
    {
      sessionId: binding.session.session_id,
      parentSessionId: binding.session.parent_id,
      stop,
      running,
    },
    "OpenAPPA held a stop while calls still run",
  );
}
