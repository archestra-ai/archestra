import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import MessagingChannelSettingsLayout from "./layout";

vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("../layout", () => ({
  useSetSettingsPageHeader: () => () => {},
}));
// The providers the sidebar lists: the ones still switched on.
vi.mock("./_parts/messaging-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./_parts/messaging-providers")>()),
  useMessagingProviders: () => [
    {
      id: "ms-teams",
      label: "MS Teams",
      href: "/settings/messaging-channels/ms-teams",
      active: false,
    },
  ],
  MessagingProvidersRow: () => null,
}));

const renderLayout = () =>
  render(
    <MessagingChannelSettingsLayout>
      <button type="button">Connect Slack</button>
    </MessagingChannelSettingsLayout>,
  );

describe("a messaging channel's setup page", () => {
  beforeEach(() => {
    vi.mocked(usePathname).mockReturnValue(
      "/settings/messaging-channels/slack",
    );
  });

  it("says the channel is turned off, instead of offering to connect it, once it is removed from the available channels", () => {
    // Removing a channel under Settings → Agents drops it from the sidebar,
    // but its address still opens for anyone who kept it.
    vi.mocked(useOrganization).mockReturnValue({
      data: { messagingChannelOverrides: { slack: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);

    renderLayout();

    expect(
      screen.getByText("Slack is turned off for this organization."),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open Agents settings" }),
    ).toHaveAttribute("href", "/settings/agents#available-messaging-channels");
    expect(
      screen.queryByRole("button", { name: "Connect Slack" }),
    ).not.toBeInTheDocument();
  });

  it("shows the setup page of a channel that is available", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: { messagingChannelOverrides: { telegram: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);

    renderLayout();

    expect(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();
    expect(screen.queryByText(/is turned off/)).not.toBeInTheDocument();
  });
});
