import {
  catalogToolPrefix,
  isBuiltInCatalogId,
  isMetadataOnlyEdit,
  SERVER_NAME_PLACEHOLDER,
} from "@archestra/shared";
import { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import {
  getMcpCatalogPermissionChecker,
  withCatalogTeamFkErrorMapped,
} from "@/auth/mcp-catalog-permissions";
import config from "@/config";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  enterpriseTier,
  MCP_IDLE_HIBERNATION_ENTERPRISE_MESSAGE,
} from "@/enterprise-tier";
// SPDX-SnippetEnd
import { mergeLocalConfigIntoYaml } from "@/k8s/mcp-server-runtime/k8s-yaml-generator";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import { AppModel, InternalMcpCatalogModel, McpServerModel } from "@/models";
import { catalogNameAudienceOf } from "@/models/internal-mcp-catalog";
import { openappaBatteriesService } from "@/openappa/batteries";
import { propagateAppCatalogChange } from "@/services/apps/app-mcp-backing";
import { CredentialAccess } from "@/services/credential-access";
import { desktopBridgeControlService } from "@/services/desktop-mcp/desktop-bridge-control";
import {
  assertCanAssignEnvironment,
  assertRemoteServerUrlAllowedByNetworkPolicy,
  assertValuesMatchEnvironmentRegex,
  collectStaticEnvValues,
  collectStaticUserConfigValues,
} from "@/services/environments/environment";
import {
  assertCanChangeMcpRuntimeConfig,
  assertCanWriteMcpDeploymentYaml,
} from "@/services/mcp-advanced-settings";
import {
  assertCatalogCredentialRecovery,
  enterpriseManagedOverrideRecoveryKeys,
  enterpriseManagedOverrideSecretValues,
  extractLocalConfigSecrets,
  moveEnterpriseManagedOverrideSecrets,
  upsertCatalogClientSecretValue,
} from "@/services/mcp-catalog-secrets";
import { assertSharedEnvironmentsAcceptable } from "@/services/mcp-catalog-shared-environments";
import { holdInstallIfImageGated } from "@/services/mcp-install-policy";
import {
  autoReinstallServer,
  clearSatisfiedNewInputFlags,
  manualReinstallReason,
  multitenantSharedPodChanged,
  onlyForwardCompatibleEnvDiff,
  reinstallMultitenantCatalog,
  requiresNewUserInputForReinstall,
} from "@/services/mcp-reinstall";
import { reconcileSharedEnvironmentReplicas } from "@/services/mcp-shared-environment-replicas";
import {
  catalogToolPrefixAfterRename,
  reallocateCatalogToolPrefix,
} from "@/services/mcp-tool-names";
import {
  assertServerGuardrailsCanFollow,
  assertGuardrailsFollowOneChange,
  assertServerGuardrailsCanMove,
  carryServerGuardrails,
  moveServerGuardrails,
} from "@/services/openappa-server-carry-over";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  awsIamConfigConflict,
  type InternalMcpCatalog,
  type LocalConfig,
  mergedAwsIamSettings,
  workloadGrantConfigConflict,
  PartialUpdateInternalMcpCatalogSchema,
  RetiredSharingUpdateFieldSchema,
} from "@/types";
import type { CarriedGuardrails } from "@/types/openappa-github-sync";

// Match the schema from getMcpServerTools endpoint

/**
 * MCP registry entry updates, shared by PUT /api/internal_mcp_catalog/:id and
 * the Archestra MCP registry tools.
 */

/**
 * Reports an installation's reinstall status as it changes. The routes and
 * tools pass the websocket broadcast, which this layer cannot import.
 */
export type InstallStatusReporter = (
  serverId: string,
  status: "pending" | "success" | "error",
  error: string | null,
) => void;

export const UpdateMcpCatalogItemBodySchema =
  PartialUpdateInternalMcpCatalogSchema.extend({
    // Who can reach the item changes through its permissions, so the
    // retired sharing fields are refused rather than dropped.
    scope: RetiredSharingUpdateFieldSchema,
    teams: RetiredSharingUpdateFieldSchema,
    // Tenancy is locked after creation. Accepted only so a change can be
    // refused with a 400 instead of silently dropped; the unchanged
    // value is fine, since edit forms send it back.
    multitenant: z.boolean().optional(),
    // Not a column: read by a move to another environment alone.
    guardrailsOnMove: z
      .enum(["replace", "keep"])
      .optional()
      .describe(
        "For a move to an environment whose Guardrails policy already has rules for this server's name: `replace` writes the server's own rules over those for the same tools, `keep` leaves that policy as it is and removes the server's own rules from the policy of the environment it leaves. Without it such a move is refused with the code `guardrails_move_choice`.",
      ),
    // Not a column either: read by a move to another environment alone.
    batteriesOnMove: z
      .enum(["bring", "leave"])
      .optional()
      .describe(
        "For a move out of an environment that connects a Guardrails battery for itself: `bring` also binds that environment's credentials for the battery in the environment the server goes to, where that one has no connection of its own and the caller may change its policy and use each credential. `leave`, the default, moves no credential: the server reads the connection the environment it goes to has, or the battery's rules without lookups until a credential is bound there. A connection that environment already has is never replaced.",
      ),
  });
