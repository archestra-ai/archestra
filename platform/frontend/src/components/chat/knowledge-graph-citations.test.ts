// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  extractCitations,
  hasKnowledgeBaseToolCall,
} from "./knowledge-graph-citations";

describe("hasKnowledgeBaseToolCall", () => {
  it("returns true when a part has toolName ending with query_knowledge_sources", () => {
    const parts = [
      { type: "dynamic-tool", toolName: "archestra__query_knowledge_sources" },
    ];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(true);
  });

  it("returns true for legacy tool parts with type ending in query_knowledge_sources", () => {
    const parts = [{ type: "tool-archestra__query_knowledge_sources" }];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(true);
  });

  it("returns true when the KB query is dispatched through run_tool (Auto tool mode)", () => {
    const parts = [
      {
        type: "tool-archestra__run_tool",
        state: "output-available",
        input: {
          tool_name: "archestra__query_knowledge_sources",
          tool_args: { query: "rate limit" },
        },
      },
    ];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(true);
  });

  it("returns false when run_tool dispatched a different tool", () => {
    const parts = [
      {
        type: "tool-archestra__run_tool",
        state: "output-available",
        input: { tool_name: "archestra__list_projects", tool_args: {} },
      },
    ];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(false);
  });

  it("returns false for a run_tool part with no input", () => {
    const parts = [{ type: "tool-archestra__run_tool" }];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(false);
  });

  it("returns false when no knowledge base tool call exists", () => {
    const parts = [
      { type: "text" },
      { type: "dynamic-tool", toolName: "some_other_tool" },
    ];
    expect(hasKnowledgeBaseToolCall(parts)).toBe(false);
  });
});

