import {
  DEFAULT_APP_NAME,
  isIntegrationHidden,
  legacyMcpClientServerNames,
  openCodePassthroughProviders,
  providerDisplayNames,
  resolveMcpClientServerName,
  resolveRuntimeHandoffInstructions,
  type SupportedProvider,
} from "@archestra/shared";
import {
  connectPluginPlatform,
  takesPlugins,
} from "@archestra/shared/connect-defaults";
import {
  type ConnectSetupPart,
  INSTALLER_CLIENT_LABELS,
  INSTALLER_CLIENT_KEY_PROVIDERS,
  isOpenCodeFamilyClient,
  type OpenCodeFamilyClientId,
} from "@archestra/shared/connection-setup";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import config from "@/config";
import { type Transaction, withDbTransaction } from "@/database";
import {
  AgentTeamModel,
  ConnectionSetupModel,
  MemberModel,
  OrganizationModel,
  PluginModel,
  SkillMarketplaceCredentialModel,
  SkillMarketplaceRepoModel,
  SkillModel,
  SkillShareLinkModel,
  TeamModel,
  UserModel,
  VirtualApiKeyModel,
} from "@/models";
import { openappaEnabled } from "@/openappa/service";
import {
  proxyBaseUrlToOrigin,
  type SetupScriptContext,
} from "@/services/agent-connection-setup";
import { getVirtualKeyProviderCatalog } from "@/services/agent-connection-setup/credentials/primary-providers";
import { forgetLastSeen } from "@/services/connected-client";
import { issueConnectionHooksToken } from "@/services/connection-hooks-token";
import { issueConnectionInstructionsToken } from "@/services/connection-instructions-token";
import {
  connectionSetupReference,
  issueConnectionProxySetupContext,
} from "@/services/connection-proxy-setup-context";
import { issueConnectionRuntimeToken } from "@/services/connection-runtime-token";
import {
  ensureConnectionPassthroughKey,
  readVirtualKeyValue,
} from "@/services/connection-setup";
import {
  assertPluginDeliveryBudget,
  defaultPluginIds,
  findAccessibleGateway,
  findAccessibleLlmProxy,
  pluginUseChecker,
} from "@/services/connection-setup-access";
import { ResourcePermissions } from "@/services/resource-permissions";
import { dropRevokedSkillShareLinkRepo } from "@/services/skill-share-link";
import { resolveVirtualKeyProviderMappings } from "@/services/virtual-key-providers";
import {
  isReservedMarketplaceName,
  resolvePluginName,
} from "@/skills/marketplace/manifest";
import { deriveMarketplaceName } from "@/skills/marketplace/marketplace-name";
import {
  ApiError,
  type ConnectionSetup,
  type ConnectionSetupClientId,
  type Organization,
  type PluginPlatform,
} from "@/types";
import {
  buildRoutableModelId,
  listRoutableModels,
} from "../proxy/model-router-resolver";
import {
  CONNECTION_HOOKS_CURSOR_PATH,
  CONNECTION_INSTRUCTIONS_PATH,
  CONNECTION_RUNTIME_PATH,
  SKILL_MARKETPLACE_PREFIX,
  SKILL_MARKETPLACE_SETUP_PATH,
  SKILL_MARKETPLACE_STATIC_PATH,
} from "../route-paths";

/** The 410 text for a ticket that was used or has expired. */
export const SETUP_EXPIRED_OR_USED =
  "This setup link has expired or was already used. Generate a new command from the connection page.";

/**
 * Redeems a one-time setup ticket, for the script route
 * (`GET /api/connection-setups/script/:token`) and the plan route of
 * `archestra connect` (`POST /api/client-connections/plan`). Both go through
 * here, so their claim, re-validation and credentials cannot drift.
 *
 * Lives beside the routes, not in a service: re-validating a Cursor setup
 * reads the Unified Model API's model list, which sits in the proxy routes.
 */
