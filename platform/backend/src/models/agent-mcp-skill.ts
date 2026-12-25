import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
} from "drizzle-orm";
import type { PgSelect } from "drizzle-orm/pg-core";
import db, { schema, type Transaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { catalogInEnvironmentPredicate } from "@/services/environments/environment-isolation";
import type { McpSkillResource, ResourceVisibilityScope } from "@/types";

/** One upstream skill a gateway republishes, as the gates let it through. */
export interface PublishedMcpSkillRow {
  /** The `agent_mcp_skills` row; the id the skill's gateway URI carries. */
  publicationId: string;
  mcpServerId: string;
  /** The upstream server's URI of the skill's `SKILL.md`. */
  uri: string;
  name: string;
  description: string;
  frontmatter: Record<string, unknown>;
  resources: McpSkillResource[] | null;
}

/**
 * An upstream skill that may be selected on a gateway: the installation's
 * facts the publish permission reads, plus the skill as the synced listing
 * describes it.
 */
export interface PublishableMcpSkillCandidate {
  server: {
    id: string;
    scope: ResourceVisibilityScope;
    ownerId: string | null;
    teamId: string | null;
  };
  skill: Omit<PublishedMcpSkillRow, "publicationId" | "mcpServerId">;
}

/** One stored selection, joined to whatever still describes it. */
export interface McpSkillAssignmentRow {
  publicationId: string;
  mcpServerId: string;
  uri: string;
  /** Null once the installation is gone (soft-deleted). */
  server: {
    name: string;
    scope: ResourceVisibilityScope;
    catalogId: string | null;
  } | null;
  /** Null while the upstream's synced listing does not carry the skill. */
  skill: { name: string; description: string } | null;
}

/**
 * Data access for the upstream MCP skills a gateway republishes
 * (`agent_mcp_skills`). Exposure rules live in
 * services/gateway-mcp-skill-publication.ts; this module only encodes the
 * row-level gates every read must apply, so no read can return a row they
 * reject.
 */
class AgentMcpSkillModel {
  /**
   * One keyset page of the agent's published upstream skills, in publication
   * id order, with every row-level gate applied in SQL.
   */
  static async findPublishedPage(params: {
    agentId: string;
    organizationId: string;
    environmentId: string | null;
    afterId?: string;
    limit: number;
  }): Promise<PublishedMcpSkillRow[]> {
    return await publishedQuery(params)
      .where(
        and(
          publishedPredicate(params),
          params.afterId
            ? gt(schema.agentMcpSkillsTable.id, params.afterId)
            : undefined,
        ),
      )
      .orderBy(asc(schema.agentMcpSkillsTable.id))
      .limit(params.limit);
  }

  /** The one published upstream skill a gateway URI names, or null. */
  static async findPublishedById(params: {
    agentId: string;
    organizationId: string;
    environmentId: string | null;
    publicationId: string;
  }): Promise<PublishedMcpSkillRow | null> {
    const [row] = await publishedQuery(params)
      .where(
        and(
          publishedPredicate(params),
          eq(schema.agentMcpSkillsTable.id, params.publicationId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Of `selections`, the ones a gateway in this organization and environment
   * could publish — the installation gates of {@link findPublishedPage},
   * checked before a selection exists — keyed by
   * {@link mcpSkillSelectionKey}. One query for the whole set.
   */
  static async findCandidates(params: {
    organizationId: string;
    environmentId: string | null;
    selections: Array<{ mcpServerId: string; uri: string }>;
  }): Promise<Map<string, PublishableMcpSkillCandidate>> {
    if (params.selections.length === 0) return new Map();
    const rows = await installationQuery(
      db
        .select({
          serverId: schema.mcpServersTable.id,
          scope: schema.mcpServersTable.scope,
          ownerId: schema.mcpServersTable.ownerId,
          teamId: schema.mcpServersTable.teamId,
          ...skillColumns,
        })
        .from(schema.mcpServersTable)
        .$dynamic(),
      params,
    ).where(
      and(
        installationPredicate(params),
        inArray(schema.mcpServersTable.id, [
          ...new Set(params.selections.map((s) => s.mcpServerId)),
        ]),
        inArray(schema.mcpCatalogSkillsTable.uri, [
          ...new Set(params.selections.map((s) => s.uri)),
        ]),
      ),
    );

    // The two IN lists select a cross product; keep only the pairs asked for.
    const wanted = new Set(params.selections.map(mcpSkillSelectionKey));
    const candidates = new Map<string, PublishableMcpSkillCandidate>();
    for (const { serverId, scope, ownerId, teamId, ...skill } of rows) {
      const key = mcpSkillSelectionKey({
        mcpServerId: serverId,
        uri: skill.uri,
      });
      if (!wanted.has(key)) continue;
      candidates.set(key, {
        server: { id: serverId, scope, ownerId, teamId },
        skill,
      });
    }
    return candidates;
  }

  /**
   * Every stored selection of the agent, gated or not, for the assignment
   * endpoint: a selection the gateway cannot serve right now must still be
   * shown so it can be seen and removed.
   */
  static async findAssignmentsByAgent(
    agentId: string,
    tx?: Transaction,
  ): Promise<McpSkillAssignmentRow[]> {
    const rows = await (tx ?? db)
      .select({
        publicationId: schema.agentMcpSkillsTable.id,
        mcpServerId: schema.agentMcpSkillsTable.mcpServerId,
        uri: schema.agentMcpSkillsTable.uri,
        serverName: schema.mcpServersTable.name,
        serverScope: schema.mcpServersTable.scope,
        serverCatalogId: schema.mcpServersTable.catalogId,
        serverDeletedAt: schema.mcpServersTable.deletedAt,
        skillName: schema.mcpCatalogSkillsTable.name,
        skillDescription: schema.mcpCatalogSkillsTable.description,
      })
      .from(schema.agentMcpSkillsTable)
      .innerJoin(
        schema.mcpServersTable,
        eq(schema.agentMcpSkillsTable.mcpServerId, schema.mcpServersTable.id),
      )
      .leftJoin(
        schema.mcpCatalogSkillsTable,
        and(
          eq(
            schema.mcpCatalogSkillsTable.catalogId,
            schema.mcpServersTable.catalogId,
          ),
          eq(schema.mcpCatalogSkillsTable.uri, schema.agentMcpSkillsTable.uri),
        ),
      )
      .where(eq(schema.agentMcpSkillsTable.agentId, agentId))
      .orderBy(asc(schema.agentMcpSkillsTable.id));

    return rows.map((row) => ({
      publicationId: row.publicationId,
      mcpServerId: row.mcpServerId,
      uri: row.uri,
      server:
        row.serverDeletedAt === null
          ? {
              name: row.serverName,
              scope: row.serverScope,
              catalogId: row.serverCatalogId,
            }
          : null,
      skill:
        row.skillName === null || row.skillDescription === null
          ? null
          : { name: row.skillName, description: row.skillDescription },
    }));
  }

  /**
   * Replace the agent's selection with `skills`, keeping the rows that stay.
   *
   * A diff rather than delete-and-reinsert because a row's id is the
   * publication id inside the skill's gateway URI: rewriting every row on
   * each save would change the address of every skill the gateway already
   * published, under clients that cached it.
   *
   * Callers that need the replace serialized against concurrent ones take
   * `AgentModel.lockRowForUpdate` first, in the same transaction.
   */
  static async replace(
    params: {
      agentId: string;
      skills: Array<{ mcpServerId: string; uri: string }>;
    },
    tx?: Transaction,
  ): Promise<void> {
    const run = async (tx: Transaction) => {
      const existing = await tx
        .select({
          id: schema.agentMcpSkillsTable.id,
          mcpServerId: schema.agentMcpSkillsTable.mcpServerId,
          uri: schema.agentMcpSkillsTable.uri,
        })
        .from(schema.agentMcpSkillsTable)
        .where(eq(schema.agentMcpSkillsTable.agentId, params.agentId));

      const wanted = new Map(
        params.skills.map((skill) => [mcpSkillSelectionKey(skill), skill]),
      );
      const removed = existing
        .filter((row) => !wanted.has(mcpSkillSelectionKey(row)))
        .map((row) => row.id);
      const kept = new Set(existing.map(mcpSkillSelectionKey));
      const added = [...wanted.values()].filter(
        (skill) => !kept.has(mcpSkillSelectionKey(skill)),
      );

      if (removed.length > 0) {
        await tx
          .delete(schema.agentMcpSkillsTable)
          .where(inArray(schema.agentMcpSkillsTable.id, removed));
      }
      if (added.length > 0) {
        await tx
          .insert(schema.agentMcpSkillsTable)
          .values(added.map((skill) => ({ agentId: params.agentId, ...skill })))
          // A row a concurrent replace already inserted is the same row this
          // one wants; the unique index must not turn that race into a 500.
          .onConflictDoNothing();
      }
    };

    if (tx) return await run(tx);
    await db.transaction(run);
  }
}

export default AgentMcpSkillModel;

/** One string per (installation, upstream URI) selection, for set lookups. */
export function mcpSkillSelectionKey(skill: {
  mcpServerId: string;
  uri: string;
}): string {
  return `${skill.mcpServerId}\u0000${skill.uri}`;
}

// ===== Internal =====

const skillColumns = {
  uri: schema.mcpCatalogSkillsTable.uri,
  name: schema.mcpCatalogSkillsTable.name,
  description: schema.mcpCatalogSkillsTable.description,
  frontmatter: schema.mcpCatalogSkillsTable.frontmatter,
  resources: schema.mcpCatalogSkillsTable.resources,
};

function publishedQuery(params: { organizationId: string }) {
  return installationQuery(
    db
      .select({
        publicationId: schema.agentMcpSkillsTable.id,
        mcpServerId: schema.agentMcpSkillsTable.mcpServerId,
        ...skillColumns,
      })
      .from(schema.agentMcpSkillsTable)
      .innerJoin(
        schema.mcpServersTable,
        eq(schema.agentMcpSkillsTable.mcpServerId, schema.mcpServersTable.id),
      )
      .$dynamic(),
    params,
    eq(schema.mcpCatalogSkillsTable.uri, schema.agentMcpSkillsTable.uri),
  );
}

/**
 * Join what {@link installationPredicate} reads onto a query that already
 * has `mcp_server`: its catalog row, the catalog's synced skill listing, and
 * the team and owner membership that place the installation in an
 * organization. `skillMatch` narrows the listing join to one skill.
 */
function installationQuery<T extends PgSelect>(
  query: T,
  params: { organizationId: string },
  skillMatch?: SQL,
) {
  return query
    .innerJoin(
      schema.internalMcpCatalogTable,
      eq(schema.mcpServersTable.catalogId, schema.internalMcpCatalogTable.id),
    )
    .innerJoin(
      schema.mcpCatalogSkillsTable,
      and(
        eq(
          schema.mcpCatalogSkillsTable.catalogId,
          schema.mcpServersTable.catalogId,
        ),
        skillMatch,
      ),
    )
    .leftJoin(
      schema.teamsTable,
      eq(schema.mcpServersTable.teamId, schema.teamsTable.id),
    )
    .leftJoin(
      schema.membersTable,
      and(
        eq(schema.membersTable.userId, schema.mcpServersTable.ownerId),
        eq(schema.membersTable.organizationId, params.organizationId),
      ),
    );
}

/** The gates of a published upstream skill: {@link installationPredicate}, on this agent. */
function publishedPredicate(params: {
  agentId: string;
  organizationId: string;
  environmentId: string | null;
}) {
  return and(
    eq(schema.agentMcpSkillsTable.agentId, params.agentId),
    installationPredicate(params),
  );
}

/**
 * The installation gates of a publishable upstream skill: a live local or
 * remote installation of this organization whose catalog the environment can
 * see, and whose catalog's synced listing carries the skill (the inner join).
 *
 * An installation has no organization column, so membership is proved by
 * evidence that names this organization alone: a catalog row it owns, or a
 * team in it. The one exception is a personal installation, which belongs to
 * its owner wherever the owner is a member — it is published with the owner's
 * own credential, and only the owner may select it. An owner's membership
 * proves nothing for a shared installation: a user in two organizations
 * would otherwise carry one organization's connection, and its credential,
 * into the other's gateways. Global catalog rows likewise prove nothing,
 * being shared by every organization.
 */
function installationPredicate(params: {
  organizationId: string;
  environmentId: string | null;
}) {
  return and(
    notDeleted(schema.mcpServersTable),
    inArray(schema.mcpServersTable.serverType, ["local", "remote"]),
    catalogInEnvironmentPredicate(params.environmentId),
    or(
      isNull(schema.internalMcpCatalogTable.organizationId),
      eq(schema.internalMcpCatalogTable.organizationId, params.organizationId),
    ),
    or(
      eq(schema.internalMcpCatalogTable.organizationId, params.organizationId),
      eq(schema.teamsTable.organizationId, params.organizationId),
      and(
        eq(schema.mcpServersTable.scope, "personal"),
        isNotNull(schema.membersTable.id),
      ),
    ),
  );
}
