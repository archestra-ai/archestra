import {
  actorFromUserId,
  serviceAccountEmail,
} from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import { AppModel, EnvironmentModel, InternalMcpCatalogModel } from "@/models";
import AuditLogModel from "@/models/audit-log";
import { updateMcpCatalogItem } from "@/services/mcp-catalog-update";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";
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
  const [readable, editable, deployable, canCreate, appIds] = await Promise.all(
    [
      ResourcePermissions.getPermittedIds({ ...context, action: "read" }),
      ResourcePermissions.getPermittedIds({ ...context, action: "update" }),
      ResourcePermissions.getPermittedIds({
        ...context,
        action: "configure-deployment-spec",
      }),
      userHasPermission(
        params.userId,
        params.organizationId,
        "mcpRegistry",
        "create",
      ),
      AppModel.getAppIdsByCatalogIds(context.scopes),
    ],
  );
  const editableApps = await ResourcePermissions.getPermittedIds({
    ...context,
    resource: "app",
    scopes: [...appIds.values()],
    action: "update",
  });
  return items.map((item) => ({
    id: readable.has(item.id) ? item.id : null,
    name: readable.has(item.id) ? item.name : "Catalog item you cannot view",
    canReassign:
      readable.has(item.id) &&
      editable.has(item.id) &&
      (canCreate || deployable.has(item.id)) &&
      (!appIds.has(item.id) || editableApps.has(appIds.get(item.id) ?? "")),
  }));
}

export async function reassignEnvironmentDependents(params: {
  id: string;
  organizationId: string;
  userId: string;
  targetEnvironmentId: string | null;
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
  const actor = actorFromUserId(params.userId);
  for (const item of dependents) {
    if (!item.id) continue;
    try {
      await updateMcpCatalogItem({
        id: item.id,
        organizationId: params.organizationId,
        userId: params.userId,
        body: { environmentId: params.targetEnvironmentId },
        reportStatus: () => {},
      });
    } finally {
      const current = await InternalMcpCatalogModel.findById(item.id, {
        expandSecrets: false,
      });
      if (current?.environmentId === params.targetEnvironmentId) {
        await AuditLogModel.create({
          organizationId: params.organizationId,
          actorId: actor.kind === "user" ? actor.id : null,
          actorType: actor.kind === "user" ? "user" : "service_account",
          actorEmail:
            actor.kind === "serviceAccount"
              ? serviceAccountEmail(actor.id)
              : null,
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
  }
}
// SPDX-SnippetEnd
