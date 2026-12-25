import { randomUUID } from "node:crypto";
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  getAgentTypePermissionChecker,
  isAgentTypeAdmin,
  requireAgentModifyPermission,
  requireAgentTypePermission,
} from "@/auth";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { clearChatMcpClient } from "@/clients/chat-mcp-client";
import { A2aOutboundRunModel, A2aRemoteAgentModel, AgentModel } from "@/models";
import {
  listA2aDelegations,
  syncA2aDelegations,
} from "@/services/a2a-outbound-assignments";
import {
  createA2aRemoteAgent,
  deleteA2aRemoteAgent,
  getA2aRemoteAgent,
  inspectA2aRemoteAgent,
  listA2aRemoteAgents,
  updateA2aRemoteAgent,
} from "@/services/a2a-outbound-registry";
import { transferResourceOwnership } from "@/services/resource-ownership";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  A2aDelegationTargetSchema,
  A2aOutboundRunSummarySchema,
  A2aRemoteAgentInspectionSchema,
  ApiError,
  CreateA2aRemoteAgentRequestSchema,
  constructResponseSchema,
  DeleteObjectResponseSchema,
  InspectA2aRemoteAgentRequestSchema,
  ListA2aRemoteAgentsQuerySchema,
  PublicA2aRemoteAgentSchema,
  SyncA2aDelegationsRequestSchema,
  SyncA2aDelegationsResponseSchema,
  UpdateA2aRemoteAgentRequestSchema,
  UuidIdSchema,
} from "@/types";

