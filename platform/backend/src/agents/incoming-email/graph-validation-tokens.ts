import { decodeJwt } from "jose";
import { z } from "zod";
import logger from "@/logging";
import { jwksValidator } from "@/services/jwks-validator";

/**
 * Whether Microsoft Graph sent a notification: every validation token in it is
 * signed by Microsoft Entra, unexpired, meant for this app, issued for this
 * tenant, and held by Graph's own change-notification publisher. A notification
 * without tokens fails.
 *
 * https://learn.microsoft.com/en-us/graph/change-notifications-with-resource-data
 */
export async function areGraphValidationTokensValid(params: {
  validationTokens: unknown;
  clientId: string;
  /** Directory ID, or one of the tenant's domains. */
  tenantId: string;
}): Promise<boolean> {
  const tokens = ValidationTokensSchema.safeParse(params.validationTokens);
  if (!tokens.success) {
    logger.warn(
      "[OutlookEmailProvider] Notification has no usable validation tokens. If this persists, check that the Entra app does not require user assignment, which stops Graph from sending them",
    );
    return false;
  }
  const directoryId = await resolveDirectoryId(params.tenantId);
  if (!directoryId) return false;

  const results = await Promise.all(
    tokens.data.map((token) =>
      isPublisherToken({ token, clientId: params.clientId, directoryId }),
    ),
  );
  return results.every(Boolean);
}

// =============================================================================
// Internal helpers
// =============================================================================

const ENTRA_URL = "https://login.microsoftonline.com";
const ENTRA_JWKS_URL = `${ENTRA_URL}/common/discovery/keys`;

/** The app Microsoft Graph delivers change notifications as. */
const GRAPH_PUBLISHER_APP_ID = "0bf30f3b-4a52-48df-9a82-234910c4a086";

/** Graph sends one per app and tenant, so a real notification has very few. */
const ValidationTokensSchema = z.array(z.string().min(1)).min(1).max(10);

const DiscoverySchema = z.object({ issuer: z.string() });

const directoryIdByDomain = new Map<string, string>();

async function isPublisherToken(params: {
  token: string;
  clientId: string;
  directoryId: string;
}): Promise<boolean> {
  const { token, clientId, directoryId } = params;
  // Entra's v1 and v2 tokens differ in issuer and in the claim that names the
  // calling app. The unverified issuer only picks which one to verify against.
  const versions = [
    { issuer: `https://sts.windows.net/${directoryId}/`, appClaim: "appid" },
    { issuer: `${ENTRA_URL}/${directoryId}/v2.0`, appClaim: "azp" },
  ];
  const claimedIssuer = readIssuer(token);
  const version = versions.find(({ issuer }) => issuer === claimedIssuer);
  if (!version) {
    logger.warn(
      "[OutlookEmailProvider] Validation token is not from the configured tenant",
    );
    return false;
  }

  const result = await jwksValidator.validateJwt({
    token,
    issuerUrl: version.issuer,
    jwksUrl: ENTRA_JWKS_URL,
    audience: clientId,
  });
  if (result?.rawClaims[version.appClaim] !== GRAPH_PUBLISHER_APP_ID) {
    logger.warn(
      "[OutlookEmailProvider] Validation token is invalid or not from Microsoft Graph",
    );
    return false;
  }
  return true;
}

function readIssuer(token: string): string | undefined {
  try {
    return decodeJwt(token).iss;
  } catch {
    return undefined;
  }
}

/** Tokens name the tenant by ID, while it can be configured by domain. */
async function resolveDirectoryId(tenantId: string): Promise<string | null> {
  if (z.guid().safeParse(tenantId).success) return tenantId.toLowerCase();
  const known = directoryIdByDomain.get(tenantId);
  if (known) return known;
  try {
    const response = await fetch(
      `${ENTRA_URL}/${encodeURIComponent(tenantId)}/v2.0/.well-known/openid-configuration`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const { issuer } = DiscoverySchema.parse(await response.json());
    const directoryId = new URL(issuer).pathname.split("/")[1];
    if (!z.guid().safeParse(directoryId).success) {
      throw new Error("The tenant's issuer has no directory ID");
    }
    directoryIdByDomain.set(tenantId, directoryId);
    return directoryId;
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "[OutlookEmailProvider] Could not look up the tenant's directory ID",
    );
    return null;
  }
}
