import {
  serviceAccountIdFromUserId,
  serviceAccountUserId,
} from "@/auth/service-account-user-id";
import ServiceAccountModel from "@/models/service-account";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";

/** A bound OAuth client acts as a live account, never as its human creator. */
export async function resolveOauthServiceAccount(params: {
  serviceAccountId: string;
  organizationId: string;
}) {
  const account = await ServiceAccountModel.findById(
    params.serviceAccountId,
    params.organizationId,
  );
  if (!account || account.disabled)
    throw new ApiError(401, "OAuth service account is no longer available.");
  return account;
}

/**
 * Binding a credential lets its holders act as the account; require management.
 * The account bound now is protected the same way: removing it lifts its limits
 * from the client, and replacing it takes the client away from it.
 */
export async function validateOauthServiceAccountBinding(params: {
  serviceAccountId?: string | null;
  currentServiceAccountId?: string | null;
  organizationId: string;
  userId: string;
  grantType: string;
  creating?: boolean;
}): Promise<string | null | undefined> {
  if (
    params.currentServiceAccountId &&
    params.serviceAccountId !== undefined &&
    params.serviceAccountId !== params.currentServiceAccountId
  )
    await requireOauthServiceAccountManagement({
      serviceAccountId: params.currentServiceAccountId,
      organizationId: params.organizationId,
      userId: params.userId,
    });
  const id =
    params.serviceAccountId ??
    (params.creating ? serviceAccountIdFromUserId(params.userId) : undefined);
  if (!id) return params.serviceAccountId;
  if (params.grantType !== "client_credentials")
    throw new ApiError(
      400,
      "Only client_credentials clients can act as a service account.",
    );
  const account = await ServiceAccountModel.findById(id, params.organizationId);
  if (!account || account.disabled)
    throw new ApiError(
      400,
      "Service account is unavailable in this organization.",
    );
  await requireOauthServiceAccountManagement({
    serviceAccountId: id,
    organizationId: params.organizationId,
    userId: params.userId,
  });
  return id;
}

/**
 * Whoever holds a bound client's credential acts as its service account, so
 * changing the binding or reading a new secret needs the account's `update`.
 */
export async function requireOauthServiceAccountManagement(params: {
  serviceAccountId: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (
    params.userId !== serviceAccountUserId(params.serviceAccountId) &&
    !(await ResourcePermissions.allows({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "serviceAccount",
      scope: params.serviceAccountId,
      action: "update",
    }))
  )
    throw new ApiError(
      403,
      "Managing this service account is required to bind, unbind or rotate the secret of an OAuth client acting as it.",
    );
  // SPDX-SnippetEnd
}
