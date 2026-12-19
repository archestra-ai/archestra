import { createHash, randomBytes } from "node:crypto";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { ApiError } from "@/types";

/**
 * A setup code: the signed-in person's consent, carried in a command they
 * copy from Archestra (the login command of the Connect page, the MCP bridge
 * setup dialog's command). The `archestra` program sends it with the start
 * of its sign-in, and the start signs the computer in for that person with no
 * browser approval: the program gets its CLI grant, the one login of that
 * computer. It works once, and expires after {@link SETUP_CODE_TTL_MS}.
 *
 * The cache keeps the code's hash only.
 */
export const cliSetupCodeService = {
  async create(params: { userId: string; organizationId: string }) {
    const setupCode = randomBytes(16).toString("base64url");
    const expiresAt = Date.now() + SETUP_CODE_TTL_MS;
    try {
      await cacheManager.set(
        setupKey(setupCode),
        {
          userId: params.userId,
          organizationId: params.organizationId,
          expiresAt,
        } satisfies SetupCode,
        SETUP_CODE_TTL_MS,
      );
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
    // Taking the code serializes two starts with it across backend copies.
    let setup: SetupCode | undefined;
    try {
      setup = await cacheManager.getAndDelete<SetupCode>(
        setupKey(params.setupCode),
        { throwOnError: true },
      );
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

/** A command gets a new code when this one has half its time left. */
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
