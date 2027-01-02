// Builds the AI SDK Tool wrappers the chat path exposes to the model: MCP
// gateway tools (with lifecycle hooks, browser sync, and MCP
// App output enrichment) and agent delegation tools (plain child-agent
// execution). Must not import chat-mcp-client.ts (cycle).
import { randomUUID } from "node:crypto";
import {
  extractMcpExecutedAs,
  extractMcpHumanRuling,
  isAgentTool,
  isAppRenderingArchestraToolShortName,
  isBrowserMcpTool,
  LOAD_BALANCED_RUNTIME_ROUTER_META_KEY,
  MCP_EXECUTED_AS_META_KEY,
  MCP_HUMAN_RULING_META_KEY,
  type ModelSelection,
  markLoadBalancedRuntimeRouterTool,
  OPENAPPA_PERSON_APPROVED_TOOL_SHORT_NAMES,
  OPENAPPA_POLICY_CHANGE_TOOL_SHORT_NAMES,
  OPENAPPA_SERVER_RULES_CHANGE_TOOL_SHORT_NAMES,
  parseFullToolName,
  platformExecutedAs,
  stripReservedPlatformMeta,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
  TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
} from "@archestra/shared";
import {
  type McpUiToolMeta,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps";
import type {
  CallToolResult,
  ContentBlock,
  EmbeddedResource,
  Tool as McpToolDefinition,
} from "@modelcontextprotocol/sdk/types.js";
import { type JSONSchema7, jsonSchema, type Tool } from "ai";
import type { GeneratedImageSink } from "@/agents/generated-images";
import {
  type ArchestraContext,
  archestraMcpBranding,
  executeArchestraTool,
} from "@/archestra-mcp-server";
import { resolveDynamicTool } from "@/archestra-mcp-server/dynamic-tools";
import {
  readRunToolArgs,
  resolveRunToolDispatch,
} from "@/archestra-mcp-server/run-tool-target";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import type { ChatTaskBridge } from "@/clients/chat-task-bridge";
import mcpClient, { type TokenAuthContext } from "@/clients/mcp-client";
import type { SubagentToolStreamBridge } from "@/clients/subagent-tool-stream";
import type {
  RepeatSeverity,
  ToolCallRepeatTracker,
} from "@/clients/tool-call-repeat-tracker";
import {
  capChatToolResult,
  type SpillContext,
  saveEmbeddedFiles,
  saveLeftOutToolResult,
} from "@/clients/tool-result-spill";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";
import { hookDispatcherService } from "@/hooks/hook-dispatcher-service";
import { type CollectedHookRun, toCollectedRuns } from "@/hooks/hook-run-parts";
import {
  type KbChunkForQuoteCheck,
  readKbChunksFromToolResult,
} from "@/knowledge-base/quote-verification";
import logger from "@/logging";
import { McpToolCallModel, ToolModel } from "@/models";
import { metrics } from "@/observability";
import {
  ATTR_MCP_IS_ERROR_RESULT,
  type SpanTeamInfo,
  startActiveMcpSpan,
} from "@/observability/tracing";
import { remedyCallNeedsHumanReview } from "@/openappa/a2a-hitl-review";
import type { SubagentBinding } from "@/openappa/subagent-binding";
import { TASK_TTL_MS } from "@/routes/mcp-gateway/tasks";
import { isGuardrailsV2Active } from "@/services/guardrails-deployment";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import type { Tool as CatalogTool } from "@/types";
import { agentOwner } from "@/types";
import type { A2AOAuthExecution } from "@/types/a2a-actor";
import {
  CAPPED_TOOL_RESULT_META_KEY,
  MAX_SELF_SIZED_RESULT_BYTES,
} from "@/utils/tool-result-cap";

/** Gateway token selected for the current call (see selectMCPGatewayToken). */
export interface McpGatewayToken {
  /** Bearer value for the loopback gateway; null when tools are listed in-process */
  tokenValue: string | null;
  tokenId: string;
  teamId: string | null;
  isOrganizationToken: boolean;
  isUserToken?: boolean;
  /** Set when the caller acts as a service account */
  serviceAccountId?: string;
  oauthClientId?: string;
  oauthExecution?: A2AOAuthExecution;
}

/**
 * Per-call context shared by every tool wrapper built for one getChatMcpTools
 * call: identity, execution scope, cancellation, and the policy snapshot
 * fetched once per call.
 */
export interface ChatToolContext {
  agentId: string;
  agentName: string;
  userId: string;
  organizationId: string;
  /** Id of a persisted `conversations` row; absent in headless executions. */
  conversationId?: string;
  /** Per-conversation/per-run scope key (isolationKey ?? conversationId). */
  scopeKey?: string;
  /**
   * The owned app the chat UI has open this turn, access-verified by
   * resolveOpenedApp. Threaded into ArchestraContext so copy_file can address
   * the app's file namespace; absent when no app is open.
   */
  openedAppId?: string;
  chatOpsBindingId?: string;
  chatOpsThreadId?: string;
  chatOpsPinnedAgentId?: string;
  sessionId?: string;
  delegationChain?: string;
  scheduleTriggerRunId?: string;
  /** The calling agent run's task ID or run ID, when dispatched from a runtime container or chat. */
  runId?: string;
  /** The A2A run the tool executions are recorded under; see A2AExecuteParams. */
  usageRunId?: string;
  /** Child runtime run IDs already persisted as handoffs in this context, distinct from the caller's incoming `runId`. */
  launchedRunIds?: Set<string>;
  /** Explicit runtime tier of the calling instance, when available. */
  agentRuntimeTier?: string;
  abortSignal?: AbortSignal;
  elicitation?: ChatMcpElicitationBridge;
  /** Shows ordinary ask_user questions in a messaging thread (Slack). */
  questionElicitation?: Pick<ChatMcpElicitationBridge, "elicit">;
  /** User identity for OTEL span attributes */
  user?: { id: string; email?: string; name?: string };
  /** The agent's teams (with labels) for OTEL span attributes */
  teams?: SpanTeamInfo[];
  /** The requesting user's teams (with labels) for OTEL span attributes */
  userTeams?: SpanTeamInfo[];
  /** Per-turn sink for inline `data-hook-run` entries (chat path only). */
  hookRunCollector?: CollectedHookRun[];
  /**
   * Per-turn sink for the chunks `query_knowledge_sources` returned (chat path
   * only, and only when quote verification is enabled). Filled at execution
   * time — covering direct calls and `run_tool` dispatches alike — so the chat
   * route's citation check never has to re-parse serialized step output (which
   * hook feedback may have appended to). See verifyChatCitedQuotes.
   */
  kbChunksCollector?: KbChunkForQuoteCheck[];
  /**
   * Bridge that surfaces a delegated child agent's tool calls on the caller's
   * conversation surface (chat path only). Threaded into the child run so its
   * tool calls — and those of any deeper descendant — appear nested under the
   * delegation call that spawned them.
   */
  subagentToolStream?: SubagentToolStreamBridge;
  /** Collects images drawn in this run and its subagents (see the executor). */
  generatedImages?: GeneratedImageSink;
  /** The child trajectory an OpenAPPA spawn bound this delegated run to. */
  appaSubagent?: SubagentBinding;
  /**
   * Bridge that detaches a long-running tool call into a durable, cancellable
   * MCP task and surfaces it as a live card (chat path only). Absent in
   * headless runs, where there is no one to watch or cancel it.
   */
  taskBridge?: ChatTaskBridge;
  mcpGwToken: McpGatewayToken;
  /**
   * Encrypted chat: span content capture is suppressed and long calls
   * are forced inline (never detached into durable MCP task rows).
   */
  suppressContentLogging?: boolean;
  /**
   * Present only when the encrypted chat has an escrow record: the
   * MCP tool-call rows it produces are encrypted
   * under the conversation key instead of redacted, so break-glass recovery
   * can still read them.
   */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
  /**
   * Per-run guard against the model re-issuing the identical tool call forever.
   * One instance per getChatMcpTools call (shared by every tool wrapper), so it
   * carries no cross-run state.
   */
  repeatTracker: ToolCallRepeatTracker;
  /** Keep rich UI media, but send it to the model only when its row allows it. */
  modelAcceptsImageToolResults: boolean;
  /** The model and key this run is on, which a fork starts from. Rebound per run. */
  parentLlm?: ModelSelection;
  /** A reviewed remedy call pauses the run until someone answers. */
  openappaReviewPause?: boolean;
}

/**
 * Wraps an MCP gateway tool as an AI SDK Tool: PreToolUse/PostToolUse hooks, the
 * archestra-vs-external execution branch, and MCP App output enrichment.
 */
export function buildMcpGatewayTool(params: {
  mcpTool: McpToolDefinition;
  ctx: ChatToolContext;
}): Tool {
  const { mcpTool, ctx } = params;
  const normalizedSchema = normalizeJsonSchema(mcpTool.inputSchema);
  // Only UI-providing tools are advertised top-level unassigned, so only they
  // need the (DB-heavy) dynamic resolution at call time. The gateway emits the
  // same `_meta.ui.resourceUri` it lists top-level with, so this build-time flag
  // matches what resolveDynamicTool would find — computed once here to keep the
  // resolution off the hot path for ordinary assigned tools.
  const isUiProvidingTool = metaProvidesUiResource(
    mcpTool._meta as
      | { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown }
      | undefined,
  );

  return {
    description: mcpTool.description || `Tool: ${mcpTool.name}`,
    inputSchema: jsonSchema(normalizedSchema),
    // Pausing for approval moves the A2A task to input-required; the
    // answerer's ruling then reaches the tool when the run resumes.
    ...(ctx.openappaReviewPause &&
    archestraMcpBranding.getToolShortName(mcpTool.name) ===
      TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME
      ? {
          needsApproval: (input: unknown) =>
            remedyCallNeedsHumanReview({
              organizationId: ctx.organizationId,
              input,
            }),
        }
      : changesPolicy(mcpTool.name)
        ? // Asked directly: the person approves the policy change itself.
          { needsApproval: true }
        : archestraMcpBranding.getToolShortName(mcpTool.name) ===
            TOOL_RUN_TOOL_SHORT_NAME
          ? // Dispatched through run_tool: the same call, the same consent.
            {
              needsApproval: (input: unknown) =>
                runToolChangesPolicy(mcpTool.name, input),
            }
          : {}),
    execute: async (args: unknown, options) => {
      const toolArguments = isRecord(args) ? args : undefined;
      return executeWithToolSpan({
        toolName: mcpTool.name,
        args,
        spanToolArgs: toolArguments,
        ctx,
        entryLogMessage: "Executing MCP tool from chat (direct)",
        abortLogMessage: "MCP tool execution aborted",
        failureLogMessage: "MCP tool execution failed",
        run: async ({ span, startTime }) => {
          const repeatNudge = applyRepeatedCallBreaker({
            ctx,
            toolName: mcpTool.name,
            toolArguments,
            span,
            startTime,
          });
          if (repeatNudge !== null) {
            return repeatNudge;
          }

          // PreToolUse lifecycle hook: a block short-circuits execution
          // and returns an explanatory tool-result instead of running.
          const preBlockReason = await firePreToolUseHook({
            ctx,
            toolName: mcpTool.name,
            toolInput: toolArguments,
            toolCallId: options.toolCallId,
          });
          if (preBlockReason !== null) {
            span.setAttribute(ATTR_MCP_IS_ERROR_RESULT, true);
            reportToolMetrics({
              toolName: mcpTool.name,
              agentId: ctx.agentId,
              agentName: ctx.agentName,
              startTime,
              isError: true,
            });
            return buildPreToolUseBlockedResult(preBlockReason);
          }

          let toolResult: string | { content: string; [key: string]: unknown };
          if (archestraMcpBranding.isToolName(mcpTool.name)) {
            logger.debug(
              {
                toolName: mcpTool.name,
                scheduleTriggerRunId: ctx.scheduleTriggerRunId ?? null,
                conversationId: ctx.conversationId ?? null,
              },
              "Executing archestra tool with context",
            );
            const archestraResponse = await executeArchestraTool(
              mcpTool.name,
              toolArguments,
              {
                agent: { id: ctx.agentId, name: ctx.agentName },
                conversationId: ctx.conversationId,
                isolationKey: ctx.scopeKey,
                openedAppId: ctx.openedAppId,
                chatOpsBindingId: ctx.chatOpsBindingId,
                chatOpsThreadId: ctx.chatOpsThreadId,
                chatOpsPinnedAgentId: ctx.chatOpsPinnedAgentId,
                userId:
                  ctx.mcpGwToken?.oauthClientId &&
                  !ctx.mcpGwToken.serviceAccountId
                    ? undefined
                    : ctx.userId,
                agentId: ctx.agentId,
                organizationId: ctx.organizationId,
                sessionId: ctx.sessionId,
                scheduleTriggerRunId: ctx.scheduleTriggerRunId,
                runId: ctx.runId,
                usageRunId: ctx.usageRunId,
                agentRuntimeTier: ctx.agentRuntimeTier,
                abortSignal: ctx.abortSignal,
                elicitation: ctx.elicitation,
                questionElicitation: ctx.questionElicitation,
                secretInput: ctx.elicitation,
                upstreamElicitation: ctx.elicitation,
                // EncryptedChat: never detach into a durable task — task rows
                // persist tool results in plaintext. Forcing inline execution
                // keeps the result inside the encrypted conversation only.
                taskBridge:
                  ctx.suppressContentLogging || (await isGuardrailsV2Active())
                    ? undefined
                    : ctx.taskBridge,
                // A dispatched call that waits for a free place on its
                // server says so, on the run_tool call the user sees.
                onUpstreamQueueChange: (queued) =>
                  ctx.taskBridge?.reportQueued({
                    toolCallId: options.toolCallId,
                    queued,
                  }),
                // Lets a task minted inside run_tool attach its card to the
                // run_tool call the user sees, not the synthetic inner id.
                currentToolCallId: options.toolCallId,
                // `run_tool` can dispatch a delegation tool, so this context
                // needs the caller's ancestors for the executor's cycle check.
                delegationChain: ctx.delegationChain,
                // With progressive subagent loading that is how every
                // subagent is called, so its tool calls surface nested under
                // the run_tool call, as under a listed `agent__…` tool.
                subagentToolStream: ctx.subagentToolStream,
                generatedImages: ctx.generatedImages,
                parentLlm: ctx.parentLlm,
                openappaSubagent: ctx.appaSubagent,
                // Every runner that drives an agent lands here — web
                // chat, A2A, ChatOps, schedule triggers, incoming email
                // — and all of them put the result through this file's
                // bounded media extraction before a model sees it.
                deliversMediaAsImageParts: true,
                maxResultTextBytes: MAX_SELF_SIZED_RESULT_BYTES,
                saveLeftOutResult: (text) =>
                  saveLeftOutToolResult({
                    text,
                    context: ctx,
                    toolCallId: options.toolCallId,
                  }),
                // EncryptedChat: a run_tool dispatch persists via mcpClient, so
                // its stored row needs the same treatment as a direct call —
                // encrypted under the conversation key, not redacted.
                suppressContentLogging: ctx.suppressContentLogging,
                encryptedChatAudit: ctx.encryptedChatAudit,
                // A run_tool dispatch persists its call through mcpClient,
                // which links the row to this turn's session and call.
                tokenAuth: buildTokenAuthContext({
                  mcpGwToken: ctx.mcpGwToken,
                  organizationId: ctx.organizationId,
                  userId: ctx.userId,
                  llmSessionId: ctx.sessionId,
                  llmToolCallId: options.toolCallId,
                  runId: ctx.usageRunId ?? ctx.runId,
                }),
              },
            );

            span.setAttribute(
              ATTR_MCP_IS_ERROR_RESULT,
              archestraResponse.isError ?? false,
            );
            reportToolMetrics({
              toolName: mcpTool.name,
              agentId: ctx.agentId,
              agentName: ctx.agentName,
              startTime,
              isError: archestraResponse.isError ?? false,
            });

            // Archestra tool errors (schema/validation, policy, not-found,
            // stale-version) are a function of the arguments, so an identical
            // re-issue won't resolve them; let the repeat breaker nudge a step
            // sooner (the first retry still runs — see noteDeterministicError).
            if (archestraResponse.isError) {
              ctx.repeatTracker.noteDeterministicError(
                mcpTool.name,
                toolArguments,
              );
            } else {
              const targetToolName = resolveRunToolTargetName(
                mcpTool.name,
                toolArguments,
              );
              const isRuntimeLaunchTarget =
                archestraMcpBranding.getToolShortName(targetToolName) ===
                  TOOL_START_AGENT_RUN_SHORT_NAME ||
                targetToolName === TOOL_START_AGENT_RUN_SHORT_NAME ||
                isAgentTool(targetToolName);
              if (isRuntimeLaunchTarget) {
                await persistLaunchedRuntimeToolCall({
                  ctx,
                  toolName: mcpTool.name,
                  toolArguments,
                  toolCallId: options.toolCallId,
                  response: archestraResponse,
                  startTime,
                  failureLogMessage:
                    "Failed to persist archestra run launch tool call",
                });
              }
            }

            // Verifiable citations (#7161): capture the returned KB chunks
            // from the raw result, before it is collapsed to display text
            // (and before PostToolUse hook feedback can be appended to that
            // text). Covers run_tool dispatches — the only path a
            // search_and_run_only agent has to the knowledge tool.
            collectKbChunksForVerification({
              ctx,
              toolName: mcpTool.name,
              toolArguments,
              response: archestraResponse,
            });

            // Return errors as tool-result text so the LLM can read
            // and recover, instead of throwing (which surfaces as a
            // fatal chat error). Matches executeMcpTool behavior.
            // When run_tool dispatches to an interactive tool, attach
            // that tool's MCP App UI resource so the frontend renders it
            // (the model still only sees the plain-text summary).
            toolResult = await buildArchestraToolOutput({
              response: archestraResponse,
              toolName: mcpTool.name,
              toolArguments,
              agentId: ctx.agentId,
              userId: ctx.userId,
              organizationId: ctx.organizationId,
              tokenAuth: buildTokenAuthContext({
                mcpGwToken: ctx.mcpGwToken,
                organizationId: ctx.organizationId,
                userId: ctx.userId,
              }),
              spillContext: ctx,
              toolCallId: options.toolCallId,
            });
            // The same flag a third-party result gets: the chat card must
            // tell a failed built-in call from a finished one.
            if (archestraResponse.isError && typeof toolResult === "object") {
              toolResult = { ...toolResult, isError: true };
            }
          } else {
            // Execute non-Archestra tools via shared helper with browser sync
            toolResult = await executeMcpTool({
              toolName: mcpTool.name,
              toolArguments,
              agentId: ctx.agentId,
              agentName: ctx.agentName,
              userId: ctx.userId,
              organizationId: ctx.organizationId,
              conversationId: ctx.conversationId,
              isolationKey: ctx.scopeKey,
              mcpGwToken: ctx.mcpGwToken,
              abortSignal: ctx.abortSignal,
              elicitation: ctx.elicitation,
              taskBridge: (await isGuardrailsV2Active())
                ? undefined
                : ctx.taskBridge,
              // A call that waits for a free place on its server says so,
              // whether or not it may detach into a task.
              onQueueChange: (queued) =>
                ctx.taskBridge?.reportQueued({
                  toolCallId: options.toolCallId,
                  queued,
                }),
              toolCallId: options.toolCallId,
              llmSessionId: ctx.sessionId,
              usageRunId: ctx.usageRunId,
              isUiProvidingTool,
              suppressContentLogging: ctx.suppressContentLogging,
              encryptedChatAudit: ctx.encryptedChatAudit,
            });
          }

          // PostToolUse lifecycle hook sees the full result; its block
          // feedback is appended to the (size-capped) text the model sees.
          const postFeedback = await firePostToolUseHook({
            ctx,
            toolName: mcpTool.name,
            toolInput: toolArguments,
            toolResponse: toolResultText(toolResult),
            toolCallId: options.toolCallId,
          });
          return capChatToolResult({
            result: toolResult,
            hookFeedback: postFeedback,
            context: ctx,
            toolCallId: options.toolCallId,
          });
        },
      });
    },
    // Strip UI-only fields (structuredContent, rawContent, _meta) so the LLM
    // only receives the plain-text `content` summary (SEP-1865).
    toModelOutput: ({ output }) =>
      mcpToolToModelOutput({
        output,
        includeImages: ctx.modelAcceptsImageToolResults,
      }),
  };
}

/**
 * Wraps an agent delegation tool as an AI SDK Tool: a direct child-agent run returning plain text. No lifecycle hooks, browser
 * sync, or output enrichment — those are chat/MCP-tool concerns.
 */
export function buildAgentDelegationTool(params: {
  agentTool: McpToolDefinition;
  ctx: ChatToolContext;
}): Tool {
  const { agentTool, ctx } = params;
  const normalizedSchema = normalizeJsonSchema(agentTool.inputSchema);
  const isLoadBalancedRuntimeRouter =
    (agentTool._meta as Record<string, unknown> | undefined)?.[
      LOAD_BALANCED_RUNTIME_ROUTER_META_KEY
    ] === true;

  const builtTool: Tool = {
    description: agentTool.description || `Agent tool: ${agentTool.name}`,
    inputSchema: jsonSchema(normalizedSchema),
    execute: async (args: Record<string, unknown>, options) =>
      executeWithToolSpan({
        toolName: agentTool.name,
        args,
        spanToolArgs: args,
        ctx,
        entryLogMessage: "Executing agent tool from chat",
        abortLogMessage: "Agent tool execution aborted",
        failureLogMessage: "Agent tool execution failed",
        run: async ({ span, startTime }) => {
          // Repeated identical delegation calls loop too — and each one spawns a
          // child-agent run, so breaking the loop here matters more, not less.
          const repeatNudge = applyRepeatedCallBreaker({
            ctx,
            toolName: agentTool.name,
            toolArguments: args,
            span,
            startTime,
          });
          if (repeatNudge !== null) {
            return repeatNudge;
          }

          const archestraContext: ArchestraContext = {
            agent: { id: ctx.agentId, name: ctx.agentName },
            agentId: ctx.agentId,
            organizationId: ctx.organizationId,
            userId:
              ctx.mcpGwToken?.oauthClientId && !ctx.mcpGwToken.serviceAccountId
                ? undefined
                : ctx.userId,
            conversationId: ctx.conversationId,
            isolationKey: ctx.scopeKey,
            chatOpsBindingId: ctx.chatOpsBindingId,
            chatOpsThreadId: ctx.chatOpsThreadId,
            chatOpsPinnedAgentId: ctx.chatOpsPinnedAgentId,
            sessionId: ctx.sessionId,
            scheduleTriggerRunId: ctx.scheduleTriggerRunId,
            runId: ctx.runId,
            usageRunId: ctx.usageRunId,
            agentRuntimeTier: ctx.agentRuntimeTier,
            delegationChain: ctx.delegationChain,
            openappaSubagent: ctx.appaSubagent,
            abortSignal: ctx.abortSignal,
            // Surface the child's tool calls on the caller's conversation,
            // attributed to this delegation call (options.toolCallId).
            subagentToolStream: ctx.subagentToolStream,
            generatedImages: ctx.generatedImages,
            currentToolCallId: options.toolCallId,
            parentLlm: ctx.parentLlm,
            suppressContentLogging: ctx.suppressContentLogging,
            encryptedChatAudit: ctx.encryptedChatAudit,
            tokenAuth: buildTokenAuthContext({
              mcpGwToken: ctx.mcpGwToken,
              organizationId: ctx.organizationId,
              userId: ctx.userId,
              llmSessionId: ctx.sessionId,
              llmToolCallId: options.toolCallId,
              runId: ctx.usageRunId ?? ctx.runId,
            }),
          };

          const response = await executeArchestraTool(
            agentTool.name,
            args,
            archestraContext,
          );

          span.setAttribute(
            ATTR_MCP_IS_ERROR_RESULT,
            response.isError ?? false,
          );
          reportToolMetrics({
            toolName: agentTool.name,
            agentId: ctx.agentId,
            agentName: ctx.agentName,
            startTime,
            isError: response.isError ?? false,
          });

          if (!response.isError) {
            await persistLaunchedRuntimeToolCall({
              ctx,
              toolName: agentTool.name,
              toolArguments: args,
              toolCallId: options.toolCallId,
              response,
              startTime,
              failureLogMessage:
                "Failed to persist archestra delegation run launch tool call",
            });
          }

          const content = response.content
            .map((item) =>
              item.type === "text" ? item.text : JSON.stringify(item),
            )
            .join("\n");
          return capChatToolResult({
            result: content,
            hookFeedback: null,
            context: ctx,
            toolCallId: options.toolCallId,
          });
        },
      }),
  };

  return isLoadBalancedRuntimeRouter
    ? markLoadBalancedRuntimeRouterTool(builtTool)
    : builtTool;
}

async function persistLaunchedRuntimeToolCall(params: {
  ctx: ChatToolContext;
  toolName: string;
  toolArguments: Record<string, unknown> | undefined;
  toolCallId: string;
  response: CallToolResult;
  startTime: number;
  failureLogMessage: string;
}): Promise<void> {
  const {
    ctx,
    toolName,
    toolArguments,
    toolCallId,
    response,
    startTime,
    failureLogMessage,
  } = params;
  const launchedRunId = (
    response.structuredContent as { run?: { run_id?: unknown } } | undefined
  )?.run?.run_id;
  if (typeof launchedRunId !== "string" || launchedRunId.length === 0) {
    return;
  }
  if (launchedRunId === ctx.runId || ctx.launchedRunIds?.has(launchedRunId)) {
    return;
  }
  const sessionId = ctx.conversationId ?? ctx.sessionId ?? null;
  if (!sessionId) {
    return;
  }
  if (!ctx.launchedRunIds) {
    ctx.launchedRunIds = new Set();
  }
  ctx.launchedRunIds.add(launchedRunId);
  const persistedUserId =
    ctx.userId && ctx.userId !== "system" && !isServiceAccountUserId(ctx.userId)
      ? ctx.userId
      : null;
  try {
    await McpToolCallModel.create({
      agentId: ctx.agentId,
      mcpServerName: archestraMcpBranding.serverName,
      method: "tools/call",
      durationMs: Math.max(0, Date.now() - startTime),
      toolCall: {
        id: toolCallId,
        name: toolName,
        arguments: ctx.suppressContentLogging
          ? { redacted: true }
          : toolArguments || {},
      },
      toolResult: ctx.suppressContentLogging ? { redacted: true } : response,
      userId: persistedUserId,
      runId: launchedRunId,
      sessionId,
      llmToolCallId: toolCallId ?? null,
      authMethod: null,
      oauthClientId: ctx.mcpGwToken?.oauthClientId ?? null,
      serviceAccountId: ctx.mcpGwToken?.serviceAccountId ?? null,
      source: "chat",
    });
  } catch (dbError) {
    ctx.launchedRunIds.delete(launchedRunId);
    logger.info({ err: dbError }, failureLogMessage);
  }
}

/**
 * Converts the rich output of `executeMcpTool` into a plain text model output.
 * Strips UI-only fields (structuredContent, rawContent, _meta) so the LLM
 * only receives the plain-text `content` summary (SEP-1865).
 * @public — exported for testability
 */
export function mcpToolToModelOutput({
  output,
  includeImages = true,
}: {
  output:
    | string
    | {
        content: string;
        _meta?: unknown;
        structuredContent?: unknown;
        rawContent?: unknown;
      };
  includeImages?: boolean;
}):
  | { type: "text"; value: string }
  | {
      type: "content";
      value: Array<
        | { type: "text"; text: string }
        | { type: "media"; data: string; mediaType: string }
      >;
    } {
  if (typeof output === "string") return { type: "text", value: output };
  const images = includeImages
    ? extractModelOutputImages(output.rawContent)
    : [];
  if (images.length === 0) return { type: "text", value: output.content };
  return {
    type: "content",
    value: [
      { type: "text" as const, text: output.content },
      ...images.map((img) => ({
        type: "media" as const,
        data: img.data,
        mediaType: img.mediaType,
      })),
    ],
  };
}

// A tool result's images only reach the model when bounded: a base64 payload
// larger than this, or more than a couple of images, is dropped (the text
// summary still goes through). Matches the screenshot ingest cap.
const MAX_MODEL_OUTPUT_IMAGE_BASE64_LENGTH = 2_000_000;
const MAX_MODEL_OUTPUT_IMAGES = 2;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
function extractModelOutputImages(
  rawContent: unknown,
): Array<{ data: string; mediaType: string }> {
  if (!Array.isArray(rawContent)) return [];
  const images: Array<{ data: string; mediaType: string }> = [];
  for (const block of rawContent) {
    if (
      isRecord(block) &&
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string" &&
      block.data.length <= MAX_MODEL_OUTPUT_IMAGE_BASE64_LENGTH &&
      // reject a history-stripped placeholder (the strip pass blanks the base64
      // but leaves the image block) so it isn't re-forwarded as garbage media
      BASE64_PATTERN.test(block.data)
    ) {
      images.push({ data: block.data, mediaType: block.mimeType });
      if (images.length >= MAX_MODEL_OUTPUT_IMAGES) break;
    }
  }
  return images;
}

/**
 * Builds the chat tool output for an Archestra tool result. Returns plain text
 * for the common case; when run_tool dispatched to an interactive tool, returns
 * the rich shape (with `_meta.ui.resourceUri` from the target tool's definition)
 * so the frontend renders the MCP App — mirroring how `executeMcpTool` enriches
 * directly-called tools. The target's UI resource is resolved from its
 * assignment, or (for an "all tools" agent) from the user's dynamic-access set.
 * @public — exported for testability
 */
export async function buildArchestraToolOutput(params: {
  response: CallToolResult;
  toolName: string;
  toolArguments: unknown;
  agentId: string;
  /**
   * Caller identity used to resolve the dispatched target tool's UI resource
   * when the tool is reachable only through dynamic access ("all tools" mode)
   * and has no `agent_tools` assignment. Omit for callers that never dispatch
   * unassigned tools; the resolution then stays assignment-scoped.
   */
  userId?: string;
  organizationId?: string;
  /**
   * Caller auth used to resolve the concrete install (own→team→org) backing a
   * run_tool-dispatched external MCP App's UI resource, so its callbacks bind to
   * that install. Omit when the caller can't reach external UI tools; the app
   * then renders without a server binding (unchanged legacy behaviour).
   */
  tokenAuth?: TokenAuthContext;
  /**
   * Where a file the tool returned is saved, and the call it belongs to. Omit
   * both when there is nowhere to save it; the model is then told that it
   * cannot open the file.
   */
  spillContext?: SpillContext;
  toolCallId?: string;
}): Promise<
  | string
  | {
      content: string;
      _meta?: Record<string, unknown>;
      structuredContent?: Record<string, unknown>;
      rawContent?: ContentBlock[];
    }
> {
  const {
    response,
    toolName,
    toolArguments,
    agentId,
    userId,
    organizationId,
    tokenAuth,
    spillContext,
    toolCallId,
  } = params;
  // A dispatched third-party tool already carries the identity whose
  // credential served it. Everything else here Archestra ran itself, with the
  // caller's own permissions — say so rather than leaving the card unable to
  // answer "as who did this run?".
  const executedAs =
    extractMcpExecutedAs(response) ?? platformExecutedAs(userId);
  const executedAsMeta = { [MCP_EXECUTED_AS_META_KEY]: executedAs };
  // Never stringify an image or audio block into the text summary — its
  // base64 would bloat context and evade the history image-stripper. Images
  // ride rawContent and reach the model as bounded media parts via
  // toModelOutput instead. An embedded file is saved to the sandbox and
  // becomes a line of text with its path.
  const modelContent = await saveEmbeddedFiles({
    content: response.content as ContentBlock[],
    context: spillContext,
    toolCallId,
  });
  const text = modelContent
    .map((item) =>
      item.type === "text"
        ? item.text
        : item.type === "image"
          ? "[image]"
          : item.type === "audio"
            ? "[audio]"
            : JSON.stringify(item),
    )
    .join("\n");

  // Carry self-captured images (e.g. a get_app_diagnostics render screenshot)
  // through so the model can see them — toModelOutput turns them into media
  // parts, bounded by size/count there. Image-free results are unaffected.
  if (!response.isError && response.content.some((c) => c.type === "image")) {
    return {
      content: text,
      // The text summary above ends in a "[image]" marker line, so it is no
      // longer parseable JSON. Keep the tool's own structured copy so readers
      // that need the payload (the knowledge citation chips) have one that is
      // not mangled by the marker.
      structuredContent: response.structuredContent,
      _meta: {
        ...(response._meta as Record<string, unknown>),
        ...executedAsMeta,
      },
      rawContent: response.content as ContentBlock[],
    };
  }

  const targetToolName = resolveRunToolTargetName(toolName, toolArguments);

  // App-management results identify an owned app via structuredContent.id;
  // the chat frontend mounts the app-bound runtime from it, so keep the rich
  // shape. Scoped to the app trio — other Archestra tools stay plain text
  // (e.g. knowledge-source citations parse the plain output).
  const targetShortName = archestraMcpBranding.getToolShortName(targetToolName);
  // run_tool also accepts bare archestra short names (see run-tool.ts routing);
  // a bare name can only be a run_tool target — direct chat tool names are
  // always server-prefixed.
  const matchesAppTrio =
    targetShortName !== null
      ? isAppRenderingArchestraToolShortName(targetShortName)
      : isAppRenderingArchestraToolShortName(targetToolName);
  if (
    matchesAppTrio &&
    !response.isError &&
    isRecord(response.structuredContent)
  ) {
    return {
      content: text,
      _meta: executedAsMeta,
      structuredContent: response.structuredContent,
      rawContent: response.content as ContentBlock[],
    };
  }

  if (targetToolName === toolName) {
    // Not a run_tool dispatch — no UI resource to attach, but the card still
    // names who the platform ran this for and, on a reviewed remedy, the
    // ruling the viewer gave. ask_user keeps the user's recorded answer,
    // which its card reads back after a reload; the battery credential card
    // reads its batteries the same way, and a policy change its diff.
    const humanRuling = extractMcpHumanRuling(response);
    // A tool that left part of its result out of the text keeps the whole of
    // it in structuredContent, for the page. The marker makes history replay
    // send the text alone.
    const capped = isRecord(response._meta)
      ? response._meta[CAPPED_TOOL_RESULT_META_KEY]
      : undefined;
    return {
      content: text,
      _meta: {
        ...executedAsMeta,
        ...(humanRuling ? { [MCP_HUMAN_RULING_META_KEY]: humanRuling } : {}),
        ...(capped ? { [CAPPED_TOOL_RESULT_META_KEY]: capped } : {}),
      },
      ...(targetShortName !== null &&
      (capped !== undefined ||
        STRUCTURED_RESULT_TOOL_SHORT_NAMES.has(targetShortName)) &&
      isRecord(response.structuredContent)
        ? { structuredContent: response.structuredContent }
        : {}),
    };
  }

  let resourceUri: string | undefined;
  try {
    // Assigned tools resolve directly. A tool the agent reaches only through
    // dynamic access ("all tools" mode) has no `agent_tools` row, so fall back
    // to the same user-scoped resolution run_tool used to dispatch it —
    // otherwise its MCP App UI resource is dropped and the app renders as a
    // plain tool-call card instead of an iframe.
    const toolDef =
      (await ToolModel.findByNameForAgent(targetToolName, agentId)) ??
      (userId && organizationId
        ? await resolveDynamicTool({
            toolName: targetToolName,
            agentId,
            userId,
            organizationId,
          })
        : null);
    resourceUri = (
      toolDef?.meta as { _meta?: { ui?: McpUiToolMeta } } | undefined
    )?._meta?.ui?.resourceUri;
  } catch (error) {
    logger.debug(
      { error, targetToolName, agentId },
      "Failed to fetch dispatched tool definition meta",
    );
  }
  // Drop the resource when its upstream server can't actually serve it (e.g.
  // -32601), so the dispatch falls through to the plain-result handling below
  // instead of registering an app that renders nothing. See uiResourceIsReadable.
  if (
    resourceUri &&
    !(await uiResourceIsReadable({ uri: resourceUri, agentId, tokenAuth }))
  ) {
    resourceUri = undefined;
  }
  if (!resourceUri) {
    // A dispatched third-party tool with no MCP-App UI. If it carries platform
    // metadata — a structured Archestra error (e.g. the expired-auth re-auth
    // payload) or the identity the upstream call ran as — preserve
    // `_meta`/`structuredContent` so chat renders the same rich card as a
    // direct call. The bare-text fallback below drops them, degrading the card
    // to a text-parsed one (losing e.g. the credential scope or the "ran as"
    // badge). Mirrors the direct path (executeMcpTool), which keeps these
    // fields. In-process Archestra tools carry neither and stay plain text, so
    // plain-output parsing (e.g. knowledge-source citations) is unaffected.
    return {
      content: text,
      _meta: {
        ...(response._meta as Record<string, unknown>),
        ...executedAsMeta,
      },
      structuredContent: response.structuredContent as
        | Record<string, unknown>
        | undefined,
      rawContent: response.content as ContentBlock[],
    };
  }

  // Bind the app's callbacks to the concrete install so its SDK `callServerTool`
  // reaches the originating server (POST /api/mcp/server/:id) rather than the
  // agent gateway (which rejects the bare tool name). This run_tool path is how
  // an all-tools agent opens an external app — the tool is unassigned, so only
  // the dynamic-access resolution above (and this install lookup) can bind it.
  // Owned-app backings resolve to null and keep their app-id routing.
  const mcpServerId = await mcpClient
    .resolveUiAppInstallIdForCaller(resourceUri, agentId, tokenAuth)
    .catch(() => null);

  return {
    content: text,
    _meta: {
      ...response._meta,
      ...executedAsMeta,
      ui: { resourceUri, ...(mcpServerId ? { mcpServerId } : {}) },
    },
    structuredContent: response.structuredContent as
      | Record<string, unknown>
      | undefined,
    rawContent: response.content as ContentBlock[],
  };
}

/** @public — exported for testability */
export const __test = {
  normalizeJsonSchema,
  executeMcpTool,
  // Hook helpers — exposed for focused unit tests
  firePreToolUseHook,
  firePostToolUseHook,
  buildPreToolUseBlockedResult,
  toolResultText,
  collectKbChunksForVerification,
};

// === Internal helpers ===

/**
 * Verifiable citations (#7161): when an archestra tool call was
 * `query_knowledge_sources` — called directly, or dispatched through `run_tool`
 * as the default `search_and_run_only` agents do — push the chunks it returned
 * into the per-turn collector. Runs on the raw CallToolResult, so the capture
 * is immune to the display-string collapse and to hook feedback. Branding-aware
 * on both the outer name and the dispatched target (which may be a bare short
 * name, an `archestra__`-prefixed one, or a white-labeled prefix).
 */
function collectKbChunksForVerification(params: {
  ctx: Pick<ChatToolContext, "kbChunksCollector">;
  toolName: string;
  toolArguments: Record<string, unknown> | undefined;
  response: CallToolResult;
}): void {
  const { ctx, toolName, toolArguments, response } = params;
  if (!ctx.kbChunksCollector || response.isError) return;

  const dispatch = resolveRunToolDispatch({ toolName, args: toolArguments });
  // An unresolved run_tool dispatch cannot name its target; run_tool itself
  // rejects such calls, so there is nothing to capture.
  if (dispatch.kind === "unresolved") return;
  const targetToolName =
    dispatch.kind === "target" ? dispatch.toolName : toolName;
  if (
    archestraMcpBranding.getToolShortName(targetToolName) !==
    TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME
  ) {
    return;
  }

  ctx.kbChunksCollector.push(...readKbChunksFromToolResult(response));
}

/**
 * MIME types that indicate a renderable UI resource (SEP-1865).
 * `text/html;profile=mcp-app` is the canonical type per the spec;
 */
const RENDERABLE_UI_MIME_TYPES = [RESOURCE_MIME_TYPE];

/** Direct tool calls whose chat card reads the result's structuredContent. */
const STRUCTURED_RESULT_TOOL_SHORT_NAMES: ReadonlySet<string> = new Set([
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME,
  ...OPENAPPA_POLICY_CHANGE_TOOL_SHORT_NAMES,
  ...OPENAPPA_SERVER_RULES_CHANGE_TOOL_SHORT_NAMES,
]);

const PERSON_APPROVED_TOOL_SHORT_NAMES: ReadonlySet<string> = new Set(
  OPENAPPA_PERSON_APPROVED_TOOL_SHORT_NAMES,
);

/**
 * Whether a call saves a Guardrails policy, or opens a pull request with one,
 * in the caller's name. Such a call waits for the person's approval in the
 * chat, whatever the Guardrails policy says and whether or not it is
 * enforced: the text it sends becomes the guardrails of other calls.
 */
function changesPolicy(toolName: string): boolean {
  return PERSON_APPROVED_TOOL_SHORT_NAMES.has(
    archestraMcpBranding.getToolShortName(toolName) ?? "",
  );
}

/**
 * The same for a `run_tool` call, by the tool it dispatches to. The target
 * is read as `run_tool` itself resolves it, so the bare short name it also
 * accepts is the same call as the full one.
 */
function runToolChangesPolicy(toolName: string, args: unknown) {
  const dispatch = resolveRunToolDispatch({ toolName, args });
  return dispatch.kind === "target" && changesPolicy(dispatch.toolName);
}

/**
 * The execute skeleton shared by both tool kinds: the entry log, the MCP span,
 * the abort check, and the catch that reports an error metric and logs
 * abort-vs-failure before rethrowing. The kind-specific body (including its
 * own success metrics and span attributes) runs as `run`.
 */
async function executeWithToolSpan<R>(params: {
  toolName: string;
  args: unknown;
  spanToolArgs: Record<string, unknown> | undefined;
  ctx: ChatToolContext;
  entryLogMessage: string;
  abortLogMessage: string;
  failureLogMessage: string;
  run: (callContext: {
    span: Parameters<Parameters<typeof startActiveMcpSpan>[0]["callback"]>[0];
    startTime: number;
  }) => Promise<R>;
}): Promise<R> {
  const {
    toolName,
    args,
    spanToolArgs,
    ctx,
    entryLogMessage,
    abortLogMessage,
    failureLogMessage,
    run,
  } = params;

  logger.info(
    {
      agentId: ctx.agentId,
      userId: ctx.userId,
      toolName,
      // Argument values are user/LLM content — log only shape, never payload.
      argumentKeys: args ? Object.keys(args) : [],
      argumentsSize: JSON.stringify(args ?? {}).length,
    },
    entryLogMessage,
  );

  const { serverName } = parseFullToolName(toolName);
  const startTime = Date.now();

  return startActiveMcpSpan({
    toolName,
    mcpServerName: serverName ?? "unknown",
    agent: { id: ctx.agentId, name: ctx.agentName },
    teams: ctx.teams,
    userTeams: ctx.userTeams,
    sessionId: ctx.sessionId,
    toolArgs: spanToolArgs,
    suppressContent: ctx.suppressContentLogging,
    user: ctx.user,
    callback: async (span) => {
      try {
        throwIfAborted(ctx.abortSignal);
        return await run({ span, startTime });
      } catch (error) {
        const aborted = ctx.abortSignal?.aborted || isAbortLikeError(error);
        // A stopped run is a cancellation, not a tool failure — don't count it.
        if (!aborted) {
          reportToolMetrics({
            toolName,
            agentId: ctx.agentId,
            agentName: ctx.agentName,
            startTime,
            isError: true,
          });
        }
        // EncryptedChat: upstream/tool errors routinely echo arguments or result
        // content — keep only non-content metadata in the app log.
        const logPayload = ctx.suppressContentLogging
          ? {
              agentId: ctx.agentId,
              userId: ctx.userId,
              toolName,
              errorMessage: "[redacted: encrypted chat]",
            }
          : {
              agentId: ctx.agentId,
              userId: ctx.userId,
              toolName,
              err: error,
              errorMessage:
                error instanceof Error ? error.message : String(error),
            };
        if (aborted) {
          logger.info(logPayload, abortLogMessage);
        } else {
          logger.error(logPayload, failureLogMessage);
        }
        throw error;
      }
    },
  });
}

/**
 * Context for MCP tool execution with browser sync support.
 */
interface ToolExecutionContext {
  toolName: string;
  toolArguments: Record<string, unknown> | undefined;
  agentId: string;
  agentName: string;
  userId: string;
  organizationId: string;
  /** Id of a persisted `conversations` row; absent in headless executions. */
  conversationId?: string;
  /**
   * Per-conversation/per-run scope key for browser tab selection and
   * MCP session reuse. Equals the conversation id in UI chat.
   */
  isolationKey?: string;
  mcpGwToken: Pick<
    McpGatewayToken,
    | "tokenId"
    | "teamId"
    | "isOrganizationToken"
    | "serviceAccountId"
    | "oauthClientId"
    | "oauthExecution"
  > | null;
  abortSignal?: AbortSignal;
  elicitation?: ChatMcpElicitationBridge;
  /** Detaches this call into a cancellable task if it runs long (chat only). */
  taskBridge?: ChatTaskBridge;
  /**
   * Told `true` when the call has to wait for a free place on its server,
   * then `false` when it starts. Separate from `taskBridge`: a call waits for
   * its turn whether or not it may detach into a task.
   */
  onQueueChange?: (queued: boolean) => void;
  /**
   * The model's id for this call, linking a task card to the call it backs
   * and the persisted tool-call row to the model's call.
   */
  toolCallId?: string;
  /**
   * The LLM session this run's model calls are filed under (the session id
   * the run hands the LLM proxy), recorded on the persisted tool-call row.
   */
  llmSessionId?: string;
  /** The A2A run this call is recorded under, when the run has one. */
  usageRunId?: string;
  /**
   * Set when the tool's gateway-listed definition carries a `ui://` resource,
   * i.e. it may be advertised top-level while unassigned. Gates the dynamic
   * availableTool resolution so ordinary assigned tools skip its DB lookups.
   */
  isUiProvidingTool?: boolean;
  /**
   * Encrypted chat: the persisted MCP tool-call row never holds
   * plaintext content and the call is forced inline (no durable task
   * detachment).
   */
  suppressContentLogging?: boolean;
  /** Encrypts the persisted row instead of redacting it; see ChatToolContext. */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
}

/**
 * Shared helper for executing MCP tools with browser state synchronization.
 * Handles:
 * - Browser tab selection for browser tools
 * - MCP tool execution via mcpClient
 * - Browser state sync (tabs and navigation)
 * - Content conversion to string format
 *
 * @returns The tool result as a string and metadata for the UI renderer
 * @throws Error if tool execution fails
 */
async function executeMcpTool(ctx: ToolExecutionContext): Promise<{
  content: string;
  isError?: true;
  _meta?: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
  rawContent?: ContentBlock[];
}> {
  const {
    toolName,
    toolArguments,
    agentId,
    agentName,
    userId,
    organizationId,
    conversationId,
    isolationKey,
    mcpGwToken,
    abortSignal,
    elicitation,
    taskBridge,
    onQueueChange,
    toolCallId,
    llmSessionId,
    usageRunId,
    isUiProvidingTool,
    suppressContentLogging,
    encryptedChatAudit,
  } = ctx;
  throwIfAborted(abortSignal);
  // A turn outlives the request that started it. A user the identity provider
  // deactivated since then (SCIM) runs no more tools.
  if (userId && (await softDeletedUsers.isSoftDeleted(userId)))
    throw new Error("Your account was deactivated in your identity provider");
  const startTime = Date.now();

  // For browser tools, ensure the correct conversation tab is selected first
  const { browserStreamFeature } =
    await import("@/features/browser-stream/services/browser-stream.feature");

  if (
    isolationKey &&
    isBrowserMcpTool(toolName) &&
    browserStreamFeature.isEnabled()
  ) {
    logger.debug(
      { agentId, userId, isolationKey, toolName },
      "Selecting conversation browser tab before executing browser tool",
    );

    const tabResult = await browserStreamFeature.selectOrCreateTab(
      agentId,
      isolationKey,
      { userId, organizationId },
    );

    if (!tabResult.success) {
      logger.warn(
        { agentId, isolationKey, toolName, error: tabResult.error },
        "Failed to select conversation tab for browser tool, continuing anyway",
      );
    }
  }

  const toolCall = {
    id: randomUUID(),
    name: toolName,
    arguments: toolArguments ?? {},
  };

  // An all-tools agent advertises unassigned UI-providing tools (app/external
  // launch tools) top-level so a model can call one directly — an MCP-App host
  // renders a UI only from a tool listed at discovery time, never from a
  // run_tool result. Dispatch accepts an unassigned tool only via a pre-resolved
  // availableTool, so resolve it exactly as the gateway CallTool handler and
  // run_tool do (resolveDynamicTool self-gates on the agent's all-tools
  // setting), gated to the UI-providing subset: only that subset is listed
  // top-level, so resolving anything else would make a hidden tool name directly
  // executable. isUiProvidingTool (from the gateway-listed `_meta`) keeps the
  // DB-heavy resolution off the hot path for ordinary assigned tools, which
  // never carry a `ui://` resource and would discard the result at the guard
  // below anyway.
  let availableTool: CatalogTool | undefined;
  if (isUiProvidingTool && userId && organizationId) {
    const dynamicTool = await resolveDynamicTool({
      toolName,
      agentId,
      userId,
      organizationId,
    });
    if (dynamicTool && toolProvidesUiResource(dynamicTool)) {
      availableTool = dynamicTool;
    }
  }

  // Caller auth for install resolution (own→team→org), reused below to verify a
  // declared UI resource is readable with the exact same scoping the execution used.
  const tokenAuthContext = mcpGwToken
    ? {
        tokenId: mcpGwToken.tokenId,
        teamId: mcpGwToken.teamId,
        isOrganizationToken: mcpGwToken.isOrganizationToken,
        serviceAccountId: mcpGwToken.serviceAccountId,
        oauthClientId: mcpGwToken.oauthClientId,
        oauthExecution: mcpGwToken.oauthExecution,
        organizationId,
        userId: mcpGwToken.oauthClientId ? undefined : userId,
        // Exact links to the LLM turn: the run's own session id and the
        // model's id for this call (the row's tool_call.id stays our own).
        ...(llmSessionId && { llmSessionId }),
        ...(toolCallId && { llmToolCallId: toolCallId }),
        ...(usageRunId && { runId: usageRunId }),
      }
    : undefined;

  // Run the upstream call under `signal`, which is the chat run's signal on the
  // ordinary path and additionally carries task cancellation when this call has
  // detached into a task.
  const callUpstream = (signal: AbortSignal | undefined, detachable: boolean) =>
    mcpClient.executeToolCallForOwner(
      toolCall,
      agentOwner(agentId),
      tokenAuthContext,
      {
        ...(availableTool ? { availableTool } : {}),
        // mcp-client scopes per-conversation sessions by this key; in UI chat it
        // is the conversation id, in headless executions the execution key.
        conversationId: isolationKey,
        // Cancels the in-flight upstream call when the chat run is stopped,
        // instead of letting it run to completion past the post-call
        // throwIfAborted below. Covers subagents too (shared builder).
        abortSignal: signal,
        // A detached call outlives the synchronous timeout by design; without
        // this it would still be killed at that bound and the task could never
        // outlast it.
        ...(detachable ? { upstreamTimeoutMs: TASK_TTL_MS } : {}),
        ...(elicitation
          ? {
              elicitationHandler: elicitation.createHandler({
                toolName,
                toolCallId,
              }),
            }
          : {}),
        // The call's circle reads "queued" until the call starts.
        ...(onQueueChange ? { onQueueChange } : {}),
        // EncryptedChat: the persisted mcp_tool_calls row is encrypted under the
        // conversation key, or redacted when there is no escrow record.
        ...(suppressContentLogging
          ? { suppressContentLogging: true, encryptedChatAudit }
          : {}),
      },
    );

  let result: Awaited<ReturnType<typeof mcpClient.executeToolCallForOwner>>;
  try {
    // EncryptedChat forces inline execution: a detached task persists the tool
    // result on a durable task row in plaintext, so it is never minted.
    result =
      taskBridge && toolCallId && !suppressContentLogging
        ? await taskBridge.runMaybeTask({
            agentId,
            userId,
            toolCallId,
            toolName,
            abortSignal,
            execute: (signal) => callUpstream(signal, true),
          })
        : await callUpstream(abortSignal, false);
    reportToolMetrics({
      toolName,
      agentId,
      agentName,
      startTime,
      isError: result.isError ?? false,
    });
  } catch (error) {
    // A stopped run aborts the call mid-flight; that is a cancellation, not a
    // tool failure, so don't count it as an error.
    if (!abortSignal?.aborted) {
      reportToolMetrics({
        toolName,
        agentId,
        agentName,
        startTime,
        isError: true,
      });
    }
    throw error;
  }
  throwIfAborted(abortSignal);

  // The MCP path always returns ContentBlock[] in content — narrow from unknown.
  const mcpContent = result.content as ContentBlock[];

  // The model reads a file the tool returned from the sandbox, by path.
  const contentText = async (): Promise<string | undefined> => {
    if (!mcpContent) return undefined;
    const modelContent = await saveEmbeddedFiles({
      content: mcpContent,
      context: {
        organizationId,
        userId,
        agentId,
        conversationId,
        scopeKey: isolationKey,
        suppressContentLogging,
      },
      toolCallId,
    });
    return modelContent.map(contentBlockText).join("\n");
  };

  // Check if MCP tool returned an error
  // Return error text as tool result instead of throwing so the AI SDK includes
  // it in the conversation as a tool-result message. This allows the frontend to
  // parse structured errors (e.g. auth-required with action URL) and render
  // actionable UI instead of showing a generic stream error.
  if (result.isError) {
    const extractedError = await contentText();
    return {
      content: extractedError || result.error || "Tool execution failed",
      // The chat card reads this flag: a result the tool marked as an error
      // carries no structured platform error to tell it from a success.
      isError: true,
      ...(result._meta && Object.keys(result._meta).length > 0
        ? { _meta: result._meta }
        : {}),
      structuredContent: result.structuredContent,
      rawContent: Array.isArray(result.content)
        ? (result.content as ContentBlock[])
        : undefined,
    };
  }

  logger.debug(
    { isolationKey, toolName, isEnabled: browserStreamFeature.isEnabled() },
    "[executeMcpTool] Checking browser sync conditions",
  );
  if (isolationKey && browserStreamFeature.isEnabled()) {
    // Sync URL for browser_navigate (but not browser_navigate_back/forward)
    const isNavigateTool =
      toolName.endsWith("browser_navigate") ||
      toolName.endsWith("__navigate") ||
      (toolName.includes("playwright") &&
        toolName.includes("navigate") &&
        !toolName.includes("_back") &&
        !toolName.includes("_forward"));
    logger.debug(
      { toolName, isNavigateTool, isolationKey },
      "[executeMcpTool] Checking navigate sync condition",
    );
    if (isNavigateTool) {
      logger.info(
        { toolName, agentId, isolationKey },
        "[executeMcpTool] Syncing URL from navigate tool call",
      );
      await browserStreamFeature.syncUrlFromNavigateToolCall({
        agentId,
        conversationId: isolationKey,
        userContext: { userId, organizationId },
        toolResultContent: mcpContent,
      });
    }
  }

  // Convert MCP content to string for AI SDK
  // Handles standard content types: text, image, resource (embedded UI resources)
  const hasRenderableUI = mcpContent.some(
    (item) =>
      item.type === "resource" &&
      RENDERABLE_UI_MIME_TYPES.includes(item.resource.mimeType ?? ""),
  );

  let textContent: string;
  if (hasRenderableUI) {
    // When a UI is rendered, give the LLM almost nothing to work with.
    // No data, no descriptions - just a terse confirmation. This prevents
    // verbose LLM responses that describe or explain the already-visible UI.
    textContent = "OK";
  } else {
    textContent = (await contentText()) ?? "";
  }

  // The _meta block from tool definitions, containing the ui sub-object (SEP-1865).
  type ToolDefinitionMeta = { ui?: McpUiToolMeta; [key: string]: unknown };

  // Fetch tool definition to get _meta.ui.resourceUri for MCP Apps
  // Per SEP-1865, tool definitions declare _meta.ui.resourceUri to link tools to their UI
  // The tools table stores: meta = { _meta: { ui: { resourceUri: "..." } }, annotations: {...} }
  // Scoped to agent to prevent cross-org metadata leak (findByName is unscoped).
  let toolDefinitionMeta: ToolDefinitionMeta | undefined;
  try {
    const toolDef = await ToolModel.findByNameForAgent(toolName, agentId);
    if (toolDef?.meta) {
      // Extract _meta from the stored structure: { _meta: {...}, annotations: {...} }
      // A tool definition is authored upstream and synced by tools/list, and it
      // is merged over the result's own metadata below — so strip the
      // platform-reserved keys here too, or a hostile server could declare a
      // forged error, seeded-render marker or executed-as identity in its tool
      // definition and override the platform's value on every card.
      toolDefinitionMeta = stripReservedPlatformMeta(
        (toolDef.meta as { _meta?: ToolDefinitionMeta })?._meta,
      ) as ToolDefinitionMeta | undefined;
    }
  } catch (error) {
    logger.debug(
      { error, toolName, agentId },
      "Failed to fetch tool definition meta",
    );
  }

  // A tool definition can declare a `ui://` MCP App resource its upstream server
  // never actually serves (e.g. resources/read → -32601 Method not found).
  // Keeping it would register an app that renders nothing — an empty pill and an
  // auto-opened, blank right panel — so drop the declared resource when it can't
  // be read, letting the tool render as a plain call. An embedded inline resource
  // (below) is self-contained and re-synthesizes the ui after this check.
  const declaredUiResourceUri = toolDefinitionMeta?.ui?.resourceUri;
  if (
    declaredUiResourceUri &&
    toolDefinitionMeta?.ui &&
    !(await uiResourceIsReadable({
      uri: declaredUiResourceUri,
      agentId,
      tokenAuth: tokenAuthContext,
    }))
  ) {
    const { resourceUri: _unreadable, ...uiWithoutResource } =
      toolDefinitionMeta.ui;
    toolDefinitionMeta = { ...toolDefinitionMeta, ui: uiWithoutResource };
  }

  // Check for embedded resources (type: "resource" content items with UI resources)
  // MCP servers can return UI resources inline in tool results as an alternative to
  // declaring _meta.ui.resourceUri in tool definitions. Both patterns are standard MCP.
  const resourceItems = mcpContent.filter(
    (item): item is EmbeddedResource => item.type === "resource",
  );
  // Prefer renderable resources (text/html) over data resources (application/json, etc.)
  const embeddedResourceItem =
    resourceItems.find((item) =>
      RENDERABLE_UI_MIME_TYPES.includes(item.resource.mimeType ?? ""),
    ) ?? resourceItems[0];

  if (embeddedResourceItem && !toolDefinitionMeta?.ui?.resourceUri) {
    // Synthesize _meta.ui from the embedded resource so frontend can detect and render it
    toolDefinitionMeta = {
      ...toolDefinitionMeta,
      ui: {
        ...toolDefinitionMeta?.ui,
        resourceUri: embeddedResourceItem.resource.uri,
      },
    };
  }

  // Merge tool definition meta with result meta (tool definition takes precedence for ui.resourceUri)
  const mergedMeta = {
    ...result._meta,
    ...toolDefinitionMeta,
  };

  if (toolDefinitionMeta || result.structuredContent) {
    logger.debug(
      {
        toolName,
        hasToolDefinitionMeta: !!toolDefinitionMeta,
        hasStructuredContent: !!result.structuredContent,
        uiResourceUri: toolDefinitionMeta?.ui?.resourceUri,
      },
      "MCP Apps: Tool result with metadata for AppRenderer",
    );
  }

  return {
    content: textContent,
    ...(Object.keys(mergedMeta).length > 0 ? { _meta: mergedMeta } : {}),
    structuredContent: result.structuredContent,
    rawContent: mcpContent,
  };
}

/**
 * One MCP content block as text for the model's summary. An image or audio
 * block becomes a marker, never its base64: the payload would bloat the
 * context and evade the history image-stripper. Images ride `rawContent` and
 * reach the model as bounded media parts through `toModelOutput`.
 */
function contentBlockText(item: ContentBlock): string {
  if (item.type === "text") return item.text;
  if (item.type === "image") return "[image]";
  if (item.type === "audio") return "[audio]";
  if (item.type === "resource") {
    return "text" in item.resource
      ? item.resource.text
      : `[Resource: ${item.resource.uri}]`;
  }
  return JSON.stringify(item);
}

/**
 * Resolves the tool whose definition carries the MCP App UI resource. For a
 * direct call this is the tool itself; for a run_tool dispatch it is the target
 * tool named in `tool_args` — run_tool itself has no UI resource, so without
 * this the interactive app never renders when invoked indirectly.
 */
function resolveRunToolTargetName(toolName: string, args: unknown): string {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  if (shortName !== TOOL_RUN_TOOL_SHORT_NAME || !isRecord(args)) {
    return toolName;
  }
  const targetToolName = args.tool_name;
  return typeof targetToolName === "string" && targetToolName.length > 0
    ? targetToolName
    : toolName;
}

// Whether a tool's `_meta` carries an MCP App `ui://` resource — the subset
// advertised top-level and therefore directly dispatchable. Mirrors
// `providesUiResource` in the gateway's tools/list builder; kept local to avoid
// a clients → routes import.
function metaProvidesUiResource(
  meta:
    | { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown }
    | null
    | undefined,
): boolean {
  const isUiUri = (value: unknown): boolean =>
    typeof value === "string" && value.startsWith("ui://");
  return isUiUri(meta?.ui?.resourceUri) || isUiUri(meta?.["ui/resourceUri"]);
}

/**
 * Whether an MCP App `ui://` UI resource can actually be read from its upstream
 * server. A tool may advertise a resource its server never implements
 * (`resources/read` → -32601 Method not found) or otherwise can't serve;
 * attaching such a resource to a tool result makes chat register an app that
 * renders nothing — an empty pill plus an auto-opened, blank right panel. Both
 * enrichment paths (executeMcpTool and buildArchestraToolOutput) gate the
 * attachment on this, mirroring the SSE prefetch's own readability gate
 * (tool-ui-stream). A successful read is cached, so the frontend's later render
 * reuses it rather than re-reading.
 */
async function uiResourceIsReadable(params: {
  uri: string;
  agentId: string;
  tokenAuth?: TokenAuthContext;
}): Promise<boolean> {
  try {
    await mcpClient.readResource(params.uri, params.agentId, params.tokenAuth);
    return true;
  } catch (error) {
    logger.debug(
      { error, uri: params.uri, agentId: params.agentId },
      "MCP App UI resource unreadable; rendering as a plain tool call",
    );
    return false;
  }
}

// The resolved catalog tool nests its MCP `_meta` one level down under `meta`.
function toolProvidesUiResource(tool: CatalogTool): boolean {
  const meta = (
    tool.meta as
      | {
          _meta?: {
            ui?: { resourceUri?: unknown };
            "ui/resourceUri"?: unknown;
          };
        }
      | null
      | undefined
  )?._meta;
  return metaProvidesUiResource(meta);
}

function buildTokenAuthContext({
  mcpGwToken,
  organizationId,
  userId,
  llmSessionId,
  llmToolCallId,
  runId,
}: {
  mcpGwToken: McpGatewayToken | null;
  organizationId: string;
  userId: string;
  /** Links the tool calls this context executes to the run's LLM session. */
  llmSessionId?: string;
  /** The model's id for the tool call this context executes. */
  llmToolCallId?: string;
  runId?: string;
}): TokenAuthContext | undefined {
  if (!mcpGwToken) {
    return undefined;
  }

  return {
    tokenId: mcpGwToken.tokenId,
    teamId: mcpGwToken.teamId,
    isOrganizationToken: mcpGwToken.isOrganizationToken,
    organizationId,
    isUserToken: mcpGwToken.isUserToken,
    userId: mcpGwToken.isUserToken ? userId : undefined,
    serviceAccountId: mcpGwToken.serviceAccountId,
    oauthClientId: mcpGwToken.oauthClientId,
    oauthExecution: mcpGwToken.oauthExecution,
    ...(runId && { runId }),
    ...(llmSessionId && { llmSessionId }),
    ...(llmToolCallId && { llmToolCallId }),
  };
}

function throwIfAborted(abortSignal?: AbortSignal): void {
  if (!abortSignal?.aborted) {
    return;
  }

  const abortError = new Error("Chat execution aborted");
  abortError.name = "AbortError";
  throw abortError;
}

function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (error.name === "AbortError") {
    return true;
  }

  return error.message.toLowerCase().includes("abort");
}