export async function redeemConnectionSetup<T>(params: {
  token: string;
  /** Runs right after the claim; a throw un-claims the ticket. */
  check?: (setup: ConnectionSetup) => void;
  /**
   * Turns the re-validated context, with the skills section minted, into the
   * answer. Runs in the transaction that mints the skills credential or share
   * link: a throw rolls them back and un-claims the ticket.
   */
  render: (params: {
    setup: ConnectionSetup;
    context: SetupScriptContext;
    tx: Transaction;
  }) => T | Promise<T>;
}): Promise<T> {
  // Claim FIRST (atomic, exactly one fetch wins), so the re-validation
  // reads below observe any revocation committed before the claim — the
  // narrowest stale-read window READ COMMITTED allows without locking
  // the membership/permission rows. A post-claim failure is compensated
  // by un-claiming in the catch, so a server-side error or revocation
  // doesn't burn the one-time token. (Only a process crash between the
  // two statements burns it; the UI regenerates commands cheaply.)
  const setup = await ConnectionSetupModel.claimByToken({
    rawToken: params.token,
  });
  if (!setup) {
    const exists = await ConnectionSetupModel.findByToken(params.token);
    if (exists) {
      throw new ApiError(410, SETUP_EXPIRED_OR_USED);
    }
    throw new ApiError(404, "Unknown setup token");
  }

  let rendered: T;
  try {
    params.check?.(setup);
    rendered = await renderConnectionSetup({ setup, render: params.render });
  } catch (error) {
    await ConnectionSetupModel.unclaim(setup.id);
    throw error;
  }
  // The agent of the setup is connecting now: its "Last active" is read
  // again at the next load.
  await forgetLastSeen({
    organizationId: setup.organizationId,
    userId: setup.userId,
  });
  return rendered;
}

/**
 * Renders a redeemed setup again, for the refresh route of `archestra
 * connect` (`POST /api/client-connections/refresh`): the same re-validation
 * as a redemption, and new skills credentials in place of the ones the setup
 * had, which end with this call.
 */
export async function refreshConnectionSetup<T>(params: {
  setup: ConnectionSetup;
  /**
   * Takes the setup for this call, first in the transaction of the render,
   * and returns it as it is then. A throw leaves the setup as it was.
   */
  claim: (tx: Transaction) => Promise<ConnectionSetup>;
  /** As {@link redeemConnectionSetup}'s; a throw leaves the setup as it was. */
  render: (params: {
    setup: ConnectionSetup;
    context: SetupScriptContext;
    tx: Transaction;
  }) => T | Promise<T>;
}): Promise<T> {
  const replacedLinkIds: string[] = [];
  const answer = await renderConnectionSetup({
    setup: params.setup,
    before: async (tx) => {
      const current = await params.claim(tx);
      await SkillMarketplaceCredentialModel.deleteForConnectionSetup({
        connectionSetupId: current.id,
        tx,
      });
      if (!current.skillShareLinkId) return;
      const link = await SkillShareLinkModel.revoke({
        id: current.skillShareLinkId,
        organizationId: current.organizationId,
        tx,
      });
      if (link) replacedLinkIds.push(link.id);
    },
    render: params.render,
  });
  // As revoking a link on its own does: its materialized repo goes too.
  for (const id of replacedLinkIds) dropRevokedSkillShareLinkRepo(id);
  return answer;
}

/** Why a setup ended, for its person, and who can set the app up again. */
export interface ConnectionSetupEnd {
  /** One plain sentence. */
  reason: string;
  /** `connect`: the person connects the app again. `admin`: they ask an admin. */
  remedy: "connect" | "admin";
}

/**
 * Whether the app of a setup gets refused now, for the check route of
 * `archestra` (`POST /api/client-connections/setups/check`). Null: it still
 * works. It changes nothing, and throws when it cannot tell; the caller must
 * not take that for an end.
 *
 * A refused {@link refreshConnectionSetup} is not enough for an end. The
 * refresh decides whether a new plan may be issued, so it also refuses for a
 * deleted skill or plugin and for a switch of the Connect page, and all of
 * these leave a connected app as it is. What ends it are the rules of the
 * gateway, of the proxy and, for an app that gets its tokens through the
 * sign-in of the program, of that exchange (`exchangeArchestraCliToken`).
 */
