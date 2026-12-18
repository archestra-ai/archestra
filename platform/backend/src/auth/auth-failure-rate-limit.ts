import type { FastifyReply, FastifyRequest } from "fastify";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import config from "@/config";
import logger from "@/logging";
import { registerProcessLocalCache } from "@/process-local-cache-registry";
import { ApiError } from "@/types";

/**
 * Failed authentications that one client address may make in a window, on
 * each replica. A browser that is signed out, or a client with an old key,
 * fails a few times; a run of guesses fails far more. Past the budget, every
 * request from the address is refused until the window ends, before any
 * credential is looked up.
 */
const MAX_FAILURES = 300;
const WINDOW_SECONDS = 60;

let authFailureLimiter = new RateLimiterMemory({
  points: MAX_FAILURES,
  duration: WINDOW_SECONDS,
});

// The counts live in this process: tests start each case with none, as they
// do for the other process-local caches.
registerProcessLocalCache({
  clear() {
    authFailureLimiter = new RateLimiterMemory({
      points: MAX_FAILURES,
      duration: WINDOW_SECONDS,
    });
  },
});

/**
 * An `onRequest` hook: refuses an address that failed to authenticate too
 * often in the window. It charges nothing; {@link recordAuthFailure} does.
 * The address follows Fastify's trustProxy policy, never an unchecked
 * forwarding header.
 */
export async function refuseRepeatedAuthFailures(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (config.authRateLimitDisabled) return;
  try {
    // Zero points: a check that fails only when the address is past its
    // budget.
    await authFailureLimiter.consume(request.ip, 0);
  } catch (error) {
    if (!(error instanceof RateLimiterRes)) throw error;
    reply.header(
      "Retry-After",
      Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
    );
    throw new ApiError(
      429,
      "Too many failed sign-ins from this address. Try again in a minute.",
    );
  }
}

/** Counts one failed authentication of the request's address. */
export function recordAuthFailure(request: FastifyRequest): void {
  if (config.authRateLimitDisabled) return;
  authFailureLimiter.penalty(request.ip, 1).catch((error: unknown) => {
    logger.warn({ err: error }, "[Authnz] Could not count a failed sign-in");
  });
}

/**
 * An `onResponse` hook for routes that authenticate in their handler (the
 * better-auth routes): a 401 counts as a failed authentication.
 */
export async function countUnauthenticatedResponse(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (reply.statusCode === 401) recordAuthFailure(request);
}
