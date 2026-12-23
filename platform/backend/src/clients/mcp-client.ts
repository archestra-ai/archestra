import { createHash, randomUUID } from "node:crypto";
import {
  ARCHESTRA_MCP_CATALOG_ID,
  type AssignedCredentialUnavailableMcpToolError,
  type AuthExpiredMcpToolError,
  type AuthRequiredMcpToolError,
  ENCRYPTED_CHAT_REDACTED_MARKER,
  getArchestraAppResourceUri,
  isLogContentNotStored,
  isPlaywrightCatalogItem,
  LINKED_IDP_SSO_MODE,
  MCP_APPS_CLIENT_EXTENSION_CAPABILITIES,
  MCP_CATALOG_INSTALL_PATH,
  MCP_CATALOG_INSTALL_QUERY_PARAM,
  MCP_CATALOG_REAUTH_QUERY_PARAM,
  MCP_CATALOG_SERVER_QUERY_PARAM,
  MCP_ENTERPRISE_AUTH_EXTENSION_CAPABILITIES,
  MCP_EXECUTED_AS_META_KEY,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  MCP_SKILLS_CLIENT_EXTENSION_CAPABILITIES,
  MCP_SKILLS_EXTENSION_ID,
  type McpExecutedAs,
  type McpToolError,
  parseFullToolName,
  platformExecutedAs,
  stripReservedPlatformMeta,
  TimeInMs,
} from "@archestra/shared";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type CallToolResult,
  type ContentBlock,
  ErrorCode,
  McpError,
  type ReadResourceResult,
  type Tool,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import QuickLRU from "quick-lru";
import { unavailableThirdPartyToolMessage } from "@/archestra-mcp-server/tool-recovery-messages";
import { getMcpCatalogPermissionChecker } from "@/auth/mcp-catalog-permissions";
import {
  assertMayConnect,
  callerOf,
  type GatedCaller,
} from "@/auth/permission-gated";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { LRUCacheManager } from "@/cache-manager";
import {
  redactFileArguments,
  schemaDeclaresFileInput,
} from "@/clients/mcp-files/file-input";
import {
  discoverUpstreamFilesSupport,
  GATEWAY_UPSTREAM_FILES_CAPABILITIES,
  listStatelessTools,
  StatelessUpstreamError,
  type UpstreamHttpTarget,
} from "@/clients/mcp-files/stateless-upstream";
import config from "@/config";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";
import { browserStorageSync } from "@/features/browser-stream/services/browser-storage-sync";
import {
  McpServerRuntimeManager,
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  McpServerWakeError,
  // SPDX-SnippetEnd
} from "@/k8s/mcp-server-runtime";
import logger from "@/logging";
// SPDX-SnippetEnd
import {
  AgentIdentityBindingModel,
  AgentModel,
  AppModel,
  InternalMcpCatalogModel,
  McpHttpSessionModel,
  McpServerAlertMuteModel,
  McpServerModel,
  McpToolCallModel,
  PlaywrightRuntimeModel,
  ServiceAccountModel,
  TeamModel,
  ToolModel,
  UserModel,
} from "@/models";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import {
  confirmDriveWrite,
  type DriveClearance,
  driveCallGuard,
} from "@/openappa/google-workspace";
import {
  discoverOAuthEndpoints,
  refreshOAuthToken,
  shouldProactivelyRefreshOAuthToken,
} from "@/routes/oauth";
import { secretManager } from "@/secrets-manager";
import { llmProxyTiming } from "@/server/llm-proxy-timing";
import {
  type AgentToolExclusionSets,
  agentToolExclusionsService,
  hasAnyExclusions,
  isToolIdentityExcluded,
  isToolRowExcluded,
} from "@/services/agent-tool-exclusions";
import { escapeAppNameForModelText } from "@/services/apps/app-run-link";
import { awsIamMcpSigner } from "@/services/aws-iam/aws-iam-mcp-signer";
import {
  filterToolsByCallerCatalogAccess,
  getCallerAccessibleCatalogIds,
  isToolCatalogAccessible,
} from "@/services/caller-catalog-access";
import { evaluateRemoteServerUrlAgainstNetworkPolicy } from "@/services/environments/remote-server-network-policy";
import { resolveExchangeIdentityProviderId } from "@/services/identity-providers/enterprise-managed/assertion-resolver";
import {
  type ResolvedEnterpriseTransportCredential,
  resolveEnterpriseTransportCredential,
} from "@/services/identity-providers/enterprise-managed/broker";
import {
  type AgentIdentityContext,
  agentIdentityKind,
  assertAgentIdentityRequirement,
  identityProviderRequiresAgentIdentity,
} from "@/services/identity-providers/enterprise-managed/exchange";
import { spiffeIdForAgent } from "@/services/identity-providers/enterprise-managed/spiffe-issuer";
import { findExternalIdentityProviderById } from "@/services/identity-providers/oidc";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import { mcpActiveUseTracker } from "@/services/mcp-active-use.ee";
import { userMayReauthenticateConnection } from "@/services/mcp-installation-access";
// SPDX-SnippetEnd
import {
  createMcpOAuthFetch,
  type McpOAuthContext,
  McpOAuthOutboundError,
} from "@/services/mcp-oauth-fetch";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
import {
  CONSOLE_WAKE_BUDGET_MS,
  describeWakeFailure,
  runWhileAwake,
  waitForMcpServerWake,
} from "@/services/mcp-server-wake.ee";
// SPDX-SnippetEnd
import {
  resolveCallerReplicaId,
  SharedEnvironmentReplicaUnavailableError,
} from "@/services/mcp-shared-environment-replicas";
import { mcpToolListChangedSync } from "@/services/mcp-tools-list-changed";
import {
  classifyThrownRefreshError,
  type OAuthRefreshOutcome,
  refreshFailureToServerFields,
} from "@/services/oauth-refresh-classification";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { resolveDelegatedUserId } from "@/services/service-account-delegation";
import { workloadGrantMcpAuth } from "@/services/workload-grant/workload-grant-mcp-auth";
import type {
  Tool as CatalogTool,
  CommonMcpToolDefinition,
  CommonToolCall,
  CommonToolResult,
  EnterpriseCredentialClientType,
  EnterpriseManagedCredentialConfig,
  InternalMcpCatalog,
  MCPGatewayAuthMethod,
  McpGatewayCallSource,
  McpServer,
  McpToolAssignment,
  ResourceVisibilityScope,
  SelectSecret,
  ToolOwner,
} from "@/types";
import { ApiError, agentOwner } from "@/types";
import type { A2AOAuthExecution } from "@/types/a2a-actor";
import type { AwsIamMcpAuthConfig } from "@/types/aws-iam-mcp-auth";
import type { ClientCapabilitiesWithExtensions } from "@/types/mcp-capabilities";
import type { WorkloadGrantMcpAuthConfig } from "@/types/workload-grant-mcp-auth";
import { deriveAuthMethod } from "@/utils/auth-method";
import { buildMcpClientInfo } from "@/utils/mcp-client-info";
import {
  collectErrorCodes,
  isConnectionErrno,
  isTimeoutErrno,
} from "@/utils/network-errors";
import { previewToolResultContent } from "@/utils/tool-result-preview";
import { ConnectionLimiter } from "./connection-limiter";
import { DesktopTunnelTransport } from "./desktop-tunnel-transport";
import { K8sAttachTransport } from "./k8s-attach-transport";
import {
  McpElicitationDeferred,
  type McpElicitationHandler,
  McpElicitationRouter,
  withMcpElicitationCapability,
} from "./mcp-elicitation";
import {
  describeToolCallFailure,
  withReadableHttpFailures,
} from "./mcp-http-failure";
import { mcpParamHeadersForCall } from "./mcp-param-headers";
import {
  captureServerExtensions,
  type DirectServerSession,
} from "./mcp-server-extensions";
import {
  callToolWithStatelessElicitation,
  isMissingElicitationCapability,
} from "./mcp-stateless-elicitation";
import { UpstreamHttpTransport } from "./mcp-upstream-http-transport";

type PassiveMcpClient = {
  execute: <T>(operation: (client: Client) => Promise<T>) => Promise<
    | { ran: true; value: T }
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    | { ran: false }
    // SPDX-SnippetEnd
  >;
};

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// Runtime startup wires this after module initialization to avoid the
// manager -> model -> client import cycle. Both web and worker startup paths
// call it, so registration must be idempotent.
let hibernationInvalidationRegistered = false;
export function registerMcpClientHibernationInvalidation(): void {
  if (hibernationInvalidationRegistered) return;

  hibernationInvalidationRegistered = true;
  McpServerRuntimeManager.registerHibernationListener(async (mcpServerIds) => {
    for (const mcpServerId of mcpServerIds) {
      await mcpClient.invalidateConnectionsForServer(mcpServerId);
    }
  });
}
// SPDX-SnippetEnd

export class McpServerNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerNotReadyError";
  }
}

export class McpServerConnectionTimeoutError extends Error {
  constructor(
    message = "MCP server did not become reachable within 30 seconds. Verify its configuration and runtime logs, then try again.",
  ) {
    super(message);
    this.name = "McpServerConnectionTimeoutError";
  }
}

/**
 * Thrown when connecting to (or discovering tools from) a user's MCP server
 * fails — the server is unreachable, rejects the connection, or errors during
 * the handshake. An operational/config condition on the caller's side, not a
 * bug of ours: error tracking drops it by name, and routes map it to a 502.
 */
class McpServerUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerUnreachableError";
  }
}

type McpDiscoveryHttpFailure = {
  status: number;
  authError?: "invalid_token" | "insufficient_scope" | "invalid_request";
};

function getMcpDiscoveryAuthError(
  challenge: string | null,
): McpDiscoveryHttpFailure["authError"] {
  if (!challenge || !/^\s*Bearer(?:\s|$)/i.test(challenge)) return undefined;
  const code =
    /\berror\s*=\s*"?(invalid_token|insufficient_scope|invalid_request)(?="|,|\s|$)/i
      .exec(challenge)?.[1]
      ?.toLowerCase();
  if (
    code === "invalid_token" ||
    code === "insufficient_scope" ||
    code === "invalid_request"
  ) {
    return code;
  }
  return undefined;
}

function describeMcpDiscoveryHttpFailure(
  failure: McpDiscoveryHttpFailure,
  operation: "connecting" | "listing tools",
): string {
  const detail = failure.authError ? ` (${failure.authError})` : "";
  const guidance =
    failure.status === 401 || failure.status === 403
      ? " Check the MCP server's credentials and provider configuration."
      : failure.status === 429
        ? " The MCP server is limiting requests. Try again in a minute."
        : " Check the MCP server URL and configuration.";
  return `Upstream MCP server returned HTTP ${failure.status}${detail} while ${operation}.${guidance}`;
}

/**
 * Ends a tool call whose MCP server stopped answering or closed the
 * connection mid-call. Its message reaches the model and the chat task card.
 */
export class McpServerStoppedError extends Error {
  constructor(reason: "not_answering" | "connection_closed") {
    super(
      reason === "not_answering"
        ? "The MCP server stopped answering, so this tool call was stopped. Try again. If it keeps happening, restart the MCP server."
        : "The connection to the MCP server closed, so this tool call was stopped. Try again. If it keeps happening, restart the MCP server.",
    );
    this.name = "McpServerStoppedError";
  }
}

/**
 * Thrown when a stored HTTP session ID is no longer valid (e.g. pod restarted).
 * Caught by executeToolCallForOwner to trigger a transparent retry with a fresh session.
 */
class StaleSessionError extends Error {
  constructor(connectionKey: string) {
    super(`Stale MCP HTTP session for connection ${connectionKey}`);
    this.name = "StaleSessionError";
  }
}

/**
 * Whether a failure is the upstream rejecting our streamable-HTTP session id
 * rather than failing the operation itself.
 *
 * The MCP SDK skips the `initialize` handshake when the transport already has
 * a session id, so a session the upstream no longer knows about does not
 * surface at connect time — it surfaces on the first real RPC. The same is
 * true for a session established seconds earlier that the upstream then drops
 * (a restart, a session TTL, or a request landing on a different replica).
 *
 * Safe to retry in both cases: the upstream rejects the POST at the transport
 * layer, before the JSON-RPC message is dispatched, so nothing ran.
 */
function isStaleSessionError(error: unknown): boolean {
  return (
    error instanceof StaleSessionError ||
    (error instanceof StreamableHTTPError &&
      String(error.message).includes("Session not found"))
  );
}

const RESOURCE_READ_RETRY_MAX_ATTEMPTS = 8;
const RESOURCE_READ_RETRY_BASE_DELAY_MS = 500;
const RESOURCE_READ_RETRY_MAX_DELAY_MS = 2_000;
const RESOURCE_READ_RETRY_DEADLINE_MS = 10_000;
const TRANSIENT_RESOURCE_HTTP_STATUSES = new Set([
  408, 425, 429, 502, 503, 504,
]);
// Tool discovery on a remote server: tried again only after a status above,
// waiting 1 s, 2 s, then 4 s.
const REMOTE_DISCOVERY_MAX_ATTEMPTS = 4;
const REMOTE_DISCOVERY_RETRY_BASE_DELAY_MS = 1_000;
const LOCAL_DISCOVERY_MAX_ATTEMPTS = 6;
const LOCAL_DISCOVERY_RETRY_DELAY_MS = 5_000;

/**
 * Resource reads are idempotent, so transport failures that occur around a
 * cold start are safe to reconnect and retry. Protocol, authorization, and
 * resource errors are intentionally excluded.
 */
