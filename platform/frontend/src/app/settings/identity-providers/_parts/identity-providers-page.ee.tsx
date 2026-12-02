// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  BUILT_IN_IDENTITY_PROVIDER_IDS,
  type IdentityProviderId,
} from "@archestra/shared";
import { useCallback, useMemo, useState } from "react";
import { useIdentityProviders } from "@/lib/auth/identity-provider.query.ee";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { CreateIdentityProviderDialog } from "./create-identity-provider-dialog.ee";
import { EditIdentityProviderDialog } from "./edit-identity-provider-dialog.ee";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { IdentityProviderList } from "./identity-provider-list.ee";
import {
  findIdentityProviderPreset,
  IDP_CONFIGS,
  type IdpConfig,
  resolveIdentityProviderSection,
} from "./identity-provider-presets.ee";

type IdentityProvider = NonNullable<
  ReturnType<typeof useIdentityProviders>["data"]
>[number];

export function IdentityProvidersSettingsContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { data: identityProviders = [], isLoading } = useIdentityProviders();
  const [createPreset, setCreatePreset] = useState<IdpConfig | null>(null);

  const editIdFromUrl = searchParams.get("edit");
  const providerFromUrl =
    identityProviders.find((item) => item.id === editIdFromUrl) ?? null;
  const {
    entity: editingProvider,
    open: openEditDialog,
    close: closeEditDialog,
    openedFromUrl: editOpenedFromUrl,
  } = useDialogUrlParam<IdentityProvider>({
    paramName: "edit",
    entityFromUrl: providerFromUrl,
    alsoClearOnClose: ["section"],
  });

  const createParam =
    searchParams.get("create") ?? searchParams.get("provider");
  const createPresetFromUrl = useMemo(
    () => (createParam ? findIdentityProviderPreset(createParam) : null),
    [createParam],
  );
  const activeCreatePreset = createPreset ?? createPresetFromUrl;

  const clearCreateUrlParams = useCallback(() => {
    if (!createParam) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete("create");
    params.delete("provider");
    params.delete("section");
    const query = params.toString();
    const target = query ? `${pathname}?${query}` : pathname;
    (router.replace ?? router.push)(target, { scroll: false });
  }, [createParam, pathname, router, searchParams]);

  const editProviderType = editingProvider?.samlConfig ? "saml" : "oidc";
  const initialEditSection = useMemo(() => {
    if (!editOpenedFromUrl) return undefined;
    const navItems = getIdentityProviderDialogNavItems(editProviderType);
    return resolveIdentityProviderSection(
      searchParams.get("section"),
      navItems,
    );
  }, [editOpenedFromUrl, editProviderType, searchParams]);

  const initialCreateSection = useMemo(() => {
    if (!createPresetFromUrl) return undefined;
    const navItems = getIdentityProviderDialogNavItems(
      createPresetFromUrl.providerType,
    );
    return resolveIdentityProviderSection(
      searchParams.get("section"),
      navItems,
    );
  }, [createPresetFromUrl, searchParams]);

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
        openEditDialog(existingProvider);
      } else {
        setCreatePreset(config);
      }
    },
    [getProviderStatus, openEditDialog],
  );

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

      {activeCreatePreset && (
        <CreateIdentityProviderDialog
          open={Boolean(activeCreatePreset)}
          onOpenChange={(open) => {
            if (!open) {
              setCreatePreset(null);
              clearCreateUrlParams();
            }
          }}
          preset={activeCreatePreset}
          initialSection={initialCreateSection}
        />
      )}

      {editingProvider && (
        <EditIdentityProviderDialog
          identityProviderId={editingProvider.id}
          open={Boolean(editingProvider)}
          onOpenChange={(open) => {
            if (!open) closeEditDialog();
          }}
          initialSection={initialEditSection}
        />
      )}
    </div>
  );
}
