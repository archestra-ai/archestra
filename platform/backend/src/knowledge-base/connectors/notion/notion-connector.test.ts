import { describe, expect, it, vi } from "vitest";
import type { ConnectorSyncBatch, ReadIngestedDocuments } from "@/types";
import { NotionConnector } from "./notion-connector";

// Helper to build a mock Notion page object
function makePage(
  id: string,
  title: string,
  opts?: { lastEditedTime?: string; url?: string; archived?: boolean },
) {
  return {
    object: "page",
    id,
    url: opts?.url ?? `https://www.notion.so/${id.replace(/-/g, "")}`,
    last_edited_time: opts?.lastEditedTime ?? "2024-01-15T10:00:00.000Z",
    created_time: "2024-01-01T00:00:00.000Z",
    archived: opts?.archived ?? false,
    properties: {
      title: {
        type: "title",
        title: [{ plain_text: title }],
      },
    },
  };
}

// Helper to build a mock search response
function makeSearchResponse(
  pages: ReturnType<typeof makePage>[],
  opts?: { hasMore?: boolean; nextCursor?: string },
) {
  return {
    ok: true,
    json: async () => ({
      object: "list",
      type: "page_or_data_source",
      results: pages,
      has_more: opts?.hasMore ?? false,
      next_cursor: opts?.nextCursor ?? null,
    }),
  } as unknown as Response;
}

// Helper to build a mock database query response
function makeDatabaseQueryResponse(
  pages: ReturnType<typeof makePage>[],
  opts?: { hasMore?: boolean; nextCursor?: string },
) {
  return {
    ok: true,
    json: async () => ({
      object: "list",
      results: pages,
      has_more: opts?.hasMore ?? false,
      next_cursor: opts?.nextCursor ?? null,
    }),
  } as unknown as Response;
}

// Helper to build a mock blocks response
function makeBlocksResponse(
  texts: string[] = [],
  opts?: { hasMore?: boolean },
) {
  return {
    ok: true,
    json: async () => ({
      object: "list",
      type: "block",
      block: {},
      results: texts.map((text) => ({
        object: "block",
        id: `block-${text.slice(0, 5)}`,
        type: "paragraph",
        has_children: false,
        paragraph: { rich_text: [{ plain_text: text }] },
      })),
      has_more: opts?.hasMore ?? false,
      next_cursor: null,
    }),
  } as unknown as Response;
}

// Helper to build a mock page fetch response
function makePageResponse(page: ReturnType<typeof makePage>) {
  return {
    ok: true,
    json: async () => page,
  } as unknown as Response;
}

const credentials = { apiToken: "secret_test-token" };

