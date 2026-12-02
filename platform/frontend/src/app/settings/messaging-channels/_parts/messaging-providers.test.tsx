import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname } from "@/lib/navigation";
import {
  MESSAGING_PROVIDER_PAGE_LABELS,
  MessagingProvidersRow,
} from "./messaging-providers";

vi.mock("@/lib/navigation");
vi.mock("./use-trigger-statuses", () => ({
  useTriggerStatuses: () => ({ telegramAvailable: true }),
}));
vi.mock("@/lib/integration-overrides", () => ({
  useMessagingChannelCatalog: () => ({ isHidden: () => false }),
}));

describe("MessagingProvidersRow", () => {
  const scrolledIntoView: Element[] = [];

  beforeEach(() => {
    scrolledIntoView.length = 0;
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolledIntoView.push(this);
    });
  });

  // On a phone the row shows three chips; Jira and Email sit past its edge.
  it("brings the open provider's chip into the row, and the next one after a move", () => {
    vi.mocked(usePathname).mockReturnValue("/settings/messaging-channels/jira");
    const { rerender } = render(<MessagingProvidersRow />);

    expect(scrolledIntoView).toEqual([
      screen.getByRole("link", { name: "Jira" }),
    ]);

    vi.mocked(usePathname).mockReturnValue(
      "/settings/messaging-channels/email",
    );
    rerender(<MessagingProvidersRow />);

    expect(scrolledIntoView.at(-1)).toBe(
      screen.getByRole("link", { name: "Email" }),
    );
  });
});

describe("MESSAGING_PROVIDER_PAGE_LABELS", () => {
  it("names the MS Teams page as the rest of the app does", () => {
    expect(
      MESSAGING_PROVIDER_PAGE_LABELS["/settings/messaging-channels/ms-teams"],
    ).toBe("MS Teams");
  });
});
