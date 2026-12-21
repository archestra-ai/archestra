// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { useEffect } from "react";
import {
  findConfiguredProvider,
  IDP_CONFIGS,
} from "@/app/settings/identity-providers/_parts/identity-providers-page.ee";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { IdentityProviderIcon } from "@/components/identity-provider-icons";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useIdentityProviders } from "@/lib/auth/identity-provider.query.ee";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  identityProviderTabs,
  ssoProviderHref,
} from "./identity-provider-links";
import { SignInChip } from "./sso-sign-in-chip.ee";

/**
 * The providers people sign in with, one row each: Okta, Google, GitHub,
 * GitLab, Microsoft Entra ID, and one generic OIDC and one generic SAML
 * provider. A set-up provider says whether sign-in is on; every row opens
 * the provider's page, where it is set up or edited.
 */
export function SsoProviderList({ disabled }: { disabled: boolean }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = useIdentityProviders();
  const providers = query.data ?? [];

  // Old links open a provider with `?edit=<id>` (and `&section=`): send them
  // to its page.
  const editId = searchParams.get("edit");
  const section = searchParams.get("section");
  const linked = editId
    ? IDP_CONFIGS.find(
        (config) => findConfiguredProvider(config, providers)?.id === editId,
      )
    : undefined;
  useEffect(() => {
    if (!linked) return;
    router.replace(
      `${ssoProviderHref(linked.id)}${section ? `#${section}` : ""}`,
    );
  }, [linked, section, router]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar title="Identity providers" tabs={identityProviderTabs("sso")} />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-8")}>
        <SmallTeamTierBanner featureName="SSO" />
        {query.isError ? (
          <LoadError
            title="Couldn't load identity providers"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <DisabledEnterpriseSection disabled={disabled}>
            <RowList aria-label="Identity providers">
              {IDP_CONFIGS.map((config) => {
                const configured = findConfiguredProvider(config, providers);
                return (
                  <RowListItem
                    key={config.id}
                    icon={
                      <IdentityProviderIcon
                        providerId={config.providerId || config.id}
                        size={16}
                      />
                    }
                    title={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{config.name}</span>
                        <span className="text-xs font-normal text-muted-foreground">
                          {config.providerType.toUpperCase()}
                        </span>
                        {query.isPending && !disabled ? (
                          <Skeleton className="h-4 w-16" />
                        ) : (
                          configured && (
                            <SignInChip
                              enabled={!!configured.ssoLoginEnabled}
                            />
                          )
                        )}
                      </span>
                    }
                    description={
                      <span className="truncate">{config.description}</span>
                    }
                    href={ssoProviderHref(config.id)}
                  />
                );
              })}
            </RowList>
          </DisabledEnterpriseSection>
        )}
      </div>
    </div>
  );
}
