import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner");

const getInteractionsMock = vi.hoisted(() => vi.fn());
const getUniqueUserIdsMock = vi.hoisted(() => vi.fn());
const getChatErrorsMock = vi.hoisted(() => vi.fn());
const getToolCallsMock = vi.hoisted(() => vi.fn());
const getConsultsMock = vi.hoisted(() => vi.fn());
const getLabelChangesMock = vi.hoisted(() => vi.fn());
const getYellsMock = vi.hoisted(() => vi.fn());
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getLlmProxyLogs: getInteractionsMock,
  getLlmProxyLogSessionChatErrors: getChatErrorsMock,
  getLlmProxyLogUserIds: getUniqueUserIdsMock,
  getMcpToolCalls: getToolCallsMock,
  getOpenappaExternalConsults: getConsultsMock,
  getOpenappaLabelChanges: getLabelChangesMock,
  getOpenAppaYells: getYellsMock,
}));

import {
  isSessionId,
  useExportSessionInteractions,
  useInteractionUserOptions,
} from "./interaction.query";

describe("useInteractionUserOptions freshness", () => {
  it("revalidates an open default picker and cached results when it is reopened", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 300_000 } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const initial = [{ id: "synthetic", name: "Before" }];
    const updated = [{ id: "synthetic", name: "After" }];
    client.setQueryData(["interactions", "userIds", "options", ""], initial);
    getUniqueUserIdsMock.mockResolvedValue({ data: updated });
    const picker = renderHook(
      ({ enabled }) => useInteractionUserOptions({ search: "", enabled }),
      { wrapper, initialProps: { enabled: false } },
    );
    try {
      getUniqueUserIdsMock.mockClear();
      picker.rerender({ enabled: true });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(picker.result.current.data).toEqual(updated);
      expect(getUniqueUserIdsMock).toHaveBeenCalledTimes(1);
      getUniqueUserIdsMock.mockResolvedValue({ data: initial });
      await act(() => vi.advanceTimersByTimeAsync(20_010));
      expect(picker.result.current.data).toEqual(initial);
      expect(getUniqueUserIdsMock).toHaveBeenCalledTimes(2);
      picker.rerender({ enabled: false });
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(getUniqueUserIdsMock).toHaveBeenCalledTimes(2);
      getUniqueUserIdsMock.mockResolvedValue({ data: updated });
      picker.rerender({ enabled: true });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(picker.result.current.data).toEqual(updated);
      expect(getUniqueUserIdsMock).toHaveBeenCalledTimes(3);
    } finally {
      picker.unmount();
      client.clear();
      vi.useRealTimers();
    }
  });
});

// The logs search box only filters by session ID (free-text content search was
// removed), so this predicate decides whether a typed term filters or is
// ignored. Pin the accepted shapes and the rejection of anything else.
describe("isSessionId", () => {
  const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("accepts a bare UUID", () => {
    expect(isSessionId(uuid)).toBe(true);
  });

  it("accepts a scheduled-<UUID> session ID", () => {
    expect(isSessionId(`scheduled-${uuid}`)).toBe(true);
  });

  it("accepts an OpenCode session ID", () => {
    expect(isSessionId("ses_f49a8a42cffe6WL2TufX4o2cqZ")).toBe(true);
    expect(isSessionId("ses_")).toBe(false);
    expect(isSessionId("ses_ report")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isSessionId(uuid.toUpperCase())).toBe(true);
  });

  it("rejects arbitrary free-text search terms", () => {
    expect(isSessionId("summarize the quarterly report")).toBe(false);
    expect(isSessionId("gpt-4o")).toBe(false);
    expect(isSessionId("")).toBe(false);
  });

  it("rejects partial or padded UUIDs", () => {
    expect(isSessionId(uuid.slice(0, 8))).toBe(false);
    expect(isSessionId(` ${uuid} `)).toBe(false);
    expect(isSessionId(`session ${uuid}`)).toBe(false);
    // Only the `scheduled-` prefix is allowed, not arbitrary prefixes.
    expect(isSessionId(`task-${uuid}`)).toBe(false);
  });
});

