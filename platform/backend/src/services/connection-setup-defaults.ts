import {
  isIntegrationHidden,
  providerRequiresPerUserCredential,
  providerSupportsChat,
  type SupportedProvider,
} from "@archestra/shared";
import type { ConnectSetupPart } from "@archestra/shared/connection-setup";
import { userHasPermission } from "@/auth";
import { AgentModel, SkillModel, SkillTeamModel } from "@/models";
import {
  findAccessibleGateway,
  findAccessibleLlmProxy,
} from "@/services/connection-setup-access";
import {
  CLIENT_SUPPORTED_PROVIDERS,
  type CreateConnectionSetupBody,
  CreateConnectionSetupBodySchema,
} from "@/services/connection-setup-create";
import {
  CONNECTION_SETUP_MAX_SKILLS,
  type ConnectionSetupClientId,
  type ConnectionSetupPlatform,
  type Organization,
} from "@/types";
import type { PreviousConnectionSetup } from "@/types/client-connection";

/**
 * What the Connect page's button chose for the app: its gateway, the parts
 * it left out, and its plugins. They take the place of the defaults.
 */
export interface ConnectPageChoices {
  /** The gateway picked on the page; null or unreachable: the default one. */
  gatewayId: string | null;
  exclude: ConnectSetupPart[];
  /** The plugins picked on the page; null: every one the person can use. */
  pluginIds: string[] | null;
}

/**
 * The setup of an app that a program's sign-in connects, built on the
 * server: the approval of a sign-in shows no app, so nothing in the browser
 * prepares it. It starts from the app's earlier setup on that computer, as
 * an approval row does, else from the Connect page's defaults: the admin's
 * default gateway or the person's own, the LLM Proxy with the provider the
 * app is made for, every skill they can read, and every plugin they can use.
 * Null when nothing of it is offered to the person.
 *
 * Only for the apps `archestra` sets up from the terminal (a plan builder);
 * the choices that need the person (a per-user account, a model) are left
 * out instead of guessed.
 */
export async function defaultConnectionSetupBody(params: {
  clientId: ConnectionSetupClientId;
  platform: ConnectionSetupPlatform;
  previous: PreviousConnectionSetup | null;
  /** The Connect page's choices: they win over the earlier setup. */
  choices?: ConnectPageChoices | null;
  /**
   * The parts the program left out (`archestra parts`, the tray's "Choose
   * what to connect"): the others are wanted. A wanted part that the earlier
   * setup lacks comes from the page's defaults; the rest of the earlier
   * setup stays as it was.
   */
  programExclude?: ConnectSetupPart[] | null;
  organization: Organization;
  userId: string;
  /** The origin the page or the program reached this deployment on. */
  pageOrigin: string | null;
}): Promise<CreateConnectionSetupBody | null> {
  const { clientId, platform, organization, userId } = params;
  const choices = params.choices ?? null;
  const previous = choices ? null : params.previous;
  const programExclude = choices ? null : (params.programExclude ?? null);
  const leftOut = (part: ConnectSetupPart) =>
    choices?.exclude.includes(part) === true ||
    programExclude?.includes(part) === true;
  // A part the program wants that the earlier setup lacks starts from the
  // page's defaults, as with no earlier setup.
  const lacks: Record<ConnectSetupPart, boolean> = {
    tools: !previous?.mcpGatewayId,
    proxy: !previous?.provider,
    skills: !previous?.includeSkills,
    plugins: previous?.pluginIds?.length === 0,
  };
  const previousFor = (part: ConnectSetupPart) =>
    programExclude && lacks[part] ? null : previous;
  const organizationId = organization.id;
  const can = (
    resource: "mcpGateway" | "llmProxy" | "skill" | "llmVirtualKey",
    action: "read" | "create",
  ) => userHasPermission(userId, organizationId, resource, action);

  const baseUrl =
    previous?.baseUrl ?? defaultBaseUrl(organization, params.pageOrigin);
  if (!baseUrl) return null;

  const mcpGatewayId =
    !leftOut("tools") && (await can("mcpGateway", "read"))
      ? await defaultGatewayId({
          organization,
          userId,
          previous: previousFor("tools"),
          picked: choices?.gatewayId ?? null,
        })
      : null;

  const llm = leftOut("proxy")
    ? null
    : await defaultLlm({
        clientId,
        organization,
        userId,
        previous: previousFor("proxy"),
      });

  const skillIds = leftOut("skills")
    ? null
    : await defaultSkillIds({
        organization,
        userId,
        previous: previousFor("skills"),
      });

  const pluginIds = leftOut("plugins")
    ? []
    : (choices?.pluginIds ?? previousFor("plugins")?.pluginIds ?? null);

  const raw = {
    clientId,
    platform,
    baseUrl,
    ...(mcpGatewayId ? { mcpGatewayId } : {}),
    ...(llm ?? {}),
    ...(skillIds
      ? {
          skills: { skillIds: skillIds.ids, ttlDays: null },
          skillsDefault: skillIds.all,
        }
      : {}),
    // Left out, the setup takes every deliverable plugin the person may use.
    ...(pluginIds ? { pluginIds } : {}),
    pluginsDefault: !pluginIds,
  };
  const parsed = CreateConnectionSetupBodySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;

  async function defaultLlm(input: {
    clientId: ConnectionSetupClientId;
    organization: Organization;
    userId: string;
    previous: PreviousConnectionSetup | null;
  }): Promise<Pick<
    CreateConnectionSetupBody,
    "provider" | "proxyAuth" | "model"
  > | null> {
    if (input.organization.connectionLlmProxyEnabled !== true) return null;
    if (!(await can("llmProxy", "read"))) return null;
    const proxy = await findAccessibleLlmProxy({
      organizationId,
      userId: input.userId,
    });
    if (!proxy) return null;
    if (input.previous) {
      if (!input.previous.provider) return null;
      return {
        provider: input.previous.provider,
        proxyAuth: input.previous.proxyAuth,
        ...(input.previous.model ? { model: input.previous.model } : {}),
      };
    }
    const overrides = input.organization.modelProviderOverrides ?? null;
    const shown = (provider: SupportedProvider) =>
      providerSupportsChat(provider) &&
      !isIntegrationHidden(overrides, provider);
    const mapped = new Set(
      (
        input.organization.connectionClientProviderKeys?.[input.clientId] ?? []
      ).map((key) => key.provider),
    );
    const virtualKey =
      mapped.size > 0 && (await can("llmVirtualKey", "create"));
    // As the page: the provider the app is made for first, then the rest it
    // supports; with an admin's keys for the app, only theirs.
    const provider = CLIENT_SUPPORTED_PROVIDERS[input.clientId].find(
      (candidate) =>
        shown(candidate) &&
        (!virtualKey || mapped.has(candidate)) &&
        // A per-user account needs the person to connect or pick it.
        !providerRequiresPerUserCredential(candidate),
    );
    if (!provider) return null;
    return {
      provider,
      proxyAuth: virtualKey ? "virtual-key" : "provider-key",
    };
  }
}

