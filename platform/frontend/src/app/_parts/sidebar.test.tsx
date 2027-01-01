import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { AppSidebar } from "./sidebar";

const state: {
  permissionMap: Record<string, boolean> | null;
  showConnect: boolean;
} = { permissionMap: null, showConnect: true };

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
vi.mock("@/lib/hooks/use-connect-navigation", () => ({
  useConnectNavigation: () => ({ visible: state.showConnect }),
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
  "/openappa": true,
  "/llm/proxy": true,
  "/llm/proxy/virtual-keys": true,
  "/llm/model-pools": true,
  "/llm/auto-routing": true,
  "/llm/limits": true,
  "/settings": true,
  "/settings/appearance": true,
};

/** Every page with a permission refused, Chat included. */
const NOTHING: Record<string, boolean> = new Proxy(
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

/** The list's rows as a reader sees them, each group under its heading. */
function shownList() {
  const list = screen.getByRole("navigation", { name: "Main" });
  return Array.from(list.querySelectorAll("h2, ul[aria-label] a"), (element) =>
    element.tagName === "H2" ? `# ${element.textContent}` : element.textContent,
  );
}

const currentRows = () =>
  Array.from(document.querySelectorAll('[aria-current="page"]'), (row) =>
    row.textContent?.trim(),
  );

const settingsRow = () => screen.queryByRole("link", { name: "All settings" });

beforeEach(() => {
  window.sessionStorage.clear();
  state.permissionMap = ADMIN;
  state.showConnect = true;
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
});

describe("AppSidebar", () => {
  it("lists the product's pages in groups", () => {
    renderAt("/agents");
    expect(shownList()).toEqual([
      "Dreamer",
      "Hand-offs",
      "Recurrent tasks",
      "Token saving",
      "Usage",
      "Chat",
      "# My assets",
      "Agents",
      "Skills & Prompts",
      "MCPs",
      "AGENTS.md",
      "# Safety",
      "Guardrails",
      "# Connect",
      "Devices",
      "LLM Proxy",
      "MCP Gateway",
    ]);
    expect(settingsRow()).toHaveAttribute("href", "/settings");
  });

  it.each([
    ["/next/nocturne", "Dreamer"],
    ["/next/hand-offs", "Hand-offs"],
    ["/next/recurrent-tasks", "Recurrent tasks"],
    ["/next/token-saving", "Token saving"],
    ["/next/usage/spend", "Usage"],
    ["/chat", "New chatAlt+N"],
    ["/projects", "Projects"],
    ["/agents/123", "Agents"],
    ["/skills", "Skills & Prompts"],
    ["/mcp/registry/1", "MCPs"],
    ["/next/agents-md", "AGENTS.md"],
    ["/openappa/policy", "Guardrails"],
    ["/connection", "Devices"],
    // Virtual keys live on the LLM Proxy page.
    ["/llm/proxy/virtual-keys", "LLM Proxy"],
    ["/mcp/gateways", "MCP Gateway"],
  ])("on %s marks only %s", (pathname, row) => {
    renderAt(pathname);
    expect(currentRows()).toEqual([row]);
  });

  it("opens chat's list over the page, and leads back to that exact page", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("search=bot") as ReturnType<typeof useSearchParams>,
    );
    const view = renderAt("/next/agents");
    expect(screen.queryByText(/Chat history/)).toBeNull();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    view.navigate("/chat");
    view.navigate("/chat/abc");
    expect(screen.getByText(/Chat history/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
    for (const name of [/^New chat/, /^Projects/, /^Apps/, /^Skills/]) {
      expect(screen.getByRole("link", { name })).toBeInTheDocument();
    }
    // A conversation is marked in the history.
    expect(currentRows()).toEqual([]);
    expect(screen.getByRole("link", { name: "Chat" })).toHaveAttribute(
      "href",
      "/next/agents?search=bot",
    );
  });

  it("leads back to settings, or a page outside every list, when chat was opened there", () => {
    const view = renderAt("/settings/roles");
    view.navigate("/chat");
    expect(screen.getByRole("link", { name: "Chat" })).toHaveAttribute(
      "href",
      "/settings/roles",
    );
    view.navigate("/account");
    view.navigate("/chat");
    expect(screen.getByRole("link", { name: "Chat" })).toHaveAttribute(
      "href",
      "/account",
    );
  });

  it("leads to the first page when chat was opened first", () => {
    const view = renderAt("/");
    view.navigate("/chat");
    expect(screen.getByRole("link", { name: "Chat" })).toHaveAttribute(
      "href",
      "/nocturne",
    );
  });

  it("gives a reader who has only chat its list everywhere, with no way out of it", () => {
    state.permissionMap = NOTHING;
    state.showConnect = false;
    const view = renderAt("/chat");
    expect(screen.queryByRole("link", { name: "Chat" })).toBeNull();
    view.navigate("/nocturne");
    expect(screen.getByRole("link", { name: /^New chat/ })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Hand-offs" })).toBeNull();
    expect(settingsRow()).toBeNull();
  });

  it("reuses the empty chat instead of opening another", () => {
    const view = renderAt("/chat");
    const newChat = () => screen.getByRole("link", { name: /^New chat/ });
    // Not followed: the click is cancelled on an empty chat.
    expect(fireEvent.click(newChat())).toBe(false);
    view.navigate("/chat/abc");
    expect(fireEvent.click(newChat())).toBe(true);
  });

  it("puts the settings pages in the list's place, with a way back to the last page", () => {
    const view = renderAt("/agents/123");
    expect(settingsRow()).toHaveAttribute("href", "/settings");
    view.navigate("/settings/roles");
    expect(screen.getByText("Settings pages")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
    // The one row of that name now closes the list.
    expect(settingsRow()).toHaveAttribute("href", "/agents/123");
  });

  it("keeps the last list on a page that belongs to neither", () => {
    const view = renderAt("/settings/roles");
    view.navigate("/account");
    expect(screen.getByText("Settings pages")).toBeInTheDocument();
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

  it("drops what the reader may not open, and a group with its last row", () => {
    state.permissionMap = {
      ...ADMIN,
      "/openappa": false,
      "/settings": false,
    };
    renderAt("/agents");
    expect(screen.queryByRole("heading", { name: "Safety" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Guardrails" })).toBeNull();
    expect(settingsRow()).toBeNull();
  });

  it("hides Devices where the organization hides its page", () => {
    state.showConnect = false;
    renderAt("/agents");
    expect(screen.queryByRole("link", { name: "Devices" })).toBeNull();
    expect(screen.getByRole("link", { name: "LLM Proxy" })).toBeVisible();
  });
});
