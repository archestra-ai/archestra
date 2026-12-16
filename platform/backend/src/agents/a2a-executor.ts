import crypto from "node:crypto";
import {
  type ChatUploadRejectionReason,
  chatUploadRejectionReason,
  getModelReadableMimeTypes,
  INLINE_TEXT_MAX_BYTES,
  type InteractionSource,
  isGeminiImageGenerationModel,
  isInlineableTextMimeType,
  type ModelSelection,
  PLAYWRIGHT_MCP_CATALOG_ID,
  requiresOpenAiResponsesApi,
  type SubagentModelTier,
  type SupportedProvider,
} from "@archestra/shared";
import type {
  ModelMessage,
  OnToolCallFinishEvent,
  UIMessage,
  UIMessageChunk,
  UserContent,
} from "ai";
import {
  consumeStream as consumeReadableStream,
  convertToModelMessages,
  NoOutputGeneratedError,
  type StepResult,
  stepCountIs,
  type streamText,
  type ToolSet,
} from "ai";
import { resolveRunLlmSelection } from "@/agents/a2a/llm-selection";
import { authorizeA2AModel } from "@/agents/a2a/oauth-model";
import { resolveAgentMaxOutputTokens } from "@/agents/agent-output-budget";
import { MAX_AGENT_STEPS, runAgentStream } from "@/agents/agent-run-stream";
import { buildAgentSystemPrompt } from "@/agents/agent-system-prompt";
import { DelegationLoopError } from "@/agents/errors";
import {
  type GeneratedImageSink,
  keepGeneratedImages,
  LiveImageFilter,
} from "@/agents/generated-images";
import { MIN_IMAGE_ATTACHMENT_SIZE } from "@/agents/incoming-email/constants";
import {
  isOpenAiReasoningSummaryMarkedUnsupported,
  markOpenAiReasoningSummaryUnsupported,
  openAiReasoningSummaryCacheKey,
} from "@/agents/openai-reasoning-summary";
import { createStepContextGuard } from "@/agents/step-context-guard";
import { subagentRunTracker } from "@/agents/subagent-run-tracker";
import { canUseAgent } from "@/auth/permission-gated";
import { agentAutoRouterId } from "@/auto-routing/organization-default";
import { closeChatMcpClient, getChatMcpTools } from "@/clients/chat-mcp-client";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import { createLLMModelForAgent, type LLMModel } from "@/clients/llm-client";
import mcpClient from "@/clients/mcp-client";
import type { SubagentToolStreamBridge } from "@/clients/subagent-tool-stream";
import {
  REPEAT_CALL_TERMINATION_NOTICE,
  recordUnavailableToolCallStep,
  repeatCeilingStopCondition,
  ToolCallRepeatTracker,
} from "@/clients/tool-call-repeat-tracker";
import config from "@/config";
import logger from "@/logging";
import {
  AgentModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
} from "@/models";
import type { SubagentBinding } from "@/openappa/subagent-binding";
import { errorMessage } from "@/routes/chat/error-message";
import {
  formatUnavailableToolErrorDetails,
  getUnavailableToolErrorDetails,
  mapProviderError,
  ProviderError,
  SubagentProviderError,
} from "@/routes/chat/errors";
import { usesStepPromptCache } from "@/routes/chat/normalization/apply-prompt-cache";
import { chatAttachmentInlineByteLimit } from "@/routes/chat/normalization/enforce-request-size-limit";
import { prepareMessagesForProvider } from "@/routes/chat/normalization/prepare-for-provider";
import { buildOllamaNativeProviderOptions } from "@/routes/chat/ollama-native-params";
import {
  createInvalidToolInputTracker,
  createToolCallRepair,
} from "@/routes/chat/tool-call-repair";
import {
  type A2AOAuthExecution,
  authorizeA2AOAuthExecution,
} from "@/routes/mcp-gateway/utils";
import { assertCallerMayStartTurn } from "@/services/agent-credential-readiness";
import { compactionTranscriptToolOutput } from "@/services/compaction-llm";
import {
  createCompactionSummarizer,
  generateInContextSummary,
} from "@/services/context-compaction";
import { ResourcePermissions } from "@/services/resource-permissions";
import { executionSandboxRegistry } from "@/skills-sandbox/execution-sandbox-registry";
import { isSkillSandboxAvailableForAgent } from "@/skills/skill-sandbox-availability";
import type { ChatMessage } from "@/types";
import type { A2AAttachment } from "@/types/a2a-attachment";
import {
  stripThinkingBlocks,
  THINKING_ONLY_NOTICE,
} from "@/utils/strip-thinking-blocks";
import {
  type StageResult,
  stageAttachmentsIntoSandbox,
} from "./a2a/stage-attachments";

/**
 * Longest delegation chain (root agent + delegated descendants) allowed before
 * a further hop is refused. Mirrors MAX_AGENT_STEPS: a named constant, not
 * configuration.
 * @public exported for tests; used internally otherwise.
 */
export const MAX_DELEGATION_DEPTH = 5;

/** @public — exported for testability */
/**
 * The caller forks itself: a fresh-context copy of the calling agent. It may
 * repeat its direct parent in the chain once, and never forks again. Only a
 * fork starts from its parent's model, optionally moved to a tier.
 */
type ForkOptions =
  | { selfFork?: false }
  | {
      selfFork: true;
      /** The model and key the forking parent runs on. */
      parentLlm?: ModelSelection;
      /** The model tier the fork runs on, relative to `parentLlm`. */
      tier?: SubagentModelTier;
    };

/** @public — exercised by the a2a route tests (knip --production ignores tests) */
export type A2AExecuteParams = A2AExecuteParamsBase & ForkOptions;

interface A2AExecuteParamsBase {
  /**
   * Agent ID to execute. Must be an internal agent (agentType='agent').
   */
  agentId: string;

  /**
   * When provided, it's used as parameter in streamText(...).
   * "message" param is ignored in this case.
   */
  messages?: ModelMessage[];

  /**
   * Legacy param, that is converted to messages: [{ role: "user", content: message }]
   *   in streamText(...) call.
   * It's not used when "messages" param is provided.
   */
  message: string;

  organizationId: string;
  userId: string;
  oauthExecution?: A2AOAuthExecution;
  /** Session ID to group related LLM requests together in logs */
  sessionId?: string;
  /** Interaction source for tracking request origin in logs */
  source?: InteractionSource;
  /**
   * Parent delegation chain (colon-separated agent IDs).
   * The current agentId will be appended to form the new chain.
   */
  parentDelegationChain?: string;
  /** The child trajectory an OpenAPPA-governed spawn bound this run to. */
  appaSubagent?: SubagentBinding;
  /**
   * Id of a persisted `conversations` row, when the execution belongs to one
   * (chat delegation). Tools may persist it as a foreign key — never pass a
   * synthetic id here. When absent, the execution is headless and an isolation
   * key scopes its per-run state instead.
   */
  conversationId?: string;
  /**
   * Isolation scope inherited from the parent execution (headless
   * delegation), so sub-agents share the parent's browser tab tracking and
   * per-run sandbox. When neither this nor `conversationId` is
   * provided (root headless call), a unique key is generated and its state is
   * cleaned up after execution.
   */
  isolationKey?: string;
  /** Optional cancellation signal propagated from parent chat/tool execution */
  abortSignal?: AbortSignal;
  /** Optional attachments to include in the message (e.g., images from email, Slack, Teams) */
  attachments?: A2AAttachment[];
  /** ChatOps channel binding ID for Slack/MS Teams-triggered executions */
  chatOpsBindingId?: string;
  /**
   * Someone answers this run's OpenAPPA reviews, so a reviewed remedy call
   * pauses the run (set by the A2A manager).
   */
  openappaReviewPause?: boolean;
  /** ChatOps thread identifier for thread-scoped agent overrides */
  chatOpsThreadId?: string;
  /** Set when the ChatOps conversation is with a Slack bot pinned to this agent */
  chatOpsPinnedAgentId?: string;
  /** Schedule trigger run ID — identifies the scheduled run this execution belongs to */
  scheduleTriggerRunId?: string;
  /** The calling agent run's task ID or run ID, when dispatched from a runtime container or chat. */
  runId?: string;
  /**
   * The A2A run this execution's LLM calls and tool executions are recorded
   * under (`run_id` on both log tables), so usage can be read back per run.
   * Set by the A2A protocol surface and inherited by delegated subagents;
   * unlike `runId` it may name a send that has no task.
   */
  usageRunId?: string;

