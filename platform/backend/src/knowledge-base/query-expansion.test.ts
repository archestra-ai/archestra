import { createOpenAI } from "@ai-sdk/openai";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { useMswServer } from "@/test/msw";

const TEST_BASE_URL = "https://llm.test/v1";

const mockResolveRerankerConfig = vi.hoisted(() => vi.fn());
vi.mock("./kb-llm-client", () => ({
  resolveRerankerConfig: mockResolveRerankerConfig,
}));

vi.mock("./kb-interaction", () => ({
  withKbObservability: vi.fn().mockImplementation(({ callback }) => callback()),
  getProviderChatInteractionType: vi
    .fn()
    .mockReturnValue("openai:chatCompletions"),
}));

import { withKbObservability } from "./kb-interaction";
import { expandQuery } from "./query-expansion";

let server: ReturnType<typeof useMswServer>;

const MOCK_RERANKER_CONFIG = {
  kind: "llm" as const,
  llmModel: createOpenAI({
    baseURL: TEST_BASE_URL,
    apiKey: "test-key",
  }).chat("gpt-4o-mini"),
  modelName: "gpt-4o-mini",
  provider: "openai",
};

function chatCompletion(content: string) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

// expandQuery fires the semantic-rephrase and keyword-expansion calls in
// parallel, so the handler routes by system prompt instead of call order (the
// old sequential mockResolvedValueOnce ordering). Each side takes either the
// text the provider should return, or `{ fail: true }` for a non-retryable
// error (replaces the old rejected generateText mock).
function serveExpansion(opts: {
  semantic: string | { fail: true };
  keyword: string | { fail: true };
}) {
  server.use(
    http.post(`${TEST_BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        messages: Array<{ role: string; content: string }>;
      };
      const system =
        body.messages.find((m) => m.role === "system")?.content ?? "";
      const spec = system.includes("BM25") ? opts.keyword : opts.semantic;
      if (typeof spec !== "string") {
        return HttpResponse.json(
          { error: { message: "LLM error" } },
          { status: 400 },
        );
      }
      return chatCompletion(spec);
    }),
  );
}

describe("expandQuery", () => {
  server = useMswServer();

  it("returns single query when no reranker config", async () => {
    mockResolveRerankerConfig.mockResolvedValue(null);

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    expect(result).toEqual([
      { queryText: "test query", weight: 1.0, type: "semantic" },
    ]);
  });

  it("skips expansion when the reranker is a native rerank model", async () => {
    // A dedicated rerank-API model can only score documents, not generate
    // rephrasings — expansion degrades like an unconfigured reranker.
    mockResolveRerankerConfig.mockResolvedValue({
      kind: "native-rerank",
      apiKey: "azure-key",
      baseUrl: "https://my-resource.cognitiveservices.azure.com/openai/v1",
      modelName: "Cohere-rerank-v4.0-fast",
      provider: "azure",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    expect(result).toEqual([
      { queryText: "test query", weight: 1.0, type: "semantic" },
    ]);
  });

  it("returns expanded queries on success", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      semantic: "improved semantic query",
      keyword: "keyword one\nkeyword two\nkeyword three",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(5); // original + semantic + 3 keywords
    expect(result[0]).toEqual({
      queryText: "test query",
      weight: 0.5,
      type: "semantic",
    });
    expect(result[1]).toEqual({
      queryText: "improved semantic query",
      weight: 1.3,
      type: "semantic",
    });
    expect(result[2]).toEqual({
      queryText: "keyword one",
      weight: 1.0,
      type: "keyword",
    });
    expect(result[3]).toEqual({
      queryText: "keyword two",
      weight: 1.0,
      type: "keyword",
    });
    expect(result[4]).toEqual({
      queryText: "keyword three",
      weight: 1.0,
      type: "keyword",
    });
  });

  it("deduplicates queries case-insensitively and sums weights", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      // Semantic rephrase returns same as original (case-insensitive)
      semantic: "Test Query",
      // Keywords include a duplicate
      keyword: "unique keyword\ntest query",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    // "test query" appears 3 times (original 0.5 + semantic 1.3 + keyword 1.0 = 2.8)
    const testQueryEntry = result.find(
      (q) => q.queryText.toLowerCase() === "test query",
    );
    expect(testQueryEntry?.weight).toBeCloseTo(2.8);

    const uniqueKeyword = result.find((q) => q.queryText === "unique keyword");
    expect(uniqueKeyword).toBeDefined();
    expect(uniqueKeyword?.weight).toBe(1.0);
  });

  it("handles semantic rephrase failure gracefully", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      // Semantic rephrase fails
      semantic: { fail: true },
      // Keywords succeed
      keyword: "keyword one\nkeyword two",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    // original + 2 keywords (no semantic rephrase)
    expect(result).toHaveLength(3);
    expect(result[0].queryText).toBe("test query");
    expect(result[0].weight).toBe(0.5);
  });

  it("handles keyword expansion failure gracefully", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      // Semantic rephrase succeeds
      semantic: "rephrased query",
      // Keywords fail
      keyword: { fail: true },
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    // original + semantic rephrase (no keywords)
    expect(result).toHaveLength(2);
    expect(result[0].queryText).toBe("test query");
    expect(result[1].queryText).toBe("rephrased query");
  });

  it("caps keyword queries at 3", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      semantic: "rephrased",
      keyword: "kw1\nkw2\nkw3\nkw4\nkw5",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    const keywords = result.filter((q) => q.type === "keyword");
    expect(keywords).toHaveLength(3);
  });

  it("handles empty semantic rephrase response", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      semantic: "",
      keyword: "keyword one",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    // original + 1 keyword (empty semantic response ignored)
    expect(result).toHaveLength(2);
    expect(result[0].queryText).toBe("test query");
    expect(result[1].queryText).toBe("keyword one");
  });

  it("filters empty lines from keyword response", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);

    serveExpansion({
      semantic: "rephrased",
      keyword: "kw1\n\n  \nkw2\n",
    });

    const { queries: result } = await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
    });

    const keywords = result.filter((q) => q.type === "keyword");
    expect(keywords).toHaveLength(2);
    expect(keywords[0].queryText).toBe("kw1");
    expect(keywords[1].queryText).toBe("kw2");
  });

  describe("relative dates", () => {
    // Captures what the keyword call sends, while answering like the model.
    function captureKeywordPrompt(keyword: string) {
      const captured = { system: "", user: "" };
      server.use(
        http.post(`${TEST_BASE_URL}/chat/completions`, async ({ request }) => {
          const body = (await request.json()) as {
            messages: Array<{ role: string; content: string }>;
          };
          const system =
            body.messages.find((m) => m.role === "system")?.content ?? "";
          if (!system.includes("BM25")) return chatCompletion("rephrased");
          captured.system = system;
          captured.user =
            body.messages.find((m) => m.role === "user")?.content ?? "";
          return chatCompletion(keyword);
        }),
      );
      return captured;
    }

    it("fills the recency examples from the real date, across a year boundary", async () => {
      mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2027-01-01T03:00:00Z"));
      const captured = captureKeywordPrompt("standup notes");

      await expandQuery({
        queryText: "notes from our latest standup",
        organizationId: "org-1",
      });

      expect(captured.system).toContain("The current date is 2027-01-01.");
      expect(captured.user).toContain("(2027-01-01)");
      expect(captured.user).toContain('"standup notes 2027-01"');
      expect(captured.user).toContain('"standup notes January 2027"');
      expect(captured.user).toContain('"incident report 2026-12-31"');
      expect(captured.user).not.toMatch(/\{[a-z_]+\}/);
      expect(captured.user).toContain("notes from our latest standup");
    });

    it("passes a query that contains placeholder text through unchanged", async () => {
      mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
      const captured = captureKeywordPrompt("template");

      await expandQuery({
        queryText: "where is {yesterday} used in templates",
        organizationId: "org-1",
      });

      expect(captured.user).toContain("where is {yesterday} used in templates");
    });

    it("keeps the undated query when the model returns only dated keywords", async () => {
      mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
      captureKeywordPrompt(
        "standup notes 2026-12\nstandup notes December 2026\nstandup 2026-12-07\nstandup 2026-12-06",
      );

      const { queries: result } = await expandQuery({
        queryText: "notes from our latest standup",
        organizationId: "org-1",
      });

      expect(result[0]).toEqual({
        queryText: "notes from our latest standup",
        weight: 0.5,
        type: "semantic",
      });
      expect(
        result.filter((q) => q.type === "keyword").map((q) => q.queryText),
      ).toEqual([
        "standup notes 2026-12",
        "standup notes December 2026",
        "standup 2026-12-07",
      ]);
    });
  });

  describe("latest-item intent", () => {
    it("flags the query and keeps the marker out of the keyword queries", async () => {
      mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
      // Models decorate lines, and the marker must not take a keyword slot
      // even when it comes first and there are three keyword lines after it.
      serveExpansion({
        semantic: "last daily meeting",
        keyword:
          "**LATEST**\ndaily meeting\ndaily meeting 2026-12\ndaily meeting December 2026",
      });

      const { queries, wantsLatest } = await expandQuery({
        queryText: "what was our last daily meeting about",
        organizationId: "org-1",
      });

      expect(wantsLatest).toBe(true);
      expect(
        queries.filter((q) => q.type === "keyword").map((q) => q.queryText),
      ).toEqual([
        "daily meeting",
        "daily meeting 2026-12",
        "daily meeting December 2026",
      ]);
    });

    it("is not flagged when the model adds no marker", async () => {
      mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
      serveExpansion({
        semantic: "last resort database restore",
        keyword: "database restore\nlast resort recovery",
      });

      const { wantsLatest } = await expandQuery({
        queryText: "the last resort for restoring the database",
        organizationId: "org-1",
      });

      expect(wantsLatest).toBe(false);
    });
  });

  it("tags both expansion calls with the connector the query was scoped to", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
    vi.mocked(withKbObservability).mockClear();
    const connectorId = "7d4e2a10-5c3b-4f8e-9a1d-6b2c8e4f0a95";

    serveExpansion({ semantic: "rephrased", keyword: "kw1" });

    await expandQuery({
      queryText: "test query",
      organizationId: "org-1",
      connectorId,
    });

    const sources = vi
      .mocked(withKbObservability)
      .mock.calls.map(([params]) => [params.source, params.connectorId]);
    expect(sources).toEqual([
      ["knowledge:query-expansion", connectorId],
      ["knowledge:query-expansion", connectorId],
    ]);
  });

  it("leaves both expansion calls unattributed when the query spans several connectors", async () => {
    mockResolveRerankerConfig.mockResolvedValue(MOCK_RERANKER_CONFIG);
    vi.mocked(withKbObservability).mockClear();

    serveExpansion({ semantic: "rephrased", keyword: "kw1" });

    await expandQuery({ queryText: "test query", organizationId: "org-1" });

    for (const [params] of vi.mocked(withKbObservability).mock.calls) {
      expect(params.connectorId).toBeNull();
    }
  });
});
