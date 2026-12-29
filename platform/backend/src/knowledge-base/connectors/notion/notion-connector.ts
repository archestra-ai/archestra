import { NOTION_WORKSPACE_MEMBERS_GROUP_ID_PREFIX } from "@archestra/shared";
import type {
  BlockObjectResponse,
  ListBlockChildrenResponse,
} from "@notionhq/client/build/src/api-endpoints/blocks";
import type {
  PageObjectResponse,
  PartialPageObjectResponse,
  RichTextItemResponse,
} from "@notionhq/client/build/src/api-endpoints/common";
import type { SearchResponse } from "@notionhq/client/build/src/api-endpoints/search";
import type { ListUsersResponse } from "@notionhq/client/build/src/api-endpoints/users";
import type {
  ConnectorCredentials,
  ConnectorDocument,
  ConnectorSyncBatch,
  GroupMembershipYield,
  GroupMemberYield,
  NotionCheckpoint,
  NotionConfig,
  PermissionSnapshotYield,
  PermissionSyncParams,
  UpstreamListing,
} from "@/types";
import { NotionConfigSchema } from "@/types";
import {
  BaseConnector,
  buildCheckpoint,
  extractErrorMessage,
} from "../base-connector";
import { type GroupedPassBatch, runGroupedPass } from "../grouped-pass";
import {
  CONTAINER_BLOCK_TYPES,
  INDENTED_CHILDREN_BLOCK_TYPES,
  indent,
  renderBlock,
  renderPageProperties,
  renderTableRows,
} from "./notion-content";

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_API_VERSION = "2022-06-28";
const DEFAULT_BATCH_SIZE = 50;
// Nesting levels of page content to index. Layout containers (columns,
// synced blocks) do not use up a level; see CONTAINER_BLOCK_TYPES.
const MAX_BLOCK_DEPTH = 10;
// The single top-level permission container: Notion's public API cannot say
// who can see an individual page, so the whole synced corpus shares one
// workspace-wide audience (see syncPermissionSnapshot). The key needs no
// workspace qualifier — container tokens embed the connector id.
const NOTION_WORKSPACE_CONTAINER_KEY = "workspace";
const NOTION_READBACK_PAGE_SIZE = 200;
const NOTION_USERS_PAGE_SIZE = 100;
// Subtract 5 min from syncFrom to guard against clock skew between Notion
// servers and our system, so we never skip a page that was edited right
// around the checkpoint boundary.
const INCREMENTAL_SAFETY_BUFFER_MS = 5 * 60 * 1000;

// Notion's REST API still exposes POST /databases/:id/query but the v5 SDK
// dropped the method, so we call it via fetchWithRetry and type the response
// ourselves.
type NotionDatabaseQueryResponse = {
  object: "list";
  results: Array<
    | PageObjectResponse
    | PartialPageObjectResponse
    | { object: string; id: string }
  >;
  next_cursor: string | null;
  has_more: boolean;
};

export class NotionConnector extends BaseConnector {
  type = "notion" as const;
  supportsPermissionSync = true;

  async validateConfig(
    config: Record<string, unknown>,
  ): Promise<{ valid: boolean; error?: string }> {
    return this.validateConfigWithSchema({
      config,
      parser: parseNotionConfig,
      label: "Notion",
    });
  }

  async testConnection(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): Promise<{ success: boolean; error?: string }> {
    return this.runConnectionTest({
      label: "Notion",
      probe: async () => {
        const response = await this.fetchWithRetry(
          `${NOTION_API_BASE}/users/me`,
          { headers: buildHeaders(params.credentials) },
        );
        if (!response.ok) {
          const body = await response.text();
          throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
        }
      },
    });
  }

