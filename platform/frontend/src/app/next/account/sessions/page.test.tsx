import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authClient } from "@/lib/clients/auth/auth-client";
import { useRouter } from "@/lib/navigation";
import NextAccountSessionsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/clients/auth/auth-client");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("../_parts/account-tabs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../_parts/account-tabs")>()),
  useAccountPageTabs: () => ({
    "aria-label": "Personal Settings",
    value: "sessions",
    items: [],
  }),
}));

const CHROME_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const SESSION_DATES = {
  createdAt: new Date("2026-01-01T10:00:00Z"),
  updatedAt: new Date("2026-01-02T10:00:00Z"),
  expiresAt: new Date("2026-01-08T10:00:00Z"),
};

const push = vi.fn();

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <NextAccountSessionsPage />
    </QueryClientProvider>,
  );
}

describe("Personal Settings → Sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(authClient.getSession).mockResolvedValue({
      data: {
        user: { id: "user-1", email: "user@example.com" },
        session: { id: "session-current" },
      },
      error: null,
    } as Awaited<ReturnType<typeof authClient.getSession>>);
    vi.mocked(authClient.listSessions).mockResolvedValue({
      data: [
        {
          id: "session-other",
          token: "token-other",
          userAgent: CHROME_MAC_UA,
          ipAddress: "10.0.0.2",
          ...SESSION_DATES,
        },
        {
          id: "session-current",
          token: "token-current",
          userAgent: CHROME_MAC_UA,
          ipAddress: "10.0.0.1",
          ...SESSION_DATES,
        },
      ],
      error: null,
    } as Awaited<ReturnType<typeof authClient.listSessions>>);
    vi.mocked(authClient.revokeSession).mockResolvedValue({
      data: {},
      error: null,
    } as Awaited<ReturnType<typeof authClient.revokeSession>>);
  });

  it("lists this device first and describes devices from the user agent", async () => {
    renderPage();

    expect(await screen.findByText("This device")).toBeInTheDocument();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("This device");
    expect(screen.getByText("macOS on Mac from 10.0.0.2")).toBeInTheDocument();
    expect(screen.getAllByText("Chrome 120")).toHaveLength(2);
  });

  it("revokes another session by token", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(
      await screen.findByRole("button", { name: "Revoke Chrome 120 session" }),
    );

    await waitFor(() =>
      expect(authClient.revokeSession).toHaveBeenCalledWith({
        token: "token-other",
      }),
    );
    expect(push).not.toHaveBeenCalled();
  });

  it("signs out instead of revoking this device", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(
      await screen.findByRole("button", { name: "Sign out of this device" }),
    );

    expect(push).toHaveBeenCalledWith("/auth/sign-out");
    expect(authClient.revokeSession).not.toHaveBeenCalled();
  });

  it("selects only other sessions for revoking together", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("This device");

    expect(
      screen.queryByRole("checkbox", { name: "Select session 10.0.0.1" }),
    ).toBeNull();
    await user.click(
      screen.getByRole("checkbox", { name: "Select session 10.0.0.2" }),
    );
    expect(screen.getByText("1 selected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeVisible();
  });

  it("asks to sign in again when the session is too old to list sessions", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue({
      data: null,
      error: { message: "Session is not fresh", code: "SESSION_NOT_FRESH" },
    } as Awaited<ReturnType<typeof authClient.listSessions>>);
    const user = userEvent.setup();
    renderPage();

    expect(
      await screen.findByText(/sign in again to manage your sessions/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/first 24 hours after you sign in/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(push).toHaveBeenCalledWith("/auth/sign-out");
  });

  it("offers a retry when sessions fail to load for another reason", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue({
      data: null,
      error: { message: "Internal Server Error", status: 500 },
    } as Awaited<ReturnType<typeof authClient.listSessions>>);
    renderPage();

    expect(await screen.findByRole("button", { name: /retry/i })).toBeVisible();
    expect(screen.getByText("Couldn't load your sessions")).toBeVisible();
  });
});
