import {
  isOAuthRecognisedClient,
  OAUTH_AGENTS,
  OAUTH_RECOGNISED_CLIENT_IDS,
  type OAuthAgentId,
  type OAuthAgentIdentity,
} from "@archestra/shared/connection-setup";

interface OAuthClientIdentity {
  clientId: string;
  name: string | null;
  redirectUris: string[];
}

/**
 * Whether an OAuth client (the gateway's `oauth_client` row) belongs to a
 * Connect client listed in {@link OAUTH_AGENTS}; any other id returns false.
 * @public — exported for testability
 */
export function isOAuthClientForConnectClient(
  clientId: string,
  oauthClient: OAuthClientIdentity,
): boolean {
  if (clientId === "chatgpt") clientId = "codex";
  return (
    isOAuthRecognisedClient(clientId) &&
    OAUTH_AGENTS[clientId].identities.some((identity) =>
      matchesIdentity(identity, oauthClient),
    )
  );
}

/** The Connect client an OAuth client belongs to, if any. */
export function connectClientForOAuthClient(
  oauthClient: OAuthClientIdentity,
): OAuthAgentId | null {
  return (
    OAUTH_RECOGNISED_CLIENT_IDS.find((id) =>
      isOAuthClientForConnectClient(id, oauthClient),
    ) ?? null
  );
}

function matchesIdentity(
  identity: OAuthAgentIdentity,
  oauthClient: OAuthClientIdentity,
): boolean {
  return (
    (identity.clientId === undefined ||
      oauthClient.clientId === identity.clientId) &&
    (identity.clientIdPattern === undefined ||
      new RegExp(identity.clientIdPattern).test(oauthClient.clientId)) &&
    (identity.clientNamePattern === undefined ||
      new RegExp(identity.clientNamePattern).test(oauthClient.name ?? "")) &&
    (identity.redirectUri === undefined ||
      oauthClient.redirectUris.includes(identity.redirectUri))
  );
}
