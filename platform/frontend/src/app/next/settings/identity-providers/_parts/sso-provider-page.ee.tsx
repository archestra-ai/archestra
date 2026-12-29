// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import {
  IdentityProviderFormSchema,
  type IdentityProviderFormValues,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { Fingerprint, MoreHorizontal, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { type FieldErrors, FormProvider, useForm } from "react-hook-form";
import { savedIdentityProviderValues } from "@/app/settings/identity-providers/_parts/edit-identity-provider-dialog.ee";
import { getIdentityProviderFormIssue } from "@/app/settings/identity-providers/_parts/identity-provider-form-validation.ee";
import { normalizeIdentityProviderFormValues } from "@/app/settings/identity-providers/_parts/identity-provider-form.utils";
import { IdentityProviderSectionTitleContext } from "@/app/settings/identity-providers/_parts/identity-provider-section-header.ee";
import {
  findConfiguredProvider,
  IDP_CONFIGS,
  type IdpConfig,
  newIdentityProviderValues,
} from "@/app/settings/identity-providers/_parts/identity-providers-page.ee";
import { OidcConfigForm } from "@/app/settings/identity-providers/_parts/oidc-config-form.ee";
import { SamlConfigForm } from "@/app/settings/identity-providers/_parts/saml-config-form.ee";
import { IdentityProviderIcon } from "@/components/identity-provider-icons";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useCreateIdentityProvider,
  useDeleteIdentityProvider,
  useIdentityProvider,
  useIdentityProviders,
  useUpdateIdentityProvider,
} from "@/lib/auth/identity-provider.query.ee";
import { useParams, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { IDENTITY_PROVIDERS_HREF } from "./identity-provider-links";
import { SignInChip } from "./sso-sign-in-chip.ee";

type SectionId =
  | "general"
  | "attribute-mapping"
  | "role-mapping"
  | "team-sync"
  | "enterprise-managed-credentials";

const SECTION_TITLES: Record<SectionId, string> = {
  general: "Provider details",
  "attribute-mapping": "Attribute mapping",
  "role-mapping": "Role mapping",
  "team-sync": "Team sync",
  "enterprise-managed-credentials": "Tool access",
};

/** What a section needs said before its settings make sense. */
const SECTION_DESCRIPTIONS: Partial<Record<SectionId, string>> = {
  "role-mapping": "The first matching rule wins.",
  "team-sync": "Link groups to a team in the team's own Team Sync settings.",
};

const BACK = { label: "Single sign-on", href: IDENTITY_PROVIDERS_HREF };

/**
 * /next: one sign-in provider's page, by its slot in the list ("okta",
 * "generic-saml"): set it up when it isn't yet, or edit it.
 */
export function SsoProviderRoute({ disabled }: { disabled: boolean }) {
  const { provider: slot } = useParams<{ provider: string }>();
  const config = IDP_CONFIGS.find((entry) => entry.id === slot);
  const list = useIdentityProviders();
  const configured = config
    ? findConfiguredProvider(config, list.data ?? [])
    : undefined;
  const detail = useIdentityProvider(configured?.id ?? "", {
    enabled: !!configured,
  });

  if (!config) {
    return (
      <Missing
        title="There is no such identity provider"
        description="The link is wrong."
      />
    );
  }
  if (list.isError) {
    return (
      <Missing
        error={
          <LoadError
            title="Couldn't load identity providers"
            error={list.error}
            onRetry={() => void list.refetch()}
          />
        }
      />
    );
  }
  if (!disabled && list.isPending) return null;
  if (configured) {
    if (detail.isPending && detail.fetchStatus !== "idle") return null;
    if (!detail.data) {
      return (
        <Missing
          error={
            <LoadError
              title="Couldn't load this identity provider"
              error={detail.error}
              onRetry={() => void detail.refetch()}
            />
          }
        />
      );
    }
    return (
      <SsoProviderPage
        key={detail.data.id}
        config={config}
        provider={detail.data}
        disabled={disabled}
      />
    );
  }
  return <SsoProviderPage key="new" config={config} disabled={disabled} />;
}

type SavedProvider = NonNullable<
  ReturnType<typeof useIdentityProvider>["data"]
>;

/**
 * The provider's settings in sections down one page: its details and
 * sign-in endpoints, how sign-in claims fill a profile, which roles and
 * teams people get, and (OIDC) how tools exchange its tokens. The same page
 * sets a provider up and edits it; one bar at the bottom saves.
 */
function SsoProviderPage({
  config,
  provider,
  disabled,
}: {
  config: IdpConfig;
  provider?: SavedProvider;
  disabled: boolean;
}) {
  const isNew = !provider;
  const router = useRouter();
  const providerType: "oidc" | "saml" = provider
    ? provider.samlConfig
      ? "saml"
      : "oidc"
    : config.providerType;
  const { data: canSave } = useHasPermissions({
    identityProvider: [isNew ? "create" : "update"],
  });
  const { data: canDelete } = useHasPermissions({
    identityProvider: ["delete"],
  });
  const editable = !disabled && canSave !== false;
  const create = useCreateIdentityProvider();
  const update = useUpdateIdentityProvider();
  const remove = useDeleteIdentityProvider();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [issue, setIssue] =
    useState<ReturnType<typeof getIdentityProviderFormIssue>>(null);

  const form = useForm<IdentityProviderFormValues>({
    // oxlint-disable-next-line typescript/no-explicit-any -- Version mismatch between @hookform/resolvers and Zod
    resolver: zodResolver(IdentityProviderFormSchema as any),
    defaultValues: provider
      ? savedIdentityProviderValues(provider)
      : {
          roleMapping: { rules: [] },
          ssoLoginEnabled: true,
          ...newIdentityProviderValues(config),
        },
  });
  // A save refetches the provider: start over from what is now saved.
  useEffect(() => {
    if (provider) form.reset(savedIdentityProviderValues(provider));
  }, [provider, form]);

  // A link to a section (`#role-mapping`) opens the page there.
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (hash) document.getElementById(hash)?.scrollIntoView();
  }, []);

  const { dirtyFields } = form.formState;
  const changes = isNew
    ? []
    : SECTION_ORDER.filter((section) =>
        dirtyPaths(dirtyFields).some((path) => sectionOf(path) === section),
      ).map((section) => SECTION_TITLES[section]);
  const saving = create.isPending || update.isPending;
  const issueTitle = issue ? SECTION_TITLES[sectionIdOf(issue.section)] : null;
  const problem = issue ? `${issueTitle}: ${issue.message}` : null;

  const onInvalid = (errors: FieldErrors<IdentityProviderFormValues>) => {
    const next = getIdentityProviderFormIssue(errors);
    setIssue(next);
    if (next) {
      document
        .getElementById(sectionIdOf(next.section))
        ?.scrollIntoView({ block: "start" });
      form.setFocus(next.path, { shouldSelect: true });
    }
  };
  const save = form.handleSubmit(async (values) => {
    setIssue(null);
    if (!editable) return;
    if (isNew) {
      // The list refetches and this page turns into the saved provider's.
      await create.mutateAsync(normalizeIdentityProviderFormValues(values));
      return;
    }
    const result = await update.mutateAsync({
      id: provider.id,
      data: normalizeIdentityProviderFormValues(values, {
        storedSecretPaths: provider.configuredSecretPaths,
      }),
    });
    if (result) form.reset(values);
  }, onInvalid);
  const discard = () => {
    form.reset();
    setIssue(null);
  };

  const sections: SectionId[] =
    providerType === "saml"
      ? ["general", "attribute-mapping", "role-mapping", "team-sync"]
      : [
          "general",
          "attribute-mapping",
          "role-mapping",
          "team-sync",
          "enterprise-managed-credentials",
        ];
  const refusal = disabled
    ? "Single sign-on needs an enterprise license"
    : canSave === false
      ? isNew
        ? "Your role can't add identity providers"
        : "Your role can't change identity providers"
      : null;

  return (
    <>
      <PageBar
        back={BACK}
        actions={
          provider && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label="More actions"
                >
                  <MoreHorizontal aria-hidden />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={
                    disabled
                      ? refusal
                      : canDelete === false
                        ? "Your role can't delete identity providers"
                        : null
                  }
                  onSelect={() => setConfirmDelete(true)}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void save()} />
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden
                className="flex size-10 shrink-0 items-center justify-center rounded-md border bg-card"
              >
                <IdentityProviderIcon
                  providerId={config.providerId || config.id}
                  size={20}
                />
              </span>
              <h1 className="min-w-0 truncate text-2xl leading-8 font-medium text-strong">
                {provider && !config.providerId
                  ? provider.providerId
                  : config.name}
              </h1>
            </div>
          }
          chips={
            <>
              <Chip>
                {providerType === "saml" ? "SAML 2.0" : "OpenID Connect"}
              </Chip>
              {provider && (
                <SignInChip enabled={provider.ssoLoginEnabled !== false} />
              )}
            </>
          }
        />
        {refusal && (
          <div className="pt-8">
            <Notice tone="info" title="You can view this provider">
              {refusal}.
            </Notice>
          </div>
        )}

        <FormProvider {...form}>
          <fieldset
            disabled={!editable}
            className="m-0 min-w-0 border-0 p-0 pt-12 pb-16"
          >
            <SectionStack>
              {sections.map((section) => (
                <div key={section} id={section} className="scroll-mt-8">
                  <Section
                    title={SECTION_TITLES[section]}
                    description={SECTION_DESCRIPTIONS[section]}
                  >
                    <Card>
                      <IdentityProviderSectionTitleContext.Provider
                        value={SECTION_TITLES[section]}
                      >
                        {providerType === "saml" ? (
                          <SamlConfigForm
                            form={form}
                            identityProviderId={provider?.id}
                            activeSection={
                              section as Exclude<
                                SectionId,
                                "enterprise-managed-credentials"
                              >
                            }
                            hideProviderId={isNew && config.hideProviderId}
                          />
                        ) : (
                          <OidcConfigForm
                            form={form}
                            identityProviderId={provider?.id}
                            configuredSecretPaths={
                              provider?.configuredSecretPaths
                            }
                            activeSection={section}
                            hidePkce={isNew && config.disablePkce}
                            hideProviderId={isNew && config.hideProviderId}
                          />
                        )}
                      </IdentityProviderSectionTitleContext.Provider>
                    </Card>
                  </Section>
                </div>
              ))}
            </SectionStack>
          </fieldset>
        </FormProvider>

        {editable &&
          (isNew ? (
            <SaveBar
              create={{
                label: `Add ${config.name}`,
                cancelHref: IDENTITY_PROVIDERS_HREF,
              }}
              problem={problem}
              saving={saving}
              onSave={() => void save()}
            />
          ) : (
            <SaveBar
              changes={changes}
              problem={problem}
              saving={saving}
              onDiscard={discard}
              onSave={() => void save()}
            />
          ))}
      </div>

      {provider && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${provider.providerId}?`}
          description="People can no longer sign in with it."
          isPending={remove.isPending}
          onConfirm={async () => {
            const deleted = await remove.mutateAsync(provider.id);
            if (!deleted) return;
            setConfirmDelete(false);
            router.push(IDENTITY_PROVIDERS_HREF);
          }}
        />
      )}
    </>
  );
}

// === Internal helpers

function Missing({
  title,
  description,
  error,
}: {
  title?: string;
  description?: string;
  error?: ReactNode;
}) {
  return (
    <>
      <PageBar back={BACK} />
      <div className={PAGE_COLUMN_CLASS}>
        {error ?? (
          <EmptyCard
            icon={Fingerprint}
            title={title ?? ""}
            description={description ?? ""}
          />
        )}
      </div>
    </>
  );
}

const SECTION_ORDER: SectionId[] = [
  "general",
  "attribute-mapping",
  "role-mapping",
  "team-sync",
  "enterprise-managed-credentials",
];

/** The form's section names, with SAML's metadata under the details. */
function sectionIdOf(section: string): SectionId {
  return (SECTION_ORDER as string[]).includes(section)
    ? (section as SectionId)
    : "general";
}

/** The section a field sits in, by the same rules as the form's errors. */
function sectionOf(path: string): SectionId {
  if (path.startsWith("roleMapping")) return "role-mapping";
  if (path.startsWith("teamSyncConfig")) return "team-sync";
  if (
    path.startsWith("oidcConfig.mapping") ||
    path === "oidcConfig.overrideUserInfo" ||
    path.startsWith("samlConfig.mapping")
  )
    return "attribute-mapping";
  if (path.startsWith("oidcConfig.enterpriseManagedCredentials"))
    return "enterprise-managed-credentials";
  return "general";
}

/** Every changed field's path, from react-hook-form's nested `dirtyFields`. */
function dirtyPaths(value: unknown, prefix = ""): string[] {
  if (value === true) return [prefix];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    dirtyPaths(child, prefix ? `${prefix}.${key}` : key),
  );
}