export async function findConnectionSetupEnd(
  setup: ConnectionSetup,
  /** The parts that the app does not use on its computer. */
  exclude: ConnectSetupPart[] = [],
): Promise<ConnectionSetupEnd | null> {
  if (setup.revokedAt) {
    return setup.revokedByUserId === setup.userId
      ? { reason: "It was disconnected.", remedy: "connect" }
      : { reason: "An admin disconnected it.", remedy: "admin" };
  }
  if (!(await MemberModel.getByUserId(setup.userId, setup.organizationId))) {
    return {
      reason: "You are no longer a member of the organization.",
      remedy: "admin",
    };
  }
  // By the identity provider: the membership stays.
  if (await UserModel.getSoftDeleted(setup.userId)) {
    return { reason: "Your account was deactivated.", remedy: "admin" };
  }
  if (
    setup.mcpGatewayId &&
    !exclude.includes("tools") &&
    !(await mayUseGateway(setup, setup.mcpGatewayId))
  ) {
    return {
      reason: "You no longer have access to its MCP gateway.",
      remedy: "connect",
    };
  }
  if (!setup.llmProxyId || !setup.provider || exclude.includes("proxy")) {
    return null;
  }
  if (signsInToProxy(setup)) {
    return (await findAccessibleLlmProxy(setup))
      ? null
      : {
          reason: "You no longer have access to the LLM proxy.",
          remedy: "admin",
        };
  }
  const keys = await readProxyKeys(setup);
  // With no key of Archestra the proxy refuses the person's own provider key,
  // unless the organization lets such requests in.
  const refused =
    !keys ||
    (!keys.virtualKeyValue &&
      !keys.passthroughVirtualKey &&
      !(await OrganizationModel.allowsUnauthenticatedLlmProxyRequests(
        setup.organizationId,
      )));
  return refused
    ? {
        reason: "The key it used for the LLM proxy was deleted.",
        remedy: "connect",
      }
    : null;
}

// ===================================================================
// Internal helpers
// ===================================================================

/**
 * Re-validates a setup, mints its skills section and renders the answer, in
 * one transaction. `before` runs first in that transaction.
 */
async function renderConnectionSetup<T>(params: {
  setup: ConnectionSetup;
  before?: (tx: Transaction) => Promise<void>;
  render: (params: {
    setup: ConnectionSetup;
    context: SetupScriptContext;
    tx: Transaction;
  }) => T | Promise<T>;
}): Promise<T> {
  const { setup } = params;
  // Fetch-time re-validation + context building (live reads on the
  // default pool — see the claim note in redeemConnectionSetup; threading
  // a tx through the auth layer and secrets manager is not possible).
  const { context, marketplaceRender } = await buildScriptContext(setup);
  // Skills-only setups register the deployment's shared marketplace
  // URL, authenticated with a credential minted for this user. That is
  // what lets a member install with the same one command an admin
  // gets, and it stays current instead of freezing a snapshot.
  //
  // A setup that also delivers plugins still mints a share link: the
  // shared URL serves skills only, and splitting the two would make the
  // script register two marketplaces.
  // Desktop rejects URL userinfo and requires a pinned revision for
  // automatic installation, so it uses the snapshot branch below.
  // Pi uses the scoped link too: the static credential exposes every
  // readable skill and would ignore its approved skill selection.
  //
  // Clients register the shared marketplace under the name the user's
  // repo row serves, frozen when the row is created. Create it now, so
  // the name the script removes and guards is the one the clone serves,
  // even after an app or org rename.
  const sharedMarketplaceRepo =
    marketplaceRender &&
    marketplaceRender.pluginIds.length === 0 &&
    setup.clientId !== "claude-desktop" &&
    setup.clientId !== "chatgpt" &&
    setup.clientId !== "pi" &&
    setup.clientId !== "kimi-code"
      ? await SkillMarketplaceRepoModel.ensureForViewer({
          organizationId: setup.organizationId,
          userId: setup.userId,
          marketplaceName: marketplaceRender.marketplaceName,
        })
      : null;

  // Skill-link creation + attach + render commit together: a rendered
  // clone URL exists iff its link row committed.
  return await withDbTransaction(async (tx) => {
    await params.before?.(tx);
    let skills: SetupScriptContext["skills"] = null;
    if (sharedMarketplaceRepo) {
      const { rawToken: marketplaceToken } =
        await SkillMarketplaceCredentialModel.create({
          organizationId: setup.organizationId,
          userId: setup.userId,
          connectionSetupId: setup.id,
          tx,
        });
      const origin = proxyBaseUrlToOrigin(setup.baseUrl);
      const staticUrl = new URL(`${origin}${SKILL_MARKETPLACE_STATIC_PATH}`);
      // The URL carries the credential, so `plugin marketplace add`
      // needs no credential helper and no prompt. The token is the
      // password, not the username: after the auth retry, some git and
      // curl versions (git 2.43 with libcurl 8.5, for one) drop a
      // username that has no password, and the clone fails asking for
      // a username.
      staticUrl.username = "token";
      staticUrl.password = encodeURIComponent(marketplaceToken);
      skills = {
        cloneUrl: staticUrl.toString(),
        organizationId: setup.organizationId,
        marketplaceName: sharedMarketplaceRepo.marketplaceName,
        hasSkills: true,
        pluginNames: [],
      };
    } else if (marketplaceRender) {
      // The program fetches from this address each day, for as long as the
      // setup is there: the link ends with the setup, and its token stays
      // out of the address.
      const endsWithSetup = setup.clientId === "antigravity";
      const { link, rawToken: linkToken } = await SkillShareLinkModel.create({
        organizationId: setup.organizationId,
        createdByUserId: setup.userId,
        ...(setup.clientId === "chatgpt"
          ? { connectionSetupId: setup.id }
          : {}),
        skillIds: marketplaceRender.skillIds,
        pluginIds: marketplaceRender.pluginIds,
        pluginClientType: marketplaceRender.pluginClientType,
        pluginPlatform: marketplaceRender.pluginPlatform,
        marketplaceName: marketplaceRender.marketplaceName,
        name: `Connection setup (${setup.clientId})`,
        expiresAt: setup.skillLinkTtlDays
          ? new Date(Date.now() + setup.skillLinkTtlDays * 24 * 60 * 60 * 1000)
          : marketplaceRender.pluginIds.length > 0 && !endsWithSetup
            ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
            : null,
        tx,
      });
      await ConnectionSetupModel.attachSkillShareLink({
        connectionSetupId: setup.id,
        skillShareLinkId: link.id,
        tx,
      });
      const origin = proxyBaseUrlToOrigin(setup.baseUrl);
      let cloneUrl = `${origin}${SKILL_MARKETPLACE_PREFIX}/${linkToken}/repo.git`;
      if (endsWithSetup) {
        const url = new URL(`${origin}${SKILL_MARKETPLACE_SETUP_PATH}`);
        url.username = "token";
        url.password = encodeURIComponent(linkToken);
        cloneUrl = url.toString();
      }
      skills = {
        cloneUrl,
        organizationId: setup.organizationId,
        marketplaceName: marketplaceRender.marketplaceName,
        hasSkills: marketplaceRender.skillIds.length > 0,
        pluginNames: marketplaceRender.pluginNames,
        ...(setup.clientId === "chatgpt" ? { connectionPlugin: true } : {}),
      };
    }

    return params.render({ setup, context: { ...context, skills }, tx });
  });
}

