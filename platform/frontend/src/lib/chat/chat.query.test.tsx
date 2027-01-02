import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, test, vi } from "vitest";
import {
  conversationsQueryKey,
  SIDEBAR_CONVERSATION_LIMIT,
} from "@/lib/chat/conversations-query-key";
import { usePathname } from "@/lib/navigation";
import {
  clearPersistedQueryCache,
  restorePersistedQueryCache,
  startPersistingQueryCache,
  syncPersistedQueryCacheScope,
} from "@/lib/query-persistence";
import { handleApiError } from "@/lib/utils/api";
import {
  invalidateConversationFileQueries,
  mergeUpdatedConversationIntoCache,
  useClearChatErrors,
  useConversation,
  useConversationEnabledTools,
  useConversationFiles,
  useConversations,
  useConversationUpdatedCacheSync,
  useCreateConversation,
  useDeleteConversation,
  useGenerateConversationTitle,
  useHasPlaywrightMcpTools,
  useKeepViewedConversationRead,
  useMarkConversationRead,
  useOlderConversations,
  useRefreshConversationFilesAfterTurn,
  useResolveChatMcpElicitation,
  useStopChatStream,
  useUpdateConversation,
} from "./chat.query";

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getChatConversations: vi.fn(),
  getChatConversation: vi.fn(),
  getChatConversationFiles: vi.fn(),
  getConversationEnabledTools: vi.fn(),
  markChatConversationRead: vi.fn(),
  deleteChatConversation: vi.fn(),
  clearChatConversationErrors: vi.fn(),
  updateChatConversation: vi.fn(),
  createChatConversation: vi.fn(),
  generateChatConversationTitle: vi.fn(),
  stopChatStream: vi.fn(),
  resolveChatMcpElicitation: vi.fn(),
  getAgentTools: vi.fn(),
  getInternalMcpCatalogTools: vi.fn(),
  bulkAssignTools: vi.fn(),
}));

vi.mock("@/lib/navigation");

const wsHandlers: Record<string, (msg: unknown) => void> = {};
vi.mock("@/lib/websocket/websocket", () => ({
  default: {
    connect: vi.fn(),
    subscribe: (type: string, handler: (msg: unknown) => void) => {
      wsHandlers[type] = handler;
      return () => delete wsHandlers[type];
    },
  },
}));

vi.mock("@/lib/utils/api", async () => {
  const actual = await vi.importActual("@/lib/utils/api");
  return {
    ...actual,
    handleApiError: vi.fn(),
  };
});

const mockedHandleApiError = vi.mocked(handleApiError);

type ErrorResult = {
  data: undefined;
  error: unknown;
  response?: { status: number };
};
const errorResult = (status?: number): ErrorResult => ({
  data: undefined,
  error: { message: "boom" },
  response: status === undefined ? undefined : { status },
});

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe("useConversations", () => {
  it("brings the sidebar's list back from the refresh snapshot, but not a search", async () => {
    clearPersistedQueryCache();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const stop = startPersistingQueryCache(queryClient);
    const conversations = [makeConversation()];
    vi.mocked(archestraApiSdk.getChatConversations).mockResolvedValue({
      data: conversations,
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.getChatConversations>>);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const list = renderHook(() => useConversations({}), { wrapper });
    const search = renderHook(() => useConversations({ search: "x" }), {
      wrapper,
    });
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(search.result.current.isSuccess).toBe(true));
    syncPersistedQueryCacheScope(queryClient, "user-1:org-1");
    // The snapshot writer debounces.
    await new Promise((resolve) => setTimeout(resolve, 700));
    stop();

    const refreshed = new QueryClient();
    restorePersistedQueryCache(refreshed);

    expect(refreshed.getQueryData(conversationsQueryKey())).toEqual(
      JSON.parse(JSON.stringify(conversations)),
    );
    expect(
      refreshed.getQueryData(conversationsQueryKey({ search: "x" })),
    ).toBeUndefined();
    clearPersistedQueryCache();
  });

  it("keeps recent chats during a failed refresh and accepts a later empty list", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const conversations = [makeConversation()];
    queryClient.setQueryData(conversationsQueryKey(), conversations);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useConversations({}), { wrapper });
    expect(result.current.data).toEqual(conversations);
    expect(result.current.isRefetchError).toBe(false);
    vi.mocked(archestraApiSdk.getChatConversations).mockResolvedValue(
      errorResult(503) as Awaited<
        ReturnType<typeof archestraApiSdk.getChatConversations>
      >,
    );
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.isRefetchError).toBe(true));
    expect(result.current.data).toEqual(conversations);
    vi.mocked(archestraApiSdk.getChatConversations).mockResolvedValue({
      data: [],
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.getChatConversations>>);
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.isSuccess).toBe(true);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(archestraApiSdk.getChatConversations).mockResolvedValue({
      data: [makeConversation()],
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.getChatConversations>>);
  });

  it("does not fetch while disabled", () => {
    renderHook(() => useConversations({ enabled: false }), {
      wrapper: createWrapper(),
    });

    expect(archestraApiSdk.getChatConversations).not.toHaveBeenCalled();
  });

  it("fetches once it becomes enabled after starting disabled", async () => {
    // Regression: the search palette mounts permanently with enabled=false,
    // so a cached empty result must not stick once the palette opens.
    const { result, rerender } = renderHook(
      ({ enabled }) => useConversations({ enabled }),
      { wrapper: createWrapper(), initialProps: { enabled: false } },
    );

    expect(archestraApiSdk.getChatConversations).not.toHaveBeenCalled();

    rerender({ enabled: true });

    await waitFor(() => {
      expect(result.current.data).toHaveLength(1);
    });
    expect(archestraApiSdk.getChatConversations).toHaveBeenCalledTimes(1);
  });

  it("asks for the sidebar's recent page without artifacts, and searches without a limit", async () => {
    // The sidebar and the search palette never show a chat's document or
    // todo list, which can be hundreds of kilobytes per row.
    const { rerender } = renderHook(
      ({ search }) => useConversations({ search }),
      {
        wrapper: createWrapper(),
        initialProps: { search: undefined as string | undefined },
      },
    );
    await waitFor(() =>
      expect(archestraApiSdk.getChatConversations).toHaveBeenCalledWith({
        query: { includeArtifacts: false, limit: 50 },
      }),
    );

    rerender({ search: " budget " });
    await waitFor(() =>
      expect(archestraApiSdk.getChatConversations).toHaveBeenCalledWith({
        query: { includeArtifacts: false, search: "budget" },
      }),
    );
  });
});

