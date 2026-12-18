// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  inArray,
  ne,
  sql,
} from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import type {
  OauthClientFederatedCredentialAdmits,
  OauthClientFederatedCredentialResponse,
  SelectOauthClientFederatedCredential,
} from "@/types/oauth-client-federated-credential";
import type { FederatedCredentialClaimConditions } from "@/types/service-account-federated-credential";
import type {
  OauthClientWorkloadAgentResponse,
  SelectWorkloadIdentityProvider,
} from "@/types/workload-identity-provider";

const table = schema.oauthClientFederatedCredentialsTable;
const providers = schema.workloadIdentityProvidersTable;
const agentsTable = schema.oauthClientWorkloadAgentsTable;

/** The fields that decide which tokens a credential trusts, resolved. */
export type OauthClientFederatedCredentialFields = {
  name: string;
  providerId: string;
  admits: OauthClientFederatedCredentialAdmits;
  audience: string | null;
  subject: string | null;
  claimConditions: FederatedCredentialClaimConditions;
  maxAgents: number | null;
};

type SaveResult =
  | { ok: true; credential: OauthClientFederatedCredentialResponse }
  | { ok: false; conflict: string };

/**
 * Trust policies that let workloads of a workload identity provider sign in
 * as a managed OAuth client: one workload, matched exactly like a service
 * account's credential, or any agent the provider vouches for with a
 * Workload Authorization Grant. The tokens they issue are the client's
 * ordinary access tokens.
 */
class OauthClientFederatedCredentialModel {
  static readonly MAX_PER_OAUTH_CLIENT = 20;

  static async listForOauthClient(params: {
    oauthClientId: string;
    organizationId: string;
  }): Promise<OauthClientFederatedCredentialResponse[]> {
    const rows = await selectWithIssuer(db)
      .where(
        and(
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .orderBy(asc(table.createdAt));
    const counts = await agentCounts(
      db,
      rows.map((row) => row.credential.id),
    );
    return rows.map(({ credential, issuer }) =>
      toResponse(credential, issuer, counts.get(credential.id) ?? 0),
    );
  }

  static async countForOauthClient(oauthClientId: string) {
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
  }): Promise<SelectOauthClientFederatedCredential | null> {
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
    const [found] = await selectWithIssuer(db)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .limit(1);
    if (!found) return null;
    const row = found.credential;
    return {
      id: row.id,
      oauthClientId: row.oauthClientId,
      name: row.name,
      providerId: row.providerId,
      issuer: found.issuer,
      admits: row.admits,
      audience: row.audience,
      subject: row.subject,
      claimConditions: row.claimConditions,
      maxAgents: row.maxAgents,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * The client's credentials that admit one workload and whose provider has
   * this issuer, compared exactly, with the provider.
   */
  static async findSubjectCredentialsForIssuer(params: {
    oauthClientId: string;
    issuer: string;
  }): Promise<
    {
      credential: SelectOauthClientFederatedCredential;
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
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.admits, "subject"),
          eq(providers.issuer, params.issuer),
        ),
      )
      .orderBy(asc(table.createdAt));
  }

  /**
   * An organization's credentials that admit any agent of the provider with
   * this issuer, with the provider. A grant must match exactly one.
   */
  static async findAnyAgentCredentialsForIssuer(params: {
    organizationId: string;
    issuer: string;
  }): Promise<
    {
      credential: SelectOauthClientFederatedCredential;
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
          eq(providers.organizationId, params.organizationId),
          eq(providers.issuer, params.issuer),
          eq(table.admits, "any_agent"),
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
    params: OauthClientFederatedCredentialFields & {
      organizationId: string;
      oauthClientId: string;
      createdBy: string | null;
    },
  ): Promise<SaveResult> {
    return withDbTransaction(async (tx) => {
      const conflict = await anyAgentConflict(tx, {
        organizationId: params.organizationId,
        fields: params,
      });
      if (conflict) return { ok: false, conflict };
      const [row] = await tx.insert(table).values(params).returning();
      return { ok: true, credential: await respond(tx, row) };
    });
  }

