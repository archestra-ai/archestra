// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useIdentityProviders } from "@/lib/auth/identity-provider.query.ee";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { SsoProviderList } from "./sso-provider-list.ee";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/identity-provider.query.ee", () => ({
  useIdentityProviders: vi.fn(),
}));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));

const replace = vi.fn();

function setUp(providers: Record<string, unknown>[], search = "") {
  vi.mocked(useIdentityProviders).mockReturnValue({
    data: providers,
    isPending: false,
    isError: false,
  } as unknown as ReturnType<typeof useIdentityProviders>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(search) as unknown as ReturnType<
      typeof useSearchParams
    >,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({ replace } as unknown as ReturnType<
    typeof useRouter
  >);
});

describe("Identity providers → Single sign-on", () => {
  it("lists every provider, saying which are set up and whether sign-in is on", () => {
    setUp([
      { id: "p1", providerId: "Okta", ssoLoginEnabled: true },
      {
        id: "p2",
        providerId: "corp-saml",
        ssoLoginEnabled: false,
        samlConfig: {},
      },
    ]);
    render(<SsoProviderList disabled={false} />);

    for (const name of [
      "Okta",
      "Google",
      "GitHub",
      "GitLab",
      "Microsoft Entra ID",
      "Generic OIDC",
      "Generic SAML",
    ]) {
      expect(
        screen.getByRole("link", { name: new RegExp(name) }),
      ).toBeVisible();
    }
    expect(screen.getByRole("link", { name: /Okta/ })).toHaveAttribute(
      "href",
      "/next/settings/identity-providers/okta",
    );
    expect(screen.getByText("Sign-in on")).toBeVisible();
    expect(screen.getByText("Tools only, sign-in off")).toBeVisible();
  });

  it("sends an old edit link to the provider's page, at its section", () => {
    setUp(
      [{ id: "p1", providerId: "Okta", ssoLoginEnabled: true }],
      "edit=p1&section=team-sync",
    );
    render(<SsoProviderList disabled={false} />);

    expect(replace).toHaveBeenCalledWith(
      "/next/settings/identity-providers/okta#team-sync",
    );
  });
});
