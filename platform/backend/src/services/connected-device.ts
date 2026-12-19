import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import { connectAgentLabel } from "@archestra/shared/connection-setup";
import { type Transaction, withDbTransaction } from "@/database";
import {
  ConnectionSetupModel,
  OAuthClientModel,
  OAuthRefreshTokenModel,
} from "@/models";
import DesktopDeviceModel from "@/models/desktop-device";
import { revokeArchestraCliGrant } from "@/services/archestra-cli-grant";
import {
  connectClientForOAuthClient,
  isHostedOAuthClient,
} from "@/services/connected-client-oauth";
import {
  type DesktopDeviceView,
  listDesktopDevicesForUser,
} from "@/services/desktop-mcp/desktop-device";
import {
  type ConnectedDeviceRecord,
  type ConnectionSetup,
  readConnectionSetupResult,
} from "@/types";

/**
 * The computers the `archestra` app is signed in on for one user, most
 * recently active first. A computer is one sign-in of the app (a CLI
 * grant): its setups say which computer and which agents, and the device
 * the app registered with that sign-in says whether it is online, its
 * version and its MCP servers.
 *
 * The device row has no link to the sign-in: both carry the hostname and
 * the system the same program reported, and that pairs them. A device with
 * no sign-in of the app (one from the earlier sign-in of the MCP bridge
 * alone) is a computer of its own.
 */
export async function listConnectedDevices(params: {
  organizationId: string;
  userId: string;
}): Promise<ConnectedDeviceRecord[]> {
  const [grants, setups, [desktop]] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
    }),
    ConnectionSetupModel.listOfGrantsForUser(params),
    listDesktopDevicesForUser(params),
  ]);

  const devices: ConnectedDeviceRecord[] = [];
  // Newest use first, so a computer that signed in twice pairs its device
  // with the sign-in it uses now.
  const live = [...grants].sort(
    (a, b) => b.lastIssuedAt.getTime() - a.lastIssuedAt.getTime(),
  );
  let unpaired: DesktopDeviceView | null = desktop ?? null;
  for (const grant of live) {
    // Newest first. A grant of another organization has no setup here.
    const own = setups.filter((setup) => setup.oauthGrantId === grant.grantId);
    const named = own.find((setup) => setup.deviceName?.trim());
    const newest = own[0];
    if (!newest) continue;
    const name = named?.deviceName?.trim() ?? null;
    const platform = (named ?? newest).platform;
    const paired =
      unpaired && name && sameComputer(unpaired, { name, platform })
        ? unpaired
        : null;
    if (paired) unpaired = null;
    devices.push({
      id: grant.grantId,
      grantId: grant.grantId,
      desktopDeviceId: paired?.id ?? null,
      name: name ?? paired?.name ?? UNNAMED,
      platform,
      signedInAt: new Date(
        Math.min(...own.map((setup) => setup.createdAt.getTime())),
      ),
      lastActiveAt: latest(grant.lastIssuedAt, paired?.lastPolledAt ?? null),
      agents: connectedAgents(own),
      ...reported(paired),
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
 * setups of its agents, the device its MCP servers and session uploads run
 * under, and the gateway sign-ins its agents hold of their own. The app on
 * the computer finds its sign-in refused and asks to log in again. `false`:
 * the user has no such device.
 *
 * An agent's own gateway sign-in names no computer, so it ends only for an
 * agent that no other computer of the user still has connected: the same
 * agent there keeps its sign-in.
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
  const elsewhere = await agentsOnOtherComputers({
    userId: params.userId,
    grantId: device.grantId,
  });
  const leaving = new Set<string>(
    device.agents
      .map((agent) => agent.clientId)
      .filter((clientId) => !elsewhere.has(clientId)),
  );
  const endWithDevice = async (tx: Transaction) => {
    if (desktopDeviceId) {
      await DesktopDeviceModel.deleteForUser({
        id: desktopDeviceId,
        userId: params.userId,
        tx,
      });
    }
    if (leaving.size === 0) return;
    const signedIn = await OAuthClientModel.listWithUserTokens({
      userId: params.userId,
      tx,
    });
    for (const client of signedIn) {
      // A hosted connector (claude.ai on the web) is on no computer.
      if (isHostedOAuthClient(client)) continue;
      const agent = connectClientForOAuthClient(client);
      if (agent && leaving.has(agent)) {
        await OAuthClientModel.revokeUserGrant({
          clientId: client.clientId,
          userId: params.userId,
          tx,
        });
      }
    }
  };
  // One transaction: a failure leaves the computer signed in and listed,
  // so the person can revoke it again.
  if (device.grantId) {
    await revokeArchestraCliGrant(device.grantId, endWithDevice);
  } else {
    await withDbTransaction(endWithDevice);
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
  const setups = (await ConnectionSetupModel.findByGrantId(id)).filter(
    (setup) => setup.organizationId === organizationId,
  );
  if (setups.length === 0) {
    return DesktopDeviceModel.findByIdForAudit(id, organizationId);
  }
  const named = setups.find((setup) => setup.deviceName?.trim());
  return {
    id,
    name: named?.deviceName?.trim() ?? UNNAMED,
    platform: (named ?? setups[0]).platform,
    userId: setups[0].userId,
    agents: connectedAgents(setups).map((agent) => agent.clientId),
  };
}

// === Internal helpers

/**
 * The agents the app connected on the user's other computers, in every
 * organization: an agent's own gateway sign-in is the user's, not one
 * organization's.
 */
async function agentsOnOtherComputers(params: {
  userId: string;
  grantId: string | null;
}): Promise<Set<string>> {
  const [grants, setups] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
    }),
    ConnectionSetupModel.listOfGrantsForUser({ userId: params.userId }),
  ]);
  const others = new Set(
    grants
      .map((grant) => grant.grantId)
      .filter((grantId) => grantId !== params.grantId),
  );
  const theirs = setups.filter(
    (setup) => setup.oauthGrantId !== null && others.has(setup.oauthGrantId),
  );
  return new Set(connectedAgents(theirs).map((agent) => agent.clientId));
}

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
