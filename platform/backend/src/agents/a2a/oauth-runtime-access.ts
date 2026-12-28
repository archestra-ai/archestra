// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  describeOAuthApplicationRuntimeRefusal,
  oauthApplicationRuntimeRefusal,
} from "@/services/agent-runtime/oauth-application-access";
import { type A2AActor, A2AError, A2AErrorKind } from "./a2a-base";

/**
 * Refuse a client-credentials OAuth application that may not run this agent
 * on Agent Runtime. Every other caller passes: a person's token and a service
 * account's own key are checked by the access they already carry.
 */
export async function requireOAuthApplicationRuntimeAccess(params: {
  actor: A2AActor;
  agentId: string;
}): Promise<void> {
  const execution = params.actor.oauthExecution;
  if (!execution) return;
  const refusal = await oauthApplicationRuntimeRefusal({
    organizationId: params.actor.organizationId,
    agentId: params.agentId,
    clientId: execution.clientId,
    serviceAccountId: execution.serviceAccountId,
  });
  if (refusal)
    throw new A2AError(
      A2AErrorKind.UnsupportedOperation,
      describeOAuthApplicationRuntimeRefusal(refusal),
    );
}
