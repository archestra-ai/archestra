import { createHash, randomBytes } from "node:crypto";
import {
  type AllowedCacheKey,
  CacheKey,
  cacheManager,
  type TransactionalCache,
} from "@/cache-manager";
import { ApiError } from "@/types";

/**
 * A setup code: the signed-in person's consent, carried in a command they
 * copy from Archestra (the MCP bridge setup dialog, the login command of the
 * Connect page). The `archestra` program signs the computer in with it, with
 * no browser approval: the sign-in of `archestra login`, which `archestra
 * bridge start --setup-code` runs too. It works once and expires after
 * {@link SETUP_CODE_TTL_MS}. Each person has one live code for each command.
 *
 * The cache keeps the code's hash only.
 */
export const cliSetupCodeService = {
  /**
   * A new code of the person for one command (`purpose`). It ends the
   * code they got for that command before: one code of each command is live
   * at a time, so a command copied earlier stops working. The end of the
   * earlier code and the new one are one transaction under the lock of the
   * person's command: two at once leave one live code, and a failure leaves
   * the earlier code as it was and gives no new one.
   */
  async create(params: {
    userId: string;
    organizationId: string;
    purpose: SetupCodePurpose;
  }) {
    const setupCode = randomBytes(16).toString("base64url");
    const hash = hashOf(setupCode);
    const expiresAt = Date.now() + SETUP_CODE_TTL_MS;
    const current = currentKey(params.userId, params.purpose);
    await locked(current, async (cache) => {
      const earlier = await cache.get<string>(current);
      if (earlier) await cache.delete(keyOfHash(earlier));
      await cache.set<SetupCode>(
        keyOfHash(hash),
        {
          userId: params.userId,
          organizationId: params.organizationId,
          purpose: params.purpose,
          expiresAt,
        },
        SETUP_CODE_TTL_MS,
      );
      await cache.set(current, hash, SETUP_CODE_TTL_MS);
    });
    return { setupCode, expiresAt: new Date(expiresAt).toISOString() };
  },

  /**
   * Uses the code: the person it signs in, or a 410 with `expired` when it
   * is unknown, expired, already used, or no longer the person's live code
   * for its command. Under the lock of that command, so a code that a new
   * one ends at the same moment is never used.
   */
  async use(params: {
    setupCode: string;
    expired: string;
  }): Promise<{ userId: string; organizationId: string }> {
    const hash = hashOf(params.setupCode);
    let found: SetupCode | undefined;
    try {
      found = await cacheManager.get<SetupCode>(keyOfHash(hash), {
        throwOnError: true,
      });
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
    if (!found?.purpose) throw new ApiError(410, params.expired);
    const current = currentKey(found.userId, found.purpose);
    const setup = await locked(current, async (cache) => {
      const taken = await cache.getAndDelete<SetupCode>(keyOfHash(hash));
      if (!taken || (await cache.get<string>(current)) !== hash) return null;
      await cache.delete(current);
      return taken;
    });
    if (!setup || setup.expiresAt <= Date.now()) {
      throw new ApiError(410, params.expired);
    }
    return { userId: setup.userId, organizationId: setup.organizationId };
  },
};

// === Internal helpers

/** The commands a setup code is for: each has one live code at a time. */
export const SETUP_CODE_PURPOSES = ["login", "bridge"] as const;
export type SetupCodePurpose = (typeof SETUP_CODE_PURPOSES)[number];

/**
 * A setup code signs a computer in with no approval, so it lives briefly.
 * The page gets a new one well before it expires.
 */
const SETUP_CODE_TTL_MS = 10 * 60 * 1000;
const CACHE_UNAVAILABLE =
  "Sign-in status is temporarily unavailable. Run the command again.";

interface SetupCode {
  userId: string;
  organizationId: string;
  purpose: SetupCodePurpose;
  expiresAt: number;
}

/** By the code's hash: the cache does not keep the code itself. */
function keyOfHash(hash: string): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-setup-${hash}`;
}

function hashOf(setupCode: string): string {
  return createHash("sha256").update(setupCode).digest("hex");
}

/** The hash of the person's live code for a command. */
function currentKey(
  userId: string,
  purpose: SetupCodePurpose,
): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-setup-current-${purpose}-${userId}`;
}

/** Runs `work` in one transaction under the lock of `scope`; a 503 on failure. */
async function locked<T>(
  scope: AllowedCacheKey,
  work: (cache: TransactionalCache) => Promise<T>,
): Promise<T> {
  try {
    return await cacheManager.withLock(scope, (cache) => work(cache));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}
