import type { UIMessage } from "@ai-sdk/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockChatSession = {
  earlyToolUiStarts: Record<string, never>;
  contextCompaction: undefined;
  pendingMcpElicitations: unknown[];
  mcpTasks: Record<string, never>;
  resolveMcpElicitation: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
};

const mockHasKnowledgeBaseToolCall = vi.hoisted(() =>
  vi.fn((_parts: unknown[]) => false),
);
const mockChatSession = vi.hoisted(() => ({
  current: null as MockChatSession | null,
}));
const mockIconSources = vi.hoisted(() => ({
  agentTools: [] as { name: string; catalogId: string | null }[],
  catalogItems: [] as { id: string; name: string; icon: string | null }[],
}));

vi.mock("@/components/ai-elements/conversation", () => ({
  Conversation: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ConversationContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ConversationScrollButton: () => null,
}));

const mockStopScroll = vi.hoisted(() => vi.fn());

vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({
    isAtBottom: true,
    scrollRef: { current: null },
    scrollToBottom: vi.fn(),
    stopScroll: mockStopScroll,
  }),
}));

vi.mock("@/components/ai-elements/message", () => ({
  Message: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  MessageContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/ai-elements/response", () => ({
  Response: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/ai-elements/tool", () => ({
  Tool: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ToolContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ToolHeader: ({
    type,
    state,
    statusLabel,
  }: {
    type: string;
    state?: string;
    statusLabel?: string;
  }) => (
    <>
      <div>{type}</div>
      <div data-testid="tool-state">{statusLabel ?? state}</div>
    </>
  ),
  ToolInputBody: ({ input }: { input: unknown }) => (
    <pre>{JSON.stringify(input)}</pre>
  ),
  ToolInput: ({ input }: { input: unknown }) => (
    <pre>{JSON.stringify(input)}</pre>
  ),
  // Like the real one: a failed call's error text and its result, in one section.
  ToolOutput: ({
    output,
    errorText,
  }: {
    output: unknown;
    errorText?: string;
  }) => (
    <div>
      {errorText ? <div>{errorText}</div> : null}
      <pre>{JSON.stringify(output)}</pre>
    </div>
  ),
  SectionLabel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/chat/editable-assistant-message", () => ({
  EditableAssistantMessage: ({
    text,
    citationParts,
  }: {
    text: string;
    citationParts?: unknown[];
  }) => (
    <div>
      <span>{text}</span>
      {citationParts ? <span data-testid="knowledge-citations" /> : null}
    </div>
  ),
}));

vi.mock("@/components/chat/editable-user-message", () => ({
  EditableUserMessage: ({
    text,
    skill,
  }: {
    text: string;
    skill?: { name: string; href?: string };
  }) => (
    <div>
      {text}
      {skill && (
        <span data-testid="skill-attribution" data-href={skill.href}>
          {skill.name}
        </span>
      )}
    </div>
  ),
}));

vi.mock("@/components/chat/inline-chat-error", () => ({
  InlineChatError: ({
    error,
    onRetry,
  }: {
    error: Error;
    onRetry?: () => void;
  }) => (
    <div
      data-testid="inline-chat-error"
      data-has-retry={onRetry ? "true" : "false"}
    >
      {error.message}
    </div>
  ),
}));

vi.mock("@/components/chat/mcp-install-dialogs", () => ({
  McpInstallDialogs: () => null,
}));

vi.mock("@/components/chat/auth-error-tool", () => ({
  AuthErrorTool: ({
    title,
    description,
    buttonText,
    buttonUrl,
    onAction,
    openInNewTab = true,
  }: {
    title: string;
    description: ReactNode;
    buttonText?: string;
    buttonUrl?: string;
    onAction?: () => void;
    openInNewTab?: boolean;
  }) => (
    <div>
      <div>auth-error:{title}</div>
      <div>{description}</div>
      {onAction && buttonText ? (
        <button type="button" onClick={onAction}>
          {buttonText}
        </button>
      ) : buttonText && buttonUrl ? (
        <a
          href={buttonUrl}
          target={openInNewTab ? "_blank" : undefined}
          rel={openInNewTab ? "noopener noreferrer" : undefined}
        >
          {buttonText}
        </a>
      ) : null}
    </div>
  ),
}));

