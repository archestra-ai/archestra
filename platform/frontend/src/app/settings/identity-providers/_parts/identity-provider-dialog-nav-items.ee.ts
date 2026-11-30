"use client";

import type { IdentityProviderDialogSection } from "./identity-provider-dialog-shell.ee";

export function getIdentityProviderDialogNavItems(
  providerType: "oidc" | "saml",
): Array<{
  id: IdentityProviderDialogSection;
  label: string;
  status?: string;
}> {
  if (providerType === "saml") {
    return [
      { id: "general", label: "SAML settings" },
      { id: "attribute-mapping", label: "Attribute mapping" },
      { id: "role-mapping", label: "Role mapping" },
      { id: "team-sync", label: "Team sync" },
    ];
  }

  return [
    { id: "general", label: "OIDC settings" },
    { id: "attribute-mapping", label: "Attribute mapping" },
    { id: "role-mapping", label: "Role mapping" },
    { id: "team-sync", label: "Team sync" },
    {
      id: "enterprise-managed-credentials",
      label: "Tool access",
      status: "Token exchange, agent identity",
    },
  ];
}
