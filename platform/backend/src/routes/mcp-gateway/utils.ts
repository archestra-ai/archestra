import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  AGENT_TOOL_PREFIX,
  CONNECT_OAUTH_SCOPE,
  ARCHESTRA_MCP_CATALOG_ID,
  ARCHESTRA_TOOL_GROUPS,
  extractMcpExecutedAs,
  getArchestraToolGroupId,
  hasArchestraTokenPrefix,
  isAgentTool,
  isAlwaysExposedArchestraToolShortName,
  isChatImplicitArchestraToolShortName,
  isChatOnlyArchestraToolShortName,
  isImplicitOpenAppaReadToolShortName,
  isRunControlArchestraToolShortName,
  isSkillTool,
  isYellToolShortName,
  MCP_EXECUTED_AS_META_KEY,
  MCP_GATEWAY_OAUTH_SCOPE,
  MCP_OAUTH_CLIENT_REFERENCE_PREFIX,
  OAUTH_TOKEN_ID_PREFIX,
  parseFullToolName,
  platformExecutedAs,
  SELF_FORK_TOOL_NAME,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_LIST_SKILLS_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  YELL_TOOL_SHORT_NAMES,
} from "@archestra/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  type ElicitRequest,
  type ElicitResult,
  ElicitResultSchema,
  ErrorCode,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  type ListToolsResult,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { FastifyRequest } from "fastify";
import { ZodError } from "zod";
import {
  archestraMcpBranding,
  executeArchestraTool,
  filterToolNamesByPermission,
  getAgentTools,
  getArchestraMcpTools,
  getListedAgentTools,
  getSkillDelegationTools,
  loadsSubagentsProgressively,
} from "@/archestra-mcp-server";
import {
  getUnassignedDiscoverableTools,
  resolveDynamicTool,
} from "@/archestra-mcp-server/dynamic-tools";
import {
  catchError,
  errorResult,
  structuredToolErrorResult,
} from "@/archestra-mcp-server/helpers";
import { isOpenappaTool } from "@/archestra-mcp-server/openappa";
import { resolveRunToolTarget } from "@/archestra-mcp-server/run-tool-target";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import { callerOf, canUseAgent } from "@/auth/permission-gated";
import type { RequestLookups } from "@/auth/request-lookups";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { LRUCacheManager } from "@/cache-manager";
import {
  type ArchestraElicitationOutcome,
  ELICITATION_ANSWER_TIMEOUT_MS,
} from "@/clients/chat-mcp-elicitation";
import mcpClient, {
  McpServerStoppedError,
  type TokenAuthContext,
} from "@/clients/mcp-client";
import type { McpElicitationHandler } from "@/clients/mcp-elicitation";
import { BuiltInFileAnswer } from "@/clients/mcp-files/built-in-files";
import {
  holdsFileShapedUpload,
  redactFileShapedData,
  schemaDeclaresFileInput,
  withoutFileArguments,
} from "@/clients/mcp-files/file-input";
import { isToolRejectedForMcpHeaders } from "@/clients/mcp-param-headers";
import config from "@/config";
import logger from "@/logging";
import {
  AgentModel,
  AgentTeamModel,
  InternalMcpCatalogModel,
  McpOauthClientModel,
  McpToolCallModel,
  MemberModel,
  OAuthAccessTokenModel,
  TeamModel,
  ToolModel,
  UserModel,
  UserTokenModel,
} from "@/models";
import { findAgentAccessContextById } from "@/models/agent-access-context";
import ServiceAccountModel, {
  type VerifiedServiceAccountToken,
} from "@/models/service-account";
import { metrics } from "@/observability";
import {
  ATTR_MCP_IS_ERROR_RESULT,
  startActiveMcpSpan,
} from "@/observability/tracing";
import { isOpenappaFailure } from "@/openappa/failure";
import { checkedWithPersonalKey } from "@/openappa/personal-connection";
import { openappaEnabled, openappaYellEnabled } from "@/openappa/service";
import { sanitizeGeminiToolSchema } from "@/routes/proxy/adapters/gemini-schema";
import { isAnyAgentRuntimeBackendDriverEnabled } from "@/services/agent-runtime/backends";
import {
  AGENT_RUNTIME_OAUTH_CLIENT_ID,
  isAgentRunGatewayToken,
} from "@/services/agent-runtime/runtime-contract";
import { callerUsesImplicitLoadBalancedRunStarter } from "@/services/agent-subagent-exclusions";
import {
  agentToolExclusionsService,
  isToolIdentityExcluded,
} from "@/services/agent-tool-exclusions";
import { isAppConnectorAudienceRef } from "@/services/apps/app-connector-resource";
import {
  appLaunchToolDescription,
  appLaunchToolTitle,
  sanitizeAppNameForToolMetadata,
} from "@/services/apps/app-run-link";
import { filterToolsByCallerCatalogAccess } from "@/services/caller-catalog-access";
import { readConfig } from "@/services/config-cache";
import { getGuardrailsDeployment } from "@/services/guardrails-deployment";
import { MCP_RESOURCE_REFERENCE_PREFIX } from "@/services/identity-providers/enterprise-managed/authorization";
import {
  discoverOidcJwksUrl,
  findExternalIdentityProviderById,
} from "@/services/identity-providers/oidc";
import { jwksValidator } from "@/services/jwks-validator";
import { buildKnowledgeSearchInstruction } from "@/services/knowledge-search-instruction";
import { buildKnowledgeSourcesDescription } from "@/services/knowledge-sources-description";
import { listToolsForCaller } from "@/services/mcp-install-tool-descriptions";
import { resolveOauthServiceAccount } from "@/services/oauth-service-account";
import { ResourcePermissions } from "@/services/resource-permissions";
import { buildSkillDiscoveryPreview } from "@/services/skill-discovery-preview";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { verifyServiceAccountBearer } from "@/services/workload-identity/federated-bearer";
import { isPlatformSkillUri } from "@/skills/skill-uri";
import {
  type AgentAccessContext,
  type AgentType,
  agentOwner,
  type CommonToolCall,
  type GatewayAgent,
  type SelectUserToken,
  type ToolExposureMode,
} from "@/types";
import type { A2AOAuthExecution } from "@/types/a2a-actor";
import { ApiError } from "@/types/api";
import { APP_LAUNCH_TOOL_NAME } from "@/types/app";
import { deriveAuthMethod } from "@/utils/auth-method";
import { estimateToolResultContentLength } from "@/utils/tool-result-preview";
import {
  answerBuiltInUploadRequest,
  createBuiltInFiles,
  inputResponsesBeforeUpload,
  redactBuiltInFileArguments,
} from "./built-in-files";
import { cursorFormSchema } from "./cursor-forms";
import { GatewayFileCall } from "./files";
import { grokCanonicalToolName, grokToolName } from "./grok-tool-names";
import {
  buildInputRequiredResult,
  clientSupportsInputRequest,
  deriveStatePrincipal,
  encodeRequestState,
  GATEWAY_INPUT_REQUEST_KEY,
  InputRequiredSignal,
  type InputResponses,
  isInputRequiredSignal,
  MAX_INPUT_ROUNDS,
} from "./mrtr";
import {
  buildGatewayInstructions,
  buildGatewayServerCapabilities,
  buildPrivateListCacheHint,
  isResourceUnavailableError,
  MCP_CLIENT_CAPABILITIES_META_KEY,
  RESOURCE_NOT_FOUND_ERROR_CODE,
  withCompleteResultEnvelope,
  withPrivateCacheHint,
} from "./protocol";
import { recoverExpiredAuthWithUrlElicitation } from "./reauth-elicitation";
import { trackRunToolActivity } from "./run-activity";
import { serveSkillResource } from "./skills";
import {
  clientDeclaredTasks,
  runToolCallMaybeTask,
  TASK_TTL_MS,
} from "./tasks";
import { refuseUndeclaredMcpToolCall } from "./undeclared-tool-call";
import { FILE_UPLOAD_STATE_TTL_MS, readFilesDeclaration } from "./upload-store";

export { deriveAuthMethod };

/**
 * Token authentication result
 */
export interface TokenAuthResult {
  tokenId: string;
  teamId: string | null;
  isOrganizationToken: boolean;
  /** Organization ID the token belongs to */
  organizationId: string;
  /** True if this is a personal user token */
  isUserToken?: boolean;
  /** User ID for user tokens */
  userId?: string;
  /** True if authenticated via external IdP JWKS */
  isExternalIdp?: boolean;
  /** Raw JWT token for propagation to underlying MCP servers */
  rawToken?: string;
  /** OAuth client the caller signed in with, for OAuth tokens */
  oauthClientId?: string;
  serviceAccountId?: string;
}

/**
 * Why gateway authentication failed, so a caller can act on the answer instead
 * of guessing at a blanket "invalid token".
 *
 * OAuth reports `no_gateway_access` only after token validity, expiry,
 * revocation, audience and scope checks succeed.
 * For external JWTs, disclosure depends on signature verification first:
 * `no_email_claim`, `unknown_user`, `not_org_member` and
 * `no_gateway_access` are reached only by a caller holding a token this
 * organization's own IdP signed — already inside the trust boundary — so naming
 * the configuration problem tells them nothing they could not already learn.
 * `idp_not_linked` / `idp_misconfigured` are decided before any signature check
 * but reveal only that a gateway is (not) set up for JWKS, never anything about
 * a user. Everything decided by the signature check itself — bad signature,
 * expiry, issuer or audience mismatch — collapses into `invalid_token`, since
 * distinguishing those would help tune a forgery.
 */
export type GatewayAuthFailureReason =
  | "invalid_token"
  | "idp_not_linked"
  | "idp_misconfigured"
  | "no_email_claim"
  | "unknown_user"
  | "not_org_member"
  | "no_gateway_access"
  | "account_deactivated";

/** Outcome of gateway authentication: a result, or the reason there isn't one. */
export type GatewayAuthOutcome =
  | { result: TokenAuthResult; reason: null }
  | { result: null; reason: GatewayAuthFailureReason };

/**
 * Client-facing explanation for a failed gateway authentication. Kept next to
 * {@link GatewayAuthFailureReason} so the disclosure rules and the wording that
 * implements them stay in one place.
 */
export function describeGatewayAuthFailure(
  reason: GatewayAuthFailureReason,
): string {
  switch (reason) {
    case "idp_not_linked":
      return `Invalid token for this profile. This gateway has no Identity Provider linked, so it cannot accept an external IdP JWT — link one to the gateway, or authenticate with an ${archestraMcpBranding.appName} token or OAuth. A workload's own OIDC token works only when exactly one service account's federated credential trusts it.`;
    case "idp_misconfigured":
      return "Invalid token for this profile. The gateway's Identity Provider cannot be used to validate JWTs: it must be an OIDC provider with a client ID and a discoverable JWKS endpoint.";
    case "no_email_claim":
      return "Token validated, but it carries no email claim. Set the Identity Provider's Email Claim attribute mapping to the claim holding the email (IdPs that namespace custom claims do not populate the standard `email` claim).";
    case "unknown_user":
      return `Token validated, but its email does not match any ${archestraMcpBranding.appName} user.`;
    case "not_org_member":
      return "Token validated, but its user is not a member of this gateway's organization.";
    case "account_deactivated":
      return "Token validated, but its user was deactivated in the identity provider and cannot use the gateway.";
    case "no_gateway_access":
      return "Token validated, but the caller does not have access to this gateway. Ask an administrator to grant gateway access.";
    case "invalid_token":
      return "Invalid token for this profile";
  }
}

export type AgentInfo = {
  name: string;
  id: string;
  agentType?: AgentType;
  labels?: Array<{ key: string; value: string }>;
  passthroughHeaders?: string[] | null;
};

type TokenHashes = {
  cacheKey: string;
  oauthTokenHash: string;
};

type ResolvedArchestraToken =
  | { type: "user"; token: SelectUserToken }
  | {
      type: "serviceAccount";
      token: NonNullable<
        Awaited<ReturnType<typeof ServiceAccountModel.verifyToken>>
      >["token"];
      serviceAccount: NonNullable<
        Awaited<ReturnType<typeof ServiceAccountModel.verifyToken>>
      >["serviceAccount"];
    };

const TOKEN_AUTH_CACHE_TTL_MS = 30_000;
const TOKEN_AUTH_CACHE_MAX_ENTRIES = 1_000;
const tokenAuthCache = new LRUCacheManager<TokenAuthResult | null>({
  maxSize: TOKEN_AUTH_CACHE_MAX_ENTRIES,
  defaultTtl: TOKEN_AUTH_CACHE_TTL_MS,
});

/** Runtime tools are advertised only while Guardrails v2 is active. */
const APPA_IMPLICIT_TOOL_SHORT_NAMES: ReadonlySet<string> = new Set([
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
]);

/**
 * `_meta` key a client that defers tools to a tool search (Claude Code) reads
 * to declare a tool inline instead of behind the search.
 */
const ANTHROPIC_ALWAYS_LOAD_META_KEY = "anthropic/alwaysLoad";

/**
 * OpenAPPA's session tools: the notice and control tools of a remedy, ask_user
 * for a remedy that needs a person, the peer inbox, and yell. A tool the
 * request does not declare is one the proxy cannot verify, and a session must
 * not have to search for the tools that explain a block, so these are declared
 * from the first request. The policy tools stay behind the search: only a
 * session that configures the policy uses them.
 */
const ALWAYS_LOADED_SHORT_NAMES: ReadonlySet<string> = new Set([
  ...APPA_IMPLICIT_TOOL_SHORT_NAMES,
  TOOL_ASK_USER_SHORT_NAME,
  ...YELL_TOOL_SHORT_NAMES,
]);