test("polls a scheduled chat until its replay seed arrives, then stops polling", async () => {
  vi.useFakeTimers();
  const conversation = {
    ...makeConversation(),
    origin: "schedule_trigger" as const,
  };
  const seed = {
    id: "prompt-1",
    role: "user" as const,
    parts: [{ type: "text" as const, text: "Run the schedule" }],
  };
  const getConversation = vi.mocked(archestraApiSdk.getChatConversation);
  getConversation.mockReset();
  getConversation.mockResolvedValueOnce({
    data: conversation,
    error: undefined,
  } as Awaited<ReturnType<typeof getConversation>>);
  getConversation.mockResolvedValue({
    data: { ...conversation, messages: [seed] },
    error: undefined,
  } as Awaited<ReturnType<typeof getConversation>>);
  const { result, unmount } = renderHook(
    () => useConversation(conversation.id),
    { wrapper: createWrapper() },
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(result.current.data?.messages).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(result.current.data?.messages).toEqual([seed]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getConversation).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

test("stops polling a scheduled chat that never seeds after about two minutes", async () => {
  vi.useFakeTimers();
  const conversation = {
    ...makeConversation(),
    origin: "schedule_trigger" as const,
  };
  const getConversation = vi.mocked(archestraApiSdk.getChatConversation);
  getConversation.mockReset();
  getConversation.mockResolvedValue({
    data: conversation,
    error: undefined,
  } as Awaited<ReturnType<typeof getConversation>>);
  const { unmount } = renderHook(() => useConversation(conversation.id), {
    wrapper: createWrapper(),
  });
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    const calls = getConversation.mock.calls.length;
    // One poll a second, then nothing: the conversation_updated push takes over.
    expect(calls).toBeGreaterThan(100);
    expect(calls).toBeLessThanOrEqual(121);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(getConversation).toHaveBeenCalledTimes(calls);
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

test("does not poll a scheduled chat while the tab is hidden", async () => {
  vi.useFakeTimers();
  const conversation = {
    ...makeConversation(),
    origin: "schedule_trigger" as const,
  };
  const getConversation = vi.mocked(archestraApiSdk.getChatConversation);
  getConversation.mockReset();
  getConversation.mockResolvedValue({
    data: conversation,
    error: undefined,
  } as Awaited<ReturnType<typeof getConversation>>);
  const { unmount } = renderHook(() => useConversation(conversation.id), {
    wrapper: createWrapper(),
  });
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getConversation).toHaveBeenCalledTimes(1);
    focusManager.setFocused(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getConversation).toHaveBeenCalledTimes(1);
  } finally {
    focusManager.setFocused(undefined);
    unmount();
    vi.useRealTimers();
  }
});

describe("useOlderConversations", () => {
  const FIRST_PAGE = SIDEBAR_CONVERSATION_LIMIT;
  type Row = archestraApiTypes.GetChatConversationsResponses["200"][number];
  // Chat 0 is the newest; each is a minute older than the one before it.
  const history = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `chat-${index}`,
      title: `Chat ${index}`,
      pinnedAt: null,
      lastMessageAt: new Date(
        Date.UTC(2026, 0, 31) - index * 60_000,
      ).toISOString(),
    })) as unknown as Row[];

  /** Answers like the endpoint: the newest `limit` at or before `until`. */
  function serve(all: Row[]) {
    vi.mocked(archestraApiSdk.getChatConversations).mockImplementation((async ({
      query,
    }: {
      query: { until?: string; limit: number };
    }) => ({
      data: all
        .filter((c) => !query.until || c.lastMessageAt <= query.until)
        .slice(0, query.limit),
    })) as never);
  }

  function renderHistory(newest: Row[], enabled = true) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return renderHook(
      (props: { enabled: boolean }) =>
        useOlderConversations({ newest, ...props }),
      {
        initialProps: { enabled },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
  }

  beforeEach(() => vi.clearAllMocks());

  it("reaches every older chat once, then stops", async () => {
    const all = history(FIRST_PAGE + 105);
    serve(all);
    const { result } = renderHistory(all.slice(0, FIRST_PAGE));
    expect(result.current.data).toEqual([]);

    for (let page = 0; result.current.hasNextPage && page < 10; page++) {
      act(() => result.current.fetchNextPage());
      await waitFor(() =>
        expect(result.current.isFetchingNextPage).toBe(false),
      );
    }

    expect(result.current.data.map(({ id }) => id)).toEqual(
      all.slice(FIRST_PAGE).map(({ id }) => id),
    );
  });

  it("continues from the oldest unpinned chat, not from an old pinned one", async () => {
    const all = history(FIRST_PAGE + 35);
    serve(all);
    const oldPinned = {
      ...all[FIRST_PAGE + 34],
      pinnedAt: "2026-02-01T00:00:00.000Z",
    };
    const { result } = renderHistory([
      ...all.slice(0, FIRST_PAGE),
      oldPinned,
    ] as Row[]);

    act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.data).toHaveLength(34));
    expect(result.current.data[0].id).toBe(`chat-${FIRST_PAGE}`);
  });

  it("has nothing more to load when the first page holds every chat", () => {
    const { result } = renderHistory(history(8));
    expect(result.current.hasNextPage).toBe(false);
  });

  it("tries a failed page again", async () => {
    const all = history(FIRST_PAGE + 15);
    vi.mocked(archestraApiSdk.getChatConversations).mockResolvedValueOnce({
      error: { error: { message: "down", type: "api_internal_server_error" } },
    } as never);
    const { result } = renderHistory(all.slice(0, FIRST_PAGE));
    act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true));
    expect(result.current.hasNextPage).toBe(true);

    serve(all);
    act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.data).toHaveLength(15));
  });

  it("starts from the first page again after it was closed", async () => {
    const all = history(FIRST_PAGE + 35);
    serve(all);
    const { result, rerender } = renderHistory(all.slice(0, FIRST_PAGE));
    act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.data).toHaveLength(35));

    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(result.current.data).toEqual([]);
  });
});

