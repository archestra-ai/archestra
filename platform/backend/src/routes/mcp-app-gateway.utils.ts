import {
  getArchestraAppResourceUri,
  MCP_APPS_SERVER_EXTENSION_CAPABILITIES,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAUTH_TOKEN_ID_PREFIX,
  TOOL_APP_LLM_COMPLETE_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
} from "@archestra/shared";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ListToolsResult,
  ReadResourceRequestSchema,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  archestraMcpBranding,
  executeArchestraTool,
  filterToolNamesByPermission,
  getArchestraMcpTools,
} from "@/archestra-mcp-server";
import { personUserId } from "@/auth/service-account-user-id";
import mcpClient, { type TokenAuthContext } from "@/clients/mcp-client";
import config from "@/config";
import logger from "@/logging";
import {
  AppModel,
  AppToolModel,
  AppVersionModel,
  McpToolCallModel,
  MemberModel,
  OAuthAccessTokenModel,
  ServiceAccountModel,
  ToolModel,
  UserModel,
  UserTokenModel,
} from "@/models";
import { productAnalytics } from "@/observability/product-analytics";
import { appConnectorAudienceRef } from "@/services/apps/app-connector-resource";
import {
  appLaunchToolDescription,
  appLaunchToolTitle,
  escapeAppNameForModelText,
} from "@/services/apps/app-run-link";
import {
  type AppSdkTool,
  injectAppSdk,
} from "@/services/apps/app-sdk-injection";
import {
  isAppFileToolShortName,
  isAppUsageReportToolShortName,
  isAppRuntimeBuiltinAvailable,
  redactAppBuiltinAuditResult,
} from "@/services/apps/app-tool-runtime-gate";
import { APP_PLATFORM_CSP } from "@/services/apps/app-ui-policy";
import { ResourcePermissions } from "@/services/resource-permissions";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import type { CommonToolCall } from "@/types";
import { ApiError, appOwner } from "@/types";
import { APP_LAUNCH_TOOL_NAME, type App } from "@/types/app";
import type { McpServerCapabilitiesWithExtensions } from "@/types/mcp-capabilities";
import { withAppFacingAuthErrorText } from "./mcp-app-auth-error.utils";
import { RESOURCE_NOT_FOUND_ERROR_CODE } from "./mcp-gateway/protocol";
import {
  deriveAuthMethod,
  normalizeToolInputSchema,
} from "./mcp-gateway/utils";

type McpListTool = ListToolsResult["tools"][number];

/**
 * Build the app-bound MCP server: a single endpoint carrying an app's whole
 * runtime. It serves the app's head-version HTML as a `ui://` resource and
 * dispatches tools/call to either the App Data Store tools (via
 * `executeArchestraTool`, with `appId` bound from the route) or the app's
 * assigned upstream tools (via {@link mcpClient.executeToolCallForOwner} as the
 * app owner — which fail-closes to the per-app allowlist and records the call
 * against the app on the audit row).
 */