/** Build the exact caller-scoped gateway tools/list surface without logging a request. */
export async function buildAgentMcpToolList(params: {
  agent: GatewayAgent;
  tokenAuth?: Pick<
    TokenAuthContext,
    "userId" | "organizationId" | "isSessionAuth" | "serviceAccountId"
  > &
    Partial<
      Pick<
        TokenAuthContext,
        | "tokenId"
        | "teamId"
        | "isOrganizationToken"
        | "isUserToken"
        | "isExternalIdp"
        | "oauthClientId"
        | "oauthExecution"
      >
    >;
  lookups?: RequestLookups;
  /**
   * Whether tools that take files (`x-mcp-file`) are listed as they are.
   * Only a client of the File Uploads extension can fill such an argument,
   * so for any other, which is the default, another server's file tool is
   * left out and a built-in tool is shown without its file argument.
   */
  includeFileTools?: boolean;
}): Promise<{
  tools: McpListTool[];
  unattestedTools: McpListTool[];
  catalogIdsByName: Map<string, string | null>;
}> {
  const { agent, tokenAuth } = params;
  const agentId = agent.id;
  // The principal tools/call executes as: a service account (bare or behind an
  // OAuth client) acts under its synthetic user id. Every caller-scoped part of
  // this list must use it too, or the list hides what the call would allow.
  const callerUserId = tokenAuth?.serviceAccountId
    ? serviceAccountUserId(tokenAuth.serviceAccountId)
    : tokenAuth?.userId;
  // Create a map of Archestra tool names to their titles
  // This is needed because the database schema doesn't include a title field
  const archestraTools = getArchestraMcpTools();
  const archestraToolTitles = new Map(
    archestraTools.map((tool: Tool) => [tool.name, tool.title]),
  );
  // First match wins, as the `.find` it replaces: the branded list is rebuilt
  // per call, so building it once per request is what keeps this cheap.
  const archestraToolsByName = new Map(
    dedupeToolsByName(archestraTools).map((tool) => [tool.name, tool]),
  );

  // Get MCP tools (from connected MCP servers + Archestra built-in tools)
  // Excludes proxy-discovered tools
  // Fetch fresh on every request to ensure we get newly assigned tools
  // Per-agent exclusions (Auto-tool mode): excluded assigned tools must not
  // be advertised, and their catalogs must not be named in the search_tools
  // description built below. Every built-in except the search_tools/run_tool
  // meta tools (rejected at write time) is a valid exclusion target — this
  // filter runs BEFORE filterExposedTools, so an excluded always-exposed
  // built-in is dropped here and never re-admitted below. Empty (no-op)
  // unless the agent's accessAllTools setting is on.
  const { tools: agentMcpTools, exclusionSets } =
    await agentToolExclusionsService.getFilteredMcpToolsByAgent(
      agentId,
      undefined,
      params.lookups && agent,
    );
  // Assigned tools whose MCP server the calling user cannot see are not
  // theirs to use (tools/call refuses them too); dropping them here also
  // keeps their catalogs out of the search_tools description below.
  const fetchedMcpTools = await filterToolsByCallerCatalogAccess(
    agentMcpTools,
    {
      userId: callerUserId,
      organizationId: agent.organizationId,
      lookups: params.lookups,
    },
  );

  // SEP-2243: a tool definition with an invalid x-mcp-header annotation must
  // be excluded from tools/list (with a warning), so one malformed upstream
  // definition cannot poison the rest of the list.
  //
  // Each tool is then described the way the installation its tools/call would
  // run through describes it, not as whichever installation synced last, and
  // left out when that installation does not offer it.
  const mcpTools = await listToolsForCaller({
    tools: fetchedMcpTools.filter(
      (tool) =>
        !isToolRejectedForMcpHeaders({
          toolName: tool.name,
          inputSchema: tool.parameters,
        }) &&
        // A built-in tool's file argument is optional: it is shown without
        // it below. Another server's file tool is listed only to file
        // clients, as that server itself lists it.
        (params.includeFileTools ||
          tool.catalogId === ARCHESTRA_MCP_CATALOG_ID ||
          !schemaDeclaresFileInput(tool.parameters)),
    ),
    agentId,
    tokenAuth,
  });

  // A tools/list is served to one of two surfaces, and the whole gateway/chat
  // difference lives in this policy. An internal chat (agentType "agent") is
  // host and server both: it mounts an app from the tool RESULT — render_app
  // for owned apps, run_tool for any UI tool — resolving the `ui://` resource
  // from its own catalog, so it advertises render_app and NO UI-providing tool,
  // keeping the list compact. An external MCP client on any other surface
  // (mcp_gateway, legacy profile) renders from a discovery-time tool
  // DEFINITION (per the MCP Apps extension), so it must advertise the
  // UI-providing tools the agent ASSIGNS — and drops the chat-only built-ins,
  // which no-op for it. Both flags are independently motivated; they coincide
  // on agentType, the surface signal this codebase keys on throughout.
  //
  // Neither surface widens this list with the tools Auto mode can reach
  // DYNAMICALLY: that set is the caller's whole accessible corpus, which
  // grows without bound (every Archestra App contributes a `__open` launch
  // tool), so advertising it is exactly the context-window cost Auto mode
  // exists to avoid. Dynamically-reached tools are found with search_tools
  // and dispatched with run_tool, whose result still carries the tool's
  // `ui://` pointer for a host that renders from results.
  const surface =
    agent.agentType === "agent"
      ? { advertiseUiTools: false, keepChatOnlyTools: true }
      : { advertiseUiTools: true, keepChatOnlyTools: false };

  // Progressively loaded subagents are reached through search_tools/run_tool
  // like progressively loaded tools, so those two are listed for either.
  const subagentsProgressive = loadsSubagentsProgressively(agent);
  const implicitMetaTools =
    agent.toolExposureMode === "search_and_run_only" || subagentsProgressive
      ? getImplicitArchestraMetaTools(archestraTools)
      : [];

  // Delegation tools resolve through the Auto/Custom subagent seam, not the
  // assigned-rows query: Auto mode synthesizes caller-scoped tools that have
  // no agent_tools rows at all, and exclusions/user access apply in both
  // modes. Drop the raw delegation rows and splice in the resolved surface so
  // the gateway advertises the same delegation set the dispatch path accepts.
  // With progressive subagent loading that surface is the caller's fork at
  // most: the rest is found with search_tools, and is not read here at all.
  const disallowOAuthApp = Boolean(
    tokenAuth?.oauthExecution ||
    (tokenAuth?.oauthClientId && !tokenAuth.isUserToken),
  );
  // Compact external gateways expose skill delegation through search/run only.
  const resolveSkillDelegations =
    agent.toolExposureMode !== "search_and_run_only" ||
    agent.agentType === "agent";
  const [delegationTools, skillDelegationTools] = await Promise.all([
    getListedAgentTools({
      agentId,
      organizationId: agent.organizationId,
      userId: callerUserId,
      lookups: params.lookups,
      disallowOAuthApp,
      caller: agent,
    }),
    // Agent-designated skills surface as skill__<slug> delegation tools,
    // resolved per calling user with the same env/access symmetry.
    resolveSkillDelegations
      ? getSkillDelegationTools({
          agentId,
          organizationId: agent.organizationId,
          userId: tokenAuth?.userId,
          lookups: params.lookups,
        })
      : [],
  ]);
  const includeImplicitStartAgentRun =
    await callerUsesImplicitLoadBalancedRunStarter({
      agent,
      actorUserId: callerUserId,
      exclusionSets,
      lookups: params.lookups,
      disallowOAuthApp,
    });
  const implicitTaskStarterTools = includeImplicitStartAgentRun
    ? getImplicitStartAgentRunTools(archestraTools)
    : [];
  // An internal chat whose subagents are loaded progressively can still
  // delegate to them, so it keeps its run controls without listing any.
  const hasTaskStarter =
    includeImplicitStartAgentRun ||
    delegationTools.length > 0 ||
    (subagentsProgressive && agent.agentType === "agent") ||
    mcpTools.some(
      (tool) =>
        archestraMcpBranding.getToolShortName(tool.name) ===
        TOOL_START_AGENT_RUN_SHORT_NAME,
    );
  // A session can arrive from another client even if this gateway cannot
  // start work. Advertise lifecycle controls for runtime handoffs and dynamic
  // delegation; handlers still enforce actor ownership and RBAC.
  const implicitTaskControlTools =
    isAnyAgentRuntimeBackendDriverEnabled() || hasTaskStarter
      ? getImplicitTaskControlTools(archestraTools)
      : [];
  // A thrown switch read must fail the list, not look like the switch is off.
  const deployment = await getGuardrailsDeployment();
  const remediesActive = deployment.active;
  const implicitOpenAppaTools = archestraTools.filter((tool) => {
    const shortName = archestraMcpBranding.getToolShortName(tool.name);
    if (APPA_IMPLICIT_TOOL_SHORT_NAMES.has(shortName ?? "")) {
      return remediesActive;
    }
    return isYellToolShortName(shortName) && openappaYellEnabled();
  });
  const includeImplicitPolicyReads =
    !isAgentRunGatewayToken(tokenAuth) || agent.accessAllTools;
  const implicitPolicyTools =
    openappaEnabled() && includeImplicitPolicyReads
      ? archestraTools.filter(
          (tool) =>
            isImplicitOpenAppaReadToolShortName(
              archestraMcpBranding.getToolShortName(tool.name),
            ) &&
            !isToolIdentityExcluded(
              { catalogId: ARCHESTRA_MCP_CATALOG_ID, name: tool.name },
              exclusionSets,
            ),
        )
      : [];
  const implicitAskUserTools = getImplicitAskUserTools(archestraTools);
  // Every internal chat has its chat-implicit built-ins, which have no rows to
  // assign; an external gateway never lists them.
  const implicitChatTools =
    agent.agentType === "agent"
      ? archestraTools.filter((tool) =>
          isChatImplicitArchestraToolShortName(
            archestraMcpBranding.getToolShortName(tool.name),
          ),
        )
      : [];
  const candidateTools = dedupeToolsByName(
    [
      ...mcpTools.filter(
        (tool) => !tool.delegateToAgentId && !tool.delegateToA2aConnectionId,
      ),
      ...implicitMetaTools.map(asBuiltInTool),
      ...implicitTaskStarterTools.map(asBuiltInTool),
      ...implicitTaskControlTools.map(asBuiltInTool),
      ...implicitOpenAppaTools.map(asBuiltInTool),
      ...implicitPolicyTools.map(asBuiltInTool),
      ...implicitAskUserTools.map(asBuiltInTool),
      ...implicitChatTools.map(asBuiltInTool),
      ...[...delegationTools, ...skillDelegationTools].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        meta: {
          annotations: (tool.annotations ?? {}) as Record<string, unknown>,
          _meta: tool._meta,
        },
        delegation: true,
      })),
    ].map((tool) => toMcpListTool(tool, archestraToolsByName)),
  );

  // Filter Archestra tools based on user RBAC permissions
  const permittedNames = await filterToolNamesByPermission(
    candidateTools.map((t) => t.name),
    callerUserId,
    tokenAuth?.organizationId,
    params.lookups,
  );
  const exposureFiltered = filterExposedTools({
    toolExposureMode: agent.toolExposureMode ?? "full",
    internalChat: agent.agentType === "agent",
    advertiseUiResourceTools: surface.advertiseUiTools,
    autoToolMode: agent.accessAllTools,
    subagentsProgressive,
    tools: candidateTools.filter((t) => permittedNames.has(t.name)),
  });
  const permittedTools = surface.keepChatOnlyTools
    ? exposureFiltered
    : exposureFiltered.filter((tool) => {
        // A null short name is not an Archestra built-in at all, so it is
        // never one of the chat-only ones.
        const shortName = archestraMcpBranding.getToolShortName(tool.name);
        return !isChatOnlyArchestraToolShortName(shortName);
      });

  // Resolve the backing catalogs of the advertised tools once: their names
  // feed both the search_tools description and the app launch-tool title and
  // description below. Only assigned tools can be advertised, so only their
  // catalogs are needed here; buildSearchToolsDescription fetches the
  // catalogs of the dynamically discoverable tools it names itself.
  const catalogsById = await InternalMcpCatalogModel.getByIds([
    ...new Set(
      mcpTools
        .map((tool) => tool.catalogId)
        .filter(
          (id): id is string => Boolean(id) && id !== ARCHESTRA_MCP_CATALOG_ID,
        ),
    ),
  ]);

  // An app's launch tool keeps its unique slug `name` for invocation, but a
  // gateway client should show a human label and description. Both derive from
  // the backing catalog name (kept in lockstep with the app) so they never go
  // stale and are sanitized regardless of the stored value. `appLaunchCatalog`
  // is the single gate: the catalog only when this row IS the app's `__open`
  // launch tool, so a non-launch tool that ever shares an app catalog is never
  // mislabeled. Non-app tools keep their existing title/description.
  const appLaunchCatalog = (
    catalogId: string | null | undefined,
    toolName: string,
  ) => {
    const catalog = catalogId ? catalogsById.get(catalogId) : undefined;
    return catalog?.serverType === "app" &&
      ToolModel.unslugifyName(toolName) === APP_LAUNCH_TOOL_NAME
      ? catalog
      : undefined;
  };
  const appLaunchTitle = (
    catalogId: string | null | undefined,
    toolName: string,
  ): string | undefined => {
    const catalog = appLaunchCatalog(catalogId, toolName);
    return catalog ? appLaunchToolTitle(catalog.name) : undefined;
  };
  const appLaunchDescription = (
    catalogId: string | null | undefined,
    toolName: string,
  ): string | undefined => {
    const catalog = appLaunchCatalog(catalogId, toolName);
    return catalog ? appLaunchToolDescription(catalog.name) : undefined;
  };

  // Dynamically enrich the knowledge sources tool description with the
  // agent's actual knowledge base names and connector types, and the
  // search_tools description with the servers in its search space. The
  // latter involves resolving the dynamically discoverable tool space, so
  // skip it when search_tools is not in the advertised list anyway ("full"
  // exposure mode hides the meta tools).
  const advertisesSearchTools = permittedTools.some(
    (tool) =>
      archestraMcpBranding.getToolShortName(tool.name) ===
      TOOL_SEARCH_TOOLS_SHORT_NAME,
  );
  const listSkillsName = archestraMcpBranding.getToolName(
    TOOL_LIST_SKILLS_SHORT_NAME,
  );
  const subagentSearchHint =
    advertisesSearchTools && subagentsProgressive
      ? await buildSubagentSearchHint({
          agent,
          // The assigned rows are already in hand, so an agent with no Manual
          // subagent pays nothing to learn there is none to name.
          hasAssignedSubagents: mcpTools.some(
            (tool) => tool.delegateToAgentId || tool.delegateToA2aConnectionId,
          ),
          userId: callerUserId,
          lookups: params.lookups,
          disallowOAuthApp,
        })
      : null;
  const [kbToolDescription, searchToolsDescription, skillPreview] =
    await Promise.all([
      // Only the query_knowledge_sources entry reads this description.
      permittedTools.some(
        (tool) =>
          archestraMcpBranding.getToolShortName(tool.name) ===
          TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
      )
        ? buildKnowledgeSourcesDescription(
            agentId,
            tokenAuth?.organizationId
              ? {
                  userId: callerUserId,
                  oauthClientId: tokenAuth.oauthClientId,
                  organizationId: tokenAuth.organizationId,
                }
              : undefined,
            params.lookups,
          )
        : null,
      advertisesSearchTools
        ? buildSearchToolsDescription({
            archestraTools,
            mcpTools,
            advertisedToolNames: permittedTools.map((tool) => tool.name),
            availableBuiltInToolNames: candidateTools
              .filter((tool) => tool.builtIn && permittedNames.has(tool.name))
              .map((tool) => tool.name),
            agentId,
            userId: callerUserId,
            oauthClientId: tokenAuth?.oauthClientId,
            organizationId: tokenAuth?.organizationId,
            prefetchedCatalogs: catalogsById,
            lookups: params.lookups,
            subagentSearchHint,
          })
        : null,
      permittedTools.some((tool) => tool.name === listSkillsName) &&
      tokenAuth?.organizationId
        ? buildSkillDiscoveryPreview({
            agentId,
            organizationId: tokenAuth.organizationId,
            userId: tokenAuth.userId,
            lookups: params.lookups,
          })
        : null,
    ]);

  const toolsList: McpListTool[] = permittedTools
    .filter(
      (tool) =>
        archestraMcpBranding.getToolShortName(tool.name) !==
          TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME || kbToolDescription !== null,
    )
    .map(({ name, description, parameters, meta, catalogId }) => ({
      name,
      title:
        archestraToolTitles.get(name) ||
        appLaunchTitle(catalogId, name) ||
        name,
      description:
        name === listSkillsName && skillPreview
          ? `${description ?? ""}\n\n${skillPreview}`
          : name ===
                archestraMcpBranding.getToolName(
                  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
                ) && kbToolDescription
            ? kbToolDescription
            : name ===
                  archestraMcpBranding.getToolName(
                    TOOL_SEARCH_TOOLS_SHORT_NAME,
                  ) && searchToolsDescription
              ? searchToolsDescription
              : (appLaunchDescription(catalogId, name) ??
                description ??
                undefined),
      inputSchema: params.includeFileTools
        ? parameters
        : withoutFileArguments(parameters),
      ...advertisedOutputSchema(meta?.outputSchema),
      annotations: meta?.annotations || {},
      _meta: ALWAYS_LOADED_SHORT_NAMES.has(
        archestraMcpBranding.getToolShortName(name) ?? "",
      )
        ? { ...meta?._meta, [ANTHROPIC_ALWAYS_LOAD_META_KEY]: true }
        : meta?._meta || {},
    }));
  // Names are unique after dedupe, so the name keys each tool's provenance.
  const builtInToolNames = new Set(
    permittedTools.filter((tool) => tool.builtIn).map((tool) => tool.name),
  );

  // Attest each served tool so the LLM proxy can identify gateway tools
  // regardless of client labels.
  // The marker is placed in the description because clients forward descriptions
  // unchanged to model providers.
  // Minting is deterministic to preserve prompt and client caches.
  // Browser surfaces using session auth do not forward tools through the proxy
  // and do not receive markers.
  const servedTools = tokenAuth?.isSessionAuth
    ? toolsList
    : toolsList.map((tool) => ({
        ...tool,
        description: attestToolDescription({
          organizationId: agent.organizationId,
          gatewayId: agent.id,
          advertisedName: tool.name,
          kind: builtInToolNames.has(tool.name) ? "b" : "t",
          description: tool.description,
        }),
      }));

  // SEP-2549 freshness hints. Always private: this list is filtered per
  // caller, so it must never be shared across users by an intermediary.
  // Deterministic order: the revision asks servers to return tools stably so
  // client-side caching and LLM prompt caches can actually hit. Without it
  // the caller's freshness hint advertises a list that reshuffles.
  servedTools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    tools: servedTools,
    unattestedTools: toolsList,
    catalogIdsByName: new Map(
      permittedTools.map((tool) => [
        tool.name,
        tool.catalogId ?? (tool.builtIn ? ARCHESTRA_MCP_CATALOG_ID : null),
      ]),
    ),
  };
}