export async function cascadeReinstallForCatalog(
  originalCatalogItem: InternalMcpCatalog,
  catalogItem: InternalMcpCatalog,
  /**
   * Force the auto-restart path past the "no restart needed" gates
   * (metadata-only, forward-compat) — used when the caller has
   * out-of-band knowledge that pods need to restart even though the
   * row looks unchanged (primarily catalog secret-bag value rotation:
   * non-prompted secret env vars, OAuth client_secret, image-pull-
   * secret passwords). The bag content lives outside the catalog row,
   * so the unexpanded gate snapshot cannot see a value change.
   *
   * Does NOT override `requiresNewUserInputForReinstall`. If the same
   * PUT both rotates a secret AND adds a re-prompt-requiring change
   * (e.g. a new required prompted env var), the cascade must still
   * mark servers for manual reinstall — auto-restarting would bring
   * pods back without the newly-required input. The two signals are
   * orthogonal: rotation says "pods need to restart for the value to
   * propagate"; re-prompt says "no restart can succeed until the user
   * supplies a value the install doesn't have."
   */
  reportStatus: InstallStatusReporter,
  override?: { forceAutoRestart?: boolean },
): Promise<void> {
  // A desktop MCP server has no pod and no credential to redo. Its tunnel
  // clients get the changed config by themselves (notifyCatalogItemChanged),
  // and a reinstall here would ask every user's computer for its tools and
  // mark the installation of each offline computer as failed.
  if (catalogItem.serverType === "desktop_mcp") return;

  const installedServers = await McpServerModel.findByCatalogId(catalogItem.id);
  if (installedServers.length === 0) return;

  // Multi-tenant local catalogs have one shared K8s Deployment across all
  // installs. Execution-config drift (image, command, args, transport) on
  // this kind of catalog is a catalog-level event — one rollout serves every
  // tenant — so it's handled as a single shared-pod recreate rather than by
  // marking each install reinstall-required. Single-tenant catalogs continue
  // to use the per-install flag (see `requiresNewUserInputForReinstall`).
  const catalogScopeChangeOnMultitenant = multitenantSharedPodChanged(
    originalCatalogItem,
    catalogItem,
  );

  // Manual path is authoritative: a re-prompt edit blocks both the
  // gate-decided auto path AND the forced auto path. Run it before any
  // override branching. The persisted reason tells the UI whether to
  // collect new values ("new-input") or offer a plain restart that reuses
  // the stored secret bag ("restart"); a restart-only edit never downgrades
  // an install still owing input from an earlier edit.
  const manualReason = manualReinstallReason(originalCatalogItem, catalogItem);
  if (manualReason !== null) {
    // A shared pod can't roll onto a spec whose new prompted fields no
    // tenant has filled in yet, so the recreate waits for the catalog
    // Reinstall button rather than firing now.
    if (catalogScopeChangeOnMultitenant) {
      await InternalMcpCatalogModel.update(catalogItem.id, {
        catalogReinstallRequired: true,
      });
    }
    logger.info(
      {
        catalogId: catalogItem.id,
        serverCount: installedServers.length,
        manualReason,
      },
      "Catalog edit requires manual reinstall - marking servers",
    );
    for (const server of installedServers) {
      await McpServerModel.update(server.id, {
        reinstallRequired: true,
        reinstallReason:
          server.reinstallRequired && server.reinstallReason === "new-input"
            ? "new-input"
            : manualReason,
      });
    }
    return;
  }

  // This edit asks for nothing new, but it may have dropped what an earlier
  // edit asked for — clear flags whose installs now hold every required value.
  await clearSatisfiedNewInputFlags(catalogItem, installedServers);

  // Execution-only drift on a shared deployment. The admin who saved the
  // edit is the sole owner of that pod and no tenant owes new input, so the
  // recreate runs now instead of parking behind a second click. Not routed
  // through `autoReinstallInstallsInBackground`: that reinstalls per install,
  // which against one shared pod would recreate it N times.
  if (catalogScopeChangeOnMultitenant) {
    logger.info(
      { catalogId: catalogItem.id, serverCount: installedServers.length },
      "Catalog execution config changed on multi-tenant local catalog - recreating shared deployment",
    );
    reinstallMultitenantCatalogInBackground(catalogItem);
    return;
  }

  if (override?.forceAutoRestart) {
    logger.info(
      { catalogId: catalogItem.id, serverCount: installedServers.length },
      "Forced auto-restart cascade (caller signaled secret-bag value rotation)",
    );
  } else {
    // Skip the cascade when only metadata fields changed. List in
    // `shared/catalog-runtime-fields.ts`.
    //
    // Tradeoff: `originalCatalogItem` is fetched with `expandSecrets: true`
    // (the route body needs expanded secrets downstream); `Model.update`
    // returns the unexpanded row. For catalogs carrying any secret bag
    // pointer, the expanded vs unexpanded shapes differ even with no real
    // edit, so the predicate returns false and we cascade. That is the
    // safe direction (pre-fix baseline) and `hasSecretBag` in
    // `edit-catalog-dialog.tsx` mirrors it on the UI side. The
    // optimization applies cleanly to non-bag catalogs.
    if (isMetadataOnlyEdit(originalCatalogItem, catalogItem)) {
      logger.info(
        { catalogId: catalogItem.id, serverCount: installedServers.length },
        "Catalog edit is metadata-only - skipping reinstall",
      );
      return;
    }

    // Refinement gate: `isMetadataOnlyEdit` is too blunt for env-var
    // schema evolution. Adding an optional prompted env var, demoting
    // required → optional, etc. legitimately changes `localConfig.environment`
    // but doesn't invalidate any install (the existing pod's env-var
    // bindings are still valid). Without this check, a forward-compatible
    // edit would fall through to the auto-cascade path and silently restart
    // every pod. Mirrors the frontend's `envChangeRequiresReinstall` so
    // bar silence and backend behavior agree.
    if (onlyForwardCompatibleEnvDiff(originalCatalogItem, catalogItem)) {
      logger.info(
        { catalogId: catalogItem.id, serverCount: installedServers.length },
        "Catalog edit is a forward-compatible env-var change - skipping reinstall",
      );
      return;
    }

    logger.info(
      { catalogId: catalogItem.id, serverCount: installedServers.length },
      "Catalog edit does not require new user input - auto-reinstalling servers",
    );
  }

  autoReinstallInstallsInBackground(
    installedServers,
    catalogItem,
    reportStatus,
  );
}

/**
 * Roll every install of a single-tenant catalog onto its current spec in the
 * background, broadcasting status per install. Shared by the catalog-edit auto
 * cascade and image approval (which releases the auto-reinstall a gated edit
 * deferred).
 */
