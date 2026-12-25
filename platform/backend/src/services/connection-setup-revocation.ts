import type {
  ConnectResultDetails,
  ConnectResultOutcome,
} from "@archestra/shared/connect";
import { type Transaction, withDbTransaction } from "@/database";
import logger from "@/logging";
import ConnectionSetupModel from "@/models/connection-setup";
import SkillMarketplaceCredentialModel from "@/models/skill-marketplace-credential";
import SkillShareLinkModel from "@/models/skill-share-link";
import { sha256Hex } from "@/services/connect-tickets";
import { dropRevokedSkillShareLinkRepo } from "@/services/skill-share-link";
import {
  ApiError,
  type ConnectionSetup,
  readConnectionSetupResult,
} from "@/types";

/**
 * Revokes one setup by the revoke token its plan carried: `archestra
 * disconnect`, or a connect that failed. Revoking an already revoked setup
 * succeeds again.
 *
 * This legacy cst path revokes only this setup and its skills link. The virtual
 * key, passthrough key, OAuth grants and other setups stay. A connect-token
 * revoke instead uses revokeArchestraCliGrant and ends the whole CLI grant.
 */
export async function revokeConnectionSetup(revokeToken: string) {
  const revoked = await withDbTransaction(async (tx) => {
    const setup = await ConnectionSetupModel.revokeByRevokeTokenHash({
      revokeTokenHash: sha256Hex(revokeToken),
      tx,
    });
    if (!setup) return null;
    const link = setup.skillShareLinkId
      ? await SkillShareLinkModel.revoke({
          id: setup.skillShareLinkId,
          organizationId: setup.organizationId,
          tx,
        })
      : null;
    await SkillMarketplaceCredentialModel.deleteForConnectionSetup({
      connectionSetupId: setup.id,
      tx,
    });
    return { setup, shareLinkId: link?.id ?? null };
  });
  if (!revoked) throw new ApiError(404, UNKNOWN_TOKEN);
  // As revoking a link on its own does: its materialized repo goes too.
  if (revoked.shareLinkId) dropRevokedSkillShareLinkRepo(revoked.shareLinkId);
  return revoked.setup;
}

/** Revoke one already-identified setup inside the caller's transaction. */
export async function revokeConnectionSetupById(params: {
  setupId: string;
  /** Who revokes it, when that is not the setup's own person. */
  revokedByUserId?: string;
  tx: Transaction;
}): Promise<{ shareLinkId: string | null }> {
  const setup = await ConnectionSetupModel.revokeById({
    id: params.setupId,
    revokedByUserId: params.revokedByUserId,
    tx: params.tx,
  });
  if (!setup) return { shareLinkId: null };
  const link = setup.skillShareLinkId
    ? await SkillShareLinkModel.revoke({
        id: setup.skillShareLinkId,
        organizationId: setup.organizationId,
        tx: params.tx,
      })
    : null;
  await SkillMarketplaceCredentialModel.deleteForConnectionSetup({
    connectionSetupId: setup.id,
    tx: params.tx,
  });
  return { shareLinkId: link?.id ?? null };
}

/**
 * The program's report of one app's outcome. A failed connect revokes the
 * setup. An applied one keeps what the report carries: the parts after the
 * setup, the sign-in again once it ends. A report that carries neither
 * leaves the setup's result as it is.
 *
 * `disconnected`: the program took the setup off its computer and kept it
 * to connect again. The setup, its skills link and every credential stay as
 * they are; the Connect page shows it as not connected until an applied
 * result or a fresh plan.
 */
export async function recordConnectionSetupResult(params: {
  setup: ConnectionSetup;
  outcome: ConnectResultOutcome;
  details?: ConnectResultDetails;
}): Promise<void> {
  const { setup, outcome } = params;
  if (outcome === "failed") {
    const { shareLinkId } = await withDbTransaction((tx) =>
      revokeConnectionSetupById({ setupId: setup.id, tx }),
    );
    if (shareLinkId) dropRevokedSkillShareLinkRepo(shareLinkId);
    return;
  }
  if (outcome === "disconnected") {
    await ConnectionSetupModel.mergeConnectResult({
      id: setup.id,
      report: { disconnectedAt: new Date().toISOString() },
    });
    logger.info({ setupId: setup.id }, "connection setup disconnected");
    return;
  }
  const { parts, signIn } = params.details ?? {};
  const wasDisconnected = Boolean(
    readConnectionSetupResult(setup.connectResult)?.disconnectedAt,
  );
  if (!parts && !signIn && !wasDisconnected) return;
  await ConnectionSetupModel.mergeConnectResult({
    id: setup.id,
    report: {
      ...(parts ? { parts } : {}),
      ...(signIn ? { signIn } : {}),
      ...(parts || signIn ? { reportedAt: new Date().toISOString() } : {}),
      ...(wasDisconnected ? { disconnectedAt: null } : {}),
    },
  });
  logger.info(
    {
      setupId: setup.id,
      parts: parts?.map((part) => `${part.part}:${part.state}`),
      signIn: signIn?.state,
    },
    "connection setup result",
  );
}

export async function recordConnectResult(params: {
  revokeToken: string;
  outcome: ConnectResultOutcome;
  /** The parts of the setup and the gateway sign-in, from a program that reports them. */
  details?: ConnectResultDetails;
}): Promise<void> {
  if (params.outcome === "failed") {
    await revokeConnectionSetup(params.revokeToken);
    return;
  }
  const setup = await ConnectionSetupModel.findByRevokeTokenHash(
    sha256Hex(params.revokeToken),
  );
  if (!setup) throw new ApiError(404, UNKNOWN_TOKEN);
  return recordConnectionSetupResult({
    setup,
    outcome: params.outcome,
    details: params.details,
  });
}

// === Internal helpers

const UNKNOWN_TOKEN = "Unknown setup token";
