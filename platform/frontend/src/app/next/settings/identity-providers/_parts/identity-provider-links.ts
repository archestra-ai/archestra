import type { PageTabsProps } from "@/components/kit/tabs";

export const IDENTITY_PROVIDERS_HREF = "/next/settings/identity-providers";
export const WORKLOAD_IDENTITY_HREF = `${IDENTITY_PROVIDERS_HREF}/workload-identity`;

export function workloadIdentityProviderHref(id: string) {
  return `${WORKLOAD_IDENTITY_HREF}/${id}`;
}

/** A sign-in provider's page, by its slot ("okta", "generic-saml"). */
export function ssoProviderHref(slot: string) {
  return `${IDENTITY_PROVIDERS_HREF}/${slot}`;
}

/**
 * The two kinds of identity provider, as the page bar's tabs: the ones
 * people sign in with, and the token issuers workloads and agents sign in
 * with.
 */
export function identityProviderTabs(
  value: "sso" | "workload-identity",
): PageTabsProps {
  return {
    "aria-label": "Identity providers",
    value,
    items: [
      { value: "sso", label: "Single sign-on", href: IDENTITY_PROVIDERS_HREF },
      {
        value: "workload-identity",
        label: "Workload identity",
        href: WORKLOAD_IDENTITY_HREF,
      },
    ],
  };
}
