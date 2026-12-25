import { z } from "zod";

/**
 * MCP Logs defaults
 */
export const MCP_DEFAULT_LOG_LINES = 500;

/**
 * WebSocket Message Payload Schemas (Client -> Server)
 */

// Browser stream payloads
const SubscribeBrowserStreamPayloadSchema = z.object({
  conversationId: z.string().uuid(),
  // Deprecated: tabIndex was derived from chat list ordering and is ignored.
  tabIndex: z.number().int().min(0).optional(),
  // Viewport dimensions for screenshots - frontend sends container size
  viewportWidth: z.number().int().min(100).max(2000).optional(),
  viewportHeight: z.number().int().min(100).max(2000).optional(),
  // Initial URL to navigate to (for new conversations created from URL bar)
  initialUrl: z.string().url().optional(),
});

const UnsubscribeBrowserStreamPayloadSchema = z.object({
  conversationId: z.string().uuid(),
});

const BrowserNavigatePayloadSchema = z.object({
  conversationId: z.string().uuid(),
  url: z.string().url(),
});

const BrowserClickPayloadSchema = z.object({
  conversationId: z.string().uuid(),
  // Either element ref OR coordinates
  element: z.string().optional(), // Element ref like "e123" from snapshot
  x: z.number().optional(), // X coordinate for click
  y: z.number().optional(), // Y coordinate for click
});

const BrowserTypePayloadSchema = z.object({
  conversationId: z.string().uuid(),
  text: z.string(),
  element: z.string().optional(), // Optional element ref to focus first
});

const BrowserPressKeyPayloadSchema = z.object({
  conversationId: z.string().uuid(),
  key: z.string(), // Key name like "Enter", "Tab", "ArrowDown", "PageDown"
});

const BrowserScrollPayloadSchema = z.object({
  conversationId: z.string().uuid(),
  // Pointer position in viewport coordinates; the page under it scrolls
  x: z.number().finite().min(0).max(10_000),
  y: z.number().finite().min(0).max(10_000),
  deltaX: z.number().finite().min(-10_000).max(10_000),
  deltaY: z.number().finite().min(-10_000).max(10_000),
});

const BrowserGetSnapshotPayloadSchema = z.object({
  conversationId: z.string().uuid(),
});

const BrowserNavigateBackPayloadSchema = z.object({
  conversationId: z.string().uuid(),
});

const BrowserSetZoomPayloadSchema = z.object({
  conversationId: z.string().uuid(),
  zoomPercent: z.number().min(10).max(200), // Zoom percentage (10% to 200%)
});

// MCP Server Logs payloads
const SubscribeMcpLogsPayloadSchema = z.object({
  serverId: z.string().uuid(),
  lines: z.number().int().min(1).max(10000).default(MCP_DEFAULT_LOG_LINES), // Number of initial lines to fetch
});

const UnsubscribeMcpLogsPayloadSchema = z.object({
  serverId: z.string().uuid(),
});

// MCP Exec payloads
const SubscribeMcpExecPayloadSchema = z.object({
  serverId: z.string().uuid(),
});
const UnsubscribeMcpExecPayloadSchema = z.object({
  serverId: z.string().uuid(),
});
const McpExecInputPayloadSchema = z.object({
  serverId: z.string().uuid(),
  data: z.string(),
});
const McpExecResizePayloadSchema = z.object({
  serverId: z.string().uuid(),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
});

// Agent run attach: the same shape as the MCP exec conversation, keyed by run.
const AgentRunIdPayloadSchema = z.object({
  runId: z.string().uuid(),
});
const AgentRunAttachInputPayloadSchema = z.object({
  runId: z.string().uuid(),
  data: z.string(),
});
const AgentRunAttachResizePayloadSchema = z.object({
  runId: z.string().uuid(),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
});
const SubscribeAgentRunLogsPayloadSchema = z.object({
  includeSessionHistory: z.boolean().optional(),
  runId: z.string().uuid(),
  lines: z.number().int().min(1).max(10_000).optional(),
  /**
   * For an ended run with a complete recording: send only about this many of
   * its last bytes, leaving out earlier turns (see `omittedBytes`).
   */
  tailBytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(64 * 1024 * 1024)
    .optional(),
});

// MCP Deployment Status payloads
const SubscribeMcpDeploymentStatusesPayloadSchema = z.object({});
const UnsubscribeMcpDeploymentStatusesPayloadSchema = z.object({});

/**
 * Discriminated union of all possible websocket messages (client -> server)
 */
