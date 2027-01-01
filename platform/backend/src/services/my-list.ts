import {
  type MyListResource,
  scopedResourceNouns,
  type ScopedResource,
} from "@archestra/shared";
import { SERVICE_ACCOUNT_USER_ID_PREFIX } from "@/auth/service-account-user-id";
import { InternalMcpCatalogModel, MyListModel } from "@/models";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import ResourcePermissionTargetModel from "@/models/resource-permission-target";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";
import type { MyListItem } from "@/types/my-list";

type Caller = { userId: string; organizationId: string };

/** The caller's list beyond their own objects, plus what is new to them. */
export async function getMyList(caller: Caller): Promise<MyListItem[]> {
  const { subjects } =
    await ResourcePermissionSubjectModel.resolvePrincipal(caller);
  return MyListModel.findItems({ ...caller, subjects });
}

/**
 * Adds a readable object to the caller's list, or takes it out: dismissing a
 * suggestion and removing an added one are the same answer, and it holds.
 */
export async function setInMyList(
  params: Caller & {
    resource: MyListResource;
    id: string;
    inList: boolean;
  },
): Promise<void> {
  const { userId, organizationId, resource, id, inList } = params;
  if (userId.startsWith(SERVICE_ACCOUNT_USER_ID_PREFIX))
    throw new ApiError(400, "A service account has no list of its own");
  await requireReadable(params);
  if (!inList) {
    const noun = scopedResourceNouns[resource satisfies ScopedResource];
    const target = await ResourcePermissionTargetModel.find({
      organizationId,
      resource,
      id,
    });
    if (target?.authorId === userId)
      throw new ApiError(400, `Your own ${noun} is always in your list`);
    const current = (await getMyList(params)).find(
      (item) => item.resource === resource && item.id === id,
    );
    if (current?.state === "required")
      throw new ApiError(403, `This ${noun} is required and can't be removed`);
  }
  await MyListModel.setState({
    userId,
    organizationId,
    resource,
    resourceId: id,
    state: inList ? "added" : "dismissed",
  });
}

// ===

async function requireReadable(
  params: Caller & { resource: MyListResource; id: string },
): Promise<void> {
  if (params.resource === "mcpRegistry") {
    // Built-in servers are readable without a grant of their own.
    const target = await InternalMcpCatalogModel.findNameCheckTarget(params.id);
    if (
      !target ||
      (target.organizationId !== null &&
        target.organizationId !== params.organizationId)
    )
      throw new ApiError(404, "Resource not found");
    const actions = await ResourcePermissions.getCatalogActions({
      ...params,
      targets: [target],
    });
    if (!actions.get(target.id)?.includes("read"))
      throw new ApiError(404, "Resource not found");
    return;
  }
  await ResourcePermissions.require({
    userId: params.userId,
    organizationId: params.organizationId,
    resource: params.resource,
    scope: params.id,
    action: "read",
  });
}
