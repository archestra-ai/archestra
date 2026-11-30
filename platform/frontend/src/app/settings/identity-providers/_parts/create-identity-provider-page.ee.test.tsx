// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { CreateIdentityProviderPage } from "./create-identity-provider-page.ee";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => vi.fn(),
  useSetSettingsPageHeader: () => vi.fn(),
}));

const origin = "http://localhost:9000";
const server = setupServer();
const push = vi.fn();
const replace = vi.fn();

beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  vi.mocked(usePathname).mockReturnValue("/settings/identity-providers/new");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams("provider=generic-oidc") as unknown as ReturnType<
      typeof useSearchParams
    >,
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
    http.get(`${origin}/api/identity-providers`, () => HttpResponse.json([])),
  );
});

afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

it("sends one registration for a double click, shows discovery errors at the issuer, and redirects to the new provider page on retry", async () => {
  let requests = 0;
  const failure = "Could not load the sign-in settings for this issuer.";
  server.use(
    http.post(`${origin}/api/identity-providers`, () => {
      requests++;
      if (requests === 1)
        return HttpResponse.json(
          {
            error: {
              type: "api_validation_error",
              internal_code: "idp_discovery_unavailable",
              message: failure,
            },
          },
          { status: 400 },
        );
      return HttpResponse.json({ id: "idp-1" });
    }),
  );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <CreateIdentityProviderPage
        defaultValuesOverride={{
          providerId: "example-idp",
          issuer: "https://idp.example.test",
          domain: "",
          providerType: "oidc",
          oidcConfig: {
            issuer: "https://idp.example.test",
            clientId: "client",
            clientSecret: "secret",
            pkce: true,
            discoveryEndpoint: "",
          },
        }}
      />
    </QueryClientProvider>,
  );

  for (const stepLabel of [
    "OIDC settings",
    "Attribute mapping",
    "Role mapping",
    "Team sync",
    "Tool access",
  ]) {
    expect(screen.getByRole("button", { name: stepLabel })).toBeInTheDocument();
  }

  const create = screen.getByRole("button", { name: "Create provider" });
  fireEvent.click(create);
  fireEvent.click(create);
  const issuer = screen.getByRole("textbox", { name: "Issuer" });
  await waitFor(() => expect(issuer).toBeInvalid());
  expect(issuer).toHaveAccessibleDescription(expect.stringContaining(failure));
  expect(requests).toBe(1);
  expect(push).not.toHaveBeenCalled();

  fireEvent.click(create);
  await waitFor(() =>
    expect(push).toHaveBeenCalledWith("/settings/identity-providers/idp-1"),
  );
  expect(requests).toBe(2);
  client.clear();
});
