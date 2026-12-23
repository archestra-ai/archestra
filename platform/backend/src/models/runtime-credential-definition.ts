import type { ResourcePermissionGrant } from "@archestra/shared";
import { defaultCredentialGrants } from "@archestra/shared";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type {
  InsertRuntimeCredentialDefinition,
  RuntimeCredentialDefinition,
  UpdateRuntimeCredentialDefinition,
} from "@/types";
import CreatedByModel from "./created-by";
import ResourcePermissionPolicyModel from "./resource-permission-policy";
import type { ResourceAccessFilter } from "./resource-permission-subject";

export default class RuntimeCredentialDefinitionModel {
  static async hasGitHubUserDefinitions(params: {
    organizationId: string;
    key: string;
  }): Promise<boolean> {
    const [row] = await db
      .select({ id: schema.runtimeCredentialDefinitionsTable.id })
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            params.organizationId,
          ),
          eq(
            schema.runtimeCredentialDefinitionsTable.githubAppCredentialKey,
            params.key,
          ),
        ),
      )
      .limit(1);
    return Boolean(row);
  }
  static async findById(params: { id: string; organizationId: string }) {
    const [definition] = await db
      .select()
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(schema.runtimeCredentialDefinitionsTable.id, params.id),
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            params.organizationId,
          ),
        ),
      )
      .limit(1);
    return definition ?? null;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [definition] = await db
      .select()
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(schema.runtimeCredentialDefinitionsTable.id, id),
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            organizationId,
          ),
        ),
      )
      .limit(1);
    return toAuditSnapshot(definition ?? null);
  }

  static async findByKeyForAudit(
    key: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const definition = await RuntimeCredentialDefinitionModel.find({
      organizationId,
      key,
    });
    return toAuditSnapshot(definition);
  }

  static async create(params: {
    organizationId: string;
    createdBy: string;
    definition: InsertRuntimeCredentialDefinition;
    /** Explicit starting audience; omitted applies the default for its kind. */
    initialPermissionGrants?: ResourcePermissionGrant[];
    /** Runs in the insert's transaction, e.g. to write the row's labels. */
    onCreated?: (
      created: RuntimeCredentialDefinition,
      tx: Transaction,
    ) => Promise<void>;
  }): Promise<RuntimeCredentialDefinition> {
    // The access policy is written with the row it governs, so a failure
    // cannot leave a credential nobody can manage.
    return withDbTransaction(async (tx) => {
      const [created] = await tx
        .insert(schema.runtimeCredentialDefinitionsTable)
        .values(
          await CreatedByModel.forInsert({
            data: {
              ...params.definition,
              organizationId: params.organizationId,
              createdBy: params.createdBy,
            },
            userIdField: "createdBy",
            transaction: tx,
          }),
        )
        .returning();
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissionPolicyModel.createInitial({
        tx,
        organizationId: created.organizationId,
        resource: "credential",
        scope: created.id,
        grants:
          params.initialPermissionGrants ?? defaultCredentialGrants(created),
        authorId: CreatedByModel.id(created, created.createdBy) ?? null,
      });
      // SPDX-SnippetEnd
      await params.onCreated?.(created, tx);
      return created;
    });
  }

  static async list(
    organizationId: string,
    /** The Credentials page's `access`, `sharedWith`, and `owner` filters. */
    access?: ResourceAccessFilter,
  ): Promise<RuntimeCredentialDefinition[]> {
    return db
      .select()
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            organizationId,
          ),
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          access
            ? ResourcePermissionPolicyModel.accessRelationCondition({
                ...access,
                organizationId,
                resource: "credential",
                scopeColumn: schema.runtimeCredentialDefinitionsTable.id,
                ownerColumn: schema.runtimeCredentialDefinitionsTable.createdBy,
              })
            : undefined,
          // SPDX-SnippetEnd
        ),
      )
      .orderBy(asc(schema.runtimeCredentialDefinitionsTable.name));
  }

  /** Definitions for one resolution batch, including absent keys. */
  static async findByKeys(params: {
    organizationId: string;
    keys: string[];
  }): Promise<Map<string, RuntimeCredentialDefinition>> {
    if (params.keys.length === 0) return new Map();
    const rows = await db
      .select()
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            params.organizationId,
          ),
          inArray(schema.runtimeCredentialDefinitionsTable.key, [
            ...new Set(params.keys),
          ]),
        ),
      );
    return new Map(rows.map((row) => [row.key, row]));
  }

  static async find(params: {
    organizationId: string;
    key: string;
  }): Promise<RuntimeCredentialDefinition | null> {
    const [definition] = await db
      .select()
      .from(schema.runtimeCredentialDefinitionsTable)
      .where(
        and(
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            params.organizationId,
          ),
          eq(schema.runtimeCredentialDefinitionsTable.key, params.key),
        ),
      )
      .limit(1);
    return definition ?? null;
  }

  static async update(params: {
    organizationId: string;
    key: string;
    definition: UpdateRuntimeCredentialDefinition;
  }): Promise<RuntimeCredentialDefinition | null> {
    const [updated] = await db
      .update(schema.runtimeCredentialDefinitionsTable)
      .set({ ...params.definition, updatedAt: new Date() })
      .where(
        and(
          eq(
            schema.runtimeCredentialDefinitionsTable.organizationId,
            params.organizationId,
          ),
          eq(schema.runtimeCredentialDefinitionsTable.key, params.key),
        ),
      )
      .returning();
    return updated ?? null;
  }

  static async delete(params: {
    organizationId: string;
    key: string;
  }): Promise<RuntimeCredentialDefinition | null> {
    return withDbTransaction(async (tx) => {
      const [deleted] = await tx
        .delete(schema.runtimeCredentialDefinitionsTable)
        .where(
          and(
            eq(
              schema.runtimeCredentialDefinitionsTable.organizationId,
              params.organizationId,
            ),
            eq(schema.runtimeCredentialDefinitionsTable.key, params.key),
          ),
        )
        .returning();
      if (!deleted) return null;
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // The id is gone for good, so leaving its policy behind would hand the
      // grants to whatever row reused the id.
      await ResourcePermissionPolicyModel.deleteForTarget({
        tx,
        resources: ["credential"],
        scope: deleted.id,
      });
      // SPDX-SnippetEnd
      return deleted;
    });
  }

  static async listOtherUsage(params: { organizationId: string; key: string }) {
    const definition = await RuntimeCredentialDefinitionModel.find(params);
    if (!definition) return [];
    const [catalogs, skills, plugins, connectors] = await Promise.all([
      db
        .select({
          id: schema.internalMcpCatalogTable.id,
          name: schema.internalMcpCatalogTable.name,
        })
        .from(schema.internalMcpCatalogTable)
        .where(
          and(
            eq(
              schema.internalMcpCatalogTable.organizationId,
              params.organizationId,
            ),
            isNull(schema.internalMcpCatalogTable.deletedAt),
            sql`${schema.internalMcpCatalogTable.localConfig}->'environment' @> ${JSON.stringify([{ credentialId: params.key }])}::jsonb`,
          ),
        ),
      db
        .select({ id: schema.skillsTable.id, name: schema.skillsTable.name })
        .from(schema.skillsTable)
        .where(
          and(
            eq(schema.skillsTable.organizationId, params.organizationId),
            isNull(schema.skillsTable.deletedAt),
            or(
              eq(schema.skillsTable.githubPatId, definition.id),
              eq(schema.skillsTable.githubAppConfigId, definition.id),
            ),
          ),
        ),
      db
        .select({
          id: schema.pluginsTable.id,
          name: schema.pluginsTable.displayName,
        })
        .from(schema.pluginsTable)
        .where(
          and(
            eq(schema.pluginsTable.organizationId, params.organizationId),
            or(
              eq(schema.pluginsTable.githubPatId, definition.id),
              eq(schema.pluginsTable.githubAppConfigId, definition.id),
            ),
          ),
        ),
      db
        .select({
          id: schema.knowledgeBaseConnectorsTable.id,
          name: schema.knowledgeBaseConnectorsTable.name,
        })
        .from(schema.knowledgeBaseConnectorsTable)
        .where(
          and(
            eq(
              schema.knowledgeBaseConnectorsTable.organizationId,
              params.organizationId,
            ),
            isNull(schema.knowledgeBaseConnectorsTable.deletedAt),
            sql`((${schema.knowledgeBaseConnectorsTable.config}->>'authMethod' = 'github_app' AND ${schema.knowledgeBaseConnectorsTable.config}->>'githubAppConfigId' = ${definition.id}) OR ${schema.knowledgeBaseConnectorsTable.config}->>'credentialId' = ${params.key})`,
          ),
        ),
    ]);
    return [
      ...catalogs.map((row) => ({ ...row, kind: "mcp" as const })),
      ...skills.map((row) => ({ ...row, kind: "skill" as const })),
      ...plugins.map((row) => ({ ...row, kind: "plugin" as const })),
      ...connectors.map((row) => ({ ...row, kind: "knowledge" as const })),
    ];
  }

  static async isUsedByAgent(params: {
    organizationId: string;
    key: string;
  }): Promise<boolean> {
    const [row] = await db
      .select({ id: schema.agentsTable.id })
      .from(schema.agentsTable)
      .where(
        and(
          eq(schema.agentsTable.organizationId, params.organizationId),
          isNull(schema.agentsTable.deletedAt),
          sql`${schema.agentsTable.runtime}->'credentials' @> ${JSON.stringify([
            { credentialId: params.key },
          ])}::jsonb`,
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /**
   * The agents that ask each person for their own value of one of these
   * credentials: a `per_user` declaration naming it. Gateways are left out;
   * they have no runtime.
   */
  static async listAgentsAskingEachPerson(params: {
    organizationId: string;
    keys: string[];
  }): Promise<Array<{ agentId: string; key: string }>> {
    if (params.keys.length === 0) return [];
    const rows = await db
      .select({
        agentId: schema.agentsTable.id,
        credentials: sql<
          Array<{ credentialId?: string; scope?: string }>
        >`${schema.agentsTable.runtime}->'credentials'`,
      })
      .from(schema.agentsTable)
      .where(
        and(
          eq(schema.agentsTable.organizationId, params.organizationId),
          isNull(schema.agentsTable.deletedAt),
          ne(schema.agentsTable.agentType, "mcp_gateway"),
          or(
            ...params.keys.map(
              (key) =>
                sql`${schema.agentsTable.runtime}->'credentials' @> ${JSON.stringify(
                  [{ credentialId: key, scope: "per_user" }],
                )}::jsonb`,
            ),
          ),
        ),
      );
    const wanted = new Set(params.keys);
    return rows.flatMap((row) =>
      [
        ...new Set(
          (row.credentials ?? []).flatMap((declaration) =>
            declaration.scope === "per_user" &&
            declaration.credentialId &&
            wanted.has(declaration.credentialId)
              ? [declaration.credentialId]
              : [],
          ),
        ),
      ].map((key) => ({ agentId: row.agentId, key })),
    );
  }

  static async listAgentsUsing(params: {
    organizationId: string;
    key: string;
  }): Promise<Array<{ id: string; name: string }>> {
    return db
      .select({
        id: schema.agentsTable.id,
        name: schema.agentsTable.name,
      })
      .from(schema.agentsTable)
      .where(
        and(
          eq(schema.agentsTable.organizationId, params.organizationId),
          isNull(schema.agentsTable.deletedAt),
          sql`${schema.agentsTable.runtime}->'credentials' @> ${JSON.stringify([
            { credentialId: params.key },
          ])}::jsonb`,
        ),
      )
      .orderBy(asc(schema.agentsTable.name));
  }
}

// ===================== Internals =====================

function toAuditSnapshot(
  definition: RuntimeCredentialDefinition | null,
): Record<string, unknown> | null {
  if (!definition) return null;
  const { organizationId: _organizationId, ...snapshot } = definition;
  return snapshot;
}
