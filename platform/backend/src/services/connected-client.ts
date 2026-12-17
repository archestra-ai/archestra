import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import {
  connectAgentLabel,
  oauthClientIdOf,
  signedInAgentId,
} from "@archestra/shared/connection-setup";
import {
  ConnectedClientModel,
  ConnectionSetupModel,
  OAuthClientModel,
  OAuthRefreshTokenModel,
} from "@/models";
import { lastDays } from "@/models/connected-client";
import { AGENT_RUNTIME_OAUTH_CLIENT_ID } from "@/services/agent-runtime/runtime-contract";
import type { ConnectedClientRecord } from "@/types";
import { connectClientForOAuthClient } from "./connected-client-oauth";

/** Traffic is read this far back, as on the Client connections tab. */
const LAST_SEEN_DAYS = 30;

/**
 * What the user connected. `appSignedIn`: the `archestra` app holds a
 * sign-in of theirs that has not expired, on some computer: it connects
 * their agents by itself. `clients`: their connected clients, most recently
 * connected first: redeemed setups, plus agents the gateway can tell apart
 * by their OAuth client while the user holds an unexpired token for one, set
 * up by hand or not. Merged with a setup entry, the earliest connect is kept
 * as the first and the latest as the last. A sign-in counts as a connect
 * once, when it was first consented to: token refreshes happen on every
 * launch and are not connects. Each client carries when its gateway or LLM
 * proxy traffic was last seen.
 */
export async function listConnectedClients(params: {
  organizationId: string;
  userId: string;
}): Promise<{ appSignedIn: boolean; clients: ConnectedClientRecord[] }> {
  const [redeemed, oauthClients, seen] = await Promise.all([
    ConnectedClientModel.listRedeemedForUser(params),
    OAuthClientModel.listWithUserTokens({
      userId: params.userId,
      activeOnly: true,
    }),
    ConnectedClientModel.getLastSeenForUser({
      ...params,
      window: lastDays(LAST_SEEN_DAYS),
    }),
  ]);
  // Newest gateway or LLM proxy call per Connect client.
  const lastSeen = new Map<string, Date>();
  for (const use of seen) {
    // An agent nobody listed is known to traffic only by its name.
    const key = use.agent.clientId ?? nameKey(use.agent.name);
    const prev = lastSeen.get(key);
    if (!prev || use.lastSeenAt > prev) lastSeen.set(key, use.lastSeenAt);
  }
  const byClient = new Map(redeemed.map((c) => [c.clientId, c]));
  // Every agent signed in to the gateway: a listed one under its Connect id,
  // any other under its own OAuth client.
  const signedIn = new Map<string, typeof oauthClients>();
  let appSignedIn = false;
  for (const c of oauthClients) {
    if (c.clientId === AGENT_RUNTIME_OAUTH_CLIENT_ID) continue;
    // The app is not one of the agents it connects.
    if (c.clientId === ARCHESTRA_CLI_OAUTH_CLIENT_ID) {
      appSignedIn = true;
      continue;
    }
    const id = connectClientForOAuthClient(c) ?? signedInAgentId(c.clientId);
    signedIn.set(id, [...(signedIn.get(id) ?? []), c]);
  }
  for (const [clientId, matches] of signedIn) {
    const first = Math.min(...matches.map((c) => c.firstIssuedAt.getTime()));
    const consents = matches.flatMap((c) =>
      c.consentedAt ? [c.consentedAt.getTime()] : [],
    );
    const consented = consents.length > 0 ? Math.max(...consents) : first;
    const client = byClient.get(clientId);
    if (client) {
      signedInSinceReport(client, matches);
      if (first < client.connectedAt.getTime())
        client.connectedAt = new Date(first);
      if (consented > client.lastConnectedAt.getTime())
        client.lastConnectedAt = new Date(consented);
      continue;
    }
    byClient.set(clientId, {
      clientId,
      name:
        connectAgentLabel(clientId) ??
        matches[0].name?.trim() ??
        "Unknown agent",
      platform: null,
      mcpGatewayId: null,
      llmProxyId: null,
      connectedAt: new Date(Math.min(first, consented)),
      lastConnectedAt: new Date(consented),
      deviceNames: [],
      lastSeenAt: null,
    });
  }
  for (const client of byClient.values()) {
    client.lastSeenAt =
      lastSeen.get(client.clientId) ??
      (oauthClientIdOf(client.clientId)
        ? (lastSeen.get(nameKey(client.name)) ?? null)
        : null);
  }
  return {
    // The app holds a token: signed in here only with a live sign-in that
    // connected in this organization.
    appSignedIn: appSignedIn && (await appSignedInHere(params)),
    clients: [...byClient.values()].sort(
      (a, b) => b.lastConnectedAt.getTime() - a.lastConnectedAt.getTime(),
    ),
  };
}

function nameKey(name: string): string {
  return `name:${name.trim().toLowerCase()}`;
}

/**
 * A sign-in the program reported as not done is done once the gateway issued
 * the agent a token after that report: the person signed in by hand, which
 * the program does not see.
 */
function signedInSinceReport(
  client: ConnectedClientRecord,
  tokens: readonly { lastIssuedAt: Date }[],
) {
  if (!client.signIn || client.signIn.state === "done" || !client.reportedAt)
    return;
  const reportedAt = Date.parse(client.reportedAt);
  const issued = Math.max(...tokens.map((t) => t.lastIssuedAt.getTime()));
  if (issued > reportedAt) {
    client.signIn = { state: "done", at: new Date(issued).toISOString() };
  }
}

/** Whether a live sign-in of the app has its setups in this organization. */
async function appSignedInHere(params: {
  organizationId: string;
  userId: string;
}): Promise<boolean> {
  const [grants, setups] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
    }),
    ConnectionSetupModel.listOfGrantsForUser(params),
  ]);
  const live = new Set(grants.map((grant) => grant.grantId));
  return setups.some(
    (setup) => setup.oauthGrantId !== null && live.has(setup.oauthGrantId),
  );
}
