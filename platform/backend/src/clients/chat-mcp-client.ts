import { setTimeout as sleep } from "node:timers/promises";
import {
  ApiError,
  isAgentTool,
  isBrowserMcpTool,
  isChatImplicitArchestraToolShortName,
  isSkillTool,
  LOOPBACK_HOST,
  MCP_APPS_CLIENT_EXTENSION_CAPABILITIES,
  type ModelSelection,
  SOURCE_HEADER,
  TimeInMs,
  TOOL_POST_AGENT_RUN_FILE_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
} from "@archestra/shared";
import type {
  McpUiResourceCsp,
  McpUiResourcePermissions,
  McpUiToolMeta,
} from "@modelcontextprotocol/ext-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "ai";
import type { GeneratedImageSink } from "@/agents/generated-images";
import {
  archestraMcpBranding,
  getListedAgentTools,
  getSkillDelegationTools,
} from "@/archestra-mcp-server";
import { isOpenappaTool } from "@/archestra-mcp-server/openappa";
import {
  isServiceAccountUserId,
  serviceAccountIdFromUserId,
} from "@/auth/service-account-user-id";
import { CacheKey, LRUCacheManager } from "@/cache-manager";
import type { ChatMcpElicitationBridge } from "@/clients/chat-mcp-elicitation";
import type { ChatTaskBridge } from "@/clients/chat-task-bridge";
import {
  buildAgentDelegationTool,
  buildMcpGatewayTool,
  type ChatToolContext,
  type McpGatewayToken,
} from "@/clients/chat-tool-builder";
import { internalCallHeader } from "@/clients/internal-call";
import type { SubagentToolStreamBridge } from "@/clients/subagent-tool-stream";
import { ToolCallRepeatTracker } from "@/clients/tool-call-repeat-tracker";
import config from "@/config";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";
import type { CollectedHookRun } from "@/hooks/hook-run-parts";
import type { KbChunkForQuoteCheck } from "@/knowledge-base/quote-verification";
import logger from "@/logging";
import {
  AgentModel,
  AgentTeamModel,
  ServiceAccountModel,
  TeamModel,
  TeamTokenModel,
  ToolModel,
  UserTokenModel,
} from "@/models";
import { onAgentToolSurfaceChange } from "@/models/agent-tool-surface";
import { isAppaDelegatedRun } from "@/openappa/service";
import type { SubagentBinding } from "@/openappa/subagent-binding";
import {
  type A2AOAuthExecution,
  authorizeA2AOAuthExecution,
  buildAgentMcpToolList,
} from "@/routes/mcp-gateway/utils";
import { agentToolExclusionsService } from "@/services/agent-tool-exclusions";
import { resolveSessionExternalIdpToken } from "@/services/identity-providers/session-token";
import type { ClientCapabilitiesWithExtensions } from "@/types/mcp-capabilities";
import { drainScopeHeaders } from "@/utils/drain-scope";
import { buildMcpClientInfo } from "@/utils/mcp-client-info";
import { isFetchConnectivityError } from "@/utils/network-errors";

/**
 * MCP Gateway base URL (internal)
 * Chat connects to the MCP Gateway endpoint with profile ID in path.
 * Derives from the configured API port to work in multi-pod deployments.
 *
 * The gateway is served by this same process — the worker pod registers it on
 * its own listener too — so the dial never leaves the loopback interface.
 * Addressed by {@link LOOPBACK_HOST} rather than `localhost`, which resolves to
 * the `::1` address this IPv4-only server never listens on.
 */
const MCP_GATEWAY_BASE_URL = `http://${LOOPBACK_HOST}:${config.api.port}/v1/mcp`;

/**
 * Build the MCP client transport for the loopback gateway.
 *
 * Shared by `getChatMcpClient` and the loopback-fetch integration test so the
 * test drives the exact production construction — most importantly the
 * `loopbackGatewayFetch` wiring below, which is the whole fix.
 *
 * @public — used by getChatMcpClient and the loopback-fetch integration test
 */
export function createLoopbackGatewayTransport(
  mcpGatewayUrl: string,
  authToken: string,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(mcpGatewayUrl), {
    fetch: loopbackGatewayFetch,
    requestInit: {
      headers: new Headers({
        ...internalCallHeader(),
        Authorization: `Bearer ${authToken}`,
        Accept: "application/json, text/event-stream",
        // Tells the gateway's call log this is the built-in chat, not an
        // outside agent holding the same personal token.
        [SOURCE_HEADER]: "chat",
      }),
    },
  });
}

/**
 * GET on the gateway opens the legacy HTTP+SSE stream, which this Streamable
 * HTTP client has no use for: nothing is ever pushed to it. Answer the SDK's
 * optional poll locally instead of holding a loopback connection open and
 * paying its DB-backed authentication work.
 * This transport has no authProvider; adding one would require limiting this
 * shortcut to the gateway URL so OAuth metadata GET requests reach the network.
 */
const loopbackGatewayFetch: FetchLike = (url, init) => {
  if ((init?.method ?? "GET").toUpperCase() === "GET") {
    return Promise.resolve(
      new Response(null, { status: 405, statusText: "Method Not Allowed" }),
    );
  }
  const headers = new Headers(init?.headers);
  // The transport can outlive the turn that created it.
  headers.delete("x-archestra-drain-scope");
  for (const [name, value] of Object.entries(drainScopeHeaders()))
    headers.set(name, value);
  return fetch(url, { ...init, headers });
};

/**
 * Raised when the agent's MCP tool set could not be fetched (no gateway token,
 * the gateway connection failed, or `tools/list` threw) — as distinct from an
 * agent that genuinely exposes no model-visible tools. Callers must not stream
 * the model with an empty tool set on failure: the agent's system prompt still
 * demands tool calls, so the model hallucinates them as text. Surfaces as a 503
 * through the Fastify error handler; `internalCode` discriminates it from other
 * 503s for callers and tests.
 *
 * @public — thrown from getChatMcpTools, asserted in its tests
 */