  async *listUpstream(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): AsyncGenerator<UpstreamListing> {
    const config = parseNotionConfig(params.config);
    if (!config) throw new Error("Invalid Notion configuration");
    const { credentials } = params;
    const sourceIds: string[] = [];

    // Configured pages are few, and each is looked up below.
    if (!config.pageIds?.length) {
      let cursor: string | undefined;
      do {
        await this.rateLimit();
        const response = await this.fetchWithRetry(
          `${NOTION_API_BASE}/search`,
          {
            method: "POST",
            headers: buildHeaders(credentials),
            body: JSON.stringify(buildSearchBody({ cursor, pageSize: 100 })),
          },
        );
        if (!response.ok) {
          throw new Error(`Notion search failed with HTTP ${response.status}`);
        }
        const page = (await response.json()) as SearchResponse;
        sourceIds.push(...page.results.map((item) => item.id));
        cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
      } while (cursor);
    }

    yield {
      metadataFilter: {},
      sourceIds,
      // Notion does not promise that search returns every page.
      confirmDeleted: async (documents) => {
        const deleted: string[] = [];
        for (const { sourceId } of documents) {
          await this.rateLimit();
          const page = await this.fetchPage(sourceId, credentials);
          if (!page || page.in_trash || page.archived) deleted.push(sourceId);
        }
        return deleted;
      },
    };
  }

  async *sync(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
    checkpoint: Record<string, unknown> | null;
    startTime?: Date;
    endTime?: Date;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const parsed = parseNotionConfig(params.config);
    if (!parsed) {
      throw new Error("Invalid Notion configuration");
    }

    const checkpoint = (params.checkpoint as NotionCheckpoint | null) ?? {
      type: "notion" as const,
    };

    const batchSize = parsed.batchSize ?? DEFAULT_BATCH_SIZE;
    const syncFrom = checkpoint.lastSyncedAt ?? params.startTime?.toISOString();

    this.log.debug(
      { databaseIds: parsed.databaseIds, pageIds: parsed.pageIds, syncFrom },
      "Starting Notion sync",
    );

    // Specific pages and databases are several independent listings under one
    // cursor, which moves only once all of them are ingested; see
    // runGroupedPass. A configured start time stands in for a missing cursor.
    const passCheckpoint = { ...checkpoint, lastSyncedAt: syncFrom };
    const flush = () => ({
      failures: this.flushFailures(),
      skipped: this.flushSkipped(),
    });

    // Specific pages: always re-fetch the listed IDs, skip block content if
    // the page has not changed since the last sync.
    if (parsed.pageIds && parsed.pageIds.length > 0) {
      const chunks: { key: string; pageIds: string[] }[] = [];
      for (let i = 0; i < parsed.pageIds.length; i += batchSize) {
        const pageIds = parsed.pageIds.slice(i, i + batchSize);
        chunks.push({ key: pageIds.join(","), pageIds });
      }
      yield* runGroupedPass({
        type: "notion",
        checkpoint: passCheckpoint,
        groups: chunks,
        syncGroup: (chunk, { updatedAfter }) =>
          this.syncSpecificPages(
            chunk.pageIds,
            params.credentials,
            updatedAfter,
          ),
        flush,
      });
      return;
    }

    // Database IDs: use Notion's database query endpoint which supports
    // server-side filtering by last_edited_time — true incremental sync.
    if (parsed.databaseIds && parsed.databaseIds.length > 0) {
      yield* runGroupedPass({
        type: "notion",
        checkpoint: passCheckpoint,
        groups: parsed.databaseIds.map((databaseId) => ({
          key: databaseId,
          databaseId,
        })),
        syncGroup: ({ databaseId }, { updatedAfter }) =>
          this.queryDatabase({
            databaseId,
            credentials: params.credentials,
            syncFrom: updatedAfter,
            batchSize,
          }),
        flush,
      });
      return;
    }

    // No IDs provided: fall back to the global search API. The search endpoint
    // has no time filter, so we post-filter to skip unchanged pages and avoid
    // unnecessary block-content fetches.
    yield* this.searchAndSyncPages(
      params.credentials,
      checkpoint,
      syncFrom,
      batchSize,
    );
  }

  // ===== Permission sync hooks =====

