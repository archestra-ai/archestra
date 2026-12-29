// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { A2A_OAUTH_SCOPE } from "@archestra/shared";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import logger from "@/logging";
import A2ATaskModel from "@/models/a2a/task";
import AgentTeamModel from "@/models/agent-team";
import AgentWorkspaceModel from "@/models/agent-workspace";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ServiceAccountModel from "@/models/service-account";
import type { AgentRunRecord } from "@/types";
import { isTerminalA2ATaskState } from "@/types/a2a-task";

/**
 * Why an OAuth application may not run an agent on Agent Runtime.
 *
 * - `not_bound`: the application acts as no service account, so a run would
 *   have no account whose credentials and access it could use.
 * - `not_granted`: the agent's permissions do not name the application.
 * - `unavailable`: the application, its service account, or either one's
 *   reach to the agent is gone.
 */
export type OAuthApplicationRuntimeRefusal =
  | "not_bound"
  | "not_granted"
  | "unavailable";

/**
 * Whether a client-credentials OAuth application may run an agent on Agent
 * Runtime, read from what is stored now rather than from the token that
 * asked. A run outlives its access token, so this is asked again while the
 * run works (see `stopRunsOfUnauthorizedOAuthApplications`), never answered
 * from the token.
 *
 * All of these must hold:
 * - the application exists, is enabled, belongs to the organization, still
 *   issues client-credentials tokens with the `a2a` scope, and still lists
 *   the agent among those it reaches;
 * - it is bound to the service account the run acts as, and that account is
 *   enabled and may use the agent itself;
 * - the agent's own permissions grant `use` to the application by name. A
 *   grant to everyone, to a role or on every agent does not count: whoever
 *   manages the agent chooses each application.
 */
export async function oauthApplicationRuntimeRefusal(params: {
  organizationId: string;
  agentId: string;
  /** The application's `client_id`. */
  clientId: string;
  /** The service account the run acts as. */
  serviceAccountId: string | undefined;
}): Promise<OAuthApplicationRuntimeRefusal | null> {
  const client = await ManagedOauthClientModel.findByClientId(params.clientId);
  if (
    !client ||
    client.disabled ||
    client.organizationId !== params.organizationId ||
    client.grantType !== "client_credentials" ||
    !client.scopes.includes(A2A_OAUTH_SCOPE) ||
    !client.allowedGatewayIds.includes(params.agentId)
  )
    return "unavailable";
  if (!client.serviceAccountId) return "not_bound";
  if (client.serviceAccountId !== params.serviceAccountId) return "unavailable";

  const account = await ServiceAccountModel.findAccount(
    client.serviceAccountId,
    params.organizationId,
  );
  if (
    !account ||
    account.disabled ||
    !(await AgentTeamModel.userHasAgentAccess({
      userId: serviceAccountUserId(account.id),
      agentId: params.agentId,
      action: "use",
      isAgentAdmin: false,
    }))
  )
    return "unavailable";

  const policy = await ResourcePermissionPolicyModel.find({
    organizationId: params.organizationId,
    resource: "agent",
    scope: params.agentId,
  });
  const granted = policy?.grants.some(
    (grant) =>
      grant.subject.type === "oauthClient" &&
      grant.subject.id === client.id &&
      grant.actions.includes("use"),
  );
  return granted ? null : "not_granted";
}

/** What the caller is told; none of it names another application or account. */
export function describeOAuthApplicationRuntimeRefusal(
  refusal: OAuthApplicationRuntimeRefusal,
): string {
  switch (refusal) {
    case "not_bound":
      return "This OAuth application acts as no service account, so it cannot use Agent Runtime. Bind it to a service account, or use an in-process agent instead.";
    case "not_granted":
      return "This OAuth application has not been given this Agent Runtime agent. Someone who manages the agent's permissions can add the application there.";
    case "unavailable":
      return "This OAuth application can no longer use this agent.";
  }
}