describe("useConversation error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([400, 404])("suppresses the toast for status %i", async (status) => {
    vi.mocked(archestraApiSdk.getChatConversation).mockResolvedValue(
      errorResult(status) as Awaited<
        ReturnType<typeof archestraApiSdk.getChatConversation>
      >,
    );

    const { result } = renderHook(() => useConversation("c1"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.data).toBeNull());
    expect(mockedHandleApiError).not.toHaveBeenCalled();
  });

  it("toasts for non-400/404 errors and returns null", async () => {
    vi.mocked(archestraApiSdk.getChatConversation).mockResolvedValue(
      errorResult(500) as Awaited<
        ReturnType<typeof archestraApiSdk.getChatConversation>
      >,
    );

    const { result } = renderHook(() => useConversation("c1"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.data).toBeNull());
    expect(mockedHandleApiError).toHaveBeenCalledTimes(1);
  });
});

describe("useConversation caching", () => {
  it("serves a switch back within 30 s from the cache, and refetches after it", async () => {
    vi.clearAllMocks();
    const getConversation = vi.mocked(archestraApiSdk.getChatConversation);
    getConversation.mockReset();
    getConversation.mockResolvedValue({
      data: makeConversation(),
      error: undefined,
    } as Awaited<ReturnType<typeof getConversation>>);
    const wrapper = createWrapper();
    const mount = (options?: { refetchOnMount?: boolean }) =>
      renderHook(() => useConversation("conversation-1", options), {
        wrapper,
      });
    const start = new Date("2026-10-01T12:00:00.000Z").getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    try {
      const first = mount();
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
      first.unmount();

      vi.setSystemTime(start + 29_000);
      const back = mount();
      await act(async () => {});
      expect(back.result.current.data?.id).toBe("conversation-1");
      expect(getConversation).toHaveBeenCalledTimes(1);
      back.unmount();

      // Stale now. A reader that opts out of mount refetches does not fetch.
      vi.setSystemTime(start + 31_000);
      const reader = mount({ refetchOnMount: false });
      await act(async () => {});
      expect(getConversation).toHaveBeenCalledTimes(1);
      reader.unmount();

      const later = mount();
      await waitFor(() => expect(getConversation).toHaveBeenCalledTimes(2));
      later.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useConversationFiles error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([500, undefined])(
    "returns null silently on error (status %s)",
    async (status) => {
      vi.mocked(archestraApiSdk.getChatConversationFiles).mockResolvedValue(
        errorResult(status) as Awaited<
          ReturnType<typeof archestraApiSdk.getChatConversationFiles>
        >,
      );

      const { result } = renderHook(() => useConversationFiles("c1"), {
        wrapper: createWrapper(),
      });

      await waitFor(() => expect(result.current.data).toBeNull());
      expect(result.current.isError).toBe(false);
      expect(mockedHandleApiError).not.toHaveBeenCalled();
    },
  );
});

describe("useConversationEnabledTools status handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stays silent and returns null on a 404", async () => {
    vi.mocked(archestraApiSdk.getConversationEnabledTools).mockResolvedValue(
      errorResult(404) as Awaited<
        ReturnType<typeof archestraApiSdk.getConversationEnabledTools>
      >,
    );

    const { result } = renderHook(() => useConversationEnabledTools("c1"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.data).toBeNull());
    expect(mockedHandleApiError).not.toHaveBeenCalled();
  });

  it("toasts and returns null on a non-404 error", async () => {
    vi.mocked(archestraApiSdk.getConversationEnabledTools).mockResolvedValue(
      errorResult(500) as Awaited<
        ReturnType<typeof archestraApiSdk.getConversationEnabledTools>
      >,
    );

    const { result } = renderHook(() => useConversationEnabledTools("c1"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.data).toBeNull());
    expect(mockedHandleApiError).toHaveBeenCalledTimes(1);
  });
});

describe("mergeUpdatedConversationIntoCache", () => {
  test("applies implicit model, provider, and key changes from an agent switch", () => {
    const oldConversation = makeConversation();
    const updatedConversation = {
      ...oldConversation,
      agentId: "agent-b",
      agent: {
        id: "agent-b",
        name: "Agent B",
        systemPrompt: null,
        agentType: "agent",
        toolExposureMode: "full",
        llmApiKeyId: "key-anthropic",
      },
      modelId: "model-claude",
      chatApiKeyId: "key-anthropic",
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      {
        id: "conversation-1",
        agentId: "agent-b",
      },
    );

    expect(merged.agentId).toBe("agent-b");
    expect(merged.agent?.id).toBe("agent-b");
    expect(merged.modelId).toBe("model-claude");
    expect(merged.chatApiKeyId).toBe("key-anthropic");
  });

  test("applies a pool pick with its member, and a key pick that leaves it", () => {
    const oldConversation = makeConversation();
    const pooled = mergeUpdatedConversationIntoCache(
      oldConversation,
      {
        ...oldConversation,
        modelPoolId: "pool-1",
        modelId: "model-member",
        chatApiKeyId: "key-member",
      },
      { id: "conversation-1", modelPoolId: "pool-1" },
    );
    expect(pooled).toMatchObject({
      modelPoolId: "pool-1",
      modelId: "model-member",
      chatApiKeyId: "key-member",
    });

    const left = mergeUpdatedConversationIntoCache(
      pooled,
      { ...pooled, modelPoolId: null },
      { id: "conversation-1", chatApiKeyId: "key-member" },
    );
    expect(left.modelPoolId).toBeNull();
  });

  test("keeps unrelated fields stable for a model-only update", () => {
    const oldConversation = makeConversation();
    const updatedConversation = {
      ...oldConversation,
      modelId: "model-gpt41",
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      {
        id: "conversation-1",
        modelId: "model-gpt41",
      },
    );

    expect(merged.agentId).toBe("agent-a");
    expect(merged.chatApiKeyId).toBe("key-openai");
    expect(merged.modelId).toBe("model-gpt41");
  });

  test("leaves the reasoning depth to the composer", () => {
    // The composer owns what it displays, including clicks its write queue
    // coalesces away; echoing a response back here would flip the control to
    // whichever request answered last.
    const oldConversation = makeConversation();
    const updatedConversation = {
      ...oldConversation,
      thinkingEffort: "high",
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      { id: "conversation-1", thinkingEffort: "high" },
    );

    expect(merged.thinkingEffort).toBe("low");
  });

  test("a rename carries the cleared placeholder flag into the cache", () => {
    // Stale `true` here would make the chat look retitleable to the auto-title
    // gate for the rest of the session, undoing the rename the user just made.
    const oldConversation = { ...makeConversation(), titleIsPlaceholder: true };
    const updatedConversation = {
      ...oldConversation,
      title: "Q3 budget planning",
      titleIsPlaceholder: false,
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      { id: "conversation-1", title: "Q3 budget planning" },
    );

    expect(merged.title).toBe("Q3 budget planning");
    expect(merged.titleIsPlaceholder).toBe(false);
  });

  test("leaves the placeholder flag alone for a model-only update", () => {
    const oldConversation = { ...makeConversation(), titleIsPlaceholder: true };
    const updatedConversation = {
      ...oldConversation,
      modelId: "model-gpt41",
      titleIsPlaceholder: false,
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      { id: "conversation-1", modelId: "model-gpt41" },
    );

    expect(merged.titleIsPlaceholder).toBe(true);
  });

  test("applies a project change to the cached conversation", () => {
    const oldConversation = makeConversation();
    const updatedConversation = {
      ...oldConversation,
      projectId: "project-1",
    } satisfies archestraApiTypes.UpdateChatConversationResponses["200"];

    const merged = mergeUpdatedConversationIntoCache(
      oldConversation,
      updatedConversation,
      { id: "conversation-1", projectId: "project-1" },
    );

    expect(merged.projectId).toBe("project-1");
  });
});

describe("invalidateConversationFileQueries", () => {
  test("refreshes the project Files panel for a project chat", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateConversationFileQueries(queryClient, {
      conversationId: "c1",
      projectId: "p1",
    });

    expect(spy).toHaveBeenCalledWith({
      queryKey: ["conversation-files", "c1"],
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["conversation", "c1"] });
    // The fix: a file created in a project chat must mark the project's Files
    // list stale so navigating to the project view refetches it.
    expect(spy).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "files"],
    });
  });

  test("leaves project queries untouched for a non-project chat", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateConversationFileQueries(queryClient, {
      conversationId: "c1",
      projectId: null,
    });

    expect(spy).toHaveBeenCalledWith({
      queryKey: ["conversation-files", "c1"],
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["conversation", "c1"] });
    // Only the two conversation keys — no `["projects", …]` invalidation that
    // would refetch an unrelated project's files for a plain chat.
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

function makeConversation(): archestraApiTypes.GetChatConversationResponses["200"] {
  return {
    id: "conversation-1",
    userId: "user-1",
    organizationId: "org-1",
    agentId: "agent-a",
    chatApiKeyId: "key-openai",
    title: "Test",
    titleIsPlaceholder: false,
    thinkingEffort: "low",
    selectedModel: "gpt-4o",
    selectedProvider: "openai",
    modelId: null,
    modelPoolId: null,
    autoRouterId: null,
    hasCustomToolSelection: false,
    hooksDebugEnabled: false,
    todoList: null,
    artifact: null,
    projectId: null,
    origin: "user",
    encryptedChat: false,
    pinnedAt: null,
    lastMessageAt: "2026-03-17T00:00:00.000Z",
    createdAt: "2026-03-17T00:00:00.000Z",
    updatedAt: "2026-03-17T00:00:00.000Z",
    deletedAt: null,
    agent: {
      id: "agent-a",
      name: "Agent A",
      systemPrompt: null,
      agentType: "agent",
      toolExposureMode: "full",
      llmApiKeyId: "key-openai",
    },
    share: null,
    messages: [],
    chatErrors: [],
    compactions: [],
  };
}

describe("conversation read-state hooks", () => {
  const seededList = (...convs: Array<{ id: string; unread: boolean }>) =>
    convs.map((c) => ({ ...makeConversation(), id: c.id, unread: c.unread }));

  const renderWithSeed = <T,>(
    hook: () => T,
    seed: ReturnType<typeof seededList>,
  ) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Seeded fresh (staleTime > 0), so useConversations serves it without an
    // immediate refetch — the hooks read this directly.
    queryClient.setQueryData(conversationsQueryKey(), seed);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return { queryClient, ...renderHook(hook, { wrapper }) };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usePathname).mockReturnValue("/chat");
    for (const key of Object.keys(wsHandlers)) delete wsHandlers[key];
    vi.mocked(archestraApiSdk.markChatConversationRead).mockResolvedValue({
      data: { success: true },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.markChatConversationRead>>);
  });

  it("useMarkConversationRead optimistically clears unread in cached lists", async () => {
    const { queryClient, result } = renderWithSeed(
      () => useMarkConversationRead(),
      seededList({ id: "c1", unread: true }, { id: "c2", unread: true }),
    );

    act(() => {
      result.current.mutate({ id: "c1" });
    });

    const list = queryClient.getQueryData<
      Array<{ id: string; unread: boolean }>
    >(conversationsQueryKey());
    expect(list?.find((c) => c.id === "c1")?.unread).toBe(false);
    expect(list?.find((c) => c.id === "c2")?.unread).toBe(true);
    await waitFor(() =>
      expect(archestraApiSdk.markChatConversationRead).toHaveBeenCalledWith({
        path: { id: "c1" },
      }),
    );
  });

  it("useKeepViewedConversationRead marks the viewed unread conversation read", async () => {
    vi.mocked(usePathname).mockReturnValue("/chat/c1");
    renderWithSeed(
      () => useKeepViewedConversationRead(),
      seededList({ id: "c1", unread: true }),
    );

    await waitFor(() =>
      expect(archestraApiSdk.markChatConversationRead).toHaveBeenCalledWith({
        path: { id: "c1" },
      }),
    );
  });

  it("useKeepViewedConversationRead does not mark an already-read viewed conversation", async () => {
    vi.mocked(usePathname).mockReturnValue("/chat/c1");
    renderWithSeed(
      () => useKeepViewedConversationRead(),
      seededList({ id: "c1", unread: false }),
    );

    await Promise.resolve();
    expect(archestraApiSdk.markChatConversationRead).not.toHaveBeenCalled();
  });

  it("useKeepViewedConversationRead follows a list refresh without fetching the list itself", async () => {
    vi.mocked(usePathname).mockReturnValue("/chat/c1");
    const { queryClient } = renderWithSeed(
      () => useKeepViewedConversationRead(),
      seededList({ id: "c1", unread: false }),
    );
    await Promise.resolve();
    expect(archestraApiSdk.markChatConversationRead).not.toHaveBeenCalled();

    // A conversation_updated refresh lands while the chat is open.
    act(() => {
      queryClient.setQueryData(
        conversationsQueryKey(),
        seededList({ id: "c1", unread: true }),
      );
    });

    await waitFor(() =>
      expect(archestraApiSdk.markChatConversationRead).toHaveBeenCalledWith({
        path: { id: "c1" },
      }),
    );
    expect(archestraApiSdk.getChatConversations).not.toHaveBeenCalled();
  });

  it("useKeepViewedConversationRead does not mark read off a conversation route", async () => {
    vi.mocked(usePathname).mockReturnValue("/chat");
    renderWithSeed(
      () => useKeepViewedConversationRead(),
      seededList({ id: "c1", unread: true }),
    );

    await Promise.resolve();
    expect(archestraApiSdk.markChatConversationRead).not.toHaveBeenCalled();
  });

  it("useConversationUpdatedCacheSync invalidates conversations on a push", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    renderHook(() => useConversationUpdatedCacheSync(), { wrapper });

    expect(wsHandlers.conversation_updated).toBeDefined();
    act(() => {
      wsHandlers.conversation_updated({
        type: "conversation_updated",
        payload: { conversationId: "c1" },
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    // The open conversation is cached as fresh, so the push must mark it stale.
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["conversation", "c1"],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["conversation-files", "c1"],
    });
  });
});

