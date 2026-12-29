import type { ConnectedDevice } from "@/lib/connected-device.query";
import { programUpdateInstruction } from "@/lib/mcp/mcp-bridge-command";
import { PROGRAM_NAME } from "../connect-program.utils";

interface DeviceProgramUpdateNotice {
  title: string;
  /** The explanation: the command to run, and the words around it. */
  text: { before: string; command: string; after: string };
}

/** The system of a device, for a reader who cannot see its logo. */
export function devicePlatformLabel(
  platform: ConnectedDevice["platform"],
): string {
  return platform ? PLATFORM_LABEL[platform] : "Unknown system";
}

/**
 * The notice of a device whose app is not the version this deployment
 * serves, or null when there is nothing to update. The text is in three
 * parts, so the page can show the command as code.
 *
 * See {@link programUpdateInstruction} for who runs the command.
 */
export function deviceProgramUpdateNotice(
  device: Pick<ConnectedDevice, "programUpdate" | "programAutoUpdate">,
): DeviceProgramUpdateNotice | null {
  if (!device.programUpdate) return null;
  const { version } = device.programUpdate;
  return {
    title: version
      ? `A new version of the ${PROGRAM_NAME} app (${version}) is available`
      : `A new version of the ${PROGRAM_NAME} app is available`,
    text: programUpdateInstruction(device),
  };
}

// ===

const PLATFORM_LABEL: Record<
  NonNullable<ConnectedDevice["platform"]>,
  string
> = {
  macos: "macOS",
  linux: "Linux",
  windows: "Windows",
};