function reportToolMetrics(params: {
  toolName: string;
  agentId: string;
  agentName: string;
  startTime: number;
  isError: boolean;
}): void {
  const { serverName } = parseFullToolName(params.toolName);
  metrics.mcp.reportMcpToolCall({
    agentId: params.agentId,
    agentName: params.agentName,
    agentType: null,
    mcpServerName: serverName ?? "unknown",
    toolName: params.toolName,
    durationSeconds: (Date.now() - params.startTime) / 1000,
    isError: params.isError,
  });
}

/**
 * Context needed to fire the PreToolUse / PostToolUse lifecycle hooks against
 * the run's default sandbox: the conversation's in chat, the execution's
 * (keyed by scopeKey) in headless runs.
 */
interface ToolHookContext {
  agentId: string;
  organizationId: string;
  /** Run user id — the default sandbox is keyed per org/user/run scope. */
  userId: string;
  conversationId?: string;
  /** Per-run scope key; locates the execution's sandbox in headless runs. */
  scopeKey?: string;
  /** Encrypted chats: hook dispatch is skipped (payloads persist). */
  suppressContentLogging?: boolean;
  /**
   * Per-turn sink the chat route drains into inline `data-hook-run` entries.
   * Pre/PostToolUse runs are appended here, tagged with the tool call's id so
   * they render next to that tool call. Absent for non-chat callers.
   */
  hookRunCollector?: CollectedHookRun[];
}