describe("useRefreshConversationFilesAfterTurn", () => {
  function setup(initial: {
    conversationId?: string;
    projectId?: string | null;
    status: string;
  }) {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const hook = renderHook(
      (props: typeof initial) => useRefreshConversationFilesAfterTurn(props),
      { wrapper, initialProps: initial },
    );
    const refreshedFiles = () =>
      invalidateSpy.mock.calls.filter(
        ([filters]) => filters?.queryKey?.[0] === "conversation-files",
      ).length;
    return { ...hook, refreshedFiles, invalidateSpy };
  }

  test("does not refresh when a conversation opens or its project resolves", () => {
    const { rerender, refreshedFiles } = setup({
      conversationId: "c1",
      status: "ready",
    });
    rerender({ conversationId: "c1", projectId: "p1", status: "ready" });
    expect(refreshedFiles()).toBe(0);
  });

  test("does not refresh when switching to another conversation", () => {
    const { rerender, refreshedFiles } = setup({
      conversationId: "c1",
      status: "ready",
    });
    rerender({ conversationId: "c2", status: "ready" });
    expect(refreshedFiles()).toBe(0);
  });

  test("refreshes once when a turn ends, including the project's files", () => {
    const { rerender, refreshedFiles, invalidateSpy } = setup({
      conversationId: "c1",
      projectId: "p1",
      status: "ready",
    });
    rerender({ conversationId: "c1", projectId: "p1", status: "submitted" });
    rerender({ conversationId: "c1", projectId: "p1", status: "streaming" });
    expect(refreshedFiles()).toBe(0);

    rerender({ conversationId: "c1", projectId: "p1", status: "ready" });
    expect(refreshedFiles()).toBe(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "files"],
    });

    rerender({ conversationId: "c1", projectId: "p1", status: "ready" });
    expect(refreshedFiles()).toBe(1);
  });

  test("a turn that fails to start still refreshes when it settles", () => {
    const { rerender, refreshedFiles } = setup({
      conversationId: "c1",
      status: "ready",
    });
    rerender({ conversationId: "c1", status: "submitted" });
    rerender({ conversationId: "c1", status: "ready" });
    expect(refreshedFiles()).toBe(1);
  });
});

