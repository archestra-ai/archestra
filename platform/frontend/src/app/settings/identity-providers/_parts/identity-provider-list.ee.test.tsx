// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { IdentityProviderList } from "./identity-provider-list.ee";

const base = {
  providerId: "",
  description: "",
  configured: false,
  signInEnabled: false,
};

function renderList() {
  render(
    <IdentityProviderList
      onSelect={vi.fn()}
      providers={[
        { ...base, id: "okta", name: "Okta", protocolLabel: "OIDC" },
        { ...base, id: "github", name: "GitHub", protocolLabel: "OAuth 2.0" },
        {
          ...base,
          id: "generic-oidc",
          name: "Generic OIDC",
          protocolLabel: "OIDC",
          configured: true,
        },
        {
          ...base,
          id: "generic-saml",
          name: "Generic SAML",
          protocolLabel: "SAML",
          configured: true,
          signInEnabled: true,
        },
      ]}
    />,
  );
  const rows = screen.getAllByRole("listitem");
  return Object.fromEntries(
    ["okta", "github", "genericOidc", "genericSaml"].map((key, index) => [
      key,
      rows[index],
    ]),
  );
}

it("tags a provider with its protocol once, and not at all when the name already says it", () => {
  const rows = renderList();

  expect(rows.okta).toHaveTextContent(/^OktaOIDC/);
  expect(rows.github).toHaveTextContent(/^GitHubOAuth 2\.0/);
  expect(rows.genericOidc).toHaveTextContent(/^Generic OIDCConfigured/);
  expect(rows.genericSaml).toHaveTextContent(/^Generic SAMLConfigured/);
});

it("says in the row, not in a tooltip, that a configured provider is kept for tools only", () => {
  const rows = renderList();

  expect(
    within(rows.genericOidc).getByText("Tools only, sign-in off"),
  ).toBeVisible();
  expect(rows.genericSaml).not.toHaveTextContent("Tools only");
  expect(rows.okta).toHaveTextContent("Not configured");
  expect(rows.okta).not.toHaveTextContent("Tools only");
});
