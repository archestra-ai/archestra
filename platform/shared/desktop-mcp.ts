/**
 * The first version of the `archestra` program whose MCP bridge applies the
 * arguments a user adds to the command of a desktop MCP server. A program
 * from before it does not know the `arguments` key of its config: it starts
 * the command with no arguments of the user. Keep it equal to the `version`
 * of `platform/desktop/Cargo.toml` that first has the arguments.
 */
export const DESKTOP_MCP_ARGUMENTS_MIN_PROGRAM_VERSION = "0.1.2";

/**
 * Whether a device's program applies the arguments of its user, from the
 * version its MCP bridge reported. A device that reported no version, or one
 * that is not a version, does not: nothing says that it knows arguments.
 */
export function programAppliesDesktopMcpArguments(
  version: string | null | undefined,
): boolean {
  return isAtLeast(version, DESKTOP_MCP_ARGUMENTS_MIN_PROGRAM_VERSION);
}

/**
 * The first version of the `archestra` program whose MCP bridge updates by
 * itself on macOS and Linux. On Windows each version does. Keep it equal to
 * the `version` of `platform/desktop/Cargo.toml` that first has it.
 */
export const MCP_BRIDGE_AUTO_UPDATE_MIN_PROGRAM_VERSION = "0.1.9";

/**
 * Whether the MCP bridge of a device can update by itself, from the system
 * of the device and the version its MCP bridge reported. A macOS or Linux
 * device that reported no version does not: it runs a program from before
 * the versions were reported.
 */
export function programUpdatesByItself(device: {
  platform: string;
  version: string | null | undefined;
}): boolean {
  return (
    device.platform === "windows" ||
    isAtLeast(device.version, MCP_BRIDGE_AUTO_UPDATE_MIN_PROGRAM_VERSION)
  );
}

/**
 * Whether the program Archestra serves is an update of the one a device
 * runs, by the rule of the program itself (`update::update_of` in
 * `platform/desktop`): another file, of the same version or a newer one.
 * Never an older one, and never one whose version is unknown: the device
 * would not install it, so a page must not offer it. A device that reported
 * no version (or one that is not a version) runs a program from before the
 * versions were reported, and any version is newer.
 */
export function isProgramUpdate(params: {
  served: { version: string | null; sha256: string };
  device: { version: string | null | undefined; sha256: string };
}): boolean {
  const { served, device } = params;
  if (served.sha256.toLowerCase() === device.sha256.toLowerCase()) {
    return false;
  }
  if (!parseProgramVersion(served.version)) return false;
  if (!parseProgramVersion(device.version)) return true;
  return isAtLeast(served.version, device.version as string);
}

// === Internal helpers

/**
 * Whether a version is `first` or a later one. A text that is not a version
 * is not.
 */
function isAtLeast(version: string | null | undefined, first: string): boolean {
  const reported = parseProgramVersion(version);
  const firstNumbers = parseProgramVersion(first);
  if (!reported || !firstNumbers) return false;
  const length = Math.max(reported.length, firstNumbers.length);
  for (let index = 0; index < length; index++) {
    const difference = (reported[index] ?? 0) - (firstNumbers[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * The numbers of a dotted version, or null for a text that is not one. What
 * comes after a `-` or a `+` is not compared: `0.1.2-dev`, the name of a
 * local build, is `0.1.2`.
 */
function parseProgramVersion(
  version: string | null | undefined,
): number[] | null {
  const match = PROGRAM_VERSION_PATTERN.exec(version?.trim() ?? "");
  return match ? match[1].split(".").map(Number) : null;
}

const PROGRAM_VERSION_PATTERN = /^v?(\d{1,9}(?:\.\d{1,9}){0,3})(?:[-+].*)?$/;
