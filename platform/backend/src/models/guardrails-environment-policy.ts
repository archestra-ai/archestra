import { and, desc, eq, ne } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import { guardrailsEnvironmentPolicyRevisionsTable as table } from "@/database/schemas/guardrails-policy";
import type { GuardrailsEnvironmentPolicy } from "@/types/guardrails-policy";
import { lockGuardrailsPolicy, revisionsStamp } from "./guardrails-policy";

/**
 * The named environments' own levels of the policy, one text per environment
 * and revision. An environment is named by its id. A level that was never
 * saved has no row. The built-in environment has no level: its policy is the
 * policy itself, so no row is written under its key.
 */
class GuardrailsEnvironmentPolicyModel {
  static async findLatest(params: {
    organizationId: string;
    environmentRef: string;
  }): Promise<GuardrailsEnvironmentPolicy | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
        ),
      )
      .orderBy(desc(table.revision))
      .limit(1);
    return row ?? null;
  }

  /**
   * Each named environment's latest revision, for every one that has one. A
   * row under the built-in environment's key is no level, and is left out.
   */
  static async findLatestForOrganization(
    organizationId: string,
  ): Promise<GuardrailsEnvironmentPolicy[]> {
    return db
      .selectDistinctOn([table.environmentRef])
      .from(table)
      .where(
        and(
          eq(table.organizationId, organizationId),
          ne(table.environmentRef, BUILT_IN_ENVIRONMENT_REF),
        ),
      )
      .orderBy(table.environmentRef, desc(table.revision));
  }

  /**
   * Save the revision after `expectedRevision`, under the lock every write of
   * the policy takes. Nothing when that race was lost, or when Git sync owns
   * the policy: its levels then change in the repository.
   */
  static async save(params: {
    organizationId: string;
    environmentRef: string;
    content: string;
    contentHash: string;
    updatedBy: string | null;
    expectedRevision: number;
    /** Where the policy's documents stood when the level was validated. */
    revisionsStamp?: string;
  }): Promise<GuardrailsEnvironmentPolicy | null> {
    return db.transaction(async (tx) => {
      await lockGuardrailsPolicy(tx, params.organizationId);
      if (
        params.revisionsStamp !== undefined &&
        (await revisionsStamp(tx, params.organizationId)) !==
          params.revisionsStamp
      )
        return null;
      const [source] = await tx
        .select()
        .from(schema.openappaGithubSyncTable)
        .where(
          eq(
            schema.openappaGithubSyncTable.organizationId,
            params.organizationId,
          ),
        );
      if (source?.interval) return null;
      const { revisionsStamp: _, ...values } = params;
      return insertRevision(tx, values);
    });
  }

  /**
   * Save what the repository holds for an environment, as Git sync pulled
   * it: the same lock and the same `expectedRevision` check as `save`, while
   * Git sync owns the policy. Nothing when the level already holds this text.
   */
  static async saveFromRepository(
    tx: Transaction,
    params: {
      organizationId: string;
      environmentRef: string;
      content: string;
      contentHash: string;
    },
  ): Promise<GuardrailsEnvironmentPolicy | null> {
    const [current] = await tx
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.environmentRef, params.environmentRef),
        ),
      )
      .orderBy(desc(table.revision))
      .limit(1);
    if ((current?.contentHash ?? null) === params.contentHash) return null;
    // An environment with no level yet and none in the repository stays so.
    if (!current && params.content.trim() === "") return null;
    return insertRevision(tx, {
      ...params,
      updatedBy: null,
      expectedRevision: current?.revision ?? 0,
    });
  }

  static async findByIdForAudit(
    environmentRef: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef,
    });
    return row
      ? {
          id: environmentRef,
          name: `environments/${environmentRef}/appa.toml`,
          revision: row.revision,
          contentHash: row.contentHash,
          updatedBy: row.updatedBy,
        }
      : null;
  }
}
export default GuardrailsEnvironmentPolicyModel;

/** The built-in environment's key, which no level is stored under. */
const BUILT_IN_ENVIRONMENT_REF = "default";

/** The revision after `expectedRevision`, or nothing when that race was lost. */
async function insertRevision(
  tx: Transaction,
  values: {
    organizationId: string;
    environmentRef: string;
    content: string;
    contentHash: string;
    updatedBy: string | null;
    expectedRevision: number;
  },
): Promise<GuardrailsEnvironmentPolicy | null> {
  const { expectedRevision, ...revision } = values;
  const [current] = await tx
    .select()
    .from(table)
    .where(
      and(
        eq(table.organizationId, values.organizationId),
        eq(table.environmentRef, values.environmentRef),
      ),
    )
    .orderBy(desc(table.revision))
    .limit(1);
  if ((current?.revision ?? 0) !== expectedRevision) return null;
  const [saved] = await tx
    .insert(table)
    .values({ ...revision, revision: expectedRevision + 1 })
    .returning();
  return saved;
}
