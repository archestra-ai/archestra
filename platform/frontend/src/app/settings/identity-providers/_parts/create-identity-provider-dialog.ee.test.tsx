// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { CreateIdentityProviderDialog } from "./create-identity-provider-dialog.ee";

vi.mock("@/lib/auth/auth.query");
const origin = "http://localhost:9000";
const server = setupServer();
beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  server.listen();
});
beforeEach(() => {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
it("sends one registration for a double click, shows discovery errors at the issuer, and allows retry", async () => {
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
  const close = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <CreateIdentityProviderDialog
        open
        onOpenChange={close}
        defaultValues={{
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
  const create = screen.getByRole("button", { name: "Create provider" });
  fireEvent.click(create);
  fireEvent.click(create);
  const issuer = screen.getByRole("textbox", { name: "Issuer" });
  await waitFor(() => expect(issuer).toBeInvalid());
  expect(issuer).toHaveAccessibleDescription(expect.stringContaining(failure));
  expect(requests).toBe(1);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(create);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(requests).toBe(2);
  client.clear();
});
