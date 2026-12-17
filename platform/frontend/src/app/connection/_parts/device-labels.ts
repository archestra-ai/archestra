import type { ConnectedDevice } from "@/lib/connected-device.query";
import {
  desktopServerErrorSentence,
  deviceServerStateLabel,
} from "@/lib/mcp/desktop-mcp";
import { programUpdateInstruction } from "@/lib/mcp/mcp-bridge-command";

interface DeviceProgramUpdateNotice {
  title: string;
  /** The explanation: the command to run, and the words around it. */
  text: { before: string; command: string; after: string };
}

/** The Agents column of a device: the agents the app connected on it. */
export function deviceAgentsLabel(
  device: Pick<ConnectedDevice, "agents">,
): string | null {
  if (device.agents.length === 0) return null;
  return device.agents.map((agent) => agent.name).join(", ");
}

/**
 * The MCP Servers column of a device: how many of its MCP servers run, and
 * how many failed when any did. Null for a device that is not online: it
 * reports no states, so none are known.
 */
export function deviceServersLabel(
  device: Pick<ConnectedDevice, "online" | "servers">,
): { running: string; failed: string | null } | null {
  if (!device.online) return null;
  const count = (state: DeviceServer["state"]) =>
    device.servers.filter((server) => server.state === state).length;
  const failed = count("failed");
  return {
    running: `${count("running")} running`,
    failed: failed > 0 ? `${failed} failed` : null,
  };
}

/**
 * The MCP servers of a device, as its open row lists them: failed ones
 * first, then the others in the order the device has them. A failed server
 * has its error as one plain sentence, as the MCP Registry shows it.
 */
export function deviceServerRows(servers: DeviceServer[]): DeviceServerRow[] {
  const failed = servers.filter((server) => server.state === "failed");
  const others = servers.filter((server) => server.state !== "failed");
  return [...failed, ...others].map((server) => {
    const error =
      server.state === "failed"
        ? desktopServerErrorSentence({
            error: server.lastError,
            name: server.name,
            command: server.command,
            url: server.url,
          })
        : null;
    return {
      catalogId: server.catalogId,
      name: server.name,
      icon: server.iconUrl ?? server.icon,
      state: deviceServerStateLabel(server.state),
      failed: server.state === "failed",
      running: server.state === "running",
      error,
    };
  });
}

/** The system of a device, for a reader who cannot see its logo. */
export function devicePlatformLabel(
  platform: ConnectedDevice["platform"],
): string {
  return PLATFORM_LABEL[platform];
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
      ? `A new version of the Archestra app (${version}) is available`
      : "A new version of the Archestra app is available",
    text: programUpdateInstruction(device),
  };
}

// ===

type DeviceServer = ConnectedDevice["servers"][number];

interface DeviceServerRow {
  catalogId: string;
  name: string;
  /** An emoji, or the link to the image of the catalog item; null with none. */
  icon: string | null;
  /** "Running", "Failed" and so on; null when the device reported none. */
  state: string | null;
  failed: boolean;
  running: boolean;
  /** Why it failed, as one plain sentence. */
  error: string | null;
}

const PLATFORM_LABEL: Record<ConnectedDevice["platform"], string> = {
  macos: "macOS",
  linux: "Linux",
  windows: "Windows",
};
