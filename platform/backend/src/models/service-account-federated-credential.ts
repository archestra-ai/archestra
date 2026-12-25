// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { and, asc, count, eq, getTableColumns } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";
import type {
  FederatedCredentialClaimConditions,
  SelectServiceAccountFederatedCredential,
  ServiceAccountFederatedCredentialResponse,
} from "@/types/service-account-federated-credential";
import type { SelectWorkloadIdentityProvider } from "@/types/workload-identity-provider";

const table = schema.serviceAccountFederatedCredentialsTable;
const providers = schema.workloadIdentityProvidersTable;

/** What an update may change, with the provider already resolved. */
export type ServiceAccountFederatedCredentialChanges = Partial<{
  name: string;
  providerId: string;
  audience: string;
  subject: string;
  claimConditions: FederatedCredentialClaimConditions;
}>;

class ServiceAccountFederatedCredentialModel {
  static readonly MAX_PER_SERVICE_ACCOUNT = 20;

  static async listForServiceAccount(params: {
    serviceAccountId: string;
    organizationId: string;
  }): Promise<ServiceAccountFederatedCredentialResponse[]> {
    const rows = await selectWithIssuer(db)
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt));
    return rows.map(({ credential, issuer }) => toResponse(credential, issuer));
  }

  static async countForServiceAccount(serviceAccountId: string) {
    const [row] = await db
      .select({ value: count() })
      .from(table)
      .where(eq(table.serviceAccountId, serviceAccountId));
    return row?.value ?? 0;
  }

  static async findById(params: {
    id: string;
    serviceAccountId: string;
    organizationId: string;
  }): Promise<ServiceAccountFederatedCredentialResponse | null> {
    const [row] = await selectWithIssuer(db)
      .where(
        and(
          eq(table.id, params.id),
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    return row ? toResponse(row.credential, row.issuer) : null;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [found] = await selectWithIssuer(db)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .limit(1);
    if (!found) return null;
    const row = found.credential;
    return {
      id: row.id,
      serviceAccountId: row.serviceAccountId,
      name: row.name,
      providerId: row.providerId,
      issuer: found.issuer,
      audience: row.audience,
      subject: row.subject,
      claimConditions: row.claimConditions,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * The account's credentials whose provider has this issuer, compared
   * exactly, with the provider. Every one names the same provider: an
   * organization has one per issuer.
   */
  static async findForIssuer(params: {
    serviceAccountId: string;
    issuer: string;
  }): Promise<
    {
      credential: SelectServiceAccountFederatedCredential;
      provider: SelectWorkloadIdentityProvider;
    }[]
  > {
    return db
      .select({
        credential: getTableColumns(table),
        provider: getTableColumns(providers),
      })
      .from(table)
      .innerJoin(providers, eq(providers.id, table.providerId))
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(providers.issuer, params.issuer),
        ),
      )
      .orderBy(asc(table.createdAt));
  }

  /**
   * Every account's credentials for one issuer, with their account. A bearer
   * token names no account, so its issuer picks the candidates.
   */
  static async findForIssuerAcrossAccounts(issuer: string): Promise<
    {
      credential: SelectServiceAccountFederatedCredential;
      provider: SelectWorkloadIdentityProvider;
      account: {
        id: string;
        name: string;
        organizationId: string;
        disabled: boolean;
      };
    }[]
  > {
    return db
      .select({
        credential: getTableColumns(table),
        provider: getTableColumns(providers),
        account: {
          id: schema.serviceAccountsTable.id,
          name: schema.serviceAccountsTable.name,
          organizationId: schema.serviceAccountsTable.organizationId,
          disabled: schema.serviceAccountsTable.disabled,
        },
      })
      .from(table)
      .innerJoin(
        schema.serviceAccountsTable,
        eq(schema.serviceAccountsTable.id, table.serviceAccountId),
      )
      .innerJoin(providers, eq(providers.id, table.providerId))
      .where(eq(providers.issuer, issuer))
      .orderBy(asc(table.createdAt));
  }

  static async isNameTaken(params: {
    serviceAccountId: string;
    name: string;
    excludeId?: string;
  }): Promise<boolean> {
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.name, params.name),
        ),
      )
      .limit(2);
    return rows.some((row) => row.id !== params.excludeId);
  }

  static async create(params: {
    organizationId: string;
    serviceAccountId: string;
    name: string;
    provider: SelectWorkloadIdentityProvider;
    audience: string;
    subject: string;
    claimConditions: FederatedCredentialClaimConditions;
    createdBy: string | null;
  }): Promise<ServiceAccountFederatedCredentialResponse> {
    const { provider, ...fields } = params;
    const [row] = await db
      .insert(table)
      .values({ ...fields, providerId: provider.id })
      .returning();
    return toResponse(row, provider.issuer);
  }

  /**
   * Update a credential. When anything that decides which tokens it trusts
   * changes, the tokens it already issued are revoked with the same write, so
   * a narrowed policy takes effect at once rather than when they expire.
   */
  static async update(params: {
    id: string;
    serviceAccountId: string;
    organizationId: string;
    data: ServiceAccountFederatedCredentialChanges;
  }): Promise<ServiceAccountFederatedCredentialResponse | null> {
    return withDbTransaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(table)
        .where(
          and(
            eq(table.id, params.id),
            eq(table.serviceAccountId, params.serviceAccountId),
            eq(table.organizationId, params.organizationId),
          ),
        )
        .limit(1);
      if (!existing) return null;
      const [updated] =
        Object.keys(params.data).length === 0
          ? [existing]
          : await tx
              .update(table)
              .set(params.data)
              .where(eq(table.id, params.id))
              .returning();

      if (trustChanged(existing, updated)) {
        await tx
          .delete(schema.serviceAccountTokensTable)
          .where(
            eq(
              schema.serviceAccountTokensTable.federatedCredentialId,
              params.id,
            ),
          );
      }
      const [provider] = await tx
        .select({ issuer: providers.issuer })
        .from(providers)
        .where(eq(providers.id, updated.providerId));
      return toResponse(updated, provider.issuer);
    });
  }

  /** Deleting a credential revokes the tokens it issued (ON DELETE CASCADE). */
  static async delete(params: {
    id: string;
    serviceAccountId: string;
    organizationId: string;
  }): Promise<boolean> {
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.id, params.id),
          eq(table.serviceAccountId, params.serviceAccountId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .returning({ id: table.id });
    return deleted.length > 0;
  }

  /** Whether an edit changes which workload tokens the credential trusts. */
  static changesTrust(
    credential: TrustPolicy,
    data: ServiceAccountFederatedCredentialChanges,
  ): boolean {
    return trustChanged(credential, { ...credential, ...data });
  }

  static async markUsed(id: string): Promise<void> {
    await db
      .update(table)
      .set({ lastUsedAt: new Date() })
      .where(eq(table.id, id));
  }
}

