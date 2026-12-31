import type { GeneratedImageSink } from "@/agents/generated-images";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import type { ChatTaskBridge } from "@/clients/chat-task-bridge";
import type { TokenAuthContext } from "@/clients/mcp-client";
import type { BuiltInFiles } from "@/clients/mcp-files/built-in-files";
import type { SubagentToolStreamBridge } from "@/clients/subagent-tool-stream";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";

/**
 * Context for the Archestra MCP server
 */
export interface ArchestraContext {
  openappaSession?: import("@/openappa/service").OpenAppaSession;
  /** Proxy-authenticated source of a runtime handoff, never client-selected. */
  openappaRuntimeCall?: {
    session: import("@/openappa/service").OpenAppaSession;
    toolCallId: string;
    spawn: boolean;
    /** Signed while enforcement was off; no policy ruled the call. */
    observed?: true;
    /** The spawn was released under a deferred return: its parent decides on the answer. */
    defersReturn?: true;
    /** The spawn was released under a void (`no_return`) contract: nothing crosses to the parent. */
    noReturn?: true;
  };
  /**
   * The child trajectory an OpenAPPA spawn bound this delegated run to, minted
   * by the delegation executor. A delegated run without one runs outside APPA.
   */
  openappaSubagent?: import("@/openappa/subagent-binding").SubagentBinding;
  agent: {
    id: string;
    name: string;
  };
  /**
   * Id of a persisted `conversations` row. Only ever a real conversation id —
   * tools may persist it as a foreign key. Absent in headless executions
   * (direct A2A, ChatOps, schedule triggers, incoming email).
   */
  conversationId?: string;
  /**
   * Opaque key scoping per-execution state (browser tabs, MCP client cache,
   * headless sandboxes). Equals `conversationId` in UI chat; a generated UUID
   * in headless executions. Never persist it as a conversation id.
   */
  isolationKey?: string;
  /** ChatOps channel binding ID for Slack/MS Teams-triggered executions */
  chatOpsBindingId?: string;
  /** ChatOps thread identifier for thread-scoped agent overrides */
  chatOpsThreadId?: string;
  /** Set when the ChatOps conversation is with a Slack bot pinned to this agent */
  chatOpsPinnedAgentId?: string;
  userId?: string;
  /** The ID of the current internal agent (for agent delegation tool lookup) */
  agentId?: string;
  /**
   * The app whose runtime made this call, set ONLY by the app-bound MCP proxy
   * (`POST /api/mcp/app/:appId`). The App Data Store tools key off this — never
   * off a tool argument — so an app can only touch its own data store.
   */
  appId?: string;
  /**
   * The owned app the chat's UI currently has open, set ONLY by the chat route
   * after `resolveOpenedApp` re-verified the viewer's access this turn. The
   * agent-side exchange tool (`copy_file`) keys its "app" side off this — never
   * off a tool argument — so an agent can only reach the namespace of the app
   * the user is actually looking at. Distinct from `appId`: that is "this call
   * IS the app runtime"; this is "the chat has an app open".
   */
  openedAppId?: string;
  /** The organization ID */
  organizationId?: string;
  /** Virtual API key ID used for the request */
  virtualKeyId?: string;
  /** Token authentication context */
  tokenAuth?: TokenAuthContext;
  /** Session ID for grouping related LLM requests in logs */
  sessionId?: string;
  /**
   * Delegation chain of agent IDs (colon-separated).
   * Used to track the path of delegated agent calls.
   * E.g., "agentA:agentB" means agentA delegated to agentB.
   */
  delegationChain?: string;
  /** The model and key the calling run is on, which `agent__self` forks start from. */
  parentLlm?: import("@archestra/shared").ModelSelection;
  /** Schedule trigger run ID — identifies the scheduled run this execution belongs to */
  scheduleTriggerRunId?: string;
  /**
   * Set when the call arrived through the MCP gateway (`/v1/mcp/<agentId>`)
   * from an outside MCP client or a runtime container, rather than from the
   * agent's own model inside Archestra (a chat, a mention, a schedule).
   */
  mcpGatewayCall?: true;
  /** The calling agent run's task ID or run ID, when dispatched from a runtime container. */
  runId?: string;
  /** The A2A run a delegated subagent's usage is recorded under; see A2AExecuteParams. */
  usageRunId?: string;
  /** Explicit runtime tier of the calling instance, when available. */
  agentRuntimeTier?: string;
  /** Optional cancellation signal from parent chat/tool execution */
  abortSignal?: AbortSignal;
  /**
   * Bridge for asking the user a structured question mid-execution. Chat
   * attaches the stream round-trip; the MCP gateway attaches native
   * `elicitation/create` (or MRTR Input Required). Absent in headless
   * executions, where a built-in tool must degrade to a typed `no_viewer`
   * outcome rather than block.
   */
  elicitation?: Pick<ChatMcpElicitationBridge, "elicit">;
  /**
   * Shows an ordinary ask_user question where no chat form exists, such as
   * buttons in a Slack thread. Never used for guardrail reviews, which keep
   * their own approval flow there.
   */
  questionElicitation?: Pick<ChatMcpElicitationBridge, "elicit">;
  /**
   * The chat UI's own question bridge, set only when the Archestra chat runs
   * the tool in-process. It renders dialogs no MCP client has, such as the
   * masked input of request_secret, so tools that need one refuse without it.
   */
  secretInput?: Pick<ChatMcpElicitationBridge, "elicit">;
  /**
   * The client shows a form's message as one paragraph and cannot be handed
   * assistant text (Cursor). A guardrail review then asks with a short form
   * that offers Inspect, and returns the complete review as the asking
   * tool's result.
   */
  inspectableReviewForm?: boolean;
  /**
   * Answers `elicitation/create` from an upstream MCP server that run_tool
   * dispatches to, as a direct chat call would. Absent where no viewer can
   * answer.
   */
  upstreamElicitation?: Pick<ChatMcpElicitationBridge, "createHandler">;
  /**
   * Bridge that surfaces a delegated child agent's tool calls on the caller's
   * conversation surface. Present only when a chat stream is driving the call;
   * absent in headless executions (no conversation surface to render onto). One
   * instance is shared down the delegation chain so nested calls surface too.
   */
  subagentToolStream?: SubagentToolStreamBridge;
  /**
   * Collects images a model draws in this run and in every subagent it
   * delegates to. One instance is shared down the delegation chain.
   */
  generatedImages?: GeneratedImageSink;
  /**
   * Bridge that detaches a long-running dispatched call into a durable,
   * cancellable task. Matters most for `run_tool`: in `search_and_run_only`
   * mode every third-party tool call arrives through it, so without this the
   * agents most likely to call a slow tool would be the ones that never got a
   * task. Absent in headless executions, where nobody is watching.
   */
  taskBridge?: ChatTaskBridge;
  /**
   * Told `true` when a call `run_tool` dispatched has to wait for a free place
   * on its server, then `false` when it starts, so its circle in the chat
   * reads "queued" in between. Separate from `taskBridge`: a call waits for
   * its turn whether or not it may detach into a task.
   */
  onUpstreamQueueChange?: (queued: boolean) => void;
  /**
   * MRTR context for multi-round tool requests (human-in-the-loop elicitation).
   */
  mrtr?: {
    enabled: boolean;
    inputResponses?: Record<string, unknown>;
    clientCapabilities?: unknown;
    round?: number;
  };
  /**
   * Files sent to a built-in tool under the MCP File Uploads extension. Set
   * only by the MCP gateway; absent elsewhere (chat, apps), where a tool's
   * file argument cannot arrive and is refused.
   */
  files?: BuiltInFiles;
  /**
   * The host-issued id of the tool call currently executing. Set on the
   * delegation path so the child's surfaced tool calls can be attributed to
   * the delegation call (`agent__<slug>`) that spawned them, and on the
   * `run_tool` path so a task card attaches to the call the user can actually
   * see. OpenAPPA uses it as a durable remedy-receipt key only when supplied
   * by Chat's provider call or external MCP's bounded logical-call metadata.
   * JSON-RPC request ids and ordinary MCP arguments are never valid values.
   */
  currentToolCallId?: string;
  /**
   * Encrypted chat: any real tool dispatch made on behalf of this call
   * (e.g. `run_tool` reaching mcpClient) must not persist its content in the
   * clear.
   */
  suppressContentLogging?: boolean;
  /**
   * The conversation key for that dispatch, when one is available. Present, the
   * dispatched row is encrypted under it like any other encrypted-chat audit row;
   * absent, `suppressContentLogging` alone makes it fall back to redaction.
   * Without this a dispatched call is the one encrypted-chat tool call that loses
   * its content permanently.
   */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
  /**
   * The caller feeds this tool result to a model through the chat tool
   * pipeline, which bounds, strips and persists inline images
   * (`chat-tool-builder.ts` for the model-bound copy,
   * `strip-images-from-messages.ts` for the persisted one).
   *
   * Only such a caller may be handed binary payloads as MCP image parts. Raw
   * MCP/API surfaces — the gateway serving an external client, the app proxy —
   * hand a tool result back verbatim with none of that machinery, so for them a
   * payload must stay where it has always been: inside the JSON, as the data
   * URL the chunk is stored as. Optional and read as false when absent, so a
   * new call site is image-free until it opts in deliberately.
   */
  deliversMediaAsImageParts?: boolean;
  /**
   * The most UTF-8 bytes of result text the caller passes on; it cuts the rest
   * off. A tool that returns a ranked list can leave out whole items to fit.
   * Absent when the caller hands the result back whole, as the gateway does.
   */
  maxResultTextBytes?: number;
  /**
   * Saves what a tool leaves out to fit `maxResultTextBytes` where the model
   * can read it with the sandbox command tool, and returns the path. Null when
   * nothing could be saved. Absent with `maxResultTextBytes`.
   */
  saveLeftOutResult?: (text: string) => Promise<string | null>;
}
