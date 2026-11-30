// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { E2eTestId, type IdentityProviderFormValues } from "@archestra/shared";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { ClientRedirect } from "@/components/client-redirect";
import { IdentityProviderIcon } from "@/components/identity-provider-icons";
import { PageBackLink } from "@/components/page-back-link";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import {
  useCreateIdentityProvider,
  useIdentityProviders,
} from "@/lib/auth/identity-provider.query.ee";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { getApiErrorInternalCode, getApiErrorMessage } from "@/lib/utils/api";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import { normalizeIdentityProviderFormValues } from "./identity-provider-form.utils";
import {
  buildCreateIdentityProviderDefaultValues,
  findIdentityProviderPreset,
  resolveIdentityProviderSection,
} from "./identity-provider-presets.ee";
import {
  type IdentityProviderDialogSection,
  IdentityProviderWizardShell,
} from "./identity-provider-wizard-shell.ee";
import { OidcConfigForm } from "./oidc-config-form.ee";
import { SamlConfigForm } from "./saml-config-form.ee";

const LIST_HREF = "/settings/identity-providers";

export function CreateIdentityProviderPage({
  defaultValuesOverride,
}: {
  defaultValuesOverride?: Partial<IdentityProviderFormValues>;
} = {}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: identityProviders = [] } = useIdentityProviders();

  const presetParam = searchParams.get("provider");
  const config = useMemo(
    () => findIdentityProviderPreset(presetParam),
    [presetParam],
  );
  const defaultValues = useMemo(
    () =>
      defaultValuesOverride ?? buildCreateIdentityProviderDefaultValues(config),
    [config, defaultValuesOverride],
  );

  const form = useForm<IdentityProviderFormValues>({
    resolver: createResolver,
    defaultValues: {
      roleMapping: { rules: [] },
      ...defaultValues,
    },
  });

  // Reset defaults only if the ?provider= query parameter switches while clean.
  const [seededPresetId, setSeededPresetId] = useState(config.id);
  useEffect(() => {
    if (seededPresetId === config.id || defaultValuesOverride) return;
    setSeededPresetId(config.id);
    if (!form.formState.isDirty) {
      form.reset({
        roleMapping: { rules: [] },
        ...buildCreateIdentityProviderDefaultValues(config),
      });
    }
  }, [config, defaultValuesOverride, form, seededPresetId]);

  const currentProviderType = form.watch("providerType") ?? config.providerType;
  const navItems = useMemo(
    () => getIdentityProviderDialogNavItems(currentProviderType),
    [currentProviderType],
  );

  const [activeSection, setActiveSectionState] =
    useState<IdentityProviderDialogSection>(() =>
      resolveIdentityProviderSection(searchParams.get("section"), navItems),
    );
  const validActiveSection = navItems.some((item) => item.id === activeSection)
    ? activeSection
    : "general";

  const setActiveSection = useCallback(
    (next: IdentityProviderDialogSection) => {
      setActiveSectionState(next);
      const params = new URLSearchParams(searchParams.toString());
      if (next === "general") params.delete("section");
      else params.set("section", next);
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [pathname, router, searchParams],
  );

  const [isLeavingAfterCreate, setIsLeavingAfterCreate] = useState(false);
  const guard = usePageUnsavedChangesGuard(
    !isLeavingAfterCreate && form.formState.isDirty,
    { keepsEdits: (nextPathname) => nextPathname === pathname },
  );

  useLayoutEffect(() => {
    const title = `Configure ${config.name}`;
    setPageHeader({
      title,
      documentTitle: title,
      description:
        config.providerType === "saml"
          ? `Connect ${config.name} SAML 2.0 sign-in, attribute and role mappings, and team sync.`
          : `Connect ${config.name} sign-in, attribute and role mappings, team sync, and tool access.`,
      icon: (
        <IdentityProviderIcon
          providerId={config.providerId || config.id}
          size={24}
        />
      ),
      backLink: (
        <PageBackLink href={LIST_HREF}>Back to identity providers</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [config, setPageHeader]);

  useLayoutEffect(() => {
    setActionButton(null);
  }, [setActionButton]);

  const createIdentityProvider = useCreateIdentityProvider((error) => {
    const code = getApiErrorInternalCode(error);
    const field =
      code === "idp_discovery_unavailable"
        ? "issuer"
        : code === "idp_duplicate_provider_id" && !config.hideProviderId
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

  const onSubmit = useCallback(
    async (data: IdentityProviderFormValues) => {
      const result = await createIdentityProvider.mutateAsync(
        normalizeIdentityProviderFormValues(data),
      );
      if (!result) return;
      setIsLeavingAfterCreate(true);
      form.reset(data);
      guard.leaveWithoutAsking(`/settings/identity-providers/${result.id}`);
    },
    [createIdentityProvider, form, guard],
  );

  // Built-in providers (Okta, Google, GitHub, GitLab, Entra) have a single
  // canonical providerId; if already configured, open its own page instead.
  const existingSingleton =
    !defaultValuesOverride && !isLeavingAfterCreate && config.providerId
      ? identityProviders.find((item) => item.providerId === config.providerId)
      : undefined;
  if (existingSingleton) {
    return (
      <ClientRedirect
        to={`/settings/identity-providers/${existingSingleton.id}`}
      />
    );
  }

  return (
    <>
      <IdentityProviderWizardShell
        form={form}
        activeSection={validActiveSection}
        navItems={navItems}
        onActiveSectionChange={setActiveSection}
        onSubmit={(values) => submitOnce(() => onSubmit(values))}
        onCancel={() => guard.requestNavigate(LIST_HREF)}
        primaryAction={
          <PermissionButton
            type="submit"
            size="sm"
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
            hideProviderId={config.hideProviderId}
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
            hidePkce={config.disablePkce}
            hideProviderId={config.hideProviderId}
          />
        )}
      </IdentityProviderWizardShell>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />
    </>
  );
}

// Nothing is stored yet, so every field is checked.
const createResolver = identityProviderFormResolver();