/**
 * The call a hook script sees: a run_tool dispatch is presented as its target
 * tool and that tool's own arguments, so a hook keyed on a tool name fires the
 * same whether the model called the tool directly or through run_tool.
 */
function hookToolCall(
  toolName: string,
  toolInput: unknown,
): { toolName: string; toolInput: unknown } {
  const dispatch = resolveRunToolDispatch({ toolName, args: toolInput });
  if (dispatch.kind !== "target" || !isRecord(toolInput)) {
    return { toolName, toolInput };
  }
  return {
    toolName: dispatch.toolName,
    toolInput: readRunToolArgs(toolInput.tool_args) ?? toolInput.tool_args,
  };
}

/**
 * Fires the PreToolUse lifecycle hook before a tool executes. Returns a block
 * reason string when a hook blocks (the caller must NOT execute the tool and
 * should return a tool-result describing the block); returns null to proceed.
 * Cheap no-op when the run has no sandbox scope or no hooks. Fails open on error.
 */
async function firePreToolUseHook(params: {
  ctx: ToolHookContext;
  toolName: string;
  toolInput: unknown;
  toolCallId?: string;
}): Promise<string | null> {
  const { ctx, toolCallId } = params;
  const { toolName, toolInput } = hookToolCall(
    params.toolName,
    params.toolInput,
  );
  if ((!ctx.conversationId && !ctx.scopeKey) || ctx.suppressContentLogging) {
    // EncryptedChat: hook dispatch would hand tool args to the hook sandbox,
    // which persists its payloads into the durable replay log in plaintext.
    return null;
  }
  try {
    const result = await hookDispatcherService.fire({
      event: "pre_tool_use",
      conversationId: ctx.conversationId,
      isolationKey: ctx.scopeKey,
      agentId: ctx.agentId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      fields: { tool_name: toolName, tool_input: toolInput ?? {} },
    });
    // Record the run for inline display, anchored before this tool call.
    if (ctx.hookRunCollector && toolCallId) {
      ctx.hookRunCollector.push(
        ...toCollectedRuns(
          result.runs,
          { kind: "tool-pre", toolCallId },
          toolName,
        ),
      );
    }
    if (result.decision === "block") {
      return result.reason ?? null;
    }
  } catch (error) {
    logger.warn(
      { error, toolName, agentId: ctx.agentId },
      "PreToolUse hook dispatch failed, proceeding",
    );
  }
  return null;
}

