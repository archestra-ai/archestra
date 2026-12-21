import { z } from "zod";
import { ConnectionSetupPlatformSchema } from "./connection-setup";
import { DesktopDeviceServerViewSchema } from "./desktop-mcp";

/**
 * One computer the `archestra` app is signed in on, for the signed-in user:
 * the sign-in itself, the agents it connected there, and what the app on
 * that computer reports. One sign-in covers all of it, and so does its
 * revocation. What the Connect page reads.
 */
export const ConnectedDeviceSchema = z.object({
  /** Names the device in the revoke route. */
  id: z.string(),
  /** The hostname the app reported. */
  name: z.string(),
  /** Null when no program on the computer said which system it runs. */
  platform: ConnectionSetupPlatformSchema.nullable(),
  /** When the app signed in on the computer. */
  signedInAt: z.date(),
  /**
   * When the app, or an agent it connected, last reached Archestra; null
   * when nothing says.
   */
  lastActiveAt: z.date().nullable(),
  /** The app on the computer is reaching Archestra now. */
  online: z.boolean(),
  /** The agents the app connected on the computer. */
  agents: z.array(z.object({ clientId: z.string(), name: z.string() })),
  /** The version of the app the computer reported, or null with none. */
  programVersion: z.string().nullable(),
  /**
   * Set when Archestra serves another program for the computer than the one
   * it runs. `version` is the served version, null when it is not known.
   */
  programUpdate: z.object({ version: z.string().nullable() }).nullable(),
  /** Whether the app on the computer updates by itself. */
  programAutoUpdate: z.boolean(),
  /** The MCP servers the app runs on the computer. */
  servers: z.array(DesktopDeviceServerViewSchema),
});
export type ConnectedDevice = z.infer<typeof ConnectedDeviceSchema>;

/** A connected device with what its revocation ends. */
export interface ConnectedDeviceRecord extends ConnectedDevice {
  /** The app's sign-in on the computer; null for a computer with none. */
  grantId: string | null;
  /** The row the app's MCP servers and session uploads run under. */
  desktopDeviceId: string | null;
}