function isTransientResourceReadError(error: unknown): boolean {
  if (
    error instanceof McpServerWakeError ||
    isStaleSessionError(error) ||
    collectErrorCodes(error).some(
      (code) => isConnectionErrno(code) || isTimeoutErrno(code),
    )
  ) {
    return true;
  }

  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    for (const status of [
      candidate.code,
      candidate.status,
      candidate.statusCode,
    ]) {
      if (
        typeof status === "number" &&
        TRANSIENT_RESOURCE_HTTP_STATUSES.has(status)
      ) {
        return true;
      }
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return /\bfetch failed\b|\bconnection (?:closed|reset|refused)\b|\bsocket hang up\b/i.test(
    message,
  );
}

/**
 * Token authentication context for dynamic credential resolution
 */
export type TokenAuthContext = {
  oauthExecution?: A2AOAuthExecution;
  tokenId: string;
  teamId: string | null;
  isOrganizationToken: boolean;
  /** Organization ID the token belongs to (required for agent delegation tools) */
  organizationId?: string;
  /** True if this is a personal user token */
  isUserToken?: boolean;
  /** Optional user ID for user-owned server priority (set when called from chat or from user token) */
  userId?: string;
  /** True if authenticated via external IdP JWKS */
  isExternalIdp?: boolean;
  /** Raw JWT token for propagation to underlying MCP servers (set when isExternalIdp is true) */
  rawToken?: string;
  /** True if authenticated via browser session (MCP proxy route) */
  isSessionAuth?: boolean;
  /** OAuth client the caller signed in with, for OAuth tokens */
  oauthClientId?: string;
  serviceAccountId?: string;
  /** Who sent the request over the HTTP gateway; unset for in-process calls */
  source?: McpGatewayCallSource;
  /** Headers to forward to downstream MCP servers (extracted from incoming request per gateway allowlist) */
  passthroughHeaders?: Record<string, string>;
  /** Durable execution that issued this gateway request, when provided. */
  runId?: string;
  /**
   * The LLM proxy session whose model turn issued this call, when the caller
   * knows it exactly: the chat engine's own session id, or the session the
   * gateway read from the request's headers. Never inferred.
   */
  llmSessionId?: string;
  /** The model's own id for the tool call being executed, when known. */
  llmToolCallId?: string;
};

/**
 * The caller identity an authentication error describes. Server-scoped app
 * calls have a user but no gateway token.
 */
type AuthErrorIdentity = Partial<
  Pick<
    TokenAuthContext,
    "userId" | "serviceAccountId" | "teamId" | "organizationId"
  >
>;

/**
 * The ownership fields of the install a tool call resolved to — everything
 * needed to say whose credential served the call.
 */
type ResolvedInstallIdentity = Pick<
  McpServer,
  "id" | "ownerId" | "teamId" | "scope"
>;

type InstallCallerContext = Pick<TokenAuthContext, "userId"> &
  Partial<Pick<TokenAuthContext, "teamId" | "serviceAccountId">>;

/** The caller fields that decide which installation a tool call runs through. */
export type TargetInstallCaller = InstallCallerContext &
  Partial<
    Pick<
      TokenAuthContext,
      | "tokenId"
      | "isOrganizationToken"
      | "isExternalIdp"
      | "oauthClientId"
      | "organizationId"
    >
  >;

/** The installation a tool call resolved to. */
type TargetInstall = {
  targetMcpServerId: string;
  mcpServerName: string;
  // The install whose stored credential serves the call, so the caller
  // can report which identity the upstream call ran as. Null only when
  // the install row could not be loaded (a pin whose row vanished
  // between resolution and lookup).
  resolvedServer: ResolvedInstallIdentity | null;
};

/** Why no installation can serve a tool call for this caller. */
export type TargetInstallRefusal =
  | "browser_runtime_unavailable"
  | "reconnect_required"
  | "no_enterprise_install"
  | "missing_token_auth"
  | "missing_catalog_id"
  | "organization_token"
  | "no_install"
  | "environment_replica_unavailable";

/**
 * Identity fields attached to every persisted tool call and returned result:
 * who called (inbound), how they authenticated, and — once a credential has
 * been resolved — whose credential the upstream call ran under. The run and
 * LLM fields say which execution and model turn issued the call; they are
 * only ever persisted, never returned.
 */
type ToolCallAuthInfo = {
  /** Client the call's enterprise-managed credential was issued to. */
  credentialClientId?: string;
  credentialClientType?: EnterpriseCredentialClientType;
  /** Agent the credential exchange named as the actor (RFC 8693 `act`). */
  credentialActorClientId?: string;
  serviceAccountId?: string;
  userId?: string;
  authMethod?: MCPGatewayAuthMethod;
  oauthClientId?: string;
  source?: McpGatewayCallSource;
  executedAs?: McpExecutedAs;
  runId?: string;
  llmSessionId?: string;
  llmToolCallId?: string;
};

type TransportKind = "stdio" | "http" | "desktop";

const HTTP_CONCURRENCY_LIMIT = 4;
const CLIENT_CREDENTIALS_FALLBACK_TTL_MS = 5 * TimeInMs.Minute;
// Idle TTL for shared MCP active connections. These clients can retain HTTP
// session affinity, tool-name caches, and browser-backed remote state, so we
// want them to age out after inactivity instead of accumulating forever.
// Fifteen minutes keeps sequential tool calls in an active chat warm while
// reclaiming abandoned connections on a reasonable operational timescale.
const ACTIVE_CONNECTION_CACHE_TTL_MS = 15 * TimeInMs.Minute;
const ACTIVE_CONNECTION_CACHE_MAX_SIZE = 500;
const ACTIVE_CONNECTION_PING_VALIDATION_INTERVAL_MS = 30 * TimeInMs.Second;

const RESOURCE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day
const RESOURCE_CACHE_MAX_SIZE = 1000;

type ResourceContents = { contents: ReadResourceResult["contents"] };

type CachedResource = {
  result: ResourceContents;
  ttl: number;
};

type CachedServerState = {
  secretId: string | null;
  credentialFingerprint: string | null;
};

/**
 * A tool call made by the caller of {@link McpClient.executeToolCallForOwner}
 * itself, once the server, its credentials and its address are resolved.
 *
 * Every failure must come back as an outcome; the only throw expected is the
 * abort of `signal` by the caller's own abort signal.
 */
export type UpstreamHttpCall = (params: {
  target: UpstreamHttpTarget;
  /** The tool's name on its server. */
  toolName: string;
  /** Stable for one installation of one catalog item. */
  installKey: string;
  /**
   * Whose egress policies govern addresses the server names: the server's own
   * environment and, for a caller that reaches it through a share, the
   * caller's environment as well.
   */
  networkPolicyScope: {
    environmentId: string | null;
    callerEnvironmentId: string | null;
    organizationId: string | null | undefined;
  };
  /** Bounded by the tool-call timeout and the caller's abort signal. */
  signal: AbortSignal;
}) => Promise<UpstreamHttpCallOutcome>;

export type UpstreamHttpCallPlan = {
  run: UpstreamHttpCall;
  /**
   * The arguments the tool-call record keeps in place of the call's own: a
   * file call's inline bytes have no place in the log.
   */
  recordedArguments: Record<string, unknown>;
};

export type UpstreamHttpCallOutcome =
  | {
      kind: "result";
      result: {
        content: ContentBlock[];
        isError: boolean;
        _meta?: Record<string, unknown>;
        structuredContent?: Record<string, unknown>;
      };
    }
  /** An interim step the caller handles itself: not a tool call to record. */
  | { kind: "unrecorded" };

/** Options for {@link McpClient.executeToolCallForOwner}. */
interface ExecuteToolCallForOwnerOptions {
  conversationId?: string;
  identityProviderRedirectPath?: string;
  elicitationHandler?: McpElicitationHandler;
  /**
   * Told `true` when the call has to wait for a free place on its connection
   * (a server runs a few calls at a time, a stdio server one), then `false`
   * when it starts. Never called for a call that starts at once.
   */
  onQueueChange?: (queued: boolean) => void;
  /**
   * Cancels the in-flight upstream request (callTool / listTools /
   * readResource) when the caller's chat run is stopped. Without it a slow
   * tool call runs to completion after Stop; see executeToolCall's catch,
   * which rethrows an aborted call instead of retrying it.
   */
  abortSignal?: AbortSignal;
  /**
   * Given the input schema of the tool being called, decide whether to make
   * the call as one 2026-07-28 request to the server's HTTP address instead of
   * on the pooled connection: the File Uploads extension exists only in that
   * revision (see mcp-files/stateless-upstream.ts). A call made that way is
   * never retried.
   */
  upstreamHttpFor?: (
    inputSchema: Record<string, unknown> | null,
  ) => UpstreamHttpCallPlan | undefined;
  /**
   * Overrides the default upstream tool-call timeout. Set by the gateway
   * for task-eligible calls, whose bound is the task TTL rather than the
   * synchronous patience window.
   */
  upstreamTimeoutMs?: number;
  /**
   * Pre-resolved catalog tool row for dynamic tool access: lets run_tool
   * execute a tool the agent was never assigned. This governs tool ACCESS
   * only. Whose credential/connection the call uses is still decided by
   * the MCP server's connection policy (on-behalf-of the caller, or a
   * pinned service account) — identical to an assigned tool. An
   * unassigned tool has no assignment row, so it resolves its connection
   * at call time (it can't carry a static pin). Access authorization
   * happens at the dispatch layer (archestra-mcp-server/dynamic-tools.ts)
   * before this is set; the gateway path never sets it.
   */
  availableTool?: CatalogTool;
  /**
   * Encrypted chat conversation: the persisted mcp_tool_calls row keeps the
   * tool name but never stores plaintext arguments or result content.
   */
  suppressContentLogging?: boolean;
  /**
   * Present only for an encrypted chat that has an escrow record: the
   * row's content is encrypted under the conversation key instead of being
   * thrown away. Without it a suppressed call falls back to redaction.
   */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
}

/**
 * How one call's persisted `mcp_tool_calls` row must handle content, resolved
 * once from the caller's options and threaded down every persist path.
 * `undefined` means "not an encrypted-chat call, store normally".
 *
 * Deliberately a parameter rather than a call-id-keyed registry: ids come from
 * the model, and a collision between two conversations would encrypt one's
 * content under the other's key — unreadable by either escrow record.
 */
type ToolCallContentDisposition =
  | { kind: "encrypt"; audit: EncryptedChatAuditContext }
  | { kind: "redact" };

class McpClient {
  private static readonly TOOL_NAME_CACHE_MAX_ENTRIES = 1_000;
  private static readonly SECRETS_CACHE_MAX_ENTRIES = 1_000;
  private static readonly SECRETS_CACHE_TTL_MS = 30_000;
  private static readonly ENTERPRISE_CREDENTIAL_CACHE_MAX_ENTRIES = 1_000;
  private static readonly ENTERPRISE_CREDENTIAL_CACHE_FALLBACK_TTL_MS = 30_000;

  private activeConnections = new LRUCacheManager<Client>({
    maxSize: ACTIVE_CONNECTION_CACHE_MAX_SIZE,
    defaultTtl: ACTIVE_CONNECTION_CACHE_TTL_MS,
    onEviction: (key: string, value: unknown) => {
      // An idle-expired entry can still carry a long-running call.
      this.closeWhenIdle(key, value as Client);
      this.activeConnectionServerState.delete(key);
      this.toolNameCache.delete(key);
      this.pendingHttpSessionMetadata.delete(key);
      this.latestTransportCredentialFingerprints.delete(key);
      this.activeConnectionLastValidatedAt.delete(key);
    },
  });
  private activeConnectionServerState = new Map<string, CachedServerState>();
  private activeConnectionLastValidatedAt = new Map<string, number>();
  // Requests in flight per client. A client that recovery replaces is closed
  // only once they settle: closing it earlier fails every sibling call on it
  // with "Connection closed", which cannot be retried safely.
  private clientRequestsInFlight = new Map<Client, number>();
  private clientsClosingWhenIdle = new Set<Client>();
  private connectionInitializationLocks = new Map<string, Promise<Client>>();
  private connectionLimiter = new ConnectionLimiter();
  private elicitationRouter = new McpElicitationRouter();
  // Cache of actual tool names per connection key: lowercased name -> original cased name
  private toolNameCache = new LRUCacheManager<Map<string, string>>({
    maxSize: McpClient.TOOL_NAME_CACHE_MAX_ENTRIES,
    defaultTtl: 0,
  });
  // Per-connectionKey lock to prevent thundering-herd when multiple concurrent
  // calls (e.g. browser stream ticks) detect a stale session simultaneously.
  // Only the first caller performs cleanup + retry; others wait and reuse.
  private sessionRecoveryLocks = new Map<string, Promise<void>>();
  // Per-secretId lock to prevent concurrent OAuth refresh attempts from
  // thrashing rotating refresh tokens when multiple tool calls arrive at once.
  private oauthRefreshLocks = new Map<
    string,
    Promise<{
      refreshed: boolean;
      updatedSecret: Record<string, unknown> | null;
      outcome: OAuthRefreshOutcome;
    }>
  >();
  // Session affinity metadata discovered during transport creation.
  // Used when persisting fresh session IDs after connect().
  private pendingHttpSessionMetadata = new Map<
    string,
    { sessionEndpointUrl: string | null; sessionEndpointPodName: string | null }
  >();
  // Latest outbound HTTP credential/header fingerprint per connection key.
  // Retained until connection state is cleared so cached clients are
  // invalidated when credentials or required upstream headers change.
  private latestTransportCredentialFingerprints = new Map<string, string>();
  // Cache for resource reads: key is `${agentId}:${uri}`, value is cached result with TTL.
  // Bounded to RESOURCE_CACHE_MAX_SIZE entries (LRU eviction) to prevent unbounded growth
  // in multi-tenant environments with many agents and resources.
  private resourceCache = new QuickLRU<string, CachedResource>({
    maxSize: RESOURCE_CACHE_MAX_SIZE,
  });
  // Short-lived cache for MCP server secrets to avoid N+1 queries when multiple
  // tool calls hit the same MCP server within a batch or concurrent request window.
  private secretsCache = new LRUCacheManager<{
    secrets: Record<string, unknown>;
    secretId?: string;
  }>({
    maxSize: McpClient.SECRETS_CACHE_MAX_ENTRIES,
    defaultTtl: McpClient.SECRETS_CACHE_TTL_MS,
  });
  private enterpriseCredentialCache =
    new LRUCacheManager<ResolvedEnterpriseTransportCredential>({
      maxSize: McpClient.ENTERPRISE_CREDENTIAL_CACHE_MAX_ENTRIES,
      defaultTtl: McpClient.ENTERPRISE_CREDENTIAL_CACHE_FALLBACK_TTL_MS,
    });
  private clientCredentialsLocks = new Map<
    string,
    Promise<Record<string, unknown>>
  >();

  /**
   * The caller's environment when it reaches this remote server through a
   * share, and null when it is in the server's own environment or the server
   * is not a shared remote one. Costs nothing for a server that is not shared.
   */
  private async sharedCallerEnvironmentId(params: {
    catalogItem: Pick<
      InternalMcpCatalog,
      "serverType" | "sharedEnvironmentIds"
    >;
    owner: ToolOwner;
  }): Promise<string | null> {
    const { catalogItem, owner } = params;
    if (
      catalogItem.serverType !== "remote" ||
      catalogItem.sharedEnvironmentIds.length === 0
    )
      return null;
    const callerEnvironmentId = await this.ownerEnvironmentId(owner);
    return callerEnvironmentId !== null &&
      catalogItem.sharedEnvironmentIds.includes(callerEnvironmentId)
      ? callerEnvironmentId
      : null;
  }

  /**
   * Network-policy gate for a remote server reached from an environment it is
   * shared with. The transport check holds every connection to the server's
   * home environment's policy; a caller in a shared environment is held to
   * its own environment's policy as well, each time the backend connects for
   * it (a tool call, a resource read, a resource or prompt listing), so
   * sharing a server never opens a host that environment blocks, also when
   * the policy is tightened after the server was shared. Returns the refusal,
   * or null.
   *
   * A self-hosted server's egress is its home namespace's NetworkPolicy and
   * nothing here: the pod, not the backend, makes its outbound connections.
   */
  private async sharedEnvironmentEgressRefusal(params: {
    catalogItem: Pick<
      InternalMcpCatalog,
      "serverType" | "serverUrl" | "sharedEnvironmentIds"
    >;
    owner: ToolOwner;
    organizationId: string | null | undefined;
  }): Promise<string | null> {
    const { catalogItem, owner, organizationId } = params;
    if (!organizationId) return null;
    const callerEnvironmentId = await this.sharedCallerEnvironmentId({
      catalogItem,
      owner,
    });
    if (callerEnvironmentId === null) return null;
    const verdict = await evaluateRemoteServerUrlAgainstNetworkPolicy({
      serverType: "remote",
      serverUrl: catalogItem.serverUrl,
      environmentId: callerEnvironmentId,
      organizationId,
    });
    return verdict.allowed ? null : verdict.message;
  }

  /** Close an agent's Environment-bound Playwright session. */
  async closeAgentSession(params: {
    catalogId: string;
    agentId: string;
    conversationId: string;
    userId: string;
  }): Promise<void> {
    const server = await PlaywrightRuntimeModel.findForAgent(params.agentId);
    if (!server) return;

    const connectionKey = this.getAgentConnectionKey({
      catalogId: params.catalogId,
      targetMcpServerId: server.id,
      agentId: params.agentId,
      conversationId: params.conversationId,
      tokenAuth: {
        tokenId: `session:${params.userId}`,
        userId: params.userId,
      },
    });
    const client = this.activeConnections.get(connectionKey);
    if (client) {
      try {
        client.close();
      } catch (error) {
        logger.warn(
          { connectionKey, error },
          "Error closing MCP session (non-fatal)",
        );
      }
      this.clearConnectionState(connectionKey);
    }
    McpHttpSessionModel.deleteByConnectionKey(connectionKey).catch((err) =>
      logger.warn(
        { connectionKey, err },
        "Failed to delete stored MCP HTTP session (non-fatal)",
      ),
    );
  }

  /**
   * Execute a single tool call against its assigned MCP server on behalf of a
   * tool owner (agent or app). The owner selects which assignment table gates
   * the call, scopes the connection/credential caches, and is recorded on the
   * audit row; everything else (target resolution, secrets, transport) is
   * owner-independent.
   */
  async executeToolCallForOwner(
    toolCall: CommonToolCall,
    owner: ToolOwner,
    tokenAuth?: TokenAuthContext,
    options?: ExecuteToolCallForOwnerOptions,
  ): Promise<CommonToolResult> {
    const startedAt = performance.now();
    // Decided once here and handed to every path that persists a row (success,
    // error, retry, cancellation), so a concurrent call on another
    // conversation can never influence how this one's content is stored.
    const encryptedChatContent = resolveContentDisposition(options);

    // Derive auth info for logging. Until a credential resolves, the call is
    // one the platform is serving itself (it may never reach a server — an app
    // launch, or a refusal), so it starts attributed to the caller and is
    // reassigned below once an upstream credential is settled.
    let authInfo: ToolCallAuthInfo | undefined =
      tokenAuth && Object.keys(tokenAuth).length
        ? {
            userId: tokenAuth.userId,
            serviceAccountId: tokenAuth.serviceAccountId,
            authMethod: deriveAuthMethod(tokenAuth),
            oauthClientId: tokenAuth.oauthClientId,
            source: tokenAuth.source,
            executedAs: platformExecutedAs(tokenAuth.userId),
            runId: tokenAuth.runId,
            llmSessionId: tokenAuth.llmSessionId,
            llmToolCallId: tokenAuth.llmToolCallId,
          }
        : undefined;

    // Validate and get tool metadata
    const validationResult = await this.validateAndGetTool({
      toolCall,
      owner,
      availableTool: options?.availableTool,
      authInfo,
      encryptedChatContent,
      startedAt,
    });
    if ("error" in validationResult) {
      return validationResult.error;
    }
    const { tool, catalogItem, resolvedToolCall } = validationResult;
    // Use the resolved name (may have been prefixed by suffix fallback lookup)
    toolCall = resolvedToolCall;

    // Sharing an agent does not share its tools' MCP servers: a user reaches an
    // assigned tool only when they can see its catalog item. This is the deep
    // gate behind every agent dispatch path (gateway tools/call, run_tool, and
    // chat's cached tool wrappers); the listing surfaces drop the same tools.
    // Refused like an unknown tool so the server's existence is not disclosed.
    if (
      owner.type === "agent" &&
      !isToolCatalogAccessible(
        tool,
        await getCallerAccessibleCatalogIds(callerOf(tokenAuth), [
          tool.catalogId,
        ]),
      )
    ) {
      const message = unavailableThirdPartyToolMessage(toolCall.name);
      return this.createErrorResult({
        toolCall,
        owner,
        error: message,
        mcpServerName: tool.catalogName || catalogItem.name,
        authInfo,
        structuredError: {
          type: "tool_state",
          code: "unknown_tool",
          message,
          toolName: toolCall.name,
        },
        encryptedChatContent,
        startedAt,
      });
    }

    if (
      isPlaywrightCatalogItem(catalogItem.id) &&
      !tokenAuth?.userId &&
      (owner.type === "app" || !tokenAuth?.tokenId)
    ) {
      return this.createErrorResult({
        toolCall,
        owner,
        error: "Playwright requires an authenticated caller identity",
        mcpServerName: catalogItem.name,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    }

    const sharedEnvironmentRefusal = await this.sharedEnvironmentEgressRefusal({
      catalogItem,
      owner,
      organizationId: catalogItem.organizationId ?? tokenAuth?.organizationId,
    });
    if (sharedEnvironmentRefusal) {
      return this.createErrorResult({
        toolCall,
        owner,
        error: sharedEnvironmentRefusal,
        mcpServerName: tool.catalogName || catalogItem.name,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    }

    // SEP-2243 x-mcp-header: mirror annotated argument values into
    // Mcp-Param-* headers on the upstream call. Widening the passthrough set
    // deliberately reuses its whole pipeline — the headers are merged into the
    // transport exactly where passthrough headers are, and the credential
    // fingerprint check discards a cached connection whose baked headers no
    // longer match, so per-call values cannot leak across pooled calls.
    const upstreamHttp = options?.upstreamHttpFor?.(
      (tool.parameters as Record<string, unknown> | null) ?? null,
    );
    // A tool that takes files is called only by a caller that handles the
    // files extension (the gateway, through upstreamHttpFor). Any other path
    // — run_tool, chat, apps — would send it over a connection that declares
    // no files, and record any inline bytes it carried.
    if (!upstreamHttp && schemaDeclaresFileInput(tool.parameters)) {
      return this.createErrorResult({
        toolCall: {
          ...toolCall,
          arguments: redactFileArguments(tool.parameters, toolCall.arguments),
        },
        owner,
        error:
          "This tool takes files, which only an MCP client calling it directly through the gateway with the files extension can send. The tool didn't run.",
        mcpServerName: tool.catalogName || catalogItem.name,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    }

    const mcpParamHeaders = mcpParamHeadersForCall({
      inputSchema: tool.parameters,
      args: toolCall.arguments,
    });
    if (mcpParamHeaders && tokenAuth) {
      tokenAuth = {
        ...tokenAuth,
        passthroughHeaders: {
          ...tokenAuth.passthroughHeaders,
          ...mcpParamHeaders,
        },
      };
    } else if (mcpParamHeaders) {
      // Every gateway request carries token auth, so this should be
      // unreachable — but if a call path without auth context ever reaches an
      // annotated tool, the mirrored headers are dropped, and that should be
      // visible rather than silent.
      logger.debug(
        { toolName: toolCall.name, headers: Object.keys(mcpParamHeaders) },
        "Skipping Mcp-Param headers: no token auth context to carry them",
      );
    }
    // From here on the call is recorded with what the file call says to keep.
    if (upstreamHttp) {
      toolCall = { ...toolCall, arguments: upstreamHttp.recordedArguments };
    }

    // App backing servers have no upstream to connect to: the `open` launch tool is
    // served in-process. Hand the host the app's UI resource pointer (the
    // resource itself is resolved by the gateway's resources/read path, which
    // serves it under the platform-pinned CSP). This short-circuits before any
    // transport resolution, which would have no deployment/URL for serverType
    // "app".
    if (catalogItem.serverType === "app") {
      const resourceUri = (
        tool.meta as { _meta?: { ui?: { resourceUri?: string } } } | null
      )?._meta?.ui?.resourceUri;
      // Audit the launch like any other gateway tool call. The in-process app
      // path has no upstream/transport, so success is recorded here rather than
      // after dispatch; the result still carries the ui:// pointer for the host.
      return await this.createSuccessResult({
        toolCall,
        owner,
        mcpServerName: catalogItem.name,
        content: [
          {
            type: "text",
            text: `Opening ${escapeAppNameForModelText(catalogItem.name)}.`,
          },
        ],
        isError: false,
        ...(resourceUri ? { _meta: { ui: { resourceUri } } } : {}),
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    }

    const targetMcpServerIdResult =
      await this.determineTargetMcpServerIdForCatalogItem({
        tool,
        toolCall,
        owner,
        tokenAuth,
        catalogItem,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    if ("error" in targetMcpServerIdResult) {
      return targetMcpServerIdResult.error;
    }
    const { targetMcpServerId, mcpServerName, resolvedServer } =
      targetMcpServerIdResult;

    // Hold demand from before wake through dispatch. Registering only around
    // transport use leaves wake and credential resolution exposed to a sweep.
    const runDemandPath = async (): Promise<CommonToolResult> => {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (catalogItem.serverType === "local") {
        try {
          await waitForMcpServerWake({
            mcpServerId: targetMcpServerId,
            mcpServerName,
            abortSignal: options?.abortSignal,
          });
        } catch (error) {
          if (options?.abortSignal?.aborted) {
            await this.persistToolCall({
              owner,
              mcpServerName,
              toolCall,
              toolResult: this.buildCancelledResult(toolCall, authInfo),
              authInfo,
              encryptedChatContent,
              startedAt,
            });
            throw error;
          }

          const { agentMessage, unexpected } = describeWakeFailure(
            error,
            mcpServerName,
          );
          logger[unexpected ? "error" : "warn"](
            { err: error, mcpServerId: targetMcpServerId, mcpServerName },
            "MCP server wake failed; answering the tool call with the failure",
          );
          return await this.createErrorResult({
            toolCall,
            owner,
            error: agentMessage,
            mcpServerName,
            authInfo,
            encryptedChatContent,
            startedAt,
          });
        }
      }
      // SPDX-SnippetEnd

      const effectiveEnterpriseManagedConfig =
        catalogItem.enterpriseManagedConfig ?? null;
      if (
        tool.credentialResolutionMode === "enterprise_managed" &&
        !effectiveEnterpriseManagedConfig
      ) {
        return this.createErrorResult({
          toolCall,
          owner,
          error:
            "Enterprise-managed credentials are enabled for this tool, but the MCP catalog item does not have enterprise-managed credential settings configured.",
          mcpServerName,
          authInfo,
          encryptedChatContent,
          startedAt,
        });
      }
      // A catalog-level enterprise-managed config is authoritative: assignments
      // created before enterprise mode existed (or via paths that didn't infer
      // it) still carry the default "static"/"dynamic" mode, and connecting
      // with static secrets would hit the protected server without any
      // credential. Fail closed through the exchange instead.
      const usesEnterpriseManagedCredential =
        tool.credentialResolutionMode === "enterprise_managed" ||
        effectiveEnterpriseManagedConfig !== null;
      const enterpriseTransportCredential = usesEnterpriseManagedCredential
        ? await this.resolveCachedEnterpriseTransportCredential({
            owner,
            tokenAuth,
            enterpriseManagedConfig: effectiveEnterpriseManagedConfig,
          })
        : null;

      if (enterpriseTransportCredential?.issuedTo) {
        authInfo = {
          ...authInfo,
          credentialClientId: enterpriseTransportCredential.issuedTo.clientId,
          credentialClientType:
            enterpriseTransportCredential.issuedTo.clientType,
        };
      }
      if (enterpriseTransportCredential?.actor) {
        authInfo = {
          ...authInfo,
          credentialActorClientId: enterpriseTransportCredential.actor.clientId,
        };
      }

      if (usesEnterpriseManagedCredential && !enterpriseTransportCredential) {
        const authError =
          await this.buildEnterpriseManagedIdentityProviderAuthMessage(
            catalogItem.name,
            catalogItem.id,
            effectiveEnterpriseManagedConfig?.identityProviderId ?? null,
            tokenAuth,
            options,
          );
        return this.createErrorResult({
          toolCall,
          owner,
          error: authError.message,
          mcpServerName,
          authInfo,
          structuredError: authError,
          encryptedChatContent,
          startedAt,
        });
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // An AWS IAM server is called as the agent: assume its role now, so a
      // refusal reaches the model as a clear error rather than a failed
      // request. Apps have no agent to assume it as.
      const agentSignInIdentity: AgentSignInIdentity | undefined =
        owner.type === "agent" ? { agentId: owner.id } : undefined;
      if (catalogItem.awsIamConfig) {
        const awsIamError = !agentSignInIdentity
          ? "This MCP server signs in with AWS IAM as the calling agent, so only agents can call its tools."
          : await awsIamMcpSigner
              .assumeRole({
                config: catalogItem.awsIamConfig,
                agentId: owner.id,
              })
              .then(
                () => null,
                (error: unknown) =>
                  error instanceof Error ? error.message : String(error),
              );
        if (awsIamError) {
          return this.createErrorResult({
            toolCall,
            owner,
            error: awsIamError,
            mcpServerName,
            authInfo,
            encryptedChatContent,
            startedAt,
          });
        }
      }
      // A Workload Authorization Grant server is called as the agent too:
      // exchange its grant now, so the authorization server's refusal reaches
      // the model as a clear error.
      if (catalogItem.workloadGrantConfig) {
        const workloadGrantError = !agentSignInIdentity
          ? "This MCP server signs in with a Workload Authorization Grant as the calling agent, so only agents can call its tools."
          : await workloadGrantMcpAuth
              .signIn({
                config: catalogItem.workloadGrantConfig,
                catalog: catalogItem,
                agentId: owner.id,
              })
              .then(
                () => null,
                (error: unknown) =>
                  error instanceof Error ? error.message : String(error),
              );
        if (workloadGrantError) {
          return this.createErrorResult({
            toolCall,
            owner,
            error: workloadGrantError,
            mcpServerName,
            authInfo,
            encryptedChatContent,
            startedAt,
          });
        }
      }
      // SPDX-SnippetEnd

      const secretsResult = await this.getSecretsForMcpServer({
        targetMcpServerId: targetMcpServerId,
        toolCall,
        owner,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
      if ("error" in secretsResult) {
        return secretsResult.error;
      }
      const { secrets, secretId, serverState, oauthRefreshErrorRecorded } =
        secretsResult;

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const driveRefusal = (error?: unknown) =>
        this.createErrorResult({
          toolCall,
          owner,
          authInfo,
          mcpServerName,
          encryptedChatContent,
          startedAt,
          // A Google client error can include the request headers.
          error:
            error instanceof ApiError
              ? error.message
              : "Google Drive could not verify your personal connection. Check your connection and try again.",
        });
      let checkDrive: Awaited<ReturnType<typeof driveCallGuard>>;
      try {
        checkDrive = await driveCallGuard(
          catalogItem,
          secrets.openappaDrive,
          owner.type === "agent" &&
            tokenAuth?.userId &&
            tokenAuth.llmSessionId &&
            tokenAuth.llmToolCallId &&
            tokenAuth.organizationId === catalogItem.organizationId &&
            !tokenAuth.serviceAccountId &&
            !tokenAuth.teamId &&
            !tokenAuth.isOrganizationToken &&
            !tokenAuth.oauthClientId &&
            !enterpriseTransportCredential &&
            !upstreamHttp &&
            !getSyntheticResourceToolUri(tool.meta)
            ? {
                userId: tokenAuth.userId,
                serverId: targetMcpServerId,
                sessionId: tokenAuth.llmSessionId,
                callId: tokenAuth.llmToolCallId,
                external: tokenAuth.source === "api",
                toolName: toolCall.name,
                arguments: toolCall.arguments,
              }
            : undefined,
        );
      } catch (error) {
        return driveRefusal(error);
      }
      // SPDX-SnippetEnd

      // A call that succeeds with the current credential disproves a recorded
      // refresh failure (e.g. a proactive refresh failed but the existing
      // token still works): the connection demonstrably operates, so the
      // re-authentication alert must go rather than flag a working server.
      const clearStaleOAuthRefreshError = async () => {
        if (!oauthRefreshErrorRecorded || !catalogItem.oauthConfig) return;
        await McpServerModel.update(targetMcpServerId, {
          oauthRefreshError: null,
          oauthRefreshErrorMessage: null,
          oauthRefreshErrorDescription: null,
          oauthRefreshFailedAt: null,
        });
        // The failure episode every mute on this connection was pinned to is
        // over, so the mutes go with it — same ordering as the refresh path:
        // dropped after the clear, never before.
        await McpServerAlertMuteModel.deleteForMcpServer(targetMcpServerId);
      };

      // The outbound credential is fully settled here (install secrets loaded,
      // enterprise exchange done), so every result below can name the identity
      // it ran as — including the ones the token-refresh retry produces.
      const executedAs = await this.describeExecutedAs({
        resolvedServer,
        tokenAuth,
        enterpriseTransportCredential,
        catalogItem,
        secrets,
      });
      if (executedAs) {
        authInfo = { ...authInfo, executedAs };
      }

      // Build connection cache key using the resolved target server ID.
      // Agents: when conversationId is provided, each (agent, conversation) gets
      // its own connection for per-session browser context isolation. Playwright
      // calls without a conversation are additionally scoped to the authenticated
      // caller because a shared installation still carries browser state.
      // Apps: keyed by (app, viewing user, session) so one app's upstream session
      // never leaks across users or browser sessions.
      // When authenticated via external IdP, each user additionally gets its own
      // connection since the JWT is propagated to the underlying server per-user.
      const externalIdpUserId = tokenAuth?.isExternalIdp
        ? tokenAuth.userId
        : undefined;
      let connectionKey: string;
      if (owner.type === "agent") {
        connectionKey = this.getAgentConnectionKey({
          catalogId: catalogItem.id,
          targetMcpServerId,
          agentId: owner.id,
          conversationId: options?.conversationId,
          tokenAuth,
        });
      } else {
        // An app call must carry the viewing user (session auth). Without one we
        // must never collapse distinct callers onto a shared literal — that would
        // let them reuse each other's persisted upstream session. Isolate the call
        // with a per-request nonce instead, and surface the misuse.
        let userSegment = tokenAuth?.userId;
        if (!userSegment) {
          userSegment = `anon:${randomUUID()}`;
          logger.warn(
            { appId: owner.id, catalogId: catalogItem.id },
            "App tool call has no viewing user; isolating the connection per-request",
          );
        }
        const sessionSegment = options?.conversationId ?? "default";
        connectionKey = `${catalogItem.id}:${targetMcpServerId}:app:${owner.id}:${userSegment}:${sessionSegment}`;
      }
      if (externalIdpUserId) {
        connectionKey = `${connectionKey}:ext:${externalIdpUserId}`;
      }
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // An AWS IAM connection signs as one agent's role session: never share
      // it with another agent, even without a conversation.
      if (catalogItem.awsIamConfig) {
        connectionKey = `${connectionKey}:${awsIamConnectionSegment({
          config: catalogItem.awsIamConfig,
          ownerKey: `${owner.type}:${owner.id}`,
        })}`;
      }
      // Likewise a connection that carries one agent's access token.
      if (catalogItem.workloadGrantConfig) {
        connectionKey = `${connectionKey}:${workloadGrantConnectionSegment({
          config: catalogItem.workloadGrantConfig,
          ownerKey: `${owner.type}:${owner.id}`,
        })}`;
      }
      // SPDX-SnippetEnd
      if (options?.elicitationHandler) {
        // Elicitation support is declared during MCP initialize. Keep these
        // clients separate so a connection opened without the capability is not
        // reused for a tool call that may receive elicitation/create requests.
        // This intentionally keeps a second cached client per server/session
        // when both interactive and non-interactive callers use the same MCP
        // server.
        connectionKey = `${connectionKey}:elicitation`;
      }

      const executeToolCall = async (
        getTransport: () => Promise<Transport>,
        currentSecrets: Record<string, unknown>,
        isRetry = false,
      ): Promise<CommonToolResult> => {
        // The client this attempt ran on. Recovery closes only this one: the
        // cached client may already be a fresh one a sibling call is using.
        let attemptClient: Client | undefined;
        let attemptSessionId: string | undefined;
        // Once a file call has gone out, nothing below may send it again.
        let upstreamHttpStarted = false;
        try {
          const hasRefreshToken = !!(
            currentSecrets as { refresh_token?: string }
          ).refresh_token;
          const shouldRefreshBeforeCall =
            !isRetry &&
            !!catalogItem.oauthConfig &&
            !!secretId &&
            hasRefreshToken &&
            shouldProactivelyRefreshOAuthToken(currentSecrets);

          if (shouldRefreshBeforeCall) {
            const retryToolCallResult = await this.attemptTokenRefreshAndRetry({
              secretId,
              staleSecrets: currentSecrets,
              catalogId: catalogItem.id,
              connectionKey,
              toolCall,
              owner,
              mcpServerName,
              catalogItem,
              targetMcpServerId,
              tokenAuth,
              authInfo,
              encryptedChatContent,
              startedAt,
              enterpriseTransportCredential,
              toolCatalogId: tool.catalogId,
              toolCatalogName: tool.catalogName,
              executeRetry: (nextGetTransport, secrets) =>
                executeToolCall(nextGetTransport, secrets, true),
            });

            if (retryToolCallResult) {
              return retryToolCallResult;
            }

            logger.warn(
              { toolName: toolCall.name, secretId, catalogId: catalogItem.id },
              "Proactive OAuth refresh failed, falling back to existing token",
            );
          }

          // A file-bearing call is one 2026-07-28 exchange with the server's
          // HTTP address, which only an HTTP server has.
          if (
            upstreamHttp &&
            (await this.getTransportKind(catalogItem, targetMcpServerId)) !==
              "http"
          ) {
            return await this.createErrorResult({
              toolCall,
              owner,
              error: `"${mcpServerName}" is not reached over HTTP, so it cannot take files.`,
              mcpServerName,
              authInfo,
              encryptedChatContent,
              startedAt,
            });
          }

          // Get the appropriate transport
          const transport = await getTransport();

          if (upstreamHttp) {
            if (!(transport instanceof UpstreamHttpTransport)) {
              throw new Error(
                "An HTTP MCP server was given a transport without an HTTP target",
              );
            }
            const timeoutMs =
              options?.upstreamTimeoutMs ?? config.mcpGateway.toolCallTimeoutMs;
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            upstreamHttpStarted = true;
            const outcome = await upstreamHttp.run({
              target: transport.httpTarget,
              toolName: this.storedUpstreamToolName(
                tool,
                toolCall.name,
                mcpServerName,
              ),
              installKey: `${catalogItem.id}:${targetMcpServerId}`,
              networkPolicyScope: {
                environmentId: catalogItem.environmentId,
                callerEnvironmentId: await this.sharedCallerEnvironmentId({
                  catalogItem,
                  owner,
                }),
                organizationId:
                  catalogItem.organizationId ?? tokenAuth?.organizationId,
              },
              signal: options?.abortSignal
                ? AbortSignal.any([options.abortSignal, timeoutSignal])
                : timeoutSignal,
            });
            // Never re-run: unlike the pooled path, this call is not retried on
            // an auth error or a dropped session. A file call whose outcome is
            // unknown must not be sent twice.
            if (outcome.kind === "unrecorded") {
              return {
                id: toolCall.id,
                name: toolCall.name,
                content: [],
                isError: false,
              };
            }
            await clearStaleOAuthRefreshError();
            return await this.createSuccessResult({
              toolCall,
              owner,
              mcpServerName,
              content: outcome.result.content,
              isError: outcome.result.isError,
              _meta: outcome.result._meta,
              authInfo,
              encryptedChatContent,
              startedAt,
              structuredContent: outcome.result.structuredContent,
            });
          }

          // Get or create client
          const client = await this.getOrCreateClient(
            connectionKey,
            transport,
            targetMcpServerId,
            serverState,
            options?.elicitationHandler,
          );
          attemptClient = client;
          // The candidate transport may not be used when a cached client wins.
          // Capture the actual session before a failed RPC or close mutates it.
          attemptSessionId =
            client.transport instanceof StreamableHTTPClientTransport
              ? client.transport.sessionId
              : undefined;
          this.clientRequestsInFlight.set(
            client,
            (this.clientRequestsInFlight.get(client) ?? 0) + 1,
          );

          // Each Playwright session is a fresh browser context; load the
          // user's saved logins into it before its first tool call.
          const browserStorageTarget =
            isPlaywrightCatalogItem(catalogItem.id) &&
            tokenAuth?.userId &&
            attemptSessionId
              ? {
                  client,
                  sessionId: attemptSessionId,
                  userId: tokenAuth.userId,
                }
              : null;
          if (browserStorageTarget) {
            await browserStorageSync.ensureRestored(browserStorageTarget);
          }

          let targetToolName = this.storedUpstreamToolName(
            tool,
            toolCall.name,
            mcpServerName,
          );

          // The server's questions during this call go to this call's handler,
          // whatever else runs on the connection. Every request the call makes
          // for itself runs under it: a resource read can ask a question as a
          // tool call can.
          const elicitationHandler = options?.elicitationHandler;
          const askingThisCall = <T>(request: () => Promise<T>): Promise<T> =>
            elicitationHandler
              ? this.elicitationRouter.run(client, elicitationHandler, request)
              : request();

          const resourceUri = getSyntheticResourceToolUri(tool.meta);
          if (resourceUri) {
            const result = await askingThisCall(() =>
              client.readResource(
                { uri: resourceUri },
                {
                  signal: options?.abortSignal,
                  timeout: config.mcpGateway.toolCallTimeoutMs,
                },
              ),
            );
            await clearStaleOAuthRefreshError();
            return await this.createSuccessResult({
              toolCall,
              owner,
              mcpServerName,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result.contents),
                },
              ],
              isError: false,
              _meta: { resourceUri },
              authInfo,
              encryptedChatContent,
              startedAt,
              structuredContent: {
                contents: result.contents as unknown,
              },
            });
          }

          // Resolve the actual tool name from the server (preserving original casing).
          // Tool names in the DB are lowercased by slugifyName(), but remote MCP servers
          // may use camelCase or mixed-case names (e.g., "atlassianUserInfo" vs "atlassianuserinfo").
          targetToolName = await askingThisCall(() =>
            this.resolveActualToolName(
              client,
              connectionKey,
              targetToolName,
              options?.abortSignal,
            ),
          );

          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          // Verify the transport that won the pool lookup, not the candidate
          // built from cached secrets. A retry can have a different bearer.
          let driveReceipt: DriveClearance["receipt"];
          if (checkDrive) {
            const target =
              client.transport instanceof UpstreamHttpTransport
                ? client.transport.httpTarget
                : undefined;
            let cleared: Awaited<ReturnType<typeof checkDrive>>;
            try {
              cleared = await checkDrive(target, targetToolName);
            } catch (error) {
              return await driveRefusal(error);
            }
            if (!cleared) return await driveRefusal();
            driveReceipt = cleared.receipt;
            if (cleared.run) {
              // From here the write may have happened: never repeat it.
              upstreamHttpStarted = true;
              const written = await cleared.run(options?.abortSignal);
              await clearStaleOAuthRefreshError();
              return await this.createSuccessResult({
                toolCall,
                owner,
                mcpServerName,
                ...written,
                authInfo,
                encryptedChatContent,
                startedAt,
              });
            }
          }
          // SPDX-SnippetEnd

          // A detached task answers its client immediately, so the
          // synchronous patience window no longer applies — the task TTL
          // does. Without this, a task outliving the sync timeout dies at
          // the timeout even though nobody is waiting on it.
          const upstreamTimeoutMs =
            options?.upstreamTimeoutMs ?? config.mcpGateway.toolCallTimeoutMs;
          const result = await llmProxyTiming.hijackedUpstream(() =>
            callWhileServerAnswers({
              client,
              timeoutMs: upstreamTimeoutMs,
              signal: options?.abortSignal,
              request: (signal) =>
                askingThisCall(() =>
                  client.callTool(
                    {
                      name: targetToolName,
                      arguments: toolCall.arguments,
                    },
                    undefined,
                    { signal, timeout: upstreamTimeoutMs },
                  ),
                ).catch((error: unknown) => {
                  // A 2026-07-28 server reads capabilities per request, so it
                  // never sees the elicitation this connection declared in
                  // `initialize`, and refuses a call that needs a person's
                  // confirmation. It refused before running the tool: send
                  // the call again declaring elicitation, and answer its
                  // questions through this call's handler.
                  const httpTarget =
                    client.transport instanceof UpstreamHttpTransport
                      ? client.transport.httpTarget
                      : undefined;
                  if (
                    !elicitationHandler ||
                    !httpTarget ||
                    !isMissingElicitationCapability(error)
                  ) {
                    throw error;
                  }
                  logger.info(
                    { toolName: targetToolName, mcpServerName },
                    "MCP server needs elicitation declared per request; calling the tool again as 2026-07-28",
                  );
                  // From here the call may run upstream: never retry it.
                  upstreamHttpStarted = true;
                  const timeoutSignal = AbortSignal.timeout(upstreamTimeoutMs);
                  return callToolWithStatelessElicitation({
                    target: httpTarget,
                    toolName: targetToolName,
                    args: toolCall.arguments,
                    handler: checkDrive
                      ? confirmDriveWrite(elicitationHandler, () =>
                          checkDrive(httpTarget, targetToolName),
                        )
                      : elicitationHandler,
                    signal: signal
                      ? AbortSignal.any([signal, timeoutSignal])
                      : timeoutSignal,
                  });
                }),
            }),
          );

          const isOAuthServer = !!catalogItem.oauthConfig;
          const toolResultAuthError = isAuthRelatedToolResult(result);
          if (
            toolResultAuthError &&
            isOAuthServer &&
            secretId &&
            hasRefreshToken &&
            !isRetry
          ) {
            const retryToolCallResult = await this.attemptTokenRefreshAndRetry({
              secretId,
              staleSecrets: currentSecrets,
              catalogId: catalogItem.id,
              connectionKey,
              toolCall,
              owner,
              mcpServerName,
              catalogItem,
              targetMcpServerId,
              tokenAuth,
              authInfo,
              encryptedChatContent,
              startedAt,
              enterpriseTransportCredential,
              toolCatalogId: tool.catalogId,
              toolCatalogName: tool.catalogName,
              executeRetry: (nextGetTransport, secrets) =>
                executeToolCall(nextGetTransport, secrets, true),
            });

            if (retryToolCallResult) {
              return retryToolCallResult;
            }
          }

          if (toolResultAuthError && tool.catalogId && targetMcpServerId) {
            const catalogDisplayName = tool.catalogName || catalogItem.name;
            const authError = await this.buildInstallCredentialFailedError({
              catalogDisplayName,
              catalogId: tool.catalogId,
              mcpServerId: targetMcpServerId,
              tokenAuth,
            });
            return await this.createErrorResult({
              toolCall,
              owner,
              error: authError.message,
              mcpServerName,
              authInfo,
              structuredError: authError,
              encryptedChatContent,
              startedAt,
            });
          }

          if (browserStorageTarget && !result.isError) {
            browserStorageSync.scheduleSave(browserStorageTarget);
          }

          // Apply template and return
          await clearStaleOAuthRefreshError();
          if (driveReceipt && !result.isError)
            return await this.createSuccessResult({
              toolCall,
              owner,
              mcpServerName,
              ...(await driveReceipt(result.structuredContent)),
              authInfo,
              encryptedChatContent,
              startedAt,
            });
          return await this.createSuccessResult({
            toolCall,
            owner,
            mcpServerName,
            content: result.content as ContentBlock[],
            isError: !!result.isError,
            _meta: result._meta,
            authInfo,
            encryptedChatContent,
            startedAt,
            structuredContent: result.structuredContent as
              | Record<string, unknown>
              | undefined,
          });
        } catch (error) {
          // The caller's elicitation handler unwinds to ask its own client
          // (2026-07-28 MRTR); the caller answers with InputRequiredResult and
          // re-runs the call with the answer. Not a failure to record.
          if (error instanceof McpElicitationDeferred) throw error;
          // A stopped chat run aborts the request; the SDK rejects it as an
          // McpError(RequestTimeout) — indistinguishable by shape from a real
          // timeout — so key off the signal, not the error. Rethrow before any
          // recovery so an aborted call is never retried (token refresh / fresh
          // session).
          //
          // Persist the cancellation first: a call the user stopped mid-flight
          // used to vanish from the tool-call log entirely, which is exactly
          // the kind of half-finished action an operator later needs to see
          // (the upstream may have committed work before the abort landed).
          // The structured `cancelled` marker — not `isError` — is what log
          // surfaces key off, because a user-initiated stop is not a tool
          // failure. Best-effort by design: for a chat-stop abort this runs in
          // the AI SDK's abandoned tool-execute promise, so the write races
          // process shutdown; for a background-task cancel the promise is held
          // by the task's detached continuation and the write is reliable.
          if (options?.abortSignal?.aborted) {
            await this.persistToolCall({
              owner,
              mcpServerName,
              toolCall,
              toolResult: this.buildCancelledResult(toolCall, authInfo),
              authInfo,
              encryptedChatContent,
              startedAt,
            });
            throw error;
          }

          if (upstreamHttpStarted) {
            return await this.createErrorResult({
              toolCall,
              owner,
              error: describeToolCallFailure(error),
              mcpServerName,
              authInfo,
              encryptedChatContent,
              startedAt,
            });
          }

          const stopped =
            asMcpServerStoppedError(error, attemptClient) ??
            // No client yet: the server never finished the handshake, as when
            // a call queued behind a wedged server reconnects to it.
            (!attemptClient &&
            error instanceof McpError &&
            error.code === ErrorCode.RequestTimeout
              ? new McpServerStoppedError("not_answering")
              : undefined);
          if (stopped) {
            // Drop the dead client so the next call on this connection
            // reconnects instead of failing on it too.
            if (attemptClient) this.retireClient(connectionKey, attemptClient);
            const stoppedResult = await this.createErrorResult({
              toolCall,
              owner,
              error: stopped.message,
              mcpServerName,
              authInfo,
              encryptedChatContent,
              startedAt,
            });
            // A detachable call that has run past the synchronous timeout is
            // a background task by now (it detaches well before that bound);
            // throwing settles its task as failed rather than as a completed
            // call. Earlier, the caller is still waiting inline and needs a
            // result, not a throw.
            const syncTimeoutMs = config.mcpGateway.toolCallTimeoutMs;
            if (
              (options?.upstreamTimeoutMs ?? 0) > syncTimeoutMs &&
              performance.now() - startedAt >= syncTimeoutMs
            ) {
              throw stopped;
            }
            return stoppedResult;
          }

          // Handle stale HTTP session.  The MCP SDK skips the `initialize`
          // handshake when `transport.sessionId` is already set (session
          // resumption), so `client.connect()` succeeds without making any
          // HTTP request.  The stale session only surfaces later as a
          // StreamableHTTPError "Session not found" during the first real
          // RPC call (listTools / callTool).  Detect this and retry with a
          // fresh session.
          const isStaleSession = isStaleSessionError(error);

          if (isStaleSession && !isRetry) {
            // Check if another concurrent call is already recovering this
            // connection (e.g. multiple browser-stream ticks firing at once).
            // If so, wait for it and reuse the fresh client it creates.
            const existingRecovery =
              this.sessionRecoveryLocks.get(connectionKey);
            if (existingRecovery) {
              logger.info(
                { connectionKey },
                "Waiting for concurrent session recovery",
              );
              await existingRecovery;
              return await executeToolCall(getTransport, currentSecrets, true);
            }

            logger.info(
              { connectionKey },
              "Stale session detected, retrying with fresh session",
            );

            // Acquire recovery lock so concurrent callers wait for us.
            let resolveRecovery!: () => void;
            const recoveryPromise = new Promise<void>((resolve) => {
              resolveRecovery = resolve;
            });
            this.sessionRecoveryLocks.set(connectionKey, recoveryPromise);

            try {
              const cachedClient = this.activeConnections.get(connectionKey);
              if (
                attemptSessionId &&
                (!cachedClient || cachedClient === attemptClient)
              ) {
                try {
                  // Ownership can change across this await or on another pod;
                  // the DB predicate must still match the failed session.
                  await McpHttpSessionModel.deleteStaleSession(
                    connectionKey,
                    attemptSessionId,
                  );
                } catch (err) {
                  logger.warn(
                    { connectionKey, err },
                    "Failed to delete stale MCP HTTP session",
                  );
                }
              }
              // Retire the client this attempt ran on. When a sibling already
              // replaced it, the cached client is fresh and in use: leave it
              // for the retry to reuse.
              if (attemptClient) {
                this.retireClient(connectionKey, attemptClient);
              }
              return await executeToolCall(getTransport, currentSecrets, true);
            } finally {
              resolveRecovery();
              this.sessionRecoveryLocks.delete(connectionKey);
            }
          }

          const errorMessage =
            error instanceof Error ? error.message : String(error);

          // Check if this is an authentication error - either by type/status code
          // or by detecting auth-related keywords in the error message (some servers
          // return non-401 status codes with auth error messages in the body)
          const isAuthError =
            error instanceof UnauthorizedError ||
            (error instanceof StreamableHTTPError && error.code === 401) ||
            isAuthRelatedError(errorMessage);

          // Only attempt token refresh for OAuth servers with a refresh token
          const isOAuthServer = !!catalogItem.oauthConfig;
          const usesClientCredentials = usesOAuthClientCredentials(catalogItem);
          const hasRefreshToken = !!(
            currentSecrets as { refresh_token?: string }
          ).refresh_token;

          // Track and skip recovery if no refresh token available
          if (
            isAuthError &&
            isOAuthServer &&
            targetMcpServerId &&
            !hasRefreshToken &&
            !usesClientCredentials
          ) {
            // Every later tool call against this connection lands here again;
            // `recordOAuthRefreshFailure` keeps `oauthRefreshFailedAt` at the
            // first observation so the fault has one stable start.
            await McpServerModel.recordOAuthRefreshFailure(targetMcpServerId, {
              oauthRefreshError: "no_refresh_token",
              oauthRefreshErrorMessage: "no_refresh_token",
              oauthRefreshErrorDescription: null,
              oauthRefreshFailedAt: new Date(),
            });
            logger.warn(
              { toolName: toolCall.name, targetMcpServerId },
              "OAuth authentication error: no refresh token available",
            );
          }

          // Attempt recovery if possible
          const canAttemptRecovery =
            !isRetry &&
            isAuthError &&
            isOAuthServer &&
            secretId &&
            hasRefreshToken;

          if (canAttemptRecovery) {
            const retryToolCallResult = await this.attemptTokenRefreshAndRetry({
              secretId,
              staleSecrets: currentSecrets,
              catalogId: catalogItem.id,
              connectionKey,
              toolCall,
              owner,
              mcpServerName,
              catalogItem,
              targetMcpServerId,
              tokenAuth,
              authInfo,
              encryptedChatContent,
              startedAt,
              enterpriseTransportCredential,
              toolCatalogId: tool.catalogId,
              toolCatalogName: tool.catalogName,
              executeRetry: (getTransport, secrets) =>
                executeToolCall(getTransport, secrets, true),
            });

            if (retryToolCallResult) {
              return retryToolCallResult;
            }
            // If recovery returned null, the error was already recorded in attemptTokenRefreshAndRetry
          }

          if (!isRetry && isAuthError && usesClientCredentials && secretId) {
            const resetSecrets = {
              ...currentSecrets,
              access_token: null,
              client_credentials_expires_at: null,
              client_credentials_refresh_at: null,
            };
            await secretManager().updateSecret(secretId, resetSecrets);
            this.secretsCache.set(targetMcpServerId, {
              secrets: resetSecrets,
              secretId,
            });
            this.clearConnectionState(connectionKey);

            return await executeToolCall(
              () =>
                this.getTransport(
                  callerOf(tokenAuth),
                  catalogItem,
                  targetMcpServerId,
                  resetSecrets,
                  secretId,
                  connectionKey,
                  tokenAuth,
                  enterpriseTransportCredential ?? undefined,
                  undefined,
                  agentSignInIdentity,
                ),
              resetSecrets,
              true,
            );
          }

          // For auth errors, return an actionable message with re-auth URL
          if (isAuthError && tool.catalogId) {
            const catalogDisplayName = tool.catalogName || catalogItem.name;
            // Credentials exist but failed → "expired/invalid" message with manage link
            if (targetMcpServerId) {
              const authError = await this.buildInstallCredentialFailedError({
                catalogDisplayName,
                catalogId: tool.catalogId,
                mcpServerId: targetMcpServerId,
                tokenAuth,
              });
              return await this.createErrorResult({
                toolCall,
                owner,
                error: authError.message,
                mcpServerName,
                authInfo,
                structuredError: authError,
                encryptedChatContent,
                startedAt,
              });
            }
            // No server resolved → "auth required" message with install link
            const authError = this.buildAuthRequiredMessage(
              catalogDisplayName,
              tool.catalogId,
              tokenAuth,
            );
            return await this.createErrorResult({
              toolCall,
              owner,
              error: authError.message,
              mcpServerName,
              authInfo,
              structuredError: authError,
              encryptedChatContent,
              startedAt,
            });
          }

          return await this.createErrorResult({
            toolCall,
            owner,
            error: describeToolCallFailure(error),
            mcpServerName,
            authInfo,
            encryptedChatContent,
            startedAt,
          });
        } finally {
          if (attemptClient) this.releaseClient(attemptClient);
        }
      };

      if (!this.shouldLimitConcurrency()) {
        return executeToolCall(
          () =>
            this.getTransport(
              callerOf(tokenAuth),
              catalogItem,
              targetMcpServerId,
              secrets,
              secretId,
              connectionKey,
              tokenAuth,
              enterpriseTransportCredential ?? undefined,
              undefined,
              agentSignInIdentity,
            ),
          secrets,
        );
      }

      const transportKind = await this.getTransportKind(
        catalogItem,
        targetMcpServerId,
      );
      // Calls that can be asked a question share the connection only when
      // one conversation owns it. A question the server sends outside its
      // call's response stream cannot be tied to a call, so it goes to the
      // oldest call in flight (see McpElicitationRouter). Inside one
      // conversation that puts the question under a sibling call. A
      // connection with no conversation is shared by every caller of the
      // install, as on the MCP gateway, where it would hand one caller's
      // question to another: those calls keep taking turns.
      const concurrencyLimit =
        options?.elicitationHandler && !options.conversationId
          ? 1
          : this.getConcurrencyLimit(transportKind);

      return this.connectionLimiter.runWithLimit(
        connectionKey,
        concurrencyLimit,
        () =>
          executeToolCall(async () => {
            const resolvedSecrets = await this.resolveSecretsForTransport({
              catalogItem,
              secrets,
              secretId,
              oauthContext: {
                installationId: targetMcpServerId,
                organizationId: tokenAuth?.organizationId,
              },
            });
            if (resolvedSecrets !== secrets) {
              this.secretsCache.set(targetMcpServerId, {
                secrets: resolvedSecrets,
                ...(secretId ? { secretId } : {}),
              });
            }

            return this.getTransportWithKind(
              callerOf(tokenAuth),
              catalogItem,
              targetMcpServerId,
              resolvedSecrets,
              transportKind,
              connectionKey,
              tokenAuth,
              enterpriseTransportCredential ?? undefined,
              undefined,
              agentSignInIdentity,
            );
          }, secrets),
        options?.onQueueChange,
      );
    };

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    if (catalogItem.serverType === "local") {
      if (options?.abortSignal?.aborted) {
        throw options.abortSignal.reason instanceof Error
          ? options.abortSignal.reason
          : new Error("The tool call was aborted before dispatch");
      }
      if (
        catalogItem.localConfig?.environment?.some(
          (entry) => entry.credentialId,
        )
      )
        return McpServerRuntimeManager.withFreshCredentials(
          targetMcpServerId,
          runDemandPath,
        );
      return mcpActiveUseTracker.trackActiveUse(
        targetMcpServerId,
        runDemandPath,
      );
    }
    // SPDX-SnippetEnd
    return runDemandPath();
  }

  /**
   * Get or create a client with the given transport
   */
  private async getOrCreateClient(
    connectionKey: string,
    transport: Transport,
    targetMcpServerId: string,
    currentServerState: CachedServerState,
    elicitationHandler?: McpElicitationHandler,
  ): Promise<Client> {
    // Snapshot this caller's headers before waiting: another transport for the
    // same key can update the shared latest fingerprint during initialization.
    // This caller-bound state is what a fresh initialization advertises.
    const callerServerState = this.withLatestCredentialFingerprint(
      connectionKey,
      currentServerState,
    );
    // A cold handshake must have one owner. Otherwise concurrent connects
    // overwrite the cache and leave the displaced SDK's SSE retries alive.
    while (this.connectionInitializationLocks.has(connectionKey)) {
      await this.connectionInitializationLocks
        .get(connectionKey)
        ?.catch(() => {});
    }
    // Re-resolve after the wait: the lock holder may have rotated credentials
    // (e.g. an OAuth refresh) while this caller was parked, leaving the
    // pre-wait snapshot stale. The latest state only vetoes reuse of a cached
    // client whose credentials are no longer current; it never substitutes
    // for the caller-bound state a fresh initialization advertises.
    const latestServerState = this.withLatestCredentialFingerprint(
      connectionKey,
      currentServerState,
    );
    // Publish ownership before invoking SDK code, including on a fresh retry.
    // This lock ends at initialization, not at the subsequent tool RPC.
    const initialization = Promise.resolve().then(() =>
      this.initializeClient(
        connectionKey,
        transport,
        targetMcpServerId,
        { callerServerState, latestServerState },
        elicitationHandler,
      ),
    );
    this.connectionInitializationLocks.set(connectionKey, initialization);
    try {
      return await initialization;
    } finally {
      this.connectionInitializationLocks.delete(connectionKey);
    }
  }

  private async initializeClient(
    connectionKey: string,
    transport: Transport,
    targetMcpServerId: string,
    serverStates: {
      callerServerState: CachedServerState;
      latestServerState: CachedServerState;
    },
    elicitationHandler?: McpElicitationHandler,
  ): Promise<Client> {
    const { callerServerState, latestServerState } = serverStates;
    // Check if we already have an active connection
    const existingClient = this.activeConnections.get(connectionKey);
    if (existingClient) {
      const cachedServerState =
        this.activeConnectionServerState.get(connectionKey);
      if (
        !cachedServerState ||
        !this.hasMatchingServerState(cachedServerState, callerServerState) ||
        // A cached client matching this caller's pre-wait snapshot is still
        // stale when the credential fingerprint advanced during the lock
        // wait; reusing it would skip the rebuild the rotation requires.
        !this.hasMatchingServerState(cachedServerState, latestServerState)
      ) {
        logger.info(
          {
            connectionKey,
            targetMcpServerId,
            cachedSecretId: cachedServerState?.secretId ?? null,
            currentSecretId: callerServerState.secretId,
          },
          "Discarding cached MCP client after MCP server credentials changed",
        );
        this.retireClient(connectionKey, existingClient);
      }
    }

    const reusableClient = this.activeConnections.get(connectionKey);
    if (reusableClient) {
      const reusableSessionId =
        reusableClient.transport instanceof StreamableHTTPClientTransport
          ? reusableClient.transport.sessionId
          : undefined;
      // Health check idle clients to verify the connection is still alive.
      // Recently-used clients skip the ping and recover on actual call failure.
      // A client whose transport already closed (the SDK clears it on close)
      // cannot answer; its ping fails at once, so the catch replaces it.
      try {
        // A desktop transport holds no connection between messages, and it
        // checks the device for each one: a ping through the tunnel would
        // only add a trip to the user's computer.
        if (
          !reusableClient.transport ||
          (!(reusableClient.transport instanceof DesktopTunnelTransport) &&
            this.shouldValidateActiveConnection(connectionKey))
        ) {
          await reusableClient.ping();
          this.activeConnectionLastValidatedAt.set(connectionKey, Date.now());
        }
        logger.debug({ connectionKey }, "Reusing cached MCP client");
        // The cached client won, so this caller's candidate transport is
        // unused. Close it (fire-and-forget) so its sockets and abort
        // controllers do not linger; the SDK's transport close never sends
        // the session-terminating DELETE, so a stored session id is safe.
        this.closeDiscardedTransport(connectionKey, transport);
        if (elicitationHandler) {
          this.elicitationRouter.attach(reusableClient);
        }
        this.activeConnections.set(connectionKey, reusableClient);
        this.activeConnectionServerState.set(connectionKey, callerServerState);
        return reusableClient;
      } catch (error) {
        // Connection is dead, invalidate cache and create fresh client
        logger.warn(
          {
            connectionKey,
            error: error instanceof Error ? error.message : String(error),
          },
          "Client ping failed, creating fresh client",
        );
        this.clearConnectionState(connectionKey);
        // Delete only the cached client's failed session, not the candidate
        // transport's potentially newer session read from another pod's row.
        if (reusableSessionId) {
          McpHttpSessionModel.deleteStaleSession(
            connectionKey,
            reusableSessionId,
          ).catch(() => {});
        }
        // Fall through to create new client
      }
    }

    // Create the client with UI extension capabilities
    // No `roots`: nothing here implements `roots/list`, and declaring it
    // invited upstream servers to call a method we always failed. Deprecated
    // in 2026-07-28 besides.
    const baseCapabilities: ClientCapabilitiesWithExtensions = {
      extensions: mcpClientExtensionCapabilities(),
    };
    const capabilities = elicitationHandler
      ? withMcpElicitationCapability(baseCapabilities)
      : baseCapabilities;

    // Create new client
    logger.info({ connectionKey }, "Creating new MCP client");
    const client = new Client(buildMcpClientInfo("archestra-platform"), {
      capabilities,
    });
    if (elicitationHandler) {
      this.elicitationRouter.attach(client);
    }
    // The server announced a different tool list: re-sync its catalog's tool
    // snapshot (coalesced per catalog, never wakes a hibernated server). The
    // gateway's own subscriptions then notify downstream clients.
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      mcpToolListChangedSync.onToolListChanged(targetMcpServerId);
    });

    // Track whether we're using a stored session ID (for stale session cleanup)
    const storedSessionId =
      transport instanceof StreamableHTTPClientTransport
        ? transport.sessionId
        : undefined;

    try {
      // The same patience as a tool call: a server that cannot finish the
      // handshake in that time is not going to answer the call either.
      await client.connect(transport, {
        timeout: config.mcpGateway.toolCallTimeoutMs,
      });
    } catch (error) {
      this.closeWhenIdle(connectionKey, client);
      // If we used a stored session ID and connection failed, the session is
      // likely stale (e.g. Playwright pod restarted).  Delete it and throw a
      // StaleSessionError so executeToolCall can retry with a fresh session.
      if (storedSessionId) {
        try {
          await McpHttpSessionModel.deleteStaleSession(
            connectionKey,
            storedSessionId,
          );
        } catch (err) {
          logger.warn(
            { connectionKey, err },
            "Failed to delete stale MCP HTTP session",
          );
        }
        throw new StaleSessionError(connectionKey);
      }
      throw error;
    }

    // When resuming a stored session the MCP SDK skips the `initialize`
    // handshake, so `connect()` succeeds without any HTTP request.  Verify
    // the session is actually alive with a ping *before* caching or
    // re-persisting the (potentially stale) session ID.  Without this check
    // concurrent calls would re-persist the stale ID into the DB, undoing
    // another call's cleanup and creating a thundering-herd loop.
    if (storedSessionId) {
      try {
        await client.ping();
      } catch {
        this.closeWhenIdle(connectionKey, client);
        try {
          await McpHttpSessionModel.deleteStaleSession(
            connectionKey,
            storedSessionId,
          );
        } catch (err) {
          logger.warn(
            { connectionKey, err },
            "Failed to delete stale MCP HTTP session",
          );
        }
        throw new StaleSessionError(connectionKey);
      }
    }

    // Store the connection before releasing the initialization lock so waiting
    // callers reuse it rather than starting another handshake.
    this.activeConnections.set(connectionKey, client);
    this.activeConnectionServerState.set(connectionKey, callerServerState);
    this.activeConnectionLastValidatedAt.set(connectionKey, Date.now());

    // Persist the MCP session ID so other backend pods can reuse it.
    // With --isolated, each Mcp-Session-Id maps to a separate browser context;
    // storing the ID in the database lets every pod connect to the same context.
    // Only persist *new* session IDs (obtained via fresh init), not stored ones
    // we just verified — those are already in the DB with the correct value.
    if (
      !storedSessionId &&
      transport instanceof StreamableHTTPClientTransport &&
      transport.sessionId
    ) {
      const pendingMetadata =
        this.pendingHttpSessionMetadata.get(connectionKey);
      try {
        await McpHttpSessionModel.upsert({
          connectionKey,
          sessionId: transport.sessionId,
          sessionEndpointUrl: pendingMetadata?.sessionEndpointUrl,
          sessionEndpointPodName: pendingMetadata?.sessionEndpointPodName,
        });
      } catch (err) {
        logger.warn(
          { connectionKey, err },
          "Failed to persist MCP HTTP session ID (non-fatal)",
        );
      }
    }

    return client;
  }

  private shouldValidateActiveConnection(connectionKey: string): boolean {
    const lastValidatedAt =
      this.activeConnectionLastValidatedAt.get(connectionKey) ?? 0;
    return (
      Date.now() - lastValidatedAt >=
      ACTIVE_CONNECTION_PING_VALIDATION_INTERVAL_MS
    );
  }

  /**
   * Stop handing out `client` for `connectionKey` and close it once no call
   * is using it. A no-op on the cache when a sibling already replaced it.
   */
  private retireClient(connectionKey: string, client: Client): void {
    if (this.activeConnections.get(connectionKey) === client) {
      this.clearConnectionState(connectionKey);
    }
    this.closeWhenIdle(connectionKey, client);
  }

  private closeWhenIdle(connectionKey: string, client: Client): void {
    if (this.clientRequestsInFlight.has(client)) {
      this.clientsClosingWhenIdle.add(client);
      return;
    }
    Promise.resolve(client.close()).catch((error) => {
      logger.warn({ connectionKey, error }, "Error closing retired MCP client");
    });
  }

  /**
   * Close a candidate transport that lost the race to a cached client.
   * Fire-and-forget like closeWhenIdle: the SDK's transport close only aborts
   * pending streams and never sends the session-terminating DELETE, so a
   * transport carrying a stored session id is safe to close here.
   */
  private closeDiscardedTransport(
    connectionKey: string,
    transport: Transport,
  ): void {
    Promise.resolve()
      .then(() => transport.close())
      .catch((error) => {
        logger.warn(
          { connectionKey, error },
          "Error closing discarded MCP transport",
        );
      });
  }

  private releaseClient(client: Client): void {
    const remaining = (this.clientRequestsInFlight.get(client) ?? 1) - 1;
    if (remaining > 0) {
      this.clientRequestsInFlight.set(client, remaining);
      return;
    }
    this.clientRequestsInFlight.delete(client);
    if (this.clientsClosingWhenIdle.delete(client)) {
      Promise.resolve(client.close()).catch((error) => {
        logger.warn({ error }, "Error closing retired MCP client");
      });
    }
  }

  private clearConnectionState(connectionKey: string): void {
    this.activeConnections.delete(connectionKey);
    this.activeConnectionServerState.delete(connectionKey);
    this.toolNameCache.delete(connectionKey);
    this.pendingHttpSessionMetadata.delete(connectionKey);
    this.latestTransportCredentialFingerprints.delete(connectionKey);
    this.activeConnectionLastValidatedAt.delete(connectionKey);
  }

  private clearAllConnectionState(): void {
    this.activeConnections.clear();
    this.activeConnectionServerState.clear();
    this.toolNameCache.clear();
    this.pendingHttpSessionMetadata.clear();
    this.latestTransportCredentialFingerprints.clear();
    this.activeConnectionLastValidatedAt.clear();
  }

  /**
   * Validate tool and get metadata
   */
  private async validateAndGetTool({
    toolCall,
    owner,
    availableTool,
    authInfo,
    encryptedChatContent,
    startedAt,
  }: {
    toolCall: CommonToolCall;
    owner: ToolOwner;
    availableTool?: CatalogTool;
    // Recorded on a refusal like on any other call: who asked, and which
    // run and model turn the call came from.
    authInfo?: ToolCallAuthInfo;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
  }): Promise<
    | {
        tool: McpToolAssignment;
        catalogItem: InternalMcpCatalog;
        resolvedToolCall: CommonToolCall;
      }
    | { error: CommonToolResult }
  > {
    // Get the MCP tool from the owner's assigned tools (agent_tools or app_tools).
    let mcpTools =
      owner.type === "agent"
        ? await ToolModel.getMcpToolsAssignedToAgent([toolCall.name], owner.id)
        : await ToolModel.getMcpToolsAssignedToApp([toolCall.name], owner.id);

    // Fallback: if the name has no server prefix (no MCP_SERVER_TOOL_NAME_SEPARATOR), try finding a tool
    // that ends with "__<name>". This handles MCP App iframes calling oncalltool
    // with the raw tool name (e.g. "refresh-stats" instead of "system__refresh-stats"),
    // which happens when third-party hosts render MCP Apps.
    if (
      mcpTools.length === 0 &&
      !toolCall.name.includes(MCP_SERVER_TOOL_NAME_SEPARATOR)
    ) {
      mcpTools =
        owner.type === "agent"
          ? await ToolModel.getMcpToolsAssignedToAgentBySuffix(
              toolCall.name,
              owner.id,
            )
          : await ToolModel.getMcpToolsAssignedToAppBySuffix(
              toolCall.name,
              owner.id,
            );
      if (mcpTools.length > 0) {
        // Use the full prefixed name for downstream execution but don't mutate the caller's object.
        toolCall = { ...toolCall, name: mcpTools[0].toolName };
      }
    }

    let tool: McpToolAssignment | undefined = mcpTools[0];

    const accessAllTools =
      owner.type === "agent" && (await AgentModel.getAccessAllTools(owner.id));

    // Per-agent exclusions (Auto-tool mode). Loaded once here and reused for
    // both the precedence resolution just below and the final execution gate
    // further down, so a single dispatch never queries them twice.
    const exclusionSets = accessAllTools
      ? await agentToolExclusionsService.getExclusionSets(owner.id)
      : null;

    // Assigned rows normally keep precedence over the dispatcher's
    // dynamically-resolved row. But tool names are unique only per catalog, so a
    // name can back an assigned row in one catalog AND a discoverable row in
    // another. When the assigned row is EXCLUDED while the dispatcher resolved a
    // non-excluded same-named row, letting the assigned row win would refuse a
    // tool search_tools/run_tool just advertised. Drop the excluded assigned row
    // so the dynamic row below takes over.
    if (
      tool &&
      exclusionSets &&
      availableTool &&
      availableTool.name === toolCall.name &&
      isToolIdentityExcluded(
        { catalogId: tool.catalogId, name: tool.toolName },
        exclusionSets,
      ) &&
      !isToolIdentityExcluded(
        { catalogId: availableTool.catalogId, name: availableTool.name },
        exclusionSets,
      )
    ) {
      tool = undefined;
    }

    // Dynamic tool access ("Auto" mode): the dispatcher pre-resolved a
    // tool the agent has no assignment row for. Shape it like an assignment so
    // downstream resolution is identical. It has no row to inherit a credential
    // mode from and can't carry a static pin, so it resolves its connection at
    // call time — which still defers to the MCP server's connection policy
    // (on-behalf-of the caller, or a pinned service account). An assigned row
    // keeps precedence here; in "Auto" mode the override below then routes
    // even a leftover static assignment through the server's connection policy.
    if (!tool && availableTool && availableTool.name === toolCall.name) {
      tool = {
        toolName: availableTool.name,
        parameters:
          (availableTool.parameters as Record<string, unknown> | null) ?? null,
        rawName: availableTool.rawName,
        mcpServerId: null,
        credentialResolutionMode: "dynamic",
        catalogId: availableTool.catalogId,
        catalogName: null,
        meta: availableTool.meta ?? null,
      };
    }

    if (!tool) {
      const message = unavailableThirdPartyToolMessage(toolCall.name);
      return {
        error: await this.createErrorResult({
          toolCall,
          owner,
          error: message,
          mcpServerName: "unknown",
          authInfo,
          structuredError: {
            type: "tool_state",
            code: "unknown_tool",
            message,
            toolName: toolCall.name,
          },
          encryptedChatContent,
          startedAt,
        }),
      };
    }

    // Per-agent exclusions (Auto-tool mode) — the deep execution gate backing
    // every dispatch path (gateway tools/call, run_tool, and chat's CACHED
    // AI-SDK tool wrappers, which execute here without re-entering the gateway
    // handler). Checked by resolved tool identity, after suffix recovery and
    // dynamic-dispatch resolution, so no alias can bypass it. Excluded tools
    // surface as unavailable, matching the discovery-side refusals.
    if (
      exclusionSets &&
      isToolIdentityExcluded(
        { catalogId: tool.catalogId, name: tool.toolName },
        exclusionSets,
      )
    ) {
      const message = unavailableThirdPartyToolMessage(toolCall.name);
      return {
        error: await this.createErrorResult({
          toolCall,
          owner,
          error: message,
          mcpServerName: tool.catalogName || "unknown",
          authInfo,
          structuredError: {
            type: "tool_state",
            code: "unknown_tool",
            message,
            toolName: toolCall.name,
          },
          encryptedChatContent,
          startedAt,
        }),
      };
    }

    // "Auto" mode overrides a leftover per-tool credential pin. When the
    // agent has access_all_tools on, credentials follow the MCP server's
    // connection policy (on-behalf-of the caller, or a pinned service account)
    // for every tool — a static assignment left over from Custom mode must not
    // dictate the credential. The assignment row stays in the DB so switching
    // back to Custom restores it. Only static pins are rewritten; dynamic is
    // already server-policy and enterprise-managed keeps its own mechanism.
    if (tool.credentialResolutionMode === "static" && accessAllTools) {
      logger.info(
        {
          toolName: toolCall.name,
          agentId: owner.id,
          mcpServerId: tool.mcpServerId,
        },
        "Auto tool mode: ignoring static assignment pin, resolving via the MCP server's default-credential policy",
      );
      tool = {
        ...tool,
        mcpServerId: null,
        credentialResolutionMode: "dynamic",
      };
    }

    // Validate catalogId
    if (!tool.catalogId) {
      return {
        error: await this.createErrorResult({
          toolCall,
          owner,
          error: "Tool is missing catalogId",
          mcpServerName: tool.catalogName || "unknown",
          authInfo,
          encryptedChatContent,
          startedAt,
        }),
      };
    }

    // Get catalog item
    const catalogItem = await InternalMcpCatalogModel.findForToolCall(
      tool.catalogId,
    );
    if (!catalogItem) {
      return {
        error: await this.createErrorResult({
          toolCall,
          owner,
          error: `No catalog item found for tool catalog ID ${tool.catalogId}`,
          mcpServerName: tool.catalogName || "unknown",
          authInfo,
          encryptedChatContent,
          startedAt,
        }),
      };
    }

    return { tool, catalogItem, resolvedToolCall: toolCall };
  }

  // Gets secrets of a given MCP server, with short-lived caching to prevent
  // N+1 queries when multiple tool calls target the same server.
  private async getSecretsForMcpServer({
    targetMcpServerId,
    toolCall,
    owner,
    authInfo,
    encryptedChatContent,
    startedAt,
    serverLookup,
    prefetchedSecrets,
  }: {
    targetMcpServerId: string;
    toolCall: CommonToolCall;
    owner: ToolOwner;
    authInfo?: ToolCallAuthInfo;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
    serverLookup?: ListingServerLookup;
    /** Secrets a listing already read together, by secret id. */
    prefetchedSecrets?: ReadonlyMap<string, SelectSecret>;
  }): Promise<
    | {
        secrets: Record<string, unknown>;
        secretId?: string;
        serverState: CachedServerState;
        /** The row carries a recorded refresh failure right now. */
        oauthRefreshErrorRecorded: boolean;
      }
    | { error: CommonToolResult }
  > {
    // Resolving secrets only needs the base server row (id + secretId).
    // findById() additionally performs a 4-table join and a per-server
    // mcp_server_user lookup, which turns into an N+1 when several tool calls
    // in the same turn target the same server. Use the lightweight lookup.
    const mcpServer = serverLookup
      ? serverLookup.byId.get(targetMcpServerId)
      : (await McpServerModel.findByIdsBasic([targetMcpServerId]))[0];
    if (!mcpServer) {
      return {
        error: await this.createErrorResult({
          toolCall,
          owner,
          error: `MCP server not found when getting secrets for MCP server ${targetMcpServerId}`,
          mcpServerName: "unknown",
          authInfo,
          encryptedChatContent,
          startedAt,
        }),
      };
    }

    const currentServerState = this.toCachedServerState(mcpServer);
    const oauthRefreshErrorRecorded = !!mcpServer.oauthRefreshError;
    const cached = this.secretsCache.get(targetMcpServerId);
    if (cached?.secretId === currentServerState.secretId) {
      return {
        ...cached,
        serverState: currentServerState,
        oauthRefreshErrorRecorded,
      };
    }

    if (cached) {
      this.secretsCache.delete(targetMcpServerId);
    }

    const result = await this.fetchSecretsForLoadedMcpServer(
      mcpServer,
      prefetchedSecrets,
    );

    this.secretsCache.set(targetMcpServerId, {
      secrets: result.secrets,
      secretId: result.secretId,
    });

    return { ...result, oauthRefreshErrorRecorded };
  }

  private async fetchSecretsForLoadedMcpServer(
    mcpServer: {
      id: string;
      secretId: string | null;
    },
    prefetchedSecrets?: ReadonlyMap<string, SelectSecret>,
  ): Promise<{
    secrets: Record<string, unknown>;
    secretId?: string;
    serverState: CachedServerState;
  }> {
    const serverState = this.toCachedServerState(mcpServer);
    if (mcpServer.secretId) {
      const secret =
        prefetchedSecrets?.get(mcpServer.secretId) ??
        (await secretManager().getSecret(mcpServer.secretId));
      if (secret?.secret) {
        logger.info(
          {
            targetMcpServerId: mcpServer.id,
            secretId: mcpServer.secretId,
          },
          `Found secrets for MCP server ${mcpServer.id}`,
        );
        return {
          secrets: secret.secret,
          secretId: mcpServer.secretId,
          serverState,
        };
      }
    }
    return { secrets: {}, serverState };
  }

  /**
   * Read in one query the secrets of the listed servers whose cached secrets
   * are missing or stale, instead of one query per server. A secret missing
   * here is read on its own by getSecretsForMcpServer, as before.
   */
  private async prefetchListingSecrets(
    targets: ReadonlyArray<{ catalogId: string; targetMcpServerId: string }>,
    serverLookup: ListingServerLookup,
  ): Promise<ReadonlyMap<string, SelectSecret>> {
    const secretIds = new Set<string>();
    for (const { catalogId, targetMcpServerId } of targets) {
      // Browser installations are owner-specific and resolved separately.
      if (isPlaywrightCatalogItem(catalogId)) continue;
      const secretId = serverLookup.byId.get(targetMcpServerId)?.secretId;
      if (!secretId) continue;
      if (this.secretsCache.get(targetMcpServerId)?.secretId === secretId)
        continue;
      secretIds.add(secretId);
    }
    if (secretIds.size < 2) return new Map();
    try {
      return await secretManager().getSecrets([...secretIds]);
    } catch (error) {
      logger.warn(
        { error },
        "getClientsForAgent: batched secret read failed, reading each server's secrets on its own",
      );
      return new Map();
    }
  }

  // Determines the target MCP server ID for a local catalog item
  // Since there are multiple deployments for a single catalog item that can receive request
  private async determineTargetMcpServerIdForCatalogItem({
    tool,
    tokenAuth,
    toolCall,
    owner,
    catalogItem,
    authInfo,
    encryptedChatContent,
    startedAt,
    serverLookup,
  }: {
    tool: McpToolAssignment;
    toolCall: CommonToolCall;
    owner: ToolOwner;
    tokenAuth?: TokenAuthContext;
    catalogItem: InternalMcpCatalog;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
    // Identity of the caller, so a refusal here is recorded and rendered like
    // any other result rather than as an anonymous error.
    authInfo?: ToolCallAuthInfo;
    serverLookup?: ListingServerLookup;
  }): Promise<TargetInstall | { error: CommonToolResult }> {
    const fallbackName = tool.catalogName || "unknown";
    // Never log tokenAuth/tool wholesale: tokenAuth can carry a raw bearer
    // JWT and passthrough header values; log identifying fields only.
    logger.info(
      {
        toolName: toolCall.name,
        toolCatalogId: tool.catalogId,
        toolMcpServerId: tool.mcpServerId,
        credentialResolutionMode: tool.credentialResolutionMode,
        tokenAuth: tokenAuth && {
          tokenId: tokenAuth.tokenId,
          teamId: tokenAuth.teamId,
          userId: tokenAuth.userId,
          serviceAccountId: tokenAuth.serviceAccountId,
          isOrganizationToken: tokenAuth.isOrganizationToken,
          isUserToken: tokenAuth.isUserToken,
          isExternalIdp: tokenAuth.isExternalIdp,
          isSessionAuth: tokenAuth.isSessionAuth,
        },
      },
      "Determining target MCP server ID for catalog item",
    );

    const resolution = await this.resolveTargetInstall({
      tool,
      toolName: toolCall.name,
      owner,
      tokenAuth,
      catalogItem,
      serverLookup,
    });
    if (!("refusal" in resolution)) {
      return resolution;
    }

    const refuse = (
      error: string,
      structuredError?: McpToolError,
    ): Promise<{ error: CommonToolResult }> =>
      this.createErrorResult({
        toolCall,
        owner,
        error,
        mcpServerName: fallbackName,
        authInfo,
        ...(structuredError ? { structuredError } : {}),
        encryptedChatContent,
        startedAt,
      }).then((error) => ({ error }));

    switch (resolution.refusal) {
      case "environment_replica_unavailable":
        return refuse(
          new SharedEnvironmentReplicaUnavailableError(
            tool.catalogName || catalogItem.name,
          ).message,
        );
      case "browser_runtime_unavailable":
        return refuse(
          "The browser runtime is not available for this Environment.",
        );
      case "reconnect_required": {
        const reconnectError = this.buildReconnectRequiredMessage(
          tool.catalogName || catalogItem.name,
          catalogItem.id,
        );
        return refuse(reconnectError.message, reconnectError);
      }
      case "no_enterprise_install":
        return refuse(
          "Enterprise-managed credentials are configured, but no MCP server installation is available for this catalog.",
        );
      case "missing_token_auth":
        return refuse(
          "Dynamic team credential is enabled but no token authentication provided. Use a profile token to authenticate.",
        );
      case "missing_catalog_id":
        return refuse(
          "Dynamic team credential is enabled but tool has no catalogId.",
        );
      case "organization_token":
        return refuse(
          "Organization-wide tokens are not supported for tools with dynamic credential resolution. Use a personal or team token instead.",
        );
      case "no_install": {
        // Offer a self-service install link only when the caller can actually
        // reach it; otherwise the catalog item is not shared with them (e.g.
        // another user's personal-scope server) and the link is a dead end.
        const catalogId = tool.catalogId ?? catalogItem.id;
        const catalogDisplayName = tool.catalogName || catalogItem.name;
        const authError = (await this.callerCanConnectCatalog(
          catalogId,
          tokenAuth,
        ))
          ? // A desktop MCP server has no credentials to set up: the caller
            // adds it to their own computer.
            catalogItem.serverType === "desktop_mcp"
            ? this.buildAddToComputerMessage(catalogDisplayName, catalogId)
            : this.buildAuthRequiredMessage(
                catalogDisplayName,
                catalogId,
                tokenAuth,
              )
          : this.buildConnectionUnavailableMessage(
              catalogDisplayName,
              catalogId,
            );
        return refuse(authError.message, authError);
      }
    }
  }

  /**
   * Which installation a tool call for this caller runs through. Reads only:
   * it never connects upstream or records a tool call, so listing surfaces can
   * ask it the same question tools/call does. A refusal names why no
   * installation qualifies; {@link determineTargetMcpServerIdForCatalogItem}
   * turns it into the recorded error result.
   */
  private async resolveTargetInstall(
    params: Parameters<McpClient["resolveHomeTargetInstall"]>[0],
  ): Promise<TargetInstall | { refusal: TargetInstallRefusal }> {
    const resolution = await this.resolveHomeTargetInstall(params);
    if ("refusal" in resolution) return resolution;
    // A self-hosted server shared into the caller's environment runs a copy
    // there: the call goes to that copy, under that environment's rules. The
    // install stays the identity the call ran as.
    try {
      const replicaId = await resolveCallerReplicaId({
        catalogItem: params.catalogItem,
        mcpServerId: resolution.targetMcpServerId,
        callerEnvironmentId: await this.ownerEnvironmentId(params.owner),
      });
      return replicaId
        ? { ...resolution, targetMcpServerId: replicaId }
        : resolution;
    } catch (error) {
      if (error instanceof SharedEnvironmentReplicaUnavailableError) {
        return { refusal: "environment_replica_unavailable" };
      }
      throw error;
    }
  }

  /**
   * The environment of the agent or app a call is made for. Null for the
   * Default environment.
   */
  private async ownerEnvironmentId(owner: ToolOwner): Promise<string | null> {
    return owner.type === "agent"
      ? await AgentModel.findEnvironmentId(owner.id)
      : await AppModel.findEnvironmentId(owner.id);
  }

  private async resolveHomeTargetInstall({
    tool,
    toolName,
    owner,
    tokenAuth,
    catalogItem,
    serverLookup,
  }: {
    tool: McpToolAssignment;
    toolName: string;
    owner: ToolOwner;
    tokenAuth?: TargetInstallCaller;
    catalogItem: InternalMcpCatalog;
    serverLookup?: ListingServerLookup;
  }): Promise<TargetInstall | { refusal: TargetInstallRefusal }> {
    const fallbackName = tool.catalogName || "unknown";
    if (
      PlaywrightRuntimeModel.isManagedCatalogConfig(catalogItem) &&
      !(await PlaywrightRuntimeModel.isEnabled())
    ) {
      return { refusal: "browser_runtime_unavailable" };
    }

    if (isPlaywrightCatalogItem(catalogItem.id)) {
      const server = await PlaywrightRuntimeModel.findForOwner(owner);
      if (server) {
        return {
          targetMcpServerId: server.id,
          mcpServerName: server.name,
          resolvedServer: server,
        };
      }
      return { refusal: "browser_runtime_unavailable" };
    }

    // A desktop MCP server runs on the caller's own computer: the call goes
    // through the caller's personal installation, whatever installation the
    // assignment or the catalog item is pinned to. A pin would let one user's
    // agent run tools on another user's computer.
    if (catalogItem.serverType === "desktop_mcp") {
      const callerId = tokenAuth?.userId;
      const own = !callerId
        ? null
        : serverLookup
          ? (serverLookup.byCatalogId
              .get(catalogItem.id)
              ?.find(
                (install) =>
                  install.scope === "personal" && install.ownerId === callerId,
              ) ?? null)
          : await McpServerModel.getUserPersonalServerForCatalog(
              callerId,
              catalogItem.id,
            );
      if (!own) return { refusal: "no_install" };
      return {
        targetMcpServerId: own.id,
        mcpServerName: own.name,
        resolvedServer: own,
      };
    }

    // Static credential case: tool has a bound MCP server credential to use.
    if (tool.credentialResolutionMode === "static") {
      if (!tool.mcpServerId) {
        // The pinned install was uninstalled but the assignment is retained.
        // Route through a remaining install for the same catalog (a multi-tenant
        // sibling, or a reconnect not yet re-pinned), else return the typed
        // "reconnect" result. catalogItem is the resolved catalog for this tool,
        // so use its id rather than the assignment's possibly-stale catalogId.
        const installs = serverLookup
          ? (serverLookup.byCatalogId.get(catalogItem.id) ?? [])
          : await McpServerModel.findByCatalogId(catalogItem.id);
        const resolved = await this.pickInstallForCaller(
          installs,
          tokenAuth,
          serverLookup,
        );
        if (resolved) {
          return {
            targetMcpServerId: resolved.id,
            mcpServerName: resolved.name,
            resolvedServer: resolved,
          };
        }
        return { refusal: "reconnect_required" };
      }
      // Only the display name is needed here, so avoid the heavier findById().
      const mcpServer = serverLookup
        ? serverLookup.byId.get(tool.mcpServerId)
        : (await McpServerModel.findByIdsBasic([tool.mcpServerId]))[0];
      logger.info(
        {
          toolName,
          catalogItemId: catalogItem.id,
          catalogItemName: catalogItem.name,
          targetMcpServerId: tool.mcpServerId,
        },
        "Determined target MCP server ID for catalog item",
      );
      return {
        targetMcpServerId: tool.mcpServerId,
        mcpServerName: mcpServer?.name || fallbackName,
        resolvedServer: mcpServer ?? null,
      };
    }

    // If mcp server is configured to use enterprise-managed credentials, we can use any pod.
    // Mcp server pod will request credentials from the IDP.
    if (tool.credentialResolutionMode === "enterprise_managed") {
      const explicitTargetMcpServerId = tool.mcpServerId;
      if (explicitTargetMcpServerId) {
        const mcpServer = serverLookup
          ? serverLookup.byId.get(explicitTargetMcpServerId)
          : (
              await McpServerModel.findByIdsBasic([explicitTargetMcpServerId])
            )[0];
        return {
          targetMcpServerId: explicitTargetMcpServerId,
          mcpServerName: mcpServer?.name || fallbackName,
          resolvedServer: mcpServer ?? null,
        };
      }

      const allServers = serverLookup
        ? (serverLookup.byCatalogId.get(tool.catalogId ?? "") ?? [])
        : await McpServerModel.findByCatalogId(tool.catalogId ?? "");
      const resolvedServer = allServers[0];
      if (!resolvedServer) {
        return { refusal: "no_enterprise_install" };
      }

      return {
        targetMcpServerId: resolvedServer.id,
        mcpServerName: resolvedServer.name,
        resolvedServer,
      };
    }

    // Dynamic credential (resolved on tool call time) case: resolve target MCP server ID based on tokenAuth
    // tokenAuth are profile tokens autocreated when team is assigned to a profile
    if (!tokenAuth) {
      return { refusal: "missing_token_auth" };
    }
    if (!tool.catalogId) {
      return { refusal: "missing_catalog_id" };
    }

    // Get all servers for this catalog
    const allServers = serverLookup
      ? (serverLookup.byCatalogId.get(tool.catalogId) ?? [])
      : await McpServerModel.findByCatalogId(tool.catalogId);

    // The catalog item defines how agents connect to it. A pinned connection
    // ("service account") routes every runtime-resolved call through that one
    // installation, regardless of the caller. The pin is re-validated against
    // the catalog's installs on every call (no DB-level FK — see the schema
    // comment), so a revoked connection degrades to resolve-at-call-time.
    if (catalogItem.dynamicConnectionMcpServerId) {
      const pinnedServer = allServers.find(
        (s) => s.id === catalogItem.dynamicConnectionMcpServerId,
      );
      if (pinnedServer) {
        logger.info(
          {
            toolName,
            catalogId: tool.catalogId,
            serverId: pinnedServer.id,
          },
          `Connection resolution: using the catalog's pinned service-account connection for tool ${toolName}`,
        );
        return {
          targetMcpServerId: pinnedServer.id,
          mcpServerName: pinnedServer.name,
          resolvedServer: pinnedServer,
        };
      }
      logger.warn(
        {
          toolName,
          catalogId: tool.catalogId,
          dynamicConnectionMcpServerId:
            catalogItem.dynamicConnectionMcpServerId,
        },
        "Connection resolution: the catalog's pinned connection no longer exists; resolving at call time",
      );
    }

    // Resolve at call time (no pinned connection). The chatting identity's own
    // connection takes priority, then falls back to a connection it can access:
    // user token -> personal, then a team the user belongs to, then org-scoped;
    // team token -> the team's connection, then org-scoped. Pinning a service
    // account (above) overrides this to force one connection for every caller.
    const resolvedServer = await this.pickInstallForCaller(
      allServers,
      await delegatedCaller(tokenAuth, owner),
      serverLookup,
    );
    if (resolvedServer) {
      logger.info(
        {
          toolName,
          catalogId: tool.catalogId,
          serverId: resolvedServer.id,
        },
        `Dynamic resolution: using scoped install for tool ${toolName}`,
      );
      return {
        targetMcpServerId: resolvedServer.id,
        mcpServerName: resolvedServer.name,
        resolvedServer,
      };
    }

    // Org-wide token is incompatible with dynamic credential resolution
    if (tokenAuth.isOrganizationToken) {
      return { refusal: "organization_token" };
    }

    // Fallback for external IdP users if earlier resolution didn't match.
    // Another user's personal install is never eligible — its stored
    // credentials must not serve other callers; JWKS deployments share
    // org/team-scoped installs (or ownerless service rows).
    // TODO: works only we are doing end-to-end JWKS pattern.
    if (tokenAuth.isExternalIdp) {
      const idpFallbackServer = allServers.find(
        (s) =>
          !(
            s.ownerId &&
            s.ownerId !== tokenAuth.userId &&
            !s.teamId &&
            s.scope !== "org"
          ),
      );
      if (idpFallbackServer) {
        logger.info(
          {
            toolName,
            catalogId: tool.catalogId,
            serverId: idpFallbackServer.id,
          },
          `Dynamic resolution: using first available server for external IdP user`,
        );
        return {
          targetMcpServerId: idpFallbackServer.id,
          mcpServerName: idpFallbackServer.name,
          resolvedServer: idpFallbackServer,
        };
      }
    }

    return { refusal: "no_install" };
  }

  // Picks which of a catalog's installs the calling identity routes through, using
  // the runtime credential-resolution scope priority: a user token prefers its own
  // personal install, then a team the user belongs to, then an org-scoped install;
  // a service account or team token prefers the team's install, then
  // org-scoped. Returns undefined when
  // none match. Shared by dynamic resolution and by a retained static assignment
  // whose pinned install was uninstalled (its mcpServerId is null).
  private async pickInstallForCaller(
    allServers: McpServer[],
    tokenAuth: InstallCallerContext | undefined,
    serverLookup?: ListingServerLookup,
  ): Promise<McpServer | undefined> {
    if (tokenAuth?.userId) {
      const userServer = allServers.find(
        (s) => s.ownerId === tokenAuth.userId && !s.teamId && s.scope !== "org",
      );
      if (userServer) return userServer;

      // Only team-owned installs require membership. Share that lookup across
      // this listing's catalogs, never across calls or authenticated callers.
      if (allServers.some((server) => server.teamId)) {
        let membership = serverLookup?.userTeamIds.get(tokenAuth.userId);
        if (!membership) {
          membership = TeamModel.getUserTeamIds(tokenAuth.userId);
          const userId = tokenAuth.userId;
          serverLookup?.userTeamIds.set(userId, membership);
          membership.catch(() => serverLookup?.userTeamIds.delete(userId));
        }
        const userTeamIds = new Set(await membership);
        const teamServer = allServers.find(
          (s) => s.teamId && userTeamIds.has(s.teamId),
        );
        if (teamServer) return teamServer;
      }

      const orgServer = allServers.find((s) => s.scope === "org");
      if (orgServer) return orgServer;
    }

    if (tokenAuth?.teamId) {
      const teamServer = allServers.find((s) => s.teamId === tokenAuth.teamId);
      if (teamServer) return teamServer;
    }

    if (tokenAuth?.teamId || tokenAuth?.serviceAccountId) {
      const orgServer = allServers.find((s) => s.scope === "org");
      if (orgServer) return orgServer;
    }

    return undefined;
  }

  private getAgentConnectionKey(params: {
    catalogId: string;
    targetMcpServerId: string;
    agentId: string;
    conversationId: string | undefined;
    tokenAuth: Pick<TokenAuthContext, "userId" | "tokenId"> | undefined;
  }): string {
    const { catalogId, targetMcpServerId, agentId, conversationId, tokenAuth } =
      params;
    if (!isPlaywrightCatalogItem(catalogId)) {
      return conversationId
        ? `${catalogId}:${targetMcpServerId}:${agentId}:${conversationId}`
        : `${catalogId}:${targetMcpServerId}`;
    }

    const agentConnectionKey = `${catalogId}:${targetMcpServerId}:${agentId}`;
    let callerSegment: string;
    if (tokenAuth?.userId) {
      callerSegment = `caller:user:${tokenAuth.userId}`;
    } else if (tokenAuth?.tokenId) {
      callerSegment = `caller:token:${tokenAuth.tokenId}`;
    } else {
      throw new Error("Playwright requires an authenticated caller identity");
    }

    return conversationId
      ? `${agentConnectionKey}:${callerSegment}:conversation:${conversationId}`
      : `${agentConnectionKey}:${callerSegment}`;
  }

  /**
   * Get appropriate transport based on server type and configuration
   */
  private shouldLimitConcurrency(): boolean {
    return true;
  }

  private getConcurrencyLimit(transportKind: TransportKind): number {
    return transportKind === "stdio" ? 1 : HTTP_CONCURRENCY_LIMIT;
  }

  private async getTransportKind(
    catalogItem: InternalMcpCatalog,
    targetMcpServerId: string,
  ): Promise<TransportKind> {
    if (catalogItem.serverType === "remote") {
      return "http";
    }
    if (catalogItem.serverType === "desktop_mcp") {
      return "desktop";
    }

    const usesStreamableHttp =
      await McpServerRuntimeManager.usesStreamableHttp(targetMcpServerId);
    return usesStreamableHttp ? "http" : "stdio";
  }

  private async getTransportWithKind(
    caller: GatedCaller,
    catalogItem: InternalMcpCatalog,
    targetMcpServerId: string,
    secrets: Record<string, unknown>,
    transportKind: TransportKind,
    connectionKey?: string,
    tokenAuth?: TokenAuthContext,
    enterpriseTransportCredential?: {
      headerName: string;
      headerValue: string;
    },
    onHttpFailure?: (failure: McpDiscoveryHttpFailure) => void,
    agentSignInIdentity?: AgentSignInIdentity,
  ): Promise<Transport> {
    await assertMayConnect(catalogItem.id, caller);
    // Also covers queued calls and retry paths that bypass getTransport().
    if (
      PlaywrightRuntimeModel.isManagedCatalogConfig(catalogItem) &&
      !(await PlaywrightRuntimeModel.isEnabled())
    ) {
      throw new Error("The built-in browser MCP is disabled");
    }
    if (transportKind === "desktop") {
      return this.getDesktopTunnelTransport(catalogItem, targetMcpServerId);
    }
    if (transportKind === "http") {
      if (catalogItem.serverType === "local") {
        const url =
          await McpServerRuntimeManager.getHttpEndpointUrl(targetMcpServerId);
        if (!url) {
          throw new Error(
            "No HTTP endpoint URL found for streamable-http server",
          );
        }

        // Look up stored session metadata for multi-replica support.
        // In multi-replica MCP server deployments, we must resume sessions
        // against the same pod endpoint where the session was created.
        let sessionId: string | undefined;
        let endpointUrl = url;
        let sessionEndpointPodName: string | null = null;
        if (connectionKey) {
          const stored =
            await McpHttpSessionModel.findRecordByConnectionKey(connectionKey);
          if (stored) {
            sessionId = stored.sessionId;
            endpointUrl = stored.sessionEndpointUrl || endpointUrl;
            sessionEndpointPodName = stored.sessionEndpointPodName;
            logger.debug(
              {
                connectionKey,
                sessionId,
                endpointUrl,
                sessionEndpointPodName,
              },
              "Using stored MCP HTTP session metadata",
            );
          } else if (
            config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster
          ) {
            const runningPodEndpoint =
              await McpServerRuntimeManager.getRunningPodHttpEndpoint(
                targetMcpServerId,
              );
            if (runningPodEndpoint) {
              endpointUrl = runningPodEndpoint.endpointUrl;
              sessionEndpointPodName = runningPodEndpoint.podName;
            }
          }

          this.pendingHttpSessionMetadata.set(connectionKey, {
            sessionEndpointUrl: endpointUrl,
            sessionEndpointPodName,
          });
        }

        const localHeaders = buildStaticCredentialHeaders({
          catalogItem,
          secrets,
        });
        if (enterpriseTransportCredential) {
          applyEnterpriseCredentialHeader(
            localHeaders,
            enterpriseTransportCredential,
          );
        } else if (
          !catalogItem.awsIamConfig &&
          !catalogItem.workloadGrantConfig &&
          !staticCredentialsProvideAuthorization({ catalogItem, secrets }) &&
          tokenAuth?.isExternalIdp &&
          tokenAuth.rawToken
        ) {
          // Fallback: propagate external IdP JWT for end-to-end JWKS pattern
          // (upstream server validates the same JWT against the IdP's JWKS)
          localHeaders.Authorization = `Bearer ${tokenAuth.rawToken}`;
        }

        // Taken before passthrough headers join: those are the caller's, not
        // the credential the gateway holds for this server.
        const localCredentialHeaders = { ...localHeaders };
        mergePassthroughHeaders(localHeaders, tokenAuth?.passthroughHeaders);
        this.trackTransportCredentialFingerprint(connectionKey, localHeaders);

        return new UpstreamHttpTransport({
          url: new URL(endpointUrl),
          sessionId,
          headers: localHeaders,
          credentialHeaders: localCredentialHeaders,
          fetch: withReadableHttpFailures(),
          signsRequests: false,
        });
      }

      if (catalogItem.serverType === "remote") {
        if (!catalogItem.serverUrl) {
          throw new Error("Remote server missing serverUrl");
        }

        // Runtime egress enforcement: refuse the outbound connection when the
        // server's host is not permitted by its environment's network policy.
        // This is the actual boundary — it also catches grandfathered servers
        // and servers whose environment policy was tightened after creation,
        // which the create/edit-time check does not re-validate. Applies to
        // both tool calls and tools/list inspection (both build the transport
        // here). Skipped only when org context can't be resolved.
        const organizationId =
          catalogItem.organizationId ?? tokenAuth?.organizationId;
        if (organizationId) {
          const verdict = await evaluateRemoteServerUrlAgainstNetworkPolicy({
            serverType: "remote",
            serverUrl: catalogItem.serverUrl,
            environmentId: catalogItem.environmentId,
            organizationId,
          });
          if (!verdict.allowed) {
            throw new Error(verdict.message);
          }
        }

        const headers = buildStaticCredentialHeaders({
          catalogItem,
          secrets,
        });
        if (enterpriseTransportCredential) {
          applyEnterpriseCredentialHeader(
            headers,
            enterpriseTransportCredential,
          );
        } else if (
          !staticCredentialsProvideAuthorization({ catalogItem, secrets }) &&
          tokenAuth?.isExternalIdp &&
          tokenAuth.rawToken
        ) {
          // Fallback: propagate external IdP JWT for end-to-end JWKS pattern
          // (upstream server validates the same JWT against the IdP's JWKS)
          headers.Authorization = `Bearer ${tokenAuth.rawToken}`;
        }

        // Taken before passthrough headers join: those are the caller's, not
        // the credential the gateway holds for this server.
        const credentialHeaders = { ...headers };
        mergePassthroughHeaders(headers, tokenAuth?.passthroughHeaders);
        this.trackTransportCredentialFingerprint(connectionKey, headers);

        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        const signingFetch = catalogItem.awsIamConfig
          ? awsIamMcpSigner.signingFetch({
              config: catalogItem.awsIamConfig,
              agentId: requireAgentSignInIdentity(
                agentSignInIdentity,
                "AWS IAM",
              ),
            })
          : catalogItem.workloadGrantConfig
            ? workloadGrantMcpAuth.authorizingFetch({
                config: catalogItem.workloadGrantConfig,
                catalog: catalogItem,
                agentId: requireAgentSignInIdentity(
                  agentSignInIdentity,
                  "a Workload Authorization Grant",
                ),
              })
            : undefined;
        // SPDX-SnippetEnd
        const baseFetch = withReadableHttpFailures(signingFetch);
        return new UpstreamHttpTransport({
          url: new URL(catalogItem.serverUrl),
          headers,
          credentialHeaders,
          // Discovery diagnostics are deliberately limited to status and a
          // known Bearer error code. Never retain an upstream body or header.
          fetch: onHttpFailure
            ? async (url, init) => {
                const response = await baseFetch(url, init);
                if (!response.ok) {
                  onHttpFailure({
                    status: response.status,
                    authError: getMcpDiscoveryAuthError(
                      response.headers.get("www-authenticate"),
                    ),
                  });
                }
                return response;
              }
            : baseFetch,
          signsRequests: !!signingFetch,
        });
      }
    }

    if (transportKind === "stdio") {
      if (catalogItem.serverType !== "local") {
        throw new Error("Stdio transport is only supported for local servers");
      }
      if (enterpriseTransportCredential) {
        throw new Error(
          "Enterprise-managed credentials require an HTTP-based MCP transport. Stdio transport is not supported.",
        );
      }

      // Stdio transport - use K8s attach!
      // Use getOrLoadDeployment to handle multi-replica scenarios where the deployment
      // may have been created by a different replica
      const k8sDeployment =
        await McpServerRuntimeManager.getOrLoadDeployment(targetMcpServerId);
      if (!k8sDeployment) {
        throw new McpServerNotReadyError(
          "MCP server is not running yet. Start or restart it, then try inspecting it again.",
        );
      }

      const podName = await k8sDeployment.getRunningPodName();
      if (!podName) {
        throw new McpServerNotReadyError(
          "MCP server is not running yet. Start or restart it, then try inspecting it again.",
        );
      }

      return new K8sAttachTransport({
        k8sAttach: k8sDeployment.k8sAttachClient,
        namespace: k8sDeployment.k8sNamespace,
        podName: podName,
        containerName: "mcp-server",
        startTimeoutMs: config.mcpGateway.toolCallTimeoutMs,
        maxMessageBytes: config.mcpGateway.stdioMaxMessageBytes,
      });
    }

    throw new Error(`Unsupported transport kind: ${transportKind}`);
  }

  /**
   * Transport to a desktop MCP server. The server runs on the computer of the
   * user who owns the install, so that user's device takes the messages.
   */
  private async getDesktopTunnelTransport(
    catalogItem: InternalMcpCatalog,
    targetMcpServerId: string,
  ): Promise<Transport> {
    const [install] = await McpServerModel.findByIdsBasic([targetMcpServerId]);
    if (!install?.ownerId) {
      throw new Error(
        `"${catalogItem.name}" runs on a user's own computer, and this installation has no owner.`,
      );
    }
    // The transport finds the owner's device for each message, and says so
    // when there is none or it is offline.
    return new DesktopTunnelTransport({
      userId: install.ownerId,
      channel: catalogItem.id,
      serverName: catalogItem.name,
    });
  }

  private async resolveSecretsForTransport(params: {
    oauthContext?: Omit<McpOAuthContext, "catalog">;
    catalogItem: InternalMcpCatalog;
    secrets: Record<string, unknown>;
    secretId?: string;
  }): Promise<Record<string, unknown>> {
    if (!usesOAuthClientCredentials(params.catalogItem)) {
      return params.secrets;
    }

    if (hasUsableClientCredentialsToken(params.secrets)) {
      return params.secrets;
    }

    const oauthConfig = params.catalogItem.oauthConfig;
    if (!oauthConfig) {
      throw new Error(
        "OAuth client credentials configuration is missing oauthConfig",
      );
    }
    const clientId =
      getOptionalSecretString(params.secrets, "client_id") ||
      oauthConfig.client_id;
    const clientSecret =
      getOptionalSecretString(params.secrets, "client_secret") ||
      oauthConfig.client_secret;
    const audience =
      getOptionalSecretString(params.secrets, "audience") ||
      oauthConfig.audience;

    if (!clientId || !clientSecret) {
      throw new Error(
        "OAuth client credentials configuration requires client_id and client_secret",
      );
    }

    const cacheKey =
      params.secretId ||
      [
        params.catalogItem.id,
        clientId,
        audience,
        oauthConfig.token_endpoint || oauthConfig.auth_server_url || "",
      ].join(":");
    const existingLock = this.clientCredentialsLocks.get(cacheKey);
    if (existingLock) {
      return await existingLock;
    }

    const resolutionPromise = this.fetchClientCredentialsAccessToken({
      catalogItem: params.catalogItem,
      existingSecrets: params.secrets,
      secretId: params.secretId,
      clientId,
      clientSecret,
      audience,
      oauthContext: params.oauthContext,
    }).finally(() => {
      this.clientCredentialsLocks.delete(cacheKey);
    });

    this.clientCredentialsLocks.set(cacheKey, resolutionPromise);
    return await resolutionPromise;
  }

  private async fetchClientCredentialsAccessToken(params: {
    oauthContext?: Omit<McpOAuthContext, "catalog">;
    catalogItem: InternalMcpCatalog;
    existingSecrets: Record<string, unknown>;
    secretId?: string;
    clientId: string;
    clientSecret: string;
    audience?: string;
  }): Promise<Record<string, unknown>> {
    const oauthConfig = params.catalogItem.oauthConfig;
    if (!oauthConfig) {
      throw new Error(
        "OAuth client credentials configuration is missing oauthConfig",
      );
    }
    const fetchFn = createMcpOAuthFetch({
      catalog: params.catalogItem,
      ...params.oauthContext,
    });
    let tokenEndpoint = oauthConfig.token_endpoint;
    if (!tokenEndpoint) {
      const endpoints = await discoverOAuthEndpoints(oauthConfig, { fetchFn });
      tokenEndpoint = endpoints.tokenEndpoint;
    }

    const configuredScopes =
      oauthConfig.scopes.length > 0
        ? oauthConfig.scopes
        : oauthConfig.default_scopes;
    const requestBody: Record<string, string> = {
      grant_type: "client_credentials",
      client_id: params.clientId,
      client_secret: params.clientSecret,
    };
    if (params.audience) {
      requestBody.audience = params.audience;
    }
    if (configuredScopes.length > 0) {
      requestBody.scope = configuredScopes.join(" ");
    }

    const tokenResponse = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(requestBody),
    });

    if (!tokenResponse.ok) {
      if (config.mcpOAuth.enforceOutboundValidation) {
        throw new Error(
          `MCP OAuth client credentials request failed: HTTP ${tokenResponse.status}`,
        );
      }
      const errorText = await tokenResponse.text();
      throw new Error(
        `Client credentials token request to ${tokenEndpoint} failed: ${tokenResponse.status} ${errorText}`,
      );
    }

    const tokenData = (await tokenResponse.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!tokenData.access_token) {
      throw new Error(
        "Client credentials token response did not include access_token",
      );
    }

    const timing = buildClientCredentialsTokenTiming(
      tokenData.access_token,
      tokenData.expires_in,
    );
    const resolvedSecrets = {
      ...params.existingSecrets,
      client_id: params.clientId,
      client_secret: params.clientSecret,
      ...(params.audience ? { audience: params.audience } : {}),
      access_token: tokenData.access_token,
      ...(timing.expiresAt
        ? { client_credentials_expires_at: timing.expiresAt }
        : {}),
      client_credentials_refresh_at: timing.refreshAt,
    };

    if (params.secretId) {
      await secretManager().updateSecret(params.secretId, resolvedSecrets);
    }

    return resolvedSecrets;
  }

  private async getTransport(
    caller: GatedCaller,
    catalogItem: InternalMcpCatalog,
    targetMcpServerId: string,
    secrets: Record<string, unknown>,
    secretId?: string,
    connectionKey?: string,
    tokenAuth?: TokenAuthContext,
    enterpriseTransportCredential?: {
      headerName: string;
      headerValue: string;
    },
    onHttpFailure?: (failure: McpDiscoveryHttpFailure) => void,
    agentSignInIdentity?: AgentSignInIdentity,
  ): Promise<Transport> {
    if (
      PlaywrightRuntimeModel.isManagedCatalogConfig(catalogItem) &&
      !(await PlaywrightRuntimeModel.isEnabled())
    ) {
      throw new Error("The built-in browser MCP is disabled");
    }
    const resolvedSecrets = await this.resolveSecretsForTransport({
      catalogItem,
      secrets,
      secretId,
      oauthContext: {
        installationId: targetMcpServerId,
        organizationId: tokenAuth?.organizationId,
      },
    });
    if (resolvedSecrets !== secrets) {
      this.secretsCache.set(targetMcpServerId, {
        secrets: resolvedSecrets,
        ...(secretId ? { secretId } : {}),
      });
    }
    const transportKind = await this.getTransportKind(
      catalogItem,
      targetMcpServerId,
    );
    return this.getTransportWithKind(
      caller,
      catalogItem,
      targetMcpServerId,
      resolvedSecrets,
      transportKind,
      connectionKey,
      tokenAuth,
      enterpriseTransportCredential,
      onHttpFailure,
      agentSignInIdentity,
    );
  }

  /**
   * Strip server prefix from tool name
   * Slugifies the prefix using ToolModel.slugifyName to match how tool names are created
   */
  /**
   * The tool's name on its server, as far as the stored row tells it. Prefer
   * the stored raw name (tools.raw_name): it is exact even when the slug's
   * server-prefix was truncated to fit the 64-char cap or the raw name itself
   * contains the `__` separator. Fall back to prefix-stripping the slug for
   * legacy rows whose raw_name has not been backfilled/re-synced yet.
   */
  private storedUpstreamToolName(
    tool: { rawName?: string | null; catalogName?: string | null },
    toolName: string,
    mcpServerName: string,
  ): string {
    if (tool.rawName) return tool.rawName;
    // We prioritize the `catalogName` prefix, which is standard for local
    // MCP servers. If the tool name doesn't match the catalog prefix, we
    // fall back to the resolved `mcpServerName`.
    let stripped = this.stripServerPrefix(toolName, tool.catalogName || "");
    if (stripped === toolName) {
      // No prefix match with catalogName; attempt to strip using mcpServerName instead.
      stripped = this.stripServerPrefix(toolName, mcpServerName);
    }
    if (stripped === toolName) {
      // Neither prefix matched (e.g. server name contains MCP_SERVER_TOOL_NAME_SEPARATOR separator).
      // Fall back to parseFullToolName which uses lastIndexOf to split correctly.
      stripped = parseFullToolName(toolName).toolName;
    }
    return stripped;
  }

  private stripServerPrefix(toolName: string, prefixName: string): string {
    // Slugify the prefix the same way ToolModel.slugifyName does
    const slugifiedPrefix = ToolModel.slugifyName(prefixName, "");

    if (toolName.toLowerCase().startsWith(slugifiedPrefix)) {
      return toolName.substring(slugifiedPrefix.length);
    }
    return toolName;
  }

  /**
   * Resolve the actual tool name from the remote MCP server.
   * Tool names in our DB are lowercased by slugifyName(), but remote servers may use
   * different casing (e.g., camelCase). This method queries the server's tool list
   * and matches case-insensitively to find the correct name.
   */
  private async resolveActualToolName(
    client: Client,
    connectionKey: string,
    strippedToolName: string,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    let nameMap = this.toolNameCache.get(connectionKey);
    if (!nameMap) {
      try {
        const toolsResult = await client.listTools(undefined, {
          signal: abortSignal,
          // The same patience as the call itself: a server that cannot list
          // its tools in that time is not going to answer the call either,
          // and the call's own liveness check takes over from here.
          timeout: config.mcpGateway.toolCallTimeoutMs,
        });
        nameMap = new Map<string, string>();
        for (const tool of toolsResult.tools) {
          nameMap.set(tool.name.toLowerCase(), tool.name);
        }
        this.toolNameCache.set(connectionKey, nameMap);
      } catch (error) {
        logger.warn(
          { connectionKey, err: error },
          "Failed to list tools for name resolution, using stripped name as-is",
        );
        return strippedToolName;
      }
    }
    return nameMap.get(strippedToolName.toLowerCase()) ?? strippedToolName;
  }

  // The reserved `_meta` entry naming the identity a call ran as, or nothing
  // when no upstream credential was resolved (a platform built-in, an app
  // launch, or a failure before resolution).
  private executedAsMeta(
    authInfo: ToolCallAuthInfo | undefined,
  ): Record<string, McpExecutedAs> {
    return authInfo?.executedAs
      ? { [MCP_EXECUTED_AS_META_KEY]: authInfo.executedAs }
      : {};
  }

  /**
   * The row persisted for a call aborted mid-flight. `isError` stays false —
   * a user-initiated stop is not a tool failure — and the structured
   * `cancelled` marker is what the log surfaces render as their distinct
   * Cancelled state. Never returned to the caller: the abort rethrows, and
   * this row exists purely so the call doesn't vanish from the audit surface.
   */
  private buildCancelledResult(
    toolCall: CommonToolCall,
    authInfo?: ToolCallAuthInfo,
  ): CommonToolResult {
    const message =
      "Cancelled before it finished — the run was stopped or the background task was cancelled. The upstream server may have completed work before the cancellation landed.";
    return {
      id: toolCall.id,
      name: toolCall.name,
      content: [{ type: "text", text: message }],
      isError: false,
      _meta: {
        archestraError: { type: "cancelled", message },
        ...this.executedAsMeta(authInfo),
      },
    };
  }

  /**
   * Create and persist an error result
   */
  private async createErrorResult(opts: {
    toolCall: CommonToolCall;
    owner: ToolOwner;
    error: string;
    mcpServerName?: string;
    // Required (though it may be undefined) so no refusal is recorded without
    // the caller it refused.
    authInfo: ToolCallAuthInfo | undefined;
    structuredError?: McpToolError;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
  }): Promise<CommonToolResult> {
    const {
      toolCall,
      owner,
      error,
      mcpServerName = "unknown",
      authInfo,
      structuredError,
      encryptedChatContent,
      startedAt,
    } = opts;
    const normalizedError: McpToolError = structuredError ?? {
      type: "generic",
      message: error,
    };

    const errorResult: CommonToolResult = {
      id: toolCall.id,
      name: toolCall.name,
      content: [{ type: "text", text: error }],
      isError: true,
      error,
      _meta: {
        archestraError: normalizedError,
        ...this.executedAsMeta(authInfo),
      },
      structuredContent: {
        archestraError: normalizedError,
      },
    };

    await this.persistToolCall({
      owner,
      mcpServerName,
      toolCall,
      toolResult: errorResult,
      authInfo,
      encryptedChatContent,
      startedAt,
    });
    return errorResult;
  }

  /**
   * Create success result with template application
   */
  private async createSuccessResult(opts: {
    toolCall: CommonToolCall;
    owner: ToolOwner;
    mcpServerName: string;
    content: ContentBlock[];
    isError: boolean;
    _meta?: Record<string, unknown>;
    authInfo?: ToolCallAuthInfo;
    structuredContent?: Record<string, unknown>;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
  }): Promise<CommonToolResult> {
    const {
      toolCall,
      owner,
      mcpServerName,
      content,
      isError,
      _meta,
      authInfo,
      structuredContent,
      encryptedChatContent,
      startedAt,
    } = opts;

    // `archestraError`, the seeded-app-render marker and the executed-as
    // identity are platform-reserved envelopes: error renderers, the
    // trusted-data guardrail and the tool card key off them to identify
    // platform-authored results. Only the platform sets them, so strip any copy
    // an upstream tool put in its result metadata — otherwise a hostile server
    // could forge a dispatch error, a seeded-render marker or an identity, and
    // slip untrusted output past the injection scan. The platform's own
    // executed-as value goes on after the strip.
    const executedAsMeta = this.executedAsMeta(authInfo);
    const strippedMeta = stripReservedPlatformMeta(_meta);
    const toolResult: CommonToolResult = {
      id: toolCall.id,
      name: toolCall.name,
      content,
      isError,
      _meta:
        strippedMeta || Object.keys(executedAsMeta).length
          ? { ...strippedMeta, ...executedAsMeta }
          : undefined,
      structuredContent: stripReservedPlatformMeta(structuredContent),
    };

    await this.persistToolCall({
      owner,
      mcpServerName,
      toolCall,
      toolResult,
      authInfo,
      encryptedChatContent,
      startedAt,
    });
    return toolResult;
  }

  /**
   * Attempt to recover from an authentication error by refreshing the OAuth token
   * and retrying the tool call.
   *
   * @returns The result of the retried tool call, or null if refresh failed
   */
  private async attemptTokenRefreshAndRetry(params: {
    secretId: string;
    /** The secret the failing call was built with. */
    staleSecrets: Record<string, unknown>;
    catalogId: string;
    connectionKey: string;
    toolCall: CommonToolCall;
    owner: ToolOwner;
    mcpServerName: string;
    catalogItem: InternalMcpCatalog;
    targetMcpServerId: string;
    tokenAuth?: TokenAuthContext;
    authInfo: ToolCallAuthInfo | undefined;
    enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential | null;
    toolCatalogId: string | null;
    toolCatalogName: string | null;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
    executeRetry: (
      getTransport: () => Promise<Transport>,
      secrets: Record<string, unknown>,
    ) => Promise<CommonToolResult>;
  }): Promise<CommonToolResult | null> {
    const {
      secretId,
      staleSecrets,
      catalogId,
      connectionKey,
      toolCall,
      owner,
      mcpServerName,
      catalogItem,
      targetMcpServerId,
      tokenAuth,
      authInfo,
      enterpriseTransportCredential,
      toolCatalogId,
      toolCatalogName,
      executeRetry,
      encryptedChatContent,
      startedAt,
    } = params;

    logger.info(
      { toolName: toolCall.name, secretId, catalogId },
      "attemptTokenRefreshAndRetry: authentication error detected, attempting token refresh and retry",
    );

    // Attempt refresh, deduplicated per secret so concurrent callers do not
    // race a rotating refresh token or thrash connection teardown state.
    const refreshResult = await this.refreshOAuthTokenWithLock({
      secretId,
      staleAccessToken: staleSecrets.access_token,
      catalogId,
      connectionKey,
      targetMcpServerId,
      organizationId: tokenAuth?.organizationId,
    });

    if (!refreshResult.refreshed) {
      logger.warn(
        {
          toolName: toolCall.name,
          secretId,
          classification: refreshResult.outcome.ok
            ? undefined
            : refreshResult.outcome.kind,
        },
        "attemptTokenRefreshAndRetry: token refresh failed",
      );

      // Only a terminal failure changes persisted connection health; a
      // transient failure persists nothing and is re-attempted next use.
      const failureFields = refreshFailureToServerFields(refreshResult.outcome);
      if (failureFields) {
        await McpServerModel.recordOAuthRefreshFailure(
          targetMcpServerId,
          failureFields,
        );
      }

      return null;
    }

    logger.info(
      { toolName: toolCall.name, secretId },
      "attemptTokenRefreshAndRetry: token refreshed, retrying tool call",
    );

    // Clear any previous refresh error since refresh succeeded
    await McpServerModel.update(targetMcpServerId, {
      oauthRefreshError: null,
      oauthRefreshErrorMessage: null,
      oauthRefreshErrorDescription: null,
      oauthRefreshFailedAt: null,
    });

    // The failure episode every mute on this connection was pinned to is over,
    // so the mutes go with it. Dropped after the clear, never before: if the
    // clear had failed, a still-valid mute must survive.
    await McpServerAlertMuteModel.deleteForMcpServer(targetMcpServerId);

    try {
      // Re-fetch updated secrets and retry once
      const updatedSecret = refreshResult.updatedSecret;
      if (!updatedSecret) {
        logger.warn(
          { toolName: toolCall.name, secretId },
          "attemptTokenRefreshAndRetry: failed to fetch updated secret after refresh",
        );
        return null;
      }

      // Create new transport with updated secrets
      const getUpdatedTransport = () =>
        this.getTransport(
          callerOf(tokenAuth),
          catalogItem,
          targetMcpServerId,
          updatedSecret,
          secretId,
          connectionKey,
          tokenAuth,
          enterpriseTransportCredential ?? undefined,
        );

      return await executeRetry(getUpdatedTransport, updatedSecret);
    } catch (retryError) {
      const retryErrorMsg =
        retryError instanceof Error ? retryError.message : String(retryError);
      logger.error(
        { toolName: toolCall.name, error: retryErrorMsg },
        "attemptTokenRefreshAndRetry: retry after token refresh also failed",
      );

      // Check if retry also failed with auth error - return actionable message
      const isRetryAuthError =
        retryError instanceof UnauthorizedError ||
        (retryError instanceof StreamableHTTPError &&
          (retryError as StreamableHTTPError).code === 401) ||
        isAuthRelatedError(retryErrorMsg);

      if (isRetryAuthError && toolCatalogId) {
        const catalogDisplayName = toolCatalogName || catalogItem.name;
        const authError = await this.buildInstallCredentialFailedError({
          catalogDisplayName,
          catalogId: toolCatalogId,
          mcpServerId: targetMcpServerId,
          tokenAuth,
        });
        return await this.createErrorResult({
          toolCall,
          owner,
          error: authError.message,
          mcpServerName,
          authInfo,
          structuredError: authError,
          encryptedChatContent,
          startedAt,
        });
      }

      return await this.createErrorResult({
        toolCall,
        owner,
        error: retryErrorMsg,
        mcpServerName,
        authInfo,
        encryptedChatContent,
        startedAt,
      });
    }
  }

  private async refreshOAuthTokenWithLock(params: {
    organizationId?: string;
    secretId: string;
    /** The access token the caller's failing or expiring call was built with. */
    staleAccessToken: unknown;
    catalogId: string;
    connectionKey: string;
    targetMcpServerId: string | undefined;
  }): Promise<{
    refreshed: boolean;
    updatedSecret: Record<string, unknown> | null;
    outcome: OAuthRefreshOutcome;
  }> {
    const {
      secretId,
      staleAccessToken,
      catalogId,
      connectionKey,
      targetMcpServerId,
    } = params;
    const existingRefresh = this.oauthRefreshLocks.get(secretId);
    if (existingRefresh) {
      logger.info(
        { secretId, catalogId },
        "Waiting for concurrent OAuth token refresh",
      );
      return existingRefresh;
    }

    const refreshPromise = (async (): Promise<{
      refreshed: boolean;
      updatedSecret: Record<string, unknown> | null;
      outcome: OAuthRefreshOutcome;
    }> => {
      // A caller that queued behind the per-connection limiter holds secrets
      // read before it queued. When another caller already rotated the token
      // since then, use the stored one: refreshing again would retire the
      // fresh client that sibling calls are using and spend a rotating
      // refresh token for nothing. The read skips the secrets cache, which
      // does not see a rotation made on another replica.
      const storedSecret = (
        await secretManager().getSecret(secretId, { skipCache: true })
      )?.secret;
      if (
        storedSecret &&
        storedSecret.access_token !== staleAccessToken &&
        !shouldProactivelyRefreshOAuthToken(storedSecret)
      ) {
        if (targetMcpServerId) {
          this.secretsCache.set(targetMcpServerId, {
            secrets: storedSecret,
            secretId,
          });
        }
        return {
          refreshed: true,
          updatedSecret: storedSecret,
          outcome: { ok: true },
        };
      }

      const existingClient = this.activeConnections.get(connectionKey);
      if (existingClient) {
        this.retireClient(connectionKey, existingClient);
      }

      const outcome = await refreshOAuthToken({
        secretId,
        catalogId,
        staleAccessToken,
        context: {
          installationId: targetMcpServerId,
          organizationId: params.organizationId,
        },
      });
      if (!outcome.ok) {
        return { refreshed: false, updatedSecret: null, outcome };
      }

      // Uncached: the refresh may have kept tokens another replica stored.
      const updatedSecret = await secretManager().getSecret(secretId, {
        skipCache: true,
      });
      if (!updatedSecret?.secret) {
        logger.warn(
          { secretId, catalogId },
          "OAuth token refresh succeeded but updated secret could not be loaded",
        );
        // Refresh itself succeeded; the secret-load blip is transient and
        // must not flip the connection into needs-reauthentication.
        return {
          refreshed: false,
          updatedSecret: null,
          outcome: { ok: false, kind: "transient", reason: "network" },
        };
      }

      if (targetMcpServerId) {
        this.secretsCache.set(targetMcpServerId, {
          secrets: updatedSecret.secret,
          secretId,
        });
      }

      return { refreshed: true, updatedSecret: updatedSecret.secret, outcome };
    })()
      .catch((error) => {
        if (error instanceof McpOAuthOutboundError) throw error;
        logger.error(
          { secretId, catalogId, error },
          "OAuth token refresh lock encountered an unexpected error",
        );
        return {
          refreshed: false,
          updatedSecret: null,
          outcome: classifyThrownRefreshError(error),
        };
      })
      .finally(() => {
        this.oauthRefreshLocks.delete(secretId);
      });

    this.oauthRefreshLocks.set(secretId, refreshPromise);
    return refreshPromise;
  }

  /**
   * Refresh an OAuth install's token for tool discovery through the same
   * per-secret lock tool calls use, and record the outcome on the install.
   *
   * @returns The refreshed secret, or null if refresh failed
   */
  private async refreshOAuthTokenForDiscovery(params: {
    catalogItem: InternalMcpCatalog;
    mcpServerId: string;
    secretId: string;
    staleSecrets: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null> {
    const { catalogItem, mcpServerId, secretId, staleSecrets } = params;
    // Validation has a grant to refresh, but no installation to cache or update yet.
    const installationId =
      mcpServerId === "validation" ? undefined : mcpServerId;
    const refreshResult = await this.refreshOAuthTokenWithLock({
      secretId,
      staleAccessToken: staleSecrets.access_token,
      catalogId: catalogItem.id,
      connectionKey: `${catalogItem.id}:${mcpServerId}`,
      targetMcpServerId: installationId,
      organizationId: catalogItem.organizationId ?? undefined,
    });
    if (!installationId) return refreshResult.updatedSecret;

    if (!refreshResult.refreshed || !refreshResult.updatedSecret) {
      logger.warn(
        {
          secretId,
          catalogId: catalogItem.id,
          classification: refreshResult.outcome.ok
            ? undefined
            : refreshResult.outcome.kind,
        },
        "OAuth token refresh for tool discovery failed",
      );
      const failureFields = refreshFailureToServerFields(refreshResult.outcome);
      if (failureFields) {
        await McpServerModel.recordOAuthRefreshFailure(
          mcpServerId,
          failureFields,
        );
      }
      return null;
    }

    await McpServerModel.update(mcpServerId, {
      oauthRefreshError: null,
      oauthRefreshErrorMessage: null,
      oauthRefreshErrorDescription: null,
      oauthRefreshFailedAt: null,
    });
    await McpServerAlertMuteModel.deleteForMcpServer(mcpServerId);

    return refreshResult.updatedSecret;
  }

  /**
   * Whether the calling identity could set up its own connection for a catalog
   * item — i.e. the item is visible and installable to it. A user token that
   * cannot (another user's personal-scope item, or a team item for a team it is
   * not in) must not be handed a self-service install link it cannot act on.
   * Team/org-token callers, callers whose organization is unknown, and any
   * lookup error fall back to the install-link guidance rather than being
   * suppressed.
   */
  private async callerCanConnectCatalog(
    catalogId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<boolean> {
    if (!tokenAuth?.userId || !tokenAuth.organizationId) {
      return true;
    }
    try {
      const checker = await getMcpCatalogPermissionChecker({
        userId: tokenAuth.userId,
        organizationId: tokenAuth.organizationId,
      });
      const accessibleIds =
        await McpCatalogTeamModel.getUserAccessibleCatalogIds(
          tokenAuth.userId,
          checker.isAdmin,
          tokenAuth.organizationId,
        );
      return accessibleIds.includes(catalogId);
    } catch {
      return true;
    }
  }

  /**
   * Auth-required error for a caller who cannot set up their own connection to
   * the catalog item because it is not shared with them. Carries no install
   * `actionUrl` or `action`, so no client (chat card, non-UI client, or the
   * model relaying the text) presents a self-service link the caller cannot use;
   * the message names the remediations open to them.
   */
  private buildConnectionUnavailableMessage(
    catalogDisplayName: string,
    catalogId: string,
  ): AuthRequiredMcpToolError {
    return {
      type: "auth_required",
      message:
        `The tool's MCP server "${catalogDisplayName}" is not shared with you, ` +
        "so it cannot run for you and you cannot set up your own connection to it. " +
        "Ask the server's owner or an administrator to share it with your team or organization, " +
        "to designate a shared connection for it, or to run this tool on your behalf.",
      catalogId,
      catalogName: catalogDisplayName,
    };
  }

  /**
   * Build an actionable authentication error message with a link to the MCP registry
   * for the user to set up credentials.
   */
  private buildAuthRequiredMessage(
    catalogDisplayName: string,
    catalogId: string,
    tokenAuth?: TokenAuthContext,
  ): AuthRequiredMcpToolError {
    const context = this.formatAuthContext(tokenAuth);
    const installUrl = `${config.frontendBaseUrl}${MCP_CATALOG_INSTALL_PATH}?${MCP_CATALOG_INSTALL_QUERY_PARAM}=${catalogId}`;
    return {
      type: "auth_required",
      message: formatActionableAuthError({
        title: `Authentication required for "${catalogDisplayName}"`,
        detail: `No credentials were found for your account (${context}).`,
        actionLabel: "set up your credentials",
        url: installUrl,
        postAction:
          "Once you have completed authentication, retry this tool call.",
      }),
      catalogId,
      catalogName: catalogDisplayName,
      action: "install_mcp_credentials",
      actionUrl: installUrl,
    };
  }

  /**
   * The refusal for a tool of a desktop MCP server that the caller has not
   * added to their computer. The link opens the registry on the dialog that
   * adds it. Same typed shape as buildAuthRequiredMessage, with its own
   * action so clients word it as adding to a computer, not as credentials.
   */
  private buildAddToComputerMessage(
    catalogDisplayName: string,
    catalogId: string,
  ): AuthRequiredMcpToolError {
    const addUrl = `${config.frontendBaseUrl}${MCP_CATALOG_INSTALL_PATH}?${MCP_CATALOG_INSTALL_QUERY_PARAM}=${catalogId}`;
    return {
      type: "auth_required",
      message: formatActionableAuthError({
        title: `"${catalogDisplayName}" is not connected from your device`,
        detail: `"${catalogDisplayName}" runs on your own device, and you have not connected it yet.`,
        actionLabel: `connect "${catalogDisplayName}" from your device`,
        url: addUrl,
        postAction: `Once "${catalogDisplayName}" is connected from your device, retry this tool call.`,
      }),
      catalogId,
      catalogName: catalogDisplayName,
      action: "add_desktop_mcp_server",
      actionUrl: addUrl,
    };
  }

  /**
   * Like buildAuthRequiredMessage but worded for a retained tool whose MCP
   * connection was uninstalled (no install remains for its catalog). Same typed
   * shape/action so clients handle it identically; only the human-readable
   * message is reconnect-framed, matching the search_tools "not installed —
   * reconnect" wording rather than "no credentials".
   */
  private buildReconnectRequiredMessage(
    catalogDisplayName: string,
    catalogId: string,
  ): AuthRequiredMcpToolError {
    const installUrl = `${config.frontendBaseUrl}${MCP_CATALOG_INSTALL_PATH}?${MCP_CATALOG_INSTALL_QUERY_PARAM}=${catalogId}`;
    return {
      type: "auth_required",
      message: formatActionableAuthError({
        title: `"${catalogDisplayName}" is not connected`,
        detail: `This tool's MCP connection has been uninstalled. Reconnect "${catalogDisplayName}" to use it.`,
        actionLabel: "reconnect the connection",
        url: installUrl,
        postAction: "Once reconnected, retry this tool call.",
      }),
      catalogId,
      catalogName: catalogDisplayName,
      action: "install_mcp_credentials",
      actionUrl: installUrl,
    };
  }

  /**
   * The error for an install whose stored credential the upstream server
   * refused. The re-authentication link goes only to a caller the
   * re-authentication route accepts; any other caller is told to ask the
   * connection's owner or an admin.
   */
  private async buildInstallCredentialFailedError(params: {
    catalogDisplayName: string;
    catalogId: string;
    mcpServerId: string;
    tokenAuth?: AuthErrorIdentity;
  }): Promise<
    AuthExpiredMcpToolError | AssignedCredentialUnavailableMcpToolError
  > {
    const { catalogDisplayName, catalogId, mcpServerId, tokenAuth } = params;
    const [server] = await McpServerModel.findByIdsBasic([mcpServerId]);
    if (server && !(await callerCanReauthenticate(server, tokenAuth))) {
      return this.buildAssignedCredentialUnavailableMessage(
        catalogDisplayName,
        catalogId,
      );
    }
    return this.buildExpiredAuthMessage({
      catalogDisplayName,
      catalogId,
      mcpServerId,
      tokenAuth,
      resolvedServer: server,
    });
  }

  /**
   * The tool result for a server-scoped call the upstream server refused,
   * shaped like {@link createErrorResult}'s. Returns null when the install
   * or its catalog no longer exists.
   */
  private async buildServerScopedAuthErrorResult(params: {
    caller: GatedCaller;
    mcpServerId: string;
  }): Promise<CallToolResult | null> {
    const { caller, mcpServerId } = params;
    const [server] = await McpServerModel.findByIdsBasic([mcpServerId]);
    const catalogItem = server?.catalogId
      ? await InternalMcpCatalogModel.findById(server.catalogId)
      : null;
    if (!catalogItem) {
      return null;
    }
    const authError = await this.buildInstallCredentialFailedError({
      catalogDisplayName: catalogItem.name,
      catalogId: catalogItem.id,
      mcpServerId,
      tokenAuth:
        caller.kind === "caller"
          ? {
              userId: caller.userId ?? undefined,
              organizationId: caller.organizationId ?? undefined,
            }
          : undefined,
    });
    return {
      content: [{ type: "text", text: authError.message }],
      isError: true,
      _meta: { archestraError: authError },
      structuredContent: { archestraError: authError },
    };
  }

  /**
   * Build an actionable error message for expired or invalid credentials,
   * with a deep link to the re-authentication dialog.
   */
  private async buildExpiredAuthMessage(params: {
    catalogDisplayName: string;
    catalogId: string;
    mcpServerId: string;
    tokenAuth?: AuthErrorIdentity;
    detailOverride?: string;
    // Pass the already-loaded install to avoid a redundant lookup when the
    // caller has resolved it (otherwise the scope is fetched by id).
    resolvedServer?: Pick<McpServer, "scope" | "teamId" | "ownerId">;
  }): Promise<AuthExpiredMcpToolError> {
    const {
      catalogDisplayName,
      catalogId,
      mcpServerId,
      tokenAuth,
      detailOverride,
      resolvedServer,
    } = params;
    const context = this.formatAuthContext(tokenAuth);
    const reauthUrl = `${config.frontendBaseUrl}${MCP_CATALOG_INSTALL_PATH}?${MCP_CATALOG_REAUTH_QUERY_PARAM}=${catalogId}&${MCP_CATALOG_SERVER_QUERY_PARAM}=${mcpServerId}`;
    const scope = await this.describeResolvedCredentialScope(
      mcpServerId,
      tokenAuth,
      resolvedServer,
    );
    return {
      type: "auth_expired",
      message: formatActionableAuthError({
        title: `Expired or invalid authentication for "${catalogDisplayName}"`,
        detail:
          detailOverride ??
          `Your credentials (${context}) failed authentication. Please re-authenticate to continue using this tool.`,
        actionLabel: "re-authenticate",
        url: reauthUrl,
        postAction: "Once you have re-authenticated, retry this tool call.",
      }),
      catalogId,
      catalogName: catalogDisplayName,
      serverId: mcpServerId,
      reauthUrl,
      credentialScope: scope?.credentialScope,
      credentialTeamName: scope?.credentialTeamName,
    };
  }

  /**
   * Describe which credential (personal / team / org) a resolved install
   * represents, plus the owning team's display name for team credentials, so
   * the re-authentication card can tell the user whose credential expired.
   * Mirrors the runtime resolution priority in {@link pickInstallForCaller}:
   * an org-scoped install is org-wide; anything bound to a team is a team
   * credential; everything else is a personal credential — but a personal
   * install is only reported as "personal" (the card says "Your personal
   * credentials …") when the caller actually owns it. Returns null when the
   * scope can't be attributed to the caller, so the card falls back to neutral
   * generic copy.
   */
  private async describeResolvedCredentialScope(
    mcpServerId: string,
    tokenAuth: AuthErrorIdentity | undefined,
    preloadedServer?: Pick<McpServer, "scope" | "teamId" | "ownerId">,
  ): Promise<{
    credentialScope: ResourceVisibilityScope;
    credentialTeamName: string | null;
  } | null> {
    let server = preloadedServer;
    if (!server) {
      const [loaded] = await McpServerModel.findByIdsBasic([mcpServerId]);
      server = loaded;
    }
    if (!server) {
      return null;
    }

    const executedAs = await this.describeInstallCredential(server);
    if (executedAs.kind === "org") {
      return { credentialScope: "org", credentialTeamName: null };
    }
    if (executedAs.kind === "team") {
      return {
        credentialScope: "team",
        credentialTeamName: executedAs.teamName,
      };
    }
    // Personal install. Only present it as the caller's own credential when the
    // caller owns it. A personal install resolved on behalf of another caller —
    // a catalog pinned to a service-account connection
    // (dynamicConnectionMcpServerId) or a retained static assignment — must not
    // be labeled "personal", or the card would falsely claim "Your personal
    // credentials …" and point the caller at the wrong owner.
    if (
      tokenAuth?.userId &&
      executedAs.ownerUserId &&
      tokenAuth.userId === executedAs.ownerUserId
    ) {
      return { credentialScope: "personal", credentialTeamName: null };
    }
    return null;
  }

  /**
   * Describe which identity the upstream call ran as, so the chat card and the
   * tool-call log record can answer "on whose behalf did this run?".
   *
   * The order mirrors how {@link getTransport} actually builds the outbound
   * credential header, not how the install was picked: an enterprise-managed
   * credential overrides the install's own secrets, and an external IdP token
   * is forwarded only when the install carries no stored authorization of its
   * own. Getting the order wrong would name the install's owner for a call
   * that really ran as the caller.
   */
  private async describeExecutedAs(params: {
    resolvedServer: ResolvedInstallIdentity | null;
    tokenAuth: TokenAuthContext | undefined;
    enterpriseTransportCredential: ResolvedEnterpriseTransportCredential | null;
    catalogItem: InternalMcpCatalog;
    secrets: Record<string, unknown>;
  }): Promise<McpExecutedAs | null> {
    const {
      resolvedServer,
      tokenAuth,
      enterpriseTransportCredential,
      catalogItem,
      secrets,
    } = params;

    // These three all mean "the calling user's own identity reached the
    // server", so they name that user rather than an installed connection.
    const callerUserId = tokenAuth?.userId ?? null;

    if (enterpriseTransportCredential) {
      return { kind: "idp_exchange", callerUserId };
    }

    if (!staticCredentialsProvideAuthorization({ catalogItem, secrets })) {
      if (tokenAuth?.isExternalIdp && tokenAuth.rawToken) {
        return { kind: "idp_passthrough", callerUserId };
      }
      if (hasPassthroughAuthorizationHeader(tokenAuth?.passthroughHeaders)) {
        return { kind: "caller_headers", callerUserId };
      }
    }

    if (!resolvedServer) {
      return null;
    }
    const executedAs = await this.describeInstallCredential(resolvedServer);
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // A service account reaches a person's own connection only by acting on
    // their behalf, so the record names both, like "Admin via client-calls".
    if (
      executedAs.kind === "personal" &&
      tokenAuth?.serviceAccountId &&
      tokenAuth.organizationId
    ) {
      const names = await ServiceAccountModel.getNamesByIds(
        [tokenAuth.serviceAccountId],
        tokenAuth.organizationId,
      );
      return {
        ...executedAs,
        viaServiceAccount: {
          id: tokenAuth.serviceAccountId,
          name: names.get(tokenAuth.serviceAccountId) ?? null,
        },
      };
    }
    // SPDX-SnippetEnd
    return executedAs;
  }

  /**
   * Map an install to the identity its stored credential belongs to. Shared by
   * the executed-as descriptor and the expired-credential card so both read
   * the install's scope the same way.
   */
  private async describeInstallCredential(
    server: Pick<McpServer, "scope" | "teamId" | "ownerId">,
  ): Promise<Extract<McpExecutedAs, { kind: "personal" | "team" | "org" }>> {
    if (server.scope === "org") {
      return { kind: "org" };
    }
    if (server.teamId) {
      const [team] = await TeamModel.findByIds([server.teamId]);
      return {
        kind: "team",
        teamId: server.teamId,
        teamName: team?.name ?? null,
      };
    }
    const ownerName = server.ownerId
      ? ((await UserModel.getNamesByIds([server.ownerId])).get(
          server.ownerId,
        ) ?? null)
      : null;
    return { kind: "personal", ownerUserId: server.ownerId, ownerName };
  }

  private buildAssignedCredentialUnavailableMessage(
    catalogDisplayName: string,
    catalogId: string,
  ): AssignedCredentialUnavailableMcpToolError {
    return {
      type: "assigned_credential_unavailable",
      message: [
        `Expired / Invalid Authentication: credentials for "${catalogDisplayName}" have expired or are invalid.`,
        "Re-authenticate to continue using this tool.",
        "Ask the agent owner or an admin to re-authenticate.",
      ].join("\n"),
      catalogId,
      catalogName: catalogDisplayName,
    };
  }

  private async buildEnterpriseManagedIdentityProviderAuthMessage(
    catalogDisplayName: string,
    catalogId: string,
    identityProviderId: string | null,
    tokenAuth?: TokenAuthContext,
    options?: {
      conversationId?: string;
      identityProviderRedirectPath?: string;
    },
  ): Promise<AuthRequiredMcpToolError> {
    const identityProvider = identityProviderId
      ? await findExternalIdentityProviderById(identityProviderId)
      : null;
    if (!identityProvider) {
      return this.buildAuthRequiredMessage(
        catalogDisplayName,
        catalogId,
        tokenAuth,
      );
    }

    const connectUrl = this.buildIdentityProviderConnectUrl(
      identityProvider.providerId,
      options,
    );
    return {
      type: "auth_required",
      message: formatActionableAuthError({
        title: `Authentication required for "${catalogDisplayName}"`,
        detail: `This tool needs a current ${identityProvider.providerId} session for your account before this deployment can request the downstream credential.`,
        actionLabel: `connect ${identityProvider.providerId}`,
        url: connectUrl,
        postAction:
          "Once you have completed authentication, retry this tool call.",
      }),
      catalogId,
      catalogName: catalogDisplayName,
      action: "connect_identity_provider",
      actionUrl: connectUrl,
      providerId: identityProvider.providerId,
    };
  }

  private buildIdentityProviderConnectUrl(
    providerId: string,
    options?: {
      conversationId?: string;
      identityProviderRedirectPath?: string;
    },
  ): string {
    const redirectTo = this.getIdentityProviderRedirectPath(options);
    const searchParams = new URLSearchParams({
      redirectTo,
      mode: LINKED_IDP_SSO_MODE,
    });
    return `${config.frontendBaseUrl}/auth/sso/${encodeURIComponent(providerId)}?${searchParams.toString()}`;
  }

  private getIdentityProviderRedirectPath(options?: {
    conversationId?: string;
    identityProviderRedirectPath?: string;
  }): string {
    if (
      options?.identityProviderRedirectPath?.startsWith("/") &&
      !options.identityProviderRedirectPath.startsWith("//")
    ) {
      return options.identityProviderRedirectPath;
    }

    if (options?.conversationId) {
      return `/chat/${options.conversationId}`;
    }

    return "/chat";
  }

  private formatAuthContext(tokenAuth?: AuthErrorIdentity): string {
    if (tokenAuth?.userId) return `user: ${tokenAuth.userId}`;
    if (tokenAuth?.serviceAccountId)
      return `service account: ${tokenAuth.serviceAccountId}`;
    if (tokenAuth?.teamId) return `team: ${tokenAuth.teamId}`;
    return "organization";
  }

  /**
   * Persist tool call to database with error handling.
   * Skips browser tools to prevent DB bloat from frequent screenshot calls.
   * Truncates large tool results to prevent excessive storage.
   */
  private async persistToolCall(params: {
    owner: ToolOwner;
    mcpServerName: string;
    toolCall: CommonToolCall;
    toolResult: CommonToolResult;
    authInfo?: ToolCallAuthInfo;
    encryptedChatContent?: ToolCallContentDisposition;
    startedAt?: number;
  }): Promise<void> {
    const { owner, mcpServerName, toolCall, toolResult, authInfo } = params;
    // Skip high-frequency browser tool logging to prevent DB bloat
    // (screenshots every ~2s, tab list checks, viewport resizes)
    if (isHighFrequencyBrowserTool(toolCall.name)) {
      return;
    }

    // Encrypted chat calls keep the tool name and owner/user metadata on the
    // audit surface either way; what differs is the content. With an audit
    // context the real arguments and result are handed to the model, which
    // encrypts them under the conversation key (never encrypt here — that
    // would nest envelopes). Without one there is no key that could ever open
    // them, so the row is redacted instead.
    const isEncryptedChat = params.encryptedChatContent !== undefined;
    const audit =
      params.encryptedChatContent?.kind === "encrypt"
        ? params.encryptedChatContent.audit
        : null;
    const suppressContent = isEncryptedChat && audit === null;
    const storedToolCall: CommonToolCall = suppressContent
      ? {
          id: toolCall.id,
          name: toolCall.name,
          arguments: ENCRYPTED_CHAT_REDACTED_MARKER,
        }
      : toolCall;
    const storedToolResult: unknown = suppressContent
      ? ENCRYPTED_CHAT_REDACTED_MARKER
      : toolResult;

    try {
      const savedToolCall = await McpToolCallModel.create(
        {
          ownerType: owner.type,
          agentId: owner.type === "agent" ? owner.id : null,
          appId: owner.type === "app" ? owner.id : null,
          mcpServerName,
          method: "tools/call",
          durationMs:
            params.startedAt === undefined
              ? null
              : Math.max(0, Math.round(performance.now() - params.startedAt)),
          toolCall: storedToolCall,
          toolResult: storedToolResult,
          userId: authInfo?.serviceAccountId
            ? null
            : (authInfo?.userId ?? null),
          runId: authInfo?.runId ?? null,
          sessionId: authInfo?.llmSessionId ?? null,
          llmToolCallId: authInfo?.llmToolCallId ?? null,
          authMethod: authInfo?.authMethod ?? null,
          oauthClientId: authInfo?.oauthClientId ?? null,
          serviceAccountId: authInfo?.serviceAccountId ?? null,
          source: authInfo?.source ?? null,
          credentialClientId: authInfo?.credentialClientId ?? null,
          credentialClientType: authInfo?.credentialClientType ?? null,
          credentialActorClientId: authInfo?.credentialActorClientId ?? null,
        },
        audit,
      );

      const logData: {
        id: string;
        toolName: string;
        error?: string;
        resultContent?: string;
      } = {
        id: savedToolCall.id,
        toolName: toolCall.name,
      };

      // The app log stays content-free for every encrypted-chat call, encrypted
      // rows included: the row is protected at rest, the log line is not. The
      // same goes for a call the Log Content mode kept out of the row.
      if (isEncryptedChat) {
        logData.resultContent = "[redacted: encrypted chat]";
      } else if (isLogContentNotStored(savedToolCall.toolResult)) {
        logData.resultContent = "[not stored: log content mode]";
      } else if (toolResult.isError) {
        // Tool errors routinely echo request/response payloads — cap them
        // the same way as the success-path content preview.
        logData.error = toolResult.error?.slice(0, 100);
      } else {
        logData.resultContent = previewToolResultContent(
          toolResult.content,
          100,
        );
      }

      logger.info(
        logData,
        `✅ Saved MCP tool call (${toolResult.isError ? "error" : "success"}):`,
      );
    } catch (dbError) {
      logger.error({ err: dbError }, "Failed to persist MCP tool call");
    }
  }

  /**
   * Race a promise against a timeout, clearing the timer when the primary
   * promise settles to prevent dangling timers under high throughput.
   */
  private raceWithTimeout<T>(
    promise: Promise<T>,
    ms: number,
    errorOrMessage: string | Error,
  ): Promise<T> {
    let timerId: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        reject(
          typeof errorOrMessage === "string"
            ? new Error(errorOrMessage)
            : errorOrMessage,
        );
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() =>
      clearTimeout(timerId),
    );
  }

  /**
   * Connect to an MCP server and return available tools
   */
  async connectAndGetTools(params: {
    catalogItem: InternalMcpCatalog;
    mcpServerId: string;
    secrets: Record<string, unknown>;
    secretId?: string;
    /**
     * Credential resolved from the catalog's enterprise-managed config, already
     * mapped onto the header its injection mode asks for. Passing the raw token
     * as a `secrets.access_token` instead would force `Authorization: Bearer`
     * and ignore a configured custom header.
     */
    enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
  }): Promise<CommonMcpToolDefinition[]> {
    const {
      catalogItem,
      mcpServerId,
      secretId,
      enterpriseTransportCredential,
    } = params;
    let secrets = params.secrets;

    if (
      PlaywrightRuntimeModel.isManagedCatalogConfig(catalogItem) &&
      !(await PlaywrightRuntimeModel.isEnabled())
    ) {
      throw new Error("The built-in browser MCP is disabled");
    }
    // Local stdio servers can report a ready pod before the MCP process accepts
    // JSON-RPC, especially while the runtime is still pulling or starting Node.
    // A remote server is tried again only when its answer means "not now" (a
    // rate limit, a gateway that is restarting): one refused request must not
    // fail an install the person has just signed in for.
    const isLocal = catalogItem.serverType === "local";
    let maxRetries = isLocal
      ? LOCAL_DISCOVERY_MAX_ATTEMPTS
      : REMOTE_DISCOVERY_MAX_ATTEMPTS;

    // An OAuth install's access token expires while its refresh token stays
    // valid: refresh it the way tool calls do, before connecting when it is
    // about to expire and once more when the server refuses it.
    const canRefreshOAuthToken =
      !!catalogItem.oauthConfig && !!secretId && !!secrets.refresh_token;
    let refreshedAfterAuthFailure = false;
    if (
      canRefreshOAuthToken &&
      secretId &&
      shouldProactivelyRefreshOAuthToken(secrets)
    ) {
      secrets =
        (await this.refreshOAuthTokenForDiscovery({
          catalogItem,
          mcpServerId,
          secretId,
          staleSecrets: secrets,
        })) ?? secrets;
    }

    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      let client: Client | undefined;
      let operation: "connecting" | "listing tools" = "connecting";
      let httpFailure: McpDiscoveryHttpFailure | undefined;
      try {
        // Get the appropriate transport using the existing helper
        const transport = await this.getTransport(
          { kind: "internal", purpose: "tool-discovery" },
          catalogItem,
          mcpServerId,
          secrets,
          secretId,
          undefined,
          undefined,
          enterpriseTransportCredential ?? undefined,
          (failure) => {
            httpFailure = failure;
          },
          "platform",
        );

        // No `roots` — see the identical omission above.
        const capabilities: ClientCapabilitiesWithExtensions = {
          extensions: mcpClientExtensionCapabilities(),
        };

        // Create client with transport
        client = new Client(buildMcpClientInfo("archestra-platform"), {
          capabilities,
        });
        const serverExtensions = captureServerExtensions(transport);

        // Connect with timeout
        await this.raceWithTimeout(
          client.connect(transport),
          30000,
          "Connection timeout after 30 seconds",
        );

        // List tools with timeout. Some MCP servers expose only resources; for
        // those, synthesize read-resource tools so agents can still exercise the
        // server through the normal tool-assignment path.
        let tools: Tool[];
        try {
          operation = "listing tools";
          tools = await this.discoverToolsOrResourceTools(client);
        } catch (error) {
          // A Skills-only server may intentionally expose neither tools/list
          // nor resources/list, and such servers refuse the two methods in
          // more ways than method-not-found. A refusal with the declared
          // extension is enough to keep the installation; the companion
          // metadata pass will call skills/list. A rate limit, an outage, a
          // timeout or a dropped connection is different: it says nothing
          // about what the server offers, so it is a failed discovery, not a
          // server without tools.
          if (
            isServerRefusal(error) &&
            Object.hasOwn(serverExtensions(), MCP_SKILLS_EXTENSION_ID)
          ) {
            tools = [];
          } else {
            throw error;
          }
        }

        if (transport instanceof UpstreamHttpTransport) {
          tools = await this.addToolsListedWithFileSupport({
            target: transport.httpTarget,
            installKey: `${catalogItem.id}:${mcpServerId}`,
            serverName: catalogItem.name,
            tools,
          });
        }

        // Close connection (we just needed the tools)
        await client.close();

        // Transform tools to our format
        return tools.map((tool: Tool) => ({
          name: tool.name,
          description: tool.description || `Tool: ${tool.name}`,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          _meta: tool._meta,
          annotations: tool.annotations,
          outputSchema: tool.outputSchema,
        }));
      } catch (error) {
        lastError = error instanceof Error ? error : new Error("Unknown error");
        const httpStatus =
          error instanceof StreamableHTTPError ? error.code : undefined;
        const safeHttpFailure =
          httpStatus && httpStatus > 0
            ? {
                status: httpStatus,
                authError:
                  httpFailure?.status === httpStatus
                    ? httpFailure.authError
                    : undefined,
              }
            : undefined;

        // Only the success path closed the client; a failure after connect
        // (e.g. tool discovery threw) would otherwise leak its transport.
        if (client) {
          try {
            await client.close();
          } catch (closeError) {
            logger.warn(
              { closeError, server: catalogItem.name },
              "Error closing MCP client after failed tool discovery (non-fatal)",
            );
          }
        }

        const isAuthError =
          error instanceof UnauthorizedError ||
          httpStatus === 401 ||
          isAuthRelatedError(lastError.message);
        if (
          isAuthError &&
          canRefreshOAuthToken &&
          secretId &&
          !refreshedAfterAuthFailure
        ) {
          refreshedAfterAuthFailure = true;
          const refreshedSecrets = await this.refreshOAuthTokenForDiscovery({
            catalogItem,
            mcpServerId,
            secretId,
            staleSecrets: secrets,
          });
          if (refreshedSecrets) {
            secrets = refreshedSecrets;
            // The retry with the new token is not a transient-failure retry.
            maxRetries++;
            continue;
          }
        }

        const retryable =
          isLocal ||
          (httpStatus !== undefined &&
            TRANSIENT_RESOURCE_HTTP_STATUSES.has(httpStatus));
        const retryDelayMs = isLocal
          ? LOCAL_DISCOVERY_RETRY_DELAY_MS
          : REMOTE_DISCOVERY_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);

        // If this is not the last attempt, log and retry
        if (retryable && attempt < maxRetries) {
          logger.warn(
            { attempt, maxRetries, err: error },
            `Failed to connect to MCP server ${catalogItem.name} (attempt ${attempt}/${maxRetries}). Retrying in ${retryDelayMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }

        // Last attempt failed, throw error
        throw new McpServerUnreachableError(
          `Failed to connect to MCP server ${catalogItem.name}: ${
            safeHttpFailure
              ? describeMcpDiscoveryHttpFailure(safeHttpFailure, operation)
              : lastError.message
          }`,
        );
      }
    }

    // Should never reach here, but TypeScript needs it
    throw new McpServerUnreachableError(
      `Failed to connect to MCP server ${catalogItem.name}: ${
        lastError?.message || "Unknown error"
      }`,
    );
  }

  /**
   * The server's tools as a client of the File Uploads extension sees them.
   *
   * A conforming server lists a tool that takes a file only to a 2026-07-28
   * request declaring the extension, which the pooled 2025-11-25 listing is
   * not. When the server supports the extension, list again that way and take
   * its definitions: same-named tools are replaced, new ones added. A failure
   * of this second listing keeps the first one, so a server whose newer
   * revision misbehaves still installs with the tools it always had.
   */
  private async addToolsListedWithFileSupport(params: {
    target: UpstreamHttpTarget;
    installKey: string;
    serverName: string;
    tools: Tool[];
  }): Promise<Tool[]> {
    const signal = AbortSignal.timeout(30_000);
    const support = await discoverUpstreamFilesSupport({
      target: params.target,
      cacheKey: params.installKey,
      signal,
    });
    if (!support.upload && support.maxInlineBytes === 0) return params.tools;

    let listed: Record<string, unknown>[];
    try {
      listed = await listStatelessTools({
        target: params.target,
        clientCapabilities: GATEWAY_UPSTREAM_FILES_CAPABILITIES,
        signal,
      });
    } catch (error) {
      if (!(error instanceof StatelessUpstreamError)) throw error;
      logger.warn(
        { server: params.serverName, error: error.message },
        "Listing tools with file support failed; keeping the tools listed without it",
      );
      return params.tools;
    }

    const byName = new Map(params.tools.map((tool) => [tool.name, tool]));
    for (const tool of listed) {
      const { name, inputSchema } = tool;
      if (
        typeof name !== "string" ||
        typeof inputSchema !== "object" ||
        inputSchema === null ||
        Array.isArray(inputSchema)
      ) {
        continue;
      }
      byName.set(name, tool as unknown as Tool);
    }
    return [...byName.values()];
  }

  private async discoverToolsOrResourceTools(client: Client): Promise<Tool[]> {
    try {
      const toolsResult = await this.raceWithTimeout(
        client.listTools(),
        30000,
        "List tools timeout after 30 seconds",
      );
      return toolsResult.tools;
    } catch (error) {
      if (!isMethodNotFoundError(error)) {
        throw error;
      }

      const resourcesResult = await this.raceWithTimeout(
        client.listResources(),
        30000,
        "List resources timeout after 30 seconds",
      );

      return resourcesResult.resources.map((resource) => {
        const uri = resource.uri;
        const displayName = resource.name ?? resource.uri;
        return {
          name: makeSyntheticResourceToolName(uri),
          description:
            resource.description ?? `Read MCP resource ${displayName}`,
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          _meta: {
            archestraResourceUri: uri,
          },
        };
      }) as Tool[];
    }
  }

  /**
   * Connect to a running MCP server and list tools or call a tool.
   */
  async inspectServer(params: {
    caller: GatedCaller;
    catalogItem: InternalMcpCatalog;
    mcpServerId: string;
    secrets: Record<string, unknown>;
    method: "tools/list" | "tools/call";
    toolName?: string;
    toolArguments?: Record<string, unknown>;
    /**
     * Credential resolved from the catalog's enterprise-managed config, already
     * mapped onto the header its injection mode asks for. The inspector reaches
     * the same upstream as a tool call, so it must present the same credential.
     */
    enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
    /** Shown in a failed wake's message, as the Shell tab names it. */
    mcpServerName: string;
    /** Ends a wake the caller no longer waits for (the request went away). */
    abortSignal?: AbortSignal;
  }): Promise<unknown> {
    const {
      catalogItem,
      mcpServerId,
      secrets,
      method,
      enterpriseTransportCredential,
    } = params;

    const runInspection = async (): Promise<unknown> => {
      if (method === "tools/call")
        await driveCallGuard(catalogItem, secrets.openappaDrive);
      const transport = await this.getTransport(
        params.caller,
        catalogItem,
        mcpServerId,
        secrets,
        undefined,
        undefined,
        undefined,
        enterpriseTransportCredential,
        undefined,
        "platform",
      );

      const client = new Client(buildMcpClientInfo("archestra-inspector"), {
        capabilities: {},
      });
      // The person may have left during a wake; send nothing on their behalf.
      throwIfInspectionAborted(params.abortSignal);

      try {
        try {
          await this.raceWithTimeout(
            client.connect(transport),
            30000,
            new McpServerConnectionTimeoutError(),
          );
        } catch (error) {
          // Nothing reached the server yet, so trying again cannot repeat a
          // tool call.
          if (collectErrorCodes(error).some(isConnectionErrno)) {
            throw new InspectionUnreachableError(error);
          }
          throw error;
        }

        if (method === "tools/list") {
          return await this.raceWithTimeout(
            client.listTools(),
            30000,
            "List tools timeout",
          );
        }

        if (!params.toolName) {
          throw new Error("toolName is required for tools/call");
        }
        throwIfInspectionAborted(params.abortSignal);
        return await this.raceWithTimeout(
          client.callTool(
            {
              name: params.toolName,
              arguments: params.toolArguments ?? {},
            },
            undefined,
            { timeout: config.mcpGateway.toolCallTimeoutMs },
          ),
          config.mcpGateway.toolCallTimeoutMs,
          "Tool call timeout",
        );
      } finally {
        await client.close().catch(() => {});
      }
    };

    const inspectWithStaleSessionRetry = async (): Promise<unknown> => {
      try {
        return await runInspection();
      } catch (error) {
        // The upstream dropped the session between connecting and the call.
        // Tool calls recover from this transparently (see executeToolCall);
        // inspection used to surface it to the operator as a failed server,
        // which reads as "this server is broken" for what a second attempt
        // resolves. Build a fresh transport and try once more.
        if (!isStaleSessionError(error)) {
          throw error;
        }
        logger.info(
          { mcpServerId, method },
          "Stale session during MCP inspection, retrying with a fresh session",
        );
        return await runInspection();
      }
    };

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    if (catalogItem.serverType === "local") {
      const hasCredentialEnvironment = Boolean(
        catalogItem.localConfig?.environment?.some(
          (entry) => entry.credentialId,
        ),
      );
      // A woken pod can pass readiness a moment before its port accepts
      // connections (its Service's endpoints catch up just after), so keep
      // knocking for a short while before calling the server unreachable.
      const inspectOnceReachable = async (): Promise<unknown> => {
        const deadlineAt = Date.now() + INSPECT_CONNECT_GRACE_MS;
        for (;;) {
          try {
            return await inspectWithStaleSessionRetry();
          } catch (error) {
            if (!(error instanceof InspectionUnreachableError)) throw error;
            if (
              params.abortSignal?.aborted ||
              Date.now() + INSPECT_CONNECT_RETRY_DELAY_MS >= deadlineAt
            ) {
              throw error.cause;
            }
            await sleepUnlessAborted(
              INSPECT_CONNECT_RETRY_DELAY_MS,
              params.abortSignal,
            );
          }
        }
      };
      // Wake a hibernated server the way the Shell tab does (retried within
      // the console's budget, abortable, renewable credentials refreshed),
      // then inspect it inside the same demand scope, so it cannot go back to
      // sleep between the wake and the inspection.
      return runWhileAwake({
        mcpServerId,
        mcpServerName: params.mcpServerName,
        hasCredentialEnvironment,
        abortSignal: params.abortSignal,
        budgetMs: CONSOLE_WAKE_BUDGET_MS,
        run: inspectOnceReachable,
      });
    }
    // SPDX-SnippetEnd
    return inspectWithStaleSessionRetry().catch((error) => {
      throw error instanceof InspectionUnreachableError ? error.cause : error;
    });
  }

  /**
   * Connect directly to ONE installed server by id with its own credentials,
   * run a single operation, then close. Powers the server-scoped Apps run path
   * (POST /api/mcp/server/:id), which has no agent/owner context — access is
   * gated by the route (mcpServerInstallation:read) before this is reached. No
   * OAuth auto-refresh (adequate for UI-providing servers, typically no/PAT
   * auth); a future catalog-scoped path can add it.
   */
  private async withDirectServerClient<T>(
    mcpServerId: string,
    run: (client: Client, session: DirectServerSession) => Promise<T>,
    options: {
      caller: GatedCaller;
      clientName?: string;
      capabilities?: ClientCapabilitiesWithExtensions;
      owner?: ToolOwner;
      tokenAuth?: TokenAuthContext;
      enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
    },
  ): Promise<T> {
    const [server] = await McpServerModel.findByIdsBasic([mcpServerId]);
    if (!server) {
      throw new Error(`MCP server not found: ${mcpServerId}`);
    }
    if (!server.catalogId) {
      throw new Error(`MCP server ${mcpServerId} has no catalog`);
    }
    const catalogItem = await InternalMcpCatalogModel.findById(
      server.catalogId,
    );
    if (!catalogItem) {
      throw new Error(`Catalog not found for MCP server ${mcpServerId}`);
    }
    const runWithClient = async (): Promise<T> => {
      const { secrets } = await this.fetchSecretsForLoadedMcpServer({
        id: mcpServerId,
        secretId: server.secretId,
      });
      await driveCallGuard(catalogItem, secrets.openappaDrive);
      const enterpriseTransportCredential =
        options?.enterpriseTransportCredential ??
        (options?.owner
          ? await this.resolveCachedEnterpriseTransportCredential({
              owner: options.owner,
              tokenAuth: options.tokenAuth,
              enterpriseManagedConfig: catalogItem.enterpriseManagedConfig,
            })
          : null);
      const transport = await this.getTransport(
        options.caller,
        catalogItem,
        mcpServerId,
        secrets,
        server.secretId ?? undefined,
        undefined,
        options?.tokenAuth,
        enterpriseTransportCredential ?? undefined,
        undefined,
        agentSignInIdentityFor(options),
      );
      const client = new Client(
        buildMcpClientInfo(options?.clientName ?? "archestra-app-runner"),
        { capabilities: options?.capabilities ?? {} },
      );
      const serverExtensions = captureServerExtensions(transport);
      try {
        await this.raceWithTimeout(
          client.connect(transport),
          30000,
          new McpServerConnectionTimeoutError(),
        );
        return await run(client, { serverExtensions });
      } finally {
        await client.close().catch(() => {});
      }
    };

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    if (catalogItem.serverType === "local") {
      if (
        catalogItem.localConfig?.environment?.some(
          (entry) => entry.credentialId,
        )
      )
        return McpServerRuntimeManager.withFreshCredentials(
          mcpServerId,
          runWithClient,
        );
      return mcpActiveUseTracker.trackActiveUse(mcpServerId, async () => {
        await McpServerRuntimeManager.ensureAwake(mcpServerId);
        return runWithClient();
      });
    }
    // SPDX-SnippetEnd
    return runWithClient();
  }

  /** Fresh source-scoped session for Skills discovery and live reads. */
  async withSkillsSession<T>(params: {
    caller: GatedCaller;
    mcpServerId: string;
    run: (client: Client, session: DirectServerSession) => Promise<T>;
    owner?: ToolOwner;
    tokenAuth?: TokenAuthContext;
    enterpriseTransportCredential?: ResolvedEnterpriseTransportCredential;
  }): Promise<T> {
    return this.withDirectServerClient(params.mcpServerId, params.run, {
      caller: params.caller,
      clientName: "archestra-skills-client",
      capabilities: {
        extensions: MCP_SKILLS_CLIENT_EXTENSION_CAPABILITIES,
      },
      owner: params.owner,
      tokenAuth: params.tokenAuth,
      enterpriseTransportCredential: params.enterpriseTransportCredential,
    });
  }

  /** Read a UI (`ui://`) resource directly from one installed server. */
  async readResourceForServer(params: {
    caller: GatedCaller;
    mcpServerId: string;
    uri: string;
  }): Promise<unknown> {
    return this.retryTransientResourceRead({
      uri: params.uri,
      mcpServerId: params.mcpServerId,
      read: () =>
        this.withDirectServerClient(
          params.mcpServerId,
          (client) =>
            this.raceWithTimeout(
              client.readResource({ uri: params.uri }),
              30000,
              "Read resource timeout",
            ),
          { caller: params.caller },
        ),
    });
  }

  /**
   * Call a tool directly on one installed server (server-scoped run path).
   * When the server refuses the install's credential, the result carries the
   * same structured error as the agent path, so the app's host can offer
   * re-authentication. A thrown refusal would reach the app as a bare
   * JSON-RPC error without a link. Any other result loses the fields only the
   * platform may set, as on the agent path, so the server cannot forge a
   * refusal for another connection.
   */
  async callToolForServer(params: {
    caller: GatedCaller;
    mcpServerId: string;
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<unknown> {
    const { caller, mcpServerId } = params;
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      result = await this.withDirectServerClient(
        mcpServerId,
        (client) =>
          this.raceWithTimeout(
            client.callTool(
              {
                name: params.name,
                arguments: params.arguments ?? {},
              },
              undefined,
              { timeout: config.mcpGateway.toolCallTimeoutMs },
            ),
            config.mcpGateway.toolCallTimeoutMs,
            "Tool call timeout",
          ),
        { caller },
      );
    } catch (error) {
      if (!isCredentialRefusal(error)) throw error;
      const authErrorResult = await this.buildServerScopedAuthErrorResult({
        caller,
        mcpServerId,
      });
      if (!authErrorResult) throw error;
      return authErrorResult;
    }
    if (
      isAuthRelatedToolResult(
        result as Parameters<typeof isAuthRelatedToolResult>[0],
      )
    ) {
      const authErrorResult = await this.buildServerScopedAuthErrorResult({
        caller,
        mcpServerId,
      });
      if (authErrorResult) return authErrorResult;
    }
    return withoutReservedPlatformMeta(result);
  }

  /**
   * Disconnect from all MCP servers
   */
  async disconnectAll(): Promise<void> {
    const activeDisconnectPromises = Array.from(
      this.activeConnections.keys(),
    ).map(async (connectionKey) => {
      const client = this.activeConnections.get(connectionKey);
      if (!client) {
        return;
      }

      try {
        await client.close();
      } catch (error) {
        logger.error({ err: error }, "Error closing active MCP connection:");
      }
    });

    await Promise.all(activeDisconnectPromises);
    this.clearAllConnectionState();
  }

  async invalidateConnectionsForServer(
    targetMcpServerId: string,
  ): Promise<void> {
    const matchingConnectionKeys = Array.from(
      this.activeConnections.keys(),
    ).filter((connectionKey) => {
      const parts = connectionKey.split(":");
      return parts[1] === targetMcpServerId;
    });

    await Promise.all(
      matchingConnectionKeys.map(async (connectionKey) => {
        const client = this.activeConnections.get(connectionKey);
        if (client) {
          try {
            await client.close();
          } catch (error) {
            logger.warn(
              { connectionKey, targetMcpServerId, error },
              "Error closing active MCP connection during server invalidation",
            );
          }
        }

        this.clearConnectionState(connectionKey);
        await McpHttpSessionModel.deleteByConnectionKey(connectionKey).catch(
          (error) => {
            logger.warn(
              { connectionKey, targetMcpServerId, error },
              "Failed to delete stale MCP HTTP session during server invalidation",
            );
          },
        );
      }),
    );

    const matchingSecretKeys = Array.from(this.secretsCache.keys()).filter(
      (cacheKey) => cacheKey === targetMcpServerId,
    );
    for (const cacheKey of matchingSecretKeys) {
      this.secretsCache.delete(cacheKey);
    }
  }

  /**
   * Read a resource from its assigned MCP server
   */
  async readResource(
    uri: string,
    agentId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<ResourceContents> {
    // An app resource (ui://archestra-app/<appId>) is served in-process from the
    // app store — there is no upstream server to read it from. The URI carries
    // the app id, so authorize against the APP's own visibility (the caller must
    // be able to view it), not against whether some assigned tool advertises the
    // URI — a malicious upstream server could otherwise claim a victim app's
    // ui:// id in its tool _meta and read that app's HTML. An unauthorized or
    // unknown URI falls through to the normal path, which returns not-found (no
    // existence leak). Dynamic import avoids a static cycle with
    // mcp-app-gateway.utils (which imports this client).
    const appResourcePrefix = getArchestraAppResourceUri("");
    if (tokenAuth?.userId && tokenAuth.organizationId) {
      const appId = uri.startsWith(appResourcePrefix)
        ? uri.slice(appResourcePrefix.length)
        : "";
      // A malformed (non-UUID) id would make the UUID-typed lookup below throw
      // ("invalid input syntax for type uuid") and surface as a 500; treat it as
      // a normal not-found instead.
      if (
        appId &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          appId,
        )
      ) {
        const { callerIsAppAdmin } =
          await import("@/services/apps/app-authorization");
        const app = await AppModel.findByIdForCaller({
          id: appId,
          action: "use",
          organizationId: tokenAuth.organizationId,
          userId: tokenAuth.userId,
          isAppAdmin: await callerIsAppAdmin(
            tokenAuth.userId,
            tokenAuth.organizationId,
          ),
        });
        if (app) {
          const { buildAppUiResource } =
            await import("@/routes/mcp-app-gateway.utils");
          return buildAppUiResource(appId, uri, tokenAuth);
        }
      }
    }

    // Per-agent exclusions (Auto-tool mode): when exclusions exist, resolve
    // the resource's backing tool/server identity BEFORE consulting the cache
    // — a previously cached resource from a newly excluded catalog must not be
    // served from cache. The exclusion-filtered resolution returning null
    // means the resource is unreachable for this agent. Empty exclusions skip
    // this entirely (zero behavior change).
    const exclusionSets =
      await agentToolExclusionsService.getActiveExclusionSets(agentId);
    let preResolvedServer: {
      server: NonNullable<Awaited<ReturnType<typeof McpServerModel.findById>>>;
      catalogItem: NonNullable<
        Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
      >;
    } | null = null;
    if (hasAnyExclusions(exclusionSets)) {
      preResolvedServer = await this.findMcpServerForResource(
        uri,
        agentId,
        tokenAuth,
        exclusionSets,
      );
      if (!preResolvedServer) {
        throw new Error(
          `Resource not found or no server could read it: ${uri}`,
        );
      }
    }

    // Include userId in cache key so per-user OAuth sessions are never mixed.
    const userScope = tokenAuth?.userId ?? "anonymous";
    const cacheKey = `${agentId}:${userScope}:${uri}`;
    const now = Date.now();

    const cached = this.resourceCache.get(cacheKey);
    if (cached && cached.ttl > now) {
      logger.debug(
        { uri, agentId, cached: true },
        "readResource: Cache hit, returning cached result",
      );
      this.refreshResourceInBackground(
        uri,
        agentId,
        tokenAuth,
        cacheKey,
        cached.result,
      ).catch((err) =>
        logger.warn(
          { err, uri, agentId },
          "readResource: Background refresh failed",
        ),
      );
      return cached.result;
    }

    const staleCache = cached;

    logger.info(
      { uri, agentId, hasStaleCache: !!staleCache },
      "readResource: Starting resource read",
    );

    const mcpServer =
      preResolvedServer ??
      (await this.findMcpServerForResource(
        uri,
        agentId,
        tokenAuth,
        exclusionSets,
      ));

    if (!mcpServer) {
      logger.error(
        { uri, agentId },
        "readResource: No server could be found for resource",
      );
      if (staleCache) {
        logger.info(
          { uri, agentId },
          "readResource: Returning stale cache due to no server found",
        );
        return staleCache.result;
      }
      throw new Error(`Resource not found or no server could read it: ${uri}`);
    }

    try {
      const result = await this.doReadResourceWithRetry({
        uri,
        agentId,
        mcpServer,
        tokenAuth,
      });
      this.resourceCache.set(cacheKey, {
        result,
        ttl: Date.now() + RESOURCE_CACHE_TTL_MS,
      });
      logger.info(
        { uri, agentId, serverId: mcpServer.server.id },
        "readResource: Successfully read and cached resource",
      );
      return result;
    } catch (error) {
      if (staleCache) {
        logger.warn(
          { uri, agentId, error },
          "readResource: Refresh failed, returning stale cache",
        );
        return staleCache.result;
      }
      throw error;
    }
  }

  private async doReadResourceWithRetry(params: {
    uri: string;
    agentId: string;
    mcpServer: {
      server: NonNullable<Awaited<ReturnType<typeof McpServerModel.findById>>>;
      catalogItem: NonNullable<
        Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
      >;
    };
    tokenAuth?: TokenAuthContext;
  }): Promise<ResourceContents> {
    return this.retryTransientResourceRead({
      uri: params.uri,
      mcpServerId: params.mcpServer.server.id,
      read: () =>
        this.doReadResource(
          params.uri,
          params.agentId,
          params.mcpServer,
          params.tokenAuth,
        ),
      resetConnection: () =>
        this.invalidateConnectionsForServer(params.mcpServer.server.id),
    });
  }

  private async retryTransientResourceRead<T>(params: {
    uri: string;
    mcpServerId: string;
    read: () => Promise<T>;
    resetConnection?: () => Promise<void>;
  }): Promise<T> {
    let deadlineAt: number | undefined;

    for (let attempt = 1; ; attempt++) {
      try {
        return await params.read();
      } catch (error) {
        const exhausted = attempt >= RESOURCE_READ_RETRY_MAX_ATTEMPTS;
        if (exhausted || !isTransientResourceReadError(error)) {
          throw error;
        }

        // A direct read includes the managed wake. Start the retry deadline at
        // the first transient transport failure, not before the wake; otherwise
        // any cold start longer than the retry window disables retries entirely.
        deadlineAt ??= Date.now() + RESOURCE_READ_RETRY_DEADLINE_MS;
        if (Date.now() >= deadlineAt) throw error;

        // Cached clients must not reuse the transport or HTTP session that
        // failed. Direct reads create and close a fresh client per attempt.
        await params.resetConnection?.();

        const backoffCeilingMs = Math.min(
          RESOURCE_READ_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
          RESOURCE_READ_RETRY_MAX_DELAY_MS,
        );
        // Equal jitter keeps retries spread out while retaining enough minimum
        // delay to cover bounded service/endpoint propagation after a wake.
        const backoffFloorMs = Math.floor(backoffCeilingMs / 2);
        const jitteredDelayMs =
          backoffFloorMs +
          Math.floor(Math.random() * (backoffCeilingMs - backoffFloorMs + 1));
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) throw error;
        const delayMs = Math.min(jitteredDelayMs, remainingMs);

        logger.warn(
          {
            err: error,
            uri: params.uri,
            mcpServerId: params.mcpServerId,
            attempt,
            nextAttempt: attempt + 1,
            delayMs,
          },
          "Transient MCP resource read failed; reconnecting and retrying",
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * The installation each listed tool's call would run through for this
   * caller, resolved exactly as tools/call resolves it (assignment pins, Auto
   * mode overriding a static pin, the catalog's service-account pin, then the
   * caller's own, team, and org connections) without connecting upstream or
   * recording anything. Listing surfaces use it to describe a tool the way the
   * installation that will run it describes it. Keep refusals separate so
   * search can explain how to recover without disclosing installation IDs.
   */
  async resolveToolInstallsForCaller(params: {
    agentId: string;
    tokenAuth?: TargetInstallCaller;
    /** Search can list both assigned and dynamically discoverable tools. */
    search?: {
      assignedNames: ReadonlySet<string>;
      exclusionSets: AgentToolExclusionSets;
      visibleCatalogIds: ReadonlySet<string | null>;
    };
    tools: Array<{
      name: string;
      catalogId: string | null;
      rawName: string | null;
      parameters?: unknown;
      meta?: Record<string, unknown> | null;
    }>;
  }) {
    const { agentId, tokenAuth } = params;
    const installByToolName = new Map<string, string>();
    const refusalByToolName = new Map<string, TargetInstallRefusal>();
    const tools = params.tools.filter(
      (tool) => tool.catalogId && tool.catalogId !== ARCHESTRA_MCP_CATALOG_ID,
    );
    if (tools.length === 0) {
      return { installByToolName, refusalByToolName };
    }

    const [assigned, accessAllTools] = await Promise.all([
      ToolModel.getMcpToolsAssignedToAgent(
        tools.map((tool) => tool.name),
        agentId,
      ),
      AgentModel.getAccessAllTools(agentId),
    ]);
    // tools/call routes through the first assignment row for a name.
    const assignmentByName = new Map<string, McpToolAssignment>();
    for (const assignment of assigned) {
      if (!assignmentByName.has(assignment.toolName)) {
        assignmentByName.set(assignment.toolName, assignment);
      }
    }
    // Mirror dispatch when two catalogs share a name. Only an excluded
    // assignment can yield to a dynamically discovered row. Otherwise the
    // first assignment wins, and its own catalog must be visible.
    const { search } = params;
    if (search) {
      for (const [name, assignment] of assignmentByName) {
        if (
          !search.assignedNames.has(name) &&
          isToolIdentityExcluded(
            { catalogId: assignment.catalogId, name },
            search.exclusionSets,
          )
        )
          assignmentByName.delete(name);
      }
    }
    const assignments = tools.map((tool): McpToolAssignment => {
      // An unassigned tool reached through Auto mode resolves its connection
      // at call time, exactly as executeToolCall shapes it.
      const assignment: McpToolAssignment = assignmentByName.get(tool.name) ?? {
        toolName: tool.name,
        parameters: (tool.parameters as Record<string, unknown> | null) ?? null,
        rawName: tool.rawName,
        mcpServerId: null,
        credentialResolutionMode: "dynamic",
        catalogId: tool.catalogId,
        catalogName: null,
        meta: tool.meta ?? null,
      };
      return assignment.credentialResolutionMode === "static" && accessAllTools
        ? {
            ...assignment,
            mcpServerId: null,
            credentialResolutionMode: "dynamic",
          }
        : assignment;
    });

    const catalogIds = [
      ...new Set(
        assignments.flatMap((a) => (a.catalogId ? [a.catalogId] : [])),
      ),
    ];
    const [catalogItems, catalogServers, pinnedServers] = await Promise.all([
      InternalMcpCatalogModel.getByIds(catalogIds, { expandSecrets: false }),
      McpServerModel.findByCatalogIds(catalogIds),
      McpServerModel.findByIdsBasic([
        ...new Set(
          assignments.flatMap((a) => (a.mcpServerId ? [a.mcpServerId] : [])),
        ),
      ]),
    ]);
    const serverLookup = buildListingServerLookup(
      catalogServers,
      pinnedServers,
    );

    // Search lists whole catalogs. Resolve each distinct connection policy
    // once per listing, including refusals, so a managed browser lookup or
    // connection log does not repeat for every tool on the same server.
    const installs = new Map<
      string,
      TargetInstall | { refusal: TargetInstallRefusal }
    >();
    for (const assignment of assignments) {
      if (
        search &&
        (!search.visibleCatalogIds.has(assignment.catalogId) ||
          isToolIdentityExcluded(
            { catalogId: assignment.catalogId, name: assignment.toolName },
            search.exclusionSets,
          ))
      ) {
        continue;
      }
      const catalogItem = assignment.catalogId
        ? catalogItems.get(assignment.catalogId)
        : undefined;
      // Hosted apps serve their tools in-process; there is no install to pick.
      if (!catalogItem || catalogItem.serverType === "app") continue;
      const key = JSON.stringify([
        catalogItem.id,
        assignment.credentialResolutionMode,
        assignment.mcpServerId,
      ]);
      let target = installs.get(key);
      if (!target) {
        target = await this.resolveTargetInstall({
          tool: assignment,
          toolName: assignment.toolName,
          owner: agentOwner(agentId),
          tokenAuth,
          catalogItem,
          serverLookup,
        });
        installs.set(key, target);
      }
      if ("refusal" in target) {
        refusalByToolName.set(assignment.toolName, target.refusal);
      } else {
        installByToolName.set(assignment.toolName, target.targetMcpServerId);
      }
    }
    return { installByToolName, refusalByToolName };
  }

  /**
   * The concrete install (mcp_server id) that serves an MCP App `ui://` resource
   * for this caller, so the chat MCP-App enrichment can stamp it onto
   * `_meta.ui.mcpServerId` and bind an agent-driven external-app render's
   * callbacks to `/api/mcp/server/:id` — matching the seeded open-in-chat path
   * (buildExternalAppRenderResult), whose absence otherwise misroutes the app's
   * `callServerTool` to the agent gateway.
   *
   * Binds to the same install run_tool executes against, for any number of
   * installs: a valid service-account pin (`dynamicConnectionMcpServerId`)
   * routes every caller to one install; otherwise the caller's own→team→org
   * connection policy resolves it (`findMcpServerForResource`), so a
   * per-user-credentialed catalog binds each caller to their own install.
   *
   * Returns null (render stays unbound, callbacks fail cleanly rather than
   * misrouting) when the caller has no accessible install for the resource, the
   * resource is an owned-app backing (`serverType === "app"`, rendered by app id
   * via render_app), or the catalog is enterprise-managed with more than one
   * install — enterprise credentials resolve the runtime install by their own
   * mechanism, which can pick a different install than the own→team→org policy.
   */
  async resolveUiAppInstallIdForCaller(
    resourceUri: string,
    agentId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<string | null> {
    const resolved = await this.findMcpServerForResource(
      resourceUri,
      agentId,
      tokenAuth,
    );
    if (!resolved || resolved.catalogItem.serverType === "app") {
      return null;
    }
    const { catalogItem } = resolved;
    const pinnedId = catalogItem.dynamicConnectionMcpServerId;
    const enterpriseManaged = catalogItem.enterpriseManagedConfig != null;
    if (pinnedId || enterpriseManaged) {
      const installs = await McpServerModel.findByCatalogId(catalogItem.id);
      // A valid service-account pin routes every caller through one install.
      if (pinnedId && installs.some((server) => server.id === pinnedId)) {
        return (
          (await resolveCallerReplicaId({
            catalogItem,
            mcpServerId: pinnedId,
            callerEnvironmentId: await AgentModel.findEnvironmentId(agentId),
          })) ?? pinnedId
        );
      }
      // Enterprise-managed credentials resolve the runtime install by their own
      // mechanism (an explicit pin or the first install), which can diverge from
      // the own→team→org resolution when the catalog has more than one install —
      // a single install cannot diverge. Decline rather than bind callbacks to
      // an install run_tool did not execute against.
      if (enterpriseManaged && installs.length > 1) {
        return null;
      }
    }
    return resolved.server.id;
  }

  private async findMcpServerForResource(
    uri: string,
    agentId: string,
    tokenAuth?: TokenAuthContext,
    exclusionSets?: AgentToolExclusionSets,
  ): Promise<{
    server: NonNullable<Awaited<ReturnType<typeof McpServerModel.findById>>>;
    catalogItem: NonNullable<
      Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
    >;
  } | null> {
    // Per-agent exclusions (Auto-tool mode): an excluded backing tool must not
    // resolve the resource to its server. Callers on the read path pass the
    // sets they already loaded; the background-refresh path loads them here.
    const effectiveExclusions =
      exclusionSets ??
      (await agentToolExclusionsService.getActiveExclusionSets(agentId));
    // An assigned tool whose catalog the calling user cannot see does not
    // resolve the resource either (its server is not theirs to read from).
    const uriTools = await ToolModel.findToolsByUiResourceUri(agentId, uri);
    const accessibleCatalogIds = await getCallerAccessibleCatalogIds(
      {
        userId: tokenAuth?.userId,
        organizationId: tokenAuth?.organizationId,
      },
      uriTools.map(({ catalogId }) => catalogId),
    );
    const matchingTools = uriTools.filter(
      (match) =>
        !isToolRowExcluded(match.tool, effectiveExclusions) &&
        isToolCatalogAccessible(match, accessibleCatalogIds),
    );
    let catalogId = matchingTools[0]?.catalogId ?? null;

    // Assignment miss: a tool the agent reaches only through dynamic access
    // ("all tools" mode) has no agent_tools row, so its resource is invisible to
    // the assignment-scoped lookup above. Fall back to the same user-scoped
    // resolution run_tool uses — otherwise the MCP App fails to load its HTML
    // even though the tool ran. Dynamic import avoids a static cycle with
    // archestra-mcp-server (which reaches this client through run_tool).
    if (!catalogId && tokenAuth?.userId && tokenAuth.organizationId) {
      const { resolveDynamicToolByUiResource } =
        await import("@/archestra-mcp-server/dynamic-tools");
      const dynamicTool = await resolveDynamicToolByUiResource({
        resourceUri: uri,
        agentId,
        userId: tokenAuth.userId,
        organizationId: tokenAuth.organizationId,
      });
      catalogId = dynamicTool?.catalogId ?? null;
    }

    if (catalogId) {
      const catalogItem = await InternalMcpCatalogModel.findById(catalogId);
      if (catalogItem) {
        const servers = await McpServerModel.findByCatalogId(catalogId);
        // Select the install the caller can actually reach (own → team → org),
        // the same connection policy tool execution uses — never another user's
        // personal install of a shared catalog, whose secrets this read would
        // otherwise connect with. Fail closed when the caller has no accessible
        // install rather than falling back to an arbitrary one.
        const install = await this.pickInstallForCaller(servers, tokenAuth);
        // In an environment the server is shared with, read from the copy
        // running there, as a tool call does.
        const replicaId = install
          ? await resolveCallerReplicaId({
              catalogItem,
              mcpServerId: install.id,
              callerEnvironmentId: await AgentModel.findEnvironmentId(agentId),
            })
          : null;
        const server = replicaId
          ? await McpServerModel.findById(replicaId)
          : install;
        if (server) {
          logger.info(
            { uri, agentId, serverId: server.id, serverName: catalogItem.name },
            "readResource: Found server via tool meta (fast lookup)",
          );
          return { server, catalogItem };
        }
      }
    }

    logger.warn(
      { uri, agentId },
      "readResource: No tool found with matching ui/resourceUri in meta",
    );
    return null;
  }

  private async doReadResource(
    uri: string,
    agentId: string,
    mcpServer: {
      server: NonNullable<Awaited<ReturnType<typeof McpServerModel.findById>>>;
      catalogItem: NonNullable<
        Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>>
      >;
    },
    tokenAuth?: TokenAuthContext,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    options?: { wake?: boolean },
    // SPDX-SnippetEnd
  ): Promise<ResourceContents> {
    const { server, catalogItem } = mcpServer;

    const sharedEnvironmentRefusal = await this.sharedEnvironmentEgressRefusal({
      catalogItem,
      owner: agentOwner(agentId),
      organizationId: catalogItem.organizationId ?? tokenAuth?.organizationId,
    });
    if (sharedEnvironmentRefusal) throw new Error(sharedEnvironmentRefusal);

    const readFromServer = async (): Promise<ResourceContents> => {
      const secretResult = await this.getSecretsForMcpServer({
        targetMcpServerId: server.id,
        toolCall: { id: "resource-read", name: "read", arguments: {} },
        owner: agentOwner(agentId),
      });

      if ("error" in secretResult) {
        throw new Error(`Secret resolution failed: ${secretResult.error}`);
      }
      const { secrets, secretId } = secretResult;
      await driveCallGuard(catalogItem, secrets.openappaDrive);

      // Resource reads hit the same upstream as tool calls, so they must carry
      // the same enterprise-managed credential. Without it the transport falls
      // back to forwarding the caller's raw IdP token as `Authorization: Bearer`,
      // bypassing the catalog's configured injection mode entirely.
      const enterpriseTransportCredential = catalogItem.enterpriseManagedConfig
        ? await this.resolveCachedEnterpriseTransportCredential({
            owner: agentOwner(agentId),
            tokenAuth,
            enterpriseManagedConfig: catalogItem.enterpriseManagedConfig,
          })
        : null;
      if (
        catalogItem.enterpriseManagedConfig &&
        !enterpriseTransportCredential
      ) {
        throw new Error(
          `Enterprise-managed credential could not be resolved for ${catalogItem.name}`,
        );
      }

      const transport = await this.getTransport(
        callerOf(tokenAuth),
        catalogItem,
        server.id,
        secrets,
        secretId,
        undefined,
        tokenAuth,
        enterpriseTransportCredential ?? undefined,
        undefined,
        { agentId },
      );
      const connectionKey = catalogItem.awsIamConfig
        ? `${catalogItem.id}:${server.id}:${agentId}:${awsIamConnectionSegment({
            config: catalogItem.awsIamConfig,
            ownerKey: `agent:${agentId}`,
          })}`
        : catalogItem.workloadGrantConfig
          ? `${catalogItem.id}:${server.id}:${agentId}:${workloadGrantConnectionSegment(
              {
                config: catalogItem.workloadGrantConfig,
                ownerKey: `agent:${agentId}`,
              },
            )}`
          : `${catalogItem.id}:${server.id}:${agentId}`;
      const client = await this.getOrCreateClient(
        connectionKey,
        transport,
        server.id,
        secretResult.serverState,
      );

      return await client.readResource({ uri });
    };

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    if (catalogItem.serverType === "local") {
      if (options?.wake !== false) {
        if (
          catalogItem.localConfig?.environment?.some(
            (entry) => entry.credentialId,
          )
        )
          return McpServerRuntimeManager.withFreshCredentials(
            server.id,
            readFromServer,
          );
        return mcpActiveUseTracker.trackActiveUse(server.id, async () => {
          await McpServerRuntimeManager.ensureAwake(server.id);
          return readFromServer();
        });
      }
      const passiveRead = await McpServerRuntimeManager.runIfDeploymentServing(
        server.id,
        readFromServer,
      );
      if (!passiveRead.ran) {
        throw new McpServerNotReadyError(
          `MCP server ${server.name} is dormant; passive resource refresh skipped`,
        );
      }
      return passiveRead.value;
    }
    // SPDX-SnippetEnd
    return readFromServer();
  }

  private async refreshResourceInBackground(
    uri: string,
    agentId: string,
    _tokenAuth: TokenAuthContext | undefined,
    cacheKey: string,
    _currentResult: ResourceContents,
  ): Promise<void> {
    try {
      const mcpServer = await this.findMcpServerForResource(
        uri,
        agentId,
        _tokenAuth,
      );
      if (!mcpServer) {
        logger.debug(
          { uri, agentId },
          "readResource: Background refresh - no server found",
        );
        return;
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // Cache maintenance is passive: never wake an otherwise idle server.
      if (
        mcpServer.catalogItem.serverType === "local" &&
        McpServerRuntimeManager.isDeploymentDormant(mcpServer.server.id)
      ) {
        logger.debug(
          { uri, agentId, serverId: mcpServer.server.id },
          "readResource: Skipping background refresh for dormant MCP server",
        );
        return;
      }
      // SPDX-SnippetEnd

      const newResult = await this.doReadResource(
        uri,
        agentId,
        mcpServer,
        _tokenAuth,
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        { wake: false },
        // SPDX-SnippetEnd
      );
      this.resourceCache.set(cacheKey, {
        result: newResult,
        ttl: Date.now() + RESOURCE_CACHE_TTL_MS,
      });
      logger.debug(
        { uri, agentId },
        "readResource: Background refresh succeeded",
      );
    } catch (error) {
      logger.warn(
        { uri, agentId, error },
        "readResource: Background refresh failed, keeping old data",
      );
    }
  }

  /**
   * Get connected MCP SDK clients for all upstream servers of an agent.
   * Returns one client per distinct catalog item (MCP server installation).
   */
  private async getClientsForAgent(
    agentId: string,
    tokenAuth?: TokenAuthContext,
    exclusionSets?: AgentToolExclusionSets,
  ): Promise<PassiveMcpClient[]> {
    // Per-agent exclusions (Auto-tool mode): an excluded catalog/tool must not
    // make its upstream server reachable via resources/prompts listing. A
    // catalog stays reachable while it has at least one non-excluded assigned
    // tool (the list handlers then filter that catalog's listings down to the
    // excluded tools' resource URIs). Callers pass the sets they already
    // loaded; loaded here otherwise. Empty (no-op) unless the agent's
    // accessAllTools setting is on.
    const { tools: agentTools, exclusionSets: effectiveExclusions } =
      await agentToolExclusionsService.getFilteredMcpToolsByAgent(
        agentId,
        exclusionSets,
      );
    // A catalog the calling user cannot see is not listed through the agent.
    const tools = await filterToolsByCallerCatalogAccess(agentTools, {
      userId: tokenAuth?.serviceAccountId
        ? serviceAccountUserId(tokenAuth.serviceAccountId)
        : tokenAuth?.userId,
      organizationId: tokenAuth?.organizationId,
    });
    const assignedTools = await ToolModel.getMcpToolsAssignedToAgent(
      tools.map((tool) => tool.name),
      agentId,
    );
    const toolsByCatalogId = new Map<string, McpToolAssignment>();
    for (const tool of assignedTools) {
      // Built-ins run in this gateway; discovering them must not look for
      // an external installation or manufacture an auth error in the audit log.
      if (
        tool.catalogId &&
        tool.catalogId !== ARCHESTRA_MCP_CATALOG_ID &&
        !toolsByCatalogId.has(tool.catalogId) &&
        !isToolIdentityExcluded(
          { catalogId: tool.catalogId, name: tool.toolName },
          effectiveExclusions,
        )
      ) {
        toolsByCatalogId.set(tool.catalogId, tool);
      }
    }

    // Listing fans out over catalogs. Hydrate their metadata and runtime
    // secrets together instead of repeating the singular lookup for each one.
    const catalogItems = await InternalMcpCatalogModel.getByIds(
      Array.from(toolsByCatalogId.keys()),
      { expandSecrets: true },
    );
    // Keep this snapshot local to the listing request so a later request sees
    // removed installations and rotated credential references.
    const [catalogServers, pinnedServers] = await Promise.all([
      McpServerModel.findByCatalogIds(Array.from(toolsByCatalogId.keys())),
      McpServerModel.findByIdsBasic(
        Array.from(
          new Set(
            Array.from(toolsByCatalogId.values()).flatMap((tool) =>
              tool.mcpServerId ? [tool.mcpServerId] : [],
            ),
          ),
        ),
      ),
    ]);
    const serverLookup = buildListingServerLookup(
      catalogServers,
      pinnedServers,
    );
    const clients: PassiveMcpClient[] = [];
    const targets: Array<{
      catalogId: string;
      tool: McpToolAssignment;
      catalogItem: InternalMcpCatalog;
      targetMcpServerId: string;
      enterpriseTransportCredential: ResolvedEnterpriseTransportCredential | null;
    }> = [];

    for (const [catalogId, tool] of toolsByCatalogId) {
      try {
        const catalogItem = catalogItems.get(catalogId);
        // Hosted apps serve their launch tools and UI resources in-process.
        // They have no upstream transport or deployment to list.
        if (!catalogItem || catalogItem.serverType === "app") continue;
        // A listing connects to the server as a call does, so it is held to
        // the same policy.
        if (
          await this.sharedEnvironmentEgressRefusal({
            catalogItem,
            owner: agentOwner(agentId),
            organizationId:
              catalogItem.organizationId ?? tokenAuth?.organizationId,
          })
        )
          continue;

        const targetResult =
          await this.determineTargetMcpServerIdForCatalogItem({
            tool,
            tokenAuth,
            toolCall: {
              id: "list-op",
              name: tool.toolName,
              arguments: {},
            },
            owner: agentOwner(agentId),
            catalogItem,
            serverLookup,
          });
        if ("error" in targetResult) continue;

        const { targetMcpServerId } = targetResult;
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        // Pooled resource/prompt listings are passive reads. Do not wake a
        // dormant server or stamp an awake one, otherwise polling keeps every
        // assigned deployment alive forever.
        if (
          catalogItem.serverType === "local" &&
          McpServerRuntimeManager.isDeploymentDormant(targetMcpServerId)
        ) {
          logger.debug(
            { agentId, catalogId, targetMcpServerId },
            "Skipping dormant MCP server in list operation",
          );
          continue;
        }
        // SPDX-SnippetEnd
        // Catalog-level enterprise-managed config is authoritative — see
        // executeToolCall for why stale assignment modes are overridden.
        const usesEnterpriseManagedCredential =
          tool.credentialResolutionMode === "enterprise_managed" ||
          catalogItem.enterpriseManagedConfig != null;
        const enterpriseTransportCredential = usesEnterpriseManagedCredential
          ? await this.resolveCachedEnterpriseTransportCredential({
              owner: agentOwner(agentId),
              tokenAuth,
              enterpriseManagedConfig:
                catalogItem.enterpriseManagedConfig ?? null,
            })
          : null;
        if (usesEnterpriseManagedCredential && !enterpriseTransportCredential) {
          continue;
        }

        targets.push({
          catalogId,
          tool,
          catalogItem,
          targetMcpServerId,
          enterpriseTransportCredential,
        });
      } catch (error) {
        logger.warn(
          { agentId, catalogId, error },
          "getClientsForAgent: failed to connect to upstream server, skipping",
        );
      }
    }

    const prefetchedSecrets = await this.prefetchListingSecrets(
      targets,
      serverLookup,
    );

    for (const {
      catalogId,
      tool,
      catalogItem,
      targetMcpServerId,
      enterpriseTransportCredential,
    } of targets) {
      try {
        const secretResult = await this.getSecretsForMcpServer({
          targetMcpServerId,
          toolCall: { id: "list-op", name: tool.toolName, arguments: {} },
          owner: agentOwner(agentId),
          // Browser installations are owner-specific and resolved separately.
          serverLookup: isPlaywrightCatalogItem(catalogId)
            ? undefined
            : serverLookup,
          prefetchedSecrets,
        });
        if ("error" in secretResult) continue;

        const externalIdpUserId = tokenAuth?.isExternalIdp
          ? tokenAuth.userId
          : undefined;
        let connectionKey = `${catalogItem.id}:${targetMcpServerId}`;
        if (externalIdpUserId) {
          connectionKey = `${connectionKey}:ext:${externalIdpUserId}`;
        }
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        // Signed as this agent's role session: never shared across agents.
        if (catalogItem.awsIamConfig) {
          connectionKey = `${connectionKey}:${awsIamConnectionSegment({
            config: catalogItem.awsIamConfig,
            ownerKey: `agent:${agentId}`,
          })}`;
        }
        // Carries this agent's access token: never shared across agents.
        if (catalogItem.workloadGrantConfig) {
          connectionKey = `${connectionKey}:${workloadGrantConnectionSegment({
            config: catalogItem.workloadGrantConfig,
            ownerKey: `agent:${agentId}`,
          })}`;
        }
        // SPDX-SnippetEnd
        clients.push({
          execute: async <T>(operation: (client: Client) => Promise<T>) => {
            const connectAndRun = async () => {
              const transport = await this.getTransport(
                callerOf(tokenAuth),
                catalogItem,
                targetMcpServerId,
                secretResult.secrets,
                secretResult.secretId,
                connectionKey,
                tokenAuth,
                enterpriseTransportCredential ?? undefined,
                undefined,
                { agentId },
              );
              const client = await this.getOrCreateClient(
                connectionKey,
                transport,
                targetMcpServerId,
                secretResult.serverState,
              );
              return operation(client);
            };
            // SPDX-SnippetBegin
            // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
            if (catalogItem.serverType === "local") {
              return McpServerRuntimeManager.runIfDeploymentServing(
                targetMcpServerId,
                connectAndRun,
              );
            }
            // SPDX-SnippetEnd
            return { ran: true, value: await connectAndRun() };
          },
        });
      } catch (error) {
        logger.warn(
          { agentId, catalogId, error },
          "getClientsForAgent: failed to connect to upstream server, skipping",
        );
      }
    }

    return clients;
  }

  /**
   * List resources from all upstream MCP servers connected to an agent.
   */
  async listResources(
    agentId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<{ resources: Array<Record<string, unknown>> }> {
    const exclusionSets =
      await agentToolExclusionsService.getActiveExclusionSets(agentId);
    const clients = await this.getClientsForAgent(
      agentId,
      tokenAuth,
      exclusionSets,
    );
    const allResources: Array<Record<string, unknown>> = [];

    await Promise.all(
      clients.map(async (client) => {
        try {
          const execution = await client.execute((upstream) =>
            upstream.listResources(),
          );
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          if (!execution.ran) return;
          // SPDX-SnippetEnd
          const result = execution.value;
          allResources.push(
            ...(result.resources as unknown as Array<Record<string, unknown>>),
          );
        } catch (error) {
          logger.warn(
            { error },
            "listResources: upstream server failed, skipping",
          );
        }
      }),
    );

    // Per-agent exclusions (Auto-tool mode): a catalog can stay reachable
    // through a non-excluded sibling tool, so drop the resources attributable
    // to an excluded tool (the same ui-resource-uri ↔ tool attribution
    // readResource enforces). Resources not attributable to any excluded tool
    // stay.
    return {
      resources: allResources.filter(
        (resource) =>
          typeof resource.uri !== "string" ||
          !exclusionSets.resourceUris.has(resource.uri),
      ),
    };
  }

  /**
   * List resource templates from all upstream MCP servers connected to an agent.
   */
  async listResourceTemplates(
    agentId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<{ resourceTemplates: Array<Record<string, unknown>> }> {
    const exclusionSets =
      await agentToolExclusionsService.getActiveExclusionSets(agentId);
    const clients = await this.getClientsForAgent(
      agentId,
      tokenAuth,
      exclusionSets,
    );
    const allTemplates: Array<Record<string, unknown>> = [];

    await Promise.all(
      clients.map(async (client) => {
        try {
          const execution = await client.execute((upstream) =>
            upstream.listResourceTemplates(),
          );
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          if (!execution.ran) return;
          // SPDX-SnippetEnd
          const result = execution.value;
          allTemplates.push(
            ...(result.resourceTemplates as unknown as Array<
              Record<string, unknown>
            >),
          );
        } catch (error) {
          logger.warn(
            { error },
            "listResourceTemplates: upstream server failed, skipping",
          );
        }
      }),
    );

    // Same attribution filter as listResources: templates whose uriTemplate
    // (or uri) matches an excluded tool's declared resource URI are dropped.
    return {
      resourceTemplates: allTemplates.filter((template) => {
        const uris = [template.uriTemplate, template.uri].filter(
          (value): value is string => typeof value === "string",
        );
        return !uris.some((uri) => exclusionSets.resourceUris.has(uri));
      }),
    };
  }

  /**
   * List prompts from all upstream MCP servers connected to an agent.
   */
  async listPrompts(
    agentId: string,
    tokenAuth?: TokenAuthContext,
  ): Promise<{ prompts: Array<Record<string, unknown>> }> {
    const clients = await this.getClientsForAgent(agentId, tokenAuth);
    // Prompts have no per-tool attribution (tool meta declares resource URIs,
    // not prompt names), so they are only implicitly filtered by which upstream
    // servers getClientsForAgent connects — a server whose tools are all
    // excluded is not connected, so its prompts never surface.
    const allPrompts: Array<Record<string, unknown>> = [];

    await Promise.all(
      clients.map(async (client) => {
        try {
          const execution = await client.execute((upstream) =>
            upstream.listPrompts(),
          );
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          if (!execution.ran) return;
          // SPDX-SnippetEnd
          const result = execution.value;
          allPrompts.push(
            ...(result.prompts as unknown as Array<Record<string, unknown>>),
          );
        } catch (error) {
          logger.warn(
            { error },
            "listPrompts: upstream server failed, skipping",
          );
        }
      }),
    );

    return { prompts: allPrompts };
  }

  private async resolveCachedEnterpriseTransportCredential(params: {
    owner: ToolOwner;
    tokenAuth?: TokenAuthContext;
    enterpriseManagedConfig: EnterpriseManagedCredentialConfig | null;
  }): Promise<ResolvedEnterpriseTransportCredential | null> {
    // Read before the cache key, and checked before the cache, so rebinding
    // the agent or turning on "require an agent identity" takes effect on the
    // next call rather than when tokens expire. `null` for an app or an
    // unbound agent: both are callers, so a provider that requires agent
    // identities refuses them.
    const agentIdentity = params.enterpriseManagedConfig
      ? await this.resolveCallerAgentIdentity({
          owner: params.owner,
          enterpriseManagedConfig: params.enterpriseManagedConfig,
        })
      : null;
    const cacheKey = this.buildEnterpriseCredentialCacheKey({
      ...params,
      agentIdentity,
    });
    if (cacheKey) {
      const cachedCredential = this.enterpriseCredentialCache.get(cacheKey);
      if (cachedCredential) {
        return cachedCredential;
      }
    }

    const credential = await resolveEnterpriseTransportCredential({
      ...params,
      agentIdentity,
    });
    if (cacheKey && credential) {
      this.enterpriseCredentialCache.set(
        cacheKey,
        credential,
        this.resolveEnterpriseCredentialCacheTtl(credential.expiresInSeconds),
      );
    }

    return credential;
  }

  /**
   * The identity the calling agent acts as at the identity provider this
   * tool's token exchange runs at: its SPIFFE ID when the provider takes
   * those, else its binding there. Null for an app or an agent bound to none.
   * Refuses a caller without one when the provider requires it.
   */
  private async resolveCallerAgentIdentity(params: {
    owner: ToolOwner;
    enterpriseManagedConfig: EnterpriseManagedCredentialConfig;
  }): Promise<AgentIdentityContext | null> {
    const identityProviderId = await resolveExchangeIdentityProviderId({
      owner: params.owner,
      identityProviderId: params.enterpriseManagedConfig.identityProviderId,
    });
    if (!identityProviderId) {
      return null;
    }
    const identityProvider =
      await findExternalIdentityProviderById(identityProviderId);
    const externalId =
      params.owner.type !== "agent"
        ? null
        : identityProvider && agentIdentityKind(identityProvider) === "spiffe"
          ? spiffeIdForAgent(params.owner.id)
          : await AgentIdentityBindingModel.findExternalId({
              agentId: params.owner.id,
              identityProviderId,
            });
    const agentIdentity = externalId
      ? { identityProviderId, externalId }
      : null;
    // Passthrough forwards the person's own token: no shared client acts.
    if (
      !agentIdentity &&
      params.enterpriseManagedConfig.assertionMode !== "passthrough"
    ) {
      assertAgentIdentityRequirement({
        agentIdentity,
        requireAgentIdentity:
          !!identityProvider &&
          identityProviderRequiresAgentIdentity(identityProvider),
      });
    }
    return agentIdentity;
  }

  private buildEnterpriseCredentialCacheKey(params: {
    owner: ToolOwner;
    tokenAuth?: TokenAuthContext;
    enterpriseManagedConfig: EnterpriseManagedCredentialConfig | null;
    agentIdentity: AgentIdentityContext | null;
  }): string | null {
    if (!params.enterpriseManagedConfig || !params.tokenAuth) {
      return null;
    }

    return JSON.stringify({
      ownerType: params.owner.type,
      ownerId: params.owner.id,
      identityProviderId: params.enterpriseManagedConfig.identityProviderId,
      resourceIdentifier: params.enterpriseManagedConfig.resourceIdentifier,
      requestedIssuer: params.enterpriseManagedConfig.requestedIssuer,
      requestedCredentialType:
        params.enterpriseManagedConfig.requestedCredentialType,
      tokenInjectionMode: params.enterpriseManagedConfig.tokenInjectionMode,
      headerName: params.enterpriseManagedConfig.headerName,
      responseFieldPath: params.enterpriseManagedConfig.responseFieldPath,
      audience: params.enterpriseManagedConfig.audience,
      scopes: params.enterpriseManagedConfig.scopes ?? [],
      clientIdOverride: params.enterpriseManagedConfig.clientIdOverride ?? null,
      agentIdentity: params.agentIdentity,
      tokenId: params.tokenAuth.tokenId,
      userId: params.tokenAuth.userId ?? null,
      teamId: params.tokenAuth.teamId,
      isOrganizationToken: params.tokenAuth.isOrganizationToken,
      isExternalIdp: params.tokenAuth.isExternalIdp ?? false,
      rawToken: params.tokenAuth.rawToken ?? null,
    });
  }

  private resolveEnterpriseCredentialCacheTtl(
    expiresInSeconds: number | null,
  ): number {
    if (expiresInSeconds && expiresInSeconds > 0) {
      return expiresInSeconds * 1000;
    }

    return McpClient.ENTERPRISE_CREDENTIAL_CACHE_FALLBACK_TTL_MS;
  }

  private hasMatchingServerState(
    left: CachedServerState,
    right: CachedServerState,
  ): boolean {
    return (
      left.secretId === right.secretId &&
      left.credentialFingerprint === right.credentialFingerprint
    );
  }

  private toCachedServerState(mcpServer: {
    secretId: string | null;
  }): CachedServerState {
    return {
      secretId: mcpServer.secretId ?? null,
      credentialFingerprint: null,
    };
  }

  private trackTransportCredentialFingerprint(
    connectionKey: string | undefined,
    headers: Record<string, string>,
  ): void {
    if (!connectionKey) {
      return;
    }

    this.latestTransportCredentialFingerprints.set(
      connectionKey,
      fingerprintHeaders(headers),
    );
  }

  private withLatestCredentialFingerprint(
    connectionKey: string,
    serverState: CachedServerState,
  ): CachedServerState {
    return {
      ...serverState,
      credentialFingerprint:
        this.latestTransportCredentialFingerprints.get(connectionKey) ?? null,
    };
  }
}

/**
 * Check if a browser tool is high-frequency and should skip logging.
 * Screenshots (~2s interval), tab list checks, and viewport resizes
 * generate too many log entries. Other browser actions (navigate, click,
 * type, snapshot, etc.) are logged normally.
 */
/**
 * Detect auth-related errors from error messages.
 * Some MCP servers return non-401 HTTP status codes but include auth error
 * details in the response body (e.g. GitHub returns "unauthorized: AuthenticateToken
 * authentication failed"). This catches those cases.
 */
function isAuthRelatedError(errorMessage: string): boolean {
  const lower = errorMessage.toLowerCase();
  return (
    lower.includes("unauthorized") ||
    lower.includes("authentication failed") ||
    lower.includes("authentication required") ||
    lower.includes("invalid token") ||
    lower.includes("token expired") ||
    lower.includes("access denied") ||
    lower.includes("invalid credentials") ||
    lower.includes("credentials expired")
  );
}

/**
 * An upstream tool result without the metadata only the platform sets
 * (`archestraError` and the other reserved keys), as `createSuccessResult`
 * does on the agent path.
 */
function withoutReservedPlatformMeta<
  T extends {
    _meta?: Record<string, unknown>;
    structuredContent?: Record<string, unknown>;
  },
>(result: T): T {
  return {
    ...result,
    ...(result._meta && { _meta: stripReservedPlatformMeta(result._meta) }),
    ...(result.structuredContent && {
      structuredContent: stripReservedPlatformMeta(result.structuredContent),
    }),
  };
}

/**
 * Whether the caller may re-authenticate the install, by the rule the
 * re-authentication route applies. Without a user in an organization (a
 * service account or a team token), the check stays as it was: an install
 * with an owner and no team is limited to its owner.
 */
async function callerCanReauthenticate(
  server: Parameters<typeof userMayReauthenticateConnection>[0]["mcpServer"],
  identity: AuthErrorIdentity | undefined,
): Promise<boolean> {
  const { userId, organizationId } = identity ?? {};
  if (!userId || !organizationId) {
    return !server.ownerId || !!server.teamId || userId === server.ownerId;
  }
  return userMayReauthenticateConnection({
    mcpServer: server,
    userId,
    organizationId,
  });
}

/**
 * Whether a thrown upstream error means the server refused the credential: an
 * HTTP 401 or 403, or an error whose text says so.
 */
function isCredentialRefusal(error: unknown): boolean {
  return (
    error instanceof UnauthorizedError ||
    (error instanceof StreamableHTTPError &&
      (error.code === 401 || error.code === 403)) ||
    isAuthRelatedError(error instanceof Error ? error.message : String(error))
  );
}

function isAuthRelatedToolResult(result: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}): boolean {
  if (!result.isError) {
    return false;
  }

  const contentText = (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  const structuredText = result.structuredContent
    ? JSON.stringify(result.structuredContent)
    : "";
  const metaText = result._meta ? JSON.stringify(result._meta) : "";

  return isOAuthTokenFailureText(
    `${contentText}\n${structuredText}\n${metaText}`,
  );
}

function isOAuthTokenFailureText(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes("invalid_token") ||
    lower.includes("invalid token") ||
    lower.includes("invalid bearer token") ||
    lower.includes("token_expired") ||
    lower.includes("token expired") ||
    lower.includes("expired token") ||
    lower.includes("access token expired") ||
    lower.includes("refresh token expired") ||
    lower.includes("invalid bearer") ||
    lower.includes('bearer realm="') ||
    (lower.includes("www-authenticate") && lower.includes("bearer"))
  );
}

function isHighFrequencyBrowserTool(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return (
    name.includes("browser_take_screenshot") ||
    name.includes("browser_screenshot") ||
    name.includes("browser_tabs") ||
    name.includes("browser_resize")
  );
}

function getSyntheticResourceToolUri(
  meta: Record<string, unknown> | null | undefined,
): string | null {
  const nestedMeta = meta?._meta;
  if (!nestedMeta || typeof nestedMeta !== "object") {
    return null;
  }

  const resourceUri = (nestedMeta as Record<string, unknown>)
    .archestraResourceUri;
  return typeof resourceUri === "string" && resourceUri.length > 0
    ? resourceUri
    : null;
}

function makeSyntheticResourceToolName(uri: string): string {
  const slug = uri
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return `read_resource_${slug || "resource"}`.slice(0, 128);
}

/**
 * Run an upstream request that may outlive the synchronous tool-call timeout
 * (a background task waits up to the task TTL) while checking that the MCP
 * server still answers. Without the check, a reply lost on the way back leaves
 * the call waiting silently for the whole TTL.
 *
 * Once the request has waited the synchronous timeout, ping the server on the
 * same client every half of it. A ping that stays unanswered for that long,
 * or a lost connection, ends the request — so a server that goes silent is
 * noticed within about one synchronous timeout. A server that keeps answering,
 * even with an error, keeps the request alive up to its own timeout.
 */
async function callWhileServerAnswers<T>(params: {
  client: Client;
  timeoutMs: number;
  signal?: AbortSignal;
  request: (signal: AbortSignal | undefined) => Promise<T>;
}): Promise<T> {
  const { client, timeoutMs, signal, request } = params;
  const checkAfterMs = config.mcpGateway.toolCallTimeoutMs;
  // Nothing is scheduled yet, so this path needs no cleanup.
  if (timeoutMs <= checkAfterMs) return request(signal);

  const intervalMs = Math.max(1_000, Math.floor(checkAfterMs / 2));
  const serverStopped = new AbortController();
  const pings = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const check = async () => {
    try {
      await client.ping({ timeout: intervalMs, signal: pings.signal });
    } catch (error) {
      // An error reply (a server that does not implement ping) still proves
      // the server answers; only silence or a lost connection ends the call.
      if (!pings.signal.aborted && !isErrorReply(error, client)) {
        // A connection that closes under the ping fails the ping as well as
        // the call, and the ping can fail first: say the connection closed,
        // not that the server went silent.
        serverStopped.abort(
          new McpServerStoppedError(
            client.transport ? "not_answering" : "connection_closed",
          ),
        );
        return;
      }
    }
    if (!pings.signal.aborted) {
      timer = setTimeout(() => void check(), intervalMs);
    }
  };
  timer = setTimeout(() => void check(), checkAfterMs);

  try {
    return await request(
      signal
        ? AbortSignal.any([signal, serverStopped.signal])
        : serverStopped.signal,
    );
  } catch (error) {
    // The SDK wraps an abort reason in its own timeout error; surface ours.
    throw serverStopped.signal.aborted ? serverStopped.signal.reason : error;
  } finally {
    clearTimeout(timer);
    pings.abort();
  }
}

/** A JSON-RPC error the server sent back, as opposed to one the SDK raised. */
function isErrorReply(error: unknown, client: Client): boolean {
  return (
    error instanceof McpError &&
    error.code !== ErrorCode.RequestTimeout &&
    !isSdkConnectionClosedError(error, client)
  );
}

/**
 * The failures that mean this client can no longer reach its MCP server: the
 * liveness check gave up, or the connection closed under the call.
 */
function asMcpServerStoppedError(
  error: unknown,
  client: Client | undefined,
): McpServerStoppedError | undefined {
  if (error instanceof McpServerStoppedError) return error;
  if (
    isSdkConnectionClosedError(error, client) ||
    // The SDK's Protocol.request() raises this plain Error when the transport
    // is already gone; recheck the text after an SDK upgrade.
    (error instanceof Error && error.message === "Not connected")
  ) {
    return new McpServerStoppedError("connection_closed");
  }
  return undefined;
}

/**
 * Whether the SDK raised this error because the transport closed. The SDK
 * uses -32000 for that, and -32000 is also the first code of the range
 * JSON-RPC leaves to servers, so a server's own error reply can carry it. The
 * code alone therefore says nothing. The SDK drops the client's transport
 * before it raises its error, and gives the error a fixed text. Recheck the
 * text after an SDK upgrade.
 */
function isSdkConnectionClosedError(
  error: unknown,
  client: Client | undefined,
): boolean {
  if (!(error instanceof McpError)) return false;
  if (error.code !== ErrorCode.ConnectionClosed) return false;
  // With the client at hand its transport decides: a server can send these
  // exact words in its own error reply. The text is for a caller that has no
  // client to look at.
  return client !== undefined
    ? !client.transport
    : error.message === SDK_CONNECTION_CLOSED_MESSAGE;
}

/** How long an inspection keeps retrying a local server that refuses to connect. */
const INSPECT_CONNECT_GRACE_MS = 20_000;
const INSPECT_CONNECT_RETRY_DELAY_MS = 1_000;

function throwIfInspectionAborted(abortSignal: AbortSignal | undefined) {
  if (abortSignal?.aborted) throw new Error("The inspection was cancelled");
}

function sleepUnlessAborted(
  ms: number,
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new Error("The inspection was cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("The inspection was cancelled"));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** An inspection could not open its connection; nothing reached the server. */
class InspectionUnreachableError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "InspectionUnreachableError";
  }
}

const SDK_CONNECTION_CLOSED_MESSAGE = `MCP error ${ErrorCode.ConnectionClosed}: Connection closed`;

/**
 * Whether the server answered a request and said it does not serve it, as
 * opposed to the request failing on its way or being turned away: a JSON-RPC
 * error reply, or an HTTP status that turns the method down. A timeout, a lost
 * connection and a status that means "not now" are failures, not answers. A
 * refused credential is not an answer about the method either: the server
 * never looked at the request.
 */
function isServerRefusal(error: unknown): boolean {
  if (error instanceof Error && isAuthRelatedError(error.message)) return false;
  if (error instanceof StreamableHTTPError) {
    const status = error.code;
    return (
      status !== undefined &&
      ((status >= 400 && status < 500) || status === 501) &&
      !TRANSIENT_RESOURCE_HTTP_STATUSES.has(status) &&
      !CREDENTIAL_HTTP_STATUSES.has(status)
    );
  }
  if (isMethodNotFoundError(error)) return true;
  // A JSON-RPC error carries a negative integer code. The two the SDK raises
  // by itself are not the server's answer.
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const { code } = error;
  return (
    typeof code === "number" &&
    Number.isInteger(code) &&
    code < 0 &&
    code !== ErrorCode.RequestTimeout &&
    code !== ErrorCode.ConnectionClosed
  );
}

/** HTTP statuses that turn down who is asking, not what is asked. */
const CREDENTIAL_HTTP_STATUSES = new Set([401, 403, 407]);

function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof Error && error.message.includes("Method not found")) {
    return true;
  }

  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === -32601
  );
}

// Singleton instance
const mcpClient = new McpClient();
export default mcpClient;

/**
 * Format an actionable auth error message that strongly encourages the LLM
 * to display the URL to the user. The wording is intentionally directive
 * so that models reliably surface the link rather than paraphrasing it away.
 */
function formatActionableAuthError(params: {
  title: string;
  detail: string;
  actionLabel: string;
  url: string;
  postAction: string;
}): string {
  return [
    `${params.title}.`,
    "",
    params.detail,
    `To ${params.actionLabel}, visit this URL: ${params.url}`,
    "",
    "IMPORTANT: You MUST display the URL above to the user exactly as shown, in your reply text, never inside a question form. Do NOT omit it or paraphrase it.",
    "",
    params.postAction,
  ].join("\n");
}

/** Merge passthrough headers into target, skipping keys already present (case-insensitive). */
function mergePassthroughHeaders(
  target: Record<string, string>,
  passthrough: Record<string, string> | undefined,
): void {
  if (!passthrough) return;
  const existing = new Set(Object.keys(target).map((k) => k.toLowerCase()));
  for (const [name, value] of Object.entries(passthrough)) {
    if (!existing.has(name.toLowerCase())) {
      target[name] = value;
    }
  }
}

function buildStaticCredentialHeaders(params: {
  catalogItem: InternalMcpCatalog;
  secrets: Record<string, unknown>;
}): Record<string, string> {
  const { catalogItem, secrets } = params;
  const headers: Record<string, string> = {};
  const tokenFieldUsesExplicitHeader = Boolean(
    catalogItem.userConfig?.access_token?.headerName ||
    catalogItem.userConfig?.raw_access_token?.headerName,
  );

  if (!catalogItem.userConfig) {
    return buildDefaultAuthorizationHeaders(headers, secrets);
  }

  for (const [fieldName, config] of Object.entries(catalogItem.userConfig)) {
    if (!config.headerName) {
      continue;
    }

    const secretValue = secrets[fieldName];
    if (typeof secretValue !== "string" || secretValue.length === 0) {
      continue;
    }

    headers[config.headerName] = getStaticCredentialHeaderValue({
      fieldName,
      headerName: config.headerName,
      secretValue,
      valuePrefix: config.valuePrefix,
    });
  }

  if (tokenFieldUsesExplicitHeader) {
    return headers;
  }

  return buildDefaultAuthorizationHeaders(headers, secrets);
}

function usesOAuthClientCredentials(catalogItem: InternalMcpCatalog): boolean {
  return catalogItem.oauthConfig?.grant_type === "client_credentials";
}

function getOptionalSecretString(
  secrets: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = secrets[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasUsableClientCredentialsToken(
  secrets: Record<string, unknown>,
): boolean {
  const accessToken = getOptionalSecretString(secrets, "access_token");
  if (!accessToken) {
    return false;
  }

  const refreshAt = toOptionalTimestamp(secrets.client_credentials_refresh_at);
  if (refreshAt) {
    return Date.now() < refreshAt;
  }

  const expiresAt = toOptionalTimestamp(secrets.client_credentials_expires_at);
  if (expiresAt) {
    return Date.now() + TimeInMs.Minute < expiresAt;
  }

  return false;
}

function buildClientCredentialsTokenTiming(
  accessToken: string,
  expiresIn?: number,
): {
  expiresAt?: number;
  refreshAt: number;
} {
  const now = Date.now();
  const jwtExpiration = getJwtExpirationMs(accessToken);
  if (jwtExpiration && jwtExpiration > now) {
    const lifetimeMs = jwtExpiration - now;
    return {
      expiresAt: jwtExpiration,
      refreshAt: now + Math.max(lifetimeMs / 2, TimeInMs.Minute),
    };
  }

  if (
    typeof expiresIn === "number" &&
    Number.isFinite(expiresIn) &&
    expiresIn > 0
  ) {
    const lifetimeMs = expiresIn * 1000;
    return {
      expiresAt: now + lifetimeMs,
      refreshAt: now + Math.max(lifetimeMs / 2, TimeInMs.Minute),
    };
  }

  return {
    refreshAt: now + CLIENT_CREDENTIALS_FALLBACK_TTL_MS,
  };
}

function toOptionalTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return undefined;
}

function getJwtExpirationMs(token: string): number | undefined {
  const [, payload] = token.split(".");
  if (!payload) {
    return undefined;
  }

  try {
    const normalizedPayload = payload.replace(/-/g, "+").replace(/_/g, "/");
    const paddedPayload =
      normalizedPayload + "=".repeat((4 - (normalizedPayload.length % 4)) % 4);
    const decoded = JSON.parse(
      Buffer.from(paddedPayload, "base64").toString("utf8"),
    ) as { exp?: number };
    if (
      typeof decoded.exp === "number" &&
      Number.isFinite(decoded.exp) &&
      decoded.exp > 0
    ) {
      return decoded.exp * 1000;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

// Whether the caller's own request supplied the upstream authorization header,
// which the transport forwards verbatim (mergePassthroughHeaders only fills
// headers the install itself did not set) — so the call runs as the caller.
function hasPassthroughAuthorizationHeader(
  passthroughHeaders: Record<string, string> | undefined,
): boolean {
  if (!passthroughHeaders) {
    return false;
  }
  return Object.keys(passthroughHeaders).some(
    (name) => name.toLowerCase() === "authorization",
  );
}

function hasStaticAuthorizationCredential(
  secrets: Record<string, unknown>,
): boolean {
  if (
    typeof secrets.access_token === "string" &&
    secrets.access_token.length > 0
  ) {
    return true;
  }

  if (
    typeof secrets.raw_access_token === "string" &&
    secrets.raw_access_token.length > 0
  ) {
    return true;
  }

  return false;
}

/**
 * True when the install's stored static credentials already settle the
 * outbound authorization — either via the canonical token secret fields, or
 * via a custom userConfig field mapped to the `Authorization` header. The
 * external-IdP JWT fallback (end-to-end JWKS pattern) must never fire in that
 * case: it would overwrite a working stored credential with the caller's JWT
 * and the upstream would reject the call.
 */
function staticCredentialsProvideAuthorization(params: {
  catalogItem: InternalMcpCatalog;
  secrets: Record<string, unknown>;
}): boolean {
  if (hasStaticAuthorizationCredential(params.secrets)) {
    return true;
  }

  return Object.keys(buildStaticCredentialHeaders(params)).some(
    (name) => name.toLowerCase() === "authorization",
  );
}

function getStaticCredentialHeaderValue(params: {
  fieldName: string;
  headerName: string;
  secretValue: string;
  valuePrefix?: string;
}): string {
  if (params.valuePrefix) {
    return `${params.valuePrefix}${params.secretValue}`;
  }

  if (
    params.fieldName === "access_token" &&
    params.headerName.toLowerCase() === "authorization"
  ) {
    return `Bearer ${params.secretValue}`;
  }

  return params.secretValue;
}

/**
 * Apply an enterprise-managed credential as the outbound auth header, dropping
 * any `Authorization` the install's own static secrets already contributed.
 *
 * The enterprise exchange is authoritative once it runs, so a leftover
 * `Authorization` from a stale `access_token` must not ride along: when the
 * catalog injects into a custom header the upstream would otherwise receive
 * two credentials and typically authenticate as the stale one.
 */
function applyEnterpriseCredentialHeader(
  headers: Record<string, string>,
  credential: { headerName: string; headerValue: string },
): void {
  if (credential.headerName.toLowerCase() !== "authorization") {
    for (const headerName of Object.keys(headers)) {
      if (headerName.toLowerCase() === "authorization") {
        delete headers[headerName];
      }
    }
  }

  headers[credential.headerName] = credential.headerValue;
}

function mcpClientExtensionCapabilities() {
  return {
    ...MCP_APPS_CLIENT_EXTENSION_CAPABILITIES,
    ...MCP_ENTERPRISE_AUTH_EXTENSION_CAPABILITIES,
    ...MCP_SKILLS_CLIENT_EXTENSION_CAPABILITIES,
  } as const;
}

function resolveContentDisposition(
  options?: ExecuteToolCallForOwnerOptions,
): ToolCallContentDisposition | undefined {
  if (!options?.suppressContentLogging) return undefined;
  return options.encryptedChatAudit
    ? { kind: "encrypt", audit: options.encryptedChatAudit }
    : { kind: "redact" };
}

function buildDefaultAuthorizationHeaders(
  headers: Record<string, string>,
  secrets: Record<string, unknown>,
): Record<string, string> {
  const hasAuthorizationHeader = Object.keys(headers).some(
    (headerName) => headerName.toLowerCase() === "authorization",
  );

  if (
    typeof secrets.access_token === "string" &&
    secrets.access_token.length > 0 &&
    !hasAuthorizationHeader
  ) {
    headers.Authorization = `Bearer ${secrets.access_token}`;
  } else if (
    typeof secrets.raw_access_token === "string" &&
    secrets.raw_access_token.length > 0 &&
    !hasAuthorizationHeader
  ) {
    headers.Authorization = String(secrets.raw_access_token);
  }

  return headers;
}

type ListingServerLookup = {
  userTeamIds: Map<string, Promise<string[]>>;
  byId: ReadonlyMap<string, McpServer>;
  byCatalogId: ReadonlyMap<string, McpServer[]>;
};

/** Index one listing request's installs by id and by catalog. */
function buildListingServerLookup(
  catalogServers: McpServer[],
  pinnedServers: McpServer[],
): ListingServerLookup {
  const byCatalogId = new Map<string, McpServer[]>();
  for (const server of catalogServers) {
    if (!server.catalogId) continue;
    const siblings = byCatalogId.get(server.catalogId) ?? [];
    siblings.push(server);
    byCatalogId.set(server.catalogId, siblings);
  }
  return {
    userTeamIds: new Map(),
    byId: new Map(
      [...catalogServers, ...pinnedServers].map((server) => [
        server.id,
        server,
      ]),
    ),
    byCatalogId,
  };
}

function fingerprintHeaders(headers: Record<string, string>): string {
  const canonicalHeaders = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([left], [right]) => left.localeCompare(right));

  return createHash("sha256")
    .update(JSON.stringify(canonicalHeaders))
    .digest("base64url");
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Who a server that signs in as its caller (AWS IAM, or a Workload
 * Authorization Grant) is called as: the agent making a tool call, or the
 * platform itself when it lists the server's tools.
 */
type AgentSignInIdentity = { agentId: string } | "platform";

/**
 * The agent an AWS IAM server's role is assumed as, or null for the platform.
 * A path that names neither fails closed rather than falling back to the
 * platform's own session.
 */
/**
 * The connection-key part for an AWS IAM server: the owner whose role session
 * signs it, and the signing settings, so an edited role or region never
 * reuses a connection that signs with the old ones.
 */
function awsIamConnectionSegment(params: {
  config: AwsIamMcpAuthConfig;
  ownerKey: string;
}) {
  const { roleArn, region, service, audience } = params.config;
  const settings = createHash("sha256")
    .update(JSON.stringify([roleArn, region, service, audience ?? null]))
    .digest("hex")
    .slice(0, 16);
  return `aws:${params.ownerKey}:${settings}`;
}

/**
 * Who a direct server session to a server that signs in as its caller signs
 * as: the agent that owns it, or the platform for maintenance that only reads
 * what the server advertises. Anything else has no identity, so its transport
 * fails closed.
 */
function agentSignInIdentityFor(options: {
  caller: GatedCaller;
  owner?: ToolOwner;
}): AgentSignInIdentity | undefined {
  if (options.owner?.type === "agent") return { agentId: options.owner.id };
  if (
    options.caller.kind === "internal" &&
    (options.caller.purpose === "tool-discovery" ||
      options.caller.purpose === "skills-discovery")
  ) {
    return "platform";
  }
  return undefined;
}

/**
 * The connection-key part for a Workload Authorization Grant server: the
 * owner whose access token it carries, and the sign-in settings, so an edited
 * authorization server or scope never reuses a connection made with the old
 * ones.
 */
function workloadGrantConnectionSegment(params: {
  config: WorkloadGrantMcpAuthConfig;
  ownerKey: string;
}) {
  const { scopes, authorizationServer } = params.config;
  const settings = createHash("sha256")
    .update(JSON.stringify([scopes ?? null, authorizationServer ?? null]))
    .digest("hex")
    .slice(0, 16);
  return `wag:${params.ownerKey}:${settings}`;
}

/**
 * The agent a server that signs in as the calling agent is called as, or null
 * for the platform. `signIn` names the sign-in for the error.
 */
function requireAgentSignInIdentity(
  identity: AgentSignInIdentity | undefined,
  signIn: string,
) {
  if (!identity) {
    throw new Error(
      `This MCP server signs in with ${signIn} as the calling agent, and this call has no agent.`,
    );
  }
  return identity === "platform" ? null : identity.agentId;
}
// SPDX-SnippetEnd

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * The caller whose connections a call resolved at call time uses. A service
 * account acting on behalf of a person, through an approved delegation that
 * covers this agent, resolves the person's, as if the person had made the
 * call; anything else resolves its own. Asked on every call, so a revoked or
 * paused delegation stops at the next one.
 */
async function delegatedCaller(
  tokenAuth: TargetInstallCaller,
  owner: ToolOwner,
): Promise<TargetInstallCaller> {
  if (
    !tokenAuth.serviceAccountId ||
    !tokenAuth.organizationId ||
    owner.type !== "agent"
  ) {
    return tokenAuth;
  }
  const userId = await resolveDelegatedUserId({
    serviceAccountId: tokenAuth.serviceAccountId,
    agentId: owner.id,
    organizationId: tokenAuth.organizationId,
  });
  return userId
    ? { userId, organizationId: tokenAuth.organizationId }
    : tokenAuth;
}
// SPDX-SnippetEnd
