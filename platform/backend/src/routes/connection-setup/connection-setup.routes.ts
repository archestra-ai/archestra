import { createHash } from "node:crypto";
import {
  RouteId,
  STARTUP_GUARD_FORMAT_VERSION,
  SupportedProvidersSchema,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { CacheKey } from "@/cache-manager";
import {
  AgentModel,
  ConnectionSetupModel,
  OrganizationModel,
  TeamModel,
  VirtualApiKeyModel,
} from "@/models";
import {
  buildSetupCommand,
  proxyBaseUrlToOrigin,
  renderSetupScript,
} from "@/services/agent-connection-setup";
import { buildDesktopInstallerBundle } from "@/services/agent-connection-setup/desktop/connection-setup-desktop-bundle";
import {
  StartupGuardArtifactRequestSchema,
  StartupGuardArtifactSchema,
  startupGuardArtifact,
} from "@/services/agent-connection-setup/guard/startup-guard-artifact";
import { CURSOR_DISCONNECT_UNTIL_HEADER } from "@/services/agent-connection-setup/payloads/cursor-guardrails-hook";
import { CURSOR_WEB_CALL_HEADER } from "@/services/agent-connection-setup/payloads/cursor-web-tools";
import { managedRuntimeManifest } from "@/services/agent-connection-setup/payloads/managed-runtime";
import { getConnectionManagedInstructions } from "@/services/connection-managed-instructions";
import {
  authenticateConnectionRuntime,
  loadManagedRuntimeCatalog,
} from "@/services/connection-runtime";
import {
  ensureConnectionPassthroughKey,
  ensureConnectionVirtualKey,
  readVirtualKeyValue,
} from "@/services/connection-setup";
import {
  assertConnectLlmProxyEnabled,
  CreateConnectionSetupBodySchema,
  createConnectionSetup,
  requireLlmProxyAccess,
} from "@/services/connection-setup-create";
import {
  CursorHookRequestSchema,
  handleCursorHook,
} from "@/services/cursor-guardrails-hooks";
import {
  ApiError,
  ConnectionSetupClientIdSchema,
  constructResponseSchema,
} from "@/types";
import {
  CONNECTION_HEALTH_PATH,
  CONNECTION_HOOKS_CURSOR_PATH,
  CONNECTION_INSTRUCTIONS_PATH,
  CONNECTION_RUNTIME_PATH,
  CONNECTION_SETUP_SCRIPT_PREFIX,
  CONNECTION_STARTUP_GUARD_PATH,
} from "../route-paths";
import { redeemConnectionSetup } from "./redemption";

/**
 * Non-fatal signal that the bound Anthropic key couldn't be confirmed to have a
 * usable balance. `insufficient_balance` = remaining usage balance is too low,
 * whether out of credit or over a usage/spend limit (do-not-retry); `unverified`
 * = the check itself failed transiently (retry-friendly).
 */
const ConnectionCreditWarningSchema = z.object({
  kind: z.enum(["insufficient_balance", "unverified"]),
  /** Display name of the provider API key the warning is about. */
  keyName: z.string(),
});

const CreateConnectionSetupResponseSchema = z.object({
  id: z.string().uuid(),
  command: z.string(),
  installerUrl: z.string().optional(),
  expiresAt: z.date(),
  tokenStart: z.string(),
  /** Present when the bound Anthropic key has no (confirmable) credit. */
  creditWarning: ConnectionCreditWarningSchema.optional(),
  plugins: z.array(
    z.object({
      id: z.string().uuid(),
      pluginSlug: z.string(),
      displayName: z.string(),
      clientType: ConnectionSetupClientIdSchema,
    }),
  ),
});

const CreateConnectionVirtualKeyBodySchema = z.object({
  provider: SupportedProvidersSchema,
});

const CreateConnectionVirtualKeyResponseSchema = z.object({
  /** Raw virtual key value, returned exactly once for the user to paste. */
  value: z.string(),
  /** Display name of the key (for revocation guidance). */
  name: z.string(),
  /** Present when the bound Anthropic key has no (confirmable) credit. */
  creditWarning: ConnectionCreditWarningSchema.optional(),
});

const CreateConnectionPassthroughKeyBodySchema = z.object({
  /** LLM proxy the passthrough key is scoped to (added to its allowed list). */
  llmProxyId: z.string().uuid(),
});

const CreateConnectionPassthroughKeyResponseSchema = z.object({
  /** Raw passthrough key value, returned exactly once for the user to paste. */
  value: z.string(),
  /** Display name of the key (for revocation guidance). */
  name: z.string(),
});

const ConnectionHealthRefSchema = z.string().min(1).max(256);

const ConnectionHealthQuerySchema = z.object({
  /** MCP gateway id or slug, exactly as embedded in the client's config. */
  mcp: ConnectionHealthRefSchema.optional(),
  /** LLM proxy id or slug, exactly as embedded in the client's config. */
  llm: ConnectionHealthRefSchema.optional(),
});

const ConnectionHealthStatusSchema = z.enum(["ok", "down"]);

const ConnectionHealthResponseSchema = z.object({
  /**
   * One entry per requested query param. "down" deliberately conflates every
   * per-resource failure mode (deleted, never existed, wrong type) — the
   * endpoint discloses no more than "claude will not reach this". Always a
   * 200: the startup guard treats any response without a "down" marker (the
   * 404 an older backend returns for this then-unknown route, or a 429) as
   * "can't tell" and stays green, so version skew and rate limiting can
   * never read as an outage.
   */
  mcp: ConnectionHealthStatusSchema.optional(),
  llm: ConnectionHealthStatusSchema.optional(),
  /**
   * The running instance's monotonic startup-guard format version. The guard is
   * stamped with this at connect time and, on every launch, nudges a re-connect
   * only when this value is STRICTLY GREATER than its own — so a rollback or an
   * older instance (equal-or-lower number) stays silent. Non-secret. Older
   * guards ignore the field; a newer guard talking to an older backend that
   * omits it simply skips the check.
   */
  guardVersion: z.number().int().nonnegative(),
  /**
   * The prefix of the gateway's built-in tool names, e.g. `archestra__`.
   * White-labeling changes it after connect, and the startup guard moves the
   * client's allow rules for those tools to it. Non-secret: it derives from
   * the app name the sign-in page already shows.
   */
  mcpToolPrefix: z.string(),
});

const connectionSetupRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.post(
    CONNECTION_STARTUP_GUARD_PATH,
    {
      bodyLimit: 512 * 1024,
      schema: {
        operationId: RouteId.RenderStartupGuard,
        description:
          "Render a credential-free startup check without replaying connection setup.",
        tags: ["Connection Setups"],
        body: StartupGuardArtifactRequestSchema,
        response: constructResponseSchema(StartupGuardArtifactSchema),
      },
    },
    async (request) => {
      const [requesterLimited, globallyLimited] = await Promise.all([
        isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-guard-render-${connectionHealthRequesterKey(request)}`,
          { windowMs: 60_000, maxRequests: 30 },
        ),
        isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-guard-render-global`,
          { windowMs: 60_000, maxRequests: 600 },
        ),
      ]);
      if (requesterLimited || globallyLimited)
        throw new ApiError(429, "Too many requests");
      return startupGuardArtifact(request.body);
    },
  );

  fastify.get(
    CONNECTION_RUNTIME_PATH,
    {
      schema: {
        operationId: RouteId.GetConnectionRuntime,
        description:
          "Read executable managed launcher/plugin artifacts using a distinct installation update capability. Consumed connection, revocation, live membership and resource access are rechecked. Does not replay installation or issue credentials.",
        tags: ["Connection Setups"],
        response: constructResponseSchema(
          z.object({
            format: z.literal(1),
            installation: z.string().uuid(),
            clientId: z.enum(["opencode", "kilo"]),
            artifacts: z.record(
              z.string(),
              z.object({
                source: z.string(),
                sha256: z.string().regex(/^[a-f0-9]{64}$/),
              }),
            ),
          }),
        ),
      },
    },
    async (request, reply) => {
      if (
        await isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-runtime-${connectionHealthRequesterKey(request)}`,
          { windowMs: 60_000, maxRequests: 60 },
        )
      )
        throw new ApiError(429, "Too many requests");
      const bearer =
        /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
      const installation = await authenticateConnectionRuntime(bearer);
      reply.header("Cache-Control", "no-store");
      return managedRuntimeManifest({
        installation: installation.setupId,
        clientId: installation.clientId,
        catalog: await loadManagedRuntimeCatalog(installation),
      });
    },
  );
  fastify.get(
    CONNECTION_INSTRUCTIONS_PATH,
    {
      schema: {
        operationId: RouteId.GetConnectionInstructions,
        description:
          "Read current managed instructions with an installation-scoped read-only credential. Live membership and gateway access are rechecked.",
        tags: ["Connection Setups"],
        response: constructResponseSchema(
          z.object({
            instructions: z.string().max(20000).nullable(),
            version: z.string(),
          }),
        ),
      },
    },
    async (request, reply) => {
      if (
        await isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-instructions-${connectionHealthRequesterKey(request)}`,
          { windowMs: 60_000, maxRequests: 60 },
        )
      )
        throw new ApiError(429, "Too many requests");
      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("Bearer "))
        throw new ApiError(401, "Instruction credential required");
      const result = await getConnectionManagedInstructions(
        authorization.slice(7),
      );
      return reply.header("Cache-Control", "no-store").send(result);
    },
  );

  fastify.post(
    CONNECTION_HOOKS_CURSOR_PATH,
    {
      // A tool result travels in the event; the hook helper truncates it.
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        operationId: RouteId.ReportCursorHookEvent,
        description:
          "Report one Cursor hook step with an installation-scoped hook credential. Guardrails rule on tool calls in chats that do not pass through the LLM proxy. Live membership and gateway access are rechecked.",
        tags: ["Connection Setups"],
        body: CursorHookRequestSchema,
        response: constructResponseSchema(
          z.object({
            permission: z.enum(["allow", "deny", "ask"]).optional(),
            user_message: z.string().optional(),
            agent_message: z.string().optional(),
            updated_input: z.record(z.string(), z.unknown()).optional(),
            updated_mcp_tool_output: z.string().optional(),
            additional_context: z.string().optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      if (
        await isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-cursor-hooks-${connectionHealthRequesterKey(request)}`,
          { windowMs: 60_000, maxRequests: 1200 },
        )
      )
        throw new ApiError(429, "Too many requests");
      const authorization = request.headers.authorization;
      if (!authorization?.startsWith("Bearer "))
        throw new ApiError(401, "Hook credential required");
      const parentCall = request.headers[CURSOR_WEB_CALL_HEADER];
      const { answer, disconnectUntil } = await handleCursorHook({
        token: authorization.slice(7),
        request: request.body,
        parentCall: typeof parentCall === "string" ? parentCall : undefined,
      });
      if (disconnectUntil !== undefined)
        reply.header(CURSOR_DISCONNECT_UNTIL_HEADER, String(disconnectUntil));
      return reply.header("Cache-Control", "no-store").send(answer);
    },
  );

  fastify.get(
    CONNECTION_HEALTH_PATH,
    {
      schema: {
        operationId: RouteId.GetConnectionHealth,
        description:
          "Health of the remotes a connected client is wired to, one request for all of them. " +
          "Public: used by the Claude Code startup guard before every launch, from machines with no session. " +
          "Reports only ok/down per requested remote, the launch check's format version, and the gateway's tool prefix.",
        tags: ["Connection Setups"],
        querystring: ConnectionHealthQuerySchema,
        response: constructResponseSchema(ConnectionHealthResponseSchema),
      },
    },
    async (request) => {
      // Heavy per-requester limit plus a fair instance-wide backstop: a
      // launch fires one request, so 30/min per requester is generous for
      // humans and hostile to id/slug enumeration; the global bucket caps
      // what a distributed scan can extract regardless of identities.
      const [requesterLimited, globallyLimited] = await Promise.all([
        isRateLimited(
          `${CacheKey.ConnectionHealthRateLimit}-${connectionHealthRequesterKey(request)}`,
          { windowMs: 60_000, maxRequests: 30 },
        ),
        isRateLimited(`${CacheKey.ConnectionHealthRateLimit}-global`, {
          windowMs: 60_000,
          maxRequests: 600,
        }),
      ]);
      if (requesterLimited || globallyLimited) {
        throw new ApiError(429, "Too many requests");
      }

      const { mcp, llm } = request.query;
      const [mcpExists, llmExists] = await Promise.all([
        mcp
          ? AgentModel.existsByIdOrSlugAndType({
              idOrSlug: mcp,
              agentType: "mcp_gateway",
            })
          : null,
        llm
          ? AgentModel.existsByIdOrSlugAndType({
              idOrSlug: llm,
              agentType: "llm_proxy",
            })
          : null,
      ]);

      const statusOf = (exists: boolean | null) =>
        exists === null
          ? undefined
          : exists
            ? ("ok" as const)
            : ("down" as const);
      return {
        mcp: statusOf(mcpExists),
        llm: statusOf(llmExists),
        guardVersion: STARTUP_GUARD_FORMAT_VERSION,
        mcpToolPrefix: archestraMcpBranding.toolPrefix,
      };
    },
  );

  fastify.post(
    "/api/connection-setups",
    {
      schema: {
        operationId: RouteId.CreateConnectionSetup,
        description:
          "Persist /connection wizard selections and return a one-time `curl | bash` command. " +
          "The command's setup token is shown exactly once and expires after 15 minutes.",
        tags: ["Connection Setups"],
        body: CreateConnectionSetupBodySchema,
        response: constructResponseSchema(CreateConnectionSetupResponseSchema),
      },
    },
    async ({ body, headers, organizationId, user }, reply) => {
      const { setup, rawToken, creditWarning, plugins, baseUrl } =
        await createConnectionSetup({
          body,
          organizationId,
          user,
          requestOrigin: headers.origin,
        });
      const { clientId, platform } = body;

      return reply.send({
        id: setup.id,
        command: buildSetupCommand({
          origin: proxyBaseUrlToOrigin(baseUrl),
          rawToken,
          platform,
        }),
        installerUrl:
          clientId === "claude-desktop"
            ? `${proxyBaseUrlToOrigin(baseUrl)}${CONNECTION_SETUP_SCRIPT_PREFIX}/${rawToken}?download=desktop`
            : undefined,
        expiresAt: setup.expiresAt,
        tokenStart: setup.tokenStart,
        creditWarning,
        plugins: plugins.map(({ id, pluginSlug, displayName, clientType }) => ({
          id,
          pluginSlug,
          displayName,
          clientType,
        })),
      });
    },
  );

  fastify.post(
    "/api/connection-setups/virtual-key",
    {
      schema: {
        operationId: RouteId.CreateConnectionVirtualKey,
        description:
          "Provision (or reuse) the caller's personal connection virtual key " +
          "for a provider and return its value once. Backs the manual " +
          "/connection flow's virtual-key option; mirrors the auto-provisioning " +
          "done by the one-command setup. Requires llmVirtualKey:create.",
        tags: ["Connection Setups"],
        body: CreateConnectionVirtualKeyBodySchema,
        response: constructResponseSchema(
          CreateConnectionVirtualKeyResponseSchema,
        ),
      },
    },
    async ({ body, organizationId, user }, reply) => {
      const { provider } = body;

      // Same gate as the virtual-key branch of CreateConnectionSetup: minting a
      // key requires the dedicated create permission.
      const canCreateVirtualKey = await userHasPermission(
        user.id,
        organizationId,
        "llmVirtualKey",
        "create",
      );
      if (!canCreateVirtualKey) {
        throw new ApiError(
          403,
          "You need llmVirtualKey:create permission to use a virtual key. Use your own provider key instead.",
        );
      }

      const organization = await OrganizationModel.getById(organizationId);
      if (!organization) {
        throw new ApiError(404, "Organization not found");
      }
      assertConnectLlmProxyEnabled(organization);

      const { virtualApiKeyId, creditWarning } =
        await ensureConnectionVirtualKey({
          organizationId,
          userId: user.id,
          userEmail: user.email,
          userTeamIds: await TeamModel.getUserTeamIds(user.id),
          provider,
        });

      const value = await readVirtualKeyValue(virtualApiKeyId);
      const virtualKey = await VirtualApiKeyModel.findById(virtualApiKeyId);
      if (!value || !virtualKey) {
        throw new ApiError(500, "Failed to provision a virtual key");
      }

      return reply.send({ value, name: virtualKey.name, creditWarning });
    },
  );

  fastify.post(
    "/api/connection-setups/passthrough-key",
    {
      schema: {
        operationId: RouteId.CreateConnectionPassthroughKey,
        description:
          "Provision (or reuse) the caller's personal passthrough virtual key " +
          "scoped to an LLM proxy and return its value once. Backs the manual " +
          "/connection flow's X-Archestra-Virtual-Key attribution step for " +
          "Claude Code and Claude Desktop. Requires llmVirtualKey:create.",
        tags: ["Connection Setups"],
        body: CreateConnectionPassthroughKeyBodySchema,
        response: constructResponseSchema(
          CreateConnectionPassthroughKeyResponseSchema,
        ),
      },
    },
    async ({ organizationId, user }, reply) => {
      // body.llmProxyId is accepted for client compatibility but ignored —
      // there is a single org-wide LLM Proxy now.

      // Same gate as the virtual-key route: minting a key requires the
      // dedicated create permission.
      const canCreateVirtualKey = await userHasPermission(
        user.id,
        organizationId,
        "llmVirtualKey",
        "create",
      );
      if (!canCreateVirtualKey) {
        throw new ApiError(
          403,
          "You need llmVirtualKey:create permission to create a passthrough key.",
        );
      }

      const organization = await OrganizationModel.getById(organizationId);
      if (!organization) {
        throw new ApiError(404, "Organization not found");
      }
      assertConnectLlmProxyEnabled(organization);

      // We're generating a connection for the LLM Proxy, so the caller must be
      // able to reach it.
      await requireLlmProxyAccess({ organizationId, userId: user.id });

      const virtualApiKeyId = await ensureConnectionPassthroughKey({
        organizationId,
        userId: user.id,
        userEmail: user.email,
      });

      const value = await readVirtualKeyValue(virtualApiKeyId);
      const virtualKey = await VirtualApiKeyModel.findById(virtualApiKeyId);
      if (!value || !virtualKey) {
        throw new ApiError(500, "Failed to provision a passthrough key");
      }

      return reply.send({ value, name: virtualKey.name });
    },
  );

  fastify.get(
    `${CONNECTION_SETUP_SCRIPT_PREFIX}/:token`,
    {
      schema: {
        operationId: RouteId.GetConnectionSetupScript,
        description:
          "Serve the rendered one-time setup script for a connection setup. " +
          "Authenticates via the one-time token in the path; the token is " +
          "consumed atomically on the first successful render.",
        tags: ["Connection Setups"],
        params: z.object({ token: z.string().min(20).max(256) }),
        querystring: z.object({ download: z.literal("desktop").optional() }),
        // no `response` schema: this endpoint returns text/plain bash, not
        // JSON. The global error handler still formats 4xx/5xx as JSON, and
        // the generated command uses `curl -f`, so error bodies are never
        // piped to bash.
      },
    },
    async (request, reply) => {
      const limited = await isRateLimited(
        `${CacheKey.ConnectionSetupScriptRateLimit}-${request.ip}`,
        { windowMs: 60_000, maxRequests: 10 },
      );
      if (limited) {
        throw new ApiError(429, "Too many requests");
      }

      const { token } = request.params;
      if (request.query.download === "desktop") {
        const setup = await ConnectionSetupModel.findByToken(token);
        if (!setup) throw new ApiError(404, "Unknown setup token");
        if (setup.consumedAt || setup.expiresAt <= new Date()) {
          throw new ApiError(
            410,
            "This installer has expired or was already used. Download a new installer from Connect.",
          );
        }
        if (setup.clientId !== "claude-desktop")
          throw new ApiError(
            400,
            "Desktop installer requires a Claude Desktop setup.",
          );
        // Downloading never consumes the ticket or packages a provider credential.
        // The existing script endpoint revalidates permissions when installation runs.
        const bundle = await buildDesktopInstallerBundle({
          origin: proxyBaseUrlToOrigin(setup.baseUrl),
          rawToken: token,
          platform: setup.platform,
          appName: archestraMcpBranding.appName,
          iconLogo: archestraMcpBranding.iconLogo,
        });
        return reply
          .header("Cache-Control", "no-store")
          .header(
            "Content-Disposition",
            'attachment; filename="Connect-Claude-Desktop.mcpb"',
          )
          .header("X-Content-Type-Options", "nosniff")
          .type("application/octet-stream")
          .send(bundle);
      }

      const desktopJson =
        request.headers.accept ===
        "application/vnd.archestra.desktop-setup+json";
      const script = await redeemConnectionSetup({
        token,
        check: (setup) => {
          if (desktopJson && setup.clientId !== "claude-desktop")
            throw new ApiError(
              400,
              "Desktop configuration requires a Claude Desktop setup.",
            );
        },
        render: ({ context }) =>
          desktopJson ? JSON.stringify(context) : renderSetupScript(context),
      });

      return reply
        .header(
          "Content-Type",
          desktopJson
            ? "application/json; charset=utf-8"
            : "text/plain; charset=utf-8",
        )
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(script);
    },
  );
};

export default connectionSetupRoutes;

// ===================================================================
// Internal helpers
// ===================================================================

/**
 * Rate-limit identity for the public health endpoint, most-specific wins:
 * the connection's virtual-key header when the caller sends one (hashed —
 * the raw secret never becomes a cache key), else the first X-Forwarded-For
 * hop, else the socket address. Spoofing any of these only moves the caller
 * into a different bucket, which is all a rate-limit key needs.
 */
function connectionHealthRequesterKey(request: {
  headers: Record<string, string | string[] | undefined>;
  ip: string;
}): string {
  const virtualKey = request.headers[VIRTUAL_KEY_HEADER.toLowerCase()];
  if (typeof virtualKey === "string" && virtualKey.length > 0) {
    return `vk-${createHash("sha256").update(virtualKey).digest("hex").slice(0, 32)}`;
  }
  const forwardedFor = request.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.length > 0) {
    const firstHop = forwardedFor.split(",")[0]?.trim();
    if (firstHop) return `xff-${firstHop}`;
  }
  return `ip-${request.ip}`;
}
