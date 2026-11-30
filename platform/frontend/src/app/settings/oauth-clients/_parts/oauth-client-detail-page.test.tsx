import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");
// The last header the page asked the settings layout to draw.
const pageHeader = vi.hoisted(() => ({
  current: null as { tabs?: { label: string }[] } | null,
  set(next: { tabs?: { label: string }[] } | null) {
    pageHeader.current = next;
  },
}));
vi.mock("@/app/settings/layout", () => ({
  useSetSettingsAction: () => () => undefined,
  useSetSettingsPageHeader: () => pageHeader.set,
}));

import {
  useAllPermissions,
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { OAuthClientDetailPage } from "./oauth-client-detail-page";

const origin = "http://localhost:9000";
const client = {
  id: "client-1",
  clientId: "oauth_example",
  serviceAccountId: null,
  name: "Support assistant",
  icon: null,
  grantType: "client_credentials",
  scopes: ["mcp"],
  allowedGatewayIds: [],
  providerApiKeys: [],
  includeFutureProviders: false,
  redirectUris: [],
  disabled: false,
  labels: [],
  modelPoolIds: [],
  autoRouterIds: [],
  billingTeam: null,
  spendCap: null,
  createdBy: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};
const server = setupServer(
  http.get(`${origin}/api/oauth-clients/:id`, ({ params }) =>
    params.id === client.id
      ? HttpResponse.json(client)
      : HttpResponse.json(
          {
            error: {
              message: "OAuth client not found",
              type: "api_not_found_error",
            },
          },
          { status: 404 },
        ),
  ),
  http.get(`${origin}/api/resource-permissions/oauthClient/:scope`, () =>
    HttpResponse.json({
      resource: "oauthClient",
      scope: client.id,
      name: client.name,
      ownerId: null,
      revision: 1,
      grants: [],
      inheritedGrants: [],
      effectiveActions: ["read", "update", "manage-permissions"],
      canShareOrganizationWide: true,
      actorSubjects: [],
    }),
  ),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "bypass" });
  archestraApiClient.setConfig({ baseUrl: origin });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
beforeEach(() => {
  vi.clearAllMocks();
  pageHeader.current = null;
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(usePathname).mockReturnValue(
    `/settings/oauth-clients/${client.id}`,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
  vi.mocked(useAllPermissions).mockReturnValue({
    data: {},
  } as unknown as ReturnType<typeof useAllPermissions>);
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
});

function renderPage(id: string) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OAuthClientDetailPage oauthClientId={id} />
    </QueryClientProvider>,
  );
}

test("shows no tabs for an OAuth client that does not exist", async () => {
  renderPage("gone");

  expect(
    await screen.findByText("This OAuth client doesn't exist, or was deleted."),
  ).toBeVisible();
  await waitFor(() => expect(pageHeader.current?.tabs).toBeUndefined());
});

test("keeps its tabs for a client that signs in as itself, and does not call it Personal", async () => {
  renderPage(client.id);

  expect(await screen.findByText("Add access")).toBeVisible();
  expect(pageHeader.current?.tabs?.map((tab) => tab.label)).toEqual([
    "Overview",
    "Federated credentials",
  ]);
  expect(screen.queryByText("Who can use it")).not.toBeInTheDocument();
  expect(screen.queryByText("Personal")).not.toBeInTheDocument();
});

test("asks before rotating the secret, in the list's own words", async () => {
  const user = userEvent.setup();
  renderPage(client.id);

  await user.click(await screen.findByRole("button", { name: "Rotate" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Rotate client secret",
  });
  expect(dialog).toHaveTextContent(
    'Rotate the secret for "Support assistant"?',
  );
  expect(within(dialog).getByRole("button", { name: "Rotate" })).toBeEnabled();
});
