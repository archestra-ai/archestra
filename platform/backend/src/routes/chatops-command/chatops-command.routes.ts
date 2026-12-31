import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  AgentModel,
  ChatOpsChannelBindingModel,
  ChatOpsCommandModel,
  SkillModel,
  SkillTeamModel,
} from "@/models";
import { ApiError, constructResponseSchema } from "@/types";
import {
  ChatOpsCommandResponseSchema,
  type ChatOpsCommandWithSkill,
  InsertChatOpsCommandSchema,
  UpdateChatOpsCommandSchema,
} from "@/types/chatops-command";

const NAME_TAKEN =
  "This agent already has a command with that name here. Edit it or pick another name.";

const chatopsCommandRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/chatops/commands",
    {
      schema: {
        operationId: RouteId.ListChatOpsCommands,
        description:
          "List the commands people can run by mentioning an agent's bot in Slack or MS Teams",
        tags: ["ChatOps"],
        querystring: z.object({
          agentId: z.string().uuid().optional(),
        }),
        response: constructResponseSchema(
          z.array(ChatOpsCommandResponseSchema),
        ),
      },
    },
    async (request, reply) => {
      const commands = await ChatOpsCommandModel.list({
        organizationId: request.organizationId,
        agentId: request.query.agentId,
      });
      return reply.send(commands.map(serialize));
    },
  );

  fastify.post(
    "/api/chatops/commands",
    {
      schema: {
        operationId: RouteId.CreateChatOpsCommand,
        description:
          "Map a command to a skill, for every channel an agent answers in or for one channel",
        tags: ["ChatOps"],
        body: InsertChatOpsCommandSchema,
        response: constructResponseSchema(ChatOpsCommandResponseSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, body } = request;
      const agent = await AgentModel.findById(body.agentId);
      if (
        !agent ||
        agent.organizationId !== organizationId ||
        agent.agentType !== "agent"
      ) {
        throw new ApiError(404, "Agent not found");
      }
      if (body.channelBindingId) {
        const binding =
          await ChatOpsChannelBindingModel.findByIdAndOrganization(
            body.channelBindingId,
            organizationId,
          );
        if (!binding) throw new ApiError(404, "Channel not found");
      }
      await requireUsableSkill({
        skillId: body.skillId,
        organizationId,
        userId: request.user.id,
      });

      const created = await ChatOpsCommandModel.create({
        ...body,
        organizationId,
      });
      if (!created) throw new ApiError(409, NAME_TAKEN);
      return reply.send(await load(created.id, organizationId));
    },
  );

  fastify.patch(
    "/api/chatops/commands/:id",
    {
      schema: {
        operationId: RouteId.UpdateChatOpsCommand,
        description: "Update a command",
        tags: ["ChatOps"],
        params: z.object({ id: z.string().uuid() }),
        body: UpdateChatOpsCommandSchema,
        response: constructResponseSchema(ChatOpsCommandResponseSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, body } = request;
      const existing = await ChatOpsCommandModel.findByIdAndOrganization(
        request.params.id,
        organizationId,
      );
      if (!existing) throw new ApiError(404, "Command not found");
      if (body.skillId && body.skillId !== existing.skillId) {
        await requireUsableSkill({
          skillId: body.skillId,
          organizationId,
          userId: request.user.id,
        });
      }
      if (body.name && body.name !== existing.name) {
        const siblings = await ChatOpsCommandModel.list({
          organizationId,
          agentId: existing.agentId,
        });
        if (
          siblings.some(
            (other) =>
              other.name === body.name &&
              other.channelBindingId === existing.channelBindingId,
          )
        ) {
          throw new ApiError(409, NAME_TAKEN);
        }
      }
      await ChatOpsCommandModel.update({
        id: existing.id,
        organizationId,
        input: body,
      });
      return reply.send(await load(existing.id, organizationId));
    },
  );

  fastify.delete(
    "/api/chatops/commands/:id",
    {
      schema: {
        operationId: RouteId.DeleteChatOpsCommand,
        description: "Delete a command",
        tags: ["ChatOps"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request, reply) => {
      const deleted = await ChatOpsCommandModel.delete(
        request.params.id,
        request.organizationId,
      );
      if (!deleted) throw new ApiError(404, "Command not found");
      return reply.send({ success: true });
    },
  );
};

export default chatopsCommandRoutes;

/**
 * A command can only point at a skill its author can use themselves, so
 * defining one never hands a skill to people it was not shared with. Whoever
 * runs the command is checked again, on their own access, when they run it.
 */
async function requireUsableSkill(params: {
  skillId: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  const skill = await SkillModel.findById(params.skillId);
  if (
    !skill ||
    skill.organizationId !== params.organizationId ||
    !(await SkillTeamModel.userHasSkillAccess({
      organizationId: params.organizationId,
      userId: params.userId,
      skill,
      action: "use",
    }))
  ) {
    throw new ApiError(404, "Skill not found");
  }
}

async function load(id: string, organizationId: string) {
  const command = await ChatOpsCommandModel.findByIdAndOrganization(
    id,
    organizationId,
  );
  if (!command) throw new ApiError(500, "Failed to load the command");
  return serialize(command);
}

function serialize(command: ChatOpsCommandWithSkill) {
  return {
    ...command,
    createdAt: command.createdAt.toISOString(),
    updatedAt: command.updatedAt.toISOString(),
  };
}