  /**
   * Update a credential. When anything that decides which tokens it trusts
   * changes, the access tokens it already issued are revoked and the agents
   * it admitted forgotten, in the same write, so a narrowed policy takes
   * effect at once.
   */
  static async update(params: {
    existing: SelectOauthClientFederatedCredential;
    fields: OauthClientFederatedCredentialFields;
  }): Promise<SaveResult> {
    const { existing, fields } = params;
    return withDbTransaction(async (tx) => {
      const conflict = await anyAgentConflict(tx, {
        organizationId: existing.organizationId,
        fields,
        excludeId: existing.id,
      });
      if (conflict) return { ok: false, conflict };
      const [updated] = await tx
        .update(table)
        .set({
          name: fields.name,
          providerId: fields.providerId,
          admits: fields.admits,
          audience: fields.audience,
          subject: fields.subject,
          claimConditions: fields.claimConditions,
          maxAgents: fields.maxAgents,
        })
        .where(eq(table.id, existing.id))
        .returning();
      if (trustChanged(existing, updated)) {
        await tx
          .delete(schema.oauthAccessTokensTable)
          .where(
            eq(
              schema.oauthAccessTokensTable.federatedCredentialId,
              existing.id,
            ),
          );
        await tx
          .delete(agentsTable)
          .where(eq(agentsTable.credentialId, existing.id));
      }
      return { ok: true, credential: await respond(tx, updated) };
    });
  }

  /**
   * Deleting a credential revokes the tokens it issued and forgets the
   * agents it admitted (ON DELETE CASCADE).
   */
  static async delete(params: {
    id: string;
    oauthClientId: string;
    organizationId: string;
  }): Promise<boolean> {
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.id, params.id),
          eq(table.oauthClientId, params.oauthClientId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .returning({ id: table.id });
    return deleted.length > 0;
  }

  static async markUsed(id: string): Promise<void> {
    await db
      .update(table)
      .set({ lastUsedAt: new Date() })
      .where(eq(table.id, id));
  }

  // === Agents admitted through a credential that admits any agent

  static async listAgents(
    credentialId: string,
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
      .where(eq(agentsTable.credentialId, credentialId))
      .orderBy(asc(agentsTable.firstSeenAt));
  }

