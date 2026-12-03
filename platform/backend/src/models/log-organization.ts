import {
  and,
  eq,
  exists,
  isNotNull,
  isNull,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";

/**
 * Keep interaction reads inside the active organization. Interactions do not
 * duplicate an organization id, so their owning agent, knowledge connector,
 * or app is the tenant boundary. `owners` names those columns on another
 * source of interaction rows (the usage rollup); defaults to `interactions`.
 */
export function interactionBelongsToOrganization(
  organizationId: string,
  owners: {
    profileId: SQLWrapper;
    connectorId: SQLWrapper;
    appId: SQLWrapper;
  } = schema.interactionsTable,
): SQL {
  const t = owners;
  // Correlated EXISTS lets PostgreSQL pick per query between hashing the
  // organization's owners once (a wide log scan) and probing each row's owner
  // by primary key (one session's few rows); an uncorrelated set is always
  // hashed in full, which costs more than the rows it filters on a large
  // organization. Each owner table appears once, so it is read at most once.
  const owns = (
    ownerTable:
      | typeof schema.agentsTable
      | typeof schema.knowledgeBaseConnectorsTable
      | typeof schema.appsTable,
    ownerId: SQLWrapper,
  ) =>
    or(
      isNull(ownerId),
      exists(
        db
          .select({ value: sql`1` })
          .from(ownerTable)
          .where(
            and(
              eq(ownerTable.id, ownerId),
              eq(ownerTable.organizationId, organizationId),
            ),
          ),
      ),
    );

  // Every owner the row names belongs here, and it names at least one.
  return and(
    or(isNotNull(t.profileId), isNotNull(t.connectorId), isNotNull(t.appId)),
    owns(schema.agentsTable, t.profileId),
    owns(schema.knowledgeBaseConnectorsTable, t.connectorId),
    owns(schema.appsTable, t.appId),
  ) as SQL;
}

/**
 * Keep MCP tool-call reads inside the active organization. Tool calls belong
 * to either an agent or an app, and intentionally outlive soft deletion.
 * `calls`: the owner columns to test, by default `mcp_tool_calls`' own (the
 * hourly tool-call rollup carries the same ones).
 */
export function mcpToolCallBelongsToOrganization(
  organizationId: string,
  calls: {
    ownerType: SQLWrapper;
    agentId: SQLWrapper;
    appId: SQLWrapper;
  } = schema.mcpToolCallsTable,
): SQL {
  const agentBelongsToOrganization = exists(
    db
      .select({ value: sql`1` })
      .from(schema.agentsTable)
      .where(
        and(
          eq(schema.agentsTable.id, calls.agentId),
          eq(schema.agentsTable.organizationId, organizationId),
        ),
      ),
  );
  const appBelongsToOrganization = exists(
    db
      .select({ value: sql`1` })
      .from(schema.appsTable)
      .where(
        and(
          eq(schema.appsTable.id, calls.appId),
          eq(schema.appsTable.organizationId, organizationId),
        ),
      ),
  );

  return or(
    and(eq(calls.ownerType, "agent"), agentBelongsToOrganization),
    and(eq(calls.ownerType, "app"), appBelongsToOrganization),
  ) as SQL;
}