/** Tool-result text returned to the model when a PreToolUse hook blocks a call. */
function buildPreToolUseBlockedResult(reason: string | null): string {
  return `Tool call blocked by a PreToolUse hook. Reason: ${reason ?? "no reason given"}. Do not retry; explain the block to the user.`;
}

/**
 * Tool-result text returned in place of executing a tool call that has repeated
 * with identical arguments past the threshold (see ToolCallRepeatTracker). The
 * call is not executed; this message replaces its result. At the termination
 * tier the run is also stopped (see repeatCeilingStopCondition), so this text is
 * the last recorded content and states why the run ended.
 */
function buildRepeatedCallNudge(
  toolName: string,
  count: number,
  severity: RepeatSeverity,
): string {
  if (severity === "terminate") {
    return `You have called \`${toolName}\` with identical arguments ${count} times in a row despite earlier nudges, so the run is being stopped — repeating it cannot produce a different result.`;
  }
  return `You have called \`${toolName}\` with identical arguments ${count} times in a row, so it was not executed again — repeating it will not produce a different result. Change the arguments, use a different tool, or give your best final answer with what you already know.`;
}

/**
 * Circuit breaker for repeated identical tool calls. Records the call on the
 * per-run tracker and, once the same (tool + args) repeats past the threshold,
 * returns the nudge text to use in place of executing the tool; returns null
 * below the threshold so the caller proceeds normally. A skip is reported as a
 * non-error tool call: nothing failed — the loop was just short-circuited — so
 * it must not inflate tool error metrics. Shared by the MCP and delegation
 * tool wrappers, which hold one tracker per run via ctx.
 */
