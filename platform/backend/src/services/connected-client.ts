import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import {
  connectAgentLabel,
  oauthClientIdOf,
  signedInAgentId,
} from "@archestra/shared/connection-setup";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import logger from "@/logging";
import {
  ArchestraCliGrantModel,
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
 * How long "Last active" is used again before it is read from traffic once
 * more. A few minutes old is fine for it; the read scans a person's month of
 * LLM and gateway calls.
 */
const LAST_SEEN_CACHE_TTL_MS = 5 * 60_000;
/**
 * An entry with a tombstone (an agent with no traffic yet) lives only this
 * long: a just-connected agent's first call shows within a minute, whatever
 * page read came between its connect and that call.
 */
const LAST_SEEN_TOMBSTONE_TTL_MS = 60_000;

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
 * proxy traffic was last seen, unless `lastSeen` is "omit": that read scans a
 * month of the user's traffic, and the Connect page shows the agents without
 * waiting for it.
 */
export async function listConnectedClients(params: {
  organizationId: string;
  userId: string;
  lastSeen?: "omit";
}): Promise<{ appSignedIn: boolean; clients: ConnectedClientRecord[] }> {
  const withLastSeen = params.lastSeen !== "omit";
  const [redeemed, oauthClients, cached] = await Promise.all([
    ConnectedClientModel.listRedeemedForUser(params),
    OAuthClientModel.listWithUserTokens({
      userId: params.userId,
      activeOnly: true,
    }),
    withLastSeen
      ? cacheManager.get<LastSeenEntry>(lastSeenCacheKey(params))
      : undefined,
  ]);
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
  if (withLastSeen) {
    const lastSeen = await lastSeenOf({
      ...params,
      keys: [...byClient.values()].flatMap(lastSeenKeys),
      cached,
    });
    for (const client of byClient.values()) {
      const [own, byName] = lastSeenKeys(client);
      client.lastSeenAt =
        lastSeen.get(own) ?? (byName ? lastSeen.get(byName) : null) ?? null;
    }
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
 * "Last active" of a person's agents as the cache keeps it, by the key each is
 * looked up under: when it was last seen, or null when it was not seen in the
 * window. A null is a tombstone: the agent is known to have no traffic, so it
 * does not send the next load back to the traffic until the entry expires. A
 * key that is missing was never read, and is.
 */
interface LastSeenEntry {
  lastSeen: Record<string, string | null>;
}

/**
 * Forgets the person's cached "Last active", so the next load reads it from
 * the traffic: an agent that was just connected starts its traffic now, and
 * its tombstone would hide it for minutes.
 */
export async function forgetLastSeen(params: {
  organizationId: string;
  userId: string;
}): Promise<void> {
  await cacheManager.delete(lastSeenCacheKey(params));
}

function lastSeenCacheKey(params: {
  organizationId: string;
  userId: string;
}): AllowedCacheKey {
  return `${CacheKey.ConnectedClientLastSeen}-${params.organizationId}-${params.userId}`;
}

/**
 * The keys a client's traffic is found under: its Connect id, and for an
 * agent known only from its gateway sign-in, its name as well, as traffic
 * that no app listed names it.
 */
function lastSeenKeys(client: ConnectedClientRecord): string[] {
  return oauthClientIdOf(client.clientId)
    ? [client.clientId, nameKey(client.name)]
    : [client.clientId];
}

/**
 * When each of `keys` was last seen: from the cached entry when it holds
 * every key (a tombstone counts), else from the traffic, which then replaces
 * the entry with a tombstone for each key that has none.
 */
async function lastSeenOf(params: {
  organizationId: string;
  userId: string;
  keys: string[];
  cached: LastSeenEntry | undefined;
}): Promise<Map<string, Date | null>> {
  const { keys, cached } = params;
  // No agent to look up: the traffic has nothing to say.
  if (keys.length === 0) return new Map();
  if (cached && keys.every((key) => Object.hasOwn(cached.lastSeen, key))) {
    return toDates(cached.lastSeen);
  }
  const seen = await ConnectedClientModel.getLastSeenForUser({
    organizationId: params.organizationId,
    userId: params.userId,
    window: lastDays(LAST_SEEN_DAYS),
  });
  // Newest gateway or LLM proxy call per Connect client.
  const newest = new Map<string, Date>();
  for (const use of seen) {
    // An agent nobody listed is known to traffic only by its name.
    const key = use.agent.clientId ?? nameKey(use.agent.name);
    const prev = newest.get(key);
    if (!prev || use.lastSeenAt > prev) newest.set(key, use.lastSeenAt);
  }
  const lastSeen: Record<string, string | null> = {};
  for (const [key, at] of newest) lastSeen[key] = at.toISOString();
  for (const key of keys) {
    if (!Object.hasOwn(lastSeen, key)) lastSeen[key] = null;
  }
  try {
    await cacheManager.set<LastSeenEntry>(
      lastSeenCacheKey(params),
      { lastSeen },
      Object.values(lastSeen).includes(null)
        ? LAST_SEEN_TOMBSTONE_TTL_MS
        : LAST_SEEN_CACHE_TTL_MS,
    );
  } catch (error) {
    // The next load reads the traffic again; nothing else depends on it.
    logger.warn({ error }, "connected clients: could not cache Last active");
  }
  return toDates(lastSeen);
}

function toDates(
  lastSeen: Record<string, string | null>,
): Map<string, Date | null> {
  return new Map(
    Object.entries(lastSeen).map(([key, at]) => [
      key,
      at === null ? null : new Date(at),
    ]),
  );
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
  const [grants, rows, setups] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId: params.userId,
    }),
    ArchestraCliGrantModel.listForUser(params),
    ConnectionSetupModel.listOfGrantsForUser(params),
  ]);
  const live = new Set(grants.map((grant) => grant.grantId));
  // A grant's own row names its organization, also with no setup (a
  // computer with no app to connect); a grant from before the rows has its
  // setups in this organization.
  return (
    rows.some((row) => live.has(row.grantId)) ||
    setups.some(
      (setup) => setup.oauthGrantId !== null && live.has(setup.oauthGrantId),
    )
  );
}