describe("NotionConnector", () => {
  describe("validateConfig", () => {
    it("accepts empty config (no databaseIds required)", async () => {
      const connector = new NotionConnector();
      const result = await connector.validateConfig({});
      expect(result.valid).toBe(true);
    });

    it("accepts config with databaseIds", async () => {
      const connector = new NotionConnector();
      const result = await connector.validateConfig({
        databaseIds: ["abc123", "def456"],
      });
      expect(result.valid).toBe(true);
    });

    it("accepts config with pageIds", async () => {
      const connector = new NotionConnector();
      const result = await connector.validateConfig({
        pageIds: ["page-id-1"],
      });
      expect(result.valid).toBe(true);
    });

    it("accepts config with batchSize", async () => {
      const connector = new NotionConnector();
      const result = await connector.validateConfig({ batchSize: 25 });
      expect(result.valid).toBe(true);
    });
  });

  describe("testConnection", () => {
    it("returns failure on non-OK response", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
      } as Response);

      const result = await connector.testConnection({
        config: {},
        credentials: { apiToken: "invalid-token" },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("401");
    });

    it("returns success on OK response", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ object: "user", id: "user-id" }),
      } as Response);

      const result = await connector.testConnection({
        config: {},
        credentials: { apiToken: "secret_valid-token" },
      });

      expect(result.success).toBe(true);
    });

    it("returns failure when fetch throws", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockRejectedValueOnce(new Error("Network error"));

      const result = await connector.testConnection({
        config: {},
        credentials: { apiToken: "secret_valid-token" },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("Network error");
    });
  });

  describe("sync — search mode (no IDs)", () => {
    it("yields a batch of documents from search results", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const pages = [
        makePage("page-1", "First Page"),
        makePage("page-2", "Second Page"),
      ];

      fetchMock.mockResolvedValueOnce(makeSearchResponse(pages));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Hello world"]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Some content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      expect(batches).toHaveLength(1);
      expect(batches[0].documents).toHaveLength(2);
      expect(batches[0].documents[0].id).toBe("page-1");
      expect(batches[0].documents[0].title).toBe("First Page");
      expect(batches[0].documents[0].content).toContain("Hello world");
      expect(batches[0].documents[1].id).toBe("page-2");
    });

    it("paginates through multiple search pages using cursor", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page1 = makePage("page-1", "Page One");
      const page2 = makePage("page-2", "Page Two");

      fetchMock.mockResolvedValueOnce(
        makeSearchResponse([page1], {
          hasMore: true,
          nextCursor: "cursor-abc",
        }),
      );
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content one"]));

      fetchMock.mockResolvedValueOnce(makeSearchResponse([page2]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content two"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      expect(batches).toHaveLength(2);
      expect(batches[0].hasMore).toBe(true);
      expect(batches[0].documents[0].id).toBe("page-1");
      expect(batches[1].hasMore).toBe(false);
      expect(batches[1].documents[0].id).toBe("page-2");
    });

    it("skips non-page and partial-page objects in search results", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          type: "page_or_data_source",
          object: "list",
          results: [
            makePage("page-1", "A Page"),
            { object: "database", id: "db-1" },
            { object: "page", id: "partial-page" }, // PartialPageObjectResponse — no properties
            makePage("page-2", "Another Page"),
          ],
          has_more: false,
          next_cursor: null,
        }),
      } as unknown as Response);
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      // Only full PageObjectResponse items with properties are included
      expect(batches[0].documents).toHaveLength(2);
      expect(batches[0].documents.every((d) => d.metadata.notionPageId)).toBe(
        true,
      );
    });

    it("post-filters unchanged pages when checkpoint is present", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      // lastSyncedAt is 2024-01-15T12:00:00Z, safety buffer subtracts 5 min
      // so effective cutoff is 2024-01-15T11:55:00Z
      const checkpoint = {
        type: "notion",
        lastSyncedAt: "2024-01-15T12:00:00.000Z",
      };

      const pages = [
        makePage("old-page", "Old", {
          lastEditedTime: "2024-01-10T00:00:00.000Z",
        }), // before cutoff — skip
        makePage("new-page", "New", {
          lastEditedTime: "2024-01-20T00:00:00.000Z",
        }), // after cutoff — process
      ];

      fetchMock.mockResolvedValueOnce(makeSearchResponse(pages));
      // only new-page should have its blocks fetched
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Fresh content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint,
      })) {
        batches.push(batch);
      }

      // old-page is skipped, only new-page returned
      expect(batches[0].documents).toHaveLength(1);
      expect(batches[0].documents[0].id).toBe("new-page");
      // checkpoint advances to last result's time (old-page), not just processed ones
      const cp = batches[0].checkpoint as Record<string, unknown>;
      expect(cp.lastSyncedAt).toBe("2024-01-20T00:00:00.000Z");
      // fetchWithRetry called exactly twice: search + one blocks call
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("skips page and continues sync when block content fetch fails", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const pages = [
        makePage("page-1", "Good Page"),
        makePage("page-2", "Bad Page"),
        makePage("page-3", "Another Good Page"),
      ];

      fetchMock.mockResolvedValueOnce(makeSearchResponse(pages));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Good content"]));
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => "Internal Server Error",
      } as unknown as Response);
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["More content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      // page-2 is skipped (block fetch failed), remaining pages still indexed
      expect(batches[0].documents).toHaveLength(2);
      expect(batches[0].documents[0].content).toContain("Good content");
      expect(batches[0].documents[1].content).toContain("More content");
      // page-2 failure recorded
      expect(batches[0].failures).toHaveLength(1);
      const failures = batches[0].failures ?? [];
      expect(failures[0]?.itemId).toBe("page-2");
    });

    it("throws when search endpoint returns error", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => "Internal Server Error",
      } as unknown as Response);

      const generator = connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      });
      await expect(generator.next()).rejects.toThrow("Notion search failed");
    });

    it("sets checkpoint lastSyncedAt from last result last_edited_time", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const pages = [
        makePage("page-1", "First", {
          lastEditedTime: "2024-01-10T00:00:00.000Z",
        }),
        makePage("page-2", "Second", {
          lastEditedTime: "2024-01-20T00:00:00.000Z",
        }),
      ];

      fetchMock.mockResolvedValueOnce(makeSearchResponse(pages));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      const cp = batches[0].checkpoint as Record<string, unknown>;
      expect(cp.type).toBe("notion");
      expect(cp.lastSyncedAt).toBe("2024-01-20T00:00:00.000Z");
    });

    it("preserves previous checkpoint when batch is empty", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockResolvedValueOnce(makeSearchResponse([]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: {
          type: "notion",
          lastSyncedAt: "2024-01-01T00:00:00.000Z",
        },
      })) {
        batches.push(batch);
      }

      const cp = batches[0].checkpoint as Record<string, unknown>;
      expect(cp.lastSyncedAt).toBe("2024-01-01T00:00:00.000Z");
    });

    it("builds correct sourceUrl from page url", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("abc-123", "My Page", {
        url: "https://www.notion.so/My-Page-abc123",
      });
      fetchMock.mockResolvedValueOnce(makeSearchResponse([page]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      expect(batches[0].documents[0].sourceUrl).toBe(
        "https://www.notion.so/My-Page-abc123",
      );
    });

    it("includes metadata in document", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("page-id-1", "Test", {
        lastEditedTime: "2024-03-01T08:00:00.000Z",
      });
      fetchMock.mockResolvedValueOnce(makeSearchResponse([page]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse([]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: {},
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      const metadata = batches[0].documents[0].metadata;
      expect(metadata.notionPageId).toBe("page-id-1");
      expect(metadata.lastEditedTime).toBe("2024-03-01T08:00:00.000Z");
      expect(metadata.archived).toBe(false);
    });
  });

  describe("sync — database mode (databaseIds provided)", () => {
    it("queries /databases/:id/query instead of /search", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("page-1", "DB Page");
      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([page]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["DB content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { databaseIds: ["db-abc"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      expect(batches[0].documents).toHaveLength(1);
      expect(batches[0].documents[0].content).toContain("DB content");

      // First call must be the database query endpoint, not /search
      const firstCallUrl = (fetchMock.mock.calls[0] as unknown[])[0] as string;
      expect(firstCallUrl).toContain("/databases/db-abc/query");
      expect(firstCallUrl).not.toContain("/search");
    });

    it("sends last_edited_time filter when checkpoint is present", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("page-1", "Changed Page", {
        lastEditedTime: "2024-02-01T00:00:00.000Z",
      });
      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([page]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["New content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { databaseIds: ["db-abc"] },
        credentials,
        checkpoint: {
          type: "notion",
          lastSyncedAt: "2024-01-15T12:00:00.000Z",
        },
      })) {
        batches.push(batch);
      }

      expect(batches[0].documents).toHaveLength(1);

      // Verify the request body includes the last_edited_time filter
      const requestBody = JSON.parse(
        (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1]
          .body,
      );
      expect(requestBody.filter).toBeDefined();
      expect(requestBody.filter.timestamp).toBe("last_edited_time");
      expect(requestBody.filter.last_edited_time.after).toBeDefined();
    });

    it("does not send filter on first sync (no checkpoint)", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([]));

      for await (const _ of connector.sync({
        config: { databaseIds: ["db-abc"] },
        credentials,
        checkpoint: null,
      })) {
        // consume
      }

      const requestBody = JSON.parse(
        (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1]
          .body,
      );
      expect(requestBody.filter).toBeUndefined();
    });

    it("syncs multiple databases in sequence", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const pageA = makePage("page-a", "DB A Page");
      const pageB = makePage("page-b", "DB B Page");

      // DB 1 query
      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([pageA]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content A"]));
      // DB 2 query
      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([pageB]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content B"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { databaseIds: ["db-1", "db-2"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      // One batch per database, then the batch that closes the pass.
      expect(batches.map((b) => b.hasMore)).toEqual([true, true, false]);
      expect(batches[0].documents[0].id).toBe("page-a");
      expect(batches[1].documents[0].id).toBe("page-b");

      const firstUrl = (fetchMock.mock.calls[0] as unknown[])[0] as string;
      const thirdUrl = (fetchMock.mock.calls[2] as unknown[])[0] as string;
      expect(firstUrl).toContain("/databases/db-1/query");
      expect(thirdUrl).toContain("/databases/db-2/query");
    });

    it("a continuation does not skip a database the interrupted run had not reached", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );
      fetchMock.mockResolvedValueOnce(
        makeDatabaseQueryResponse([
          makePage("page-a", "DB A Page", {
            lastEditedTime: "2026-06-01T00:00:00.000Z",
          }),
        ]),
      );
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content A"]));

      // Run 1 stops after db-1's batch (time budget or crash).
      const first = connector.sync({
        config: { databaseIds: ["db-1", "db-2"] },
        credentials,
        checkpoint: {
          type: "notion",
          lastSyncedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const db1Batch = (await first.next()).value as ConnectorSyncBatch;
      await first.return(undefined);
      expect(db1Batch.hasMore).toBe(true);

      fetchMock.mockReset();
      fetchMock.mockResolvedValue(makeDatabaseQueryResponse([]));
      for await (const _ of connector.sync({
        config: { databaseIds: ["db-1", "db-2"] },
        credentials,
        checkpoint: db1Batch.checkpoint,
      })) {
        // drain
      }

      const db2Query = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/databases/db-2/query"),
      );
      const body = JSON.parse(
        String((db2Query?.[1] as { body?: string } | undefined)?.body),
      );
      // db-2 is still read from the committed cursor, not from db-1's newest page.
      expect(
        new Date(body.filter.last_edited_time.after).getTime(),
      ).toBeLessThanOrEqual(new Date("2026-01-01T00:00:00.000Z").getTime());
    });

    it("paginates within a database using cursor", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page1 = makePage("page-1", "First");
      const page2 = makePage("page-2", "Second");

      fetchMock.mockResolvedValueOnce(
        makeDatabaseQueryResponse([page1], {
          hasMore: true,
          nextCursor: "cursor-xyz",
        }),
      );
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["First content"]));
      fetchMock.mockResolvedValueOnce(makeDatabaseQueryResponse([page2]));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Second content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { databaseIds: ["db-1"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      // Two pages, then the batch that closes the pass.
      expect(batches).toHaveLength(3);
      expect(batches[0].documents[0].id).toBe("page-1");
      expect(batches[1].documents[0].id).toBe("page-2");

      // Second call should include the cursor from the first response
      const secondCallBody = JSON.parse(
        (fetchMock.mock.calls[2] as unknown as [string, { body: string }])[1]
          .body,
      );
      expect(secondCallBody.start_cursor).toBe("cursor-xyz");
    });

    it("throws when database query returns error", async () => {
      const connector = new NotionConnector();
      vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      ).mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: async () => "Forbidden",
      } as unknown as Response);

      const generator = connector.sync({
        config: { databaseIds: ["db-secret"] },
        credentials,
        checkpoint: null,
      });

      await expect(generator.next()).rejects.toThrow(
        "Notion database query failed",
      );
    });
  });

  describe("sync — specific pages mode (pageIds provided)", () => {
    it("yields documents for specific pageIds", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page1 = makePage("page-aaa", "Page AAA");
      const page2 = makePage("page-bbb", "Page BBB");

      fetchMock.mockResolvedValueOnce(makePageResponse(page1));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content AAA"]));
      fetchMock.mockResolvedValueOnce(makePageResponse(page2));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Content BBB"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { pageIds: ["page-aaa", "page-bbb"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      // The pages, then the batch that closes the pass.
      expect(batches).toHaveLength(2);
      expect(batches[0].documents).toHaveLength(2);
      expect(batches[0].documents[0].title).toBe("Page AAA");
      expect(batches[0].documents[0].content).toContain("Content AAA");
      expect(batches[0].documents[1].title).toBe("Page BBB");
    });

    it("skips page that returns 404", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => "Not found",
      } as unknown as Response);

      const page = makePage("page-exists", "Exists");
      fetchMock.mockResolvedValueOnce(makePageResponse(page));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["Exists content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { pageIds: ["page-gone", "page-exists"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      expect(batches[0].documents).toHaveLength(1);
      expect(batches[0].documents[0].id).toBe("page-exists");
    });

    it("skips block content fetch for unchanged pages when checkpoint is present", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      // checkpoint is 2024-01-15T12:00:00Z, safety buffer → cutoff 2024-01-15T11:55:00Z
      const checkpoint = {
        type: "notion",
        lastSyncedAt: "2024-01-15T12:00:00.000Z",
      };

      const oldPage = makePage("old-page", "Unchanged", {
        lastEditedTime: "2024-01-10T00:00:00.000Z",
      });
      const newPage = makePage("new-page", "Changed", {
        lastEditedTime: "2024-01-20T00:00:00.000Z",
      });

      // page fetches for both, blocks only for new-page
      fetchMock.mockResolvedValueOnce(makePageResponse(oldPage));
      fetchMock.mockResolvedValueOnce(makePageResponse(newPage));
      fetchMock.mockResolvedValueOnce(makeBlocksResponse(["New content"]));

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { pageIds: ["old-page", "new-page"] },
        credentials,
        checkpoint,
      })) {
        batches.push(batch);
      }

      // Unchanged page is skipped entirely to avoid overwriting stored content
      // with a title-only document. Only the changed page is returned.
      expect(batches[0].documents).toHaveLength(1);
      expect(batches[0].documents[0].content).toContain("New content");
      // fetchWithRetry: 2 page fetches + 1 blocks fetch = 3 total
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("produces correct markdown content from block types", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("page-1", "Formatted Page");
      fetchMock.mockResolvedValueOnce(makePageResponse(page));

      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          type: "block",
          block: {},
          object: "list",
          next_cursor: null,
          has_more: false,
          results: [
            {
              object: "block",
              id: "b1",
              type: "heading_1",
              has_children: false,
              heading_1: { rich_text: [{ plain_text: "Main Title" }] },
            },
            {
              object: "block",
              id: "b2",
              type: "heading_2",
              has_children: false,
              heading_2: { rich_text: [{ plain_text: "Sub Title" }] },
            },
            {
              object: "block",
              id: "b3",
              type: "bulleted_list_item",
              has_children: false,
              bulleted_list_item: { rich_text: [{ plain_text: "List item" }] },
            },
            {
              object: "block",
              id: "b4",
              type: "quote",
              has_children: false,
              quote: { rich_text: [{ plain_text: "A quote" }] },
            },
            {
              object: "block",
              id: "b5",
              type: "code",
              has_children: false,
              code: { rich_text: [{ plain_text: "const x = 1" }] },
            },
          ],
        }),
      } as unknown as Response);

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { pageIds: ["page-1"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      const content = batches[0].documents[0].content;
      expect(content).toContain("# Main Title");
      expect(content).toContain("## Sub Title");
      expect(content).toContain("- List item");
      expect(content).toContain("> A quote");
      expect(content).toContain("```\nconst x = 1\n```");
    });

    it("paginates block children when response has more pages", async () => {
      const connector = new NotionConnector();
      const fetchMock = vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );

      const page = makePage("page-1", "Long Page");
      fetchMock.mockResolvedValueOnce(makePageResponse(page));

      // First blocks page — has_more=true
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          object: "list",
          type: "block",
          block: {},
          results: [
            {
              object: "block",
              id: "b1",
              type: "paragraph",
              has_children: false,
              paragraph: { rich_text: [{ plain_text: "First batch" }] },
            },
          ],
          has_more: true,
          next_cursor: "block-cursor-abc",
        }),
      } as unknown as Response);

      // Second blocks page — final
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          object: "list",
          type: "block",
          block: {},
          results: [
            {
              object: "block",
              id: "b2",
              type: "paragraph",
              has_children: false,
              paragraph: { rich_text: [{ plain_text: "Second batch" }] },
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      } as unknown as Response);

      const batches: ConnectorSyncBatch[] = [];
      for await (const batch of connector.sync({
        config: { pageIds: ["page-1"] },
        credentials,
        checkpoint: null,
      })) {
        batches.push(batch);
      }

      const content = batches[0].documents[0].content;
      expect(content).toContain("First batch");
      expect(content).toContain("Second batch");

      // Verify pagination cursor was used in second blocks call
      const thirdCallUrl = (fetchMock.mock.calls[2] as unknown[])[0] as string;
      expect(thirdCallUrl).toContain("start_cursor=block-cursor-abc");
    });
  });

  describe("sync — invalid config", () => {
    it("throws when config is invalid", async () => {
      const connector = new NotionConnector();

      const generator = connector.sync({
        config: { batchSize: "not-a-number" },
        credentials,
        checkpoint: null,
      });

      await expect(generator.next()).rejects.toThrow(
        "Invalid Notion configuration",
      );
    });
  });

  describe("permission sync", () => {
    async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
      const items: T[] = [];
      for await (const item of gen) {
        items.push(item);
      }
      return items;
    }

    function makeUser(
      id: string,
      opts?: { name?: string | null; email?: string | null; bot?: boolean },
    ) {
      return {
        object: "user",
        id,
        name: opts?.name ?? null,
        avatar_url: null,
        ...(opts?.bot
          ? { type: "bot", bot: {} }
          : {
              type: "person",
              person: opts?.email != null ? { email: opts.email } : {},
            }),
      };
    }

    function makeUsersResponse(
      users: ReturnType<typeof makeUser>[],
      opts?: { hasMore?: boolean; nextCursor?: string },
    ) {
      return {
        ok: true,
        json: async () => ({
          object: "list",
          type: "user",
          results: users,
          has_more: opts?.hasMore ?? false,
          next_cursor: opts?.nextCursor ?? null,
        }),
      } as unknown as Response;
    }

    function makeParams(
      overrides?: Partial<{
        cursor: string | null;
        scope: { containerKeys: string[] };
        readIngestedDocuments: ReadIngestedDocuments;
      }>,
    ) {
      return {
        config: {},
        credentials,
        cursor: overrides?.cursor ?? null,
        readIngestedDocuments:
          overrides?.readIngestedDocuments ??
          vi.fn().mockResolvedValue({ documents: [], nextAfterId: null }),
        ...(overrides?.scope ? { scope: overrides.scope } : {}),
      };
    }

    // The bot user behind the token; carries the workspace identity that
    // scopes the members group id.
    function makeBotMeResponse(opts?: {
      workspaceId?: string | null;
      workspaceName?: string | null;
    }) {
      return {
        ok: true,
        json: async () => ({
          object: "user",
          id: "bot-self-id",
          name: "Test Integration",
          type: "bot",
          bot: {
            ...(opts?.workspaceId === null
              ? {}
              : { workspace_id: opts?.workspaceId ?? "ws-abc123" }),
            workspace_name: opts?.workspaceName ?? "Acme Inc",
          },
        }),
      } as unknown as Response;
    }

    function spyFetch(connector: NotionConnector) {
      return vi.spyOn(
        connector as unknown as {
          fetchWithRetry: (...args: unknown[]) => unknown;
        },
        "fetchWithRetry",
      );
    }

    it("syncPermissionSnapshot yields the workspace container then every ingested doc's assignment", async () => {
      const connector = new NotionConnector();
      spyFetch(connector).mockResolvedValueOnce(makeBotMeResponse());
      const readIngestedDocuments = vi.fn().mockResolvedValue({
        documents: [
          { sourceId: "page-1", metadata: {} },
          { sourceId: "page-2", metadata: {} },
        ],
        nextAfterId: null,
      });

      const yields = await collect(
        connector.syncPermissionSnapshot(makeParams({ readIngestedDocuments })),
      );

      expect(yields[0]).toEqual({
        kind: "container",
        containerKey: "workspace",
        // Group id carries the workspace id: two Notion connectors bound to
        // different workspaces must never share a group token.
        permissions: { groups: ["workspace-members-ws-abc123"] },
        cursor: "workspace",
      });
      expect(yields.slice(1)).toEqual([
        {
          kind: "document",
          sourceId: "page-1",
          containerKey: "workspace",
          cursor: "workspace",
        },
        {
          kind: "document",
          sourceId: "page-2",
          containerKey: "workspace",
          cursor: "workspace",
        },
      ]);
      // The whole corpus belongs to the one container — no metadata filter.
      expect(readIngestedDocuments).toHaveBeenCalledWith(
        expect.not.objectContaining({ metadataFilter: expect.anything() }),
      );
    });

    it("syncPermissionSnapshot paginates the ingested-document read-back", async () => {
      const connector = new NotionConnector();
      spyFetch(connector).mockResolvedValueOnce(makeBotMeResponse());
      const fullPage = Array.from({ length: 200 }, (_, i) => ({
        sourceId: `page-${i}`,
        metadata: {},
      }));
      const readIngestedDocuments = vi
        .fn()
        .mockResolvedValueOnce({ documents: fullPage, nextAfterId: "row-200" })
        .mockResolvedValueOnce({
          documents: [{ sourceId: "page-last", metadata: {} }],
          nextAfterId: null,
        });

      const yields = await collect(
        connector.syncPermissionSnapshot(makeParams({ readIngestedDocuments })),
      );

      expect(yields).toHaveLength(1 + 200 + 1);
      expect(readIngestedDocuments).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ afterId: null }),
      );
      expect(readIngestedDocuments).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ afterId: "row-200" }),
      );
    });

    it("syncPermissionSnapshot respects a delta scope that excludes the workspace container", async () => {
      const connector = new NotionConnector();
      const fetchMock = spyFetch(connector);
      const readIngestedDocuments = vi.fn<ReadIngestedDocuments>();

      const yields = await collect(
        connector.syncPermissionSnapshot(
          makeParams({
            readIngestedDocuments,
            scope: { containerKeys: ["something-else"] },
          }),
        ),
      );

      expect(yields).toEqual([]);
      expect(readIngestedDocuments).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("syncGroups yields one workspace-scoped members group rostered from the paginated user listing", async () => {
      const connector = new NotionConnector();
      const fetchMock = spyFetch(connector);
      fetchMock.mockResolvedValueOnce(makeBotMeResponse());
      fetchMock.mockResolvedValueOnce(
        makeUsersResponse(
          [makeUser("user-1", { name: "Ada", email: "ada@example.com" })],
          { hasMore: true, nextCursor: "cursor-2" },
        ),
      );
      fetchMock.mockResolvedValueOnce(
        makeUsersResponse([
          makeUser("user-2", { name: "No Email Person" }),
          makeUser("bot-1", { name: "Integration Bot", bot: true }),
        ]),
      );

      const yields = await collect(connector.syncGroups(makeParams()));

      expect(yields).toHaveLength(1);
      expect(yields[0].groupId).toBe("workspace-members-ws-abc123");
      // The group is named after the workspace so several Notion connectors
      // stay tellable apart: the details page renders this row as a
      // Workspace, so the display name is the plain workspace name.
      expect(yields[0].name).toBe("Acme Inc");
      expect(yields[0].members).toEqual([
        {
          accountId: "user-1",
          displayName: "Ada",
          email: "ada@example.com",
          accountType: "person",
        },
        {
          accountId: "user-2",
          displayName: "No Email Person",
          email: null,
          accountType: "person",
        },
        {
          accountId: "bot-1",
          displayName: "Integration Bot",
          email: null,
          accountType: "bot",
        },
      ]);

      const paginatedCallUrl = (
        fetchMock.mock.calls[2] as unknown[]
      )[0] as string;
      expect(paginatedCallUrl).toContain("start_cursor=cursor-2");
    });

    it("syncGroups throws on an upstream failure instead of yielding a partial roster", async () => {
      const connector = new NotionConnector();
      const fetchMock = spyFetch(connector);
      fetchMock.mockResolvedValueOnce(makeBotMeResponse());
      fetchMock.mockResolvedValueOnce(
        makeUsersResponse([makeUser("user-1", { email: "ada@example.com" })], {
          hasMore: true,
          nextCursor: "cursor-2",
        }),
      );
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: async () => "upstream down",
      } as unknown as Response);

      const gen = connector.syncGroups(makeParams());
      await expect(collect(gen)).rejects.toThrow(
        "Notion user listing failed with HTTP 503",
      );
    });

    it("syncGroups fails when the bot user carries no workspace id instead of falling back to a collidable group id", async () => {
      const connector = new NotionConnector();
      spyFetch(connector).mockResolvedValueOnce(
        makeBotMeResponse({ workspaceId: null }),
      );

      const gen = connector.syncGroups(makeParams());
      await expect(collect(gen)).rejects.toThrow("no workspace id");
    });

    it("scopeKeyForDocument places every document in the workspace container", () => {
      const connector = new NotionConnector();
      expect(connector.scopeKeyForDocument({})).toBe("workspace");
      expect(connector.scopeKeyForDocument({ notionPageId: "page-1" })).toBe(
        "workspace",
      );
    });
  });

  describe("content rendering", () => {
    // A routed stand-in for the Notion API: each block id maps to its
    // children, so nested blocks are fetched the way the real API serves them.
    function rt(text: string, href: string | null = null) {
      return {
        type: "text",
        text: { content: text, link: href ? { url: href } : null },
        annotations: {
          bold: false,
          italic: false,
          strikethrough: false,
          underline: false,
          code: false,
          color: "default",
        },
        plain_text: text,
        href,
      };
    }

    function block(
      id: string,
      type: string,
      data: Record<string, unknown>,
      hasChildren = false,
    ) {
      return {
        object: "block",
        id,
        type,
        has_children: hasChildren,
        [type]: data,
      };
    }

    function routedNotionApi(params: {
      connector: NotionConnector;
      pages: Record<string, unknown>[];
      children: Record<string, unknown[]>;
    }) {
      return vi
        .spyOn(
          params.connector as unknown as {
            fetchWithRetry: (url: string) => Promise<Response>;
          },
          "fetchWithRetry",
        )
        .mockImplementation(async (url: string) => {
          const json = (body: unknown) =>
            ({ ok: true, json: async () => body }) as unknown as Response;
          if (url.includes("/databases/")) {
            return json({
              object: "list",
              results: params.pages,
              has_more: false,
              next_cursor: null,
            });
          }
          const blockId = url.match(/\/blocks\/([^/]+)\/children/)?.[1];
          if (blockId) {
            return json({
              object: "list",
              results: params.children[blockId] ?? [],
              has_more: false,
              next_cursor: null,
            });
          }
          throw new Error(`Unexpected Notion request: ${url}`);
        });
    }

    async function syncDocuments(connector: NotionConnector) {
      const documents = [];
      for await (const batch of connector.sync({
        config: { databaseIds: ["db-orders"] },
        credentials,
        checkpoint: null,
      })) {
        documents.push(...batch.documents);
      }
      return documents;
    }

    // The page from issue #12907: a database row with properties, a table, a
    // link, a bookmark, captioned images and toggles nested four levels deep
    // inside columns.
    const orderPage = {
      ...makePage("page-order", "Example order"),
      properties: {
        Name: { id: "title", type: "title", title: [rt("Example order")] },
        Status: {
          id: "s",
          type: "status",
          status: { id: "s1", name: "Shipped", color: "green" },
        },
        Quantity: { id: "q", type: "number", number: 12 },
        "Ship date": {
          id: "d",
          type: "date",
          date: { start: "2026-12-01", end: "2026-12-05", time_zone: null },
        },
        Tags: {
          id: "t",
          type: "multi_select",
          multi_select: [
            { id: "t1", name: "Priority", color: "red" },
            { id: "t2", name: "Wholesale", color: "blue" },
          ],
        },
        Owner: {
          id: "o",
          type: "people",
          people: [{ object: "user", id: "u1", name: "Ada Lovelace" }],
        },
        Answer: {
          id: "a",
          type: "rich_text",
          rich_text: [
            rt("Refunds go to the original card within 5 business days."),
          ],
        },
        Paid: { id: "p", type: "checkbox", checkbox: true },
        Tracking: {
          id: "u",
          type: "url",
          url: "https://carrier.example/track/123",
        },
        Related: {
          id: "r",
          type: "relation",
          relation: [{ id: "other-page" }],
          has_more: false,
        },
        Notes: { id: "n", type: "rich_text", rich_text: [] },
      },
    };

    const orderChildren: Record<string, unknown[]> = {
      "page-order": [
        block("h", "heading_2", { rich_text: [rt("Delivery")] }),
        block("p", "paragraph", {
          rich_text: [
            rt("Ship with "),
            rt("Carrier X", "https://carrier.example"),
            rt(" — see "),
            {
              type: "mention",
              mention: { type: "page", page: { id: "returns" } },
              annotations: rt("").annotations,
              plain_text: "Returns policy",
              href: "https://www.notion.so/returns",
            },
            rt(" and the "),
            rt("FAQ", "/1429989fe8ac4effbc8f57f56486db54"),
            rt("."),
          ],
        }),
        block(
          "tbl",
          "table",
          { table_width: 3, has_column_header: true, has_row_header: false },
          true,
        ),
        block("bm", "bookmark", {
          url: "https://docs.example/shipping",
          caption: [rt("Shipping guide")],
        }),
        block("img1", "image", {
          type: "external",
          external: { url: "https://cdn.example/box.png" },
          caption: [rt("Packed box")],
        }),
        block("img2", "image", {
          type: "file",
          file: {
            url: "https://prod-files-secure.s3.amazonaws.com/label.png?X-Amz-Expires=3600",
            expiry_time: "2026-12-24T13:00:00.000Z",
          },
          caption: [rt("Label photo")],
        }),
        block("todo1", "to_do", {
          rich_text: [rt("Invoice sent")],
          checked: true,
        }),
        block("todo2", "to_do", {
          rich_text: [rt("Customer called")],
          checked: false,
        }),
        block("n1", "numbered_list_item", { rich_text: [rt("Pick")] }),
        block("n2", "numbered_list_item", { rich_text: [rt("Pack")] }),
        block("n3", "numbered_list_item", { rich_text: [rt("Ship")] }),
        block("eq", "equation", { expression: "E = mc^2" }),
        block("cols", "column_list", {}, true),
        block("u", "unsupported", {}),
      ],
      tbl: [
        block("r1", "table_row", {
          cells: [[rt("SKU")], [rt("Qty")], [rt("Price")]],
        }),
        block("r2", "table_row", {
          cells: [[rt("A-100")], [rt("10")], [rt("$5")]],
        }),
        block("r3", "table_row", {
          cells: [[rt("B-200")], [rt("2")], [rt("$7 | promo")]],
        }),
      ],
      cols: [block("col", "column", {}, true)],
      col: [block("l1", "toggle", { rich_text: [rt("Level 1")] }, true)],
      l1: [block("l2", "toggle", { rich_text: [rt("Level 2")] }, true)],
      l2: [
        block("l3", "bulleted_list_item", { rich_text: [rt("Level 3")] }, true),
      ],
      l3: [
        block("l4", "bulleted_list_item", {
          rich_text: [rt("Deep fact: gate code 4821")],
        }),
      ],
    };

    it("indexes properties, tables, links, media and deep nesting as Markdown", async () => {
      const connector = new NotionConnector();
      routedNotionApi({
        connector,
        pages: [orderPage],
        children: orderChildren,
      });

      const [document] = await syncDocuments(connector);

      expect(document.content).toBe(
        [
          "# Example order",
          "",
          "Status: Shipped",
          "Quantity: 12",
          "Ship date: 2026-12-01 → 2026-12-05",
          "Tags: Priority, Wholesale",
          "Owner: Ada Lovelace",
          "Answer: Refunds go to the original card within 5 business days.",
          "Paid: Yes",
          "Tracking: https://carrier.example/track/123",
          "",
          "## Delivery",
          "Ship with [Carrier X](https://carrier.example) — see [Returns policy](https://www.notion.so/returns) and the [FAQ](https://www.notion.so/1429989fe8ac4effbc8f57f56486db54).",
          "",
          "| SKU | Qty | Price |",
          "| --- | --- | --- |",
          "| A-100 | 10 | $5 |",
          "| B-200 | 2 | $7 \\| promo |",
          "",
          "Bookmark: [Shipping guide](https://docs.example/shipping)",
          "Image: [Packed box](https://cdn.example/box.png)",
          "Image: Label photo",
          "- [x] Invoice sent",
          "- [ ] Customer called",
          "1. Pick",
          "2. Pack",
          "3. Ship",
          "$$E = mc^2$$",
          "Level 1",
          "  Level 2",
          "    - Level 3",
          "      - Deep fact: gate code 4821",
        ].join("\n"),
      );
      // A Notion-hosted file's signed URL expires; indexing it would change
      // the document on every sync.
      expect(document.content).not.toContain("X-Amz-Expires");
    });

    it("names blocks it cannot convert on the sync run's log", async () => {
      const connector = new NotionConnector();
      const warn = vi.fn();
      connector.setLogger({ warn, debug: vi.fn() } as never);
      routedNotionApi({
        connector,
        pages: [orderPage],
        children: orderChildren,
      });

      await syncDocuments(connector);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        {
          pageId: "page-order",
          title: "Example order",
          unconverted: { unsupported: 1 },
        },
        expect.stringContaining("could not convert"),
      );
    });

    it("indexes ten nesting levels, not counting columns, and logs deeper blocks", async () => {
      const connector = new NotionConnector();
      const warn = vi.fn();
      connector.setLogger({ warn, debug: vi.fn() } as never);

      const children: Record<string, unknown[]> = {
        "page-deep": [block("cols", "column_list", {}, true)],
        cols: [block("col", "column", {}, true)],
        col: [block("t1", "toggle", { rich_text: [rt("Level 1")] }, true)],
      };
      for (let level = 2; level <= 11; level++) {
        children[`t${level - 1}`] = [
          block(
            `t${level}`,
            "toggle",
            { rich_text: [rt(`Level ${level}`)] },
            level < 11,
          ),
        ];
      }
      routedNotionApi({
        connector,
        pages: [makePage("page-deep", "Deep page")],
        children,
      });

      const [document] = await syncDocuments(connector);

      expect(document.content).toContain(`${"  ".repeat(9)}Level 10`);
      expect(document.content).not.toContain("Level 11");
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          unconverted: { "nested deeper than 10 levels": 1 },
        }),
        expect.any(String),
      );
    });

    it("restarts numbering after a list is interrupted", async () => {
      const connector = new NotionConnector();
      routedNotionApi({
        connector,
        pages: [makePage("page-list", "Lists")],
        children: {
          "page-list": [
            block("a", "numbered_list_item", { rich_text: [rt("One")] }),
            block("b", "numbered_list_item", { rich_text: [rt("Two")] }),
            block("c", "paragraph", { rich_text: [rt("Break")] }),
            block("d", "numbered_list_item", { rich_text: [rt("Again")] }),
          ],
        },
      });

      const [document] = await syncDocuments(connector);

      expect(document.content).toBe(
        "# Lists\n\n1. One\n2. Two\nBreak\n1. Again",
      );
    });
  });
});