describe("extractCitations", () => {
  const makeKbPart = (output: unknown) => ({
    type: "dynamic-tool",
    toolName: "archestra__query_knowledge_sources",
    state: "output-available" as const,
    output,
  });

  it("extracts citations from KB tool output", () => {
    const output = {
      results: [
        {
          citation: {
            title: "Doc Title",
            sourceUrl: "https://example.com/doc",
            connectorType: "confluence",
            documentId: "doc-1",
          },
        },
        {
          citation: {
            title: "Another Doc",
            sourceUrl: null,
            connectorType: null,
            documentId: "doc-2",
          },
        },
      ],
    };
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(2);
    expect(citations[0]).toEqual({
      title: "Doc Title",
      sourceUrl: "https://example.com/doc",
      connectorType: "confluence",
      documentId: "doc-1",
      sourceId: null,
    });
    expect(citations[1]).toEqual({
      title: "Another Doc",
      sourceUrl: null,
      connectorType: null,
      documentId: "doc-2",
      sourceId: null,
    });
  });

  it("deduplicates citations by documentId", () => {
    const output = {
      results: [
        {
          citation: {
            title: "Same Doc",
            sourceUrl: "https://example.com",
            connectorType: null,
            documentId: "doc-dup",
          },
        },
        {
          citation: {
            title: "Same Doc Copy",
            sourceUrl: "https://example.com/copy",
            connectorType: null,
            documentId: "doc-dup",
          },
        },
      ],
    };
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(1);
    expect(citations[0].documentId).toBe("doc-dup");
  });

  it("extracts citations from a run_tool-wrapped KB query (Auto tool mode)", () => {
    // Shape observed from a persisted Auto-mode conversation: the part is
    // named after the dispatcher, the real tool is in input.tool_name, and
    // the output carries the KB payload as a JSON string under `content`.
    const part = {
      type: "tool-archestra__run_tool",
      state: "output-available" as const,
      input: {
        tool_name: "archestra__query_knowledge_sources",
        tool_args: { query: "rate limit" },
      },
      output: {
        content: JSON.stringify({
          results: [
            {
              citation: {
                title: "Zephyr Billing API Reference",
                sourceUrl: "http://example.com/zephyr",
                connectorType: "web_crawler",
                documentId: "doc-run-tool",
              },
            },
          ],
        }),
      },
    };
    const citations = extractCitations([part]);
    expect(citations).toHaveLength(1);
    expect(citations[0]).toEqual({
      title: "Zephyr Billing API Reference",
      sourceUrl: "http://example.com/zephyr",
      connectorType: "web_crawler",
      documentId: "doc-run-tool",
      sourceId: null,
    });
  });

  it("does not extract citations from a run_tool part that dispatched another tool", () => {
    const part = {
      type: "tool-archestra__run_tool",
      state: "output-available" as const,
      input: { tool_name: "archestra__list_projects", tool_args: {} },
      output: { content: JSON.stringify({ results: [] }) },
    };
    expect(extractCitations([part])).toEqual([]);
  });

  it("ignores KB parts that are not in output-available state", () => {
    const part = {
      type: "dynamic-tool",
      toolName: "archestra__query_knowledge_sources",
      state: "input-available",
      output: undefined,
    };
    expect(extractCitations([part])).toEqual([]);
  });

  it("ignores parts with toolName that does not match KB suffix", () => {
    const part = {
      type: "dynamic-tool",
      toolName: "some_other_tool",
      state: "output-available",
      output: { results: [{ citation: { documentId: "d1", title: "T" } }] },
    };
    expect(extractCitations([part])).toEqual([]);
  });

  it("handles string output (JSON stringified)", () => {
    const output = JSON.stringify({
      results: [
        {
          citation: {
            title: "String Doc",
            sourceUrl: null,
            connectorType: null,
            documentId: "doc-str",
          },
        },
      ],
    });
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe("String Doc");
  });

  it("handles malformed output gracefully", () => {
    expect(extractCitations([makeKbPart("not-json")])).toEqual([]);
    expect(extractCitations([makeKbPart(null)])).toEqual([]);
    expect(extractCitations([makeKbPart({})])).toEqual([]);
    expect(extractCitations([makeKbPart({ results: "not-array" })])).toEqual(
      [],
    );
  });

  it("skips results without documentId", () => {
    const output = {
      results: [
        { citation: { title: "No ID" } },
        {
          citation: {
            title: "Has ID",
            documentId: "doc-valid",
            sourceUrl: null,
            connectorType: null,
          },
        },
      ],
    };
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(1);
    expect(citations[0].documentId).toBe("doc-valid");
  });

  it("defaults title to 'Untitled' when missing", () => {
    const output = {
      results: [{ citation: { documentId: "doc-no-title", sourceUrl: null } }],
    };
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe("Untitled");
  });

  it("extracts citations from legacy tool type parts", () => {
    const part = {
      type: "tool-archestra__query_knowledge_sources",
      state: "output-available" as const,
      output: {
        results: [
          {
            citation: {
              title: "Legacy Doc",
              sourceUrl: null,
              connectorType: null,
              documentId: "doc-legacy",
            },
          },
        ],
      },
    };
    const citations = extractCitations([part]);
    expect(citations).toHaveLength(1);
    expect(citations[0].documentId).toBe("doc-legacy");
  });

  it("extracts citations from MCP Gateway wrapped tool_result format", () => {
    const innerJson = JSON.stringify({
      results: [
        {
          content: "some content",
          citation: {
            title: "Wrapped Doc",
            sourceUrl: "https://example.com/wrapped",
            connectorType: "jira",
            documentId: "doc-wrapped",
          },
        },
      ],
    });
    const toolResult = `name: archestra__query_knowledge_sources\ncontent: "${innerJson.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    const output = { tool_result: toolResult };
    const citations = extractCitations([makeKbPart(output)]);
    expect(citations).toHaveLength(1);
    expect(citations[0]).toEqual({
      title: "Wrapped Doc",
      sourceUrl: "https://example.com/wrapped",
      connectorType: "jira",
      documentId: "doc-wrapped",
      sourceId: null,
    });
  });

  it("only returns citations from parts with output-available state, ignoring pending ones", () => {
    const pendingPart = {
      type: "dynamic-tool",
      toolName: "archestra__query_knowledge_sources",
      state: "call" as const,
      output: undefined,
    };
    const completedPart = {
      type: "dynamic-tool",
      toolName: "archestra__query_knowledge_sources",
      state: "output-available" as const,
      output: {
        results: [
          {
            citation: {
              title: "Completed Doc",
              sourceUrl: null,
              connectorType: null,
              documentId: "doc-completed",
            },
          },
        ],
      },
    };
    const citations = extractCitations([pendingPart, completedPart]);
    expect(citations).toHaveLength(1);
    expect(citations[0].documentId).toBe("doc-completed");
  });
});
