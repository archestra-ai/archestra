import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type { ConnectionSetupPlatform } from "@/types/connection-setup";

/**
 * The sign-in of the `archestra` program on one computer (a CLI grant): who
 * it is for, in which organization, and on which computer. See the table's
 * comment in `database/schemas/archestra-cli-grant.ts`.
 */
class ArchestraCliGrantModel {
  static async create(params: {
    grantId: string;
    userId: string;
    organizationId: string;
    deviceName: string | null;
    platform: ConnectionSetupPlatform | null;
    tx?: Transaction;
  }): Promise<void> {
    const { tx, ...values } = params;
    await (tx ?? db).insert(schema.archestraCliGrantsTable).values(values);
  }

  static async findByGrantId(grantId: string, tx?: Transaction) {
    const [grant] = await (tx ?? db)
      .select()
      .from(schema.archestraCliGrantsTable)
      .where(eq(schema.archestraCliGrantsTable.grantId, grantId))
      .limit(1);
    return grant ?? null;
  }

  /**
   * The grant's row, restored from its setups when it has none: a grant that
   * a backend copy from before the table issued during a rolling deploy, or
   * one the migration's backfill did not see. Its first setup names its
   * person, organization and computer, as the backfill takes them. Null for
   * a grant with no row and no setup.
   */
  static async findOrRestore(grantId: string) {
    return (
      (await ArchestraCliGrantModel.findByGrantId(grantId)) ??
      (await ArchestraCliGrantModel.restore([grantId]))[0] ??
      null
    );
  }

  /**
   * Writes the rows of `grantIds` that have none, from their first setups;
   * the rows of those grants afterwards. A grant with no setup stays
   * without a row.
   */
  static async restore(grantIds: string[]) {
    if (grantIds.length === 0) return [];
    const setups = schema.connectionSetupsTable;
    const first = await db
      .selectDistinctOn([setups.oauthGrantId], {
        grantId: setups.oauthGrantId,
        userId: setups.userId,
        organizationId: setups.organizationId,
        deviceName: setups.deviceName,
        platform: setups.platform,
        createdAt: setups.createdAt,
      })
      .from(setups)
      .where(
        and(
          isNotNull(setups.oauthGrantId),
          inArray(setups.oauthGrantId, grantIds),
        ),
      )
      .orderBy(setups.oauthGrantId, asc(setups.createdAt));
    const rows = first.flatMap((setup) =>
      setup.grantId ? [{ ...setup, grantId: setup.grantId }] : [],
    );
    if (rows.length === 0) return [];
    await db
      .insert(schema.archestraCliGrantsTable)
      .values(rows)
      .onConflictDoNothing();
    return db
      .select()
      .from(schema.archestraCliGrantsTable)
      .where(
        inArray(
          schema.archestraCliGrantsTable.grantId,
          rows.map((row) => row.grantId),
        ),
      );
  }

  /** The grants of a person in one organization, live or not. */
  static async listForUser(params: { userId: string; organizationId: string }) {
    return db
      .select()
      .from(schema.archestraCliGrantsTable)
      .where(
        and(
          eq(schema.archestraCliGrantsTable.userId, params.userId),
          eq(
            schema.archestraCliGrantsTable.organizationId,
            params.organizationId,
          ),
        ),
      );
  }

  /** Deletes the grant's row. */
  static async delete(grantId: string, tx?: Transaction): Promise<void> {
    await (tx ?? db)
      .delete(schema.archestraCliGrantsTable)
      .where(eq(schema.archestraCliGrantsTable.grantId, grantId));
  }
}

export default ArchestraCliGrantModel;
