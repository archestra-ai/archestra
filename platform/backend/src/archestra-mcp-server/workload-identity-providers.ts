// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME,
  TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME,
  TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME,
  TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { personUserId } from "@/auth/service-account-user-id";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createOauthClientWorkloadIdentityProvider,
  deleteOauthClientWorkloadAgent,
  deleteOauthClientWorkloadIdentityProvider,
  listOauthClientWorkloadAgents,
  listOauthClientWorkloadIdentityProviders,
  updateOauthClientWorkloadIdentityProvider,
} from "@/services/workload-identity/workload-identity-providers";
import {
  CreateOauthClientWorkloadIdentityProviderBodySchema,
  UpdateOauthClientWorkloadIdentityProviderBodySchema,
} from "@/types/oauth-client-workload-identity-provider";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";
import type { ArchestraContext } from "./types";

/*
 * The Workload Identity Providers an OAuth client trusts: other platforms
 * whose signed Workload Authorization Grants are exchanged for the client's
 * access tokens. Each tool calls the service its route calls, so the access
 * check (read or update on the client) is made once, there.
 */

// === Constants ===

const ENTERPRISE_MESSAGE =
  "Workload identity federation is an enterprise feature. Please contact sales@archestra.ai to enable it.";

const OauthClientIdSchema = z
  .string()
  .uuid()
  .describe("The OAuth client's ID, from list_oauth_clients");
const ProviderIdSchema = z
  .string()
  .uuid()
  .describe(
    `The provider's ID, from ${TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME}`,
  );

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME,
    title: "List Workload Identity Providers",
    description:
      "List the workload identity providers an OAuth client trusts: the issuers whose Workload Authorization Grants are exchanged for the client's access tokens, with how many agents each has introduced. Requires read access to the client.",
    schema: z.object({ id: OauthClientIdSchema }).strict(),
    handler: ({ args, context }) =>
      run(context, "listing workload identity providers", async (caller) => ({
        providers: await listOauthClientWorkloadIdentityProviders({
          caller,
          oauthClientId: args.id,
        }),
      })),
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Create Workload Identity Provider",
    description:
      "Trust another platform's agents to sign in as an OAuth client that signs in as itself. Each agent then exchanges a Workload Authorization Grant the provider signed for an access token to one of the client's MCP gateways. Give the provider's issuer and where its keys come from: oidc_discovery (its OIDC metadata), jwks_url (with jwksUrl) or inline_jwks (with jwks). On an issuer several customers share, set claimName and claimValue to the claim only your grants carry. Requires update access to the client.",
    schema: z
      .object({
        id: OauthClientIdSchema,
        provider: CreateOauthClientWorkloadIdentityProviderBodySchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "creating the workload identity provider", (caller) =>
        createOauthClientWorkloadIdentityProvider({
          caller,
          oauthClientId: args.id,
          body: args.provider,
          createdBy: personUserId(caller.userId),
        }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Update Workload Identity Provider",
    description:
      "Change a workload identity provider. Send only the fields to change; null clears one. Changing its issuer or claim forgets the agents it introduced; changing its keys keeps them. Either revokes the access tokens already issued through it. Requires update access to the client.",
    schema: z
      .object({
        id: OauthClientIdSchema,
        providerId: ProviderIdSchema,
        provider: UpdateOauthClientWorkloadIdentityProviderBodySchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "updating the workload identity provider", (caller) =>
        updateOauthClientWorkloadIdentityProvider({
          caller,
          oauthClientId: args.id,
          providerId: args.providerId,
          body: args.provider,
        }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Delete Workload Identity Provider",
    description:
      "Stop trusting a workload identity provider. Access tokens issued through it stop working at once. Requires update access to the client.",
    schema: z
      .object({ id: OauthClientIdSchema, providerId: ProviderIdSchema })
      .strict(),
    handler: ({ args, context }) =>
      run(
        context,
        "deleting the workload identity provider",
        async (caller) => ({
          ...(await deleteOauthClientWorkloadIdentityProvider({
            caller,
            oauthClientId: args.id,
            providerId: args.providerId,
          })),
          id: args.providerId,
        }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME,
    title: "List Workload Agents",
    description:
      "List the agents a workload identity provider has introduced: each subject that exchanged a grant, the display name the provider gave it, and when it was first and last seen. Requires read access to the client.",
    schema: z
      .object({ id: OauthClientIdSchema, providerId: ProviderIdSchema })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "listing the provider's agents", async (caller) => ({
        agents: await listOauthClientWorkloadAgents({
          caller,
          oauthClientId: args.id,
          providerId: args.providerId,
        }),
      })),
  }),
  defineArchestraTool({
    shortName: TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME,
    title: "Remove Workload Agent",
    description:
      "Forget an agent a workload identity provider introduced. Its access tokens stop working at once; it is added again the next time it exchanges a grant, so to keep it out, change or delete the provider. Requires update access to the client.",
    schema: z
      .object({
        id: OauthClientIdSchema,
        providerId: ProviderIdSchema,
        agentId: z
          .string()
          .uuid()
          .describe(
            `The agent's ID, from ${TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME}`,
          ),
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "removing the agent", async (caller) => ({
        ...(await deleteOauthClientWorkloadAgent({
          caller,
          oauthClientId: args.id,
          providerId: args.providerId,
          agentId: args.agentId,
        })),
        id: args.agentId,
      })),
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/**
 * The checks every one of these tools makes before its service: the
 * enterprise gate the routes get from the license middleware, and a caller.
 */
async function run<T extends Record<string, unknown>>(
  context: ArchestraContext,
  doing: string,
  work: (caller: { organizationId: string; userId: string }) => Promise<T>,
) {
  if (!enterpriseTier.isCoreActive()) return errorResult(ENTERPRISE_MESSAGE);
  const caller = toolCaller(context);
  if (!caller) return errorResult(NO_CALLER_MESSAGE);
  return callService(doing, async () =>
    structuredSuccessResult(await work(caller)),
  );
}