/**
 * 410 (not 403/404) for every fetch-time re-validation failure: the claim is
 * compensated (un-claimed), the token is still alive until its 15-minute expiry, and
 * the unauthenticated caller learns nothing beyond "this link is dead".
 */
const GONE = () =>
  new ApiError(
    410,
    "This setup link is no longer valid. Generate a new command from the connection page.",
  );

interface MarketplaceRenderContext {
  skillIds: string[];
  pluginIds: string[];
  pluginNames: string[];
  pluginClientType: Exclude<
    ConnectionSetupClientId,
    OpenCodeFamilyClientId | "pi" | "kimi-code" | "chatgpt" | "grok-build"
  > | null;
  pluginPlatform: PluginPlatform | null;
  marketplaceName: string;
}

/**
 * Builds the render context for a freshly claimed setup, re-validating that
 * the creator still exists, still belongs to the org, and still has access to
 * every referenced resource. The skill share link itself is created later,
 * in the render transaction — this only resolves what it will need.
 */
async function buildScriptContext(setup: ConnectionSetup): Promise<{
  context: Omit<SetupScriptContext, "skills">;
  marketplaceRender: MarketplaceRenderContext | null;
}> {
  const organization = await OrganizationModel.getById(setup.organizationId);
  if (!organization) throw GONE();
  if (setup.llmProxyId) assertConnectLlmProxyEnabledOrGone(organization);
  if (setup.includeSkills) assertConnectSkillsEnabledOrGone(organization);
  const membership = await MemberModel.getByUserId(
    setup.userId,
    setup.organizationId,
  );
  if (!membership) throw GONE();

  const appName = organization.appName ?? DEFAULT_APP_NAME;

  let mcp: SetupScriptContext["mcp"] = null;
  if (setup.mcpGatewayId) {
    const gateway = await findAccessibleGateway({
      agentId: setup.mcpGatewayId,
      organizationId: setup.organizationId,
      userId: setup.userId,
    });
    if (!gateway) throw GONE();
    const gatewayNaming = {
      gatewayName: gateway.name,
      appName,
      isPersonalGateway: gateway.isPersonalGateway,
    };
    mcp = {
      oauthIssuer: config.frontendBaseUrl,
      serverName: resolveMcpClientServerName(gatewayNaming),
      toolPrefix: archestraMcpBranding.toolPrefix,
      // Clients connected by an earlier run still hold the gateway's own name
      // (e.g. `my_gateway`); the script moves those entries onto the name
      // above instead of leaving one gateway registered twice.
      legacyServerNames: legacyMcpClientServerNames(gatewayNaming),
      url: `${setup.baseUrl}/mcp/${gateway.slug ?? gateway.id}`,
    };
  }

  let proxy: SetupScriptContext["proxy"] = null;
  if (setup.llmProxyId && setup.provider) {
    // Re-validate that the creator can still route through the org's single
    // LLM Proxy (permission-only — there is no per-agent proxy access).
    const proxyAgent = await findAccessibleLlmProxy({
      organizationId: setup.organizationId,
      userId: setup.userId,
    });
    if (!proxyAgent) throw GONE();

    const keys = await readProxyKeys(setup);
    if (!keys) throw GONE();
    const { virtualKeyValue, virtualKeyName } = keys;
    const passthroughVirtualKey =
      isOpenCodeFamilyClient(setup.clientId) &&
      setup.proxyAuth === "primary-providers"
        ? await openCodeFamilyPassthroughKey(setup)
        : keys.passthroughVirtualKey;

    // The approved installer can change settings in a running conversation.
    // Carry server-authorized setup scope on the URL, independent of client
    // headers, session IDs, or declared tools. The installer also prints the
    // setup reference; the proxy honors the scope only in the conversation
    // that holds it, so sessions started after the setup are governed.
    const setupProxyContext =
      setup.virtualApiKeyId && (virtualKeyValue || passthroughVirtualKey)
        ? issueConnectionProxySetupContext({
            organizationId: setup.organizationId,
            virtualApiKeyId: setup.virtualApiKeyId,
            proxyAgentId: proxyAgent.id,
            setupId: setup.id,
            secret: config.auth.secret,
          })
        : null;
    const proxyApiBaseUrl = setup.baseUrl.replace(/\/+$/, "");
    const proxyApiPrefix = proxyApiBaseUrl.endsWith("/v1")
      ? proxyApiBaseUrl
      : `${proxyApiBaseUrl}/v1`;
    const proxyBaseUrl = setupProxyContext
      ? `${proxyApiPrefix}/connection-setup/${setupProxyContext}`
      : proxyApiPrefix;
    proxy = {
      cursorModels:
        setup.clientId === "cursor" && setup.virtualApiKeyId && virtualKeyValue
          ? await getCursorModels({
              organizationId: setup.organizationId,
              virtualApiKeyId: setup.virtualApiKeyId,
              defaultModelId: organization.defaultModelId ?? null,
            })
          : undefined,
      primaryProviders:
        (isOpenCodeFamilyClient(setup.clientId) || setup.clientId === "pi") &&
        setup.proxyAuth !== "provider-key" &&
        setup.virtualApiKeyId
          ? await getVirtualKeyProviderCatalog({
              supportedProviders:
                INSTALLER_CLIENT_KEY_PROVIDERS[setup.clientId],
              clientLabel: INSTALLER_CLIENT_LABELS[setup.clientId],
              provider:
                setup.proxyAuth === "virtual-key" ? setup.provider : undefined,
              mappedKeys:
                organization.connectionClientProviderKeys?.[setup.clientId] ??
                null,
              organizationId: setup.organizationId,
              userId: setup.userId,
              userTeamIds: await TeamModel.getUserTeamIds(setup.userId),
              virtualApiKeyId: setup.virtualApiKeyId,
            })
          : undefined,
      passthroughProviders:
        isOpenCodeFamilyClient(setup.clientId) &&
        setup.proxyAuth === "primary-providers"
          ? await openCodeFamilyPassthroughProviders(setup.organizationId)
          : undefined,
      authMode: setup.proxyAuth,
      routingAgentId: proxyAgent.id,
      provider: setup.provider,
      providerLabel: providerDisplayNames[setup.provider] ?? setup.provider,
      baseUrl: proxyBaseUrl,
      ...(setupProxyContext
        ? {
            setupReference: connectionSetupReference({
              setupId: setup.id,
              secret: config.auth.secret,
            }),
          }
        : {}),
      // Cursor's requests come from Cursor's own servers, never a running
      // conversation, so its Unified Model API URL carries no setup context.
      url:
        setup.clientId === "cursor"
          ? `${proxyApiPrefix}/unified-model`
          : setup.clientId === "pi" && setup.proxyAuth !== "provider-key"
            ? `${proxyBaseUrl}/unified-model`
            : `${proxyBaseUrl}/${setup.provider}`,
      proxyName: toProxyName(proxyAgent.name),
      virtualKey: virtualKeyValue,
      virtualKeyName,
      passthroughVirtualKey,
      model: setup.model,
      // Passthrough Copilot setups run the GitHub device flow inside the
      // script; virtual-key setups resolve the stored token server-side.
      githubCopilot:
        setup.provider === "github-copilot" &&
        setup.proxyAuth === "provider-key"
          ? {
              tokenExchangeUrl: config.llm["github-copilot"].tokenExchangeUrl,
              deviceAuthBaseUrl: config.llm["github-copilot"].deviceAuthBaseUrl,
              clientId: config.llm["github-copilot"].clientId,
            }
          : null,
    };
  }

  let skillIds: string[] = [];
  if (setup.includeSkills) {
    // Recheck the selection before issuing either kind of marketplace credential.
    const canReadSkills = await userHasPermission(
      setup.userId,
      setup.organizationId,
      "skill",
      "read",
    );
    if (!canReadSkills) throw GONE();

    skillIds = await ConnectionSetupModel.getSkillIds({
      connectionSetupId: setup.id,
    });
    if (
      !(await SkillModel.canReadAll({
        userId: setup.userId,
        organizationId: setup.organizationId,
        skillIds,
      }))
    ) {
      throw GONE();
    }
  }

  const pluginIds = await setupPluginIds({ setup, organization });
  let pluginNames: string[] = [];
  if (pluginIds.length > 0) {
    assertConnectPluginsEnabledOrGone(organization);
    // A use grant revoked since the setup was made withdraws the setup.
    const canUse = await pluginUseChecker({
      userId: setup.userId,
      organizationId: setup.organizationId,
    });
    if (!pluginIds.every(canUse)) throw GONE();
    await assertPluginDeliveryBudget({
      ids: pluginIds,
      organizationId: setup.organizationId,
    });
    const plugins = await PluginModel.findApprovedByIds({
      ids: pluginIds,
      organizationId: setup.organizationId,
    });
    if (
      plugins.length !== pluginIds.length ||
      plugins.some(
        (plugin) =>
          plugin.clientType !==
            (setup.clientId === "grok-build"
              ? "claude-code"
              : setup.clientId) ||
          !plugin.supportedPlatforms.includes(
            connectPluginPlatform(setup.platform),
          ),
      )
    ) {
      throw GONE();
    }
    pluginNames = plugins.map((plugin) => resolvePluginName(plugin.pluginSlug));
  }

  // Its plugins were all it had, and none is left to give.
  if (
    takesCurrentPlugins(setup) &&
    !mcp &&
    !proxy &&
    skillIds.length === 0 &&
    pluginIds.length === 0
  ) {
    throw GONE();
  }

  let marketplaceRender: MarketplaceRenderContext | null = null;
  if (
    skillIds.length > 0 ||
    pluginIds.length > 0 ||
    setup.clientId === "chatgpt"
  ) {
    const marketplaceName = await deriveMarketplaceName(
      setup.organizationId,
      setup.clientId === "chatgpt"
        ? "extensions"
        : skillIds.length === 0
          ? "plugins"
          : pluginIds.length === 0
            ? "skills"
            : "extensions",
    );
    if (isReservedMarketplaceName(marketplaceName)) throw GONE();
    marketplaceRender = {
      skillIds,
      pluginIds,
      pluginNames:
        setup.clientId === "chatgpt" ? [marketplaceName] : pluginNames,
      pluginClientType:
        pluginIds.length > 0 && takesPlugins(setup.clientId)
          ? setup.clientId
          : null,
      pluginPlatform:
        pluginIds.length > 0 ? connectPluginPlatform(setup.platform) : null,
      marketplaceName,
    };
  }

  return {
    context: {
      clientId: setup.clientId,
      platform: setup.platform,
      appName,
      toolPrefix: archestraMcpBranding.toolPrefix,
      mcp,
      proxy,
      managedRuntimeSource:
        isOpenCodeFamilyClient(setup.clientId) && (mcp || proxy)
          ? {
              url: `${proxyBaseUrlToOrigin(setup.baseUrl)}${CONNECTION_RUNTIME_PATH}`,
              token: issueConnectionRuntimeToken({
                setupId: setup.id,
                secret: config.auth.secret ?? "",
              }),
              installation: setup.id,
            }
          : null,
      managedInstructionsSource:
        mcp &&
        ["claude-code", "codex", "copilot-cli", "opencode", "kilo"].includes(
          setup.clientId,
        )
          ? {
              url: `${proxyBaseUrlToOrigin(setup.baseUrl)}${CONNECTION_INSTRUCTIONS_PATH}`,
              token: issueConnectionInstructionsToken({
                setupId: setup.id,
                secret: config.auth.secret ?? "",
              }),
            }
          : null,
      deploymentOrigin: proxyBaseUrlToOrigin(setup.baseUrl),
      // Only where Guardrails can be turned on: the hook stops every tool
      // call it cannot have checked, so a deployment without Guardrails
      // would gain nothing but that failure.
      cursorGuardrailsHook:
        setup.clientId === "cursor" && mcp && openappaEnabled()
          ? {
              url: `${proxyBaseUrlToOrigin(setup.baseUrl)}${CONNECTION_HOOKS_CURSOR_PATH}`,
              token: issueConnectionHooksToken({
                setupId: setup.id,
                secret: config.auth.secret ?? "",
              }),
              finishWebSetup: true,
            }
          : null,
      runtimeHandoffInstructions:
        mcp && organization.connectionRuntimeHandoffEnabled
          ? resolveRuntimeHandoffInstructions({
              stored: organization.connectionRuntimeHandoffInstructions,
              appName,
            })
          : null,
    },
    marketplaceRender,
  };
}