// The export must contain the whole session, not just the first page —
// support workflows share these files to diagnose guardrail decisions, and a
// silently truncated export would hide the interaction that matters.
describe("useExportSessionInteractions", () => {
  const sessionId = "0f8fad5b-d9cb-469f-a165-70867728950e";

  function makePage(params: {
    rows: { id: string; response?: unknown }[];
    total: number;
    hasNext: boolean;
  }) {
    return {
      data: {
        data: params.rows,
        pagination: {
          currentPage: 1,
          limit: 100,
          total: params.total,
          totalPages: Math.ceil(params.total / 100),
          hasNext: params.hasNext,
          hasPrev: false,
        },
      },
    };
  }

  function renderExportHook() {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    return renderHook(() => useExportSessionInteractions(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
  }

  beforeEach(() => {
    // Unspy DOM/URL prototype spies from the previous test — vi.spyOn on an
    // already-spied method returns the same mock, so calls would leak across
    // tests otherwise.
    vi.restoreAllMocks();
    getInteractionsMock.mockReset();
    getChatErrorsMock.mockReset();
    getChatErrorsMock.mockResolvedValue({ data: { chatErrors: [] } });
    for (const mock of [getToolCallsMock, getConsultsMock, getYellsMock]) {
      mock.mockReset();
      mock.mockResolvedValue({
        data: { data: [], pagination: { nextCursor: null } },
      });
    }
    getLabelChangesMock.mockReset();
    getLabelChangesMock.mockResolvedValue({ data: { data: [] } });
  });

  function captureDownload() {
    const captured: { json: string | null } = { json: null };
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => {
        captured.json = text;
      });
      return "blob:mock";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    return captured;
  }

  it("includes the tool calls and what Guardrails recorded for the session", async () => {
    getInteractionsMock.mockResolvedValueOnce(
      makePage({ rows: [{ id: "row-1" }], total: 1, hasNext: false }),
    );
    getToolCallsMock
      .mockResolvedValueOnce({
        data: { data: [{ id: "call-1" }], pagination: { nextCursor: "next" } },
      })
      .mockResolvedValueOnce({
        data: { data: [{ id: "call-2" }], pagination: { nextCursor: null } },
      });
    getConsultsMock.mockResolvedValue({
      data: { data: [{ id: "consult-1" }], pagination: { nextCursor: null } },
    });
    getLabelChangesMock.mockResolvedValue({
      data: { data: [{ id: "change-1", event: "tool_result" }] },
    });
    getYellsMock.mockResolvedValue({
      data: { data: [{ id: "yell-1" }], pagination: { nextCursor: null } },
    });
    const download = captureDownload();

    const { result } = renderExportHook();
    result.current.mutate({ sessionId });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getToolCallsMock).toHaveBeenNthCalledWith(2, {
      query: { sessionId, limit: 100, cursor: "next" },
    });
    expect(getYellsMock).toHaveBeenCalledWith({
      query: {
        status: "all",
        llmSessionId: sessionId,
        limit: 100,
        cursor: undefined,
      },
    });
    await waitFor(() => expect(download.json).not.toBeNull());
    const payload = JSON.parse(download.json ?? "{}");
    expect(payload.mcpToolCalls).toEqual([{ id: "call-1" }, { id: "call-2" }]);
    expect(payload.guardrails).toEqual({
      consults: [{ id: "consult-1" }],
      labelChanges: [{ id: "change-1", event: "tool_result" }],
      yells: [{ id: "yell-1" }],
    });
    expect(payload.notIncluded).toEqual([]);
  });

  it("still exports when a section is refused, and names what is missing", async () => {
    getInteractionsMock.mockResolvedValueOnce(
      makePage({ rows: [{ id: "row-1" }], total: 1, hasNext: false }),
    );
    getConsultsMock.mockResolvedValue({
      error: {
        error: { message: "Forbidden", type: "api_authorization_error" },
      },
    });
    const download = captureDownload();

    const { result } = renderExportHook();
    result.current.mutate({ sessionId });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await waitFor(() => expect(download.json).not.toBeNull());
    const payload = JSON.parse(download.json ?? "{}");
    expect(payload.interactionCount).toBe(1);
    expect(payload.guardrails.consults).toBeNull();
    expect(payload.guardrails.yells).toEqual([]);
    // The reason is the app's own wording for a refusal, not the API's.
    expect(payload.notIncluded).toEqual([
      { section: "guardrails.consults", reason: expect.any(String) },
    ]);
    expect(payload.notIncluded[0].reason).not.toBe("");
  });

  it("includes the errors the chat showed, which no request row carries", async () => {
    getInteractionsMock.mockResolvedValueOnce(
      makePage({ rows: [{ id: "row-1" }], total: 1, hasNext: false }),
    );
    const chatError = {
      id: "chat-error-1",
      conversationId: sessionId,
      createdAt: "2026-11-17T19:27:21.000Z",
      error: {
        code: "unknown",
        message: "Guardrails could not settle a withheld tool call",
        isRetryable: false,
      },
    };
    getChatErrorsMock.mockResolvedValue({ data: { chatErrors: [chatError] } });
    let downloadedJson: string | null = null;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => {
        downloadedJson = text;
      });
      return "blob:mock";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const { result } = renderExportHook();
    result.current.mutate({ sessionId });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getChatErrorsMock).toHaveBeenCalledWith({ path: { sessionId } });
    await waitFor(() => expect(downloadedJson).not.toBeNull());
    const payload = JSON.parse(downloadedJson ?? "{}");
    expect(payload.chatErrorCount).toBe(1);
    expect(payload.chatErrors).toEqual([chatError]);
  });

  it("pages through the whole session and downloads every interaction", async () => {
    getInteractionsMock
      .mockResolvedValueOnce(
        makePage({
          rows: [{ id: "row-1" }, { id: "row-2" }],
          total: 102,
          hasNext: true,
        }),
      )
      .mockResolvedValueOnce(
        makePage({
          rows: [
            {
              id: "row-3",
              response: { error: "Response review failed after usage arrived" },
            },
          ],
          total: 102,
          hasNext: false,
        }),
      );

    let downloadedJson: string | null = null;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => {
        downloadedJson = text;
      });
      return "blob:mock";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    const { result } = renderExportHook();
    result.current.mutate({ sessionId });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Both pages were fetched, in chronological order for a readable export.
    expect(getInteractionsMock).toHaveBeenCalledTimes(2);
    expect(getInteractionsMock).toHaveBeenNthCalledWith(1, {
      query: {
        sessionId,
        limit: 100,
        offset: 0,
        sortBy: "createdAt",
        sortDirection: "asc",
      },
    });
    expect(getInteractionsMock).toHaveBeenNthCalledWith(2, {
      query: {
        sessionId,
        limit: 100,
        offset: 100,
        sortBy: "createdAt",
        sortDirection: "asc",
      },
    });

    expect(clickSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(downloadedJson).not.toBeNull());
    const payload = JSON.parse(downloadedJson ?? "{}");
    expect(payload.sessionId).toBe(sessionId);
    expect(payload.interactionCount).toBe(3);
    expect(payload.interactions.map((i: { id: string }) => i.id)).toEqual([
      "row-1",
      "row-2",
      "row-3",
    ]);
    expect(payload.interactions[2].response).toEqual({
      error: "Response review failed after usage arrived",
    });
  });

  it("fails the mutation when a page fetch errors", async () => {
    getInteractionsMock.mockResolvedValueOnce({
      error: { error: { message: "boom", type: "api_error" } },
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    const { result } = renderExportHook();
    result.current.mutate({ sessionId });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
