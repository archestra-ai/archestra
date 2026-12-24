import ConnectionSetupModel from "@/models/connection-setup";
import type {
  ConnectClientMode,
  ConnectionRequestClient,
  PreviousConnectionSetup,
} from "@/types/client-connection";
import type {
  ConnectionSetup,
  ConnectionSetupClientId,
} from "@/types/connection-setup";

/** `revokedByAnother` is for the server's own decisions: the review leaves it out. */
type ReviewedConnectClient = ConnectionRequestClient & {
  /**
   * The setup a `current` app names was revoked, and not by its own person:
   * by an admin, whose account may be gone since. Archestra up to 1.5 let an
   * admin disconnect another person's client and kept who did it. Today only
   * the person revokes a setup, so only setups of before are like this.
   */
  revokedByAnother: boolean;
};

/**
 * The earlier choices each app of a batch request starts from on the approval
 * page, for the signed-in user only:
 *
 * 1. The setup the computer's receipt names, when it is the caller's own, in
 *    the caller's organization and for the same app (`receipt`). Anyone
 *    else's id is ignored, never reported.
 * 2. Else the caller's latest redeemed, unrevoked setup of that app on the
 *    same computer (`latest`).
 * 3. Else none: the row starts from the Connect page defaults.
 *
 * New apps start from the defaults.
 */
export async function reviewConnectClients(params: {
  clients: Array<{
    clientId: ConnectionSetupClientId;
    mode: ConnectClientMode;
    previousSetupId?: string;
  }>;
  deviceName: string | null;
  userId: string;
  organizationId: string;
}): Promise<ReviewedConnectClient[]> {
  const known = params.clients.filter((client) => client.mode !== "new");
  const owned = new Map(
    (
      await ConnectionSetupModel.findOwned({
        ids: known.flatMap((client) =>
          client.previousSetupId ? [client.previousSetupId] : [],
        ),
        userId: params.userId,
        organizationId: params.organizationId,
      })
    ).map((setup) => [setup.id, setup]),
  );
  const receiptOf = (client: (typeof known)[number]) => {
    const setup = client.previousSetupId
      ? owned.get(client.previousSetupId)
      : undefined;
    return setup?.clientId === client.clientId ? setup : undefined;
  };

  const latest = new Map(
    (
      await ConnectionSetupModel.findLatestRedeemed({
        userId: params.userId,
        organizationId: params.organizationId,
        clientIds: known
          .filter((client) => !receiptOf(client))
          .map((client) => client.clientId),
        deviceName: params.deviceName,
      })
    ).map((setup) => [setup.clientId, setup]),
  );

  const chosen = new Map<
    ConnectionSetupClientId,
    { setup: ConnectionSetup; source: PreviousConnectionSetup["source"] }
  >();
  for (const client of known) {
    const receipt = receiptOf(client);
    const fallback = latest.get(client.clientId);
    if (receipt)
      chosen.set(client.clientId, { setup: receipt, source: "receipt" });
    else if (fallback) {
      chosen.set(client.clientId, { setup: fallback, source: "latest" });
    }
  }
  const setups = [...chosen.values()].map(({ setup }) => setup);
  const [skillIds, pluginIds] = await Promise.all([
    ConnectionSetupModel.getSkillIdsBySetup(
      setups.filter((setup) => !setup.skillsDefault).map((setup) => setup.id),
    ),
    ConnectionSetupModel.getPluginIdsBySetup(
      setups.filter((setup) => !setup.pluginsDefault).map((setup) => setup.id),
    ),
  ]);

  return params.clients.map((client) => {
    const picked =
      client.mode === "new" ? undefined : chosen.get(client.clientId);
    const previous: PreviousConnectionSetup | null = picked
      ? {
          setupId: picked.setup.id,
          source: picked.source,
          mcpGatewayId: picked.setup.mcpGatewayId,
          provider: picked.setup.provider,
          proxyAuth: picked.setup.proxyAuth,
          model: picked.setup.model,
          baseUrl: picked.setup.baseUrl,
          includeSkills: picked.setup.includeSkills,
          skillIds: skillIds.get(picked.setup.id) ?? null,
          pluginIds: pluginIds.get(picked.setup.id) ?? null,
        }
      : null;
    const revokedInArchestra =
      client.mode === "current" &&
      picked?.source === "receipt" &&
      picked.setup.revokedAt !== null;
    return {
      clientId: client.clientId,
      mode: client.mode,
      previous,
      revokedInArchestra,
      revokedByAnother:
        revokedInArchestra && picked?.setup.revokedByUserId !== params.userId,
    };
  });
}
