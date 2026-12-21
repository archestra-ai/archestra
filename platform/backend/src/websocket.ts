import type { IncomingMessage, Server } from "node:http";
import { type Duplex, PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  type ClientWebSocketMessage,
  ClientWebSocketMessageSchema,
  type ClientWebSocketMessageType,
  LOCAL_MCP_INSTALLATION_STATES,
  type LocalMcpInstallationState,
  MCP_DEFAULT_LOG_LINES,
  type McpDeploymentStatusEntry,
  type OpenAppaValidationProgressMessage,
  type ServerWebSocketMessage,
} from "@archestra/shared";
import type * as k8s from "@kubernetes/client-node";
import type { RawData, WebSocket, WebSocketServer } from "ws";
import { WebSocket as WS, WebSocketServer as WSS } from "ws";
import { z } from "zod";
import { userHasPermission } from "@/auth";
import { auth as betterAuth } from "@/auth/better-auth";
import { isMcpInstallationAdmin } from "@/auth/mcp-catalog-permissions";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import { BrowserStreamSocketClientContext } from "@/features/browser-stream/websocket/browser-stream.websocket";
import McpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import {
  AgentRunModel,
  AgentRunTranscriptModel,
  InternalMcpCatalogModel,
  McpServerModel,
  ProjectAccessModel,
  ProjectModel,
  UserModel,
} from "@/models";
import ResourcePermissionAccessModel from "@/models/resource-permission-access";
import { reportMcpDeploymentStatuses } from "@/observability/metrics/mcp";
import {
  isDevServerUpgrade,
  pipeUpgradeToDevServer,
} from "@/server/spa/dev-server-proxy";
import { resolveAgentRuntimeBackendDriver } from "@/services/agent-runtime/backends";
import {
  AgentRuntimeOutputCapture,
  RETAINED_LOG_BYTES,
} from "@/services/agent-runtime/output-capture";
import { mayAttachAgentRun } from "@/services/agent-runtime/run-access";
import {
  auditTerminal,
  countInterrupts,
  INTERRUPT_AUDIT_WINDOW_MS,
  type TerminalAttachment,
} from "@/services/agent-runtime/terminal-audit";
import { agentRunTranscriptStore } from "@/services/agent-runtime/transcript-store";
import { isPredefinedAdmin } from "@/services/agent-tool-assignment";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import { mcpActiveUseTracker } from "@/services/mcp-active-use.ee";
import { projectMcpDeploymentStatuses } from "@/services/mcp-deployment-statuses";
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import {
  CONSOLE_WAKE_BUDGET_MS,
  describeConsoleWakeFailure,
  wakeMcpServerForDemand,
} from "@/services/mcp-server-wake.ee";
// SPDX-SnippetEnd
import {
  createPollingNotifyHub,
  createPostgresNotifyHub,
  type FanoutChannel,
  type PgNotifyHub,
} from "@/services/pg-notify-hub";
import { ResourcePermissions } from "@/services/resource-permissions";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import type { AgentRunRecord } from "@/types";

/** `/v1/unified-model/realtime`, the legacy `/v1/model-router/realtime`, and `/v1/openai/realtime`, with or without an agent id. */
const REALTIME_UPGRADE_PATH =
  /^\/v1\/(?:unified-model|model-router|openai)(?:\/[0-9a-f-]{36})?\/realtime$/i;
/** The agent bridge's host and run channels (`services/agent-bridge`). */
const AGENT_BRIDGE_UPGRADE_PREFIX = "/api/agent-bridge/";
/** Gemini Live API sessions, at the path the Gemini SDKs open. */
const GEMINI_LIVE_UPGRADE_PATH =
  /^\/v1\/gemini(?:\/[0-9a-f-]{36})?\/ws\/google\.ai\.generativelanguage\.v1(?:alpha|beta)\.GenerativeService\.BidiGenerateContent$/i;

interface McpLogsSubscription {
  serverId: string;
  stream: PassThrough;
  abortController: AbortController;
}

interface AgentRunAttachSubscription {
  runId: string;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  inputPaused: boolean;
  socket: {
    readyState: number;
    close: () => void;
    send: (data: Buffer) => void;
  } | null;
  /** Set once the terminal is live; the audit trail's subject. */
  attachment: TerminalAttachment | null;
}

type PausableWebSocket = WebSocket & {
  _socket?: { pause: () => void; resume: () => void };
};

interface AgentRunLogsSubscription {
  runId: string;
  stream: PassThrough;
  abortController: AbortController;
}

interface McpExecSubscription {
  serverId: string;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  k8sWs: {
    readyState: number;
    close: () => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
    send: (data: Buffer | string) => void;
  };
  /** Ends the demand an open shell holds on a local server's pod. */
  endDemand?: () => void;
}

interface McpDeploymentStatusSubscription {
  /** Projects the shared runtime summary onto this subscriber's accessible servers. */
  buildStatuses: (
    summary: typeof McpServerRuntimeManager.statusSummary,
  ) => Record<string, McpDeploymentStatusEntry>;
  /** Serialized last-sent statuses, for change detection. */
  lastStatusesJson: string;
}

interface WebSocketClientContext {
  userId: string;
  organizationId: string;
  userIsMcpServerAdmin: boolean;
}

type MessageHandler = (
  ws: WebSocket,
  message: ClientWebSocketMessage,
  clientContext: WebSocketClientContext,
) => Promise<void> | void;

/** How long stop() lets an upgraded socket close by itself before destroying it. */
const UPGRADED_SOCKET_CLOSE_GRACE_MS = 1000;

