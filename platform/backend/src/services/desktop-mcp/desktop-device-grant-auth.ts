import DesktopDeviceModel from "@/models/desktop-device";
import {
  archestraCliGrantOrganizationId,
  authenticateArchestraCliConnectToken,
} from "@/services/archestra-cli-grant";
import type { DesktopDevice } from "@/types";

/**
 * The device of the person whose `archestra` program holds a CLI grant, for
 * a `connect` token of that grant: the program authenticates its MCP bridge,
 * its session uploads and its Dreamer polls with the one sign-in of
 * `archestra login`, and holds no device key of its own. Archestra keeps one
 * device for each person, which the grant registered
 * (`POST /api/desktop-devices/grant`). Null: the person has no device in the
 * organization of the grant. A token that is not a valid `connect` token of
 * a grant throws 401.
 */
export async function deviceOfCliGrantToken(
  token: string,
): Promise<DesktopDevice | null> {
  const subject = await authenticateArchestraCliConnectToken(token);
  const organizationId = await archestraCliGrantOrganizationId(subject.grantId);
  if (!organizationId) return null;
  const device = await DesktopDeviceModel.findByUserId(subject.userId);
  return device?.organizationId === organizationId ? device : null;
}
