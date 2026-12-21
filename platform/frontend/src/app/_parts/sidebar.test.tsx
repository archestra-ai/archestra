import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { AppSidebar } from "./sidebar";

const state: { permissionMap: Record<string, boolean> | null } = {
  permissionMap: null,
};

vi.mock("@/lib/navigation");
vi.mock("./use-settings-area-access", () => ({
  useNavPermissionMap: () => state.permissionMap,
}));
vi.mock("@/lib/auth/use-is-authenticated", () => ({
  useIsAuthenticated: () => true,
}));
vi.mock("@/lib/onboarding/use-nav-onboarding", () => ({
  useNavOnboarding: () => ({
    unseenKeys: new Set(),
    markSeen: vi.fn(),
    showStudioDot: false,
  }),
}));
vi.mock("@/lib/github/github.query", () => ({
  useGithubStars: () => ({ data: undefined }),
}));
vi.mock("@/lib/hooks/use-connect-navigation", () => ({
  useConnectNavigation: () => ({ visible: true }),
}));
vi.mock("@/lib/hooks/use-app-name", () => ({
  useAppIconLogo: () => "/logo.svg",
}));
vi.mock("@/components/app-logo", () => ({ AppLogo: () => null }));
vi.mock("@/components/intent-prefetch-link", () => ({
  IntentPrefetchLink: ({
    onPrefetch: _onPrefetch,
    children,
    ...props
  }: React.ComponentProps<"a"> & { onPrefetch?: unknown }) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("./chat-sidebar-section", () => ({
  ChatSidebarSection: ({
    searchAction,
  }: {
    searchAction?: React.ReactNode;
  }) => (
    <div>
      Chat history
      {searchAction && <span>Search slot</span>}
    </div>
  ),
}));
vi.mock("./sidebar-settings-list", () => ({
  SidebarSettingsList: () => <div>Settings pages</div>,
}));
vi.mock("./sidebar-user-menu", () => ({ SidebarUserMenu: () => null }));
vi.mock("@/components/sidebar-warnings-accordion", () => ({
  SidebarWarningsAccordion: () => null,
}));
vi.mock("@/components/mcp-registry-attention-badge", () => ({
  McpRegistryAttentionBadge: () => null,
}));

const ADMIN: Record<string, boolean> = {
  "/agents": true,
  "/skills": true,
  "/llm/proxy": true,
  "/llm/proxy/virtual-keys": true,
  "/llm/model-pools": true,
  "/llm/auto-routing": true,
  "/llm/limits": true,
  "/settings": true,
  "/settings/appearance": true,
};

/** Only chat: every studio page and the Settings area refused. */
const CHAT_ONLY: Record<string, boolean> = new Proxy(
  {},
  { get: (_target, key) => (typeof key === "string" ? false : undefined) },
);

function renderAt(pathname: string) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  const queryClient = new QueryClient();
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <SidebarProvider>
        <AppSidebar />
      </SidebarProvider>
    </QueryClientProvider>
  );
  const view = render(ui());
  return {
    ...view,
    navigate(next: string) {
      vi.mocked(usePathname).mockReturnValue(next);
      view.rerender(ui());
    },
  };
}

const areaRow = (name: string) =>
  within(screen.getByRole("list", { name: "Areas" })).getByRole("link", {
    name: new RegExp(`^${name}`),
  });

beforeEach(() => {
  window.sessionStorage.clear();
  state.permissionMap = ADMIN;
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
});

describe("AppSidebar areas", () => {
  it.each([
    ["/chat/abc", "chat", "Chat history"],
    ["/agents/123", "studio", "Agents"],
    ["/next/llm/proxy", "studio", "LLM Proxy"],
    ["/settings/roles", "settings", "Settings pages"],
  ])("opens %s in the %s area", (pathname, area, listText) => {
    renderAt(pathname);
    expect(screen.getAllByText(listText).length).toBeGreaterThan(0);
    for (const [row, rowArea] of [
      ["Studio", "studio"],
      ["Settings", "settings"],
    ]) {
      if (rowArea === area) {
        expect(areaRow(row)).toHaveAttribute("aria-current", "true");
      } else {
        expect(areaRow(row)).not.toHaveAttribute("aria-current");
      }
    }
  });

  it("returns each area to its last page", () => {
    const view = renderAt("/agents/123");
    view.navigate("/settings/roles");
    view.navigate("/chat/abc");
    expect(areaRow("Studio")).toHaveAttribute("href", "/agents/123");
    expect(areaRow("Settings")).toHaveAttribute("href", "/settings/roles");
  });

  it("opens Settings on its Overview until a settings page was visited", () => {
    renderAt("/agents");
    expect(areaRow("Settings")).toHaveAttribute("href", "/settings");
  });

  it("shows Connect with the area rows; open, it is the only current row and no list shows", () => {
    const view = renderAt("/agents");
    expect(areaRow("Connect")).toHaveAttribute("href", "/connection");
    expect(areaRow("Connect")).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Agents" })).toBeInTheDocument();
    view.navigate("/connection");
    expect(areaRow("Connect")).toHaveAttribute("aria-current", "page");
    expect(areaRow("Studio")).not.toHaveAttribute("aria-current");
    expect(
      screen.queryByRole("link", { name: "Agents" }),
    ).not.toBeInTheDocument();
  });

  it("fills the Settings row on the Settings Overview, and only there", () => {
    const view = renderAt("/settings");
    expect(areaRow("Settings")).toHaveAttribute("data-variant", "page");
    expect(areaRow("Settings")).toHaveAttribute("aria-current", "page");
    view.navigate("/settings/roles");
    expect(areaRow("Settings")).toHaveAttribute("data-variant", "area");
  });

  it("fills the Studio row on the Studio Overview and leads back to it from inside Studio", () => {
    const view = renderAt("/studio");
    expect(areaRow("Studio")).toHaveAttribute("data-variant", "page");
    expect(areaRow("Studio")).toHaveAttribute("aria-current", "page");
    view.navigate("/agents/123");
    expect(areaRow("Studio")).toHaveAttribute("data-variant", "area");
    expect(areaRow("Studio")).toHaveAttribute("href", "/studio");
  });

  it("leads back to the Overview from inside Settings", () => {
    renderAt("/settings/roles");
    expect(areaRow("Settings")).toHaveAttribute("href", "/settings");
  });

  it("keeps the last area on a page that belongs to none", () => {
    const view = renderAt("/settings/roles");
    view.navigate("/account");
    expect(screen.getByText("Settings pages")).toBeInTheDocument();
  });

  it("has no Virtual keys row; their pages select LLM Proxy", () => {
    renderAt("/llm/proxy/virtual-keys");
    expect(screen.queryByRole("link", { name: /^Virtual keys/ })).toBeNull();
    expect(screen.getByRole("link", { name: "LLM Proxy" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows LLM Proxy's own pages only while one of them is open", () => {
    const view = renderAt("/agents");
    expect(screen.queryByRole("link", { name: /^Model pools/ })).toBeNull();
    view.navigate("/llm/model-pools");
    for (const name of ["Model pools", "Auto routing"]) {
      expect(
        screen.getByRole("link", { name: new RegExp(`^${name}`) }),
      ).toBeInTheDocument();
    }
  });

  it("hides Studio and Settings from a reader who may open neither", () => {
    state.permissionMap = CHAT_ONLY;
    renderAt("/chat");
    const rows = screen.getByRole("list", { name: "Areas" });
    // New chat and Connect.
    expect(rows.querySelectorAll("[data-area-row]")).toHaveLength(2);
    expect(areaRow("New chat")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Studio/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Settings/ })).toBeNull();
  });

  it("hides Settings from a reader without the Settings area", () => {
    state.permissionMap = { ...ADMIN, "/settings": false };
    renderAt("/agents");
    expect(areaRow("Studio")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Settings/ })).toBeNull();
  });

  it("reuses the empty chat instead of opening another", () => {
    const view = renderAt("/chat");
    const newChat = areaRow("New chat");
    expect(newChat).toHaveAttribute("aria-current", "page");
    // Not followed: the click is cancelled on an empty chat.
    expect(fireEvent.click(newChat)).toBe(false);

    view.navigate("/chat/abc");
    // Inside a chat, New chat is the current area, not the page.
    expect(areaRow("New chat")).toHaveAttribute("aria-current", "true");
    expect(fireEvent.click(areaRow("New chat"))).toBe(true);
  });

  it.each([
    ["/projects", "Projects"],
    ["/agents/123", "Agents"],
    ["/chat", "New chat"],
  ])("fills only the current page on %s, never the area", (pathname, page) => {
    renderAt(pathname);
    const filled = Array.from(
      document.querySelectorAll('[data-variant="page"][data-active="true"]'),
    );
    expect(filled).toHaveLength(1);
    expect(filled[0]).toHaveAccessibleName(new RegExp(`^${page}`));
    expect(
      document.querySelectorAll('[data-variant="area"][data-active="true"]'),
    ).toHaveLength(pathname === "/chat" ? 0 : 1);
  });

  it("offers chat search on the history's first label, not on Projects", () => {
    renderAt("/projects");
    expect(
      within(
        screen
          .getByRole("link", { name: /^Projects/ })
          .closest("li") as HTMLElement,
      ).queryByRole("button", { name: "Search chats" }),
    ).toBeNull();
    expect(screen.getByText("Search slot")).toBeInTheDocument();
  });

  it("moves between the area rows with the arrow keys", () => {
    renderAt("/chat");
    const newChat = areaRow("New chat");
    newChat.focus();
    fireEvent.keyDown(newChat, { key: "ArrowDown" });
    expect(areaRow("Studio")).toHaveFocus();
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(areaRow("Settings")).toHaveFocus();
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(areaRow("Connect")).toHaveFocus();
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(newChat).toHaveFocus();
    fireEvent.keyDown(newChat, { key: "ArrowUp" });
    expect(areaRow("Connect")).toHaveFocus();
  });
});
