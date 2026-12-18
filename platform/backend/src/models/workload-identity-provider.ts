// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { and, asc, count, eq, inArray } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type {
  SelectWorkloadIdentityProvider,
  WorkloadIdentityProviderJwks,
  WorkloadIdentityProviderKeySource,
  WorkloadIdentityProviderResponse,
} from "@/types/workload-identity-provider";

const table = schema.workloadIdentityProvidersTable;
const saCredentials = schema.serviceAccountFederatedCredentialsTable;
const clientCredentials = schema.oauthClientFederatedCredentialsTable;

/** The fields that decide which tokens a provider's credentials trust. */
type ProviderFields = {
  name: string;
  issuer: string;
  keySource: WorkloadIdentityProviderKeySource;
  jwksUrl: string | null;
  jwks: WorkloadIdentityProviderJwks | null;
};

/**
 * An organization's workload identity providers: the issuers its federated
 * credentials trust. One per issuer, so a token's `iss` names at most one.
 */
class WorkloadIdentityProviderModel {
  static readonly MAX_PER_ORGANIZATION = 100;

  static async list(
    organizationId: string,
  ): Promise<WorkloadIdentityProviderResponse[]> {
    const rows = await db
      .select()
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.name));
    const trustees = await trusteesOf(
      db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => toResponse(row, trustees.get(row.id) ?? []));
  }

  static async count(organizationId: string): Promise<number> {
    const [row] = await db
      .select({ value: count() })
      .from(table)
      .where(eq(table.organizationId, organizationId));
    return row?.value ?? 0;
  }

  static async findById(params: {
    id: string;
    organizationId: string;
  }): Promise<SelectWorkloadIdentityProvider | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.id, params.id),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  static async findResponseById(params: {
    id: string;
    organizationId: string;
  }): Promise<WorkloadIdentityProviderResponse | null> {
    const row = await WorkloadIdentityProviderModel.findById(params);
    if (!row) return null;
    const trustees = await trusteesOf(db, [row.id]);
    return toResponse(row, trustees.get(row.id) ?? []);
  }

  /** The organization's provider for an issuer, compared exactly. */
  static async findByIssuer(params: {
    organizationId: string;
    issuer: string;
  }): Promise<SelectWorkloadIdentityProvider | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.issuer, params.issuer),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await WorkloadIdentityProviderModel.findById({
      id,
      organizationId,
    });
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      issuer: row.issuer,
      keySource: row.keySource,
      jwksUrl: row.jwksUrl,
      // Key ids say which keys were trusted; the keys themselves are public
      // but long, and the row keeps them.
      jwksKeyIds: row.jwks?.keys.map((key) => key.kid ?? null) ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** What else holds the name or issuer, so a save can say which. */
  static async conflictWith(params: {
    organizationId: string;
    name: string;
    issuer: string;
    excludeId?: string;
  }): Promise<"name" | "issuer" | null> {
    const rows = await db
      .select({ id: table.id, name: table.name, issuer: table.issuer })
      .from(table)
      .where(eq(table.organizationId, params.organizationId));
    const others = rows.filter((row) => row.id !== params.excludeId);
    if (others.some((row) => row.issuer === params.issuer)) return "issuer";
    if (others.some((row) => row.name === params.name)) return "name";
    return null;
  }

  static async create(
    params: ProviderFields & {
      organizationId: string;
      createdBy: string | null;
    },
  ): Promise<WorkloadIdentityProviderResponse> {
    const [row] = await db.insert(table).values(params).returning();
    return toResponse(row, []);
  }

  /**
   * The organization's provider for an issuer, created when it has none, with
   * keys read from the issuer's metadata. Two requests racing on one issuer
   * end with one provider. Null when another provider already has the name.
   */
  static async findOrCreateForIssuer(params: {
    organizationId: string;
    issuer: string;
    name: string;
    createdBy: string | null;
  }): Promise<SelectWorkloadIdentityProvider | null> {
    await db
      .insert(table)
      .values({ ...params, keySource: "issuer_metadata" })
      .onConflictDoNothing();
    return WorkloadIdentityProviderModel.findByIssuer(params);
  }

  /**
   * Update a provider. A new issuer or new keys change which tokens every
   * credential naming it trusts, so the tokens already issued through them
   * are revoked and the agents they admitted forgotten, in the same write.
   */
  static async update(params: {
    existing: SelectWorkloadIdentityProvider;
    fields: ProviderFields;
  }): Promise<WorkloadIdentityProviderResponse> {
    const { existing, fields } = params;
    return withDbTransaction(async (tx) => {
      const [updated] = await tx
        .update(table)
        .set(fields)
        .where(eq(table.id, existing.id))
        .returning();
      if (trustChanged(existing, updated)) await revokeIssued(tx, existing.id);
      const trustees = await trusteesOf(tx, [existing.id]);
      return toResponse(updated, trustees.get(existing.id) ?? []);
    });
  }

  /**
   * Delete a provider no credential names. One that a credential names is
   * refused, here and by the foreign key, so trust is never removed behind a
   * credential's back.
   */
  static async delete(params: {
    id: string;
    organizationId: string;
  }): Promise<"deleted" | "not_found" | "in_use"> {
    return withDbTransaction(async (tx) => {
      const [row] = await tx
        .select({ id: table.id })
        .from(table)
        .where(
          and(
            eq(table.id, params.id),
            eq(table.organizationId, params.organizationId),
          ),
        )
        .for("update");
      if (!row) return "not_found";
      const trustees = await trusteesOf(tx, [row.id]);
      if ((trustees.get(row.id) ?? []).length > 0) return "in_use";
      await tx.delete(table).where(eq(table.id, row.id));
      return "deleted";
    });
  }
}

