// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { E2eTestId, type IdentityProviderFormValues } from "@archestra/shared";
import { AlertCircle, Info, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { PermissionButton } from "@/components/ui/permission-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useDeleteIdentityProvider,
  useIdentityProvider,
  useUpdateIdentityProvider,
} from "@/lib/auth/identity-provider.query.ee";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import {
  fillSamlCallbackUrl,
  normalizeIdentityProviderFormValues,
} from "./identity-provider-form.utils";
import { findBuiltInIdentityProviderPreset } from "./identity-provider-presets.ee";
import {
  type IdentityProviderDialogSection,
  IdentityProviderWizardShell,
} from "./identity-provider-wizard-shell.ee";
import { OidcConfigForm } from "./oidc-config-form.ee";
import { SamlConfigForm } from "./saml-config-form.ee";

type IdentityProviderDetail = NonNullable<
  ReturnType<typeof useIdentityProvider>["data"]
>;

interface EditIdentityProviderDialogProps {
  identityProviderId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: IdentityProviderDialogSection;
}

export function EditIdentityProviderDialog({
  identityProviderId,
  open,
  onOpenChange,
  initialSection,
}: EditIdentityProviderDialogProps) {
  const { data: provider, isPending } = useIdentityProvider(identityProviderId);
  const { data: canUpdate, isPending: isCheckingUpdate } = useHasPermissions({
    identityProvider: ["update"],
  });
  const updateIdentityProvider = useUpdateIdentityProvider();
  const deleteIdentityProvider = useDeleteIdentityProvider();
  const submitOnce = useSubmitLock(updateIdentityProvider.isPending);

  // Hold the last loaded provider across background refetches so deleting it in
  // another tab warns instead of dropping unsaved edits on the spot.
  const heldProviderRef = useRef<IdentityProviderDetail | null>(null);
  if (heldProviderRef.current?.id !== identityProviderId) {
    heldProviderRef.current = null;
  }
  if (provider) heldProviderRef.current = provider;
  const heldProvider = provider ?? heldProviderRef.current;
  const isGone = !isPending && !provider && !!heldProviderRef.current;
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [activeSection, setActiveSection] =
    useState<IdentityProviderDialogSection>(initialSection ?? "general");

  const isReadOnly = !isCheckingUpdate && canUpdate === false;
  const providerType = heldProvider?.samlConfig ? "saml" : "oidc";
  const preset = heldProvider
    ? findBuiltInIdentityProviderPreset(heldProvider.providerId)
    : undefined;
  const displayName =
    preset?.name ?? heldProvider?.providerId ?? "Identity provider";
  const protocolLabel =
    preset?.protocolLabel ?? (providerType === "saml" ? "SAML" : "OIDC");

  const navItems = useMemo(
    () => getIdentityProviderDialogNavItems(providerType),
    [providerType],
  );
  const validActiveSection = navItems.some((item) => item.id === activeSection)
    ? activeSection
    : "general";

  useEffect(() => {
    if (!open || !heldProvider?.id) return;
    setActiveSection(initialSection ?? "general");
  }, [initialSection, open, heldProvider?.id]);

  // What the provider already stores is not checked again, so a provider saved
  // before the form had these rules can still be edited.
  const resolver = useMemo(
    () => identityProviderFormResolver({ stored: heldProvider ?? {} }),
    [heldProvider],
  );
  const storedValues = useMemo(
    () =>
      heldProvider ? identityProviderFormValuesFrom(heldProvider) : undefined,
    [heldProvider],
  );
  const form = useForm<IdentityProviderFormValues>({
    resolver,
    defaultValues: FALLBACK_VALUES,
    values: storedValues,
    resetOptions: { keepDirtyValues: true },
  });

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (storedValues) {
          form.reset(storedValues, { keepDirtyValues: false });
        }
        setActiveSection("general");
        setIsLeavingAfterDelete(false);
      }
      onOpenChange(nextOpen);
    },
    [form, onOpenChange, storedValues],
  );

  const onSubmit = useCallback(
    async (data: IdentityProviderFormValues) => {
      if (!heldProvider || isGone) return;
      const result = await updateIdentityProvider.mutateAsync({
        id: heldProvider.id,
        data: normalizeIdentityProviderFormValues(data, {
          storedSecretPaths: heldProvider.configuredSecretPaths,
        }),
      });
      if (result) {
        form.reset(data, { keepDirtyValues: false });
        onOpenChange(false);
      }
    },
    [form, heldProvider, isGone, onOpenChange, updateIdentityProvider],
  );

  const handleDelete = useCallback(async () => {
    if (!heldProvider) return;
    setIsLeavingAfterDelete(true);
    try {
      await deleteIdentityProvider.mutateAsync(heldProvider.id);
      setShowDeleteConfirm(false);
      onOpenChange(false);
    } catch {
      setIsLeavingAfterDelete(false);
    }
  }, [deleteIdentityProvider, heldProvider, onOpenChange]);

  if ((isPending && !heldProvider) || !heldProvider) {
    return null;
  }

  const banner = isGone ? (
    <InlineNotice variant="error" role="alert">
      <AlertCircle />
      <span className="font-medium">Identity provider deleted.</span>
      <InlineNoticeText>
        This identity provider was deleted in another tab. Your unsaved changes
        cannot be saved; copy anything you need before closing.
      </InlineNoticeText>
    </InlineNotice>
  ) : isReadOnly ? (
    <InlineNotice variant="info">
      <Info />
      <span className="font-medium">Read-only access.</span>
      <InlineNoticeText>
        You can view this identity provider&apos;s configuration, but you
        don&apos;t have permission to change it.
      </InlineNoticeText>
    </InlineNotice>
  ) : null;

  return (
    <>
      <IdentityProviderWizardShell
        open={open}
        onOpenChange={handleOpenChange}
        title={`Edit ${displayName}`}
        titleAdornment={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" className="font-normal">
              <span>{protocolLabel}</span>
            </Badge>
            {heldProvider.ssoLoginEnabled === false && (
              <Badge variant="outline" className="font-normal">
                <span>Tools only, sign-in off</span>
              </Badge>
            )}
          </div>
        }
        description={
          heldProvider.domain
            ? `${heldProvider.issuer} · ${heldProvider.domain}`
            : heldProvider.issuer
        }
        form={form}
        activeSection={validActiveSection}
        navItems={navItems}
        onActiveSectionChange={setActiveSection}
        onSubmit={(values) => submitOnce(() => onSubmit(values))}
        isDirty={!isLeavingAfterDelete && form.formState.isDirty}
        readOnly={isReadOnly || isGone}
        banner={banner}
        secondaryLeftAction={
          !isGone ? (
            <PermissionButton
              type="button"
              variant="outline"
              permissions={{ identityProvider: ["delete"] }}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => setShowDeleteConfirm(true)}
              data-testid={E2eTestId.IdentityProviderDeleteButton}
            >
              <Trash2 />
              <span>Delete</span>
            </PermissionButton>
          ) : null
        }
        primaryAction={
          <PermissionButton
            type="submit"
            permissions={{ identityProvider: ["update"] }}
            disabled={isGone || updateIdentityProvider.isPending}
            data-testid={E2eTestId.IdentityProviderUpdateButton}
          >
            <span>
              {updateIdentityProvider.isPending
                ? "Updating..."
                : "Update provider"}
            </span>
          </PermissionButton>
        }
      >
        {providerType === "saml" ? (
          <SamlConfigForm
            form={form}
            identityProviderId={heldProvider.id}
            activeSection={
              validActiveSection as Exclude<
                IdentityProviderDialogSection,
                "enterprise-managed-credentials"
              >
            }
            hideProviderId={preset?.hideProviderId}
          />
        ) : (
          <OidcConfigForm
            form={form}
            identityProviderId={heldProvider.id}
            configuredSecretPaths={heldProvider.configuredSecretPaths}
            activeSection={
              validActiveSection as Exclude<
                IdentityProviderDialogSection,
                "service-provider-metadata"
              >
            }
            hidePkce={preset?.disablePkce}
            hideProviderId={preset?.hideProviderId}
          />
        )}
      </IdentityProviderWizardShell>

      <DeleteConfirmDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        title="Delete identity provider"
        description={`Are you sure you want to delete "${heldProvider.providerId}"? This action cannot be undone. Users will no longer be able to sign in using this provider.`}
        isPending={deleteIdentityProvider.isPending}
        onConfirm={handleDelete}
      />
    </>
  );
}