export async function createAppServer(
  appId: string,
  tokenAuth: TokenAuthContext,
): Promise<{ server: McpServer; app: App }> {
  const mcpServer = new McpServer(
    {
      name: `archestra-app-${appId}`,
      version: config.api.version,
    },
    {
      capabilities: {
        resources: { subscribe: false, listChanged: false },
        extensions: { ...MCP_APPS_SERVER_EXTENSION_CAPABILITIES },
        tools: { listChanged: false },
      } as McpServerCapabilitiesWithExtensions,
    },
  );
  const { server } = mcpServer;

  const app = await AppModel.findById(appId);
  if (!app) throw new Error(`App not found: ${appId}`);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const startedAt = Date.now();
    const tools = [
      buildAppLaunchTool(appId, app),
      ...(await buildPermittedAppToolList(appId, tokenAuth)),
    ];

    try {
      await McpToolCallModel.create({
        ownerType: "app",
        appId,
        agentId: null,
        mcpServerName: "mcp-app-gateway",
        method: "tools/list",
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCall: null,
        // oxlint-disable-next-line typescript/no-explicit-any -- toolResult shape varies by method
        toolResult: { tools } as any,
        userId: tokenAuth.userId ?? null,
        authMethod: deriveAuthMethod(tokenAuth) ?? null,
      });
    } catch (dbError) {
      logger.warn({ err: dbError, appId }, "Failed to persist app tools/list");
    }

    return { tools };
  });

  // Serve the app's head-version HTML (+ its CSP/permissions envelope) as the
  // UI resource. The head is read fresh so an edit mid-session is picked up.
  server.setRequestHandler(
    ReadResourceRequestSchema,
    async ({ params: { uri } }) => {
      // The server is route-bound to one app; only its own UI resource is
      // readable. Reject any other URI rather than serving this app's HTML under
      // a foreign URI (keeps listed == served and avoids mislabeled caching).
      if (uri !== getArchestraAppResourceUri(appId)) {
        throw {
          code: RESOURCE_NOT_FOUND_ERROR_CODE,
          message: `Resource not found: ${uri}`,
        };
      }
      return buildAppUiResource(appId, uri, tokenAuth);
    },
  );

  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params: { name, arguments: args } }, extra) => {
      const startedAt = Date.now();
      // The synthetic launch tool just points the host at the app's UI resource.
      if (name === APP_LAUNCH_TOOL_NAME) {
        return {
          content: [
            {
              type: "text",
              text: `Opening ${escapeAppNameForModelText(app.name)}.`,
            },
          ],
          _meta: { ui: { resourceUri: getArchestraAppResourceUri(appId) } },
        };
      }

      // Reserved app-runtime built-ins (App Data Store, the LLM completion, the
      // file tools) run in-process with the route-bound appId so they can only
      // ever act for this app. Other Archestra tools (the management/chat
      // surface) are NOT dispatchable from an app runtime.
      if (archestraMcpBranding.isToolName(name)) {
        const shortName = archestraMcpBranding.getToolShortName(name);
        if (!shortName || !isAppRuntimeBuiltinAvailable(shortName)) {
          throw {
            code: -32601,
            message: `Tool "${name}" is not available to apps.`,
          };
        }
        const response = await executeArchestraTool(name, args, {
          agent: { id: appId, name: app.name },
          appId,
          userId: tokenAuth.userId,
          organizationId: tokenAuth.organizationId,
          tokenAuth,
          // Aborts when the caller gives up on the request (the route closes
          // the transport on client disconnect), so a long dispatch — the LLM
          // completion in particular — stops instead of running unobserved.
          abortSignal: extra.signal,
        });
        try {
          await McpToolCallModel.create({
            ownerType: "app",
            appId,
            agentId: null,
            mcpServerName: archestraMcpBranding.serverName,
            method: "tools/call",
            durationMs: Math.max(0, Date.now() - startedAt),
            toolCall: { id: `app-${Date.now()}`, name, arguments: args || {} },
            toolResult: redactAppBuiltinAuditResult(name, response),
            userId: tokenAuth.userId ?? null,
            authMethod: deriveAuthMethod(tokenAuth) ?? null,
          });
        } catch (dbError) {
          logger.warn(
            { err: dbError, appId, toolName: name },
            "Failed to persist app archestra tool call",
          );
        }
        return response;
      }

      const toolCall: CommonToolCall = {
        id: `app-call-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        name,
        arguments: args || {},
      };
      // executeToolCallForOwner already persists the audit row (ownerType=app).
      const result = await mcpClient.executeToolCallForOwner(
        toolCall,
        appOwner(appId),
        tokenAuth,
        { abortSignal: extra.signal },
      );
      return withAppFacingAuthErrorText({
        content: Array.isArray(result.content)
          ? result.content
          : [{ type: "text", text: JSON.stringify(result.content) }],
        isError: result.isError,
        _meta: result._meta,
        structuredContent: result.structuredContent,
      });
    },
  );

  logger.info({ appId }, "MCP app server instance created");
  return { server: mcpServer, app };
}

/**
 * Build an app's `ui://` resource (head HTML + SDK bootstrap + platform CSP)
 * in-process. Shared by the route-bound app server above and the generic
 * gateway's resources/read path, so a `serverType:"app"` server rendered
 * through the standard gateway serves identical bytes under the same
 * platform-pinned CSP — never an author-declared one.
 */
export async function buildAppUiResource(
  appId: string,
  uri: string,
  tokenAuth: TokenAuthContext,
): Promise<{ contents: ReadResourceResult["contents"] }> {
  if (!tokenAuth.userId || !tokenAuth.organizationId) {
    throw new ApiError(403, "App execution requires an authenticated viewer");
  }
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId: tokenAuth.organizationId,
    userId: tokenAuth.userId,
    resource: "app",
    scope: appId,
    action: "use",
  });
  // SPDX-SnippetEnd
  const current = await AppModel.findById(appId);
  const head = current
    ? await AppVersionModel.findByAppAndVersion(appId, current.latestVersion)
    : null;
  if (!head) {
    throw {
      code: RESOURCE_NOT_FOUND_ERROR_CODE,
      message: `App resource not found for ${appId}`,
    };
  }
  const viewer = tokenAuth.userId
    ? await UserModel.getById(tokenAuth.userId)
    : null;
  productAnalytics.capture("app_opened", {
    userId: personUserId(tokenAuth.userId),
    properties: {
      host: tokenAuth.isSessionAuth ? "archestra" : "external",
      is_author: current?.authorId === tokenAuth.userId,
    },
  });
  return {
    contents: [
      {
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        // Owned apps get the Apps SDK (window.archestra) injected at serve
        // time; the stored HTML stays pure UI. The bootstrap carries the
        // viewer identity and the assigned-tool descriptors.
        text: await injectAppSdk(
          head.html,
          {
            user: viewer
              ? { id: viewer.id, name: viewer.name, email: viewer.email }
              : null,
            tools: await buildAppSdkTools(appId, tokenAuth),
            appId,
            version: head.version,
            captureScreenshot:
              viewer != null && current?.authorId === viewer.id,
          },
          // An external client renders in a foreign host whose sandbox CSP
          // may refuse cross-origin assets, so serve a self-contained
          // resource; Archestra's own session render keeps linked assets.
          { selfContained: !tokenAuth.isSessionAuth },
        ),
        _meta: {
          ui: {
            // Owned apps always render under the platform CSP — never a
            // stored, author-influenced one. MCP tools are the only data
            // egress; static assets come from the hardcoded CDN allowlist.
            csp: APP_PLATFORM_CSP,
            ...(head.uiPermissions ? { permissions: head.uiPermissions } : {}),
          },
        },
      },
    ],
  };
}