  /**
   * Note that an agent exchanged a grant, and return its id. An agent the
   * credential has not admitted before is added unless it is at its limit.
   */
  static async recordAgent(params: {
    /** The credential and provider as they were when the grant was verified. */
    credential: SelectOauthClientFederatedCredential;
    provider: SelectWorkloadIdentityProvider;
    subject: string;
    nickname: string | null;
  }): Promise<string | "limit_reached" | "trust_changed"> {
    const credentialId = params.credential.id;
    return withDbTransaction(async (tx) => {
      // Held against an update of either: a grant verified under an issuer,
      // keys or conditions they no longer have records no agent.
      const [current] = await tx
        .select({
          credential: getTableColumns(table),
          provider: getTableColumns(providers),
        })
        .from(table)
        .innerJoin(providers, eq(providers.id, table.providerId))
        .where(eq(table.id, credentialId))
        .for("share");
      if (
        !current ||
        trustChanged(params.credential, current.credential) ||
        providerTrustChanged(params.provider, current.provider)
      )
        return "trust_changed";
      // One writer per credential, so two new agents cannot both take the
      // last place under the limit.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`workload_agents:${credentialId}`}, 0))`,
      );
      const [existing] = await tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(
          and(
            eq(agentsTable.credentialId, credentialId),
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
        .where(eq(agentsTable.credentialId, credentialId));
      if ((known?.value ?? 0) >= (current.credential.maxAgents ?? 0))
        return "limit_reached";
      const [created] = await tx
        .insert(agentsTable)
        .values({
          credentialId,
          subject: params.subject,
          nickname: params.nickname,
        })
        .returning({ id: agentsTable.id });
      return created.id;
    });
  }

  /**
   * Forgetting an agent revokes the tokens it holds: a token is valid only
   * while its agent is known. The rows are left to expire, within the hour.
   */
  static async deleteAgent(params: {
    id: string;
    credentialId: string;
  }): Promise<boolean> {
    const deleted = await db
      .delete(agentsTable)
      .where(
        and(
          eq(agentsTable.id, params.id),
          eq(agentsTable.credentialId, params.credentialId),
        ),
      )
      .returning({ id: agentsTable.id });
    return deleted.length > 0;
  }

  /**
   * Whether an agent is still known. A token issued to an agent is valid
   * only while it is.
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

export default OauthClientFederatedCredentialModel;

// === Internal helpers

/** Credentials with their provider's issuer, for responses. */
function selectWithIssuer(database: Pick<typeof db, "select">) {
  return database
    .select({ credential: getTableColumns(table), issuer: providers.issuer })
    .from(table)
    .innerJoin(providers, eq(providers.id, table.providerId));
}

async function respond(
  tx: Transaction,
  row: SelectOauthClientFederatedCredential,
): Promise<OauthClientFederatedCredentialResponse> {
  const [provider] = await tx
    .select({ issuer: providers.issuer })
    .from(providers)
    .where(eq(providers.id, row.providerId));
  const counts = await agentCounts(tx, [row.id]);
  return toResponse(row, provider.issuer, counts.get(row.id) ?? 0);
}

/**
 * Why a credential that admits any agent cannot sit next to the
 * organization's others for the same provider, or null. A grant must match
 * exactly one, so two such credentials must each require a claim the other
 * requires with a different value. Serialized per provider, so two saves
 * cannot each pass the check and then both land.
 */
async function anyAgentConflict(
  tx: Transaction,
  params: {
    organizationId: string;
    fields: OauthClientFederatedCredentialFields;
    excludeId?: string;
  },
): Promise<string | null> {
  const { fields } = params;
  if (fields.admits !== "any_agent") return null;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`workload_any_agent:${params.organizationId}:${fields.providerId}`}, 0))`,
  );
  const others = await tx
    .select({ claimConditions: table.claimConditions })
    .from(table)
    .where(
      and(
        eq(table.organizationId, params.organizationId),
        eq(table.providerId, fields.providerId),
        eq(table.admits, "any_agent"),
        params.excludeId ? ne(table.id, params.excludeId) : undefined,
      ),
    );
  const overlapping = others.some(
    (other) => !disjoint(other.claimConditions, fields.claimConditions),
  );
  return overlapping
    ? "Another credential already admits this provider's agents, and a grant could match both. Give each a claim condition with the same claim and a different value."
    : null;
}

/** Whether no token can satisfy both sets of claim conditions. */
function disjoint(
  a: FederatedCredentialClaimConditions,
  b: FederatedCredentialClaimConditions,
): boolean {
  return Object.entries(a).some(
    ([claim, value]) => claim in b && b[claim] !== value,
  );
}

async function agentCounts(
  database: Pick<Transaction, "select">,
  credentialIds: string[],
): Promise<Map<string, number>> {
  if (credentialIds.length === 0) return new Map();
  const rows = await database
    .select({ credentialId: agentsTable.credentialId, value: count() })
    .from(agentsTable)
    .where(inArray(agentsTable.credentialId, credentialIds))
    .groupBy(agentsTable.credentialId);
  return new Map(rows.map((row) => [row.credentialId, row.value]));
}

function toResponse(
  row: SelectOauthClientFederatedCredential,
  issuer: string,
  agentCount: number,
): OauthClientFederatedCredentialResponse {
  return {
    id: row.id,
    oauthClientId: row.oauthClientId,
    name: row.name,
    providerId: row.providerId,
    issuer,
    admits: row.admits,
    audience: row.audience,
    subject: row.subject,
    claimConditions: row.claimConditions,
    maxAgents: row.maxAgents,
    agentCount,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function trustChanged(
  before: SelectOauthClientFederatedCredential,
  after: SelectOauthClientFederatedCredential,
): boolean {
  return (
    before.providerId !== after.providerId ||
    before.admits !== after.admits ||
    before.audience !== after.audience ||
    before.subject !== after.subject ||
    JSON.stringify(sortedEntries(before.claimConditions)) !==
      JSON.stringify(sortedEntries(after.claimConditions))
  );
}

function providerTrustChanged(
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

function sortedEntries(conditions: FederatedCredentialClaimConditions) {
  return Object.entries(conditions).sort(([a], [b]) => a.localeCompare(b));
}
