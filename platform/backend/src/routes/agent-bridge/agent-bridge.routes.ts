import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  AgentBridgeError,
  AgentBridgePermissionModeSchema,
  agentBridge,
} from "@/services/agent-bridge";
import { ApiError, constructResponseSchema } from "@/types";

const BASE_PATH = "/api/agent-bridge";

const HostSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  platform: z.string(),
  harnesses: z.array(z.object({ name: z.string(), available: z.boolean() })),
  workspaces: z.array(z.string()),
  agentRuns: z
    .boolean()
    .describe("Whether the computer's owner lets Agent runs work on it."),
  connectedAt: z.string(),
});

const RunSchema = z.object({
  id: z.string(),
  hostId: z.string(),
  harness: z.string(),
  workspace: z.string(),
  status: z.enum([
    "launching",
    "working",
    "idle",
    "exited",
    "failed",
    "stopped",
  ]),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  exitCode: z.number().nullable(),
  error: z.string().nullable(),
  result: z.string().nullable(),
  sessionId: z.string().nullable(),
  lastSeq: z.number(),
});

const RunEventSchema = z.union([
  z.object({
    seq: z.number(),
    at: z.string(),
    kind: z.enum(["stdout", "stderr"]),
    data: z.string(),
  }),
  z.object({
    seq: z.number(),
    at: z.string(),
    kind: z.literal("turn"),
    state: z.enum(["working", "idle"]),
    prompt: z.string().optional(),
    result: z.string().optional(),
    isError: z.boolean().optional(),
  }),
]);

/**
 * Agent bridge (proof of concept): run a coding harness, such as Claude Code,
 * on the caller's own computer. The computer dials in with a host token; see
 * `services/agent-bridge`. Every route acts only on the caller's own hosts
 * and runs.
 */
const agentBridgeRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.post(
    `${BASE_PATH}/host-tokens`,
    {
      schema: {
        operationId: RouteId.CreateAgentBridgeHostToken,
        description:
          "Create a token that connects one of the caller's computers as an agent bridge host.",
        tags: ["Desktop Devices"],
        body: z.object({ name: z.string().trim().min(1).max(128) }),
        response: constructResponseSchema(
          z.object({ hostId: z.string(), token: z.string() }),
        ),
      },
    },
    async (request) =>
      asApiError(() =>
        agentBridge.mintHostToken({
          userId: request.user.id,
          organizationId: request.organizationId,
          name: request.body.name,
        }),
      ),
  );

  fastify.get(
    `${BASE_PATH}/hosts`,
    {
      schema: {
        operationId: RouteId.GetAgentBridgeHosts,
        description: "The caller's computers that are connected right now.",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(z.array(HostSchema)),
      },
    },
    async (request) => agentBridge.listHosts(request.user.id),
  );

  fastify.get(
    `${BASE_PATH}/runs`,
    {
      schema: {
        operationId: RouteId.GetAgentBridgeRuns,
        description: "The caller's runs on their computers.",
        tags: ["Desktop Devices"],
        response: constructResponseSchema(z.array(RunSchema)),
      },
    },
    async (request) => agentBridge.listRuns(request.user.id),
  );

  fastify.post(
    `${BASE_PATH}/runs`,
    {
      schema: {
        operationId: RouteId.CreateAgentBridgeRun,
        description:
          "Start a harness on one of the caller's connected computers.",
        tags: ["Desktop Devices"],
        body: z.object({
          hostId: z.string().uuid(),
          harness: z.string().min(1).max(64),
          workspace: z
            .string()
            .min(1)
            .max(4096)
            .describe(
              "Absolute folder on the computer. It must be inside a folder the computer's owner allowed.",
            ),
          prompt: z.string().min(1).max(100_000),
          permissionMode: AgentBridgePermissionModeSchema.default("default"),
          model: z.string().min(1).max(128).optional(),
        }),
        response: constructResponseSchema(RunSchema),
      },
    },
    async (request) =>
      asApiError(() =>
        agentBridge.launchRun({ userId: request.user.id, ...request.body }),
      ),
  );

  fastify.get(
    `${BASE_PATH}/runs/:id`,
    {
      schema: {
        operationId: RouteId.GetAgentBridgeRun,
        description:
          "A run with its output events after the `after` sequence number.",
        tags: ["Desktop Devices"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          after: z.coerce.number().int().min(0).optional(),
        }),
        response: constructResponseSchema(
          RunSchema.extend({ events: z.array(RunEventSchema) }),
        ),
      },
    },
    async (request) =>
      asApiError(() =>
        agentBridge.getRun({
          userId: request.user.id,
          runId: request.params.id,
          after: request.query.after,
        }),
      ),
  );

  fastify.post(
    `${BASE_PATH}/runs/:id/input`,
    {
      schema: {
        operationId: RouteId.SendAgentBridgeRunInput,
        description: "Send a follow-up message to a live run.",
        tags: ["Desktop Devices"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ text: z.string().min(1).max(100_000) }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request) =>
      asApiError(() => {
        agentBridge.sendInput({
          userId: request.user.id,
          runId: request.params.id,
          text: request.body.text,
        });
        return { success: true };
      }),
  );

  fastify.post(
    `${BASE_PATH}/runs/:id/stop`,
    {
      schema: {
        operationId: RouteId.StopAgentBridgeRun,
        description: "Stop a run's harness on the computer.",
        tags: ["Desktop Devices"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(RunSchema),
      },
    },
    async (request) =>
      asApiError(() =>
        agentBridge.stopRun({
          userId: request.user.id,
          runId: request.params.id,
        }),
      ),
  );
};

export default agentBridgeRoutes;

/** The bridge knows no HTTP layer: give its errors the API's shape. */
async function asApiError<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AgentBridgeError) {
      throw new ApiError(error.status, error.message);
    }
    throw error;
  }
}
