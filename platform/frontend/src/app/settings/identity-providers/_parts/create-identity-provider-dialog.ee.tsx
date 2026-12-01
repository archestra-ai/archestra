// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { E2eTestId, type IdentityProviderFormValues } from "@archestra/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { PermissionButton } from "@/components/ui/permission-button";
import { useCreateIdentityProvider } from "@/lib/auth/identity-provider.query.ee";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { getApiErrorInternalCode, getApiErrorMessage } from "@/lib/utils/api";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import { normalizeIdentityProviderFormValues } from "./identity-provider-form.utils";
import {
  buildCreateIdentityProviderDefaultValues,
  type IdpConfig,
} from "./identity-provider-presets.ee";
import {
  type IdentityProviderDialogSection,
  IdentityProviderWizardShell,
} from "./identity-provider-wizard-shell.ee";
import { OidcConfigForm } from "./oidc-config-form.ee";
import { SamlConfigForm } from "./saml-config-form.ee";

interface CreateIdentityProviderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preset?: IdpConfig;
  defaultValues?: Partial<IdentityProviderFormValues>;
  providerName?: string;
  /** Hide the PKCE checkbox (for providers that don't support it like GitHub). */
  hidePkce?: boolean;
  /** Hide the Provider ID field (for predefined providers like Okta, Google, GitHub). */
  hideProviderId?: boolean;
  /** Provider type: oidc or saml. */
  providerType?: "oidc" | "saml";
  initialSection?: IdentityProviderDialogSection;
}

export function CreateIdentityProviderDialog({
  open,
  onOpenChange,
  preset,
  defaultValues,
  providerName,
  hidePkce,
  hideProviderId,
  providerType,
  initialSection = "general",
}: CreateIdentityProviderDialogProps) {
  const effectiveName = providerName ?? preset?.name;
  const effectiveProviderType = providerType ?? preset?.providerType ?? "oidc";
  const effectiveHidePkce = hidePkce ?? preset?.disablePkce;
  const effectiveHideProviderId = hideProviderId ?? preset?.hideProviderId;

  const computedDefaults = useMemo<IdentityProviderFormValues>(() => {
    const presetDefaults = preset
      ? buildCreateIdentityProviderDefaultValues(preset)
      : undefined;
    const base = defaultValues ??
      presetDefaults ?? {
        providerId: "",
        issuer: "",
        ssoLoginEnabled: true,
        domain: "",
        providerType: effectiveProviderType,
        ...(effectiveProviderType === "saml"
          ? {
              samlConfig: {
                issuer: "",
                entryPoint: "",
                cert: "",
                callbackUrl: "",
                spMetadata: {},
              },
            }
          : {
              oidcConfig: {
                issuer: "",
                pkce: !effectiveHidePkce,
                enableRpInitiatedLogout: true,
                clientId: "",
                clientSecret: "",
                discoveryEndpoint: "",
                scopes: ["openid", "email", "profile"],
                mapping: {
                  id: "sub",
                  email: "email",
                  name: "name",
                },
                overrideUserInfo: true,
              },
            }),
      };
    return {
      providerId: "",
      issuer: "",
      ssoLoginEnabled: true,
      domain: "",
      providerType: effectiveProviderType,
      roleMapping: { rules: [] },
      ...base,
    };
  }, [defaultValues, effectiveHidePkce, effectiveProviderType, preset]);

  const [activeSection, setActiveSection] =
    useState<IdentityProviderDialogSection>(initialSection);

  const form = useForm<IdentityProviderFormValues>({
    resolver: createResolver,
    defaultValues: computedDefaults,
  });

  // Reset cleanly when opened on a different preset.
  const openKey = open ? (preset?.id ?? effectiveName ?? "custom") : null;
  const prevOpenKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (openKey === prevOpenKeyRef.current) return;
    prevOpenKeyRef.current = openKey;
    if (!openKey) return;
    setActiveSection(initialSection);
    form.reset(computedDefaults, { keepDirtyValues: false });
  }, [computedDefaults, form, initialSection, openKey]);

  const createIdentityProvider = useCreateIdentityProvider((error) => {
    const code = getApiErrorInternalCode(error);
    const field =
      code === "idp_discovery_unavailable"
        ? "issuer"
        : code === "idp_duplicate_provider_id" && !effectiveHideProviderId
          ? "providerId"
          : undefined;
    if (!field) return false;
    setActiveSection("general");
    form.setError(
      field,
      { type: "server", message: getApiErrorMessage(error) },
      { shouldFocus: true },
    );
    return true;
  });
  const submitOnce = useSubmitLock(createIdentityProvider.isPending);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        form.reset(computedDefaults, { keepDirtyValues: false });
        setActiveSection("general");
      }
      onOpenChange(nextOpen);
    },
    [computedDefaults, form, onOpenChange],
  );

  const onSubmit = useCallback(
    async (data: IdentityProviderFormValues) => {
      const result = await createIdentityProvider.mutateAsync(
        normalizeIdentityProviderFormValues(data),
      );
      if (!result) return;
      handleOpenChange(false);
    },
    [createIdentityProvider, handleOpenChange],
  );

  const currentProviderType =
    form.watch("providerType") ?? effectiveProviderType;
  const navItems = useMemo(
    () => getIdentityProviderDialogNavItems(currentProviderType),
    [currentProviderType],
  );
  const validActiveSection = navItems.some((item) => item.id === activeSection)
    ? activeSection
    : "general";

  const title = effectiveName
    ? `Configure ${effectiveName}`
    : "Add identity provider";
  const description =
    currentProviderType === "saml"
      ? `Connect ${effectiveName ?? "SAML 2.0"} sign-in, attribute and role mappings, and team sync.`
      : `Connect ${effectiveName ?? "OIDC"} sign-in, attribute and role mappings, team sync, and tool access.`;

  return (
    <IdentityProviderWizardShell
      open={open}
      onOpenChange={handleOpenChange}
      title={title}
      description={description}
      form={form}
      activeSection={validActiveSection}
      navItems={navItems}
      onActiveSectionChange={setActiveSection}
      onSubmit={(values) => submitOnce(() => onSubmit(values))}
      primaryAction={
        <PermissionButton
          type="submit"
          permissions={{ identityProvider: ["create"] }}
          disabled={createIdentityProvider.isPending}
          data-testid={E2eTestId.IdentityProviderCreateButton}
        >
          <span>
            {createIdentityProvider.isPending
              ? "Creating..."
              : "Create provider"}
          </span>
        </PermissionButton>
      }
    >
      {currentProviderType === "saml" ? (
        <SamlConfigForm
          form={form}
          activeSection={
            validActiveSection as Exclude<
              IdentityProviderDialogSection,
              "enterprise-managed-credentials"
            >
          }
          hideProviderId={effectiveHideProviderId}
        />
      ) : (
        <OidcConfigForm
          form={form}
          activeSection={
            validActiveSection as Exclude<
              IdentityProviderDialogSection,
              "service-provider-metadata"
            >
          }
          hidePkce={effectiveHidePkce}
          hideProviderId={effectiveHideProviderId}
        />
      )}
    </IdentityProviderWizardShell>
  );
}

// Nothing is stored yet, so every field is checked.
const createResolver = identityProviderFormResolver();
