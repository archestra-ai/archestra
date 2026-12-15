import { randomBytes } from "node:crypto";
import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAUTH_TOKEN_TYPE,
  OFFLINE_ACCESS_OAUTH_SCOPE,
} from "@archestra/shared";
import config from "@/config";
import { withDbTransaction } from "@/database";
import {
  AgentModel,
  ConnectionSetupModel,
  MemberModel,
  OAuthAccessTokenModel,
  OAuthClientModel,
  OAuthRefreshTokenModel,
} from "@/models";
import {
  findAccessibleGateway,
  findAccessibleLlmProxy,
} from "@/services/connection-setup-access";
import { revokeConnectionSetupById } from "@/services/connection-setup-revocation";
import { dropRevokedSkillShareLinkRepo } from "@/services/skill-share-link";
import { ApiError, type ConnectionSetup } from "@/types";

export const ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

export async function issueArchestraCliGrantForSetups(
  setups: ConnectionSetup[],
): Promise<{
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  expires_at: number;
  refresh_token: string;
  scope: string;
}> {
  const userId = setups[0]?.userId;
  if (
    !userId ||
    setups.some(
      (setup) =>
        setup.userId !== userId ||
        setup.organizationId !== setups[0].organizationId,
    )
  ) {
    throw grantRedemptionGone();
  }

  await OAuthClientModel.ensureArchestraCliClient();
  return withDbTransaction(async (tx) => {
    const grantId = crypto.randomUUID();
    for (const setup of setups) {
      const attached = await ConnectionSetupModel.attachOAuthGrant({
        id: setup.id,
        grantId,
        tx,
      });
      if (!attached) throw grantRedemptionGone();
    }

    const accessToken = newOpaqueToken();
    const refreshToken = newOpaqueToken();
    const issuedAt = Math.floor(Date.now() / 1000);
    const refresh = await OAuthRefreshTokenModel.create({
      tokenHash: OAuthRefreshTokenModel.hashTokenForLookup(refreshToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId,
      scopes: CLI_GRANT_SCOPES,
      expiresAt: new Date((issuedAt + REFRESH_TOKEN_TTL_SECONDS) * 1000),
      grantId,
      tx,
    });
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId,
      scopes: CLI_GRANT_SCOPES,
      expiresAt: new Date((issuedAt + ACCESS_TOKEN_TTL_SECONDS) * 1000),
      refreshId: refresh.id,
      grantId,
      tx,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer" as const,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      expires_at: issuedAt + ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: CLI_GRANT_SCOPES.join(" "),
    };
  });
}

export async function authenticateArchestraCliConnectToken(token: string) {
  const accessToken = await OAuthAccessTokenModel.getByTokenHash(
    OAuthAccessTokenModel.hashTokenForLookup(token),
  );
  if (
    !accessToken ||
    !accessToken.userId ||
    accessToken.clientId !== ARCHESTRA_CLI_OAUTH_CLIENT_ID ||
    !accessToken.grantId ||
    !accessToken.refreshId ||
    accessToken.expiresAt <= new Date() ||
    accessToken.refreshTokenRevoked ||
    !accessToken.scopes?.includes(CONNECT_OAUTH_SCOPE)
  ) {
    throw new ApiError(
      401,
      "Your Archestra sign-in is not valid. Run archestra login again.",
    );
  }
  return {
    userId: accessToken.userId,
    grantId: accessToken.grantId,
    scopes: accessToken.scopes,
  };
}

export async function exchangeArchestraCliToken(params: {
  clientId?: string;
  subjectToken?: string;
  subjectTokenType?: string;
  scope?: string;
  resource?: string;
  tokenEndpointOrigin: string;
}): Promise<
  | {
      ok: true;
      body: {
        access_token: string;
        issued_token_type: string;
        token_type: "Bearer";
        expires_in: number;
        scope: string;
      };
    }
  | {
      ok: false;
      statusCode: number;
      body: { error: string; error_description: string };
    }
