import { sql } from "drizzle-orm";
import {
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

const oauthClient = pgTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    name: text("name"),
    /**
     * A digest of the organization and the name's comparison key, written by
     * saves of managed clients that ran the name check. See
     * models/_shared/name-claim.ts.
     */
    nameKey: text("name_key"),
    /** The exact name `nameKey` was computed from. The claim counts only while this equals `name`. */
    nameKeySource: text("name_key_source"),
    icon: text("icon"),
    uri: text("uri"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    userId: text("user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    serviceAccountId: uuid("service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "cascade" },
    ),
    referenceId: text("reference_id"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    public: boolean("public"),
    type: text("type"),
    requirePKCE: boolean("require_pkce"),
    clientDiscoveryId: text("client_discovery_id"),
    clientCredentialsScopes: text("client_credentials_scopes")
      .array()
      .default([]),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean(
      "backchannel_logout_session_required",
    ),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    // Two saves that both ran the name check cannot both hold one name. The
    // organization is part of the digest: it lives in `metadata`.
    uniqueIndex("oauth_client_name_key_uidx")
      .on(table.nameKey)
      .where(sql`${table.nameKeySource} = ${table.name}`),
  ],
);

export default oauthClient;
