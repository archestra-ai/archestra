"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";
import { useParams } from "@/lib/navigation";

const IdentityProviderDetailPage = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../_parts/identity-provider-detail-page.ee").then((m) => ({
    default: m.IdentityProviderDetailPage,
  })),
);
void IdentityProviderDetailPage.preload?.().catch(() => {});

export default function IdentityProviderRoutePage() {
  const { id } = useParams<{ id: string }>();
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <ErrorBoundary>
      <SmallTeamTierBanner featureName="SSO" />
      <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
        <IdentityProviderDetailPage identityProviderId={id} />
      </DisabledEnterpriseSection>
    </ErrorBoundary>
  );
}
