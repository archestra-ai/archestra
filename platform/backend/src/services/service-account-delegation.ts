// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import logger from "@/logging";
import AgentTeamModel from "@/models/agent-team";
import MemberModel from "@/models/member";
import ServiceAccountModel from "@/models/service-account";
import ServiceAccountDelegationModel from "@/models/service-account-delegation";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import UserModel from "@/models/user";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { ApiError } from "@/types";
import type { A2AActor } from "@/types/a2a-actor";
import type {
  DelegationPausedReason,
  DelegationScope,
  DelegationStatus,
  MyDelegationResponse,
  OnBehalfOfInput,
  OnBehalfOfResponse,
  SelectServiceAccountDelegation,
} from "@/types/service-account-delegation";

/**
 * A service account acting on behalf of a person (RFC 8693 delegation).
 *
 * When the account runs an allowed agent, the agent's tools that resolve
 * credentials at call time use the person's connections, and an Agent Runtime
 * run that needs a person's own LLM account (a subscription or plan) uses the
 * person's. Nothing else about the account changes: it signs in, and is
 * authorized, as itself.
 *
 * The confused-deputy rules, all checked on every tool call:
 * - Only the person can approve it, in an interactive session of their own:
 *   not with an API key, not by an administrator viewing as them, and not by
 *   an agent through a built-in tool (there is none).
 * - It covers only the agents it names. A subagent is a different agent, so
 *   it does not inherit the delegation.
 * - The approval is for what the person saw: the agents' versions, who can
 *   sign in as the account (its federated credentials), and the schedules
 *   that run as it. If an agent's prompt or tools change, a credential is
 *   added or changed, or a schedule is added or made to run something else, it
 *   pauses until the person approves again.
 * - An account with an API key pauses it: a key signs in without a workload
 *   identity, so anyone holding one could act as the person.
 * - The person must still be an active member who can use every agent.
 */

type Caller = { userId: string; organizationId: string };

/**
 * Set or clear who the account acts on behalf of. Anyone who may edit the
 * account can propose it; it does nothing until the person approves it.
 */
export async function setOnBehalfOf(params: {
  caller: Caller;
  serviceAccountId: string;
  input: OnBehalfOfInput | null;
}): Promise<void> {
  const { caller, serviceAccountId, input } = params;
  const { organizationId } = caller;
  if (input === null) {
    await ServiceAccountDelegationModel.delete({
      serviceAccountId,
      organizationId,
    });
    return;
  }
  await validateOnBehalfOf({ organizationId, input });
  await ServiceAccountDelegationModel.upsert({
    serviceAccountId,
    organizationId,
    userId: input.userId,
    agentIds: input.agentIds,
    createdBy: caller.userId,
  });
}

/** Refuse a delegation to a non-member or to agents that do not exist. */
export async function validateOnBehalfOf(params: {
  organizationId: string;
  input: OnBehalfOfInput;
}): Promise<void> {
  const { organizationId, input } = params;
  if (!(await MemberModel.getByUserId(input.userId, organizationId))) {
    throw new ApiError(400, "The person is not a member of this organization");
  }
  const agentIds = [...new Set(input.agentIds)];
  const names = await ServiceAccountDelegationModel.getAgentNames(agentIds, {
    organizationId,
  });
  if (names.size !== agentIds.length) {
    throw new ApiError(400, "Agent not found");
  }
}

/** The delegation as shown on the account, or null when it has none. */
export async function describeOnBehalfOf(params: {
  serviceAccountId: string;
  organizationId: string;
}): Promise<OnBehalfOfResponse | null> {
  const delegation =
    await ServiceAccountDelegationModel.findByServiceAccountId(params);
  if (!delegation) return null;
  const [{ status, pausedReasons }, user] = await Promise.all([
    evaluate(delegation),
    UserModel.getById(delegation.userId),
  ]);
  return toResponse(delegation, user?.name ?? null, status, pausedReasons);
}