export const ClientWebSocketMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe_browser_stream"),
    payload: SubscribeBrowserStreamPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_browser_stream"),
    payload: UnsubscribeBrowserStreamPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_navigate"),
    payload: BrowserNavigatePayloadSchema,
  }),
  z.object({
    type: z.literal("browser_click"),
    payload: BrowserClickPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_type"),
    payload: BrowserTypePayloadSchema,
  }),
  z.object({
    type: z.literal("browser_press_key"),
    payload: BrowserPressKeyPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_scroll"),
    payload: BrowserScrollPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_get_snapshot"),
    payload: BrowserGetSnapshotPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_navigate_back"),
    payload: BrowserNavigateBackPayloadSchema,
  }),
  z.object({
    type: z.literal("browser_set_zoom"),
    payload: BrowserSetZoomPayloadSchema,
  }),
  z.object({
    type: z.literal("subscribe_mcp_logs"),
    payload: SubscribeMcpLogsPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_mcp_logs"),
    payload: UnsubscribeMcpLogsPayloadSchema,
  }),
  z.object({
    type: z.literal("subscribe_mcp_exec"),
    payload: SubscribeMcpExecPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_mcp_exec"),
    payload: UnsubscribeMcpExecPayloadSchema,
  }),
  z.object({
    type: z.literal("mcp_exec_input"),
    payload: McpExecInputPayloadSchema,
  }),
  z.object({
    type: z.literal("mcp_exec_resize"),
    payload: McpExecResizePayloadSchema,
  }),
  z.object({
    type: z.literal("subscribe_agent_run_attach"),
    payload: AgentRunIdPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_agent_run_attach"),
    payload: AgentRunIdPayloadSchema,
  }),
  z.object({
    type: z.literal("agent_run_attach_input"),
    payload: AgentRunAttachInputPayloadSchema,
  }),
  z.object({
    type: z.literal("agent_run_attach_resize"),
    payload: AgentRunAttachResizePayloadSchema,
  }),
  z.object({
    type: z.literal("subscribe_agent_run_logs"),
    payload: SubscribeAgentRunLogsPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_agent_run_logs"),
    payload: AgentRunIdPayloadSchema,
  }),
  z.object({
    type: z.literal("subscribe_mcp_deployment_statuses"),
    payload: SubscribeMcpDeploymentStatusesPayloadSchema,
  }),
  z.object({
    type: z.literal("unsubscribe_mcp_deployment_statuses"),
    payload: UnsubscribeMcpDeploymentStatusesPayloadSchema,
  }),
]);

export type ClientWebSocketMessage = z.infer<
  typeof ClientWebSocketMessageSchema
>;

/**
 * All possible client message types (for handler maps)
 */
export type ClientWebSocketMessageType = ClientWebSocketMessage["type"];

/**
 * Server -> Client message types
 */
export type BrowserScreenshotMessage = {
  type: "browser_screenshot";
  payload: {
    conversationId: string;
    screenshot: string;
    url?: string;
    // Screenshot dimensions for accurate click mapping
    viewportWidth?: number;
    viewportHeight?: number;
    // Navigation state for back button
    canGoBack?: boolean;
  };
};

export type BrowserNavigateResultMessage = {
  type: "browser_navigate_result";
  payload: {
    conversationId: string;
    success: boolean;
    url?: string;
    error?: string;
  };
};

export type BrowserStreamErrorMessage = {
  type: "browser_stream_error";
  payload: {
    conversationId: string;
    error: string;
  };
};

