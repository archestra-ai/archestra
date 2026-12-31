import type { TokenAuthContext } from "@/clients/mcp-client";
import {
  ExternalMcpSkillSessionPinModel,
  ExternalMcpSkillUsageEventModel,
  InternalMcpCatalogModel,
  McpCatalogSkillModel,
  McpServerModel,
  MemberModel,
  TeamModel,
} from "@/models";
import type { ExternalMcpSkillPinScope } from "@/models/external-mcp-skill-session-pin";
import McpServerUserModel from "@/models/mcp-server-user";
import {
  type ExternalMcpSkillManifest,
  McpSkillResourceChangedError,
  readExternalMcpSkill,
  readExternalMcpSkillFile,
  readExternalMcpSkillManifest,
} from "@/skills/mcp-external";
import { ApiError } from "@/types";
import type {
  ExternalMcpSkillCatalogItem,
  ExternalMcpSkillDetail,
  ExternalMcpSkillListItem,
  McpServer,
  ToolOwner,
} from "@/types";

/**
 * Skills projected from the caller's accessible MCP installations. Usage
 * summaries aggregate every recorded activation of the listed skills, so
 * they are opt-in (`includeUsage`): only the Skills page shows them, and
 * activation and count paths issue no usage query.
 */
export async function listExternalMcpSkills(
  params: ExternalMcpSkillListParams & { includeUsage: true },
): Promise<ExternalMcpSkillListItem[]>;
export async function listExternalMcpSkills(
  params: ExternalMcpSkillListParams & { includeUsage?: false },
): Promise<ExternalMcpSkillCatalogItem[]>;
export async function listExternalMcpSkills(
  params: ExternalMcpSkillListParams & { includeUsage?: boolean },
): Promise<ExternalMcpSkillCatalogItem[] | ExternalMcpSkillListItem[]> {
  const servers = (
    await McpServerModel.findAll(
      params.userId,
      params.isMcpServerAdmin,
      params.organizationId,
      params.environmentId,
      undefined,
      { includeAssignedAgents: false },
    )
  ).filter(
    (server) =>
      isExternalSkillServer(server) &&
      (params.userId !== undefined || server.scope === "org"),
  );
  const catalogIds = [
    ...new Set(
      servers
        .map((server) => server.catalogId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const [skills, catalogIcons] = await Promise.all([
    McpCatalogSkillModel.findByCatalogIds(catalogIds),
    InternalMcpCatalogModel.getIconsByIds(catalogIds),
  ]);
  const skillsByCatalog = new Map<string, typeof skills>();
  for (const skill of skills) {
    const catalogSkills = skillsByCatalog.get(skill.catalogId) ?? [];
    catalogSkills.push(skill);
    skillsByCatalog.set(skill.catalogId, catalogSkills);
  }

  const projected: ExternalMcpSkillCatalogItem[] = servers.flatMap((server) =>
    (server.catalogId ? (skillsByCatalog.get(server.catalogId) ?? []) : []).map(
      (skill) => ({
        source: "external_mcp" as const,
        id: skill.id,
        catalogId: skill.catalogId,
        mcpServerId: server.id,
        scope: server.scope,
        serverName: server.name,
        icon: catalogIcons.get(skill.catalogId) ?? null,
        name: skill.name,
        description: skill.description,
        uri: skill.uri,
        resources: skill.resources,
        requiredTools: readRequiredTools(skill.frontmatter),
      }),
    ),
  );
  projected.sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.serverName.localeCompare(b.serverName) ||
      a.mcpServerId.localeCompare(b.mcpServerId),
  );
  return params.includeUsage ? withUsageSummaries(projected) : projected;
}

export async function getExternalMcpSkill(params: {
  id: string;
  mcpServerId: string;
  userId?: string;
  organizationId: string;
  isMcpServerAdmin: boolean;
  environmentId?: string | null;
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}): Promise<ExternalMcpSkillDetail | null> {
  const listed = await listExternalMcpSkills(params);
  const match = listed.find(
    (skill) =>
      skill.id === params.id && skill.mcpServerId === params.mcpServerId,
  );
  if (!match) return null;
  // Summarize usage for the one matched skill, not the whole listing.
  const [metadata] = await withUsageSummaries([match]);
  const live = await readExternalMcpSkill({
    mcpServerId: metadata.mcpServerId,
    uri: metadata.uri,
    owner: params.owner,
    tokenAuth: params.tokenAuth,
  });
  // `live` last: its resources are the server's now, the listing's are as old
  // as the last refresh.
  return { ...metadata, ...live };
}

/** A skill as an agent is given it: instructions, and its files by path. */
export type ExternalMcpSkillActivation = ExternalMcpSkillCatalogItem &
  ExternalMcpSkillManifest;

/**
 * Read a skill for an agent to work with, in the version the session holds.
 *
 * The first read of a skill in a session pins it: the digests of its SKILL.md
 * and of every file it lists. Each later read in the session, of the skill or
 * of one of its files, is verified against the pin, so a session never mixes
 * instructions from one version with a file from another. A skill its server
 * changed since is refused with a 409, as the server no longer has the pinned
 * bytes to give. A caller with no session reads the skill as it is now.
 *
 * Returns null for a skill the caller cannot see, like the listing.
 */
export async function activateExternalMcpSkill(
  params: Parameters<typeof getExternalMcpSkill>[0] & {
    pinScope: ExternalMcpSkillPinScope | null;
  },
): Promise<ExternalMcpSkillActivation | null> {
  const listed = await listExternalMcpSkills(params);
  const match = listed.find(
    (skill) =>
      skill.id === params.id && skill.mcpServerId === params.mcpServerId,
  );
  if (!match) return null;
  const skill = { mcpServerId: match.mcpServerId, uri: match.uri };
  const read = { ...skill, owner: params.owner, tokenAuth: params.tokenAuth };
  const pinned = params.pinScope
    ? await ExternalMcpSkillSessionPinModel.find({
        ...params.pinScope,
        ...skill,
      })
    : null;
  if (pinned) {
    const manifest = await refuseChangedSkill(match.name, () =>
      readExternalMcpSkillManifest({
        ...read,
        pinnedResources: pinned.resources,
      }),
    );
    return { ...match, ...manifest };
  }

  const manifest = await readExternalMcpSkillManifest(read);
  if (!params.pinScope) return { ...match, ...manifest };
  const pin = await ExternalMcpSkillSessionPinModel.pin({
    ...params.pinScope,
    ...skill,
    manifestDigest: manifest.manifestDigest,
    resources: manifest.resources,
  });
  // Another load of this session pinned first, and the skill changed between
  // the two: this one read the newer version, so read the pinned one.
  if (pin.manifestDigest !== manifest.manifestDigest) {
    return activateExternalMcpSkill(params);
  }
  return { ...match, ...manifest };
}

/** Read one file of an activated skill, in the version the activation read. */
export async function readActivatedExternalMcpSkillFile(params: {
  skill: ExternalMcpSkillActivation;
  path: string;
  owner?: ToolOwner;
  tokenAuth?: TokenAuthContext;
}): Promise<{ content: string; encoding: "utf8" | "base64" } | null> {
  const { skill } = params;
  return refuseChangedSkill(skill.name, () =>
    readExternalMcpSkillFile({
      mcpServerId: skill.mcpServerId,
      uri: skill.uri,
      resources: skill.resources,
      path: params.path,
      owner: params.owner,
      tokenAuth: params.tokenAuth,
    }),
  );
}

/**
 * Whether an agent can call every tool a skill needs. A skill whose
 * instructions call tools the agent lacks would only fail when followed, so
 * it is not offered. `availableTools` is {@link agentToolsByCatalog}'s result.
 */
export function hasRequiredTools(
  skill: Pick<ExternalMcpSkillCatalogItem, "catalogId" | "requiredTools">,
  availableTools: Map<string, Set<string>>,
): boolean {
  if (skill.requiredTools.length === 0) return true;
  const tools = availableTools.get(skill.catalogId);
  return skill.requiredTools.every((name) => tools?.has(name) === true);
}

export async function canReadExternalMcpSkillUsage(params: {
  mcpServerId: string;
  uri: string;
  userId: string;
  organizationId: string;
  isMcpServerAdmin: boolean;
}): Promise<boolean> {
  const server = await McpServerModel.findByIdInOrg(
    params.mcpServerId,
    params.organizationId,
  );
  if (
    !server ||
    !isExternalSkillServer(server) ||
    // An unowned, teamless installation cannot be attributed to one tenant;
    // never expose its user-level analytics across organization boundaries.
    (server.ownerId === null && server.teamId === null)
  ) {
    return false;
  }
  if (
    !(await isExternalSkillInstallationInOrganization({
      server,
      organizationId: params.organizationId,
    }))
  ) {
    return false;
  }
  if (!(await canReadExternalSkillServer({ server, ...params }))) return false;

  return (
    (await McpCatalogSkillModel.findByCatalogIdAndUri({
      catalogId: server.catalogId,
      uri: params.uri,
    })) !== null
  );
}

/**
 * The tools a skill declares it needs: `metadata.required-tools` in its
 * frontmatter, as a list or as one string of names separated by commas or
 * spaces (frontmatter metadata values are strings in the Agent Skills format).
 */
function readRequiredTools(frontmatter: Record<string, unknown>): string[] {
  const metadata = frontmatter.metadata;
  if (typeof metadata !== "object" || metadata === null) return [];
  const declared = (metadata as Record<string, unknown>)["required-tools"];
  const names = Array.isArray(declared)
    ? declared
    : typeof declared === "string"
      ? declared.split(/[\s,]+/)
      : [];
  return [
    ...new Set(
      names
        .filter((name): name is string => typeof name === "string")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    ),
  ].slice(0, MAX_REQUIRED_TOOLS);
}

/** More than a skill plausibly needs; bounds what one listing can carry. */
const MAX_REQUIRED_TOOLS = 50;

/**
 * Turn a failed digest check on a pinned read into what happened: the server
 * changed the skill under a session that is working with the earlier version.
 */
async function refuseChangedSkill<T>(
  name: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof McpSkillResourceChangedError) {
      throw new ApiError(
        409,
        `The skill "${name}" changed on its MCP server after this session loaded it. A session keeps the version it loaded, and the server no longer serves that one. Start a new session to use the current version.`,
      );
    }
    throw error;
  }
}

