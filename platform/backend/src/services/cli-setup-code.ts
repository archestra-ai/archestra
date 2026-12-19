import { createHash, randomBytes } from "node:crypto";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { ApiError, type ConnectionSetupPlatform } from "@/types";

/**
 * A setup code: the signed-in person's consent, carried in a command they
 * copy from Archestra (the MCP bridge setup dialog, the login command of the
 * Connect page). The `archestra` program sends it with its start, and the
 * start signs the computer in for that person with no browser approval:
 * `archestra bridge start` registers the device, `archestra login` gets the
 * CLI grant. It works once, for whichever start comes first, and expires
 * after {@link SETUP_CODE_TTL_MS}.
 *
 * The cache keeps the code's hash only. After its use it keeps which device
 * it signed in, for the dialog that shows it.
 */
export const cliSetupCodeService = {
  async create(params: { userId: string; organizationId: string }) {
    const setupCode = randomBytes(16).toString("base64url");
    const expiresAt = Date.now() + SETUP_CODE_TTL_MS;
    await write(setupCode, {
      userId: params.userId,
      organizationId: params.organizationId,
      expiresAt,
      linked: null,
    });
    return { setupCode, expiresAt: new Date(expiresAt).toISOString() };
  },

  /**
   * Uses the code: the person it signs in, or a 410 with `expired` when it
   * is unknown, expired or already used. `device` is what the dialog of the
   * code then shows.
   */
  async use(params: {
    setupCode: string;
    device: { deviceName: string; platform: ConnectionSetupPlatform };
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
    if (!setup || setup.expiresAt <= Date.now() || setup.linked) {
      // A used code stays, for the dialog that shows its device.
      if (setup && setup.expiresAt > Date.now()) {
        await rewrite(key, setup).catch(() => undefined);
      }
      throw new ApiError(410, params.expired);
    }
    // For the dialog only: the sign-in goes on if this write fails.
    await rewrite(key, { ...setup, linked: params.device }).catch(
      () => undefined,
    );
    return { userId: setup.userId, organizationId: setup.organizationId };
  },

  /**
   * The device this code signed in, for the person who got the code; null
   * while the code is unused, and for a code that is not theirs or expired.
   */
  async linkedDevice(params: { setupCode: string; userId: string }) {
    let setup: SetupCode | undefined;
    try {
      setup = await cacheManager.get<SetupCode>(setupKey(params.setupCode), {
        throwOnError: true,
      });
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
    if (
      !setup ||
      setup.expiresAt <= Date.now() ||
      setup.userId !== params.userId
    ) {
      return null;
    }
    return setup.linked;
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
  /** The device the code signed in; null while it is unused. */
  linked: { deviceName: string; platform: ConnectionSetupPlatform } | null;
}

/** By the code's hash: the cache does not keep the code itself. */
function setupKey(setupCode: string): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-setup-${createHash("sha256").update(setupCode).digest("hex")}`;
}

async function write(setupCode: string, setup: SetupCode): Promise<void> {
  await rewrite(setupKey(setupCode), setup);
}

async function rewrite(key: AllowedCacheKey, setup: SetupCode): Promise<void> {
  try {
    await cacheManager.set(
      key,
      setup,
      Math.max(1, setup.expiresAt - Date.now()),
    );
  } catch {
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}
