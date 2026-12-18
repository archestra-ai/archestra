// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  TOOL_CREATE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_DELETE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_LIST_FEDERATED_CREDENTIALS_SHORT_NAME,
  TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME,
  TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME,
  TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME,
  TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME,
  TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME,
  TOOL_UPDATE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createOauthClientFederatedCredential,
  createServiceAccountFederatedCredential,
  deleteOauthClientFederatedCredential,
  deleteOauthClientWorkloadAgent,
  deleteServiceAccountFederatedCredential,
  listOauthClientFederatedCredentials,
  listOauthClientWorkloadAgents,
  listServiceAccountFederatedCredentials,
  updateOauthClientFederatedCredential,
  updateServiceAccountFederatedCredential,
} from "@/services/workload-identity/federated-credentials";
import {
  createWorkloadIdentityProvider,
  deleteWorkloadIdentityProvider,
  listWorkloadIdentityProviders,
  updateWorkloadIdentityProvider,
} from "@/services/workload-identity/workload-identity-providers";
import { ApiError } from "@/types";
import {
  CreateOauthClientFederatedCredentialBodySchema,
  UpdateOauthClientFederatedCredentialBodySchema,
} from "@/types/oauth-client-federated-credential";
import {
  CreateServiceAccountFederatedCredentialBodySchema,
  UpdateServiceAccountFederatedCredentialBodySchema,
} from "@/types/service-account-federated-credential";
import {
  CreateWorkloadIdentityProviderBodySchema,
  UpdateWorkloadIdentityProviderBodySchema,
} from "@/types/workload-identity-provider";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  formatZodError,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";
import type { ArchestraContext } from "./types";

/*
 * Workload identity: the organization's workload identity providers, and the
 * federated credentials of service accounts and OAuth clients that say which
 * of a provider's tokens sign in as them. Each tool calls the service its
 * route calls, so every access check is made once, there.
 */

// === Constants ===

const ENTERPRISE_MESSAGE =
  "Workload identity federation is an enterprise feature. Please contact sales@archestra.ai to enable it.";

const ProviderIdSchema = z
  .string()
  .uuid()
  .describe(
    `The provider's ID, from ${TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME}`,
  );
const ServiceAccountIdSchema = z
  .string()
  .uuid()
  .optional()
  .describe(
    `The service account's ID, from ${TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME}. Send this or oauthClientId.`,
  );
const OauthClientIdSchema = z
  .string()
  .describe(
    `The OAuth client's ID, from ${TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME}`,
  );
const CredentialIdSchema = z
  .string()
  .uuid()
  .describe(
    `The credential's ID, from ${TOOL_LIST_FEDERATED_CREDENTIALS_SHORT_NAME}`,
  );