/**
 * Resolve an app-runtime Bearer token to its viewer. Apps are viewer-scoped
 * (per-user data partitions, per-viewer RBAC), so only tokens that yield a
 * concrete `userId` are accepted; an organization/team token resolves no viewer
 * and is rejected explicitly rather than silently failing later. This only
 * establishes identity — visibility of the specific app is enforced by the
 * caller via {@link AppModel.findByIdForCaller}.
 */
export type AppGatewayTokenAuth =
  | { ok: true; userId: string; organizationId: string; tokenId: string }
  | { ok: false; reason: "invalid" | "no_viewer" };

export async function validateAppGatewayToken(
  token: string,
): Promise<AppGatewayTokenAuth> {
  const userToken = await UserTokenModel.validateToken(token);
  if (userToken) {
    // Deactivated in the identity provider (SCIM): the token no longer works.
    if (await softDeletedUsers.isSoftDeleted(userToken.userId)) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      userId: userToken.userId,
      organizationId: userToken.organizationId,
      tokenId: userToken.id,
    };
  }
  // A valid service account token authenticates, but carries no viewer —
  // apps need one. Surface that distinctly so the route can explain it.
  if (await ServiceAccountModel.verifyToken(token)) {
    return { ok: false, reason: "no_viewer" };
  }
  return { ok: false, reason: "invalid" };
}

