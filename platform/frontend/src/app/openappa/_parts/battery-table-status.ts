import { isBuiltInCatalogId } from "@archestra/shared";
import type { PolicyBattery } from "@/lib/openappa-batteries.query";
import { batteryDisplayName } from "./battery-display-name";
import type {
  BatteryEnvironmentStatus,
  BatteryTableStatus,
} from "./battery-status";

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
      return "configured";
  }
}

/**
 * The servers of one named environment a battery rules. A server names its
 * environment where servers of one name are told apart; one that names none
 * is placed by its catalog entry.
 */
export function batteryServersIn(params: {
  battery: Pick<PolicyBattery, "servers"> | null;
  /** The environment's id. */
  environment: string;
  /** The id of the environment a catalog entry is in, when that is known. */
  environmentOf: (catalogId: string) => string | null | undefined;
}): PolicyBattery["servers"] {
  const { battery, environment, environmentOf } = params;
  return (battery?.servers ?? []).filter((server) =>
    server.environment === null
      ? server.catalogId !== null &&
        environmentOf(server.catalogId) === environment
      : server.environment === environment,
  );
}

/**
 * A battery's table status for one named environment: its own connection
 * where its policy includes the battery, ready or not, and otherwise the
 * organization's, which it follows where that one rules a server of it.
 */
export function batteryEnvironmentStatus(params: {
  battery: PolicyBattery | null;
  /** The environment's id. */
  environment: string;
  environmentOf: (catalogId: string) => string | null | undefined;
}): BatteryEnvironmentStatus {
  const { battery, environment } = params;
  if (!battery) return "not_connected";
  const connection = battery.connections.find(
    (candidate) => candidate.environment === environment,
  );
  if (connection) return connection.ready ? "own" : "credential";
  if (!battery.organization) return "not_connected";
  // A battery that rules the organization rules every environment's calls,
  // and so does one bound to a built-in server, which serves them all.
  return battery.scope === "organization" ||
    battery.servers.some(
      (server) =>
        server.catalogId !== null && isBuiltInCatalogId(server.catalogId),
    ) ||
    batteryServersIn(params).length > 0
    ? "follows"
    : "not_connected";
}

/** How an environment's status reads in the table. */
export function batteryEnvironmentStatusLabel(params: {
  status: BatteryEnvironmentStatus;
  /** The built-in environment's name. */
  builtInName: string;
}): string {
  switch (params.status) {
    case "own":
      return "Own connection";
    case "credential":
      return "Needs a credential";
    case "follows":
      return `Follows ${params.builtInName}`;
    case "not_connected":
      return "Not connected";
  }
}

/** What an environment's problem status means and what to do; null for the rest. */
export function batteryEnvironmentStatusHint(params: {
  status: BatteryEnvironmentStatus;
  /** The battery's name. */
  battery: string;
  /** The environment's name. */
  environment: string;
}): string | null {
  const { status, battery, environment } = params;
  return status === "credential"
    ? `Choose a credential for ${environment}. Until then, ${batteryDisplayName(battery)} in ${environment} works as it did before.`
    : null;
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
      if (credentials.some(({ key }) => key === null))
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
    case "not_configured":
      return null;
  }
}
