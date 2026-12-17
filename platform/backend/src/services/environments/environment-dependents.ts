import {
  catalogToolPrefix,
  type EnvironmentDeployKind,
  type ScopedResource,
} from "@archestra/shared";
import { mutationCaller } from "@/auth/mutation-caller";
import {
  actorFromUserId,
  serviceAccountEmail,
} from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import logger from "@/logging";
import {
  AgentModel,
  AppModel,
  EnvironmentModel,
  KnowledgeBaseConnectorModel,
  OrganizationModel,
  SkillEnvironmentModel,
} from "@/models";
import AuditLogModel from "@/models/audit-log";
import InternalMcpCatalogModel, {
  catalogNameAudienceOf,
} from "@/models/internal-mcp-catalog";
import { syncAgentNetworkRuntimes } from "@/services/agent-network-policy";
import {
  type InstallStatusReporter,
  updateMcpCatalogItem,
} from "@/services/mcp-catalog-update";
import { serverGuardrailsMoveRefusal } from "@/services/openappa-server-carry-over";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  type EnvironmentDependent,
  type EnvironmentDependentBlockedCode,
  type EnvironmentDependentKind,
  type InsertAuditLog,
} from "@/types";
import {
  assertValuesMatchEnvironmentRegex,
  collectStaticEnvValues,
  collectStaticUserConfigValues,
} from "./environment";
import { evaluateRemoteServerUrlAgainstNetworkPolicy } from "./remote-server-network-policy";

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

type AuditActor = Pick<
  InsertAuditLog,
  "actorId" | "actorType" | "actorName" | "actorEmail" | "impersonatedBy"
>;

/**
 * Everything that uses an environment: agents, MCP gateways, MCP servers and
 * the apps they back, skills limited to it, and knowledge connectors. Names
 * the caller may not read are hidden. With `targetEnvironmentId` (null for
 * Default), each dependent also says why that destination would refuse it.
 */
export async function listEnvironmentDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId?: string | null;
}): Promise<{
  dependents: EnvironmentDependent[];
  usageLimitCount: number;
}> {
  const [entries, usageLimitCount] = await Promise.all([
    loadDependents(params),
    EnvironmentModel.countUsageLimits(params.id),
  ]);
  return {
    dependents: entries.map(
      ({ kind, id, name, canReassign, blockedReason, blockedCode }) => ({
        kind,
        id,
        name,
        canReassign,
        blockedReason,
        blockedCode,
      }),
    ),
    usageLimitCount,
  };
}

/**
 * Moves every dependent to `targetEnvironmentId` (null for Default). Every
 * dependent is checked against the destination first, and nothing moves
 * unless all of them can.
 */
