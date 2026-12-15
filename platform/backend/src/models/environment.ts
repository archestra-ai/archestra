import type { ResourcePermissionGrant } from "@archestra/shared";
import { and, asc, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type {
  Environment,
  LabelWithDetails,
  NetworkPolicy,
  TrustedImageRegistries,
} from "@/types";
import { EnvironmentLabelModel } from "./entity-labels";
import ResourcePermissionPolicyModel from "./resource-permission-policy";

// === Public API ===

interface EnvironmentWithAssignedCount {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  namespace: string | null;
  networkPolicy: NetworkPolicy | null;
  validationRegex: string | null;
  trustedImageRegistries: TrustedImageRegistries | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
  assignedCatalogCount: number;
  labels: LabelWithDetails[];
}

class EnvironmentModel {
  /** Bounded ownership evidence for engines created before runtime owner labels. */
  static async findHistoricalNamespaces(engineIds: string[]) {
    if (engineIds.length === 0) return [];
    return db
      .selectDistinct({
        id: schema.auditLogsTable.resourceId,
        beforeNamespace: sql<
          string | null
        >`${schema.auditLogsTable.before}->>'namespace'`,
        afterNamespace: sql<
          string | null
        >`${schema.auditLogsTable.after}->>'namespace'`,
        hasBeforeNamespace: sql<boolean>`${schema.auditLogsTable.before} ? 'namespace'`,
        hasAfterNamespace: sql<boolean>`${schema.auditLogsTable.after} ? 'namespace'`,
      })
      .from(schema.auditLogsTable)
      .where(
        and(
          eq(schema.auditLogsTable.resourceType, "environment"),
          eq(schema.auditLogsTable.outcome, "success"),
          inArray(schema.auditLogsTable.action, [
            "environment.created",
            "environment.updated",
            "environment.deleted",
          ]),
          inArray(schema.auditLogsTable.resourceId, engineIds),
        ),
      )
      .limit(1000);
  }

  /** Every environment across all organizations (control-plane reconcile sweep). */
  static async listAll(): Promise<Environment[]> {
    return db.select().from(schema.environmentsTable);
  }

  static async listForOrganization(
    organizationId: string,
    labels?: Record<string, string[]>,
  ): Promise<EnvironmentWithAssignedCount[]> {
    const labelFilteredIds = labels
      ? await EnvironmentLabelModel.getIdsMatchingLabels(labels)
      : null;
    if (labelFilteredIds?.length === 0) {
      return [];
    }

    const rows = await db
      .select({
        id: schema.environmentsTable.id,
        organizationId: schema.environmentsTable.organizationId,
        name: schema.environmentsTable.name,
        description: schema.environmentsTable.description,
        namespace: schema.environmentsTable.namespace,
        networkPolicy: schema.environmentsTable.networkPolicy,
        validationRegex: schema.environmentsTable.validationRegex,
        trustedImageRegistries: schema.environmentsTable.trustedImageRegistries,
        sortOrder: schema.environmentsTable.sortOrder,
        createdAt: schema.environmentsTable.createdAt,
        updatedAt: schema.environmentsTable.updatedAt,
        assignedCatalogCount: count(schema.internalMcpCatalogTable.id),
      })
      .from(schema.environmentsTable)
      .leftJoin(
        schema.internalMcpCatalogTable,
        // Soft-deleted catalogs must not inflate the count; keep the predicate in
        // the JOIN (not WHERE) so an environment with only deleted catalogs still
        // lists with a count of 0.
        and(
          eq(
            schema.internalMcpCatalogTable.environmentId,
            schema.environmentsTable.id,
          ),
          notDeleted(schema.internalMcpCatalogTable),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
        ),
      )
      .where(
        and(
          eq(schema.environmentsTable.organizationId, organizationId),
          ...(labelFilteredIds
            ? [inArray(schema.environmentsTable.id, labelFilteredIds)]
            : []),
        ),
      )
      .groupBy(schema.environmentsTable.id)
      .orderBy(
        asc(schema.environmentsTable.sortOrder),
        asc(schema.environmentsTable.createdAt),
      );

    const labelsById = await EnvironmentLabelModel.getLabelsForMany(
      rows.map((row) => row.id),
    );

    return rows.map((row) => ({
      ...row,
      labels: labelsById.get(row.id) ?? [],
    }));
  }

  static async findById(
    id: string,
  ): Promise<typeof schema.environmentsTable.$inferSelect | null> {
    const [row] = await db
      .select()
      .from(schema.environmentsTable)
      .where(eq(schema.environmentsTable.id, id))
      .limit(1);
    return row ?? null;
  }

  static async findByIdForOrganization(
    id: string,
    organizationId: string,
  ): Promise<typeof schema.environmentsTable.$inferSelect | null> {
    const [row] = await db
      .select()
      .from(schema.environmentsTable)
      .where(
        and(
          eq(schema.environmentsTable.id, id),
          eq(schema.environmentsTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** The names of the organization's environments among `ids`, by id; unknown ids are left out. */
  static async findNamesForOrganization(
    organizationId: string,
    ids: readonly string[],
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db
      .select({
        id: schema.environmentsTable.id,
        name: schema.environmentsTable.name,
      })
      .from(schema.environmentsTable)
      .where(
        and(
          inArray(schema.environmentsTable.id, [...ids]),
          eq(schema.environmentsTable.organizationId, organizationId),
        ),
      );
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const environment = await EnvironmentModel.findByIdForOrganization(
      id,
      organizationId,
    );
    if (!environment) return null;
    return {
      ...environment,
      labels: await EnvironmentLabelModel.getLabelsFor(id),
    };
  }

  static async create(params: {
    /** A fixed id for a system-seeded environment; random otherwise. */
    id?: string;
    organizationId: string;
    name: string;
    description?: string | null;
    namespace?: string | null;
    networkPolicy?: NetworkPolicy | null;
    validationRegex?: string | null;
    trustedImageRegistries?: TrustedImageRegistries | null;
    /** The creator, who gets full access. */
    authorId?: string | null;
    /** Who else may use it; omitted opens it to the whole organization. */
    initialPermissionGrants?: ResourcePermissionGrant[];
  }): Promise<typeof schema.environmentsTable.$inferSelect> {
    const {
      organizationId,
      name,
      description,
      namespace,
      networkPolicy,
      validationRegex,
      trustedImageRegistries,
    } = params;
    const sortOrder = await EnvironmentModel.nextSortOrder(organizationId);
    return withDbTransaction(async (tx) => {
      const [row] = await tx
        .insert(schema.environmentsTable)
        .values({
          ...(params.id ? { id: params.id } : {}),
          organizationId,
          name,
          description: description ?? null,
          namespace: namespace ?? null,
          networkPolicy: networkPolicy ?? null,
          validationRegex: validationRegex ?? null,
          trustedImageRegistries: trustedImageRegistries ?? null,
          sortOrder,
        })
        .returning();
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // A new environment is open to anyone who can create what is deployed
      // into it, as environments always were. Its Permissions tab narrows it.
      await ResourcePermissionPolicyModel.createInitial({
        tx,
        organizationId,
        resource: "environment",
        scope: row.id,
        authorId: params.authorId ?? null,
        grants: params.initialPermissionGrants,
        publishToOrganization: params.initialPermissionGrants === undefined,
      });
      // SPDX-SnippetEnd
      return row;
    });
  }

  static async update(params: {
    id: string;
    organizationId: string;
    name?: string;
    description?: string | null;
    namespace?: string | null;
    networkPolicy?: NetworkPolicy | null;
    validationRegex?: string | null;
    trustedImageRegistries?: TrustedImageRegistries | null;
  }): Promise<typeof schema.environmentsTable.$inferSelect | null> {
    const {
      id,
      organizationId,
      name,
      description,
      namespace,
      networkPolicy,
      validationRegex,
      trustedImageRegistries,
    } = params;
    const patch: Record<string, unknown> = {};
    if (name !== undefined) patch.name = name;
    if (description !== undefined) patch.description = description;
    if (namespace !== undefined) patch.namespace = namespace;
    if (networkPolicy !== undefined) patch.networkPolicy = networkPolicy;
    if (validationRegex !== undefined) patch.validationRegex = validationRegex;
    if (trustedImageRegistries !== undefined)
      patch.trustedImageRegistries = trustedImageRegistries;

    // Labels are updated separately; a labels-only request has no row fields.
    if (Object.keys(patch).length === 0) {
      return EnvironmentModel.findByIdForOrganization(id, organizationId);
    }

    const [row] = await db
      .update(schema.environmentsTable)
      .set(patch)
      .where(
        and(
          eq(schema.environmentsTable.id, id),
          eq(schema.environmentsTable.organizationId, organizationId),
        ),
      )
      .returning();
    return row ?? null;
  }

  static async countAssignedCatalogItems(
    environmentId: string,
  ): Promise<number> {
    const [row] = await db
      .select({ count: count(schema.internalMcpCatalogTable.id) })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.environmentId, environmentId),
          notDeleted(schema.internalMcpCatalogTable),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
        ),
      );
    return row?.count ?? 0;
  }

  static async listAssignedCatalogItems(environmentId: string) {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        name: schema.internalMcpCatalogTable.name,
        organizationId: schema.internalMcpCatalogTable.organizationId,
        authorId: schema.internalMcpCatalogTable.authorId,
        serverType: schema.internalMcpCatalogTable.serverType,
        serverUrl: schema.internalMcpCatalogTable.serverUrl,
        toolPrefix: schema.internalMcpCatalogTable.toolPrefix,
        localConfig: schema.internalMcpCatalogTable.localConfig,
        userConfig: schema.internalMcpCatalogTable.userConfig,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.environmentId, environmentId),
          notDeleted(schema.internalMcpCatalogTable),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
        ),
      )
      .orderBy(asc(schema.internalMcpCatalogTable.name));
  }

  /**
   * Agents and MCP gateways that run in the environment. The LLM proxy is
   * left out: it has its own settings page and falls back to Default.
   */
  static async listAssignedAgents(environmentId: string) {
    return db
      .select({
        id: schema.agentsTable.id,
        name: schema.agentsTable.name,
        agentType: schema.agentsTable.agentType,
        networkPolicy: schema.agentsTable.networkPolicy,
      })
      .from(schema.agentsTable)
      .where(
        and(
          eq(schema.agentsTable.environmentId, environmentId),
          notDeleted(schema.agentsTable),
          inArray(schema.agentsTable.agentType, [
            "agent",
            "profile",
            "mcp_gateway",
          ]),
        ),
      )
      .orderBy(asc(schema.agentsTable.name));
  }

  /** Skills limited to the environment (among others, possibly). */
  static async listAssignedSkills(environmentId: string) {
    return db
      .select({ id: schema.skillsTable.id, name: schema.skillsTable.name })
      .from(schema.skillEnvironmentsTable)
      .innerJoin(
        schema.skillsTable,
        eq(schema.skillEnvironmentsTable.skillId, schema.skillsTable.id),
      )
      .where(
        and(
          eq(schema.skillEnvironmentsTable.environmentId, environmentId),
          notDeleted(schema.skillsTable),
        ),
      )
      .orderBy(asc(schema.skillsTable.name));
  }

  /** Knowledge connectors, including knowledge bases' upload connectors. */
  static async listAssignedConnectors(environmentId: string) {
    return db
      .select({
        id: schema.knowledgeBaseConnectorsTable.id,
        name: schema.knowledgeBaseConnectorsTable.name,
      })
      .from(schema.knowledgeBaseConnectorsTable)
      .where(
        and(
          eq(schema.knowledgeBaseConnectorsTable.environmentId, environmentId),
          notDeleted(schema.knowledgeBaseConnectorsTable),
        ),
      )
      .orderBy(asc(schema.knowledgeBaseConnectorsTable.name));
  }

  /** Usage limits set on the environment itself; they go away with it. */
  static async countUsageLimits(environmentId: string): Promise<number> {
    const [row] = await db
      .select({ count: count(schema.limitsTable.id) })
      .from(schema.limitsTable)
      .where(
        and(
          eq(schema.limitsTable.entityType, "environment"),
          eq(schema.limitsTable.entityId, environmentId),
        ),
      );
    return row?.count ?? 0;
  }

  /**
   * Count top-level catalog items with no environment assigned — these
   * implicitly belong to the org's default environment. Mirrors what's counted
   * per real environment: built-in catalogs (e.g. the Archestra tools) and
   * preset children are excluded. Catalog items can carry a null
   * organization_id (they're org-scoped via team membership), so we include
   * those alongside the org's own items.
   */
  static async countDefaultAssigned(organizationId: string): Promise<number> {
    const [row] = await db
      .select({ count: count(schema.internalMcpCatalogTable.id) })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          isNull(schema.internalMcpCatalogTable.environmentId),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
          ne(schema.internalMcpCatalogTable.serverType, "builtin"),
          notDeleted(schema.internalMcpCatalogTable),
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            isNull(schema.internalMcpCatalogTable.organizationId),
          ),
        ),
      );
    return row?.count ?? 0;
  }

  static async delete(id: string, organizationId: string): Promise<boolean> {
    // The FK is ON DELETE SET NULL as a safety net, but the service blocks
    // deletion while catalog items are still assigned (see deleteEnvironment).
    return withDbTransaction(async (tx) => {
      const deleted = await tx
        .delete(schema.environmentsTable)
        .where(
          and(
            eq(schema.environmentsTable.id, id),
            eq(schema.environmentsTable.organizationId, organizationId),
          ),
        )
        .returning({ id: schema.environmentsTable.id });
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (deleted.length > 0)
        await ResourcePermissionPolicyModel.deleteForTarget({
          tx,
          resources: ["environment"],
          scope: id,
        });
      // SPDX-SnippetEnd
      return deleted.length > 0;
    });
  }

  // === Internal helpers ===

  private static async nextSortOrder(organizationId: string): Promise<number> {
    const [row] = await db
      .select({
        max: sql<number | null>`MAX(${schema.environmentsTable.sortOrder})`,
      })
      .from(schema.environmentsTable)
      .where(eq(schema.environmentsTable.organizationId, organizationId));
    return (row?.max ?? -1) + 1;
  }
}

export default EnvironmentModel;
