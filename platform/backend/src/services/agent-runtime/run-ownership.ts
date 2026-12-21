import logger from "@/logging";
import {
  AgentRunModel,
  OAuthAccessTokenModel,
  VirtualApiKeyModel,
} from "@/models";
import McpDeploymentLeaseModel, {
  ClusterLeaseHeldError,
} from "@/models/mcp-deployment-lease";
import ServiceAccountModel from "@/models/service-account";
import type { AgentRunRecord } from "@/types";
import { agentRunGatewayTokenId } from "./runtime-contract";

// What every backend does the same way for a run it holds, wherever it works.

/** End what the run may do through the platform: its gateway token and key. */
export async function revokeAgentRunCredentials(
  session: AgentRunRecord,
): Promise<void> {
  if (session.actorKind === "serviceAccount" && session.gatewayTokenId) {
    await ServiceAccountModel.deleteToken({
      serviceAccountId: session.actorId,
      organizationId: session.organizationId,
      tokenId: session.gatewayTokenId,
    });
  } else if (session.actorKind === "user") {
    await OAuthAccessTokenModel.deleteById(agentRunGatewayTokenId(session.id));
  }
  if (!session.virtualApiKeyId) return;
  try {
    await VirtualApiKeyModel.delete(session.virtualApiKeyId);
  } catch (error) {
    logger.warn(
      { error, sessionId: session.id },
      "Failed to revoke an Agent Runtime run session's virtual key",
    );
    return;
  }
  await AgentRunModel.clearVirtualApiKey(session.id);
}

/**
 * Serialize a session's transitions across replicas. A lease held elsewhere
 * means another replica is doing this work, so we skip rather than duplicate
 * it — the caller learns nothing ran.
 */
export async function withAgentRunLease(
  session: Pick<AgentRunRecord, "id">,
  operation: () => Promise<void>,
): Promise<boolean> {
  try {
    await McpDeploymentLeaseModel.withLease(
      { scope: AGENT_RUN_LEASE_SCOPE, key: session.id },
      async (lease) => {
        await operation();
        await lease.assertOwned();
      },
    );
    return true;
  } catch (error) {
    if (error instanceof ClusterLeaseHeldError) return false;
    throw error;
  }
}

const AGENT_RUN_LEASE_SCOPE = "agent-run-transition";
