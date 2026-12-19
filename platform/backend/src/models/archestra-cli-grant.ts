import { and, eq } from "drizzle-orm";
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

  /** Deletes the grant's row, and with it the grant's desktop device. */
  static async delete(grantId: string, tx?: Transaction): Promise<void> {
    await (tx ?? db)
      .delete(schema.archestraCliGrantsTable)
      .where(eq(schema.archestraCliGrantsTable.grantId, grantId));
  }
}

export default ArchestraCliGrantModel;