describe("useDeleteConversation project-list invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(archestraApiSdk.deleteChatConversation).mockResolvedValue({
      data: { success: true },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.deleteChatConversation>>);
  });

  const renderDelete = (conversation: {
    id: string;
    projectId: string | null;
  }) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(conversationsQueryKey(), [
      { ...makeConversation(), ...conversation },
    ]);
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return {
      invalidateSpy,
      ...renderHook(() => useDeleteConversation(), { wrapper }),
    };
  };

  it("invalidates the project's conversation list when a project chat is deleted", async () => {
    const { invalidateSpy, result } = renderDelete({
      id: "c1",
      projectId: "p1",
    });

    await act(async () => {
      await result.current.mutateAsync("c1");
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "conversations"],
    });
  });

  it("does not invalidate any project query for a non-project chat", async () => {
    const { invalidateSpy, result } = renderDelete({
      id: "c1",
      projectId: null,
    });

    await act(async () => {
      await result.current.mutateAsync("c1");
    });

    const touchedProjects = invalidateSpy.mock.calls.some(
      ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === "projects",
    );
    expect(touchedProjects).toBe(false);
  });
});

describe("useStopChatStream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([500, undefined])(
    "rejects a failed stop with status %s",
    async (status) => {
      vi.mocked(archestraApiSdk.stopChatStream).mockResolvedValue(
        errorResult(status) as Awaited<
          ReturnType<typeof archestraApiSdk.stopChatStream>
        >,
      );
      const { result } = renderHook(() => useStopChatStream(), {
        wrapper: createWrapper(),
      });

      await act(async () => {
        await expect(result.current.mutateAsync("c1")).rejects.toThrow("boom");
      });
      expect(mockedHandleApiError).toHaveBeenCalledWith({ message: "boom" });
    },
  );
});

