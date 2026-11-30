"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const CreateIdentityProviderPage = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../_parts/create-identity-provider-page.ee").then((m) => ({
    default: m.CreateIdentityProviderPage,
  })),
);
void CreateIdentityProviderPage.preload?.().catch(() => {});

export default function NewIdentityProviderRoutePage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <ErrorBoundary>
      <SmallTeamTierBanner featureName="SSO" />
      <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
        <CreateIdentityProviderPage />
      </DisabledEnterpriseSection>
    </ErrorBoundary>
  );
}