  /**
   * Workspace-scoped snapshot — deliberately coarse ("Limited" support in the
   * docs). Notion's public API cannot report who can see an individual page
   * (no sharing/permissions endpoint, no teamspace API), so per-page
   * audiences are unknowable here. The whole synced corpus is one `workspace`
   * container whose audience is the synthetic workspace-members group
   * rostered by `syncGroups`: every ingested page becomes visible to every
   * workspace member matched by email. That over-grants pages that are
   * private or teamspace-restricted upstream — the connector docs tell admins
   * to share only workspace-appropriate content with the integration. Guests
   * never appear in Notion's user listing, so they never gain access.
   * Already-ingested documents are assigned via read-back (like GitHub);
   * upstream calls are O(members), never O(documents).
   */
  async *syncPermissionSnapshot(
    params: PermissionSyncParams,
  ): AsyncGenerator<PermissionSnapshotYield> {
    if (
      params.scope &&
      !params.scope.containerKeys.includes(NOTION_WORKSPACE_CONTAINER_KEY)
    ) {
      return;
    }

    const workspace = await this.fetchWorkspaceIdentity(params.credentials);

    // A single container makes the resume cursor trivial: re-enumerating it
    // after an interruption is idempotent (same audience, same assignments).
    yield {
      kind: "container",
      containerKey: NOTION_WORKSPACE_CONTAINER_KEY,
      permissions: { groups: [workspaceMembersGroupId(workspace.id)] },
      cursor: NOTION_WORKSPACE_CONTAINER_KEY,
    };

    let afterId: string | null = null;
    for (;;) {
      const { documents, nextAfterId } = await params.readIngestedDocuments({
        afterId,
        limit: NOTION_READBACK_PAGE_SIZE,
      });
      for (const doc of documents) {
        yield {
          kind: "document",
          sourceId: doc.sourceId,
          containerKey: NOTION_WORKSPACE_CONTAINER_KEY,
          cursor: NOTION_WORKSPACE_CONTAINER_KEY,
        };
      }
      if (documents.length < NOTION_READBACK_PAGE_SIZE) break;
      afterId = nextAfterId;
    }
  }

  /**
   * One synthetic group: the workspace member roster from `GET /v1/users`.
   * Emails appear only when the integration has the "read user information
   * including email addresses" capability — members without one are yielded
   * with `email: null` (fail-closed, admin-assignable), and bots carry
   * accountType "bot" so admin stats separate them from unresolvable humans.
   * A mid-pagination failure throws instead of yielding the partial roster:
   * a group yield is an authoritative complete membership, and a truncated
   * one would revoke every member in the unfetched tail.
   */
  async *syncGroups(
    params: PermissionSyncParams,
  ): AsyncGenerator<GroupMembershipYield> {
    const workspace = await this.fetchWorkspaceIdentity(params.credentials);
    const members: GroupMemberYield[] = [];
    let cursor: string | undefined;
    let hasMore = true;

    while (hasMore) {
      await this.rateLimit();

      const url = cursor
        ? `${NOTION_API_BASE}/users?page_size=${NOTION_USERS_PAGE_SIZE}&start_cursor=${encodeURIComponent(cursor)}`
        : `${NOTION_API_BASE}/users?page_size=${NOTION_USERS_PAGE_SIZE}`;
      const response = await this.fetchWithRetry(url, {
        headers: buildHeaders(params.credentials),
      });
      if (!response.ok) {
        const body = await response.text();
        throw new Error(
          `Notion user listing failed with HTTP ${response.status}: ${body.slice(0, 200)}`,
        );
      }

      const result = (await response.json()) as ListUsersResponse;
      for (const user of result.results) {
        members.push({
          accountId: user.id,
          displayName: user.name ?? null,
          email: user.type === "person" ? (user.person.email ?? null) : null,
          accountType: user.type,
        });
      }

      cursor = result.next_cursor ?? undefined;
      hasMore = result.has_more === true && !!cursor;
    }

    const groupId = workspaceMembersGroupId(workspace.id);
    yield {
      groupId,
      // The connector details page renders this roster row as a WORKSPACE
      // (its tabs say Workspaces, not Groups), so the display name is the
      // plain workspace name; a null name falls back to the group id in the
      // UI.
      name: workspace.name,
      members,
      cursor: groupId,
    };
  }

  /**
   * Every Notion document is covered by the single workspace container's
   * enumeration, whatever its metadata says.
   */
  scopeKeyForDocument(_metadata: Record<string, unknown>): string | null {
    return NOTION_WORKSPACE_CONTAINER_KEY;
  }

  // ===== Private methods =====