describe("useResolveChatMcpElicitation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const answer = async () => {
    const { result } = renderHook(() => useResolveChatMcpElicitation(), {
      wrapper: createWrapper(),
    });
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.mutateAsync({
        id: "question-1",
        conversationId: "c1",
        action: "accept",
        content: { choice: "EU" },
      });
    });
    return outcome;
  };

  it("reports an answer the backend took", async () => {
    vi.mocked(archestraApiSdk.resolveChatMcpElicitation).mockResolvedValue({
      data: { success: true },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.resolveChatMcpElicitation>>);

    expect(await answer()).toBe("answered");
    expect(archestraApiSdk.resolveChatMcpElicitation).toHaveBeenCalledWith({
      path: { id: "question-1" },
      body: {
        conversationId: "c1",
        action: "accept",
        content: { choice: "EU" },
      },
    });
    expect(mockedHandleApiError).not.toHaveBeenCalled();
  });

  it("treats a 409 as a question no longer waiting, without an error toast", async () => {
    vi.mocked(archestraApiSdk.resolveChatMcpElicitation).mockResolvedValue(
      errorResult(409) as Awaited<
        ReturnType<typeof archestraApiSdk.resolveChatMcpElicitation>
      >,
    );

    expect(await answer()).toBe("stale");
    expect(mockedHandleApiError).not.toHaveBeenCalled();
  });

  it.each([500, undefined])(
    "reports any other failure (status %s) and keeps the question answerable",
    async (status) => {
      vi.mocked(archestraApiSdk.resolveChatMcpElicitation).mockResolvedValue(
        errorResult(status) as Awaited<
          ReturnType<typeof archestraApiSdk.resolveChatMcpElicitation>
        >,
      );

      expect(await answer()).toBe("failed");
      expect(mockedHandleApiError).toHaveBeenCalledWith({ message: "boom" });
    },
  );
});