/** The delegations naming the caller, with what they would approve. */
export async function listMyDelegations(
  caller: Caller,
  options?: {
    /**
     * The person's own subscription a run of the agent by the account uses,
     * by name, or null on a company key. Without it, none is named.
     */
    subscriptionOf?: (agentId: string) => Promise<string | null>;
  },
): Promise<MyDelegationResponse[]> {
  const delegations = await ServiceAccountDelegationModel.listForUser(caller);
  return Promise.all(
    delegations.map(async (delegation) => {
      const [
        evaluation,
        account,
        credentials,
        agentNames,
        live,
        schedules,
        webhookTriggers,
        subscriptions,
      ] = await Promise.all([
        evaluate(delegation),
        ServiceAccountModel.findAccount(
          delegation.serviceAccountId,
          caller.organizationId,
        ),
        ServiceAccountFederatedCredentialModel.listForServiceAccount({
          serviceAccountId: delegation.serviceAccountId,
          organizationId: caller.organizationId,
        }),
        ServiceAccountDelegationModel.getAgentNames(delegation.agentIds, {
          organizationId: caller.organizationId,
        }),
        ServiceAccountDelegationModel.getLiveScope({
          serviceAccountId: delegation.serviceAccountId,
          organizationId: caller.organizationId,
          agentIds: delegation.agentIds,
        }),
        ServiceAccountDelegationModel.listSchedules(
          delegation.serviceAccountId,
        ),
        ServiceAccountDelegationModel.listWebhookTriggers(
          delegation.serviceAccountId,
        ),
        Promise.all(
          delegation.agentIds.map(
            async (id) => (await options?.subscriptionOf?.(id)) ?? null,
          ),
        ),
      ]);
      return {
        ...toResponse(
          delegation,
          null,
          evaluation.status,
          evaluation.pausedReasons,
        ),
        serviceAccount: {
          id: delegation.serviceAccountId,
          name: account?.name ?? "",
          description: account?.description ?? null,
        },
        agents: delegation.agentIds.map((id, index) => ({
          id,
          name: agentNames.get(id) ?? id,
          version: live.agentVersions[id] ?? 0,
          subscription: subscriptions[index],
        })),
        federatedCredentials: credentials.map((credential) => ({
          name: credential.name,
          issuer: credential.issuer,
          audience: credential.audience,
          subject: credential.subject,
        })),
        schedules: schedules.map(
          ({ id, name, projectId, cronExpression, timezone }) => ({
            id,
            name,
            projectId,
            cronExpression,
            timezone,
          }),
        ),
        webhookTriggers: webhookTriggers.map(({ id, name, agentId }) => ({
          id,
          name,
          agentId,
        })),
      };
    }),
  );
}

/**
 * The person approves the delegation as it is now. `interactive` is true only
 * for the person's own browser session: consent is never given by a key, an
 * agent, or someone viewing as them.
 */
export async function approveDelegation(params: {
  caller: Caller;
  serviceAccountId: string;
  interactive: boolean;
}): Promise<OnBehalfOfResponse> {
  const { caller, serviceAccountId, interactive } = params;
  const delegation = await requireOwnDelegation(caller, serviceAccountId);
  if (!interactive) {
    throw new ApiError(
      403,
      "Approve this signed in as yourself: it cannot be approved with an API key or while viewing as another user",
    );
  }
  if (
    (await ServiceAccountDelegationModel.countActiveKeys(serviceAccountId)) > 0
  ) {
    throw new ApiError(
      400,
      "The service account has API keys. Delete them first: anyone holding one could act on your behalf",
    );
  }
  for (const agentId of delegation.agentIds) {
    if (!(await userCanUseAgent(caller.userId, agentId))) {
      throw new ApiError(
        403,
        "You can only approve agents you can use yourself",
      );
    }
  }
  const scope = await ServiceAccountDelegationModel.getLiveScope({
    serviceAccountId,
    organizationId: caller.organizationId,
    agentIds: delegation.agentIds,
  });
  if (Object.keys(scope.agentVersions).length !== delegation.agentIds.length) {
    throw new ApiError(400, "An agent of this delegation no longer exists");
  }
  await ServiceAccountDelegationModel.setApproval({
    serviceAccountId,
    organizationId: caller.organizationId,
    userId: caller.userId,
    scope,
  });
  const described = await describeOnBehalfOf({
    serviceAccountId,
    organizationId: caller.organizationId,
  });
  if (!described) throw new ApiError(404, "Delegation not found");
  return described;
}

