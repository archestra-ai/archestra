import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAUTH_SCOPES,
  OFFLINE_ACCESS_OAUTH_SCOPE,
} from "@archestra/shared";
import { and, eq, gt, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import type { CimdUpsertData } from "@/types";

class OAuthClientModel {
  /**
   * Find a client by OAuth client_id.
   */
  static async findByClientId(clientId: string) {
    const [client] = await db
      .select()
      .from(schema.oauthClientsTable)
      .where(eq(schema.oauthClientsTable.clientId, clientId))
      .limit(1);
    return client ?? null;
  }

  /**
   * OAuth clients the user holds an access or refresh token for, with when
   * the first and latest of those tokens were issued. Listing and revoking a
   * connected client both read these rows.
   */
  static async listWithUserTokens(params: {
    userId: string;
    /** Only tokens that have not expired, for listing; revoking reads all. */
    activeOnly?: boolean;
    tx?: Transaction;
  }) {
    const conn = params.tx ?? db;
    const access = schema.oauthAccessTokensTable;
    const refresh = schema.oauthRefreshTokensTable;
    const clients = schema.oauthClientsTable;
    const consents = schema.oauthConsentsTable;
    const issued = conn
      .select({ clientId: access.clientId, createdAt: access.createdAt })
      .from(access)
      .where(
        and(
          eq(access.userId, params.userId),
          params.activeOnly ? gt(access.expiresAt, new Date()) : undefined,
        ),
      )
      .unionAll(
        conn
          .select({ clientId: refresh.clientId, createdAt: refresh.createdAt })
          .from(refresh)
          .where(
            and(
              eq(refresh.userId, params.userId),
              params.activeOnly ? gt(refresh.expiresAt, new Date()) : undefined,
            ),
          ),
      )
      .as("issued");
    return conn
      .select({
        clientId: clients.clientId,
        name: clients.name,
        redirectUris: clients.redirectUris,
        // Grouped over at least one token row, so never null.
        firstIssuedAt: sql<Date>`min(${issued.createdAt})`.mapWith(
          access.createdAt,
        ),
        lastIssuedAt: sql<Date>`max(${issued.createdAt})`.mapWith(
          access.createdAt,
        ),
        /** When the user consented to this client: its first sign-in. */
        consentedAt: sql<Date | null>`(
          SELECT min(${consents.createdAt}) FROM ${consents}
          WHERE ${consents.clientId} = ${clients.clientId}
            AND ${consents.userId} = ${params.userId}
        )`.mapWith(access.createdAt),
      })
      .from(issued)
      .innerJoin(clients, eq(issued.clientId, clients.clientId))
      .groupBy(clients.clientId, clients.name, clients.redirectUris);
  }

  /**
   * The lock that a user's grant for one client takes as it ends
   * ({@link revokeUserGrant}), and the token endpoint as it issues that
   * client's tokens to the user outside better-auth or checks what
   * better-auth issued: a writer that holds it commits first, so the end
   * deletes what it wrote; one that waits finds its source token gone.
   */
  static async lockUserGrant(params: {
    clientId: string;
    userId: string;
    tx: Transaction;
  }): Promise<void> {
    await params.tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`oauth_client_user:${params.clientId}:${params.userId}`}, 0))`,
    );
  }

  /**
   * Revoke a user's whole grant for one client: access tokens, refresh tokens
   * and consent. Without the consent row the client cannot sign the user back
   * in silently; the next authorization asks again.
   */
  static async revokeUserGrant(params: {
    clientId: string;
    userId: string;
    tx: Transaction;
  }): Promise<{ tokens: number; consents: number }> {
    const { clientId, userId, tx } = params;
    await OAuthClientModel.lockUserGrant({ clientId, userId, tx });
    const access = schema.oauthAccessTokensTable;
    const refresh = schema.oauthRefreshTokensTable;
    const consent = schema.oauthConsentsTable;
    // Access rows first: their refresh_id FK is ON DELETE SET NULL.
    const accessRows = await tx
      .delete(access)
      .where(and(eq(access.clientId, clientId), eq(access.userId, userId)))
      .returning({ id: access.id });
    const refreshRows = await tx
      .delete(refresh)
      .where(and(eq(refresh.clientId, clientId), eq(refresh.userId, userId)))
      .returning({ id: refresh.id });
    const consentRows = await tx
      .delete(consent)
      .where(and(eq(consent.clientId, clientId), eq(consent.userId, userId)))
      .returning({ id: consent.id });
    return {
      tokens: accessRows.length + refreshRows.length,
      consents: consentRows.length,
    };
  }

  /**
   * Get the client name by OAuth client_id (the public-facing identifier).
   * Returns null if client not found or has no name.
   */
  static async getNameByClientId(clientId: string): Promise<string | null> {
    const [client] = await db
      .select({ name: schema.oauthClientsTable.name })
      .from(schema.oauthClientsTable)
      .where(eq(schema.oauthClientsTable.clientId, clientId))
      .limit(1);
    return client?.name ?? null;
  }

  /**
   * Check if a client exists by client_id.
   */
  static async existsByClientId(clientId: string): Promise<boolean> {
    const [client] = await db
      .select({ id: schema.oauthClientsTable.id })
      .from(schema.oauthClientsTable)
      .where(eq(schema.oauthClientsTable.clientId, clientId))
      .limit(1);
    return !!client;
  }

  /**
   * Append a redirect URI to a client's redirect_uris if not already present.
   * Used by the loopback port relaxation logic (RFC 8252 Section 7.3).
   */
  static async addRedirectUri(
    clientId: string,
    redirectUri: string,
  ): Promise<void> {
    await db
      .update(schema.oauthClientsTable)
      .set({
        redirectUris: sql`array_append(${schema.oauthClientsTable.redirectUris}, ${redirectUri})`,
      })
      .where(
        and(
          eq(schema.oauthClientsTable.clientId, clientId),
          sql`NOT (${schema.oauthClientsTable.redirectUris} @> ARRAY[${redirectUri}]::text[])`,
        ),
      );
  }

  /**
   * Register `offline_access` on a client that asks for it at authorize but
   * registered only a narrower scope (e.g. Claude Desktop registers "mcp" yet
   * requests offline_access to obtain a refresh token). The OAuth provider
   * validates authorize-time scopes against the client's *stored* scopes, so a
   * refresh-capable client missing offline_access fails with `invalid_scope`.
   *
   * Idempotent and atomic: only updates clients that registered the
   * `refresh_token` grant and don't already carry the scope. Self-heals clients
   * registered before offline_access was added at DCR time.
   */
  static async ensureOfflineAccessScope(clientId: string): Promise<void> {
    await db
      .update(schema.oauthClientsTable)
      .set({
        scopes: sql`array_append(coalesce(${schema.oauthClientsTable.scopes}, ARRAY[]::text[]), ${OFFLINE_ACCESS_OAUTH_SCOPE})`,
      })
      .where(
        and(
          eq(schema.oauthClientsTable.clientId, clientId),
          sql`coalesce(${schema.oauthClientsTable.grantTypes}, ARRAY[]::text[]) @> ARRAY['refresh_token']::text[]`,
          sql`NOT (coalesce(${schema.oauthClientsTable.scopes}, ARRAY[]::text[]) @> ARRAY[${OFFLINE_ACCESS_OAUTH_SCOPE}]::text[])`,
        ),
      );
  }

  /**
   * Insert, once, a client that owns tokens the platform issues itself. It is
   * disabled, has no secret to authenticate with, no redirect URI and no
   * grant type, so no OAuth flow can run as it. Concurrent callers are safe.
   */
  static async ensurePlatformIssuedClient(params: {
    id: string;
    clientId: string;
    name: string;
  }): Promise<void> {
    await db
      .insert(schema.oauthClientsTable)
      .values({
        id: params.id,
        clientId: params.clientId,
        name: params.name,
        clientSecret: null,
        redirectUris: [],
        grantTypes: [],
        responseTypes: [],
        scopes: ["mcp"],
        tokenEndpointAuthMethod: "client_secret_post",
        public: false,
        disabled: true,
      })
      .onConflictDoNothing({ target: schema.oauthClientsTable.clientId });
  }

  /** Insert the public first-party CLI client once. */
  static async ensureArchestraCliClient(): Promise<void> {
    await db
      .insert(schema.oauthClientsTable)
      .values({
        id: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
        clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
        // white-label-ok: the first-party client of the `archestra` program, which keeps its name in every deployment
        name: "Archestra CLI",
        clientSecret: null,
        redirectUris: [],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: [],
        scopes: [
          CONNECT_OAUTH_SCOPE,
          MCP_GATEWAY_OAUTH_SCOPE,
          LLM_PROXY_OAUTH_SCOPE,
          OFFLINE_ACCESS_OAUTH_SCOPE,
        ],
        tokenEndpointAuthMethod: "none",
        public: true,
        disabled: false,
        skipConsent: true,
        requirePKCE: true,
      })
      .onConflictDoNothing({ target: schema.oauthClientsTable.clientId });
  }

  /** Remove the first-party-only scope from a dynamically registered client. */
  static async removeConnectScope(clientId: string): Promise<string[]> {
    const client = await OAuthClientModel.findByClientId(clientId);
    const scopes = (client?.scopes ?? [...OAUTH_SCOPES]).filter(
      (scope) => scope !== CONNECT_OAUTH_SCOPE,
    );
    await db
      .update(schema.oauthClientsTable)
      .set({ scopes })
      .where(eq(schema.oauthClientsTable.clientId, clientId));
    return scopes;
  }

  /**
   * Atomically insert or update an OAuth client from a CIMD document.
   * Uses onConflictDoUpdate on the unique clientId column to avoid
   * race conditions between concurrent requests.
   */
  static async upsertFromCimd(data: CimdUpsertData): Promise<void> {
    const updateFields = {
      name: data.name,
      redirectUris: data.redirectUris,
      grantTypes: data.grantTypes,
      responseTypes: data.responseTypes,
      // Persist scopes so the OAuth provider's authorize-time scope check has a
      // non-null set to validate against. A null scopes column lets the provider
      // fall back to its full configured scope list — but `ensureOfflineAccessScope`
      // later turns that null into a partial array (e.g. ['offline_access']),
      // which then rejects the `mcp` scope. Storing scopes here keeps `mcp` in the
      // client's set.
      scopes: data.scopes,
      tokenEndpointAuthMethod: data.tokenEndpointAuthMethod,
      public: data.isPublic,
      metadata: data.metadata,
      contacts: data.contacts,
      uri: data.uri,
      policy: data.policy,
      tos: data.tos,
      softwareId: data.softwareId,
      softwareVersion: data.softwareVersion,
    };

    await db
      .insert(schema.oauthClientsTable)
      .values({
        id: data.id,
        clientId: data.clientId,
        ...updateFields,
      })
      .onConflictDoUpdate({
        target: schema.oauthClientsTable.clientId,
        set: updateFields,
      });
  }
}

export default OAuthClientModel;
