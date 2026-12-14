import { and, asc, eq, inArray } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerAgentSetup } from "@/types/dreamer";

/** Each person's agent setup: only they write it, only the job reads it. */
class DreamerSetupModel {
  /** Replace the person's setup with this one. */
  static async replace(params: {
    organizationId: string;
    userId: string;
    setup: DreamerAgentSetup;
  }): Promise<{ updatedAt: Date }> {
    const table = schema.dreamerSetupsTable;
    const [row] = await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: [table.organizationId, table.userId],
        set: { setup: params.setup, updatedAt: new Date() },
      })
      .returning({ updatedAt: table.updatedAt });
    return row;
  }

  /** The setups of these people, in the order of `userIds`. */
  static async findForUsers(params: {
    organizationId: string;
    userIds: string[];
  }): Promise<Array<{ userId: string; setup: DreamerAgentSetup }>> {
    if (params.userIds.length === 0) return [];
    const table = schema.dreamerSetupsTable;
    const rows = await db
      .select({ userId: table.userId, setup: table.setup })
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          inArray(table.userId, params.userIds),
        ),
      )
      .orderBy(asc(table.userId));
    return params.userIds.flatMap(
      (userId) => rows.find((row) => row.userId === userId) ?? [],
    );
  }
}

export default DreamerSetupModel;