/**
 * Creates an MCP server for the given agent.
 */
export async function createAgentServer(params: {
  grokToolNames?: boolean;
  /** The client is Cursor, whose forms label a checkbox by its description. */
  cursorForms?: boolean;
  openappaSession?: import("@/openappa/service").OpenAppaSession;
  /** External JSON-RPC execution identity, scoped by native remedy receipts. */
  currentToolCallId?: string;
  agentId: string;
  tokenAuth?: TokenAuthContext;
  runId?: string;
  /** This request's lookups; only for a server that serves one request. */
  lookups?: RequestLookups;
  /**
   * Answers the client supplied on an MRTR retry, keyed as they were issued.
   * Absent on a first attempt, which is what makes the gateway elicit.
   */
  mrtr?: {
    enabled: boolean;
    inputResponses?: InputResponses;
    clientCapabilities?: unknown;
    /** Rounds already spent, read from a verified requestState. */
    round?: number;
    /** Files extension: the upload session a verified requestState resumes. */
    uploadSessionId?: string;
  };
}): Promise<{ server: McpServer; agent: AgentInfo }> {
  const { agentId, tokenAuth, runId, mrtr } = params;
  const mrtrEnabled = mrtr?.enabled === true;

  /**
   * Stamp an ordinary result. Deliberately not applied to the MRTR
   * InputRequiredResult, which carries `input_required` instead.
   */
  const complete = <T extends object>(result: T): T =>
    withCompleteResultEnvelope(result, {
      name: `archestra-agent-${agentId}`,
      version: config.api.version,
    });

  // Slim lookup: this runs on every stateless gateway request, and the tool
  // handlers below only read scalar agent config plus labels — never the
  // tools/teams/knowledge/connector hydration `findById` performs.
  const agent = params.lookups
    ? await params.lookups.gatewayAgent(agentId)
    : await AgentModel.findGatewayAgentById(agentId);
  if (!agent) throw new Error(`Agent not found: ${agentId}`);

  const mcpServer = new McpServer(
    {
      name: `archestra-agent-${agentId}`,
      version: config.api.version,
    },
    {
      // The legacy revision's capability set: `initialize` is only ever
      // answered for 2025-11-25-and-older clients, which have no notification
      // channel, so `tools.listChanged` stays false here. `server/discover`
      // deliberately passes the negotiated revision instead and may advertise
      // `tools.listChanged: true`, backed by `subscriptions/listen`.
      capabilities: buildGatewayServerCapabilities(),
      instructions: buildGatewayInstructions(agent.description),
      jsonSchemaValidator: lazyJsonSchemaValidator(),
    },
  );
  const { server } = mcpServer;

  // Fetch the agent's teams and the calling user's teams (with labels) for
  // trace span team attributes.
  const { userId, organizationId } = tokenAuth ?? {};
  const [teams, userTeams] = await Promise.all([
    readConfig(`agent-team-labels\0${agentId}`, () =>
      AgentTeamModel.getTeamLabelInfoForAgent(agentId),
    ),
    userId && organizationId
      ? readConfig(`user-team-labels\0${organizationId}\0${userId}`, () =>
          TeamModel.getTeamLabelInfoForUser({ userId, organizationId }),
        )
      : [],
  ]);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const startedAt = Date.now();
    const { tools, unattestedTools } = await buildAgentMcpToolList({
      agent,
      tokenAuth,
      lookups: params.lookups,
      // The extension exists only in 2026-07-28, where each request declares it.
      includeFileTools:
        mrtrEnabled && readFilesDeclaration(mrtr?.clientCapabilities) !== null,
    });
    // Log tools/list request
    try {
      await McpToolCallModel.create({
        agentId,
        mcpServerName: "mcp-gateway",
        method: "tools/list",
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCall: null,
        // oxlint-disable-next-line typescript/no-explicit-any -- toolResult structure varies by method type
        toolResult: { tools: unattestedTools } as any,
        userId: tokenAuth?.userId ?? null,
        runId: runId ?? null,
        authMethod: deriveAuthMethod(tokenAuth) ?? null,
        oauthClientId: tokenAuth?.oauthClientId ?? null,
        serviceAccountId: tokenAuth?.serviceAccountId ?? null,
        source: tokenAuth?.source ?? null,
      });
      logger.info(
        { agentId, toolsCount: tools.length },
        "Saved tools/list request",
      );
    } catch (dbError) {
      logger.warn({ err: dbError }, "Failed to persist tools/list request:");
    }

    return complete({
      tools: params.grokToolNames
        ? tools.map((tool) => ({ ...tool, name: grokToolName(tool.name) }))
        : tools,
      ...buildPrivateListCacheHint(),
    });
  });

  server.setRequestHandler(
    ReadResourceRequestSchema,
    async ({ params: { uri } }) => {
      logger.info(
        { agentId, uri },
        "MCP gateway read resource request received",
      );

      // Skills (SEP-2640) are resolved by this platform, never proxied by
      // URI: its own skills from its database, and the upstream skills a
      // gateway republishes (skill://archestra/mcp/...) through the one
      // installation the publication names, verified against the digests the
      // gateway listed. This is the one part of the skills surface that is
      // an ordinary SDK request — the extension's own methods are intercepted
      // at the route in index.ts — so the branch lives here. The whole
      // skill://archestra authority is reserved in every state: with the
      // skill unexposed or the URI malformed, it answers not-found rather
      // than falling
      // through, so an upstream server can never serve its own bytes under
      // the platform's prefix. Within the namespace an unexposed skill and a
      // nonexistent one still answer identically.
      if (isPlatformSkillUri(uri)) {
        let skillResource: Awaited<ReturnType<typeof serveSkillResource>>;
        try {
          skillResource = await serveSkillResource({
            uri,
            agentId,
            callerUserId: tokenAuth?.userId ?? null,
            tokenAuth,
          });
        } catch (error) {
          logger.error(
            {
              agentId,
              uri,
              error: error instanceof Error ? error.message : "Unknown error",
            },
            "Skill resource read failed",
          );
          throw { code: -32603, message: "Resource read failed" };
        }
        if (skillResource && "error" in skillResource) {
          throw skillResource.error;
        }
        if (skillResource) {
          return complete(withPrivateCacheHint(skillResource));
        }
        // The current revision's code for a missing resource: SEP-2164 retired
        // the MCP-specific -32002 in favor of JSON-RPC's Invalid Params, and
        // SEP-2640 pins unknown skill resources to the same code. Every reason
        // for not-found — unexposed, deleted, never existed, malformed — still
        // answers the same way, so the surface stays unprobeable.
        throw {
          code: RESOURCE_NOT_FOUND_ERROR_CODE,
          message: `Resource not found: ${uri}`,
          data: { uri },
        };
      }

      try {
        const result = await mcpClient.readResource(uri, agentId, tokenAuth);
        logger.info(
          { agentId, uri, resultType: typeof result },
          "Resource read successful",
        );
        return complete(withPrivateCacheHint(result));
      } catch (error) {
        // A third-party tool can advertise a `ui://` UI resource whose upstream
        // server does not actually implement `resources/read` (returning -32601
        // Method not found) or has no such resource. That is an expected upstream
        // limitation, not a platform fault — the client degrades to the plain
        // tool result — so log it at a lower severity to avoid flooding error
        // logs. Genuine failures still log at error.
        const message =
          error instanceof Error ? error.message : "Unknown error";
        const logContext = {
          agentId,
          uri,
          error: message,
          stack: error instanceof Error ? error.stack : undefined,
        };
        if (isUnavailableResourceError(error)) {
          logger.info(logContext, "Resource read unavailable (upstream)");
        } else {
          logger.error(logContext, "Resource read failed");
        }
        throw {
          code: -32603,
          message: "Resource read failed",
          data: message,
        };
      }
    },
  );

  // SEP-1865: resources/list, resources/templates/list, prompts/list
  // Proxy to all upstream MCP servers connected to this agent and aggregate results.
  // Each carries SEP-2549 cache hints, always private: these aggregate upstream
  // servers reached with the caller's own credentials, so results differ per
  // caller and must not be shared by an intermediary.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return complete(
      withPrivateCacheHint(await mcpClient.listResources(agentId, tokenAuth)),
    );
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    return complete(
      withPrivateCacheHint(
        await mcpClient.listResourceTemplates(agentId, tokenAuth),
      ),
    );
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return complete(
      withPrivateCacheHint(await mcpClient.listPrompts(agentId, tokenAuth)),
    );
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name: wireName, arguments: args } = request.params;
    const name = params.grokToolNames
      ? grokCanonicalToolName(wireName)
      : wireName;
    if (!name)
      throw { code: -32602, message: "Unknown Grok gateway tool name" };

    // Tasks extension (io.modelcontextprotocol/tasks): an eligible call —
    // the client declared the extension in this request's _meta — races the
    // sync threshold and detaches into a durable background task when it
    // outlives it. Everything below (dispatch, policies, envelope, metrics,
    // persistence) runs identically either way; only who is waiting for the
    // outcome changes. The first leg of a call that needs files uploaded
    // stays synchronous: its upload request must reach a caller who is still
    // waiting (File Uploads), and a detached task has none.
    const taskEligible =
      mrtrEnabled &&
      clientDeclaredTasks({ params: request.params }) &&
      !(mrtr?.uploadSessionId === undefined && holdsFileShapedUpload(args));

    // A connection that needs signing in again is offered to the person as a
    // link their client opens, then the call re-runs (see reauth-elicitation).
    const reauthExtra = {
      sendRequest: (...args: Parameters<typeof extra.sendRequest>) =>
        extra.sendRequest(...args),
      signal: extra?.signal,
      // Straight onto this call's stream: the SDK checks the capability
      // against an `initialize` this per-request Server never saw, while
      // recoverExpiredAuthWithUrlElicitation has already checked it.
      sendNotification: async (notification: {
        method: "notifications/elicitation/complete";
        params: { elicitationId: string };
      }) => {
        await mcpServer.server.transport?.send(
          { jsonrpc: "2.0", ...notification },
          { relatedRequestId: extra.requestId },
        );
      },
    };

    // Who this call's requestState is bound to.
    const callPrincipal = deriveStatePrincipal({
      userId: tokenAuth?.userId,
      tokenId: tokenAuth?.tokenId,
      organizationId: tokenAuth?.organizationId,
    });

    const executeCallToolRequest = async (
      taskAbortSignal: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      const startTime = Date.now();
      const mcpServerName = parseFullToolName(name).serverName ?? "unknown";

      // Resolve user identity for OTEL span attributes
      let mcpUser: {
        id: string;
        email?: string;
        name?: string;
      } | null = null;
      if (tokenAuth?.userId) {
        const userId = tokenAuth.userId;
        mcpUser = await readConfig(`span-user\0${userId}`, async () => {
          const user = await UserModel.getById(userId);
          return user && { id: user.id, email: user.email, name: user.name };
        });
      }

      try {
        // Check if this is an Archestra tool or a delegation tool (agent or
        // skill delegation — both dispatch through executeArchestraTool)
        const isArchestraTool = archestraMcpBranding.isToolName(name);
        const isAgentDelegationTool = isAgentTool(name);
        const isSkillDelegationTool = isSkillTool(name);

        // An all-tools agent's dynamically-accessible tools are not advertised
        // by tools/list (see the surface policy above), but a caller that knows
        // a name — from search_tools, or from a definition it cached before —
        // may still call one directly rather than through run_tool. Two
        // gates on this path only know assigned tools and must be told about
        // the dynamic resolution, exactly as run_tool's own dispatch does
        // (archestra-mcp-server/run-tool.ts): the undeclared-tool refusal
        // (which otherwise refuses the unassigned name as "disabled"), and
        // executeToolCallForOwner (which only accepts an unassigned tool via a
        // pre-resolved availableTool). A no-op for assigned tools.
        //
        // Fetch the agent's assigned names once (all-tools agents only): they
        // gate the dynamic lookup — an already-assigned name is reachable
        // without it, so skip the heavier resolveDynamicTool — and feed the
        // undeclared-tool refusal below, so neither path re-queries
        // assignments.
        const assignedToolNames =
          !isArchestraTool &&
          !isAgentDelegationTool &&
          !isSkillDelegationTool &&
          agent.accessAllTools &&
          tokenAuth?.userId &&
          tokenAuth.organizationId
            ? await ToolModel.getAssignedToolNames(agent.id)
            : null;
        const dynamicTool =
          assignedToolNames &&
          !assignedToolNames.has(name) &&
          tokenAuth?.userId &&
          tokenAuth.organizationId
            ? await resolveDynamicTool({
                toolName: name,
                agentId,
                userId: tokenAuth.userId,
                organizationId: tokenAuth.organizationId,
              })
            : null;
        // Direct-call availability stays limited to the UI-providing subset.
        // Accepting those is not a widening — Auto mode already grants the
        // caller dynamic access and run_tool would dispatch the same tool under
        // the same guardrails — and it keeps an MCP Apps host working when it
        // calls a launch tool by a name it already holds. A non-UI dynamic tool
        // stays behind search_tools/run_tool: resolving it here would silently
        // make every hidden tool name directly executable.
        const availableTool =
          dynamicTool && providesUiResource(dynamicTool)
            ? dynamicTool
            : undefined;

        // Tool assignment applies to every caller, including a verified
        // connection-setup session.
        const undeclaredRefusal = await refuseUndeclaredMcpToolCall({
          agentId: agent.id,
          toolName: name,
          ...(assignedToolNames && {
            enabledToolNames: availableTool
              ? new Set([...assignedToolNames, name])
              : assignedToolNames,
          }),
        });
        if (undeclaredRefusal) {
          // Carry the machine-readable tool_state error alongside the prose
          // (in _meta + structuredContent) so MCP clients render the refusal
          // structurally instead of scraping the text.
          const blockedResult = structuredToolErrorResult({
            error: undeclaredRefusal.error,
            text: undeclaredRefusal.message,
          });

          // Blocked calls are still tool calls: report metrics and persist them
          // (isError) so they show up in the MCP gateway logs and dashboards
          // rather than vanishing before any recording.
          const durationSeconds = (Date.now() - startTime) / 1000;
          metrics.mcp.reportMcpToolCall({
            agentId: agent.id,
            agentName: agent.name,
            agentType: agent.agentType ?? null,
            mcpServerName,
            toolName: name,
            durationSeconds,
            isError: true,
            agentLabels: agent.labels,
            requestSizeBytes: args ? JSON.stringify(args).length : undefined,
          });

          try {
            await McpToolCallModel.create({
              agentId,
              mcpServerName,
              method: "tools/call",
              durationMs: Math.max(0, Math.round(durationSeconds * 1000)),
              toolCall: {
                id: `blocked-${Date.now()}`,
                name,
                arguments: redactBuiltInFileArguments(name, args ?? {}),
              },
              toolResult: blockedResult,
              userId: tokenAuth?.userId ?? null,
              runId: runId ?? null,
              sessionId: tokenAuth?.llmSessionId ?? null,
              llmToolCallId: tokenAuth?.llmToolCallId ?? null,
              authMethod: deriveAuthMethod(tokenAuth) ?? null,
              oauthClientId: tokenAuth?.oauthClientId ?? null,
              serviceAccountId: tokenAuth?.serviceAccountId ?? null,
              source: tokenAuth?.source ?? null,
            });
          } catch (dbError) {
            logger.info(
              { err: dbError },
              "Failed to persist blocked tool call",
            );
          }

          return blockedResult;
        }

        if (isArchestraTool || isAgentDelegationTool || isSkillDelegationTool) {
          logger.info(
            {
              agentId,
              toolName: name,
              toolType: isAgentDelegationTool
                ? "agent-delegation"
                : isSkillDelegationTool
                  ? "skill-delegation"
                  : "archestra",
            },
            isAgentDelegationTool || isSkillDelegationTool
              ? "Delegation tool call received"
              : "Archestra MCP tool call received",
          );

          // File Uploads: input the caller gave before an upload request
          // is kept with the upload, so the retry after it is not asked again.
          const restoredInput = mrtr?.uploadSessionId
            ? await inputResponsesBeforeUpload(mrtr.uploadSessionId)
            : undefined;
          const builtInMrtr = restoredInput
            ? {
                ...mrtr,
                inputResponses: { ...restoredInput, ...mrtr?.inputResponses },
              }
            : mrtr;
          const recordedArgs = redactBuiltInFileArguments(name, args ?? {});
          const builtInFiles = createBuiltInFiles({
            agentId,
            wireName,
            principal: callPrincipal,
            declaration: mrtrEnabled
              ? readFilesDeclaration(mrtr?.clientCapabilities)
              : null,
            uploadSessionId: mrtr?.uploadSessionId,
          });

          // Handle Archestra and agent delegation tools directly
          const response = await builtInFiles.run(() =>
            startActiveMcpSpan({
              toolName: name,
              mcpServerName,
              agent,
              teams,
              userTeams,
              agentType: agent.agentType,
              toolCallId: `archestra-${Date.now()}`,
              toolArgs: recordedArgs,
              user: mcpUser,
              callback: async (span) => {
                const runArchestraTool = () =>
                  executeArchestraTool(name, args, {
                    mcpGatewayCall: true,
                    openappaSession: params.openappaSession,
                    currentToolCallId: params.currentToolCallId,
                    agent: { id: agent.id, name: agent.name },
                    agentId: agent.id,
                    userId: tokenAuth?.serviceAccountId
                      ? serviceAccountUserId(tokenAuth.serviceAccountId)
                      : tokenAuth?.userId,
                    organizationId: tokenAuth?.organizationId,
                    tokenAuth,
                    ...(runId ? { runId } : {}),
                    mrtr: {
                      enabled: mrtrEnabled,
                      inputResponses: builtInMrtr?.inputResponses,
                      clientCapabilities: mrtr?.clientCapabilities,
                      round: mrtr?.round,
                    },
                    files: builtInFiles,
                    inspectableReviewForm: params.cursorForms === true,
                    // run_tool's upstream call relays the server's questions
                    // to this client, as a direct call does.
                    upstreamElicitation: {
                      createHandler: ({ toolName }) =>
                        createGatewayUpstreamElicitationHandler({
                          extra,
                          mrtr: builtInMrtr,
                          mrtrEnabled,
                          agentId,
                          toolName,
                        }),
                    },
                    elicitation: {
                      elicit: createGatewayUserElicit({
                        extra,
                        mrtr: builtInMrtr,
                        mrtrEnabled,
                        cursorForms: params.cursorForms === true,
                        agentId,
                        toolName: name,
                        requestMeta: request.params._meta as
                          | Record<string, unknown>
                          | undefined,
                      }),
                    },
                  });
                // run_tool reaches upstream servers, so its call can fail on an
                // expired connection just like a direct one.
                const result = await recoverExpiredAuthWithUrlElicitation({
                  result: await runArchestraTool(),
                  clientCapabilities: mrtr?.clientCapabilities,
                  mrtrEnabled,
                  inputResponses: mrtr?.inputResponses,
                  extra: reauthExtra,
                  rerun: runArchestraTool,
                  agentId,
                  toolName: name,
                });
                span.setAttribute(
                  ATTR_MCP_IS_ERROR_RESULT,
                  result.isError ?? false,
                );
                return result;
              },
            }),
          );

          const durationSeconds = (Date.now() - startTime) / 1000;
          metrics.mcp.reportMcpToolCall({
            agentId: agent.id,
            agentName: agent.name,
            agentType: agent.agentType ?? null,
            mcpServerName,
            toolName: name,
            durationSeconds,
            isError: response.isError ?? false,
            agentLabels: agent.labels,
            requestSizeBytes: args ? JSON.stringify(args).length : undefined,
            responseSizeBytes: response.content
              ? JSON.stringify(response.content).length
              : undefined,
          });

          logger.info(
            {
              agentId,
              toolName: name,
            },
            isAgentDelegationTool
              ? "Agent delegation tool call completed"
              : "Archestra MCP tool call completed",
          );

          // `run_tool` dispatches reach a real server, and that call already
          // named the connection that served it — keep it. Anything else here
          // Archestra ran itself, with the caller's permissions, so the log and
          // the client still learn who it ran for.
          const archestraResult = {
            ...response,
            _meta: {
              ...(response._meta as Record<string, unknown> | undefined),
              [MCP_EXECUTED_AS_META_KEY]:
                extractMcpExecutedAs(response) ??
                platformExecutedAs(tokenAuth?.userId),
            },
          };

          // Persist archestra/agent delegation tool call to database
          try {
            await McpToolCallModel.create({
              agentId,
              mcpServerName: archestraMcpBranding.serverName,
              method: "tools/call",
              durationMs: Math.max(0, Math.round(durationSeconds * 1000)),
              toolCall: {
                id: `archestra-${Date.now()}`,
                name,
                arguments: recordedArgs,
              },
              toolResult: archestraResult,
              userId: tokenAuth?.userId ?? null,
              runId: runId ?? null,
              sessionId: tokenAuth?.llmSessionId ?? null,
              llmToolCallId: tokenAuth?.llmToolCallId ?? null,
              authMethod: deriveAuthMethod(tokenAuth) ?? null,
              oauthClientId: tokenAuth?.oauthClientId ?? null,
              serviceAccountId: tokenAuth?.serviceAccountId ?? null,
              source: tokenAuth?.source ?? null,
            });
          } catch (dbError) {
            logger.info(
              { err: dbError },
              "Failed to persist archestra tool call",
            );
          }

          // A 2026-07-28 client rejects a result without `resultType`.
          return complete(archestraResult);
        }

        logger.info(
          {
            agentId,
            toolName: name,
            argumentKeys: args ? Object.keys(args) : [],
            argumentsSize: JSON.stringify(args || {}).length,
          },
          "MCP gateway tool call received",
        );

        // Generate a unique ID for this tool call
        const toolCallId = `mcp-call-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

        // Create CommonToolCall for McpClient
        const toolCall: CommonToolCall = {
          id: toolCallId,
          name,
          arguments: args || {},
        };

        // Files extension: a call to a tool that takes files is made by the
        // file call itself (see files.ts), which may answer with an upload
        // request or a protocol error instead of a tool result.
        const fileCall = new GatewayFileCall({
          agentId,
          toolName: name,
          wireName,
          principal: deriveStatePrincipal({
            userId: tokenAuth?.userId,
            tokenId: tokenAuth?.tokenId,
            organizationId: tokenAuth?.organizationId,
          }),
          args: args ?? {},
          declaration: mrtrEnabled
            ? readFilesDeclaration(mrtr?.clientCapabilities)
            : null,
          uploadSessionId: mrtr?.uploadSessionId,
        });

        // Execute the tool call via McpClient with tracing
        const result = await startActiveMcpSpan({
          toolName: name,
          mcpServerName,
          agent,
          teams,
          userTeams,
          agentType: agent.agentType,
          toolCallId,
          toolArgs: args && redactFileShapedData(args),
          user: mcpUser,
          callback: async (span) => {
            const runUpstream = () =>
              mcpClient.executeToolCallForOwner(
                toolCall,
                agentOwner(agentId),
                tokenAuth,
                {
                  availableTool,
                  upstreamHttpFor: fileCall.planFor,
                  // Tasks: tasks/cancel on this replica aborts the gateway-side
                  // await; whether the upstream stops working is up to the
                  // upstream (stateless HTTP servers run on — see tasks.ts).
                  abortSignal: taskAbortSignal,
                  // A call that may detach is bounded by the task TTL, not the
                  // synchronous patience window (see mcp-client).
                  ...(taskEligible ? { upstreamTimeoutMs: TASK_TTL_MS } : {}),
                  elicitationHandler: createGatewayUpstreamElicitationHandler({
                    extra,
                    mrtr,
                    mrtrEnabled,
                    agentId,
                    toolName: name,
                  }),
                },
              );
            const r = await recoverExpiredAuthWithUrlElicitation({
              result: await runUpstream(),
              clientCapabilities: mrtr?.clientCapabilities,
              mrtrEnabled,
              inputResponses: mrtr?.inputResponses,
              extra: reauthExtra,
              rerun: runUpstream,
              agentId,
              toolName: name,
            });
            span.setAttribute(ATTR_MCP_IS_ERROR_RESULT, r.isError ?? false);
            return r;
          },
        });

        // Not a tool result: the caller uploads and retries, or the call
        // fails at the protocol level. Neither is a finished tool call.
        if (fileCall.interim?.kind === "upload_required") {
          return fileCall.interim.result;
        }
        if (fileCall.interim?.kind === "error") {
          throw fileCall.interim.error;
        }

        const durationSeconds = (Date.now() - startTime) / 1000;
        metrics.mcp.reportMcpToolCall({
          agentId: agent.id,
          agentName: agent.name,
          agentType: agent.agentType ?? null,
          mcpServerName,
          toolName: name,
          durationSeconds,
          isError: result.isError ?? false,
          agentLabels: agent.labels,
          requestSizeBytes: args ? JSON.stringify(args).length : undefined,
          responseSizeBytes: result.content
            ? JSON.stringify(result.content).length
            : undefined,
        });

        const contentLength = estimateToolResultContentLength(result.content);
        logger.info(
          {
            agentId,
            toolName: name,
            resultContentLength: contentLength.length,
            resultContentLengthEstimated: contentLength.isEstimated,
            isError: result.isError,
          },
          result.isError
            ? "MCP gateway tool call completed with error result"
            : "MCP gateway tool call completed",
        );

        // Transform CommonToolResult to MCP response format
        // When isError is true, we still return the content so the LLM can see
        // the error message and potentially try a different approach
        return complete({
          content: Array.isArray(result.content)
            ? result.content
            : [{ type: "text", text: JSON.stringify(result.content) }],
          isError: result.isError,
          _meta: result._meta,
          structuredContent: result.structuredContent,
        });
      } catch (error) {
        // File Uploads: a built-in tool asked for a file, or refused one in a
        // way that is a protocol error. Neither is a failed tool call.
        if (error instanceof BuiltInFileAnswer) {
          if (error.answer.kind === "error") throw error.answer.error;
          return answerBuiltInUploadRequest({
            answer: error.answer,
            agentId,
            wireName,
            args: args ?? {},
            principal: callPrincipal,
            uploadSessionId: mrtr?.uploadSessionId,
            inputResponses: mrtr?.inputResponses,
          });
        }
        // MRTR: not a failure. The call needs input the gateway does not have,
        // so it answers with an InputRequiredResult and the client retries the
        // whole call with the answer attached. Handled before the metrics below
        // so it is not counted as an errored tool call.
        if (isInputRequiredSignal(error)) {
          if (
            !clientSupportsInputRequest({
              clientCapabilities: mrtr?.clientCapabilities,
              request: error.request,
            })
          ) {
            // Asking a client for something it never declared is forbidden, and
            // it could not answer anyway — fail with a result the model can act
            // on rather than eliciting into the void.
            return structuredToolErrorResult({
              error: {
                type: "generic",
                message: `This tool needs ${error.request.method}, which this client does not support.`,
              },
            });
          }

          const nextRound = (mrtr?.round ?? 0) + 1;
          if (nextRound > MAX_INPUT_ROUNDS) {
            // Each round re-runs the tool from the top, so an upstream that
            // keeps asking would re-execute its side effects once per round
            // and prompt the user indefinitely. Stop rather than loop.
            logger.warn(
              { agentId, toolName: name, rounds: nextRound },
              "MCP tool exceeded the input-round cap; refusing to elicit again",
            );
            return structuredToolErrorResult({
              error: {
                type: "generic",
                message: `This tool asked for input more than ${MAX_INPUT_ROUNDS} times without completing.`,
              },
            });
          }

          return buildInputRequiredResult({
            inputRequests: { [error.key]: error.request },
            requestState: encodeRequestState({
              round: nextRound,
              principal: deriveStatePrincipal({
                userId: tokenAuth?.userId,
                tokenId: tokenAuth?.tokenId,
                organizationId: tokenAuth?.organizationId,
              }),
              method: "tools/call",
              // The client retries the name it was advertised. Grok's wire
              // name is decoded above only for dispatch; binding state to
              // that canonical name would reject its unchanged retry.
              requestParams: { name: wireName, arguments: args ?? {} },
              keys: [error.key],
              // An upload this call already made stays with it.
              ...(mrtr?.uploadSessionId !== undefined && {
                uploadSessionId: mrtr.uploadSessionId,
                ttlMs: FILE_UPLOAD_STATE_TTL_MS,
              }),
            }),
          });
        }

        const durationSeconds = (Date.now() - startTime) / 1000;
        metrics.mcp.reportMcpToolCall({
          agentId: agent.id,
          agentName: agent.name,
          agentType: agent.agentType ?? null,
          mcpServerName,
          toolName: name,
          durationSeconds,
          isError: true,
          agentLabels: agent.labels,
          requestSizeBytes: args ? JSON.stringify(args).length : undefined,
        });

        // Liveness failures carry authored text and must settle detached tasks
        // as failed rather than as completed error results.
        if (error instanceof McpServerStoppedError) throw error;

        if (
          error instanceof McpError ||
          (typeof error === "object" &&
            error !== null &&
            Object.getPrototypeOf(error) === Object.prototype &&
            "code" in error &&
            Number.isSafeInteger(error.code) &&
            "message" in error &&
            typeof error.message === "string")
        ) {
          throw error; // Re-throw JSON-RPC errors
        }

        if (error instanceof ApiError && error.statusCode < 500) {
          logger.warn({ err: error }, "MCP tool execution refused");
          return errorResult(error.message);
        }
        // Classification already kept the runtime's detail out of the message.
        if (isOpenappaFailure(error)) return errorResult(error.message);
        // Custom validation messages and paths can contain submitted secrets.
        if (error instanceof ZodError) {
          logger.warn({ err: error }, "MCP tool arguments failed validation");
          return errorResult("Invalid tool arguments");
        }
        return catchError(error, "executing tool");
      }
    };

    return runToolCallMaybeTask({
      eligible: taskEligible,
      agentId,
      principal: deriveStatePrincipal({
        userId: tokenAuth?.userId,
        tokenId: tokenAuth?.tokenId,
        organizationId: tokenAuth?.organizationId,
      }),
      toolName: name,
      // A server that acts for one person can ask them a question during the
      // call, and Guardrails reads the result with the call, not in a later
      // notice. Such a call answers its caller however long it takes.
      mayDetach: async () => {
        const organizationId = tokenAuth?.organizationId;
        const target = resolveRunToolTarget({ toolName: name, args }).toolName;
        const catalogId =
          organizationId && (await ToolModel.findByName(target))?.catalogId;
        return (
          !catalogId ||
          !(await checkedWithPersonalKey({ organizationId, catalogId }))
        );
      },
      // All results must include `resultType`.
      // Clients using protocol 2026-07-28 reject results without this property.
      // `InputRequiredResult` includes its own `resultType`.
      execute: async (signal) => {
        const result = await withoutPlatformErrorEnvelopeForSchemaTool({
          result: await trackRunToolActivity({
            tokenAuth,
            agentId,
            toolName: name,
            input: args,
            execute: () => executeCallToolRequest(signal),
          }),
          agentId,
          toolName: name,
        });
        return "resultType" in result ? result : complete(result);
      },
    });
  });

  logger.info({ agentId }, "MCP server instance created");
  return { server: mcpServer, agent };
}

/**
 * Create a stateless transport for a request
 * Each request gets a fresh transport with no session persistence
 */
export function createStatelessTransport(
  agentId: string,
  options?: { sseResponse?: boolean },
): StreamableHTTPServerTransport {
  logger.info({ agentId }, "Creating stateless transport instance");

  // Create transport in stateless mode (no session persistence).
  // JSON responses are the default: single request/response pairs stay plain
  // JSON for simple clients. A client that declares a server-initiated
  // capability (elicitation, sampling, ...) gets SSE instead — in
  // enableJsonResponse mode the SDK transport has no channel for a mid-call
  // server-initiated request and silently drops it.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // Stateless mode - no sessions
    enableJsonResponse: options?.sseResponse !== true,
  });

  logger.info({ agentId }, "Stateless transport instance created");
  return transport;
}

/**
 * Hono's Node adapter drains unread request bodies by calling
 * `request.socket.destroySoon()`. Fastify inject uses a socket-like test object
 * without that legacy method, so provide the method only when the socket lacks it.
 */
export function ensureRequestSocketDestroySoon(request: IncomingMessage): void {
  const socket = request.socket as
    | (IncomingMessage["socket"] & {
        destroySoon?: () => void;
        end?: () => void;
      })
    | undefined;

  if (!socket || typeof socket.destroySoon === "function") {
    return;
  }

  socket.destroySoon = () => {
    if (typeof socket.destroy === "function") {
      socket.destroy();
      return;
    }

    socket.end?.();
  };
}

/**
 * Extract bearer token from Authorization header
 * Returns the token string if valid, null otherwise
 */
export function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization as string | undefined;
  if (!authHeader) {
    return null;
  }

  const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  return tokenMatch?.[1] ?? null;
}

/**
 * Extract profile ID from URL path and token from Authorization header.
 * URL format: /v1/mcp/:profileId (accepts both UUID and slug)
 */
export async function extractProfileIdAndTokenFromRequest(
  request: FastifyRequest,
): Promise<{ profileId: string; token: string } | null> {
  const token = extractBearerToken(request);
  if (!token) {
    return null;
  }

  // Extract profile ID or slug from URL path (last segment)
  const idOrSlug = request.url.split("/").at(-1)?.split("?")[0];
  if (!idOrSlug) {
    return null;
  }

  const profileId = await AgentModel.resolveIdFromIdOrSlug(idOrSlug);
  return profileId ? { profileId, token } : null;
}

/**
 * Extract headers from an incoming request that match the gateway's passthrough allowlist.
 * Returns a map of header name → value, or undefined if none matched.
 */
export function extractPassthroughHeaders(
  allowlist: string[] | null | undefined,
  requestHeaders: Record<string, string | string[] | undefined>,
): Record<string, string> | undefined {
  if (!allowlist || allowlist.length === 0) {
    return undefined;
  }
  const extracted: Record<string, string> = {};
  for (const headerName of allowlist) {
    // A runtime binding authenticates only to this platform, never to an MCP server.
    if (headerName.toLowerCase() === "x-archestra-runtime-binding") continue;
    const value = requestHeaders[headerName.toLowerCase()];
    if (typeof value === "string") {
      extracted[headerName] = value;
    } else if (Array.isArray(value)) {
      extracted[headerName] = value.join(", ");
    }
  }
  return Object.keys(extracted).length > 0 ? extracted : undefined;
}

/**
 * Validate a user token for a specific profile
 * Returns token auth info if valid, null otherwise
 *
 * Validates that:
 * 1. The token is valid (exists and matches)
 * 2. The profile is accessible via this token:
 *    - User has mcpGateway:admin permission (can access all gateways), OR
 *    - User is a member of at least one team that the profile is assigned to
 */
export async function validateUserToken(
  profileId: string,
  tokenValue: string,
  agentAccessContext?: AgentAccessContext | null,
): Promise<TokenAuthResult | null> {
  // Validate the token itself
  const token = await UserTokenModel.validateToken(tokenValue);
  if (!token) {
    logger.debug(
      { profileId, tokenPrefix: tokenValue.substring(0, 14) },
      "validateUserToken: token not found in user_token table",
    );
    return null;
  }

  return validateResolvedUserToken({
    profileId,
    token,
    agentAccessContext,
  });
}

async function validateResolvedUserToken(params: {
  profileId: string;
  token: SelectUserToken;
  agentAccessContext?: AgentAccessContext | null;
  lookups?: RequestLookups;
}): Promise<TokenAuthResult | null> {
  const { profileId, token, agentAccessContext, lookups } = params;

  // Check if user has MCP gateway admin permission (can access all gateways)
  const isGatewayAdmin = await ResourcePermissions.allows({
    userId: token.userId,
    organizationId: token.organizationId,
    resource: "mcpGateway",
    scope: "*",
    action: "update",
    lookups,
  });

  // Non-admin: user can access profile if it's teamless (org-wide) or shares a team
  if (
    !(await AgentTeamModel.userHasAgentAccess({
      userId: token.userId,
      agentId: profileId,
      isAgentAdmin: isGatewayAdmin,
      agentAccessContext: agentAccessContext,
      action: "use",
      lookups,
    }))
  ) {
    logger.warn(
      { profileId, userId: token.userId },
      "Profile not accessible via user token (missing use permission)",
    );
    return null;
  }

  return {
    tokenId: token.id,
    teamId: null, // User tokens aren't scoped to a single team
    isOrganizationToken: false,
    organizationId: token.organizationId,
    isUserToken: true,
    userId: token.userId,
  };
}

export type { A2AOAuthExecution } from "@/types/a2a-actor";

export async function authorizeA2AOAuthExecution(params: {
  agentId: string;
  organizationId: string;
  execution: A2AOAuthExecution;
}): Promise<TokenAuthResult> {
  const { execution } = params;
  const hash = execution.tokenId.startsWith(OAUTH_TOKEN_ID_PREFIX)
    ? await OAuthAccessTokenModel.getTokenHashById(
        execution.tokenId.slice(OAUTH_TOKEN_ID_PREFIX.length),
      )
    : undefined;
  const result = hash
    ? await validateOAuthTokenByHash({
        profileId: params.agentId,
        oauthTokenHash: hash,
        requiredOAuthScope: "a2a",
      })
    : null;
  if (
    !result ||
    result.isUserToken ||
    result.oauthClientId !== execution.clientId ||
    result.serviceAccountId !== execution.serviceAccountId ||
    result.organizationId !== params.organizationId ||
    !(await canUseAgent(params.agentId, callerOf(result)))
  ) {
    throw new Error("OAuth application is no longer authorized for this agent");
  }
  return result;
}

/**
 * Validate an OAuth access token for a specific profile.
 * Looks up the token by its SHA-256 hash in the oauth_access_token table
 * (matching better-auth's hashed token storage), then checks user access.
 *
 * Returns token auth info if valid, null otherwise.
 */
export async function validateOAuthToken(params: {
  profileId: string;
  tokenValue: string;
}): Promise<TokenAuthResult | null>;
export async function validateOAuthToken(
  profileId: string,
  tokenValue: string,
): Promise<TokenAuthResult | null>;
export async function validateOAuthToken(
  profileIdOrParams:
    | string
    | {
        profileId: string;
        tokenValue: string;
      },
  tokenValueArg?: string,
): Promise<TokenAuthResult | null> {
  const profileId =
    typeof profileIdOrParams === "string"
      ? profileIdOrParams
      : profileIdOrParams.profileId;
  const tokenValue =
    typeof profileIdOrParams === "string"
      ? tokenValueArg
      : profileIdOrParams.tokenValue;

  if (!tokenValue) {
    return null;
  }

  const oauthTokenHash = buildOAuthTokenHash(tokenValue);
  return validateOAuthTokenByHash({ profileId, oauthTokenHash });
}

type OAuthTokenValidationParams = {
  profileId: string;
  oauthTokenHash: string;
  agentAccessContext?: AgentAccessContext | null;
  lookups?: RequestLookups;
  requiredOAuthScope?: "mcp" | "a2a";
};

async function validateOAuthTokenByHash(
  params: OAuthTokenValidationParams,
): Promise<TokenAuthResult | null> {
  return (await authenticateOAuthTokenByHash(params)).result;
}

async function authenticateOAuthTokenByHash(
  params: OAuthTokenValidationParams,
): Promise<GatewayAuthOutcome> {
  try {
    const agent =
      params.agentAccessContext ??
      (await findAgentAccessContextById(params.profileId));
    if (!agent) {
      return { result: null, reason: "invalid_token" };
    }

    // Look up the hashed token via the model
    const accessToken = await OAuthAccessTokenModel.getByTokenHash(
      params.oauthTokenHash,
    );

    if (!accessToken) {
      return { result: null, reason: "invalid_token" };
    }

    // Check if associated refresh token has been revoked
    if (accessToken.refreshTokenRevoked) {
      logger.debug(
        { profileId: params.profileId },
        "validateOAuthToken: associated refresh token is revoked",
      );
      return { result: null, reason: "invalid_token" };
    }

    // Check token expiry
    if (accessToken.expiresAt < new Date()) {
      logger.debug(
        { profileId: params.profileId },
        "validateOAuthToken: token expired",
      );
      return { result: null, reason: "invalid_token" };
    }

    if (accessToken.scopes?.includes(CONNECT_OAUTH_SCOPE)) {
      return { result: null, reason: "invalid_token" };
    }

    if (
      accessToken.referenceId?.startsWith(MCP_RESOURCE_REFERENCE_PREFIX) &&
      accessToken.referenceId !==
        `${MCP_RESOURCE_REFERENCE_PREFIX}${params.profileId}`
    ) {
      logger.warn(
        {
          profileId: params.profileId,
          tokenReferenceId: accessToken.referenceId,
        },
        "validateOAuthToken: token is bound to a different MCP resource",
      );
      return { result: null, reason: "invalid_token" };
    }

    // A token audience-bound to a shareable-App connector is valid only at that
    // connector, never at the MCP gateway — reject it before the user-access
    // branch would otherwise accept it on team membership alone.
    if (isAppConnectorAudienceRef(accessToken.referenceId)) {
      logger.warn(
        { profileId: params.profileId },
        "validateOAuthToken: rejecting an app-connector-bound token at the MCP gateway",
      );
      return { result: null, reason: "invalid_token" };
    }

    // Application (client_credentials) tokens minted for an MCP OAuth client
    // carry no acting user. Authorize them against the client's allowed gateways
    // instead of a user's team membership.
    if (
      accessToken.referenceId?.startsWith(MCP_OAUTH_CLIENT_REFERENCE_PREFIX) ||
      accessToken.referenceId?.startsWith(OAUTH_CLIENT_REFERENCE_PREFIX)
    ) {
      return await validateMcpClientAccessToken({
        accessToken,
        profileId: params.profileId,
        organizationId: agent.organizationId,
        requiredScope: params.requiredOAuthScope ?? MCP_GATEWAY_OAUTH_SCOPE,
      });
    }

    const managedClient = await ManagedOauthClientModel.findByClientId(
      accessToken.clientId,
    );
    const requiredScope = params.requiredOAuthScope ?? MCP_GATEWAY_OAUTH_SCOPE;
    if (
      managedClient &&
      (managedClient.disabled ||
        !managedClient.scopes.includes(requiredScope) ||
        !accessToken.scopes?.includes(requiredScope))
    )
      return { result: null, reason: "invalid_token" };
    if (!managedClient && !accessToken.scopes?.includes(requiredScope))
      return { result: null, reason: "invalid_token" };
    const userId = accessToken.userId;
    if (!userId) {
      return { result: null, reason: "invalid_token" };
    }
    const organizationId = agent.organizationId;
    const member = params.lookups
      ? await params.lookups.membership({ userId, organizationId })
      : await MemberModel.getByUserId(userId, organizationId);
    if (!member) return { result: null, reason: "invalid_token" };

    // Check if user has MCP gateway admin permission (can access all gateways)
    const isGatewayAdmin = await ResourcePermissions.allows({
      userId: userId,
      organizationId: organizationId,
      resource: "mcpGateway",
      scope: "*",
      action: "update",
      lookups: params.lookups,
    });

    // Non-admin access has two additive sources:
    //   1. the user's own RBAC (profile is teamless/org-wide or shares a team), or
    //   2. an admin-controlled grant on the authorization_code MCP OAuth client
    //      that minted this token — its allowedGatewayIds may grant access to
    //      gateways the user could not otherwise reach (e.g. a gateway reachable
    //      only through a specific pre-registered app).
    const hasRbacAccess = await AgentTeamModel.userHasAgentAccess({
      userId: userId,
      agentId: params.profileId,
      isAgentAdmin: isGatewayAdmin,
      agentAccessContext: agent,
      action: "use",
      lookups: params.lookups,
    });
    const hasClientGrant =
      hasRbacAccess || !accessToken.clientId
        ? false
        : await mcpOauthClientGrantsGatewayAccess({
            clientId: accessToken.clientId,
            profileId: params.profileId,
            organizationId,
          });

    if (!hasRbacAccess && !hasClientGrant) {
      logger.warn(
        { profileId: params.profileId, userId },
        "validateOAuthToken: profile not accessible via OAuth token (no RBAC access and no client grant)",
      );
      return { result: null, reason: "no_gateway_access" };
    }

    const isAgentRuntimeRunToken =
      accessToken.clientId === AGENT_RUNTIME_OAUTH_CLIENT_ID;
    return {
      reason: null,
      result: {
        tokenId: isAgentRuntimeRunToken
          ? accessToken.id
          : `${OAUTH_TOKEN_ID_PREFIX}${accessToken.id}`,
        teamId: null,
        isOrganizationToken: false,
        organizationId,
        isUserToken: true,
        userId,
        ...(isAgentRuntimeRunToken
          ? {}
          : { oauthClientId: accessToken.clientId }),
      },
    };
  } catch (error) {
    logger.debug(
      {
        profileId: params.profileId,
        error: error instanceof Error ? error.message : "unknown",
      },
      "validateOAuthToken: token validation failed",
    );
    return { result: null, reason: "invalid_token" };
  }
}

/**
 * Authorize a client_credentials access token minted for an MCP OAuth client.
 *
 * These are application tokens (machine-to-machine): there is no acting user,
 * so authorization is the client's explicit `allowedGatewayIds` list rather
 * than team membership. The per-gateway check here is the real authorization
 * gate — a successful result grants access to exactly the requested gateway and
 * nothing broader (teamId/isOrganizationToken stay null/false, so no downstream
 * code re-broadens access).
 *
 * Note: an MCP OAuth client is a shared application credential with no acting
 * user, so gateway tools that resolve per-user/dynamic upstream credentials at
 * call time are not supported — assign shared/org-scoped credentials to those
 * tools.
 */
async function validateServiceAccountGatewayAccess(params: {
  profileId: string;
  serviceAccountId: string;
  organizationId: string;
  /** Team the account acts for; call-time credentials prefer its installs. */
  teamId: string | null;
  tokenId: string;
}): Promise<TokenAuthResult | null> {
  const id = serviceAccountUserId(params.serviceAccountId);
  if (
    !(await AgentTeamModel.userHasAgentAccess({
      userId: id,
      agentId: params.profileId,
      action: "use",
      isAgentAdmin: false,
    }))
  )
    return null;
  const context = await findAgentAccessContextById(params.profileId);
  if (context?.organizationId !== params.organizationId) return null;
  return {
    tokenId: params.tokenId,
    serviceAccountId: params.serviceAccountId,
    organizationId: params.organizationId,
    teamId: params.teamId,
    isOrganizationToken: false,
  };
}

async function validateMcpClientAccessToken(params: {
  accessToken: {
    id: string;
    clientId: string | null;
    referenceId: string | null;
    boundGatewayId: string | null;
    workloadAgentId: string | null;
    scopes: string[] | null;
  };
  profileId: string;
  organizationId: string;
  requiredScope: "mcp" | "a2a";
}): Promise<GatewayAuthOutcome> {
  const { accessToken, profileId, organizationId, requiredScope } = params;

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // A token issued for one gateway (a Workload Authorization Grant names it
  // as its resource) is no token at any other, whatever the client allows.
  if (accessToken.boundGatewayId && accessToken.boundGatewayId !== profileId) {
    return { result: null, reason: "no_gateway_access" };
  }
  // A token issued to an agent a federated credential admitted is valid only
  // while that agent is still known: forgetting the agent, or deleting or
  // narrowing its credential or provider, revokes it at once.
  if (
    accessToken.workloadAgentId &&
    !(await OauthClientFederatedCredentialModel.agentExists(
      accessToken.workloadAgentId,
    ))
  ) {
    return { result: null, reason: "invalid_token" };
  }
  // SPDX-SnippetEnd

  // Require the mcp scope (parallels the llm:proxy scope check on the LLM path).
  const legacyA2a =
    requiredScope === A2A_OAUTH_SCOPE &&
    accessToken.referenceId?.startsWith(MCP_OAUTH_CLIENT_REFERENCE_PREFIX) &&
    accessToken.scopes?.includes(MCP_GATEWAY_OAUTH_SCOPE);
  if (!accessToken.scopes?.includes(requiredScope) && !legacyA2a) {
    return { result: null, reason: "invalid_token" };
  }
  if (!accessToken.clientId) {
    return { result: null, reason: "invalid_token" };
  }

  // findByClientId returns null when the client was deleted or disabled.
  const oauthClient = await ManagedOauthClientModel.findByClientId(
    accessToken.clientId,
  );
  if (
    !oauthClient ||
    oauthClient.disabled ||
    !oauthClient.scopes.includes(requiredScope)
  ) {
    return { result: null, reason: "invalid_token" };
  }

  // Defense in depth: the token's referenceId must point at this exact client.
  if (
    accessToken.referenceId !==
      `${MCP_OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}` &&
    accessToken.referenceId !==
      `${OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}`
  ) {
    return { result: null, reason: "invalid_token" };
  }

  // Cross-org tokens are never valid for this gateway.
  if (oauthClient.organizationId !== organizationId) {
    return { result: null, reason: "invalid_token" };
  }

  const account = oauthClient.serviceAccountId
    ? await resolveOauthServiceAccount({
        serviceAccountId: oauthClient.serviceAccountId,
        organizationId,
      })
    : null;

  // The client must be explicitly scoped to the requested gateway.
  if (!oauthClient.allowedGatewayIds.includes(profileId)) {
    logger.warn(
      { profileId, clientId: oauthClient.clientId },
      "validateOAuthToken: MCP OAuth client not authorized for this gateway",
    );
    return { result: null, reason: "no_gateway_access" };
  }

  if (
    account &&
    !(await validateServiceAccountGatewayAccess({
      profileId,
      serviceAccountId: account.id,
      organizationId,
      teamId: account.teamId,
      tokenId: `${OAUTH_TOKEN_ID_PREFIX}${accessToken.id}`,
    }))
  )
    return { result: null, reason: "no_gateway_access" };
  return {
    reason: null,
    result: {
      ...(account ? { serviceAccountId: account.id } : {}),
      tokenId: `${OAUTH_TOKEN_ID_PREFIX}${accessToken.id}`,
      teamId: account?.teamId ?? null,
      isOrganizationToken: false,
      organizationId,
      oauthClientId: accessToken.clientId,
    },
  };
}

/**
 * Whether the authorization_code MCP OAuth client that minted a user-bound token
 * grants access to a gateway beyond the user's own RBAC. This is an additive,
 * admin-controlled access grant: only client_credentials clients use
 * allowedGatewayIds as a sole authority, whereas an authorization_code client's
 * list confers extra access to anyone who authenticates through it. Disabled or
 * deleted clients (findByClientId returns null) grant nothing.
 */
async function mcpOauthClientGrantsGatewayAccess(params: {
  clientId: string;
  profileId: string;
  organizationId: string;
}): Promise<boolean> {
  const oauthClient = await McpOauthClientModel.findByClientId(params.clientId);
  if (!oauthClient || oauthClient.grantType !== "authorization_code") {
    return false;
  }
  if (oauthClient.organizationId !== params.organizationId) {
    return false;
  }
  return oauthClient.allowedGatewayIds.includes(params.profileId);
}

/**
 * Validate any token for a specific profile.
 * Tries external IdP JWKS first (if configured), then team/org tokens, user tokens, and OAuth tokens.
 * Returns token auth info if valid, null otherwise.
 */
export async function validateMCPGatewayToken(
  profileId: string,
  tokenValue: string,
  requiredOAuthScope: "mcp" | "a2a" = MCP_GATEWAY_OAUTH_SCOPE,
): Promise<TokenAuthResult | null> {
  return (
    await authenticateMCPGatewayRequest(
      profileId,
      tokenValue,
      undefined,
      requiredOAuthScope,
    )
  ).result;
}

/**
 * Resolve which organization a platform token belongs to, without naming an
 * agent.
 *
 * Every other entry point here answers "may this token reach *this* agent",
 * which needs the agent up front. Enumerating agents inverts that, so it needs
 * the principal first. This deliberately grants nothing: it only narrows the
 * candidate set to one organization, and the caller still has to run the
 * ordinary per-agent check on each candidate.
 *
 * Only platform tokens can be resolved this way. An external IdP JWT is
 * validated against a JWKS configured *on an agent*, and an OAuth token is
 * looked up per agent, so neither has an agent-independent identity to read.
 */
export async function resolveTokenOrganizationId(
  tokenValue: string,
): Promise<string | null> {
  if (!hasArchestraTokenPrefix(tokenValue)) {
    return null;
  }

  const resolved = await resolveArchestraToken(tokenValue);
  return resolved?.type === "serviceAccount"
    ? resolved.serviceAccount.organizationId
    : (resolved?.token.organizationId ?? null);
}

/**
 * Same as {@link validateMCPGatewayToken}, but also reports why authentication
 * failed so the gateway route can distinguish 401 from 403 instead of a
 * catch-all. Failures are never cached (see `cacheTokenAuthResult`), so the
 * reason is always computed against fresh state.
 */
export async function authenticateMCPGatewayRequest(
  profileId: string,
  tokenValue: string,
  lookups?: RequestLookups,
  requiredOAuthScope: "mcp" | "a2a" = MCP_GATEWAY_OAUTH_SCOPE,
): Promise<GatewayAuthOutcome> {
  const outcome = await authenticateUngated(
    profileId,
    tokenValue,
    lookups,
    requiredOAuthScope,
  );
  // A user the identity provider deactivated (SCIM) keeps their tokens but
  // cannot use them. Checked outside the token cache, so it applies at once.
  if (
    outcome.result?.userId &&
    (await softDeletedUsers.isSoftDeleted(outcome.result.userId))
  )
    return { result: null, reason: "account_deactivated" };
  // A permission-gated agent is reached only by a token whose user or service
  // account holds the permission: no grant or OAuth client stands in for it.
  return outcome.result &&
    !(await canUseAgent(profileId, callerOf(outcome.result)))
    ? { result: null, reason: "no_gateway_access" }
    : outcome;
}

async function authenticateUngated(
  profileId: string,
  tokenValue: string,
  lookups: RequestLookups | undefined,
  requiredOAuthScope: "mcp" | "a2a",
): Promise<GatewayAuthOutcome> {
  const tokenHashes = buildTokenHashes(profileId, tokenValue);
  const authCacheKey = `${tokenHashes.cacheKey}:${requiredOAuthScope}`;
  const cachedResult = getCachedTokenAuthResult(authCacheKey);
  if (cachedResult) {
    return { result: cachedResult, reason: null };
  }

  let agentAccessContextPromise: Promise<AgentAccessContext | null> | undefined;
  const getAgentAccessContext =
    async (): Promise<AgentAccessContext | null> => {
      if (!agentAccessContextPromise) {
        agentAccessContextPromise = findAgentAccessContextById(profileId);
      }
      return agentAccessContextPromise;
    };

  // Try external IdP JWKS validation first (if profile has an IdP configured)
  let externalIdpReason: GatewayAuthFailureReason | null = null;
  if (!hasArchestraTokenPrefix(tokenValue)) {
    const externalIdp = await authenticateExternalIdpToken(
      profileId,
      tokenValue,
    );
    if (externalIdp.result) {
      cacheTokenAuthResult(authCacheKey, externalIdp.result);
      return externalIdp;
    }
    externalIdpReason = externalIdp.reason;
  }

  if (hasArchestraTokenPrefix(tokenValue)) {
    const resolvedToken = await resolveArchestraToken(tokenValue);
    // Establish a valid principal in this organization before distinguishing
    // a missing gateway grant from an invalid credential.
    if (!resolvedToken) return { result: null, reason: "invalid_token" };
    const context = await getAgentAccessContext();
    const organizationId =
      resolvedToken.type === "serviceAccount"
        ? resolvedToken.serviceAccount.organizationId
        : resolvedToken.token.organizationId;
    if (!context || context.organizationId !== organizationId) {
      return { result: null, reason: "invalid_token" };
    }
    if (resolvedToken.type === "serviceAccount") {
      return authenticateServiceAccountToken({ profileId, ...resolvedToken });
    }
    const { userId } = resolvedToken.token;
    const member = lookups
      ? await lookups.membership({ userId, organizationId })
      : await MemberModel.getByUserId(userId, organizationId);
    if (!member) return { result: null, reason: "invalid_token" };
    const userTokenResult = await validateResolvedUserToken({
      profileId,
      token: resolvedToken.token,
      agentAccessContext: context,
      lookups,
    });
    return userTokenResult
      ? { result: userTokenResult, reason: null }
      : { result: null, reason: "no_gateway_access" };
  }

  // A workload's own OIDC token, trusted by a service account's federated
  // credential (an Agent Substrate actor's JWT, for one).
  if (isJwtShaped(tokenValue)) {
    const federated = await verifyServiceAccountBearer({ token: tokenValue });
    if (federated) {
      const context = await getAgentAccessContext();
      if (
        !context ||
        context.organizationId !== federated.serviceAccount.organizationId
      ) {
        return { result: null, reason: "invalid_token" };
      }
      return authenticateServiceAccountToken({ profileId, ...federated });
    }
  }

  // Try OAuth token validation (for MCP clients like Open WebUI)
  const validation = await authenticateOAuthTokenByHash({
    profileId,
    oauthTokenHash: tokenHashes.oauthTokenHash,
    agentAccessContext: await getAgentAccessContext(),
    lookups,
    requiredOAuthScope,
  });
  if (validation.result || validation.reason === "no_gateway_access") {
    // OAuth scopes and target grants are live configuration. Recheck them on
    // every call so a capability removal cannot leave a cached authorization.
    return validation;
  }

  logger.warn(
    { profileId, tokenPrefix: tokenValue.substring(0, 14) },
    "validateMCPGatewayToken: token validation failed - not found in any token table or access denied",
  );
  cacheTokenAuthResult(authCacheKey, null);

  // A non-JWT that failed here was never a JWKS candidate, so an IdP-specific
  // reason would be misleading — it most likely meant to be an OAuth token.
  return {
    result: null,
    reason:
      externalIdpReason && isJwtShaped(tokenValue)
        ? externalIdpReason
        : "invalid_token",
  };
}

/**
 * Validate a JWT from an external Identity Provider via JWKS.
 * Only attempted when the profile has an associated SSO provider with OIDC config.
 *
 * @returns TokenAuthResult with external identity info, or null if validation fails
 */
export async function validateExternalIdpToken(
  profileId: string,
  tokenValue: string,
  permissionResource: "mcpGateway" | "llmProxy" = "mcpGateway",
): Promise<TokenAuthResult | null> {
  const { result } = await authenticateExternalIdpToken(
    profileId,
    tokenValue,
    permissionResource,
  );
  return result;
}

/**
 * Same as {@link validateExternalIdpToken}, but reports *why* authentication
 * failed so the gateway can answer with something more useful than a blanket
 * "invalid token". See {@link GatewayAuthFailureReason} for what is safe to
 * hand back to an unauthenticated caller.
 */
async function authenticateExternalIdpToken(
  profileId: string,
  tokenValue: string,
  permissionResource: "mcpGateway" | "llmProxy" = "mcpGateway",
): Promise<GatewayAuthOutcome> {
  try {
    // Look up the agent to check if it has an identity provider configured
    const agent = await AgentModel.findGatewayAgentById(profileId);
    if (!agent?.identityProviderId) {
      return { result: null, reason: "idp_not_linked" };
    }

    // Look up the identity provider to get OIDC config
    const idpProvider = await findExternalIdentityProviderById(
      agent.identityProviderId,
    );
    if (!idpProvider) {
      logger.warn(
        { profileId, identityProviderId: agent.identityProviderId },
        "validateExternalIdpToken: Identity provider not found",
      );
      return { result: null, reason: "idp_misconfigured" };
    }

    if (!idpProvider.oidcConfig) {
      logger.warn(
        { profileId, identityProviderId: agent.identityProviderId },
        "validateExternalIdpToken: identity provider has no OIDC config",
      );
      return { result: null, reason: "idp_misconfigured" };
    }

    const oidcConfig = idpProvider.oidcConfig;

    if (!oidcConfig.clientId) {
      logger.warn(
        { profileId, identityProviderId: agent.identityProviderId },
        "validateExternalIdpToken: identity provider OIDC clientId is required for audience validation",
      );
      return { result: null, reason: "idp_misconfigured" };
    }

    // Use the JWKS endpoint from OIDC config if available (avoids OIDC discovery
    // round-trip, and works when the issuer URL isn't reachable from the backend
    // e.g. in CI where the issuer is a NodePort URL but the backend runs in a pod).
    // Fall back to OIDC discovery from the issuer URL.
    const jwksUrl =
      oidcConfig.jwksEndpoint ??
      (await discoverOidcJwksUrl(idpProvider.issuer));
    if (!jwksUrl) {
      logger.warn(
        { profileId, issuer: idpProvider.issuer },
        "validateExternalIdpToken: could not determine JWKS URL",
      );
      return { result: null, reason: "idp_misconfigured" };
    }

    // Validate the JWT. The IdP's attribute mapping decides which claim holds
    // the email: an IdP that namespaces custom claims populates something like
    // `https://example.com/email` and leaves the standard `email` claim unset.
    const result = await jwksValidator.validateJwt({
      token: tokenValue,
      issuerUrl: idpProvider.issuer,
      jwksUrl,
      audience: oidcConfig.clientId,
      emailClaim: oidcConfig.mapping?.email ?? null,
    });

    if (!result) {
      return { result: null, reason: "invalid_token" };
    }

    logger.info(
      {
        profileId,
        identityProviderId: agent.identityProviderId,
        sub: result.sub,
        email: result.email,
      },
      "validateExternalIdpToken: JWT validated via external IdP JWKS",
    );

    // Match JWT email claim to an Archestra user for access control. Some IdPs
    // use the subject as the user email and omit the email claim.
    const userEmail = result.email ?? getEmailFromSubject(result.sub);
    if (!userEmail) {
      logger.warn(
        {
          profileId,
          sub: result.sub,
          configuredEmailClaim: oidcConfig.mapping?.email ?? null,
        },
        "validateExternalIdpToken: JWT has no email claim, cannot match to Archestra user",
      );
      return { result: null, reason: "no_email_claim" };
    }

    const user = await UserModel.findByEmail(userEmail);
    if (!user) {
      logger.warn(
        { profileId, email: userEmail },
        "validateExternalIdpToken: JWT email does not match any Archestra user",
      );
      return { result: null, reason: "unknown_user" };
    }

    if (user.softDeleted) {
      logger.warn(
        { profileId, userId: user.id },
        "validateExternalIdpToken: the identity provider deactivated this user",
      );
      return { result: null, reason: "account_deactivated" };
    }

    const member = await MemberModel.getByUserId(user.id, agent.organizationId);
    if (!member) {
      logger.warn(
        { profileId, userId: user.id, email: userEmail },
        "validateExternalIdpToken: user is not a member of the gateway's organization",
      );
      return { result: null, reason: "not_org_member" };
    }

    // An MCP gateway administrator holds `update` on every gateway (a grant at
    // `*`). The LLM proxy has no such grant, so nobody bypasses its team check.
    const isAdmin =
      permissionResource === "mcpGateway" &&
      (await ResourcePermissions.allows({
        userId: user.id,
        organizationId: agent.organizationId,
        resource: "mcpGateway",
        scope: "*",
        action: "update",
      }));

    const authenticated: TokenAuthResult = {
      tokenId: `external_idp:${agent.identityProviderId}:${result.sub}`,
      teamId: null,
      isOrganizationToken: false,
      organizationId: agent.organizationId,
      isUserToken: true,
      userId: user.id,
      isExternalIdp: true,
      rawToken: tokenValue,
    };

    // Non-admin: user can access profile if it's teamless (org-wide) or shares a team
    if (
      !(await AgentTeamModel.userHasAgentAccess({
        userId: user.id,
        agentId: profileId,
        agentAccessContext: agent,
        isAgentAdmin: isAdmin,
        action: "use",
      }))
    ) {
      logger.warn(
        { profileId, userId: user.id },
        "validateExternalIdpToken: profile not accessible via external IdP (missing use permission)",
      );
      return { result: null, reason: "no_gateway_access" };
    }

    return { result: authenticated, reason: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.warn(
      { profileId, error: message, stack },
      "validateExternalIdpToken: unexpected error",
    );
    return { result: null, reason: "invalid_token" };
  }
}

/**
 * Whether a token even looks like a JWT (three base64url segments). Used only
 * to decide whether a JWKS-specific failure reason is worth reporting.
 */
function isJwtShaped(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token);
}

