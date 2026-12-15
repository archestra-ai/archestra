// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { requireOauthClientAccess } from "@/auth/oauth-client-permissions";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientWorkloadIdentityProviderModel from "@/models/oauth-client-workload-identity-provider";
import { ApiError } from "@/types";
import {
  type CreateOauthClientWorkloadIdentityProviderBody,
  type OauthClientWorkloadAgentResponse,
  type OauthClientWorkloadIdentityProviderResponse,
  type UpdateOauthClientWorkloadIdentityProviderBody,
  type WorkloadIdentityProviderJwks,
  type WorkloadIdentityProviderKeySource,
  workloadIdentityProviderFieldsIssue,
} from "@/types/oauth-client-workload-identity-provider";
import { isPrivateOrLoopbackHostname } from "@/utils/network";
import { validateOutboundUrl } from "@/utils/outbound-url";

/*
 * Managing the Workload Identity Providers an OAuth client trusts. The REST
 * routes and the built-in tools both come through here, so the access check
 * and every rule about what may be saved are decided once.
 */

type Caller = { organizationId: string; userId: string };

export async function listOauthClientWorkloadIdentityProviders(params: {
  caller: Caller;
  oauthClientId: string;
}): Promise<OauthClientWorkloadIdentityProviderResponse[]> {
  await requireAccess(params, "read");
  return OauthClientWorkloadIdentityProviderModel.listForOauthClient({
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
}

export async function createOauthClientWorkloadIdentityProvider(params: {
  caller: Caller;
  oauthClientId: string;
  body: CreateOauthClientWorkloadIdentityProviderBody;
  createdBy: string | null;
}): Promise<OauthClientWorkloadIdentityProviderResponse> {
  const { caller, oauthClientId, body } = params;
  await requireAccess(params, "update");
  const client = await ManagedOauthClientModel.findById({
    id: oauthClientId,
    organizationId: caller.organizationId,
  });
  if (!client) throw new ApiError(404, "OAuth client not found");
  if (client.grantType !== "client_credentials")
    throw new ApiError(
      400,
      "Only an OAuth client that signs in as itself can trust a workload identity provider",
    );

  const fields = {
    name: body.name,
    issuer: body.issuer,
    keySource: body.keySource,
    jwksUrl: body.jwksUrl ?? null,
    jwks: body.jwks ?? null,
    claimName: body.claimName ?? null,
    claimValue: body.claimValue ?? null,
  };
  assertSavable(fields);
  if (
    (await OauthClientWorkloadIdentityProviderModel.countForOauthClient(
      oauthClientId,
    )) >= OauthClientWorkloadIdentityProviderModel.MAX_PER_OAUTH_CLIENT
  )
    throw new ApiError(
      400,
      `An OAuth client can trust at most ${OauthClientWorkloadIdentityProviderModel.MAX_PER_OAUTH_CLIENT} workload identity providers`,
    );
  await assertNameFree({ oauthClientId, name: body.name });

  const saved = await OauthClientWorkloadIdentityProviderModel.create({
    ...fields,
    claimName: fields.claimName ?? "",
    claimValue: fields.claimValue ?? "",
    maxAgents: body.maxAgents ?? DEFAULT_MAX_AGENTS,
    organizationId: caller.organizationId,
    oauthClientId,
    createdBy: params.createdBy,
  });
  if (!saved.ok) throw new ApiError(409, saved.conflict);
  return saved.provider;
}

export async function updateOauthClientWorkloadIdentityProvider(params: {
  caller: Caller;
  oauthClientId: string;
  providerId: string;
  body: UpdateOauthClientWorkloadIdentityProviderBody;
}): Promise<OauthClientWorkloadIdentityProviderResponse> {
  const { oauthClientId, body } = params;
  await requireAccess(params, "update");
  const existing = await findProvider(params);

  // Judged by what the update leaves behind: a field the body does not name
  // keeps its value, and one it sets to null is cleared.
  const fields = {
    name: body.name ?? existing.name,
    issuer: body.issuer ?? existing.issuer,
    keySource: body.keySource ?? existing.keySource,
    jwksUrl: body.jwksUrl === undefined ? existing.jwksUrl : body.jwksUrl,
    jwks: body.jwks === undefined ? existing.jwks : body.jwks,
    claimName:
      body.claimName === undefined
        ? existing.claimName || null
        : body.claimName,
    claimValue:
      body.claimValue === undefined
        ? existing.claimValue || null
        : body.claimValue,
  };
  assertSavable(fields);
  if (fields.name !== existing.name)
    await assertNameFree({
      oauthClientId,
      name: fields.name,
      excludeId: existing.id,
    });

  const saved = await OauthClientWorkloadIdentityProviderModel.update({
    existing,
    fields: {
      ...fields,
      claimName: fields.claimName ?? "",
      claimValue: fields.claimValue ?? "",
      maxAgents: body.maxAgents ?? existing.maxAgents,
    },
  });
  if (!saved.ok) throw new ApiError(409, saved.conflict);
  return saved.provider;
}

export async function deleteOauthClientWorkloadIdentityProvider(params: {
  caller: Caller;
  oauthClientId: string;
  providerId: string;
}): Promise<{ success: boolean }> {
  await requireAccess(params, "update");
  const success = await OauthClientWorkloadIdentityProviderModel.delete({
    id: params.providerId,
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
  if (!success) throw new ApiError(404, NOT_FOUND);
  return { success };
}

export async function listOauthClientWorkloadAgents(params: {
  caller: Caller;
  oauthClientId: string;
  providerId: string;
}): Promise<OauthClientWorkloadAgentResponse[]> {
  await requireAccess(params, "read");
  const provider = await findProvider(params);
  return OauthClientWorkloadIdentityProviderModel.listAgents(provider.id);
}

export async function deleteOauthClientWorkloadAgent(params: {
  caller: Caller;
  oauthClientId: string;
  providerId: string;
  agentId: string;
}): Promise<{ success: boolean }> {
  await requireAccess(params, "update");
  const provider = await findProvider(params);
  const success = await OauthClientWorkloadIdentityProviderModel.deleteAgent({
    id: params.agentId,
    providerId: provider.id,
  });
  if (!success) throw new ApiError(404, "Agent not found");
  return { success };
}

// === Internal helpers

const DEFAULT_MAX_AGENTS = 1000;
const NOT_FOUND = "Workload identity provider not found";

async function requireAccess(
  params: { caller: Caller; oauthClientId: string },
  action: "read" | "update",
): Promise<void> {
  await requireOauthClientAccess({
    organizationId: params.caller.organizationId,
    userId: params.caller.userId,
    resource: "oauthClient",
    id: params.oauthClientId,
    action,
  });
}

async function findProvider(params: {
  caller: Caller;
  oauthClientId: string;
  providerId: string;
}) {
  const provider = await OauthClientWorkloadIdentityProviderModel.findById({
    id: params.providerId,
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
  if (!provider) throw new ApiError(404, NOT_FOUND);
  return provider;
}

/**
 * Refuse a provider the server could not, or must not, read keys for.
 *
 * Keys read from the issuer's metadata or a JWK Set URL are fetched by the
 * server, so those URLs must be public https ones, refused here as well as at
 * fetch time. Pasted keys are never fetched, so their issuer is only a name:
 * it may sit on a private host, and may be plain http wherever this
 * deployment already allows http targets (outside production).
 */
function assertSavable(fields: {
  issuer: string;
  keySource: WorkloadIdentityProviderKeySource;
  jwksUrl: string | null;
  jwks: WorkloadIdentityProviderJwks | null;
  claimName: string | null;
  claimValue: string | null;
}): void {
  const issue = workloadIdentityProviderFieldsIssue(fields);
  if (issue) throw new ApiError(400, issue);

  const issuer = new URL(fields.issuer);
  if (fields.keySource === "inline_jwks") {
    if (issuer.protocol !== "https:" && !validateOutboundUrl(fields.issuer).ok)
      throw new ApiError(400, "The issuer must be an https URL");
    return;
  }
  for (const [what, url] of [
    ["issuer", issuer],
    ...(fields.jwksUrl
      ? ([["JWK Set URL", new URL(fields.jwksUrl)]] as const)
      : []),
  ] as const) {
    if (url.protocol !== "https:")
      throw new ApiError(
        400,
        `The ${what} must be an https URL for its keys to be read. To trust a provider that is not reachable over https, paste its keys.`,
      );
    if (isPrivateOrLoopbackHostname(url.hostname))
      throw new ApiError(
        400,
        `The ${what} must be publicly reachable for its keys to be read: private and loopback addresses are refused. To trust a provider on a private address, paste its keys.`,
      );
  }
}

async function assertNameFree(params: {
  oauthClientId: string;
  name: string;
  excludeId?: string;
}): Promise<void> {
  if (await OauthClientWorkloadIdentityProviderModel.isNameTaken(params))
    throw new ApiError(
      409,
      "This OAuth client already has a workload identity provider with that name",
    );
}