describe("useClearChatErrors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderClear = (chatErrors: unknown[]) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["conversation", "c1"], { id: "c1", chatErrors });
    const cancelSpy = vi.spyOn(queryClient, "cancelQueries");
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return {
      queryClient,
      cancelSpy,
      invalidateSpy,
      ...renderHook(() => useClearChatErrors(), { wrapper }),
    };
  };

  const cachedChatErrors = (queryClient: QueryClient) =>
    queryClient.getQueryData<{ chatErrors: unknown[] }>(["conversation", "c1"])
      ?.chatErrors;

  it("optimistically drops the error rows and cancels in-flight refetches", async () => {
    vi.mocked(archestraApiSdk.clearChatConversationErrors).mockResolvedValue({
      data: { success: true },
      error: undefined,
    } as Awaited<
      ReturnType<typeof archestraApiSdk.clearChatConversationErrors>
    >);
    const { queryClient, cancelSpy, invalidateSpy, result } = renderClear([
      { id: "err-1", error: { message: "boom" } },
    ]);

    await act(async () => {
      await result.current.mutateAsync({ id: "c1" });
    });

    // Cancels the competing conversation refetch so it can't resurrect the rows.
    expect(cancelSpy).toHaveBeenCalledWith({
      queryKey: ["conversation", "c1"],
    });
    // The card is gone immediately and stays gone after the delete settles.
    expect(cachedChatErrors(queryClient)).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["conversation", "c1"],
    });
  });

  it("restores the error rows when the delete fails", async () => {
    const rows = [{ id: "err-1", error: { message: "boom" } }];
    vi.mocked(archestraApiSdk.clearChatConversationErrors).mockResolvedValue(
      errorResult(500) as Awaited<
        ReturnType<typeof archestraApiSdk.clearChatConversationErrors>
      >,
    );
    const { queryClient, result } = renderClear(rows);

    await act(async () => {
      await result.current.mutateAsync({ id: "c1" }).catch(() => {});
    });

    // The delete didn't take, so the user must still see the error.
    expect(cachedChatErrors(queryClient)).toEqual(rows);
  });
});

