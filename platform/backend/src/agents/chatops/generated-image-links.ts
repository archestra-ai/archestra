import { createHmac, timingSafeEqual } from "node:crypto";
import config from "@/config";
import { MS_TEAMS_GENERATED_IMAGE_PATH } from "@/routes/route-paths";

/**
 * Links to images a model drew, for chat platforms that show an image only
 * from a URL their own servers fetch (MS Teams cannot take the bytes in a
 * message: an activity is limited to about 28 KB). The link is the proof: a
 * signed token naming the file, its owner and an expiry, so it serves one image
 * and nothing else. It lives under the ChatOps webhook path, which the platform
 * already reaches.
 */

/** How long a posted image stays viewable. */
const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type ImageLinkClaims = {
  fileId: string;
  organizationId: string;
  userId: string;
};

/** The image's public URL, or null when no signing secret is configured. */
export function generatedImageUrl(
  claims: ImageLinkClaims,
  now = Date.now(),
): string | null {
  const key = signingKey();
  if (!key) return null;
  const payload = Buffer.from(
    JSON.stringify({
      f: claims.fileId,
      o: claims.organizationId,
      u: claims.userId,
      e: now + LINK_TTL_MS,
    }),
  ).toString("base64url");
  const token = `${payload}.${sign(key, payload)}`;
  return `${publicBaseUrl()}${MS_TEAMS_GENERATED_IMAGE_PATH}/${token}`;
}

/** The claims of a valid, unexpired token; null otherwise. */
export function readGeneratedImageToken(
  token: string,
  now = Date.now(),
): ImageLinkClaims | null {
  const key = signingKey();
  if (!key) return null;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return null;
  }
  let claims: { f?: unknown; o?: unknown; u?: unknown; e?: unknown };
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    typeof claims.f !== "string" ||
    typeof claims.o !== "string" ||
    typeof claims.u !== "string" ||
    typeof claims.e !== "number" ||
    claims.e < now
  ) {
    return null;
  }
  return { fileId: claims.f, organizationId: claims.o, userId: claims.u };
}

// =============================================================================
// Internal helpers
// =============================================================================

function signingKey(): Buffer | null {
  const secret = config.auth.secret;
  if (!secret) return null;
  // Derived, so a token signed here is never valid anywhere else.
  return createHmac("sha256", secret)
    .update("archestra:chatops-generated-image-link")
    .digest();
}

function sign(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

/**
 * Where the chat platform reaches this instance, as for its webhooks. Not an
 * ngrok free tunnel: it answers an image fetch with its browser warning page.
 */
function publicBaseUrl(): string {
  return (config.chatops.webhookBaseUrl ?? config.frontendBaseUrl).replace(
    /\/$/,
    "",
  );
}