vi.mock("@/components/chat/todo-write-tool", () => ({
  TodoWriteTool: () => <div>todo-write-tool</div>,
}));

vi.mock("@/components/chat/mcp-app-container", () => ({
  McpAppSection: (props: { uiResourceUri: string; appId?: string }) => (
    <div
      data-testid="mcp-app-section"
      data-app-id={props.appId ?? ""}
      data-uri={props.uiResourceUri}
    />
  ),
  McpAppEntryPill: (props: { appId?: string; toolName: string }) => (
    <div
      data-testid="mcp-app-pill"
      data-app-id={props.appId ?? ""}
      data-tool-name={props.toolName}
    />
  ),
  // The content half carries the app-binding contract (uri + appId), so it
  // keeps the mcp-app-section testid the binding assertions target.
  McpAppEntryContent: (props: { uiResourceUri: string; appId?: string }) => (
    <div
      data-testid="mcp-app-section"
      data-app-id={props.appId ?? ""}
      data-uri={props.uiResourceUri}
    />
  ),
  McpToolOutput: null,
}));

vi.mock("@/components/chat/tool-error-logs-button", () => ({
  ToolErrorLogsButton: () => null,
}));

vi.mock("@/components/chat/knowledge-graph-citations", () => ({
  hasKnowledgeBaseToolCall: mockHasKnowledgeBaseToolCall,
  KnowledgeGraphCitations: () => <div data-testid="knowledge-citations" />,
}));

vi.mock("@/lib/auth/auth.query");

vi.mock("@/lib/agent.query", () => ({
  useProfile: () => ({ data: { tools: mockIconSources.agentTools } }),
}));

vi.mock("@/lib/chat/chat.query", () => ({
  useCancelChatMcpTask: () => ({ mutateAsync: vi.fn() }),
  // Read once for the whole transcript, to decide whether an attachment chip
  // offers "Save to knowledge". An ordinary (unencrypted) chat here.
  useConversation: () => ({ data: { encryptedChat: false } }),
}));

vi.mock("@/lib/chat/chat-message.query", () => ({
  useUpdateChatMessage: () => ({
    mutateAsync: vi.fn(),
  }),
}));

vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useMcpCatalogCredentialPreflight: () => ({ data: [] }),
}));

vi.mock("@/lib/mcp/mcp-registry.query", () => ({
  useMcpCatalogDirectory: () => ({ data: mockIconSources.catalogItems }),
}));

const { mockUseMcpInstallOrchestrator } = vi.hoisted(() => ({
  mockUseMcpInstallOrchestrator: vi.fn((_options?: { enabled?: boolean }) => ({
    triggerInstallByCatalogId: vi.fn(),
    triggerReauthByCatalogIdAndServerId: vi.fn(),
    connectedCatalogIds: new Set<string>(),
  })),
}));

vi.mock("@/lib/mcp/use-mcp-install-orchestrator", () => ({
  useMcpInstallOrchestrator: mockUseMcpInstallOrchestrator,
}));

vi.mock("@/lib/organization.query");

vi.mock("@/lib/hooks/use-app-name");

vi.mock("@/lib/chat/global-chat.context", () => ({
  useChatSessionSnapshot: () => mockChatSession.current,
}));

vi.mock("@/lib/mcp/archestra-mcp-server", () => ({
  useArchestraMcpIdentity: () => ({
    getToolName: (shortName: string) => `sparky__${shortName}`,
    getToolShortName: (toolName: string) =>
      toolName.startsWith("sparky__") ? toolName.replace("sparky__", "") : null,
    isToolName: (toolName: string) => toolName.startsWith("sparky__"),
  }),
}));

import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useAppIconLogo } from "@/lib/hooks/use-app-name";
import { nextPages } from "@/lib/next-pages";
import { useOrganization } from "@/lib/organization.query";
import { ChatMessages } from "./chat-messages";

