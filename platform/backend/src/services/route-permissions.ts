import type { Action, Resource, RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { userHasPermission } from "@/auth/utils";
import { ApiError } from "@/types";

/**
 * Refuses a caller who lacks a role permission a REST route requires, with
 * the route's own entry in `requiredEndpointPermissionsMap` as the rule.
 *
 * The HTTP middleware applies that entry before a route runs. A built-in tool
 * that serves several routes with different entries calls this for the route
 * a call stands for, so the two surfaces cannot disagree on who passes.
 */
export async function requireRoutePermissions(params: {
  userId: string;
  organizationId: string;
  routeId: RouteId;
}): Promise<void> {
  const required = requiredEndpointPermissionsMap[params.routeId];
  if (required === undefined) {
    throw new Error(`Route ${params.routeId} has no permission entry`);
  }
  for (const [resource, actions] of Object.entries(required) as [
    Resource,
    Action[],
  ][]) {
    for (const action of actions) {
      if (
        !(await userHasPermission(
          params.userId,
          params.organizationId,
          resource,
          action,
        ))
      ) {
        throw new ApiError(
          403,
          `This needs the ${resource}:${action} permission.`,
        );
      }
    }
  }
}
