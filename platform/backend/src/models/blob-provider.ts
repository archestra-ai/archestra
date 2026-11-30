import { and, asc, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { BlobProviderConfig, BlobProviderRow } from "@/types";
import { assertNameUpdateMatched } from "@/utils/name-conflict";
import {
  keptNameCondition,
  type NameClaim,
  nameClaimForInsert,
  nameClaimForRename,
  withoutNameClaim,
} from "./_shared/name-claim";

class BlobProviderModel {
  static async findByOrganization(
    organizationId: string,
  ): Promise<BlobProviderRow[]> {
    return db
      .select()
      .from(schema.blobProvidersTable)
      .where(eq(schema.blobProvidersTable.organizationId, organizationId))
      .orderBy(asc(schema.blobProvidersTable.name));
  }

  static async findById(params: {
    id: string;
    organizationId: string;
  }): Promise<BlobProviderRow | null> {
    const [row] = await db
      .select()
      .from(schema.blobProvidersTable)
      .where(
        and(
          eq(schema.blobProvidersTable.id, params.id),
          eq(schema.blobProvidersTable.organizationId, params.organizationId),
        ),
      );
    return row ?? null;
  }

  static async create(data: {
    organizationId: string;
    name: string;
    config: BlobProviderConfig;
    secretId: string | null;
    /** From the name check; the provider then holds its name against a racing save. */
    nameClaim?: NameClaim;
  }): Promise<BlobProviderRow> {
    const { nameClaim, ...columns } = data;
    const [row] = await db
      .insert(schema.blobProvidersTable)
      .values({
        ...columns,
        type: data.config.type,
        ...nameClaimForInsert({ name: data.name, claim: nameClaim }),
      })
      .returning();
    return row;
  }

  static async update(
    params: { id: string; organizationId: string },
    data: {
      name?: string;
      config?: BlobProviderConfig;
      secretId?: string | null;
      /** From the name check, when `name` is set. */
      nameClaim?: NameClaim;
    },
  ): Promise<BlobProviderRow | null> {
    const { nameClaim, ...columns } = data;
    const [row] = await db
      .update(schema.blobProvidersTable)
      .set({
        ...columns,
        ...(columns.config ? { type: columns.config.type } : {}),
        ...(columns.name === undefined
          ? {}
          : nameClaimForRename({
              columns: schema.blobProvidersTable,
              name: columns.name,
              claim: nameClaim,
            })),
      })
      .where(
        and(
          keptNameCondition(schema.blobProvidersTable.name, nameClaim),
          eq(schema.blobProvidersTable.id, params.id),
          eq(schema.blobProvidersTable.organizationId, params.organizationId),
        ),
      )
      .returning();
    assertNameUpdateMatched(row, typeof nameClaim === "object");
    return row ?? null;
  }

  static async delete(params: {
    id: string;
    organizationId: string;
  }): Promise<boolean> {
    const rows = await db
      .delete(schema.blobProvidersTable)
      .where(
        and(
          eq(schema.blobProvidersTable.id, params.id),
          eq(schema.blobProvidersTable.organizationId, params.organizationId),
        ),
      )
      .returning({ id: schema.blobProvidersTable.id });
    return rows.length > 0;
  }

  /** Audit snapshot: the settings, never the secret reference. */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await BlobProviderModel.findById({ id, organizationId });
    if (!row) return null;
    const { secretId, ...snapshot } = withoutNameClaim(row);
    return { ...snapshot, hasCredentials: secretId !== null };
  }
}

export default BlobProviderModel;
