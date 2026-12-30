import {
  TOOL_CREATE_MODEL_POOL_SHORT_NAME,
  TOOL_DELETE_MODEL_POOL_SHORT_NAME,
  TOOL_LIST_MODEL_POOLS_SHORT_NAME,
  TOOL_UPDATE_MODEL_POOL_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  createModelPool,
  deleteModelPool,
  listModelPools,
  updateModelPool,
} from "@/services/model-pool";
import { type ListedModelPool, ModelPoolInputSchema } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const pool = ModelPoolInputSchema.shape;

const ModelPoolToolArgsSchema = z
  .object({
    name: pool.name.describe(
      "The model name callers request. One pool per name; auto and names starting with auto: are reserved.",
    ),
    members: pool.members.describe(
      "The provider keys that serve the name, each with its own model ID. Members are tried by ascending priority and split by weight within one priority. A key can serve a model only once, and of personal keys only your own can be added.",
    ),
    routing_strategy: pool.routingStrategy,
    timeout_seconds: pool.timeoutSeconds,
    stream_timeout_seconds: pool.streamTimeoutSeconds,
    cooldown_seconds: pool.cooldownSeconds.describe(
      "How long a member sits out after a failure.",
    ),
    retry_settings: pool.retrySettings,
  })
  .strict();

const UpdateModelPoolToolArgsSchema = ModelPoolToolArgsSchema.extend({
  id: z.string().uuid(),
}).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_MODEL_POOLS_SHORT_NAME,
    title: "List Model Pools",
    description:
      "List the organization's model pools: a model name served by several provider keys, with each member's key, model ID, priority and weight. A member marked notListed names a model its key's synced list doesn't have: requests to it fail unless the provider serves it anyway. Saving a pool refreshes such a key's list first.",
    schema: z.object({}).strict(),
    async handler({ context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing model pools", async () =>
        structuredSuccessResult({
          pools: (await listModelPools(caller.organizationId)).map(serialize),
        }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_MODEL_POOL_SHORT_NAME,
    title: "Create Model Pool",
    description:
      "Create a model pool: one model name served by provider keys on any provider, tried by priority and split by weight, so a request fails over when a key is down or rate limited.",
    schema: ModelPoolToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("creating the model pool", async () =>
        structuredSuccessResult(
          serialize(await createModelPool({ caller, input: toInput(args) })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_MODEL_POOL_SHORT_NAME,
    title: "Update Model Pool",
    description: `Replace a model pool's settings and members. Send the whole pool: read it with ${TOOL_LIST_MODEL_POOLS_SHORT_NAME} first, since members left out are removed.`,
    schema: UpdateModelPoolToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      const { id, ...rest } = args;
      return callService("updating the model pool", async () =>
        structuredSuccessResult(
          serialize(
            await updateModelPool({ caller, id, input: toInput(rest) }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_MODEL_POOL_SHORT_NAME,
    title: "Delete Model Pool",
    description:
      "Delete a model pool. Requests for its name stop being served by the pool.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the model pool", async () => {
        await deleteModelPool({
          organizationId: caller.organizationId,
          id: args.id,
        });
        return structuredSuccessResult({ success: true, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

function toInput(args: z.infer<typeof ModelPoolToolArgsSchema>) {
  return {
    name: args.name,
    members: args.members,
    routingStrategy: args.routing_strategy,
    timeoutSeconds: args.timeout_seconds,
    streamTimeoutSeconds: args.stream_timeout_seconds,
    cooldownSeconds: args.cooldown_seconds,
    retrySettings: args.retry_settings,
  };
}

/** Dates as ISO text, which is how a tool result carries them. */
function serialize(modelPool: ListedModelPool): Record<string, unknown> {
  return JSON.parse(JSON.stringify(modelPool));
}
