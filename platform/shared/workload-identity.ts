// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

/**
 * Token issuers whose identity is fixed, with the name a workload identity
 * provider for them gets. Used to name a provider added for its issuer alone,
 * and by the credential dialog's presets.
 */
export const WELL_KNOWN_WORKLOAD_ISSUERS = {
  github: {
    name: "GitHub Actions",
    issuer: "https://token.actions.githubusercontent.com",
  },
  gitlab: { name: "GitLab.com", issuer: "https://gitlab.com" },
  google: { name: "Google Cloud", issuer: "https://accounts.google.com" },
} as const;

/**
 * The name of a workload identity provider added for an issuer: the issuer's
 * well-known name, or the issuer without its scheme.
 */
export function workloadIdentityProviderNameForIssuer(issuer: string): string {
  const known = Object.values(WELL_KNOWN_WORKLOAD_ISSUERS).find(
    (entry) => entry.issuer === issuer,
  );
  return known?.name ?? issuer.replace(/^https:\/\//, "");
}
