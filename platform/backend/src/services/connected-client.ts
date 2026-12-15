import {
  connectAgentLabel,
  oauthClientIdOf,
  signedInAgentId,
} from "@archestra/shared/connection-setup";
import { withDbTransaction } from "@/database";
import logger from "@/logging";
import {
  ConnectedClientModel,
  OAuthClientModel,
  SkillShareLinkModel,
} from "@/models";
import { lastDays } from "@/models/connected-client";
import { AGENT_RUNTIME_OAUTH_CLIENT_ID } from "@/services/agent-runtime/runtime-contract";
import {
  ApiError,
  type ConnectedClientId,
  type ConnectedClientRecord,
  ConnectionSetupClientIdSchema,
} from "@/types";
import {
  connectClientForOAuthClient,
  isOAuthClientForConnectClient,
} from "./connected-client-oauth";
import { dropRevokedSkillShareLinkRepo } from "./skill-share-link";

/** Traffic is read this far back, as on the Client connections tab. */
const LAST_SEEN_DAYS = 30;

/**
 * The user's connected clients, most recently connected first: redeemed
 * setups, plus agents the gateway can tell apart by their OAuth client while
 * the user holds an unexpired token for one, set up by hand or not. Merged
 * with a setup entry, the earliest connect is kept as the first and the
 * latest as the last. A sign-in counts as a connect once, when it was first
 * consented to: token refreshes happen on every launch and are not connects.
 * Each client carries when its gateway or LLM proxy traffic was last seen.
 */
export async function listConnectedClients(params: {
  organizationId: string;
  userId: string;
}): Promise<ConnectedClientRecord[]> {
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
  for (const c of oauthClients) {
    if (c.clientId === AGENT_RUNTIME_OAUTH_CLIENT_ID) continue;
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
  return [...byClient.values()].sort(
    (a, b) => b.lastConnectedAt.getTime() - a.lastConnectedAt.getTime(),
  );
}

/** Audit snapshot of one user's connected client; null when not connected. */
export async function findConnectedClientForAudit(params: {
  organizationId: string;
  userId: string;
  clientId: string;
}): Promise<Record<string, unknown> | null> {
  const clients = await listConnectedClients(params);
  const client = clients.find((c) => c.clientId === params.clientId);
  return client ? { userId: params.userId, ...client } : null;
}

/**
 * Disconnect one of a user's connected clients on the server side: mark its
 * setups disconnected, revoke the user's gateway OAuth grant for that client
 * and the skill share links its setups created. Local config on the user's
 * machine is removed separately by /disconnect.md.
 *
 * No gateway cache to evict: user-bound token auth results are never cached
 * (see cacheTokenAuthResult in routes/mcp-gateway/utils.ts).
 */
export async function disconnectClient(params: {
  organizationId: string;
  userId: string;
  clientId: ConnectedClientId;
  actorUserId: string;
}): Promise<{
  setups: number;
  oauthClients: number;
  tokens: number;
  consents: number;
  shareLinks: number;
}> {
  const { organizationId, userId, clientId } = params;
  const result = await withDbTransaction(async (tx) => {
    // Agents set up by hand have no setup tickets, only an OAuth grant.
    const setupClientId = ConnectionSetupClientIdSchema.safeParse(clientId);
    const { count: setups, skillShareLinkIds } = setupClientId.success
      ? await ConnectedClientModel.revokeForUser({
          organizationId,
          userId,
          clientId: setupClientId.data,
          revokedByUserId: params.actorUserId,
          tx,
        })
      : { count: 0, skillShareLinkIds: [] };

    const oauthClients = (
      await OAuthClientModel.listWithUserTokens({ userId, tx })
    ).filter((oauthClient) =>
      // An agent nobody listed is disconnected by its own OAuth client.
      oauthClientIdOf(clientId)
        ? oauthClient.clientId === oauthClientIdOf(clientId)
        : isOAuthClientForConnectClient(clientId, oauthClient),
    );
    if (setups === 0 && oauthClients.length === 0) {
      throw new ApiError(404, "Connected client not found");
    }
    let tokens = 0;
    let consents = 0;
    for (const oauthClient of oauthClients) {
      const revoked = await OAuthClientModel.revokeUserGrant({
        clientId: oauthClient.clientId,
        userId,
        tx,
      });
      tokens += revoked.tokens;
      consents += revoked.consents;
    }

    const revokedLinkIds: string[] = [];
    for (const id of skillShareLinkIds) {
      if (await SkillShareLinkModel.revoke({ id, organizationId, tx })) {
        revokedLinkIds.push(id);
      }
    }

    return {
      setups,
      oauthClients: oauthClients.length,
      tokens,
      consents,
      revokedLinkIds,
    };
  });
  // As revoking a link on its own does: its materialized repo goes too.
  for (const id of result.revokedLinkIds) dropRevokedSkillShareLinkRepo(id);
  const { revokedLinkIds, ...counts } = result;
  const disconnected = { ...counts, shareLinks: revokedLinkIds.length };

  logger.info(
    {
      organizationId,
      userId,
      clientId,
      actorUserId: params.actorUserId,
      ...disconnected,
    },
    "disconnectClient: connected client disconnected",
  );
  return disconnected;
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