/**
 * Delimiters IdPs use to namespace a composite subject (`google-apps|a@b.com`,
 * `oidc:a@b.com`). Such a subject satisfies a naive "looks like an email" test
 * — `|` and `:` are legal in an address local part — but never matches a stored
 * user, so accepting it turns a missing-email-claim misconfiguration into a
 * misleading "no matching user".
 */
const COMPOSITE_SUBJECT_DELIMITERS = /[|:\\/]/;

function getEmailFromSubject(subject: string | undefined): string | null {
  // This fallback exists for IdPs whose subject *is* the user's email. It is
  // otherwise deliberately loose: after token validation succeeds, it only
  // decides whether an email-shaped subject can be used for lookup.
  if (!subject || COMPOSITE_SUBJECT_DELIMITERS.test(subject)) {
    return null;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(subject)) {
    return null;
  }
  return subject;
}

function getCachedTokenAuthResult(
  cacheKey: string,
): TokenAuthResult | null | undefined {
  return tokenAuthCache.get(cacheKey);
}

function cacheTokenAuthResult(
  cacheKey: string,
  result: TokenAuthResult | null,
): void {
  // A user's credential and authorization must reflect revocation, resource
  // grants and team/role membership on every request.
  // Application credentials likewise recheck expiry, revocation and the
  // client's current gateway allowlist instead of retaining stale access.
  if (result?.userId || result?.oauthClientId || result?.serviceAccountId)
    return;
  // Negative results are intentionally NOT cached. Caching auth failures
  // creates a "cache treadmill" where every retry refreshes the negative
  // entry: a transient race during agent/IdP creation fails the first
  // call, the failure is cached, the test/client retries within the cache
  // TTL window, that retry finds (and refreshes) the cached `null`, and
  // the cycle repeats forever (or until the polling budget is exhausted).
  //
  // This was the root cause of intermittent 401s in CI for the JWKS /
  // enterprise-managed-credentials e2e suites — those tests create an
  // identity provider + agent + IdP-binding within milliseconds of the
  // first gateway call, and the negative cache kept the early failure
  // sticky long after the underlying state stabilized.
  //
  // The defensive benefit of negative caching (less DB load on rejected
  // tokens) is small: invalid-token requests already pay an upstream
  // auth-rate-limit cost, and the validator's DB lookups are indexed and
  // fast. Skipping the cache for failures lets every request re-evaluate
  // against fresh state — eliminating the race entirely.
  if (result === null) {
    return;
  }
  tokenAuthCache.set(cacheKey, result, TOKEN_AUTH_CACHE_TTL_MS);
}