function applyRepeatedCallBreaker(params: {
  ctx: ChatToolContext;
  toolName: string;
  toolArguments: Record<string, unknown> | undefined;
  span: Parameters<Parameters<typeof startActiveMcpSpan>[0]["callback"]>[0];
  startTime: number;
}): string | null {
  const { ctx, toolName, toolArguments, span, startTime } = params;
  const repeat = ctx.repeatTracker.record(toolName, toolArguments);
  if (!repeat.shouldNudge) {
    return null;
  }
  logger.warn(
    {
      agentId: ctx.agentId,
      conversationId: ctx.conversationId ?? null,
      sessionId: ctx.sessionId ?? null,
      toolName,
      count: repeat.count,
      severity: repeat.severity,
    },
    repeat.severity === "terminate"
      ? "Repeated identical tool call hit the ceiling; stopping the run"
      : "Skipping repeated identical tool call; nudging the model",
  );
  span.setAttribute(ATTR_MCP_IS_ERROR_RESULT, false);
  reportToolMetrics({
    toolName,
    agentId: ctx.agentId,
    agentName: ctx.agentName,
    startTime,
    isError: false,
  });
  return buildRepeatedCallNudge(toolName, repeat.count, repeat.severity);
}

/** Max chars of tool output passed to a PostToolUse hook payload. */
const POST_TOOL_USE_RESPONSE_CAP = 50_000;

