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
  describe,
  expect,
  it,
  vi,
} from "vitest";

const API_ORIGIN = "http://localhost:9000";
const PROVIDER_KEY_ID = "11111111-2222-4333-8444-555555555555";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");
vi.mock("@/lib/hooks/use-app-name");

vi.mock("@/components/image", () => ({
  default: ({
    alt,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { alt: string }) => (
    <img alt={alt} {...props} />
  ),
}));

import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import VirtualKeysPage from "./page";

/** Query params the page actually asked the list endpoint for. */
let listRequests: URLSearchParams[] = [];
let virtualKeys: Record<string, unknown>[] = [];

const server = setupServer(
  http.get(`${API_ORIGIN}/api/llm-virtual-keys`, ({ request }) => {
    listRequests.push(new URL(request.url).searchParams);
    return HttpResponse.json({
      data: virtualKeys,
      pagination: {
        currentPage: 1,
        limit: 10,
        total: virtualKeys.length,
        totalPages: virtualKeys.length > 0 ? 1 : 0,
        hasNext: false,
        hasPrev: false,
      },
    });
  }),
  http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
    HttpResponse.json([
      {
        id: PROVIDER_KEY_ID,
        name: "Shared Anthropic credential",
        provider: "anthropic",
        scope: "org",
      },
    ]),
  ),
);

