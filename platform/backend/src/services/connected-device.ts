import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import { connectAgentLabel } from "@archestra/shared/connection-setup";
import type { Transaction } from "@/database";
import {
  ArchestraCliGrantModel,
  ConnectionSetupModel,
  OAuthRefreshTokenModel,
} from "@/models";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS,
  revokeArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import {
  type DesktopDeviceView,
  listDesktopDevicesForUser,
} from "@/services/desktop-mcp/desktop-device";
import { grantDeviceKeyHash } from "@/services/desktop-mcp/desktop-device-grant-auth";
import {
  type ConnectedDeviceRecord,
  type ConnectionSetup,
  readConnectionSetupResult,
} from "@/types";

/**
 * The computers the `archestra` app is signed in on for one user, most
 * recently active first. A computer is one sign-in of the app (a CLI
 * grant, with its row in `archestra_cli_grants`): the grant says which
 * computer, its setups which agents (none on a computer with nothing to
 * set up), and the desktop device registered for the grant whether it is
 * online, its version and its MCP servers.
 *
 * A device that its grant registered with no key is that grant's. A device
 * with a key is paired with a grant by the hostname and the system the same
 * program reported, else it is a computer of its own.
 */
export async function listConnectedDevices(params: {
  organizationId: string;
  userId: string;
}): Promise<ConnectedDeviceRecord[]> {
  const [live, grantRows, setups, [desktop], desktopRow] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
    }),
    ArchestraCliGrantModel.listForUser(params),
    ConnectionSetupModel.listOfGrantsForUser(params),
    listDesktopDevicesForUser(params),
    DesktopDeviceModel.findByUserId(params.userId),
  ]);
  const rows = new Map(grantRows.map((row) => [row.grantId, row]));
  // A live grant with no row (issued by a backend copy from before the table)
  // gets its row from its setups, so it is listed and can be revoked.
  const missing = live
    .map((grant) => grant.grantId)
    .filter((grantId) => !rows.has(grantId));
  for (const row of await ArchestraCliGrantModel.restore(missing)) {
    if (row.organizationId === params.organizationId)
      rows.set(row.grantId, row);
  }

  const devices: ConnectedDeviceRecord[] = [];
  // Newest use first, so a computer that signed in twice pairs a device of
  // no grant with the sign-in it uses now.
  const grants = [...live].sort(
    (a, b) => b.lastIssuedAt.getTime() - a.lastIssuedAt.getTime(),
  );
  let unpaired: DesktopDeviceView | null = desktop ?? null;
  // The grant that registered the device with no key: its key hash names
  // the grant ([`grantDeviceKeyHash`]).
  const deviceGrantId =
    grants.find(
      (grant) => desktopRow?.keyHash === grantDeviceKeyHash(grant.grantId),
    )?.grantId ?? null;
  for (const grant of grants) {
    // A grant of another organization has no row here.
    const row = rows.get(grant.grantId);
    if (!row) continue;
    // Newest first.
    const own = setups.filter((setup) => setup.oauthGrantId === grant.grantId);
    const named = own.find((setup) => setup.deviceName?.trim());
    const name = row.deviceName?.trim() || named?.deviceName?.trim() || null;
    const platform =
      row.platform ?? (named ?? own[0])?.platform ?? unpaired?.platform;
    const paired =
      unpaired &&
      (deviceGrantId
        ? deviceGrantId === grant.grantId
        : name && platform && sameComputer(unpaired, { name, platform }))
        ? unpaired
        : null;
    if (paired) unpaired = null;
    devices.push({
      id: grant.grantId,
      grantId: grant.grantId,
      desktopDeviceId: paired?.id ?? null,
      name: name ?? paired?.name ?? UNNAMED,
      platform: platform ?? null,
      signedInAt: row.createdAt,
      lastActiveAt: latest(grant.lastIssuedAt, paired?.lastPolledAt ?? null),
      agents: connectedAgents(own),
      ...reported(paired),
      online: (paired?.online ?? false) || holdsLiveToken(grant.lastIssuedAt),
    });
  }
  if (unpaired) {
    devices.push({
      id: unpaired.id,
      grantId: null,
      desktopDeviceId: unpaired.id,
      name: unpaired.name,
      platform: unpaired.platform,
      signedInAt: unpaired.createdAt,
      lastActiveAt: unpaired.lastPolledAt,
      agents: [],
      ...reported(unpaired),
    });
  }
  return devices.sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      (b.lastActiveAt?.getTime() ?? 0) - (a.lastActiveAt?.getTime() ?? 0),
  );
}

