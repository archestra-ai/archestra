import { createHash } from "node:crypto";
import {
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  OPENCODE_PRIMARY_PROVIDERS,
  openCodePassthroughProviders,
  PROVIDER_MODEL_TIERS,
  providerDisplayNames,
  RouteId,
  STARTUP_GUARD_FORMAT_VERSION,
  type SupportedProvider,
  SupportedProvidersSchema,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import {
  connectPluginPlatform,
  takesPlugins,
} from "@archestra/shared/connect-defaults";
import {
  CONNECTION_SETUP_TOKEN_TTL_MS,
  connectionModelServesClient,
  defaultConnectionModel,
  INSTALLER_CLIENT_KEY_PROVIDERS,
  INSTALLER_CLIENT_LABELS,
  isOpenCodeFamilyClient,
} from "@archestra/shared/connection-setup";
import { openCodeFamilyRecord } from "@archestra/shared/opencode-family";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { CacheKey } from "@/cache-manager";
import {
  AgentModel,
  ConnectionSetupModel,
  ModelModel,
  OrganizationModel,
  PluginModel,
  SkillModel,
  TeamModel,
  VirtualApiKeyModel,
} from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import {
  buildSetupCommand,
  proxyBaseUrlToOrigin,
  renderSetupScript,
} from "@/services/agent-connection-setup";
import {
  ensurePrimaryProviderKey,
  getVirtualKeyProviderCatalog,
} from "@/services/agent-connection-setup/credentials/primary-providers";
import { buildDesktopInstallerBundle } from "@/services/agent-connection-setup/desktop/connection-setup-desktop-bundle";
import {
  StartupGuardArtifactRequestSchema,
  StartupGuardArtifactSchema,
  startupGuardArtifact,
} from "@/services/agent-connection-setup/guard/startup-guard-artifact";
import { CURSOR_DISCONNECT_UNTIL_HEADER } from "@/services/agent-connection-setup/payloads/cursor-guardrails-hook";
import { CURSOR_WEB_CALL_HEADER } from "@/services/agent-connection-setup/payloads/cursor-web-tools";
import { managedRuntimeManifest } from "@/services/agent-connection-setup/payloads/managed-runtime";
import { isAllowedBaseUrl } from "@/services/connection-base-urls";
import { getConnectionManagedInstructions } from "@/services/connection-managed-instructions";
import {
  authenticateConnectionRuntime,
  loadManagedRuntimeCatalog,
} from "@/services/connection-runtime";
import {
  type ConnectionCreditWarning,
  ensureConnectionPassthroughKey,
  ensureConnectionVirtualKey,
  readVirtualKeyValue,
} from "@/services/connection-setup";
import {
  assertPluginDeliveryBudget,
  findAccessibleGateway,
  findAccessibleLlmProxy,
  pluginUseChecker,
} from "@/services/connection-setup-access";
import {
  CursorHookRequestSchema,
  handleCursorHook,
} from "@/services/cursor-guardrails-hooks";
import { assertPersonalSubscriptionAllowed } from "@/services/integration-overrides";
import {
  ApiError,
  CONNECTION_SETUP_MAX_SKILLS,
  type ConnectionSetupClientId,
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
  ConnectionSetupProxyAuthSchema,
  constructResponseSchema,
  type Organization,
  PLUGIN_DELIVERY_MAX_COUNT,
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

/** Providers each scriptable client can be wired to (mirrors the wizard UI). */
const CLIENT_SUPPORTED_PROVIDERS: Record<
  ConnectionSetupClientId,
  readonly SupportedProvider[]
> = {
  "claude-code": ["anthropic", "bedrock"],
  "claude-desktop": ["anthropic"],
  codex: ["openai"],
  chatgpt: ["openai"],
  pi: INSTALLER_CLIENT_KEY_PROVIDERS.pi,
  "kimi-code": INSTALLER_CLIENT_KEY_PROVIDERS["kimi-code"],
  "grok-build": INSTALLER_CLIENT_KEY_PROVIDERS["grok-build"],
  // Cursor routes every model through the Unified Model API with one key that maps
  // many providers ("primary-providers"), never a single provider.
  cursor: [],
  "copilot-cli": [
    "openai",
    "azure",
    "openrouter",
    "vllm",
    "ollama",
    "groq",
    "mistral",
    "deepseek",
    "xai",
    "cerebras",
    "github-copilot",
  ],
  // OpenCode and Kilo Code route only the providers their plugin redirects
  // natively.
  ...openCodeFamilyRecord(() => openCodePassthroughProviders()),
};

/** Clients whose proxy setup mints one virtual key mapped to many providers. */
const MULTI_PROVIDER_KEY_CLIENTS: Partial<
  Record<ConnectionSetupClientId, { keyName: string }>
> = {
  cursor: { keyName: "Cursor model router" },
  pi: { keyName: "Pi model router" },
  ...openCodeFamilyRecord((client) => ({
    keyName: `${client.label} primary providers`,
  })),
};

const CreateConnectionSetupBodySchema = z.object({
  clientId: ConnectionSetupClientIdSchema,
  /** Target OS for the generated script; defaults to bash (macOS/Linux). */
  platform: ConnectionSetupPlatformSchema.default("macos"),
  baseUrl: z.string().url().max(2048),
  mcpGatewayId: z.string().uuid().optional(),
  // Accepted for client compatibility but ignored — the org's single LLM
  // Proxy is resolved server-side; `provider` alone opts the proxy in.
  llmProxyId: z.string().uuid().optional(),
  provider: SupportedProvidersSchema.optional(),
  /** Passthrough by default; "virtual-key" auto-provisions a personal key. */
  proxyAuth: ConnectionSetupProxyAuthSchema.optional(),
  /**
   * In passthrough (provider-key) mode, auto-provision a personal passthrough
   * key and inject the X-Archestra-Virtual-Key header so the proxy attributes
   * requests to the user. Defaults on; the UI exposes an opt-out. Best-effort:
   * silently skipped when the caller lacks llmVirtualKey:create.
   */
  attributePassthrough: z.boolean().default(true),
  /**
   * The provider key a virtual-key setup binds for a per-user provider when
   * the user can use more than one: their own GitHub Copilot sign-in, or an
   * organization's GitHub Copilot plan shared with them. Omitted, the setup
   * binds the user's own sign-in.
   */
  providerApiKeyId: z.string().uuid().optional(),
  /**
   * Explicit model for the Copilot CLI's provider wiring — the CLI refuses to
   * launch a BYOK provider without one, so the wizard's review step picks it.
   * The script applies it as COPILOT_MODEL. copilot-cli setups only.
   */
  model: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\x20-\x7E]+$/, "must be printable ASCII")
    .optional(),
  skills: z
    .object({
      skillIds: z
        .array(z.string().uuid())
        .min(1)
        .max(CONNECTION_SETUP_MAX_SKILLS),
      ttlDays: z.number().int().positive().max(3650).nullable(),
    })
    .optional(),
  /** Exact enabled/approved plugins reviewed by the connection page. */
  pluginIds: z
    .array(z.string().uuid())
    .max(PLUGIN_DELIVERY_MAX_COUNT)
    .optional(),
  /**
   * The skill list was left on everything offered: a later update rebuilds
   * it from what is offered then, instead of repeating these ids.
   */
  skillsDefault: z.boolean().default(false),
  /** The same for the plugin list. */
  pluginsDefault: z.boolean().default(false),
});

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
      const {
        clientId,
        platform,
        mcpGatewayId,
        provider: requestedProvider,
        proxyAuth = clientId === "grok-build" && requestedProvider === "xai"
          ? "native-session"
          : "provider-key",
        attributePassthrough,
        providerApiKeyId,
        model: requestedModel,
        skills,
        pluginIds: requestedPluginIds,
        skillsDefault,
        pluginsDefault,
      } = body;
      let provider = requestedProvider;
      let model = requestedModel;
      if (
        proxyAuth === "native-session" &&
        (clientId !== "grok-build" || requestedProvider !== "xai")
      )
        throw new ApiError(
          400,
          "Native Grok subscription mode requires Grok Build and xAI.",
        );
      if (
        clientId === "pi" &&
        (!mcpGatewayId ||
          (!requestedProvider && proxyAuth !== "primary-providers") ||
          (proxyAuth === "provider-key" && requestedProvider !== "openai") ||
          requestedPluginIds?.length)
      ) {
        throw new ApiError(
          400,
          "Pi requires an LLM proxy and an MCP gateway. Third-party plugins are not supported by this setup.",
        );
      }
      if (
        ((clientId === "pi" && proxyAuth === "provider-key") ||
          proxyAuth === "native-session") &&
        !attributePassthrough
      ) {
        throw new ApiError(
          400,
          "This native client requires a personal platform key for guardrails.",
        );
      }
      const allPrimary = proxyAuth === "primary-providers";
      const multiProviderKey = MULTI_PROVIDER_KEY_CLIENTS[clientId];
      if (allPrimary && !multiProviderKey) {
        throw new ApiError(
          400,
          "All primary providers is only supported for OpenCode, Kilo Code, Cursor and Pi setups",
        );
      }
      if (clientId === "cursor" && provider && !allPrimary) {
        throw new ApiError(
          400,
          "Cursor routes its models through the Unified Model API. Use primary-providers.",
        );
      }
      const baseUrl = body.baseUrl.replace(/\/+$/, "");

      if (
        !allPrimary &&
        provider &&
        !(
          isOpenCodeFamilyClient(clientId) && proxyAuth === "virtual-key"
            ? OPENCODE_PRIMARY_PROVIDERS
            : CLIENT_SUPPORTED_PROVIDERS[clientId]
        ).includes(provider)
      ) {
        throw new ApiError(
          400,
          `${provider} is not supported for ${clientId} setups`,
        );
      }
      if (clientId === "claude-desktop") {
        const endpoint = new URL(baseUrl);
        if (
          endpoint.protocol !== "https:" &&
          !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) &&
          !endpoint.hostname.endsWith(".localhost")
        ) {
          throw new ApiError(
            400,
            "Claude Desktop requires HTTPS, or HTTP on localhost, for connectors and marketplaces.",
          );
        }
      }
      if (
        model &&
        clientId !== "copilot-cli" &&
        clientId !== "claude-desktop" &&
        clientId !== "pi" &&
        clientId !== "kimi-code" &&
        clientId !== "grok-build"
      ) {
        throw new ApiError(
          400,
          "model is only supported for copilot-cli, claude-desktop, pi, kimi-code and grok-build setups",
        );
      }
      // A model the catalog knows to be served elsewhere would fail every
      // request; a model the catalog doesn't know is the user's to vouch for.
      if (model && provider && clientId === "copilot-cli") {
        const known = await ModelModel.findByProviderAndModelId(
          provider,
          model,
        );
        if (
          known &&
          !connectionModelServesClient({
            clientId,
            provider,
            supportedEndpoints: known.supportedEndpoints,
          })
        ) {
          throw new ApiError(
            400,
            `${model} is served only through Chat Completions on ${providerDisplayNames[provider] ?? provider}, and Copilot CLI connects through the Responses API. Choose another model.`,
          );
        }
      }
      // Kimi Code names one model in its provider entry. Without a choice,
      // use the provider's default.
      if (clientId === "kimi-code" && provider)
        model ??= PROVIDER_MODEL_TIERS[provider].normal;

      const organization = await OrganizationModel.getById(organizationId);
      if (
        !organization ||
        !isAllowedBaseUrl({
          baseUrl,
          organization,
          requestOrigin: headers.origin,
        })
      ) {
        throw new ApiError(
          400,
          "baseUrl is not an allowed connection endpoint",
        );
      }

      if (mcpGatewayId) {
        await requireGatewayAccess({
          agentId: mcpGatewayId,
          organizationId,
          userId: user.id,
        });
      }

      let virtualApiKeyId: string | null = null;
      let creditWarning: ConnectionCreditWarning | undefined;
      // The caller no longer picks a proxy: `provider` alone opts the LLM
      // Proxy in, and the org's single proxy is resolved server-side.
      let llmProxyId: string | null = null;
      if (provider || allPrimary) {
        assertConnectLlmProxyEnabled(organization);
        if (proxyAuth === "native-session") {
          await assertPersonalSubscriptionAllowed({
            organizationId,
            provider: "xai",
          });
        }
        if (
          clientId === "claude-desktop" &&
          proxyAuth === "provider-key" &&
          provider === "anthropic"
        ) {
          await assertPersonalSubscriptionAllowed({
            organizationId,
            provider: "anthropic",
          });
        }
        llmProxyId = (
          await requireLlmProxyAccess({ organizationId, userId: user.id })
        ).id;
        if (proxyAuth === "virtual-key" || allPrimary) {
          // Minting a virtual key requires the same permission as the
          // dedicated create endpoint (RouteId.CreateVirtualApiKey).
          const canCreateVirtualKey = await userHasPermission(
            user.id,
            organizationId,
            "llmVirtualKey",
            "create",
          );
          if (!canCreateVirtualKey) {
            throw new ApiError(
              403,
              "You need llmVirtualKey:create permission to use a virtual key. Choose the provider-key option instead.",
            );
          }
          // The standard key is personal-scoped (authorId = the acting user), so
          // it carries the user's identity on its own — the proxy attributes the
          // request to that owner. No passthrough key is needed in this mode.
          const mappedKeys =
            organization.connectionClientProviderKeys?.[clientId] ?? null;
          if (allPrimary && multiProviderKey) {
            const primary = await ensurePrimaryProviderKey({
              keyName: multiProviderKey.keyName,
              supportedProviders: INSTALLER_CLIENT_KEY_PROVIDERS[clientId],
              mappedKeys,
              includeFutureProviders:
                organization.connectionClientFutureProviders?.[clientId] ??
                false,
              organizationId,
              userId: user.id,
              userTeamIds: await TeamModel.getUserTeamIds(user.id),
            });
            virtualApiKeyId = primary.virtualApiKeyId;
            // Pi resolves the requested provider/model from the full key catalog.
            // The first primary mapping is not necessarily that selection.
            if (clientId !== "pi") provider = primary.provider;
          } else if (provider) {
            ({ virtualApiKeyId, creditWarning } =
              await ensureConnectionVirtualKey({
                organizationId,
                userId: user.id,
                userEmail: user.email,
                userTeamIds: await TeamModel.getUserTeamIds(user.id),
                provider,
                clientId,
                includeFutureProviders:
                  organization.connectionClientFutureProviders?.[clientId] ??
                  false,
                preferredProviderKeyId:
                  mappedKeys?.find((key) => key.provider === provider)
                    ?.providerApiKeyId ?? null,
                selectedProviderKeyId: providerApiKeyId ?? null,
              }));
          }
          // Fail here, where the Connect page shows the message, rather than
          // when the installer downloads its script.
          if (
            (isOpenCodeFamilyClient(clientId) || clientId === "pi") &&
            virtualApiKeyId &&
            provider
          ) {
            await getVirtualKeyProviderCatalog({
              supportedProviders: INSTALLER_CLIENT_KEY_PROVIDERS[clientId],
              clientLabel: INSTALLER_CLIENT_LABELS[clientId],
              provider: allPrimary ? undefined : provider,
              mappedKeys,
              organizationId,
              userId: user.id,
              userTeamIds: await TeamModel.getUserTeamIds(user.id),
              virtualApiKeyId,
            });
          }
        } else if (
          // provider-key mode is passthrough: the script only rewires the base
          // URL and the user keeps their own provider credentials. We also
          // attribute requests to the user via X-Archestra-Virtual-Key, reusing
          // the (otherwise-null) virtualApiKeyId column to carry the passthrough
          // key id. Applies to Claude Code (Anthropic subscription or the user's
          // own Bedrock credentials), Codex (the user's own OpenAI key), and the
          // Copilot CLI (GitHub Copilot subscription, via COPILOT_PROVIDER_HEADERS).
          // Best-effort: silently skipped without llmVirtualKey:create.
          attributePassthrough &&
          (((clientId === "claude-code" || clientId === "claude-desktop") &&
            (provider === "anthropic" || provider === "bedrock")) ||
            ((clientId === "codex" ||
              clientId === "chatgpt" ||
              clientId === "pi") &&
              provider === "openai") ||
            (clientId === "kimi-code" &&
              (provider === "kimi-code" || provider === "kimi")) ||
            (clientId === "copilot-cli" && provider === "github-copilot") ||
            clientId === "grok-build" ||
            isOpenCodeFamilyClient(clientId))
        ) {
          const canCreateVirtualKey = await userHasPermission(
            user.id,
            organizationId,
            "llmVirtualKey",
            "create",
          );
          if (
            (clientId === "pi" || proxyAuth === "native-session") &&
            !canCreateVirtualKey
          ) {
            throw new ApiError(
              403,
              "Native guardrails require permission to create a personal platform key.",
            );
          }
          if (canCreateVirtualKey) {
            virtualApiKeyId = await ensureConnectionPassthroughKey({
              organizationId,
              userId: user.id,
              userEmail: user.email,
            });
          }
        }
      }

      if (clientId === "pi") {
        if (
          (proxyAuth === "virtual-key" || proxyAuth === "primary-providers") &&
          virtualApiKeyId
        ) {
          const catalog = await getVirtualKeyProviderCatalog({
            supportedProviders: allPrimary
              ? INSTALLER_CLIENT_KEY_PROVIDERS.pi
              : provider
                ? [provider]
                : [],
            provider: allPrimary ? undefined : provider,
            clientLabel: "Pi",
            mappedKeys: organization.connectionClientProviderKeys?.pi ?? null,
            organizationId,
            userId: user.id,
            userTeamIds: await TeamModel.getUserTeamIds(user.id),
            virtualApiKeyId,
          });
          const selected = provider
            ? catalog.find((entry) => entry.provider === provider)
            : ((model
                ? catalog.find((entry) =>
                    entry.models.some((item) => item.id === model),
                  )
                : catalog.find((entry) => entry.provider === "openai")) ??
              catalog[0]);
          provider = selected?.provider;
          model ??=
            provider && selected
              ? (defaultConnectionModel({
                  provider,
                  modelIds: selected.models.map((item) => item.id),
                }) ?? undefined)
              : undefined;
          if (!selected?.models.some((item) => item.id === model)) {
            throw new ApiError(
              400,
              "Choose a model served by Pi's configured provider key before connecting.",
            );
          }
        }
        if (!model)
          throw new ApiError(
            400,
            "Choose a model served by your configured provider before connecting Pi.",
          );
      }

      if (skills) {
        assertConnectSkillsEnabled(organization);
        await requireSkillRead({ userId: user.id, organizationId });
        await assertSkillsBelongToOrg({
          skillIds: skills.skillIds,
          organizationId,
        });
      }

      let plugins: Awaited<
        ReturnType<typeof PluginModel.findDeliverableForClient>
      > = [];
      if (requestedPluginIds !== undefined) {
        if (clientId === "grok-build" && requestedPluginIds.length > 0)
          throw new ApiError(
            400,
            "Grok connections deliver native skills only, not plugins",
          );
        const uniqueIds = Array.from(new Set(requestedPluginIds));
        if (uniqueIds.length !== requestedPluginIds.length) {
          throw new ApiError(400, "pluginIds must be unique");
        }
        if (uniqueIds.length > 0) {
          assertConnectPluginsEnabled(organization);
          const canUse = await pluginUseChecker({
            userId: user.id,
            organizationId,
          });
          if (!uniqueIds.every(canUse)) {
            throw new ApiError(
              403,
              "You need permission to use every selected plugin to install it",
            );
          }
          await assertPluginDeliveryBudget({
            ids: uniqueIds,
            organizationId,
          });
          plugins = await PluginModel.findApprovedByIds({
            ids: uniqueIds,
            organizationId,
          });
          if (plugins.length !== uniqueIds.length) {
            throw new ApiError(404, "Plugin not found or not approved");
          }
          if (plugins.some((plugin) => plugin.clientType !== clientId)) {
            throw new ApiError(
              400,
              "Plugins must target the selected connection client",
            );
          }
          const requiredPlatform = connectPluginPlatform(platform);
          if (
            plugins.some(
              (plugin) => !plugin.supportedPlatforms.includes(requiredPlatform),
            )
          ) {
            throw new ApiError(
              400,
              `Every selected plugin must support ${requiredPlatform}`,
            );
          }
        }
      } else if (
        takesPlugins(clientId) &&
        organization.connectionPluginsEnabled
      ) {
        // Every deliverable plugin the user may use among those the Plugins
        // list shows them: their own, those shared with them, and those
        // shared with the organization. A plugin an admin reaches only
        // through organization-wide authority (someone's unshared draft) is
        // not installed unasked; it can still be named explicitly above. The
        // budget applies to what this user installs, not the whole catalog.
        const canUse = await pluginUseChecker({
          userId: user.id,
          organizationId,
        });
        const deliverable = await PluginModel.findDeliverableMetadataForClient({
          organizationId,
          clientType: clientId,
          platform: connectPluginPlatform(platform),
          access: await ResourcePermissionSubjectModel.resolveAccessFilter({
            userId: user.id,
            organizationId,
            relations: DEFAULT_RESOURCE_ACCESS_RELATIONS,
          }),
        });
        const ids = deliverable
          .map((plugin) => plugin.id)
          .filter((id) => canUse(id));
        if (ids.length > 0) {
          await assertPluginDeliveryBudget({ ids, organizationId });
          plugins = await PluginModel.findApprovedByIds({
            ids,
            organizationId,
          });
        }
      }
      const pluginIds = plugins.map((plugin) => plugin.id);
      if (!mcpGatewayId && !llmProxyId && !skills && pluginIds.length === 0) {
        throw new ApiError(
          400,
          "Select at least one of: MCP gateway, LLM proxy, skills, or an enabled plugin",
        );
      }

      const { setup, rawToken } = await ConnectionSetupModel.create({
        organizationId,
        userId: user.id,
        clientId,
        platform,
        baseUrl,
        mcpGatewayId: mcpGatewayId ?? null,
        llmProxyId,
        provider: provider ?? null,
        proxyAuth,
        model: model ?? null,
        virtualApiKeyId,
        includeSkills: Boolean(skills),
        skillLinkTtlDays: skills?.ttlDays ?? null,
        skillIds: skills?.skillIds ?? [],
        pluginIds,
        skillsDefault,
        pluginsDefault,
        expiresAt: new Date(Date.now() + CONNECTION_SETUP_TOKEN_TTL_MS),
      });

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