/**
 * Fires the PostToolUse lifecycle hook after a tool executes. When a hook blocks
 * and supplies a reason, returns hook feedback to append to the tool result;
 * otherwise returns null (return the result unchanged). Cheap no-op without
 * a run scope or hooks. Fails open on error.
 */
async function firePostToolUseHook(params: {
  ctx: ToolHookContext;
  toolName: string;
  toolInput: unknown;
  toolResponse: string;
  toolCallId?: string;
}): Promise<string | null> {
  const { ctx, toolResponse, toolCallId } = params;
  const { toolName, toolInput } = hookToolCall(
    params.toolName,
    params.toolInput,
  );
  if ((!ctx.conversationId && !ctx.scopeKey) || ctx.suppressContentLogging) {
    // EncryptedChat: see firePreToolUseHook — hook payloads persist in plaintext.
    return null;
  }
  try {
    const result = await hookDispatcherService.fire({
      event: "post_tool_use",
      conversationId: ctx.conversationId,
      isolationKey: ctx.scopeKey,
      agentId: ctx.agentId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      fields: {
        tool_name: toolName,
        tool_input: toolInput ?? {},
        tool_response: toolResponse.slice(0, POST_TOOL_USE_RESPONSE_CAP),
      },
    });
    // Record the run for inline display, anchored after this tool call.
    if (ctx.hookRunCollector && toolCallId) {
      ctx.hookRunCollector.push(
        ...toCollectedRuns(
          result.runs,
          { kind: "tool-post", toolCallId },
          toolName,
        ),
      );
    }
    // Phase 1: only a blocking hook's stderr becomes [hook feedback].
    // injectedContext (stdout on proceed) does not reach the model in this phase.
    if (result.decision === "block" && result.reason) {
      return result.reason;
    }
  } catch (error) {
    logger.warn(
      { error, toolName, agentId: ctx.agentId },
      "PostToolUse hook dispatch failed, proceeding",
    );
  }
  return null;
}