  /**
   * History of UI messages needed for persistance at new UIMessage generation
   * Without it stream.toUIMessageStream(...)
   *    throws AI_UIMessageStreamError:tool-invocation error
   *    in case of tool invocation approval.
   */
  originalUiMessages?: UIMessage[];

  /**
   * When set (chat delegation), the child's tool calls are surfaced on the
   * caller's conversation through this bridge, attributed to
   * `delegationToolCallId`, and the bridge is forwarded into the child's own
   * tools so deeper descendants surface too. Absent in headless executions.
   */
  subagentToolStream?: SubagentToolStreamBridge;
  /**
   * The id of the delegation tool call (`agent__<slug>`) that invoked this
   * agent. The child's surfaced tool calls hang under it. Set together with
   * `subagentToolStream`.
   */
  delegationToolCallId?: string;
  /**
   * Collects the images a model draws in this run and in every subagent it
   * delegates to; one sink is shared down the chain. A ChatOps run posts them
   * into the thread.
   */
  generatedImages?: GeneratedImageSink;

  /**
   * When provided, invoked with each incremental text delta as the model
   * streams its answer, so a caller (A2A `SendStreamingMessage`) can forward
   * tokens to an SSE client. The buffered {@link A2AExecuteResult} is still
   * returned unchanged when the run completes, and its `text` is the
   * authoritative, thinking-stripped answer — interim deltas are best-effort
   * and may include raw model output (e.g. inline `<thinking>`). Deltas for a
   * turn that is silently retried by the recovery loop are not emitted (the
   * stream is only surfaced for the committed attempt).
   */
  onTextDelta?: (delta: string) => void;

  /** Persist live chat events for a background run, including tool activity. */
  onUiMessageChunk?: (chunk: UIMessageChunk) => Promise<void>;

  /**
   * Shows the run's ordinary ask_user questions to the person it answers, as
   * buttons in their Slack thread. Absent where no one can answer one.
   */
  questionElicitation?: Pick<ChatMcpElicitationBridge, "elicit">;
}

