// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  RouteId,
  runtimeSupportsClaudeSubscription,
  SUBSCRIPTION_CREDENTIALS,
  subscriptionKindForRuntimeCommand,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import logger from "@/logging";
import { AgentModel } from "@/models";
import { agentOwnAuthentication } from "@/services/agent-runtime/model-compatibility";
import { resolveAgentRuntime } from "@/services/agent-runtime/pod-run";
import {
  approveDelegation,
  listMyDelegations,
  revokeDelegation,
} from "@/services/service-account-delegation";
import { constructResponseSchema, ServiceAccountIdParamsSchema } from "@/types";
import {
  MyDelegationResponseSchema,
  OnBehalfOfResponseSchema,
} from "@/types/service-account-delegation";

const TAGS = ["Service Accounts"];

/**
 * A person's side of a service account acting on their behalf: the
 * delegations that name them, and approving or withdrawing one. Who the
 * account acts for is set on the account itself (`onBehalfOf`).
 *
 * There is deliberately no built-in tool for approving: consent comes from the
 * person, never from an agent that may be running as them.
 */
const serviceAccountDelegationRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  fastify.get(
    "/api/service-account-delegations/mine",
    {
      schema: {
        operationId: RouteId.GetMyServiceAccountDelegations,
        description:
          "List the service accounts that ask to act on your behalf: the agents whose runs would use your connections, the subscription of yours each agent's runs would use, who can sign in as each account, and whether you approved it.",
        tags: TAGS,
        response: constructResponseSchema(MyDelegationResponseSchema.array()),
      },
    },
    async (request, reply) => {
      const caller = callerOf(request);
      return reply.send(
        await listMyDelegations(caller, {
          subscriptionOf: (agentId) =>
            delegatedSubscription(agentId, caller.organizationId),
        }),
      );
    },
  );

  fastify.post(
    "/api/service-accounts/:id/on-behalf-of/approve",
    {
      schema: {
        operationId: RouteId.ApproveServiceAccountDelegation,
        description:
          "Allow a service account to act on your behalf, as it is now: its runs of the named agents use your connections. Takes your own signed-in session: not an API key, and not while viewing as another user. It pauses by itself when an agent or the account's federated credentials change, until you approve again.",
        tags: TAGS,
        params: ServiceAccountIdParamsSchema,
        response: constructResponseSchema(OnBehalfOfResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await approveDelegation({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
          interactive:
            request.authMethod === "session" && !request.impersonatedBy,
        }),
      ),
  );

  fastify.post(
    "/api/service-accounts/:id/on-behalf-of/revoke",
    {
      schema: {
        operationId: RouteId.RevokeServiceAccountDelegation,
        description:
          "Stop a service account from acting on your behalf. Takes effect at its next tool call.",
        tags: TAGS,
        params: ServiceAccountIdParamsSchema,
        response: constructResponseSchema(OnBehalfOfResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await revokeDelegation({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
        }),
      ),
  );
};

/**
 * The person's own subscription a service account's run of the agent uses, by
 * name: what the agent's own settings run on, since the account has no choice
 * of its own. Null for an agent on a company key, or one with no Agent Runtime.
 */
async function delegatedSubscription(
  agentId: string,
  organizationId: string,
): Promise<string | null> {
  const agent = await AgentModel.findById(agentId);
  const runtime = agent ? resolveAgentRuntime(agent) : null;
  if (!agent || !runtime || agent.organizationId !== organizationId)
    return null;
  try {
    const authentication = await agentOwnAuthentication({
      agent,
      runtime,
      organizationId,
      userId: "system",
    });
    if (authentication !== "subscription") return null;
  } catch (error) {
    // An agent whose settings no longer resolve names no subscription here;
    // its run says why when it starts.
    logger.debug({ agentId, error }, "[delegation] No account for the agent");
    return null;
  }
  if (runtimeSupportsClaudeSubscription(runtime)) return "Claude";
  const kind = subscriptionKindForRuntimeCommand(runtime.command?.[0]);
  return kind ? SUBSCRIPTION_CREDENTIALS[kind].label : null;
}

function callerOf(request: { user: { id: string }; organizationId: string }) {
  return { userId: request.user.id, organizationId: request.organizationId };
}

export default serviceAccountDelegationRoutes;