/**
 * Ends everything one computer does as the user: the app's sign-in with the
 * setups of its agents, and the device its MCP servers and session uploads
 * run under. The app on the computer finds its sign-in refused and asks to
 * log in again. `false`: the user has no such device.
 */
export async function revokeConnectedDevice(params: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<boolean> {
  const device = (await listConnectedDevices(params)).find(
    (candidate) => candidate.id === params.id,
  );
  if (!device) return false;
  const { desktopDeviceId } = device;
  const deleteDesktopDevice = async (tx?: Transaction) => {
    if (!desktopDeviceId) return;
    await DesktopDeviceModel.deleteForUser({
      id: desktopDeviceId,
      userId: params.userId,
      tx,
    });
  };
  // One transaction: a failure leaves the computer signed in and listed,
  // so the person can revoke it again.
  if (device.grantId) {
    await revokeArchestraCliGrant(device.grantId, deleteDesktopDevice);
  } else {
    await deleteDesktopDevice();
  }
  return true;
}

/**
 * The audit snapshot of a connected device: what it is, whose, and the
 * agents its sign-in connected. Never a token or a key. Null: no such
 * device in the organization.
 */
export async function findConnectedDeviceForAudit(
  id: string,
  organizationId: string,
): Promise<Record<string, unknown> | null> {
  // A computer is a grant (its id), which may have no setup at all, or a
  // device of no grant.
  const grant = await ArchestraCliGrantModel.findOrRestore(id);
  if (!grant || grant.organizationId !== organizationId) {
    return DesktopDeviceModel.findByIdForAudit(id, organizationId);
  }
  const setups = (await ConnectionSetupModel.findByGrantId(id)).filter(
    (setup) => setup.organizationId === organizationId,
  );
  const named = setups.find((setup) => setup.deviceName?.trim());
  return {
    id,
    name: grant.deviceName?.trim() || named?.deviceName?.trim() || UNNAMED,
    platform: grant.platform ?? named?.platform ?? setups[0]?.platform ?? null,
    userId: grant.userId,
    agents: connectedAgents(setups).map((agent) => agent.clientId),
  };
}

// === Internal helpers

/** For a sign-in whose app reported no hostname. */
const UNNAMED = "Unnamed computer";

/** The same program reported both names, so they match to the letter. */
function sameComputer(
  a: Pick<DesktopDeviceView, "name" | "platform">,
  b: Pick<DesktopDeviceView, "name" | "platform">,
): boolean {
  return (
    a.platform === b.platform &&
    a.name.trim().toLowerCase() === b.name.trim().toLowerCase()
  );
}

/**
 * A signed-in computer is online while its MCP bridge polls, or while it
 * holds a token of its sign-in that has not expired: its apps and the
 * program get a fresh one at least that often while they are in use. A
 * computer whose bridge is off is not shown offline next to a "Last active"
 * of seconds ago.
 */
function holdsLiveToken(lastIssuedAt: Date): boolean {
  return (
    Date.now() - lastIssuedAt.getTime() <=
    ARCHESTRA_CLI_ACCESS_TOKEN_TTL_SECONDS * 1000
  );
}

/** What the app on the computer reports; nothing for one with no device. */
function reported(
  device: DesktopDeviceView | null,
): Pick<
  ConnectedDeviceRecord,
  | "online"
  | "programVersion"
  | "programUpdate"
  | "programAutoUpdate"
  | "servers"
> {
  return {
    online: device?.online ?? false,
    programVersion: device?.programVersion ?? null,
    programUpdate: device?.programUpdate ?? null,
    programAutoUpdate: device?.programAutoUpdate ?? false,
    servers: device?.servers ?? [],
  };
}

/** The agents of a sign-in that are connected now, one entry per agent. */
function connectedAgents(
  setups: ConnectionSetup[],
): ConnectedDeviceRecord["agents"] {
  const agents = new Map<string, string>();
  for (const setup of setups) {
    if (!setup.consumedAt || setup.revokedAt) continue;
    if (readConnectionSetupResult(setup.connectResult)?.disconnectedAt) {
      continue;
    }
    if (!agents.has(setup.clientId)) {
      agents.set(
        setup.clientId,
        connectAgentLabel(setup.clientId) ?? setup.clientId,
      );
    }
  }
  return [...agents]
    .map(([clientId, name]) => ({ clientId, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function latest(a: Date, b: Date | null): Date {
  return b && b > a ? b : a;
}
