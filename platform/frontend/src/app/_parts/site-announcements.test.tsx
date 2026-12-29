import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePublicConfig } from "@/lib/config/config.query";
import type { SiteNotification } from "@/lib/site-notification.query";
import { EnvSiteAnnouncement, SiteAnnouncements } from "./site-announcements";

vi.mock("@/lib/config/config.query");

describe("SiteAnnouncements", () => {
  beforeEach(() => {
    localStorage.clear();
    mockPublicConfig(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("remembers a dismissal per message: a changed text, tone or link shows it again", async () => {
    const user = userEvent.setup();
    const base = makeNotification({
      content: "Maintenance tonight",
      tone: "info",
      linkText: "Details",
      linkUrl: "https://status.example.com",
    });
    const { rerender } = render(<SiteAnnouncements notification={base} />);
    await dismiss(user);
    expect(screen.queryByText("Maintenance tonight")).not.toBeInTheDocument();

    // The same message, saved again (a new row): still dismissed.
    rerender(
      <SiteAnnouncements notification={{ ...base, id: "another-row" }} />,
    );
    expect(screen.queryByText("Maintenance tonight")).not.toBeInTheDocument();

    for (const changed of [
      { content: "Maintenance tomorrow" },
      { tone: "warning" as const },
      { linkText: "Status page" },
      { linkUrl: "https://example.com/other" },
    ]) {
      rerender(<SiteAnnouncements notification={{ ...base, ...changed }} />);
      expect(screen.getByRole("status")).toBeInTheDocument();
    }
  });

  it("keeps a dismissal across visits", async () => {
    const user = userEvent.setup();
    const notification = makeNotification({ content: "Welcome back" });
    const { unmount } = render(
      <SiteAnnouncements notification={notification} />,
    );
    await dismiss(user);
    unmount();

    render(<SiteAnnouncements notification={notification} />);
    expect(screen.queryByText("Welcome back")).not.toBeInTheDocument();
  });

  it("shows a Critical announcement as an alert with no close button", () => {
    render(
      <SiteAnnouncements
        notification={makeNotification({
          content: "Security incident",
          tone: "critical",
          dismissible: true,
        })}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Security incident");
    expect(
      screen.queryByRole("button", { name: "Dismiss announcement" }),
    ).not.toBeInTheDocument();
  });

  it("keeps one the admin made non-dismissible", () => {
    render(
      <SiteAnnouncements
        notification={makeNotification({
          content: "Mandatory notice",
          dismissible: false,
        })}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Mandatory notice");
    expect(
      screen.queryByRole("button", { name: "Dismiss announcement" }),
    ).not.toBeInTheDocument();
  });

  it("renders nothing when there is nothing to announce", () => {
    const { container } = render(
      <SiteAnnouncements notification={null} version="1.6.0" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("warns on a release candidate in full and advises the stable version", () => {
    render(<SiteAnnouncements version="v1.6.0-rc.3" />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "v1.6.0-rc.3 is an unstable release candidate, a playground for rough tests of upcoming features. Features may change or disappear, and the risk of data loss is high. We strongly advise using the latest stable version. If you do try release candidates, please share your feedback! Release notes",
    );
    expect(screen.getByRole("link", { name: "Release notes" })).toHaveAttribute(
      "href",
      "https://github.com/archestra-ai/archestra/releases/tag/platform-v1.6.0-rc.3",
    );
    expect(
      screen
        .getByRole("status")
        .querySelector("[data-slot=site-announcement-text]"),
    ).not.toHaveClass("line-clamp-2");
  });

  it("brings a dismissed release-candidate warning back after a day", async () => {
    const user = userEvent.setup();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { rerender } = render(<SiteAnnouncements version="v1.6.0-rc.4" />);
    await dismiss(user);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    const day = 24 * 60 * 60 * 1000;
    now.mockReturnValue(1_000_000 + day - 1);
    rerender(<SiteAnnouncements version="v1.6.0-rc.4" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    now.mockReturnValue(1_000_000 + day);
    rerender(<SiteAnnouncements version="v1.6.0-rc.4" />);
    expect(screen.getByRole("status")).toHaveTextContent("v1.6.0-rc.4");
  });

  it("keeps other dismissals for good", async () => {
    const user = userEvent.setup();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const notification = makeNotification({ content: "Dismissed for good" });
    const { rerender } = render(
      <SiteAnnouncements notification={notification} />,
    );
    await dismiss(user);
    now.mockReturnValue(1_000_000 + 365 * 24 * 60 * 60 * 1000);
    rerender(<SiteAnnouncements notification={{ ...notification }} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each(["v1.6.0", "1.5.12", "dev", undefined])(
    "shows no release-candidate warning on %s",
    (version) => {
      const { container } = render(<SiteAnnouncements version={version} />);
      expect(container).toBeEmptyDOMElement();
    },
  );

  it("shows the deployment's message, and again once it changes", async () => {
    const user = userEvent.setup();
    mockPublicConfig("Parallel staging stack");
    const { rerender } = render(<EnvSiteAnnouncement />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Parallel staging stack",
    );
    await dismiss(user);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    mockPublicConfig("New message");
    rerender(<EnvSiteAnnouncement />);
    expect(screen.getByRole("status")).toHaveTextContent("New message");
  });

  it("renders markdown links inside the text", async () => {
    render(
      <SiteAnnouncements
        notification={makeNotification({
          content:
            "**Maintenance** tonight, see the [status page](https://example.com/status)",
        })}
      />,
    );
    // The text reads right at once, before the markdown renderer loads.
    expect(screen.getByRole("status")).toHaveTextContent(
      "Maintenance tonight, see the status page",
    );
    expect(
      await screen.findByRole("link", { name: "status page" }),
    ).toHaveAttribute("href", "https://example.com/status");
  });
});

function mockPublicConfig(siteNotificationMessage: string | null) {
  vi.mocked(usePublicConfig).mockReturnValue({
    data: { siteNotificationMessage },
  } as ReturnType<typeof usePublicConfig>);
}

function makeNotification(
  overrides: Partial<SiteNotification>,
): SiteNotification {
  return {
    id: "notification-1",
    content: "Announcement",
    expiresAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    isActive: true,
    dismissible: true,
    tone: "info",
    linkText: null,
    linkUrl: null,
    ...overrides,
  };
}

async function dismiss(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole("button", { name: "Dismiss announcement" }),
  );
}
