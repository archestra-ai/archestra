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
import { type Transaction, withDbTransaction } from "@/database";
import {
  AgentModel,
  ArchestraCliGrantModel,
  ConnectionSetupModel,
  OAuthAccessTokenModel,
  OAuthClientModel,
  OAuthRefreshTokenModel,
  OrganizationModel,
  UserModel,
} from "@/models";
import { endAgentOwnSignIns } from "@/services/agent-own-sign-ins";
import {
  findAccessibleGateway,
  findAccessibleLlmProxy,
} from "@/services/connection-setup-access";
import { revokeConnectionSetupById } from "@/services/connection-setup-revocation";
import { dropRevokedSkillShareLinkRepo } from "@/services/skill-share-link";
import {
  ApiError,
  type ConnectionSetup,
  type ConnectionSetupPlatform,
} from "@/types";

export const ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/**
 * The bounds of the `lifetimeSeconds` a program may ask for: a grant that
 * ends then, whatever its refreshes. A dev build of the program asks for one
 * hour and keeps the grant in a file.
 */
export const ARCHESTRA_CLI_GRANT_LIFETIME_MIN_SECONDS = 5 * 60;
export const ARCHESTRA_CLI_GRANT_LIFETIME_MAX_SECONDS = 30 * 24 * 60 * 60;

export type ArchestraCliGrantResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  expires_at: number;
  /** Absent when the setups joined a grant the program already holds. */
  refresh_token?: string;
  scope: string;
};

/**
 * Links the setups of one approval to a CLI grant, for the person and
 * organization of the setups. See {@link issueArchestraCliGrant}.
 */
export async function issueArchestraCliGrantForSetups(
  setups: ConnectionSetup[],
  current?: string,
  lifetimeSeconds?: number,
): Promise<ArchestraCliGrantResponse> {
  const first = setups[0];
  if (!first) throw grantRedemptionGone();
  return issueArchestraCliGrant({
    userId: first.userId,
    organizationId: first.organizationId,
    deviceName: first.deviceName ?? null,
    platform: first.platform,
    setups,
    current,
    lifetimeSeconds,
  });
}

/**
 * Issues the CLI grant of one sign-in: the person's one login of the
 * `archestra` program on a computer. The approved setups (none for a
 * computer with nothing to set up) are linked to it. With `current`, a valid
 * connect token of the same person and organization, they join that grant
 * and the answer is a fresh connect token for it (the program keeps its
 * refresh token). Otherwise a new grant starts, with its row in
 * `archestra_cli_grants`. With `lifetimeSeconds` the new grant is a fixed
 * one: it ends then whatever its refreshes, and has no `offline_access`
 * ({@link isFixedGrant}).
 */
