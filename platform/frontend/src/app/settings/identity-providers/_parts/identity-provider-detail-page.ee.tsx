// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { E2eTestId, type IdentityProviderFormValues } from "@archestra/shared";
import { AlertCircle, FileX, Info, Trash2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { IdentityProviderIcon } from "@/components/identity-provider-icons";
import { PageBackLink } from "@/components/page-back-link";
import { QueryLoadError } from "@/components/query-load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { PermissionButton } from "@/components/ui/permission-button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useDeleteIdentityProvider,
  useIdentityProvider,
  useUpdateIdentityProvider,
} from "@/lib/auth/identity-provider.query.ee";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import {
  fillSamlCallbackUrl,
  normalizeIdentityProviderFormValues,
} from "./identity-provider-form.utils";
import {
  findBuiltInIdentityProviderPreset,
  resolveIdentityProviderSection,
} from "./identity-provider-presets.ee";
import {
  type IdentityProviderDialogSection,
  IdentityProviderWizardShell,
} from "./identity-provider-wizard-shell.ee";
import { OidcConfigForm } from "./oidc-config-form.ee";
import { SamlConfigForm } from "./saml-config-form.ee";

const LIST_HREF = "/settings/identity-providers";

type IdentityProviderDetail = NonNullable<
  ReturnType<typeof useIdentityProvider>["data"]
>;

/**
 * `/settings/identity-providers/[id]` — an identity provider's combined
 * details/edit page, structured as a 5-step wizard (4 steps for SAML) matching
 * the create flow.
 */
export function IdentityProviderDetailPage({
  identityProviderId,
}: {
  identityProviderId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const {
    data: provider,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useIdentityProvider(identityProviderId);
  const { data: canUpdate, isPending: isCheckingUpdate } = useHasPermissions({
    identityProvider: ["update"],
  });
  const updateIdentityProvider = useUpdateIdentityProvider();
  const deleteIdentityProvider = useDeleteIdentityProvider();
  const submitOnce = useSubmitLock(updateIdentityProvider.isPending);

  // Hold the last loaded provider across background refetches so deleting it in
  // another tab warns instead of dropping unsaved edits on the spot.
  const heldProviderRef = useRef<IdentityProviderDetail | null>(null);
  if (provider) heldProviderRef.current = provider;
  const heldProvider = provider ?? heldProviderRef.current;
  const isGone = !isPending && !provider && !!heldProviderRef.current;
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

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
  const sectionParam = searchParams.get("section");
  const activeSection = resolveIdentityProviderSection(sectionParam, navItems);

  // Keep `?section=` canonical when an unknown section param was requested.
  useEffect(() => {
    if (!sectionParam) return;
    if (sectionParam === activeSection) return;
    const params = new URLSearchParams(searchParams.toString());
    if (activeSection === "general") params.delete("section");
    else params.set("section", activeSection);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [activeSection, pathname, router, searchParams, sectionParam]);

  const setActiveSection = useCallback(
    (next: IdentityProviderDialogSection) => {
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

  // What the provider already stores is not checked again, so a provider
  // saved before the form had these rules can still be edited.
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

  const isDirty = !isLeavingAfterDelete && form.formState.isDirty;
  const guard = usePageUnsavedChangesGuard(isDirty, {
    keepsEdits: (nextPathname) => nextPathname === pathname,
  });

  useLayoutEffect(() => {
    setPageHeader({
      title: heldProvider ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 truncate">{displayName}</span>
          <Badge variant="secondary" className="font-normal">
            <span>{protocolLabel}</span>
          </Badge>
          {heldProvider.ssoLoginEnabled === false && (
            <Badge variant="outline" className="font-normal">
              <span>Tools only, sign-in off</span>
            </Badge>
          )}
        </div>
      ) : (
        "Identity provider"
      ),
      documentTitle: heldProvider ? displayName : "Identity provider",
      description: heldProvider
        ? heldProvider.domain
          ? `${heldProvider.issuer} · ${heldProvider.domain}`
          : heldProvider.issuer
        : undefined,
      icon: heldProvider ? (
        <IdentityProviderIcon providerId={heldProvider.providerId} size={24} />
      ) : undefined,
      backLink: (
        <PageBackLink href={LIST_HREF}>Back to identity providers</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [displayName, heldProvider, protocolLabel, setPageHeader]);

  useLayoutEffect(() => {
    if (!heldProvider || isGone || isLeavingAfterDelete) {
      setActionButton(null);
      return;
    }
    setActionButton(
      <PermissionButton
        type="button"
        variant="outline"
        size="sm"
        permissions={{ identityProvider: ["delete"] }}
        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        onClick={() => setShowDeleteConfirm(true)}
        data-testid={E2eTestId.IdentityProviderDeleteButton}
      >
        <Trash2 className="h-4 w-4" />
        <span>Delete</span>
      </PermissionButton>,
    );
    return () => setActionButton(null);
  }, [heldProvider, isGone, isLeavingAfterDelete, setActionButton]);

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
      }
    },
    [form, heldProvider, isGone, updateIdentityProvider],
  );

  const handleDelete = useCallback(async () => {
    if (!heldProvider) return;
    setIsLeavingAfterDelete(true);
    try {
      await deleteIdentityProvider.mutateAsync(heldProvider.id);
      setShowDeleteConfirm(false);
      guard.leaveWithoutAsking(LIST_HREF);
    } catch {
      setIsLeavingAfterDelete(false);
    }
  }, [deleteIdentityProvider, guard, heldProvider]);

  if ((isPending && !heldProvider) || isLeavingAfterDelete) {
    return <Skeleton className="h-96 w-full rounded-xl" />;
  }

  if (isLoadingError && !heldProvider) {
    return (
      <QueryLoadError
        title="Couldn't load this identity provider"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }

  if (!heldProvider) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX />
          </EmptyMedia>
          <EmptyTitle>Identity provider not found</EmptyTitle>
          <EmptyDescription>
            This identity provider doesn&apos;t exist, or was deleted.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const banner = isGone ? (
    <InlineNotice variant="error" role="alert">
      <AlertCircle />
      <span className="font-medium">Identity provider deleted.</span>
      <InlineNoticeText>
        This identity provider was deleted in another tab. Your unsaved changes
        cannot be saved; copy anything you need before leaving.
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
        form={form}
        activeSection={activeSection}
        navItems={navItems}
        onActiveSectionChange={setActiveSection}
        onSubmit={(values) => submitOnce(() => onSubmit(values))}
        readOnly={isReadOnly || isGone}
        hideFooter={isReadOnly}
        banner={banner}
        secondaryLeftAction={
          isDirty && !updateIdentityProvider.isPending && storedValues ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                form.reset(storedValues, { keepDirtyValues: false })
              }
            >
              <span>Discard changes</span>
            </Button>
          ) : null
        }
        primaryAction={
          <PermissionButton
            type="submit"
            size="sm"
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
              activeSection as Exclude<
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
              activeSection as Exclude<
                IdentityProviderDialogSection,
                "service-provider-metadata"
              >
            }
            hidePkce={preset?.disablePkce}
            hideProviderId={preset?.hideProviderId}
          />
        )}
      </IdentityProviderWizardShell>

      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />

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

// === Internal helpers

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
            // The URL the admin copies to the identity provider: never with
            // the token a provider saved before the fix still holds.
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
