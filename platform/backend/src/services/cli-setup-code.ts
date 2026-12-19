import { createHash, randomBytes } from "node:crypto";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";

/**
 * A setup code: the signed-in person's consent, carried in a command they
 * copy from Archestra (the MCP bridge setup dialog, the login command of the
 * Connect page). The `archestra` program signs the computer in with it, with
 * no browser approval: the sign-in of `archestra login`, which `archestra
 * bridge start --setup-code` runs too. It works once and expires after
 * {@link SETUP_CODE_TTL_MS}.
 *
 * The cache keeps the code's hash only.
 */
export const cliSetupCodeService = {
  async create(params: { userId: string; organizationId: string }) {
    const setupCode = randomBytes(16).toString("base64url");
    const expiresAt = Date.now() + SETUP_CODE_TTL_MS;
    await write(setupCode, {
      userId: params.userId,
      organizationId: params.organizationId,
      expiresAt,
    });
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

/** A dialog gets a new code when this one has half its time left. */
const SETUP_CODE_TTL_MS = 30 * 60 * 1000;
const CACHE_UNAVAILABLE =
  "Sign-in status is temporarily unavailable. Run the command again.";

interface SetupCode {
  userId: string;
  organizationId: string;
  expiresAt: number;
}

/** By the code's hash: the cache does not keep the code itself. */
function setupKey(setupCode: string): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-setup-${createHash("sha256").update(setupCode).digest("hex")}`;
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
