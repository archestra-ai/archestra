// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { Toaster } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import {
  useDeleteIdentityProvider,
  useIdentityProvider,
  useIdentityProviderLatestIdTokenClaims,
  useIdentityProviders,
} from "./identity-provider.query.ee";

vi.mock("@/lib/config/config.query");

const origin = "http://localhost:9000";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

/** The list and one provider's open edit dialog, as the settings page has them. */
function ProviderPage({ id }: { id: string }) {
  const providers = useIdentityProviders();
  const provider = useIdentityProvider(id);
  const claims = useIdentityProviderLatestIdTokenClaims(id);
  const deleteProvider = useDeleteIdentityProvider();
  return (
    <>
      <p>{`${providers.data?.length ?? "?"} providers`}</p>
      <p>{provider.data ? "provider loaded" : "provider loading"}</p>
      <p>{claims.isSuccess ? "claims loaded" : "claims loading"}</p>
      <button type="button" onClick={() => deleteProvider.mutate(id)}>
        Delete
      </button>
    </>
  );
}

it("a delete refreshes the list without asking again for the provider that is gone", async () => {
  let deleted = false;
  const requests: string[] = [];
  const notFound = () =>
    HttpResponse.json(
      {
        error: {
          message: "Identity provider not found",
          type: "api_not_found_error",
        },
      },
      { status: 404 },
    );
  server.use(
    http.get(`${origin}/api/identity-providers`, () => {
      requests.push("list");
      return HttpResponse.json(deleted ? [] : [{ id: "idp-1" }]);
    }),
    http.get(`${origin}/api/identity-providers/idp-1`, () => {
      requests.push("detail");
      return deleted ? notFound() : HttpResponse.json({ id: "idp-1" });
    }),
    http.get(
      `${origin}/api/identity-providers/idp-1/latest-id-token-claims`,
      () => {
        requests.push("claims");
        return deleted
          ? notFound()
          : HttpResponse.json({ providerId: "Google", claims: null });
      },
    ),
    http.delete(`${origin}/api/identity-providers/idp-1`, () => {
      deleted = true;
      return HttpResponse.json({ success: true });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { rerender } = render(
    <QueryClientProvider client={client}>
      <ProviderPage id="idp-1" />
      <Toaster />
    </QueryClientProvider>,
  );
  await screen.findByText("1 providers");
  await screen.findByText("provider loaded");
  await screen.findByText("claims loaded");
  requests.length = 0;

  await userEvent.click(screen.getByRole("button", { name: "Delete" }));

  expect(await screen.findByText("Identity provider deleted")).toBeVisible();
  await screen.findByText("0 providers");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(requests).toEqual(["list"]);
  expect(
    screen.queryByText("Identity provider not found"),
  ).not.toBeInTheDocument();

  // Once the dialog that read the deleted provider has closed, nothing of it
  // is left in the cache, and closing asked for nothing.
  const cachedForProvider = () =>
    client
      .getQueryCache()
      .findAll({ predicate: (query) => query.queryKey.includes("idp-1") });
  expect(cachedForProvider()).not.toHaveLength(0);
  rerender(
    <QueryClientProvider client={client}>
      <Toaster />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(cachedForProvider()).toHaveLength(0));
  expect(requests).toEqual(["list"]);
  client.clear();
});
