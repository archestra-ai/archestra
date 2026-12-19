import { randomBytes } from "node:crypto";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import DesktopDeviceModel from "@/models/desktop-device";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import {
  deniedRedirect,
  type ExchangeRecord,
  exchangeAuthorizationCode,
  exchangeRecord,
  issueAuthorizationCode,
  type LoopbackRedirect,
  newRequestSecret,
} from "@/services/loopback-sign-in";
import { grantDeviceKeyHash } from "@/services/desktop-mcp/desktop-device-grant-auth";
import { ApiError, type ConnectionSetupPlatform } from "@/types";
import {
  DESKTOP_DEVICE_KEY_PREFIX,
  desktopTunnelService,
} from "./desktop-tunnel";

/**
 * Sign-in of a tunnel client (the MCP bridge), approved by its user in the
 * browser, with no code to compare: an authorization code with PKCE over a
 * loopback redirect (`services/loopback-sign-in.ts`).
 *
 * The tunnel client starts a request with its loopback `redirectUri` and
 * opens the approval page. The user approves; the browser takes an
 * authorization code to the tunnel client, which exchanges it for its device
 * key. The device key is derived from the request's secret, which only the
 * exchange reveals, so the raw key exists only on the device: this service
 * stores hashes.
 *
 * A setup code (`services/cli-setup-code.ts`), from the command of the MCP
 * bridge setup dialog, is the user's approval itself: the start registers
 * the device right away, and the dialog shows it linked.
 *
 * Pending requests live in the shared cache, so each step can land on a
 * different backend copy. The flow mirrors the coding-agent approval in
 * `services/client-connection.ts`.
 */
class DesktopDeviceSignInService {
  /**
   * A setup code for the signed-in user's setup dialog. It goes into the
   * command the dialog shows; the command's start then signs the device in.
   */
  async createSetupCode(params: { userId: string; organizationId: string }) {
    return cliSetupCodeService.create(params);
  }