const a2aRemoteAgentRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.post(
    "/api/a2a/remote-agents/:id/transfer-ownership",
    {
      schema: {
        operationId: RouteId.TransferRemoteAgentOwnership,
        description: "Transfer ownership to another organization member",
        tags: ["Ownership"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ ownerId: z.string().min(1) }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, body, user, organizationId }) => {
      await transferResourceOwnership({
        kind: "remoteAgent",
        id: params.id,
        ownerId: body.ownerId,
        userId: user.id,
        organizationId,
      });
      return { success: true };
    },
  );

  fastify.get(
    "/api/agents/:agentId/a2a-delegations",
    {
      schema: {
        operationId: RouteId.GetAgentA2aDelegations,
        description:
          "List external A2A agents explicitly assigned as subagents.",
        tags: ["Agent Delegations"],
        params: z.object({ agentId: UuidIdSchema }),
        response: constructResponseSchema(z.array(A2aDelegationTargetSchema)),
      },
    },
    async ({ params, organizationId, user }, reply) => {
      const agent = await AgentModel.findById(params.agentId, user.id, true);
      if (!agent || agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }
      try {
        await requireAgentTypePermission({
          userId: user.id,
          organizationId,
          agentType: agent.agentType,
          action: "read",
        });
      } catch {
        throw new ApiError(404, "Agent not found");
      }
      if (agent.agentType === "llm_proxy") {
        throw new ApiError(400, "LLM proxies cannot have subagents");
      }
      const admin = await isAgentTypeAdmin({
        userId: user.id,
        organizationId,
        agentType: agent.agentType,
      });
      if (
        !admin &&
        !(await AgentModel.findById(params.agentId, user.id, false))
      ) {
        throw new ApiError(404, "Agent not found");
      }
      return reply.send(
        await listA2aDelegations(params.agentId, organizationId, {
          userId: user.id,
        }),
      );
    },
  );

  fastify.post(
    "/api/agents/:agentId/a2a-delegations",
    {
      schema: {
        operationId: RouteId.SyncAgentA2aDelegations,
        description:
          "Replace an agent's explicit external A2A subagent assignments.",
        tags: ["Agent Delegations"],
        params: z.object({ agentId: UuidIdSchema }),
        body: SyncA2aDelegationsRequestSchema,
        response: constructResponseSchema(SyncA2aDelegationsResponseSchema),
      },
    },
    async ({ params, body, organizationId, user }, reply) => {
      const agent = await AgentModel.findById(params.agentId, user.id, true);
      if (!agent || agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      try {
        checker.require(agent.agentType, {
          action: "update",
          scope: agent.id,
        });
      } catch {
        throw new ApiError(404, "Agent not found");
      }
      requireAgentModifyPermission({
        agentId: agent.id,
        action: "update",
        checker,
        agentType: agent.agentType,
      });
      if (agent.agentType === "llm_proxy") {
        throw new ApiError(400, "LLM proxies cannot have subagents");
      }
      await assertNotManaged({
        organizationId,
        kind: "agent",
        ids: [agent.id],
      });
      const result = await syncA2aDelegations({
        agentId: params.agentId,
        organizationId,
        userId: user.id,
        connectionIds: body.connectionIds,
      });
      clearChatMcpClient(params.agentId);
      return reply.send(result);
    },
  );

  fastify.post(
    "/api/a2a/remote-agents/inspect",
    {
      schema: {
        operationId: RouteId.InspectA2aRemoteAgent,
        description:
          "Resolve and validate an outbound A2A Agent Card without saving it.",
        tags: ["Outbound A2A Agents"],
        body: InspectA2aRemoteAgentRequestSchema,
        response: constructResponseSchema(A2aRemoteAgentInspectionSchema),
      },
    },
    async ({ body, organizationId }, reply) =>
      reply.send(await inspectA2aRemoteAgent({ input: body, organizationId })),
  );

  fastify.get(
    "/api/a2a/remote-agents",
    {
      schema: {
        operationId: RouteId.ListA2aRemoteAgents,
        description: "List configured outbound A2A agents.",
        tags: ["Outbound A2A Agents"],
        querystring: ListA2aRemoteAgentsQuerySchema,
        response: constructResponseSchema(z.array(PublicA2aRemoteAgentSchema)),
      },
    },
    async ({ organizationId, user, query }, reply) =>
      reply.send(
        await listA2aRemoteAgents({
          organizationId,
          userId: user.id,
          ...query,
        }),
      ),
  );

  fastify.get(
    "/api/a2a/remote-agents/:id",
    {
      schema: {
        operationId: RouteId.GetA2aRemoteAgent,
        description: "Get one configured outbound A2A agent.",
        tags: ["Outbound A2A Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(PublicA2aRemoteAgentSchema),
      },
    },
    async ({ organizationId, user, params }, reply) =>
      reply.send(
        await getA2aRemoteAgent({
          id: params.id,
          organizationId,
          userId: user.id,
        }),
      ),
  );

  fastify.get(
    "/api/a2a/remote-agents/:id/runs",
    {
      schema: {
        operationId: RouteId.ListA2aRemoteAgentRuns,
        description:
          "List recent outbound A2A protocol outcomes for one configured external agent.",
        tags: ["Outbound A2A Agents"],
        params: z.object({ id: UuidIdSchema }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: constructResponseSchema(z.array(A2aOutboundRunSummarySchema)),
      },
    },
    async ({ organizationId, params, query, user }, reply) => {
      const remoteAgent = await A2aRemoteAgentModel.findByIdVisible({
        id: params.id,
        organizationId,
        userId: user.id,
      });
      if (!remoteAgent) {
        throw new ApiError(404, "Outbound A2A agent not found");
      }
      return reply.send(
        await A2aOutboundRunModel.findRecentForRemoteAgent({
          organizationId,
          remoteAgentId: params.id,
          limit: query.limit,
        }),
      );
    },
  );

  fastify.post(
    "/api/a2a/remote-agents",
    {
      schema: {
        operationId: RouteId.CreateA2aRemoteAgent,
        description:
          "Configure an outbound A2A agent and its default connection.",
        tags: ["Outbound A2A Agents"],
        body: CreateA2aRemoteAgentRequestSchema,
        response: constructResponseSchema(PublicA2aRemoteAgentSchema),
      },
    },
    async ({ organizationId, user, body }, reply) => {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (body.initialGrants?.length) {
        await ResourcePermissions.validateInitialGrants({
          organizationId,
          userId: user.id,
          resource: "externalAgent",
          grants: body.initialGrants,
          target: {
            id: randomUUID(),
            name: body.name ?? "External agent",
            authorId: user.id,
          },
        });
      }
      // SPDX-SnippetEnd
      return reply.send(
        await createA2aRemoteAgent({
          organizationId,
          authorId: user.id,
          input: body,
        }),
      );
    },
  );

  fastify.put(
    "/api/a2a/remote-agents/:id",
    {
      schema: {
        operationId: RouteId.UpdateA2aRemoteAgent,
        description:
          "Update an outbound A2A agent, refresh its card, or rotate its credential.",
        tags: ["Outbound A2A Agents"],
        params: z.object({ id: UuidIdSchema }),
        body: UpdateA2aRemoteAgentRequestSchema,
        response: constructResponseSchema(PublicA2aRemoteAgentSchema),
      },
    },
    async ({ organizationId, user, params, body }, reply) => {
      await requireRemoteAgentAction({
        id: params.id,
        organizationId,
        userId: user.id,
        action: "update",
      });
      return reply.send(
        await updateA2aRemoteAgent({
          id: params.id,
          organizationId,
          input: body,
        }),
      );
    },
  );

  fastify.delete(
    "/api/a2a/remote-agents/:id",
    {
      schema: {
        operationId: RouteId.DeleteA2aRemoteAgent,
        description:
          "Delete an outbound A2A agent and remove its subagent assignments.",
        tags: ["Outbound A2A Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ organizationId, user, params }, reply) => {
      await requireRemoteAgentAction({
        id: params.id,
        organizationId,
        userId: user.id,
        action: "delete",
      });
      const affectedAgentIds = await deleteA2aRemoteAgent({
        id: params.id,
        organizationId,
      });
      for (const agentId of affectedAgentIds) clearChatMcpClient(agentId);
      return reply.send({ success: true });
    },
  );
};

export default a2aRemoteAgentRoutes;

/**
 * The agent's own policy decides who may change or remove it. An agent the
 * caller cannot even see answers 404, so its existence does not leak.
 */
async function requireRemoteAgentAction(params: {
  id: string;
  organizationId: string;
  userId: string;
  action: "update" | "delete";
}): Promise<void> {
  const visible = await A2aRemoteAgentModel.findByIdVisible(params);
  if (!visible) throw new ApiError(404, "Outbound A2A agent not found");
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    userId: params.userId,
    organizationId: params.organizationId,
    resource: "externalAgent",
    scope: params.id,
    action: params.action,
  });
  // SPDX-SnippetEnd
}