export async function issueArchestraCliGrant(params: {
  userId: string;
  organizationId: string;
  deviceName: string | null;
  platform: ConnectionSetupPlatform | null;
  setups: ConnectionSetup[];
  current?: string;
  lifetimeSeconds?: number;
}): Promise<ArchestraCliGrantResponse> {
  const { userId, organizationId, setups, current, lifetimeSeconds } = params;
  if (
    setups.some(
      (setup) =>
        setup.userId !== userId || setup.organizationId !== organizationId,
    )
  ) {
    throw grantRedemptionGone();
  }

  const existing = current
    ? await authenticateArchestraCliConnectToken(current)
    : null;
  if (existing) {
    const existingOrganizationId = await grantOrganizationId(existing.grantId);
    if (
      existing.userId !== userId ||
      (existingOrganizationId !== null &&
        existingOrganizationId !== organizationId)
    ) {
      throw new ApiError(
        403,
        "This approval is for another account. Run archestra logout, then archestra login.",
      );
    }
    return joinArchestraCliGrant({ setups, grant: existing });
  }

  await OAuthClientModel.ensureArchestraCliClient();
  return withDbTransaction(async (tx) => {
    const grantId = crypto.randomUUID();
    await ArchestraCliGrantModel.create({
      grantId,
      userId,
      organizationId,
      deviceName: params.deviceName,
      platform: params.platform,
      tx,
    });
    for (const setup of setups) {
      const attached = await ConnectionSetupModel.attachOAuthGrant({
        id: setup.id,
        grantId,
        tx,
      });
      if (!attached) throw grantRedemptionGone();
    }

    const accessToken = newOpaqueToken("cli_at_");
    const refreshToken = newOpaqueToken("cli_rt_");
    const issuedAt = Math.floor(Date.now() / 1000);
    const scopes =
      lifetimeSeconds === undefined ? CLI_GRANT_SCOPES : FIXED_GRANT_SCOPES;
    const endsAt = issuedAt + (lifetimeSeconds ?? REFRESH_TOKEN_TTL_SECONDS);
    const accessEndsAt = Math.min(issuedAt + ACCESS_TOKEN_TTL_SECONDS, endsAt);
    const refresh = await OAuthRefreshTokenModel.create({
      tokenHash: OAuthRefreshTokenModel.hashTokenForLookup(refreshToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId,
      scopes,
      expiresAt: new Date(endsAt * 1000),
      grantId,
      tx,
    });
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId,
      scopes,
      expiresAt: new Date(accessEndsAt * 1000),
      refreshId: refresh.id,
      grantId,
      tx,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer" as const,
      expires_in: accessEndsAt - issuedAt,
      expires_at: accessEndsAt,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  });
}

async function joinArchestraCliGrant(params: {
  setups: ConnectionSetup[];
  grant: {
    userId: string;
    grantId: string;
    refreshId: string;
    scopes: string[] | null;
    expiresAt: Date;
  };
}): Promise<ArchestraCliGrantResponse> {
  return withDbTransaction(async (tx) => {
    await OAuthRefreshTokenModel.lockGrant({
      grantId: params.grant.grantId,
      tx,
    });
    const live = await OAuthRefreshTokenModel.existsById({
      id: params.grant.refreshId,
      tx,
    });
    if (!live) throw signInNotValid();
    for (const setup of params.setups) {
      const attached = await ConnectionSetupModel.attachOAuthGrant({
        id: setup.id,
        grantId: params.grant.grantId,
        tx,
      });
      if (!attached) throw grantRedemptionGone();
    }
    const accessToken = newOpaqueToken("cli_at_");
    const issuedAt = Math.floor(Date.now() / 1000);
    const scopes = params.grant.scopes ?? CLI_GRANT_SCOPES;
    // A fixed grant's token ends no later than the token it joins with,
    // which ends no later than the grant.
    const accessEndsAt = isFixedGrant(scopes)
      ? Math.min(
          issuedAt + ACCESS_TOKEN_TTL_SECONDS,
          Math.floor(params.grant.expiresAt.getTime() / 1000),
        )
      : issuedAt + ACCESS_TOKEN_TTL_SECONDS;
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.grant.userId,
      scopes,
      expiresAt: new Date(accessEndsAt * 1000),
      refreshId: params.grant.refreshId,
      grantId: params.grant.grantId,
      tx,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer" as const,
      expires_in: accessEndsAt - issuedAt,
      expires_at: accessEndsAt,
      scope: scopes.join(" "),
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
    throw signInNotValid();
  }
  return {
    userId: accessToken.userId,
    grantId: accessToken.grantId,
    refreshId: accessToken.refreshId,
    scopes: accessToken.scopes,
    expiresAt: accessToken.expiresAt,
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
    const setups = await ConnectionSetupModel.findByGrantId(subject.grantId);
    const profileId = await resolveMcpResource({
      resource: params.resource,
      origins: [
        params.tokenEndpointOrigin,
        // The gateway URL of a setup is on the endpoint it was approved
        // for, which can be another origin than this one (an API host).
        ...setups.flatMap((setup) => originOf(setup.baseUrl)),
      ],
    });
    const organizationId = await grantOrganizationId(subject.grantId);
    const agent = profileId ? await AgentModel.findById(profileId) : null;
    const accessible =
      agent && agent.organizationId === organizationId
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
    // The grant's own organization: a person in two organizations gets the
    // proxy of the one they approved in.
    const organizationId = await grantOrganizationId(subject.grantId);
    const proxy = organizationId
      ? await findAccessibleLlmProxy({
          organizationId,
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

  const accessToken = newOpaqueToken("cli_at_");
  // A fixed grant's token ends no later than its subject token, which ends no
  // later than the grant.
  const issuedAt = Date.now();
  const expiresAt = new Date(
    isFixedGrant(subject.scopes)
      ? Math.min(
          issuedAt + ACCESS_TOKEN_TTL_SECONDS * 1000,
          subject.expiresAt.getTime(),
        )
      : issuedAt + ACCESS_TOKEN_TTL_SECONDS * 1000,
  );
  // The subject token must still be there when the new token is written: a
  // revocation of the grant that started meanwhile deleted it, and one that
  // starts now waits for this transaction and then deletes the new token too.
  const issued = await withDbTransaction(async (tx) => {
    await OAuthRefreshTokenModel.lockGrant({ grantId: subject.grantId, tx });
    const subjectHeld = await OAuthAccessTokenModel.existsByTokenHash({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(
        params.subjectToken ?? "",
      ),
      tx,
    });
    if (!subjectHeld) return false;
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: subject.userId,
      scopes: [scope],
      referenceId,
      refreshId: null,
      grantId: subject.grantId,
      expiresAt,
      tx,
    });
    return true;
  });
  if (!issued) {
    return exchangeError(400, "invalid_grant", "Invalid subject token.");
  }

  return {
    ok: true,
    body: {
      access_token: accessToken,
      issued_token_type: OAUTH_TOKEN_TYPE.AccessToken,
      token_type: "Bearer",
      expires_in: Math.max(
        0,
        Math.floor((expiresAt.getTime() - issuedAt) / 1000),
      ),
      scope,
    },
  };
}

/**
 * Revokes one setup of a CLI grant, and its skills link and marketplace
 * credential. The grant and its other setups stay. `false`: no such setup
 * in this grant. Revoking it again succeeds.
 */
export async function revokeArchestraCliGrantSetup(params: {
  grantId: string;
  setupId: string;
}): Promise<boolean> {
  const result = await withDbTransaction(async (tx) => {
    const setup = await ConnectionSetupModel.findByIdAndGrantId({
      id: params.setupId,
      grantId: params.grantId,
      tx,
    });
    if (!setup) return null;
    return revokeConnectionSetupById({ setupId: setup.id, tx });
  });
  if (!result) return false;
  if (result.shareLinkId) dropRevokedSkillShareLinkRepo(result.shareLinkId);
  return true;
}

/** Who a CLI grant signs in as, for `archestra status` and the tray. */
export async function archestraCliAccount(grantId: string): Promise<{
  email: string;
  name: string;
  organizationName: string | null;
}> {
  const grant = await ArchestraCliGrantModel.findOrRestore(grantId);
  const user = grant ? await UserModel.getById(grant.userId) : null;
  if (!grant || !user) {
    throw signInNotValid();
  }
  const organization = await OrganizationModel.getByIdWithoutImages(
    grant.organizationId,
  );
  return {
    email: user.email,
    name: user.name,
    organizationName: organization?.name ?? null,
  };
}

/**
 * Rotates a refresh token of a CLI grant (`rotate`), or issues a new pair for
 * one that was rotated a moment ago and is presented again. Under the grant
 * lock, so a revocation of the grant either sees the new pair or happens
 * first: then nothing is issued (`null`). Also `null` when another refresh
 * rotated the token meanwhile.
 */
export async function refreshArchestraCliGrant(params: {
  refreshTokenId: string;
  grantId: string;
  userId: string;
  scopes: string[];
  rotate: boolean;
  /** When the presented refresh token ends: a fixed grant keeps it. */
  expiresAt: Date;
}): Promise<Record<string, unknown> | null> {
  return withDbTransaction(async (tx) => {
    await OAuthRefreshTokenModel.lockGrant({ grantId: params.grantId, tx });
    const live = params.rotate
      ? await OAuthRefreshTokenModel.revokeIfActive({
          id: params.refreshTokenId,
          tx,
        })
      : await OAuthRefreshTokenModel.existsById({
          id: params.refreshTokenId,
          tx,
        });
    if (!live) return null;

    const accessToken = newOpaqueToken("cli_at_");
    const refreshToken = newOpaqueToken("cli_rt_");
    const issuedAt = Math.floor(Date.now() / 1000);
    // A refresh of a fixed grant never moves its end.
    const endsAt = isFixedGrant(params.scopes)
      ? Math.floor(params.expiresAt.getTime() / 1000)
      : issuedAt + REFRESH_TOKEN_TTL_SECONDS;
    const accessEndsAt = Math.min(issuedAt + ACCESS_TOKEN_TTL_SECONDS, endsAt);
    const refresh = await OAuthRefreshTokenModel.create({
      tokenHash: OAuthRefreshTokenModel.hashTokenForLookup(refreshToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
      scopes: params.scopes,
      expiresAt: new Date(endsAt * 1000),
      grantId: params.grantId,
      tx,
    });
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
      scopes: params.scopes,
      expiresAt: new Date(accessEndsAt * 1000),
      refreshId: refresh.id,
      grantId: params.grantId,
      tx,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessEndsAt - issuedAt,
      expires_at: accessEndsAt,
      refresh_token: refreshToken,
      scope: params.scopes.join(" "),
    };
  });
}

/**
 * Revokes a CLI grant: its setups, access tokens and refresh tokens, in one
 * transaction. `alsoInTransaction` runs in that same transaction, so work
 * that belongs to the revoke (the computer's desktop device) commits with
 * it or not at all.
 */
export async function revokeArchestraCliGrant(
  grantId: string,
  alsoInTransaction?: (tx: Transaction) => Promise<void>,
) {
  const result = await withDbTransaction(async (tx) => {
    // A token exchange, refresh or join in flight finishes first, so the
    // deletes below see the tokens it issued; one that starts now finds its
    // source token gone.
    await OAuthRefreshTokenModel.lockGrant({ grantId, tx });
    const setups = await ConnectionSetupModel.findByGrantId(grantId, tx);
    // Before the setups are revoked: they say which agents leave.
    await endAgentOwnSignIns({ grantId, setups, tx });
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
    await ArchestraCliGrantModel.delete(grantId, tx);
    await alsoInTransaction?.(tx);
    return { revokedLinks, accessTokensDeleted, refreshTokensDeleted };
  });
  for (const id of result.revokedLinks) dropRevokedSkillShareLinkRepo(id);
  return {
    accessTokensDeleted: result.accessTokensDeleted,
    refreshTokensDeleted: result.refreshTokensDeleted,
  };
}

// === Internal helpers

/** The organization a grant was approved in. */
export async function archestraCliGrantOrganizationId(
  grantId: string,
): Promise<string | null> {
  return grantOrganizationId(grantId);
}

async function grantOrganizationId(grantId: string): Promise<string | null> {
  return (
    (await ArchestraCliGrantModel.findOrRestore(grantId))?.organizationId ??
    null
  );
}

const ACCESS_TOKEN_TTL_SECONDS = ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLI_GRANT_SCOPES = [
  CONNECT_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  OFFLINE_ACCESS_OAUTH_SCOPE,
];
/** A fixed grant: the same, with no `offline_access`. */
const FIXED_GRANT_SCOPES = CLI_GRANT_SCOPES.filter(
  (scope) => scope !== OFFLINE_ACCESS_OAUTH_SCOPE,
);

/**
 * A grant with no `offline_access` is a fixed one: it ends when its first
 * refresh token ends, and a refresh never moves that.
 */
function isFixedGrant(scopes: string[] | null | undefined): boolean {
  // Only a grant with its scopes written: a token of before with none stays
  // as it was.
  return (
    !!scopes?.includes(CONNECT_OAUTH_SCOPE) &&
    !scopes.includes(OFFLINE_ACCESS_OAUTH_SCOPE)
  );
}

/**
 * Tokens this service mints. Refresh tokens that Better Auth rotated before
 * have no prefix, so nothing may depend on it.
 */
function newOpaqueToken(prefix: "cli_at_" | "cli_rt_"): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function signInNotValid(): ApiError {
  return new ApiError(
    401,
    "Your sign-in is not valid. Run archestra login again.",
  );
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

function originOf(url: string): string[] {
  try {
    return [new URL(url).origin];
  } catch {
    return [];
  }
}

async function resolveMcpResource(params: {
  resource?: string;
  /** Origins of this deployment the grant uses, besides the frontend's. */
  origins: string[];
}): Promise<string | null> {
  if (!params.resource) return null;
  try {
    const url = new URL(params.resource);
    const allowedOrigins = new Set([
      new URL(config.frontendBaseUrl).origin,
      ...params.origins,
    ]);
    if (!allowedOrigins.has(url.origin)) return null;
    const match = url.pathname.match(/^\/v1\/mcp\/([^/]+)$/);
    const idOrSlug = match?.[1] ? decodeURIComponent(match[1]) : null;
    return idOrSlug ? AgentModel.resolveIdFromIdOrSlug(idOrSlug) : null;
  } catch {
    return null;
  }
}
