import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import McpServerModel from "@/models/mcp-server";
import { secretManager } from "@/secrets-manager";
import type { InternalMcpCatalog, McpServer } from "@/types";

/** The host's OAuth refresh, which this layer cannot import. */
export type RefreshGrant = (params: {
  secretId: string;
  catalogId: string;
  staleAccessToken: string;
  context: { installationId: string; organizationId: string };
}) => Promise<{ ok: boolean }>;

/**
 * The member's own key for an MCP server: what their personal connection to it
 * signs in with. Null when they have no connection of their own that works. A
 * team's or a service account's connection never stands in for theirs.
 */
export async function personalCredential(params: {
  organizationId: string;
  catalogId: string;
  userId: string;
  refreshGrant?: RefreshGrant;
}): Promise<string | null> {
  const { catalogId, organizationId, refreshGrant } = params;
  const [connection, catalog] = await Promise.all([
    personalConnection(params),
    InternalMcpCatalogModel.findById(catalogId),
  ]);
  if (
    !catalog ||
    !connection?.secretId ||
    connection.reinstallRequired ||
    connection.oauthRefreshError
  )
    return null;
  const { secretId } = connection;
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
  // A grant that cannot be renewed may be the provider's outage, so it is a
  // failed lookup and not a member without a connection.
  if (!outcome?.ok) throw new Error("the member's grant could not be renewed");
  return connectionKey(catalog, await storedSecret(secretId));
}

/** The member's one connection of their own to an MCP server. Two name none. */
export async function personalConnection(params: {
  catalogId: string;
  userId: string;
}): Promise<McpServer | null> {
  const personal = await McpServerModel.getUserPersonalServersForCatalog(
    params.userId,
    params.catalogId,
  );
  const [connection, ...others] = personal.filter(
    (server) => !server.teamId && !server.createdByServiceAccountId,
  );
  return connection && others.length === 0 ? connection : null;
}

// === Internal ===

const EXPIRY_MARGIN_MS = 60_000;

async function storedSecret(
  secretId: string,
): Promise<Record<string, unknown>> {
  const stored = await secretManager().getSecret(secretId, { skipCache: true });
  return stored?.secret ?? {};
}

/**
 * The key inside a connection's stored values: its sign-in token, or the one
 * secret the member typed when they connected. Two such secrets name no key.
 */
function connectionKey(
  catalog: InternalMcpCatalog,
  secret: Record<string, unknown>,
): string | null {
  const valueOf = (name: string) => {
    const value = secret[name];
    return typeof value === "string" && value !== "" ? value : null;
  };
  const token =
    valueOf("access_token") ??
    // The whole Authorization header, as the member typed it.
    valueOf("raw_access_token")?.replace(/^Bearer\s+/i, "");
  if (token) return token;
  const typed = [
    ...Object.entries(catalog.userConfig ?? {}).flatMap(([name, field]) =>
      field.sensitive && field.promptOnInstallation !== false ? [name] : [],
    ),
    ...(catalog.localConfig?.environment ?? []).flatMap((entry) =>
      entry.type === "secret" && entry.promptOnInstallation ? [entry.key] : [],
    ),
  ].flatMap((name) => valueOf(name) ?? []);
  return typed.length === 1 ? (typed[0] ?? null) : null;
}