export default WorkloadIdentityProviderModel;

// === Internal helpers

type Trustee = WorkloadIdentityProviderResponse["trustedBy"][number];

/** Who has a federated credential naming each provider, each once. */
async function trusteesOf(
  database: Pick<Transaction, "selectDistinct">,
  providerIds: string[],
): Promise<Map<string, Trustee[]>> {
  const result = new Map<string, Trustee[]>();
  if (providerIds.length === 0) return result;
  const accounts = await database
    .selectDistinct({
      providerId: saCredentials.providerId,
      id: schema.serviceAccountsTable.id,
      name: schema.serviceAccountsTable.name,
    })
    .from(saCredentials)
    .innerJoin(
      schema.serviceAccountsTable,
      eq(schema.serviceAccountsTable.id, saCredentials.serviceAccountId),
    )
    .where(inArray(saCredentials.providerId, providerIds));
  const clients = await database
    .selectDistinct({
      providerId: clientCredentials.providerId,
      id: schema.oauthClientsTable.id,
      name: schema.oauthClientsTable.name,
    })
    .from(clientCredentials)
    .innerJoin(
      schema.oauthClientsTable,
      eq(schema.oauthClientsTable.id, clientCredentials.oauthClientId),
    )
    .where(inArray(clientCredentials.providerId, providerIds));
  const add = (providerId: string, trustee: Trustee) =>
    result.set(providerId, [...(result.get(providerId) ?? []), trustee]);
  for (const row of accounts)
    add(row.providerId, { kind: "serviceAccount", id: row.id, name: row.name });
  for (const row of clients)
    add(row.providerId, {
      kind: "oauthClient",
      id: row.id,
      name: row.name ?? row.id,
    });
  for (const trustees of result.values())
    trustees.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

/**
 * Revoke what was issued through a provider's credentials: service account
 * tokens and OAuth access tokens, and the agents admitted, whose own tokens
 * are refused once the agent is gone.
 */
async function revokeIssued(tx: Transaction, providerId: string) {
  const accountCredentialIds = tx
    .select({ id: saCredentials.id })
    .from(saCredentials)
    .where(eq(saCredentials.providerId, providerId));
  const clientCredentialIds = tx
    .select({ id: clientCredentials.id })
    .from(clientCredentials)
    .where(eq(clientCredentials.providerId, providerId));
  await tx
    .delete(schema.serviceAccountTokensTable)
    .where(
      inArray(
        schema.serviceAccountTokensTable.federatedCredentialId,
        accountCredentialIds,
      ),
    );
  await tx
    .delete(schema.oauthAccessTokensTable)
    .where(
      inArray(
        schema.oauthAccessTokensTable.federatedCredentialId,
        clientCredentialIds,
      ),
    );
  await tx
    .delete(schema.oauthClientWorkloadAgentsTable)
    .where(
      inArray(
        schema.oauthClientWorkloadAgentsTable.credentialId,
        clientCredentialIds,
      ),
    );
}

function toResponse(
  row: SelectWorkloadIdentityProvider,
  trustedBy: Trustee[],
): WorkloadIdentityProviderResponse {
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer,
    keySource: row.keySource,
    jwksUrl: row.jwksUrl,
    jwks: row.jwks,
    trustedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Whether a token one provider row trusts may be one the other does not. */
function trustChanged(
  before: SelectWorkloadIdentityProvider,
  after: SelectWorkloadIdentityProvider,
): boolean {
  return (
    before.issuer !== after.issuer ||
    before.keySource !== after.keySource ||
    before.jwksUrl !== after.jwksUrl ||
    JSON.stringify(before.jwks) !== JSON.stringify(after.jwks)
  );
}
