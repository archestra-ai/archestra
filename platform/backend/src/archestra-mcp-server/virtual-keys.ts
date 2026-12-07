import {
  TOOL_CREATE_VIRTUAL_KEY_SHORT_NAME,
  TOOL_DELETE_VIRTUAL_KEY_SHORT_NAME,
  TOOL_GET_VIRTUAL_KEY_SHORT_NAME,
  TOOL_LIST_VIRTUAL_KEYS_SHORT_NAME,
  TOOL_UPDATE_VIRTUAL_KEY_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  createVirtualApiKey,
  deleteVirtualApiKey,
  getVirtualApiKey,
  listVirtualApiKeys,
  updateVirtualApiKey,
  VirtualApiKeyToolBodies,
} from "@/services/virtual-api-key";
import type { VirtualApiKeyWithParentInfo } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const KEY_VALUE_NOTE =
  "The key's value is never returned here: its creator reveals it once on the Virtual Keys page.";

const ListVirtualKeysToolArgsSchema = z
  .object({
    search: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

const IdArgsSchema = z.object({ id: z.string().uuid() }).strict();

const UpdateVirtualKeyToolArgsSchema = z
  .object({
    id: z.string().uuid(),
    key: VirtualApiKeyToolBodies.update.describe(
      "The whole key as it should be. Provider keys left out are unmapped; pool, router, billing and label fields left out keep their value.",
    ),
  })
  .strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_VIRTUAL_KEYS_SHORT_NAME,
    title: "List Virtual Keys",
    description: `List the virtual API keys you can see: keys that let a client call the LLM proxy through the provider keys, model pools and auto routers they map. ${KEY_VALUE_NOTE}`,
    schema: ListVirtualKeysToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing virtual keys", async () => {
        const result = await listVirtualApiKeys({
          organizationId: caller.organizationId,
          user: { id: caller.userId },
          query: args,
        });
        return structuredSuccessResult({
          keys: result.data.map(describeKey),
          total: result.pagination.total,
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_VIRTUAL_KEY_SHORT_NAME,
    title: "Get Virtual Key",
    description: `Read one virtual API key you can see. ${KEY_VALUE_NOTE}`,
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the virtual key", async () =>
        structuredSuccessResult(
          describeKey(
            await getVirtualApiKey({
              id: args.id,
              organizationId: caller.organizationId,
              user: { id: caller.userId },
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_VIRTUAL_KEY_SHORT_NAME,
    title: "Create Virtual Key",
    description: `Create a virtual API key that maps provider keys, model pools or auto routers. You can map only provider keys you may use. ${KEY_VALUE_NOTE}`,
    schema: VirtualApiKeyToolBodies.create,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("creating the virtual key", async () => {
        const { value: _value, ...created } = await createVirtualApiKey({
          body: { ...args, expiresAt: toDate(args.expiresAt) },
          organizationId: caller.organizationId,
          user: { id: caller.userId },
        });
        return structuredSuccessResult(describeKey(created));
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_VIRTUAL_KEY_SHORT_NAME,
    title: "Update Virtual Key",
    description: `Change a virtual API key. Read it with ${TOOL_GET_VIRTUAL_KEY_SHORT_NAME} first and send it back whole: provider keys left out are unmapped. Requires update access to the key.`,
    schema: UpdateVirtualKeyToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating the virtual key", async () =>
        structuredSuccessResult(
          describeKey(
            await updateVirtualApiKey({
              id: args.id,
              body: { ...args.key, expiresAt: toDate(args.key.expiresAt) },
              organizationId: caller.organizationId,
              user: { id: caller.userId },
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_VIRTUAL_KEY_SHORT_NAME,
    title: "Delete Virtual Key",
    description:
      "Delete a virtual API key. Clients using it stop authenticating at once. Requires delete access to the key.",
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the virtual key", async () => {
        await deleteVirtualApiKey({
          id: args.id,
          organizationId: caller.organizationId,
          user: { id: caller.userId },
        });
        return structuredSuccessResult({ success: true, id: args.id });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/** ISO text as a date; null and an absent value pass through. */
function toDate(value: string | null | undefined): Date | null | undefined {
  return typeof value === "string" ? new Date(value) : value;
}

/**
 * What a tool tells about a key. An allowlist: never the value, nor the id of
 * the secret that holds it.
 */
function describeKey(key: VirtualApiKeyWithParentInfo) {
  return {
    id: key.id,
    name: key.name,
    keyType: key.keyType,
    keyPrefix: key.tokenStart,
    includeFutureProviders: key.includeFutureProviders,
    expiresAt: key.expiresAt ? new Date(key.expiresAt).toISOString() : null,
    createdAt: new Date(key.createdAt).toISOString(),
    lastUsedAt: key.lastUsedAt ? new Date(key.lastUsedAt).toISOString() : null,
    authorName: key.authorName,
    providerApiKeys: key.providerApiKeys,
    teams: key.teams,
    labels: key.labels.map(({ key: labelKey, value }) => ({
      key: labelKey,
      value,
    })),
    billingTeam: key.billingTeam,
    spendCap: key.spendCap,
  };
}