  /**
   * Registers the device of the `archestra` program that holds a CLI grant,
   * with no approval: the grant is the person's approval. As an approved
   * sign-in, it replaces an earlier device of the same user.
   *
   * `withoutKey`: the program authenticates its device with the `connect`
   * tokens of its grant (`grantId`), and gets no device key: the device is
   * bound to that grant ({@link grantDeviceKeyHash}), and no key of it
   * exists.
   */
  async registerForGrant(params: {
    userId: string;
    organizationId: string;
    grantId: string;
    deviceName: string;
    platform: ConnectionSetupPlatform;
    withoutKey?: boolean;
  }): Promise<{ deviceKey?: string; tunnelId: string }> {
    const deviceKey = `${DESKTOP_DEVICE_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
    const device = await DesktopDeviceModel.replaceForUser({
      organizationId: params.organizationId,
      userId: params.userId,
      name: params.deviceName,
      platform: params.platform,
      keyHash: params.withoutKey
        ? grantDeviceKeyHash(params.grantId)
        : desktopTunnelService.hashDeviceKey(deviceKey),
    });
    const tunnelId = desktopTunnelService.tunnelIdForDevice(device.id);
    return params.withoutKey ? { tunnelId } : { deviceKey, tunnelId };
  }

  /**
   * Starts a sign-in. With a setup code it is approved at once: the answer
   * has the device key. Without one, the user approves it on the page at
   * `verificationPath`.
   */
  async start(
    params: {
      deviceName: string;
      platform: ConnectionSetupPlatform;
      /** From the command of a setup dialog: the user's approval. */
      setupCode?: string;
    } & LoopbackRedirect,
  ): Promise<
    | { approved: { deviceKey: string; tunnelId: string } }
    | {
        id: string;
        exchangeKey: string;
        verificationPath: string;
        expiresAt: string;
      }
  > {
    if (params.setupCode) {
      const owner = await cliSetupCodeService.use({
        setupCode: params.setupCode,
        device: { deviceName: params.deviceName, platform: params.platform },
        expired: SETUP_CODE_EXPIRED,
      });
      const deviceKey = `${DESKTOP_DEVICE_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const device = await DesktopDeviceModel.replaceForUser({
        organizationId: owner.organizationId,
        userId: owner.userId,
        name: params.deviceName,
        platform: params.platform,
        keyHash: desktopTunnelService.hashDeviceKey(deviceKey),
      });
      return {
        approved: {
          deviceKey,
          tunnelId: desktopTunnelService.tunnelIdForDevice(device.id),
        },
      };
    }
    const id = randomBytes(24).toString("hex");
    const secret = newRequestSecret();
    const expiresAt = Date.now() + TTL_MS;
    const redirect: LoopbackRedirect = {
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
    };
    const pending: Pending = {
      deviceName: params.deviceName,
      platform: params.platform,
      id,
      expiresAt,
      keyHash: desktopTunnelService.hashDeviceKey(
        `${DESKTOP_DEVICE_KEY_PREFIX}${secret.deviceCode}`,
      ),
      redirect,
      exchange: exchangeRecord(secret, redirect),
    };
    await writeState(pendingKey(id), pending, TTL_MS);
    return {
      id,
      exchangeKey: secret.exchangeKey,
      verificationPath: `/devices/approve?request=${id}`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * The device a setup code signed in, for the dialog of the user who got
   * the code; null while there is none, and for a code that is not theirs
   * or expired.
   */
  async linkedForSetupCode(params: { setupCode: string; userId: string }) {
    return cliSetupCodeService.linkedDevice(params);
  }

  /** What the approval page shows about a pending request. */
  async get(id: string) {
    const pending = await readState<Pending>(pendingKey(id));
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new ApiError(410, REQUEST_GONE);
    }
    return {
      deviceName: pending.deviceName,
      platform: pending.platform,
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
  }

  /**
   * The user's answer. Approval registers the device for that user, which
   * replaces an earlier device of the same user. `redirectTo`: where the
   * browser takes the answer to the tunnel client.
   */
  async decide(params: {
    id: string;
    decision: "approve" | "deny";
    userId: string;
    organizationId: string;
  }) {
    // Taking the request serializes competing answers across backend copies.
    const pending = await takeState<Pending>(pendingKey(params.id));
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new ApiError(410, REQUEST_GONE);
    }
    if (params.decision === "deny") {
      return {
        status: "denied" as const,
        deviceName: pending.deviceName,
        redirectTo: deniedRedirect(pending.redirect),
      };
    }
    const device = await DesktopDeviceModel.replaceForUser({
      organizationId: params.organizationId,
      userId: params.userId,
      name: pending.deviceName,
      platform: pending.platform,
      keyHash: pending.keyHash,
    });
    let redirectTo: string;
    try {
      redirectTo = await issueAuthorizationCode({
        keyOf: codeKey,
        redirect: pending.redirect,
        exchange: pending.exchange,
        extra: {
          tunnelId: desktopTunnelService.tunnelIdForDevice(device.id),
        } satisfies CodeExtra,
        requestExpiresAt: pending.expiresAt,
      });
    } catch {
      throw new ApiError(503, CACHE_UNAVAILABLE);
    }
    return {
      status: "approved" as const,
      deviceName: pending.deviceName,
      redirectTo,
    };
  }

  /**
   * The tunnel client's exchange of the authorization code the browser
   * brought it: its device key and tunnel id. Single use.
   */
  async exchange(params: {
    code: string;
    codeVerifier: string;
    exchangeKey: string;
  }): Promise<{ deviceKey: string; tunnelId: string }> {
    const { record, deviceCode } = await exchangeAuthorizationCode<CodeExtra>({
      ...params,
      keyOf: codeKey,
      refusal: CODE_REFUSED,
      unavailable: CACHE_UNAVAILABLE,
    });
    return {
      deviceKey: `${DESKTOP_DEVICE_KEY_PREFIX}${deviceCode}`,
      tunnelId: record.tunnelId,
    };
  }
}

export const desktopDeviceSignInService = new DesktopDeviceSignInService();

// === Internal helpers

const TTL_MS = 10 * 60 * 1000;
const REQUEST_GONE =
  "This sign-in request expired or was already answered. Start the MCP bridge again.";
const CACHE_UNAVAILABLE =
  "Sign-in status is temporarily unavailable. Start the MCP bridge again.";
const CODE_REFUSED =
  "This sign-in expired or was already used. Start the MCP bridge again.";
const SETUP_CODE_EXPIRED =
  "This setup command expired. Copy a new one from Archestra.";

interface Pending {
  id: string;
  deviceName: string;
  platform: ConnectionSetupPlatform;
  expiresAt: number;
  keyHash: string;
  redirect: LoopbackRedirect;
  exchange: ExchangeRecord;
}

interface CodeExtra {
  tunnelId: string;
}

function pendingKey(id: string): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-pending-${id}`;
}

function codeKey(codeHash: string): AllowedCacheKey {
  return `${CacheKey.DesktopDeviceSignIn}-code-${codeHash}`;
}

async function readState<T>(key: AllowedCacheKey): Promise<T | undefined> {
  try {
    return await cacheManager.get<T>(key, { throwOnError: true });
  } catch {
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}

async function takeState<T>(key: AllowedCacheKey): Promise<T | undefined> {
  try {
    return await cacheManager.getAndDelete<T>(key, { throwOnError: true });
  } catch {
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}

async function writeState<T>(
  key: AllowedCacheKey,
  value: T,
  ttl: number,
): Promise<void> {
  try {
    await cacheManager.set(key, value, ttl);
  } catch {
    throw new ApiError(503, CACHE_UNAVAILABLE);
  }
}
