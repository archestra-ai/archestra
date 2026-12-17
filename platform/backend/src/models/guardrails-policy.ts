import { randomUUID } from "node:crypto";
import { desc, eq, max, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import {
  guardrailsEnvironmentPolicyRevisionsTable as levels,
  guardrailsPolicyRevisionsTable as table,
} from "@/database/schemas/guardrails-policy";
import type { GuardrailsPolicy } from "@/types/guardrails-policy";
import type { PolicyTestFile } from "@/types/openappa-policy-tests";

class GuardrailsPolicyModel {
  static async findLatest(organizationId: string) {
    const [row] = await db
      .select()
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(desc(table.revision))
      .limit(1);
    return row ?? null;
  }

  static async save(params: {
    organizationId: string;
    content: string;
    contentHash: string;
    updatedBy: string;
    expectedRevision: number;
    validation?: { expectedVersion: string; files?: PolicyTestFile[] };
    /** Where the policy's documents stood when it was validated. */
    revisionsStamp?: string;
  }): Promise<(GuardrailsPolicy & { validationVersion?: string }) | null> {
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
      const {
        expectedRevision,
        validation,
        revisionsStamp: _,
        ...values
      } = params;
      let validationVersion: string | undefined;
      if (validation) {
        const suites = schema.openappaPolicyTestSuitesTable;
        const [current] = await tx
          .select()
          .from(suites)
          .where(eq(suites.organizationId, params.organizationId));
        if ((current?.version ?? "empty") !== validation.expectedVersion)
          return null;
        validationVersion = current?.version ?? "empty";
      }
      const saved = await insertRevision(tx, { ...values, expectedRevision });
      if (!saved) return null;
      if (validation?.files) {
        const suites = schema.openappaPolicyTestSuitesTable;
        validationVersion = randomUUID();
        const data = {
          files: validation.files,
          version: validationVersion,
          sourceRevision: null,
          sourceCommit: null,
        };
        await tx
          .insert(suites)
          .values({ organizationId: params.organizationId, ...data })
          .onConflictDoUpdate({ target: suites.organizationId, set: data });
      }
      return validation ? { ...saved, validationVersion } : saved;
    });
  }

  /**
   * Insert the revision the install-declaration migration authors, with no user
   * behind it. Same advisory lock and same `expectedRevision` check as `save`,
   * and unlike `save` it writes while the organization's GitHub sync is on: the
   * declarations it carries are the legacy install rows, which the first
   * recompose after the deploy would otherwise delete. It is the migration's own
   * path — every user-driven write goes through `guardrailsPolicyService.update`.
   */
  static async saveDeclarationMigration(params: {
    organizationId: string;
    content: string;
    contentHash: string;
    expectedRevision: number;
  }): Promise<GuardrailsPolicy | null> {
    return db.transaction(async (tx) => {
      await lockGuardrailsPolicy(tx, params.organizationId);
      return insertRevision(tx, { ...params, updatedBy: null });
    });
  }

  static async findByIdForAudit(
    _id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await GuardrailsPolicyModel.findLatest(organizationId);
    return row
      ? {
          id: organizationId,
          name: "organization.appa.toml",
          revision: row.revision,
          contentHash: row.contentHash,
          updatedBy: row.updatedBy,
        }
      : null;
  }

  /**
   * Where every document of the policy stands: the policy's latest revision
   * and each environment level's. A save validated against the whole
   * composition passes it back, and is refused when any of them moved.
   */
  static async revisionsStamp(organizationId: string): Promise<string> {
    return revisionsStamp(db, organizationId);
  }
}
export default GuardrailsPolicyModel;

/**
 * The one lock every write of an organization's policy takes: revisions, source
 * changes, pulls, accepted holds and the declaration migration serialize here.
 * An advisory lock, since the initial insert has no policy row to lock yet.
 */
export async function lockGuardrailsPolicy(
  tx: Transaction,
  organizationId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`guardrails-policy:${organizationId}`}, 0))`,
  );
}

/** The revision after `expectedRevision`, or nothing when that race was lost. */
async function insertRevision(
  tx: Transaction,
  values: {
    organizationId: string;
    content: string;
    contentHash: string;
    updatedBy: string | null;
    expectedRevision: number;
  },
): Promise<GuardrailsPolicy | null> {
  const { expectedRevision, ...revision } = values;
  const [current] = await tx
    .select()
    .from(table)
    .where(eq(table.organizationId, values.organizationId))
    .orderBy(desc(table.revision))
    .limit(1);
  if ((current?.revision ?? 0) !== expectedRevision) return null;
  const [saved] = await tx
    .insert(table)
    .values({ ...revision, revision: expectedRevision + 1 })
    .returning();
  return saved;
}

/**
 * A revisions stamp as one write of the caller's own leaves it: the policy's
 * own revision, or one environment's, replaced by the one just saved. A
 * caller that writes several documents keeps its stamp current with this, so
 * that only someone else's write refuses its next save.
 */
export function revisionsStampAfter(
  stamp: string,
  written: { environmentRef: string | null; revision: number },
): string {
  const [policy = "policy:0", ...stored] = stamp.split(" ").filter(Boolean);
  if (written.environmentRef === null)
    return [`policy:${written.revision}`, ...stored].join(" ");
  const prefix = `${written.environmentRef}:`;
  return [
    policy,
    ...[
      ...stored.filter((level) => !level.startsWith(prefix)),
      `${prefix}${written.revision}`,
    ].sort(),
  ].join(" ");
}

/** The policy's latest revision and each level's, as one comparable text. */
export async function revisionsStamp(
  executor: Pick<Transaction, "select">,
  organizationId: string,
): Promise<string> {
  const [[root], stored] = await Promise.all([
    executor
      .select({ revision: max(table.revision) })
      .from(table)
      .where(eq(table.organizationId, organizationId)),
    executor
      .select({ ref: levels.environmentRef, revision: max(levels.revision) })
      .from(levels)
      .where(eq(levels.organizationId, organizationId))
      .groupBy(levels.environmentRef),
  ]);
  return [
    `policy:${root?.revision ?? 0}`,
    ...stored.map((level) => `${level.ref}:${level.revision ?? 0}`).sort(),
  ].join(" ");
}
