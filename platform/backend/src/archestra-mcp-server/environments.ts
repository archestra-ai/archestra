import {
  TOOL_CREATE_ENVIRONMENT_SHORT_NAME,
  TOOL_DELETE_ENVIRONMENT_SHORT_NAME,
  TOOL_GET_ENVIRONMENT_SHORT_NAME,
  TOOL_LIST_ENVIRONMENTS_SHORT_NAME,
  TOOL_UPDATE_ENVIRONMENT_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { listEnvironments } from "@/services/environments/environment";
import {
  createEnvironmentForUser,
  deleteEnvironmentAndReassign,
  getEnvironment,
  updateEnvironmentAndReconcile,
} from "@/services/environments/environment-api";
import {
  CreateEnvironmentSchema,
  DeleteEnvironmentQuerySchema,
  UpdateEnvironmentSchema,
  UuidIdSchema,
} from "@/types";
import { broadcastMcpInstallationStatus } from "@/websocket";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

// `restricted` is retired: the routes name it only to refuse it.
const CreateEnvironmentToolArgsSchema = CreateEnvironmentSchema.omit({
  restricted: true,
}).strict();

const UpdateEnvironmentToolArgsSchema = UpdateEnvironmentSchema.omit({
  restricted: true,
})
  .extend({ id: UuidIdSchema })
  .strict();

const IdArgsSchema = z.object({ id: UuidIdSchema }).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_ENVIRONMENTS_SHORT_NAME,
    title: "List Environments",
    description:
      "List the organization's deployment environments, where MCP servers and agents run: each one's namespace, network policy, how many catalog items are assigned to it, and whether you may deploy into it.",
    schema: z.object({}).strict(),
    async handler({ context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing environments", async () =>
        structuredSuccessResult(serialize(await listEnvironments(caller))),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_ENVIRONMENT_SHORT_NAME,
    title: "Get Environment",
    description:
      "Read a deployment environment with its labels and catalog dependents. Each dependent shows whether you may move it; names you cannot read are hidden.",
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the environment", async () =>
        structuredSuccessResult(
          serialize(
            await getEnvironment({
              id: args.id,
              organizationId: caller.organizationId,
              userId: caller.userId,
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_ENVIRONMENT_SHORT_NAME,
    title: "Create Environment",
    description:
      "Create a deployment environment. A namespace must already exist in the cluster. You get full access to the new environment.",
    schema: CreateEnvironmentToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("creating the environment", async () =>
        structuredSuccessResult(
          serialize(await createEnvironmentForUser({ ...caller, data: args })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_ENVIRONMENT_SHORT_NAME,
    title: "Update Environment",
    description:
      "Change a deployment environment. Fields left out stay as they are; null clears a nullable one. Changing the namespace or network policy redeploys every MCP server assigned to the environment.",
    schema: UpdateEnvironmentToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      const { id, ...data } = args;
      return callService("updating the environment", async () =>
        structuredSuccessResult(
          serialize(
            await updateEnvironmentAndReconcile({
              id,
              organizationId: caller.organizationId,
              data,
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_ENVIRONMENT_SHORT_NAME,
    title: "Delete Environment",
    description:
      "Delete a deployment environment. Get Environment lists its dependents. Supply targetEnvironmentId (or default) to move them first; catalog update and deployment permissions are required. Without a target, an in-use environment cannot be deleted.",
    schema: DeleteEnvironmentQuerySchema.extend({ id: UuidIdSchema }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the environment", async () => {
        await deleteEnvironmentAndReassign({
          id: args.id,
          organizationId: caller.organizationId,
          userId: caller.userId,
          reportStatus: broadcastMcpInstallationStatus,
          targetEnvironmentId:
            args.targetEnvironmentId === "default"
              ? null
              : args.targetEnvironmentId,
        });
        return structuredSuccessResult({ success: true, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/** Dates as ISO text, which is how a tool result carries them. */
function serialize(value: object): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value));
}
