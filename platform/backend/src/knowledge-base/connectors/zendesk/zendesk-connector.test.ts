import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ConnectorSyncBatch } from "@/types";
import { ZendeskConnector } from "./zendesk-connector";

// Mock global fetch. The config's `unstubGlobals` removes stubs after every
// test, so re-apply before each one; the top-level stub covers import time.
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);
beforeEach(() => {
  vi.stubGlobal("fetch", mockFetch);
});

const ZENDESK_URL = "https://acme.zendesk.com";
const config = { zendeskUrl: ZENDESK_URL, clientId: "archestra-client" };
const credentials = { apiToken: "client-secret" };

type Route = (url: URL) => unknown;

/** Answer each request by the first route whose path prefix matches. */
function routeFetch(routes: Record<string, Route | Route[]>) {
  const calls = new Map<string, number>();
  mockFetch.mockImplementation(async (input: string) => {
    const url = new URL(input);
    const key = Object.keys(routes).find((prefix) =>
      url.pathname.startsWith(prefix),
    );
    if (!key) {
      // The client credentials grant, unless a test routes it itself.
      if (url.pathname === "/oauth/tokens") {
        return Response.json({ access_token: "access-1", expires_in: 1800 });
      }
      return new Response("not found", { status: 404 });
    }
    const route = routes[key];
    let handler: Route;
    if (Array.isArray(route)) {
      const n = calls.get(key) ?? 0;
      calls.set(key, n + 1);
      handler = route[Math.min(n, route.length - 1)];
    } else {
      handler = route;
    }
    const body = handler(url);
    return body instanceof Response
      ? body
      : new Response(JSON.stringify(body), { status: 200 });
  });
}

function ticket(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    subject: `Subject ${id}`,
    description: `Description ${id}`,
    status: "open",
    priority: "normal",
    type: "question",
    tags: [],
    updated_at: "2026-03-01T10:00:00Z",
    generated_timestamp: 1772359200, // 2026-03-01T10:00:00Z
    ...overrides,
  };
}

function exportPage(
  tickets: unknown[],
  opts: { afterCursor?: string; end?: boolean } = {},
) {
  return {
    tickets,
    after_cursor: opts.afterCursor ?? null,
    end_of_stream: opts.end ?? true,
  };
}

/** Comments route: the first comment repeats the description. */
function commentsFor(url: URL) {
  const id = Number(url.pathname.split("/")[4]);
  return {
    comments: [
      { id: 1, author_id: 10, plain_body: `Description ${id}`, public: true },
    ],
    users: [{ id: 10, name: "Requester" }],
    meta: { has_more: false },
  };
}

async function collect(
  gen: AsyncGenerator<ConnectorSyncBatch>,
): Promise<ConnectorSyncBatch[]> {
  const batches: ConnectorSyncBatch[] = [];
  for await (const batch of gen) batches.push(batch);
  return batches;
}

function tokenCalls() {
  return mockFetch.mock.calls.filter(
    ([input]) => new URL(input as string).pathname === "/oauth/tokens",
  );
}

function bearerOf(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
}

function exportCalls(): URL[] {
  return mockFetch.mock.calls
    .map(([input]) => new URL(input as string))
    .filter((url) => url.pathname.includes("/incremental/tickets/cursor"));
}