export async function reassignEnvironmentDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId: string | null;
  reportStatus: InstallStatusReporter;
  auditActor?: AuditActor;
}) {
  const entries = await loadDependents(params);
  if (entries.some((entry) => !entry.canReassign)) {
    throw new ApiError(
      403,
      "You need permission to edit every object in this environment before you can move them.",
    );
  }
  const blocked = entries.filter((entry) => entry.blockedReason);
  if (blocked.length > 0) {
    throw new ApiError(
      // A missing deploy permission is the caller's, not the object's.
      blocked.some((entry) => entry.blockedCode === "permission") ? 403 : 400,
      `Nothing was moved. ${blocked.length === 1 ? "1 object" : `${blocked.length} objects`} can't move there: ${blocked
        .map((entry) => `${entry.name} (${entry.blockedReason})`)
        .join("; ")}`,
    );
  }

  const audit = auditWriter(params);
  const to = params.targetEnvironmentId;
  /** The servers whose rules a pull request still carries out of this environment's folder. */
  const carried: Array<{ name: string; number: number }> = [];

  for (const entry of entries) {
    if (!entry.id) continue;
    // Kept narrowed for the callbacks below.
    const id = entry.id;
    switch (entry.source) {
      case "catalog": {
        // Moving is a consequence of deleting the environment, so a server
        // managed as code moves too, like the agents and skills below.
        const moved = await mutationCaller.asSideEffect(() =>
          updateMcpCatalogItem({
            id,
            organizationId: params.organizationId,
            userId: params.userId,
            body: { environmentId: to },
            expectedEnvironmentId: params.id,
            reportStatus: params.reportStatus,
          }),
        );
        await audit({
          action: "internalMcpCatalog.updated",
          resourceType: "internalMcpCatalog",
          entry,
        });
        // Rules that could not follow the server are still in this
        // environment's policy: deleting it now would drop them. The server
        // goes back to them, so a delete tried again moves it again.
        if (moved?.guardrailsRules?.state === "failed") {
          const back = await mutationCaller
            .asSideEffect(() =>
              updateMcpCatalogItem({
                id,
                organizationId: params.organizationId,
                userId: params.userId,
                body: { environmentId: params.id },
                expectedEnvironmentId: to,
                reportStatus: params.reportStatus,
              }),
            )
            .then(
              () => true,
              (error) => {
                logger.warn(
                  { organizationId: params.organizationId, id, error },
                  "An MCP server whose Guardrails rules could not follow it could not be moved back",
                );
                return false;
              },
            );
          if (back)
            await audit({
              action: "internalMcpCatalog.updated",
              resourceType: "internalMcpCatalog",
              entry,
              back: true,
            });
          throw new ApiError(
            409,
            `${moved.guardrailsRules.reason.replace(/\.?$/, ".")} ${back ? `${entry.name} was moved back, and the environment` : "The environment"} was not deleted.`,
          );
        }
        // Under Git sync, rules a pull request carries stay in this
        // environment's folder until it merges, and the folder goes with
        // the environment.
        // The rest still moves: the environment is kept until every such
        // pull request has merged, and nothing is left behind in it.
        if (moved?.guardrailsRules?.state === "pending")
          carried.push({
            name: entry.name,
            number: moved.guardrailsRules.pullRequest.number,
          });
        break;
      }
      case "agent":
        await AgentModel.update(entry.id, { environmentId: to });
        // The agent's code sandbox and engine follow its new environment.
        syncAgentNetworkRuntimes({
          agentId: entry.id,
          organizationId: params.organizationId,
          engine: !!entry.agentNetworkPolicy,
        });
        await audit({ action: "agent.updated", resourceType: "agent", entry });
        break;
      case "connector":
        await KnowledgeBaseConnectorModel.update(entry.id, {
          environmentId: to,
        });
        await audit({
          action: "connector.updated",
          resourceType: "connector",
          entry,
        });
        break;
      case "skill":
        // Done together below.
        break;
    }
  }

  const skills = entries.filter(
    (entry): entry is DependentEntry & { id: string } =>
      entry.source === "skill" && !!entry.id,
  );
  await SkillEnvironmentModel.moveSkills({
    skillIds: skills.map((entry) => entry.id),
    from: params.id,
    to,
  });
  for (const entry of skills) {
    await audit({ action: "skill.updated", resourceType: "skill", entry });
  }
  const [first] = carried;
  if (first)
    throw new ApiError(
      409,
      carried.length === 1
        ? `${first.name} moved, and pull request #${first.number} carries its Guardrails rules along. They stay in this environment's folder until it merges: delete the environment once it has.`
        : `${listed(carried.map((each) => each.name))} moved, and pull requests ${listed(carried.map((each) => `#${each.number}`))} carry their Guardrails rules along. They stay in this environment's folder until those merge: delete the environment once they have.`,
    );
}

/** Names in a sentence: "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// === Internal helpers ===

type DependentEntry = EnvironmentDependent & {
  source: "catalog" | "agent" | "skill" | "connector";
  /** Only for agents: whether it has a network policy of its own. */
  agentNetworkPolicy?: unknown;
};