/**
 * Resolve a shareable-App connector OAuth access token to its viewer. The native
 * connector flow mints an audience-bound token (see the token endpoint), and the
 * connector accepts it only when bound to its own canonical URI and resolving a
 * single viewer. Unlike the personal-token path, an OAuth token is not
 * organization-scoped, so the viewer is confirmed a member of the app's
 * organization here — `userHasAppAccess` trusts the caller's org for an
 * org-scoped app, so the membership check is what holds the org boundary.
 */
export async function validateAppConnectorOAuthToken(params: {
  token: string;
  appId: string;
  connectorResourceUri: string;
}): Promise<AppGatewayTokenAuth> {
  const accessToken = await OAuthAccessTokenModel.getByTokenHash(
    OAuthAccessTokenModel.hashTokenForLookup(params.token),
  );
  if (
    !accessToken ||
    accessToken.refreshTokenRevoked ||
    accessToken.expiresAt < new Date()
  ) {
    return { ok: false, reason: "invalid" };
  }
  // Audience binding alone is not authorization: a client can bind any token to
  // the connector by passing the resource, so a token consented to a lesser
  // scope (e.g. `openid profile`) must not reach the connector without the mcp
  // scope the user actually consented to. Parallels the gateway scope check.
  if (!accessToken.scopes?.includes(MCP_GATEWAY_OAUTH_SCOPE)) {
    return { ok: false, reason: "invalid" };
  }
  // The token's audience must equal this connector's own canonical URI: an
  // unbound token, a gateway token, or another app's token is rejected.
  if (
    accessToken.referenceId !==
    appConnectorAudienceRef(params.connectorResourceUri)
  ) {
    return { ok: false, reason: "invalid" };
  }
  // A token with no acting user (client credentials) carries no viewer.
  if (!accessToken.userId) {
    return { ok: false, reason: "no_viewer" };
  }
  if (await softDeletedUsers.isSoftDeleted(accessToken.userId)) {
    return { ok: false, reason: "invalid" };
  }
  const app = await AppModel.findById(params.appId);
  if (!app) {
    return { ok: false, reason: "invalid" };
  }
  const membership = await MemberModel.getByUserId(
    accessToken.userId,
    app.organizationId,
  );
  if (!membership) {
    return { ok: false, reason: "invalid" };
  }
  return {
    ok: true,
    userId: accessToken.userId,
    organizationId: app.organizationId,
    tokenId: `${OAUTH_TOKEN_ID_PREFIX}${accessToken.id}`,
  };
}

/**
 * The app endpoint's tool list (assigned upstream tools + the App Data Store
 * built-ins), RBAC-filtered for the viewing user. Shared by the MCP
 * tools/list handler and the SDK bootstrap.
 */
async function buildPermittedAppToolList(
  appId: string,
  tokenAuth: TokenAuthContext,
): Promise<McpListTool[]> {
  const candidates = await buildAppToolList(appId);
  const permittedNames = await filterToolNamesByPermission(
    candidates.map((t) => t.name),
    tokenAuth.userId,
    tokenAuth.organizationId,
  );
  return candidates.filter((t) => permittedNames.has(t.name));
}

/**
 * The assigned-tool descriptors embedded into the SDK bootstrap for
 * `archestra.tools.list()`: only tools the app's HTML can actually call —
 * RBAC-permitted upstream tools that don't exclude the "app" surface via
 * `_meta.ui.visibility`, plus the file built-ins and the usage reports, which
 * the app reaches through `archestra.tools.call` and so must be able to
 * discover. The App Data Store
 * built-ins stay absent (apps reach them through `archestra.storage`).
 */
