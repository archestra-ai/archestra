import { randomBytes } from "node:crypto";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  cliSetupCodeService,
  type SetupCodePurpose,
} from "@/services/cli-setup-code";
import { grantDeviceKeyHash } from "@/services/desktop-mcp/desktop-device-grant-auth";
import type { ConnectionSetupPlatform } from "@/types";
import {
  DESKTOP_DEVICE_KEY_PREFIX,
  desktopTunnelService,
} from "./desktop-tunnel";

/**
 * The device of a computer's `archestra` program (its MCP bridge, session
 * uploads and Nocturne polls). It has no sign-in of its own: the program
 * registers it with the one sign-in of the computer (the CLI grant), and a
 * command copied from Archestra signs the computer in with a setup code.
 */
class DesktopDeviceRegistrationService {
  /**
   * A setup code of the signed-in user, for a command they copy from
   * Archestra (the MCP bridge setup dialog, the login command): its start
   * signs the computer in once, with no browser approval.
   */
  async createSetupCode(params: {
    userId: string;
    organizationId: string;
    purpose: SetupCodePurpose;
  }) {
    return cliSetupCodeService.create(params);
  }

  /**
   * Registers the device of the `archestra` program that holds a CLI grant,
   * with no approval: the grant is the person's approval. It replaces an
   * earlier device of the same user.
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
}

export const desktopDeviceRegistrationService =
  new DesktopDeviceRegistrationService();
