import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBulkAssignTools } from "@/lib/agent-tools.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useProfileToolsWithIds } from "@/lib/chat/chat.query";
import { useSlackAgentBots } from "@/lib/chatops/chatops-config.query";
import { useAllChatOpsBindings } from "@/lib/chatops/chatops.query";
import { useCatalogTools } from "@/lib/mcp/internal-mcp-catalog.query";
import { AgentChannelToolsNotice } from "./agent-channel-tools-notice";

vi.mock("@/lib/agent-tools.query", () => ({ useBulkAssignTools: vi.fn() }));
vi.mock("@/lib/chat/chat.query", () => ({ useProfileToolsWithIds: vi.fn() }));
vi.mock("@/lib/auth/auth.query", () => ({ useHasPermissions: vi.fn() }));
vi.mock("@/lib/chatops/chatops-config.query", () => ({
  useSlackAgentBots: vi.fn(),
}));
vi.mock("@/lib/chatops/chatops.query", () => ({
  useAllChatOpsBindings: vi.fn(),
}));
vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useCatalogTools: vi.fn(),
}));

const mutate = vi.fn();

function mockAssigned(names: string[]) {
  vi.mocked(useProfileToolsWithIds).mockReturnValue({
    data: names.map((name, index) => ({ id: `t${index}`, name })),
  } as unknown as ReturnType<typeof useProfileToolsWithIds>);
}

function mockChannels(params: {
  slackBotFor?: string;
  bindings?: Array<{ agentId: string; provider: string; isDm: boolean }>;
}) {
  vi.mocked(useSlackAgentBots).mockReturnValue({
    data: {
      bots: params.slackBotFor ? [{ agentId: params.slackBotFor }] : [],
    },
  } as unknown as ReturnType<typeof useSlackAgentBots>);
  vi.mocked(useAllChatOpsBindings).mockReturnValue({
    data: { bindings: params.bindings ?? [] },
  } as unknown as ReturnType<typeof useAllChatOpsBindings>);
}

beforeEach(() => {
  mutate.mockReset();
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  mockChannels({ slackBotFor: "a1" });
  vi.mocked(useBulkAssignTools).mockReturnValue({
    mutate,
    isPending: false,
  } as unknown as ReturnType<typeof useBulkAssignTools>);
  vi.mocked(useCatalogTools).mockReturnValue({
    data: [
      { id: "post-id", name: "archestra__post_channel_message" },
      { id: "read-id", name: "archestra__read_channel_messages" },
      { id: "other-id", name: "archestra__whoami" },
    ],
  } as unknown as ReturnType<typeof useCatalogTools>);
});

describe("AgentChannelToolsNotice", () => {
  it("names both missing tools and assigns them in one click", async () => {
    mockAssigned(["archestra__whoami"]);

    render(<AgentChannelToolsNotice agentId="a1" canAssign />);

    expect(
      screen.getByText("It can't post or read in its channels on its own"),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Post Channel Message and Read Channel Messages aren't assigned, so it only answers when someone mentions it/,
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Assign tools" }));
    expect(mutate).toHaveBeenCalledWith({
      assignments: [
        { agentId: "a1", toolId: "post-id" },
        { agentId: "a1", toolId: "read-id" },
      ],
    });
  });

  it("names only the tool an admin removed", () => {
    mockAssigned(["archestra__post_channel_message"]);

    render(<AgentChannelToolsNotice agentId="a1" canAssign />);

    expect(
      screen.getByText("It can't read in its channels on its own"),
    ).toBeVisible();
    expect(
      screen.getByText(/Read Channel Messages isn't assigned/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Assign tool" })).toBeVisible();
  });

  it("counts Jira projects and Telegram groups, but not direct messages", () => {
    mockAssigned([]);
    mockChannels({
      bindings: [{ agentId: "a1", provider: "telegram", isDm: true }],
    });
    const { container, rerender } = render(
      <AgentChannelToolsNotice agentId="a1" canAssign />,
    );
    expect(container).toBeEmptyDOMElement();

    mockChannels({
      bindings: [{ agentId: "a1", provider: "jira", isDm: false }],
    });
    rerender(<AgentChannelToolsNotice agentId="a1" canAssign />);
    expect(screen.getByText(/aren't assigned/)).toBeVisible();
  });

  it("says nothing for an agent without channels", () => {
    mockAssigned([]);
    mockChannels({ slackBotFor: "someone-else" });

    const { container } = render(
      <AgentChannelToolsNotice agentId="a1" canAssign />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("says nothing when both tools are assigned", () => {
    mockAssigned([
      "archestra__post_channel_message",
      "archestra__read_channel_messages",
    ]);

    const { container } = render(
      <AgentChannelToolsNotice agentId="a1" canAssign />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("warns without the button for someone who cannot change the agent", () => {
    mockAssigned([]);

    render(<AgentChannelToolsNotice agentId="a1" canAssign={false} />);

    expect(screen.getByText(/aren't assigned/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Assign/ })).toBeNull();
    expect(useCatalogTools).toHaveBeenCalledWith(null);
  });
});
