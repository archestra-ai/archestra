// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { and, asc, count, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type {
  OauthClientWorkloadAgentResponse,
  OauthClientWorkloadIdentityProviderResponse,
  WorkloadIdentityProviderJwks,
  WorkloadIdentityProviderKeySource,
} from "@/types/oauth-client-workload-identity-provider";

const table = schema.oauthClientWorkloadIdentityProvidersTable;
const agentsTable = schema.oauthClientWorkloadAgentsTable;

type ProviderRow = typeof table.$inferSelect;

/** The fields that decide which grants a provider trusts. */
type ProviderFields = {
  name: string;
  issuer: string;
  keySource: WorkloadIdentityProviderKeySource;
  jwksUrl: string | null;
  jwks: WorkloadIdentityProviderJwks | null;
  /** Empty when the issuer is the provider's own. */
  claimName: string;
  claimValue: string;
  maxAgents: number;
};

type SaveResult =
  | { ok: true; provider: OauthClientWorkloadIdentityProviderResponse }
  | { ok: false; conflict: string };

/**
 * Workload Identity Providers an OAuth client trusts, and the agents they
 * have introduced. A grant is matched against the providers of the
 * organization that owns the gateway it asks for, and must match exactly one,
 * so within an organization an issuer is either one provider's own or shared
 * between providers told apart by one claim.
 */
class OauthClientWorkloadIdentityProviderModel {
  static readonly MAX_PER_OAUTH_CLIENT = 20;

