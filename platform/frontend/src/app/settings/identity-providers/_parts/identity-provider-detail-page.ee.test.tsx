// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { IdentityProviderDetailPage } from "./identity-provider-detail-page.ee";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/navigation");
vi.mock("sonner");

let headerActionNode: ReactNode = null;
let headerConfig: { backLink?: ReactNode; title?: ReactNode } | null = null;
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => (node: ReactNode) => {
    headerActionNode = node;
  },
  useSetSettingsPageHeader: () => (config: typeof headerConfig) => {
    headerConfig = config;
  },
}));

const origin = "http://localhost:9000";
const server = setupServer();
const push = vi.fn();
const replace = vi.fn();

const storedOkta = {
  id: "idp-okta",
  providerId: "okta",
  issuer: "https://acme.okta.com",
  domain: "acme.com",
  ssoLoginEnabled: true,
  configuredSecretPaths: ["oidcConfig.clientSecret"],
  oidcConfig: {
    issuer: "https://acme.okta.com",
    pkce: true,
    enableRpInitiatedLogout: true,
    clientId: "okta-client-id",
    clientSecret: "",
    discoveryEndpoint: "https://acme.okta.com/.well-known/openid-configuration",
    scopes: ["openid", "email", "profile"],
    mapping: { id: "sub", email: "email", name: "name" },
    overrideUserInfo: true,
  },
  roleMapping: { rules: [] },
};

beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  headerActionNode = null;
  headerConfig = null;
  vi.mocked(usePathname).mockReturnValue(
    "/settings/identity-providers/idp-okta",
  );
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  server.use(
    http.get(`${origin}/api/identity-providers/idp-okta`, () =>
      HttpResponse.json(storedOkta),
    ),
  );
});

afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderDetailPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <IdentityProviderDetailPage identityProviderId="idp-okta" />
      </QueryClientProvider>,
    ),
  };
}

describe("IdentityProviderDetailPage", () => {
  it("loads the provider onto its 5-step page, discards or guards unsaved edits, updates in place, and deletes back to the list", async () => {
    let updatedPayload: Record<string, unknown> | null = null;
    let deleted = false;
    server.use(
      http.put(
        `${origin}/api/identity-providers/idp-okta`,
        async ({ request }) => {
          updatedPayload = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({
            ...storedOkta,
            domain: String(updatedPayload.domain ?? storedOkta.domain),
          });
        },
      ),
      http.delete(`${origin}/api/identity-providers/idp-okta`, () => {
        deleted = true;
        return HttpResponse.json({ success: true });
      }),
    );

    const user = userEvent.setup();
    const { client } = renderDetailPage();

    const issuer = await screen.findByRole("textbox", { name: "Issuer" });
    expect(issuer).toHaveValue("https://acme.okta.com");
    for (const label of [
      "OIDC settings",
      "Attribute mapping",
      "Role mapping",
      "Team sync",
      "Tool access",
    ]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }

    // Typing reveals "Discard changes" and guards leaving the page.
    await user.clear(issuer);
    await user.type(issuer, "https://login.acme.com");
    expect(
      screen.getByRole("button", { name: "Discard changes" }),
    ).toBeVisible();

    render(
      <QueryClientProvider client={client}>
        {headerConfig?.backLink}
        {headerActionNode}
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("link", { name: /Back to identity providers/ }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    await user.click(
      within(confirm).getByRole("button", { name: "Keep editing" }),
    );
    expect(push).not.toHaveBeenCalled();

    // Discard changes restores the stored issuer without leaving the page.
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(issuer).toHaveValue("https://acme.okta.com");

    // Updating saves in place on the details/edit page.
    const domains = screen.getByLabelText(/Allowed email domains/i);
    await user.clear(domains);
    await user.type(domains, "acme.com, sub.acme.com");
    await user.click(screen.getByRole("button", { name: "Update provider" }));
    await waitFor(() =>
      expect(updatedPayload).toMatchObject({
        domain: "acme.com, sub.acme.com",
      }),
    );

    // Deleting via the header Delete button confirms and returns to the list.
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete identity provider",
    });
    await user.click(
      within(deleteDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(deleted).toBe(true));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/settings/identity-providers"),
    );
    client.clear();
  });
});