/** The person withdraws their approval. It stays proposed until removed. */
export async function revokeDelegation(params: {
  caller: Caller;
  serviceAccountId: string;
}): Promise<OnBehalfOfResponse> {
  const { caller, serviceAccountId } = params;
  await requireOwnDelegation(caller, serviceAccountId);
  await ServiceAccountDelegationModel.setApproval({
    serviceAccountId,
    organizationId: caller.organizationId,
    userId: caller.userId,
    scope: null,
  });
  const described = await describeOnBehalfOf({
    serviceAccountId,
    organizationId: caller.organizationId,
  });
  if (!described) throw new ApiError(404, "Delegation not found");
  return described;
}

/**
 * Whose connections a tool call or run of `agentId`, by the service account,
 * resolves: the person's when an active delegation covers that agent, else
 * null (the account's own, as without a delegation). Checked on every call,
 * so a revoked or paused delegation stops at the next one.
 */
export async function resolveDelegatedUserId(params: {
  serviceAccountId: string;
  agentId: string;
  organizationId: string;
}): Promise<string | null> {
  const delegation =
    await ServiceAccountDelegationModel.findByServiceAccountId(params);
  if (!delegation?.approvedScope) return null;
  if (!delegation.agentIds.includes(params.agentId)) return null;
  const { status, pausedReasons } = await evaluate(delegation);
  if (status !== "active") {
    logger.warn(
      {
        serviceAccountId: params.serviceAccountId,
        agentId: params.agentId,
        pausedReasons,
      },
      "[delegation] Paused: the account uses its own connections",
    );
    return null;
  }
  logger.info(
    {
      serviceAccountId: params.serviceAccountId,
      agentId: params.agentId,
      onBehalfOfUserId: delegation.userId,
    },
    "[delegation] Resolves the person's connections",
  );
  return delegation.userId;
}

/**
 * Whose own LLM account (a subscription or plan) a run of `agentId` uses: the
 * person who starts it, or for a service account the person an active
 * delegation for that agent acts on behalf of. Null for any other actor, whose
 * run has no person's account to use.
 */
export async function resolveRunAccountUserId(params: {
  actor: Pick<A2AActor, "id" | "kind" | "organizationId">;
  agentId: string;
}): Promise<string | null> {
  if (params.actor.kind === "user") return params.actor.id;
  if (params.actor.kind !== "serviceAccount") return null;
  return resolveDelegatedUserId({
    serviceAccountId: params.actor.id,
    agentId: params.agentId,
    organizationId: params.actor.organizationId,
  });
}

// === Internal helpers

async function requireOwnDelegation(
  caller: Caller,
  serviceAccountId: string,
): Promise<SelectServiceAccountDelegation> {
  const delegation = await ServiceAccountDelegationModel.findByServiceAccountId(
    { serviceAccountId, organizationId: caller.organizationId },
  );
  // Someone else's delegation reads as missing, like any object one cannot see.
  if (!delegation || delegation.userId !== caller.userId) {
    throw new ApiError(404, "Delegation not found");
  }
  return delegation;
}