export class McpToolsUnavailableError extends ApiError {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(503, `MCP tools unavailable: ${reason}`, "mcp_tools_unavailable");
    // The underlying failure, so error tracking shows why the gateway
    // connection failed instead of only that it did.
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

// Idle TTL for conversation-scoped MCP clients. These sessions are expensive
// enough that we do not want them to linger forever after a chat/browser tab
// is abandoned, but they should survive normal pauses within an active session.
// Fifteen minutes is long enough to avoid thrashing during typical chat usage
// while still reclaiming orphaned browser/MCP state within the same workday.
const CHAT_MCP_CLIENT_IDLE_TTL_MS = 15 * TimeInMs.Minute;

/**
 * Maximum client cache size to prevent unbounded memory growth.
 * Each entry is an MCP Client connection, which consumes resources.
 */
const MAX_CLIENT_CACHE_SIZE = 500;

/**
 * Client cache per agent + user combination using LRU eviction.
 * Key: `${agentId}:${userId}`, Value: MCP Client
 *
 * Uses onEviction callback to properly close() clients when evicted,
 * preventing connection leaks.
 */
const clientCache = new LRUCacheManager<Client>({
  maxSize: MAX_CLIENT_CACHE_SIZE,
  defaultTtl: CHAT_MCP_CLIENT_IDLE_TTL_MS,
  onEviction: (key: string, client: unknown) => {
    try {
      (client as Client).close();
      logger.info({ cacheKey: key }, "Closed evicted MCP client connection");
    } catch (error) {
      logger.warn(
        { cacheKey: key, error },
        "Error closing evicted MCP client (non-fatal)",
      );
    }
    clientLastValidatedAt.delete(key);
  },
});

/**
 * Tool cache TTL - 30 seconds to avoid hammering MCP Gateway
 */
const TOOL_CACHE_TTL_MS = 30 * TimeInMs.Second;
const CLIENT_PING_TIMEOUT_MS = 5 * TimeInMs.Second;
const CLIENT_PING_VALIDATION_INTERVAL_MS = 30 * TimeInMs.Second;
const CLIENT_CONNECT_TIMEOUT_MS = 15 * TimeInMs.Second;
/** The `Retry-After` the gateway sends when its authentication is busy. */
const TRANSIENT_CONNECT_RETRY_DELAY_MS = 1 * TimeInMs.Second;

/**
 * Maximum tool cache size to prevent unbounded memory growth.
 * With 30s TTL and typical conversation patterns, 1000 entries should handle
 * ~1000 concurrent conversations with comfortable headroom.
 */
const MAX_TOOL_CACHE_SIZE = 1000;

/**
 * In-memory tool cache per agent + user + prompt + conversation using LRU eviction.
 *
 * Note: This cannot use the distributed cacheManager because Tool objects contain
 * execute functions which cannot be serialized to PostgreSQL JSONB.
 *
 * For multi-pod deployments, sticky sessions should be used to ensure all
 * requests for a conversation hit the same pod. Without sticky sessions,
 * requests may be routed to different pods, causing frequent cache misses.
 * This degrades performance (repeated tool fetches from MCP Gateway) but
 * does not affect correctness - tools will still work, just slower.
 */
/**
 * A cached tool set plus the `ChatToolContext` its wrappers close over. The
 * context is retained so the per-run `repeatTracker` can be reset on each cache
 * hit (the cache is keyed per agent/user/scope and outlives a single run).
 */
interface CachedToolSet {
  tools: Record<string, Tool>;
  context: ChatToolContext;
}

const toolCache = new LRUCacheManager<CachedToolSet>({
  maxSize: MAX_TOOL_CACHE_SIZE,
  defaultTtl: TOOL_CACHE_TTL_MS,
});

const clientLastValidatedAt = new Map<string, number>();

/**
 * UI resource cache TTL — 60 seconds.
 * UI resources (MCP App HTML) rarely change during a conversation, so a
 * generous TTL avoids repeated round-trips through the MCP gateway.
 */
const UI_RESOURCE_CACHE_TTL_MS = 60 * TimeInMs.Second;

const uiResourceCache = new LRUCacheManager<ToolUiResourceData | null>({
  maxSize: 500,
  defaultTtl: UI_RESOURCE_CACHE_TTL_MS,
});

/** @public — exported for testability (test cleanup) */
export function clearUiResourceCache(): void {
  uiResourceCache.clear();
}

/**
 * Generate cache key from agentId, userId, and optional isolation key
 * (conversation id in UI chat, generated execution key in headless runs).
 * When provided, each conversation/execution gets its own MCP client and
 * therefore its own browser instance for proper isolation.
 */
function getCacheKey(
  agentId: string,
  userId: string,
  isolationKey?: string,
): string {
  if (isolationKey) {
    return `${agentId}:${userId}:${isolationKey}`;
  }
  return `${agentId}:${userId}`;
}

/**
 * Generate the full cache key for tool cache
 * Includes the isolation key because browser tools need correct tab selection
 */
function getToolCacheKey(params: {
  agentId: string;
  userId: string;
  isolationKey?: string;
  delegationChain?: string;
  sessionId?: string;
  parentLlm?: ModelSelection;
  suppressContentLogging?: boolean;
}): `${typeof CacheKey.ChatMcpTools}-${string}` {
  const {
    agentId,
    userId,
    isolationKey,
    delegationChain,
    sessionId,
    parentLlm,
    suppressContentLogging,
  } = params;
  const baseKey = getCacheKey(agentId, userId);
  const parts = [baseKey];
  if (isolationKey) parts.push(isolationKey);
  // One agent can run at several depths of a delegation tree, concurrently and
  // under one isolation key. Each depth needs its own entry: the tools close
  // over the chain, which the executor reads to detect delegation cycles.
  if (delegationChain) parts.push(delegationChain);
  // The fork's advertised tiers depend on the model and key the run is on.
  if (parentLlm) parts.push(`${parentLlm.modelId}/${parentLlm.apiKeyId ?? ""}`);
  // The tools close over the session id too, and record it on every call they
  // persist, so a run filed under another session must not reuse them. UI
  // chat keys both by the conversation id, which leaves its key unchanged.
  if (sessionId && sessionId !== isolationKey)
    parts.push(`session=${sessionId}`);
  if (suppressContentLogging) parts.push("encrypted");
  return `${CacheKey.ChatMcpTools}-${parts.join(":")}`;
}

/** @public — exported for testability */
export const __test = {
  setCachedClient(cacheKey: string, client: Client, ttl?: number) {
    clientCache.set(cacheKey, client, ttl);
    clientLastValidatedAt.set(cacheKey, 0);
  },
  setCachedClientLastValidatedAt(cacheKey: string, timestamp: number) {
    clientLastValidatedAt.set(cacheKey, timestamp);
  },
  async clearToolCache(cacheKey?: string) {
    if (cacheKey) {
      deleteToolCacheScope(`${CacheKey.ChatMcpTools}-${cacheKey}`);
    } else {
      toolCache.clear();
    }
  },
  getToolCacheEntry(toolCacheKey: string) {
    return toolCache.get(toolCacheKey);
  },
  getToolCacheKey,
  getCacheKey,
  isBrowserMcpTool,
  filterToolsByEnabledIds,
  pingClientWithTimeout,
};

/**
 * Select the token the chat MCP client presents to the gateway:
 * - a service account (`service-account:<id>`) gets no bearer value: its
 *   tools are listed in-process (see {@link getChatMcpTools});
 * - the headless "system" sentinel uses the organization token;
 * - a person uses their personal token.
 *
 * @param agentId - The profile (agent) ID
 * @param userId - The user requesting access
 * @returns Token value and metadata, or null if no token available
 */
export async function selectMCPGatewayToken(
  agentId: string,
  userId: string,
  organizationId: string,
): Promise<McpGatewayToken | null> {
  // Synthetic principals have no users row, so they can never own a personal
  // user token. A service account needs no bearer value at all: its tools are
  // listed and run in-process as the account, with the same agent access
  // check the gateway applies to its keys.
  const serviceAccountId = serviceAccountIdFromUserId(userId);
  const serviceAccount = serviceAccountId
    ? await ServiceAccountModel.findAccount(serviceAccountId, organizationId)
    : null;
  if (serviceAccount) {
    const canUseAgent =
      !serviceAccount.disabled &&
      (await AgentTeamModel.userHasAgentAccess({
        userId,
        agentId,
        action: "use",
        isAgentAdmin: false,
      }));
    if (!canUseAgent) {
      logger.warn(
        { agentId, serviceAccountId: serviceAccount.id },
        "Service account is disabled or cannot use this agent - no tools for chat MCP client",
      );
      return null;
    }
    return {
      tokenValue: null,
      tokenId: userId,
      teamId: serviceAccount.teamId,
      isOrganizationToken: false,
      serviceAccountId: serviceAccount.id,
    };
  }
  if (isServiceAccountUserId(userId)) {
    logger.warn(
      { agentId, userId },
      "Service account not found - no gateway token for chat MCP client",
    );
    return null;
  }
  if (userId === "system") {
    const orgToken = (await TeamTokenModel.findAll(organizationId)).find(
      (token) => token.isOrganizationToken,
    );
    const tokenValue = orgToken
      ? await TeamTokenModel.getTokenValue(orgToken.id)
      : null;
    if (!orgToken || !tokenValue) return null;
    logger.info(
      { agentId, userId, tokenId: orgToken.id },
      "Using organization token for chat MCP client (system principal)",
    );
    return {
      tokenValue,
      tokenId: orgToken.id,
      teamId: null,
      isOrganizationToken: true,
    };
  }

  // A personal token carries the userId that global catalog tools need.
  const userToken = await UserTokenModel.ensureUserToken(
    userId,
    organizationId,
  );
  const userTokenValue = await UserTokenModel.getTokenValue(userToken.id);
  if (userTokenValue) {
    logger.info(
      {
        agentId,
        userId,
        tokenId: userToken.id,
      },
      "Using personal user token for chat MCP client",
    );
    return {
      tokenValue: userTokenValue,
      tokenId: userToken.id,
      teamId: null,
      isOrganizationToken: false,
      isUserToken: true,
    };
  }

  logger.warn({ agentId, userId }, "No valid token found for user");
  return null;
}

/**
 * Clear cached client and tools for a specific agent (all users)
 * Should be called when MCP Gateway sessions are cleared
 *
 * @param agentId - The agent ID whose clients/tools should be cleared
 */
export function clearChatMcpClient(agentId: string): void {
  logger.info(
    { agentId },
    "clearChatMcpClient() called - checking for cached clients and tools",
  );

  let clientClearedCount = 0;
  let toolClearedCount = 0;

  // Find and remove all client cache entries for this agentId (any user)
  // Collect keys first to avoid iterator invalidation during deletion
  const clientKeysToDelete: string[] = [];
  for (const key of clientCache.keys()) {
    if (key.startsWith(`${agentId}:`)) {
      clientKeysToDelete.push(key);
    }
  }

  for (const key of clientKeysToDelete) {
    const client = clientCache.get(key);
    if (client) {
      try {
        client.close();
        logger.info({ agentId, cacheKey: key }, "Closed MCP client connection");
      } catch (error) {
        logger.warn(
          { agentId, cacheKey: key, error },
          "Error closing MCP client connection (non-fatal)",
        );
      }
      clientCache.delete(key);
      clientLastValidatedAt.delete(key);
      clientClearedCount++;
    }
  }

  // Clear tool cache entries for this agentId
  // Collect keys first to avoid iterator invalidation during deletion
  const toolKeysToDelete: string[] = [];
  for (const key of toolCache.keys()) {
    if (key.startsWith(`${CacheKey.ChatMcpTools}-${agentId}:`)) {
      toolKeysToDelete.push(key);
    }
  }

  for (const key of toolKeysToDelete) {
    toolCache.delete(key);
    toolClearedCount++;
  }

  // Clear cached MCP App UI resources for this agentId (keys are
  // `${agentId}:${userId}:${uri}`) — e.g. a tool newly excluded from the
  // agent's surface must not keep serving its cached app HTML until TTL.
  let uiResourceClearedCount = 0;
  const uiResourceKeysToDelete: string[] = [];
  for (const key of uiResourceCache.keys()) {
    if (key.startsWith(`${agentId}:`)) {
      uiResourceKeysToDelete.push(key);
    }
  }
  for (const key of uiResourceKeysToDelete) {
    uiResourceCache.delete(key);
    uiResourceClearedCount++;
  }

  logger.info(
    {
      agentId,
      clientClearedCount,
      toolClearedCount,
      uiResourceClearedCount,
      remainingCachedClients: clientCache.size,
      remainingCachedTools: toolCache.size,
    },
    "Cleared MCP client, tool, and UI resource cache entries for agent",
  );
}

// The agent model reports tool surface changes without importing this module.
onAgentToolSurfaceChange(clearChatMcpClient);

/**
 * Close and remove cached MCP client for a specific agent/user/scope.
 * Should be called when browser stream unsubscribes to free resources.
 *
 * @param agentId - The agent (profile) ID
 * @param userId - The user ID
 * @param isolationKey - Conversation id (UI chat) or execution key (headless)
 */
export function closeChatMcpClient(
  agentId: string,
  userId: string,
  isolationKey: string,
): void {
  const cacheKey = getCacheKey(agentId, userId, isolationKey);
  const client = clientCache.get(cacheKey);
  if (client) {
    try {
      client.close();
      logger.info(
        { agentId, userId, isolationKey, cacheKey },
        "Closed MCP client connection for conversation",
      );
    } catch (error) {
      logger.warn(
        { agentId, userId, isolationKey, cacheKey, error },
        "Error closing MCP client connection (non-fatal)",
      );
    }
    clientCache.delete(cacheKey);
    clientLastValidatedAt.delete(cacheKey);
  }

  // Also clear tool cache for this conversation/execution
  deleteToolCacheScope(getToolCacheKey({ agentId, userId, isolationKey }));
}

/**
 * Get or create MCP client for the specified agent and user
 * Connects to the internal MCP Gateway using either a session-derived external
 * IdP JWT or the existing internal gateway token fallback.
 *
 * @param agentId - The agent (profile) ID
 * @param userId - The user ID for token selection
 * @param organizationId - The organization ID for token creation
 * @param isolationKey - Optional conversation id or execution key for per-conversation/per-execution browser isolation
 * @returns MCP Client connected to the gateway, or null if connection fails
 * @public — exported for testability
 */
export async function getChatMcpClient(
  agentId: string,
  userId: string,
  organizationId: string,
  isolationKey?: string,
  /** Pre-resolved token to avoid a redundant selectMCPGatewayToken call */
  preResolvedTokenValue?: string,
): Promise<Client | null> {
  const { client } = await openChatMcpClient(
    agentId,
    userId,
    organizationId,
    isolationKey,
    preResolvedTokenValue,
  );
  return client;
}

/**
 * A chat MCP client, or null with the reason the gateway connection failed
 * (`error` is absent when there was nothing to connect with: no token, or an
 * in-process principal).
 */
type ChatMcpClientResult =
  | { client: Client; error?: undefined }
  | { client: null; error?: unknown };

async function openChatMcpClient(
  agentId: string,
  userId: string,
  organizationId: string,
  isolationKey?: string,
  preResolvedTokenValue?: string,
): Promise<ChatMcpClientResult> {
  const cacheKey = getCacheKey(agentId, userId, isolationKey);

  // Check cache first
  const cachedClient = clientCache.get(cacheKey);
  if (cachedClient) {
    // Health check idle clients to verify the connection is still alive.
    // Recently-used clients skip the ping and recover on actual call failure.
    try {
      if (shouldValidateCachedClient(cacheKey)) {
        await pingClientWithTimeout(cachedClient);
        clientLastValidatedAt.set(cacheKey, Date.now());
      }
      logger.info(
        { agentId, userId },
        "Returning cached MCP client for agent/user",
      );
      clientCache.set(cacheKey, cachedClient);
      return { client: cachedClient };
    } catch (error) {
      // Connection is dead, invalidate cache and create fresh client
      logger.warn(
        {
          agentId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Cached MCP client ping failed, creating fresh client",
      );
      // Close the dead client before removing from cache to prevent resource leaks
      try {
        cachedClient.close();
      } catch (closeError) {
        logger.warn(
          { agentId, userId, closeError },
          "Error closing dead MCP client (non-fatal)",
        );
      }
      clientCache.delete(cacheKey);
      clientLastValidatedAt.delete(cacheKey);
      // Fall through to create new client
    }
  }

  logger.info(
    {
      agentId,
      userId,
      totalCachedClients: clientCache.size,
    },
    "No cached client found - creating new MCP client for agent/user via gateway",
  );

  const externalIdpToken = await resolveSessionExternalIdpToken({
    agentId,
    userId,
  });

  // Reuse pre-resolved token when available to avoid a redundant DB round-trip
  // (getChatMcpTools already calls selectMCPGatewayToken before this).
  let tokenValue: string;
  let fallbackTokenValue: string | null = null;
  if (externalIdpToken) {
    tokenValue = externalIdpToken.rawToken;
    fallbackTokenValue = preResolvedTokenValue ?? null;
    logger.info(
      {
        agentId,
        userId,
        identityProviderId: externalIdpToken.identityProviderId,
        providerId: externalIdpToken.providerId,
      },
      "Using session-derived external IdP token for chat MCP client",
    );
  } else if (preResolvedTokenValue) {
    tokenValue = preResolvedTokenValue;
  } else {
    const tokenResult = await selectMCPGatewayToken(
      agentId,
      userId,
      organizationId,
    );
    if (!tokenResult) {
      logger.error(
        { agentId, userId },
        "No valid token available for user - cannot connect to MCP Gateway",
      );
      return { client: null };
    }
    if (tokenResult.tokenValue === null) {
      // In-process principals (service accounts) have no gateway session.
      return { client: null };
    }
    tokenValue = tokenResult.tokenValue;
  }

  // Use new URL format with profileId in path
  const mcpGatewayUrl = `${MCP_GATEWAY_BASE_URL}/${agentId}`;

  const connectWithToken = async (authToken: string) => {
    // Create StreamableHTTP transport with profile token authentication
    const transport = createLoopbackGatewayTransport(mcpGatewayUrl, authToken);

    // No `roots` here: the capability promises to answer `roots/list`, which
    // no client in this codebase implements — a server taking the declaration
    // at its word got method-not-found. Roots is also deprecated in the
    // 2026-07-28 MCP revision.
    const capabilities: ClientCapabilitiesWithExtensions = {
      extensions: MCP_APPS_CLIENT_EXTENSION_CAPABILITIES,
    };

    // Create MCP client
    const client = new Client(buildMcpClientInfo("chat-mcp-client"), {
      capabilities,
    });

    logger.info(
      { agentId, userId, url: mcpGatewayUrl },
      "Connecting to MCP Gateway...",
    );
    // Bound the connect: a loopback gateway that stalls (e.g. during a deploy)
    // would otherwise hang this await indefinitely and wedge the chat turn. A
    // timeout surfaces as a connect failure → token fallback → typed throw.
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => {
          connectTimer = setTimeout(() => {
            reject(
              new Error(
                `MCP Gateway connect timeout after ${CLIENT_CONNECT_TIMEOUT_MS}ms`,
              ),
            );
          }, CLIENT_CONNECT_TIMEOUT_MS);
          connectTimer.unref?.();
        }),
      ]);
    } catch (connectError) {
      // The race only stops awaiting; close the half-open client so a connect
      // that completes after the timeout can't leak its transport and socket.
      try {
        await client.close();
      } catch (closeError) {
        logger.warn(
          { agentId, userId, closeError },
          "Error closing timed-out MCP client (non-fatal)",
        );
      }
      throw connectError;
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
    }
    return client;
  };

  // One more attempt after a short pause when the gateway turned the connect
  // away for a moment: its authentication busy (503 with Retry-After), this
  // pod draining, or a dropped connection. A refused token or a timed-out
  // connect fails the same way again, so those are not retried.
  const connectWithRetry = async (authToken: string) => {
    try {
      return await connectWithToken(authToken);
    } catch (error) {
      if (!isTransientGatewayConnectError(error)) throw error;
      logger.warn(
        {
          agentId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
        "MCP Gateway connect was turned away transiently; retrying once",
      );
      await sleep(TRANSIENT_CONNECT_RETRY_DELAY_MS);
      return await connectWithToken(authToken);
    }
  };

  try {
    const client = await connectWithRetry(tokenValue);

    logger.info(
      { agentId, userId },
      "Successfully connected to MCP Gateway (new session initialized)",
    );

    // Cache the client with idle expiration to prevent abandoned
    // conversation-scoped sessions from accumulating indefinitely.
    clientCache.set(cacheKey, client);
    clientLastValidatedAt.set(cacheKey, Date.now());

    logger.info(
      {
        agentId,
        userId,
        totalCachedClients: clientCache.size,
      },
      "MCP client cached - subsequent requests will reuse this session",
    );

    return { client };
  } catch (error) {
    if (fallbackTokenValue) {
      logger.warn(
        {
          error,
          agentId,
          userId,
          url: mcpGatewayUrl,
        },
        "Failed to connect to MCP Gateway with session-derived external IdP token; retrying with internal gateway token",
      );

      try {
        const client = await connectWithRetry(fallbackTokenValue);

        logger.info(
          { agentId, userId },
          "Successfully connected to MCP Gateway with internal gateway token fallback",
        );

        clientCache.set(cacheKey, client);
        clientLastValidatedAt.set(cacheKey, Date.now());

        logger.info(
          {
            agentId,
            userId,
            totalCachedClients: clientCache.size,
          },
          "MCP client cached - subsequent requests will reuse this session",
        );

        return { client };
      } catch (fallbackError) {
        logger.error(
          { error: fallbackError, agentId, userId, url: mcpGatewayUrl },
          "Failed to connect to MCP Gateway for agent/user with fallback token",
        );
        return { client: null, error: fallbackError };
      }
    }

    logger.error(
      { error, agentId, userId, url: mcpGatewayUrl },
      "Failed to connect to MCP Gateway for agent/user",
    );
    return { client: null, error };
  }
}