  /** One chunk of the configured page IDs, as a single batch. */
  private async *syncSpecificPages(
    pageIds: string[],
    credentials: ConnectorCredentials,
    /** Pages last edited at or before this are unchanged (overlap already applied). */
    updatedAfter: string | undefined,
  ): AsyncGenerator<GroupedPassBatch> {
    const documents: ConnectorDocument[] = [];

    for (const pageId of pageIds) {
      await this.rateLimit();
      const result = await this.safeItemFetch({
        fetch: async () => {
          const page = await this.fetchPage(pageId, credentials);
          if (!page) return null;

          // Skip pages that haven't changed since the last sync entirely.
          // Returning null avoids re-indexing the page with only its title
          // (no body), which would overwrite the previously-stored full
          // content in the knowledge base.
          const isUnchanged =
            updatedAfter && page.last_edited_time <= updatedAfter;
          if (isUnchanged) return null;

          return this.buildDocument(page, credentials);
        },
        fallback: null,
        itemId: pageId,
        resource: "page",
        itemUnavailable: true,
      });
      if (result) documents.push(result);
    }

    this.log.debug(
      { pageCount: pageIds.length, documentCount: documents.length },
      "Specific pages batch done",
    );

    yield { documents, failures: this.flushFailures() };
  }

  private async *queryDatabase(params: {
    databaseId: string;
    credentials: ConnectorCredentials;
    /** Lower bound on `last_edited_time` (overlap already applied). */
    syncFrom: string | undefined;
    batchSize: number;
  }): AsyncGenerator<GroupedPassBatch> {
    const { databaseId, credentials, syncFrom, batchSize } = params;
    let cursor: string | undefined;
    let hasMore = true;
    let batchIndex = 0;

    while (hasMore) {
      await this.rateLimit();

      try {
        this.log.debug(
          { databaseId, batchIndex, cursor, syncFrom },
          "Querying Notion database",
        );

        const queryBody = buildDatabaseQueryBody({
          syncFrom,
          cursor,
          pageSize: batchSize,
        });

        const response = await this.fetchWithRetry(
          `${NOTION_API_BASE}/databases/${databaseId}/query`,
          {
            method: "POST",
            headers: buildHeaders(credentials),
            body: JSON.stringify(queryBody),
          },
        );

        if (!response.ok) {
          const body = await response.text();
          throw new Error(
            `Notion database query failed with HTTP ${response.status}: ${body.slice(0, 200)}`,
          );
        }

        const result = (await response.json()) as NotionDatabaseQueryResponse;
        const results = result.results;

        const documents: ConnectorDocument[] = [];

        for (const item of results) {
          if (item.object !== "page" || !isFullPageObject(item)) continue;

          const pageId = item.id;
          const doc = await this.safeItemFetch({
            fetch: () => this.buildDocument(item, credentials),
            fallback: null,
            itemId: pageId,
            resource: "page",
            itemUnavailable: true,
          });
          if (doc) documents.push(doc);
        }

        cursor = result.next_cursor ?? undefined;
        const dbHasMore = result.has_more === true && !!cursor;
        hasMore = dbHasMore;

        const lastResult = results[results.length - 1];
        const lastEditedAt =
          lastResult && isFullPageObject(lastResult)
            ? lastResult.last_edited_time
            : undefined;

        batchIndex++;
        this.log.debug(
          {
            databaseId,
            batchIndex,
            pageCount: results.length,
            documentCount: documents.length,
            hasMore: dbHasMore,
          },
          "Notion database query batch done",
        );

        yield {
          documents,
          failures: this.flushFailures(),
          // Results ascend by last_edited_time (see buildDatabaseQueryBody).
          lastItemUpdatedAt: lastEditedAt,
        };
      } catch (error) {
        this.log.error(
          { databaseId, batchIndex, error: extractErrorMessage(error) },
          "Notion database query batch failed",
        );
        throw error;
      }
    }
  }

