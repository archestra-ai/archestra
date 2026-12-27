import type {
  ConnectorCredentials,
  ConnectorDocument,
  ConnectorSyncBatch,
  ZendeskCheckpoint,
  ZendeskConfig,
  UpstreamListing,
} from "@/types";
import { ZendeskConfigSchema } from "@/types";
import { stripHtmlTags } from "@/utils/strip-html";
import { BaseConnector, truncateConnectorContent } from "../base-connector";

const DEFAULT_BATCH_SIZE = 100;
const COMMENTS_PAGE_SIZE = 100;
const ARTICLES_PAGE_SIZE = 100;
const MAX_CONTENT_LENGTH = 500_000;
/** Re-read this much before the committed high-water mark (clock skew, late events). */
const SAFETY_BUFFER_SECONDS = 5 * 60;
/** The incremental export rejects a start_time less than a minute old. */
const EXPORT_MIN_AGE_SECONDS = 60;
/** Waits on a 429 `Retry-After` before giving up on a request. */
const MAX_RATE_LIMIT_WAITS = 3;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 120_000;
/** Read-only access to every Zendesk resource the connector reads. */
const OAUTH_SCOPE = "read";
/** Renew an access token this long before Zendesk says it expires. */
const TOKEN_RENEW_MARGIN_SECONDS = 60;

/**
 * Zendesk Support tickets, and optionally Help Center articles.
 *
 * Tickets come from the cursor-based incremental export, which reports every
 * ticket whose `generated_timestamp` moved since `start_time`, deletions
 * included (status `deleted`). One document per ticket: subject, description
 * and comments. A sweep stores the export cursor after each page so an
 * interrupted run resumes where it stopped; once the stream ends the cursor is
 * dropped and `lastSyncedAt` (the high-water `generated_timestamp`) becomes the
 * next sweep's lower bound, less a safety buffer.
 *
 * Tickets the export reports as deleted, or that no longer pass the status and
 * tag filters, are yielded as `removed_upstream` skips so any indexed copy is
 * retired rather than left stale.
 *
 * Authentication is OAuth: a confidential client's identifier (config) and
 * secret (`apiToken`) get short-lived access tokens through the client
 * credentials grant. Zendesk retires API tokens on 2027-04-30, and accounts
 * created since 2026-07-28 cannot use them at all.
 */
export class ZendeskConnector extends BaseConnector {
  type = "zendesk" as const;

  async validateConfig(
    config: Record<string, unknown>,
  ): Promise<{ valid: boolean; error?: string }> {
    return this.validateConfigWithSchema({
      config,
      parser: parseConfig,
      label: "Zendesk",
      invalidConfigError:
        "Invalid Zendesk configuration: zendeskUrl (string) is required",
      extraChecks: (parsed) =>
        /^https?:\/\/.+/.test(parsed.zendeskUrl)
          ? null
          : "zendeskUrl must be a valid HTTP(S) URL",
    });
  }

  async testConnection(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): Promise<{ success: boolean; error?: string }> {
    const config = parseConfig(params.config);
    if (!config) {
      return { success: false, error: "Invalid Zendesk configuration" };
    }

    return this.runConnectionTest({
      label: "Zendesk",
      probe: async () => {
        const auth = createAuth(config, params.credentials);
        const data = await this.getJson<{ user?: ZendeskUser }>(
          this.joinUrl(config.zendeskUrl, "/api/v2/users/me.json"),
          auth,
        );
        // Zendesk answers /users/me for an unauthenticated caller with an
        // anonymous user (no id) instead of a 401.
        if (!data.user?.id) {
          throw new Error(
            "Zendesk did not identify a user for this OAuth client.",
          );
        }
        // The incremental ticket export is admin-only.
        if (data.user.role !== "admin") {
          throw new Error(
            `The incremental ticket export needs a Zendesk admin, but this account's role is "${data.user.role ?? "unknown"}".`,
          );
        }
      },
    });
  }

