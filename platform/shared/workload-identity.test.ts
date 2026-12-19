// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { describe, expect, it } from "vitest";
import { workloadIdentityProviderNameForIssuer } from "./workload-identity";

describe("workloadIdentityProviderNameForIssuer", () => {
  it.each([
    ["https://token.actions.githubusercontent.com", "GitHub Actions"],
    ["https://gitlab.com", "GitLab.com"],
    ["https://accounts.google.com", "Google Cloud"],
    [
      "https://oidc.eks.us-east-1.amazonaws.com/id/ABC",
      "oidc.eks.us-east-1.amazonaws.com/id/ABC",
    ],
    ["https://gitlab.com/", "gitlab.com/"],
  ])("names %s as %s", (issuer, name) => {
    expect(workloadIdentityProviderNameForIssuer(issuer)).toBe(name);
  });
});
