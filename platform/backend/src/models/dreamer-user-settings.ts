import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";

/** One person's own dreamer settings in an organization. */
class DreamerUserSettingsModel {
  static async find(params: { organizationId: string; userId: string }) {
    const table = schema.dreamerUserSettingsTable;
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.userId, params.userId),
        ),
      );
    return row ?? null;
  }

  static async put(params: {
    organizationId: string;
    userId: string;
    instructions: string | null;
  }) {
    const table = schema.dreamerUserSettingsTable;
    const [row] = await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: [table.organizationId, table.userId],
        set: { instructions: params.instructions, updatedAt: new Date() },
      })
      .returning();
    return row;
  }
}

export default DreamerUserSettingsModel;
