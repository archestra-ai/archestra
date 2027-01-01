import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useOpenAppaChatLaunch } from "@/app/openappa/_parts/openappa-chat-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useConversation } from "@/lib/chat/chat.query";
import { rememberLaunchedChat } from "@/lib/chat/launched-chat";
import { usePathname } from "@/lib/navigation";
import { PolicyChatButton } from "./policy-chat-button";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/chat/chat.query", () => ({ useConversation: vi.fn() }));
vi.mock("@/app/openappa/_parts/openappa-chat-button", () => ({
  useOpenAppaChatLaunch: vi.fn(),
}));

/** What the server answers for the remembered chat; null when it is gone. */
function answerChat(chat: { id: string } | null | undefined) {
  vi.mocked(useConversation).mockReturnValue({
    data: chat,
  } as ReturnType<typeof useConversation>);
}

beforeEach(() => {
  localStorage.clear();
  answerChat(undefined);
  vi.mocked(usePathname).mockReturnValue("/next/openappa");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useOpenAppaChatLaunch).mockReturnValue({
    permissions: {},
    agents: {},
    href: "/chat?agentId=keeper&user_prompt=go",
  } as unknown as ReturnType<typeof useOpenAppaChatLaunch>);
});

it("starts a chat the browser will remember", () => {
  render(<PolicyChatButton variant="primary" />);
  expect(
    screen.getByRole("link", { name: "Create my policy" }),
  ).toHaveAttribute(
    "href",
    "/chat?agentId=keeper&user_prompt=go&launch=setUpPolicy",
  );
});

it("continues the chat it started, which links back here", () => {
  rememberLaunchedChat("setUpPolicy", "chat-1");
  answerChat({ id: "chat-1" });
  render(<PolicyChatButton variant="primary" />);
  expect(screen.getByRole("link")).toHaveTextContent("Continue in chat");
  expect(screen.getByRole("link")).toHaveAttribute(
    "href",
    "/chat/chat-1?from=%2Fnext%2Fopenappa",
  );
});

it("starts over when that chat is gone", () => {
  rememberLaunchedChat("setUpPolicy", "chat-1");
  answerChat(null);
  render(<PolicyChatButton variant="primary" />);
  expect(screen.getByRole("link")).toHaveTextContent("Create my policy");
});