type CatalogRow = Awaited<
  ReturnType<typeof EnvironmentModel.listAssignedCatalogItems>
>[number];

async function loadDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId?: string | null;
}): Promise<DependentEntry[]> {
  const [catalogRows, agentRows, skillRows, connectorRows] = await Promise.all([
    EnvironmentModel.listAssignedCatalogItems(params.id),
    EnvironmentModel.listAssignedAgents(params.id),
    EnvironmentModel.listAssignedSkills(params.id),
    EnvironmentModel.listAssignedConnectors(params.id),
  ]);

  const scoped = (
    rows: Array<{ id: string; name: string }>,
    kind: EnvironmentDependentKind,
    resource: ScopedResource,
    source: DependentEntry["source"],
  ) =>
    loadScoped({
      ...params,
      rows,
      kind,
      resource,
      source,
      hiddenName: `${KIND_SINGULARS[kind]} you cannot view`,
    });
  const agentPolicies = new Map(
    agentRows.map((row) => [row.id, row.networkPolicy]),
  );
  const groups = await Promise.all([
    loadCatalogDependents({ ...params, rows: catalogRows }),
    scoped(
      agentRows.filter((row) => row.agentType !== "mcp_gateway"),
      "agent",
      "agent",
      "agent",
    ),
    scoped(
      agentRows.filter((row) => row.agentType === "mcp_gateway"),
      "mcpGateway",
      "mcpGateway",
      "agent",
    ),
    scoped(skillRows, "skill", "skill", "skill"),
    scoped(
      connectorRows,
      "knowledgeConnector",
      "knowledgeConnector",
      "connector",
    ),
  ]);
  const entries: Array<
    DependentEntry & { rowId: string; catalog?: CatalogRow }
  > = groups
    .flat()
    .map((entry) =>
      entry.source === "agent"
        ? { ...entry, agentNetworkPolicy: agentPolicies.get(entry.rowId) }
        : entry,
    );

  if (params.targetEnvironmentId !== undefined) {
    await checkDestination({
      ...params,
      targetEnvironmentId: params.targetEnvironmentId,
      entries,
    });
  }
  return entries.sort((first, second) => first.name.localeCompare(second.name));
}

async function loadCatalogDependents(params: {
  organizationId: string;
  userId: string;
  rows: CatalogRow[];
}) {
  const items = params.rows;
  const context = {
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "mcpRegistry" as const,
    scopes: items.map((item) => item.id),
  };
  const [actions, canCreate, appIds] = await Promise.all([
    ResourcePermissions.getCatalogActions({ ...context, targets: items }),
    userHasPermission(
      params.userId,
      params.organizationId,
      "mcpRegistry",
      "create",
    ),
    AppModel.getAppIdsByCatalogIds(context.scopes),
  ]);
  const appContext = {
    ...context,
    resource: "app" as const,
    scopes: [...appIds.values()],
  };
  const [editableApps, readableApps] = await Promise.all([
    ResourcePermissions.getPermittedIds({ ...appContext, action: "update" }),
    ResourcePermissions.getPermittedIds({ ...appContext, action: "read" }),
  ]);
  return items.map((item) => {
    const granted = actions.get(item.id) ?? [];
    const isApp = appIds.has(item.id);
    const readable =
      granted.includes("read") || readableApps.has(appIds.get(item.id) ?? "");
    return {
      kind: (isApp ? "app" : "mcpServer") as EnvironmentDependentKind,
      source: "catalog" as const,
      rowId: item.id,
      catalog: item,
      id: readable ? item.id : null,
      name: readable
        ? item.name
        : `${KIND_SINGULARS[isApp ? "app" : "mcpServer"]} you cannot view`,
      canReassign:
        readable &&
        granted.includes("update") &&
        (canCreate || granted.includes("configure-deployment-spec")) &&
        (!isApp || editableApps.has(appIds.get(item.id) ?? "")),
      blockedReason: null,
      blockedCode: null,
    };
  });
}

