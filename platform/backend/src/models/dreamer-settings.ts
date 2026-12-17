import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerThresholds } from "@/types/dreamer";

/**
 * The organization's settings of the dreamer: one row. Any member writes the
 * models and thresholds; only admins write the repository access, so the two
 * writes set disjoint columns.
 */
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
    grouperModelId: string | null;
    minerBatch: boolean;
    thresholds: DreamerThresholds;
    /** Left out: unchanged. */
    pullRequestCredentialId?: string | null;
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

  static async findRepoAccessForAudit(organizationId: string) {
    const row = await DreamerSettingsModel.find(organizationId);
    return {
      githubAppConfigId: row?.githubAppConfigId ?? null,
      repoAllowlist: row?.repoAllowlist ?? null,
    };
  }

  static async putRepoAccess(params: {
    organizationId: string;
    githubAppConfigId: string | null;
    repoAllowlist: string[] | null;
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
