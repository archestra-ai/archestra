import { and, asc, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import type { EnvironmentCredentialBinding } from "@/types/openappa-batteries";

const table = schema.openappaEnvironmentCredentialBindingsTable;

/**
 * The credential keys a named environment's own battery connections read.
 * The built-in environment's are the organization's
 * (`OpenAppaCredentialBindingModel`).
 */
class OpenAppaEnvironmentCredentialBindingModel {
  /** Every named environment's bindings, by environment and variable. */
  static async list(
    organizationId: string,
  ): Promise<EnvironmentCredentialBinding[]> {
    return db
      .select()
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.environmentRef), asc(table.variable));
  }

  static async listForEnvironment(params: {
    organizationId: string;
    environmentRef: string;
  }): Promise<EnvironmentCredentialBinding[]> {
    return db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
        ),
      )
      .orderBy(asc(table.variable));
  }

  static async find(params: {
    organizationId: string;
    environmentRef: string;
    variable: string;
  }): Promise<EnvironmentCredentialBinding | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
          eq(table.variable, params.variable),
        ),
      );
    return row ?? null;
  }

  static async upsert(params: {
    organizationId: string;
    environmentRef: string;
    variable: string;
    credentialKey: string;
    updatedBy: string | null;
  }): Promise<EnvironmentCredentialBinding> {
    const [row] = await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: [table.organizationId, table.environmentRef, table.variable],
        set: {
          credentialKey: params.credentialKey,
          updatedBy: params.updatedBy,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  static async delete(params: {
    organizationId: string;
    environmentRef: string;
    variable: string;
  }): Promise<boolean> {
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
          eq(table.variable, params.variable),
        ),
      )
      .returning({ variable: table.variable });
    return deleted.length > 0;
  }

  /** A deleted environment's bindings go with it. */
  static async deleteForEnvironment(params: {
    organizationId: string;
    environmentRef: string;
  }): Promise<number> {
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
        ),
      )
      .returning({ variable: table.variable });
    return deleted.length;
  }

  /** A binding is identified by its environment and variable: `<environment>/<variable>`. */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [environmentRef, variable] = id.split("/");
    if (!environmentRef || !variable) return null;
    const row = await OpenAppaEnvironmentCredentialBindingModel.find({
      organizationId,
      environmentRef,
      variable,
    });
    return row
      ? {
          environment: row.environmentRef,
          variable: row.variable,
          key: row.credentialKey,
        }
      : null;
  }
}

export default OpenAppaEnvironmentCredentialBindingModel;