  private async *searchAndSyncPages(
    credentials: ConnectorCredentials,
    checkpoint: NotionCheckpoint,
    syncFrom: string | undefined,
    batchSize: number,
  ): AsyncGenerator<ConnectorSyncBatch> {
    const safetyBufferedSyncFrom = syncFrom
      ? subtractSafetyBuffer(syncFrom)
      : undefined;
    let cursor: string | undefined;
    let hasMore = true;
    let batchIndex = 0;

    while (hasMore) {
      await this.rateLimit();

      try {
        this.log.debug({ batchIndex, cursor }, "Fetching Notion search batch");

        const searchBody = buildSearchBody({ cursor, pageSize: batchSize });

        const response = await this.fetchWithRetry(
          `${NOTION_API_BASE}/search`,
          {
            method: "POST",
            headers: buildHeaders(credentials),
            body: JSON.stringify(searchBody),
          },
        );

        if (!response.ok) {
          const body = await response.text();
          throw new Error(
            `Notion search failed with HTTP ${response.status}: ${body.slice(0, 200)}`,
          );
        }

        const result = (await response.json()) as SearchResponse;
        const results = result.results;

        const documents: ConnectorDocument[] = [];

        for (const item of results) {
          if (item.object !== "page" || !isFullPageObject(item)) continue;

          // The search API has no server-side time filter, so post-filter here.
          // Pages that haven't changed since the last sync are skipped to avoid
          // re-fetching block content and re-embedding unchanged documents.
          if (
            safetyBufferedSyncFrom &&
            item.last_edited_time <= safetyBufferedSyncFrom
          ) {
            continue;
          }

          const pageId = item.id;
          const doc = await this.safeItemFetch({
            fetch: () => this.buildDocument(item, credentials),
            fallback: null,
            itemId: pageId,
            resource: "page",
            itemUnavailable: true,
          });
          if (doc) documents.push(doc);
        }

        cursor = result.next_cursor ?? undefined;
        hasMore = result.has_more === true && !!cursor;

        // Advance the checkpoint using the last result in the page (not just
        // the last processed doc) so the cursor position advances even when
        // every item in a batch was skipped as unchanged.
        const lastResult = results[results.length - 1];
        const lastEditedAt =
          lastResult && isFullPageObject(lastResult)
            ? lastResult.last_edited_time
            : undefined;

        batchIndex++;
        this.log.debug(
          {
            batchIndex,
            pageCount: results.length,
            documentCount: documents.length,
            hasMore,
          },
          "Notion search batch done",
        );

        yield {
          documents,
          failures: this.flushFailures(),
          checkpoint: buildCheckpoint({
            type: "notion",
            itemUpdatedAt: lastEditedAt,
            previousLastSyncedAt: checkpoint.lastSyncedAt,
            extra: { lastEditedAt: lastEditedAt ?? checkpoint.lastEditedAt },
          }),
          hasMore,
        };
      } catch (error) {
        this.log.error(
          { batchIndex, error: extractErrorMessage(error) },
          "Notion search batch failed",
        );
        throw error;
      }
    }
  }

  private async fetchPage(
    pageId: string,
    credentials: ConnectorCredentials,
  ): Promise<PageObjectResponse | null> {
    const response = await this.fetchWithRetry(
      `${NOTION_API_BASE}/pages/${pageId}`,
      { headers: buildHeaders(credentials) },
    );

    if (response.status === 404) return null;
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
    }

