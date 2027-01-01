import type { archestraApiTypes } from "@archestra/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { takePendingProjectChatHandoff } from "@/lib/chat/pending-project-chat-handoff";
import { useFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextAppsPage from "./page";

type AppListItem = archestraApiTypes.GetAppsResponses["200"]["data"][number];

const { access, mocks } = vi.hoisted(() => ({
  access: { canEdit: true, canDeleteApp: true },
  mocks: {
    apps: [] as unknown[],
    pin: vi.fn(),
    openOwned: vi.fn(),
    openExternal: vi.fn(),
    bulkDelete: vi.fn(),
    allAppsParams: vi.fn(),
  },
}));

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/app.query", () => ({
  useAllApps: (params: unknown) => {
    mocks.allAppsParams(params);
    return {
      data: { data: mocks.apps },
      isPending: false,
      isSuccess: true,
      isFetching: false,
      isLoadingError: false,
      refetch: vi.fn(),
    };
  },
  useAppLabelKeys: () => ({ data: [] }),
  useAppLabelValues: () => ({ data: [] }),
  useBulkDeleteApps: () => ({ isPending: false, mutate: mocks.bulkDelete }),
  useDeleteApp: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useOpenAppInChat: () => ({ mutateAsync: mocks.openOwned }),
  useOpenExternalAppInChat: () => ({ mutateAsync: mocks.openExternal }),
  usePinApp: () => ({ mutate: mocks.pin }),
}));
vi.mock("@/lib/apps/use-app-access", () => ({
  useAppAccessContext: () => ({ scopedGrants: [], isPending: false }),
  computeAppAccess: () => ({ isPending: false, ...access }),
  appActionDisabledReason: ({ action }: { action: "update" | "delete" }) =>
    (action === "update" ? access.canEdit : access.canDeleteApp)
      ? undefined
      : "Only an admin can change this org-wide app",
}));
// The shared filter hooks are their own contract; here they add nothing.
vi.mock("@/components/list-filters/access-filter", () => ({
  useAccessFilterCategories: () => [],
}));
vi.mock("@/components/list-filters/labels-filter", () => ({
  useLabelsFilterCategory: () => ({
    id: "labels",
    label: "Labels",
    summary: "Any",
    active: false,
    onClear: () => {},
    panel: null,
  }),
}));
vi.mock("@/components/resource-scope-filter", () => ({
  useScopeFilterParams: () => ({ hasActiveScopeFilters: false }),
}));
vi.mock("@/components/chat/chat-page-bar", () => ({
  ChatPageBar: (props: { actions: ReactNode; primaryAction: ReactNode }) => (
    <div>
      {props.actions}
      {props.primaryAction}
    </div>
  ),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
vi.mock("@/app/apps/_parts/app-create-dialog", () => ({
  AppCreateDialog: ({ open }: { open: boolean }) =>
    open ? <div>New app dialog</div> : null,
}));
vi.mock("@/components/mcp-app/app-settings-dialog", () => ({
  AppSettingsDialog: () => null,
}));
vi.mock("@/components/mcp-app/app-version-history-dialog", () => ({
  AppVersionHistoryDialog: ({ app }: { app: { name: string } }) => (
    <div>History of {app.name}</div>
  ),
}));
vi.mock("@/components/mcp-catalog-icon", () => ({
  McpCatalogIcon: () => <span />,
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const ownedApp: Extract<AppListItem, { source: "owned" }> = {
  source: "owned",
  createdBy: null,
  id: "owned-1",
  slug: null,
  name: "My Owned App",
  description: "An owned app",
  scope: "org",
  authorId: "user-1",
  authorName: "Ada Lovelace",
  viewerRole: "owner",
  icon: null,
  iconUrl: null,
  latestVersion: 1,
  enabled: true,
  locked: false,
  teams: [],
  users: [],
  executionModel: "viewer-scoped",
  cspOrigin: "platform-pinned",
  pinnedAt: null,
  labels: [],
};

const externalApp: Extract<AppListItem, { source: "external" }> = {
  source: "external",
  createdBy: null,
  catalogId: "cat-1",
  mcpServerId: "srv-1",
  scope: "org",
  name: "PM board",
  description: "Shows the project board",
  resourceUri: "ui://pm/board.html",
  toolName: "show_board",
  executionModel: "server-scoped",
  cspOrigin: "author-declared",
  pinnedAt: null,
  labels: [],
  icon: null,
  iconUrl: null,
  requiresInput: false,
};

const PINNED_AT = "2026-01-03T00:00:00.000Z";

let params: URLSearchParams;
const push = vi.fn();
const replace = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  access.canEdit = true;
  access.canDeleteApp = true;
  mocks.apps = [ownedApp, externalApp];
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/registries/apps");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useFeature).mockReturnValue(false);
});

describe("Apps", () => {
  it("shows pinned apps as tiles and the rest in the table", async () => {
    mocks.apps = [ownedApp, { ...externalApp, pinnedAt: PINNED_AT }];
    mocks.openExternal.mockResolvedValue({
      conversationId: "conv-1",
      mode: "render",
    });
    render(<NextAppsPage />);

    const tiles = screen.getByRole("region", { name: "Pinned" });
    // The tile's name leads to the app's standalone page.
    expect(
      within(tiles).getByRole("link", { name: "PM board" }),
    ).toHaveAttribute(
      "href",
      "/a/catalog/cat-1?install=srv-1&resource=ui%3A%2F%2Fpm%2Fboard.html",
    );
    expect(within(tiles).getByText("MCP server app")).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(within(table).getByText("My Owned App")).toBeInTheDocument();
    expect(within(table).queryByText("PM board")).not.toBeInTheDocument();

    await userEvent.click(
      within(tiles).getByRole("button", { name: "Unpin PM board" }),
    );
    expect(mocks.pin).toHaveBeenCalledWith({
      pinned: false,
      target: {
        source: "external",
        mcpServerId: "srv-1",
        resourceUri: "ui://pm/board.html",
        toolName: "show_board",
      },
    });

    await userEvent.click(
      within(tiles).getByRole("button", { name: "Open PM board in new chat" }),
    );
    await waitFor(() => expect(push).toHaveBeenCalledWith("/chat/conv-1"));
  });

  it("leaves a server app everyone has out of chat's list until it is pinned", () => {
    vi.mocked(usePathname).mockReturnValue("/next/apps");
    const view = render(<NextAppsPage />);
    expect(screen.getByText("My Owned App")).toBeInTheDocument();
    expect(screen.queryByText("PM board")).not.toBeInTheDocument();

    mocks.apps = [ownedApp, { ...externalApp, pinnedAt: PINNED_AT }];
    view.rerender(<NextAppsPage />);
    expect(screen.getByRole("link", { name: "PM board" })).toBeInTheDocument();
  });

  it("draws no table once every app is pinned", () => {
    mocks.apps = [{ ...ownedApp, pinnedAt: PINNED_AT }];
    render(<NextAppsPage />);
    expect(screen.getByRole("region", { name: "Pinned" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("No apps match")).not.toBeInTheDocument();
  });

  it("pins an app from its row", async () => {
    render(<NextAppsPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Pin My Owned App" }),
    );
    expect(mocks.pin).toHaveBeenCalledWith({
      pinned: true,
      target: { source: "owned", appId: "owned-1" },
    });
  });

  it("opens an app's row in a new chat", async () => {
    mocks.openExternal.mockResolvedValue({
      conversationId: "conv-1",
      mode: "render",
    });
    render(<NextAppsPage />);

    await userEvent.click(screen.getByText("Shows the project board"));

    expect(mocks.openExternal).toHaveBeenCalledWith({
      mcpServerId: "srv-1",
      resourceUri: "ui://pm/board.html",
      encryptedChat: false,
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/chat/conv-1"));
    expect(takePendingProjectChatHandoff("conv-1")).toBeNull();
  });

  it("hands the opening prompt to the chat when the app's tool needs inputs", async () => {
    mocks.openExternal.mockResolvedValue({
      conversationId: "conv-2",
      mode: "prompt",
      prompt: "Open the PM board app.",
    });
    render(<NextAppsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "Open PM board in new chat" }),
    );

    await waitFor(() => expect(push).toHaveBeenCalledWith("/chat/conv-2"));
    expect(takePendingProjectChatHandoff("conv-2")).toEqual({
      conversationId: "conv-2",
      prompt: "Open the PM board app.",
    });
  });

  it("offers an app built here its page, settings, history and delete", async () => {
    mocks.apps = [{ ...ownedApp, slug: "sales-dashboard" }];
    vi.mocked(useFeature).mockReturnValue(true);
    render(<NextAppsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for My Owned App" }),
    );
    const menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Open in new tab" }),
    ).toHaveAttribute("href", "/a/sales-dashboard");
    expect(
      within(menu).getByRole("menuitem", { name: /Open as encrypted chat/ }),
    ).toBeInTheDocument();
    expect(
      within(menu).getByRole("menuitem", { name: "Delete" }),
    ).toBeInTheDocument();

    await userEvent.click(
      within(menu).getByRole("menuitem", { name: "Settings" }),
    );
    expect(replace).toHaveBeenCalledWith(
      expect.stringContaining("settings=owned-1"),
      expect.anything(),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for My Owned App" }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Version history" }),
    );
    expect(screen.getByText("History of My Owned App")).toBeInTheDocument();
  });

  it("says why an app's settings are refused", async () => {
    access.canEdit = false;
    access.canDeleteApp = false;
    mocks.apps = [ownedApp];
    render(<NextAppsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for My Owned App" }),
    );
    const settings = screen.getByRole("menuitem", { name: /Settings/ });
    expect(settings).toHaveAttribute("aria-disabled", "true");
    expect(settings).toHaveTextContent(
      "Only an admin can change this org-wide app",
    );
  });

  it("sends an MCP server app to its server, and to chat when it needs inputs", async () => {
    mocks.apps = [
      externalApp,
      {
        ...externalApp,
        name: "Ticket form",
        requiresInput: true,
        toolName: "form",
      },
    ];
    render(<NextAppsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for PM board" }),
    );
    let menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Manage MCP server" }),
    ).toHaveAttribute("href", "/mcp/registry/cat-1");
    expect(
      within(menu).getByRole("menuitem", { name: "Open in new tab" }),
    ).toBeInTheDocument();
    expect(
      within(menu).queryByRole("menuitem", { name: "Settings" }),
    ).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Ticket form" }),
    );
    menu = screen.getByRole("menu");
    expect(
      within(menu).queryByRole("menuitem", { name: "Open in new tab" }),
    ).not.toBeInTheDocument();
  });
});

describe("Apps selection", () => {
  it("selects only apps built here that the reader may change", () => {
    access.canEdit = true;
    render(<NextAppsPage />);
    expect(
      screen.getByRole("checkbox", { name: "Select My Owned App" }),
    ).toBeInTheDocument();
    // An MCP server's app has no box; it says why instead.
    expect(
      screen.queryByRole("checkbox", { name: "Select PM board" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTitle("Installed apps are managed through their MCP server"),
    ).toBeInTheDocument();
  });

  it("leaves an app the reader can't change out of the selection", () => {
    access.canEdit = false;
    mocks.apps = [ownedApp];
    render(<NextAppsPage />);
    expect(
      screen.queryByRole("checkbox", { name: "Select My Owned App" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTitle("Only an admin can change this org-wide app"),
    ).toBeInTheDocument();
  });

  it("shift-selects a range, skipping MCP server apps, and deletes it", async () => {
    mocks.apps = [
      ownedApp,
      externalApp,
      { ...ownedApp, id: "owned-2", name: "Second App" },
    ];
    render(<NextAppsPage />);

    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select My Owned App" }),
    );
    const user = userEvent.setup();
    await user.keyboard("{Shift>}");
    await user.click(
      screen.getByRole("checkbox", { name: "Select Second App" }),
    );
    await user.keyboard("{/Shift}");
    expect(screen.getByText("2 selected")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete apps" }));
    expect(mocks.bulkDelete).toHaveBeenCalledWith(
      [
        { id: "owned-1", name: "My Owned App" },
        { id: "owned-2", name: "Second App" },
      ],
      expect.anything(),
    );
  });
});

describe("Apps filters and empty states", () => {
  it("narrows the list to one kind", () => {
    params = new URLSearchParams("kind=external");
    render(<NextAppsPage />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("PM board")).toBeInTheDocument();
    expect(within(table).queryByText("My Owned App")).not.toBeInTheDocument();
  });

  it("offers a way back when the filters match nothing", async () => {
    params = new URLSearchParams("kind=external&search=zzz");
    mocks.apps = [ownedApp];
    render(<NextAppsPage />);
    expect(screen.getByText("No apps match")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "Clear filters" }),
    );
    const target = String(vi.mocked(push).mock.calls.at(-1)?.[0] ?? "");
    expect(target).not.toContain("kind=");
    expect(target).not.toContain("search=");
  });

  it("starts an empty organization at creating its first app", async () => {
    mocks.apps = [];
    render(<NextAppsPage />);
    expect(screen.getByText("Create your first app")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    const [, emptyCreate] = screen.getAllByRole("button", {
      name: "Create app",
    });
    await userEvent.click(emptyCreate);
    expect(screen.getByText("New app dialog")).toBeInTheDocument();
  });

  it("passes the search and labels to the server", () => {
    params = new URLSearchParams("search=board&labels=team%3Aops");
    render(<NextAppsPage />);
    expect(mocks.allAppsParams).toHaveBeenCalledWith(
      expect.objectContaining({ search: "board", labels: "team:ops" }),
    );
  });
});
