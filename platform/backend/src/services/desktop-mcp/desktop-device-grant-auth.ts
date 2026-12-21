import { createHash } from "node:crypto";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  archestraCliGrantOrganizationId,
  authenticateArchestraCliConnectToken,
} from "@/services/archestra-cli-grant";
import type { DesktopDevice } from "@/types";

/**
 * The key hash of a device that a CLI grant registered with no key
 * (`withoutKey`): it binds the device to that grant. Only the grant's own
 * `connect` tokens authenticate the device: not a token of another grant of
 * the person (another computer), and never a device that has a key. No device
 * key can have this hash: a key that is sent starts with the device key
 * prefix, and this value does not.
 */
export function grantDeviceKeyHash(grantId: string): string {
  return createHash("sha256").update(`grant-device:${grantId}`).digest("hex");
}

/**
 * The device that the person's `archestra` program registered with its CLI
 * grant and no key, for a `connect` token of that grant: the program
 * authenticates its MCP bridge, its session uploads and its Nocturne polls with
 * the one sign-in of `archestra login`. Null: no such device (the grant has
 * none, or another registration replaced it). A token that is not a valid
 * `connect` token of a grant throws 401.
 */
export async function deviceOfCliGrantToken(
  token: string,
): Promise<DesktopDevice | null> {
  const subject = await authenticateArchestraCliConnectToken(token);
  const device = await DesktopDeviceModel.findByKeyHash(
    grantDeviceKeyHash(subject.grantId),
  );
  if (!device || device.userId !== subject.userId) return null;
  const organizationId = await archestraCliGrantOrganizationId(subject.grantId);
  return device.organizationId === organizationId ? device : null;
}