    return (await response.json()) as PageObjectResponse;
  }

  /**
   * The page as a document: its properties and its block content. Blocks the
   * connector cannot convert are named on the sync run's log, so a page that
   * indexes with less than Notion shows is visible there.
   */
  private async buildDocument(
    page: PageObjectResponse,
    credentials: ConnectorCredentials,
  ): Promise<ConnectorDocument> {
    const unconverted: UnconvertedBlocks = {};
    const content = await this.fetchPageContent(page.id, credentials, {
      depth: 0,
      unconverted,
    });
    const document = pageToDocument(page, content.replace(/^\n+|\n+$/g, ""));
    if (Object.keys(unconverted).length > 0) {
      this.log.warn(
        { pageId: page.id, title: document.title, unconverted },
        "Notion page has blocks the connector could not convert; their content is not indexed",
      );
    }
    return document;
  }

  private async fetchPageContent(
    blockId: string,
    credentials: ConnectorCredentials,
    context: { depth: number; unconverted: UnconvertedBlocks },
  ): Promise<string> {
    const parts: string[] = [];
    let listNumber = 0;

    for (const block of await this.fetchBlockChildren(blockId, credentials)) {
      // Consecutive numbered items form one list; any other block ends it.
      listNumber = block.type === "numbered_list_item" ? listNumber + 1 : 0;

      if (block.type === "table") {
        // Blank lines around it, so a table after a paragraph still parses.
        const table = await this.renderTable(block, credentials);
        if (table) parts.push(`\n${table}\n`);
        continue;
      }

      const text = renderBlock(block, { listNumber });
      if (text === null) {
        countUnconverted(context.unconverted, block.type);
      } else if (text) {
        parts.push(text);
      }

      if (!block.has_children) continue;
      const childDepth = CONTAINER_BLOCK_TYPES.has(block.type)
        ? context.depth
        : context.depth + 1;
      if (childDepth >= MAX_BLOCK_DEPTH) {
        countUnconverted(
          context.unconverted,
          `nested deeper than ${MAX_BLOCK_DEPTH} levels`,
        );
        continue;
      }
      const childContent = await this.fetchPageContent(block.id, credentials, {
        depth: childDepth,
        unconverted: context.unconverted,
      });
      if (childContent) {
        parts.push(
          INDENTED_CHILDREN_BLOCK_TYPES.has(block.type)
            ? indent(childContent)
            : childContent,
        );
      }
    }

    return parts.join("\n");
  }

  /** A table's rows are its children; it is rendered whatever its depth. */
  private async renderTable(
    table: Extract<BlockObjectResponse, { type: "table" }>,
    credentials: ConnectorCredentials,
  ): Promise<string> {
    if (!table.has_children) return "";
    const rows = await this.fetchBlockChildren(table.id, credentials);
    return renderTableRows(
      rows.flatMap((row) =>
        row.type === "table_row" ? [row.table_row.cells] : [],
      ),
      table.table.table_width,
    );
  }

  /** Every child block of a page or block, across all result pages. */
  private async fetchBlockChildren(
    blockId: string,
    credentials: ConnectorCredentials,
  ): Promise<BlockObjectResponse[]> {
    const blocks: BlockObjectResponse[] = [];
    let cursor: string | undefined;
    let hasMore = true;

    while (hasMore) {
      await this.rateLimit();

      const url = cursor
        ? `${NOTION_API_BASE}/blocks/${blockId}/children?page_size=100&start_cursor=${cursor}`
        : `${NOTION_API_BASE}/blocks/${blockId}/children?page_size=100`;

      const response = await this.fetchWithRetry(url, {
        headers: buildHeaders(credentials),
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(
          `Failed to fetch blocks for ${blockId}: HTTP ${response.status}: ${body.slice(0, 200)}`,
        );
      }

      const result = (await response.json()) as ListBlockChildrenResponse;
      for (const block of result.results) {
        if ("type" in block) blocks.push(block);
      }

      cursor = result.next_cursor ?? undefined;
      hasMore = result.has_more === true && !!cursor;
    }

    return blocks;
  }

  /**
   * The workspace this integration token is bound to, read from the token's
   * own bot user. `workspace_id` scopes the members group id (see the
   * group-id prefix comment); a response without one fails the pass rather
   * than falling back to an id that could collide across workspaces.
   */
  private async fetchWorkspaceIdentity(
    credentials: ConnectorCredentials,
  ): Promise<{ id: string; name: string | null }> {
    await this.rateLimit();
    const response = await this.fetchWithRetry(`${NOTION_API_BASE}/users/me`, {
      headers: buildHeaders(credentials),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `Notion bot lookup failed with HTTP ${response.status}: ${body.slice(0, 200)}`,
      );
    }

    const me = (await response.json()) as {
      bot?: { workspace_id?: string; workspace_name?: string | null };
    };
    const workspaceId = me.bot?.workspace_id;
    if (!workspaceId) {
      throw new Error(
        "Notion bot lookup returned no workspace id; cannot scope the workspace-members group",
      );
    }
    return { id: workspaceId, name: me.bot?.workspace_name ?? null };
  }
}

// ===== Module-level helpers =====

