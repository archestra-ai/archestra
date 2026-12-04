import {
  actorFromUserId,
  serviceAccountEmail,
} from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import { AppModel, EnvironmentModel } from "@/models";
import AuditLogModel from "@/models/audit-log";
import {
  type InstallStatusReporter,
  updateMcpCatalogItem,
} from "@/services/mcp-catalog-update";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, type InsertAuditLog } from "@/types";
import { assertCanAssignEnvironment } from "./environment";

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function listEnvironmentDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
}) {
  const items = await EnvironmentModel.listAssignedCatalogItems(params.id);
  const context = {
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "mcpRegistry" as const,
    scopes: items.map((item) => item.id),
  };
  const [actions, canCreate, appIds] = await Promise.all([
    ResourcePermissions.getCatalogActions({ ...context, targets: items }),
    userHasPermission(
      params.userId,
      params.organizationId,
      "mcpRegistry",
      "create",
    ),
    AppModel.getAppIdsByCatalogIds(context.scopes),
  ]);
  const appContext = {
    ...context,
    resource: "app" as const,
    scopes: [...appIds.values()],
  };
  const [editableApps, readableApps] = await Promise.all([
    ResourcePermissions.getPermittedIds({ ...appContext, action: "update" }),
    ResourcePermissions.getPermittedIds({ ...appContext, action: "read" }),
  ]);
  return items
    .map((item) => {
      const granted = actions.get(item.id) ?? [];
      const readable =
        granted.includes("read") || readableApps.has(appIds.get(item.id) ?? "");
      return {
        id: readable ? item.id : null,
        name: readable ? item.name : "Catalog item you cannot view",
        canReassign:
          readable &&
          granted.includes("update") &&
          (canCreate || granted.includes("configure-deployment-spec")) &&
          (!appIds.has(item.id) || editableApps.has(appIds.get(item.id) ?? "")),
      };
    })
    .sort((first, second) => first.name.localeCompare(second.name));
}

export async function reassignEnvironmentDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId: string | null;
  reportStatus: InstallStatusReporter;
  auditActor?: Pick<
    InsertAuditLog,
    "actorId" | "actorType" | "actorName" | "actorEmail" | "impersonatedBy"
  >;
}) {
  if (params.id === params.targetEnvironmentId) {
    throw new ApiError(400, "Choose a different environment.");
  }
  await assertCanAssignEnvironment({
    ...params,
    environmentId: params.targetEnvironmentId,
    resource: "mcpRegistry",
  });
  const dependents = await listEnvironmentDependents(params);
  if (dependents.some((item) => !item.canReassign)) {
    throw new ApiError(
      403,
      "You need permission to update and move every catalog item in this environment.",
    );
  }
  const appIds = await AppModel.getAppIdsByCatalogIds(
    dependents.flatMap((item) => (item.id ? [item.id] : [])),
  );
  if (appIds.size > 0) {
    await assertCanAssignEnvironment({
      ...params,
      environmentId: params.targetEnvironmentId,
      resource: "app",
    });
  }
  const actor = actorFromUserId(params.userId);
  for (const item of dependents) {
    if (!item.id) continue;
    await updateMcpCatalogItem({
      id: item.id,
      organizationId: params.organizationId,
      userId: params.userId,
      body: { environmentId: params.targetEnvironmentId },
      expectedEnvironmentId: params.id,
      reportStatus: params.reportStatus,
    });
    await AuditLogModel.create({
      organizationId: params.organizationId,
      actorId: actor.kind === "user" ? actor.id : null,
      actorType: actor.kind === "user" ? "user" : "service_account",
      actorEmail:
        actor.kind === "serviceAccount" ? serviceAccountEmail(actor.id) : null,
      ...params.auditActor,
      occurredAt: new Date(),
      action: "internalMcpCatalog.updated",
      outcome: "success",
      resourceType: "internalMcpCatalog",
      resourceId: item.id,
      resourceName: item.name,
      before: { environmentId: params.id },
      after: { environmentId: params.targetEnvironmentId },
    });
  }
}
// SPDX-SnippetEnd