/** Why a run stopped once its application lost the agent. */
const OAUTH_APPLICATION_RUN_STOPPED_REASON =
  "The run was stopped because the OAuth application that started it can no longer use this agent.";

type OAuthApplicationRun = Pick<
  AgentRunRecord,
  | "id"
  | "taskId"
  | "agentId"
  | "organizationId"
  | "actorKind"
  | "actorId"
  | "workloadName"
  | "oauthClientId"
>;

/**
 * Stop the runs an OAuth application started once it may no longer use their
 * agent: the application was disabled or deleted, lost the agent or the `a2a`
 * scope, was taken off its service account, the account was disabled or lost
 * the agent, or the agent's permissions no longer name the application.
 *
 * A turn still working is canceled, which stops its runtime and revokes its
 * credentials. A finished turn whose session was kept for a follow-up is
 * suspended, so it holds no live credentials either; its files stay, and a
 * later turn resumes it if the application is allowed again.
 *
 * The run's access token is not consulted: it expires long before a
 * background run ends, and its expiry stops nothing. Returns the ids of the
 * runs whose application is refused, so the caller can leave their
 * credentials alone.
 */
export async function stopRunsOfUnauthorizedOAuthApplications(params: {
  /** Runs whose turn may still be working. */
  open: OAuthApplicationRun[];
  /** Finished turns whose session is kept for a follow-up. */
  retained: OAuthApplicationRun[];
  cancelTask: (params: {
    run: OAuthApplicationRun;
    statusReason: string;
  }) => Promise<void>;
}): Promise<Set<string>> {
  const refused = new Set<string>();
  // One answer per application, account and agent in a pass, however many
  // runs share them.
  const answers = new Map<
    string,
    Promise<OAuthApplicationRuntimeRefusal | null>
  >();
  const refusalFor = (run: OAuthApplicationRun, clientId: string) => {
    const serviceAccountId =
      run.actorKind === "serviceAccount" ? run.actorId : undefined;
    const key = [
      run.organizationId,
      run.agentId,
      clientId,
      serviceAccountId,
    ].join("\0");
    let answer = answers.get(key);
    if (!answer) {
      answer = oauthApplicationRuntimeRefusal({
        organizationId: run.organizationId,
        agentId: run.agentId,
        clientId,
        serviceAccountId,
      });
      answers.set(key, answer);
    }
    return answer;
  };

  for (const [runs, kind] of [
    [params.open, "open"],
    [params.retained, "retained"],
  ] as const) {
    for (const run of runs) {
      if (!run.oauthClientId) continue;
      try {
        const refusal = await refusalFor(run, run.oauthClientId);
        if (!refusal) continue;
        refused.add(run.id);
        if (kind === "open") {
          const task = await A2ATaskModel.findById(run.taskId);
          if (!task || isTerminalA2ATaskState(task.state)) continue;
          logger.info(
            { taskId: run.taskId, agentId: run.agentId, refusal },
            "Stopping an Agent Runtime run whose OAuth application lost the agent",
          );
          await params.cancelTask({
            run,
            statusReason: OAUTH_APPLICATION_RUN_STOPPED_REASON,
          });
        } else {
          const workspace = await AgentWorkspaceModel.findByWorkloadName(
            run.workloadName,
          );
          if (workspace?.state !== "idle") continue;
          logger.info(
            { taskId: run.taskId, agentId: run.agentId, refusal },
            "Suspending a kept Agent Runtime session whose OAuth application lost the agent",
          );
          await AgentWorkspaceModel.transition({
            id: workspace.id,
            from: "idle",
            to: "suspending",
          });
        }
      } catch (error) {
        // Left for the next pass: one run that cannot be read or stopped must
        // not keep the others running.
        logger.warn(
          { error, taskId: run.taskId },
          "Could not re-check an OAuth application's Agent Runtime run",
        );
      }
    }
  }
  return refused;
}
