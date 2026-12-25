import type { archestraApiTypes } from "@archestra/shared";
import type {
  DocumentSeedEntry,
  DocumentSeedId,
} from "@archestra/shared/document-seed";
import type { QueryClient } from "@tanstack/react-query";
import {
  agentRunQueryKey,
  myAgentRunsQueryKey,
  SIDEBAR_PINNED_RUNS,
  SIDEBAR_RECENT_RUNS,
} from "@/lib/agent-runs-query-keys";
import { appsQueryKey, SIDEBAR_PINNED_APPS_QUERY } from "@/lib/app.query";
import { authQueryKeys } from "@/lib/auth/auth.query";
import {
  conversationQueryKey,
  conversationsQueryKey,
} from "@/lib/chat/conversations-query-key";
import { newChatSeedQueries } from "@/lib/chat/new-chat-seed";
import { connectManifestQueryKey } from "@/lib/connect-program.query";
import { connectedClientKeys } from "@/lib/connected-client.query";
import { connectedDevicesQueryKey } from "@/lib/connected-device.query";
import { environmentKeys } from "@/lib/environment.query";
import { guardrailsDeploymentQueryKey } from "@/lib/guardrails-deployment.query";
import { mcpRegistryIssueIndexQueryKey } from "@/lib/mcp/mcp-registry.query";
import {
  projectListQueryKey,
  SIDEBAR_PINNED_PROJECTS_QUERY,
} from "@/lib/projects/projects.query";
import { siteNotificationKeys } from "@/lib/site-notification.query";

/**
 * Files what the backend read for this document (see
 * `@archestra/shared/document-seed`) under the keys the app's queries use, so
 * the first screen renders from the cache and none of those queries asks
 * again while the data is fresh. Call it on a new query cache, before
 * anything renders.
 */
export function applyDocumentSeeds(
  queryClient: QueryClient,
  seeds: DocumentSeedEntry[],
): void {
  for (const seed of seeds) {
    for (const { queryKey, data } of SEED_QUERIES[seed.id](seed.data)) {
      queryClient.setQueryData(queryKey, data);
    }
  }
}

// === Internal helpers

type SeedQuery = { queryKey: readonly unknown[]; data: unknown };

/** One page of an infinite list, as its query holds it. */
const firstPage = (page: unknown) => ({ pages: [page], pageParams: [0] });

/**
 * For each read, the cache entries its answer fills. The keys come from the
 * modules the queries themselves use, so a renamed key cannot leave a seed
 * writing a stale one.
 */
const SEED_QUERIES: Record<DocumentSeedId, (data: unknown) => SeedQuery[]> = {
  siteNotification: (data) => [
    { queryKey: siteNotificationKeys.active(), data },
  ],
  sidebarConversations: (data) => [{ queryKey: conversationsQueryKey(), data }],
  sidebarPinnedProjects: (data) => [
    { queryKey: projectListQueryKey(SIDEBAR_PINNED_PROJECTS_QUERY), data },
  ],
  sidebarPinnedApps: (data) => [
    { queryKey: appsQueryKey(SIDEBAR_PINNED_APPS_QUERY), data },
  ],
  defaultCredentialsStatus: (data) => [
    {
      queryKey: authQueryKeys.defaultCredentialsEnabled(),
      data:
        (data as archestraApiTypes.GetDefaultCredentialsStatusResponses["200"])
          ?.enabled ?? false,
    },
  ],
  k8sCapabilities: (data) => [
    { queryKey: environmentKeys.k8sCapabilities(), data },
  ],
  sidebarRecentRuns: (data) => [
    {
      queryKey: myAgentRunsQueryKey(SIDEBAR_RECENT_RUNS),
      data: firstPage(data),
    },
  ],
  sidebarPinnedRuns: (data) => [
    {
      queryKey: myAgentRunsQueryKey(SIDEBAR_PINNED_RUNS),
      data: firstPage(data),
    },
  ],
  guardrailsDeployment: (data) => [
    { queryKey: guardrailsDeploymentQueryKey, data },
  ],
  agentRun: (data) => [
    {
      queryKey: agentRunQueryKey(
        (data as archestraApiTypes.GetMyAgentRunResponses["200"]).id,
      ),
      data,
    },
  ],
  mcpRegistryIssueIndex: (data) => [
    { queryKey: mcpRegistryIssueIndexQueryKey, data },
  ],
  newChatComposer: (data) =>
    newChatSeedQueries(
      data as archestraApiTypes.GetNewChatBootstrapResponses["200"],
    ),
  connectedClients: (data) => [{ queryKey: connectedClientKeys.mine(), data }],
  connectedDevices: (data) => [{ queryKey: connectedDevicesQueryKey, data }],
  "connectManifest:macos": (data) => [
    { queryKey: connectManifestQueryKey("macos"), data },
  ],
  "connectManifest:linux": (data) => [
    { queryKey: connectManifestQueryKey("linux"), data },
  ],
  "connectManifest:windows": (data) => [
    { queryKey: connectManifestQueryKey("windows"), data },
  ],
  conversation: (data) => {
    const { conversation, composer } =
      data as archestraApiTypes.GetConversationBootstrapResponses["200"];
    return [
      { queryKey: conversationQueryKey(conversation.id), data: conversation },
      ...newChatSeedQueries(composer),
    ];
  },
};
