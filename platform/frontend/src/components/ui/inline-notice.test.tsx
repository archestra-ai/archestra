import { fireEvent, render, screen } from "@testing-library/react";
import { AlertTriangle, KeyRound } from "lucide-react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { InlineNotice, InlineNoticeText } from "./inline-notice";
import { InlineNoticeDetails } from "./inline-notice-details";

function slot(container: HTMLElement, name: string) {
  return container.querySelector(`[data-slot="${name}"]`);
}

describe("InlineNotice", () => {
  it("puts the icon, the title over its text, and the action in their own slots", () => {
    const { container } = render(
      <InlineNotice
        action={
          <Button size="xs" variant="outline">
            Reconnect
          </Button>
        }
      >
        <KeyRound data-testid="icon" />
        <span className="font-medium">Copilot needs reconnecting</span>
        <InlineNoticeText>Sign in again to continue.</InlineNoticeText>
      </InlineNotice>,
    );

    const icon = slot(container, "inline-notice-icon");
    const body = slot(container, "inline-notice-body");
    const action = slot(container, "inline-notice-action");

    expect(icon).toContainElement(screen.getByTestId("icon"));
    expect(body).toHaveTextContent(
      "Copilot needs reconnectingSign in again to continue.",
    );
    expect(body).not.toContainElement(screen.getByRole("button"));
    expect(action).toContainElement(
      screen.getByRole("button", { name: "Reconnect" }),
    );
    // The action sits beside the icon-and-body block in one wrapping row, so
    // it centres against the whole text and wraps under it as a unit.
    const row = action?.parentElement;
    expect(row).toContainElement(body as HTMLElement);
    expect(row).toContainElement(icon as HTMLElement);
    expect(row?.className).toContain("flex-wrap");
    expect(row?.className).toContain("items-center");
  });

  it("renders no action slot without an action", () => {
    const { container } = render(
      <InlineNotice action={false}>
        <AlertTriangle />
        <InlineNoticeText>Read only.</InlineNoticeText>
      </InlineNotice>,
    );

    expect(slot(container, "inline-notice-action")).toBeNull();
    expect(slot(container, "inline-notice-body")).toHaveTextContent(
      "Read only.",
    );
  });

  it("finds an icon chosen by a condition or wrapped in a fragment", () => {
    const failed = true;
    const { container } = render(
      <InlineNotice>
        <>
          {failed ? <AlertTriangle data-testid="icon" /> : <KeyRound />}
          <InlineNoticeText>Something failed.</InlineNoticeText>
        </>
      </InlineNotice>,
    );

    expect(slot(container, "inline-notice-icon")).toContainElement(
      screen.getByTestId("icon"),
    );
    expect(slot(container, "inline-notice-body")).toHaveTextContent(
      "Something failed.",
    );
  });

  it("keeps text and a lone element in the body, not the icon slot", () => {
    function Retention() {
      return <time>Retained for 2h</time>;
    }
    const { container: textOnly } = render(
      <InlineNotice>
        <InlineNoticeText>Only text.</InlineNoticeText>
      </InlineNotice>,
    );
    const { container: lone } = render(
      <InlineNotice>
        <Retention />
      </InlineNotice>,
    );

    expect(slot(textOnly, "inline-notice-icon")).toBeNull();
    expect(slot(lone, "inline-notice-icon")).toBeNull();
    expect(slot(lone, "inline-notice-body")).toHaveTextContent(
      "Retained for 2h",
    );
  });

  it("shows details under the text and opens them below the row", () => {
    const { container } = render(
      <InlineNotice variant="error" action={<Button size="xs">Retry</Button>}>
        <AlertTriangle />
        <span className="font-medium">Connection failed</span>
        <InlineNoticeText>The server did not answer.</InlineNoticeText>
        <InlineNoticeDetails label="error">ECONNREFUSED</InlineNoticeDetails>
      </InlineNotice>,
    );

    const toggle = screen.getByRole("button", { name: "Show error" });
    expect(slot(container, "inline-notice-body")).toContainElement(toggle);
    expect(screen.queryByText("ECONNREFUSED")).toBeNull();

    fireEvent.click(toggle);

    const details = screen.getByText("ECONNREFUSED");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", details.id);
    expect(toggle).toHaveTextContent("Hide error");
    // Its own row: not squeezed between the icon and the action.
    const row = slot(container, "inline-notice-action")?.parentElement;
    expect(row).not.toContainElement(details);
  });

  it("renders nothing for details outside a notice", () => {
    const { container } = render(
      <InlineNoticeDetails>stack trace</InlineNoticeDetails>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