const FALLBACK_VALUES: IdentityProviderFormValues = {
  providerId: "",
  issuer: "",
  ssoLoginEnabled: true,
  domain: "",
  providerType: "oidc",
  oidcConfig: {
    issuer: "",
    pkce: true,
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
  roleMapping: {
    rules: [],
  },
};

function identityProviderFormValuesFrom(
  provider: IdentityProviderDetail,
): IdentityProviderFormValues {
  const isSaml = !!provider.samlConfig;
  return {
    providerId: provider.providerId,
    issuer: provider.issuer,
    ssoLoginEnabled: provider.ssoLoginEnabled ?? true,
    domain: provider.domain,
    providerType: isSaml ? "saml" : "oidc",
    roleMapping: {
      rules: [],
      ...provider.roleMapping,
    },
    ...(provider.teamSyncConfig && {
      teamSyncConfig: provider.teamSyncConfig,
    }),
    ...(isSaml
      ? {
          samlConfig: (provider.samlConfig && {
            ...provider.samlConfig,
            callbackUrl: fillSamlCallbackUrl({
              callbackUrl: provider.samlConfig.callbackUrl ?? "",
              providerId: provider.providerId,
            }),
          }) || {
            issuer: "",
            entryPoint: "",
            cert: "",
            callbackUrl: "",
            spMetadata: {},
            idpMetadata: {},
            mapping: {
              id: "",
              email: "email",
              name: "",
              firstName: "firstName",
              lastName: "lastName",
            },
          },
        }
      : {
          oidcConfig: {
            issuer: "",
            pkce: true,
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
            ...provider.oidcConfig,
          },
        }),
  };
}
