"use client";

import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const SsoProviderList = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("./_parts/sso-provider-list.ee").then((m) => ({
    default: m.SsoProviderList,
  })),
);

/** /next: the providers people sign in with. */
export default function NextIdentityProvidersPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return <SsoProviderList disabled={!enterpriseCoreActive} />;
}