  static async listForOauthClient(params: {
    oauthClientId: string;
    organizationId: string;
  }): Promise<OauthClientWorkloadIdentityProviderResponse[]> {
    const rows = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt));
    const counts = await agentCounts(
      db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => toResponse(row, counts.get(row.id) ?? 0));
  }

  static async countForOauthClient(oauthClientId: string): Promise<number> {
    const [row] = await db
      .select({ value: count() })
      .from(table)
      .where(eq(table.oauthClientId, oauthClientId));
    return row?.value ?? 0;
  }

  static async findById(params: {
    id: string;
    oauthClientId: string;
    organizationId: string;
  }): Promise<ProviderRow | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.id, params.id),
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      oauthClientId: row.oauthClientId,
      name: row.name,
      issuer: row.issuer,
      keySource: row.keySource,
      jwksUrl: row.jwksUrl,
      // Key ids say which keys were trusted; the keys themselves are public
      // but long, and the row keeps them.
      jwksKeyIds: row.jwks?.keys.map((key) => key.kid ?? null) ?? null,
      claimName: row.claimName || null,
      claimValue: row.claimValue || null,
      maxAgents: row.maxAgents,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** An organization's providers for one issuer, compared exactly. */
  static async findForIssuer(params: {
    organizationId: string;
    issuer: string;
  }): Promise<ProviderRow[]> {
    return db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.issuer, params.issuer),
        ),
      )
      .orderBy(asc(table.createdAt));
  }

  static async isNameTaken(params: {
    oauthClientId: string;
    name: string;
    excludeId?: string;
  }): Promise<boolean> {
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.name, params.name),
        ),
      )
      .limit(2);
    return rows.some((row) => row.id !== params.excludeId);
  }

  static async create(
    params: ProviderFields & {
      organizationId: string;
      oauthClientId: string;
      createdBy: string | null;
    },
  ): Promise<SaveResult> {
    return withDbTransaction(async (tx) => {
      const conflict = await issuerConflict(tx, {
        organizationId: params.organizationId,
        issuer: params.issuer,
        claimName: params.claimName,
        claimValue: params.claimValue,
      });
      if (conflict) return { ok: false, conflict };
      const [row] = await tx.insert(table).values(params).returning();
      return { ok: true, provider: toResponse(row, 0) };
    });
  }

  /**
   * Update a provider. A change to what it trusts takes effect at once: a
   * new issuer or claim names other agents, so the ones it introduced are
   * forgotten and their tokens with them; new keys keep the agents and
   * revoke only their tokens.
   */
  static async update(params: {
    existing: ProviderRow;
    fields: ProviderFields;
  }): Promise<SaveResult> {
    const { existing, fields } = params;
    return withDbTransaction(async (tx) => {
      const conflict = await issuerConflict(tx, {
        organizationId: existing.organizationId,
        issuer: fields.issuer,
        claimName: fields.claimName,
        claimValue: fields.claimValue,
        excludeId: existing.id,
      });
      if (conflict) return { ok: false, conflict };
      const [updated] = await tx
        .update(table)
        .set(fields)
        .where(eq(table.id, existing.id))
        .returning();

      const forgetAgents = identityChanged(existing, updated);
      if (forgetAgents || keysChanged(existing, updated))
        await revokeTokens(tx, eq(agentsTable.providerId, existing.id));
      if (forgetAgents)
        await tx
          .delete(agentsTable)
          .where(eq(agentsTable.providerId, existing.id));
      const counts = await agentCounts(tx, [existing.id]);
      return {
        ok: true,
        provider: toResponse(updated, counts.get(existing.id) ?? 0),
      };
    });
  }

  /**
   * Deleting a provider revokes the tokens its agents hold and forgets the
   * agents (ON DELETE CASCADE).
   */
  static async delete(params: {
    id: string;
    oauthClientId: string;
    organizationId: string;
  }): Promise<boolean> {
    const isProvider = and(
      eq(table.id, params.id),
      eq(table.oauthClientId, params.oauthClientId),
      eq(table.organizationId, params.organizationId),
    );
    return withDbTransaction(async (tx) => {
      // Locked first, so tokens are revoked only for a provider that is this
      // client's to delete.
      const [provider] = await tx
        .select({ id: table.id })
        .from(table)
        .where(isProvider)
        .for("update");
      if (!provider) return false;
      await revokeTokens(tx, eq(agentsTable.providerId, provider.id));
      await tx.delete(table).where(eq(table.id, provider.id));
      return true;
    });
  }

  static async markUsed(id: string): Promise<void> {
    await db
      .update(table)
      .set({ lastUsedAt: new Date() })
      .where(eq(table.id, id));
  }

  // === Agents

  static async listAgents(
    providerId: string,
  ): Promise<OauthClientWorkloadAgentResponse[]> {
    return db
      .select({
        id: agentsTable.id,
        subject: agentsTable.subject,
        nickname: agentsTable.nickname,
        firstSeenAt: agentsTable.firstSeenAt,
        lastSeenAt: agentsTable.lastSeenAt,
      })
      .from(agentsTable)
      .where(eq(agentsTable.providerId, providerId))
      .orderBy(asc(agentsTable.firstSeenAt));
  }

  /**
   * Note that an agent exchanged a grant, and return its id. An agent the
   * provider has not introduced before is added unless the provider is at its
   * limit, in which case the result is null.
   */
  static async recordAgent(params: {
    providerId: string;
    subject: string;
    nickname: string | null;
    maxAgents: number;
  }): Promise<string | null> {
    return withDbTransaction(async (tx) => {
      // One writer per provider, so two new agents cannot both take the last
      // place under the limit.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`workload_agents:${params.providerId}`}, 0))`,
      );
      const [existing] = await tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(
          and(
            eq(agentsTable.providerId, params.providerId),
            eq(agentsTable.subject, params.subject),
          ),
        )
        .limit(1);
      if (existing) {
        await tx
          .update(agentsTable)
          .set({ nickname: params.nickname, lastSeenAt: new Date() })
          .where(eq(agentsTable.id, existing.id));
        return existing.id;
      }
      const [known] = await tx
        .select({ value: count() })
        .from(agentsTable)
        .where(eq(agentsTable.providerId, params.providerId));
      if ((known?.value ?? 0) >= params.maxAgents) return null;
      const [created] = await tx
        .insert(agentsTable)
        .values({
          providerId: params.providerId,
          subject: params.subject,
          nickname: params.nickname,
        })
        .returning({ id: agentsTable.id });
      return created.id;
    });
  }

  /** Forgetting an agent revokes the tokens it holds. */
  static async deleteAgent(params: {
    id: string;
    providerId: string;
  }): Promise<boolean> {
    const isAgent = and(
      eq(agentsTable.id, params.id),
      eq(agentsTable.providerId, params.providerId),
    );
    return withDbTransaction(async (tx) => {
      await revokeTokens(tx, isAgent);
      const deleted = await tx
        .delete(agentsTable)
        .where(isAgent)
        .returning({ id: agentsTable.id });
      return deleted.length > 0;
    });
  }

  /**
   * Whether an agent is still known. A token issued to an agent is valid
   * only while it is, whatever else became of the token's row.
   */
  static async agentExists(id: string): Promise<boolean> {
    const [row] = await db
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(eq(agentsTable.id, id))
      .limit(1);
    return Boolean(row);
  }
}

