import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { OldAppSidebar } from "./old-sidebar";

vi.mock("@/lib/navigation");
vi.mock("./use-settings-area-access", () => ({
  useNavPermissionMap: () => ({
    "/agents": true,
    "/knowledge/knowledge-bases": true,
    "/settings": true,
    "/plugins": false,
  }),
}));
vi.mock("@/lib/auth/use-is-authenticated", () => ({
  useIsAuthenticated: () => true,
}));
vi.mock("@/lib/onboarding/use-nav-onboarding", () => ({
  useNavOnboarding: () => ({
    unseenKeys: new Set(),
    markSeen: vi.fn(),
    showChatsDot: false,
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
  ChatSidebarSection: () => <div>Chat history</div>,
}));
vi.mock("./sidebar-user-menu", () => ({ SidebarUserMenu: () => null }));
vi.mock("@/components/sidebar-warnings-accordion", () => ({
  SidebarWarningsAccordion: () => null,
}));
vi.mock("@/components/mcp-registry-attention-badge", () => ({
  McpRegistryAttentionBadge: () => null,
}));

function renderAt(pathname: string) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarProvider>
        <OldAppSidebar />
      </SidebarProvider>
    </QueryClientProvider>,
  );
}

describe("OldAppSidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
  });

  it("opens on the tab of the page, and switches between AI and Studio", () => {
    renderAt("/chat");
    expect(screen.getByText("Chat history")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Studio" }));
    expect(screen.queryByText("Chat history")).toBeNull();
    expect(screen.getByRole("link", { name: "Agents" })).toBeInTheDocument();
  });

  it("ends Studio with Settings and hides pages the reader may not open", () => {
    renderAt("/agents");
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
    expect(
      screen.getByRole("link", { name: "Knowledge Base" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Plugins" })).toBeNull();
  });
});
