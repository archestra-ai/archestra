import { PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
import logger from "@/logging";
import {
  InternalMcpCatalogSharedEnvironmentModel,
  McpServerModel,
  McpSharedEnvironmentReplicaModel,
} from "@/models";
import { port } from "@/models/ports";
import type { McpServer } from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";

/**
 * Runs a self-hosted MCP server in every environment it is shared with.
 *
 * Each install of the server gets a replica per shared environment (see
 * `McpSharedEnvironmentReplicaModel`): a deployment in that environment's
 * namespace, under that environment's network egress policy, with the
 * install's credentials. A caller in a shared environment is routed to its
 * environment's replica (`resolveCallerReplicaId`), so the server only ever
 * reaches what the caller's environment allows.
 *
 * `reconcileSharedEnvironmentReplicas` makes the stored and running replicas
 * match the server's shares and installs. It is idempotent: the server's
 * create, edit, install, uninstall and restore paths call it, environment
 * deletion calls it, and a sweep calls it for every shared server at startup
 * and on an interval, so a replica a crash or a failed teardown left behind is
 * eventually created or removed.
 */
export async function reconcileSharedEnvironmentReplicas(
  catalogId: string,
): Promise<void> {
  // One reconcile per server at a time in this process; a call made while one
  // runs waits for it and runs again, so it sees the state it was called for.
  const previous = inFlight.get(catalogId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => reconcile(catalogId));
  inFlight.set(catalogId, next);
  try {
    await next;
  } finally {
    if (inFlight.get(catalogId) === next) inFlight.delete(catalogId);
  }
}

/** Fire-and-forget form for request paths: failures are logged. */
export function reconcileSharedEnvironmentReplicasInBackground(
  catalogId: string,
): void {
  trackBackgroundWork(
    reconcileSharedEnvironmentReplicas(catalogId).catch((error) => {
      logger.error(
        { err: error, catalogId },
        "Failed to reconcile the environment replicas of an MCP server",
      );
    }),
  );
}

/** Reconciles every server that has, or should have, replicas. */
async function reconcileAllSharedEnvironmentReplicas(): Promise<void> {
  const catalogIds =
    await McpSharedEnvironmentReplicaModel.findCatalogIdsToReconcile();
  for (const catalogId of catalogIds) {
    try {
      await reconcileSharedEnvironmentReplicas(catalogId);
    } catch (error) {
      logger.error(
        { err: error, catalogId },
        "Failed to reconcile the environment replicas of an MCP server",
      );
    }
  }
}

/**
 * Starts the periodic sweep. Called once the runtime is up; the first sweep
 * runs right away so a restart picks up shares changed while it was down.
 */
export function startSharedEnvironmentReplicaSweep(): void {
  if (sweepTimer) return;
  const sweep = () =>
    trackBackgroundWork(
      reconcileAllSharedEnvironmentReplicas().catch((error) => {
        logger.error(
          { err: error },
          "Failed to sweep the environment replicas of MCP servers",
        );
      }),
    );
  sweep();
  sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

export function stopSharedEnvironmentReplicaSweep(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

/**
 * Stops sharing every server with an environment that is about to be deleted,
 * and tears down the copies they run there. Runs while the environment still
 * exists: a copy's namespace is read from it.
 */
export async function withdrawSharesFromEnvironment(
  environmentId: string,
): Promise<void> {
  const catalogIds =
    await InternalMcpCatalogSharedEnvironmentModel.getCatalogIdsForEnvironment(
      environmentId,
    );
  for (const catalogId of catalogIds) {
    await InternalMcpCatalogSharedEnvironmentModel.remove({
      catalogId,
      environmentId,
    });
    await reconcileSharedEnvironmentReplicas(catalogId);
  }
}

/**
 * The replica a caller reaches instead of `mcpServerId`, or null when the
 * install itself serves the caller.
 *
 * A self-hosted server shared into the caller's environment is reached
 * through the install's replica there. When that replica doesn't exist yet
 * (the share or install was just made) the call is refused rather than sent
 * to the server's own environment, whose network access the caller's
 * environment may not allow; a reconcile is started so a retry finds it.
 */
export async function resolveCallerReplicaId(params: {
  catalogItem: {
    id: string;
    serverType: string;
    name: string;
    environmentId: string | null;
    sharedEnvironmentIds: string[];
  };
  mcpServerId: string;
  callerEnvironmentId: string | null;
}): Promise<string | null> {
  const { catalogItem, mcpServerId, callerEnvironmentId } = params;
  if (
    catalogItem.serverType !== "local" ||
    callerEnvironmentId === null ||
    callerEnvironmentId === catalogItem.environmentId ||
    !catalogItem.sharedEnvironmentIds.includes(callerEnvironmentId)
  ) {
    return null;
  }
  const replica = await McpSharedEnvironmentReplicaModel.findReplica({
    mcpServerId,
    environmentId: callerEnvironmentId,
  });
  if (replica) return replica.id;
  reconcileSharedEnvironmentReplicasInBackground(catalogItem.id);
  throw new SharedEnvironmentReplicaUnavailableError(catalogItem.name);
}

/** The caller's copy of a shared server isn't deployed yet. */
export class SharedEnvironmentReplicaUnavailableError extends Error {
  constructor(serverName: string) {
    super(
      `The MCP server "${serverName}" is still being deployed in this environment. Try again in a minute.`,
    );
    this.name = "SharedEnvironmentReplicaUnavailableError";
  }
}

// ===== Internal helpers =====

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const inFlight = new Map<string, Promise<void>>();
let sweepTimer: NodeJS.Timeout | null = null;

async function reconcile(catalogId: string): Promise<void> {
  const catalog =
    catalogId === PLAYWRIGHT_MCP_CATALOG_ID
      ? null
      : await McpSharedEnvironmentReplicaModel.findRootCatalog(catalogId);
  const environmentIds =
    catalog?.serverType === "local"
      ? (
          await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
            catalogId,
          )
        ).filter((id) => id !== catalog.environmentId)
      : [];
  const installs =
    catalog && environmentIds.length > 0
      ? (await McpServerModel.findByCatalogId(catalogId)).filter(
          (install) =>
            install.serverType === "local" && install.replicaOfId === null,
        )
      : [];

  const replicas =
    catalog && installs.length > 0
      ? await McpSharedEnvironmentReplicaModel.upsert({
          catalog,
          installs,
          environmentIds,
        })
      : [];

  const wanted = new Set(replicas.map(({ server }) => server.id));
  const stale = (
    await McpSharedEnvironmentReplicaModel.findReplicasForCatalog(catalogId)
  ).filter((replica) => !wanted.has(replica.id));
  await McpSharedEnvironmentReplicaModel.remove(stale, {
    strictCleanup: false,
  });
  await McpSharedEnvironmentReplicaModel.deleteVariantsExcept({
    catalogId,
    keepEnvironmentIds: installs.length > 0 ? environmentIds : [],
  });

  if (!McpServerRuntimeManager.isEnabled) return;
  // An install waiting on a reinstall (a restored one, say) runs nowhere yet:
  // its replicas start with that reinstall, which reconciles again.
  const awaitingReinstall = new Set(
    installs
      .filter((install) => install.reinstallRequired)
      .map((install) => install.id),
  );
  for (const { server, created } of replicas) {
    if (server.replicaOfId && awaitingReinstall.has(server.replicaOfId)) {
      continue;
    }
    // A replica already running keeps running: an edit to the server restarts
    // it through its install (`restartServer` follows an install with its
    // replicas). A new replica, or one whose last start failed, starts here.
    if (
      created ||
      server.localInstallationStatus === "idle" ||
      server.localInstallationStatus === "error"
    ) {
      await startReplica(server);
    }
  }
}

async function startReplica(replica: McpServer): Promise<void> {
  const { broadcastMcpInstallationStatus } = await port(
    "mcpInstallationEvents",
  );
  try {
    await McpServerRuntimeManager.startServer(replica);
    await McpServerModel.updateInstallationStatuses({
      ids: [replica.id],
      status: "success",
      error: null,
    });
    broadcastMcpInstallationStatus(replica.id, "success", null);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(
      { err: error, mcpServerId: replica.id },
      "Failed to start an environment replica of an MCP server",
    );
    await McpServerModel.updateInstallationStatuses({
      ids: [replica.id],
      status: "error",
      error: message,
    });
    broadcastMcpInstallationStatus(replica.id, "error", message);
  }
}
