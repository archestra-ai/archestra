import DesktopDeviceModel from "@/models/desktop-device";
import type { ConnectionSetupPlatform } from "@/types";
import { desktopTunnelService } from "./desktop-tunnel";

/**
 * The desktop device of a computer (the MCP bridge's tunnel and the session
 * uploads) comes from the sign-in of the `archestra` program there, its CLI
 * grant: there is no sign-in of the device itself. The program registers the
 * device with a `connect` token of the grant, with no approval, and then
 * identifies it with short-lived `device` tokens of the same grant
 * (`desktopDeviceOfToken` in `services/archestra-cli-grant.ts`). Revoking the
 * grant deletes the device.
 */
export const desktopDeviceRegistrationService = {
  /**
   * Registers the device of the grant's computer, replacing an earlier device
   * of the same user. The answer names the device's tunnel.
   */
  async registerForGrant(params: {
    grantId: string;
    userId: string;
    organizationId: string;
    deviceName: string;
    platform: ConnectionSetupPlatform;
  }): Promise<{ tunnelId: string }> {
    const device = await DesktopDeviceModel.replaceForUser({
      organizationId: params.organizationId,
      userId: params.userId,
      name: params.deviceName,
      platform: params.platform,
      oauthGrantId: params.grantId,
    });
    return { tunnelId: desktopTunnelService.tunnelIdForDevice(device.id) };
  },
};
