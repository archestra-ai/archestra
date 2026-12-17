import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePublicConfig } from "@/lib/config/config.query";
import {
  EnvSiteNotificationBar,
  ReleaseCandidateNotificationBar,
  SiteNotificationBar,
} from "./site-notification-bar";

vi.mock("@/lib/config/config.query");

function mockPublicConfig(siteNotificationMessage: string | null) {
  vi.mocked(usePublicConfig).mockReturnValue({
    data: { siteNotificationMessage },
  } as ReturnType<typeof usePublicConfig>);
}

describe("SiteNotificationBar", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("shows the text at once, as plain text, until its markdown renders", async () => {
    const { container } = render(
      <SiteNotificationBar
        content="**Maintenance** tonight, see the [status page](https://example.com/status)"
        notificationId="markdown"
      />,
    );

    // First render: the band already reads right, without markdown marks.
    expect(container).toHaveTextContent(
      "Maintenance tonight, see the status page",
    );
    expect(container).not.toHaveTextContent("**");

    expect(
      await screen.findByRole("link", { name: "status page" }),
    ).toHaveAttribute("href", "https://example.com/status");
  });

  it("dismisses the current notification and persists that choice", async () => {
    const user = userEvent.setup();

    render(
      <SiteNotificationBar
        content="Maintenance starts soon"
        notificationId="notification-1"
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );

    expect(
      screen.queryByText("Maintenance starts soon"),
    ).not.toBeInTheDocument();
    expect(
      localStorage.getItem("site-notification-dismissed:notification-1"),
    ).toBe("true");
  });

  it("shows a new notification after dismissing a previous notification", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <SiteNotificationBar content="First announcement" notificationId="one" />,
    );

    await user.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );

    rerender(
      <SiteNotificationBar
        content="Second announcement"
        notificationId="two"
      />,
    );

    expect(screen.getByText("Second announcement")).toBeInTheDocument();
  });

  it("keeps a non-dismissible notification visible, even one dismissed earlier", () => {
    localStorage.setItem("site-notification-dismissed:pinned", "true");

    render(
      <SiteNotificationBar
        content="Mandatory security notice"
        notificationId="pinned"
        dismissible={false}
      />,
    );

    expect(screen.getByText("Mandatory security notice")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Dismiss notification" }),
    ).not.toBeInTheDocument();
  });

  it("never shows a bar this browser dismissed on an earlier visit", () => {
    localStorage.setItem("site-notification-dismissed:seen", "true");

    render(
      <SiteNotificationBar
        content="Maintenance tonight"
        notificationId="seen"
      />,
    );

    expect(screen.queryByText("Maintenance tonight")).not.toBeInTheDocument();
  });

  it("renders the env-driven banner and re-shows it when the message changes after dismissal", async () => {
    const user = userEvent.setup();
    mockPublicConfig("Parallel staging stack");

    const { rerender } = render(<EnvSiteNotificationBar />);
    expect(screen.getByText("Parallel staging stack")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );
    expect(
      screen.queryByText("Parallel staging stack"),
    ).not.toBeInTheDocument();

    mockPublicConfig("New message");
    rerender(<EnvSiteNotificationBar />);
    expect(screen.getByText("New message")).toBeInTheDocument();
  });

  it("renders nothing when the env message is not set", () => {
    mockPublicConfig(null);
    const { container } = render(<EnvSiteNotificationBar />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders markdown headings and links", () => {
    render(
      <SiteNotificationBar
        content="# Maintenance [details](https://example.com)"
        notificationId="markdown"
      />,
    );

    expect(
      screen.getByRole("heading", {
        name: "Maintenance details",
        level: 1,
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "details" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
  });

  it("warns on a release candidate, and shows again on the next one after dismissal", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReleaseCandidateNotificationBar version="v1.6.0-rc.3" />,
    );
    expect(
      screen.getByText(
        "This is a release candidate (v1.6.0-rc.3). It's unstable: features may change or break between releases.",
      ),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );
    expect(screen.queryByText(/release candidate/)).not.toBeInTheDocument();

    rerender(<ReleaseCandidateNotificationBar version="v1.6.0-rc.4" />);
    expect(
      screen.getByText(/This is a release candidate \(v1\.6\.0-rc\.4\)/),
    ).toBeInTheDocument();
  });

  it.each(["v1.6.0", "1.5.12", "dev", undefined])(
    "shows no release-candidate warning on %s",
    (version) => {
      const { container } = render(
        <ReleaseCandidateNotificationBar version={version} />,
      );
      expect(container).toBeEmptyDOMElement();
    },
  );
});
