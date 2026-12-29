import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import NextMessagingChannelsPage from "./page";
import NextSlackPage from "./slack/page";

vi.mock("@/lib/navigation");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

const providers = vi.fn();
vi.mock("@/app/settings/messaging-channels/_parts/messaging-providers", () => ({
  useMessagingProviders: () => providers(),
}));
// The provider's own body has its own tests; here only the frame matters.
vi.mock("@/app/settings/messaging-channels/slack/page", async () => {
  const { useChannelVariant } =
    await import("@/app/settings/messaging-channels/_parts/channel-variant.context");
  return {
    default: function SlackBody() {
      return <p>Slack body in {useChannelVariant()}</p>;
    },
  };
});

beforeEach(() => {
  providers.mockReturnValue([
    { id: "slack", label: "Slack", active: true },
    { id: "ms-teams", label: "MS Teams", active: false },
    { id: "jira", label: "Jira", active: null },
  ]);
});

describe("NextMessagingChannelsPage", () => {
  it("lists every offered provider with its status and page", () => {
    render(<NextMessagingChannelsPage />);
    const slack = screen.getByRole("link", { name: /Slack/ });
    expect(slack).toHaveAttribute(
      "href",
      "/next/settings/messaging-channels/slack",
    );
    expect(slack).toHaveTextContent("Active");
    expect(screen.getByRole("link", { name: /MS Teams/ })).toHaveTextContent(
      "Not set up",
    );
    // Unknown status says nothing rather than "Not set up".
    expect(screen.getByRole("link", { name: /Jira/ })).not.toHaveTextContent(
      /set up|Active/,
    );
  });

  it("points to Agents when no provider is offered", () => {
    providers.mockReturnValue([]);
    render(<NextMessagingChannelsPage />);
    expect(
      screen.getByText("No messaging providers are available"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Agents settings" }),
    ).toHaveAttribute("href", "/next/settings/agents");
  });
});

describe("provider pages", () => {
  it("frame the provider's body in the kit, under a back pill", () => {
    render(<NextSlackPage />);
    expect(screen.getByRole("heading", { name: "Slack" })).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByText("Slack body in kit")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Messaging channels/ }),
    ).toHaveAttribute("href", "/next/settings/messaging-channels");
  });
});
