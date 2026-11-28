import { getAuthSessionCookieNames } from "@archestra/shared/consts";
import type {
  DocumentBoot,
  DocumentShellSeed,
} from "@archestra/shared/document-boot";
import type { FastifyInstance, FastifyRequest } from "fastify";
import config from "@/config";
import logger from "@/logging";

/**
 * The boot data for one document request: the deployment's public settings,
 * and for a signed-in visitor the session and bootstrap the app would
 * otherwise fetch before it can render anything.
 */
export async function resolveDocumentBoot(
  fastify: FastifyInstance,
  request: FastifyRequest,
): Promise<DocumentBoot> {
  const hasSessionCookie = requestHasSessionCookie(request);
  return {
    env: publicEnv(),
    hasSessionCookie,
    shell: hasSessionCookie ? await readShellSeed(fastify, request) : null,
  };
}

// === Internal helpers

/** Longest a document waits for its seed before it is sent without one. */
const SEED_TIMEOUT_MS = 2_000;

/**
 * The session fields the app reads, picked rather than the token removed, so
 * a field the auth library adds later never lands in the HTML unreviewed.
 */
const SEED_SESSION_FIELDS = [
  "id",
  "userId",
  "activeOrganizationId",
  "impersonatedBy",
  "createdAt",
  "updatedAt",
  "expiresAt",
] as const;

function publicEnv(): DocumentBoot["env"] {
  return {
    apiBaseUrl: process.env.ARCHESTRA_API_BASE_URL || undefined,
    internalApiBaseUrl:
      process.env.ARCHESTRA_INTERNAL_API_BASE_URL || undefined,
    sentryFrontendDsn: process.env.ARCHESTRA_SENTRY_FRONTEND_DSN || undefined,
    sentryEnvironment: process.env.ARCHESTRA_SENTRY_ENVIRONMENT || undefined,
    enterpriseLicenseActivated: config.enterpriseFeatures.core,
    fullWhiteLabeling: config.enterpriseFeatures.fullWhiteLabeling,
  };
}

/**
 * Presence only: the cookie may be expired or revoked. It decides whether the
 * session is worth reading, and lets the app draw the signed-in shell while
 * its own session request is in flight.
 */
function requestHasSessionCookie(request: FastifyRequest): boolean {
  const cookies = new Set(
    (request.headers.cookie ?? "")
      .split(";")
      .map((cookie) => cookie.split("=")[0]?.trim()),
  );
  return getAuthSessionCookieNames(config.auth.cookiePrefix).some((name) =>
    cookies.has(name),
  );
}

/**
 * The session and bootstrap, read through the same two endpoints the browser
 * calls, with this request's cookies: whatever they refuse (an expired
 * session, an organization that requires two-factor enrollment) is refused
 * here the same way, and the document is then sent without a seed. Slow or
 * failed reads do the same; the app resolves both in the browser.
 */
async function readShellSeed(
  fastify: FastifyInstance,
  request: FastifyRequest,
): Promise<DocumentShellSeed | null> {
  const read = async (url: string): Promise<unknown> => {
    const response = await fastify.inject({
      method: "GET",
      url,
      headers: {
        cookie: request.headers.cookie,
        host: request.headers.host,
      },
    });
    return response.statusCode === 200 ? response.json() : null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [session, bootstrap] = await Promise.race([
      Promise.all([read("/api/auth/get-session"), read("/api/bootstrap")]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("document seed timed out")),
          SEED_TIMEOUT_MS,
        );
      }),
    ]);
    if (!isSession(session) || !bootstrap) return null;
    return {
      session: {
        user: session.user,
        session: Object.fromEntries(
          SEED_SESSION_FIELDS.filter((field) => field in session.session).map(
            (field) => [field, session.session[field]],
          ),
        ),
      },
      bootstrap: bootstrap as DocumentShellSeed["bootstrap"],
    };
  } catch (error) {
    logger.warn({ err: error }, "Document sent without its session seed");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isSession(
  value: unknown,
): value is { user: object; session: Record<string, unknown> } {
  if (typeof value !== "object" || value === null) return false;
  const { user, session } = value as Record<string, unknown>;
  return (
    typeof user === "object" &&
    user !== null &&
    typeof session === "object" &&
    session !== null
  );
}
