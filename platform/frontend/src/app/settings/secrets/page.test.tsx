import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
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

const setAction = vi.fn();
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => setAction,
}));
vi.mock("@/lib/auth/auth.query");
// The Vault view's section stack carries the shared save bar, which reads the
// router.
vi.mock("@/lib/navigation");

import SecretsSettingsPage from "./page";

const origin = "http://localhost:9000";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderPage(secretsType: {
  type: string;
  meta: Record<string, string>;
}) {
  server.use(
    http.get(`${origin}/api/secrets/type`, () =>
      HttpResponse.json(secretsType),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SecretsSettingsPage />
    </QueryClientProvider>,
  );
}

it("says why there is nothing to manage when secrets are not in Vault", async () => {
  renderPage({ type: "DB", meta: {} });

  expect(await screen.findByText("Nothing to manage here")).toBeVisible();
  expect(
    screen.getByText(/keeps secrets encrypted in its database/),
  ).toBeVisible();
  expect(screen.queryByText("Secrets Storage")).not.toBeInTheDocument();
});

it("shows the Vault connection when Vault is the secrets manager", async () => {
  renderPage({ type: "Vault", meta: { address: "https://vault.test" } });

  expect(await screen.findByText("Secrets Storage")).toBeVisible();
  expect(screen.getByText("https://vault.test")).toBeVisible();
  expect(screen.queryByText("Nothing to manage here")).not.toBeInTheDocument();
  await waitFor(() => expect(setAction).toHaveBeenCalled());
});
