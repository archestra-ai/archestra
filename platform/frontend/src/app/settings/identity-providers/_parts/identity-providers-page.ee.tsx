// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  BUILT_IN_IDENTITY_PROVIDER_IDS,
  type IdentityProviderId,
} from "@archestra/shared";
import { useCallback } from "react";
import { ClientRedirect } from "@/components/client-redirect";
import { useIdentityProviders } from "@/lib/auth/identity-provider.query.ee";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { IdentityProviderList } from "./identity-provider-list.ee";
import { IDP_CONFIGS, type IdpConfig } from "./identity-provider-presets.ee";

export function IdentityProvidersSettingsContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: identityProviders = [], isLoading } = useIdentityProviders();

  const editIdFromUrl = searchParams.get("edit");
  const sectionFromUrl = searchParams.get("section");

  // Find existing providers by matching provider ID (for built-in presets) or
  // protocol (for custom generic OIDC / SAML providers).
  const getProviderStatus = useCallback(
    (config: IdpConfig) => {
      return identityProviders.find((provider) => {
        if (config.providerId) {
          return provider.providerId === config.providerId;
        }
        const isCustomProvider = !BUILT_IN_IDENTITY_PROVIDER_IDS.includes(
          provider.providerId as IdentityProviderId,
        );
        if (!isCustomProvider) {
          return false;
        }
        const existingProviderType = provider.samlConfig ? "saml" : "oidc";
        return existingProviderType === config.providerType;
      });
    },
    [identityProviders],
  );

  const handleProviderClick = useCallback(
    (config: IdpConfig) => {
      const existingProvider = getProviderStatus(config);
      if (existingProvider) {
        router.push(`/settings/identity-providers/${existingProvider.id}`);
      } else {
        router.push(
          `/settings/identity-providers/new?provider=${encodeURIComponent(config.id)}`,
        );
      }
    },
    [getProviderStatus, router],
  );

  // Forward legacy `?edit=<id>&section=<section>` deep links to the provider's
  // own details/edit page.
  if (editIdFromUrl) {
    const query = sectionFromUrl
      ? `?section=${encodeURIComponent(sectionFromUrl)}`
      : "";
    return (
      <ClientRedirect
        to={`/settings/identity-providers/${encodeURIComponent(editIdFromUrl)}${query}`}
      />
    );
  }

  // Gating is handled by the parent (DisabledEnterpriseSection in
  // identity-providers/page.tsx). When disabled the wrapper renders this UI
  // dimmed and non-interactive.
  if (isLoading) return null;

  return (
    <div>
      <IdentityProviderList
        providers={IDP_CONFIGS.map((config) => {
          const existing = getProviderStatus(config);
          return {
            id: config.id,
            providerId: config.providerId,
            name: config.name,
            description: config.description,
            protocolLabel:
              config.protocolLabel ?? config.providerType.toUpperCase(),
            configured: !!existing,
            signInEnabled: existing?.ssoLoginEnabled ?? false,
          };
        })}
        onSelect={(id) => {
          const config = IDP_CONFIGS.find((item) => item.id === id);
          if (config) handleProviderClick(config);
        }}
      />
    </div>
  );
}