function buildTokenHashes(profileId: string, tokenValue: string): TokenHashes {
  // codeql[js/insufficient-password-hash] Cache/lookup fingerprints of high-entropy bearer tokens, not password storage. Rejected arbitrary input never creates a credential.
  const digest = createHash("sha256").update(tokenValue).digest();
  return {
    cacheKey: `${profileId}:${digest.toString("hex")}`,
    oauthTokenHash: digest.toString("base64url"),
  };
}

function buildOAuthTokenHash(tokenValue: string): string {
  return createHash("sha256").update(tokenValue).digest("base64url");
}

async function authenticateServiceAccountToken(
  params: { profileId: string } & VerifiedServiceAccountToken,
): Promise<GatewayAuthOutcome> {
  const result = await validateServiceAccountGatewayAccess({
    profileId: params.profileId,
    serviceAccountId: params.serviceAccount.id,
    organizationId: params.serviceAccount.organizationId,
    teamId: params.serviceAccount.teamId,
    tokenId: params.token.id,
  });
  return result
    ? { result, reason: null }
    : { result: null, reason: "no_gateway_access" };
}

async function resolveArchestraToken(
  tokenValue: string,
): Promise<ResolvedArchestraToken | null> {
  // Resolve live credentials so rotation or deletion takes effect immediately,
  // including when the caller no longer has a gateway grant.
  const userToken = await UserTokenModel.validateToken(tokenValue);
  if (userToken) return { type: "user", token: userToken };

  const accountToken = await ServiceAccountModel.verifyToken(tokenValue);
  return accountToken ? { type: "serviceAccount", ...accountToken } : null;
}

