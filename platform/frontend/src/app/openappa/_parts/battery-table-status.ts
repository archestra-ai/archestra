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
      // A shared key that can be chosen is a credential the battery waits for.
      // A battery that names none has nothing to choose, so its status stays.
      return battery.missingSharedKey?.variable ? "credential" : "configured";
  }
}

/**
 * What a battery on more than one MCP server cannot do without its shared key,
 * and the way out; null when it lacks none. The table sends the reader to the
 * battery's dialog, and the dialog to the row under the notice.
 */
export function missingSharedKeyNote(
  battery: PolicyBattery | null,
  place: "table" | "dialog",
): string | null {
  const missing = battery?.missingSharedKey;
  if (!battery || !missing) return null;
  if (missing.variable === null)
    return "This battery reads each person's own key and has no shared key. With more than one MCP server attached, it cannot look up who is in an audience, so changes to data that other people can see can be stopped. No credential fixes this. Keep the battery on one server, or add a shared key to its package.";
  const label = battery.credentialNotes.find(
    (note) => note.variable === missing.variable,
  )?.label;
  const name = label ? `${label} (${missing.variable})` : missing.variable;
  const needs = `With more than one MCP server attached, this battery needs the shared key ${name}.`;
  if (missing.key !== null)
    return `${needs} The credential ${missing.key} has no value for the organization, so changes to data that other people can see are stopped. ${ADD_VALUE}`;
  return `${needs} Until it is set, changes to data that other people can see are stopped. ${
    place === "table"
      ? "Open the battery and choose a credential for it under Credentials."
      : "Choose a credential for it below."
  }`;
}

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
      // Its own credentials are set: the one it waits for is the shared key.
      if (battery.status !== "missing_credentials")
        return missingSharedKeyNote(battery, "table");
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
      const only = servers.length === 1 ? servers[0].catalogId : null;
      return only
        ? `The tools of ${catalogName(only)} have "__" in their prefix. Batteries cannot check these tools.`
        : 'The tools of an attached MCP server have "__" in their prefix. Batteries cannot check these tools.';
    }
    case "configured":
      return missingSharedKeyNote(battery, "table");
    case "not_configured":
      return null;
  }
}
