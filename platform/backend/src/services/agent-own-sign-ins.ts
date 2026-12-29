import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import { oauthAgentIdOf } from "@archestra/shared/connection-setup";
import type { Transaction } from "@/database";
import {
  ConnectionSetupModel,
  OAuthClientModel,
  OAuthRefreshTokenModel,
} from "@/models";
import {
  connectClientForOAuthClient,
  isHostedOAuthClient,
} from "@/services/connected-client-oauth";
import { type ConnectionSetup, readConnectionSetupResult } from "@/types";

/**
 * Ends the gateway sign-ins that the agents of one sign-in of the app hold
 * with their own OAuth client (tokens and consent), as the sign-in ends: a
 * revoke of the computer, `archestra logout`, or a replayed refresh token.
 * Call it in the sign-in's revoke transaction, before its setups are
 * revoked: `setups` are the sign-in's own.
 *
 * Such a sign-in names no computer and is the user's in every organization,
 * so it ends only for an agent that no other live sign-in of the app has
 * connected, in any organization. A hosted connector (claude.ai's) is on no
 * computer and stays.
 */
export async function endAgentOwnSignIns(params: {
  grantId: string;
  setups: readonly ConnectionSetup[];
  tx: Transaction;
}): Promise<void> {
  const { grantId, setups, tx } = params;
  const userId = setups[0]?.userId;
  if (!userId) return;
  const leaving = connectedAgentIds(setups);
  if (leaving.size === 0) return;

  // Another sign-in of the user that ends now would read this one as live,
  // and this one that one: both would keep an agent they both had.
  await OAuthRefreshTokenModel.lockUserGrantEnds({ userId, tx });
  const [grants, allSetups] = await Promise.all([
    OAuthRefreshTokenModel.listLiveGrants({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      userId,
      tx,
    }),
    ConnectionSetupModel.listOfGrantsForUser({ userId, tx }),
  ]);
  const others = new Set(
    grants.map((grant) => grant.grantId).filter((id) => id !== grantId),
  );
  for (const agent of connectedAgentIds(
    allSetups.filter(
      (setup) => setup.oauthGrantId !== null && others.has(setup.oauthGrantId),
    ),
  )) {
    leaving.delete(agent);
  }
  if (leaving.size === 0) return;

  const signedIn = await OAuthClientModel.listWithUserTokens({ userId, tx });
  for (const client of signedIn) {
    if (isHostedOAuthClient(client)) continue;
    const agent = connectClientForOAuthClient(client);
    if (agent && leaving.has(agent)) {
      await OAuthClientModel.revokeUserGrant({
        clientId: client.clientId,
        userId,
        tx,
      });
    }
  }
}

// === Internal helpers

/** The agents connected by these setups, as they sign in to the gateway. */
function connectedAgentIds(setups: readonly ConnectionSetup[]): Set<string> {
  const agents = new Set<string>();
  for (const setup of setups) {
    if (!setup.consumedAt || setup.revokedAt) continue;
    if (readConnectionSetupResult(setup.connectResult)?.disconnectedAt) {
      continue;
    }
    agents.add(oauthAgentIdOf(setup.clientId));
  }
  return agents;
}