async function buildAppSdkTools(
  appId: string,
  tokenAuth: TokenAuthContext,
): Promise<AppSdkTool[]> {
  const permitted = await buildPermittedAppToolList(appId, tokenAuth);
  return permitted
    .filter((tool) => {
      const shortName = archestraMcpBranding.getToolShortName(tool.name);
      if (shortName === null) return true;
      return (
        isAppFileToolShortName(shortName) ||
        isAppUsageReportToolShortName(shortName)
      );
    })
    .filter((tool) => {
      const visibility = (
        tool._meta as { ui?: { visibility?: string[] } } | undefined
      )?.ui?.visibility;
      return !visibility || visibility.includes("app");
    })
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? null,
      inputSchema: tool.inputSchema,
    }));
}

function buildAppLaunchTool(appId: string, app: App): McpListTool {
  return {
    name: APP_LAUNCH_TOOL_NAME,
    title: appLaunchToolTitle(app.name),
    description: appLaunchToolDescription(app.name),
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { resourceUri: getArchestraAppResourceUri(appId) } },
  };
}

async function buildAppToolList(appId: string): Promise<McpListTool[]> {
  const upstream = await AppToolModel.getToolsForApp(appId);
  // Trim the runtime list to the app's bound environment (plus the Default
  // baseline) so it never offers a tool the call-time gate would refuse. UX
  // hygiene only — the hard fence is gateAppToolCall.
  const app = await AppModel.findById(appId);
  const inEnvIds = await ToolModel.filterToolIdsInEnvironmentOrDefault(
    upstream.map((tool) => tool.id),
    app?.environmentId ?? null,
  );
  const upstreamTools: McpListTool[] = upstream
    .filter((tool) => inEnvIds.has(tool.id))
    .map((tool) => {
      const meta = tool.meta as {
        annotations?: McpListTool["annotations"];
        _meta?: McpListTool["_meta"];
      } | null;
      return {
        name: tool.name,
        title: tool.name,
        description: tool.description ?? undefined,
        inputSchema: normalizeToolInputSchema(tool.parameters),
        annotations: meta?.annotations ?? {},
        _meta: meta?._meta ?? {},
      };
    });

  const builtInTools = getArchestraMcpTools()
    .filter((tool) => {
      const shortName = archestraMcpBranding.getToolShortName(tool.name);
      return shortName !== null && isAppRuntimeBuiltinAvailable(shortName);
    })
    .map((tool): McpListTool => {
      // The runtime LLM completion, the file tools and the usage reports stay
      // in tools/list (so an app's own tools/call is still relayed by a foreign
      // host) but are marked app-only: a host's model must not spend the
      // viewer's metered LLM budget, roam their app files or read their cost
      // data directly. Other built-ins (the data store) stay
      // model-visible.
      const shortName = archestraMcpBranding.getToolShortName(tool.name);
      if (
        shortName === TOOL_APP_LLM_COMPLETE_SHORT_NAME ||
        shortName === TOOL_LIST_AGENT_RUNS_SHORT_NAME ||
        (shortName !== null &&
          (isAppFileToolShortName(shortName) ||
            isAppUsageReportToolShortName(shortName)))
      ) {
        return withAppOnlyVisibility(tool);
      }
      return tool;
    });

  return [...upstreamTools, ...builtInTools];
}

/** Mark a tool callable by the app's own code but invisible to the host model. */
function withAppOnlyVisibility(tool: McpListTool): McpListTool {
  const meta = (tool._meta ?? {}) as Record<string, unknown>;
  const ui = (meta.ui ?? {}) as Record<string, unknown>;
  return { ...tool, _meta: { ...meta, ui: { ...ui, visibility: ["app"] } } };
}