/**
 * The single point where the advertised tool list is finalized. Every
 * contributor (assigned catalog tools, Archestra Apps, built-ins, delegation
 * tools) funnels through here, so a new tool source cannot reintroduce a leak
 * by skipping a filter of its own.
 */
function filterExposedTools(params: {
  toolExposureMode: ToolExposureMode;
  internalChat: boolean;
  advertiseUiResourceTools: boolean;
  autoToolMode: boolean;
  subagentsProgressive: boolean;
  tools: McpListToolCandidate[];
}) {
  const {
    toolExposureMode,
    internalChat,
    advertiseUiResourceTools,
    autoToolMode,
    subagentsProgressive,
    tools,
  } = params;
  return tools.filter((tool) => {
    const shortName = archestraMcpBranding.getToolShortName(tool.name);
    // `search_and_run_only` hides every tool behind search_tools/run_tool, but
    // the meta tools and session controls stay top-level. Internal chat also
    // keeps its skill/file/runtime path and policy tools: its system prompt
    // derives skill activation and file guidance from those declarations.
    // External clients discover these capabilities with search_tools instead.
    // OpenAPPA session/peer-message controls and ask_user remain direct: their
    // proxy proofs, approval UI and remedy dispatch have dedicated contracts.
    // Run lifecycle controls use the normal search/run path on gateways;
    // their handlers still enforce runtime proofs and actor ownership.
    // UI-providing tools (app launch tools, external ext-apps tools)
    // stay too, on two conditions. First, only on a surface that advertises
    // them: an MCP Apps host renders a UI from a tool DEFINITION listed at
    // discovery time, so a gateway must keep it top-level; the chat surface
    // renders from the tool result instead, so it reaches UI tools through
    // search_tools/run_tool and keeps its list compact. Second, only when the
    // agent is NOT in Auto tool mode: Auto mode promises a list that never
    // burns context on the catalog, and its reachable set is the caller's
    // entire accessible corpus, so no per-class carve-out may widen it — the
    // model discovers those tools with search_tools instead. A Custom-mode
    // agent advertises the UI tools it explicitly assigns, a bounded set the
    // operator chose. `full` mode hides only the meta tools.
    // Subagents follow their own setting, not this one: a listed `agent__…`
    // tool stays whatever the tools do, and while subagents are loaded
    // progressively the meta tools stay so they can be reached.
    return toolExposureMode === "search_and_run_only"
      ? isArchestraMetaTool(tool.name) ||
          (tool.delegation && isAgentTool(tool.name)) ||
          (openappaEnabled() &&
            isOpenappaTool(shortName) &&
            (internalChat || ALWAYS_LOADED_SHORT_NAMES.has(shortName ?? ""))) ||
          (internalChat &&
            (isTaskControlTool(tool.name) ||
              shortName === TOOL_START_AGENT_RUN_SHORT_NAME)) ||
          (isAlwaysExposedTool(tool.name) &&
            (internalChat || shortName === TOOL_ASK_USER_SHORT_NAME)) ||
          (internalChat && isChatImplicitArchestraToolShortName(shortName)) ||
          (advertiseUiResourceTools &&
            !autoToolMode &&
            providesUiResource(tool))
      : subagentsProgressive || !isArchestraMetaTool(tool.name);
  });
}