/**
 * Antigravity has no command that installs one plugin, so connecting again is
 * how a person gets a new one: a setup that took every plugin takes every
 * plugin there is now, and one deleted since does not withdraw it. Any other
 * setup keeps the plugins it was made with.
 */
function takesCurrentPlugins(setup: ConnectionSetup): boolean {
  return setup.clientId === "antigravity" && setup.pluginsDefault;
}

/** The ids of the plugins a setup gives. */
async function setupPluginIds(params: {
  setup: ConnectionSetup;
  organization: Organization;
}): Promise<string[]> {
  const { setup, organization } = params;
  if (setup.clientId === "grok-build") return [];
  if (takesCurrentPlugins(setup)) {
    if (!organization.connectionPluginsEnabled) return [];
    return defaultPluginIds({
      userId: setup.userId,
      organizationId: setup.organizationId,
      clientType: "antigravity",
      platform: connectPluginPlatform(setup.platform),
    });
  }
  return ConnectionSetupModel.getPluginIds({ connectionSetupId: setup.id });
}

/**
 * The apps that get each token for the gateway through the program's sign-in.
 * ChatGPT is not here: with an older Codex it signs in to the gateway itself,
 * and the setup does not say which of the two it does.
 */
const SIGNS_IN_TO_GATEWAY = new Set<ConnectionSetupClientId>([
  "antigravity",
  "claude-code",
  "claude-desktop",
  "codex",
]);

