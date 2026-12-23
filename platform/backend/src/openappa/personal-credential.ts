import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import McpServerModel from "@/models/mcp-server";
import { secretManager } from "@/secrets-manager";
import {
  type OAuthRefreshOutcome,
  refreshFailureToServerFields,
} from "@/services/oauth-refresh-classification";
import type { InternalMcpCatalog, McpServer } from "@/types";

/** The host's OAuth refresh, which this layer cannot import. */
export type RefreshGrant = (params: {
  secretId: string;
  catalogId: string;
  staleAccessToken: string;
  context: { installationId: string; organizationId: string };
}) => Promise<OAuthRefreshOutcome>;

export type PersonalCredential =
  | { kind: "key"; key: string }
  /** They have no connection of their own, and connecting makes one. */
  | { kind: "not_connected" }
  /** Their own connection no longer signs in, and connecting again renews it. */
  | { kind: "expired" }
  /** Connecting again would not help: the server's setup gives no one key. */
  | { kind: "unusable"; reason: string };

/**
 * The member's own key for an MCP server: what their personal connection to it
 * signs in with. A team's or a service account's connection never stands in
 * for theirs, and neither does a value the server gives everyone.
 */
export async function personalCredential(params: {
  organizationId: string;
  catalogId: string;
  userId: string;
  refreshGrant?: RefreshGrant;
}): Promise<PersonalCredential> {
  const { catalogId, organizationId, refreshGrant } = params;
  const [connections, catalog] = await Promise.all([
    personalConnections(params),
    InternalMcpCatalogModel.findById(catalogId),
  ]);
  const [connection, ...others] = connections;
  if (!catalog || !connection) return { kind: "not_connected" };
  if (others.length > 0)
    return unusable("the person has more than one connection to this server");
  if (catalog.oauthConfig?.grant_type === "client_credentials")
    return unusable("the server signs in as an application, not as a person");
  if (connection.reinstallRequired || connection.oauthRefreshError)
    return { kind: "expired" };
  const { secretId } = connection;
  if (!secretId) return unusable("the person's connection stores no key");
  const secret = await storedSecret(secretId);
  const { access_token: accessToken, expires_at: expiresAt } = secret;
  if (
    typeof accessToken !== "string" ||
    typeof expiresAt !== "number" ||
    expiresAt > Date.now() + EXPIRY_MARGIN_MS
  )
    return connectionKey(catalog, secret);
  const outcome = await refreshGrant?.({
    secretId,
    catalogId,
    staleAccessToken: accessToken,
    context: { installationId: connection.id, organizationId },
  });
  if (!outcome?.ok) {
    // Only the provider's refusal ends the grant. The call it stops never
    // reaches the MCP client, so the connection's fault is recorded here.
    const failure = outcome && refreshFailureToServerFields(outcome);
    if (!failure) throw new Error("the member's grant could not be renewed");
    await McpServerModel.recordOAuthRefreshFailure(connection.id, failure);
    return { kind: "expired" };
  }
  return connectionKey(catalog, await storedSecret(secretId));
}

/** The member's own connections to an MCP server. A battery's check needs exactly one. */
export async function personalConnections(params: {
  catalogId: string;
  userId: string;
}): Promise<McpServer[]> {
  const personal = await McpServerModel.getUserPersonalServersForCatalog(
    params.userId,
    params.catalogId,
  );
  return personal.filter(
    (server) => !server.teamId && !server.createdByServiceAccountId,
  );
}

// === Internal ===

const EXPIRY_MARGIN_MS = 60_000;

const unusable = (reason: string): PersonalCredential => ({
  kind: "unusable",
  reason,
});

async function storedSecret(
  secretId: string,
): Promise<Record<string, unknown>> {
  const stored = await secretManager().getSecret(secretId, { skipCache: true });
  return stored?.secret ?? {};
}

/**
 * The key inside a connection's stored values: its sign-in token, or the one
 * secret the member typed when they connected. A field the server fills in for
 * everyone is stored beside them and is nobody's own.
 */
function connectionKey(
  catalog: InternalMcpCatalog,
  secret: Record<string, unknown>,
): PersonalCredential {
  const valueOf = (name: string) => {
    if (catalog.userConfig?.[name]?.promptOnInstallation === false) return null;
    const value = secret[name];
    return typeof value === "string" && value !== "" ? value : null;
  };
  const token =
    valueOf("access_token") ??
    // The whole Authorization header, as the member typed it.
    valueOf("raw_access_token")?.replace(/^Bearer\s+/i, "");
  if (token) return { kind: "key", key: token };
  const typed = [
    ...Object.entries(catalog.userConfig ?? {}).flatMap(([name, field]) =>
      field.sensitive ? [name] : [],
    ),
    ...(catalog.localConfig?.environment ?? []).flatMap((entry) =>
      entry.type === "secret" && entry.promptOnInstallation ? [entry.key] : [],
    ),
  ].flatMap((name) => valueOf(name) ?? []);
  const [key, ...more] = typed;
  if (!key) return unusable("the person's connection stores no key");
  return more.length > 0
    ? unusable("the server asks each person for more than one secret")
    : { kind: "key", key };
}
