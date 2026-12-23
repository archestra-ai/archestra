import { hasAnyAgentTypeAdminPermission } from "@/auth";
import { actorFromUserId } from "@/auth/service-account-user-id";
import { AgentTeamModel, ServiceAccountModel, UserModel } from "@/models";

/**
 * Checked when a trigger fires: its actor still exists and is active, and
 * may still use the agent. Throws with `label` naming the trigger kind.
 */
export async function assertActorMayRun(params: {
  actorUserId: string;
  organizationId: string;
  agentId: string;
  label: string;
}): Promise<ReturnType<typeof actorFromUserId>> {
  const { actorUserId, organizationId, label } = params;
  const principal = actorFromUserId(actorUserId);
  if (principal.kind === "serviceAccount") {
    const serviceAccount = await ServiceAccountModel.findById(
      principal.id,
      organizationId,
    );
    if (!serviceAccount) throw new Error(`${label} actor no longer exists`);
    if (serviceAccount.disabled) {
      throw new Error(`${label} actor is a disabled service account`);
    }
  } else {
    const user = await UserModel.getById(principal.id);
    if (!user) throw new Error(`${label} actor no longer exists`);
    if (user.softDeleted) {
      throw new Error(
        `${label} actor was deactivated in the identity provider`,
      );
    }
  }
  const hasAgentAccess = await AgentTeamModel.userHasAgentAccess({
    userId: actorUserId,
    agentId: params.agentId,
    isAgentAdmin: await hasAnyAgentTypeAdminPermission({
      userId: actorUserId,
      organizationId,
    }),
    action: "use",
  });
  if (!hasAgentAccess) {
    throw new Error(`${label} actor no longer has access to the target agent`);
  }
  return principal;
}