type McpListTool = ListToolsResult["tools"][number];

type ArchestraMcpTool = ReturnType<typeof getArchestraMcpTools>[number];

type McpToolForSearchDescription = {
  name: string;
  catalogId: string | null;
};

type McpListToolCandidate = {
  name: string;
  description: string | null;
  parameters: McpListTool["inputSchema"];
  catalogId?: string | null;
  meta?: {
    annotations?: McpListTool["annotations"];
    _meta?: McpListTool["_meta"];
    /** The upstream tool's declared `outputSchema`, kept at sync time. */
    outputSchema?: unknown;
  };
  /** A platform built-in by catalog provenance, never by name. */
  builtIn: boolean;
  /** A delegation tool the agent lists, never an upstream tool named like one. */
  delegation: boolean;
};

function toMcpListTool(
  tool: {
    name: string;
    description?: string | null;
    catalogId?: string | null;
    parameters?: unknown;
    inputSchema?: unknown;
    meta?: {
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
      outputSchema?: unknown;
    } | null;
    builtIn?: boolean;
    delegation?: boolean;
    annotations?: Record<string, unknown>;
  },
  archestraToolsByName: ReadonlyMap<string, ArchestraMcpTool>,
): McpListToolCandidate {
  const builtIn =
    tool.builtIn === true || tool.catalogId === ARCHESTRA_MCP_CATALOG_ID;
  const annotations = builtIn
    ? (tool.annotations ?? archestraToolsByName.get(tool.name)?.annotations)
    : undefined;
  return {
    name: tool.name,
    description: tool.description ?? null,
    parameters: normalizeToolInputSchema(tool.parameters ?? tool.inputSchema),
    catalogId: tool.catalogId,
    meta: annotations
      ? { ...tool.meta, annotations }
      : (tool.meta ?? undefined),
    builtIn,
    delegation: tool.delegation === true,
  };
}

/**
 * Marks a tool taken straight from the platform's own built-in set, the same
 * catalog-provenance rule run_tool applies to control tools. Assigned tools
 * come first and dedupe keeps the first occurrence, so an upstream tool that
 * merely shares a built-in's name keeps its own provenance.
 */
function asBuiltInTool<T extends object>(tool: T): T & { builtIn: true } {
  return { ...tool, builtIn: true };
}

function getImplicitArchestraMetaTools(archestraTools: ArchestraMcpTool[]) {
  return archestraTools.filter((tool) => isArchestraMetaTool(tool.name));
}

function getImplicitTaskControlTools(archestraTools: ArchestraMcpTool[]) {
  return archestraTools.filter((tool) => isTaskControlTool(tool.name));
}

function getImplicitStartAgentRunTools(archestraTools: ArchestraMcpTool[]) {
  return archestraTools.filter(
    (tool) =>
      archestraMcpBranding.getToolShortName(tool.name) ===
      TOOL_START_AGENT_RUN_SHORT_NAME,
  );
}

function getImplicitAskUserTools(archestraTools: ArchestraMcpTool[]) {
  return archestraTools.filter(
    (tool) =>
      archestraMcpBranding.getToolShortName(tool.name) ===
      TOOL_ASK_USER_SHORT_NAME,
  );
}

/**
 * Relays an upstream server's questions during a tool call to the gateway's
 * own client: as an InputRequiredResult under 2026-07-28, in-band otherwise.
 */
function createGatewayUpstreamElicitationHandler(params: {
  extra: {
    sendRequest: (
      request: ElicitRequest,
      resultSchema: typeof ElicitResultSchema,
      options?: { timeout?: number },
    ) => Promise<unknown>;
  };
  mrtr?: { inputResponses?: InputResponses };
  mrtrEnabled: boolean;
  agentId: string;
  toolName: string;
}): McpElicitationHandler {
  const { extra, mrtr, mrtrEnabled, agentId, toolName } = params;
  return async (request) => {
    // MRTR: a retry already carries the answer, so consume it instead of
    // asking again.
    const supplied = mrtr?.inputResponses?.[GATEWAY_INPUT_REQUEST_KEY];
    if (supplied !== undefined) {
      return ElicitResultSchema.parse(supplied);
    }

    // Under 2026-07-28 a server may not open a request mid-call, so unwind
    // and let the handler answer with an InputRequiredResult carrying this
    // request.
    if (mrtrEnabled) {
      throw new InputRequiredSignal({
        key: GATEWAY_INPUT_REQUEST_KEY,
        request: {
          method: "elicitation/create",
          params: request.params as Record<string, unknown>,
        },
      });
    }

    try {
      return ElicitResultSchema.parse(
        await extra.sendRequest(request, ElicitResultSchema, {
          timeout: ELICITATION_ANSWER_TIMEOUT_MS,
        }),
      );
    } catch (error) {
      logger.warn(
        {
          agentId,
          toolName,
          mode: request.params.mode ?? "form",
          error: error instanceof Error ? error.message : String(error),
        },
        "MCP elicitation request was not completed by caller",
      );
      throw error;
    }
  };
}

function createGatewayUserElicit(params: {
  extra: {
    sendRequest: (
      request: ElicitRequest,
      resultSchema: typeof ElicitResultSchema,
      options?: { timeout?: number },
    ) => Promise<unknown>;
    _meta?: Record<string, unknown>;
  };
  mrtr?: {
    inputResponses?: InputResponses;
    clientCapabilities?: unknown;
  };
  mrtrEnabled: boolean;
  cursorForms?: boolean;
  agentId: string;
  toolName: string;
  requestMeta?: Record<string, unknown>;
}): (args: {
  toolName: string;
  message: string;
  requestedSchema?: unknown;
}) => Promise<ArchestraElicitationOutcome> {
  const { extra, mrtr, mrtrEnabled, agentId, toolName, requestMeta } = params;

  return async ({ message, requestedSchema: schema }) => {
    const requestedSchema = params.cursorForms
      ? cursorFormSchema(schema)
      : schema;
    const supplied = mrtr?.inputResponses?.[GATEWAY_INPUT_REQUEST_KEY];
    if (supplied !== undefined) {
      return formAnswer({
        result: ElicitResultSchema.parse(supplied),
        requestMeta,
      });
    }

    const request = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message,
        requestedSchema,
      },
    } as ElicitRequest;

    const clientCapabilities =
      mrtr?.clientCapabilities ??
      extra._meta?.[MCP_CLIENT_CAPABILITIES_META_KEY] ??
      requestMeta?.[MCP_CLIENT_CAPABILITIES_META_KEY];
    const canElicit = clientSupportsInputRequest({
      clientCapabilities,
      request: {
        method: "elicitation/create",
        params: request.params as Record<string, unknown>,
      },
    });
    // Let the tool handle an unavailable form, including closing an unshown
    // guardrail review. Unwinding first would bypass that fail-closed path.
    if (!canElicit) return { status: "no_viewer" };

    // Under 2026-07-28 a server may not open a request mid-call: the client
    // drops it and the call would wait out the answer timeout. Unwind to an
    // InputRequiredResult instead, which the client answers on a retry.
    if (mrtrEnabled) {
      throw new InputRequiredSignal({
        key: GATEWAY_INPUT_REQUEST_KEY,
        request: {
          method: "elicitation/create",
          params: request.params as Record<string, unknown>,
        },
      });
    }

    // A legacy client that declared elicitation gets it in-band: the answer
    // arrives on a separate POST and is routed back to this Server, so the
    // client renders its native form.
    if (canElicit) {
      try {
        return formAnswer({
          result: ElicitResultSchema.parse(
            await extra.sendRequest(request, ElicitResultSchema, {
              timeout: ELICITATION_ANSWER_TIMEOUT_MS,
            }),
          ),
          requestMeta,
        });
      } catch (error) {
        // The client showed the form; the person just never answered it.
        if (
          error instanceof McpError &&
          error.code === ErrorCode.RequestTimeout
        ) {
          return { status: "unanswered" };
        }
        logger.warn(
          {
            agentId,
            toolName,
            error: error instanceof Error ? error.message : String(error),
          },
          "MCP elicitation request was not completed by caller",
        );
        return { status: "no_viewer" };
      }
    }

    return { status: "no_viewer" };
  };
}

/**
 * A form answer that no person gave is not an answer. Codex declares forms but
 * answers each one itself when no person drives the turn (`codex exec`) and
 * under its automatic reviewer. Any of those results, including an accept,
 * means no person saw the form.
 * Read as a refusal, a decline would record a denial nobody made; read as an
 * accept, it would record an approval nobody made.
 */
function formAnswer(params: {
  result: ElicitResult;
  requestMeta: Record<string, unknown> | undefined;
}): ArchestraElicitationOutcome {
  const { result, requestMeta } = params;
  if (
    result._meta?.approvals_reviewer === "auto_review" ||
    codexTurnTrigger(requestMeta) === "exec"
  ) {
    return { status: "no_viewer" };
  }
  return { status: "answered", result };
}

/** What started the Codex turn this tool call belongs to, if Codex said. */
function codexTurnTrigger(
  requestMeta: Record<string, unknown> | undefined,
): unknown {
  let turn = requestMeta?.["x-codex-turn-metadata"];
  if (typeof turn === "string") {
    try {
      turn = JSON.parse(turn);
    } catch {
      return undefined;
    }
  }
  return turn && typeof turn === "object"
    ? (turn as Record<string, unknown>).turn_trigger
    : undefined;
}

