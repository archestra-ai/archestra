// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Identity provider reads for the identity provider routes and the built-in
 * tools alike. Every answer has its secrets removed.
 */
import { redactIdentityProviderSecrets } from "@archestra/shared";
import IdentityProviderModel from "@/models/identity-provider.ee";
import { ApiError } from "@/types";

/** The organization's identity providers, secrets removed. */
export async function listIdentityProviders(organizationId: string) {
  const providers = await IdentityProviderModel.findAll(organizationId);
  return providers.map(redactIdentityProviderSecrets);
}

/** One identity provider of the organization, secrets removed, or 404. */
export async function getIdentityProvider(params: {
  id: string;
  organizationId: string;
}) {
  const provider = await IdentityProviderModel.findById(
    params.id,
    params.organizationId,
  );
  if (!provider) {
    throw new ApiError(404, "Identity provider not found");
  }
  return redactIdentityProviderSecrets(provider);
}