/** @public — exported for testability (one instance per simulated replica) */
export class WebSocketService {
  private wss: WebSocketServer | null = null;
  private httpServers: Server[] = [];
  /** Every socket this service took over from an HTTP server and is still open. */
  private readonly upgradedSockets = new Set<Duplex>();
  private upgradeListener:
    | ((request: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | null = null;
  /**
   * Relays MCP status events to every replica. A browser holds its socket on
   * whichever pod the load balancer picked, which is rarely the pod doing the
   * install, so a local-only broadcast leaves it waiting for a refetch.
   */
  private crossReplica: {
    hub: PgNotifyHub;
    channel: FanoutChannel;
    unsubscribe: () => void;
  } | null = null;
  private mcpLogsSubscriptions: Map<WebSocket, McpLogsSubscription> = new Map();
  private mcpExecSubscriptions: Map<WebSocket, McpExecSubscription> = new Map();
  // The shell request a client is opening, from its first lookup until it has
  // a subscription (a hibernated server's wake is the long part). Closing or
  // re-opening the shell aborts it, so a superseded request opens nothing.
  private mcpExecOpenings: Map<WebSocket, AbortController> = new Map();
  // Shell open/close requests numbered in the order they arrived on each
  // socket, before any lookup can reorder them: a request that a later one
  // overtook while both waited on lookups is out of date.
  private mcpExecLatestArrival: WeakMap<WebSocket, number> = new WeakMap();
  private mcpExecArrivals: WeakMap<object, number> = new WeakMap();
  private agentRunAttachSubscriptions: Map<
    WebSocket,
    AgentRunAttachSubscription
  > = new Map();
  private agentRunLogsSubscriptions: Map<WebSocket, AgentRunLogsSubscription> =
    new Map();
  private mcpDeploymentStatusSubscriptions: Map<
    WebSocket,
    McpDeploymentStatusSubscription
  > = new Map();
  private clientContexts: Map<WebSocket, WebSocketClientContext> = new Map();
  private browserStreamContext: BrowserStreamSocketClientContext | null = null;
  private deploymentMetricsInterval: NodeJS.Timeout | null = null;
  private softDeletedSweepInterval: NodeJS.Timeout | null = null;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Event-driven metrics: short-lived states (a deployment waking from
  // hibernation lives for a couple of seconds) would never survive until the
  // next interval tick, so the gauge is also rewritten on every state refresh.
  private deploymentMetricsRefreshUnsubscribe: (() => void) | null = null;
  // SPDX-SnippetEnd
  // One poller shared by all deployment-status subscribers; runs while the
  // subscription map is non-empty.
  private mcpDeploymentStatusPollInterval: NodeJS.Timeout | null = null;
  private mcpDeploymentStatusRefreshInFlight = false;
  // Event-driven push: the runtime manager notifies us after a K8s
  // watch-triggered state refresh; we fan the fresh statuses out
  // immediately instead of waiting for the next poll tick.
  private mcpDeploymentStatusRefreshUnsubscribe: (() => void) | null = null;
  private lastMcpDeploymentRefreshAt = 0;

  /**
   * Proxy object for browser subscriptions - exposes Map-like interface for testing.
   * Delegates to browserStreamContext when enabled, otherwise uses empty Map behavior.
   */
  get browserSubscriptions() {
    const context = this.browserStreamContext;
    return {
      clear: () => context?.clearSubscriptions(),
      has: (ws: WebSocket) => context?.hasSubscription(ws) ?? false,
      get: (ws: WebSocket) => context?.getSubscription(ws),
    };
  }

  /**
   * Initialize browser stream context for testing without starting the full WebSocket server.
   * Only call this in test environments.
   */
  initBrowserStreamContextForTesting(): void {
    if (BrowserStreamSocketClientContext.isBrowserStreamEnabled()) {
      this.browserStreamContext = new BrowserStreamSocketClientContext({
        wss: null,
        sendToClient: (ws, message) => this.sendToClient(ws, message),
      });
    }
  }

  // Browser messages are handled by browserStreamContext - see handleMessage()
  private messageHandlers: Partial<
    Record<ClientWebSocketMessageType, MessageHandler>
  > = {
    subscribe_mcp_logs: (ws, message, clientContext) => {
      if (message.type !== "subscribe_mcp_logs") return;
      return this.handleSubscribeMcpLogs(
        ws,
        message.payload.serverId,
        message.payload.lines ?? MCP_DEFAULT_LOG_LINES,
        clientContext,
      );
    },
    unsubscribe_mcp_logs: (ws) => {
      this.unsubscribeMcpLogs(ws);
    },
    subscribe_mcp_exec: (ws, message, clientContext) => {
      if (message.type !== "subscribe_mcp_exec") return;
      return this.handleSubscribeMcpExec({
        ws,
        serverId: message.payload.serverId,
        clientContext,
        arrival: this.mcpExecArrivals.get(message),
      });
    },
    unsubscribe_mcp_exec: (ws) => {
      this.unsubscribeMcpExec(ws);
    },
    mcp_exec_input: (ws, message) => {
      if (message.type !== "mcp_exec_input") return;
      this.handleMcpExecInput(
        ws,
        message.payload.serverId,
        message.payload.data,
      );
    },
    mcp_exec_resize: (ws, message) => {
      if (message.type !== "mcp_exec_resize") return;
      this.handleMcpExecResize(
        ws,
        message.payload.serverId,
        message.payload.cols,
        message.payload.rows,
      );
    },
    subscribe_agent_run_attach: (ws, message, clientContext) => {
      if (message.type !== "subscribe_agent_run_attach") return;
      return this.handleSubscribeAgentRunAttach(
        ws,
        message.payload.runId,
        clientContext,
      );
    },
    unsubscribe_agent_run_attach: (ws) => {
      this.unsubscribeAgentRunAttach(ws);
    },
    agent_run_attach_input: (ws, message) => {
      if (message.type !== "agent_run_attach_input") return;
      const subscription = this.agentRunAttachSubscriptions.get(ws);
      if (subscription?.runId !== message.payload.runId || !subscription.socket)
        return;
      const { attachment } = subscription;
      const interrupts = attachment ? countInterrupts(message.payload.data) : 0;
      if (attachment && interrupts > 0) {
        // Ctrl+C reaches the agent's own input loop, where it stops the
        // running turn. Record it once per burst so a held key is one event;
        // the detach row carries the full count.
        attachment.interruptCount += interrupts;
        const now = Date.now();
        if (
          attachment.lastInterruptAt === null ||
          now - attachment.lastInterruptAt >= INTERRUPT_AUDIT_WINDOW_MS
        ) {
          attachment.lastInterruptAt = now;
          auditTerminal("agentRun.terminal_interrupted", attachment);
        }
      }
      const accepted = subscription.stdin.write(message.payload.data);
      if (!accepted && !subscription.inputPaused) {
        subscription.inputPaused = true;
        const transport = (ws as PausableWebSocket)._socket;
        transport?.pause();
        subscription.stdin.once("drain", () => {
          subscription.inputPaused = false;
          transport?.resume();
        });
      }
    },
    agent_run_attach_resize: (ws, message) => {
      if (message.type !== "agent_run_attach_resize") return;
      const subscription = this.agentRunAttachSubscriptions.get(ws);
      if (subscription?.runId !== message.payload.runId || !subscription.socket)
        return;
      // SPDY channel 4 carries terminal dimensions; without it tmux keeps the
      // default 80x24 and redraws the pane to a size nobody is looking at.
      const resize = JSON.stringify({
        Width: message.payload.cols,
        Height: message.payload.rows,
      });
      const frame = Buffer.alloc(resize.length + 1);
      frame[0] = 4;
      frame.write(resize, 1);
      if (subscription.socket.readyState <= 1) {
        subscription.socket.send(frame);
      }
    },
    subscribe_agent_run_logs: (ws, message, clientContext) => {
      if (message.type !== "subscribe_agent_run_logs") return;
      return this.handleSubscribeAgentRunLogs(
        ws,
        message.payload.runId,
        message.payload.lines ?? MCP_DEFAULT_LOG_LINES,
        clientContext,
        message.payload.includeSessionHistory ?? false,
        message.payload.tailBytes,
      );
    },
    unsubscribe_agent_run_logs: (ws) => {
      this.unsubscribeAgentRunLogs(ws);
    },
    subscribe_mcp_deployment_statuses: (ws, _message, clientContext) => {
      return this.handleSubscribeMcpDeploymentStatuses(ws, clientContext);
    },
    unsubscribe_mcp_deployment_statuses: (ws) => {
      this.unsubscribeMcpDeploymentStatuses(ws);
    },
  };

  /**
   * Serves WebSocket upgrades on every given HTTP server: the API server
   * and, while it exists, its deprecated second port.
   */
  start(...httpServers: Server[]) {
    const { path } = config.websocket;

    // One listener dispatches upgrades by path: this server's own path and the
    // LLM proxy's realtime sessions. Bound to the HTTP server with `path`, ws
    // would answer every other path with 400 itself.
    const wss = new WSS({ noServer: true });
    this.wss = wss;
    this.httpServers = httpServers;
    this.upgradeListener = (request, socket, head) => {
      this.upgradedSockets.add(socket);
      socket.once("close", () => this.upgradedSockets.delete(socket));
      const pathname = (request.url ?? "").split("?")[0];
      if (pathname === path) {
        wss.handleUpgrade(request, socket, head, (ws) =>
          wss.emit("connection", ws, request),
        );
        return;
      }
      if (REALTIME_UPGRADE_PATH.test(pathname)) {
        // Loaded on first use: the proxy routes import this service.
        import("@/routes/proxy/realtime/openai-realtime-proxy").then(
          ({ handleRealtimeUpgrade }) =>
            handleRealtimeUpgrade(request, socket, head),
          (error) => {
            logger.error({ error }, "Realtime proxy failed to load");
            socket.destroy();
          },
        );
        return;
      }
      if (GEMINI_LIVE_UPGRADE_PATH.test(pathname)) {
        import("@/routes/proxy/realtime/gemini-live-proxy").then(
          ({ handleGeminiLiveUpgrade }) =>
            handleGeminiLiveUpgrade(request, socket, head),
          (error) => {
            logger.error({ error }, "Gemini Live proxy failed to load");
            socket.destroy();
          },
        );
        return;
      }
      if (pathname.startsWith(AGENT_BRIDGE_UPGRADE_PREFIX)) {
        // Channels a person's computer opens to run coding harnesses for them.
        import("@/services/agent-bridge").then(
          ({ agentBridge }) => agentBridge.handleUpgrade(request, socket, head),
          (error) => {
            logger.error({ error }, "Agent bridge failed to load");
            socket.destroy();
          },
        );
        return;
      }
      const { devServerUrl } = config.frontend;
      if (devServerUrl && isDevServerUpgrade(request)) {
        // Development: the frontend dev server's hot-reload socket.
        pipeUpgradeToDevServer(devServerUrl, request, socket, head);
        return;
      }
      socket.write(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
    };
    for (const httpServer of httpServers) {
      httpServer.on("upgrade", this.upgradeListener);
    }
    if (BrowserStreamSocketClientContext.isBrowserStreamEnabled()) {
      this.browserStreamContext = new BrowserStreamSocketClientContext({
        wss: this.wss,
        sendToClient: (ws, message) => this.sendToClient(ws, message),
      });
    } else {
      this.browserStreamContext?.stop();
      this.browserStreamContext = null;
    }

    logger.debug(`WebSocket server started on path ${path}`);

    this.enableCrossReplicaDelivery(createCrossReplicaNotifyHub());

    this.startDeploymentMetricsPolling();
    this.softDeletedSweepInterval = setInterval(() => {
      this.closeSoftDeletedClients().catch((error) =>
        logger.warn({ error }, "Failed to close deactivated users' WebSockets"),
      );
    }, SOFT_DELETED_SWEEP_INTERVAL_MS);
    this.softDeletedSweepInterval.unref?.();

    this.wss.on(
      "connection",
      async (ws: WebSocket, request: IncomingMessage) => {
        // The client sends as soon as the upgrade completes, before
        // authentication below has resolved. Hold those messages and handle
        // them once it has, in order: an emitter drops events nobody listens
        // for, and a subscription lost here never streams anything.
        const earlyMessages: RawData[] = [];
        let handleRawMessage: ((data: RawData) => void) | null = null;
        ws.on("message", (data: RawData) => {
          if (handleRawMessage) handleRawMessage(data);
          else earlyMessages.push(data);
        });

        const clientContext = await this.authenticateConnection(request);

        if (!clientContext) {
          earlyMessages.length = 0;
          logger.debug(
            {
              clientAddress:
                request.socket.remoteAddress ?? "unknown_websocket_client",
            },
            "Unauthorized WebSocket connection attempt",
          );
          this.sendUnauthorized(ws);
          return;
        }

        this.clientContexts.set(ws, clientContext);
        this.sendToClient(ws, { type: "websocket_ready", payload: {} });

        logger.trace(
          {
            connections: this.wss?.clients.size,
            userId: clientContext.userId,
            organizationId: clientContext.organizationId,
          },
          "WebSocket client connected",
        );

        handleRawMessage = async (data) => {
          try {
            const message = JSON.parse(data.toString());
            const validatedMessage =
              ClientWebSocketMessageSchema.parse(message);
            await this.handleMessage(validatedMessage, ws);
          } catch (error) {
            logger.error({ error }, "Failed to parse WebSocket message");
            this.sendToClient(ws, {
              type: "error",
              payload: {
                message:
                  error instanceof Error ? error.message : "Invalid message",
              },
            });
          }
        };
        for (const data of earlyMessages.splice(0)) handleRawMessage(data);

        ws.on("close", () => {
          this.unsubscribeMcpLogs(ws);
          this.unsubscribeMcpExec(ws);
          this.cleanupAgentRunSubscriptions(ws);
          this.unsubscribeMcpDeploymentStatuses(ws);
          logger.trace(
            `WebSocket client disconnected. Remaining connections: ${this.wss?.clients.size}`,
          );
          this.clientContexts.delete(ws);
        });

        ws.on("error", (error) => {
          logger.error({ error }, "WebSocket error");
          this.unsubscribeMcpLogs(ws);
          this.unsubscribeMcpExec(ws);
          this.cleanupAgentRunSubscriptions(ws);
          this.unsubscribeMcpDeploymentStatuses(ws);
          this.clientContexts.delete(ws);
        });
      },
    );

    this.wss.on("error", (error) => {
      logger.error({ error }, "WebSocket server error");
    });
  }

  private async handleMessage(
    message: ClientWebSocketMessage,
    ws: WebSocket,
  ): Promise<void> {
    if (
      message.type === "subscribe_mcp_exec" ||
      message.type === "unsubscribe_mcp_exec"
    ) {
      const arrival = (this.mcpExecLatestArrival.get(ws) ?? 0) + 1;
      this.mcpExecLatestArrival.set(ws, arrival);
      this.mcpExecArrivals.set(message, arrival);
    }
    const clientContext = this.getClientContext(ws);
    if (!clientContext) {
      return;
    }
    // The connection was authenticated when it opened. A user the identity
    // provider deactivated since then (SCIM) loses it with their next message.
    if (await softDeletedUsers.isSoftDeleted(clientContext.userId)) {
      this.sendUnauthorized(ws);
      return;
    }

    // Delegate browser messages to browserStreamContext
    if (
      BrowserStreamSocketClientContext.isBrowserWebSocketMessage(message.type)
    ) {
      if (this.browserStreamContext) {
        await this.browserStreamContext.handleMessage(
          message,
          ws,
          clientContext,
        );
      } else {
        this.sendToClient(ws, {
          type: "browser_stream_error",
          payload: {
            conversationId:
              "conversationId" in message.payload
                ? String(message.payload.conversationId)
                : "",
            error: "Browser streaming feature is disabled",
          },
        });
      }
      return;
    }

    const handler = this.messageHandlers[message.type];
    if (handler) {
      await handler(ws, message, clientContext);
    } else {
      logger.warn({ message }, "Unknown WebSocket message type");
    }
  }

  private async handleSubscribeMcpLogs(
    ws: WebSocket,
    serverId: string,
    lines: number,
    clientContext: WebSocketClientContext,
  ): Promise<void> {
    // Unsubscribe from any existing MCP logs stream first
    this.unsubscribeMcpLogs(ws);

    // Verify the user has access to this MCP server
    // Note: findById checks access control based on userId and admin status
    const mcpServer = await McpServerModel.findById(
      serverId,
      clientContext.userId,
      clientContext.userIsMcpServerAdmin,
    );

    if (!mcpServer) {
      logger.warn(
        { serverId, organizationId: clientContext.organizationId },
        "MCP server not found or unauthorized for logs streaming",
      );
      this.sendToClient(ws, {
        type: "mcp_logs_error",
        payload: {
          serverId,
          error: "MCP server not found",
        },
      });
      return;
    }

    logger.info({ serverId, lines }, "MCP logs client subscribed");

    const abortController = new AbortController();
    const stream = new PassThrough();

    // Store subscription
    this.mcpLogsSubscriptions.set(ws, {
      serverId,
      stream,
      abortController,
    });

    // Get the appropriate kubectl command based on pod status
    const command = await McpServerRuntimeManager.getAppropriateCommand(
      serverId,
      lines,
    );
    // Send an initial message to confirm subscription and provide the command
    this.sendToClient(ws, {
      type: "mcp_logs",
      payload: {
        serverId,
        logs: "",
        command,
      },
    });

    // Set up stream data handler
    stream.on("data", (chunk: Buffer) => {
      if (ws.readyState === WS.OPEN) {
        this.sendToClient(ws, {
          type: "mcp_logs",
          payload: {
            serverId,
            logs: chunk.toString(),
          },
        });
      }
    });

    stream.on("error", (error) => {
      logger.error({ error, serverId }, "MCP logs stream error");
      if (ws.readyState === WS.OPEN) {
        this.sendToClient(ws, {
          type: "mcp_logs_error",
          payload: {
            serverId,
            error: error.message,
          },
        });
      }
      this.unsubscribeMcpLogs(ws);
    });

    stream.on("end", () => {
      logger.info({ serverId }, "MCP logs stream ended");
      if (ws.readyState === WS.OPEN) {
        this.sendToClient(ws, {
          type: "mcp_logs_ended",
          payload: { serverId },
        });
      }
      this.unsubscribeMcpLogs(ws);
    });

    try {
      // Start streaming logs
      await McpServerRuntimeManager.streamMcpServerLogs(
        serverId,
        stream,
        lines,
        abortController.signal,
      );
    } catch (error) {
      logger.error({ error, serverId }, "Failed to start MCP logs stream");
      this.sendToClient(ws, {
        type: "mcp_logs_error",
        payload: {
          serverId,
          error:
            error instanceof Error ? error.message : "Failed to stream logs",
        },
      });
      this.unsubscribeMcpLogs(ws);
    }
  }

  private unsubscribeMcpLogs(ws: WebSocket): void {
    const subscription = this.mcpLogsSubscriptions.get(ws);
    if (subscription) {
      subscription.abortController.abort();
      subscription.stream.destroy();
      this.mcpLogsSubscriptions.delete(ws);
      logger.info(
        { serverId: subscription.serverId },
        "MCP logs client unsubscribed",
      );
    }
  }

  /**
   * Attach the browser to an Agent run's live session.
   *
   * Authorization is narrower than being able to see the agent run: attaching
   * lands inside a shell running under the creator's own credentials, so only
   * that creator or a manager of the owning service account may do it.
   * Administrative Agent access must not become access to another person's
   * live credentials.
   */
  private async handleSubscribeAgentRunAttach(
    ws: WebSocket,
    runId: string,
    clientContext: WebSocketClientContext,
  ): Promise<void> {
    this.unsubscribeAgentRunAttach(ws);
    const subscription: AgentRunAttachSubscription = {
      runId,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      inputPaused: false,
      socket: null,
      attachment: null,
    };
    // Claim ownership before awaiting lookup or attachment so unsubscribe and
    // a newer subscribe also invalidate work that is still connecting.
    this.agentRunAttachSubscriptions.set(ws, subscription);
    const isCurrent = () =>
      this.agentRunAttachSubscriptions.get(ws) === subscription;

    try {
      // The URL may identify the retained workspace's original task while its
      // live terminal belongs to a newer turn. Resolve that stable session alias
      // with the same owner-scoped lookup as the HTTP detail route before
      // falling back to the raw task for the denial response.
      const ownedSession = await AgentRunModel.findCurrentSessionForActor({
        taskId: runId,
        actorUserId: clientContext.userId,
        organizationId: clientContext.organizationId,
      });
      if (!isCurrent()) return;
      let session = await AgentRunModel.findByTaskId(
        ownedSession?.taskId ?? runId,
      );
      // Managers follow the same current-turn alias as the owning account.
      if (
        session?.actorKind === "serviceAccount" &&
        (await mayAttachAgentRun(session, clientContext))
      ) {
        const current = await AgentRunModel.findCurrentSessionForActor({
          taskId: runId,
          actorUserId: serviceAccountUserId(session.actorId),
          organizationId: clientContext.organizationId,
        });
        if (current) session = await AgentRunModel.findByTaskId(current.taskId);
      }
      if (!isCurrent()) return;
      if (!session || session.organizationId !== clientContext.organizationId) {
        throw new Error("Session not found");
      }
      const canAttach = await mayAttachAgentRun(session, clientContext);
      if (!isCurrent()) return;
      if (!canAttach) {
        throw new Error(
          session.actorKind === "serviceAccount"
            ? "Only the owning service account or its managers with Agent use access can attach to this run"
            : "Only the person who started this run can attach to it",
        );
      }

      const { stdin, stdout, stderr } = subscription;
      const backend = resolveAgentRuntimeBackendDriver(session.backend);
      if (!backend.attach) {
        throw new Error("This run has no terminal. Follow its output instead.");
      }
      const { resourceName, command, socket } = await backend.attach({
        session,
        stdin,
        stdout,
        stderr,
        // Attaching waits on scheduling, the image pull and the agent's own
        // session — minutes, on a cold node. Relay each wait as it is entered
        // so the terminal can name what it is waiting for instead of showing
        // an unqualified "Connecting…" for the whole of it.
        onProgress: (progress) => {
          if (!isCurrent() || ws.readyState !== WS.OPEN) return;
          this.sendToClient(ws, {
            type: "agent_run_attach_progress",
            payload: {
              runId,
              phase: progress.phase,
              message: progress.message,
              detail: progress.detail ?? null,
              resourceName: progress.resourceName ?? null,
            },
          });
        },
        onStatus: (status) => {
          if (!isCurrent()) return;
          if (status.outcome === "failure") {
            this.sendToClient(ws, {
              type: "agent_run_attach_closed",
              payload: { runId, reason: status.message ?? undefined },
            });
          }
        },
      });

      if (!isCurrent()) {
        if (socket.readyState <= 1) socket.close();
        return;
      }
      subscription.socket =
        socket as unknown as AgentRunAttachSubscription["socket"];
      subscription.attachment = {
        session,
        requestedRunId: runId,
        actorUserId: clientContext.userId,
        podName: resourceName,
        attachedAt: Date.now(),
        lastInterruptAt: null,
        interruptCount: 0,
      };
      auditTerminal("agentRun.terminal_attached", subscription.attachment);

      for (const stream of [stdout, stderr]) {
        stream.on("data", (chunk: Buffer) => {
          if (!isCurrent()) return;
          this.sendToClient(ws, {
            type: "agent_run_attach_output",
            payload: { runId, data: chunk.toString() },
          });
        });
      }

      socket.on("close", () => {
        if (!isCurrent()) return;
        this.sendToClient(ws, {
          type: "agent_run_attach_closed",
          payload: { runId },
        });
        this.unsubscribeAgentRunAttach(ws);
      });

      this.sendToClient(ws, {
        type: "agent_run_attach_started",
        payload: { runId, command, resourceName },
      });
    } catch (error) {
      if (!isCurrent()) return;
      this.sendToClient(ws, {
        type: "agent_run_attach_error",
        payload: {
          runId,
          error: error instanceof Error ? error.message : "Could not attach",
        },
      });
      this.unsubscribeAgentRunAttach(ws);
    }
  }

  private unsubscribeAgentRunAttach(ws: WebSocket): void {
    const subscription = this.agentRunAttachSubscriptions.get(ws);
    if (!subscription) return;
    this.agentRunAttachSubscriptions.delete(ws);
    if (subscription.attachment) {
      auditTerminal("agentRun.terminal_detached", subscription.attachment, {
        durationSeconds: Math.round(
          (Date.now() - subscription.attachment.attachedAt) / 1000,
        ),
        interruptCount: subscription.attachment.interruptCount,
      });
      subscription.attachment = null;
    }
    subscription.stdin.destroy();
    subscription.stdout.destroy();
    subscription.stderr.destroy();
    // Close the exec transport without stopping the underlying tmux session.
    if (subscription.socket && subscription.socket.readyState <= 1) {
      subscription.socket.close();
    }
  }

  private async handleSubscribeAgentRunLogs(
    ws: WebSocket,
    runId: string,
    lines: number,
    clientContext: WebSocketClientContext,
    includeSessionHistory = false,
    tailBytes?: number,
  ): Promise<void> {
    this.unsubscribeAgentRunLogs(ws);
    const abortController = new AbortController();
    const stream = new PassThrough();
    this.agentRunLogsSubscriptions.set(ws, { runId, stream, abortController });

    const owned = includeSessionHistory
      ? await AgentRunModel.findCurrentSessionForActor({
          taskId: runId,
          actorUserId: clientContext.userId,
          organizationId: clientContext.organizationId,
        })
      : null;
    const resolvedTaskId = includeSessionHistory ? owned?.taskId : runId;
    const session = resolvedTaskId
      ? await AgentRunModel.findByTaskId(resolvedTaskId)
      : null;
    if (abortController.signal.aborted) return;
    if (!session || session.organizationId !== clientContext.organizationId) {
      this.sendToClient(ws, {
        type: "agent_run_logs_error",
        payload: { runId, error: "Session not found" },
      });
      this.unsubscribeAgentRunLogs(ws);
      return;
    }
    const mayView = await this.mayViewSessionLogs(session, clientContext);
    if (abortController.signal.aborted) return;
    if (!mayView) {
      this.sendToClient(ws, {
        type: "agent_run_logs_error",
        payload: {
          runId,
          error: "You do not have access to this run's output",
        },
      });
      this.unsubscribeAgentRunLogs(ws);
      return;
    }

    // An ended run's recording can open on its end: the start of its last
    // turn and any earlier turns are left out and counted, for the viewer to
    // load on request. Without a complete stored recording, the full path
    // below sends what was retained.
    if (session.endedAt && tailBytes) {
      await this.refreshRetainedTranscript({ session, runId });
      if (abortController.signal.aborted) return;
      const sent = await this.streamAgentRunTail({
        ws,
        runId,
        session,
        tailBytes,
        includeSessionHistory,
        signal: abortController.signal,
      });
      if (sent || abortController.signal.aborted) return;
    }

    let history = { complete: true, bytes: 0 };
    try {
      if (includeSessionHistory) {
        history = await this.streamAgentSessionHistory({
          ws,
          runId,
          session,
          signal: abortController.signal,
        });
      }
    } catch (error) {
      if (abortController.signal.aborted) return;
      logger.error(
        { error, taskId: session.taskId },
        "Could not read session history",
      );
      this.sendToClient(ws, {
        type: "agent_run_logs_error",
        payload: { runId, error: "Could not read session history" },
      });
      this.unsubscribeAgentRunLogs(ws);
      return;
    }
    if (abortController.signal.aborted) return;

    if (session.endedAt) {
      if (!tailBytes) await this.refreshRetainedTranscript({ session, runId });
      const decoder = new StringDecoder("utf8");
      const transcript = await agentRunTranscriptStore
        .stream({
          runId: session.id,
          onChunk: (chunk) => {
            const logs = decoder.write(chunk);
            if (logs && !abortController.signal.aborted) {
              this.sendToClient(ws, {
                type: "agent_run_logs",
                payload: { runId, logs },
              });
            }
          },
        })
        .catch((error) => {
          logger.warn(
            { error, sessionId: session.id, taskId: session.taskId },
            "Could not read the complete Agent run transcript",
          );
          return null;
        });
      if (abortController.signal.aborted) return;
      if (transcript?.isComplete) {
        const finalLogs = decoder.end();
        if (finalLogs) {
          this.sendToClient(ws, {
            type: "agent_run_logs",
            payload: { runId, logs: finalLogs },
          });
        }
        const readable = await this.streamReadableAgentRunTranscript({
          ws,
          runId,
          sessionId: session.id,
          taskId: session.taskId,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted) return;
        this.sendToClient(ws, {
          type: "agent_run_logs_ended",
          payload: {
            runId,
            source: "full",
            truncated: !history.complete,
            totalBytes: transcript.uncompressedBytes + history.bytes,
            ...(readable ? { readable } : {}),
          },
        });
        this.unsubscribeAgentRunLogs(ws);
        return;
      }

      if (session.logs) {
        this.sendToClient(ws, {
          type: "agent_run_logs",
          payload: { runId, logs: session.logs },
        });
      }
      const readable = await this.streamReadableAgentRunTranscript({
        ws,
        runId,
        sessionId: session.id,
        taskId: session.taskId,
        signal: abortController.signal,
      });
      if (abortController.signal.aborted) return;
      this.sendToClient(ws, {
        type: "agent_run_logs_ended",
        payload: {
          runId,
          source: "tail",
          truncated:
            !history.complete ||
            transcript?.isComplete === false ||
            Buffer.byteLength(session.logs ?? "", "utf8") >= RETAINED_LOG_BYTES,
          totalBytes: transcript?.uncompressedBytes,
          ...(readable ? { readable } : {}),
        },
      });
      this.unsubscribeAgentRunLogs(ws);
      return;
    }

    stream.on("data", (chunk: Buffer) => {
      this.sendToClient(ws, {
        type: "agent_run_logs",
        payload: { runId, logs: chunk.toString() },
      });
    });
    stream.on("end", () => {
      this.sendToClient(ws, {
        type: "agent_run_logs_ended",
        payload: { runId },
      });
      this.unsubscribeAgentRunLogs(ws);
    });

    try {
      const output = new AgentRuntimeOutputCapture({
        backend: resolveAgentRuntimeBackendDriver(session.backend),
        session,
        maxTranscriptBytes: RETAINED_LOG_BYTES,
        throwOnStreamError: true,
        // Not onTextDelta: that is a bounded preview, and a viewer that
        // joins after it is spent would see the run's oldest output, then
        // nothing more while the run goes on.
        onTerminalOutput: (chunk) => stream.write(chunk),
      });
      await output.follow(abortController.signal, lines);
      stream.end();
    } catch (error) {
      this.sendToClient(ws, {
        type: "agent_run_logs_error",
        payload: {
          runId,
          error: error instanceof Error ? error.message : "Could not read logs",
        },
      });
      this.unsubscribeAgentRunLogs(ws);
    }
  }

  /**
   * Re-read a run's output from its workspace and store it, for a run whose
   * terminal stays attachable (it keeps its key) and may have written more
   * since it ended.
   */
  private async refreshRetainedTranscript(params: {
    session: AgentRunRecord;
    runId: string;
  }): Promise<void> {
    const { session, runId } = params;
    if (!session.virtualApiKeyId) return;
    const backend = resolveAgentRuntimeBackendDriver(session.backend);
    const output = new AgentRuntimeOutputCapture({ backend, session });
    try {
      await output.recoverSnapshot(AbortSignal.timeout(30_000));
      if (output.observedTranscriptBytes > 0) {
        await agentRunTranscriptStore.persist({
          runId: session.id,
          transcript: output.completeTranscript,
          observedBytes: output.observedTranscriptBytes,
          readableTranscript: output.readableTranscript,
        });
      }
    } catch (error) {
      logger.warn(
        { error, runId },
        "Could not refresh retained terminal output",
      );
    }
  }

  /**
   * Send the end of an ended run's complete recording and close the stream.
   * False, having sent nothing, when no complete recording is stored.
   */
  private async streamAgentRunTail(params: {
    ws: WebSocket;
    runId: string;
    session: AgentRunRecord;
    tailBytes: number;
    includeSessionHistory: boolean;
    signal: AbortSignal;
  }): Promise<boolean> {
    const { ws, runId, session, signal } = params;
    const decoder = new StringDecoder("utf8");
    let sentOutput = false;
    const send = (logs: string) => {
      if (!logs || signal.aborted) return;
      sentOutput = true;
      this.sendToClient(ws, {
        type: "agent_run_logs",
        payload: { runId, logs },
      });
    };
    const fail = (error: unknown, message: string) => {
      logger.warn(
        { error, sessionId: session.id, taskId: session.taskId },
        message,
      );
      if (signal.aborted) return;
      this.sendToClient(ws, {
        type: "agent_run_logs_error",
        payload: { runId, error: message },
      });
      this.unsubscribeAgentRunLogs(ws);
    };
    let tail: Awaited<ReturnType<typeof agentRunTranscriptStore.streamTail>>;
    try {
      tail = await agentRunTranscriptStore.streamTail({
        runId: session.id,
        maxBytes: params.tailBytes,
        onChunk: (chunk) => send(decoder.write(chunk)),
      });
    } catch (error) {
      // Once part of the tail is out, the full recording cannot follow it:
      // the viewer would see the end of the run spliced in front of the run.
      if (!sentOutput) {
        logger.warn(
          { error, sessionId: session.id, taskId: session.taskId },
          "Could not read the end of the Agent run transcript",
        );
        return false;
      }
      fail(error, "Could not read the end of the recording");
      return true;
    }
    if (!tail || signal.aborted) return Boolean(tail);
    send(decoder.end());
    let historyBytes = 0;
    if (params.includeSessionHistory) {
      try {
        historyBytes = await this.sessionHistoryBytes(session);
      } catch (error) {
        fail(error, "Could not read session history");
        return true;
      }
    }
    if (signal.aborted) return true;
    const readable = await this.streamReadableAgentRunTranscript({
      ws,
      runId,
      sessionId: session.id,
      taskId: session.taskId,
      signal,
    });
    if (signal.aborted) return true;
    // A session's earlier turns are left out of a tail entirely, so they
    // count as omitted: a full subscription with the session's history
    // streams them along with the rest of this turn's recording.
    this.sendToClient(ws, {
      type: "agent_run_logs_ended",
      payload: {
        runId,
        source: "full",
        truncated: false,
        totalBytes: tail.uncompressedBytes + historyBytes,
        omittedBytes: tail.omittedBytes + historyBytes,
        ...(readable ? { readable } : {}),
      },
    });
    this.unsubscribeAgentRunLogs(ws);
    return true;
  }

  /** A session's earlier turns, a page at a time, oldest first. */
  private async *previousTurnPages(
    session: AgentRunRecord,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentRunRecord[]> {
    let afterId: string | undefined;
    while (!signal?.aborted) {
      const turns = await AgentRunModel.listPreviousTurns({
        run: session,
        afterId,
      });
      if (!turns.length) return;
      yield turns;
      afterId = turns.at(-1)?.id;
    }
  }

  /**
   * The stored size of a session's earlier turns: what
   * `streamAgentSessionHistory` counts, without sending them.
   */
  private async sessionHistoryBytes(session: AgentRunRecord): Promise<number> {
    let bytes = 0;
    for await (const turns of this.previousTurnPages(session)) {
      const sizes = await AgentRunTranscriptModel.findSizesByRunIds(
        turns.map((turn) => turn.id),
      );
      for (const turn of turns) {
        bytes += turnOutputBytes(turn, sizes.get(turn.id));
      }
    }
    return bytes;
  }

  private async streamAgentSessionHistory(params: {
    ws: WebSocket;
    runId: string;
    session: AgentRunRecord;
    signal: AbortSignal;
  }): Promise<{ complete: boolean; bytes: number }> {
    let complete = true;
    let bytes = 0;
    for await (const turns of this.previousTurnPages(
      params.session,
      params.signal,
    )) {
      for (const turn of turns) {
        if (params.signal.aborted) return { complete, bytes };
        const decoder = new StringDecoder("utf8");
        const send = (logs: string) => {
          if (logs && !params.signal.aborted)
            this.sendToClient(params.ws, {
              type: "agent_run_logs",
              payload: { runId: params.runId, logs },
            });
        };
        const transcript = await agentRunTranscriptStore.stream({
          runId: turn.id,
          onChunk: (chunk) => send(decoder.write(chunk)),
        });
        send(decoder.end());
        if (!transcript?.isComplete) {
          complete = false;
          send(turn.logs ?? "");
        }
        bytes += turnOutputBytes(turn, transcript?.uncompressedBytes);
        send("\r\n\u001b[0m");
      }
    }
    return { complete, bytes };
  }

  private async streamReadableAgentRunTranscript(params: {
    ws: WebSocket;
    runId: string;
    sessionId: string;
    taskId: string;
    signal: AbortSignal;
  }): Promise<
    { provider: string; version: number; totalBytes: number } | undefined
  > {
    const decoder = new StringDecoder("utf8");
    try {
      const transcript = await agentRunTranscriptStore.streamReadable({
        runId: params.sessionId,
        onChunk: (chunk) => {
          const logs = decoder.write(chunk);
          if (!logs || params.signal.aborted) return;
          this.sendToClient(params.ws, {
            type: "agent_run_logs",
            payload: {
              runId: params.runId,
              logs,
              channel: "readable",
            },
          });
        },
      });
      if (!transcript || params.signal.aborted) return undefined;
      const finalLogs = decoder.end();
      if (finalLogs) {
        this.sendToClient(params.ws, {
          type: "agent_run_logs",
          payload: {
            runId: params.runId,
            logs: finalLogs,
            channel: "readable",
          },
        });
      }
      return {
        provider: transcript.provider,
        version: transcript.version,
        totalBytes: transcript.uncompressedBytes,
      };
    } catch (error) {
      logger.warn(
        {
          error,
          sessionId: params.sessionId,
          taskId: params.taskId,
        },
        "Could not read the Agent run's readable transcript",
      );
      return undefined;
    }
  }

  private unsubscribeAgentRunLogs(ws: WebSocket): void {
    const subscription = this.agentRunLogsSubscriptions.get(ws);
    if (!subscription) return;
    this.agentRunLogsSubscriptions.delete(ws);
    subscription.abortController.abort();
    subscription.stream.destroy();
  }

  private cleanupAgentRunSubscriptions(ws: WebSocket): void {
    this.unsubscribeAgentRunAttach(ws);
    this.unsubscribeAgentRunLogs(ws);
  }

  /** The person a session acts as, or an Agent administrator. */
  private async mayControlSession(
    session: { actorUserId: string | null },
    clientContext: WebSocketClientContext,
  ): Promise<boolean> {
    if (session.actorUserId === clientContext.userId) return true;
    return ResourcePermissions.allows({
      userId: clientContext.userId,
      organizationId: clientContext.organizationId,
      resource: "agent",
      scope: "*",
      action: "update",
    });
  }

  /**
   * Output is readable by anyone who may attach (see mayAttachAgentRun),
   * anyone who may control the run, and its share or project recipients.
   * A share grants a view of the output, not the actor's live credentials.
   */
  private async mayViewSessionLogs(
    session: AgentRunRecord,
    clientContext: WebSocketClientContext,
  ): Promise<boolean> {
    if (await mayAttachAgentRun(session, clientContext)) return true;
    if (await this.mayControlSession(session, clientContext)) return true;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    const shared = await ResourcePermissionAccessModel.canRead({
      organizationId: clientContext.organizationId,
      userId: clientContext.userId,
      resource: "agentRun",
      scope: session.taskId,
    });
    // SPDX-SnippetEnd
    if (shared) return true;
    if (!session.projectId) return false;

    const project = await ProjectModel.findById(session.projectId);
    if (
      !project ||
      !(await ProjectAccessModel.userCanAccessProject({
        sessionAccess: true,
        project,
        userId: clientContext.userId,
        organizationId: clientContext.organizationId,
      }))
    ) {
      return false;
    }
    return ResourcePermissions.allows({
      userId: clientContext.userId,
      organizationId: clientContext.organizationId,
      resource: "conversation",
      scope: "*",
      action: "read",
    });
  }

  private async handleSubscribeMcpExec(params: {
    ws: WebSocket;
    serverId: string;
    clientContext: WebSocketClientContext;
    arrival?: number;
  }): Promise<void> {
    const { ws, serverId, clientContext, arrival } = params;
    const overtaken =
      arrival !== undefined && arrival !== this.mcpExecLatestArrival.get(ws);
    // A request that a later open or close overtook must not undo it.
    if (overtaken) return;
    this.unsubscribeMcpExec(ws);
    const opening = new AbortController();
    this.mcpExecOpenings.set(ws, opening);
    // The client may have gone while this message waited behind earlier
    // checks; its close cleanup ran before there was an opening to abort.
    if (ws.readyState !== WS.OPEN) opening.abort();
    try {
      await this.openMcpExecSession({ ws, serverId, clientContext, opening });
    } finally {
      if (this.mcpExecOpenings.get(ws) === opening) {
        this.mcpExecOpenings.delete(ws);
      }
    }
  }

  private async openMcpExecSession(params: {
    ws: WebSocket;
    serverId: string;
    clientContext: WebSocketClientContext;
    opening: AbortController;
  }): Promise<void> {
    const { ws, serverId, clientContext, opening } = params;
    const mcpServer = await McpServerModel.findById(
      serverId,
      clientContext.userId,
      clientContext.userIsMcpServerAdmin,
    );
    if (opening.signal.aborted) return;

    if (!mcpServer) {
      this.sendToClient(ws, {
        type: "mcp_exec_error",
        payload: { serverId, error: "MCP server not found" },
      });
      return;
    }

    // A shell runs commands inside the server's container in the cluster, so
    // it takes the right to manage installations, not just to see one: a
    // member's own installation does not open a shell.
    const mayOpenShell =
      clientContext.userIsMcpServerAdmin ||
      (await userHasPermission(
        clientContext.userId,
        clientContext.organizationId,
        "mcpServerInstallation",
        "update",
      ));
    if (opening.signal.aborted) return;
    if (!mayOpenShell) {
      this.sendToClient(ws, {
        type: "mcp_exec_error",
        payload: {
          serverId,
          error: "Opening a shell needs permission to manage MCP servers.",
        },
      });
      return;
    }

    logger.info(
      { serverId, userId: clientContext.userId },
      "Exec session starting",
    );

    const wake = await this.wakeMcpExecServer({
      ws,
      serverId,
      mcpServer,
      signal: opening.signal,
    });
    if (!wake.open) return;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    // Why a session ended (e.g. `/bin/sh` missing on a distroless image) can
    // arrive on two different K8s exec channels depending on the container
    // runtime: the status channel (a V1Status) and/or the output stream (the
    // OCI runtime's stderr). Capture both so the close event can tell the user
    // the real reason instead of a bare "Session terminated".
    let execStatus: k8s.V1Status | undefined;
    let capturedOutput = "";
    const captureExecOutput = (chunk: string) => {
      if (capturedOutput.length >= EXEC_OUTPUT_CAPTURE_LIMIT) return;
      capturedOutput += chunk.slice(
        0,
        EXEC_OUTPUT_CAPTURE_LIMIT - capturedOutput.length,
      );
    };

    try {
      const { k8sWs, podName } =
        await McpServerRuntimeManager.execIntoMcpServer(
          serverId,
          stdin,
          stdout,
          stderr,
          (status) => {
            execStatus = status;
          },
        );

      // The client left or re-opened the shell while the exec was attaching.
      if (opening.signal.aborted) {
        stdin.destroy();
        stdout.destroy();
        stderr.destroy();
        if (k8sWs.readyState <= 1) k8sWs.close();
        return;
      }

      this.mcpExecSubscriptions.set(ws, {
        serverId,
        stdin,
        stdout,
        stderr,
        k8sWs,
        endDemand:
          mcpServer.serverType === "local"
            ? this.holdMcpExecDemand({
                serverId,
                renewableCredentials: wake.renewableCredentials,
              })
            : undefined,
      });

      const command = McpServerRuntimeManager.getExecCommand(serverId);
      this.sendToClient(ws, {
        type: "mcp_exec_started",
        payload: { serverId, command, podName },
      });

      // Bridge K8s stdout/stderr -> client
      stdout.on("data", (chunk: Buffer) => {
        const data = chunk.toString();
        captureExecOutput(data);
        if (ws.readyState === WS.OPEN) {
          this.sendToClient(ws, {
            type: "mcp_exec_output",
            payload: { serverId, data },
          });
        }
      });

      stderr.on("data", (chunk: Buffer) => {
        const data = chunk.toString();
        captureExecOutput(data);
        if (ws.readyState === WS.OPEN) {
          this.sendToClient(ws, {
            type: "mcp_exec_output",
            payload: { serverId, data },
          });
        }
      });

      // K8s WS close -> notify client
      // A replaced session's socket closes after the new one has started; it
      // must not end the new session.
      const ownsSession = () =>
        this.mcpExecSubscriptions.get(ws)?.k8sWs === k8sWs;

      k8sWs.on("close", () => {
        if (!ownsSession()) return;
        const reason = describeExecFailure(execStatus, capturedOutput);
        logger.info({ serverId, reason }, "K8s exec WebSocket closed");
        if (ws.readyState === WS.OPEN) {
          this.sendToClient(ws, {
            type: "mcp_exec_closed",
            payload: { serverId, reason },
          });
        }
        this.unsubscribeMcpExec(ws);
      });

      k8sWs.on("error", (err: unknown) => {
        logger.error({ err, serverId }, "K8s exec WebSocket error");
        if (!ownsSession()) return;
        if (ws.readyState === WS.OPEN) {
          this.sendToClient(ws, {
            type: "mcp_exec_error",
            payload: { serverId, error: "K8s connection error" },
          });
        }
        this.unsubscribeMcpExec(ws);
      });
    } catch (error) {
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
      if (opening.signal.aborted) return;
      logger.error({ error, serverId }, "Failed to start exec session");

      let errorMsg = "Failed to exec into pod";
      if (error instanceof Error) {
        errorMsg = error.message;
      } else if (
        typeof error === "object" &&
        error !== null &&
        "message" in error
      ) {
        errorMsg = String((error as { message: unknown }).message);
      }

      this.sendToClient(ws, {
        type: "mcp_exec_error",
        payload: { serverId, error: errorMsg },
      });
    }
  }

  /**
   * Wake the server's pod before a shell attaches to it, through the same wake
   * a tool call uses. Returns false when the shell must not open: the wake
   * failed (the client has been told) or the client left while it waited.
   */
  private async wakeMcpExecServer(params: {
    ws: WebSocket;
    serverId: string;
    mcpServer: { name: string; serverType: string; catalogId: string | null };
    signal: AbortSignal;
  }): Promise<{ open: boolean; renewableCredentials: boolean }> {
    const { ws, serverId, mcpServer, signal } = params;
    const closed = { open: false, renewableCredentials: false };
    // Only a local server has a pod to wake.
    if (mcpServer.serverType !== "local") {
      return { open: true, renewableCredentials: false };
    }
    if (signal.aborted) return closed;

    // A wake that has not settled this fast has real work to do, so the client
    // is told to show it; an awake server answers well within it.
    const wakingNotice = setTimeout(() => {
      if (signal.aborted || ws.readyState !== WS.OPEN) return;
      this.sendToClient(ws, {
        type: "mcp_exec_waking",
        payload: { serverId },
      });
    }, MCP_EXEC_WAKING_NOTICE_DELAY_MS);

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    try {
      const catalogItem = mcpServer.catalogId
        ? await InternalMcpCatalogModel.findById(mcpServer.catalogId, {
            expandSecrets: false,
          })
        : null;
      if (signal.aborted) return closed;
      const renewableCredentials = Boolean(
        catalogItem?.localConfig?.environment?.some(
          (entry) => entry.credentialId,
        ),
      );
      await wakeMcpServerForDemand({
        mcpServerId: serverId,
        mcpServerName: mcpServer.name,
        hasCredentialEnvironment: renewableCredentials,
        abortSignal: signal,
        budgetMs: CONSOLE_WAKE_BUDGET_MS,
      });
      return { open: !signal.aborted, renewableCredentials };
    } catch (error) {
      if (signal.aborted) return closed;
      const { message, unexpected } = describeConsoleWakeFailure(
        error,
        mcpServer.name,
      );
      logger[unexpected ? "error" : "warn"](
        { err: error, serverId },
        "Could not wake the MCP server for a shell",
      );
      this.sendToClient(ws, {
        type: "mcp_exec_error",
        payload: { serverId, error: message },
      });
      return closed;
    } finally {
      clearTimeout(wakingNotice);
    }
    // SPDX-SnippetEnd
  }

  /**
   * An open shell is use of the server: hold its demand until the session
   * ends, so idle hibernation does not scale the pod away under the shell.
   * Returns the function that releases it.
   */
  private holdMcpExecDemand(params: {
    serverId: string;
    renewableCredentials: boolean;
  }): () => void {
    const { serverId, renewableCredentials } = params;
    let endDemand: () => void = () => {};
    const sessionOpen = new Promise<void>((resolve) => {
      endDemand = resolve;
    });
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // A server with renewable credentials also counts the shell as use of its
    // credential, so a credential rotation elsewhere waits instead of
    // replacing the pod under the shell, as it does for a tool call.
    (renewableCredentials
      ? mcpActiveUseTracker.trackCredentialUse(serverId, () => sessionOpen)
      : mcpActiveUseTracker.trackActiveUse(serverId, () => sessionOpen)
    ).catch((error) => {
      logger.warn(
        { err: error, serverId },
        "Could not record an open shell as use of the MCP server",
      );
    });
    // SPDX-SnippetEnd
    return endDemand;
  }

  private handleMcpExecInput(
    ws: WebSocket,
    serverId: string,
    data: string,
  ): void {
    const sub = this.mcpExecSubscriptions.get(ws);
    if (!sub || sub.serverId !== serverId) return;
    sub.stdin.write(data);
  }

  private handleMcpExecResize(
    ws: WebSocket,
    serverId: string,
    cols: number,
    rows: number,
  ): void {
    const sub = this.mcpExecSubscriptions.get(ws);
    if (!sub || sub.serverId !== serverId) return;

    const resizeMsg = JSON.stringify({ Width: cols, Height: rows });
    const resizeBuf = Buffer.alloc(resizeMsg.length + 1);
    resizeBuf[0] = 4; // SPDY channel 4 = resize
    resizeBuf.write(resizeMsg, 1);
    if (sub.k8sWs.readyState <= 1) {
      sub.k8sWs.send(resizeBuf);
    }
  }

  private unsubscribeMcpExec(ws: WebSocket): void {
    this.mcpExecOpenings.get(ws)?.abort();
    this.mcpExecOpenings.delete(ws);
    const sub = this.mcpExecSubscriptions.get(ws);
    if (!sub) return;

    sub.endDemand?.();
    sub.stdin.destroy();
    sub.stdout.destroy();
    sub.stderr.destroy();
    if (sub.k8sWs.readyState <= 1) {
      sub.k8sWs.close();
    }
    this.mcpExecSubscriptions.delete(ws);
    logger.info({ serverId: sub.serverId }, "MCP exec client unsubscribed");
  }

  /**
   * Start a standalone interval that periodically reports deployment status
   * metrics to Prometheus, independent of any WebSocket client subscriptions.
   */
  private startDeploymentMetricsPolling(): void {
    const reportMetrics = () => {
      try {
        const summary = McpServerRuntimeManager.statusSummary;
        const metricStatuses: Record<
          string,
          { serverName: string; state: string }
        > = {};
        for (const [serverId, deployment] of Object.entries(
          summary.mcpServers,
        )) {
          metricStatuses[serverId] = {
            serverName: deployment.serverName,
            state: deployment.state,
          };
        }
        reportMcpDeploymentStatuses(metricStatuses);
      } catch (error) {
        logger.error(
          { error },
          "Failed to report MCP deployment status metrics",
        );
      }
    };

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Report immediately, on every manager state refresh (so states shorter
    // than the interval — waking, a brief pending — reach the gauge the moment
    // they happen), and every 30 seconds as a reconciler for servers that
    // appear or vanish without a refresh event.
    // SPDX-SnippetEnd
    reportMetrics();
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    this.deploymentMetricsRefreshUnsubscribe =
      McpServerRuntimeManager.onDeploymentStatesRefreshed(reportMetrics);
    // SPDX-SnippetEnd
    this.deploymentMetricsInterval = setInterval(reportMetrics, 30_000);
  }

  private async handleSubscribeMcpDeploymentStatuses(
    ws: WebSocket,
    clientContext: WebSocketClientContext,
  ): Promise<void> {
    // Unsubscribe from any existing subscription first
    this.unsubscribeMcpDeploymentStatuses(ws);

    // Get accessible servers for this user.
    // NOTE: This list is captured once at subscription time. If servers are added/removed
    // after subscribing, the client won't see them until they re-subscribe (e.g. page refresh).
    const userIsPredefinedAdmin = await isPredefinedAdmin({
      userId: clientContext.userId,
      organizationId: clientContext.organizationId,
    });
    const localServerIds = await McpServerModel.findVisibleLocalIds({
      userId: clientContext.userId,
      isMcpServerAdmin: clientContext.userIsMcpServerAdmin,
      organizationId: clientContext.organizationId,
      isPredefinedAdmin: userIsPredefinedAdmin,
    });

    // Build statuses from the runtime manager for this client
    const buildStatuses = (
      summary: typeof McpServerRuntimeManager.statusSummary,
    ): Record<string, McpDeploymentStatusEntry> =>
      projectMcpDeploymentStatuses(summary, localServerIds);

    // Clients subscribe on every full page load and navigation, at the same
    // moment as the page's own API requests, and a full refresh is heavy work
    // on this event loop. Answer from the summary an earlier refresh filled,
    // and refresh only when it may be out of date — after this handler, never
    // inside it. Before any refresh there is nothing true to answer with, so
    // the first statuses follow that refresh.
    // The awaits above may outlive the socket: revalidate before registering,
    // or we would start polling for a dead client.
    if (ws.readyState !== WS.OPEN) {
      return;
    }
    let sentStatusesJson: string | null = null;
    if (this.lastMcpDeploymentRefreshAt > 0) {
      const statuses = buildStatuses(McpServerRuntimeManager.statusSummary);
      sentStatusesJson = JSON.stringify(statuses);
      this.sendToClient(ws, {
        type: "mcp_deployment_statuses",
        payload: { statuses },
      });
    }

    this.mcpDeploymentStatusSubscriptions.set(ws, {
      buildStatuses,
      // Unsent: the push after the refresh below sends whatever it finds.
      lastStatusesJson: sentStatusesJson ?? "",
    });
    this.startMcpDeploymentStatusPollingIfNeeded();

    if (!this.mcpDeploymentSummaryIsCurrent()) {
      setImmediate(() => {
        void this.refreshMcpDeploymentStates()
          .then(() => this.pushMcpDeploymentStatusesToSubscribers())
          .catch((error) => {
            logger.error(
              { error },
              "Failed to refresh MCP deployment statuses for a new subscriber",
            );
          });
      });
    }

    logger.info("MCP deployment status client subscribed");
  }

  private unsubscribeMcpDeploymentStatuses(ws: WebSocket): void {
    if (this.mcpDeploymentStatusSubscriptions.delete(ws)) {
      logger.info("MCP deployment status client unsubscribed");
    }
    if (this.mcpDeploymentStatusSubscriptions.size === 0) {
      if (this.mcpDeploymentStatusPollInterval) {
        clearInterval(this.mcpDeploymentStatusPollInterval);
        this.mcpDeploymentStatusPollInterval = null;
      }
      this.mcpDeploymentStatusRefreshUnsubscribe?.();
      this.mcpDeploymentStatusRefreshUnsubscribe = null;
    }
  }

  private startMcpDeploymentStatusPollingIfNeeded(): void {
    if (!this.mcpDeploymentStatusRefreshUnsubscribe) {
      // Event-driven path: the runtime manager refreshes states on K8s watch
      // events and notifies us — push the fresh statuses right away instead
      // of leaving subscribers to wait out the poll interval.
      this.mcpDeploymentStatusRefreshUnsubscribe =
        McpServerRuntimeManager.onDeploymentStatesRefreshed(() => {
          this.lastMcpDeploymentRefreshAt = Date.now();
          this.pushMcpDeploymentStatusesToSubscribers();
        });
    }
    if (this.mcpDeploymentStatusPollInterval) {
      return;
    }
    this.mcpDeploymentStatusPollInterval = setInterval(() => {
      void this.pollMcpDeploymentStatuses();
    }, 10_000);
  }

  /**
   * One shared tick for all subscribers: a single runtime refresh, then each
   * subscriber gets their own projection of the summary (subscribers may see
   * different servers, so payloads are per-subscriber and never broadcast).
   */
  private async pollMcpDeploymentStatuses(): Promise<void> {
    // A previous tick (or a subscribe-time refresh) is still running; skip.
    if (this.mcpDeploymentStatusRefreshInFlight) {
      return;
    }

    // With healthy K8s watch streams the runtime manager refreshes on
    // cluster events and notifies us to push — the poll is only a slow
    // resync safety net against missed events. Without watchers (missing
    // `watch` RBAC, streams down) it stays the primary refresh path.
    if (this.mcpDeploymentSummaryIsCurrent()) {
      return;
    }

    try {
      await this.refreshMcpDeploymentStates();
    } catch (error) {
      logger.error({ error }, "Failed to poll MCP deployment statuses");
      return;
    }

    this.pushMcpDeploymentStatusesToSubscribers();
  }

  /**
   * Diff-push the manager's current statusSummary to every subscriber. Safe
   * to call spuriously: per-subscriber JSON dedupe means an unchanged
   * summary sends nothing.
   */
  private pushMcpDeploymentStatusesToSubscribers(): void {
    const summary = McpServerRuntimeManager.statusSummary;
    for (const [ws, sub] of this.mcpDeploymentStatusSubscriptions) {
      // Isolate subscribers: one failing send must not stop the others
      try {
        if (ws.readyState !== WS.OPEN) {
          this.unsubscribeMcpDeploymentStatuses(ws);
          continue;
        }

        const statuses = sub.buildStatuses(summary);
        const statusesJson = JSON.stringify(statuses);
        if (statusesJson !== sub.lastStatusesJson) {
          this.sendToClient(ws, {
            type: "mcp_deployment_statuses",
            payload: { statuses },
          });
          // Mark delivered only after a successful send, so a throwing send
          // is retried on the next tick
          sub.lastStatusesJson = statusesJson;
        }
      } catch (error) {
        logger.error(
          { error },
          "Failed to send MCP deployment statuses to subscriber",
        );
      }
    }
  }

  /**
   * refreshAllStates mutates per-deployment state and is not concurrency-safe,
   * so overlapping invocations are skipped; a skipping caller reads the summary
   * left by the previous refresh. The awaited refresh is bounded: a K8s call
   * that never settles must not hold the guard forever and freeze polling for
   * every subscriber.
   */
  private async refreshMcpDeploymentStates(): Promise<void> {
    if (this.mcpDeploymentStatusRefreshInFlight) {
      return;
    }
    this.mcpDeploymentStatusRefreshInFlight = true;
    let timeoutTimer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        McpServerRuntimeManager.refreshAllStates(),
        new Promise<"timeout">((resolve) => {
          timeoutTimer = setTimeout(
            () => resolve("timeout"),
            MCP_DEPLOYMENT_STATUS_REFRESH_TIMEOUT_MS,
          );
        }),
      ]);
      if (result === "timeout") {
        logger.warn(
          { timeoutMs: MCP_DEPLOYMENT_STATUS_REFRESH_TIMEOUT_MS },
          "MCP deployment state refresh timed out; releasing poll guard",
        );
      } else {
        this.lastMcpDeploymentRefreshAt = Date.now();
      }
    } finally {
      clearTimeout(timeoutTimer);
      this.mcpDeploymentStatusRefreshInFlight = false;
    }
  }

  /**
   * Whether the runtime summary can be trusted without a refresh: the K8s
   * watch streams keep it current on cluster events, and the last full
   * refresh is inside the resync window that guards against missed events.
   */
  private mcpDeploymentSummaryIsCurrent(): boolean {
    return (
      McpServerRuntimeManager.deploymentStateWatchersActive &&
      this.lastMcpDeploymentRefreshAt > 0 &&
      Date.now() - this.lastMcpDeploymentRefreshAt <
        MCP_DEPLOYMENT_STATUS_WATCH_RESYNC_MS
    );
  }

  private sendToClient(ws: WebSocket, message: ServerWebSocketMessage): void {
    if (ws.readyState === WS.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  broadcast(message: ServerWebSocketMessage) {
    if (!this.wss) {
      logger.warn("WebSocket server not initialized");
      return;
    }

    const messageStr = JSON.stringify(message);
    const clientCount = this.wss.clients.size;

    let sentCount = 0;
    this.wss.clients.forEach((client) => {
      if (client.readyState === WS.OPEN) {
        client.send(messageStr);
        sentCount++;
      }
    });

    if (sentCount < clientCount) {
      logger.info(
        `Only sent to ${sentCount}/${clientCount} clients (some were not ready)`,
      );
    }

    logger.info(
      { message, sentCount },
      `Broadcasted message to ${sentCount} client(s)`,
    );
  }

  sendToClients(
    message: ServerWebSocketMessage,
    filter?: (client: WebSocket) => boolean,
  ) {
    if (!this.wss) {
      logger.warn("WebSocket server not initialized");
      return;
    }

    const messageStr = JSON.stringify(message);
    let sentCount = 0;

    this.wss.clients.forEach((client) => {
      if (client.readyState === WS.OPEN && (!filter || filter(client))) {
        client.send(messageStr);
        sentCount++;
      }
    });

    logger.info(
      { message, sentCount },
      `Sent message to ${sentCount} client(s)`,
    );
  }

  /**
   * Route MCP status broadcasts through `hub` so clients on every replica
   * receive them. Without it (tests, a process that never started the server)
   * broadcasts reach this process's clients only.
   */
  enableCrossReplicaDelivery(hub: PgNotifyHub): void {
    this.disableCrossReplicaDelivery();
    const channel = hub.fanout(CROSS_REPLICA_CHANNEL);
    const unsubscribe = channel.subscribe((message) =>
      this.deliverCrossReplicaEvent(message),
    );
    this.crossReplica = { hub, channel, unsubscribe };
  }

  stop() {
    this.disableCrossReplicaDelivery();
    this.mcpDeploymentStatusRefreshUnsubscribe?.();
    this.mcpDeploymentStatusRefreshUnsubscribe = null;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    this.deploymentMetricsRefreshUnsubscribe?.();
    this.deploymentMetricsRefreshUnsubscribe = null;
    // SPDX-SnippetEnd

    if (this.deploymentMetricsInterval) {
      clearInterval(this.deploymentMetricsInterval);
      this.deploymentMetricsInterval = null;
    }
    if (this.softDeletedSweepInterval) {
      clearInterval(this.softDeletedSweepInterval);
      this.softDeletedSweepInterval = null;
    }
    for (const [ws] of this.mcpLogsSubscriptions) {
      this.unsubscribeMcpLogs(ws);
    }
    for (const opening of this.mcpExecOpenings.values()) opening.abort();
    this.mcpExecOpenings.clear();
    for (const [ws] of this.mcpExecSubscriptions) {
      this.unsubscribeMcpExec(ws);
    }
    for (const [ws] of this.mcpDeploymentStatusSubscriptions) {
      this.unsubscribeMcpDeploymentStatuses(ws);
    }
    // End live terminals here, not from each socket's later close event, so
    // their detach audit rows are tracked before shutdown drains and closes
    // the database.
    for (const [ws] of this.agentRunAttachSubscriptions) {
      this.unsubscribeAgentRunAttach(ws);
    }
    this.clientContexts.clear();

    for (const httpServer of this.httpServers) {
      if (this.upgradeListener) httpServer.off("upgrade", this.upgradeListener);
    }
    this.httpServers = [];
    this.upgradeListener = null;

    if (this.wss) {
      this.wss.clients.forEach((client) => {
        client.close();
      });

      this.wss.close(() => {
        logger.info("WebSocket server closed");
      });
      this.wss = null;
    }

    // An upgraded socket is no longer an HTTP connection: closeAllConnections()
    // skips it, and the HTTP server's close() waits for it. Clients get a
    // moment to finish the close handshake; realtime sessions and peers that
    // do not answer are cut, so shutdown is not held until its deadline.
    const stillOpen = [...this.upgradedSockets];
    if (stillOpen.length > 0) {
      setTimeout(() => {
        for (const socket of stillOpen) socket.destroy();
      }, UPGRADED_SOCKET_CLOSE_GRACE_MS).unref();
    }
  }

  getClientCount(): number {
    return this.wss?.clients.size ?? 0;
  }

  private async authenticateConnection(
    request: IncomingMessage,
  ): Promise<WebSocketClientContext | null> {
    const headers = new Headers(request.headers as HeadersInit);

    try {
      const session = await betterAuth.api.getSession({
        headers,
        query: { disableCookieCache: true },
      });

      if (session?.user?.id) {
        const { organizationId, ...user } = await UserModel.getById(
          session.user.id,
        );
        // Deactivated in the identity provider (SCIM): no connection.
        if (user.softDeleted) return null;
        return {
          userId: user.id,
          organizationId,
          userIsMcpServerAdmin: await isMcpInstallationAdmin({
            userId: user.id,
            organizationId,
          }),
        };
      }
    } catch (_sessionError) {
      // Fall through to API key verification
    }

    const authHeader = headers.get("authorization");
    if (authHeader) {
      try {
        const apiKeyResult = await betterAuth.api.verifyApiKey({
          body: { key: authHeader },
        });

        if (apiKeyResult?.valid && apiKeyResult.key?.referenceId) {
          const { organizationId, ...user } = await UserModel.getById(
            apiKeyResult.key.referenceId,
          );
          // Deactivated in the identity provider (SCIM): no connection.
          if (user.softDeleted) return null;
          return {
            userId: user.id,
            organizationId,
            userIsMcpServerAdmin: await isMcpInstallationAdmin({
              userId: user.id,
              organizationId,
            }),
          };
        }
      } catch (_apiKeyError) {
        return null;
      }
    }

    return null;
  }

  private getClientContext(ws: WebSocket): WebSocketClientContext | null {
    const context = this.clientContexts.get(ws);
    if (!context) {
      this.sendUnauthorized(ws);
      return null;
    }

    return context;
  }

  /**
   * Close the connections of users the identity provider deactivated (SCIM)
   * since they connected. Runs on a timer on every replica, so a connection
   * that only receives, such as a log or shell stream, is closed too.
   */
  private async closeSoftDeletedClients(): Promise<void> {
    const userIds = new Set(
      [...this.clientContexts.values()].map((context) => context.userId),
    );
    const softDeleted = await UserModel.findSoftDeletedIds([...userIds]);
    if (softDeleted.size === 0) return;
    for (const [ws, context] of this.clientContexts) {
      if (softDeleted.has(context.userId)) this.sendUnauthorized(ws);
    }
  }

  private sendUnauthorized(ws: WebSocket): void {
    this.sendToClient(ws, {
      type: "error",
      payload: { message: "Unauthorized" },
    });
    ws.close(4401, "Unauthorized");
  }

  broadcastMcpInstallationStatus(
    serverId: string,
    status: LocalMcpInstallationState,
    error: string | null,
  ): void {
    this.relayToAllReplicas({
      kind: "mcp_installation_status",
      serverId,
      status,
      // Bounded so the event always fits a NOTIFY payload.
      error: error === null ? null : error.slice(0, MAX_RELAYED_ERROR_LENGTH),
    });
  }

  broadcastMcpServersChanged(params: {
    organizationId: string | null;
    serverIds?: string[];
    catalogIds?: string[];
  }): void {
    const serverIds = [...new Set(params.serverIds ?? [])];
    const catalogIds = [...new Set(params.catalogIds ?? [])];
    if (serverIds.length === 0 && catalogIds.length === 0) return;

    // A bulk uninstall can name more ids than one NOTIFY payload holds; split
    // it, since clients evict each id independently.
    for (let start = 0; ; start += MAX_RELAYED_IDS_PER_EVENT) {
      const serverChunk = serverIds.slice(
        start,
        start + MAX_RELAYED_IDS_PER_EVENT,
      );
      const catalogChunk = catalogIds.slice(
        start,
        start + MAX_RELAYED_IDS_PER_EVENT,
      );
      if (serverChunk.length === 0 && catalogChunk.length === 0) break;
      this.relayToAllReplicas({
        kind: "mcp_servers_changed",
        organizationId: params.organizationId,
        serverIds: serverChunk,
        catalogIds: catalogChunk,
      });
    }
  }

  broadcastConversationUpdated(
    ownerUserId: string,
    organizationId: string,
    conversationId: string,
  ): void {
    if (!this.wss) return;
    this.sendToClients(
      { type: "conversation_updated", payload: { conversationId } },
      (client) => {
        const ctx = this.clientContexts.get(client);
        // Scope to the owner's org too: a user with sockets in multiple orgs
        // must not receive a conversation event for an org they aren't on.
        return (
          ctx?.userId === ownerUserId && ctx.organizationId === organizationId
        );
      },
    );
  }

  /**
   * Push one validation run's progress to the user who started it, on every
   * replica: the run's request and that user's socket rarely share a pod.
   * Fire-and-forget; a file's steps are trimmed to fit one relay message.
   */
  sendOpenAppaValidationProgress(params: {
    userId: string;
    organizationId: string;
    payload: OpenAppaValidationProgressMessage["payload"];
  }): void {
    this.relayToAllReplicas(fitValidationProgressEvent(params));
  }

  private relayToAllReplicas(event: CrossReplicaEvent): void {
    if (!this.crossReplica) {
      this.deliverToLocalClients(event);
      return;
    }
    // Publishing delivers to this replica's subscriber synchronously, then
    // fans out to the others; the hub drops its own echo.
    void this.crossReplica.channel.publish(JSON.stringify(event));
  }

  private deliverCrossReplicaEvent(message: string): void {
    let event: CrossReplicaEvent;
    try {
      event = CrossReplicaEventSchema.parse(JSON.parse(message));
    } catch (error) {
      logger.warn({ error }, "Ignoring a malformed cross-replica MCP event");
      return;
    }
    this.deliverToLocalClients(event);
  }

  private deliverToLocalClients(event: CrossReplicaEvent): void {
    if (!this.wss) return;

    if (event.kind === "mcp_installation_status") {
      // Clients classify runtime alerts from both feeds together. A reinstall
      // reports "success" only after the installing replica has seen the new
      // pod ready, but the deployment feed is pushed on watch events and can
      // still carry the restart gap ("not_created"), which reads as "Not
      // running" until the next push. Send this replica's current deployment
      // states first so a client never pairs a fresh installation status with
      // a stale runtime state.
      this.pushMcpDeploymentStatusesToSubscribers();
      this.broadcast({
        type: "mcp_installation_status",
        payload: {
          serverId: event.serverId,
          status: event.status,
          error: event.error,
        },
      });
      return;
    }

    if (event.kind === "openappa_validation_progress") {
      const { userId, organizationId, payload } = event;
      this.sendToClients(
        { type: "openappa_validation_progress", payload },
        (client) => {
          const context = this.clientContexts.get(client);
          return (
            context?.userId === userId &&
            context.organizationId === organizationId
          );
        },
      );
      return;
    }

    const { organizationId, serverIds, catalogIds } = event;
    this.sendToClients(
      {
        type: "mcp_servers_changed",
        payload: { change: "uninstalled", serverIds, catalogIds },
      },
      (client) => {
        const context = this.clientContexts.get(client);
        return (
          context !== undefined &&
          (organizationId === null || context.organizationId === organizationId)
        );
      },
    );
  }

  private disableCrossReplicaDelivery(): void {
    if (!this.crossReplica) return;
    const { hub, unsubscribe } = this.crossReplica;
    this.crossReplica = null;
    unsubscribe();
    void hub.close();
  }
}

const websocketService = new WebSocketService();

/**
 * Push an install-status update to connected clients on every replica. Call this from
 * any code path that writes mcp_server.local_installation_status so the UI
 * doesn't depend on the 2s React Query poll catching the change.
 */
export function broadcastMcpInstallationStatus(
  serverId: string,
  status: LocalMcpInstallationState,
  error: string | null = null,
): void {
  websocketService.broadcastMcpInstallationStatus(serverId, status, error);
}

/**
 * Push MCP removals to every open client in the affected organization, on
 * every replica.
 */
export function broadcastMcpServersChanged(params: {
  organizationId: string | null;
  serverIds?: string[];
  catalogIds?: string[];
}): void {
  websocketService.broadcastMcpServersChanged(params);
}

/**
 * Notify a conversation's owner that a message landed, so the sidebar
 * new-messages indicator refreshes even when the owner's client missed the
 * stream completion. Scoped to the owner's (user, org) — other users' and
 * other-org connections are untouched.
 */
export function broadcastConversationUpdated(
  ownerUserId: string,
  organizationId: string,
  conversationId: string,
): void {
  websocketService.broadcastConversationUpdated(
    ownerUserId,
    organizationId,
    conversationId,
  );
}

export default websocketService;

// Upper bound on one shared deployment-status refresh: releases the poll
// guard even if a K8s call never settles.
/** How often open connections are checked for users deactivated since. */
const SOFT_DELETED_SWEEP_INTERVAL_MS = 30_000;
const MCP_DEPLOYMENT_STATUS_REFRESH_TIMEOUT_MS = 60_000;
/**
 * Minimum age of the last state refresh before a poll tick re-polls K8s
 * while the runtime's watch streams are healthy. Watch events drive
 * refreshes; this only bounds staleness if an event is missed.
 */
const MCP_DEPLOYMENT_STATUS_WATCH_RESYNC_MS = 60_000;

// How much exec output we keep to diagnose why a session ended. The OCI
// start-failure error is short and arrives first, so a small head is plenty.
const EXEC_OUTPUT_CAPTURE_LIMIT = 4096;

// A server that is already awake answers the wake at once; only a wake still
// running after this delay is reported to the client as "waking".
const MCP_EXEC_WAKING_NOTICE_DELAY_MS = 750;

// Markers the container runtime emits when it can't start the exec'd binary
// (i.e. the shell itself is missing). Deliberately specific — these are
// runtime-generated and won't appear from a normal shell command's output, so
// matching them won't misfire on e.g. `cat /missing` inside a working shell.
const SHELL_START_FAILURE =
  /OCI runtime exec failed|unable to start container process|exec:\s+".*?":.*?(?:no such file|not found)|executable file not found|exec format error/i;

/**
 * Translate a K8s exec session's end into a human-readable reason. Returns
 * undefined for a clean exit so the UI keeps its generic "Session terminated".
 *
 * The cause can land on either of two exec channels depending on the runtime:
 * the status channel (`status.message`) or the output stream (the OCI error
 * written to stderr). The most important case — a distroless MCP image with no
 * `/bin/sh` — shows up as a "no such file"/"failed to start container process"
 * error, which we turn into an actionable hint regardless of which channel
 * carried it.
 */
function describeExecFailure(
  status: k8s.V1Status | undefined,
  output: string,
): string | undefined {
  if (SHELL_START_FAILURE.test(`${status?.message ?? ""}\n${output}`)) {
    return "No shell found in this container image — it looks like a distroless/minimal image without /bin/sh. Use the Logs or Inspector tabs, or attach a debug container to inspect it.";
  }

  if (status?.status === "Failure") {
    return (
      status.message || status.reason || "Session ended with a failure status."
    );
  }

  return undefined;
}

// =============================================================================
// Internal
// =============================================================================

const CROSS_REPLICA_CHANNEL = "websocket_mcp_events";
const MAX_RELAYED_ERROR_LENGTH = 4_000;
const MAX_RELAYED_IDS_PER_EVENT = 50;
/** Room left for a relayed event under the hub's 7,900-byte NOTIFY envelope. */
const MAX_RELAYED_EVENT_BYTES = 7_600;
const MAX_PROGRESS_ERROR_LENGTH = 2_000;
const MAX_PROGRESS_STEP_ERROR_LENGTH = 500;

const ValidationStatusSchema = z.enum(["passed", "failed", "cannot_run"]);
const ValidationProgressPayloadSchema = z.discriminatedUnion("phase", [
  z.object({
    token: z.string(),
    phase: z.literal("started"),
    paths: z.array(z.string()),
  }),
  z.object({
    token: z.string(),
    phase: z.literal("file_started"),
    path: z.string(),
  }),
  z.object({
    token: z.string(),
    phase: z.literal("file_finished"),
    path: z.string(),
    status: ValidationStatusSchema,
    assertionCount: z.number(),
    durationMs: z.number(),
    error: z.string().nullable().optional(),
    steps: z.array(
      z.object({
        line: z.number(),
        tool: z.string(),
        expected: z.string(),
        actual: z.string().nullable(),
        status: ValidationStatusSchema,
        error: z.string().nullable().optional(),
      }),
    ),
  }),
  z.object({
    token: z.string(),
    phase: z.literal("finished"),
    runId: z.string().nullable(),
    error: z.string().optional(),
  }),
]);

const CrossReplicaEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("mcp_installation_status"),
    serverId: z.string(),
    status: z.enum(LOCAL_MCP_INSTALLATION_STATES),
    error: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("mcp_servers_changed"),
    organizationId: z.string().nullable(),
    serverIds: z.array(z.string()),
    catalogIds: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("openappa_validation_progress"),
    userId: z.string(),
    organizationId: z.string(),
    payload: ValidationProgressPayloadSchema,
  }),
]);

type CrossReplicaEvent = z.infer<typeof CrossReplicaEventSchema>;
type ValidationProgressEvent = Extract<
  CrossReplicaEvent,
  { kind: "openappa_validation_progress" }
>;

/**
 * Bounds a progress event so it always fits one NOTIFY payload, measured as
 * the hub sends it: JSON-encoded again inside its envelope. Error text is cut
 * first; then a file's steps are dropped, passed ones before the failing or
 * unrunnable ones the reader needs. The recorded run keeps every step.
 */
function fitValidationProgressEvent(params: {
  userId: string;
  organizationId: string;
  payload: OpenAppaValidationProgressMessage["payload"];
}): ValidationProgressEvent {
  const event = { kind: "openappa_validation_progress" as const, ...params };
  const { payload } = params;
  switch (payload.phase) {
    // Paths are short in practice. An event over the NOTIFY limit still
    // reaches this replica's clients; the hub logs the miss.
    case "started":
    case "file_started":
      return event;
    case "finished":
      return payload.error === undefined
        ? event
        : {
            ...event,
            payload: {
              ...payload,
              error: truncate(payload.error, MAX_PROGRESS_ERROR_LENGTH),
            },
          };
  }
  const fitted = {
    ...payload,
    error:
      payload.error == null
        ? payload.error
        : truncate(payload.error, MAX_PROGRESS_ERROR_LENGTH),
    steps: [] as typeof payload.steps,
  };
  let size = relayedSize({ ...event, payload: fitted });
  const ranked = payload.steps
    .map((step, index) => ({
      index,
      step: {
        ...step,
        error:
          step.error == null
            ? step.error
            : truncate(step.error, MAX_PROGRESS_STEP_ERROR_LENGTH),
      },
    }))
    .sort(
      (a, b) =>
        Number(a.step.status === "passed") -
          Number(b.step.status === "passed") || a.index - b.index,
    );
  const kept: typeof ranked = [];
  for (const entry of ranked) {
    // Inside the envelope a step adds its escaped encoding and a comma.
    const added = relayedSize(entry.step) - 1;
    if (size + added > MAX_RELAYED_EVENT_BYTES) continue;
    size += added;
    kept.push(entry);
  }
  fitted.steps = kept.sort((a, b) => a.index - b.index).map(({ step }) => step);
  return { ...event, payload: fitted };
}

/** Bytes `value` takes once encoded as a string inside a fan-out envelope. */
function relayedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
}

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

/**
 * Same endpoint choice as the chat and A2A notifiers: polling compatibility
 * describes the database endpoint (a transaction pooler cannot hold a
 * LISTEN), so it applies here too and degrades to same-replica delivery.
 */
function createCrossReplicaNotifyHub(): PgNotifyHub {
  return config.chat.activeRun.pollingCompatibilityEnabled
    ? createPollingNotifyHub()
    : createPostgresNotifyHub(
        config.chat.activeRun.notifyDatabaseUrl || config.database.url,
      );
}

/**
 * What a turn's output counts for: its stored recording's size, or its
 * retained log's when nothing is stored.
 */
function turnOutputBytes(
  turn: Pick<AgentRunRecord, "logs">,
  storedBytes: number | undefined,
): number {
  return storedBytes ?? Buffer.byteLength(turn.logs ?? "", "utf8");
}
