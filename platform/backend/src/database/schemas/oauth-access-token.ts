import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import oauthClient from "./oauth-client";
import oauthClientFederatedCredentialsTable from "./oauth-client-federated-credential";
import oauthRefreshToken from "./oauth-refresh-token";
import session from "./session";
import usersTable from "./user";

const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    referenceId: text("reference_id"),
    /**
     * The federated credential a client credentials token was issued through,
     * when the client authenticated with a workload OIDC token instead of its
     * secret. Deleting or narrowing that credential revokes these tokens.
     */
    federatedCredentialId: uuid("federated_credential_id").references(
      () => oauthClientFederatedCredentialsTable.id,
      { onDelete: "cascade" },
    ),
    /**
     * The `oauth_client_workload_agents.id` a token was issued to through a
     * Workload Authorization Grant. Such a token is valid only while that
     * agent is still known, so forgetting the agent, or deleting or narrowing
     * its provider, revokes it. Not a foreign key: a cascade would scan this
     * table once per agent removed; the model deletes these tokens in one
     * statement instead.
     */
    workloadAgentId: uuid("workload_agent_id"),
    /**
     * The one MCP gateway a client's token may be used at, when the grant
     * named it as its `resource`. Null leaves the token valid at every
     * gateway the client is allowed on.
     */
    boundGatewayId: uuid("bound_gateway_id"),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    scopes: text("scopes").array(),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    revoked: timestamp("revoked"),
    confirmation: jsonb("confirmation"),
  },
  (table) => [
    // The Connect page lists the clients a user holds tokens for.
    index("oauth_access_token_user_id_idx").on(table.userId),
    // Better Auth revokes every token issued from a replayed authorization code.
    index("oauth_access_token_authorization_code_id_idx").on(
      table.authorizationCodeId,
    ),
  ],
);

export default oauthAccessToken;
