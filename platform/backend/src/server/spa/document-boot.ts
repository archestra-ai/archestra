import {
  type ConnectPlatform,
  connectPlatformOf,
} from "@archestra/shared/connection-setup";
import { getAuthSessionCookieNames } from "@archestra/shared/consts";
import type {
  DocumentBoot,
  DocumentShellSeed,
} from "@archestra/shared/document-boot";
import {
  type DocumentSeedEntry,
  type DocumentSeedRead,
  documentSeedReads,
  isSeedable,
} from "@archestra/shared/document-seed";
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
 * The session, the bootstrap and the page's own reads (see
 * `documentSeedReads`), each through the endpoint the browser calls, with
 * this request's cookies: whatever an endpoint refuses (an expired session,
 * an organization that requires two-factor enrollment, a read this member
 * may not make) is refused here the same way.
 *
 * Without a session and bootstrap in time the document is sent without a
 * seed, and the app resolves everything in the browser. A page read that
 * fails or runs late is left out alone.
 */
async function readShellSeed(
  fastify: FastifyInstance,
  request: FastifyRequest,
): Promise<DocumentShellSeed | null> {
  /** The answer of a read that succeeded; `REFUSED` for any other. */
  const read = async (url: string): Promise<unknown> => {
    const response = await fastify.inject({
      method: "GET",
      url,
      // The visitor's own address, so a rate limit per address counts the
      // read for them and not for everyone together.
      remoteAddress: request.ip,
      headers: {
        cookie: request.headers.cookie,
        host: request.headers.host,
      },
    });
    return response.statusCode === 200 ? response.json() : REFUSED;
  };
  const page = pageOf(request);
  const seeds: DocumentSeedEntry[] = [];
  const readSeeds = (reads: DocumentSeedRead[]) =>
    Promise.all(
      reads.map(async ({ id, url }) => {
        const entry = { id, data: await read(url) };
        if (entry.data !== REFUSED && isSeedable(entry)) seeds.push(entry);
      }),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), SEED_TIMEOUT_MS);
  });
  try {
    const sessionRead = read("/api/auth/get-session");
    const bootstrapRead = read("/api/bootstrap");
    // The reads every page gets start with the bootstrap; those a feature
    // turns on start once the bootstrap says which features are on.
    const always = documentSeedReads({ ...page, features: {} });
    const seedReads = Promise.all([
      readSeeds(always),
      bootstrapRead.then((bootstrap) =>
        readSeeds(
          documentSeedReads({
            ...page,
            features: isBootstrap(bootstrap)
              ? (bootstrap.config?.features ?? {})
              : {},
          }).filter((read) => !always.some(({ id }) => id === read.id)),
        ),
      ),
    ]);
    const core = await Promise.race([
      Promise.all([sessionRead, bootstrapRead]),
      deadline,
    ]);
    if (core === "late") throw new Error("document seed timed out");
    const [session, bootstrap] = core;
    if (!isSession(session) || !isBootstrap(bootstrap)) return null;
    await Promise.race([seedReads, deadline]);
    return {
      session: {
        user: session.user,
        session: Object.fromEntries(
          SEED_SESSION_FIELDS.filter((field) => field in session.session).map(
            (field) => [field, session.session[field]],
          ),
        ),
      },
      bootstrap,
      // A copy: a read that answers after the deadline no longer changes it.
      seeds: [...seeds],
    };
  } catch (error) {
    logger.warn({ err: error }, "Document sent without its session seed");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What a read that did not succeed resolves to; an answer may be `null`. */
const REFUSED = Symbol("refused");

function isBootstrap(value: unknown): value is DocumentShellSeed["bootstrap"] {
  return typeof value === "object" && value !== null;
}

/**
 * The page a document request is for: its path and query string, and the
 * system of the browser that asks.
 */
function pageOf(request: FastifyRequest): {
  pathname: string;
  search: string | null;
  platform: ConnectPlatform;
} {
  const platform = platformOf(request);
  const queryStart = request.url.indexOf("?");
  return queryStart === -1
    ? { pathname: request.url, search: null, platform }
    : {
        pathname: request.url.slice(0, queryStart),
        search: request.url.slice(queryStart + 1),
        platform,
      };
}

/**
 * The browser's system, read in the order the Connect page reads it
 * (`detectPlatform`). Where the two differ the page asks for its own manifest.
 */
function platformOf(request: FastifyRequest): ConnectPlatform {
  const hint = request.headers["sec-ch-ua-platform"];
  return connectPlatformOf(
    (typeof hint === "string" && hint) || request.headers["user-agent"] || "",
  );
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