/**
 * Whether the loopback gateway turned a connect away for a moment: a 503
 * (authentication busy, the pod draining, or temporarily unavailable) or a
 * connection that failed at the socket.
 */
function isTransientGatewayConnectError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) return error.code === 503;
  return isFetchConnectivityError(error);
}

async function pingClientWithTimeout(
  client: Pick<Client, "ping">,
  timeoutMs = CLIENT_PING_TIMEOUT_MS,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.ping(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Ping timeout after ${timeoutMs}ms`));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function shouldValidateCachedClient(cacheKey: string): boolean {
  const lastValidatedAt = clientLastValidatedAt.get(cacheKey) ?? 0;
  return Date.now() - lastValidatedAt >= CLIENT_PING_VALIDATION_INTERVAL_MS;
}

/**
 * Get all MCP tools for the specified agent and user in AI SDK Tool format
 * (wrapping and schema normalization live in chat-tool-builder)
 *
 * @param agentId - The agent ID to fetch tools for
 * @param userId - The user ID for authentication
 * @param organizationId - The organization ID for token creation
 * @param enabledToolIds - Optional array of tool IDs to filter by. Empty array = all tools enabled.
 * @param conversationId - Optional conversation ID for browser tab selection
 * @returns Record of tool name to AI SDK Tool object
 */
export async function getChatMcpTools({
  oauthExecution,
  agentName,
  agentId,
  userId,
  organizationId,
  chatOpsBindingId,
  chatOpsThreadId,
  chatOpsPinnedAgentId,
  enabledToolIds,
  conversationId,
  isolationKey,
  openedAppId,
  sessionId,
  delegationChain,
  abortSignal,
  elicitation,
  questionElicitation,
  user,
  scheduleTriggerRunId,
  runId,
  usageRunId,
  agentRuntimeTier,
  hookRunCollector,
  kbChunksCollector,
  subagentToolStream,
  generatedImages,
  taskBridge,
  repeatTracker,
  suppressContentLogging,
  encryptedChatAudit,
  modelAcceptsImageToolResults,
  appaSubagent,
  parentLlm,
  openappaReviewPause,
}: {
  oauthExecution?: A2AOAuthExecution;
  agentName: string;
  agentId: string;
  userId: string;
  organizationId: string;
  /** ChatOps channel binding ID for Slack/MS Teams-triggered executions */
  chatOpsBindingId?: string;
  /** ChatOps thread identifier for thread-scoped agent overrides */
  chatOpsThreadId?: string;
  /** Set when the ChatOps conversation is with a Slack bot pinned to this agent */
  chatOpsPinnedAgentId?: string;
  enabledToolIds?: string[];
  /**
   * Id of a persisted `conversations` row — tools may persist it as a foreign
   * key. Absent in headless executions (A2A, ChatOps, schedules, email).
   */
  conversationId?: string;
  /**
   * Opaque key scoping per-execution state: browser tabs, MCP client/tool
   * caches, headless sandboxes. Defaults to `conversationId`. Headless
   * executions pass their generated execution key here instead of faking a
   * conversation id.
   */
  isolationKey?: string;
  /** The owned app the chat UI has open, access-verified this turn. */
  openedAppId?: string;
  /** Session ID for grouping related LLM requests in logs */
  sessionId?: string;
  /** Delegation chain of agent IDs for tracking delegated agent calls */
  delegationChain?: string;
  /** Optional cancellation signal from parent stream execution */
  abortSignal?: AbortSignal;
  /** Optional MCP elicitation bridge for interactive chat clients */
  elicitation?: ChatMcpElicitationBridge;
  /**
   * Shows ordinary ask_user questions in a messaging thread (Slack buttons).
   * Never cached: it belongs to one run's thread.
   */
  questionElicitation?: Pick<ChatMcpElicitationBridge, "elicit">;
  /** User identity for OTEL span attributes */
  user?: { id: string; email?: string; name?: string };
  /** Schedule trigger run ID — identifies the scheduled run this execution belongs to */
  scheduleTriggerRunId?: string;
  /** The calling agent run's task ID or run ID, when dispatched from a runtime container or chat. */
  runId?: string;
  /** The A2A run the tool executions are recorded under; see A2AExecuteParams. */
  usageRunId?: string;
  /** Explicit runtime tier of the calling instance, when available. */
  agentRuntimeTier?: string;
  /** Per-turn sink for inline `data-hook-run` entries (chat path only). */
  hookRunCollector?: CollectedHookRun[];
  /**
   * Per-turn sink for the KB chunks `query_knowledge_sources` returns (chat
   * path only; see kbChunksCollector on ChatToolContext).
   */
  kbChunksCollector?: KbChunkForQuoteCheck[];
  /**
   * Bridge that surfaces a delegated child agent's tool calls on the caller's
   * conversation surface (chat path only). Forwarded into delegation tools so a
   * child run's tool calls — and any deeper descendant's — surface nested under
   * the delegation call that spawned them.
   */
  subagentToolStream?: SubagentToolStreamBridge;
  /** Collects images drawn in this run and its subagents (see the executor). */
  generatedImages?: GeneratedImageSink;
  taskBridge?: ChatTaskBridge;
  /**
   * Per-run repeated-tool-call tracker. Run entrypoints that own a `stopWhen`
   * pass their own instance so the breaker records into the same tracker the
   * run's `repeatCeilingStopCondition` reads (single source of truth). Callers
   * with no stream (e.g. the tool-listing endpoint) and tests omit it and get a
   * fresh internal tracker.
   */
  repeatTracker?: ToolCallRepeatTracker;
  /**
   * Encrypted chat: span content is suppressed and long calls never
   * detach into durable tasks. Stable per scope key (the encrypted-chat flag is
   * immutable per conversation), so the cached tool context can safely retain
   * it.
   */
  suppressContentLogging?: boolean;
  /**
   * Encrypts tool-call logs and execution-claim results under the
   * conversation key instead of redacting them; absent when the conversation
   * has no escrow record. Stable per scope key for the same reason
   * `suppressContentLogging` is — escrow is settled at creation.
   */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
  /**
   * Whether media returned by a tool may enter the selected model's context.
   * Omitted by headless/legacy callers to preserve their current behavior.
   */
  modelAcceptsImageToolResults?: boolean;
  /**
   * The child trajectory an OpenAPPA spawn bound this delegated run to. The
   * run then governs its own calls, remedies included. Never cached: it is
   * one spawn's.
   */
  appaSubagent?: SubagentBinding;
  /** The model and key this run is on, which a fork starts from. */
  parentLlm?: ModelSelection;
  /**
   * Someone answers OpenAPPA reviews for this run (a Slack reviewer or the
   * A2A caller): a reviewed `execute_remedy_plan` call pauses the run for
   * approval. Never cached: other runs on the same scope may have no one.
   */
  openappaReviewPause?: boolean;
}): Promise<Record<string, Tool>> {
  const scopeKey = isolationKey ?? conversationId;
  const toolCacheKey = getToolCacheKey({
    agentId,
    userId,
    isolationKey: scopeKey,
    delegationChain,
    sessionId,
    parentLlm,
    suppressContentLogging,
  });
  const shouldUseToolCache =
    !oauthExecution &&
    !abortSignal &&
    !appaSubagent &&
    !openappaReviewPause &&
    !questionElicitation;

  // Check in-memory tool cache first (cannot use distributed cacheManager - Tool objects have execute functions)
  // LRU eviction and TTL are handled automatically by LRUCacheManager
  const cached = shouldUseToolCache ? toolCache.get(toolCacheKey) : null;
  if (cached) {
    // Reset the per-run repeat tracker: this entry is keyed per agent/user/scope
    // and lives for the cache TTL, so without this a later run on the same scope
    // would inherit the previous run's repeat counts. getChatMcpTools is called
    // once per run, and every wrapper reads the tracker through this context.
    // Best-effort under concurrency: two overlapping no-abortSignal runs on the
    // same scope share this context, so a reset can clear the other's in-flight
    // streak — fail-open (the breaker under-fires, never falsely fires). When the
    // caller owns the tracker, bind that instance so its stop condition reads the
    // same streak the breaker records into.
    cached.context.repeatTracker = repeatTracker ?? new ToolCallRepeatTracker();
    cached.context.modelAcceptsImageToolResults =
      modelAcceptsImageToolResults ?? true;
    cached.context.parentLlm = parentLlm;
    cached.context.runId = runId;
    cached.context.usageRunId = usageRunId;
    cached.context.launchedRunIds = undefined;
    cached.context.agentRuntimeTier = agentRuntimeTier;
    cached.context.suppressContentLogging = suppressContentLogging;
    cached.context.encryptedChatAudit = encryptedChatAudit;
    logger.info(
      {
        agentId,
        userId,
        toolCount: Object.keys(cached.tools).length,
      },
      "Returning cached MCP tools for chat",
    );
    // Apply filtering if enabledToolIds provided and non-empty
    return await filterToolsByEnabledIds(
      withoutChatImplicitTools(cached.tools, elicitation !== undefined),
      enabledToolIds,
    );
  }

  // Log cache miss - in multi-pod deployments without sticky sessions,
  // frequent cache misses indicate requests are being routed to different pods.
  // This degrades performance as tools need to be re-fetched from MCP Gateway.
  logger.info(
    {
      agentId,
      userId,
      conversationId,
      cacheSize: toolCache.size,
    },
    "Tool cache miss - fetching tools from MCP Gateway. If this happens frequently for the same conversation, check that sticky sessions are configured for your load balancer.",
  );

  // Get token for direct tool execution (bypasses HTTP for security)
  const mcpGwToken: McpGatewayToken | null = oauthExecution
    ? {
        ...(await authorizeA2AOAuthExecution({
          agentId,
          organizationId,
          execution: oauthExecution,
        })),
        tokenValue: null,
        oauthExecution,
      }
    : await selectMCPGatewayToken(agentId, userId, organizationId);
  if (!mcpGwToken) {
    logger.warn(
      { agentId, userId },
      "No valid team token available for user - cannot fetch tools",
    );
    throw new McpToolsUnavailableError("no gateway token for user");
  }

  // List tools via the MCP Gateway, except for a service account, whose list
  // is built in-process (it has no bearer value to present).
  // Pass the scope key for per-conversation/per-execution browser isolation.
  // Forward the already-resolved token to avoid a duplicate selectMCPGatewayToken call.
  const { client, error: connectError } =
    mcpGwToken.tokenValue === null
      ? { client: null }
      : await openChatMcpClient(
          agentId,
          userId,
          organizationId,
          scopeKey,
          mcpGwToken.tokenValue,
        );

  if (mcpGwToken.tokenValue !== null && !client) {
    logger.warn(
      { agentId, userId },
      "No MCP client available - failing the turn instead of streaming with empty tools",
    );
    throw new McpToolsUnavailableError("could not connect to MCP Gateway", {
      cause: connectError,
    });
  }

  try {
    logger.info({ agentId, userId }, "Listing MCP tools...");
    const mcpTools = client
      ? (await client.listTools()).tools
      : await listToolsInProcess({
          agentId,
          organizationId,
          serviceAccountId: mcpGwToken.serviceAccountId,
          oauthClientId: mcpGwToken.oauthClientId,
        });

    // Filter out agent skills and app-only tools.
    // Tools with _meta.ui.visibility that does not include "model" are intended
    // for app-iframe use only and must not appear in the LLM's tool list.
    // Default (no visibility field) = visible to both model and app.
    // A2A-delegated runs cannot execute OpenAPPA tools, so do not offer them,
    // unless a spawn bound the run to a child trajectory of its own.
    const delegatedRun =
      !appaSubagent && isAppaDelegatedRun(agentId, delegationChain);
    const filteredMcpTools = mcpTools.filter((tool) => {
      if (isAgentTool(tool.name) || isSkillTool(tool.name)) return false;
      const shortName = archestraMcpBranding.getToolShortName(tool.name);
      if (
        suppressContentLogging &&
        (shortName === TOOL_START_AGENT_RUN_SHORT_NAME ||
          shortName === TOOL_STEER_AGENT_RUN_SHORT_NAME ||
          shortName === TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME ||
          shortName === TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME ||
          shortName === TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME ||
          shortName === TOOL_POST_AGENT_RUN_FILE_SHORT_NAME ||
          shortName === TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME)
      ) {
        return false;
      }
      if (delegatedRun && isOpenappaTool(shortName)) return false;
      const uiVisibility = (tool._meta as { ui?: McpUiToolMeta } | undefined)
        ?.ui?.visibility;
      return !(uiVisibility && !uiVisibility.includes("model"));
    });

    // rawToolCount vs toolCount makes a successful-but-model-empty fetch
    // diagnosable: when the gateway returns tools but every one is filtered out
    // (all app-only, or stripped as agent tools), the model still sees nothing.
    // That is a legitimate state (we don't throw), but the gap is worth logging.
    logger.info(
      {
        agentId,
        userId,
        rawToolCount: mcpTools.length,
        toolCount: filteredMcpTools.length,
        toolNames: filteredMcpTools.map((t) => t.name),
      },
      "Fetched tools from MCP Gateway for agent/user",
    );

    // The agent's + user's teams, for trace span attributes.
    const [teams, userTeams] = await Promise.all([
      AgentTeamModel.getTeamLabelInfoForAgent(agentId),
      TeamModel.getTeamLabelInfoForUser({ userId, organizationId }),
    ]);

    // Convert MCP tools to AI SDK Tool format
    const toolContext: ChatToolContext = {
      agentId,
      agentName,
      userId,
      organizationId,
      conversationId,
      scopeKey,
      openedAppId,
      chatOpsBindingId,
      chatOpsThreadId,
      chatOpsPinnedAgentId,
      sessionId,
      delegationChain,
      scheduleTriggerRunId,
      runId,
      usageRunId,
      agentRuntimeTier,
      abortSignal,
      elicitation,
      questionElicitation,
      user,
      hookRunCollector,
      kbChunksCollector,
      subagentToolStream,
      generatedImages,
      taskBridge,
      mcpGwToken,
      suppressContentLogging,
      encryptedChatAudit,
      modelAcceptsImageToolResults: modelAcceptsImageToolResults ?? true,
      openappaReviewPause,
      teams,
      userTeams,
      // One tracker per run: the caller's instance when it owns a stop policy,
      // otherwise a fresh one. On a cache hit it is rebound (see above) so
      // repeat counts never carry across runs.
      repeatTracker: repeatTracker ?? new ToolCallRepeatTracker(),
      appaSubagent,
      parentLlm,
    };
    const aiTools: Record<string, Tool> = {};

    for (const mcpTool of filteredMcpTools) {
      try {
        aiTools[mcpTool.name] = buildMcpGatewayTool({
          mcpTool,
          ctx: toolContext,
        });
      } catch (error) {
        logger.error(
          { agentId, userId, toolName: mcpTool.name, error },
          "Failed to convert MCP tool to AI SDK format, skipping",
        );
        // Skip this tool and continue with others
      }
    }

    logger.info(
      { agentId, userId, convertedToolCount: Object.keys(aiTools).length },
      "Successfully converted MCP tools to AI SDK Tool format",
    );

    // Fetch and add agent + skill delegation tools if organizationId is
    // available. Both dispatch through executeArchestraTool, so they share the
    // same AI SDK wrapper. Only the listed agent tools: with progressive
    // subagent loading the rest stay behind search_tools/run_tool.
    if (organizationId) {
      try {
        const [agentToolsList, skillToolsList] = await Promise.all([
          getListedAgentTools({
            agentId,
            organizationId,
            userId,
            skipAccessCheck: userId === "system",
            parentLlm,
            delegationChain,
            oauthExecution,
          }),
          getSkillDelegationTools({ agentId, organizationId, userId }),
        ]);

        // Convert delegation tools to AI SDK Tool format.
        // Encrypted chats exclude delegation entirely: a child-agent
        // run builds its own tool set and would log its tool calls with
        // content, outside the parent's suppression scope. Disable rather
        // than leak.
        if (!toolContext.suppressContentLogging) {
          for (const agentTool of [...agentToolsList, ...skillToolsList]) {
            aiTools[agentTool.name] = buildAgentDelegationTool({
              agentTool,
              ctx: toolContext,
            });
          }
        }

        logger.info(
          {
            agentId,
            userId,
            agentToolCount: agentToolsList.length,
            skillToolCount: skillToolsList.length,
            totalToolCount: Object.keys(aiTools).length,
          },
          "Added agent and skill delegation tools to chat tools",
        );
      } catch (error) {
        logger.error(
          { agentId, userId, error },
          "Failed to fetch delegation tools, continuing without them",
        );
      }
    }

    if (oauthExecution) {
      for (const tool of Object.values(aiTools)) {
        const execute = tool.execute;
        if (!execute) continue;
        tool.execute = async (...args) => {
          await authorizeA2AOAuthExecution({
            agentId,
            organizationId,
            execution: oauthExecution,
          });
          return execute(...args);
        };
      }
    }

    // Cache tools in-memory (LRU eviction and TTL handled by LRUCacheManager)
    if (shouldUseToolCache) {
      toolCache.set(toolCacheKey, { tools: aiTools, context: toolContext });
    }

    // Apply filtering if enabledToolIds provided and non-empty
    return await filterToolsByEnabledIds(
      withoutChatImplicitTools(aiTools, elicitation !== undefined),
      enabledToolIds,
    );
  } catch (error) {
    logger.error(
      { agentId, userId, error },
      "Failed to fetch tools from MCP Gateway",
    );
    // Evict the client so a transient tools/list failure self-heals on the next
    // turn instead of reusing the same failing session until the idle TTL. The
    // detail stays in the log above; the thrown message is kept generic so raw
    // gateway error text never reaches the API client.
    if (client) {
      const cacheKey = getCacheKey(agentId, userId, scopeKey);
      try {
        await client.close();
      } catch (closeError) {
        logger.warn(
          { agentId, userId, closeError },
          "Error closing MCP client after tool fetch failure (non-fatal)",
        );
      }
      clientCache.delete(cacheKey);
      clientLastValidatedAt.delete(cacheKey);
    }
    throw new McpToolsUnavailableError("tool listing failed");
  }
}

/** Pre-fetched UI resource data delivered via `data-tool-ui-start` SSE events. */
export interface ToolUiResourceData {
  html: string;
  csp?: McpUiResourceCsp;
  permissions?: McpUiResourcePermissions;
}

/**
 * Returns a map of tool name → UI resource URI for every MCP App tool assigned
 * to an agent. Used to emit `data-tool-ui-start` SSE events as soon as a tool
 * call begins streaming so the frontend can render the app iframe immediately.
 */
export async function getChatMcpToolUiResourceUris(
  agentId: string,
): Promise<Record<string, string>> {
  try {
    // Per-agent exclusions (Auto-tool mode): an excluded tool must not emit a
    // UI hint that would mount its app iframe. Empty (no-op) unless the
    // agent's accessAllTools setting is on.
    const { tools } =
      await agentToolExclusionsService.getFilteredMcpToolsByAgent(agentId);
    const result: Record<string, string> = {};
    for (const tool of tools) {
      const uriFromMeta = (
        tool.meta as { _meta?: { ui?: McpUiToolMeta } } | undefined
      )?._meta?.ui?.resourceUri;
      if (uriFromMeta) {
        result[tool.name] = uriFromMeta;
      }
    }
    return result;
  } catch (error) {
    logger.debug({ error, agentId }, "Failed to fetch tool UI resource URIs");
    return {};
  }
}

/**
 * Fetches the UI resource HTML for a single MCP App tool on demand.
 *
 * Called when `tool-input-start` fires for a tool that has a UI resource URI.
 *
 * @returns ToolUiResourceData if the resource was fetched successfully, null otherwise
 */
export async function fetchToolUiResource({
  agentId,
  userId,
  organizationId,
  conversationId,
  toolName,
  uri,
}: {
  agentId: string;
  userId: string;
  organizationId: string;
  conversationId?: string;
  toolName: string;
  uri: string;
}): Promise<ToolUiResourceData | null> {
  const cacheKey = `${agentId}:${userId}:${uri}`;
  const cached = uiResourceCache.get(cacheKey);
  if (cached !== undefined) {
    logger.debug({ uri, agentId, toolName }, "UI resource cache hit");
    return cached;
  }

  const client = await getChatMcpClient(
    agentId,
    userId,
    organizationId,
    conversationId,
  );
  if (!client) return null;

  try {
    const resourceResult = await client.readResource({ uri });
    const content = resourceResult.contents?.[0];
    if (!content) return null;

    const html =
      "blob" in content && content.blob
        ? Buffer.from(content.blob, "base64").toString("utf-8")
        : (content as { text?: string }).text;

    if (!html) return null;

    type ContentUiMeta = {
      csp?: McpUiResourceCsp;
      permissions?: McpUiResourcePermissions;
      domain?: string;
    };
    const uiMeta = (content as { _meta?: { ui?: ContentUiMeta } })._meta?.ui;

    if (uiMeta?.domain && !config.mcpSandbox.domain) {
      logger.warn(
        { toolName, uri, domain: uiMeta.domain },
        "MCP server requested stable origin via _meta.ui.domain but sandbox uses opaque origin. " +
          "OAuth callbacks and origin-restricted APIs will not work for this app. " +
          "Set ARCHESTRA_MCP_SANDBOX_DOMAIN to enable per-server origins.",
      );
    }

    const result: ToolUiResourceData = {
      html,
      csp: uiMeta?.csp,
      permissions: uiMeta?.permissions,
    };
    uiResourceCache.set(cacheKey, result);
    return result;
  } catch (error) {
    logger.debug(
      { error, toolName, uri, agentId },
      "Failed to fetch UI resource HTML",
    );
    return null;
  }
}

/**
 * Filter tools by enabled tool IDs
 * If enabledToolIds is undefined, returns all tools (no custom selection = all enabled)
 * If enabledToolIds is empty array, returns only archestra built-in tools (a custom
 *   selection of zero user-selectable tools; built-ins always bypass the selection)
 * If enabledToolIds has items, fetches tool names by IDs and filters to only include those
 *
 * @param tools - All available tools (keyed by tool name)
 * @param enabledToolIds - Optional array of tool IDs to filter by
 * @returns Filtered tools record
 */
/**
 * Chat-implicit built-ins (such as request_secret) open a dialog in the chat
 * UI. A run with no chat stream to show it on (ChatOps, A2A, schedules, the
 * tools preview) does not list them.
 */
function withoutChatImplicitTools(
  tools: Record<string, Tool>,
  hasChatDialogs: boolean,
): Record<string, Tool> {
  if (hasChatDialogs) return tools;
  return Object.fromEntries(
    Object.entries(tools).filter(
      ([name]) =>
        !isChatImplicitArchestraToolShortName(
          archestraMcpBranding.getToolShortName(name),
        ),
    ),
  );
}

async function filterToolsByEnabledIds(
  tools: Record<string, Tool>,
  enabledToolIds?: string[],
): Promise<Record<string, Tool>> {
  // undefined = no custom selection, return all tools (default behavior)
  if (enabledToolIds === undefined) {
    logger.info(
      {
        totalTools: Object.keys(tools).length,
        reason: "undefined - no custom selection",
      },
      "No tool filtering applied - all tools enabled by default",
    );
    return tools;
  }

  // Fetch tool names for the enabled IDs (empty array -> empty set, leaving only
  // the built-in bypass below to populate the result)
  const enabledToolNames = await ToolModel.getNamesByIds(enabledToolIds);

  // Filter tools to only include enabled ones.
  // Archestra built-in tools always bypass custom selection (they are auto-injected
  // and hidden from the UI, so users cannot select or deselect them). This is what
  // keeps search_tools/run_tool available to search_and_run_only agents even when a
  // conversation's custom selection enables zero user-selectable tools.
  const filteredTools: Record<string, Tool> = {};
  const excludedTools: string[] = [];
  for (const [name, tool] of Object.entries(tools)) {
    if (
      archestraMcpBranding.isToolName(name) ||
      enabledToolNames.includes(name)
    ) {
      filteredTools[name] = tool;
    } else {
      excludedTools.push(name);
    }
  }

  logger.info(
    {
      totalTools: Object.keys(tools).length,
      enabledToolIds: enabledToolIds.length,
      enabledToolNames: enabledToolNames.length,
      filteredTools: Object.keys(filteredTools).length,
      excludedTools,
    },
    "Filtered tools by enabled IDs",
  );

  return filteredTools;
}

/**
 * Deletes a scope's tool-cache entry and every per-delegation-chain variant of
 * it. One agent can run at several depths of a delegation tree under a single
 * isolation key, so a scope owns one entry per chain, all sharing this prefix.
 */
function deleteToolCacheScope(toolCacheKey: string): void {
  toolCache.delete(toolCacheKey);
  // The separator keeps the match on a key boundary: isolation key `exec-1`
  // must not reclaim `exec-10`'s entries.
  toolCache.deleteByPrefix(`${toolCacheKey}:`);
}

/**
 * The tools/list a service account would get from the gateway, built the
 * same way without a loopback request.
 */
async function listToolsInProcess(params: {
  agentId: string;
  organizationId: string;
  serviceAccountId: string | undefined;
  oauthClientId?: string;
}) {
  const agent = await AgentModel.findGatewayAgentById(params.agentId);
  if (!agent) throw new Error(`Agent not found: ${params.agentId}`);
  const { tools } = await buildAgentMcpToolList({
    agent,
    tokenAuth: {
      organizationId: params.organizationId,
      serviceAccountId: params.serviceAccountId,
      oauthClientId: params.oauthClientId,
    },
  });
  return tools;
}