/**
 * Whether the app gets each token for the LLM proxy through the program's
 * sign-in, and so carries no key: Claude with the person's own subscription.
 */
function signsInToProxy(setup: ConnectionSetup): boolean {
  return (
    setup.proxyAuth === "provider-key" &&
    setup.provider !== "bedrock" &&
    (setup.clientId === "claude-code" || setup.clientId === "claude-desktop")
  );
}

/** Whether the MCP gateway lets the setup's person in, by its own rule. */
async function mayUseGateway(
  setup: ConnectionSetup,
  gatewayId: string,
): Promise<boolean> {
  const { userId, organizationId } = setup;
  if (
    SIGNS_IN_TO_GATEWAY.has(setup.clientId) &&
    !(await findAccessibleGateway({
      agentId: gatewayId,
      organizationId,
      userId,
    }))
  ) {
    return false;
  }
  return AgentTeamModel.userHasAgentAccess({
    userId,
    agentId: gatewayId,
    action: "use",
    isAgentAdmin: await ResourcePermissions.allows({
      userId,
      organizationId,
      resource: "mcpGateway",
      scope: "*",
      action: "update",
    }),
  });
}

/**
 * The keys that a setup's app sends to the LLM proxy. Null: one that the app
 * cannot do without is gone.
 */
async function readProxyKeys(setup: ConnectionSetup): Promise<{
  virtualKeyValue: string | null;
  virtualKeyName: string | null;
  passthroughVirtualKey: string | null;
} | null> {
  if (
    setup.proxyAuth === "virtual-key" ||
    setup.proxyAuth === "primary-providers"
  ) {
    if (!setup.virtualApiKeyId) return null;
    const virtualKey = await VirtualApiKeyModel.findById(setup.virtualApiKeyId);
    const virtualKeyValue = await readVirtualKeyValue(setup.virtualApiKeyId);
    if (
      !virtualKey ||
      virtualKey.organizationId !== setup.organizationId ||
      !virtualKeyValue
    ) {
      return null;
    }
    return {
      virtualKeyValue,
      virtualKeyName: virtualKey.name,
      passthroughVirtualKey: null,
    };
  }
  // Passthrough attribution key (provider-key mode reuses virtualApiKeyId).
  // Best-effort: a revoked key just drops the header, since the subscription
  // credential still passes through unattributed. Pi and a native session
  // do not work without it.
  const passthroughVirtualKey =
    (setup.proxyAuth === "provider-key" ||
      setup.proxyAuth === "native-session") &&
    setup.virtualApiKeyId
      ? await readVirtualKeyValue(setup.virtualApiKeyId)
      : null;
  if (
    !passthroughVirtualKey &&
    (setup.clientId === "pi" || setup.proxyAuth === "native-session")
  ) {
    return null;
  }
  return { virtualKeyValue: null, virtualKeyName: null, passthroughVirtualKey };
}

