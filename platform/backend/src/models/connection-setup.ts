import { createHash, randomBytes } from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import {
  type ConnectionSetup,
  type ConnectionSetupResult,
  ConnectionSetupResultSchema,
  type InsertConnectionSetup,
} from "@/types";

/**
 * Setup tokens are connection-setup specific; deliberately distinct from
 * team-token and skill-share-link prefixes.
 * @public — exported for testability
 */
export const CONNECTION_SETUP_TOKEN_PREFIX = "archestra_con_";

/** Length of random bytes (24 → 32 url-safe base64 chars without padding). */
const TOKEN_RANDOM_BYTES = 24;

/** Display prefix length: prefix (14) + 8 random chars for UI distinguishability. */
const TOKEN_START_LENGTH = 22;

interface CreateConnectionSetupParams extends Omit<
  InsertConnectionSetup,
  "tokenHash" | "tokenStart"
> {
  skillIds?: string[];
  pluginIds?: string[];
}

class ConnectionSetupModel {
  static async create(params: CreateConnectionSetupParams): Promise<{
    setup: ConnectionSetup;
    rawToken: string;
  }> {
    const { skillIds = [], pluginIds = [], ...values } = params;

    const rawToken = generateRawToken();
    const tokenHash = hashToken(rawToken);
    const tokenStart = rawToken.slice(0, TOKEN_START_LENGTH);

    const setup = await withDbTransaction(async (tx) => {
      const [created] = await tx
        .insert(schema.connectionSetupsTable)
        .values({ ...values, tokenHash, tokenStart })
        .returning();

      const uniqueSkillIds = Array.from(new Set(skillIds));
      if (uniqueSkillIds.length > 0) {
        await tx.insert(schema.connectionSetupSkillsTable).values(
          uniqueSkillIds.map((skillId) => ({
            connectionSetupId: created.id,
            skillId,
          })),
        );
      }

      const uniquePluginIds = Array.from(new Set(pluginIds));
      if (uniquePluginIds.length > 0) {
        await tx.insert(schema.connectionSetupPluginsTable).values(
          uniquePluginIds.map((pluginId) => ({
            connectionSetupId: created.id,
            pluginId,
          })),
        );
      }

      return created;
    });

    return { setup: setup as ConnectionSetup, rawToken };
  }

  static async findById(id: string): Promise<ConnectionSetup | null> {
    const [setup] = await db
      .select()
      .from(schema.connectionSetupsTable)
      .where(eq(schema.connectionSetupsTable.id, id));
    return setup ?? null;
  }

