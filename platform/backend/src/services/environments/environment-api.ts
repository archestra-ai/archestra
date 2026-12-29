import { assertNotManaged } from "@/auth/iac-managed-lock";
import { assertOrchestratorSupportsEnvironment } from "@/docker/settings-check";
import { assertNodePlacementDeclared } from "@/k8s/environment-node-placement";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import {
  EnvironmentLabelModel,
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpServerModel,
  OrganizationModel,
} from "@/models";
import { port } from "@/models/ports";
import { reconcileCatalogDeployments } from "@/services/environments/deployment-reconciliation";
import {
  createEnvironment,
  assertEnvironmentDeletable,
  deleteEnvironment,
  updateEnvironment,
} from "@/services/environments/environment";
import type { InstallStatusReporter } from "@/services/mcp-catalog-update";
import { withdrawSharesFromEnvironment } from "@/services/mcp-shared-environment-replicas";
import {
  ApiError,
  type CreateEnvironment,
  type Environment,
  type NetworkPolicy,
  type InsertAuditLog,
  type UpdateEnvironment,
} from "@/types";
import {
  listEnvironmentDependents,
  reassignEnvironmentDependents,
} from "./environment-dependents";

/**
 * What a person or an agent asks of environments, for the REST routes and the
 * built-in tools alike: the cluster checks before a write and the
 * reconciliation of running MCP servers after one live here, around the
 * writes in `environment.ts`.
 */

/** One environment of the organization with its labels, or 404. */
export async function getEnvironment(params: {
  id: string;
  organizationId: string;
  userId: string;
  /** Check each dependent against this destination (null for Default). */
  targetEnvironmentId?: string | null;
}) {
  const environment = await EnvironmentModel.findByIdForOrganization(
    params.id,
    params.organizationId,
  );
  if (!environment) {
    throw new ApiError(404, "Environment not found");
  }
  const labels = await EnvironmentLabelModel.getLabelsForMany([environment.id]);
  return {
    ...environment,
    labels: labels.get(environment.id) ?? [],
    ...(await listEnvironmentDependents(params)),
  };
}

/**
 * Creates an environment for its creator, once its namespace is known to
 * exist and its node pool is one the deployment declares.
 */
export async function createEnvironmentForUser(params: {
  organizationId: string;
  userId: string;
  data: CreateEnvironment;
}): Promise<Environment> {
  assertOrchestratorSupportsEnvironment({
    next: {
      namespace: params.data.namespace,
      nodePool: params.data.placement,
      networkPolicy: params.data.networkPolicy,
    },
  });
  assertNodePlacementDeclared(params.data.placement);
  if (params.data.namespace != null) {
    await assertNamespaceExists(params.data.namespace);
  }
  return createEnvironment(params);
}

export async function deleteEnvironmentAndReassign(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId?: string | null;
  /** Where moved servers' install status goes; the websocket by default. */
  reportStatus?: InstallStatusReporter;
  auditActor?: Pick<
    InsertAuditLog,
    "actorId" | "actorType" | "actorName" | "actorEmail" | "impersonatedBy"
  >;
}): Promise<void> {
  const environment = await EnvironmentModel.findByIdForOrganization(
    params.id,
    params.organizationId,
  );
  if (!environment) throw new ApiError(404, "Environment not found");
  // Before anything moves: a refused delete must leave its objects in place.
  assertEnvironmentDeletable(environment.id);
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "environment",
    ids: [environment.id],
  });
  if (params.targetEnvironmentId !== undefined) {
    await reassignEnvironmentDependents({
      ...params,
      targetEnvironmentId: params.targetEnvironmentId,
      reportStatus:
        params.reportStatus ??
        (await port("mcpInstallationEvents")).broadcastMcpInstallationStatus,
    });
  } else {
    const { dependents } = await listEnvironmentDependents(params);
    if (dependents.length > 0) {
      throw new ApiError(
        409,
        `${dependents.length === 1 ? "1 object uses" : `${dependents.length} objects use`} this environment. Choose an environment to move ${dependents.length === 1 ? "it" : "them"} to before deleting it.`,
      );
    }
  }
  // Servers shared with the environment stop running copies in it first,
  // while its namespace can still be read.
  await withdrawSharesFromEnvironment(environment.id);
  await deleteEnvironment(params);
}

