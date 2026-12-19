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
  clientId = oauthAgentIdOf(clientId);
  return (
    isOAuthRecognisedClient(clientId) &&
    OAUTH_AGENTS[clientId].identities.some((identity) =>
      matchesIdentity(identity, oauthClient),
    )
  );
}

/** The agent a Connect client signs in to the gateway as: ChatGPT as Codex. */
export function oauthAgentIdOf(clientId: string): string {
  return clientId === "chatgpt" ? "codex" : clientId;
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

/**
 * Whether an OAuth client is a hosted connector of an agent (claude.ai's,
 * from the web, mobile or Desktop alike): a sign-in on no one computer.
 */
export function isHostedOAuthClient(oauthClient: OAuthClientIdentity): boolean {
  return OAUTH_RECOGNISED_CLIENT_IDS.some((id) =>
    OAUTH_AGENTS[id].identities.some(
      (identity: OAuthAgentIdentity) =>
        identity.hosted === true && matchesIdentity(identity, oauthClient),
    ),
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