> {
  if (params.clientId !== ARCHESTRA_CLI_OAUTH_CLIENT_ID) {
    return exchangeError(401, "invalid_client", "Unknown OAuth client.");
  }
  if (!params.subjectToken || !params.subjectTokenType) {
    return exchangeError(
      400,
      "invalid_request",
      "Missing subject token parameters.",
    );
  }
  if (params.subjectTokenType !== OAUTH_TOKEN_TYPE.AccessToken) {
    return exchangeError(
      400,
      "invalid_request",
      "The subject token must be an access token.",
    );
  }
  const scope = params.scope?.trim();
  if (scope !== MCP_GATEWAY_OAUTH_SCOPE && scope !== LLM_PROXY_OAUTH_SCOPE) {
    return exchangeError(
      400,
      "invalid_scope",
      'Requested scope must be exactly "mcp" or "llm:proxy".',
    );
  }

  let subject: Awaited<ReturnType<typeof authenticateArchestraCliConnectToken>>;
  try {
    subject = await authenticateArchestraCliConnectToken(params.subjectToken);
  } catch {
    return exchangeError(400, "invalid_grant", "Invalid subject token.");
  }
  if (!subject.userId || !subject.scopes?.includes(scope)) {
    return exchangeError(400, "invalid_grant", "Invalid subject token.");
  }

  let referenceId: string | null = null;
  if (scope === MCP_GATEWAY_OAUTH_SCOPE) {
    const profileId = await resolveMcpResource({
      resource: params.resource,
      tokenEndpointOrigin: params.tokenEndpointOrigin,
    });
    const agent = profileId ? await AgentModel.findById(profileId) : null;
    const accessible = agent
      ? await findAccessibleGateway({
          agentId: agent.id,
          organizationId: agent.organizationId,
          userId: subject.userId,
        })
      : null;
    if (!accessible) {
      return exchangeError(
        400,
        "invalid_target",
        "The resource must name an MCP gateway you can access.",
      );
    }
    referenceId = `mcp-resource:${accessible.id}`;
  } else {
    const membership = await MemberModel.getFirstMembershipForUser(
      subject.userId,
    );
    const proxy = membership
      ? await findAccessibleLlmProxy({
          organizationId: membership.organizationId,
          userId: subject.userId,
        })
      : null;
    if (!proxy) {
      return exchangeError(
        400,
        "invalid_target",
        "You do not have access to an LLM proxy.",
      );
    }
  }

  const accessToken = newOpaqueToken();
  await OAuthAccessTokenModel.create({
    tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
    clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
    userId: subject.userId,
    scopes: [scope],
    referenceId,
    refreshId: null,
    grantId: subject.grantId,
    expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000),
  });

  return {
    ok: true,
    body: {
      access_token: accessToken,
      issued_token_type: OAUTH_TOKEN_TYPE.AccessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      scope,
    },
  };
}

export async function revokeArchestraCliGrant(grantId: string) {
  const result = await withDbTransaction(async (tx) => {
    const setups = await ConnectionSetupModel.findByGrantId(grantId, tx);
    const revokedLinks: string[] = [];
    for (const setup of setups) {
      const { shareLinkId } = await revokeConnectionSetupById({
        setupId: setup.id,
        tx,
      });
      if (shareLinkId) revokedLinks.push(shareLinkId);
    }
    const accessTokensDeleted = await OAuthAccessTokenModel.deleteByGrantId({
      grantId,
      tx,
    });
    const refreshTokensDeleted = await OAuthRefreshTokenModel.deleteByGrantId({
      grantId,
      tx,
    });
    return { revokedLinks, accessTokensDeleted, refreshTokensDeleted };
  });
  for (const id of result.revokedLinks) dropRevokedSkillShareLinkRepo(id);
  return {
    accessTokensDeleted: result.accessTokensDeleted,
    refreshTokensDeleted: result.refreshTokensDeleted,
  };
}

// === Internal helpers

const ACCESS_TOKEN_TTL_SECONDS = ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLI_GRANT_SCOPES = [
  CONNECT_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  OFFLINE_ACCESS_OAUTH_SCOPE,
];

function newOpaqueToken(): string {
  return `cli_at_${randomBytes(32).toString("base64url")}`;
}

function grantRedemptionGone(): ApiError {
  return new ApiError(
    410,
    "This approval was already used or is no longer valid. Run archestra login again.",
  );
}

function exchangeError(
  statusCode: number,
  error: string,
  description: string,
): {
  ok: false;
  statusCode: number;
  body: { error: string; error_description: string };
} {
  return {
    ok: false,
    statusCode,
    body: { error, error_description: description },
  };
}

async function resolveMcpResource(params: {
  resource?: string;
  tokenEndpointOrigin: string;
}): Promise<string | null> {
  if (!params.resource) return null;
  try {
    const url = new URL(params.resource);
    const allowedOrigins = new Set([
      new URL(config.frontendBaseUrl).origin,
      params.tokenEndpointOrigin,
    ]);
    if (!allowedOrigins.has(url.origin)) return null;
    const match = url.pathname.match(/^\/v1\/mcp\/([^/]+)$/);
    const idOrSlug = match?.[1] ? decodeURIComponent(match[1]) : null;
    return idOrSlug ? AgentModel.resolveIdFromIdOrSlug(idOrSlug) : null;
  } catch {
    return null;
  }
}
