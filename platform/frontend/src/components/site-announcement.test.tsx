import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiteAnnouncement } from "./site-announcement";

describe("SiteAnnouncement", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["info", "status"],
    ["warning", "status"],
    ["critical", "alert"],
  ] as const)("announces %s as %s", (tone, role) => {
    render(<SiteAnnouncement content="Heads up" tone={tone} />);
    expect(screen.getByRole(role)).toHaveTextContent("Heads up");
  });

  it("offers a close button on Info and Warning, never on Critical", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <SiteAnnouncement
        content="Heads up"
        tone="warning"
        onDismiss={onDismiss}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Dismiss announcement" }),
    );
    expect(onDismiss).toHaveBeenCalledOnce();

    rerender(
      <SiteAnnouncement
        content="Heads up"
        tone="critical"
        dismissible
        onDismiss={onDismiss}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Dismiss announcement" }),
    ).not.toBeInTheDocument();
  });

  it("puts the link after the text", () => {
    render(
      <SiteAnnouncement
        content="Release candidate 1.6.0-rc.1."
        tone="warning"
        link={{ text: "Release notes", url: "https://example.com/notes" }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Release candidate 1.6.0-rc.1. Release notes",
    );
    expect(screen.getByRole("link", { name: "Release notes" })).toHaveAttribute(
      "href",
      "https://example.com/notes",
    );
  });

  it("clamps long text to two lines and expands it in place with Show more", async () => {
    const user = userEvent.setup();
    // jsdom has no layout: report the text as taller than its two lines.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    render(<SiteAnnouncement content={"Long text ".repeat(40)} tone="info" />);

    const text = screen
      .getByRole("status")
      .querySelector("[data-slot=site-announcement-text]");
    expect(text).toHaveClass("line-clamp-2");
    const toggle = screen.getByRole("button", { name: "Show more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);
    expect(text).not.toHaveClass("line-clamp-2");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("opens clipped text when its link gets keyboard focus", async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    render(
      <SiteAnnouncement
        content={"Long text ".repeat(40)}
        tone="info"
        link={{ text: "Details", url: "https://example.com" }}
      />,
    );
    await user.tab();
    expect(screen.getByRole("link", { name: "Details" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Show less" })).toBeVisible();
  });

  it("shows no Show more when the text fits", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(20);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(20);
    render(<SiteAnnouncement content="Short" tone="info" />);
    expect(
      screen.queryByRole("button", { name: "Show more" }),
    ).not.toBeInTheDocument();
  });

  it("shows long text in full, with no Show more, when it can't collapse", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    render(
      <SiteAnnouncement
        content={"Long text ".repeat(40)}
        tone="warning"
        collapsible={false}
      />,
    );
    expect(
      screen
        .getByRole("status")
        .querySelector("[data-slot=site-announcement-text]"),
    ).not.toHaveClass("line-clamp-2");
    expect(
      screen.queryByRole("button", { name: "Show more" }),
    ).not.toBeInTheDocument();
  });

  it("previews silently: no live region", () => {
    render(<SiteAnnouncement preview content="Draft" tone="critical" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Draft")).toBeInTheDocument();
  });
});