  async *listUpstream(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
  }): AsyncGenerator<UpstreamListing> {
    const config = parseConfig(params.config);
    if (!config) throw new Error("Invalid Zendesk configuration");
    // Deleted tickets arrive in the ticket export; articles are never reported.
    if (config.includeHelpCenterArticles !== true) return;
    const auth = createAuth(config, params.credentials);
    const sourceIds: string[] = [];
    for await (const { articles } of this.articlePages({
      config,
      auth,
      startTime: 0,
    })) {
      sourceIds.push(
        ...articles
          .filter((article) => !article.draft)
          .map((article) => articleSourceId(article.id)),
      );
    }
    yield { metadataFilter: { kind: "article" }, sourceIds };
  }

  async *sync(params: {
    config: Record<string, unknown>;
    credentials: ConnectorCredentials;
    checkpoint: Record<string, unknown> | null;
    startTime?: Date;
    endTime?: Date;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const config = parseConfig(params.config);
    if (!config) {
      throw new Error("Invalid Zendesk configuration");
    }
    const auth = createAuth(config, params.credentials);
    const stored = (params.checkpoint as ZendeskCheckpoint | null) ?? null;
    let checkpoint = zendeskCheckpoint({
      lastSyncedAt: stored?.lastSyncedAt,
      ticketCursor: stored?.ticketCursor,
      articlesLastSyncedAt: stored?.articlesLastSyncedAt,
    });
    const includeArticles = config.includeHelpCenterArticles === true;

    this.log.debug(
      { zendeskUrl: config.zendeskUrl, includeArticles, checkpoint },
      "Starting sync",
    );

    for await (const page of this.syncTickets({
      config,
      auth,
      checkpoint,
      startTime: params.startTime,
    })) {
      checkpoint = page.checkpoint;
      yield {
        ...page,
        hasMore: page.hasMore || includeArticles,
      };
    }

    if (includeArticles) {
      yield* this.syncArticles({ config, auth, checkpoint });
    }
  }

  // ===== Tickets =====

  private async *syncTickets(params: {
    config: ZendeskConfig;
    auth: ZendeskAuth;
    checkpoint: ZendeskCheckpoint;
    startTime: Date | undefined;
  }): AsyncGenerator<ConnectorSyncBatch & { checkpoint: ZendeskCheckpoint }> {
    const { config, auth } = params;
    const perPage = config.batchSize ?? DEFAULT_BATCH_SIZE;
    const statuses = config.ticketStatuses?.length
      ? new Set(config.ticketStatuses.map((s) => s.trim().toLowerCase()))
      : null;
    const tagsToSkip = new Set(
      (config.tagsToSkip ?? []).map((t) => t.trim().toLowerCase()),
    );

    let checkpoint = params.checkpoint;
    let cursor = checkpoint.ticketCursor;
    let endOfStream = false;

    while (!endOfStream) {
      const query = new URLSearchParams({ per_page: String(perPage) });
      if (cursor) {
        query.set("cursor", cursor);
      } else {
        query.set(
          "start_time",
          String(exportStartTime(checkpoint.lastSyncedAt, params.startTime)),
        );
      }
      const page = await this.getJson<ZendeskTicketExportPage>(
        this.joinUrl(
          config.zendeskUrl,
          `/api/v2/incremental/tickets/cursor.json?${query}`,
        ),
        auth,
      );
      const tickets = page.tickets ?? [];
      // A page without a next cursor cannot be continued, whatever it says.
      endOfStream = page.end_of_stream !== false || !page.after_cursor;
      cursor = endOfStream ? undefined : (page.after_cursor ?? undefined);

      const documents: ConnectorDocument[] = [];
      for (const ticket of tickets) {
        const exclusion = ticketExclusion(ticket, statuses, tagsToSkip);
        if (exclusion) {
          this.trackSkipped({
            itemId: ticket.id,
            sourceId: ticketSourceId(ticket.id),
            name: `Ticket #${ticket.id}`,
            reason: exclusion,
            category: "removed_upstream",
          });
          continue;
        }
        // Comments are most of a ticket's content: without them, keep the
        // last complete indexed copy instead of overwriting it.
        const comments = await this.safeItemFetch({
          fetch: () => this.fetchComments(config, auth, ticket.id),
          fallback: null,
          itemId: ticket.id,
          resource: "comments",
          itemUnavailable: true,
        });
        if (!comments) continue;
        documents.push(ticketToDocument(ticket, comments, config.zendeskUrl));
      }

      checkpoint = zendeskCheckpoint({
        lastSyncedAt: laterIso(
          checkpoint.lastSyncedAt,
          ticketHighWater(tickets),
        ),
        ticketCursor: cursor,
        articlesLastSyncedAt: checkpoint.articlesLastSyncedAt,
      });

      this.log.debug(
        {
          ticketCount: tickets.length,
          documentCount: documents.length,
          endOfStream,
        },
        "Ticket export page processed",
      );

      yield {
        documents,
        failures: this.flushFailures(),
        skipped: this.flushSkipped(),
        checkpoint,
        hasMore: !endOfStream,
      };
    }
  }

  /**
   * Every comment on a ticket, oldest first, with author names from the
   * `users` sideload. Null author names fall back to the author id.
   */
  private async fetchComments(
    config: ZendeskConfig,
    auth: ZendeskAuth,
    ticketId: number,
  ): Promise<RenderedComment[]> {
    const query = new URLSearchParams({
      "page[size]": String(COMMENTS_PAGE_SIZE),
      include: "users",
    });
    let url: string | null = this.joinUrl(
      config.zendeskUrl,
      `/api/v2/tickets/${ticketId}/comments.json?${query}`,
    );
    const rendered: RenderedComment[] = [];
    while (url) {
      const page: ZendeskCommentsPage = await this.getJson<ZendeskCommentsPage>(
        url,
        auth,
      );
      const names = new Map(
        (page.users ?? []).map((user) => [user.id, user.name]),
      );
      for (const comment of page.comments ?? []) {
        rendered.push({
          author:
            names.get(comment.author_id ?? -1) ??
            (comment.author_id ? `User ${comment.author_id}` : "Unknown"),
          createdAt: comment.created_at,
          isPublic: comment.public !== false,
          body: (comment.plain_body ?? comment.body ?? "").trim(),
        });
      }
      const next = page.meta?.has_more ? page.links?.next : null;
      url =
        next && (page.comments?.length ?? 0) > 0
          ? this.sameOriginUrl(config.zendeskUrl, next)
          : null;
    }
    return rendered;
  }

  // ===== Help Center articles =====

  /**
   * Published Help Center articles updated since the last article sweep.
   * The article mark is committed only when the sweep ends, so an
   * interrupted sweep starts over rather than skipping articles.
   */
  private async *syncArticles(params: {
    config: ZendeskConfig;
    auth: ZendeskAuth;
    checkpoint: ZendeskCheckpoint;
  }): AsyncGenerator<ConnectorSyncBatch> {
    const { config, auth, checkpoint } = params;
    const startTime = checkpoint.articlesLastSyncedAt
      ? Math.max(
          0,
          toUnixSeconds(checkpoint.articlesLastSyncedAt) -
            SAFETY_BUFFER_SECONDS,
        )
      : 0;
    let highWater = checkpoint.articlesLastSyncedAt;

    for await (const { articles: fresh, hasMore } of this.articlePages({
      config,
      auth,
      startTime,
    })) {
      const documents: ConnectorDocument[] = [];
      for (const article of fresh) {
        if (article.draft) {
          this.trackSkipped({
            itemId: article.id,
            sourceId: articleSourceId(article.id),
            name: article.title ?? `Article ${article.id}`,
            reason: "Draft article",
            category: "removed_upstream",
          });
          continue;
        }
        documents.push(articleToDocument(article, config.zendeskUrl));
      }
      highWater = laterIso(
        highWater,
        latestIso(fresh.map((article) => article.updated_at)),
      );

      this.log.debug(
        {
          articleCount: fresh.length,
          documentCount: documents.length,
          hasMore,
        },
        "Help Center article page processed",
      );

      yield {
        documents,
        failures: this.flushFailures(),
        skipped: this.flushSkipped(),
        checkpoint: hasMore
          ? checkpoint
          : zendeskCheckpoint({
              lastSyncedAt: checkpoint.lastSyncedAt,
              articlesLastSyncedAt: highWater,
            }),
        hasMore,
      };
    }
  }

  /** Pages of the article feed from `startTime`, each article once. */
  private async *articlePages(params: {
    config: ZendeskConfig;
    auth: ZendeskAuth;
    startTime: number;
  }): AsyncGenerator<{
    articles: NonNullable<ZendeskArticlesPage["articles"]>;
    hasMore: boolean;
  }> {
    const { config, auth, startTime } = params;
    const query = new URLSearchParams({
      start_time: String(startTime),
      per_page: String(ARTICLES_PAGE_SIZE),
      sort_by: "updated_at",
      sort_order: "asc",
    });
    let url: string | null = this.joinUrl(
      config.zendeskUrl,
      `/api/v2/help_center/incremental/articles.json?${query}`,
    );
    let pageNumber = 1;
    // Time-based exports can hand back a `next_page` on every page, repeating
    // the boundary article; a URL already read, or a page with no article not
    // already seen, ends the sweep.
    const requested = new Set<string>();
    const seenIds = new Set<number>();

    while (url) {
      requested.add(url);
      const page: ZendeskArticlesPage = await this.getJson<ZendeskArticlesPage>(
        url,
        auth,
      );
      const fresh = (page.articles ?? []).filter(
        (article) => !seenIds.has(article.id),
      );
      for (const article of fresh) seenIds.add(article.id);

      // Follow `next_page` when Zendesk sends one; otherwise a full page
      // means there may be another.
      let nextUrl: string | null = null;
      if (fresh.length > 0) {
        if (page.next_page) {
          nextUrl = this.sameOriginUrl(config.zendeskUrl, page.next_page);
        } else if (
          page.next_page === undefined &&
          (page.articles?.length ?? 0) >= ARTICLES_PAGE_SIZE
        ) {
          pageNumber++;
          query.set("page", String(pageNumber));
          nextUrl = this.joinUrl(
            config.zendeskUrl,
            `/api/v2/help_center/incremental/articles.json?${query}`,
          );
        }
      }
      url = nextUrl && !requested.has(nextUrl) ? nextUrl : null;

      yield { articles: fresh, hasMore: url !== null };
    }
  }

  // ===== HTTP =====

  /**
   * GET a Zendesk JSON endpoint. Rate-limited responses wait out
   * `Retry-After` (the incremental export allows 10 requests a minute) before
   * trying again. A 401 gets one fresh access token, in case the cached one
   * expired early or was revoked; other errors throw.
   */
  private async getJson<T>(url: string, auth: ZendeskAuth): Promise<T> {
    let rateLimitWaits = 0;
    let renewedAfter401 = false;
    for (;;) {
      await this.rateLimit();
      const response = await this.fetchWithRetry(url, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${await this.accessToken(auth)}`,
        },
      });
      if (response.status === 401 && !renewedAfter401) {
        renewedAfter401 = true;
        auth.accessToken = undefined;
        continue;
      }
      if (response.status === 429 && rateLimitWaits < MAX_RATE_LIMIT_WAITS) {
        rateLimitWaits++;
        const waitMs = retryAfterMs(response.headers.get("Retry-After"));
        this.log.warn(
          { connectorType: this.type, waitMs, attempt: rateLimitWaits },
          "Zendesk rate limit reached, waiting before retrying",
        );
        await sleep(waitMs);
        continue;
      }
      if (!response.ok) {
        const body = await response.text();
        throw new Error(
          `Zendesk API error: HTTP ${response.status} - ${body.slice(0, 500)}`,
        );
      }
      return (await response.json()) as T;
    }
  }

  /**
   * The cached access token, or a new one from the client credentials grant
   * when there is none or it is about to expire. The grant issues no refresh
   * token; asking again with the client secret is how a token is renewed.
   */
  private async accessToken(auth: ZendeskAuth): Promise<string> {
    if (
      auth.accessToken &&
      (auth.renewAt === undefined || Date.now() < auth.renewAt)
    ) {
      return auth.accessToken;
    }
    const response = await this.fetchWithRetry(
      this.joinUrl(auth.zendeskUrl, "/oauth/tokens"),
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: auth.clientId,
          client_secret: auth.clientSecret,
          scope: OAUTH_SCOPE,
        }).toString(),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      throw new Error(
        `Zendesk did not issue an access token for this OAuth client: HTTP ${response.status} - ${body.slice(0, 500)}`,
      );
    }
    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error("Zendesk's token response had no access token");
    }
    auth.accessToken = data.access_token;
    // Clients created before 2026-04-30 may get tokens that never expire.
    auth.renewAt =
      typeof data.expires_in === "number"
        ? Date.now() +
          Math.max(0, data.expires_in - TOKEN_RENEW_MARGIN_SECONDS) * 1000
        : undefined;
    return auth.accessToken;
  }

  /**
   * A pagination link re-rooted on the configured Zendesk URL, so the
   * credentials are only ever sent to the host the admin entered.
   */
  private sameOriginUrl(baseUrl: string, link: string): string {
    const parsed = new URL(link, baseUrl);
    return this.joinUrl(baseUrl, `${parsed.pathname}${parsed.search}`);
  }
}

// ===== Internal helpers =====

interface ZendeskUser {
  id: number | null;
  name?: string | null;
  role?: string | null;
}

interface ZendeskTicket {
  id: number;
  subject?: string | null;
  description?: string | null;
  status?: string | null;
  priority?: string | null;
  type?: string | null;
  tags?: string[] | null;
  requester_id?: number | null;
  assignee_id?: number | null;
  group_id?: number | null;
  organization_id?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
  generated_timestamp?: number | null;
  via?: { channel?: string | null } | null;
}

interface ZendeskTicketExportPage {
  tickets?: ZendeskTicket[];
  after_cursor?: string | null;
  end_of_stream?: boolean;
}

interface ZendeskComment {
  id: number;
  author_id?: number | null;
  body?: string | null;
  plain_body?: string | null;
  public?: boolean;
  created_at?: string | null;
}

interface ZendeskCommentsPage {
  comments?: ZendeskComment[];
  users?: Array<{ id: number; name: string }>;
  meta?: { has_more?: boolean };
  links?: { next?: string | null };
}

interface ZendeskArticle {
  id: number;
  title?: string | null;
  body?: string | null;
  html_url?: string | null;
  draft?: boolean;
  locale?: string | null;
  section_id?: number | null;
  label_names?: string[] | null;
  created_at?: string | null;
  updated_at?: string | null;
}

interface ZendeskArticlesPage {
  articles?: ZendeskArticle[];
  next_page?: string | null;
}

interface RenderedComment {
  author: string;
  createdAt: string | null | undefined;
  isPublic: boolean;
  body: string;
}

function parseConfig(config: Record<string, unknown>): ZendeskConfig | null {
  const result = ZendeskConfigSchema.safeParse({ type: "zendesk", ...config });
  return result.success ? result.data : null;
}

/**
 * OAuth state for one sync or connection test: the client, and the access
 * token it last got. Never logged, and its values never appear in errors.
 */
interface ZendeskAuth {
  zendeskUrl: string;
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  /** Epoch ms after which the token is renewed; unset when it does not expire. */
  renewAt?: number;
}

function createAuth(
  config: ZendeskConfig,
  credentials: ConnectorCredentials,
): ZendeskAuth {
  const clientSecret = credentials.apiToken?.trim();
  if (!clientSecret) {
    throw new Error("Zendesk needs the secret of the OAuth client");
  }
  return {
    zendeskUrl: config.zendeskUrl,
    clientId: config.clientId,
    clientSecret,
  };
}

/** A checkpoint carrying only the fields that are set. */
function zendeskCheckpoint(fields: {
  lastSyncedAt?: string;
  ticketCursor?: string;
  articlesLastSyncedAt?: string;
}): ZendeskCheckpoint {
  const checkpoint: ZendeskCheckpoint = { type: "zendesk" };
  if (fields.lastSyncedAt) checkpoint.lastSyncedAt = fields.lastSyncedAt;
  if (fields.ticketCursor) checkpoint.ticketCursor = fields.ticketCursor;
  if (fields.articlesLastSyncedAt) {
    checkpoint.articlesLastSyncedAt = fields.articlesLastSyncedAt;
  }
  return checkpoint;
}

function ticketSourceId(id: number): string {
  return `ticket:${id}`;
}

function articleSourceId(id: number): string {
  return `article:${id}`;
}

/** Why a ticket must not be (or stay) indexed, or null to index it. */
function ticketExclusion(
  ticket: ZendeskTicket,
  statuses: Set<string> | null,
  tagsToSkip: Set<string>,
): string | null {
  const status = (ticket.status ?? "").toLowerCase();
  if (status === "deleted") return "Deleted in Zendesk";
  if (statuses && !statuses.has(status)) {
    return `Status "${status}" is not in the selected ticket statuses`;
  }
  const skippedTag = (ticket.tags ?? []).find((tag) =>
    tagsToSkip.has(tag.toLowerCase()),
  );
  if (skippedTag) return `Tagged "${skippedTag}", which is skipped`;
  return null;
}

function ticketToDocument(
  ticket: ZendeskTicket,
  comments: RenderedComment[],
  zendeskUrl: string,
): ConnectorDocument {
  const subject = ticket.subject?.trim() || "(no subject)";
  const tags = ticket.tags ?? [];
  const lines: string[] = [
    `# ${subject}`,
    "",
    [
      `Ticket #${ticket.id}`,
      ticket.status && `Status: ${ticket.status}`,
      ticket.priority && `Priority: ${ticket.priority}`,
      ticket.type && `Type: ${ticket.type}`,
    ]
      .filter(Boolean)
      .join(" | "),
  ];
  if (tags.length > 0) lines.push(`Tags: ${tags.join(", ")}`);
  lines.push("", "## Description", "", ticket.description?.trim() ?? "");

  // Zendesk stores the description as the ticket's first comment, but sorts
  // comments by creation second and then id, so a reply made in the same
  // second can come before it. Drop the comment that matches it instead.
  // The description is Markdown while `plain_body` keeps HTML entities, so
  // compare letters and digits only. Without a match, keep every comment.
  const description = comparableText(ticket.description ?? "");
  const descriptionIndex = description
    ? comments.findIndex((c) => comparableText(c.body) === description)
    : -1;
  const replies = comments.filter(
    (c, index) => index !== descriptionIndex && c.body,
  );
  if (replies.length > 0) {
    lines.push("", "## Comments");
    for (const comment of replies) {
      const label = comment.isPublic ? "" : " (internal note)";
      const when = comment.createdAt ? ` on ${comment.createdAt}` : "";
      lines.push("", `### ${comment.author}${when}${label}`, "", comment.body);
    }
  }

  const { content, truncation } = truncateConnectorContent({
    content: lines.join("\n"),
    maxLength: MAX_CONTENT_LENGTH,
  });

  return {
    id: ticketSourceId(ticket.id),
    title: `Ticket #${ticket.id}: ${subject}`,
    content,
    ...(truncation ? { contentTruncation: truncation } : {}),
    sourceUrl: `${zendeskUrl}/agent/tickets/${ticket.id}`,
    updatedAt: ticket.updated_at ? new Date(ticket.updated_at) : undefined,
    metadata: {
      kind: "ticket",
      ticketId: ticket.id,
      status: ticket.status ?? null,
      priority: ticket.priority ?? null,
      ticketType: ticket.type ?? null,
      tags,
      requesterId: ticket.requester_id ?? null,
      assigneeId: ticket.assignee_id ?? null,
      groupId: ticket.group_id ?? null,
      organizationId: ticket.organization_id ?? null,
      channel: ticket.via?.channel ?? null,
      createdAt: ticket.created_at ?? null,
      updatedAt: ticket.updated_at ?? null,
    },
  };
}

function articleToDocument(
  article: ZendeskArticle,
  zendeskUrl: string,
): ConnectorDocument {
  const title = article.title?.trim() || `Article ${article.id}`;
  const { content, truncation } = truncateConnectorContent({
    content: `# ${title}\n\n${stripHtmlTags(article.body ?? "")}`,
    maxLength: MAX_CONTENT_LENGTH,
  });
  return {
    id: articleSourceId(article.id),
    title,
    content,
    ...(truncation ? { contentTruncation: truncation } : {}),
    sourceUrl: article.html_url ?? `${zendeskUrl}/hc/articles/${article.id}`,
    updatedAt: article.updated_at ? new Date(article.updated_at) : undefined,
    metadata: {
      kind: "article",
      articleId: article.id,
      locale: article.locale ?? null,
      sectionId: article.section_id ?? null,
      labels: article.label_names ?? [],
      createdAt: article.created_at ?? null,
      updatedAt: article.updated_at ?? null,
    },
  };
}

/**
 * Lower bound of a fresh export sweep, in Unix seconds: the committed
 * high-water mark less the safety buffer, else the run's start time, else the
 * beginning. Never later than a minute ago, which the export refuses.
 */
function exportStartTime(
  lastSyncedAt: string | undefined,
  startTime: Date | undefined,
): number {
  const latestAllowed = Math.floor(Date.now() / 1000) - EXPORT_MIN_AGE_SECONDS;
  const from = lastSyncedAt
    ? toUnixSeconds(lastSyncedAt) - SAFETY_BUFFER_SECONDS
    : startTime
      ? Math.floor(startTime.getTime() / 1000)
      : 0;
  return Math.max(0, Math.min(from, latestAllowed));
}

/**
 * Latest export position in a page, as ISO. The export filters on
 * `generated_timestamp`, not `updated_at` (which only moves on ticket
 * events), so that is the mark to resume from.
 */
function ticketHighWater(tickets: ZendeskTicket[]): string | undefined {
  return latestIso(
    tickets.map((ticket) =>
      typeof ticket.generated_timestamp === "number"
        ? new Date(ticket.generated_timestamp * 1000).toISOString()
        : ticket.updated_at,
    ),
  );
}

function latestIso(
  values: Array<string | null | undefined>,
): string | undefined {
  let latest: number | undefined;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (Number.isNaN(time)) continue;
    if (latest === undefined || time > latest) latest = time;
  }
  return latest === undefined ? undefined : new Date(latest).toISOString();
}

function laterIso(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function toUnixSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

/** Letters and digits only, without HTML entities, for loose text equality. */
function comparableText(text: string): string {
  return text
    .replace(/&(?:#\d+|#x[\da-f]+|[a-z]+);/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function retryAfterMs(header: string | null): number {
  const seconds = header ? Number.parseFloat(header) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
