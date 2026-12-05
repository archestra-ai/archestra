import {
  SupportedProvidersSchema,
  TOOL_DELETE_LLM_PROVIDER_KEY_SHORT_NAME,
  TOOL_GET_LLM_PROVIDER_KEY_SHORT_NAME,
  TOOL_LIST_LLM_PROVIDER_KEYS_SHORT_NAME,
  TOOL_UPDATE_LLM_PROVIDER_KEY_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  deleteLlmProviderApiKey,
  getLlmProviderApiKey,
  getVisibleLlmProviderApiKeys,
  UpdateLlmProviderApiKeyBodySchema,
  updateLlmProviderApiKey,
} from "@/services/llm-provider-api-key";
import type { LlmProviderApiKeyWithScopeInfo } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const SECRET_NOTE =
  "Key values, extra request headers and other credentials are never returned or changed here; use the LLM Provider Keys page.";

const IdArgsSchema = z.object({ id: z.string().uuid() }).strict();

const UpdateArgsSchema = z
  .object({
    id: z.string().uuid(),
    name: UpdateLlmProviderApiKeyBodySchema.shape.name,
    is_primary: z
      .boolean()
      .optional()
      .describe("Make this the primary key for its provider"),
    labels: UpdateLlmProviderApiKeyBodySchema.shape.labels,
  })
  .strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_LLM_PROVIDER_KEYS_SHORT_NAME,
    title: "List LLM Provider Keys",
    description: `List the LLM provider API keys you can see: the credentials the LLM proxy, agents and virtual keys call providers with. ${SECRET_NOTE}`,
    schema: z
      .object({
        search: z.string().trim().min(1).optional(),
        provider: SupportedProvidersSchema.optional(),
      })
      .strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing provider keys", async () => {
        const keys = await getVisibleLlmProviderApiKeys({
          query: args,
          ...caller,
        });
        return structuredSuccessResult({ keys: keys.map(describeKey) });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_LLM_PROVIDER_KEY_SHORT_NAME,
    title: "Get LLM Provider Key",
    description: `Read one LLM provider API key you can see. ${SECRET_NOTE}`,
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the provider key", async () =>
        structuredSuccessResult(
          describeKey(await getLlmProviderApiKey({ id: args.id, ...caller })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_LLM_PROVIDER_KEY_SHORT_NAME,
    title: "Update LLM Provider Key",
    description: `Rename an LLM provider API key, make it the primary key for its provider, or set its labels. Fields left out keep their value. Requires update access to the key. ${SECRET_NOTE}`,
    schema: UpdateArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating the provider key", async () =>
        structuredSuccessResult(
          describeKey(
            await updateLlmProviderApiKey({
              id: args.id,
              body: {
                name: args.name,
                isPrimary: args.is_primary,
                labels: args.labels,
              },
              ...caller,
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_LLM_PROVIDER_KEY_SHORT_NAME,
    title: "Delete LLM Provider Key",
    description:
      "Delete an LLM provider API key. Virtual keys and OAuth clients that mapped only this key are deleted with it, and knowledge base settings that used it are cleared. Requires delete access to the key.",
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the provider key", async () =>
        structuredSuccessResult({
          ...(await deleteLlmProviderApiKey({ id: args.id, ...caller })),
          id: args.id,
        }),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/**
 * What a tool tells about a key. An allowlist: never the secret's id, its
 * extra request headers (which can carry credentials), or subscription tokens.
 */
function describeKey(key: LlmProviderApiKeyWithScopeInfo) {
  return {
    id: key.id,
    name: key.name,
    provider: key.provider,
    scope: key.scope,
    isPrimary: key.isPrimary,
    isSystem: key.isSystem,
    baseUrl: key.baseUrl,
    inferenceBaseUrl: key.inferenceBaseUrl,
    requiresReauthentication: key.requiresReauthentication,
    teamName: key.teamName ?? null,
    userName: key.userName ?? null,
    plan: key.plan ?? null,
    subscriptionKind: key.subscriptionKind ?? null,
    bestModelId: key.bestModelId ?? null,
    labels: (key.labels ?? []).map(({ key: labelKey, value }) => ({
      key: labelKey,
      value,
    })),
  };
}