export type BrowserClickResultMessage = {
  type: "browser_click_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

export type BrowserTypeResultMessage = {
  type: "browser_type_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

export type BrowserPressKeyResultMessage = {
  type: "browser_press_key_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

export type BrowserScrollResultMessage = {
  type: "browser_scroll_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

export type BrowserSnapshotMessage = {
  type: "browser_snapshot";
  payload: {
    conversationId: string;
    snapshot?: string;
    error?: string;
  };
};

export type BrowserSetZoomResultMessage = {
  type: "browser_set_zoom_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

export type BrowserNavigateBackResultMessage = {
  type: "browser_navigate_back_result";
  payload: {
    conversationId: string;
    success: boolean;
    error?: string;
  };
};

// MCP Logs server -> client messages
export type McpLogsMessage = {
  type: "mcp_logs";
  payload: {
    serverId: string;
    logs: string;
    command?: string; // kubectl command for manual execution
  };
};

export type McpLogsErrorMessage = {
  type: "mcp_logs_error";
  payload: {
    serverId: string;
    error: string;
  };
};

export type McpLogsEndedMessage = {
  type: "mcp_logs_ended";
  payload: {
    serverId: string;
  };
};

// MCP Exec server -> client messages
export type McpExecStartedMessage = {
  type: "mcp_exec_started";
  payload: {
    serverId: string;
    command: string;
    podName: string;
  };
};

/**
 * The shell is waiting for the server's pod to wake from idle hibernation.
 * Followed by `mcp_exec_started` once the pod is ready, or `mcp_exec_error`.
 */
export type McpExecWakingMessage = {
  type: "mcp_exec_waking";
  payload: {
    serverId: string;
  };
};

export type McpExecOutputMessage = {
  type: "mcp_exec_output";
  payload: {
    serverId: string;
    data: string;
  };
};

export type McpExecErrorMessage = {
  type: "mcp_exec_error";
  payload: {
    serverId: string;
    error: string;
  };
};

export type McpExecClosedMessage = {
  type: "mcp_exec_closed";
  payload: {
    serverId: string;
    /**
     * Human-readable reason the session ended, populated when the K8s exec
     * reported a failure status (e.g. the image is distroless and has no
     * `/bin/sh`). Absent on a clean exit.
     */
    reason?: string;
  };
};

// MCP Deployment Status server -> client messages
export const MCP_DEPLOYMENT_STATES = [
  "not_created",
  "pending",
  "running",
  "failed",
  "succeeded",
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Deployment deliberately scaled to 0 replicas by the idle-hibernation
  // manager; woken (scaled back to 1) on demand.
  "hibernated",
  // Deployment scaling back up from idle hibernation; the hibernation
  // annotation is still present and it is not yet available.
  "waking",
  // SPDX-SnippetEnd
] as const;

export type McpDeploymentState = (typeof MCP_DEPLOYMENT_STATES)[number];

export type McpDeploymentStatusEntry = {
  state: McpDeploymentState;
  message: string;
  error: string | null;
  restartCount?: number;
  podAge?: string; // e.g. "24m", "2h", "3d"
  podName?: string;
  // Stable per-deployment identity, known at install time (before a pod is
  // scheduled). Multi-tenant catalogs share one deployment across rows, so the
  // UI dedupes by this to count pods, not caller rows.
  deploymentName?: string;
};

// Agent run attach + logs, server -> client

/**
 * Where an attach has got to before the terminal is live.
 *
 * Attaching is not instant: the run's task is marked working as soon as the
 * workload is accepted, so a browser can ask for the terminal while the pod is
 * still being scheduled or its image pulled. These are the waits the backend
 * already performs, named so the UI can say which one is happening instead of
 * showing an unqualified "Connecting…" for what can be minutes.
 *
 * Ordered: a client may treat every earlier phase as complete.
 */
export const AGENT_RUN_ATTACH_PHASES = [
  /** The workload is accepted but no pod carries it yet. */
  "queued",
  /** A pod exists and Kubernetes is placing it on a node. */
  "scheduling",
  /** The node is preparing the container, usually pulling its image. */
  "pulling",
  /** The container runs; its agent session is still coming up. */
  "starting",
  /** The session exists and the terminal stream is being opened. */
  "attaching",
] as const;

export type AgentRunAttachPhase = (typeof AGENT_RUN_ATTACH_PHASES)[number];

export type AgentRunAttachProgressMessage = {
  type: "agent_run_attach_progress";
  payload: {
    runId: string;
    phase: AgentRunAttachPhase;
    /** Short phrase naming the wait, e.g. "Pulling the agent image". */
    message: string;
    /**
     * The runtime's own explanation when it has one — an unschedulable pod's
     * reason, a failing image pull. This is the part that turns a stuck run
     * from a hang into something the person watching can act on.
     */
    detail?: string | null;
    /** Named once a pod carries the run, for operators reading logs. */
    resourceName?: string | null;
  };
};

export type AgentRunAttachStartedMessage = {
  type: "agent_run_attach_started";
  payload: { runId: string; command: string; resourceName: string };
};

export type AgentRunAttachOutputMessage = {
  type: "agent_run_attach_output";
  payload: { runId: string; data: string };
};

export type AgentRunAttachErrorMessage = {
  type: "agent_run_attach_error";
  payload: { runId: string; error: string };
};

export type AgentRunAttachClosedMessage = {
  type: "agent_run_attach_closed";
  payload: {
    runId: string;
    /** Why the session ended, when the exec reported a failure status. */
    reason?: string;
  };
};

export type AgentRunLogsMessage = {
  type: "agent_run_logs";
  payload: {
    runId: string;
    logs: string;
    channel?: "terminal" | "readable";
  };
};

export type AgentRunLogsErrorMessage = {
  type: "agent_run_logs_error";
  payload: { runId: string; error: string };
};

export type AgentRunLogsEndedMessage = {
  type: "agent_run_logs_ended";
  payload: {
    runId: string;
    source?: "full" | "tail";
    truncated?: boolean;
    totalBytes?: number;
    /** Stored bytes a `tailBytes` subscription left out. */
    omittedBytes?: number;
    readable?: {
      provider: string;
      version: number;
      totalBytes: number;
    };
  };
};

export type McpDeploymentStatusesMessage = {
  type: "mcp_deployment_statuses";
  payload: {
    statuses: Record<string, McpDeploymentStatusEntry>;
  };
};

// MCP installation-status push (sent on every change in the DB row, no
// subscription needed — clients filter by serverId in their query cache).
export const LOCAL_MCP_INSTALLATION_STATES = [
  "idle",
  "pending",
  "discovering-tools",
  "success",
  "error",
] as const;

export type LocalMcpInstallationState =
  (typeof LOCAL_MCP_INSTALLATION_STATES)[number];

export type McpInstallationStatusMessage = {
  type: "mcp_installation_status";
  payload: {
    serverId: string;
    status: LocalMcpInstallationState;
    error: string | null;
  };
};

/**
 * MCP source rows removed from one organization. Clients use this to evict
 * server-backed projections immediately across tabs without polling.
 */
export type McpServersChangedMessage = {
  type: "mcp_servers_changed";
  payload: {
    change: "uninstalled";
    serverIds: string[];
    catalogIds: string[];
  };
};

/** Sent after the server has authenticated and scoped a WebSocket client. */
export type WebSocketReadyMessage = {
  type: "websocket_ready";
  payload: Record<string, never>;
};

export type ErrorMessage = {
  type: "error";
  payload: {
    message: string;
  };
};

/**
 * Sent to a conversation's owner when a message lands in it, so the sidebar
 * refreshes its new-messages indicator even when the client was not attached
 * to the stream (e.g. it navigated away before the response finished).
 */
export type ConversationUpdatedMessage = {
  type: "conversation_updated";
  payload: {
    conversationId: string;
  };
};

/** One replayed assertion in a live validation run. */
export type OpenAppaValidationProgressStep = {
  line: number;
  tool: string;
  expected: string;
  actual: string | null;
  status: "passed" | "failed" | "cannot_run";
  error?: string | null;
  /** Why a blocked call was blocked. */
  reasons?: string[];
};

/**
 * Progress of one validation run, pushed to the user who started it while
 * replay works through the files one at a time. `token` is the id the client
 * sent with the run request, so a page only follows the run it started.
 */
export type OpenAppaValidationProgressMessage = {
  type: "openappa_validation_progress";
  payload:
    | { token: string; phase: "started"; paths: string[] }
    | { token: string; phase: "file_started"; path: string }
    | {
        token: string;
        phase: "file_finished";
        path: string;
        status: "passed" | "failed" | "cannot_run";
        assertionCount: number;
        durationMs: number;
        error?: string | null;
        steps: OpenAppaValidationProgressStep[];
      }
    | {
        token: string;
        phase: "finished";
        /** The recorded run, or null when the run could not be recorded. */
        runId: string | null;
        error?: string;
      };
};

export type ServerWebSocketMessage =
  | BrowserScreenshotMessage
  | BrowserNavigateResultMessage
  | BrowserNavigateBackResultMessage
  | BrowserStreamErrorMessage
  | BrowserClickResultMessage
  | BrowserTypeResultMessage
  | BrowserPressKeyResultMessage
  | BrowserScrollResultMessage
  | BrowserSnapshotMessage
  | BrowserSetZoomResultMessage
  | McpLogsMessage
  | McpLogsErrorMessage
  | McpLogsEndedMessage
  | McpExecStartedMessage
  | McpExecWakingMessage
  | McpExecOutputMessage
  | McpExecErrorMessage
  | McpExecClosedMessage
  | AgentRunAttachProgressMessage
  | AgentRunAttachStartedMessage
  | AgentRunAttachOutputMessage
  | AgentRunAttachErrorMessage
  | AgentRunAttachClosedMessage
  | AgentRunLogsMessage
  | AgentRunLogsErrorMessage
  | AgentRunLogsEndedMessage
  | McpDeploymentStatusesMessage
  | McpInstallationStatusMessage
  | McpServersChangedMessage
  | WebSocketReadyMessage
  | ConversationUpdatedMessage
  | OpenAppaValidationProgressMessage
  | ErrorMessage;

/**
 * All possible server message types (for handler maps)
 */
export type ServerWebSocketMessageType = ServerWebSocketMessage["type"];
