import { createHash, randomBytes } from "node:crypto";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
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
   * at a time, so a command copied earlier stops working.
   */
  async create(params: {
    userId: string;
    organizationId: string;
    purpose: SetupCodePurpose;
  }) {
    const setupCode = randomBytes(16).toString("base64url");
    const expiresAt = Date.now() + SETUP_CODE_TTL_MS;
    const current = currentKey(params.userId, params.purpose);
    let earlier: string | undefined;
    try {
      earlier = await cacheManager.get<string>(current, { throwOnError: true });
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
    if (earlier) await cacheManager.delete(keyOfHash(earlier));
    await write(setupCode, {
      userId: params.userId,
      organizationId: params.organizationId,
      expiresAt,
    });
    try {
      await cacheManager.set(current, hashOf(setupCode), SETUP_CODE_TTL_MS);
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
    return { setupCode, expiresAt: new Date(expiresAt).toISOString() };
  },

  /**
   * Uses the code: the person it signs in, or a 410 with `expired` when it
   * is unknown, expired or already used.
   */
  async use(params: {
    setupCode: string;
    expired: string;
  }): Promise<{ userId: string; organizationId: string }> {
    const key = setupKey(params.setupCode);
    // Taking the code serializes two starts with it across backend copies.
    let setup: SetupCode | undefined;
    try {
      setup = await cacheManager.getAndDelete<SetupCode>(key, {
        throwOnError: true,
      });
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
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
  expiresAt: number;
}

/** By the code's hash: the cache does not keep the code itself. */
function setupKey(setupCode: string): AllowedCacheKey {
  return keyOfHash(hashOf(setupCode));
}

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

async function write(setupCode: string, setup: SetupCode): Promise<void> {
  try {
    await cacheManager.set(
      setupKey(setupCode),
      setup,
      Math.max(1, setup.expiresAt - Date.now()),
    );
  } catch {
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}
