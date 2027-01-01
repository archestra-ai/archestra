import { DocsPage, getDocsUrl } from "@archestra/shared";

/**
 * Connections each backend process opens besides its query and Guardrails
 * pools: the cache store's pool (cache-manager.ts) and the LISTEN/NOTIFY
 * clients. The Helm chart reserves the same numbers when it splits
 * `archestra.database.connectionBudget` (databaseBudgetSplit in _helpers.tpl).
 */
const CACHE_POOL_CONNECTIONS = 10;
const LISTENER_CONNECTIONS = 2;

/** Where an operator reads how to size pools against the server. */
const CONNECTION_CAPACITY_DOCS_URL = getDocsUrl(
  DocsPage.PlatformDeploymentDatabase,
  "connection-capacity",
);

/** What to change when the server has fewer connections than the pods open. */
export const CONNECTION_CAPACITY_REMEDY = `Set archestra.database.connectionBudget in the Helm chart (or lower ARCHESTRA_DATABASE_POOL_MAX) so every backend pod's pools fit within PostgreSQL max_connections, or raise max_connections. See ${CONNECTION_CAPACITY_DOCS_URL}`;

/**
 * The most connections the deployment's backend pods can hold open at once.
 * @public — exported for testability
 */
export function peakConnectionDemand(params: {
  queryPool: number;
  guardrailsPool: number;
  peakBackendPods: number;
}) {
  const connectionsPerPod =
    params.queryPool +
    CACHE_POOL_CONNECTIONS +
    LISTENER_CONNECTIONS +
    params.guardrailsPool;
  return {
    queryPool: params.queryPool,
    cachePool: CACHE_POOL_CONNECTIONS,
    listeners: LISTENER_CONNECTIONS,
    guardrailsPool: params.guardrailsPool,
    connectionsPerPod,
    peakBackendPods: params.peakBackendPods,
    peakConnections: connectionsPerPod * params.peakBackendPods,
  };
}
