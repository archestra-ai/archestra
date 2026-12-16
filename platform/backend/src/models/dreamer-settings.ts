import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerThresholds } from "@/types/dreamer";

/** The organization's settings of the dreamer: one row, written by any member. */
class DreamerSettingsModel {
  static async find(organizationId: string) {
    const table = schema.dreamerSettingsTable;
    const [row] = await db
      .select()
      .from(table)
      .where(eq(table.organizationId, organizationId));
    return row ?? null;
  }

  static async put(params: {
    organizationId: string;
    minerLlmApiKeyId: string | null;
    minerModelId: string | null;
    runLlmApiKeyId: string | null;
    runModelId: string | null;
    thresholds: DreamerThresholds;
  }) {
    const table = schema.dreamerSettingsTable;
    const { organizationId, ...fields } = params;
    const [row] = await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: table.organizationId,
        set: { ...fields, updatedAt: new Date() },
      })
      .returning();
    return row;
  }
}

export default DreamerSettingsModel;
