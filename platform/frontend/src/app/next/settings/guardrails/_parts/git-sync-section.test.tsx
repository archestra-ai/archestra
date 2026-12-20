import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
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
  test,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { GitSyncSection } from "./git-sync-section";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name", () => ({ useAppName: () => "Acme AI" }));
vi.mock("sonner");
// The setup flow is the Git sync wizard's own; here only that it opens.
vi.mock("@/app/openappa/_parts/github-sync-setup-dialog", async (original) => ({
  ...(await original()),
  GithubSyncSetupDialog: ({ editing }: { editing?: { repo: string } }) => (
    <div
      role="dialog"
      aria-label={editing ? `Edit ${editing.repo}` : "Setup"}
    />
  ),
}));
const navigation = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: (() => {}) as (href: string, options?: object) => void,
}));
vi.mock("@/lib/navigation", () => {
  const router = {
    replace: (href: string, options?: object) =>
      navigation.replace(href, options),
  };
  return {
    usePathname: () => "/next/settings/guardrails",
    useRouter: () => router,
    useSearchParams: () => navigation.search,
  };
});

const url = "http://localhost:9000/api/openappa/github-sync";
const server = setupServer();
let state: archestraApiTypes.GetAppaGithubSyncResponses["200"];
let actions: unknown[];
const source = {
  organizationId: "org",
  repo: "example/policies",
  ref: "main",
  path: "appa.toml",
  interval: "1h" as const,
  githubPatId: null,
  gitlabTokenId: null,
  githubAppConfigId: null,
  revision: "revision",
  sourceCommit: "a".repeat(40),
  setupPullRequestNumber: null,
  lastSyncedAt: "2026-09-15T12:00:00Z",
  lastSyncError: null,
  selfService: false,
  selfServiceDirectory: "mcp",
  selfServiceAutoMerge: false,
};
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  navigation.search = new URLSearchParams();
  navigation.replace = vi.fn(() => {
    navigation.search = new URLSearchParams();
  });
  actions = [];
  state = {
    validationDirectory: "traces",
    enabled: true,
    hasPolicy: true,
    githubWebUrl: "https://github.com",
    provider: "github",
    source,
    selfService: { enabled: false, setting: false, directory: "mcp" },
    autoMerge: { enabled: false, setting: false },
  };
  server.use(
    http.get(url, () => HttpResponse.json(state)),
    http.patch(url, async ({ request }) => {
      actions.push(await request.json());
      return HttpResponse.json(state);
    }),
  );
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GitSyncSection />
    </QueryClientProvider>,
  );
}

test("a connected source shows its repository, syncs on demand, and asks before it stops", async () => {
  show();
  expect(
    await screen.findByRole("link", { name: /example\/policies/ }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/blob/main/appa.toml",
  );
  expect(screen.getByText("Connected")).toBeVisible();
  expect(screen.getByText("Every hour")).toBeVisible();
  expect(screen.getByText("main")).toBeVisible();
  // The link opens appa.toml at the root: the card does not name it again.
  expect(screen.queryByText("appa.toml")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
  await waitFor(() => expect(actions).toEqual([{ action: "sync" }]));

  fireEvent.click(screen.getByRole("button", { name: "Stop syncing" }));
  const confirm = await screen.findByRole("dialog", {
    name: "Stop policy sync?",
  });
  expect(actions).toHaveLength(1);
  fireEvent.click(
    Array.from(confirm.querySelectorAll("button")).find(
      (button) => button.textContent === "Stop syncing",
    ) as HTMLButtonElement,
  );
  await waitFor(() =>
    expect(actions).toEqual([{ action: "sync" }, { action: "disconnect" }]),
  );
});

test("a failed sync says why", async () => {
  state = {
    ...state,
    source: { ...source, lastSyncError: "appa.toml does not validate" },
  };
  show();
  expect(await screen.findByText("Could not sync policy")).toBeVisible();
  expect(screen.getByText("appa.toml does not validate")).toBeVisible();
  expect(screen.getByText("Sync failed")).toBeVisible();
});

test("a stopped sync offers to reconnect, and keeps the policy", async () => {
  state = { ...state, source: { ...source, interval: null } };
  show();
  expect(
    await screen.findByRole("button", { name: "Reconnect GitHub" }),
  ).toBeVisible();
  expect(screen.getByText("Sync stopped")).toBeVisible();
  expect(
    screen.getByText(
      "Automatic updates are stopped. Your last synced policy stays active.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
});

test("without a source, one row sets it up", async () => {
  state = { ...state, source: null, hasPolicy: false };
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: /Set up Git sync/ }),
  );
  expect(screen.getByRole("dialog", { name: "Setup" })).toBeInTheDocument();
});

test("?setup=github-sync opens setup once and drops the parameter", async () => {
  state = { ...state, source: null, hasPolicy: false };
  navigation.search = new URLSearchParams("setup=github-sync");
  show();
  expect(
    await screen.findByRole("dialog", { name: "Setup" }),
  ).toBeInTheDocument();
  expect(navigation.replace).toHaveBeenCalledWith("/next/settings/guardrails", {
    scroll: false,
  });
});

test("members who cannot manage it see the source without actions", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data: !permissions.organizationSettings?.includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  show();
  expect(
    await screen.findByRole("link", { name: /example\/policies/ }),
  ).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a server without APPA says whom to ask", async () => {
  state = { ...state, enabled: false, source: null };
  show();
  expect(
    await screen.findByText(/Ask your administrator to enable APPA/),
  ).toBeVisible();
  expect(screen.getByText("Disabled")).toBeVisible();
});