  static async hasManagedPrimaryInstallation(params: {
    organizationId: string;
    userId: string;
    virtualApiKeyId: string;
  }): Promise<boolean> {
    const table = schema.connectionSetupsTable;
    const [installation] = await db
      .select({ id: table.id })
      .from(table)
      .innerJoin(
        schema.membersTable,
        and(
          eq(schema.membersTable.organizationId, table.organizationId),
          eq(schema.membersTable.userId, table.userId),
        ),
      )
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.userId, params.userId),
          eq(table.virtualApiKeyId, params.virtualApiKeyId),
          inArray(table.clientId, ["opencode", "kilo"]),
          eq(table.proxyAuth, "primary-providers"),
          isNotNull(table.llmProxyId),
          isNotNull(table.consumedAt),
          isNull(table.revokedAt),
        ),
      )
      .limit(1);
    return Boolean(installation);
  }

  /** Transfers an owned, unused render ticket to a browser-approved installer. */
  static async bindClientConnection(params: {
    setupId: string;
    userId: string;
    organizationId: string;
    clientId: ConnectionSetup["clientId"];
    platform: ConnectionSetup["platform"];
    tokenHash: string;
    tokenStart: string;
    expiresAt: Date;
    /** Machine the installer reported; null for installers that predate it. */
    deviceName?: string;
    /** A batch approval binds every app's setup in one transaction. */
    tx?: Transaction;
  }): Promise<boolean> {
    const table = schema.connectionSetupsTable;
    const [row] = await (params.tx ?? db)
      .update(table)
      .set({
        tokenHash: params.tokenHash,
        tokenStart: params.tokenStart,
        expiresAt: params.expiresAt,
        deviceName: params.deviceName ?? null,
      })
      .where(
        and(
          eq(table.id, params.setupId),
          eq(table.userId, params.userId),
          eq(table.organizationId, params.organizationId),
          eq(table.clientId, params.clientId),
          eq(table.platform, params.platform),
          isNull(table.consumedAt),
          gt(table.expiresAt, sql`now()`),
        ),
      )
      .returning({ id: table.id });
    return Boolean(row);
  }

  /**
   * Atomically claims an unconsumed, unexpired setup by raw token: sets
   * `consumedAt` and returns the row, or returns null if the token is
   * unknown, already consumed, or expired. Concurrent claims serialize on
   * the row — exactly one caller wins.
   *
   * Accepts an optional transaction; with one, a rollback un-consumes the
   * token. The script endpoint instead claims first (own statement) and
   * compensates with {@link unclaim} on failure, so its re-validation reads
   * observe any revocation committed before the claim.
   */
  static async claimByToken(params: {
    rawToken: string;
    tx?: Transaction;
  }): Promise<ConnectionSetup | null> {
    const [claimed] = await (params.tx ?? db)
      .update(schema.connectionSetupsTable)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(
            schema.connectionSetupsTable.tokenHash,
            hashToken(params.rawToken),
          ),
          isNull(schema.connectionSetupsTable.consumedAt),
          gt(schema.connectionSetupsTable.expiresAt, sql`now()`),
        ),
      )
      .returning();

    return (claimed as ConnectionSetup | undefined) ?? null;
  }

  /**
   * Compensating action for {@link claimByToken}: restores the token after a
   * post-claim failure (failed re-validation or render) so a server-side
   * error doesn't burn the one-time command. Expiry still applies — a later
   * claim re-checks `expiresAt`.
   */
  static async unclaim(id: string): Promise<void> {
    await db
      .update(schema.connectionSetupsTable)
      .set({ consumedAt: null })
      .where(eq(schema.connectionSetupsTable.id, id));
  }

  /** Existence probe so the script endpoint can pick 404 vs 410. */
  static async findByToken(rawToken: string): Promise<ConnectionSetup | null> {
    const [row] = await db
      .select()
      .from(schema.connectionSetupsTable)
      .where(eq(schema.connectionSetupsTable.tokenHash, hashToken(rawToken)))
      .limit(1);

    return (row as ConnectionSetup | undefined) ?? null;
  }

  static async getSkillIds(params: {
    connectionSetupId: string;
    tx?: Transaction;
  }): Promise<string[]> {
    const executor = params.tx ?? db;
    const rows = await executor
      .select({ skillId: schema.connectionSetupSkillsTable.skillId })
      .from(schema.connectionSetupSkillsTable)
      .where(
        eq(
          schema.connectionSetupSkillsTable.connectionSetupId,
          params.connectionSetupId,
        ),
      );

    return rows.map((row) => row.skillId);
  }

  static async getPluginIds(params: {
    connectionSetupId: string;
    tx?: Transaction;
  }): Promise<string[]> {
    const executor = params.tx ?? db;
    const rows = await executor
      .select({
        pluginId: schema.connectionSetupPluginsTable.pluginId,
      })
      .from(schema.connectionSetupPluginsTable)
      .where(
        eq(
          schema.connectionSetupPluginsTable.connectionSetupId,
          params.connectionSetupId,
        ),
      );
    return rows.map((row) => row.pluginId);
  }

  static async findBySkillShareLinkId(
    id: string,
  ): Promise<ConnectionSetup | null> {
    const [row] = await db
      .select()
      .from(schema.connectionSetupsTable)
      .where(eq(schema.connectionSetupsTable.skillShareLinkId, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * The bound setups among these ticket hashes whose ticket has not expired,
   * for the poll's recovery after a lost cache entry.
   */
  static async findBoundByTokenHashes(
    tokenHashes: string[],
  ): Promise<Array<Pick<ConnectionSetup, "tokenHash" | "expiresAt">>> {
    if (tokenHashes.length === 0) return [];
    const table = schema.connectionSetupsTable;
    return db
      .select({ tokenHash: table.tokenHash, expiresAt: table.expiresAt })
      .from(table)
      .where(
        and(
          inArray(table.tokenHash, tokenHashes),
          gt(table.expiresAt, sql`now()`),
        ),
      );
  }

  /** The unexpired setup rows bound to any of these ticket hashes. */
  static async findBoundRowsByTokenHashes(
    tokenHashes: string[],
  ): Promise<ConnectionSetup[]> {
    if (tokenHashes.length === 0) return [];
    const table = schema.connectionSetupsTable;
    const rows = await db
      .select()
      .from(table)
      .where(
        and(
          inArray(table.tokenHash, tokenHashes),
          gt(table.expiresAt, sql`now()`),
        ),
      );
    return rows as ConnectionSetup[];
  }

  /** Link an unredeemed setup to a CLI grant exactly once. */
  static async attachOAuthGrant(params: {
    id: string;
    grantId: string;
    tx: Transaction;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await params.tx
      .update(table)
      .set({ oauthGrantId: params.grantId })
      .where(
        and(
          eq(table.id, params.id),
          isNull(table.oauthGrantId),
          isNull(table.consumedAt),
          isNull(table.revokedAt),
          gt(table.expiresAt, sql`now()`),
        ),
      )
      .returning();
    return (row as ConnectionSetup | undefined) ?? null;
  }

  /**
   * A setup the server built for a CLI grant's own connect: it belongs to
   * the grant and counts as redeemed on `deviceName` at once, as a setup
   * whose approval the program redeemed does. Only a fresh setup: never
   * one with a grant, redeemed, revoked or expired.
   */
  static async adoptForGrant(params: {
    id: string;
    grantId: string;
    deviceName: string | null;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await db
      .update(table)
      .set({
        oauthGrantId: params.grantId,
        consumedAt: new Date(),
        deviceName: params.deviceName,
      })
      .where(
        and(
          eq(table.id, params.id),
          isNull(table.oauthGrantId),
          isNull(table.consumedAt),
          isNull(table.revokedAt),
          gt(table.expiresAt, sql`now()`),
        ),
      )
      .returning();
    return (row as ConnectionSetup | undefined) ?? null;
  }

  static async findByIdAndGrantId(params: {
    id: string;
    grantId: string;
    tx?: Transaction;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await (params.tx ?? db)
      .select()
      .from(table)
      .where(
        and(eq(table.id, params.id), eq(table.oauthGrantId, params.grantId)),
      )
      .limit(1);
    return (row as ConnectionSetup | undefined) ?? null;
  }

  static async findByGrantId(
    grantId: string,
    tx?: Transaction,
  ): Promise<ConnectionSetup[]> {
    const rows = await (tx ?? db)
      .select()
      .from(schema.connectionSetupsTable)
      .where(eq(schema.connectionSetupsTable.oauthGrantId, grantId));
    return rows as ConnectionSetup[];
  }

  /**
   * Every setup of one user that a CLI grant owns, in one organization,
   * newest first: revoked ones too, which still say which computer their
   * grant signed in on.
   */
  static async listOfGrantsForUser(params: {
    /** Only setups of this organization; with none, of every organization. */
    organizationId?: string;
    userId: string;
    tx?: Transaction;
  }): Promise<ConnectionSetup[]> {
    const table = schema.connectionSetupsTable;
    const rows = await (params.tx ?? db)
      .select()
      .from(table)
      .where(
        and(
          params.organizationId
            ? eq(table.organizationId, params.organizationId)
            : undefined,
          eq(table.userId, params.userId),
          isNotNull(table.oauthGrantId),
        ),
      )
      .orderBy(desc(table.createdAt));
    return rows as ConnectionSetup[];
  }

  /** Mark one setup revoked, keeping its original revocation time if present. */
  static async revokeById(params: {
    id: string;
    /** Who revokes it, when that is not the setup's own person. */
    revokedByUserId?: string;
    tx: Transaction;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await params.tx
      .update(table)
      .set({
        revokedAt: sql`coalesce(${table.revokedAt}, now())`,
        revokedByUserId: sql`case when ${table.revokedAt} is null then ${params.revokedByUserId ?? table.userId} else ${table.revokedByUserId} end`,
      })
      .where(eq(table.id, params.id))
      .returning();
    return (row as ConnectionSetup | undefined) ?? null;
  }

  /**
   * Extends an unredeemed, unrevoked ticket to ten minutes from now, but never
   * past an hour after its setup was created. Returns the new expiry, or null
   * when no such setup is younger than an hour.
   */
  static async extendTicket(tokenHash: string): Promise<Date | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await db
      .update(table)
      .set({
        expiresAt: sql`least(now() + interval '10 minutes', ${table.createdAt} + interval '60 minutes')`,
      })
      .where(
        and(
          eq(table.tokenHash, tokenHash),
          isNull(table.consumedAt),
          isNull(table.revokedAt),
          gt(table.createdAt, sql`now() - interval '60 minutes'`),
        ),
      )
      .returning({ expiresAt: table.expiresAt });
    return row?.expiresAt ?? null;
  }

  /** Stores a legacy cst hash for old setup rows and compatibility fixtures. */
  static async setRevokeTokenHash(params: {
    id: string;
    revokeTokenHash: string;
    tx: Transaction;
  }): Promise<void> {
    await params.tx
      .update(schema.connectionSetupsTable)
      .set({ revokeTokenHash: params.revokeTokenHash })
      .where(eq(schema.connectionSetupsTable.id, params.id));
  }

  /**
   * Legacy cst refresh: swaps the setup's cst hash from `from` to `to`, when
   * the setup is not revoked and has no CLI grant. `null`: another call got
   * the plan first, or the setup changed since it was read.
   */
  static async rotateRevokeTokenHash(params: {
    id: string;
    from: string;
    to: string;
    tx: Transaction;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await params.tx
      .update(table)
      .set({ revokeTokenHash: params.to })
      .where(
        and(
          eq(table.id, params.id),
          eq(table.revokeTokenHash, params.from),
          isNull(table.revokedAt),
          isNull(table.oauthGrantId),
        ),
      )
      .returning();
    return (row as ConnectionSetup | undefined) ?? null;
  }

  /**
   * Merges a report of the `archestra` program into the setup's stored
   * result: each field the report carries replaces the stored one, the others
   * stay. One statement, so two reports at once both land. A report that does
   * not fit the stored shape is left out, and the stored result stays.
   */
  static async mergeConnectResult(params: {
    id: string;
    report: ConnectionSetupResult;
    tx?: Transaction;
  }): Promise<void> {
    const parsed = ConnectionSetupResultSchema.safeParse(params.report);
    if (!parsed.success || Object.keys(parsed.data).length === 0) return;
    const report = parsed.data;
    const stored = schema.connectionSetupsTable.connectResult;
    await (params.tx ?? db)
      .update(schema.connectionSetupsTable)
      .set({
        connectResult: sql`(CASE WHEN jsonb_typeof(${stored}) = 'object' THEN ${stored} ELSE '{}'::jsonb END) || ${JSON.stringify(report)}::jsonb`,
      })
      .where(eq(schema.connectionSetupsTable.id, params.id));
  }

  static async findByRevokeTokenHash(
    revokeTokenHash: string,
  ): Promise<ConnectionSetup | null> {
    const [row] = await db
      .select()
      .from(schema.connectionSetupsTable)
      .where(eq(schema.connectionSetupsTable.revokeTokenHash, revokeTokenHash))
      .limit(1);
    return (row as ConnectionSetup | undefined) ?? null;
  }

  /**
   * Marks the setup of a revoke token disconnected, by its own user. A setup
   * that is already revoked keeps its time and who revoked it. Returns the
   * setup, or null for an unknown token.
   */
  static async revokeByRevokeTokenHash(params: {
    revokeTokenHash: string;
    tx: Transaction;
  }): Promise<ConnectionSetup | null> {
    const table = schema.connectionSetupsTable;
    const [row] = await params.tx
      .update(table)
      .set({
        revokedAt: sql`coalesce(${table.revokedAt}, now())`,
        revokedByUserId: sql`case when ${table.revokedAt} is null then ${table.userId} else ${table.revokedByUserId} end`,
      })
      .where(eq(table.revokeTokenHash, params.revokeTokenHash))
      .returning();
    return (row as ConnectionSetup | undefined) ?? null;
  }

  /** The user's setups among these ids, in their organization. */
  static async findOwned(params: {
    ids: string[];
    userId: string;
    organizationId: string;
  }): Promise<ConnectionSetup[]> {
    if (params.ids.length === 0) return [];
    const table = schema.connectionSetupsTable;
    const rows = await db
      .select()
      .from(table)
      .where(
        and(
          inArray(table.id, params.ids),
          eq(table.userId, params.userId),
          eq(table.organizationId, params.organizationId),
        ),
      );
    return rows as ConnectionSetup[];
  }

  /**
   * The user's latest redeemed, unrevoked setup of each client on one machine
   * (`deviceName` null: setups that recorded none).
   */
  static async findLatestRedeemed(params: {
    userId: string;
    organizationId: string;
    clientIds: ConnectionSetup["clientId"][];
    deviceName: string | null;
  }): Promise<ConnectionSetup[]> {
    if (params.clientIds.length === 0) return [];
    const table = schema.connectionSetupsTable;
    const rows = await db
      .selectDistinctOn([table.clientId])
      .from(table)
      .where(
        and(
          eq(table.userId, params.userId),
          eq(table.organizationId, params.organizationId),
          inArray(table.clientId, params.clientIds),
          params.deviceName === null
            ? isNull(table.deviceName)
            : eq(table.deviceName, params.deviceName),
          isNotNull(table.consumedAt),
          isNull(table.revokedAt),
        ),
      )
      .orderBy(table.clientId, desc(table.consumedAt));
    return rows as ConnectionSetup[];
  }

  /** Skill ids of several setups at once, by setup id. */
  static async getSkillIdsBySetup(
    setupIds: string[],
  ): Promise<Map<string, string[]>> {
    const byId = new Map<string, string[]>(setupIds.map((id) => [id, []]));
    if (setupIds.length === 0) return byId;
    const table = schema.connectionSetupSkillsTable;
    const rows = await db
      .select({ setupId: table.connectionSetupId, id: table.skillId })
      .from(table)
      .where(inArray(table.connectionSetupId, setupIds));
    for (const row of rows) byId.get(row.setupId)?.push(row.id);
    return byId;
  }

  /** Plugin ids of several setups at once, by setup id. */
  static async getPluginIdsBySetup(
    setupIds: string[],
  ): Promise<Map<string, string[]>> {
    const byId = new Map<string, string[]>(setupIds.map((id) => [id, []]));
    if (setupIds.length === 0) return byId;
    const table = schema.connectionSetupPluginsTable;
    const rows = await db
      .select({ setupId: table.connectionSetupId, id: table.pluginId })
      .from(table)
      .where(inArray(table.connectionSetupId, setupIds));
    for (const row of rows) byId.get(row.setupId)?.push(row.id);
    return byId;
  }

  /** Records the lazily-created share link on the setup row (audit/revocation). */
  static async attachSkillShareLink(params: {
    connectionSetupId: string;
    skillShareLinkId: string;
    tx: Transaction;
  }): Promise<void> {
    await params.tx
      .update(schema.connectionSetupsTable)
      .set({ skillShareLinkId: params.skillShareLinkId })
      .where(eq(schema.connectionSetupsTable.id, params.connectionSetupId));
  }
}

export default ConnectionSetupModel;

// ===================================================================
// Internal helpers
// ===================================================================

function generateRawToken(): string {
  const random = randomBytes(TOKEN_RANDOM_BYTES).toString("base64url");
  return `${CONNECTION_SETUP_TOKEN_PREFIX}${random}`;
}

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}