describe("conversation settings reach the wire", () => {
  // Both mutations rebuild the request body from an explicit field list, so a
  // new field is dropped silently unless it is added there. Type-checking does
  // not catch it: the extra property is accepted by the argument type.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends the effort when updating a conversation", async () => {
    vi.mocked(archestraApiSdk.updateChatConversation).mockResolvedValue({
      data: { ...makeConversation(), thinkingEffort: "high" },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.updateChatConversation>>);

    const { result } = renderHook(() => useUpdateConversation(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync({
        id: "c1",
        thinkingEffort: "high",
      });
    });

    expect(archestraApiSdk.updateChatConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ thinkingEffort: "high" }),
      }),
    );
  });

  it("sends a project assignment when updating a conversation", async () => {
    vi.mocked(archestraApiSdk.updateChatConversation).mockResolvedValue({
      data: { ...makeConversation(), projectId: "project-1" },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.updateChatConversation>>);

    const { result } = renderHook(() => useUpdateConversation(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync({
        id: "c1",
        projectId: "project-1",
      });
    });

    expect(archestraApiSdk.updateChatConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ projectId: "project-1" }),
      }),
    );
  });

  it.each(["project-1", null])(
    "refreshes only the relevant Project Recents when creating a chat in %s",
    async (projectId) => {
      const saved = { ...makeConversation(), projectId };
      vi.mocked(archestraApiSdk.createChatConversation).mockResolvedValue({
        data: saved,
        error: undefined,
      } as Awaited<ReturnType<typeof archestraApiSdk.createChatConversation>>);
      const queryClient = new QueryClient();
      const recents = ["projects", "project-1", "conversations"];
      const unrelatedRecents = ["projects", "project-2", "conversations"];
      queryClient.setQueryData(recents, []);
      queryClient.setQueryData(unrelatedRecents, []);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      );
      const { result } = renderHook(() => useCreateConversation(), { wrapper });

      await act(async () => {
        await result.current.mutateAsync({
          agentId: "agent-a",
          projectId: projectId ?? undefined,
        });
      });

      expect(queryClient.getQueryState(recents)?.isInvalidated).toBe(
        !!projectId,
      );
      expect(queryClient.getQueryState(unrelatedRecents)?.isInvalidated).toBe(
        false,
      );
    },
  );

  it("sends the effort when creating a conversation", async () => {
    vi.mocked(archestraApiSdk.createChatConversation).mockResolvedValue({
      data: { ...makeConversation(), thinkingEffort: "high" },
      error: undefined,
    } as Awaited<ReturnType<typeof archestraApiSdk.createChatConversation>>);

    const { result } = renderHook(() => useCreateConversation(), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await result.current.mutateAsync({
        agentId: "agent-a",
        thinkingEffort: "high",
      });
    });

    expect(archestraApiSdk.createChatConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ thinkingEffort: "high" }),
      }),
    );
  });
});

describe("useGenerateConversationTitle", () => {
  it("refreshes Recents for the project returned by the title mutation", async () => {
    const saved = {
      ...makeConversation(),
      projectId: "project-1",
      title: "Launch checklist",
    };
    vi.mocked(archestraApiSdk.generateChatConversationTitle).mockResolvedValue({
      data: saved,
      error: undefined,
    } as Awaited<
      ReturnType<typeof archestraApiSdk.generateChatConversationTitle>
    >);
    const queryClient = new QueryClient();
    const recents = ["projects", saved.projectId, "conversations"];
    const unrelatedRecents = ["projects", "project-2", "conversations"];
    queryClient.setQueryData(recents, [{ id: saved.id, title: null }]);
    queryClient.setQueryData(unrelatedRecents, []);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useGenerateConversationTitle(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync({ id: saved.id });
    });

    expect(queryClient.getQueryState(recents)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(unrelatedRecents)?.isInvalidated).toBe(
      false,
    );
  });
});

describe("useHasPlaywrightMcpTools tool assignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(archestraApiSdk.getAgentTools).mockResolvedValue({
      data: [],
      error: undefined,
    } as unknown as Awaited<ReturnType<typeof archestraApiSdk.getAgentTools>>);
  });

  const assign = async () => {
    const { result } = renderHook(() => useHasPlaywrightMcpTools("agent-1"), {
      wrapper: createWrapper(),
    });
    let rejection: unknown;
    await act(async () => {
      rejection = await result.current
        .assignToolsToAgent({ agentId: "agent-1" })
        .catch((error: unknown) => error);
    });
    return rejection;
  };

  it("rejects with the API's failure when the catalog lookup fails", async () => {
    vi.mocked(archestraApiSdk.getInternalMcpCatalogTools).mockResolvedValue(
      errorResult(500) as Awaited<
        ReturnType<typeof archestraApiSdk.getInternalMcpCatalogTools>
      >,
    );

    // Not "No Playwright tools found": the catalog was never read.
    expect(await assign()).toMatchObject({
      name: "ReportedApiError",
      message: "boom",
    });
    expect(archestraApiSdk.bulkAssignTools).not.toHaveBeenCalled();
    // Shown once, where it was thrown; onError does not show it again.
    expect(mockedHandleApiError).not.toHaveBeenCalled();
  });

  it("rejects when the assignment request fails", async () => {
    vi.mocked(archestraApiSdk.getInternalMcpCatalogTools).mockResolvedValue({
      data: [{ id: "tool-1" }],
      error: undefined,
    } as unknown as Awaited<
      ReturnType<typeof archestraApiSdk.getInternalMcpCatalogTools>
    >);
    vi.mocked(archestraApiSdk.bulkAssignTools).mockResolvedValue(
      errorResult(500) as Awaited<
        ReturnType<typeof archestraApiSdk.bulkAssignTools>
      >,
    );

    expect(await assign()).toMatchObject({
      name: "ReportedApiError",
      message: "boom",
    });
  });

  it("still says so when the catalog has no tools", async () => {
    vi.mocked(archestraApiSdk.getInternalMcpCatalogTools).mockResolvedValue({
      data: [],
      error: undefined,
    } as unknown as Awaited<
      ReturnType<typeof archestraApiSdk.getInternalMcpCatalogTools>
    >);

    expect(await assign()).toMatchObject({
      message: "No Playwright tools found",
    });
    expect(mockedHandleApiError).toHaveBeenCalledTimes(1);
  });
});
