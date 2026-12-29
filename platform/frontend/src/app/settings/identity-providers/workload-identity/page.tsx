"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { DisabledEnterpriseSection } from "@/components/disabled-enterprise-section";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const WorkloadIdentityProvidersContent = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../_parts/workload-identity-providers-page.ee").then((m) => ({
    default: m.WorkloadIdentityProvidersContent,
  })),
);

export default function WorkloadIdentitySettingsPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <ErrorBoundary>
      <DisabledEnterpriseSection disabled={!enterpriseCoreActive}>
        <WorkloadIdentityProvidersContent />
      </DisabledEnterpriseSection>
    </ErrorBoundary>
  );
}
