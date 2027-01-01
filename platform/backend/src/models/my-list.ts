import type { MyListResource, PermissionSubject } from "@archestra/shared";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import db, { schema, type Transaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type { MyListItem } from "@/types/my-list";
import ResourcePermissionPolicyModel from "./resource-permission-policy";

type MyListKey = {
  userId: string;
  organizationId: string;
  resource: MyListResource;
  resourceId: string;
};

/**
 * A person's own list of the agents, skills and MCP servers other
 * people share: what they added or installed, what is required for them, and
 * what is suggested and waits for an answer. The lists themselves filter by the same
 * rules in SQL (`accessRelationCondition`'s `list`).
 */
class MyListModel {
  /** Everything in the caller's list that isn't theirs, and what is new. */
  static async findItems(params: {
    userId: string;
    organizationId: string;
    subjects: PermissionSubject[];
  }): Promise<MyListItem[]> {
    const table = schema.myListItemsTable;
    const [chosen, promotions, installed] = await Promise.all([
      db
        .select({
          resource: table.resource,
          id: table.resourceId,
          state: table.state,
        })
        .from(table)
        .where(
          and(
            eq(table.userId, params.userId),
            eq(table.organizationId, params.organizationId),
          ),
        ),
      ResourcePermissionPolicyModel.findPromotions(params),
      ResourcePermissionPolicyModel.findInstalledCatalogIds(params.userId),
    ]);
    const choices = new Map(chosen.map((row) => [itemKey(row), row.state]));
    const items: MyListItem[] = chosen
      .filter((row) => row.state === "added")
      .map(({ resource, id }) => ({ resource, id, state: "added" }));
    // An MCP server is uninstalled, not dismissed.
    for (const row of chosen) {
      if (row.resource === "mcpRegistry" && row.state === "dismissed")
        choices.delete(itemKey(row));
    }
    for (const id of installed) {
      const key = { resource: "mcpRegistry" as const, id };
      if (choices.has(itemKey(key))) continue;
      choices.set(itemKey(key), "added");
      items.push({ ...key, state: "added" });
    }
    for (const { resource, id, promotion } of promotions) {
      if (promotion === "required") {
        const added = items.find(
          (item) => item.resource === resource && item.id === id,
        );
        if (added) added.state = "required";
        else items.push({ resource, id, state: "required" });
      } else if (!choices.has(itemKey({ resource, id }))) {
        items.push({ resource, id, state: "new" });
      }
    }
    return MyListModel.keepListed({ ...params, items });
  }

  static async setState(
    params: MyListKey & { state: "added" | "dismissed" },
  ): Promise<void> {
    const table = schema.myListItemsTable;
    await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: [
          table.userId,
          table.organizationId,
          table.resource,
          table.resourceId,
        ],
        set: { state: params.state, updatedAt: new Date() },
      });
  }

  /**
   * Installing an MCP server puts it in the person's list, where it stays
   * when the install is lost some other way than by their uninstalling it.
   */
  static async addInstalledCatalog(params: {
    userId: string;
    catalogId: string;
    tx?: Transaction;
  }): Promise<void> {
    const client = params.tx ?? db;
    const entry = await listedEntryOf(client, params.catalogId);
    // A built-in server belongs to no organization, and an app is no registry entry.
    if (!entry?.organizationId || entry.serverType === "app") return;
    const table = schema.myListItemsTable;
    await client
      .insert(table)
      .values({
        userId: params.userId,
        organizationId: entry.organizationId,
        resource: "mcpRegistry",
        resourceId: entry.id,
        state: "added",
      })
      .onConflictDoUpdate({
        target: [
          table.userId,
          table.organizationId,
          table.resource,
          table.resourceId,
        ],
        set: { state: "added", updatedAt: new Date() },
      });
  }

  /** The person uninstalled their own copy, so it leaves their list. */
  static async removeUninstalledCatalog(params: {
    userId: string;
    catalogId: string;
  }): Promise<void> {
    const entry = await listedEntryOf(db, params.catalogId);
    if (!entry) return;
    const table = schema.myListItemsTable;
    await db
      .delete(table)
      .where(
        and(
          eq(table.userId, params.userId),
          eq(table.resource, "mcpRegistry"),
          eq(table.resourceId, entry.id),
        ),
      );
  }

  /** Drops items that are the caller's own, or that they can't read any more. */
  private static async keepListed(params: {
    userId: string;
    organizationId: string;
    subjects: PermissionSubject[];
    items: MyListItem[];
  }): Promise<MyListItem[]> {
    const idsOf = (resource: MyListResource) =>
      params.items
        .filter((item) => item.resource === resource)
        .map((item) => item.id);
    const {
      agentsTable: agent,
      skillsTable: skill,
      internalMcpCatalogTable: catalog,
      a2aRemoteAgentsTable: external,
    } = schema;
    const notMine = (author: AnyPgColumn) =>
      or(isNull(author), ne(author, params.userId));
    const { organizationId, subjects } = params;
    const readable = (resource: MyListResource, scopeColumn: AnyPgColumn) =>
      ResourcePermissionPolicyModel.grantCondition({
        organizationId,
        subjects,
        resource,
        scopeColumn,
        action: "read",
      });
    const listed = await Promise.all([
      liveIds("agent", idsOf("agent"), (ids) =>
        db
          .select({ id: agent.id })
          .from(agent)
          .where(
            and(
              inArray(agent.id, ids),
              eq(agent.organizationId, organizationId),
              eq(agent.agentType, "agent"),
              notDeleted(agent),
              notMine(agent.authorId),
              readable("agent", agent.id),
            ),
          ),
      ),
      liveIds("skill", idsOf("skill"), (ids) =>
        db
          .select({ id: skill.id })
          .from(skill)
          .where(
            and(
              inArray(skill.id, ids),
              eq(skill.organizationId, organizationId),
              notDeleted(skill),
              notMine(skill.authorId),
              readable("skill", skill.id),
            ),
          ),
      ),
      liveIds("mcpRegistry", idsOf("mcpRegistry"), (ids) =>
        db
          .select({ id: catalog.id })
          .from(catalog)
          .where(
            and(
              inArray(catalog.id, ids),
              // Built-in servers are readable without a grant of their own.
              or(
                isNull(catalog.organizationId),
                and(
                  eq(catalog.organizationId, organizationId),
                  readable("mcpRegistry", catalog.id),
                ),
              ),
              isNull(catalog.parentCatalogItemId),
              notDeleted(catalog),
              notMine(catalog.authorId),
            ),
          ),
      ),
      liveIds("externalAgent", idsOf("externalAgent"), (ids) =>
        db
          .select({ id: external.id })
          .from(external)
          .where(
            and(
              inArray(external.id, ids),
              eq(external.organizationId, organizationId),
              notMine(external.authorId),
              readable("externalAgent", external.id),
            ),
          ),
      ),
    ]);
    const keys = new Set(listed.flat());
    return params.items.filter((item) => keys.has(itemKey(item)));
  }
}

export default MyListModel;

// ===

/** The registry entry a server's catalog item is listed as: its parent's, for a variant. */
async function listedEntryOf(client: Transaction | typeof db, id: string) {
  const catalog = schema.internalMcpCatalogTable;
  const [entry] = await client
    .select({
      id: sql<string>`coalesce(${catalog.parentCatalogItemId}, ${catalog.id})::text`,
      organizationId: catalog.organizationId,
      serverType: catalog.serverType,
    })
    .from(catalog)
    .where(eq(catalog.id, id));
  return entry;
}

function itemKey(item: { resource: MyListResource; id: string }): string {
  return `${item.resource}:${item.id}`;
}

async function liveIds(
  resource: MyListResource,
  ids: string[],
  query: (ids: string[]) => PromiseLike<{ id: string }[]>,
): Promise<string[]> {
  if (ids.length === 0) return [];
  return (await query(ids)).map(({ id }) => itemKey({ resource, id }));
}
