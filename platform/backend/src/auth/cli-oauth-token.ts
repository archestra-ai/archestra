import {
  API_OAUTH_SCOPE,
  CLI_OAUTH_CLIENT_ID,
  hasArchestraTokenPrefix,
} from "@archestra/shared";
import OAuthAccessTokenModel from "@/models/oauth-access-token";

/**
 * The REST API (`/api/*`) signs a request in with an OAuth access token only
 * when all of these hold:
 *
 * - it comes as `Authorization: Bearer <token>`, and is an opaque token of the
 *   authorization server (no platform prefix: those are API keys, gateway
 *   tokens and service-account tokens, which have their own checks);
 * - the first-party command-line client got it ({@link CLI_OAUTH_CLIENT_ID}):
 *   `archestra login`;
 * - it carries the `api` scope;
 * - it belongs to a user, is not expired, and neither it nor the refresh token
 *   it came from is revoked.
 *
 * A token another client got, such as an MCP client's `mcp` token, never
 * passes: the API is not what its user consented to. The request then acts as
 * the token's user, with that user's current permissions, as an API key does.
 */
export async function verifyCliAccessToken(
  authorizationHeader: string,
): Promise<CliAccessToken | null> {
  const token = bearerToken(authorizationHeader);
  if (!token || hasArchestraTokenPrefix(token)) return null;

  const accessToken = await OAuthAccessTokenModel.getByTokenHash(
    OAuthAccessTokenModel.hashTokenForLookup(token),
  );
  if (
    !accessToken ||
    accessToken.clientId !== CLI_OAUTH_CLIENT_ID ||
    !accessToken.userId ||
    !accessToken.scopes?.includes(API_OAUTH_SCOPE) ||
    accessToken.refreshTokenRevoked ||
    accessToken.expiresAt < new Date()
  ) {
    return null;
  }
  return { userId: accessToken.userId, tokenId: accessToken.id };
}

export interface CliAccessToken {
  userId: string;
  tokenId: string;
}

// === Internal helpers

function bearerToken(authorizationHeader: string): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match ? match[1] : null;
}
