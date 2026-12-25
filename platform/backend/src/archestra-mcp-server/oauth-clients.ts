import {
  OAuthClientScopeSchema,
  TOOL_DELETE_OAUTH_CLIENT_SHORT_NAME,
  TOOL_GET_OAUTH_CLIENT_SHORT_NAME,
  TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME,
  TOOL_UPDATE_OAUTH_CLIENT_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  deleteOauthClient,
  getOauthClient,
  listOauthClients,
  UpdateOauthClientBodySchema,
  updateOauthClient,
} from "@/services/oauth-client";
import type { ManagedOauthClient } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const SECRET_NOTE =
  "A client's secret is never returned or changed here; its owner rotates it on the OAuth Clients page.";

const IdArgsSchema = z.object({ id: z.string().uuid() }).strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME,
    title: "List OAuth Clients",
    description: `List the OAuth clients you can see: the apps that sign in to the LLM proxy, MCP gateways or agents (A2A), with what each may reach. ${SECRET_NOTE}`,
    schema: z
      .object({
        search: z.string().trim().min(1).optional(),
        capability: OAuthClientScopeSchema.optional().describe(
          "Only clients that grant this capability",
        ),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing OAuth clients", async () => {
        const result = await listOauthClients({ query: args, ...caller });
        return structuredSuccessResult({
          clients: result.data.map(describeClient),
          total: result.pagination.total,
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_OAUTH_CLIENT_SHORT_NAME,
    title: "Get OAuth Client",
    description: `Read one OAuth client you can see. ${SECRET_NOTE}`,
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the OAuth client", async () =>
        structuredSuccessResult(
          describeClient(await getOauthClient({ id: args.id, ...caller })),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_OAUTH_CLIENT_SHORT_NAME,
    title: "Update OAuth Client",
    description: `Change an OAuth client. Read it with ${TOOL_GET_OAUTH_CLIENT_SHORT_NAME} first and send it back whole with your change: name, scopes and sign-in mode are required, and the sign-in mode cannot change. Requires update access to the client. ${SECRET_NOTE}`,
    schema: z
      .object({ id: z.string().uuid(), client: UpdateOauthClientBodySchema })
      .strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("updating the OAuth client", async () =>
        structuredSuccessResult(
          describeClient(
            await updateOauthClient({
              id: args.id,
              body: args.client,
              ...caller,
            }),
          ),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_OAUTH_CLIENT_SHORT_NAME,
    title: "Delete OAuth Client",
    description:
      "Delete an OAuth client. Apps signed in with it stop working at once. Requires delete access to the client.",
    schema: IdArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the OAuth client", async () =>
        structuredSuccessResult({
          ...(await deleteOauthClient({ id: args.id, ...caller })),
          id: args.id,
        }),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/** What a tool tells about a client. An allowlist: never a secret. */
function describeClient(client: ManagedOauthClient) {
  return {
    id: client.id,
    clientId: client.clientId,
    name: client.name,
    icon: client.icon,
    grantType: client.grantType,
    scopes: client.scopes,
    serviceAccountId: client.serviceAccountId,
    allowedGatewayIds: client.allowedGatewayIds,
    providerApiKeys: client.providerApiKeys,
    includeFutureProviders: client.includeFutureProviders,
    modelPoolIds: client.modelPoolIds,
    autoRouterIds: client.autoRouterIds,
    a2aTraceMode: client.a2aTraceMode,
    redirectUris: client.redirectUris,
    disabled: client.disabled,
    authorName: client.authorName,
    labels: (client.labels ?? []).map(({ key, value }) => ({ key, value })),
    billingTeam: client.billingTeam ?? null,
    spendCap: client.spendCap ?? null,
  };
}
