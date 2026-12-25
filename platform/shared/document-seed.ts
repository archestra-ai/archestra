/**
 * The data a page's document carries besides the session and bootstrap: the
 * reads its first screen shows, made by the backend while it prepares the
 * document, so the browser does not ask for them again.
 *
 * This module says which reads a URL gets and where each comes from. The
 * backend makes them as the visitor (`backend/src/server/spa`); the frontend
 * files each one under the cache key its query uses
 * (`frontend/src/lib/document-seed.ts`). Every read is a GET the visitor's
 * browser would make itself, so a read they may not make is simply left out.
 */

import type { ConnectPlatform } from "./connection-setup";

export type DocumentSeedId =
  | "siteNotification"
  | "sidebarConversations"
  | "sidebarPinnedProjects"
  | "sidebarPinnedApps"
  | "defaultCredentialsStatus"
  | "k8sCapabilities"
  | "sidebarRecentRuns"
  | "sidebarPinnedRuns"
  | "guardrailsDeployment"
  | "agentRun"
  | "mcpRegistryIssueIndex"
  | "newChatComposer"
  | "conversation"
  | "connectedClients"
  | "connectedDevices"
  | ConnectManifestSeedId;

/** The connect manifest of one system, which its query has in its key. */
type ConnectManifestSeedId = `connectManifest:${ConnectPlatform}`;

export interface DocumentSeedRead {
  id: DocumentSeedId;
  /** Path and query string of the API request. */
  url: string;
}

/** One read's answer, as the API returned it. */
export interface DocumentSeedEntry {
  id: DocumentSeedId;
  data: unknown;
}

/** The sidebar's conversation list. */
export const SIDEBAR_CONVERSATION_LIMIT = 50;

/** The sidebar's pinned projects. */
export const SIDEBAR_PINNED_PROJECTS_QUERY = {
  pinned: true,
  limit: 100,
  offset: 0,
} as const;

/** The sidebar's pinned apps. */
export const SIDEBAR_PINNED_APPS_QUERY = {
  limit: 100,
  offset: 0,
  pinned: true,
} as const;

// A sidebar page of runs. The sidebar renders every loaded run and offers
// "load more", so a short first page keeps the 79 KB-per-hundred payload out
// of every page's request burst; the palette pages further on demand.
export const MY_AGENT_RUNS_PAGE_SIZE = 20;

/** The query one page of the caller's runs sends, starting at `offset`. */
export function myAgentRunsPageQuery<Options extends { pinned?: boolean }>(
  options: Options,
  offset: number,
) {
  return {
    limit: MY_AGENT_RUNS_PAGE_SIZE,
    offset,
    sort: options.pinned ? ("pinned" as const) : ("recent" as const),
    ...options,
  };
}

/**
 * The conversation an existing-chat path (`/chat/<id>`) opens, or null. Other
 * `/chat/...` pages (`/chat/new`, `/chat/runs/<id>`) are not conversations.
 */
export function conversationIdOfPath(
  pathname: string | null | undefined,
): string | null {
  return CONVERSATION_PATH.exec(pathname ?? "")?.[1] ?? null;
}

/** The run an Agent Runtime run path (`/chat/runs/<id>`) opens, or null. */
export function runIdOfPath(
  pathname: string | null | undefined,
): string | null {
  return RUN_PATH.exec(pathname ?? "")?.[1] ?? null;
}

/**
 * Whether a `/chat` document's composer is seeded. The backend resolves the
 * starting agent from the member's and the organization's defaults; a URL
 * that names an agent or a project leaves that choice to the browser.
 */
export function seedsNewChatComposer(search: string | null): boolean {
  const params = new URLSearchParams(search ?? "");
  return !params.has("agentId") && !params.has("project");
}

/**
 * The reads a signed-in visitor's document gets. The signed-in shell's own
 * (the sidebar, the banner) go with every page; the rest depend on the page.
 */
