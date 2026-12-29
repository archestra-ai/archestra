// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { HookEndpointContext } from "@better-auth/core";
import { getCurrentDBAdapterAsyncLocalStorage } from "@better-auth/core/context";
import RoleCompositionModel from "@/models/role-composition";

/**
 * Better Auth authorizes its organization endpoints using the member returned
 * by its adapter. Extend only the caller's authorization read for these routes;
 * stored assignments and member-list responses remain direct assignments.
 * The adapter is copied per request, never mutated globally.
 */
export async function withInheritedRoleAuthorization(params: {
  ctx: HookEndpointContext;
  getUserId: () => Promise<string | undefined>;
}) {
  const { ctx } = params;
  if (!ctx.path || !AUTHORIZATION_PATHS.has(ctx.path)) return;
  const userId = await params.getUserId();
  if (!userId) return;
  const adapter = ctx.context.adapter;
  const composed = {
    ...adapter,
    findOne: async <T>(
      ...args: Parameters<typeof adapter.findOne>
    ): Promise<T | null> => {
      const record = await adapter.findOne<T>(...args);
      if (args[0].model !== "member" || !record || typeof record !== "object")
        return record;
      const member = record as T & {
        userId: string;
        organizationId: string;
        role: string;
      };
      if (member.userId !== userId) return record;
      const sources = await RoleCompositionModel.getUserSources({
        userId,
        organizationId: member.organizationId,
      });
      return {
        ...member,
        role: [...new Set(sources.map((source) => source.role))].join(","),
      };
    },
  };

  // On HTTP requests Better Auth reads members through the request's adapter
  // before falling back to the endpoint context used by direct API calls.
  if (REQUEST_ADAPTER_PATHS.has(ctx.path)) {
    const scope = (await getCurrentDBAdapterAsyncLocalStorage()).getStore();
    if (scope && !scope.isTransactionActive && scope.adapter === adapter) {
      scope.adapter = composed;
    }
  }
  return composed;
}

const REQUEST_ADAPTER_PATHS = new Set([
  "/organization/invite-member",
  "/organization/cancel-invitation",
  "/organization/list-invitations",
  "/organization/get-full-organization",
]);

// Include organization endpoints that authorize the caller through a member
// lookup. Revisit this list when enabling or upgrading Better Auth endpoints;
// keep assignment reads (such as get-active-member-role) out so they still
// report stored direct roles rather than effective inherited roles.
const AUTHORIZATION_PATHS = new Set([
  "/organization/update-member-role",
  "/organization/invite-member",
  "/organization/remove-member",
  "/organization/cancel-invitation",
  "/organization/list-invitations",
  "/organization/get-full-organization",
  "/organization/list-members",
  "/organization/has-permission",
  "/organization/create-role",
  "/organization/update-role",
  "/organization/delete-role",
  "/organization/get-role",
  "/organization/list-roles",
]);