describe("ZendeskConnector", () => {
  let connector: ZendeskConnector;

  beforeEach(() => {
    vi.clearAllMocks();
    connector = new ZendeskConnector(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  describe("validateConfig", () => {
    test("requires zendeskUrl", async () => {
      const result = await connector.validateConfig({ clientId: "c" });
      expect(result.valid).toBe(false);
      expect(result.error).toContain("zendeskUrl");
    });

    test("requires the OAuth client identifier", async () => {
      const result = await connector.validateConfig({
        zendeskUrl: ZENDESK_URL,
        clientId: "  ",
      });
      expect(result.valid).toBe(false);
    });

    test("accepts a bare host by prepending https://", async () => {
      expect(
        await connector.validateConfig({
          zendeskUrl: "acme.zendesk.com",
          clientId: "c",
        }),
      ).toEqual({ valid: true });
    });

    test("rejects a non-HTTP URL", async () => {
      const result = await connector.validateConfig({
        zendeskUrl: "ftp://acme.zendesk.com",
        clientId: "c",
      });
      expect(result.valid).toBe(false);
    });

    test("rejects a batch size above the export maximum", async () => {
      const result = await connector.validateConfig({
        ...config,
        batchSize: 5000,
      });
      expect(result.valid).toBe(false);
    });
  });

  describe("testConnection", () => {
    test("gets an access token with the client credentials grant and sends it as a bearer", async () => {
      routeFetch({
        "/api/v2/users/me": () => ({ user: { id: 1, role: "admin" } }),
      });

      const result = await connector.testConnection({ config, credentials });

      expect(result).toEqual({ success: true });
      const [[tokenUrl, tokenInit]] = tokenCalls();
      expect(tokenUrl).toBe(`${ZENDESK_URL}/oauth/tokens`);
      expect(tokenInit.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(tokenInit.body))).toEqual({
        grant_type: "client_credentials",
        client_id: "archestra-client",
        client_secret: "client-secret",
        scope: "read",
      });
      const meCall = mockFetch.mock.calls.find(([input]) =>
        String(input).includes("/users/me"),
      );
      expect(bearerOf(meCall?.[1])).toBe("Bearer access-1");
    });

    test("reports a rejected client without leaking the secret", async () => {
      routeFetch({
        "/oauth/tokens": () =>
          Response.json(
            { error: "invalid_client", error_description: "Client unknown" },
            { status: 401 },
          ),
      });

      const result = await connector.testConnection({ config, credentials });

      expect(result.success).toBe(false);
      expect(result.error).toContain("invalid_client");
      expect(result.error).not.toContain("client-secret");
    });

    test("fails when Zendesk answers with the anonymous user", async () => {
      routeFetch({ "/api/v2/users/me": () => ({ user: { id: null } }) });

      const result = await connector.testConnection({ config, credentials });

      expect(result.success).toBe(false);
      expect(result.error).toContain("did not identify a user");
    });

    test("fails for a non-admin, which cannot use the export", async () => {
      routeFetch({
        "/api/v2/users/me": () => ({ user: { id: 1, role: "agent" } }),
      });

      const result = await connector.testConnection({ config, credentials });

      expect(result.success).toBe(false);
      expect(result.error).toContain('"agent"');
    });

    test("fails without a client secret before calling Zendesk", async () => {
      const result = await connector.testConnection({
        config,
        credentials: { apiToken: " " },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("secret");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test("reports an HTTP error", async () => {
      routeFetch({
        "/api/v2/users/me": () => new Response("Forbidden", { status: 403 }),
      });

      const result = await connector.testConnection({ config, credentials });

      expect(result.success).toBe(false);
      expect(result.error).toContain("403");
    });
  });

  describe("access tokens", () => {
    test("reuses one token for a whole sync", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": [
          () => exportPage([ticket(1)], { afterCursor: "c1", end: false }),
          () => exportPage([ticket(2)]),
        ],
        "/api/v2/tickets/": commentsFor,
      });

      await collect(connector.sync({ config, credentials, checkpoint: null }));

      expect(tokenCalls()).toHaveLength(1);
    });

    test("renews the token shortly before it expires", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-10T00:00:00Z"));
      let issued = 0;
      routeFetch({
        "/oauth/tokens": () =>
          Response.json({
            access_token: `access-${++issued}`,
            expires_in: 300,
          }),
        "/api/v2/incremental/tickets/cursor": [
          () => {
            // The first page takes long enough for the token to near expiry.
            vi.setSystemTime(new Date("2026-03-10T00:04:30Z"));
            return exportPage([], { afterCursor: "c1", end: false });
          },
          () => exportPage([]),
        ],
      });

      await collect(connector.sync({ config, credentials, checkpoint: null }));

      const bearers = mockFetch.mock.calls
        .filter(([input]) => String(input).includes("/incremental/tickets"))
        .map(([, init]) => bearerOf(init));
      expect(bearers).toEqual(["Bearer access-1", "Bearer access-2"]);
    });

    test("gets a new token once when Zendesk rejects the cached one", async () => {
      let issued = 0;
      routeFetch({
        "/oauth/tokens": () =>
          Response.json({
            access_token: `access-${++issued}`,
            expires_in: 1800,
          }),
        "/api/v2/incremental/tickets/cursor": [
          () => new Response("invalid_token", { status: 401 }),
          () => exportPage([ticket(1)]),
        ],
        "/api/v2/tickets/": commentsFor,
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      expect(batch.documents.map((d) => d.id)).toEqual(["ticket:1"]);
      expect(tokenCalls()).toHaveLength(2);
    });

    test("gives up when a fresh token is rejected too", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          new Response("invalid_token", { status: 401 }),
      });

      await expect(
        collect(connector.sync({ config, credentials, checkpoint: null })),
      ).rejects.toThrow("401");
      expect(tokenCalls()).toHaveLength(2);
    });
  });

  describe("sync: tickets", () => {
    test("builds one document per ticket from subject, description and comments", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          exportPage([ticket(7, { tags: ["billing"] })]),
        "/api/v2/tickets/7/comments": () => ({
          comments: [
            { id: 1, author_id: 10, plain_body: "Description 7", public: true },
            {
              id: 2,
              author_id: 20,
              plain_body: "Restart the sync worker.",
              public: false,
              created_at: "2026-03-01T09:00:00Z",
            },
            {
              id: 3,
              author_id: 10,
              plain_body: "That fixed it.",
              public: true,
            },
          ],
          users: [
            { id: 10, name: "Requester" },
            { id: 20, name: "Agent Smith" },
          ],
          meta: { has_more: false },
        }),
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      expect(batch.documents).toHaveLength(1);
      const doc = batch.documents[0];
      expect(doc.id).toBe("ticket:7");
      expect(doc.title).toBe("Ticket #7: Subject 7");
      expect(doc.sourceUrl).toBe(`${ZENDESK_URL}/agent/tickets/7`);
      expect(doc.metadata).toMatchObject({
        kind: "ticket",
        ticketId: 7,
        status: "open",
        tags: ["billing"],
      });
      // The first comment is the description; it must not appear twice.
      expect(doc.content.match(/Description 7/g)).toHaveLength(1);
      expect(doc.content).toContain(
        "### Agent Smith on 2026-03-01T09:00:00Z (internal note)",
      );
      expect(doc.content).toContain("Restart the sync worker.");
      expect(doc.content).toContain("### Requester\n\nThat fixed it.");
    });

    test("keeps a reply that Zendesk sorts ahead of the description", async () => {
      // Seen live: a reply made in the same second as the ticket came first.
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([ticket(7)]),
        "/api/v2/tickets/7/comments": () => ({
          comments: [
            {
              id: 9,
              author_id: 10,
              plain_body: "Clearing cookies did not help.",
            },
            { id: 3, author_id: 10, plain_body: "Description  7\n" },
          ],
          users: [{ id: 10, name: "Requester" }],
          meta: { has_more: false },
        }),
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      const { content } = batch.documents[0];
      expect(content).toContain("Clearing cookies did not help.");
      expect(content.match(/Description\s+7/g)).toHaveLength(1);
    });

    test("recognises a rich-text description in its comment", async () => {
      // Shapes seen live: the description is Markdown, plain_body keeps entities.
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          exportPage([
            ticket(7, {
              description:
                "First paragraph & more.\n- Step one\n- Step **two**\n\nSee the docs.",
            }),
          ]),
        "/api/v2/tickets/7/comments": () => ({
          comments: [
            {
              id: 1,
              author_id: 10,
              plain_body:
                "First paragraph &amp; more.   Step one  Step two   See the docs.",
            },
            { id: 2, author_id: 10, plain_body: "A reply." },
          ],
          users: [{ id: 10, name: "Requester" }],
          meta: { has_more: false },
        }),
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      const { content } = batch.documents[0];
      expect(content).not.toContain("&amp;");
      expect(content.match(/First paragraph/g)).toHaveLength(1);
      expect(content).toContain("A reply.");
    });

    test("follows comment pagination on the configured host only", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([ticket(7)]),
        "/api/v2/tickets/7/comments": [
          () => ({
            comments: [{ id: 1, author_id: 10, plain_body: "Description 7" }],
            meta: { has_more: true },
            links: {
              next: "https://elsewhere.example/api/v2/tickets/7/comments.json?page%5Bafter%5D=abc",
            },
          }),
          () => ({
            comments: [{ id: 2, author_id: 10, plain_body: "Second page" }],
            meta: { has_more: false },
          }),
        ],
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      expect(batch.documents[0].content).toContain("Second page");
      const hosts = mockFetch.mock.calls.map(
        ([input]) => new URL(input as string).host,
      );
      expect(new Set(hosts)).toEqual(new Set(["acme.zendesk.com"]));
      const secondCommentsPage = mockFetch.mock.calls
        .map(([input]) => new URL(input as string))
        .filter((url) => url.pathname.includes("/comments"))[1];
      expect(secondCommentsPage.searchParams.get("page[after]")).toBe("abc");
    });

    test("starts a first sync from the beginning and pages by cursor", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": [
          () => exportPage([ticket(1)], { afterCursor: "c1", end: false }),
          () =>
            exportPage(
              [ticket(2, { generated_timestamp: 1772445600 })], // 2026-03-02T10:00Z
              { afterCursor: "c2", end: true },
            ),
        ],
        "/api/v2/tickets/": commentsFor,
      });

      const batches = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      const [first, second] = exportCalls();
      expect(first.searchParams.get("start_time")).toBe("0");
      expect(first.searchParams.get("cursor")).toBeNull();
      expect(second.searchParams.get("cursor")).toBe("c1");
      expect(second.searchParams.get("start_time")).toBeNull();

      expect(batches).toHaveLength(2);
      expect(batches[0].hasMore).toBe(true);
      expect(batches[0].checkpoint).toMatchObject({ ticketCursor: "c1" });
      expect(batches[1].hasMore).toBe(false);
      // The finished sweep drops its cursor and commits the high-water mark.
      expect(batches[1].checkpoint).toEqual({
        type: "zendesk",
        lastSyncedAt: "2026-03-02T10:00:00.000Z",
      });
    });

    test("resumes an unfinished sweep from its stored cursor", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
      });

      await collect(
        connector.sync({
          config,
          credentials,
          checkpoint: {
            type: "zendesk",
            lastSyncedAt: "2026-03-01T10:00:00.000Z",
            ticketCursor: "resume-me",
          },
        }),
      );

      const [call] = exportCalls();
      expect(call.searchParams.get("cursor")).toBe("resume-me");
      expect(call.searchParams.get("start_time")).toBeNull();
    });

    test("starts the next sweep a safety buffer before lastSyncedAt", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
      });

      const batches = await collect(
        connector.sync({
          config: { ...config, batchSize: 250 },
          credentials,
          checkpoint: {
            type: "zendesk",
            lastSyncedAt: "2026-03-01T10:00:00.000Z",
          },
        }),
      );

      const [call] = exportCalls();
      expect(call.searchParams.get("start_time")).toBe(
        String(1772359200 - 5 * 60),
      );
      expect(call.searchParams.get("per_page")).toBe("250");
      // An empty sweep keeps the committed mark rather than losing it.
      expect(batches[0].checkpoint).toEqual({
        type: "zendesk",
        lastSyncedAt: "2026-03-01T10:00:00.000Z",
      });
    });

    test("never asks the export for the most recent minute", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-01T10:02:00Z"));
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
      });

      await collect(
        connector.sync({
          config,
          credentials,
          checkpoint: {
            type: "zendesk",
            // In the future relative to the clock (skew upstream).
            lastSyncedAt: "2026-03-01T10:30:00.000Z",
          },
        }),
      );

      const [call] = exportCalls();
      expect(call.searchParams.get("start_time")).toBe(
        String(Date.parse("2026-03-01T10:01:00Z") / 1000),
      );
    });

    test("retires tickets the export reports as deleted", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          exportPage([ticket(1), ticket(2, { status: "deleted" })]),
        "/api/v2/tickets/": commentsFor,
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      expect(batch.documents.map((d) => d.id)).toEqual(["ticket:1"]);
      expect(batch.skipped).toEqual([
        expect.objectContaining({
          itemId: 2,
          sourceId: "ticket:2",
          category: "removed_upstream",
        }),
      ]);
      // No comments are fetched for a deleted ticket.
      const commentCalls = mockFetch.mock.calls.filter(([input]) =>
        String(input).includes("/tickets/2/comments"),
      );
      expect(commentCalls).toHaveLength(0);
    });

    test("filters by status and skipped tags, retiring tickets that fall out", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          exportPage([
            ticket(1, { status: "solved" }),
            ticket(2, { status: "open" }),
            ticket(3, { status: "closed", tags: ["Spam"] }),
          ]),
        "/api/v2/tickets/": commentsFor,
      });

      const [batch] = await collect(
        connector.sync({
          config: {
            ...config,
            ticketStatuses: ["Solved", "closed"],
            tagsToSkip: ["spam"],
          },
          credentials,
          checkpoint: null,
        }),
      );

      expect(batch.documents.map((d) => d.id)).toEqual(["ticket:1"]);
      expect(batch.skipped?.map((s) => [s.sourceId, s.category])).toEqual([
        ["ticket:2", "removed_upstream"],
        ["ticket:3", "removed_upstream"],
      ]);
    });

    test("keeps the indexed copy when a ticket's comments cannot be fetched", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          exportPage([ticket(1), ticket(2)]),
        "/api/v2/tickets/1/comments": () =>
          new Response("Forbidden", { status: 403 }),
        "/api/v2/tickets/": commentsFor,
      });

      const [batch] = await collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );

      expect(batch.documents.map((d) => d.id)).toEqual(["ticket:2"]);
      expect(batch.failures).toEqual([
        expect.objectContaining({
          itemId: 1,
          resource: "comments",
          itemUnavailable: true,
        }),
      ]);
    });

    test("waits out Retry-After on a rate-limited export request", async () => {
      vi.useFakeTimers();
      let exportRequests = 0;
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => {
          exportRequests++;
          return exportRequests <= 4
            ? new Response("Too Many Requests", {
                status: 429,
                headers: { "Retry-After": "30" },
              })
            : exportPage([]);
        },
      });

      const done = collect(
        connector.sync({ config, credentials, checkpoint: null }),
      );
      await vi.runAllTimersAsync();
      const batches = await done;

      expect(batches).toHaveLength(1);
      // fetchWithRetry's own attempts (1 + 3 retries) all hit the limit; the
      // connector then honours Retry-After once and succeeds.
      expect(exportRequests).toBe(5);
    });

    test("fails the sync when the export keeps refusing", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () =>
          new Response("Forbidden", { status: 403 }),
      });

      await expect(
        collect(connector.sync({ config, credentials, checkpoint: null })),
      ).rejects.toThrow("HTTP 403");
    });
  });

  describe("sync: Help Center articles", () => {
    test("are skipped unless enabled", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
      });

      await collect(connector.sync({ config, credentials, checkpoint: null }));

      expect(
        mockFetch.mock.calls.some(([input]) =>
          String(input).includes("/help_center/"),
        ),
      ).toBe(false);
    });

    test("sync after tickets, skipping drafts and committing their own mark", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
        "/api/v2/help_center/incremental/articles": [
          () => ({
            articles: [
              {
                id: 100,
                title: "Reset your password",
                body: "<p>Open <b>Settings</b>.</p>",
                html_url: "https://help.acme.test/hc/en-us/articles/100",
                draft: false,
                locale: "en-us",
                updated_at: "2026-02-01T00:00:00Z",
              },
              {
                id: 101,
                title: "Unpublished",
                body: "<p>WIP</p>",
                draft: true,
                updated_at: "2026-02-02T00:00:00Z",
              },
            ],
            next_page: `${ZENDESK_URL}/api/v2/help_center/incremental/articles.json?start_time=1769990400`,
          }),
          () => ({ articles: [], next_page: null }),
        ],
      });

      const batches = await collect(
        connector.sync({
          config: { ...config, includeHelpCenterArticles: true },
          credentials,
          checkpoint: null,
        }),
      );

      // The ticket batch must not end the run while articles remain.
      expect(batches[0].hasMore).toBe(true);
      const articleBatch = batches[1];
      expect(articleBatch.documents).toHaveLength(1);
      expect(articleBatch.documents[0]).toMatchObject({
        id: "article:100",
        title: "Reset your password",
        sourceUrl: "https://help.acme.test/hc/en-us/articles/100",
        metadata: { kind: "article", locale: "en-us" },
      });
      expect(articleBatch.documents[0].content).toContain("Open Settings");
      expect(articleBatch.skipped).toEqual([
        expect.objectContaining({
          sourceId: "article:101",
          category: "removed_upstream",
        }),
      ]);
      expect(articleBatch.hasMore).toBe(true);

      const last = batches.at(-1);
      expect(last?.hasMore).toBe(false);
      expect(last?.checkpoint).toMatchObject({
        type: "zendesk",
        articlesLastSyncedAt: "2026-02-02T00:00:00.000Z",
      });
    });

    test("stop when Zendesk keeps pointing at the same boundary article", async () => {
      const boundaryPage = () => ({
        articles: [
          {
            id: 100,
            title: "Boundary",
            body: "<p>Same article</p>",
            draft: false,
            updated_at: "2026-02-01T00:00:00Z",
          },
        ],
        next_page: `${ZENDESK_URL}/api/v2/help_center/incremental/articles.json?start_time=1769904000`,
      });
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
        "/api/v2/help_center/incremental/articles": boundaryPage,
      });

      const batches = await collect(
        connector.sync({
          config: { ...config, includeHelpCenterArticles: true },
          credentials,
          checkpoint: null,
        }),
      );

      const articleRequests = mockFetch.mock.calls.filter(([input]) =>
        String(input).includes("/help_center/"),
      );
      expect(articleRequests).toHaveLength(2);
      expect(batches.flatMap((b) => b.documents).map((d) => d.id)).toEqual([
        "article:100",
      ]);
      expect(batches.at(-1)?.hasMore).toBe(false);
    });

    test("commit their mark only when the sweep ends", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
        "/api/v2/help_center/incremental/articles": [
          () => ({
            articles: [
              {
                id: 1,
                title: "A",
                draft: false,
                updated_at: "2026-02-03T00:00:00Z",
              },
            ],
            next_page: `${ZENDESK_URL}/api/v2/help_center/incremental/articles.json?page=2`,
          }),
          () => ({ articles: [], next_page: null }),
        ],
      });

      const batches = await collect(
        connector.sync({
          config: { ...config, includeHelpCenterArticles: true },
          credentials,
          checkpoint: {
            type: "zendesk",
            articlesLastSyncedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
      );

      const [, firstArticlePage, lastArticlePage] = batches;
      expect(firstArticlePage.checkpoint).toMatchObject({
        articlesLastSyncedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(lastArticlePage.checkpoint).toMatchObject({
        articlesLastSyncedAt: "2026-02-03T00:00:00.000Z",
      });
    });

    test("resume from their own mark less the safety buffer", async () => {
      routeFetch({
        "/api/v2/incremental/tickets/cursor": () => exportPage([]),
        "/api/v2/help_center/incremental/articles": () => ({ articles: [] }),
      });

      await collect(
        connector.sync({
          config: { ...config, includeHelpCenterArticles: true },
          credentials,
          checkpoint: {
            type: "zendesk",
            lastSyncedAt: "2026-03-01T10:00:00.000Z",
            articlesLastSyncedAt: "2026-02-01T00:00:00.000Z",
          },
        }),
      );

      const articleCall = mockFetch.mock.calls
        .map(([input]) => new URL(input as string))
        .find((url) => url.pathname.includes("/help_center/"));
      expect(articleCall?.searchParams.get("start_time")).toBe(
        String(Date.parse("2026-02-01T00:00:00Z") / 1000 - 5 * 60),
      );
    });
  });
});
