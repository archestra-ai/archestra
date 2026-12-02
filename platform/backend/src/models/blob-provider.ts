import { and, asc, eq } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";
import type { BlobProviderConfig, BlobProviderRow } from "@/types";
import { assertNameUpdateMatched } from "@/utils/name-conflict";
import {
  keptNameCondition,
  type NameClaim,
  releaseNameClaim,
  syncNameClaimOnInsert,
  syncNameClaimOnUpdate,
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
    return withDbTransaction(async (tx) => {
      const [row] = await tx
        .insert(schema.blobProvidersTable)
        .values({
          ...columns,
          type: data.config.type,
        })
        .returning();
      await syncNameClaimOnInsert(tx, {
        kind: "blobProvider",
        resourceId: row.id,
        organizationId: row.organizationId,
        name: row.name,
        claim: nameClaim,
      });
      return row;
    });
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
    return withDbTransaction(async (tx) => {
      const [row] = await tx
        .update(schema.blobProvidersTable)
        .set({
          ...columns,
          ...(columns.config ? { type: columns.config.type } : {}),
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
      if (row && columns.name !== undefined) {
        await syncNameClaimOnUpdate(tx, {
          kind: "blobProvider",
          resourceId: row.id,
          organizationId: row.organizationId,
          name: row.name,
          claim: nameClaim,
        });
      }
      return row ?? null;
    });
  }

  static async delete(params: {
    id: string;
    organizationId: string;
  }): Promise<boolean> {
    return withDbTransaction(async (tx) => {
      const rows = await tx
        .delete(schema.blobProvidersTable)
        .where(
          and(
            eq(schema.blobProvidersTable.id, params.id),
            eq(schema.blobProvidersTable.organizationId, params.organizationId),
          ),
        )
        .returning({ id: schema.blobProvidersTable.id });
      if (rows.length > 0) {
        await releaseNameClaim(tx, {
          kind: "blobProvider",
          resourceId: params.id,
        });
      }
      return rows.length > 0;
    });
  }

  /** Audit snapshot: the settings, never the secret reference. */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await BlobProviderModel.findById({ id, organizationId });
    if (!row) return null;
    const { secretId, ...snapshot } = row;
    return { ...snapshot, hasCredentials: secretId !== null };
  }
}

export default BlobProviderModel;
