import type { PolicyBattery } from "@/lib/openappa-batteries.query";
import type { BatteryTableStatus } from "./battery-status";

/**
 * A battery's table status, from the status the current policy text gives it.
 * An entry no package answers (`unavailable`) composes nothing, so it reads as
 * not configured here; the Policy page marks its line.
 */
export function batteryTableStatus(
  battery: PolicyBattery | null,
): BatteryTableStatus {
  if (!battery) return "not_configured";
  switch (battery.status) {
    case "missing_credentials":
      return "credential";
    case "server_missing":
      return "server";
    case "naming_conflict":
      return "conflict";
    case "unavailable":
      return "not_configured";
    case "active":
    case "unrouted":
    case "refused":
      return attachedCatalogs(battery).size > 1 &&
        battery.principalCredentials.length > 0
        ? "conflict"
        : "configured";
  }
}

/** A person's own key comes from their connection to one server. */
const attachedCatalogs = ({ servers }: PolicyBattery) =>
  new Set(servers.flatMap(({ catalogId }) => catalogId ?? []));

const ADD_VALUE = "Add the value in Settings › Credentials.";

/**
 * What a problem status means for this battery and where to fix it; null for a
 * status that needs nothing. Each case follows the backend check that sets it.
 */
export function batteryStatusHint(params: {
  battery: PolicyBattery | null;
  catalogName: (catalogId: string) => string;
}): string | null {
  const { battery, catalogName } = params;
  if (!battery) return null;
  const { credentials, servers } = battery;
  switch (batteryTableStatus(battery)) {
    case "credential": {
      if (credentials.some(({ key, optional }) => key === null && !optional))
        return "Choose a credential for this battery. Open the battery and select one under Credentials.";
      return credentials.length === 1
        ? `The credential ${credentials[0].key} has no value for the organization. ${ADD_VALUE}`
        : `A credential of this battery has no value for the organization. ${ADD_VALUE}`;
    }
    case "server":
      return servers.length === 0
        ? "This battery is not attached to an MCP server. Open the battery and attach a server."
        : "The MCP server attached to this battery was uninstalled. Install it again, or open the battery and attach a different server.";
    case "conflict": {
      // A target more than one server carries resolves to no single catalog.
      const shared = servers.filter(({ catalogId }) => catalogId === null);
      if (shared.length > 0)
        return `More than one MCP server has the tool prefix ${shared
          .map(({ target }) => target)
          .join(", ")}. The battery cannot tell which server to check.`;
      if (battery.status !== "naming_conflict")
        return "This battery uses each person's own connection, so it works with one MCP server only. Open the battery and detach the others.";
      const only = servers.length === 1 ? servers[0].catalogId : null;
      return only
        ? `The tools of ${catalogName(only)} have "__" in their prefix. Batteries cannot check these tools.`
        : 'The tools of an attached MCP server have "__" in their prefix. Batteries cannot check these tools.';
    }
    case "configured":
    case "not_configured":
      return null;
  }
}