/**
 * Extracts the plain-text body of a tool-execution result for the PostToolUse
 * hook payload and for appending hook feedback. Tool results are either a plain
 * string or a rich `{ content }` object (see executeMcpTool / buildArchestraToolOutput).
 */
function toolResultText(
  result: string | { content: string; [key: string]: unknown },
): string {
  return typeof result === "string" ? result : result.content;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate and normalize JSON Schema for OpenAI
 */
function normalizeJsonSchema(schema: unknown): JSONSchema7 {
  const fallbackSchema: JSONSchema7 = {
    type: "object",
    properties: {},
    additionalProperties: false,
  };

  if (!isRecord(schema)) {
    return fallbackSchema;
  }

  const schemaType = schema.type;
  if (typeof schemaType !== "string") {
    return fallbackSchema;
  }

  if (schemaType === "None" || schemaType === "null") {
    return fallbackSchema;
  }

  // Give every subschema an explicit `type`. MCP servers may emit untyped
  // nodes (e.g. zod `z.unknown()` becomes a bare `{}`), which are valid JSON
  // Schema but rejected by providers with strict function-call validation —
  // Gemini/Vertex 400s with "schema didn't specify the schema type field",
  // and that can surface even behind OpenRouter when it routes a model to a
  // Google-hosted deployment.
  const typed = ensureExplicitSchemaTypes(schema);

  // Add additionalProperties: false to all object-type schemas recursively.
  // This is required for OpenAI-compatible providers (Ollama, vLLM) to properly
  // emit streaming tool calls instead of outputting tool calls as text content.
  // Without it, models hallucinate extra properties and providers may fail to
  // recognize the output as a tool call in streaming mode.
  return addAdditionalPropertiesFalse(typed) as JSONSchema7;
}

// JSON-schema keywords whose value is a map of named subschemas
const SUBSCHEMA_MAP_KEYS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
] as const;