export function autoReinstallInstallsInBackground(
  installedServers: Awaited<ReturnType<typeof McpServerModel.findByCatalogId>>,
  catalogItem: InternalMcpCatalog,
  reportStatus: InstallStatusReporter,
): void {
  setImmediate(async () => {
    try {
      for (const server of installedServers) {
        try {
          await McpServerModel.update(server.id, {
            localInstallationStatus: "pending",
            localInstallationError: null,
          });
          reportStatus(server.id, "pending", null);
          await autoReinstallServer(server, catalogItem);
          await McpServerModel.update(server.id, {
            localInstallationStatus: "success",
            localInstallationError: null,
          });
          reportStatus(server.id, "success", null);
          logger.info(
            { serverId: server.id, serverName: server.name },
            "Auto-reinstalled MCP server successfully",
          );
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : "Unknown error";
          logger.error(
            { err: error, serverId: server.id, serverName: server.name },
            "Failed to auto-reinstall MCP server - marking for manual reinstall",
          );
          // Retry of a failed auto-restart — stored credentials are valid,
          // unless the install already owed input from an earlier edit.
          await McpServerModel.update(server.id, {
            reinstallRequired: true,
            reinstallReason:
              server.reinstallRequired && server.reinstallReason === "new-input"
                ? "new-input"
                : "restart",
            localInstallationStatus: "error",
            localInstallationError: errorMessage,
          });
          reportStatus(server.id, "error", errorMessage);
        }
      }
    } catch (error) {
      logger.error(
        { err: error, catalogId: catalogItem.id },
        "Unexpected error during auto-reinstall batch - some servers may need manual reinstall",
      );
    }
  });
}

/**
 * Recreate a multi-tenant catalog's shared deployment and cascade tool sync to
 * every install, off the request path.
 *
 * A failed recreate leaves the pod on the old spec, so the catalog falls back
 * to `catalogReinstallRequired` — that surfaces the card's Reinstall button for
 * a retry. `reinstallMultitenantCatalog` has already marked the installs
 * themselves `error` by then.
 */
function reinstallMultitenantCatalogInBackground(
  catalogItem: InternalMcpCatalog,
): void {
  setImmediate(async () => {
    try {
      // Re-read rather than closing over the caller's row: another edit can
      // land while this sits queued, and the recreate both syncs tools against
      // whichever row it's handed and clears `catalogReinstallRequired`
      // unconditionally when it succeeds.
      const current = await InternalMcpCatalogModel.findById(catalogItem.id, {
        expandSecrets: false,
      });
      if (!current) return;
      // That later edit deferred its own rollout because it needs values no
      // tenant has supplied. Recreating now would roll a spec nobody can
      // satisfy and clear the very flag asking for those values.
      if (current.catalogReinstallRequired) {
        logger.info(
          { catalogId: catalogItem.id },
          "Newer catalog edit is awaiting manual reinstall - skipping background recreate",
        );
        return;
      }
      await reinstallMultitenantCatalog(current);
    } catch (error) {
      logger.error(
        { err: error, catalogId: catalogItem.id },
        "Shared deployment recreate failed - flagging catalog for manual reinstall",
      );
      try {
        await InternalMcpCatalogModel.update(catalogItem.id, {
          catalogReinstallRequired: true,
        });
      } catch (flagError) {
        logger.error(
          { err: flagError, catalogId: catalogItem.id },
          "Failed to flag catalog for manual reinstall after a failed recreate",
        );
      }
    }
  });
}

/** The saved credentials a catalog item's environment variables read. */
export function boundCredentialKeys(
  localConfig:
    | { environment?: { credentialId?: string | null }[] }
    | null
    | undefined,
): string[] {
  return (localConfig?.environment ?? []).flatMap((variable) =>
    variable.credentialId ? [variable.credentialId] : [],
  );
}

/**
 * Two rounds of tool renames as one: a tool renamed in both keeps its first
 * old name and its last new one.
 */
function composeRenames(
  first: ReadonlyArray<{ oldName: string; newName: string }>,
  second: ReadonlyArray<{ oldName: string; newName: string }>,
): Array<{ oldName: string; newName: string }> {
  const secondByOld = new Map(second.map((pair) => [pair.oldName, pair]));
  const composed = first.map((pair) => {
    const next = secondByOld.get(pair.newName);
    if (next) secondByOld.delete(pair.newName);
    return { oldName: pair.oldName, newName: next?.newName ?? pair.newName };
  });
  return [...composed, ...secondByOld.values()].filter(
    (pair) => pair.oldName !== pair.newName,
  );
}

/**
 * Update a registry entry as PUT /api/internal_mcp_catalog/:id does: the
 * caller's update grant, deployment YAML and environment gates, the
 * environment's value regex and egress policy, secret moves, the image hold,
 * and the reinstall cascade to the entry's installations.
 */