export default OauthClientWorkloadIdentityProviderModel;

// === Internal helpers

/**
 * Why a provider with this issuer and claim cannot be saved next to the
 * organization's others, or null. Serialized per issuer, so two saves cannot
 * each pass the check and then both land.
 */
async function issuerConflict(
  tx: Transaction,
  params: {
    organizationId: string;
    issuer: string;
    claimName: string;
    claimValue: string;
    excludeId?: string;
  },
): Promise<string | null> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`workload_identity_provider:${params.organizationId}:${params.issuer}`}, 0))`,
  );
  const others = await tx
    .select({
      claimName: table.claimName,
      claimValue: table.claimValue,
    })
    .from(table)
    .where(
      and(
        eq(table.organizationId, params.organizationId),
        eq(table.issuer, params.issuer),
        params.excludeId ? ne(table.id, params.excludeId) : undefined,
      ),
    );
  if (others.length === 0) return null;
  if (!params.claimName || others.some((other) => !other.claimName))
    return "This issuer is already trusted in this organization. To trust it more than once, give every provider for it the same claim with a different value.";
  if (others.some((other) => other.claimName !== params.claimName))
    return `Providers for this issuer are told apart by the claim "${others[0].claimName}". Use that claim here too.`;
  if (others.some((other) => other.claimValue === params.claimValue))
    return "Another provider for this issuer already has that claim value.";
  return null;
}

/** Deletes the access tokens held by the agents a condition selects. */
async function revokeTokens(
  tx: Transaction,
  agents: SQL | undefined,
): Promise<void> {
  await tx
    .delete(schema.oauthAccessTokensTable)
    .where(
      inArray(
        schema.oauthAccessTokensTable.workloadAgentId,
        tx.select({ id: agentsTable.id }).from(agentsTable).where(agents),
      ),
    );
}

async function agentCounts(
  database: Pick<Transaction, "select">,
  providerIds: string[],
): Promise<Map<string, number>> {
  if (providerIds.length === 0) return new Map();
  const rows = await database
    .select({ providerId: agentsTable.providerId, value: count() })
    .from(agentsTable)
    .where(inArray(agentsTable.providerId, providerIds))
    .groupBy(agentsTable.providerId);
  return new Map(rows.map((row) => [row.providerId, row.value]));
}

function toResponse(
  row: ProviderRow,
  agentCount: number,
): OauthClientWorkloadIdentityProviderResponse {
  return {
    id: row.id,
    oauthClientId: row.oauthClientId,
    name: row.name,
    issuer: row.issuer,
    keySource: row.keySource,
    jwksUrl: row.jwksUrl,
    jwks: row.jwks,
    claimName: row.claimName || null,
    claimValue: row.claimValue || null,
    maxAgents: row.maxAgents,
    agentCount,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The provider now vouches for a different set of agents. */
function identityChanged(before: ProviderRow, after: ProviderRow): boolean {
  return (
    before.issuer !== after.issuer ||
    before.claimName !== after.claimName ||
    before.claimValue !== after.claimValue
  );
}

function keysChanged(before: ProviderRow, after: ProviderRow): boolean {
  return (
    before.keySource !== after.keySource ||
    before.jwksUrl !== after.jwksUrl ||
    JSON.stringify(before.jwks) !== JSON.stringify(after.jwks)
  );
}
