import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authClient } from "@/lib/clients/auth/auth-client";
import { localAppView } from "@/lib/local-app-view";
import { useRouter } from "@/lib/navigation";
import { nextPages } from "@/lib/next-pages";
import { SidebarUserMenu } from "./sidebar-user-menu";

vi.mock("@/lib/clients/auth/auth-client");
vi.mock("@/lib/navigation");

const { mockUseTheme } = vi.hoisted(() => ({
  mockUseTheme: vi.fn(),
}));

vi.mock("next-themes", () => ({
  useTheme: () => mockUseTheme(),
}));

function renderMenu() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SidebarUserMenu />
    </QueryClientProvider>,
  );
}

function mockSignedInSession() {
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: {
      user: { id: "user-1", name: "Ada Lovelace", email: "ada@example.com" },
      session: { id: "session-1" },
    },
    error: null,
  } as Awaited<ReturnType<typeof authClient.getSession>>);
}

describe("SidebarUserMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    mockUseTheme.mockReturnValue({ theme: "system", setTheme: vi.fn() });
  });

  it("renders nothing without a session", async () => {
    vi.mocked(authClient.getSession).mockResolvedValue({
      data: null,
      error: null,
    } as Awaited<ReturnType<typeof authClient.getSession>>);

    const { container } = renderMenu();

    // The session query resolves to null, so the menu stays empty
    await vi.waitFor(() => {
      expect(authClient.getSession).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the user and exposes personal links and Sign Out", async () => {
    const user = userEvent.setup();
    mockSignedInSession();

    renderMenu();

    const trigger = await screen.findByRole("button", {
      name: /Ada Lovelace/,
    });
    expect(trigger).toHaveTextContent("ada@example.com");
    // Initials avatar fallback
    expect(trigger).toHaveTextContent("AD");

    await user.click(trigger);

    expect(
      await screen.findByRole("menuitem", { name: /personal settings/i }),
    ).toHaveAttribute("href", "/account");
    expect(screen.getByRole("menuitem", { name: /my usage/i })).toHaveAttribute(
      "href",
      "/llm/usage",
    );
    expect(screen.getByRole("menuitem", { name: /sign out/i })).toHaveAttribute(
      "href",
      "/auth/sign-out",
    );
  });

  it("orders My Usage between Personal Settings and Sign Out", async () => {
    const user = userEvent.setup();
    mockSignedInSession();

    renderMenu();

    await user.click(
      await screen.findByRole("button", { name: /Ada Lovelace/ }),
    );

    const themeSwitcher = (
      await screen.findByRole("button", { name: "System" })
    ).parentElement as HTMLElement;
    const settings = screen.getByRole("menuitem", {
      name: /personal settings/i,
    });
    const usage = screen.getByRole("menuitem", { name: /my usage/i });
    const signOut = screen.getByRole("menuitem", { name: /sign out/i });

    expect(
      themeSwitcher.compareDocumentPosition(settings) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      settings.compareDocumentPosition(usage) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      usage.compareDocumentPosition(signOut) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("turns the local app's view on and off, in the new design", async () => {
    // The menu's exit leaves the page inert for a moment in jsdom.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<
      typeof useRouter
    >);
    mockSignedInSession();
    renderMenu();
    const trigger = await screen.findByRole("button", { name: /Ada Lovelace/ });
    const item = () =>
      screen.getByRole("menuitemcheckbox", { name: "Local app view" });

    await user.click(trigger);
    expect(item()).not.toBeChecked();
    await user.click(item());
    expect(localAppView.snapshot()).toBe(true);
    expect(push).toHaveBeenCalledWith("/nocturne");
    await user.click(trigger);
    expect(item()).toBeChecked();
    await user.click(item());
    expect(localAppView.snapshot()).toBe(false);
  });

  it("has no local app's view in the old design", async () => {
    const old = vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
    mockSignedInSession();
    renderMenu();
    await userEvent.click(
      await screen.findByRole("button", { name: /Ada Lovelace/ }),
    );
    expect(screen.getByRole("menuitem", { name: "Sign Out" })).toBeVisible();
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    old.mockRestore();
  });

  it("switches the theme via the theme mode buttons", async () => {
    const user = userEvent.setup();
    const setTheme = vi.fn();
    mockUseTheme.mockReturnValue({ theme: "system", setTheme });
    mockSignedInSession();

    renderMenu();

    await user.click(
      await screen.findByRole("button", { name: /Ada Lovelace/ }),
    );

    const darkButton = await screen.findByRole("button", { name: "Dark" });
    expect(screen.getByRole("button", { name: "System" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(darkButton).toHaveAttribute("aria-pressed", "false");

    await user.click(darkButton);
    expect(setTheme).toHaveBeenCalledWith("dark");
  });
});