const OwnerSchema = {
  serviceAccountId: ServiceAccountIdSchema,
  oauthClientId: OauthClientIdSchema.optional().describe(
    `The OAuth client's ID, from ${TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME}. Send this or serviceAccountId.`,
  ),
};

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME,
    title: "List Workload Identity Providers",
    description:
      "List the organization's workload identity providers: the issuers whose tokens its federated credentials trust, where each reads its signing keys, and which service accounts and OAuth clients trust it.",
    schema: z.object({}).strict(),
    handler: ({ context }) =>
      run(context, "listing workload identity providers", async (caller) => ({
        providers: await listWorkloadIdentityProviders({ caller }),
      })),
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Create Workload Identity Provider",
    description:
      "Add a workload identity provider: an issuer whose signed tokens can sign in as a service account or OAuth client once a federated credential trusts it. Give its issuer, compared exactly with a token's iss, and where its keys come from: issuer_metadata (the issuer's OIDC or OAuth metadata), jwks_url (with jwksUrl) or inline_jwks (with jwks, public keys only).",
    schema: z
      .object({ provider: CreateWorkloadIdentityProviderBodySchema })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "creating the workload identity provider", (caller) =>
        createWorkloadIdentityProvider({ caller, body: args.provider }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Update Workload Identity Provider",
    description:
      "Change a workload identity provider. Send only the fields to change; null clears one. Changing its issuer or keys revokes every token issued through the federated credentials that trust it, and forgets the agents they admitted.",
    schema: z
      .object({
        id: ProviderIdSchema,
        provider: UpdateWorkloadIdentityProviderBodySchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "updating the workload identity provider", (caller) =>
        updateWorkloadIdentityProvider({
          caller,
          id: args.id,
          body: args.provider,
        }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Delete Workload Identity Provider",
    description:
      "Delete a workload identity provider. Refused while a federated credential trusts it: delete those, or move them to another provider, first.",
    schema: z.object({ id: ProviderIdSchema }).strict(),
    handler: ({ args, context }) =>
      run(
        context,
        "deleting the workload identity provider",
        async (caller) => ({
          ...(await deleteWorkloadIdentityProvider({ caller, id: args.id })),
          id: args.id,
        }),
      ),
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_FEDERATED_CREDENTIALS_SHORT_NAME,
    title: "List Federated Credentials",
    description:
      "List a service account's or OAuth client's federated credentials: the workload identity provider each trusts and which of its tokens sign in. An OAuth client's credential admits one workload (by audience and subject) or any agent the provider vouches for with a Workload Authorization Grant. Requires read access to the account or client.",
    schema: z.object(OwnerSchema).strict(),
    handler: ({ args, context }) =>
      run(context, "listing federated credentials", async (caller) => {
        const owner = ownerOf(args);
        return {
          credentials:
            owner.kind === "serviceAccount"
              ? await listServiceAccountFederatedCredentials({
                  caller,
                  serviceAccountId: owner.id,
                })
              : await listOauthClientFederatedCredentials({
                  caller,
                  oauthClientId: owner.id,
                }),
        };
      }),
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_FEDERATED_CREDENTIAL_SHORT_NAME,
    title: "Create Federated Credential",
    description:
      "Let a workload identity provider's tokens sign in as a service account or as an OAuth client that signs in as itself. Name the provider by providerId, or by issuer (a provider reading the issuer's metadata is added when the organization has none). By default the credential admits one workload: its token's audience, subject and listed claim conditions must all match exactly. On an OAuth client, admits any_agent instead admits every agent the provider vouches for with a Workload Authorization Grant, up to maxAgents (1000 when left out); claim conditions then pick which grants it takes. A service account's credential takes the authority to issue its tokens; an OAuth client's takes update access to the client.",
    schema: z
      .object({
        ...OwnerSchema,
        credential: CreateOauthClientFederatedCredentialBodySchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "creating the federated credential", async (caller) => {
        const owner = ownerOf(args);
        if (owner.kind === "oauthClient")
          return createOauthClientFederatedCredential({
            caller,
            oauthClientId: owner.id,
            body: args.credential,
          });
        const body =
          CreateServiceAccountFederatedCredentialBodySchema.safeParse(
            args.credential,
          );
        if (!body.success) throw invalidForServiceAccount(body.error);
        return createServiceAccountFederatedCredential({
          caller,
          serviceAccountId: owner.id,
          body: body.data,
        });
      }),
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_FEDERATED_CREDENTIAL_SHORT_NAME,
    title: "Update Federated Credential",
    description:
      "Change a federated credential. Send only the fields to change. Changing its provider, who it admits, its audience, subject or claim conditions revokes the tokens it already issued, and forgets the agents it admitted. On a service account, such a change takes the authority to issue its tokens; a rename takes update access.",
    schema: z
      .object({
        ...OwnerSchema,
        credentialId: CredentialIdSchema,
        credential: UpdateOauthClientFederatedCredentialBodySchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "updating the federated credential", async (caller) => {
        const owner = ownerOf(args);
        if (owner.kind === "oauthClient")
          return updateOauthClientFederatedCredential({
            caller,
            oauthClientId: owner.id,
            credentialId: args.credentialId,
            body: args.credential,
          });
        const body =
          UpdateServiceAccountFederatedCredentialBodySchema.safeParse(
            args.credential,
          );
        if (!body.success) throw invalidForServiceAccount(body.error);
        return updateServiceAccountFederatedCredential({
          caller,
          serviceAccountId: owner.id,
          credentialId: args.credentialId,
          body: body.data,
        });
      }),
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_FEDERATED_CREDENTIAL_SHORT_NAME,
    title: "Delete Federated Credential",
    description:
      "Delete a federated credential. Tokens it issued stop working at once. Requires update access to the service account or OAuth client.",
    schema: z
      .object({ ...OwnerSchema, credentialId: CredentialIdSchema })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "deleting the federated credential", async (caller) => {
        const owner = ownerOf(args);
        const deleted =
          owner.kind === "serviceAccount"
            ? await deleteServiceAccountFederatedCredential({
                caller,
                serviceAccountId: owner.id,
                credentialId: args.credentialId,
              })
            : await deleteOauthClientFederatedCredential({
                caller,
                oauthClientId: owner.id,
                credentialId: args.credentialId,
              });
        return { ...deleted, id: args.credentialId };
      }),
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME,
    title: "List Workload Agents",
    description:
      "List the agents an OAuth client's federated credential that admits any agent has admitted: each subject that exchanged a grant, the display name its provider gave it, and when it was first and last seen. Requires read access to the client.",
    schema: z
      .object({
        oauthClientId: OauthClientIdSchema,
        credentialId: CredentialIdSchema,
      })
      .strict(),
    handler: ({ args, context }) =>
      run(context, "listing the credential's agents", async (caller) => ({
        agents: await listOauthClientWorkloadAgents({
          caller,
          oauthClientId: args.oauthClientId,
          credentialId: args.credentialId,
        }),
      })),
  }),
  defineArchestraTool({
    shortName: TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME,
    title: "Remove Workload Agent",
    description:
      "Forget an agent a federated credential admitted. Its access tokens stop working at once; it is admitted again the next time it exchanges a grant, so to keep it out, narrow or delete the credential. Requires update access to the client.",
    schema: z
      .object({
        oauthClientId: OauthClientIdSchema,
        credentialId: CredentialIdSchema,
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
          oauthClientId: args.oauthClientId,
          credentialId: args.credentialId,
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

/** The service account or OAuth client a credential tool acts on. */
function ownerOf(args: { serviceAccountId?: string; oauthClientId?: string }): {
  kind: "serviceAccount" | "oauthClient";
  id: string;
} {
  if (args.serviceAccountId && !args.oauthClientId)
    return { kind: "serviceAccount", id: args.serviceAccountId };
  if (args.oauthClientId && !args.serviceAccountId)
    return { kind: "oauthClient", id: args.oauthClientId };
  throw new ApiError(400, "Send serviceAccountId or oauthClientId, not both.");
}

function invalidForServiceAccount(error: z.ZodError): ApiError {
  return new ApiError(
    400,
    `A service account's credential admits one workload, by audience and subject; admits and maxAgents apply only to OAuth clients. ${formatZodError(error)}`,
  );
}