export default ServiceAccountFederatedCredentialModel;

// === Internal helpers

/** Credentials with their provider's issuer, for responses. */
function selectWithIssuer(database: Pick<typeof db, "select">) {
  return database
    .select({ credential: getTableColumns(table), issuer: providers.issuer })
    .from(table)
    .innerJoin(providers, eq(providers.id, table.providerId));
}

function toResponse(
  row: typeof table.$inferSelect,
  issuer: string,
): ServiceAccountFederatedCredentialResponse {
  return {
    id: row.id,
    serviceAccountId: row.serviceAccountId,
    name: row.name,
    providerId: row.providerId,
    issuer,
    audience: row.audience,
    subject: row.subject,
    claimConditions: row.claimConditions,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

type TrustPolicy = Pick<
  typeof table.$inferSelect,
  "providerId" | "audience" | "subject" | "claimConditions"
>;

function trustChanged(before: TrustPolicy, after: TrustPolicy): boolean {
  return (
    before.providerId !== after.providerId ||
    before.audience !== after.audience ||
    before.subject !== after.subject ||
    JSON.stringify(sortedEntries(before.claimConditions)) !==
      JSON.stringify(sortedEntries(after.claimConditions))
  );
}

function sortedEntries(conditions: FederatedCredentialClaimConditions) {
  return Object.entries(conditions).sort(([a], [b]) => a.localeCompare(b));
}