async function loadScoped(params: {
  organizationId: string;
  userId: string;
  rows: Array<{ id: string; name: string }>;
  resource: ScopedResource;
  kind: EnvironmentDependentKind;
  source: DependentEntry["source"];
  hiddenName: string;
}) {
  const context = {
    organizationId: params.organizationId,
    userId: params.userId,
    resource: params.resource,
    scopes: params.rows.map((row) => row.id),
  };
  const [readable, editable] = await Promise.all([
    ResourcePermissions.getPermittedIds({ ...context, action: "read" }),
    ResourcePermissions.getPermittedIds({ ...context, action: "update" }),
  ]);
  return params.rows.map((row) => {
    const canRead = readable.has(row.id) || editable.has(row.id);
    return {
      kind: params.kind,
      source: params.source,
      rowId: row.id,
      id: canRead ? row.id : null,
      name: canRead ? row.name : params.hiddenName,
      canReassign: canRead && editable.has(row.id),
      blockedReason: null as string | null,
      blockedCode: null as EnvironmentDependentBlockedCode | null,
    };
  });
}

/**
 * Fills in `blockedReason` and `blockedCode` for every entry the destination
 * would refuse. Reasons are short and name the actual cause; the code lets a
 * client summarize several refusals at once.
 */
async function checkDestination(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId: string | null;
  entries: Array<DependentEntry & { rowId: string; catalog?: CatalogRow }>;
}) {
  const to = params.targetEnvironmentId;
  if (to === params.id) {
    throw new ApiError(400, "Choose a different environment.");
  }
  const organization = await OrganizationModel.getById(params.organizationId);
  let destination: { name: string; egressMode: string } = {
    name: organization?.defaultEnvironmentName ?? "Default",
    egressMode:
      organization?.defaultNetworkPolicy?.egressMode ?? "unrestricted",
  };
  let deployKinds: Set<EnvironmentDeployKind> | null = null;
  if (to) {
    const row = await EnvironmentModel.findByIdForOrganization(
      to,
      params.organizationId,
    );
    if (!row) throw new ApiError(404, "Environment not found");
    destination = {
      name: row.name,
      egressMode:
        row.networkPolicy?.egressMode ??
        organization?.defaultNetworkPolicy?.egressMode ??
        "unrestricted",
    };
    const kinds = await ResourcePermissions.getEnvironmentDeployKinds({
      organizationId: params.organizationId,
      userId: params.userId,
      environmentIds: [to],
    });
    deployKinds = new Set(kinds.get(to) ?? []);
  }

  await Promise.all(
    params.entries.map(async (entry) => {
      const needs = DEPLOY_KINDS[entry.kind];
      const missing = deployKinds
        ? needs.find((kind) => !deployKinds.has(kind))
        : undefined;
      if (missing) {
        entry.blockedCode = "permission";
        entry.blockedReason = `You don't have permission to deploy ${KIND_PLURALS[entry.kind]} to ${destination.name}.`;
        return;
      }
      if (!entry.catalog) return;
      const refusal = await catalogRefusal({
        catalog: entry.catalog,
        organizationId: params.organizationId,
        from: params.id,
        environmentId: to,
        destination,
      });
      if (!refusal) return;
      entry.blockedCode = refusal.code;
      // Don't leak details of an item the caller can't read.
      entry.blockedReason = entry.id
        ? refusal.reason
        : `${destination.name}'s rules don't allow it.`;
    }),
  );
}