/**
 * The page's endpoint: the admin's default connection URL, else the first
 * shown of `ARCHESTRA_API_BASE_URL`, else the page's own origin.
 */
function defaultBaseUrl(
  organization: Organization,
  pageOrigin: string | null,
): string | null {
  const listed = organization.connectionBaseUrls ?? [];
  const hidden = new Set(
    listed.filter((entry) => entry.visible === false).map((entry) => entry.url),
  );
  const configured = (process.env.ARCHESTRA_API_BASE_URL ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0)
    .map(withProxySuffix)
    .filter((url) => !hidden.has(url));
  const candidates =
    configured.length > 0
      ? configured
      : pageOrigin
        ? [withProxySuffix(pageOrigin)]
        : [];
  const adminDefault = listed.find((entry) => entry.isDefault)?.url;
  return adminDefault && candidates.includes(adminDefault)
    ? adminDefault
    : (candidates[0] ?? null);
}

function withProxySuffix(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/**
 * The page's pick, else the earlier setup's gateway, else the admin's
 * default, else the person's own.
 */
async function defaultGatewayId(params: {
  organization: Organization;
  userId: string;
  previous: PreviousConnectionSetup | null;
  picked: string | null;
}): Promise<string | null> {
  const { organization, userId, previous } = params;
  const organizationId = organization.id;
  const reachable = async (agentId: string | null | undefined) =>
    agentId &&
    (await findAccessibleGateway({ agentId, organizationId, userId }))
      ? agentId
      : null;
  if (previous) return reachable(previous.mcpGatewayId);
  return (
    (await reachable(params.picked)) ??
    (await reachable(organization.connectionDefaultMcpGatewayId)) ??
    (
      await AgentModel.ensurePersonalMcpGateway({
        userId,
        organizationId,
        includeTools: false,
      })
    ).id
  );
}

/**
 * Every skill the person can read, as the page sends them, or the earlier
 * setup's list. `all`: the list is the default, which a later update
 * rebuilds from what is offered then. None over the page's limit: the page
 * would ask the person to choose.
 */
async function defaultSkillIds(params: {
  organization: Organization;
  userId: string;
  previous: PreviousConnectionSetup | null;
}): Promise<{ ids: string[]; all: boolean } | null> {
  const { organization, userId, previous } = params;
  if (organization.connectionSkillsEnabled !== true) return null;
  if (previous && !previous.includeSkills) return null;
  if (!(await userHasPermission(userId, organization.id, "skill", "read"))) {
    return null;
  }
  const filters = {
    organizationId: organization.id,
    accessibleSkillIds: await SkillTeamModel.getUserAccessibleSkillIds({
      organizationId: organization.id,
      userId,
    }),
    status: "active" as const,
  };
  const [names, total] = await Promise.all([
    SkillModel.findNamesByOrganization({
      ...filters,
      limit: CONNECTION_SETUP_MAX_SKILLS,
    }),
    SkillModel.countByOrganization(filters),
  ]);
  const readable = names.map((skill) => skill.id);
  if (previous?.skillIds) {
    const kept = previous.skillIds.filter((id) => readable.includes(id));
    return kept.length > 0 ? { ids: kept, all: false } : null;
  }
  if (readable.length === 0 || total > CONNECTION_SETUP_MAX_SKILLS) return null;
  return { ids: readable.sort(), all: true };
}
