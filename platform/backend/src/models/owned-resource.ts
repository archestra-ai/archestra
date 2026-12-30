import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared";
import {
  and,
  count,
  eq,
  inArray,
  isNull,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { ownedBy as ownedByPrincipal } from "./principal-owner";
import ResourcePermissionPolicyModel from "./resource-permission-policy";

/** A kind of resource that changes hands when its owner leaves. */
export type OwnedResourceKind =
  | "agent"
  | "mcpGateway"
  | "skill"
  | "plugin"
  | "catalog"
  | "app"
  | "remoteAgent"
  | "project"
  | "team"
  | "scheduledTask"
  | "webhookTrigger";

/**
 * One resource a user owns, and whether anyone besides them can reach it. The
 * owner may be a service account, named by the id it acts under
 * (`service-account:<id>`): it owns what it created.
 */
export type OwnedResource = {
  kind: OwnedResourceKind;
  id: string;
  name: string;
  /**
   * Someone other than the owner can read or use it. Always true for a team:
   * it belongs to the organization, whoever is in it.
   */
  shared: boolean;
  /** For a team: how many people are in it, the owner aside. */
  otherMembers?: number;
};

/**
 * Cross-table lookups over what a user owns (their `author_id`, the projects
 * they own and the teams they created), used when a member leaves the
 * organization and their shared resources change hands.
 */
class OwnedResourceModel {
  /**
   * Every resource a user owns in an organization, with whether anyone besides
   * the owner can read or use it. Platform-managed rows (built-in agents,
   * personal gateways and proxies, the Archestra MCP server, app-backed
   * catalog entries) are left out: they never change hands.
   */
  static async findByOwner(params: {
    userId: string;
    organizationId: string;
  }): Promise<OwnedResource[]> {
    const { userId, organizationId } = params;
    const agents = schema.agentsTable;
    const skills = schema.skillsTable;
    const plugins = schema.pluginsTable;
    const catalog = schema.internalMcpCatalogTable;
    const apps = schema.appsTable;
    const remoteAgents = schema.a2aRemoteAgentsTable;
    const ownedBy = (table: {
      authorId: PgColumn;
      createdByServiceAccountId: PgColumn;
    }) =>
      ownedByPrincipal(
        {
          userId: table.authorId,
          serviceAccountId: table.createdByServiceAccountId,
        },
        userId,
      );

    const [
      agentRows,
      skillRows,
      pluginRows,
      catalogRows,
      appRows,
      remoteRows,
      projectRows,
      teamRows,
    ] = await Promise.all([
      db
        .select({
          id: agents.id,
          name: agents.name,
          agentType: agents.agentType,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          // Agents and gateways share a table; their grants live under
          // different resources.
          shared: sql<boolean>`CASE WHEN ${agents.agentType} = 'mcp_gateway' THEN ${sharedWithOthers(
            {
              organizationId,
              resource: "mcpGateway",
              scopeColumn: agents.id,
              ownerColumn: agents.authorId,
            },
          )} ELSE ${sharedWithOthers({
            organizationId,
            resource: "agent",
            scopeColumn: agents.id,
            ownerColumn: agents.authorId,
          })} END`,
          // SPDX-SnippetEnd
        })
        .from(agents)
        .where(
          and(
            eq(agents.organizationId, organizationId),
            ownedBy(agents),
            notDeleted(agents),
            eq(agents.builtIn, false),
            eq(agents.isPersonalGateway, false),
            eq(agents.isPersonalProxy, false),
            inArray(agents.agentType, ["agent", "profile", "mcp_gateway"]),
          ),
        ),
      db
        .select({
          id: skills.id,
          name: skills.name,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          shared: sharedWithOthers({
            organizationId,
            resource: "skill",
            scopeColumn: skills.id,
            ownerColumn: skills.authorId,
          }),
          // SPDX-SnippetEnd
        })
        .from(skills)
        .where(
          and(
            eq(skills.organizationId, organizationId),
            ownedBy(skills),
            notDeleted(skills),
          ),
        ),
      db
        .select({
          id: plugins.id,
          name: plugins.displayName,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          shared: sharedWithOthers({
            organizationId,
            resource: "plugin",
            scopeColumn: plugins.id,
            ownerColumn: plugins.authorId,
          }),
          // SPDX-SnippetEnd
        })
        .from(plugins)
        .where(
          and(
            eq(plugins.organizationId, organizationId),
            ownedBy(plugins),
            notDeleted(plugins),
          ),
        ),
      db
        .select({
          id: catalog.id,
          name: catalog.name,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          shared: sharedWithOthers({
            organizationId,
            resource: "mcpRegistry",
            scopeColumn: catalog.id,
            ownerColumn: catalog.authorId,
          }),
          // SPDX-SnippetEnd
        })
        .from(catalog)
        .where(
          and(
            eq(catalog.organizationId, organizationId),
            ownedBy(catalog),
            notDeleted(catalog),
            ne(catalog.id, ARCHESTRA_MCP_CATALOG_ID),
            ne(catalog.serverType, "app"),
          ),
        ),
      db
        .select({
          id: apps.id,
          name: apps.name,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          shared: sharedWithOthers({
            organizationId,
            resource: "app",
            scopeColumn: apps.id,
            ownerColumn: apps.authorId,
          }),
          // SPDX-SnippetEnd
        })
        .from(apps)
        .where(
          and(
            eq(apps.organizationId, organizationId),
            ownedBy(apps),
            notDeleted(apps),
          ),
        ),
      db
        .select({
          id: remoteAgents.id,
          name: remoteAgents.name,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          shared: sharedWithOthers({
            organizationId,
            resource: "externalAgent",
            scopeColumn: remoteAgents.id,
            ownerColumn: remoteAgents.authorId,
          }),
          // SPDX-SnippetEnd
        })
        .from(remoteAgents)
        .where(
          and(
            eq(remoteAgents.organizationId, organizationId),
            ownedBy(remoteAgents),
          ),
        ),
      OwnedResourceModel.findProjects({ userId, organizationId }),
      OwnedResourceModel.findCreatedTeams({ userId, organizationId }),
    ]);

    const row =
      (kind: OwnedResourceKind) =>
      (r: { id: string; name: string; shared: boolean }): OwnedResource => ({
        kind,
        id: r.id,
        name: r.name,
        // Nothing a service account created is personal: nobody signs in as
        // it, so the people who run it are the ones using what it made.
        shared: isServiceAccountUserId(userId) || Boolean(r.shared),
      });
    // What only the owner can reach is deleted with them, and takes the
    // triggers on it along.
    const everythingMoves = isServiceAccountUserId(userId);
    const personalIds = (rows: { id: string; shared: boolean }[]) =>
      everythingMoves ? [] : rows.filter((r) => !r.shared).map((r) => r.id);
    const triggerRows = await OwnedResourceModel.findTriggers({
      userId,
      organizationId,
      excludeAgentIds: personalIds(agentRows),
      excludeProjectIds: personalIds(projectRows),
    });
    return [
      ...agentRows.map((r) =>
        row(r.agentType === "mcp_gateway" ? "mcpGateway" : "agent")(r),
      ),
      ...skillRows.map(row("skill")),
      ...pluginRows.map(row("plugin")),
      ...catalogRows.map(row("catalog")),
      ...appRows.map(row("app")),
      ...remoteRows.map(row("remoteAgent")),
      ...projectRows.map(row("project")),
      ...teamRows.map((team) => ({
        kind: "team" as const,
        id: team.id,
        name: team.name,
        shared: true,
        otherMembers: team.otherMembers,
      })),
      ...triggerRows,
    ];
  }

  /**
   * {@link findByOwner}, keeping only what someone besides the owner can read
   * or use. Resources only the owner can reach are personal and are deleted
   * with the owner instead.
   */
  static async findSharedByOwner(params: {
    userId: string;
    organizationId: string;
  }): Promise<{ kind: OwnedResourceKind; id: string }[]> {
    return (await OwnedResourceModel.findByOwner(params))
      .filter((resource) => resource.shared)
      .map(({ kind, id }) => ({ kind, id }));
  }

  /**
   * The live projects a user owns that someone besides them can read or use,
   * in one organization or, without one, in all of them. Deleting the owner's
   * row deletes these projects and everything in them.
   */
  static async findSharedProjects(params: {
    userId: string;
    organizationId?: string;
  }): Promise<{ id: string }[]> {
    return (await OwnedResourceModel.findProjects(params))
      .filter((project) => project.shared)
      .map(({ id }) => ({ id }));
  }

  /**
   * The live projects a user owns, in one organization or, without one, in
   * all of them, with whether anyone besides them can read or use each.
   */
  private static async findProjects(params: {
    userId: string;
    organizationId?: string;
  }): Promise<{ id: string; name: string; shared: boolean }[]> {
    const projects = schema.projectsTable;
    const rows = await db
      .select({
        id: projects.id,
        name: projects.name,
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        shared: sharedWithOthers({
          organizationId: projects.organizationId,
          resource: "project",
          scopeColumn: projects.id,
          ownerColumn: projects.ownerUserId,
        }),
        // SPDX-SnippetEnd
      })
      .from(projects)
      .where(
        and(
          ownedByPrincipal(
            {
              userId: projects.ownerUserId,
              serviceAccountId: projects.ownerServiceAccountId,
            },
            params.userId,
          ),
          params.organizationId
            ? eq(projects.organizationId, params.organizationId)
            : undefined,
          notDeleted(projects),
        ),
      );
    return rows.map((row) => ({ ...row, shared: Boolean(row.shared) }));
  }

  /**
   * The scheduled tasks and webhook triggers that run as a principal, on
   * agents that still exist. They are never personal: they move to the new
   * owner, paused. Those on an agent or in a project that is deleted with the
   * owner are left out and go with it.
   */
  private static async findTriggers(params: {
    userId: string;
    organizationId: string;
    excludeAgentIds: string[];
    excludeProjectIds: string[];
  }): Promise<OwnedResource[]> {
    const { userId, organizationId, excludeAgentIds, excludeProjectIds } =
      params;
    const schedules = schema.scheduleTriggersTable;
    const webhooks = schema.webhookTriggersTable;
    const agents = schema.agentsTable;
    const runsAs = (table: typeof schedules | typeof webhooks) =>
      and(
        eq(table.organizationId, organizationId),
        ownedByPrincipal(
          {
            userId: table.actingUserId,
            serviceAccountId: table.actingServiceAccountId,
          },
          userId,
        ),
        excludeAgentIds.length > 0
          ? notInArray(table.agentId, excludeAgentIds)
          : undefined,
      );
    const onLiveAgent = (table: typeof schedules | typeof webhooks) =>
      and(eq(table.agentId, agents.id), notDeleted(agents));
    const [scheduleRows, webhookRows] = await Promise.all([
      db
        .select({ id: schedules.id, name: schedules.name })
        .from(schedules)
        .innerJoin(agents, onLiveAgent(schedules))
        .where(
          and(
            runsAs(schedules),
            excludeProjectIds.length > 0
              ? or(
                  isNull(schedules.projectId),
                  notInArray(schedules.projectId, excludeProjectIds),
                )
              : undefined,
          ),
        ),
      db
        .select({ id: webhooks.id, name: webhooks.name })
        .from(webhooks)
        .innerJoin(agents, onLiveAgent(webhooks))
        .where(runsAs(webhooks)),
    ]);
    return [
      ...scheduleRows.map((r) => ({
        ...r,
        kind: "scheduledTask" as const,
        shared: true,
      })),
      ...webhookRows.map((r) => ({
        ...r,
        kind: "webhookTrigger" as const,
        shared: true,
      })),
    ];
  }

  /**
   * The teams a user created in an organization, with how many other people
   * are in each. A team is never personal: it moves to a new owner even when
   * its creator is the only one in it.
   */
  private static async findCreatedTeams(params: {
    userId: string;
    organizationId: string;
  }): Promise<{ id: string; name: string; otherMembers: number }[]> {
    const teams = schema.teamsTable;
    const members = schema.teamMembersTable;
    const created = await db
      .select({ id: teams.id, name: teams.name })
      .from(teams)
      .where(
        and(
          eq(teams.organizationId, params.organizationId),
          ownedByPrincipal(
            {
              userId: teams.createdBy,
              serviceAccountId: teams.createdByServiceAccountId,
            },
            params.userId,
          ),
        ),
      );
    if (created.length === 0) return [];
    const counts = await db
      .select({ teamId: members.teamId, others: count() })
      .from(members)
      .where(
        and(
          inArray(
            members.teamId,
            created.map((team) => team.id),
          ),
          ne(members.userId, params.userId),
        ),
      )
      .groupBy(members.teamId);
    const others = new Map(counts.map((row) => [row.teamId, row.others]));
    return created.map((team) => ({
      ...team,
      otherMembers: others.get(team.id) ?? 0,
    }));
  }
}

export default OwnedResourceModel;

// ===================================================================
// Internal helpers
// ===================================================================

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * True when the object's own permission policy lets someone other than the
 * owner read or use it.
 */
function sharedWithOthers(
  params: Parameters<typeof ResourcePermissionPolicyModel.reachesOnlyOwner>[0],
): SQL<boolean> {
  return not(
    ResourcePermissionPolicyModel.reachesOnlyOwner(params),
  ) as SQL<boolean>;
}
// SPDX-SnippetEnd