/**
 * Updates an environment. When its namespace, node pool or network policy
 * really changes and the runtime is enabled, every MCP server assigned to it
 * is reconciled.
 */
export async function updateEnvironmentAndReconcile(params: {
  id: string;
  organizationId: string;
  data: UpdateEnvironment;
}): Promise<Environment> {
  const { id, organizationId, data } = params;
  const namespaceChanging = data.namespace !== undefined;
  const networkPolicyChanging = data.networkPolicy !== undefined;
  const placementChanging = data.placement !== undefined;

  // Capture old namespace before the update.
  const currentEnv =
    namespaceChanging || networkPolicyChanging || placementChanging
      ? await EnvironmentModel.findByIdForOrganization(id, organizationId)
      : null;

  // Without a policy of its own it follows the organization's.
  const inheritedPolicy = networkPolicyChanging
    ? (await OrganizationModel.getById(organizationId))?.defaultNetworkPolicy
    : undefined;
  assertOrchestratorSupportsEnvironment({
    next: {
      namespace: data.namespace,
      nodePool: data.placement,
      networkPolicy: data.networkPolicy ?? inheritedPolicy,
    },
    previous: {
      namespace: currentEnv?.namespace,
      nodePool: currentEnv?.placement,
      networkPolicy: currentEnv?.networkPolicy ?? inheritedPolicy,
    },
  });
  if (namespaceChanging && data.namespace != null) {
    await assertNamespaceExists(data.namespace);
  }

  const namespaceActuallyChanging =
    namespaceChanging &&
    currentEnv !== null &&
    data.namespace !== (currentEnv?.namespace ?? null);
  const networkPolicyActuallyChanging =
    networkPolicyChanging &&
    currentEnv !== null &&
    !sameNetworkPolicy(data.networkPolicy ?? null, currentEnv.networkPolicy);
  const placementActuallyChanging =
    placementChanging &&
    currentEnv !== null &&
    data.placement !== currentEnv.placement;
  // An unchanged name passes even when the deployment no longer declares it,
  // so the environment's other settings can still be saved.
  if (placementActuallyChanging) {
    assertNodePlacementDeclared(data.placement);
  }

  // Pre-load deployments while the OLD namespace is still in the DB.
  // getOrLoadDeployment reads environmentId → namespace from the DB;
  // if we pre-load before the update, those in-memory K8sDeployment objects
  // still point at the old namespace so teardown targets the right place.
  let catalogsToRestart: { id: string; multitenant: boolean }[] = [];
  if (namespaceActuallyChanging && mcpServerRuntimeManager.isEnabled) {
    catalogsToRestart = await InternalMcpCatalogModel.findByEnvironmentId(id);
    const servers = await McpServerModel.findByCatalogIds(
      catalogsToRestart.map((c) => c.id),
    );
    await Promise.all(
      servers.map((s) => mcpServerRuntimeManager.getOrLoadDeployment(s.id)),
    );
  }
  if (
    (networkPolicyActuallyChanging || placementActuallyChanging) &&
    !namespaceActuallyChanging &&
    mcpServerRuntimeManager.isEnabled
  ) {
    catalogsToRestart = await InternalMcpCatalogModel.findByEnvironmentId(id);
  }

  const updated = await updateEnvironment({
    id,
    organizationId,
    data,
  });

  if (
    (namespaceActuallyChanging ||
      networkPolicyActuallyChanging ||
      placementActuallyChanging) &&
    mcpServerRuntimeManager.isEnabled
  ) {
    await reconcileCatalogDeployments({
      catalogs: catalogsToRestart,
      reason: namespaceActuallyChanging
        ? "environment namespace change"
        : placementActuallyChanging
          ? "environment node pool change"
          : "environment network policy change",
    });
  }

  return updated;
}

// === Internal helpers ===

/**
 * A namespace must exist in the cluster before the database names it:
 * otherwise pods assigned to the environment can never start.
 */
async function assertNamespaceExists(namespace: string): Promise<void> {
  if (!mcpServerRuntimeManager.isEnabled) return;
  try {
    await mcpServerRuntimeManager.validateNamespace(namespace);
  } catch (err) {
    throw new ApiError(
      400,
      err instanceof Error ? err.message : "Namespace validation failed",
    );
  }
}

function sameNetworkPolicy(
  a: NetworkPolicy | null,
  b: NetworkPolicy | null,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
