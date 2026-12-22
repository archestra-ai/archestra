"use client";

import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const WorkloadIdentityList = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../_parts/workload-identity-list.ee").then((m) => ({
    default: m.WorkloadIdentityList,
  })),
);

/** /next: the token issuers workloads and agents sign in with. */
export default function NextWorkloadIdentityPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return <WorkloadIdentityList disabled={!enterpriseCoreActive} />;
}