/** Proxy name → TOML-safe provider id, e.g. "Default Proxy" → "default_proxy". */
function toProxyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "archestra";
}

function assertConnectLlmProxyEnabledOrGone(organization: Organization): void {
  if (!organization.connectionLlmProxyEnabled) throw GONE();
}

function assertConnectSkillsEnabledOrGone(organization: Organization): void {
  if (!organization.connectionSkillsEnabled) throw GONE();
}

function assertConnectPluginsEnabledOrGone(organization: Organization): void {
  if (!organization.connectionPluginsEnabled) throw GONE();
}

/**
 * The chat models Cursor's picker should list: what the Unified Model API's
 * GET /models returns for this virtual key, plus the organization's default
 * model when the key can route it.
 */
async function getCursorModels(params: {
  organizationId: string;
  virtualApiKeyId: string;
  defaultModelId: string | null;
}): Promise<{ ids: string[]; defaultId: string | null }> {
  const mappings = await resolveVirtualKeyProviderMappings(
    params.virtualApiKeyId,
  );
  const models = await listRoutableModels({
    organizationId: params.organizationId,
    providerApiKeyIds: mappings.map((mapping) => mapping.providerApiKeyId),
    includeEmbeddings: false,
  });
  const defaultModel = models.find(
    (model) => model.id === params.defaultModelId,
  );
  return {
    ids: models.map(buildRoutableModelId),
    defaultId: defaultModel ? buildRoutableModelId(defaultModel) : null,
  };
}

/**
 * In primary-providers mode the user's own sign-ins in an OpenCode-family
 * client route through the proxy next to the Archestra providers; this key
 * attributes those requests to the user. Best effort: without the permission
 * to mint one they still pass, unattributed.
 */
async function openCodeFamilyPassthroughKey(
  setup: ConnectionSetup,
): Promise<string | null> {
  const canCreateVirtualKey = await userHasPermission(
    setup.userId,
    setup.organizationId,
    "llmVirtualKey",
    "create",
  );
  if (!canCreateVirtualKey) return null;
  const user = await UserModel.getById(setup.userId);
  if (!user) return null;
  const passthroughKeyId = await ensureConnectionPassthroughKey({
    organizationId: setup.organizationId,
    userId: setup.userId,
    userEmail: user.email,
  });
  return readVirtualKeyValue(passthroughKeyId);
}

/** The native providers an admin has not turned off for the organization. */
async function openCodeFamilyPassthroughProviders(
  organizationId: string,
): Promise<SupportedProvider[]> {
  const { modelProviderOverrides } =
    await OrganizationModel.getIntegrationOverrides(organizationId);
  return openCodePassthroughProviders().filter(
    (provider) => !isIntegrationHidden(modelProviderOverrides, provider),
  );
}
