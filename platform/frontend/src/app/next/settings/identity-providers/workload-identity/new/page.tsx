"use client";

import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const WorkloadIdentityProviderRoute = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../../_parts/workload-identity-provider-page.ee").then((m) => ({
    default: m.WorkloadIdentityProviderRoute,
  })),
);

/** /next: a new workload identity provider, on its own page. */
export default function NewWorkloadIdentityProviderPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return (
    <WorkloadIdentityProviderRoute isNew disabled={!enterpriseCoreActive} />
  );
}
