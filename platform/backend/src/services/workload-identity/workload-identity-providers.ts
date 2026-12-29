// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { workloadIdentityProviderNameForIssuer } from "@archestra/shared";
import { personUserId } from "@/auth/service-account-user-id";
import WorkloadIdentityProviderModel from "@/models/workload-identity-provider";
import { ApiError } from "@/types";
import {
  type CreateWorkloadIdentityProviderBody,
  type SelectWorkloadIdentityProvider,
  type UpdateWorkloadIdentityProviderBody,
  type WorkloadIdentityProviderJwks,
  type WorkloadIdentityProviderKeySource,
  type WorkloadIdentityProviderResponse,
  workloadIdentityProviderFieldsIssue,
} from "@/types/workload-identity-provider";
import { isPrivateOrLoopbackHostname } from "@/utils/network";
import { validateOutboundUrl } from "@/utils/outbound-url";
import { assertPublicIssuer } from "./federated-token";

/*
 * An organization's workload identity providers: the issuers its federated
 * credentials trust, and where their signing keys come from. Every rule about
 * what may be saved is decided here, for the routes and the tools alike. Who
 * may call is the `identityProvider` permission, checked before.
 */

type Caller = { organizationId: string; userId: string };

export async function listWorkloadIdentityProviders(params: {
  caller: Caller;
}): Promise<WorkloadIdentityProviderResponse[]> {
  return WorkloadIdentityProviderModel.list(params.caller.organizationId);
}

export async function getWorkloadIdentityProvider(params: {
  caller: Caller;
  id: string;
}): Promise<WorkloadIdentityProviderResponse> {
  const provider = await WorkloadIdentityProviderModel.findResponseById({
    id: params.id,
    organizationId: params.caller.organizationId,
  });
  if (!provider) throw new ApiError(404, NOT_FOUND);
  return provider;
}

export async function createWorkloadIdentityProvider(params: {
  caller: Caller;
  body: CreateWorkloadIdentityProviderBody;
}): Promise<WorkloadIdentityProviderResponse> {
  const { caller, body } = params;
  const fields = {
    name: body.name,
    issuer: body.issuer,
    keySource: body.keySource,
    jwksUrl: body.jwksUrl ?? null,
    jwks: body.jwks ?? null,
  };
  assertSavable(fields);
  if (
    (await WorkloadIdentityProviderModel.count(caller.organizationId)) >=
    WorkloadIdentityProviderModel.MAX_PER_ORGANIZATION
  )
    throw new ApiError(
      400,
      `An organization can have at most ${WorkloadIdentityProviderModel.MAX_PER_ORGANIZATION} workload identity providers`,
    );
  await assertUnique({ organizationId: caller.organizationId, ...fields });
  return WorkloadIdentityProviderModel.create({
    ...fields,
    organizationId: caller.organizationId,
    createdBy: personUserId(caller.userId),
  });
}

/**
 * Update a provider. A new issuer or new keys revoke every token issued
 * through the credentials that name it, and forget the agents they admitted.
 */
export async function updateWorkloadIdentityProvider(params: {
  caller: Caller;
  id: string;
  body: UpdateWorkloadIdentityProviderBody;
}): Promise<WorkloadIdentityProviderResponse> {
  const { caller, body } = params;
  const existing = await findProvider(caller, params.id);
  // Judged by what the update leaves behind: a field the body does not name
  // keeps its value, and one it sets to null is cleared.
  const fields = {
    name: body.name ?? existing.name,
    issuer: body.issuer ?? existing.issuer,
    keySource: body.keySource ?? existing.keySource,
    jwksUrl: body.jwksUrl === undefined ? existing.jwksUrl : body.jwksUrl,
    jwks: body.jwks === undefined ? existing.jwks : body.jwks,
  };
  assertSavable(fields);
  await assertUnique({
    organizationId: caller.organizationId,
    ...fields,
    excludeId: existing.id,
  });
  return WorkloadIdentityProviderModel.update({ existing, fields });
}

/** Delete a provider that no federated credential names. */
export async function deleteWorkloadIdentityProvider(params: {
  caller: Caller;
  id: string;
}): Promise<{ success: boolean }> {
  const result = await WorkloadIdentityProviderModel.delete({
    id: params.id,
    organizationId: params.caller.organizationId,
  });
  if (result === "not_found") throw new ApiError(404, NOT_FOUND);
  if (result === "in_use")
    throw new ApiError(
      409,
      "Federated credentials still trust this provider. Delete them, or move them to another provider, first.",
    );
  return { success: true };
}

/**
 * The provider a federated credential is saved with: the one `providerId`
 * names, or the organization's provider for `issuer`. An issuer it has none
 * for gets one, named after the issuer (a well-known issuer by its usual
 * name, such as GitHub Actions), that reads keys from the issuer's
 * metadata: the trust a credential naming an issuer always had, so making
 * one needs no permission beyond saving the credential.
 */
export async function resolveCredentialProvider(params: {
  caller: Caller;
  providerId?: string;
  issuer?: string;
}): Promise<SelectWorkloadIdentityProvider> {
  const { caller } = params;
  if (params.providerId) {
    const provider = await WorkloadIdentityProviderModel.findById({
      id: params.providerId,
      organizationId: caller.organizationId,
    });
    if (!provider) throw new ApiError(400, NOT_FOUND);
    return provider;
  }
  if (!params.issuer) throw new ApiError(400, "Send providerId or issuer");
  const issuer = params.issuer;
  const existing = await WorkloadIdentityProviderModel.findByIssuer({
    organizationId: caller.organizationId,
    issuer,
  });
  if (existing) return existing;

  assertPublicIssuer(issuer);
  const baseName = workloadIdentityProviderNameForIssuer(issuer);
  // Another provider may hold the name with a different issuer.
  for (const name of [baseName, `${baseName} (${shortSuffix()})`]) {
    const provider = await WorkloadIdentityProviderModel.findOrCreateForIssuer({
      organizationId: caller.organizationId,
      issuer,
      name,
      createdBy: personUserId(caller.userId),
    });
    if (provider) return provider;
  }
  throw new ApiError(
    409,
    "Could not add a workload identity provider for this issuer. Add one under Settings > Identity Providers > Workload Identity, then send its providerId.",
  );
}

// === Internal helpers

const NOT_FOUND = "Workload identity provider not found";

async function findProvider(
  caller: Caller,
  id: string,
): Promise<SelectWorkloadIdentityProvider> {
  const provider = await WorkloadIdentityProviderModel.findById({
    id,
    organizationId: caller.organizationId,
  });
  if (!provider) throw new ApiError(404, NOT_FOUND);
  return provider;
}

async function assertUnique(params: {
  organizationId: string;
  name: string;
  issuer: string;
  excludeId?: string;
}): Promise<void> {
  const conflict = await WorkloadIdentityProviderModel.conflictWith(params);
  if (conflict === "issuer")
    throw new ApiError(
      409,
      "This organization already has a workload identity provider for that issuer",
    );
  if (conflict === "name")
    throw new ApiError(
      409,
      "This organization already has a workload identity provider with that name",
    );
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

function shortSuffix(): string {
  return crypto.randomUUID().slice(0, 4);
}
