// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { requireOauthClientAccess } from "@/auth/oauth-client-permissions";
import { personUserId } from "@/auth/service-account-user-id";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";
import ServiceAccountFederatedCredentialModel, {
  type ServiceAccountFederatedCredentialChanges,
} from "@/models/service-account-federated-credential";
import { requireOauthServiceAccountManagement } from "@/services/oauth-service-account";
import { requireCredentialAuthority } from "@/services/service-account";
import { requireServiceAccountAccess } from "@/services/service-account-access";
import { ApiError } from "@/types";
import {
  type CreateOauthClientFederatedCredentialBody,
  type OauthClientFederatedCredentialResponse,
  oauthClientFederatedCredentialFieldsIssue,
  type UpdateOauthClientFederatedCredentialBody,
} from "@/types/oauth-client-federated-credential";
import type {
  CreateServiceAccountFederatedCredentialBody,
  ServiceAccountFederatedCredentialResponse,
  UpdateServiceAccountFederatedCredentialBody,
} from "@/types/service-account-federated-credential";
import type { OauthClientWorkloadAgentResponse } from "@/types/workload-identity-provider";
import { resolveCredentialProvider } from "./workload-identity-providers";

/*
 * Federated credentials of service accounts and OAuth clients: which tokens of
 * which workload identity provider sign in as them. The access checks and
 * every rule about what may be saved are decided here, for the routes and the
 * tools alike.
 */

type Caller = { organizationId: string; userId: string };

// === Service accounts

export async function listServiceAccountFederatedCredentials(params: {
  caller: Caller;
  serviceAccountId: string;
}): Promise<ServiceAccountFederatedCredentialResponse[]> {
  const { caller, serviceAccountId } = params;
  await requireServiceAccountAccess({
    ...caller,
    id: serviceAccountId,
    action: "read",
  });
  return ServiceAccountFederatedCredentialModel.listForServiceAccount({
    serviceAccountId,
    organizationId: caller.organizationId,
  });
}

/**
 * Add a credential to a service account. Letting a workload act as the
 * account hands out its access, so it takes the authority to issue the
 * account's tokens.
 */
export async function createServiceAccountFederatedCredential(params: {
  caller: Caller;
  serviceAccountId: string;
  body: CreateServiceAccountFederatedCredentialBody;
}): Promise<ServiceAccountFederatedCredentialResponse> {
  const { caller, serviceAccountId, body } = params;
  await requireCredentialAuthority({ ...caller, id: serviceAccountId });
  if (
    (await ServiceAccountFederatedCredentialModel.countForServiceAccount(
      serviceAccountId,
    )) >= ServiceAccountFederatedCredentialModel.MAX_PER_SERVICE_ACCOUNT
  )
    throw new ApiError(
      400,
      `A service account can have at most ${ServiceAccountFederatedCredentialModel.MAX_PER_SERVICE_ACCOUNT} federated credentials`,
    );
  await assertServiceAccountNameFree({ serviceAccountId, name: body.name });
  const provider = await resolveCredentialProvider({
    caller,
    providerId: body.providerId,
    issuer: body.issuer,
  });
  return ServiceAccountFederatedCredentialModel.create({
    organizationId: caller.organizationId,
    serviceAccountId,
    name: body.name,
    provider,
    audience: body.audience,
    subject: body.subject,
    claimConditions: body.claimConditions ?? {},
    createdBy: personUserId(caller.userId),
  });
}

/**
 * Update a service account's credential. Renaming hands out nothing;
 * changing whom it trusts does, and takes the authority to issue the
 * account's tokens. Such a change revokes the tokens it already issued.
 */
export async function updateServiceAccountFederatedCredential(params: {
  caller: Caller;
  serviceAccountId: string;
  credentialId: string;
  body: UpdateServiceAccountFederatedCredentialBody;
}): Promise<ServiceAccountFederatedCredentialResponse> {
  const { caller, serviceAccountId, credentialId, body } = params;
  const access = { ...caller, id: serviceAccountId };
  const existing = await ServiceAccountFederatedCredentialModel.findById({
    id: credentialId,
    serviceAccountId,
    organizationId: caller.organizationId,
  });
  const { providerId, issuer, ...rest } = body;
  // Another issuer is necessarily another provider. Judged before anything is
  // saved, so a caller who may not change trust cannot add a provider either.
  const movesProvider =
    existing !== null &&
    ((providerId !== undefined && providerId !== existing.providerId) ||
      (issuer !== undefined && issuer !== existing.issuer));
  if (
    existing &&
    (movesProvider ||
      ServiceAccountFederatedCredentialModel.changesTrust(existing, rest))
  )
    await requireCredentialAuthority(access);
  else await requireServiceAccountAccess({ ...access, action: "update" });
  if (!existing) throw new ApiError(404, CREDENTIAL_NOT_FOUND);
  if (rest.name)
    await assertServiceAccountNameFree({
      serviceAccountId,
      name: rest.name,
      excludeId: credentialId,
    });
  const data: ServiceAccountFederatedCredentialChanges = movesProvider
    ? {
        ...rest,
        providerId: (
          await resolveCredentialProvider({ caller, providerId, issuer })
        ).id,
      }
    : rest;

  const updated = await ServiceAccountFederatedCredentialModel.update({
    id: credentialId,
    serviceAccountId,
    organizationId: caller.organizationId,
    data,
  });
  if (!updated) throw new ApiError(404, CREDENTIAL_NOT_FOUND);
  return updated;
}

