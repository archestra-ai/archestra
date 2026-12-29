"use client";

import { useEnterpriseFeature } from "@/lib/config/config.query";
import dynamic from "@/lib/dynamic";

const SsoProviderRoute = dynamic(() =>
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
  import("../_parts/sso-provider-page.ee").then((m) => ({
    default: m.SsoProviderRoute,
  })),
);

/** /next: one sign-in provider, set up or edited on its own page. */
export default function NextSsoProviderPage() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  return <SsoProviderRoute disabled={!enterpriseCoreActive} />;
}