/** The first rule of the destination a catalog item breaks, or null. */
async function catalogRefusal(params: {
  catalog: CatalogRow;
  organizationId: string;
  /** The environment it is in, and the one it would go to. */
  from: string;
  environmentId: string | null;
  destination: { name: string; egressMode: string };
}): Promise<{ code: EnvironmentDependentBlockedCode; reason: string } | null> {
  const { catalog, organizationId, environmentId, destination } = params;
  const egress = await evaluateRemoteServerUrlAgainstNetworkPolicy({
    serverType: catalog.serverType,
    serverUrl: catalog.serverUrl,
    environmentId,
    organizationId,
  });
  if (!egress.allowed) {
    const host = hostOf(catalog.serverUrl);
    return {
      code: "egress",
      reason: !host
        ? egress.message
        : destination.egressMode === "off"
          ? `Connects to ${host}, but ${destination.name} blocks all outbound internet.`
          : `Connects to ${host}, which ${destination.name}'s egress allowlist doesn't include.`,
    };
  }
  try {
    await assertValuesMatchEnvironmentRegex({
      environmentId,
      organizationId,
      valueSets: [
        collectStaticEnvValues(catalog.localConfig?.environment),
        collectStaticUserConfigValues(catalog.userConfig),
      ],
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { code: "configRule", reason: error.message };
  }
  try {
    await InternalMcpCatalogModel.assertRootNameAvailable({
      name: catalog.name,
      organizationId,
      environmentId,
      audience: await catalogNameAudienceOf(catalog),
      excludeId: catalog.id,
      toolPrefix: catalog.toolPrefix,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return {
      code: "nameTaken",
      reason: `${destination.name} already has an MCP server named "${catalog.name}".`,
    };
  }
  // The server's Guardrails rules go where it goes.
  const guardrails = await serverGuardrailsMoveRefusal({
    organizationId,
    server: {
      prefix: catalogToolPrefix(catalog),
      name: catalog.name,
      catalogId: catalog.id,
      environmentId: params.from,
    },
    environmentId,
  });
  if (guardrails) return { code: "guardrails", reason: guardrails };
  return null;
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function auditWriter(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId: string | null;
  auditActor?: AuditActor;
}) {
  const actor = actorFromUserId(params.userId);
  return (event: {
    action: InsertAuditLog["action"];
    resourceType: string;
    entry: DependentEntry;
    /** A move back to the environment being deleted. */
    back?: boolean;
  }) =>
    AuditLogModel.create({
      organizationId: params.organizationId,
      actorId: actor.kind === "user" ? actor.id : null,
      actorType: actor.kind === "user" ? "user" : "service_account",
      actorEmail:
        actor.kind === "serviceAccount" ? serviceAccountEmail(actor.id) : null,
      ...params.auditActor,
      occurredAt: new Date(),
      action: event.action,
      outcome: "success",
      resourceType: event.resourceType,
      resourceId: event.entry.id,
      resourceName: event.entry.name,
      before: {
        environmentId: event.back ? params.targetEnvironmentId : params.id,
      },
      after: {
        environmentId: event.back ? params.id : params.targetEnvironmentId,
      },
    });
}

/** What the caller must be allowed to deploy to the destination, per kind. */
const DEPLOY_KINDS: Record<EnvironmentDependentKind, EnvironmentDeployKind[]> =
  {
    agent: ["agent"],
    mcpGateway: ["mcpGateway"],
    mcpServer: ["mcpRegistry"],
    app: ["mcpRegistry", "app"],
    skill: ["skill"],
    knowledgeConnector: ["knowledgeSource"],
  };

const KIND_SINGULARS: Record<EnvironmentDependentKind, string> = {
  agent: "Agent",
  mcpGateway: "MCP gateway",
  mcpServer: "MCP server",
  app: "MCP App",
  skill: "Skill",
  knowledgeConnector: "Knowledge connector",
};

const KIND_PLURALS: Record<EnvironmentDependentKind, string> = {
  agent: "agents",
  mcpGateway: "MCP gateways",
  mcpServer: "MCP servers",
  app: "MCP Apps",
  skill: "skills",
  knowledgeConnector: "knowledge connectors",
};
// SPDX-SnippetEnd
