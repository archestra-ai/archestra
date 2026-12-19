import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type AllowedCacheKey, cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";

/**
 * The browser approval of the `archestra` program, as an authorization code
 * with PKCE over a loopback redirect (RFC 8252, RFC 7636). No code is shown
 * to the person: the approving browser hands the answer to the program on
 * its own computer.
 *
 * 1. The program listens on `http://127.0.0.1:<port>/...`, and starts a
 *    request with that `redirectUri`, a `codeChallenge` and a `state`. It
 *    gets an `exchangeKey`, half of the request's secret.
 * 2. The server keeps the other half. The request's secret (what every later
 *    step calls `deviceCode`) is {@link deriveDeviceCode} of both halves, so
 *    until the exchange no one but the server knows it, not even whoever
 *    started the request: an approval link sent to someone else gives the
 *    sender nothing.
 * 3. The decision redirects the browser to the `redirectUri` with a
 *    single-use authorization code (or `error=access_denied`).
 * 4. The program exchanges the code with its verifier and its `exchangeKey`
 *    for the secret.
 *
 * The server stores hashes of the `exchangeKey` and of each code, and the
 * server half, never the secret itself.
 */

/**
 * `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback`: the
 * address the program listens on. A fixed path keeps a click on Approve or
 * Deny from sending the browser to any other page of a local server.
 */
const LoopbackRedirectUriSchema = z
  .string()
  .max(128)
  .refine(isLoopbackRedirectUri, {
    message:
      "redirectUri must be http://127.0.0.1:<port>/callback or http://[::1]:<port>/callback, with a port from 1024 to 65535 and no query or fragment.",
  });

/** base64url(sha256(codeVerifier)). Only S256. */
const CodeChallengeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const LoopbackStateSchema = z.string().regex(/^[A-Za-z0-9._~-]{16,128}$/);

const CodeVerifierSchema = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);

/** 32 random bytes, base64url: the exchange key and the authorization code. */
const LoopbackSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** What a program sends to start a request. */
export const LoopbackStartFields = {
  redirectUri: LoopbackRedirectUriSchema,
  codeChallenge: CodeChallengeSchema,
  state: LoopbackStateSchema,
};

export const LoopbackTokenBodySchema = z.strictObject({
  code: LoopbackSecretSchema,
  codeVerifier: CodeVerifierSchema,
  exchangeKey: LoopbackSecretSchema,
});

export interface LoopbackRedirect {
  redirectUri: string;
  codeChallenge: string;
  state: string;
}

/** The secret of a new request, in its two halves. */
export interface RequestSecret {
  /** Given to the program at start. */
  exchangeKey: string;
  /** Kept on the server until the exchange. */
  serverKey: string;
  /** The request's secret, from which the server derives what it stores. */
  deviceCode: string;
}

/** What the server keeps of a request for its exchange. */
export interface ExchangeRecord {
  exchangeKeyHash: string;
  serverKey: string;
  codeChallenge: string;
}

export function newRequestSecret(): RequestSecret {
  const exchangeKey = randomBytes(32).toString("base64url");
  const serverKey = randomBytes(32).toString("base64url");
  return {
    exchangeKey,
    serverKey,
    deviceCode: deriveDeviceCode(exchangeKey, serverKey),
  };
}

function deriveDeviceCode(exchangeKey: string, serverKey: string): string {
  return createHash("sha256")
    .update(`archestra-sign-in-v1\n${exchangeKey}\n${serverKey}`)
    .digest("base64url");
}

export function exchangeRecord(
  secret: RequestSecret,
  redirect: LoopbackRedirect,
): ExchangeRecord {
  return {
    exchangeKeyHash: sha256Hex(secret.exchangeKey),
    serverKey: secret.serverKey,
    codeChallenge: redirect.codeChallenge,
  };
}

/** The address the browser goes to after a denial. */
export function deniedRedirect(redirect: LoopbackRedirect): string {
  return withQuery(redirect.redirectUri, {
    error: "access_denied",
    state: redirect.state,
  });
}

/**
 * Makes the single-use authorization code of an answered request, kept
 * under `keyOf(hash of the code)` with what `extra` adds, and answers the
 * address the browser goes to.
 */
export async function issueAuthorizationCode<T extends object>(params: {
  keyOf: (codeHash: string) => AllowedCacheKey;
  redirect: LoopbackRedirect;
  exchange: ExchangeRecord;
  extra: T;
  /** The request's own expiry, in ms since the epoch. */
  requestExpiresAt: number;
}): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  const expiresAt = Math.min(
    params.requestExpiresAt,
    Date.now() + AUTHORIZATION_CODE_TTL_MS,
  );
  await cacheManager.set(
    params.keyOf(sha256Hex(code)),
    { ...params.extra, ...params.exchange, expiresAt },
    Math.max(1, expiresAt - Date.now()),
  );
  return withQuery(params.redirect.redirectUri, {
    code,
    state: params.redirect.state,
  });
}

/**
 * Takes an authorization code once and checks the verifier and the exchange
 * key. Answers what the code was kept with, and the request's secret. A
 * code that is unknown, used or expired, or a wrong verifier or key, is
 * refused with `refusal`; the code is used up either way.
 */
export async function exchangeAuthorizationCode<T extends object>(params: {
  keyOf: (codeHash: string) => AllowedCacheKey;
  code: string;
  codeVerifier: string;
  exchangeKey: string;
  refusal: string;
  unavailable: string;
}): Promise<{ record: T; deviceCode: string }> {
  let record: (T & ExchangeRecord & { expiresAt: number }) | undefined;
  try {
    record = await cacheManager.getAndDelete(
      params.keyOf(sha256Hex(params.code)),
      { throwOnError: true },
    );
  } catch {
    throw new ApiError(503, params.unavailable);
  }
  if (
    !record ||
    record.expiresAt <= Date.now() ||
    !sameText(
      createHash("sha256").update(params.codeVerifier).digest("base64url"),
      record.codeChallenge,
    ) ||
    !sameText(sha256Hex(params.exchangeKey), record.exchangeKeyHash)
  ) {
    throw new ApiError(400, params.refusal);
  }
  return {
    record,
    deviceCode: deriveDeviceCode(params.exchangeKey, record.serverKey),
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * What a program from before the loopback sign-in gets from a route it still
 * calls (its poll, the MCP bridge's own sign-in): it needs an update.
 */
export const RETIRED_SIGN_IN = "Update archestra to sign in.";

// === Internal helpers

const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;

function isLoopbackRedirectUri(value: string): boolean {
  // The URL parser normalizes too much (`127.1`, `localhost`): the form is
  // checked on the text itself.
  const match = value.match(
    /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{4,5})\/callback$/,
  );
  if (!match) return false;
  const port = Number(match[2]);
  return !match[2].startsWith("0") && port >= 1024 && port <= 65535;
}

function withQuery(base: string, query: Record<string, string>): string {
  return `${base}?${new URLSearchParams(query).toString()}`;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
