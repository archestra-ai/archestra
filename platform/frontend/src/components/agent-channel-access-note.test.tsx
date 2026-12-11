import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProfile } from "@/lib/agent.query";
import { useProfileToolsWithIds } from "@/lib/chat/chat.query";
import { AgentChannelAccessNote } from "./agent-channel-access-note";

vi.mock("@/lib/agent.query", () => ({ useProfile: vi.fn() }));
vi.mock("@/lib/chat/chat.query", () => ({ useProfileToolsWithIds: vi.fn() }));

function mockAgent(accessAllTools: boolean, toolNames: string[]) {
  vi.mocked(useProfile).mockReturnValue({
    data: { accessAllTools },
  } as unknown as ReturnType<typeof useProfile>);
  vi.mocked(useProfileToolsWithIds).mockReturnValue({
    data: toolNames.map((name, index) => ({ id: `t${index}`, name })),
  } as unknown as ReturnType<typeof useProfileToolsWithIds>);
}

const note = () => (
  <AgentChannelAccessNote agentId="a1">Anyone can read</AgentChannelAccessNote>
);

beforeEach(() => vi.clearAllMocks());

describe("AgentChannelAccessNote", () => {
  it("shows once the read tool is assigned", () => {
    mockAgent(false, ["archestra__read_channel_messages"]);
    render(note());
    expect(screen.getByText("Anyone can read")).toBeVisible();
  });

  it("shows for an agent on Auto tools", () => {
    mockAgent(true, []);
    render(note());
    expect(screen.getByText("Anyone can read")).toBeVisible();
  });

  it("stays hidden while the agent cannot read", () => {
    mockAgent(false, ["archestra__post_channel_message"]);
    const { container } = render(note());
    expect(container).toBeEmptyDOMElement();
  });
});
