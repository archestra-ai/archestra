import {
  DEFAULT_RESOURCE_ACCESS_RELATIONS,
  OPENCODE_PRIMARY_PROVIDERS,
  openCodePassthroughProviders,
  PROVIDER_MODEL_TIERS,
  providerDisplayNames,
  type SupportedProvider,
  SupportedProvidersSchema,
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
import { z } from "zod";
import { userHasPermission } from "@/auth";
import logger from "@/logging";
import {
  ConnectionSetupModel,
  ModelModel,
  OrganizationModel,
  PluginModel,
  SkillModel,
  TeamModel,
} from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import {
  ensurePrimaryProviderKey,
  getVirtualKeyProviderCatalog,
} from "@/services/agent-connection-setup/credentials/primary-providers";
import { isAllowedBaseUrl } from "@/services/connection-base-urls";
import {
  type ConnectionCreditWarning,
  ensureConnectionPassthroughKey,
  ensureConnectionVirtualKey,
} from "@/services/connection-setup";
import {
  assertPluginDeliveryBudget,
  findAccessibleGateway,
  findAccessibleLlmProxy,
  pluginUseChecker,
} from "@/services/connection-setup-access";
import { assertPersonalSubscriptionAllowed } from "@/services/integration-overrides";
import {
  ApiError,
  CONNECTION_SETUP_MAX_SKILLS,
  type ConnectionSetupClientId,
  ConnectionSetupClientIdSchema,
  ConnectionSetupPlatformSchema,
  ConnectionSetupProxyAuthSchema,
  type Organization,
  PLUGIN_DELIVERY_MAX_COUNT,
} from "@/types";

// The setup creation of the Connect page, shared by the approval of a
// program's sign-in, which builds each app's setup on the server.

/** Providers each scriptable client can be wired to (mirrors the wizard UI). */
export const CLIENT_SUPPORTED_PROVIDERS: Record<
  ConnectionSetupClientId,
  readonly SupportedProvider[]
> = {
  "claude-code": ["anthropic", "bedrock"],
  "claude-desktop": ["anthropic"],
  antigravity: INSTALLER_CLIENT_KEY_PROVIDERS.antigravity,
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

export const CreateConnectionSetupBodySchema = z.object({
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

export type CreateConnectionSetupBody = z.infer<
  typeof CreateConnectionSetupBodySchema
>;

/**
 * Persists a setup of the Connect page's selections for `user`, after the
 * checks of `POST /api/connection-setups`. `requestOrigin`: the browser's
 * Origin header, or the origin the program reached this deployment on.
 */
export async function createConnectionSetup({
  body,
  organizationId,
  user,
  requestOrigin,
}: {
  body: CreateConnectionSetupBody;
  organizationId: string;
  user: { id: string; email: string };
  requestOrigin: string | undefined;
}) {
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
  // Antigravity sends its gateway one key, and no sign-in of its own.
  if (clientId === "antigravity" && provider && proxyAuth !== "virtual-key") {
    throw new ApiError(
      400,
      "Antigravity reaches the LLM proxy with a virtual key only. Use virtual-key.",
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
    const known = await ModelModel.findByProviderAndModelId(provider, model);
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
      requestOrigin,
    })
  ) {
    throw new ApiError(400, "baseUrl is not an allowed connection endpoint");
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
            organization.connectionClientFutureProviders?.[clientId] ?? false,
          organizationId,
          userId: user.id,
          userTeamIds: await TeamModel.getUserTeamIds(user.id),
        });
        virtualApiKeyId = primary.virtualApiKeyId;
        // Pi resolves the requested provider/model from the full key catalog.
        // The first primary mapping is not necessarily that selection.
        if (clientId !== "pi") provider = primary.provider;
      } else if (provider) {
        ({ virtualApiKeyId, creditWarning } = await ensureConnectionVirtualKey({
          organizationId,
          userId: user.id,
          userEmail: user.email,
          userTeamIds: await TeamModel.getUserTeamIds(user.id),
          provider,
          clientId,
          includeFutureProviders:
            organization.connectionClientFutureProviders?.[clientId] ?? false,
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
    if (
      !(await SkillModel.canReadAll({
        userId: user.id,
        organizationId,
        skillIds: skills.skillIds,
      }))
    ) {
      logger.warn(
        { userId: user.id, organizationId },
        "Connection skills unavailable",
      );
      throw new ApiError(404, "Skill not found");
    }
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
  } else if (takesPlugins(clientId) && organization.connectionPluginsEnabled) {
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

  return { setup, rawToken, creditWarning, plugins, baseUrl };
}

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