// First occurrence wins: callers (getMcpToolsByAgent) order candidates with
// a healthy MCP server connection first, so when two catalog items' installs
// collide on display name, the working one is the one advertised.
function dedupeToolsByName<T extends { name: string }>(tools: T[]) {
  const deduped = new Map<string, T>();
  for (const tool of tools) {
    if (!deduped.has(tool.name)) {
      deduped.set(tool.name, tool);
    }
  }
  return Array.from(deduped.values());
}

// Caps for the server list appended to the search_tools description: how many
// servers are named (past this the list degrades to ", and N more") and how
// much of each server's own description is quoted alongside its name.
const SEARCH_TOOLS_DESCRIPTION_MAX_SERVERS = 100;
const SEARCH_TOOLS_DESCRIPTION_MAX_SERVER_DESCRIPTION_LENGTH = 200;

async function buildSearchToolsDescription(params: {
  archestraTools: ArchestraMcpTool[];
  mcpTools: McpToolForSearchDescription[];
  advertisedToolNames: string[];
  availableBuiltInToolNames: string[];
  agentId: string;
  userId?: string;
  oauthClientId?: string;
  organizationId?: string;
  prefetchedCatalogs?: Awaited<
    ReturnType<typeof InternalMcpCatalogModel.getByIds>
  >;
  lookups?: RequestLookups;
  /** How to find progressively loaded subagents, when the agent has them. */
  subagentSearchHint?: string | null;
}) {
  const {
    agentId,
    mcpTools,
    oauthClientId,
    organizationId,
    prefetchedCatalogs,
    userId,
    lookups,
  } = params;
  const searchTool = params.archestraTools.find(
    (tool) =>
      archestraMcpBranding.getToolShortName(tool.name) ===
      TOOL_SEARCH_TOOLS_SHORT_NAME,
  );
  if (!searchTool?.description) {
    return null;
  }
  const knowledgeInstruction = await buildKnowledgeSearchInstruction({
    agentId,
    userId,
    oauthClientId,
    organizationId,
    toolNames: params.advertisedToolNames,
    lookups,
  });
  const runtimeInstruction = params.availableBuiltInToolNames.some(
    (name) =>
      archestraMcpBranding.getToolShortName(name) ===
      TOOL_STEER_AGENT_RUN_SHORT_NAME,
  )
    ? `For requests such as "hand this work over to ${sanitizeAppNameForToolMetadata(archestraMcpBranding.appName)}" or "spin this up in ${sanitizeAppNameForToolMetadata(archestraMcpBranding.appName)}", discover Remote Agents tools here and load the Remote Agents Handoff skill before transferring work. Discover an agent with list_agents; use start_agent_run only when this work has no run yet. Otherwise steer_agent_run continues the existing run by its run_id. "Bring it back" or "resume locally" means retrieve changes and context, stop remote editing, and continue in the local client.`
    : null;
  // Mirror search_tools' actual search space: the catalogs backing the
  // assigned tools, widened by the dynamically discoverable ones when the
  // agent's "access all tools" setting is on (getUnassignedDiscoverableTools
  // self-gates on that setting and a real authenticated user).
  const discoverableTools = await getUnassignedDiscoverableTools({
    assignedToolNames: new Set(mcpTools.map((tool) => tool.name)),
    agentId,
    userId,
    oauthClientId,
    organizationId,
    lookups,
  });

  // Describe only reachable, deferred built-ins. Assigned/implicit candidates
  // already passed caller access, exclusions and RBAC; Auto-mode discovery
  // needs its own RBAC filter. Use catalog provenance so an upstream tool
  // cannot advertise a built-in capability merely by copying its name.
  const dynamicBuiltIns = discoverableTools.filter(
    (tool) => tool.catalogId === ARCHESTRA_MCP_CATALOG_ID,
  );
  const permittedDynamicNames = await filterToolNamesByPermission(
    dynamicBuiltIns.map((tool) => tool.name),
    userId,
    organizationId,
    lookups,
  );
  const builtInSummary = summarizeDeferredBuiltIns({
    availableNames: [
      ...params.availableBuiltInToolNames,
      ...dynamicBuiltIns
        .filter((tool) => permittedDynamicNames.has(tool.name))
        .map((tool) => tool.name),
    ],
    advertisedNames: params.advertisedToolNames,
    hasKnowledgeSources: knowledgeInstruction !== null,
  });
  const baseDescription = [
    searchTool.description,
    builtInSummary,
    params.subagentSearchHint,
    knowledgeInstruction,
    runtimeInstruction,
  ]
    .filter(Boolean)
    .join(" ");

  const catalogIds = [
    ...new Set(
      [...mcpTools, ...discoverableTools]
        .map((tool) => tool.catalogId)
        .filter(
          (catalogId): catalogId is string =>
            Boolean(catalogId) && catalogId !== ARCHESTRA_MCP_CATALOG_ID,
        ),
    ),
  ];

  const schedulingToolName = archestraMcpBranding.getToolName(
    "create_schedule_trigger",
  );
  const schedulingSearchable = [...mcpTools, ...discoverableTools].some(
    (tool) =>
      tool.catalogId === ARCHESTRA_MCP_CATALOG_ID &&
      tool.name === schedulingToolName,
  );
  const schedulingPermitted =
    schedulingSearchable &&
    (
      await filterToolNamesByPermission(
        [schedulingToolName],
        userId,
        organizationId,
        lookups,
      )
    ).has(schedulingToolName);
  const schedulingInstruction = schedulingPermitted
    ? 'To schedule this agent or recurring work, search for "schedule agent". The scheduling tool can create a private project and save the task as instructions when project_id is omitted (requires project:create).'
    : null;
  const description = [baseDescription, schedulingInstruction]
    .filter(Boolean)
    .join(" ");

  if (catalogIds.length === 0) {
    return description;
  }

  const catalogs = new Map(prefetchedCatalogs ?? []);
  const missingCatalogIds = catalogIds.filter((id) => !catalogs.has(id));
  if (missingCatalogIds.length > 0) {
    const fetched = await InternalMcpCatalogModel.getByIds(missingCatalogIds);
    for (const [id, catalog] of fetched) {
      catalogs.set(id, catalog);
    }
  }

  const resolvedCatalogs = catalogIds
    .map((catalogId) => catalogs.get(catalogId))
    .filter((catalog) => catalog !== undefined);
  const catalogSummaries = resolvedCatalogs
    .slice(0, SEARCH_TOOLS_DESCRIPTION_MAX_SERVERS)
    .map((catalog) => {
      // Author-controlled catalog name/description flow into this model-facing
      // description, so neutralize control/format/whitespace before embedding.
      const name = sanitizeAppNameForToolMetadata(catalog.name);
      return catalog.description
        ? `${name} (${summarizeCatalogDescription(catalog.description)})`
        : name;
    });

  if (catalogSummaries.length === 0) {
    return description;
  }

  const remainingCount = resolvedCatalogs.length - catalogSummaries.length;
  const remainingText =
    remainingCount > 0 ? `, and ${remainingCount} more` : "";

  return `${description} Available MCP servers for this gateway include: ${catalogSummaries.join(", ")}${remainingText}. Use this tool first when the user names one of these servers or asks for capabilities that may be provided by connected MCP servers.`;
}

function summarizeDeferredBuiltIns(params: {
  availableNames: string[];
  advertisedNames: string[];
  hasKnowledgeSources: boolean;
}): string | null {
  const advertised = new Set(params.advertisedNames);
  const deferredShortNames = new Set<string>(
    params.availableNames
      .filter((name) => !advertised.has(name) && !isArchestraMetaTool(name))
      .flatMap((name) => {
        const shortName = archestraMcpBranding.getToolShortName(name);
        // Search also omits the knowledge-query tool when this caller has no
        // usable sources, even when the tool itself is assigned and RBAC-safe.
        return shortName &&
          !isChatOnlyArchestraToolShortName(shortName) &&
          (params.hasKnowledgeSources ||
            shortName !== TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME)
          ? [shortName]
          : [];
      }),
  );
  const groupIds = new Set(
    [...deferredShortNames].flatMap((shortName) =>
      shortName ? [getArchestraToolGroupId(shortName)] : [],
    ),
  );
  const labels = ARCHESTRA_TOOL_GROUPS.filter((group) =>
    groupIds.has(group.id),
  ).map((group) =>
    group.id === "openappa" ? "Guardrails policy and diagnostics" : group.label,
  );
  if (labels.length === 0) return null;
  const examples = [
    ["read_file", "read file"],
    ["load_skill", "load skill"],
    ["run_command", "run command"],
    ["list_agent_runs", "list agent runs"],
    ["get_guardrails_policy", "get guardrails policy"],
  ].flatMap(([shortName, query]) =>
    deferredShortNames.has(shortName) ? [`'${query}'`] : [],
  );
  return `Available built-in capabilities to discover: ${labels.join(", ")}.${examples.length > 0 ? ` Search by action, for example ${examples.join(", ")}.` : ""} Use run_tool with the returned tool name and arguments.`;
}

/** How many assigned subagents the search_tools description names. */
const MAX_NAMED_SUBAGENTS_IN_SEARCH_HINT = 20;

/**
 * Tells the model its subagents are found with search_tools, since with
 * progressive subagent loading none is listed. Manual subagents are a set
 * someone chose, so they are named; "All agents" is every agent the caller can
 * access, so it only says how to list them.
 */
async function buildSubagentSearchHint(params: {
  agent: GatewayAgent;
  hasAssignedSubagents: boolean;
  userId?: string;
  lookups?: RequestLookups;
  disallowOAuthApp: boolean;
}): Promise<string | null> {
  const { agent } = params;
  const howToList = `list them with mode: "regex" and query: "^${AGENT_TOOL_PREFIX}"`;
  if (agent.accessAllSubagents) {
    return `Agents to delegate work to are found here too, as tools named ${AGENT_TOOL_PREFIX}<name>: search by what the agent does, or ${howToList}.`;
  }
  if (!params.hasAssignedSubagents) return null;
  const names = (
    await getAgentTools({
      agentId: agent.id,
      organizationId: agent.organizationId,
      userId: params.userId,
      lookups: params.lookups,
      disallowOAuthApp: params.disallowOAuthApp,
    })
  )
    .map((tool) => tool.name)
    .filter((name) => name !== SELF_FORK_TOOL_NAME);
  if (names.length === 0) return null;
  const named = names.slice(0, MAX_NAMED_SUBAGENTS_IN_SEARCH_HINT);
  const rest =
    names.length > named.length
      ? ` and ${names.length - named.length} more (${howToList})`
      : "";
  return `Agents to delegate work to are found here too: ${named.join(", ")}${rest}.`;
}

// One-line, length-capped rendering of a catalog's own description for
// embedding in the search_tools description. Collapses control/format
// characters (bidi overrides, and conservatively ZWJ/ZWNJ) alongside
// whitespace so an author-set description cannot reshape the model-facing text.
function summarizeCatalogDescription(description: string): string {
  const collapsed = description.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return collapsed.length >
    SEARCH_TOOLS_DESCRIPTION_MAX_SERVER_DESCRIPTION_LENGTH
    ? `${collapsed.slice(0, SEARCH_TOOLS_DESCRIPTION_MAX_SERVER_DESCRIPTION_LENGTH)}…`
    : collapsed;
}

/** @public — also consumed by the app MCP server (mcp-app-gateway.utils.ts). */
export function normalizeToolInputSchema(
  schema: unknown,
): McpListTool["inputSchema"] {
  const objectSchema =
    isRecord(schema) && schema.type === "object"
      ? schema
      : { type: "object", properties: {} };

  // MCP clients (Kilo, Claude Code, …) copy tools/list schemas into the
  // provider tool list. Gemini 400s the whole request if any advertised
  // schema still has a non-string `const`/`enum`. The client's model may be
  // any model, so a field that takes any value stays free: typed as an
  // object, strict models turn `limit: 10` in run_tool's tool_args into
  // `limit: {}`. Execution still validates against the original Zod/JSON
  // Schema.
  return sanitizeGeminiToolSchema(objectSchema, {
    anyValue: "any",
  }) as McpListTool["inputSchema"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Clients validate any `structuredContent` against the tool's advertised
 * `outputSchema`, error results included (the TypeScript SDK throws on a
 * mismatch). The platform's error envelope (`structuredContent.archestraError`,
 * mirrored in `_meta`) never matches an upstream tool's schema, so for a tool
 * that advertises one the envelope travels in `_meta` and `content` only.
 * Otherwise the client would surface a schema-validation failure in place of
 * the actual refusal or upstream error.
 */
async function withoutPlatformErrorEnvelopeForSchemaTool(params: {
  result: Record<string, unknown>;
  agentId: string;
  toolName: string;
}): Promise<Record<string, unknown>> {
  const { result } = params;
  if (
    !result.isError ||
    !isRecord(result.structuredContent) ||
    !("archestraError" in result.structuredContent) ||
    !(await ToolModel.assignedToolDeclaresOutputSchema({
      agentId: params.agentId,
      name: params.toolName,
    }))
  ) {
    return result;
  }
  const { structuredContent: _platformEnvelope, ...rest } = result;
  return rest;
}

/**
 * The `outputSchema` field for a tools/list entry, or nothing. An upstream
 * tool's schema is advertised as-is so clients can validate the
 * `structuredContent` tools/call relays unchanged. Only an object schema is
 * valid MCP: anything else would make a client reject the whole list, so it
 * is dropped rather than passed through.
 */
function advertisedOutputSchema(
  schema: unknown,
): Pick<McpListTool, "outputSchema"> {
  return isRecord(schema) && schema.type === "object"
    ? { outputSchema: schema as McpListTool["outputSchema"] }
    : {};
}

function isArchestraMetaTool(toolName: string) {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  return (
    shortName === TOOL_SEARCH_TOOLS_SHORT_NAME ||
    shortName === TOOL_RUN_TOOL_SHORT_NAME
  );
}

function isTaskControlTool(toolName: string) {
  return isRunControlArchestraToolShortName(
    archestraMcpBranding.getToolShortName(toolName),
  );
}

function isAlwaysExposedTool(toolName: string) {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  return shortName !== null && isAlwaysExposedArchestraToolShortName(shortName);
}

/**
 * True when the tool carries an MCP App `ui://` resource in its definition —
 * canonical `_meta.ui.resourceUri` or the legacy flat `ui/resourceUri` key.
 * Mirrors {@link toolUiResourceUriSql} (models/tool.ts) so the in-memory gate and
 * the DB-side `providesUi` predicate never drift.
 */
function providesUiResource(tool: {
  meta?: McpListToolCandidate["meta"] | null;
}): boolean {
  const meta = tool.meta?._meta as
    | { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown }
    | undefined;
  // Scheme-check each key independently before falling back, matching the SQL's
  // per-key `like 'ui://%'` inside coalesce — so a non-ui:// canonical value
  // doesn't mask a valid legacy one.
  const isUiUri = (value: unknown): boolean =>
    typeof value === "string" && value.startsWith("ui://");
  return isUiUri(meta?.ui?.resourceUri) || isUiUri(meta?.["ui/resourceUri"]);
}

/**
 * Whether a resource-read failure is an expected "the upstream server can't
 * serve this" condition rather than a genuine platform fault. A third-party
 * tool can advertise a `ui://` UI resource whose server never implemented
 * `resources/read`; the client degrades to the plain tool result, so the
 * gateway logs this quietly instead of at error level.
 *
 * Code matching is delegated so the SEP-2164 migration of missing-resource
 * errors (-32002 to the generic -32602) does not silently reclassify these as
 * platform faults once upstreams move to the newer revision.
 */
function isUnavailableResourceError(error: unknown): boolean {
  if (
    error instanceof Error &&
    /method not found|resource not found/i.test(error.message)
  ) {
    return true;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return isResourceUnavailableError({
      code,
      message: typeof message === "string" ? message : undefined,
    });
  }
  return false;
}

import {
  A2A_OAUTH_SCOPE,
  OAUTH_CLIENT_REFERENCE_PREFIX,
} from "@archestra/shared/oauth";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";

/**
 * The SDK builds a schema validator for every server, and the gateway builds a
 * server for every request. Only elicitation uses it, so build it on first use.
 */
function lazyJsonSchemaValidator(): jsonSchemaValidator {
  let validator: AjvJsonSchemaValidator | undefined;
  return {
    getValidator: (schema) => {
      validator ??= new AjvJsonSchemaValidator();
      return validator.getValidator(schema);
    },
  };
}