export async function deleteServiceAccountFederatedCredential(params: {
  caller: Caller;
  serviceAccountId: string;
  credentialId: string;
}): Promise<{ success: boolean }> {
  const { caller, serviceAccountId, credentialId } = params;
  await requireServiceAccountAccess({
    ...caller,
    id: serviceAccountId,
    action: "update",
  });
  const success = await ServiceAccountFederatedCredentialModel.delete({
    id: credentialId,
    serviceAccountId,
    organizationId: caller.organizationId,
  });
  if (!success) throw new ApiError(404, CREDENTIAL_NOT_FOUND);
  return { success };
}

// === OAuth clients

export async function listOauthClientFederatedCredentials(params: {
  caller: Caller;
  oauthClientId: string;
}): Promise<OauthClientFederatedCredentialResponse[]> {
  await requireClientAccess(params, "read");
  return OauthClientFederatedCredentialModel.listForOauthClient({
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
}

/**
 * Add a credential to an OAuth client that signs in as itself. Reading them
 * takes read on the client; changing them takes update, as rotating its
 * secret does, since each one lets someone else sign in as the client. On a
 * client bound to a service account, both also take the account's management.
 */
export async function createOauthClientFederatedCredential(params: {
  caller: Caller;
  oauthClientId: string;
  body: CreateOauthClientFederatedCredentialBody;
}): Promise<OauthClientFederatedCredentialResponse> {
  const { caller, oauthClientId, body } = params;
  await requireClientAccess(params, "update");
  const client = await ManagedOauthClientModel.findById({
    id: oauthClientId,
    organizationId: caller.organizationId,
  });
  if (!client) throw new ApiError(404, "OAuth client not found");
  await requireBoundAccountManagement(caller, client.serviceAccountId);
  if (client.grantType !== "client_credentials")
    throw new ApiError(
      400,
      "Only an OAuth client that signs in as itself can have federated credentials",
    );
  const admits = body.admits ?? "subject";
  const shape = {
    admits,
    audience: body.audience ?? null,
    subject: body.subject ?? null,
  };
  assertClientCredentialShape(shape);
  if (
    (await OauthClientFederatedCredentialModel.countForOauthClient(
      oauthClientId,
    )) >= OauthClientFederatedCredentialModel.MAX_PER_OAUTH_CLIENT
  )
    throw new ApiError(
      400,
      `An OAuth client can have at most ${OauthClientFederatedCredentialModel.MAX_PER_OAUTH_CLIENT} federated credentials`,
    );
  await assertClientNameFree({ oauthClientId, name: body.name });
  const provider = await resolveCredentialProvider({
    caller,
    providerId: body.providerId,
    issuer: body.issuer,
  });

  const saved = await OauthClientFederatedCredentialModel.create({
    ...shape,
    name: body.name,
    providerId: provider.id,
    claimConditions: body.claimConditions ?? {},
    organizationId: caller.organizationId,
    oauthClientId,
    createdBy: personUserId(caller.userId),
  });
  if (!saved.ok) throw new ApiError(409, saved.conflict);
  return saved.credential;
}

/**
 * Update an OAuth client's credential. Changing its provider, who it admits,
 * its audience, subject or claims revokes the access tokens it already
 * issued and forgets the agents it admitted.
 */
export async function updateOauthClientFederatedCredential(params: {
  caller: Caller;
  oauthClientId: string;
  credentialId: string;
  body: UpdateOauthClientFederatedCredentialBody;
}): Promise<OauthClientFederatedCredentialResponse> {
  const { caller, oauthClientId, body } = params;
  await requireClientAccess(params, "update");
  const existing = await findClientCredential(params);
  const client = await ManagedOauthClientModel.findById({
    id: oauthClientId,
    organizationId: caller.organizationId,
  });
  if (!client) throw new ApiError(404, "OAuth client not found");
  await requireBoundAccountManagement(caller, client.serviceAccountId);
  const admits = body.admits ?? existing.admits;
  // Judged by what the update leaves behind. Switching who the credential
  // admits drops the fields the other kind has, unless the body sets them.
  const switched = admits !== existing.admits;
  const keep = <T>(value: T | undefined, current: T, cleared: T): T =>
    value !== undefined ? value : switched ? cleared : current;
  const shape = {
    admits,
    audience: keep(body.audience, existing.audience, null),
    subject: keep(body.subject, existing.subject, null),
  };
  assertClientCredentialShape(shape);
  const name = body.name ?? existing.name;
  if (name !== existing.name)
    await assertClientNameFree({
      oauthClientId,
      name,
      excludeId: existing.id,
    });
  const provider =
    body.providerId || body.issuer
      ? await resolveCredentialProvider({
          caller,
          providerId: body.providerId,
          issuer: body.issuer,
        })
      : null;

  const saved = await OauthClientFederatedCredentialModel.update({
    existing,
    fields: {
      ...shape,
      name,
      providerId: provider?.id ?? existing.providerId,
      claimConditions: body.claimConditions ?? existing.claimConditions,
    },
  });
  if (!saved.ok) throw new ApiError(409, saved.conflict);
  return saved.credential;
}

export async function deleteOauthClientFederatedCredential(params: {
  caller: Caller;
  oauthClientId: string;
  credentialId: string;
}): Promise<{ success: boolean }> {
  await requireClientAccess(params, "update");
  const success = await OauthClientFederatedCredentialModel.delete({
    id: params.credentialId,
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
  if (!success) throw new ApiError(404, CREDENTIAL_NOT_FOUND);
  return { success };
}

/** The agents a credential that admits any agent has admitted so far. */
export async function listOauthClientWorkloadAgents(params: {
  caller: Caller;
  oauthClientId: string;
  credentialId: string;
}): Promise<OauthClientWorkloadAgentResponse[]> {
  await requireClientAccess(params, "read");
  const credential = await findClientCredential(params);
  return OauthClientFederatedCredentialModel.listAgents(credential.id);
}

/**
 * Forget an agent: the tokens it holds stop working at once. It is admitted
 * again, as a new agent, the next time it exchanges a grant.
 */
export async function deleteOauthClientWorkloadAgent(params: {
  caller: Caller;
  oauthClientId: string;
  credentialId: string;
  agentId: string;
}): Promise<{ success: boolean }> {
  await requireClientAccess(params, "update");
  const credential = await findClientCredential(params);
  const success = await OauthClientFederatedCredentialModel.deleteAgent({
    id: params.agentId,
    credentialId: credential.id,
  });
  if (!success) throw new ApiError(404, "Agent not found");
  return { success };
}

// === Internal helpers

const CREDENTIAL_NOT_FOUND = "Federated credential not found";

async function assertServiceAccountNameFree(params: {
  serviceAccountId: string;
  name: string;
  excludeId?: string;
}): Promise<void> {
  if (await ServiceAccountFederatedCredentialModel.isNameTaken(params))
    throw new ApiError(
      409,
      "This service account already has a federated credential with that name",
    );
}

async function requireClientAccess(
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

/**
 * A credential that signs in as a client bound to a service account acts as
 * that account, so adding or changing one takes the account's management, as
 * binding the client and rotating its secret do.
 */
async function requireBoundAccountManagement(
  caller: Caller,
  serviceAccountId: string | null,
): Promise<void> {
  if (!serviceAccountId) return;
  await requireOauthServiceAccountManagement({
    serviceAccountId,
    organizationId: caller.organizationId,
    userId: caller.userId,
  });
}

async function findClientCredential(params: {
  caller: Caller;
  oauthClientId: string;
  credentialId: string;
}) {
  const credential = await OauthClientFederatedCredentialModel.findById({
    id: params.credentialId,
    oauthClientId: params.oauthClientId,
    organizationId: params.caller.organizationId,
  });
  if (!credential) throw new ApiError(404, CREDENTIAL_NOT_FOUND);
  return credential;
}

function assertClientCredentialShape(
  shape: Parameters<typeof oauthClientFederatedCredentialFieldsIssue>[0],
): void {
  const issue = oauthClientFederatedCredentialFieldsIssue(shape);
  if (issue) throw new ApiError(400, issue);
}

async function assertClientNameFree(params: {
  oauthClientId: string;
  name: string;
  excludeId?: string;
}): Promise<void> {
  if (await OauthClientFederatedCredentialModel.isNameTaken(params))
    throw new ApiError(
      409,
      "This OAuth client already has a federated credential with that name",
    );
}