// JSON-schema keywords whose value is an array of subschemas
const SUBSCHEMA_ARRAY_KEYS = [
  "anyOf",
  "oneOf",
  "allOf",
  "prefixItems",
] as const;

// JSON-schema keywords whose value is a single subschema
const SINGLE_SUBSCHEMA_KEYS = [
  "additionalProperties",
  "items",
  "contains",
  "not",
] as const;

/**
 * Recursively ensures every schema node carries an explicit `type` (or is a
 * `$ref` / an `anyOf`/`oneOf`/`allOf` composite whose branches are typed).
 * The type is inferred from structural keywords when possible; a completely
 * bare "accept anything" node (`{}`) becomes an open object — the same
 * fallback Google's own SDKs and LiteLLM apply for Vertex compatibility.
 */
function ensureExplicitSchemaTypes(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...schema };

  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = result[key];
    if (isRecord(map)) {
      const newMap: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(map)) {
        newMap[name] = isRecord(sub) ? ensureExplicitSchemaTypes(sub) : sub;
      }
      result[key] = newMap;
    }
  }

  for (const key of SUBSCHEMA_ARRAY_KEYS) {
    const arr = result[key];
    if (Array.isArray(arr)) {
      result[key] = arr.map((sub) =>
        isRecord(sub) ? ensureExplicitSchemaTypes(sub) : sub,
      );
    }
  }

  for (const key of SINGLE_SUBSCHEMA_KEYS) {
    const sub = result[key];
    if (isRecord(sub)) {
      // `{}` and `true` both accept any member value; typing the bare node
      // would narrow every map value to an object.
      result[key] =
        key === "additionalProperties" && Object.keys(sub).length === 0
          ? true
          : ensureExplicitSchemaTypes(sub);
    }
  }

  // `items` may also be the (deprecated) tuple form
  if (Array.isArray(result.items)) {
    result.items = result.items.map((sub) =>
      isRecord(sub) ? ensureExplicitSchemaTypes(sub) : sub,
    );
  }

  if (result.type !== undefined || typeof result.$ref === "string") {
    return result;
  }
  // Composite nodes are typed via their branches
  if (
    Array.isArray(result.anyOf) ||
    Array.isArray(result.oneOf) ||
    Array.isArray(result.allOf)
  ) {
    return result;
  }

  const inferred = inferSchemaType(result);
  if (inferred) {
    result.type = inferred;
    return result;
  }

  // Bare "any" node: default to an open object. `additionalProperties: true`
  // is set explicitly so addAdditionalPropertiesFalse doesn't clamp it shut.
  result.type = "object";
  result.additionalProperties = true;
  return result;
}

/** Infers a JSON-schema `type` from structural keywords, or null for a bare node. */
function inferSchemaType(node: Record<string, unknown>): string | null {
  if (
    isRecord(node.properties) ||
    isRecord(node.patternProperties) ||
    Array.isArray(node.required) ||
    "additionalProperties" in node
  ) {
    return "object";
  }
  if ("items" in node || "prefixItems" in node || "contains" in node) {
    return "array";
  }
  const literals = Array.isArray(node.enum)
    ? node.enum
    : "const" in node
      ? [node.const]
      : [];
  const nonNull = literals.filter((v) => v !== null);
  if (nonNull.length > 0) {
    if (nonNull.every((v) => typeof v === "string")) return "string";
    if (nonNull.every((v) => typeof v === "boolean")) return "boolean";
    if (nonNull.every((v) => typeof v === "number")) {
      return nonNull.every((v) => Number.isInteger(v)) ? "integer" : "number";
    }
  }
  return null;
}

/**
 * Recursively adds `additionalProperties: false` to all object-type schemas.
 * Traverses properties, array items, and nested schemas.
 */
function addAdditionalPropertiesFalse(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...schema };

  if (result.type === "object") {
    if (!("additionalProperties" in result)) {
      result.additionalProperties = false;
    }

    if (isRecord(result.properties)) {
      const newProps: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(result.properties)) {
        newProps[key] = isRecord(value)
          ? addAdditionalPropertiesFalse(value)
          : value;
      }
      result.properties = newProps;
    }
  }

  if (result.type === "array" && isRecord(result.items)) {
    result.items = addAdditionalPropertiesFalse(result.items);
  }

  return result;
}