/**
 * The synthetic group id rostered by syncGroups, which must byte-match the id
 * the container audience references (the platform builds `group:notion_<id>`
 * tokens from both sides). The workspace id is REQUIRED for safety, not
 * decoration: query-time container-audience overlap matches raw token strings
 * across all of a user's connectors, so a constant id would let a member
 * rostered by one Notion workspace's connector match the workspace container
 * of a DIFFERENT workspace's connector (cross-workspace over-grant). An
 * integration token is bound to exactly one workspace, so the id is stable for
 * a connector's lifetime unless the token is swapped to another workspace — in
 * which case a new group id (and fail-close of the old audience) is exactly
 * right.
 */
/** Count of blocks left out of a page's document, by block type or reason. */
type UnconvertedBlocks = Record<string, number>;

function countUnconverted(unconverted: UnconvertedBlocks, key: string): void {
  unconverted[key] = (unconverted[key] ?? 0) + 1;
}

function workspaceMembersGroupId(workspaceId: string): string {
  return `${NOTION_WORKSPACE_MEMBERS_GROUP_ID_PREFIX}${workspaceId}`;
}

function isFullPageObject(item: {
  object: string;
  id: string;
}): item is PageObjectResponse {
  return "properties" in item && "last_edited_time" in item;
}

function subtractSafetyBuffer(isoDate: string): string {
  return new Date(
    new Date(isoDate).getTime() - INCREMENTAL_SAFETY_BUFFER_MS,
  ).toISOString();
}

function buildHeaders(
  credentials: ConnectorCredentials,
): Record<string, string> {
  return {
    Authorization: `Bearer ${credentials.apiToken}`,
    "Notion-Version": NOTION_API_VERSION,
    "Content-Type": "application/json",
  };
}

function parseNotionConfig(
  config: Record<string, unknown>,
): NotionConfig | null {
  const result = NotionConfigSchema.safeParse({ type: "notion", ...config });
  return result.success ? result.data : null;
}

function buildDatabaseQueryBody(params: {
  syncFrom?: string;
  cursor?: string;
  pageSize: number;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
    page_size: params.pageSize,
  };

  // Server-side incremental filter — only return pages edited after syncFrom.
  if (params.syncFrom) {
    body.filter = {
      timestamp: "last_edited_time",
      last_edited_time: { after: params.syncFrom },
    };
  }

  if (params.cursor) {
    body.start_cursor = params.cursor;
  }

  return body;
}

function buildSearchBody(params: {
  cursor?: string;
  pageSize: number;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    filter: { value: "page", property: "object" },
    sort: { direction: "ascending", timestamp: "last_edited_time" },
    page_size: params.pageSize,
  };

  if (params.cursor) {
    body.start_cursor = params.cursor;
  }

  return body;
}

function extractPageTitle(page: PageObjectResponse): string {
  const properties = page.properties;

  // Try common title property names first for efficiency
  for (const key of ["title", "Title", "Name", "name"]) {
    const prop = properties[key];
    if (prop && "type" in prop && prop.type === "title" && "title" in prop) {
      const titleProp = prop as {
        type: "title";
        title: Array<RichTextItemResponse>;
      };
      const text = titleProp.title.map((t) => t.plain_text).join("");
      if (text.trim()) return text.trim();
    }
  }

  // Fall back to first title-type property found
  for (const prop of Object.values(properties)) {
    if (prop && "type" in prop && prop.type === "title" && "title" in prop) {
      const titleProp = prop as {
        type: "title";
        title: Array<RichTextItemResponse>;
      };
      const text = titleProp.title.map((t) => t.plain_text).join("");
      if (text.trim()) return text.trim();
    }
  }

  return "Untitled";
}

function pageToDocument(
  page: PageObjectResponse,
  content: string,
): ConnectorDocument {
  const id = page.id;
  const title = extractPageTitle(page);

  // Database rows keep most of their facts in properties; a standalone page
  // has only its title, so this adds nothing for one.
  const properties = renderPageProperties(page.properties);
  const fullContent = [`# ${title}`, properties, content]
    .filter(Boolean)
    .join("\n\n");

  return {
    id,
    title,
    content: fullContent,
    sourceUrl: page.url,
    metadata: {
      notionPageId: id,
      lastEditedTime: page.last_edited_time,
      createdTime: page.created_time,
      archived: page.archived,
    },
    updatedAt: new Date(page.last_edited_time),
  };
}