/** @public — exported for testability */
export interface A2AExecuteResult {
  messageId: string;
  text: string;
  finishReason: string;
  responseUiMessage: UIMessage;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

/**
 * Execute a message against an A2A agent (internal agent with prompts)
 * This is the shared execution logic used by both A2A routes and dynamic agent tools
 */
export async function executeA2AMessage(
  params: A2AExecuteParams,
): Promise<A2AExecuteResult> {
  const {
    agentId,
    message,
    organizationId,
    userId,
    sessionId,
    source,
    parentDelegationChain,
    abortSignal,
    attachments,
    chatOpsBindingId,
    chatOpsThreadId,
    chatOpsPinnedAgentId,
    scheduleTriggerRunId,
    subagentToolStream,
    delegationToolCallId,
    generatedImages,
  } = params;

  // Isolation key scoping per-run state (browser tabs, MCP client
  // cache, headless sandboxes). Chat delegation provides the conversation id;
  // headless delegation inherits the parent execution's key; a root headless
  // call generates one and cleans its state up after execution. Only
  // `params.conversationId` may ever be persisted as a conversation id.
  const isDirectExecutionOutsideConversation =
    !params.conversationId && !params.isolationKey;
  const isolationKey =
    params.conversationId ?? params.isolationKey ?? crypto.randomUUID();

  // Build delegation chain: append current agentId to parent chain
  const delegationChain = parentDelegationChain
    ? `${parentDelegationChain}:${agentId}`
    : agentId;

  // The parent chain is this run's ancestor path, so re-entering an agent
  // already on it is a delegation cycle that would recurse until the LLM budget
  // runs out. Both existing loop guards are per-run (a fresh step budget and a
  // fresh repeat tracker per delegation), so neither sees it. Refuse before any
  // I/O; `handleDelegation` turns the throw into a tool error the model can
  // recover from. Agent ids are uuids, so ":" cannot appear inside one.
  const ancestors = parentDelegationChain?.split(":") ?? [];
  const forksItsParent =
    params.selfFork === true &&
    ancestors.at(-1) === agentId &&
    ancestors.filter((ancestor) => ancestor === agentId).length === 1;
  if (ancestors.includes(agentId) && !forksItsParent) {
    throw new DelegationLoopError(
      "That agent is already in the current delegation chain. Answer directly instead of delegating back to it.",
    );
  }
  if (ancestors.length + 1 > MAX_DELEGATION_DEPTH) {
    throw new DelegationLoopError(
      `Delegation depth limit of ${MAX_DELEGATION_DEPTH} reached. Answer directly instead of delegating further.`,
    );
  }

  // Fetch the internal agent
  const authorizeOAuthExecution = async () => {
    if (params.oauthExecution) {
      await authorizeA2AOAuthExecution({
        agentId,
        organizationId,
        execution: params.oauthExecution,
      });
    }
  };
  await authorizeOAuthExecution();
  const agent = await AgentModel.findById(agentId);
  if (!agent) {
    throw new Error(`Agent ${agentId} not found`);
  }

  // Verify agent is internal (has prompts)
  if (agent.agentType !== "agent") {
    throw new Error(
      `Agent ${agentId} is not an internal agent (A2A requires agents with agentType='agent')`,
    );
  }

  if (
    !(await canUseAgent(agentId, {
      userId,
      organizationId: agent.organizationId,
    }))
  ) {
    throw new Error(`Agent ${agentId} not found`);
  }

  // An agent set to block callers who cannot reach its MCP servers means it
  // everywhere it runs, not only in the chat UI — this path serves ChatOps,
  // incoming email, scheduled triggers, delegation, and external A2A. Headless
  // runs carry the "system" sentinel rather than a real user and have no
  // personal connections to check, so they are left alone.
  if (userId && userId !== "system") {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.require({
      organizationId: agent.organizationId,
      userId,
      resource: "agent",
      scope: agentId,
      action: "use",
    });
    // SPDX-SnippetEnd
    await assertCallerMayStartTurn({ agentId, userId });
  }

  // An agent set to a pool runs on it; a fork runs on its parent's model.
  const modelPoolId = params.selfFork ? null : agent.modelPoolId;
  const {
    modelId: resolvedModelId,
    selectedModel,
    selectedProvider: provider,
    chatApiKeyId: resolvedApiKeyId,
  } = await resolveRunLlmSelection({
    agent,
    organizationId,
    userId,
    selfFork: params.selfFork,
    ...(params.selfFork && { parentLlm: params.parentLlm, tier: params.tier }),
  });
  // Run on the key that was selected with the model (the agent's own, or the
  // organization default's). Without it, key lookup prefers the caller's
  // personal key and the run sends a key the selection never chose.
  const llmApiKeyId = resolvedApiKeyId ?? agent.llmApiKeyId;
  // A fork that asked for fast or smart runs on it, never auto routed; one on
  // normal follows its parent's routing.
  const autoRouterId =
    !modelPoolId &&
    !(params.selfFork && (params.tier === "fast" || params.tier === "smart"))
      ? await agentAutoRouterId(agent, organizationId)
      : null;

  // Track subagent run so the browser preview can skip screenshots
  // while subagents are active (prevents flickering from tab switching).
  // Only track delegated calls — direct A2A calls have no browser preview.
  if (!isDirectExecutionOutsideConversation) {
    subagentRunTracker.increment(isolationKey);
  }

  try {
    // One tracker per run, shared between the breaker (records each call) and the
    // stop condition below (terminates the run once repeats hit the ceiling).
    const repeatTracker = new ToolCallRepeatTracker();

    // Fetch MCP tools for the agent (including delegation tools)
    // Pass sessionId, delegationChain, and isolationKey for browser tab isolation
    const mcpTools = await getChatMcpTools({
      oauthExecution: params.oauthExecution,
      agentName: agent.name,
      agentId: agent.id,
      userId,
      organizationId,
      chatOpsBindingId,
      chatOpsThreadId,
      chatOpsPinnedAgentId,
      sessionId,
      delegationChain,
      conversationId: params.conversationId,
      isolationKey,
      abortSignal,
      scheduleTriggerRunId,
      runId: params.runId,
      usageRunId: params.usageRunId,
      generatedImages,
      // Forward the same bridge so a nested delegation's tool calls surface too,
      // attributed to the nested delegation call (recursion through the chain).
      subagentToolStream,
      repeatTracker,
      appaSubagent: params.appaSubagent,
      parentLlm: resolvedModelId
        ? { modelId: resolvedModelId, apiKeyId: resolvedApiKeyId }
        : undefined,
      questionElicitation: params.questionElicitation,
      // A delegated run's pause would never reach whoever answers the root.
      openappaReviewPause:
        params.openappaReviewPause === true &&
        !parentDelegationChain &&
        !params.appaSubagent,
    });

    const systemPrompt = await buildAgentSystemPrompt({
      agent,
      mcpTools,
      organizationId,
      userId,
      oauthClientId: params.oauthExecution?.clientId,
      agentId: agent.id,
      isFork: params.selfFork === true,
      canAskChoiceQuestions: params.questionElicitation !== undefined,
    });

    logger.info(
      {
        agentId: agent.id,
        userId,
        orgId: organizationId,
        toolCount: Object.keys(mcpTools).length,
        model: selectedModel,
        hasSystemPrompt: !!agent.systemPrompt,
        isolationKey,
        isDirectExecutionOutsideConversation,
      },
      "Starting A2A execution",
    );

    // Create LLM model using shared service
    // Pass sessionId to group A2A requests with the calling session
    // Pass delegationChain as externalAgentId so agent names appear in logs
    // Pass the resolved key so it can be used without user access check
    const {
      model: providerModel,
      anthropicNativeEndpoint,
      chatApiKeyId,
    } = await createLLMModelForAgent({
      organizationId,
      userId,
      agentId: agent.id,
      model: selectedModel,
      provider,
      sessionId,
      runId: params.usageRunId,
      source,
      externalAgentId: delegationChain,
      agentLlmApiKeyId: llmApiKeyId,
      modelPoolId,
      autoRouterId,
      appaSubagentToken: params.appaSubagent?.token,
    });
    const authorizeModel = (model: typeof providerModel) =>
      authorizeA2AModel({
        model,
        agentId,
        organizationId,
        execution: params.oauthExecution,
      });
    const model = authorizeModel(providerModel);

    // Which attachment mime types this model can read. A missing model row
    // (lookup failure or unknown model) falls back to the safe default set
    // (text + images + PDF) rather than dropping everything.
    const modelRow = await ModelModel.findByProviderAndModelId(
      provider,
      selectedModel,
    ).catch(() => null);
    const ingestibleMimeTypes = getModelReadableMimeTypes(
      modelRow?.inputModalities ?? null,
      provider,
    );

    // A file the model cannot read inline is staged into the agent's sandbox when
    // one is usable for this caller. Resolved only when there are attachments, so
    // text-only turns (the common case) skip the permission/DB chain. Skip the
    // lookup for the synthetic "system" actor (external A2A v2) — it can never
    // hold `agent:read`.
    const sandboxAvailable =
      (attachments?.length ?? 0) > 0 && userId && userId !== "system"
        ? await isSkillSandboxAvailableForAgent({
            userId,
            organizationId,
            agentId,
          })
        : false;

    // Build the current user turn from the message + attachments, gated by the
    // model's capabilities and normalized for the provider. `params.messages`
    // carries only prior context; this turn is appended to it below. Passing
    // `stageAttachments` is what tells `buildUserContent` a sandbox is available.
    const { content: userContent, note } = await buildUserContent(
      message,
      attachments,
      {
        provider,
        anthropicNativeEndpoint,
        ingestibleMimeTypes,
        inlineByteLimit: chatAttachmentInlineByteLimit(provider),
        sandboxByteLimit: config.skillsSandbox.artifactBytesLimit,
        stageAttachments: sandboxAvailable
          ? (atts) =>
              stageAttachmentsIntoSandbox({
                attachments: atts,
                organizationId,
                userId,
                conversationId: params.conversationId ?? null,
                isolationKey,
                agentId,
              })
          : undefined,
        credentialHasNoSandbox: userId === "system",
      },
    );
    const currentTurnText = message + note;

    // Execute via the shared agent-run primitive: it owns the streamText call
    // and transparently recovers empty/abortive/context-length turns before any
    // result is collected. We stream internally but collect the full result.
    // Behavior change: A2A (and its scheduled/email/ChatOps/delegation callers)
    // previously had no recovery — a clean-but-empty turn returned an empty
    // success. It now retries and, on exhaustion, throws (mapped to a
    // ProviderError below), matching the interactive chat path.
    // The executor owns the current user turn: `params.messages` (when present)
    // is prior context only, and the turn built from `message`/`attachments` is
    // appended to it. When there is no current turn (e.g. an approval-decision
    // message with no text or attachments), the context is used as-is. Callers
    // without context (delegation, scheduled, A2A v1) fall back to a plain
    // `prompt` for text, or a single `messages` turn when attachments survive.
    // Request the model's real output ceiling (clamped by the operator
    // ceiling), or a safe fallback when unknown. Without this, providers that
    // inject a small default max (e.g. Anthropic's ~4096) truncated large
    // tool-call payloads.
    const maxOutputTokens = resolveAgentMaxOutputTokens({
      // Resolved, so an admin-set max-output override on a model whose provider
      // reports no limit is what the turn asks for.
      outputLength: await LlmProviderApiKeyModelLinkModel.resolveOutputLength(
        modelRow,
        chatApiKeyId,
      ),
      ceiling: config.chat.maxOutputTokensCeiling,
      rateMeteredCeiling: config.chat.rateMeteredMaxOutputTokensCeiling,
      provider,
      contextLength: modelRow
        ? ModelModel.resolveEffectiveContextLength(modelRow)
        : null,
    });

    // Send the per-model generation parameters (num_ctx,
    // num_predict, top_k, think, …) on native Ollama turns, mirroring the
    // interactive chat route. Ollama reads the output cap from
    // `options.num_predict`; the top-level `maxOutputTokens` above is discarded
    // by the native endpoint, so the budget has to be folded in here too.
    const ollamaTurn =
      provider === "ollama-native"
        ? buildOllamaNativeProviderOptions({
            configured: modelRow?.configuredParameters,
            maxOutputTokens,
            effectiveContextLength: modelRow
              ? ModelModel.resolveEffectiveContextLength(modelRow)
              : null,
          })
        : undefined;

    // Responses-routed OpenAI turns request reasoning summaries, mirroring the
    // interactive chat route: reasoning is billed either way, the summary is
    // the only visible signal, and scheduled-run views render it through the
    // same chat reasoning UI. Skipped while the credential is negative-cached
    // as unable to generate summaries (unverified OpenAI org) — the
    // runAgentStream recovery marks it and retries without.
    const openAiReasoningSummaryKey =
      provider === "openai" && requiresOpenAiResponsesApi(selectedModel)
        ? openAiReasoningSummaryCacheKey({
            organizationId,
            llmApiKeyId: chatApiKeyId ?? null,
          })
        : null;
    const requestOpenAiReasoningSummary =
      openAiReasoningSummaryKey !== null &&
      !(await isOpenAiReasoningSummaryMarkedUnsupported(
        openAiReasoningSummaryKey,
      ));

    const contextLength = modelRow
      ? ModelModel.resolveEffectiveContextLength(modelRow)
      : null;
    // Summaries run in the run's own session as `a2a:compaction`: the proxy
    // governs the tool results they repeat and never takes one for the run's
    // turn or a child's answer.
    let compactionModel: Promise<LLMModel> | undefined;
    const summaryModel = () =>
      (compactionModel ??= createLLMModelForAgent({
        organizationId,
        userId,
        agentId: agent.id,
        model: selectedModel,
        provider,
        sessionId,
        runId: params.usageRunId,
        source: "a2a:compaction",
        externalAgentId: delegationChain,
        agentLlmApiKeyId: llmApiKeyId,
        modelPoolId,
        autoRouterId,
        appaSubagentToken: params.appaSubagent?.token,
      }).then((created) => authorizeModel(created.model)));
    const stepContextGuard = createStepContextGuard({
      contextLength,
      systemPrompt,
      abortSignal,
      logContext: { agentId: agent.id, sessionId },
      transcriptToolOutput: compactionTranscriptToolOutput,
      summarizeMessages: async ({ messages, hasPreviousSummary }) =>
        generateInContextSummary({
          model: await summaryModel(),
          systemPrompt,
          messages,
          tools: mcpTools,
          hasPreviousSummary,
          contextLength,
          abortSignal,
          logFields: { agentId: agent.id, sessionId, provider },
        }),
      summarizeTranscript: async (transcript) =>
        createCompactionSummarizer({
          model: await summaryModel(),
          abortSignal,
        })(transcript),
      ...(usesStepPromptCache({ provider, anthropicNativeEndpoint }) && {
        promptCache: {
          provider,
          model: selectedModel,
          anthropicNativeEndpoint,
        },
      }),
    });
    // Gemini's image models return an image only when asked to, as in chat.
    const geminiImageOptions: Parameters<
      typeof streamText
    >[0]["providerOptions"] =
      provider === "gemini" && isGeminiImageGenerationModel(selectedModel)
        ? { google: { responseModalities: ["TEXT", "IMAGE"] } }
        : undefined;
    const invalidToolInput = createInvalidToolInputTracker();
    // Errors thrown by a tool's execute (an MCP timeout, an upstream 5xx)
    // reach toUIMessageStream's onError like stream errors do; tracking them
    // lets that handler return them as tool-level errors, as chat does,
    // instead of failing the run.
    const toolExecutionErrors = new Set<unknown>();
    const baseConfig = {
      model,
      system: systemPrompt,
      experimental_transform: invalidToolInput.transform,
      experimental_onToolCallFinish: (event: OnToolCallFinishEvent) => {
        if (!event.success) {
          toolExecutionErrors.add(event.error);
        }
      },
      // Omit tools for a model that can't take them (Gemini's image models),
      // as chat does, instead of letting the provider reject the turn. An
      // unknown capability is assumed supported.
      ...(modelRow?.supportsToolCalling !== false && { tools: mcpTools }),
      stopWhen: [
        stepCountIs(MAX_AGENT_STEPS),
        repeatCeilingStopCondition(repeatTracker),
      ],
      // Feeds the repeat ceiling the call shapes it cannot otherwise see: a
      // tool that is not in the tool list, and arguments that stay invalid
      // after repair, never reach an execute wrapper, so nothing fingerprints
      // them. Without this a model resending the same bad arguments loops
      // until the step limit.
      onStepFinish: (step: StepResult<ToolSet>) => {
        recordUnavailableToolCallStep(repeatTracker, step);
        repeatTracker.recordInvalidInputStep(step.toolCalls);
      },
      abortSignal,
      // A malformed tool call is a model mistake, not a caller mistake, so it
      // must not end the run. Headless surfaces (ChatOps, scheduled runs,
      // direct A2A) have no one to retry by hand, which makes recovering here
      // matter more than it does in chat.
      experimental_repairToolCall: createToolCallRepair({
        toolNames: Object.keys(mcpTools),
        logContext: { agentId: agent.id, sessionId },
        ...(abortSignal && { abortSignal }),
        // Its own interaction source, so a re-ask stays distinguishable from
        // the turn that provoked it.
        createRepairModel: async () => {
          await authorizeOAuthExecution();
          return authorizeModel(
            (
              await createLLMModelForAgent({
                organizationId,
                userId,
                agentId: agent.id,
                model: selectedModel,
                provider,
                sessionId,
                runId: params.usageRunId,
                source: "a2a:tool_call_repair",
                externalAgentId: delegationChain,
                agentLlmApiKeyId: llmApiKeyId,
                modelPoolId,
                autoRouterId,
                appaSubagentToken: params.appaSubagent?.token,
              })
            ).model,
          );
        },
      }),
      // Per-transport shape for the output budget resolved above.
      // - Native Ollama discards the top-level `maxOutputTokens` and reads the
      //   cap from `options.num_predict`, so it rides along in providerOptions.
      // OpenAI transport quirks, mirroring routes/chat/routes.ts:
      // - Responses-routed models keep maxOutputTokens (mapped to
      //   max_output_tokens) and run with store:false so the SDK resends the
      //   full conversation each turn instead of referencing server-stored
      //   items by id — references break on the stateless ChatGPT-subscription
      //   (Codex) backend.
      // - chat-completions models get the budget as max_completion_tokens
      //   instead: the SDK maps maxOutputTokens to the legacy max_tokens for
      //   model names its reasoning heuristic doesn't recognize (e.g. the bare
      //   `chat-latest` alias), and newer models reject max_tokens outright.
      ...(ollamaTurn
        ? {
            maxOutputTokens,
            providerOptions: ollamaTurn.providerOptions,
            // Carries the explicit-thinking marker to the fetch wrapper, which
            // strips it before the request leaves this process.
            ...(ollamaTurn.headers ? { headers: ollamaTurn.headers } : {}),
          }
        : provider === "openai" && !requiresOpenAiResponsesApi(selectedModel)
          ? {
              providerOptions: {
                openai: { maxCompletionTokens: maxOutputTokens },
              },
            }
          : {
              maxOutputTokens,
              ...(provider === "openai"
                ? {
                    providerOptions: {
                      openai: {
                        store: false,
                        ...(requestOpenAiReasoningSummary
                          ? { reasoningSummary: "auto" }
                          : {}),
                      },
                    },
                  }
                : {}),
            }),
      // No other branch above sets providerOptions for Gemini.
      ...(geminiImageOptions && { providerOptions: geminiImageOptions }),
      // Per-step context guard: cap oversized tool results and keep the
      // accumulated step history inside the model's context window, compacting
      // the older prefix into an LLM summary when it overflows. Overrides only
      // what each step sends to the model — the loop's own state (and the
      // persisted/streamed UIMessage) keeps the full tool outputs.
      prepareStep: async (step: Parameters<typeof stepContextGuard>[0]) => {
        await authorizeOAuthExecution();
        const prepared = await stepContextGuard(step);
        await authorizeOAuthExecution();
        return prepared;
      },
    };
    const currentTurn: { role: "user"; content: UserContent } | null =
      userContent !== null
        ? { role: "user", content: userContent }
        : currentTurnText.trim().length > 0
          ? { role: "user", content: currentTurnText }
          : null;
    const streamConfig: Parameters<typeof streamText>[0] =
      params.messages !== undefined
        ? {
            ...baseConfig,
            messages: currentTurn
              ? [...params.messages, currentTurn]
              : params.messages,
          }
        : currentTurn
          ? { ...baseConfig, messages: [currentTurn] }
          : { ...baseConfig, prompt: currentTurnText };

    let finalText: string;
    let usage: Awaited<ReturnType<typeof streamText>["usage"]>;
    let finishReason: Awaited<ReturnType<typeof streamText>["finishReason"]>;
    let responseUiMessage: UIMessage | undefined;
    // Captures the committed attempt's stream-level error (e.g. API billing
    // errors) so a generic NoOutputGeneratedError can surface the real cause.
    let getCapturedStreamError: () => unknown = () => undefined;
    try {
      const runStream = await runAgentStream({
        config: streamConfig,
        promptCache: {
          provider,
          model: selectedModel,
          anthropicNativeEndpoint,
        },
        recovery: {
          logContext: { agentId: agent.id, sessionId },
          ...(openAiReasoningSummaryKey !== null
            ? {
                onReasoningSummaryUnsupported: () =>
                  markOpenAiReasoningSummaryUnsupported(
                    openAiReasoningSummaryKey,
                  ),
              }
            : {}),
        },
      });
      const stream = runStream.result;
      getCapturedStreamError = runStream.getCapturedStreamError;
      const emitLiveSubagentToolCall =
        subagentToolStream && delegationToolCallId
          ? createLiveSubagentToolCallEmitter({
              bridge: subagentToolStream,
              parentToolCallId: delegationToolCallId,
            })
          : undefined;
      const liveImages = new LiveImageFilter();

      const uiMessageStreamConsumption = consumeReadableStream({
        stream: stream
          .toUIMessageStream<UIMessage>({
            originalMessages: params.originalUiMessages,
            generateMessageId: () => crypto.randomUUID(),
            onFinish: ({ responseMessage }) => {
              responseUiMessage = responseMessage;
            },
            onError: (error) => {
              // Arguments no repair could fix: the SDK already reports them to
              // the model as a tool error and continues, so this must not end
              // the run. Headless runs have no one to retry by hand.
              if (invalidToolInput.isInvalidToolInput(error)) {
                logger.info(
                  { agentId: agent.id, error: errorMessage(error) },
                  "Returning invalid tool input as tool-level error in A2A execution",
                );
                return errorMessage(error);
              }
              // a nonexistent-tool call is recoverable: the SDK already feeds the
              // tool-error back to the model and continues the loop, so return the
              // recovery text as the part's errorText instead of killing the run
              const unavailableToolError =
                getUnavailableToolErrorDetails(error);
              if (unavailableToolError) {
                logger.info(
                  { agentId: agent.id, unavailableToolError },
                  "Returning unavailable tool error as tool-level error in A2A execution",
                );
                return formatUnavailableToolErrorDetails(unavailableToolError);
              }
              // A tool's execute threw: the SDK already gave the model a
              // tool-error result and continues, so the run must go on. A
              // ProviderError (a subagent's model failed) is rethrown by the
              // delegation tool to fail this run, so it stays fatal.
              if (
                toolExecutionErrors.has(error) &&
                !(error instanceof ProviderError)
              ) {
                logger.info(
                  { agentId: agent.id, error: errorMessage(error) },
                  "Returning tool execution error as tool-level error in A2A execution",
                );
                return errorMessage(error);
              }
              logger.error(
                { agentId: agent.id, error },
                "Error stream.toUIMessageStream when parsing A2A execution response",
              );
              throw error;
            },
          })
          .pipeThrough(
            new TransformStream<UIMessageChunk, UIMessageChunk>({
              async transform(chunk, controller) {
                emitLiveSubagentToolCall?.(chunk);
                // A live view gets each drawn image once, like the reply.
                for (const live of liveImages.filter(chunk)) {
                  await params.onUiMessageChunk?.(live);
                }
                controller.enqueue(chunk);
              },
            }),
          ),
        onError: (error) => {
          logger.error(
            { agentId: agent.id, error },
            "Error consuming UI message stream for A2A execution response",
          );
          throw error;
        },
      });

      // Forward incremental text deltas to a streaming caller (A2A
      // SendStreamingMessage). This is a separate buffered accessor over the
      // same run — the AI SDK buffers each accessor independently, so draining
      // `textStream` here does not steal events from the toUIMessageStream merge
      // or the `.text`/`.usage`/`.finishReason` promises below. A failed forward
      // (e.g. the SSE client disconnected) must not abort the buffered run, so
      // each callback is guarded; the loop still drains the stream to
      // completion.
      const onTextDelta = params.onTextDelta;
      const textDeltaConsumption = onTextDelta
        ? (async () => {
            for await (const delta of stream.textStream) {
              try {
                onTextDelta(delta);
              } catch (error) {
                logger.debug(
                  { agentId: agent.id, error },
                  "Failed to forward A2A text delta (non-fatal)",
                );
              }
            }
          })()
        : Promise.resolve();

      // Wait for the stream to complete and get the final text.
      // When the underlying provider returns an error (e.g. 400 insufficient
      // credits), the stream produces zero steps and the AI SDK throws
      // NoOutputGeneratedError.  Re-throw with the real error message so callers
      // (and ultimately end-users) see what actually went wrong.
      [finalText, usage, finishReason] = await Promise.all([
        stream.text,
        stream.usage,
        stream.finishReason,
        uiMessageStreamConsumption,
        textDeltaConsumption,
      ]);

      if (!responseUiMessage) {
        // This should never happen
        throw new Error(
          "A2A execution failed: no response UIMessage generated",
        );
      }

      // Strip inline `<thinking>...</thinking>` text from the model's output at
      // this single A2A boundary, so every consumer (protocol reply, delegation
      // tool result, email, scheduled-run persistence) shares the invariant.
      // Text parts are stripped in place — an emptied part is kept (not removed)
      // so a thinking-only turn never collapses to a zero-part assistant message,
      // which some providers reject when the persisted history is replayed.
      // Structured `reasoning` parts are left untouched: the A2A protocol reply
      // excludes them (only text parts survive), and where they are surfaced
      // (the scheduled-run chat view) they render via the chat's reasoning UI,
      // exactly as interactive chat does — stripping them is out of scope here.
      const hadTextBeforeStrip = finalText.trim() !== "";
      finalText = stripThinkingBlocks(finalText);
      for (const part of responseUiMessage.parts) {
        if (part.type === "text") {
          part.text = stripThinkingBlocks(part.text);
        }
      }

      // Images the model drew become the user's files, delivered with the run.
      const images = await keepGeneratedImages({
        message: responseUiMessage,
        organizationId,
        userId,
        agentName: agent.name,
        runId: params.runId,
        sink: generatedImages,
      });
      // A delegating agent reads only this text, so say the image is on its way
      // rather than let it tell the person no image was made.
      if (images.length > 0 && parentDelegationChain) {
        finalText = [
          finalText.trim(),
          ...images.map(
            (image) =>
              `[The image ${image.filename} is attached to the reply for the person.]`,
          ),
        ]
          .filter(Boolean)
          .join("\n\n");
      }

      // Surface this run's tool calls on the caller's conversation, attributed
      // to the delegation call that invoked this agent. Nested delegations'
      // tool calls are emitted by their own runs (which share this bridge), so
      // the whole chain surfaces. The delegation tool's result is unaffected —
      // it stays the child's final text.
      if (subagentToolStream && delegationToolCallId) {
        emitSubagentToolCalls({
          bridge: subagentToolStream,
          parentToolCallId: delegationToolCallId,
          message: responseUiMessage,
        });
      }

      // The repeat-call ceiling stops the loop on a tool-call step, so the model
      // never took a turn to produce assistant text and `finalText` is empty.
      // Headless callers read only `text`, so surface why the run ended.
      if (
        finalText.trim() === "" &&
        repeatTracker.hasReachedTerminationCeiling()
      ) {
        finalText = REPEAT_CALL_TERMINATION_NOTICE;
      } else if (hadTextBeforeStrip && finalText.trim() === "") {
        // The whole textual answer was `<thinking>` and stripped to nothing.
        // Substitute the notice in both the headless `text` and the message so
        // the protocol reply / persistence (built from text parts) carries it.
        finalText = THINKING_ONLY_NOTICE;
        const firstTextPart = responseUiMessage.parts.find(
          (p) => p.type === "text",
        );
        if (firstTextPart?.type === "text") {
          firstTextPart.text = THINKING_ONLY_NOTICE;
        } else {
          responseUiMessage.parts.push({
            type: "text",
            text: THINKING_ONLY_NOTICE,
          });
        }
      }
    } catch (rawStreamError) {
      const streamError = asCancellation(rawStreamError, abortSignal);
      const rawCapturedStreamError = getCapturedStreamError();
      const capturedStreamError =
        rawCapturedStreamError === undefined
          ? undefined
          : asCancellation(rawCapturedStreamError, abortSignal);
      if (
        NoOutputGeneratedError.isInstance(streamError) &&
        capturedStreamError !== undefined
      ) {
        if (capturedStreamError instanceof SubagentProviderError) {
          throw capturedStreamError;
        }
        throw new ProviderError(
          mapProviderError(capturedStreamError, provider),
          { model: selectedModel },
        );
      }
      if (streamError instanceof SubagentProviderError) {
        throw streamError;
      }
      throw new ProviderError(mapProviderError(streamError, provider), {
        model: selectedModel,
      });
    }

    logger.info(
      {
        agentId: agent.id,
        provider,
        finishReason,
        usage,
        messageId: responseUiMessage.id,
      },
      "A2A execution finished",
    );

    return {
      messageId: responseUiMessage.id,
      text: finalText,
      finishReason: finishReason ?? "unknown",
      responseUiMessage,
      usage: usage
        ? {
            promptTokens: usage.inputTokens ?? 0,
            completionTokens: usage.outputTokens ?? 0,
            totalTokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
          }
        : undefined,
    };
  } finally {
    // Clean up browser tab BEFORE decrementing the tracker.
    // This ensures screenshots remain paused while the subagent's tab is
    // being closed, preventing the preview from capturing the wrong tab.
    await cleanupBrowserTab({
      agentId,
      userId,
      organizationId,
      isolationKey,
      isDirectExecutionOutsideConversation,
    });

    if (!isDirectExecutionOutsideConversation) {
      subagentRunTracker.decrement(isolationKey);
    }

    // The root headless execution owns its generated isolation scope; drop the
    // per-run sandbox state once the run (and its delegations) finished.
    if (isDirectExecutionOutsideConversation) {
      executionSandboxRegistry.release(isolationKey);
    }
  }
}

// ============================================================================
// Exported helper functions
// ============================================================================

/** Stages raw (non-DB) attachments into the agent's per-run sandbox. */
type StageAttachmentsFn = (
  attachments: A2AAttachment[],
) => Promise<StageResult[]>;

/** Team and organization tokens run as "system", which never gets a sandbox. */
type A2AAttachmentRejectionReason =
  | ChatUploadRejectionReason
  | "credential_has_no_sandbox"
  | "too_large_to_inline";

/**
 * Surface a child run's tool calls while it runs: each call when its input is
 * ready, again when it settles. The final-message pass in
 * {@link emitSubagentToolCalls} re-emits the terminal states afterwards.
 * @public — exported for testability
 */
export function createLiveSubagentToolCallEmitter(params: {
  bridge: SubagentToolStreamBridge;
  parentToolCallId: string;
}): (chunk: UIMessageChunk) => void {
  const { bridge, parentToolCallId } = params;
  const calls = new Map<string, { toolName: string; input: unknown }>();
  return (chunk) => {
    switch (chunk.type) {
      case "tool-input-error": {
        const call = { toolName: chunk.toolName, input: chunk.input };
        calls.set(chunk.toolCallId, call);
        bridge.emit({
          parentToolCallId,
          toolCallId: chunk.toolCallId,
          ...call,
          state: "output-error",
          errorText: chunk.errorText,
        });
        return;
      }
      case "tool-input-available": {
        const call = { toolName: chunk.toolName, input: chunk.input };
        calls.set(chunk.toolCallId, call);
        bridge.emit({
          parentToolCallId,
          toolCallId: chunk.toolCallId,
          ...call,
          state: "input-available",
        });
        return;
      }
      case "tool-output-available":
      case "tool-output-error": {
        const call = calls.get(chunk.toolCallId);
        if (!call) return;
        bridge.emit({
          parentToolCallId,
          toolCallId: chunk.toolCallId,
          ...call,
          ...(chunk.type === "tool-output-available"
            ? { state: "output-available", output: chunk.output }
            : { state: "output-error", errorText: chunk.errorText }),
        });
        return;
      }
    }
  };
}

/**
 * Emit one `data-subagent-tool-call` per tool part in a child run's final
 * message, attributed to the delegation call that invoked the child. The bridge
 * caps payloads and streams/collects each call. Skips non-tool parts (text,
 * reasoning, step markers). A nested delegation call (`agent__<slug>`) is itself
 * a tool part, so it surfaces here while its own children surface from the
 * nested run — the client re-nests them by id.
 * @public — exported for testability
 */
export function emitSubagentToolCalls(params: {
  bridge: SubagentToolStreamBridge;
  parentToolCallId: string;
  message: UIMessage;
}): void {
  const { bridge, parentToolCallId, message } = params;
  type ToolPart = {
    type?: string;
    toolCallId?: string;
    toolName?: string;
    state?: string;
    input?: unknown;
    output?: unknown;
    errorText?: string;
  };
  // Collapse to one entry per toolCallId, last-wins: a UIMessage normally holds
  // a single part per tool call in its terminal state, but if an earlier
  // (input-available) part and a later (output-available) part for the same id
  // both appear, the later terminal one must win so the surfaced card shows the
  // result/error rather than a perpetually-pending call.
  const byCallId = new Map<string, ToolPart>();
  for (const rawPart of message.parts ?? []) {
    const part = rawPart as ToolPart;
    const type = part.type;
    if (typeof type !== "string") {
      continue;
    }
    const isToolPart = type.startsWith("tool-") || type === "dynamic-tool";
    if (!isToolPart || typeof part.toolCallId !== "string") {
      continue;
    }
    byCallId.set(part.toolCallId, part);
  }

  for (const [toolCallId, part] of byCallId) {
    const type = part.type as string;
    const toolName =
      type === "dynamic-tool"
        ? (part.toolName ?? "unknown")
        : type.slice("tool-".length);
    bridge.emit({
      parentToolCallId,
      toolCallId,
      toolName,
      ...(part.input !== undefined ? { input: part.input } : {}),
      ...(part.state !== undefined ? { state: part.state } : {}),
      ...(part.output !== undefined ? { output: part.output } : {}),
      ...(part.errorText !== undefined ? { errorText: part.errorText } : {}),
    });
  }
}

/**
 * Build the current user turn's AI SDK content from a text message and optional
 * attachments, mirroring the chat-side attachment policy
 * (`chatUploadRejectionReason`):
 *   - images: kept inline, minus the tiny-broken-image filter, and — when a
 *     sandbox is available and the image fits the artifact limit — also staged
 *     into the sandbox so tools can use the bytes;
 *   - inlineable text ≤ {@link INLINE_TEXT_MAX_BYTES}: kept inline (decoded per
 *     provider by `prepareMessagesForProvider`);
 *   - other model-ingestible types (PDF, audio, video): kept inline up to
 *     `inlineByteLimit`; larger ones are treated as unreadable (staged or named);
 *   - anything else, when a sandbox is available and it fits the artifact limit:
 *     staged into the sandbox and referenced by a pointer in `note` so the model
 *     can read it with `run_command`;
 *   - the rest: named in `note` with the reason they could not be provided.
 *
 * Returns `content: null` when nothing survives inline, so the caller falls back
 * to a plain text turn carrying `note`.
 * @public — exported for testability
 */
export async function buildUserContent(
  message: string,
  attachments: A2AAttachment[] | undefined,
  opts: {
    provider: SupportedProvider;
    anthropicNativeEndpoint: boolean;
    ingestibleMimeTypes: Set<string>;
    /**
     * Largest decoded non-image attachment sent inline; see
     * `chatAttachmentInlineByteLimit`. Defaults to unbounded.
     */
    inlineByteLimit?: number;
    sandboxByteLimit?: number;
    stageAttachments?: StageAttachmentsFn;
    /** The caller's credential cannot have a sandbox, so `stageAttachments` is absent. */
    credentialHasNoSandbox?: boolean;
  },
): Promise<{
  content: UserContent | null;
  note: string;
  rejected: Array<{ name: string; reason: A2AAttachmentRejectionReason }>;
}> {
  // `A2AAttachment.contentType` is typed non-optional, but every value
  // originates from an external source (A2A protocol parts, chat-platform or
  // email uploads) and stays populated only because each ingestion path defaults
  // it — the A2A path in particular narrows an optional SDK `mediaType` through
  // an `as string` cast behind a co-located filter. Default a missing content
  // type once here so a slip at any of those sites can't crash the image/mime
  // classification below or emit a `data:undefined;base64,...` URL further down.
  const allAttachments = (attachments ?? []).map((att) =>
    att.contentType ? att : { ...att, contentType: "application/octet-stream" },
  );
  // A sandbox is usable iff the caller supplied a stager; deriving it here (vs a
  // separate flag) makes the "available but unstageable" state unrepresentable.
  const sandboxAvailable = opts.stageAttachments !== undefined;
  const sandboxByteLimit =
    opts.sandboxByteLimit ?? config.skillsSandbox.artifactBytesLimit;

  // Images are matched broadly by `image/*` and always kept (subject to the
  // tiny-broken-image filter), deliberately bypassing the mime classifier: a
  // model's readable set may omit a non-standard subtype (e.g. `image/jpg`) that
  // the provider still renders, so images are never rejected here.
  const imageAttachments = allAttachments.filter((a) =>
    a.contentType.startsWith("image/"),
  );
  const nonImageAttachments = allAttachments.filter(
    (a) => !a.contentType.startsWith("image/"),
  );

  // Filter out tiny images (broken inline references from email replies).
  const validImageAttachments = imageAttachments.filter(
    (a) => estimateAttachmentBytes(a) >= MIN_IMAGE_ATTACHMENT_SIZE,
  );
  const tinyImageAttachments = imageAttachments.filter(
    (a) => estimateAttachmentBytes(a) < MIN_IMAGE_ATTACHMENT_SIZE,
  );

  // Classify each non-image attachment with the shared policy, then split the
  // accepted ones into inline-now vs stage-into-sandbox.
  const inlineNonImage: A2AAttachment[] = [];
  const toStage: A2AAttachment[] = [];
  const rejected: Array<{
    att: A2AAttachment;
    reason: A2AAttachmentRejectionReason;
  }> = [];
  const inlineByteLimit = opts.inlineByteLimit ?? Number.POSITIVE_INFINITY;
  for (const att of nonImageAttachments) {
    const byteLength = estimateAttachmentBytes(att);
    // A readable file over the inline budget is handled like an unreadable
    // one: staged into the sandbox, or named in the note.
    const tooLargeToInline =
      byteLength > inlineByteLimit &&
      opts.ingestibleMimeTypes.has(att.contentType);
    const ingestibleMimeTypes = tooLargeToInline
      ? NO_INGESTIBLE_MIME_TYPES
      : opts.ingestibleMimeTypes;
    const reason = chatUploadRejectionReason({
      mimeType: att.contentType,
      byteLength,
      ingestibleMimeTypes,
      sandboxAvailable,
      sandboxByteLimit,
    });
    if (reason) {
      rejected.push({
        att,
        reason:
          opts.credentialHasNoSandbox && byteLength <= sandboxByteLimit
            ? "credential_has_no_sandbox"
            : tooLargeToInline && reason === "unsupported_type"
              ? "too_large_to_inline"
              : reason,
      });
    } else if (canInlineAttachment(att, ingestibleMimeTypes)) {
      inlineNonImage.push(att);
    } else {
      toStage.push(att);
    }
  }

  // Images stay inline (the model sees them) but are also copied into the
  // sandbox when one is usable, mirroring chat-UI auto-staging: an inline image
  // gives the model no bytes to act on, so without a sandbox copy it cannot hand
  // the picture to a tool (attach it to a post, upload it elsewhere, edit it).
  const imagesToStage = sandboxAvailable
    ? validImageAttachments.filter(
        (a) => estimateAttachmentBytes(a) <= sandboxByteLimit,
      )
    : [];

  // Stage the sandbox-bound attachments in one call (one sandbox resolution). A
  // creation/upload failure of a sandbox-only file surfaces as a note (no silent
  // drop) and the turn continues with whatever else survived; a failed image
  // copy needs no note because the image itself is still inline.
  const stagedPointers: Array<{ name: string; path: string }> = [];
  const stageFailed: A2AAttachment[] = [];
  const stageBatch = [...toStage, ...imagesToStage];
  if (stageBatch.length > 0) {
    const results = opts.stageAttachments
      ? await opts.stageAttachments(stageBatch)
      : stageBatch.map(() => ({ error: true as const }));
    results.forEach((result, i) => {
      const att = stageBatch[i];
      if ("path" in result) {
        stagedPointers.push({ name: att.name ?? "unnamed", path: result.path });
      } else if (i < toStage.length) {
        stageFailed.push(att);
      }
    });
  }

  const unprovidable = [
    ...tinyImageAttachments.map(describeAttachment),
    ...rejected.map(
      (r) => `${describeAttachment(r.att)} — ${rejectionText(r.reason)}`,
    ),
    ...stageFailed.map((a) => `${describeAttachment(a)} — could not be staged`),
  ];

  logger.debug(
    {
      inlined: validImageAttachments.length + inlineNonImage.length,
      staged: stagedPointers.length,
      rejected: rejected.length,
      tinyImages: tinyImageAttachments.length,
      stageFailed: stageFailed.length,
    },
    "[A2A] attachment policy outcome in buildUserContent",
  );

  let note = "";
  if (unprovidable.length > 0) {
    note += `\n\n[Note: This message also included ${unprovidable.length} attachment(s) that could not be processed: ${unprovidable.join(", ")}]`;
  }
  // Identical content dedupes to one upload (and one path) via `uploadFile`, so
  // collapse pointers by path to avoid naming the same staged file twice.
  const uniquePointers = [
    ...new Map(stagedPointers.map((p) => [p.path, p])).values(),
  ];
  if (uniquePointers.length > 0) {
    note += `\n\n[Note: ${uniquePointers.length} attachment(s) were placed in your sandbox: ${uniquePointers
      .map((p) => `"${p.name}" at ${p.path}`)
      .join(", ")}. Use the run_command tool to read or process them.]`;
  }

  const rejectedSummary = rejected.map((r) => ({
    name: r.att.name ?? "unnamed",
    reason: r.reason,
  }));
  const keptAttachments = [...validImageAttachments, ...inlineNonImage];
  if (keptAttachments.length === 0) {
    return { content: null, note, rejected: rejectedSummary };
  }

  // Hand the inline attachments to the chat provider-normalization pipeline as a
  // synthetic user message (data: URL file parts), so each provider's SDK
  // receives documents in the shape it accepts (Anthropic documents, decoded
  // text for OpenAI-compatible endpoints, etc.).
  const text = message + note;
  const userMessage: ChatMessage = {
    role: "user",
    parts: [
      ...(text.length > 0 ? [{ type: "text", text }] : []),
      ...keptAttachments.map((a) => ({
        type: "file",
        url: `data:${a.contentType};base64,${a.contentBase64}`,
        mediaType: a.contentType,
        filename: a.name,
      })),
    ],
  };

  const [preparedMessage] = prepareMessagesForProvider({
    messages: [userMessage],
    provider: opts.provider,
    anthropicNativeEndpoint: opts.anthropicNativeEndpoint,
  });
  const modelMessages = await convertToModelMessages([
    preparedMessage,
  ] as unknown as Omit<UIMessage, "id">[]);

  const content = (modelMessages[0]?.content ?? null) as UserContent | null;
  return { content, note, rejected: rejectedSummary };
}

// ============================================================================
// Internal helper functions
// ============================================================================

/** Estimate decoded byte size from base64 length: every 4 chars = 3 bytes. */
function estimateAttachmentBytes(att: A2AAttachment): number {
  return Math.ceil((att.contentBase64.length * 3) / 4);
}

function describeAttachment(att: A2AAttachment): string {
  return `${att.name ?? "unnamed"} (${att.contentType})`;
}

const NO_INGESTIBLE_MIME_TYPES: Set<string> = new Set();

/**
 * Whether an accepted non-image attachment is delivered inline (vs staged):
 * small inlineable text, or a non-text type the model ingests natively.
 */
function canInlineAttachment(
  att: A2AAttachment,
  ingestibleMimeTypes: Set<string>,
): boolean {
  if (isInlineableTextMimeType(att.contentType)) {
    return estimateAttachmentBytes(att) <= INLINE_TEXT_MAX_BYTES;
  }
  return ingestibleMimeTypes.has(att.contentType);
}

function rejectionText(reason: A2AAttachmentRejectionReason): string {
  switch (reason) {
    case "text_too_large":
      return "text too large to inline";
    case "too_large_for_sandbox":
      return "exceeds the sandbox size limit";
    // Unreachable here: A2A has no Files panel for its callers, so it never
    // opts into the file-storage fallback that produces this reason.
    case "too_large_to_store":
      return "too large to store";
    case "unsupported_type":
      return "type not supported by this model";
    case "too_large_to_inline":
      return "too large to send to the model";
    case "credential_has_no_sandbox":
      return "not readable inline, and this credential has no code sandbox to stage it in; use a service account API key";
  }
}

/**
 * Clean up browser tab state after A2A execution.
 * Closes the browser tab and optionally the MCP client.
 */
async function cleanupBrowserTab(params: {
  agentId: string;
  userId: string;
  organizationId: string;
  isolationKey: string;
  isDirectExecutionOutsideConversation: boolean;
}): Promise<void> {
  const {
    agentId,
    userId,
    organizationId,
    isolationKey,
    isDirectExecutionOutsideConversation,
  } = params;

  try {
    // Close the browser tab via the feature service
    const { browserStreamFeature } =
      await import("@/features/browser-stream/services/browser-stream.feature");

    if (browserStreamFeature.isEnabled()) {
      await browserStreamFeature.closeTab(agentId, isolationKey, {
        userId,
        organizationId,
      });
    }
  } catch (error) {
    logger.warn(
      { agentId, userId, isolationKey, error },
      "Failed to close browser tab during A2A cleanup (non-fatal)",
    );
  }

  // Close the subagent's cached MCP session so the Playwright pod cleans up
  // the browser context. This is needed for both direct and delegated calls
  // since each (agentId, conversationId) gets its own session.
  try {
    await mcpClient.closeAgentSession({
      catalogId: PLAYWRIGHT_MCP_CATALOG_ID,
      agentId,
      conversationId: isolationKey,
      userId,
    });
  } catch (error) {
    logger.warn(
      { agentId, userId, isolationKey, error },
      "Failed to close MCP session during A2A cleanup (non-fatal)",
    );
  }

  // Root executions own the MCP client, so close it to free the cache slot.
  // Delegated runs (chat or headless) share their parent's scope and keep the
  // client alive for reuse.
  if (isDirectExecutionOutsideConversation) {
    try {
      closeChatMcpClient(agentId, userId, isolationKey);
    } catch (error) {
      logger.warn(
        { agentId, userId, isolationKey, error },
        "Failed to close MCP client during A2A cleanup (non-fatal)",
      );
    }
  }
}

/**
 * `controller.abort(reason)` makes an in-flight stream reject with the reason
 * itself (ChatOps passes the bare string "superseded"), not an AbortError.
 * When the run's own signal fired and threw its reason, hand the mapper an
 * AbortError, so it maps a cancellation instead of reporting the reason as an
 * unknown provider error.
 */
function asCancellation(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted && error === signal.reason && !(error instanceof Error)) {
    return new DOMException(String(error), "AbortError");
  }
  return error;
}