/** POST-time variant of findAccessibleGateway: failures are user-facing errors. */
async function requireGatewayAccess(params: {
  agentId: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  const agent = await findAccessibleGateway(params);
  if (!agent) {
    // 404 (not 403) so resource existence is not leaked across teams/orgs
    throw new ApiError(404, "MCP gateway not found");
  }
}

/** POST-time variant of findAccessibleLlmProxy: missing access is user-facing. */
async function requireLlmProxyAccess(params: {
  organizationId: string;
  userId: string;
}) {
  const proxy = await findAccessibleLlmProxy(params);
  if (!proxy) {
    throw new ApiError(
      403,
      "You need llmProxy:read permission to route through the LLM Proxy.",
    );
  }
  return proxy;
}

/**
 * Installing shared skills needs only `skill:read`: the setup script registers
 * the deployment's shared marketplace URL, which serves each caller exactly the
 * skills they may already read. Publishing a *snapshot* of a chosen set is
 * still admin-only, and is enforced where a share link is actually minted.
 */
async function requireSkillRead(params: {
  userId: string;
  organizationId: string;
}): Promise<void> {
  const canReadSkills = await userHasPermission(
    params.userId,
    params.organizationId,
    "skill",
    "read",
  );
  if (!canReadSkills) {
    throw new ApiError(403, "Skill read permission required to install skills");
  }
}

async function assertSkillsBelongToOrg(params: {
  skillIds: string[];
  organizationId: string;
}): Promise<void> {
  const skills = await SkillModel.findByIds(params.skillIds);
  const skillMap = new Map(skills.map((s) => [s.id, s]));
  for (const skillId of params.skillIds) {
    const skill = skillMap.get(skillId);
    if (!skill || skill.organizationId !== params.organizationId) {
      // 404 (not 403) so org membership is not leaked
      throw new ApiError(404, "Skill not found");
    }
  }
}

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

const CONNECT_LLM_PROXY_DISABLED =
  "Connecting the LLM Proxy is disabled for this organization";
const CONNECT_SKILLS_DISABLED =
  "Connecting skills is disabled for this organization";
const CONNECT_PLUGINS_DISABLED =
  "Connecting plugins is disabled for this organization";

function assertConnectLlmProxyEnabled(organization: Organization): void {
  if (!organization.connectionLlmProxyEnabled) {
    throw new ApiError(403, CONNECT_LLM_PROXY_DISABLED);
  }
}

function assertConnectSkillsEnabled(organization: Organization): void {
  if (!organization.connectionSkillsEnabled) {
    throw new ApiError(403, CONNECT_SKILLS_DISABLED);
  }
}

function assertConnectPluginsEnabled(organization: Organization): void {
  if (!organization.connectionPluginsEnabled) {
    throw new ApiError(403, CONNECT_PLUGINS_DISABLED);
  }
}