export function documentSeedReads(page: {
  pathname: string;
  /** The document's query string, with or without its `?`. */
  search: string | null;
  features: { agentRuntime?: boolean; openappaEnabled?: boolean };
  /** The system the visitor's browser runs on, as the request says. */
  platform: ConnectPlatform;
}): DocumentSeedRead[] {
  const reads: DocumentSeedRead[] = [
    { id: "siteNotification", url: "/api/site-notification" },
    {
      id: "sidebarConversations",
      url: withQuery("/api/chat/conversations", {
        includeArtifacts: false,
        limit: SIDEBAR_CONVERSATION_LIMIT,
      }),
    },
    {
      id: "sidebarPinnedProjects",
      url: withQuery("/api/projects", SIDEBAR_PINNED_PROJECTS_QUERY),
    },
    {
      id: "sidebarPinnedApps",
      url: withQuery("/api/apps", SIDEBAR_PINNED_APPS_QUERY),
    },
    {
      id: "defaultCredentialsStatus",
      url: "/api/auth/default-credentials-status",
    },
    { id: "k8sCapabilities", url: "/api/k8s/capabilities" },
  ];
  if (page.features.agentRuntime) {
    reads.push(
      {
        id: "sidebarRecentRuns",
        url: withQuery(
          "/api/agent-runs",
          myAgentRunsPageQuery({ pinned: false }, 0),
        ),
      },
      {
        id: "sidebarPinnedRuns",
        url: withQuery(
          "/api/agent-runs",
          myAgentRunsPageQuery({ pinned: true }, 0),
        ),
      },
    );
  }
  if (page.features.openappaEnabled) {
    reads.push({
      id: "guardrailsDeployment",
      url: "/api/guardrails-deployment",
    });
  }
  const runId = runIdOfPath(page.pathname);
  if (runId) reads.push({ id: "agentRun", url: `/api/agent-runs/${runId}` });
  if (page.pathname === "/mcp/registry") {
    reads.push({
      id: "mcpRegistryIssueIndex",
      url: "/api/internal_mcp_catalog/registry/issue-index",
    });
  }
  // What the Connect page waits for. Not when each agent was last active: that
  // read can take seconds, and the page fills it in later.
  if (CONNECT_PATHS.has(page.pathname)) {
    reads.push(
      { id: "connectedClients", url: "/api/connected-clients?lastSeen=omit" },
      { id: "connectedDevices", url: "/api/connected-devices" },
      {
        id: `connectManifest:${page.platform}`,
        url: withQuery("/api/archestra-cli/connect-manifest", {
          platform: page.platform,
        }),
      },
    );
  }
  const conversationId = conversationIdOfPath(page.pathname);
  if (conversationId) {
    reads.push({
      id: "conversation",
      url: `/api/bootstrap/conversation/${conversationId}`,
    });
  } else if (page.pathname === "/chat" && seedsNewChatComposer(page.search)) {
    reads.push({ id: "newChatComposer", url: "/api/bootstrap/new-chat" });
  }
  return reads;
}

/**
 * Whether a read's answer may go into the document. An encrypted
 * conversation is left to the browser, which holds its key.
 */
export function isSeedable(entry: DocumentSeedEntry): boolean {
  if (entry.id !== "conversation") return true;
  const conversation = (
    entry.data as { conversation?: { encryptedChat?: unknown } } | null
  )?.conversation;
  return !!conversation && !conversation.encryptedChat;
}

// === Internal helpers

const CONNECT_PATHS: ReadonlySet<string> = new Set([
  "/connection",
  "/next/connection",
]);
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONVERSATION_PATH = new RegExp(`^/chat/(${UUID})$`, "i");
const RUN_PATH = new RegExp(`^/chat/runs/(${UUID})$`, "i");

function withQuery(
  path: string,
  query: Record<string, string | number | boolean>,
): string {
  const params = new URLSearchParams(
    Object.entries(query).map(([key, value]) => [key, String(value)]),
  );
  return `${path}?${params}`;
}
