import type {
  NocturneAdminSettings,
  NocturneThresholds,
} from "@archestra/shared/nocturne";
import { and, eq, isNotNull } from "drizzle-orm";
import db, { schema } from "@/database";

/**
 * The organization's settings of the nocturne: one row. Any member writes the
 * models and thresholds; only admins write the repository access, and the
 * steering and decision key, so the writes set disjoint columns.
 */
class NocturneSettingsModel {
  static async find(organizationId: string) {
    const table = schema.nocturneSettingsTable;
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
    grouperLlmApiKeyId: string | null;
    grouperModelId: string | null;
    minerBatch: boolean;
    thresholds: NocturneThresholds;
  }) {
    return upsert(params);
  }

  static async findRepoAccessForAudit(organizationId: string) {
    const row = await NocturneSettingsModel.find(organizationId);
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
    return upsert(params);
  }

  static async findAdminSettingsForAudit(
    organizationId: string,
  ): Promise<NocturneAdminSettings> {
    return adminSettingsOf(await NocturneSettingsModel.find(organizationId));
  }

  static async putAdminSettings(params: {
    organizationId: string;
    instructions: string | null;
    decisionLlmApiKeyId: string | null;
    decisionModelId: string | null;
  }) {
    return upsert(params);
  }

  /**
   * The steering a run reads at its start: the organization's, and each
   * person's own (only those who wrote some), by user id.
   */
  static async effectiveInstructions(
    organizationId: string,
  ): Promise<NocturneEffectiveInstructions> {
    const users = schema.nocturneUserSettingsTable;
    const [row, personal] = await Promise.all([
      NocturneSettingsModel.find(organizationId),
      db
        .select({ userId: users.userId, instructions: users.instructions })
        .from(users)
        .where(
          and(
            eq(users.organizationId, organizationId),
            isNotNull(users.instructions),
          ),
        ),
    ]);
    return {
      organization: row?.instructions ?? null,
      personal: new Map(
        personal.flatMap(({ userId, instructions }) =>
          instructions === null ? [] : [[userId, instructions] as const],
        ),
      ),
    };
  }
}

export default NocturneSettingsModel;

export interface NocturneEffectiveInstructions {
  organization: string | null;
  /** User id to that person's own steering. */
  personal: ReadonlyMap<string, string>;
}

/** A model id outlives its key's `set null`: no key, no model. */
export function adminSettingsOf(
  row: typeof schema.nocturneSettingsTable.$inferSelect | null,
): NocturneAdminSettings {
  return {
    instructions: row?.instructions ?? null,
    decision: row?.decisionLlmApiKeyId
      ? {
          llmApiKeyId: row.decisionLlmApiKeyId,
          modelId: row.decisionModelId,
        }
      : null,
  };
}

// === internal ===

/** Insert the row, or set only the given columns of the existing one. */
async function upsert(
  params: typeof schema.nocturneSettingsTable.$inferInsert,
) {
  const table = schema.nocturneSettingsTable;
  const { organizationId: _, ...fields } = params;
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