beforeAll(() => {
  server.listen({ onUnhandledRequest: "bypass" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function renderPage(query: string) {
  listRequests = [];
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>,
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <VirtualKeysPage />
    </QueryClientProvider>,
  );
}

describe("VirtualKeysPage provider-key filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAppName).mockReturnValue("Test platform");
    virtualKeys = [];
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
    vi.mocked(useOrganization).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useOrganization>);
  });

  it("opens provider creation directly from the first-provider guidance", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([]),
      ),
    );
    const user = userEvent.setup();
    renderPage("");
    await user.click(
      await screen.findByRole("button", { name: "Add model provider" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Add model provider" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent("Provider");
  });

  it("does not show first-provider guidance when provider loading fails", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json(
          { error: { message: "Unavailable" } },
          { status: 500 },
        ),
      ),
    );
    renderPage("");
    await waitFor(() => expect(listRequests.length).toBeGreaterThan(0));
    expect(
      screen.queryByText("Connect your first model provider"),
    ).not.toBeInTheDocument();
  });

  it("narrows the list to the provider key named in the URL", async () => {
    // The deep link the blocked-delete dialog builds: landing here unfiltered
    // is the bug this filter exists to fix.
    renderPage(`providerApiKeyId=${PROVIDER_KEY_ID}`);

    await waitFor(() => expect(listRequests.length).toBeGreaterThan(0));
    expect(listRequests.at(-1)?.get("providerApiKeyId")).toBe(PROVIDER_KEY_ID);
  });

  it("names the deep-linked provider key in the filter bar", async () => {
    renderPage(`providerApiKeyId=${PROVIDER_KEY_ID}`);

    // A filter that narrows the table without saying so reads as an
    // inexplicably empty page.
    const trigger = await screen.findByRole("button", {
      name: "Filter by provider key",
    });
    await waitFor(() =>
      expect(trigger).toHaveTextContent("Shared Anthropic credential"),
    );
  });

  it("ignores a malformed provider key id rather than asking the API for it", async () => {
    // The endpoint 400s on a non-UUID, and the error panel it would render
    // replaces the filter bar — leaving no way to clear the bad param.
    renderPage("providerApiKeyId=not-a-uuid");

    await waitFor(() => expect(listRequests.length).toBeGreaterThan(0));
    expect(listRequests.at(-1)?.has("providerApiKeyId")).toBe(false);
    expect(
      await screen.findByRole("button", { name: "Filter by provider key" }),
    ).toHaveTextContent("All provider keys");
  });

  it("opens the key a link names with ?edit=", async () => {
    virtualKeys = [
      {
        id: "22222222-3333-4444-8555-666666666666",
        name: "Regional key",
        keyType: "standard",
        tokenStart: "arch_abc",
        authorId: "user-1",
        authorName: "Current User",
        scope: "personal",
        teams: [],
        providerApiKeys: [],
        expiresAt: null,
        lastUsedAt: null,
        labels: [],
      },
    ];

    // Editing a key is granted per key, not organization-wide.
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions, scope) =>
        ({
          data:
            !(
              "llmVirtualKey" in permissions &&
              permissions.llmVirtualKey?.includes("update")
            ) || scope === "22222222-3333-4444-8555-666666666666",
          isPending: false,
        }) as unknown as ReturnType<typeof useHasPermissions>,
    );

    renderPage(
      "keyType=standard&search=Regional%20key&edit=22222222-3333-4444-8555-666666666666",
    );

    expect(
      await screen.findByRole("dialog", { name: "Regional key" }),
    ).toBeInTheDocument();
  });

  it("only filters to the key a link names without the right to edit it", async () => {
    virtualKeys = [
      {
        id: "22222222-3333-4444-8555-666666666666",
        name: "Regional key",
        keyType: "standard",
        tokenStart: "arch_abc",
        authorId: "user-1",
        authorName: "Current User",
        scope: "personal",
        teams: [],
        providerApiKeys: [],
        expiresAt: null,
        lastUsedAt: null,
        labels: [],
      },
    ];

    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !(
            "llmVirtualKey" in permissions &&
            permissions.llmVirtualKey?.includes("update")
          ),
          isPending: false,
        }) as unknown as ReturnType<typeof useHasPermissions>,
    );

    renderPage(
      "keyType=standard&search=Regional%20key&edit=22222222-3333-4444-8555-666666666666",
    );

    expect(await screen.findByText("Regional key")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("names the model pools and auto routers a key without provider keys runs on", async () => {
    window.localStorage.setItem("archestra-llm-virtual-keys-view", "table");
    const id = "33333333-3333-4444-8555-666666666666";
    virtualKeys = [
      {
        id,
        name: "Pool key",
        keyType: "standard",
        tokenStart: "arch_abc",
        authorId: "user-1",
        authorName: "Current User",
        scope: "personal",
        teams: [],
        providerApiKeys: [],
        expiresAt: null,
        lastUsedAt: null,
        labels: [],
      },
    ];
    server.use(
      http.get(`${API_ORIGIN}/api/model-pools`, () =>
        HttpResponse.json([
          { id: "pool-1", name: "fast-pool", virtualApiKeyIds: [id] },
          { id: "pool-2", name: "other-pool", virtualApiKeyIds: [] },
        ]),
      ),
      http.get(`${API_ORIGIN}/api/auto-routing/routers/available`, () =>
        HttpResponse.json([
          { id: "router-1", name: "auto:support", virtualApiKeyIds: [id] },
        ]),
      ),
    );

    renderPage("");

    const table = await screen.findByRole("table");
    expect(
      await within(table).findByText("fast-pool, auto:support"),
    ).toBeInTheDocument();
    expect(within(table).queryByText("None")).not.toBeInTheDocument();
  });

  it("does not say None for a key whose pools the viewer cannot read", async () => {
    window.localStorage.setItem("archestra-llm-virtual-keys-view", "table");
    virtualKeys = [
      {
        id: "44444444-3333-4444-8555-666666666666",
        name: "Pool key",
        keyType: "standard",
        tokenStart: "arch_abc",
        authorId: "user-1",
        authorName: "Current User",
        scope: "personal",
        teams: [],
        providerApiKeys: [],
        expiresAt: null,
        lastUsedAt: null,
        labels: [],
      },
    ];
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !("llmModel" in permissions),
          isPending: false,
        }) as unknown as ReturnType<typeof useHasPermissions>,
    );
    server.use(
      http.get(`${API_ORIGIN}/api/auto-routing/routers/available`, () =>
        HttpResponse.json([]),
      ),
    );

    renderPage("");

    const table = await screen.findByRole("table");
    const row = (await within(table).findByText("Pool key")).closest("tr");
    if (!row) throw new Error("Missing row");
    expect(within(row).getByText("—")).toBeInTheDocument();
    expect(within(row).queryByText("None")).not.toBeInTheDocument();
  });

  it("keeps identity, access, and activity scannable without separate metadata columns", async () => {
    window.localStorage.setItem("archestra-llm-virtual-keys-view", "table");
    virtualKeys = [
      {
        id: "22222222-3333-4444-8555-666666666666",
        name: "Regional key",
        keyType: "standard",
        tokenStart: "arch_abc",
        authorId: "user-1",
        authorName: "Current User",
        scope: "personal",
        teams: [],
        providerApiKeys: [],
        expiresAt: null,
        lastUsedAt: null,
        labels: [{ key: "region", value: "eu" }],
      },
    ];

    renderPage("");

    await waitFor(() =>
      expect(
        within(screen.getByRole("table")).getByText("Regional key"),
      ).toBeInTheDocument(),
    );
    const table = screen.getByRole("table");
    expect(
      within(table).getByRole("button", { name: "View 1 label" }),
    ).toBeInTheDocument();
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent),
    ).toEqual(["", "Name", "Providers", "Budget", "Activity", "Actions"]);
    const nameCell = within(table).getByText("Regional key").closest("td");
    if (!nameCell) throw new Error("Missing name cell");
    expect(within(nameCell).getByText("arch_abc…")).toBeVisible();
    expect(
      within(nameCell).getByRole("img", { name: "Standard key" }),
    ).toBeInTheDocument();
    expect(within(table).getByText("No team")).toBeVisible();
    expect(within(table).getByText("No cap")).toBeVisible();
    expect(
      within(table).queryByRole("columnheader", { name: "Type" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: "Expires" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: "Last used" }),
    ).toBeNull();
  });
});