async function evaluate(delegation: SelectServiceAccountDelegation): Promise<{
  status: DelegationStatus;
  pausedReasons: DelegationPausedReason[];
}> {
  if (!delegation.approvedScope) {
    return { status: "pending_approval", pausedReasons: [] };
  }
  const { userId, organizationId, serviceAccountId, agentIds } = delegation;
  const [live, keys, member, softDeleted, agentAccess] = await Promise.all([
    ServiceAccountDelegationModel.getLiveScope({
      serviceAccountId,
      organizationId,
      agentIds,
    }),
    ServiceAccountDelegationModel.countActiveKeys(serviceAccountId),
    MemberModel.getByUserId(userId, organizationId),
    softDeletedUsers.isSoftDeleted(userId),
    Promise.all(agentIds.map((agentId) => userCanUseAgent(userId, agentId))),
  ]);
  const reasons: DelegationPausedReason[] = [];
  if (!member || softDeleted) reasons.push("user_inactive");
  if (!sameAgentVersions(delegation.approvedScope, live, agentIds))
    reasons.push("agent_changed");
  if (!sameCredentials(delegation.approvedScope, live))
    reasons.push("federated_credentials_changed");
  if (!schedulesApproved(delegation.approvedScope, live))
    reasons.push("schedules_changed");
  if (!webhookTriggersApproved(delegation.approvedScope, live))
    reasons.push("webhook_triggers_changed");
  if (keys > 0) reasons.push("service_account_has_api_keys");
  if (agentAccess.some((allowed) => !allowed))
    reasons.push("user_lost_agent_access");
  return reasons.length > 0
    ? { status: "paused", pausedReasons: reasons }
    : { status: "active", pausedReasons: [] };
}

function userCanUseAgent(userId: string, agentId: string): Promise<boolean> {
  return AgentTeamModel.userHasAgentAccess({
    userId,
    agentId,
    action: "use",
    isAgentAdmin: false,
  });
}

function sameAgentVersions(
  approved: DelegationScope,
  live: DelegationScope,
  agentIds: string[],
): boolean {
  return agentIds.every(
    (id) =>
      approved.agentVersions[id] !== undefined &&
      approved.agentVersions[id] === live.agentVersions[id],
  );
}

function sameCredentials(
  approved: DelegationScope,
  live: DelegationScope,
): boolean {
  return (
    canonical(approved.federatedCredentials) ===
    canonical(live.federatedCredentials)
  );
}

/**
 * Every live schedule was approved as it is. Removing one, or changing only
 * when it runs, does not widen what the account does.
 */
function schedulesApproved(
  approved: DelegationScope,
  live: DelegationScope,
): boolean {
  const approvedById = new Map(
    (approved.schedules ?? []).map((schedule) => [schedule.id, schedule]),
  );
  return (live.schedules ?? []).every((schedule) => {
    const seen = approvedById.get(schedule.id);
    return (
      seen?.agentId === schedule.agentId &&
      seen.messageTemplate === schedule.messageTemplate
    );
  });
}

/**
 * Every live webhook trigger was approved as it is: the same agent, the same
 * instructions and the same payload fields. Removing one does not widen what
 * the account does.
 */
function webhookTriggersApproved(
  approved: DelegationScope,
  live: DelegationScope,
): boolean {
  const approvedById = new Map(
    (approved.webhookTriggers ?? []).map((trigger) => [trigger.id, trigger]),
  );
  return (live.webhookTriggers ?? []).every((trigger) => {
    const seen = approvedById.get(trigger.id);
    return (
      seen?.agentId === trigger.agentId &&
      seen.instructions === trigger.instructions &&
      canonical(seen.fields) === canonical(trigger.fields)
    );
  });
}

/** JSON with object keys sorted, so equal values always compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}

function toResponse(
  delegation: SelectServiceAccountDelegation,
  userName: string | null,
  status: DelegationStatus,
  pausedReasons: DelegationPausedReason[],
): OnBehalfOfResponse {
  return {
    userId: delegation.userId,
    userName,
    agentIds: delegation.agentIds,
    status,
    pausedReasons,
    approvedAt: delegation.approvedAt,
  };
}
