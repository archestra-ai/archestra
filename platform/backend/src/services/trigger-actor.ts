import { hasAnyAgentTypeAdminPermission } from "@/auth";
import {
  serviceAccountIdFromUserId,
  serviceAccountUserId,
} from "@/auth/service-account-user-id";
import { AgentModel, AgentTeamModel } from "@/models";
import { ApiError } from "@/types";
import {
  mayRunWithOrganizationCredentials,
  organizationCredentialKeys,
} from "./agent-runtime/credentials";
import { requireCredentialAuthority } from "./service-account";

/**
 * A trigger that runs as a service account acts as it, so creating one takes
 * what issuing the account a credential takes, and the account itself must be
 * able to use the agent. Returns the actor's principal id.
 */
export async function requireServiceAccountActor(params: {
  userId: string;
  organizationId: string;
  serviceAccountId: string;
  agentId: string;
}): Promise<string> {
  const { userId, organizationId, serviceAccountId, agentId } = params;
  await requireCredentialAuthority({
    userId,
    organizationId,
    id: serviceAccountId,
  });
  const actorUserId = serviceAccountUserId(serviceAccountId);
  const canUse = await AgentTeamModel.userHasAgentAccess({
    userId: actorUserId,
    agentId,
    isAgentAdmin: await hasAnyAgentTypeAdminPermission({
      userId: actorUserId,
      organizationId,
    }),
    action: "use",
  });
  if (!canUse) {
    throw new ApiError(
      400,
      "The service account must have access to the selected agent",
    );
  }
  return actorUserId;
}

/**
 * A trigger runs as its actor, so changing what someone else's trigger runs
 * takes what running it takes: authority over the service account it runs
 * as, and, on an agent holding an organization credential, an admin.
 */
export async function requireMayChangeActorRun(params: {
  userId: string;
  organizationId: string;
  actorUserId: string;
  agentId: string;
  kind: "scheduled task" | "webhook trigger";
}): Promise<void> {
  const { userId, organizationId, actorUserId } = params;
  if (userId === actorUserId) return;
  // What a service account's trigger runs is what the account does.
  const actorServiceAccountId = serviceAccountIdFromUserId(actorUserId);
  if (actorServiceAccountId) {
    await requireCredentialAuthority({
      userId,
      organizationId,
      id: actorServiceAccountId,
    });
  }
  const agent = await AgentModel.findById(params.agentId);
  if (
    organizationCredentialKeys(agent?.runtime).length > 0 &&
    !(await mayRunWithOrganizationCredentials({ organizationId, userId }))
  ) {
    throw new ApiError(
      403,
      `Only admins can change what another person's ${params.kind} runs on this Agent, because it uses an organization credential.`,
    );
  }
}