export async function updateMcpCatalogItem(params: {
  id: string;
  body: z.infer<typeof UpdateMcpCatalogItemBodySchema>;
  userId: string;
  organizationId: string;
  reportStatus: InstallStatusReporter;
  /** The environment it must be in for the update to apply; null for the built-in one. */
  expectedEnvironmentId?: string | null;
}) {
  const { id, body, userId, organizationId, reportStatus } = params;
  if (isBuiltInCatalogId(id)) {
    throw new ApiError(403, "Built-in catalog items cannot be modified");
  }

  const {
    multitenant: requestedMultitenant,
    guardrailsOnMove,
    batteriesOnMove,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Operational field on the INSTALL rows, not a catalog column: pulled
    // out here and cascaded onto every live install after the permission
    // gate, so it never reaches the catalog update.
    hibernationMode,
    // SPDX-SnippetEnd
    ...restBodyInput
  } = body;
  // Downstream secret extraction removes plaintext values from the payload
  // before persistence, so work on a cloned object instead of the request body.
  const restBody = structuredClone(restBodyInput);

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Idle hibernation is enterprise-licensed at both ends: the org toggle
  // and this per-server override. Refuse rather than ignore, so an
  // unlicensed caller never believes it pinned a server awake.
  if (hibernationMode !== undefined && !enterpriseTier.isCoreActive()) {
    throw new ApiError(403, MCP_IDLE_HIBERNATION_ENTERPRISE_MESSAGE);
  }
  // SPDX-SnippetEnd

  // Secret FK columns are server-managed (see POST): a client-supplied id
  // would otherwise be persisted onto the row, repointing it at another
  // org's secret. Secret handling below sets them from the existing row.
  restBody.clientSecretId = undefined;
  restBody.localConfigSecretId = undefined;

  const checker = await getMcpCatalogPermissionChecker({
    userId: userId,
    organizationId: organizationId,
  });
  const isAdmin = checker.isAdmin;

  // Get the original catalog item to check if name or serverUrl changed
  const originalCatalogItem = await InternalMcpCatalogModel.findById(id, {
    accessAction: "update",
    userId: userId,
    isAdmin,
    organizationId: organizationId,
  });

  if (!originalCatalogItem) {
    throw new ApiError(404, "Catalog item not found");
  }
  if (
    params.expectedEnvironmentId !== undefined &&
    originalCatalogItem.environmentId !== params.expectedEnvironmentId
  ) {
    throw new ApiError(
      409,
      "This catalog item has moved. Refresh and try again.",
    );
  }

  if (
    requestedMultitenant !== undefined &&
    requestedMultitenant !== originalCatalogItem.multitenant
  ) {
    throw new ApiError(
      400,
      "Tenancy can't be changed after the server is created",
    );
  }

  // App backing catalogs are owned by the Apps flow. Through this generic
  // endpoint, only visibility (scope/teams) and environment may change: lock
  // the server type to "app" and drop every deploy/credential field so the
  // catalog can't be flipped to a deployable type or have an install command
  // injected (then later installed). The normal scope/team/environment
  // authorization below still applies; the change is propagated to the linked
  // app + server after the update.
  // A partial update may not name the server type: check the command for
  // devices against the type the item will have.
  if (
    restBody.desktopConfig &&
    (restBody.serverType ?? originalCatalogItem.serverType) !== "desktop_mcp"
  ) {
    throw new ApiError(
      400,
      "Only a desktop MCP server has a command for devices.",
    );
  }

  const mergedSignIn = mergedAwsIamSettings({
    update: restBody,
    current: originalCatalogItem,
  });
  const signInConflict =
    awsIamConfigConflict(mergedSignIn) ??
    workloadGrantConfigConflict(mergedSignIn);
  if (signInConflict) throw new ApiError(400, signInConflict);

  const isAppCatalog = originalCatalogItem.serverType === "app";
  const linkedAppId = isAppCatalog
    ? (await AppModel.getAppIdsByCatalogIds([id])).get(id)
    : undefined;
  if (isAppCatalog && !linkedAppId) {
    throw new ApiError(404, "App not found");
  }
  if (linkedAppId) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.require({
      organizationId: organizationId,
      userId: userId,
      resource: "app",
      scope: linkedAppId,
      action: "update",
    });
    // SPDX-SnippetEnd
    // Editing an app's catalog item edits the app.
    await assertNotManaged({ organizationId, kind: "app", ids: [linkedAppId] });
  }
  // A non-app catalog cannot be converted into an app (the inverse of the
  // create guard): an "app" catalog only makes sense when an actual app row
  // and the `open` launch tool back it, which this path can't create.
  if (!isAppCatalog && restBody.serverType === "app") {
    throw new ApiError(400, "Catalog items cannot be converted to apps.");
  }
  if (isAppCatalog) {
    restBody.serverType = "app";
    // Name is app-owned (edited via /api/apps, which syncs it here) — never
    // changed through the generic catalog endpoint.
    restBody.name = undefined;
    restBody.localConfig = undefined;
    restBody.installationCommand = undefined;
    restBody.oauthConfig = undefined;
    restBody.enterpriseManagedConfig = undefined;
    restBody.serverUrl = undefined;
    restBody.userConfig = undefined;
    restBody.authFields = undefined;
    restBody.requiresAuth = undefined;
    restBody.deploymentSpecYaml = undefined;
  }

  // A second copy of the same row WITHOUT expanded secret values, used
  // solely for the cascade-reinstall gate's snapshot comparison. The
  // expanded `originalCatalogItem` above is needed by the route body
  // downstream (env-vault construction, userConfig diffing). But the
  // gate compares `original` vs `Model.update`'s return, and
  // `Model.update` returns the raw row. Without this unexpanded
  // fetch, every PUT on a bag-bearing catalog would diff on
  // `localConfig.environment[*].value` (expanded plaintext vs stored
  // ID-ref) and cascade-reinstall on edits that didn't actually
  // touch any runtime field — including pure description edits.
  const originalCatalogItemForGate = await InternalMcpCatalogModel.findById(
    id,
    {
      accessAction: "update",
      userId: userId,
      isAdmin,
      organizationId: organizationId,
      expandSecrets: false,
    },
  );
  if (!originalCatalogItemForGate) {
    throw new ApiError(404, "Catalog item not found");
  }

  // Gate the right to modify this item at its CURRENT scope. This lets an
  // admin of one of the item's `write` teams edit it, and still blocks
  // editing someone else's personal item or a `use`-only team's item.
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.require({
    organizationId: organizationId,
    userId: userId,
    resource: "mcpRegistry",
    scope: originalCatalogItem.id,
    action: "update",
  });
  // SPDX-SnippetEnd
  await assertLabelsWritable({
    organizationId,
    kind: "mcpCatalog",
    currentIds: [originalCatalogItem.id],
    nextLabels: restBody.labels,
  });
  await assertNotManaged({
    organizationId,
    kind: "mcpCatalog",
    ids: [originalCatalogItem.id],
  });

  if (restBody.dynamicConnectionMcpServerId) {
    const pinned = await McpServerModel.findByIdInOrg(
      restBody.dynamicConnectionMcpServerId,
      organizationId,
    );
    if (pinned?.scope === "personal") {
      throw new ApiError(
        400,
        "Personal connections cannot be set as the default credential. Use on-behalf-of-user resolution instead.",
      );
    }
  }

  // Checked before any write, the rename cascade below included.
  await assertCanWriteMcpDeploymentYaml({
    userId: userId,
    organizationId: organizationId,
    catalogId: id,
    requested: restBody.deploymentSpecYaml,
    requestedLocalConfig: restBody.localConfig,
    current: originalCatalogItem.deploymentSpecYaml,
    currentLocalConfig: originalCatalogItem.localConfig,
  });
  await assertCanChangeMcpRuntimeConfig({
    userId: userId,
    organizationId: organizationId,
    catalogId: id,
    requested: { ...restBody, multitenant: requestedMultitenant },
    current: originalCatalogItemForGate,
  });
  const effectiveLocalConfig =
    restBody.localConfig === undefined
      ? originalCatalogItem.localConfig
      : restBody.localConfig;
  if (effectiveLocalConfig) {
    await InternalMcpCatalogModel.resolveRuntimeResources(
      effectiveLocalConfig,
      organizationId,
      undefined,
      restBody.serverType ?? originalCatalogItem.serverType,
    );
  }
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (restBody.localConfig !== undefined)
    await CredentialAccess.requireUseOfNewKeys({
      userId: userId,
      organizationId: organizationId,
      previous: boundCredentialKeys(originalCatalogItem.localConfig),
      next: boundCredentialKeys(restBody.localConfig),
    });
  // SPDX-SnippetEnd

  const clientSecretRecovery = {
    requiredKeys: [
      ...(originalCatalogItem.oauthConfig ? ["client_secret"] : []),
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      ...enterpriseManagedOverrideRecoveryKeys(
        originalCatalogItem.enterpriseManagedConfig,
      ),
      // SPDX-SnippetEnd
    ],
    values: {
      ...(restBody.oauthConfig?.client_secret
        ? { client_secret: restBody.oauthConfig.client_secret }
        : {}),
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      ...enterpriseManagedOverrideSecretValues(
        restBody.enterpriseManagedConfig,
      ),
      // SPDX-SnippetEnd
    },
  };
  await assertCatalogCredentialRecovery({
    localSecretId: originalCatalogItem.localConfigSecretId,
    existingLocalConfig: originalCatalogItemForGate.localConfig,
    localConfig: restBody.localConfig,
    clientSecretId: originalCatalogItem.clientSecretId,
    clientRecovery: clientSecretRecovery,
  });

  // ── Rename ─────────────────────────────────────────────────────────
  // A name change never flows into the generic update below: it is
  // gated (409) and applied atomically by renameCascade — a pure DB
  // cascade (catalog → install names → tool slugs → limits) with zero
  // K8s interaction, since deployment identity is frozen. App catalogs
  // never get here (name is app-owned and stripped above).
  const newCatalogName = restBody.name;
  const nameChanges =
    newCatalogName !== undefined &&
    newCatalogName !== originalCatalogItemForGate.name;
  let guardrailsRules: CarriedGuardrails | null = null;
  // The tool prefix Guardrails rules name the server by, as it stands: a
  // rename below changes it before the move.
  let guardrailsPrefix = catalogToolPrefix(originalCatalogItemForGate);

  // When the environment assignment changes, gate it the same way create
  // does — the target must belong to this org, and a restricted environment
  // (or restricted default) requires a `use` grant on that environment.
  const environmentChanged =
    "environmentId" in restBody &&
    restBody.environmentId !== originalCatalogItem.environmentId;
  const governingEnvironmentId = (
    "environmentId" in restBody
      ? restBody.environmentId
      : originalCatalogItem.environmentId
  ) as string | null;
  // The environments the server is shared with once this request is stored:
  // the requested set, or the stored one less the environment the server
  // moves into (its home is never in its own shared set).
  const previousSharedEnvironmentIds = originalCatalogItem.sharedEnvironmentIds;
  const nextSharedEnvironmentIds = [
    ...new Set(
      restBody.sharedEnvironmentIds ??
        previousSharedEnvironmentIds.filter(
          (environmentId) => environmentId !== governingEnvironmentId,
        ),
    ),
  ];
  const addedSharedEnvironmentIds = nextSharedEnvironmentIds.filter(
    (environmentId) => !previousSharedEnvironmentIds.includes(environmentId),
  );
  const remoteTargetChanged =
    restBody.serverUrl !== undefined || restBody.serverType !== undefined;
  // Every check the governing environment makes on this request. It runs
  // twice for a rename: once before the rename is committed, so a request
  // the environment refuses leaves the name as it was, and once at its
  // usual place, on the values as they are stored.
  // The batteries a move brings credentials along for: read where the move
  // is checked, before the server's row or its rules change.
  let batteriesFollowing: Awaited<
    ReturnType<typeof openappaBatteriesService.connectionsFollowing>
  > = [];
  const assertEnvironmentAccepts = async (
    environment: LocalConfig["environment"],
  ) => {
    if (environmentChanged) {
      await assertCanAssignEnvironment({
        environmentId: restBody.environmentId ?? null,
        organizationId: organizationId,
        userId: userId,
        resource: "mcpRegistry",
      });
      if (isAppCatalog) {
        await assertCanAssignEnvironment({
          environmentId: restBody.environmentId ?? null,
          organizationId,
          userId,
          resource: "app",
        });
      }
      // A move into an environment that already holds this name is the
      // same conflict as creating it there. The edit form always sends
      // the current name, so "unchanged" includes a name equal to the
      // stored one. A rename checks its new name itself, below.
      if (!nameChanges) {
        await InternalMcpCatalogModel.assertRootNameAvailable({
          name: originalCatalogItemForGate.name,
          organizationId: organizationId,
          environmentId: governingEnvironmentId,
          audience: await catalogNameAudienceOf(originalCatalogItemForGate),
          excludeId: id,
          toolPrefix: originalCatalogItemForGate.toolPrefix,
        });
      }
      // The server's Guardrails go where it goes: a move they could not
      // follow is refused here, before anything changes.
      await assertServerGuardrailsCanMove({
        organizationId,
        userId,
        server: {
          prefix: guardrailsPrefix,
          name: originalCatalogItemForGate.name,
          catalogId: id,
          environmentId: originalCatalogItem.environmentId,
        },
        environmentId: governingEnvironmentId,
        held: guardrailsOnMove,
      });
      // Read before anything changes: what the server's batteries read
      // where it is, which is what `bring` binds where it goes.
      if (batteriesOnMove === "bring")
        batteriesFollowing =
          await openappaBatteriesService.connectionsFollowing({
            organizationId,
            userId,
            catalogId: id,
            environmentId: governingEnvironmentId,
          });
    }

    // Enforce the governing environment's allowlist regex. Validate when
    // the local config / userConfig changes (incoming values) or the
    // environment changes (re-check the EFFECTIVE persisted values against
    // the new env, so moving an item into a stricter env catches values
    // stored under the old one).
    if (
      environmentChanged ||
      restBody.localConfig !== undefined ||
      restBody.userConfig !== undefined
    ) {
      await assertValuesMatchEnvironmentRegex({
        environmentId: governingEnvironmentId,
        organizationId: organizationId,
        valueSets: [
          collectStaticEnvValues(environment),
          collectStaticUserConfigValues(
            restBody.userConfig ?? originalCatalogItem.userConfig,
          ),
        ],
      });
    }

    // Re-validate a remote server's URL against its environment's egress
    // policy when the URL, server type, or environment changes. Unchanged
    // existing servers are grandfathered (no retroactive block).
    if (
      environmentChanged ||
      restBody.serverUrl !== undefined ||
      restBody.serverType !== undefined
    ) {
      await assertRemoteServerUrlAllowedByNetworkPolicy({
        serverType: restBody.serverType ?? originalCatalogItem.serverType,
        serverUrl:
          (restBody.serverUrl !== undefined
            ? restBody.serverUrl
            : originalCatalogItem.serverUrl) ?? null,
        environmentId: governingEnvironmentId,
        organizationId: organizationId,
      });
    }

    // The same for the environments the server is shared with. An unchanged
    // set is grandfathered like an unchanged home, unless the server moved
    // into one of them or what it connects to changed.
    if (
      restBody.sharedEnvironmentIds !== undefined ||
      environmentChanged ||
      remoteTargetChanged
    ) {
      await assertSharedEnvironmentsAcceptable({
        organizationId,
        userId,
        homeEnvironmentId: governingEnvironmentId,
        next: nextSharedEnvironmentIds,
        previous: previousSharedEnvironmentIds,
        server: {
          serverType: restBody.serverType ?? originalCatalogItem.serverType,
          serverUrl:
            (restBody.serverUrl !== undefined
              ? restBody.serverUrl
              : originalCatalogItem.serverUrl) ?? null,
          isVariant:
            nextSharedEnvironmentIds.length > 0 &&
            (await InternalMcpCatalogModel.findNameCheckTarget(id))
              ?.parentCatalogItemId != null,
        },
        urlChanged: remoteTargetChanged,
      });
    }
    // Sharing a server with an environment that already holds its name is
    // the same conflict as moving it there. A rename checks its new name in
    // every environment itself, below.
    if (addedSharedEnvironmentIds.length > 0 && !nameChanges) {
      await InternalMcpCatalogModel.assertRootNameAvailable({
        name: originalCatalogItemForGate.name,
        organizationId,
        environmentId: addedSharedEnvironmentIds[0],
        sharedEnvironmentIds: addedSharedEnvironmentIds.slice(1),
        audience: await catalogNameAudienceOf(originalCatalogItemForGate),
        excludeId: id,
        toolPrefix: originalCatalogItemForGate.toolPrefix,
      });
    }
  };

  if (nameChanges) {
    // Tool names embed the catalog name and are unique only per catalog;
    // tool-call routing resolves the raw name string, so a same-name (or
    // same-lowercased-slug) sibling in this environment and audience
    // would silently receive this server's calls. App-level check only
    // (no DB constraint — legacy duplicates must keep working); the
    // check-then-write race is accepted. A metadata-only edit of a
    // legacy duplicate never reaches here: the name is unchanged.
    //
    // A request can rename and move at once. The rename below is
    // committed before the move's own gates run, and a refused move
    // leaves the server where it is, so the new name must be free in
    // the current environment as well as in the destination. The same
    // goes for the environments it is shared with, before and after.
    const renameAudience = await catalogNameAudienceOf(
      originalCatalogItemForGate,
    );
    const renameEnvironmentIds = new Set<string | null>([
      originalCatalogItemForGate.environmentId ?? null,
      "environmentId" in restBody
        ? ((restBody.environmentId ?? null) as string | null)
        : (originalCatalogItemForGate.environmentId ?? null),
      ...previousSharedEnvironmentIds,
      ...nextSharedEnvironmentIds,
    ]);
    for (const environmentId of renameEnvironmentIds) {
      await InternalMcpCatalogModel.assertRootNameAvailable({
        name: newCatalogName,
        organizationId: organizationId,
        environmentId,
        audience: renameAudience,
        excludeId: id,
      });
    }
    // The server's Guardrails follow its new name: a name they could not
    // follow is refused here, as a taken one is, before the rename.
    await assertServerGuardrailsCanFollow({
      organizationId,
      userId,
      kind: "rename",
      from: {
        prefix: catalogToolPrefix(originalCatalogItemForGate),
        name: originalCatalogItemForGate.name,
        catalogId: id,
        environmentId: originalCatalogItem.environmentId,
      },
      to: {
        // The prefix the rename gives it, which is the new name's slug only
        // while that leaves every tool room.
        prefix: await catalogToolPrefixAfterRename({
          catalogId: id,
          name: newCatalogName,
        }),
        name: newCatalogName,
        environmentId: originalCatalogItem.environmentId,
      },
    });

    // Its rules follow one change at a time: a rename they follow and a
    // move in one request are refused here, as the form's preview does,
    // so that a move refused after the rename never leaves it renamed.
    if (environmentChanged)
      await assertGuardrailsFollowOneChange({
        organizationId,
        userId,
        catalogId: id,
        name: newCatalogName,
        environmentId: governingEnvironmentId,
      });

    // The rename is committed on its own, before the rest of this
    // request. Ask the environment first. A value bound to a credential
    // is stored without its text, so it is left out here as it is below.
    await assertEnvironmentAccepts(
      (
        restBody.localConfig?.environment ??
        originalCatalogItem.localConfig?.environment
      )?.filter((envVar) => !envVar.credentialId),
    );

    // The cascade's freeze-fallback is only safe once the startup adopt
    // pass has frozen every row that HAS a live deployment. Block a
    // rename issued during the startup window until the pass completes;
    // fail it if the pass failed (churn-prevention outranks
    // availability). With the orchestrator turned off there is no adopt
    // pass to wait for, and the rename stays a pure DB change.
    const k8sRuntimeConfigured =
      config.orchestrator.enabled !== false &&
      (Boolean(config.orchestrator.kubernetes.kubeconfig) ||
        config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster);
    if (k8sRuntimeConfigured) {
      await mcpServerRuntimeManager.deploymentNamesAdopted;
    }

    // The serverName placeholder is the one way the display name can
    // reach a pod spec — those installs genuinely need a reinstall.
    const effectiveDeploymentSpecYaml =
      restBody.deploymentSpecYaml !== undefined
        ? restBody.deploymentSpecYaml
        : originalCatalogItemForGate.deploymentSpecYaml;
    const cascadedTools = await InternalMcpCatalogModel.renameCascade({
      id,
      newName: newCatalogName,
      flagReinstallRequired:
        originalCatalogItemForGate.serverType === "local" &&
        Boolean(effectiveDeploymentSpecYaml?.includes(SERVER_NAME_PLACEHOLDER)),
      freezeDeploymentNames: k8sRuntimeConfigured,
    });
    // A new name too long for one of the tools moves them all to a
    // shorter prefix; the policy sees each tool's old name and final one.
    const renamedTools = composeRenames(
      cascadedTools,
      await reallocateCatalogToolPrefix(id),
    );
    // Where no server anywhere carries the old prefix any more, the root's
    // alias targets follow the rename where the deployment owns the text,
    // and the recompose shows `server_missing` where the repository owns it.
    await openappaBatteriesService.onCatalogPrefixesRenamed({
      catalogId: id,
      organizationId: originalCatalogItem.organizationId,
      userId: userId,
      renamedTools,
    });
    // The server's Guardrails follow its new name, whoever renames it:
    // bound to it in the policy at once, as the root stands now, or
    // through a pull request the App merges and Git sync pulls straight
    // away.
    const renamed = await InternalMcpCatalogModel.findById(id, {
      expandSecrets: false,
    });
    if (renamed) {
      guardrailsRules = await carryServerGuardrails({
        organizationId,
        userId,
        kind: "rename",
        from: {
          prefix: guardrailsPrefix,
          name: originalCatalogItemForGate.name,
          environmentId: originalCatalogItem.environmentId,
        },
        to: {
          prefix: catalogToolPrefix(renamed),
          name: renamed.name,
          catalogId: renamed.id,
          environmentId: originalCatalogItem.environmentId,
        },
      });
      guardrailsPrefix = catalogToolPrefix(renamed);
    }

    // Downstream must see NO name diff: the row is already renamed, and
    // the reinstall gates below would otherwise misread the rename as a
    // breaking change. A rename combined with a real breaking change
    // still composes — the remaining diff drives the gates as usual.
    restBody.name = undefined;
    originalCatalogItemForGate.name = newCatalogName;
  }

  let clientSecretId = originalCatalogItem.clientSecretId;
  let localConfigSecretId = originalCatalogItem.localConfigSecretId;

  // Catalog secret-bag value rotations are invisible to the
  // unexpanded gate snapshot (the bag content lives outside the
  // catalog row). Track here as we write to an EXISTING bag so the
  // cascade can force the auto-restart path on rotation. Covers
  // direct OAuth client_secret, enterprise-managed client-secret
  // override, non-prompted secret env-var values, and image-pull-secret
  // credential passwords.
  let catalogSharedSecretValuesRotated = false;

  if (restBody.oauthConfig && "client_secret" in restBody.oauthConfig) {
    // Direct client_secret value
    const clientSecret = restBody.oauthConfig.client_secret;
    if (clientSecret) {
      const result = await upsertCatalogClientSecretValue({
        clientSecretId,
        catalogName: originalCatalogItem.name,
        key: "client_secret",
        value: clientSecret,
        recovery: clientSecretRecovery,
      });
      clientSecretId = result.id;
      if (result.rotated) catalogSharedSecretValuesRotated = true;

      restBody.clientSecretId = clientSecretId;
    }
    delete restBody.oauthConfig.client_secret;
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const movedOverrides = await moveEnterpriseManagedOverrideSecrets({
    enterpriseManagedConfig: restBody.enterpriseManagedConfig,
    clientSecretId,
    catalogName: originalCatalogItem.name,
    recovery: clientSecretRecovery,
  });
  if (movedOverrides.rotated) catalogSharedSecretValuesRotated = true;
  if (movedOverrides.clientSecretId !== clientSecretId) {
    clientSecretId = movedOverrides.clientSecretId ?? null;
    restBody.clientSecretId = clientSecretId;
  }

  // SPDX-SnippetEnd

  if (
    restBody.localConfig?.environment ||
    restBody.localConfig?.imagePullSecrets ||
    restBody.userConfig
  ) {
    const extraction = await extractLocalConfigSecrets({
      localConfig: restBody.localConfig,
      existingSecretId: localConfigSecretId,
      catalogName: originalCatalogItem.name,
      existingLocalConfig: originalCatalogItemForGate.localConfig,
    });
    // A userConfig-only edit reaches here with no localConfig. Assigning
    // the (undefined) result would still create the key, and `update()`
    // resets the image approval on `"localConfig" in dbValues` alone —
    // re-blocking installs behind the trusted-image gate.
    if (extraction.localConfig !== undefined) {
      restBody.localConfig = extraction.localConfig;
    }
    if (extraction.rotated) catalogSharedSecretValuesRotated = true;
    if (extraction.secretId) {
      localConfigSecretId = extraction.secretId;
      restBody.localConfigSecretId = localConfigSecretId;
    }
  }

  // Merge environment variables into YAML in two cases:
  // 1. YAML is explicitly provided in request (user editing via "Edit Deployment Yaml" dialog)
  // 2. YAML already exists in database and env vars are being updated (main form edit)
  const yamlToUpdate =
    restBody.deploymentSpecYaml ?? originalCatalogItem.deploymentSpecYaml;

  if (yamlToUpdate && restBody.localConfig?.environment) {
    const environment = restBody.localConfig.environment;

    // Build set of previously managed keys to detect removed env vars
    const previouslyManagedKeys = new Set<string>(
      (originalCatalogItem.localConfig?.environment ?? []).map(
        (env) => env.key,
      ),
    );

    // Merge current environment into the YAML
    restBody.deploymentSpecYaml = mergeLocalConfigIntoYaml(
      yamlToUpdate,
      environment,
      previouslyManagedKeys,
    );
  }

  await assertEnvironmentAccepts(
    restBody.localConfig?.environment ??
      originalCatalogItem.localConfig?.environment,
  );

  // Detect an environment reassignment of a local catalog — it relocates
  // the pod to a different namespace.
  const relocatingLocalDeployment =
    "environmentId" in restBody &&
    restBody.environmentId !== originalCatalogItem.environmentId &&
    originalCatalogItem.serverType === "local" &&
    mcpServerRuntimeManager.isEnabled;

  // Update the catalog item
  const catalogItem = await withCatalogTeamFkErrorMapped(() =>
    InternalMcpCatalogModel.update(id, {
      ...restBody,
      expectedEnvironmentId: params.expectedEnvironmentId,
    }),
  );

  if (!catalogItem) {
    if (params.expectedEnvironmentId !== undefined) {
      throw new ApiError(
        409,
        "This catalog item has moved. Refresh and try again.",
      );
    }
    throw new ApiError(404, "Catalog item not found");
  }

  try {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // Cascade the per-server idle-hibernation override onto every live
    // install of this catalog. The registry dialog is catalog-scoped, so
    // this PUT is its write path; the reinstall route remains the
    // per-install path when a single installation must diverge. Runs after
    // the permission gate above — whoever may edit the catalog may pin it
    // awake — and only once every validation gate and the catalog update
    // itself have passed: a PUT that 409s on a rename conflict (or fails
    // env-regex / network-policy / team checks) must not silently change
    // runtime policy on the way out. Idempotent, so a failure later in
    // this handler is repaired by re-sending the same request.
    if (hibernationMode !== undefined) {
      await McpServerModel.setHibernationModeForCatalog(id, hibernationMode);
    }
    // SPDX-SnippetEnd

    // Bring the server's environment copies in line with the edit before
    // anything restarts: a copy restarts with its install below, and must
    // restart into the edited configuration. A copy that can't be reconciled
    // now is reconciled by the periodic sweep; the edit itself stands.
    try {
      await reconcileSharedEnvironmentReplicas(id);
    } catch (error) {
      logger.error(
        { err: error, catalogId: id },
        "Failed to reconcile the environment replicas of an edited MCP server",
      );
    }

    // Only tear down the old-namespace deployment when it will actually be
    // recreated. A single-tenant edit that ALSO requires new user input (e.g.
    // a command or prompted-env-var change in the same PUT) makes the cascade
    // mark the install reinstall-required WITHOUT recreating the pod — so
    // tearing it down here would leave the install with no running pod until a
    // manual reinstall. Multi-tenant always recreates via
    // reinstallSharedDeployment below, so it's always safe there.
    const recreatingRelocatedDeployment =
      relocatingLocalDeployment &&
      (originalCatalogItem.multitenant === true ||
        !requiresNewUserInputForReinstall(
          originalCatalogItemForGate,
          catalogItem,
        ));
    if (recreatingRelocatedDeployment) {
      // Remove the deployment(s) from the OLD namespace before recreating in
      // the new one. The old namespace is derived from `originalCatalogItem`
      // (captured before the update), so the teardown is correct even on a
      // cache-cold or cache-stale replica — unlike the recreate paths below,
      // which resolve the namespace from the now-updated row. Without this the
      // old-namespace pod is orphaned: it keeps running in a namespace the
      // catalog no longer points at, and the reconciler only scans the default
      // namespace so it never reclaims it.
      await mcpServerRuntimeManager.tearDownOldNamespaceDeployments(
        originalCatalogItem,
      );
    }

    // Recreate in the new namespace. A multi-tenant local catalog shares one
    // K8s Deployment across all installs, and a per-install restart no-ops on
    // it (the sibling guard in restartServer), so it must be recreated
    // explicitly via reinstallSharedDeployment — awaited before the cascade so
    // its per-install tool sync runs against the relocated, ready pod rather
    // than racing the recreate. Single-tenant installs are recreated by the
    // cascade's per-install restart below.
    if (relocatingLocalDeployment && originalCatalogItem.multitenant === true) {
      await mcpServerRuntimeManager.reinstallSharedDeployment(id);
    }

    // Trusted-image gate: when a non-privileged author swaps the image to an
    // untrusted one, hold the new image for admin approval instead of rolling
    // it out. Flip the catalog flag to `pending` and skip the auto-reinstall so
    // every install keeps running its old, approved image until an admin
    // approves — rather than auto-reinstalling onto an image that the gate
    // would reject and marking the install failed.
    const imageHeldForApproval = catalogItem.organizationId
      ? await holdInstallIfImageGated({
          catalogItem,
          organizationId: catalogItem.organizationId,
        })
      : false;

    if (imageHeldForApproval) {
      logger.info(
        { catalogId: id },
        "Catalog image edited to an untrusted image by a non-privileged author - holding for admin approval; skipping auto-reinstall",
      );
    } else {
      // Cascade reinstall for the parent's own installs. Use the
      // unexpanded snapshot so the gate's diff isn't fooled by
      // expanded-vs-raw asymmetry on bag-bearing rows (see comment
      // above on `originalCatalogItemForGate`). Force the auto-restart
      // path when secret bag values rotated — those changes are
      // invisible to the row-diff gate, so without the override pods
      // would keep injecting the stale value until something else
      // triggered a restart.
      await cascadeReinstallForCatalog(
        originalCatalogItemForGate,
        catalogItem,
        reportStatus,
        { forceAutoRestart: catalogSharedSecretValuesRotated },
      );
    }

    // Note: Tools are NOT deleted - they are synced during reinstall to preserve
    // policies and profile assignments

    // Keep an app's linked row + backing server in sync with the catalog edit.
    if (isAppCatalog) {
      await propagateAppCatalogChange(id, {
        scope: catalogItem.scope,
        environmentId: catalogItem.environmentId,
        description: catalogItem.description,
      });
    }

    await desktopBridgeControlService.notifyCatalogItemChanged(catalogItem);
    // Moved to another environment, the server is another one to
    // Guardrails: its rules go to the policy of the environment it is in
    // now, whoever moves it, and the policy is composed for where it is.
    if (environmentChanged) {
      const moved = await moveServerGuardrails({
        organizationId,
        userId,
        server: {
          prefix: guardrailsPrefix,
          name: catalogItem.name,
          catalogId: id,
          environmentId: originalCatalogItem.environmentId,
        },
        environmentId: catalogItem.environmentId,
        held: guardrailsOnMove,
      });
      // What could not follow is what the caller has to know about.
      if (moved && guardrailsRules?.state !== "failed") guardrailsRules = moved;
      if (batteriesFollowing.length > 0)
        await openappaBatteriesService.bringConnections({
          organizationId,
          userId,
          from: originalCatalogItem.environmentId,
          to: catalogItem.environmentId,
          following: batteriesFollowing,
        });
      await openappaBatteriesService.recompileForCatalog(
        catalogItem.organizationId,
      );
    }
    return {
      ...catalogItem,
      ...(guardrailsRules ? { guardrailsRules } : {}),
    };
  } catch (error) {
    if (params.expectedEnvironmentId !== undefined) {
      await InternalMcpCatalogModel.update(id, {
        environmentId: params.expectedEnvironmentId,
        // The move dropped a share with the destination; put the set back.
        sharedEnvironmentIds: previousSharedEnvironmentIds,
        expectedEnvironmentId: catalogItem.environmentId,
      });
    }
    throw error;
  }
}
