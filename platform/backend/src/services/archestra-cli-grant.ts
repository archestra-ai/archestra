import { randomBytes } from "node:crypto";
import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPE,
  DESKTOP_DEVICE_OAUTH_SCOPE,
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
import DesktopDeviceModel from "@/models/desktop-device";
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
  type DesktopDevice,
} from "@/types";

export const ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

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
  });
}

/**
 * Issues the CLI grant of one sign-in: the person's one login of the
 * `archestra` program on a computer. The approved setups (none for a
 * computer with nothing to set up) are linked to it. With `current`, a valid
 * connect token of the same person and organization, they join that grant
 * and the answer is a fresh connect token for it (the program keeps its
 * refresh token). Otherwise a new grant starts, with its row in
 * `archestra_cli_grants`.
 */
export async function issueArchestraCliGrant(params: {
  userId: string;
  organizationId: string;
  deviceName: string | null;
  platform: ConnectionSetupPlatform | null;
  setups: ConnectionSetup[];
  current?: string;
}): Promise<ArchestraCliGrantResponse> {
  const { userId, organizationId, setups, current } = params;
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

async function joinArchestraCliGrant(params: {
  setups: ConnectionSetup[];
  grant: { userId: string; grantId: string; refreshId: string };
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
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.grant.userId,
      scopes: CLI_GRANT_SCOPES,
      expiresAt: new Date((issuedAt + ACCESS_TOKEN_TTL_SECONDS) * 1000),
      refreshId: params.grant.refreshId,
      grantId: params.grant.grantId,
      tx,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer" as const,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      expires_at: issuedAt + ACCESS_TOKEN_TTL_SECONDS,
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
    throw signInNotValid();
  }
  return {
    userId: accessToken.userId,
    grantId: accessToken.grantId,
    refreshId: accessToken.refreshId,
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
  if (
    scope !== MCP_GATEWAY_OAUTH_SCOPE &&
    scope !== LLM_PROXY_OAUTH_SCOPE &&
    scope !== DESKTOP_DEVICE_OAUTH_SCOPE
  ) {
    return exchangeError(
      400,
      "invalid_scope",
      'Requested scope must be exactly "mcp", "llm:proxy" or "device".',
    );
  }

  let subject: Awaited<ReturnType<typeof authenticateArchestraCliConnectToken>>;
  try {
    subject = await authenticateArchestraCliConnectToken(params.subjectToken);
  } catch {
    return exchangeError(400, "invalid_grant", "Invalid subject token.");
  }
  // A `device` token is the grant's own computer: every connect token of the
  // grant may get one. The others need their scope on the grant.
  const allowed =
    scope === DESKTOP_DEVICE_OAUTH_SCOPE
      ? subject.scopes?.includes(CONNECT_OAUTH_SCOPE)
      : subject.scopes?.includes(scope);
  if (!subject.userId || !allowed) {
    return exchangeError(400, "invalid_grant", "Invalid subject token.");
  }

  let referenceId: string | null = null;
  if (scope === DESKTOP_DEVICE_OAUTH_SCOPE) {
    const device = await DesktopDeviceModel.findByGrantId(subject.grantId);
    if (!device || device.userId !== subject.userId) {
      return exchangeError(
        400,
        "invalid_target",
        "This sign-in has no device. Register the device first.",
      );
    }
    referenceId = `${DESKTOP_DEVICE_REFERENCE_PREFIX}${device.id}`;
  } else if (scope === MCP_GATEWAY_OAUTH_SCOPE) {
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
      expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000),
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
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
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
  const grant = await ArchestraCliGrantModel.findByGrantId(grantId);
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
 * The desktop device that a `device` token of a CLI grant names (the MCP
 * bridge's tunnel, the session uploads), or null for any other token: not
 * the program's, not a `device` token, expired, of a revoked grant, or of a
 * device the grant no longer has.
 */
export async function desktopDeviceOfToken(
  token: string,
): Promise<DesktopDevice | null> {
  const accessToken = await OAuthAccessTokenModel.getByTokenHash(
    OAuthAccessTokenModel.hashTokenForLookup(token),
  );
  const deviceId = accessToken?.referenceId?.startsWith(
    DESKTOP_DEVICE_REFERENCE_PREFIX,
  )
    ? accessToken.referenceId.slice(DESKTOP_DEVICE_REFERENCE_PREFIX.length)
    : null;
  if (
    !accessToken ||
    !deviceId ||
    !accessToken.userId ||
    !accessToken.grantId ||
    accessToken.clientId !== ARCHESTRA_CLI_OAUTH_CLIENT_ID ||
    accessToken.expiresAt <= new Date() ||
    !accessToken.scopes?.includes(DESKTOP_DEVICE_OAUTH_SCOPE)
  ) {
    return null;
  }
  const device = await DesktopDeviceModel.findById(deviceId);
  if (
    !device ||
    device.oauthGrantId !== accessToken.grantId ||
    device.userId !== accessToken.userId
  ) {
    return null;
  }
  return device;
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
    const refresh = await OAuthRefreshTokenModel.create({
      tokenHash: OAuthRefreshTokenModel.hashTokenForLookup(refreshToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
      scopes: params.scopes,
      expiresAt: new Date((issuedAt + REFRESH_TOKEN_TTL_SECONDS) * 1000),
      grantId: params.grantId,
      tx,
    });
    await OAuthAccessTokenModel.create({
      tokenHash: OAuthAccessTokenModel.hashTokenForLookup(accessToken),
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
      scopes: params.scopes,
      expiresAt: new Date((issuedAt + ACCESS_TOKEN_TTL_SECONDS) * 1000),
      refreshId: refresh.id,
      grantId: params.grantId,
      tx,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      expires_at: issuedAt + ACCESS_TOKEN_TTL_SECONDS,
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
    // The grant's row, and with it the computer's desktop device.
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
    (await ArchestraCliGrantModel.findByGrantId(grantId))?.organizationId ??
    null
  );
}

/** The `referenceId` of a `device` token: the desktop device it names. */
const DESKTOP_DEVICE_REFERENCE_PREFIX = "desktop-device:";

const ACCESS_TOKEN_TTL_SECONDS = ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLI_GRANT_SCOPES = [
  CONNECT_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  LLM_PROXY_OAUTH_SCOPE,
  OFFLINE_ACCESS_OAUTH_SCOPE,
];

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
