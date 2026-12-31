import {
  TOOL_DELETE_LLM_MODEL_SHORT_NAME,
  TOOL_LIST_LLM_MODELS_SHORT_NAME,
  TOOL_UPDATE_LLM_MODEL_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { deleteLlmModel, updateLlmModel } from "@/services/llm-model";
import { PatchModelBodySchema } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_UPDATE_LLM_MODEL_SHORT_NAME,
    title: "Update LLM Model",
    description: `Change an LLM model's custom prices, context and output limits, modalities, embedding dimensions, default reasoning effort (configuredParameters.reasoning_effort, sent when a request sets none), the reasoning effort levels hidden from pickers (hiddenReasoningEfforts), other generation parameters (Ollama only), labels, or whether it is hidden. Find its ID with ${TOOL_LIST_LLM_MODELS_SHORT_NAME}. Fields left out keep their value; null clears a custom value. Requires update access to the model.`,
    schema: z
      .object({
        id: z.string().uuid(),
        changes: PatchModelBodySchema,
      })
      .strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating the model", async () =>
        structuredSuccessResult(
          await updateLlmModel({ id: args.id, body: args.changes, ...caller }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_LLM_MODEL_SHORT_NAME,
    title: "Delete LLM Model",
    description:
      "Remove an unconfigured model entry that proxy requests discovered. Entries with saved prices, provider links, sharing or settings are protected, and another request may rediscover the model. Recorded requests and spend stay. Requires the llmModel:update permission.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the model", async () => {
        await deleteLlmModel({ id: args.id, ...caller });
        return structuredSuccessResult({ success: true, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;
