import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";

class OAuthRefreshTokenModel {
  /**
   * Hash a raw refresh token for lookup. better-auth stores refresh tokens the
   * same way it stores access tokens: SHA-256, base64url, no padding.
   */
  static hashTokenForLookup(refreshToken: string): string {
    // codeql[js/insufficient-password-hash] This hashes a high-entropy OAuth refresh token for lookup, not a user password.
    return createHash("sha256").update(refreshToken).digest("base64url");
  }

  /**
   * Read a refresh token's resource binding. The shareable-App connector mint
   * reads this on a `refresh_token` grant so a refreshed access token inherits
   * the audience even when the client omits the `resource` parameter.
   */
  static async getById(id: string) {
    const [row] = await db
      .select({
        id: schema.oauthRefreshTokensTable.id,
        referenceId: schema.oauthRefreshTokensTable.referenceId,
      })
      .from(schema.oauthRefreshTokensTable)
      .where(eq(schema.oauthRefreshTokensTable.id, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * Find a refresh token by its hashed value.
   */
  static async getByTokenHash(tokenHash: string, tx?: Transaction) {
    const [row] = await (tx ?? db)
      .select()
      .from(schema.oauthRefreshTokensTable)
      .where(eq(schema.oauthRefreshTokensTable.token, tokenHash))
      .limit(1);
    return row ?? null;
  }

  /**
   * Create a refresh token row (used by the token-endpoint replay shield when
   * it re-issues a rotated pair inside the reuse grace window).
   */
  static async create(params: {
    tokenHash: string;
    clientId: string;
    userId: string;
    sessionId?: string | null;
    referenceId?: string | null;
    authTime?: Date | null;
    scopes: string[];
    expiresAt: Date;
    grantId?: string | null;
    tx?: Transaction;
  }) {
    const [row] = await (params.tx ?? db)
      .insert(schema.oauthRefreshTokensTable)
      .values({
        id: crypto.randomUUID(),
        token: params.tokenHash,
        clientId: params.clientId,
        userId: params.userId,
        sessionId: params.sessionId ?? null,
        referenceId: params.referenceId ?? null,
        authTime: params.authTime ?? null,
        scopes: params.scopes,
        expiresAt: params.expiresAt,
        authorizationCodeId: params.grantId ?? null,
        createdAt: new Date(),
      })
      .returning();
    return row;
  }

  /** Delete every refresh row in a CLI grant's stable lineage. */
  /**
   * The one lock that every writer of a grant's tokens takes, and its
   * revocation: a writer that holds it commits first, so the revocation's
   * deletes see what it wrote; one that waits finds its source token gone.
   */
  static async lockGrant(params: {
    grantId: string;
    tx: Transaction;
  }): Promise<void> {
    await params.tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`oauth_grant:${params.grantId}`}, 0))`,
    );
  }

  /**
   * Serialises the ends of one user's app sign-ins, so each sees whether the
   * others are still live. Taken after the grant's own lock.
   */
  static async lockUserGrantEnds(params: {
    userId: string;
    tx: Transaction;
  }): Promise<void> {
    await params.tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`oauth_grant_ends:${params.userId}`}, 0))`,
    );
  }

  /** `false`: the refresh token `id` is gone. */
  static async existsById(params: {
    id: string;
    tx: Transaction;
  }): Promise<boolean> {
    const rows = await params.tx
      .select({ id: schema.oauthRefreshTokensTable.id })
      .from(schema.oauthRefreshTokensTable)
      .where(eq(schema.oauthRefreshTokensTable.id, params.id));
    return rows.length > 0;
  }

  /**
   * Revokes the refresh token `id` as rotated. `false`: it is gone, or was
   * revoked already.
   */
  static async revokeIfActive(params: {
    id: string;
    tx: Transaction;
  }): Promise<boolean> {
    const now = new Date();
    const rows = await params.tx
      .update(schema.oauthRefreshTokensTable)
      .set({ revoked: now, rotatedAt: now })
      .where(
        and(
          eq(schema.oauthRefreshTokensTable.id, params.id),
          isNull(schema.oauthRefreshTokensTable.revoked),
        ),
      )
      .returning({ id: schema.oauthRefreshTokensTable.id });
    return rows.length > 0;
  }

  static async deleteByGrantId(params: {
    grantId: string;
    tx?: Transaction;
  }): Promise<number> {
    const rows = await (params.tx ?? db)
      .delete(schema.oauthRefreshTokensTable)
      .where(
        eq(schema.oauthRefreshTokensTable.authorizationCodeId, params.grantId),
      )
      .returning({ id: schema.oauthRefreshTokensTable.id });
    return rows.length;
  }

  /**
   * The grants of one OAuth client that a user holds: each has a refresh
   * token that is not revoked and has not expired. `lastIssuedAt`: when a
   * token of the grant was last issued, which the client asks for while it
   * is in use.
   */
  static async listLiveGrants(params: {
    clientId: string;
    userId: string;
    tx?: Transaction;
  }): Promise<Array<{ grantId: string; lastIssuedAt: Date }>> {
    const conn = params.tx ?? db;
    const refresh = schema.oauthRefreshTokensTable;
    const access = schema.oauthAccessTokensTable;
    const live = await conn
      .select({
        grantId: refresh.authorizationCodeId,
        lastIssuedAt: sql<Date>`max(${refresh.createdAt})`.mapWith(
          refresh.createdAt,
        ),
      })
      .from(refresh)
      .where(
        and(
          eq(refresh.clientId, params.clientId),
          eq(refresh.userId, params.userId),
          isNotNull(refresh.authorizationCodeId),
          isNull(refresh.revoked),
          gt(refresh.expiresAt, new Date()),
        ),
      )
      .groupBy(refresh.authorizationCodeId);
    const grants = new Map<string, Date>();
    for (const row of live) {
      if (row.grantId) grants.set(row.grantId, row.lastIssuedAt);
    }
    if (grants.size === 0) return [];
    // An agent's gateway and LLM proxy tokens are access tokens of the grant
    // with no refresh token of their own.
    const used = await conn
      .select({
        grantId: access.authorizationCodeId,
        lastIssuedAt: sql<Date>`max(${access.createdAt})`.mapWith(
          access.createdAt,
        ),
      })
      .from(access)
      .where(
        and(
          eq(access.clientId, params.clientId),
          eq(access.userId, params.userId),
          inArray(access.authorizationCodeId, [...grants.keys()]),
        ),
      )
      .groupBy(access.authorizationCodeId);
    for (const row of used) {
      const known = row.grantId ? grants.get(row.grantId) : undefined;
      if (row.grantId && known && row.lastIssuedAt > known) {
        grants.set(row.grantId, row.lastIssuedAt);
      }
    }
    return [...grants].map(([grantId, lastIssuedAt]) => ({
      grantId,
      lastIssuedAt,
    }));
  }

  /**
   * List refresh token rows for a (client, user) pair, optionally narrowed to
   * one grant lineage by referenceId or sessionId.
   */
  static async listByClientAndUser(params: {
    clientId: string;
    userId: string;
    referenceId?: string;
    sessionId?: string;
  }) {
    const conditions = [
      eq(schema.oauthRefreshTokensTable.clientId, params.clientId),
      eq(schema.oauthRefreshTokensTable.userId, params.userId),
    ];
    if (params.referenceId !== undefined) {
      conditions.push(
        eq(schema.oauthRefreshTokensTable.referenceId, params.referenceId),
      );
    }
    if (params.sessionId !== undefined) {
      conditions.push(
        eq(schema.oauthRefreshTokensTable.sessionId, params.sessionId),
      );
    }
    return db
      .select({
        id: schema.oauthRefreshTokensTable.id,
      })
      .from(schema.oauthRefreshTokensTable)
      .where(and(...conditions));
  }

  /**
   * Delete refresh token rows by id. Returns the number of rows removed.
   */
  static async deleteByIds(ids: string[], tx?: Transaction): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    const rows = await (tx ?? db)
      .delete(schema.oauthRefreshTokensTable)
      .where(inArray(schema.oauthRefreshTokensTable.id, ids))
      .returning({ id: schema.oauthRefreshTokensTable.id });
    return rows.length;
  }

  /**
   * Bind a refresh token to a resource audience while it is still unbound, so a
   * later refresh that omits `resource` can carry the binding forward. The
   * `IS NULL` guard keeps this a one-shot write that never overwrites a binding
   * another issuer set.
   */
  static async bindReferenceIdByIdWhenUnbound(params: {
    id: string;
    referenceId: string;
  }) {
    const [row] = await db
      .update(schema.oauthRefreshTokensTable)
      .set({ referenceId: params.referenceId })
      .where(
        and(
          eq(schema.oauthRefreshTokensTable.id, params.id),
          isNull(schema.oauthRefreshTokensTable.referenceId),
        ),
      )
      .returning();
    return row ?? null;
  }
}

export default OAuthRefreshTokenModel;
