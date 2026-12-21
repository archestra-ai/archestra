import { and, asc, eq, notInArray } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type {
  AgentSetupItemInput,
  PutAgentSetupItemBody,
} from "@/types/session-upload";

/** The rule files and skills that people's `archestra` programs uploaded. */
class AgentSetupItemModel {
  /** The path and hash of each of the person's files. */
  static async findHashes(
    owner: Owner,
  ): Promise<Array<{ path: string; sha256: string }>> {
    const items = schema.agentSetupItemsTable;
    return db
      .select({ path: items.path, sha256: items.sha256 })
      .from(items)
      .where(ownedBy(owner))
      .orderBy(asc(items.path));
  }

  /** Every file of the person, with its text. */
  static async findForUser(owner: Owner) {
    const items = schema.agentSetupItemsTable;
    return db
      .select({
        kind: items.kind,
        path: items.path,
        label: items.label,
        name: items.name,
        scope: items.scope,
        description: items.description,
        text: items.text,
        deviceMtime: items.deviceMtime,
      })
      .from(items)
      .where(ownedBy(owner))
      .orderBy(asc(items.path));
  }

  /**
   * Replaces the person's set. An item with no text keeps the text the
   * deployment has; the caller checked that it has it at that hash. Each
   * item's device time is the one its upload carries, or none: it is only
   * ever the time of the text it was read with.
   */
  static async replace(params: {
    owner: Owner;
    items: AgentSetupItemInput[];
  }): Promise<void> {
    const items = schema.agentSetupItemsTable;
    await db.transaction(async (tx) => {
      const paths = params.items.map(({ path }) => path);
      await tx
        .delete(items)
        .where(
          paths.length > 0
            ? and(ownedBy(params.owner), notInArray(items.path, paths))
            : ownedBy(params.owner),
        );
      for (const item of params.items) await storeItem(tx, params.owner, item);
    });
  }

  static async changePersonalItem(
    owner: Owner,
    body: PutAgentSetupItemBody,
  ): Promise<void> {
    const items = schema.agentSetupItemsTable;
    if ("remove" in body) {
      await db
        .delete(items)
        .where(
          and(
            ownedBy(owner),
            eq(items.path, body.remove),
            eq(items.scope, "personal"),
          ),
        );
      return;
    }
    await storeItem(db, owner, body.item, "personal");
  }
}

export default AgentSetupItemModel;

// === internal ===

type Owner = { organizationId: string; userId: string };

function ownedBy(owner: Owner) {
  const items = schema.agentSetupItemsTable;
  return and(
    eq(items.organizationId, owner.organizationId),
    eq(items.userId, owner.userId),
  );
}

async function storeItem(
  tx: Transaction | typeof db,
  owner: Owner,
  item: AgentSetupItemInput,
  onlyScope?: "personal",
) {
  const items = schema.agentSetupItemsTable;

  const fields = {
    kind: item.kind,
    label: item.label,
    name: item.name,
    scope: item.scope,
    description: item.description,
    deviceMtime: item.mtime ?? null,
  };
  if (item.text === undefined) {
    await tx
      .update(items)
      .set(fields)
      .where(and(ownedBy(owner), eq(items.path, item.path)));
    return;
  }
  const withText = { ...fields, sha256: item.sha256, text: item.text };
  await tx
    .insert(items)
    .values({ ...owner, path: item.path, ...withText })
    .onConflictDoUpdate({
      target: [items.organizationId, items.userId, items.path],
      set: { ...withText, updatedAt: new Date() },
      setWhere: onlyScope ? eq(items.scope, onlyScope) : undefined,
    });
}