type ExternalMcpSkillListParams = {
  userId?: string;
  organizationId: string;
  isMcpServerAdmin: boolean;
  environmentId?: string | null;
};

async function withUsageSummaries(
  skills: ExternalMcpSkillCatalogItem[],
): Promise<ExternalMcpSkillListItem[]> {
  const usageSummaries = await ExternalMcpSkillUsageEventModel.getSummaries(
    skills.map(({ mcpServerId, uri }) => ({ mcpServerId, uri })),
  );
  return skills.map((skill) => {
    const usage = usageSummaries.get(skill.mcpServerId)?.get(skill.uri);
    return {
      ...skill,
      usageCount: usage?.usageCount ?? 0,
      usageUserCount: usage?.usageUserCount ?? 0,
      lastUsedAt: usage?.lastUsedAt ?? null,
    };
  });
}

function isExternalSkillServer(server: McpServer): boolean {
  return (
    server.catalogId !== null &&
    (server.serverType === "local" || server.serverType === "remote")
  );
}

async function canReadExternalSkillServer(params: {
  server: McpServer;
  userId: string;
  isMcpServerAdmin: boolean;
}): Promise<boolean> {
  switch (params.server.scope) {
    case "personal":
      return McpServerUserModel.userHasPersonalMcpServerAccess(
        params.userId,
        params.server.id,
      );
    case "team":
      return (
        params.isMcpServerAdmin ||
        (params.server.teamId !== null &&
          (await TeamModel.isUserInTeam(params.server.teamId, params.userId)))
      );
    case "org":
      return true;
    default:
      return false;
  }
}

async function isExternalSkillInstallationInOrganization(params: {
  server: McpServer;
  organizationId: string;
}): Promise<boolean> {
  if (params.server.teamId !== null) {
    const team = await TeamModel.findById(params.server.teamId, {
      includeMembers: false,
    });
    return team?.organizationId === params.organizationId;
  }
  if (params.server.ownerId === null) return false;

  const organizationIds = await MemberModel.findOrganizationIdsByUserId(
    params.server.ownerId,
  );
  return (
    organizationIds.length === 1 && organizationIds[0] === params.organizationId
  );
}