describe("WorkLine in a chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useSession).mockReturnValue({
      data: { user: { name: "Joey" } },
    } as ReturnType<typeof useSession>);
    vi.mocked(useOrganization).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useAppIconLogo).mockReturnValue("/custom-logo.png");
    mockHasKnowledgeBaseToolCall.mockReturnValue(false);
    mockChatSession.current = null;
    mockIconSources.agentTools = [];
    mockIconSources.catalogItems = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const thinking = (text: string) => ({ type: "reasoning", text });
  const say = (text: string) => ({ type: "text", text });
  const search = (toolCallId: string, more: object = {}) => ({
    type: "tool-google__search",
    toolCallId,
    state: "output-available",
    input: { q: toolCallId },
    output: "sunny",
    ...more,
  });
  const chat = (
    parts: unknown[],
    props: Partial<React.ComponentProps<typeof ChatMessages>> = {},
  ) => (
    <ChatMessages
      conversationId="conv-1"
      agentId="agent-1"
      messages={
        [{ id: "assistant-1", role: "assistant", parts }] as UIMessage[]
      }
      status="ready"
      {...props}
    />
  );

  it("shows nothing for redacted thinking", () => {
    render(chat([thinking(""), thinking("   "), say("the answer")]));

    expect(workLines()).toEqual([]);
    expect(screen.getByText("the answer")).toBeInTheDocument();
  });

  it("folds thinking and tool calls into one line that opens to both", () => {
    render(
      chat([
        thinking("first pass"),
        search("c1"),
        thinking("second pass"),
        search("c2"),
        say("It is sunny."),
      ]),
    );

    expect(workLines()).toEqual(["Made 2 tool calls"]);
    expect(screen.queryByText(/first pass/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "search" }),
    ).not.toBeInTheDocument();

    openWorkLines();
    expect(screen.getAllByRole("button", { name: "search" })).toHaveLength(2);
    expect(steps()).toEqual([
      "Thought",
      "Searchq: c1",
      "Thought",
      "Searchq: c2",
    ]);
    fireEvent.click(screen.getAllByRole("button", { name: /^Thought/ })[1]);
    expect(screen.getByText("second pass")).toBeInTheDocument();
    expect(screen.queryByText("first pass")).not.toBeInTheDocument();
  });

  it("opens a line with only thinking straight to the text", () => {
    render(chat([thinking("weighing the options"), say("Done.")]));

    fireEvent.click(screen.getByRole("button", { name: "Thought" }));
    expect(screen.getByText("weighing the options")).toBeInTheDocument();
  });

  it("starts a new line after narration", () => {
    render(
      chat([
        thinking("first pass"),
        say("Here are the tasks."),
        search("c1"),
        say("Done."),
      ]),
    );

    expect(workLines()).toEqual(["Thought", "Made 1 tool call"]);
  });

  it("counts up while the agent works and settles with the time it took", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(chat([], { status: "submitted" }));
      rerender(chat([thinking("hm")], { status: "streaming" }));
      expect(workLines()).toEqual(["Thinking"]);

      act(() => vi.advanceTimersByTime(3000));
      rerender(
        chat(
          [
            thinking("hm"),
            search("c1", { state: "input-available", output: undefined }),
          ],
          { status: "streaming" },
        ),
      );
      expect(workLines()).toEqual(["Working, 1 tool call so far"]);

      act(() => vi.advanceTimersByTime(6000));
      rerender(
        chat([thinking("hm"), search("c1"), say("Sunny")], {
          status: "streaming",
        }),
      );
      expect(workLines()).toEqual(["Made 1 tool call in 9 seconds"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives no time for work that was under way when the chat opened", () => {
    const { rerender } = render(chat([search("c1")], { status: "streaming" }));
    rerender(chat([search("c1"), say("Sunny")]));

    expect(workLines()).toEqual(["Made 1 tool call"]);
  });

  it("says what failed and where a stopped turn ended", () => {
    const { rerender } = render(
      chat([
        search("c1", {
          state: "output-error",
          output: undefined,
          errorText: "boom",
        }),
        search("c2"),
        say("Done."),
      ]),
    );
    expect(workLines()).toEqual(["Made 2 tool calls1 failed"]);

    rerender(
      chat([
        search("c1"),
        search("c2", { state: "input-available", output: undefined }),
      ]),
    );
    expect(workLines()).toEqual(["Stopped after 2 tool calls"]);
  });

  it("keeps an app on screen while its line is closed", () => {
    render(
      chat([
        {
          type: "tool-charts__render",
          toolCallId: "call_2",
          state: "output-available",
          input: {},
          output: { _meta: { ui: { resourceUri: "ui://chart" } } },
        },
        search("c1"),
      ]),
    );

    expect(screen.getByTestId("mcp-app-pill")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-app-section")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "search" }),
    ).not.toBeInTheDocument();
  });

  it("counts a call announced before its part on the line it joins", () => {
    render(
      chat([search("c1")], {
        status: "streaming",
        optimisticToolCalls: [
          { toolCallId: "c2", toolName: "google__search", input: {} },
        ],
      }),
    );

    expect(workLines()).toEqual(["Working, 2 tool calls so far"]);
  });

  it("opens a call's card under its own step", () => {
    render(chat([search("c1"), search("c2")]));
    openWorkLines();

    const [first] = screen.getAllByRole("button", { name: "search" });
    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(first.parentElement).toHaveTextContent("tool-google__search");
  });

  it("lists many calls to one tool in a row as one step that opens to each", () => {
    render(
      chat([
        search("c1"),
        search("c2", {
          state: "output-error",
          output: undefined,
          errorText: "boom",
        }),
        search("c3"),
      ]),
    );
    openWorkLines();
    expect(steps()).toEqual(["Search, 3 times1 failed"]);

    fireEvent.click(screen.getByRole("button", { name: /3 times/ }));
    expect(steps()).toEqual([
      "Search, 3 times1 failed",
      "q: c1",
      "q: c2Failed",
      "q: c3",
    ]);
  });

  it("names a loaded skill, and the tool behind a run_tool dispatch", () => {
    render(
      chat([
        {
          type: "tool-sparky__load_skill",
          toolCallId: "s1",
          state: "output-available",
          input: { name: "Build App" },
          output: "ok",
        },
        {
          type: "tool-sparky__run_tool",
          toolCallId: "r1",
          state: "output-available",
          input: {
            tool_name: "tracker__archive_goal",
            tool_args: { id: "G-40", include_tasks: true },
          },
          output: "ok",
        },
      ]),
    );
    expect(workLines()).toEqual(["Made 2 tool callsBuild App"]);
    openWorkLines();
    // Open, the steps name the skill, so the line itself no longer does.
    expect(workLines()).toEqual(["Made 2 tool calls"]);
    expect(steps()).toEqual([
      "Load skill Build App",
      "Archive goalid: G-40, include_tasks: true",
    ]);
  });

  it.each([
    ["sparky__execute_remedy_plan", true],
    ["sparky__get_guardrails_policy", true],
    ["sparky__run_openappa_policy_tests", true],
    ["sparky__list_agents", false],
    ["tracker__get_guardrails_policy", false],
  ])("marks %s as a Guardrails tool: %s", (toolName, isMarked) => {
    render(
      chat([
        {
          type: `tool-${toolName}`,
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: "ok",
        },
      ]),
    );
    const marks = () => document.querySelectorAll("svg.lucide-open-appa");
    expect(marks()).toHaveLength(isMarked ? 1 : 0);
    openWorkLines();
    expect(marks()).toHaveLength(isMarked ? 1 : 0);
  });

  it("keeps a call that waits for approval on screen while its line is closed", () => {
    render(
      chat(
        [
          search("c1", {
            state: "approval-requested",
            output: undefined,
            approval: { id: "a1" },
          }),
        ],
        { onToolApprovalResponse: vi.fn() },
      ),
    );
    expect(workLines()).toEqual(["Waiting for your approval"]);
    expect(screen.getByRole("button", { name: "Approve" })).toBeVisible();

    openWorkLines();
    expect(steps()).toEqual(["Searchq: c1Needs approval"]);
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(1);
  });

  describe("a Guardrails approval", () => {
    const review = (more: object = {}) => ({
      id: "review-1",
      conversationId: "conv-1",
      toolCallId: "ask-1",
      toolName: "sparky__execute_remedy_plan",
      mode: "form",
      kind: "openappa_review",
      message: "Review the file deletion.",
      reviewedTool: "github__delete_file",
      reviewedArguments: JSON.stringify({ path: "README.md" }),
      reviewedCoverage: ["Later deletions in this chat"],
      requestedSchema: {
        type: "object",
        properties: { action: { type: "string", enum: ["approve", "deny"] } },
        required: ["action"],
      },
      ...more,
    });
    const asking = {
      type: "tool-sparky__execute_remedy_plan",
      toolCallId: "ask-1",
      state: "input-available",
      input: { offer_id: "offer-1" },
    };
    const ask = (requests: unknown[], resolve = vi.fn(async () => true)) => {
      mockChatSession.current = {
        earlyToolUiStarts: {},
        contextCompaction: undefined,
        pendingMcpElicitations: requests,
        mcpTasks: {},
        resolveMcpElicitation: resolve,
        sendMessage: vi.fn(),
      };
      return resolve;
    };

    it("shows the call it is about, waiting like any other call", async () => {
      const resolve = ask([review()]);
      render(chat([asking], { status: "streaming" }));

      expect(workLines()).toEqual(["Waiting for your approval"]);
      expect(screen.getByText("tool-github__delete_file")).toBeVisible();
      expect(
        screen.getByRole("list", { name: "Approval consequences" }),
      ).toHaveTextContent("Later deletions in this chat");
      openWorkLines();
      expect(steps()).toEqual(["Delete filepath: README.mdNeeds approval"]);

      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      expect(resolve).toHaveBeenCalledExactlyOnceWith({
        id: "review-1",
        action: "accept",
        content: { action: "deny" },
      });
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      await act(async () => {});
    });

    it("can be answered again after the answer failed to send", async () => {
      ask(
        [review()],
        vi.fn(async () => false),
      );
      render(chat([asking], { status: "streaming" }));

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    });

    it("answers each of several approvals on its own", async () => {
      const resolve = ask([
        review(),
        // Raised by a call this chat does not show, such as a subagent's.
        review({ id: "review-2", toolCallId: "elsewhere" }),
      ]);
      render(chat([asking], { status: "streaming" }));

      expect(workLines()).toEqual(["Waiting for your approval"]);
      const approve = screen.getAllByRole("button", { name: "Approve" });
      expect(approve).toHaveLength(2);
      fireEvent.click(approve[1]);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: "review-2",
          content: { action: "approve" },
        }),
      );
      expect(approve[0]).toBeEnabled();
      await act(async () => {});
    });

    it("shows the review's own text when it names no tool", () => {
      ask([
        review({
          reviewedTool: undefined,
          reviewedArguments: undefined,
          reviewedCoverage: undefined,
        }),
      ]);
      render(chat([asking], { status: "streaming" }));

      expect(screen.getByText("Review the file deletion.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Approve" })).toBeVisible();
    });

    it("stays a question in the old design", () => {
      vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
      ask([review()]);
      render(chat([asking], { status: "streaming" }));

      expect(screen.getByRole("button", { name: "Deny" })).toBeVisible();
    });
  });

  it("shows circles and thinking blocks in the old design", () => {
    vi.spyOn(nextPages, "isOldDesign", "get").mockReturnValue(true);
    render(chat([thinking("hm"), search("c1")]));

    expect(workLines()).toEqual([]);
    expect(screen.getByRole("button", { name: "search" })).toBeVisible();
  });
});

// === Internal helpers ===

function lines() {
  return [...document.querySelectorAll('[data-slot="disclosure-line"]')];
}

function workLines() {
  return lines().map((line) => line.textContent);
}

function openWorkLines() {
  for (const line of lines()) fireEvent.click(line);
}

function steps() {
  return [...document.querySelectorAll('[data-slot="disclosure-step"]')].map(
    (step) => step.textContent,
  );
}
