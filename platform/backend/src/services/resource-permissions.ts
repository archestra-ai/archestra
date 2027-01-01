// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  actionsBeyondCreatorGrant,
  canDelegateScopedPermissions,
  defaultCredentialGrants,
  ENVIRONMENT_DEPLOY_ACTIONS,
  ENVIRONMENT_DEPLOY_KINDS,
  type EnvironmentDeployKind,
  hasScopedPermission,
  isBuiltInCatalogId,
  isManagedResource,
  isPromotableGrant,
  isResourcePermissionPreset,
  isResourcePermissionScope,
  ManagedResourceSchema,
  ORGANIZATION_WIDE_RESOURCES,
  PERMISSIONS_LOCKOUT_CODE,
  type PermissionSubject,
  PredefinedRoleNameSchema,
  type ResourcePermissionAction,
  ResourcePermissionActionSchema,
  type ResourcePermissionGrant,
  type ResourcePermissionScope,
  ResourcePermissionScopeSchema,
  ROLE_ASSIGNMENT_BLOCKED_CODE,
  type RoleAssignmentBlockedDetails,
  roleDisplayNames,
  type ScopedPermission,
  type ScopedResource,
  scopedResourceNouns,
  supportsOauthClientSubject,
  topResourcePermissionPreset,
  resourcePermissionPresets,
} from "@archestra/shared";
import { roleActionResourceFor } from "@archestra/shared/access-control";
import { assertPermissionPolicyWritable } from "@/auth/iac-managed-lock";
import type { RequestLookups } from "@/auth/request-lookups";
import { SERVICE_ACCOUNT_USER_ID_PREFIX } from "@/auth/service-account-user-id";
import { getPermissionsForUserContext } from "@/auth/utils";
import { enterpriseTier } from "@/enterprise-tier";
import AgentModel from "@/models/agent";
import InternalMcpCatalogModel, {
  catalogNameAudienceFromGrants,
  catalogNameAudienceOf,
} from "@/models/internal-mcp-catalog";
import KbFileModel from "@/models/kb-file";
import MemberModel from "@/models/member";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ResourcePermissionSubjectModel, {
  type PrincipalSource,
} from "@/models/resource-permission-subject";
import ResourcePermissionTargetModel from "@/models/resource-permission-target";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { resyncAppBackingInstallScope } from "@/services/apps/app-mcp-backing";
import { assertNoStaticPinsBrokenByTargetChange } from "@/services/mcp-server-assignability";
import { SRE_AGENT_ID, SRE_CATALOG_ID } from "@/services/sre-agent/definition";
import type { ListInternalMcpCatalog } from "@/types";
import { ApiError } from "@/types";
import { CredentialResourcePermissions } from "./credential-resource-permissions";

export class ResourcePermissions {
  /**
   * Assigning a role or team also delegates every scoped grant it carries.
   *
   * Grants on an object only its owner can share are the exception. No
   * organization-wide grant reaches another member's session, their own
   * provider key, or their encrypted chat or app, so nobody else can ever
   * hold the authority this rule asks for. The owner chose the role or team
   * as the audience, and whoever administers that audience decides who is in
   * it. Without this, one member sharing a chat with the Member role would
   * stop every administrator from assigning Member to anyone. Grants kept on
   * an object deleted for good are skipped too: they reach nothing. Those of
   * an object in the trash still count: they authorize restoring it, and it
   * comes back with them.
   *
   * A caller who can edit organization-wide policies skips the check: they
   * can already grant themselves Full access on every object at `*`, so
   * refusing them protects nothing. Without this, a custom role holding every
   * permission still cannot assign a role, because only the built-in admin
   * roles are seeded with `*` grants.
   *
   * A refusal names every object that blocked it (see
   * {@link RoleAssignmentBlockedDetails}), so the caller learns what to fix.
   */
  static async validateSubjectAssignment(params: {
    organizationId: string;
    userId: string;
    subjects: PermissionSubject[];
  }): Promise<void> {
    if (await ResourcePermissions.canManageGlobalPolicy(params)) return;
    const policies =
      await ResourcePermissionPolicyModel.findForSubjects(params);
    const keys = new Set(params.subjects.map(subjectKey));
    const blocked: RoleAssignmentBlockedDetails["items"] = [];
    for (const policy of policies) {
      if (!ManagedResourceSchema.safeParse(policy.resource).success) continue;
      if (isSessionObject({ resource: policy.resource, scope: policy.scope }))
        continue;
      const requested = policy.grants
        .filter((grant) => keys.has(subjectKey(grant.subject)))
        .flatMap((grant) =>
          grant.actions.map((action) => ({
            organizationId: params.organizationId,
            resource: policy.resource,
            scope: policy.scope,
            action,
          })),
        );
      const context = {
        ...params,
        resource: policy.resource,
        scope: policy.scope,
      };
      const find = async (includeDeleted: boolean) =>
        policy.scope === "*"
          ? null
          : ResourcePermissionTargetModel.find({
              ...context,
              id: policy.scope,
              includeDeleted,
            });
      const live = await find(false);
      const target = live ?? (await find(true));
      // An object deleted for good reaches nobody, so its grants hand out
      // nothing.
      if (policy.scope !== "*" && !target) continue;
      if (reservedToAuthor({ ...context, target })) continue;
      const grants = await ResourcePermissions.resolve(context);
      if (!canDelegateScopedPermissions({ grants, requested })) {
        // Delegating an action takes the action itself plus the right to
        // share the object.
        const needed = new Set<ResourcePermissionAction>([
          ...requested.map((permission) => permission.action),
          "manage-permissions",
        ]);
        blocked.push({
          resource: ManagedResourceSchema.parse(policy.resource),
          scope: policy.scope,
          name: target?.name ?? null,
          trashed: target !== live,
          missing: ResourcePermissionActionSchema.options.filter(
            (action) =>
              needed.has(action) &&
              !hasScopedPermission({
                grants,
                required: {
                  organizationId: params.organizationId,
                  resource: policy.resource,
                  scope: policy.scope,
                  action,
                },
              }),
          ),
        });
      }
    }
    if (blocked.length) {
      throw roleAssignmentBlockedError({
        subjectType: params.subjects[0]?.type === "team" ? "team" : "role",
        items: blocked,
      });
    }
  }

  /** Validate sharing before any resource or secret is written. */
  static async validateInitialGrants(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    grants: ResourcePermissionGrant[];
    target: NonNullable<
      Awaited<ReturnType<typeof ResourcePermissionTargetModel.find>>
    >;
  }): Promise<void> {
    if (params.grants.length && !enterpriseTier.isCoreActive()) {
      throw new ApiError(
        403,
        "Granular access control requires an active Enterprise entitlement or the small-team allowance.",
      );
    }
    // Creation assigns the creator full access to this new object. Sharing
    // those actions is therefore confined to authority the creator receives
    // in the same transaction; it grants no authority on existing objects.
    const permissions = await getPermissionsForUserContext(params);
    if (
      !permissions[roleActionResourceFor(params.resource)]?.includes("create")
    ) {
      throw new ApiError(
        403,
        "You do not have permission to create this resource",
      );
    }
    await ResourcePermissions.assertMayAddRecipients({
      ...params,
      current: [],
    });
    await ResourcePermissions.validateRecipients(params);
    // Creation hands its creator no level above Full access, so sharing
    // one takes holding it on every object of the type.
    const beyond = new Set(
      params.grants.flatMap((grant) =>
        actionsBeyondCreatorGrant(grant.actions, params.resource),
      ),
    );
    if (
      beyond.size &&
      !canDelegateScopedPermissions({
        grants: await ResourcePermissions.resolve({ ...params, scope: "*" }),
        requested: [...beyond].map((action) => ({
          organizationId: params.organizationId,
          resource: params.resource,
          scope: "*",
          action,
        })),
      })
    ) {
      throw new ApiError(
        403,
        "You can only grant permissions you hold on this resource",
      );
    }
  }

  /**
   * Whether the caller may make an object of this type org-wide: share it
   * with everyone in the organization or with a role. That takes Full access
   * on the `*` policy of the type, which by default only the admin roles hold
   * (and Editor for models and credentials), or `accessPolicies:update`,
   * which can grant itself that at any time. A manager of one object reaches
   * only the people they choose; reaching every member is the call of whoever
   * manages them all.
   *
   * The `*` policy itself is checked, not whether a `*` grant reaches the
   * object: an object reserved to its author receives no `*` grants, and an
   * admin still makes their own personal provider key org-wide.
   */
  static async canShareOrganizationWide(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    /** The caller's subjects, when the request has read them already. */
    subjects?: PermissionSubject[];
  }): Promise<boolean> {
    if (await ResourcePermissions.canManageGlobalPolicy(params)) return true;
    const [subjects, policy] = await Promise.all([
      params.subjects ?? ResourcePermissions.getSubjects(params),
      ResourcePermissionPolicyModel.find({
        organizationId: params.organizationId,
        resource: params.resource,
        scope: "*",
      }),
    ]);
    const keys = new Set(subjects.map(subjectKey));
    return (
      policy?.grants.some(
        (grant) =>
          keys.has(subjectKey(grant.subject)) &&
          grant.actions.includes("manage-permissions"),
      ) ?? false
    );
  }

  /**
   * The grants a new credential starts with when its creator names nobody:
   * the default for its kind, unless that is everyone and the creator may not
   * share it that widely. Then it starts with its creator alone instead of
   * failing.
   */
  static async defaultCredentialGrants(params: {
    organizationId: string;
    userId: string;
    allowOrganization: boolean;
  }): Promise<ResourcePermissionGrant[]> {
    const grants = defaultCredentialGrants(params);
    if (!grants.length) return grants;
    return (await ResourcePermissions.canShareOrganizationWide({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
    }))
      ? grants
      : [];
  }

  /** UI discovery includes current team management, without granting use or sharing. */
  static async resolveUiCapabilities(params: {
    userId: string;
    organizationId: string;
  }): Promise<ManagedScopedPermission[]> {
    const [grants, managedIds] = await Promise.all([
      ResourcePermissions.resolveAll(params),
      VirtualApiKeyModel.getTeamManagedIds(params),
    ]);
    return [
      ...grants,
      ...managedIds.flatMap((scope) =>
        (["read", "update", "delete"] as const).map((action) => ({
          organizationId: params.organizationId,
          resource: "llmVirtualKey" as const,
          scope,
          action,
        })),
      ),
    ];
  }

  /** Load scoped capabilities once for a request that touches several targets. */
  static async resolveAll(
    params:
      | {
          organizationId: string;
          userId: string;
          lookups?: PrincipalSource;
          resources?: ScopedResource[];
        }
      | {
          organizationId: string;
          subjects: PermissionSubject[];
          resources?: ScopedResource[];
        },
  ): Promise<ManagedScopedPermission[]> {
    if ("userId" in params && params.lookups?.memo) {
      if (params.resources?.length === 0) return [];
      // Keyed by the resources asked for, and read for those alone: a caller
      // holds a policy for every agent run and model shared with them, so
      // loading every resource to answer a question about one returned
      // thousands of rows (about 5,000, 1 MB, for one staging member).
      const resources = params.resources
        ? [...new Set(params.resources)].sort()
        : undefined;
      const grants = await params.lookups.memo(
        `resource-grants\0${params.organizationId}\0${params.userId}\0${resources?.join(",") ?? "*"}`,
        async () => {
          const subjects = await ResourcePermissions.getSubjects({
            organizationId: params.organizationId,
            userId: params.userId,
            lookups: params.lookups,
          });
          const policies = await ResourcePermissionPolicyModel.findForSubjects({
            organizationId: params.organizationId,
            subjects,
            resources,
          });
          const keys = new Set(subjects.map(subjectKey));
          return expandScopedGrants({ policies, subjectKeys: keys });
        },
      );
      return [...grants];
    }
    const subjects =
      "subjects" in params
        ? params.subjects
        : await ResourcePermissions.getSubjects(params);
    const policies = await ResourcePermissionPolicyModel.findForSubjects({
      organizationId: params.organizationId,
      subjects,
      resources: params.resources,
    });
    const keys = new Set(subjects.map(subjectKey));
    return expandScopedGrants({ policies, subjectKeys: keys });
  }

  /**
   * {@link resolveAll} for a request that asks only `*`-scope questions and
   * whether `actions` are held at all: the `*` grants in full, and the
   * `resource:action` pairs held at `*` or on at least one object. It does
   * not read every object the organization shares with the caller.
   */
  static async resolveWildcardsAndHeldActions(params: {
    organizationId: string;
    userId: string;
    lookups?: PrincipalSource;
    resources: ScopedResource[];
    actions: ResourcePermissionAction[];
  }): Promise<{
    wildcards: ManagedScopedPermission[];
    heldActions: Set<string>;
  }> {
    const subjects = await ResourcePermissions.getSubjects(params);
    const { wildcards, heldActions } =
      await ResourcePermissionPolicyModel.findWildcardsAndHeldActions({
        organizationId: params.organizationId,
        subjects,
        resources: params.resources,
        actions: params.actions,
      });
    return {
      wildcards: expandScopedGrants({
        policies: wildcards,
        subjectKeys: new Set(subjects.map(subjectKey)),
      }),
      heldActions: new Set(heldActions),
    };
  }

  /**
   * The kinds of object the caller may deploy into each of a list of
   * organization-owned environments, with one policy read. An environment the
   * caller may deploy nothing into maps to an empty list.
   */
  static async getEnvironmentDeployKinds(params: {
    organizationId: string;
    userId: string;
    environmentIds: string[];
  }): Promise<Map<string, EnvironmentDeployKind[]>> {
    const none = new Map<string, EnvironmentDeployKind[]>(
      params.environmentIds.map((id) => [id, []]),
    );
    if (params.environmentIds.length === 0) return none;
    const subjects = await ResourcePermissions.getSubjects(params);
    if (subjects.length === 0) return none;
    const grants = expandScopedGrants({
      policies: await ResourcePermissionPolicyModel.findApplicableBatch({
        organizationId: params.organizationId,
        resource: "environment",
        scopes: params.environmentIds,
      }),
      subjectKeys: new Set(subjects.map(subjectKey)),
    });
    return new Map(
      params.environmentIds.map((scope) => [
        scope,
        ENVIRONMENT_DEPLOY_KINDS.filter((kind) =>
          hasScopedPermission({
            grants,
            required: {
              organizationId: params.organizationId,
              resource: "environment",
              scope,
              action: ENVIRONMENT_DEPLOY_ACTIONS[kind],
            },
          }),
        ),
      ]),
    );
  }

  /** The objects among `scopes` the caller holds `action` on, in one policy read. */
  static async getPermittedIds(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    scopes: string[];
    action: ResourcePermissionAction;
  }): Promise<Set<string>> {
    if (params.scopes.length === 0) return new Set();
    const subjects = await ResourcePermissions.getSubjects(params);
    if (subjects.length === 0) return new Set();
    const policies = await ResourcePermissionPolicyModel.findApplicableBatch({
      organizationId: params.organizationId,
      resource: params.resource,
      scopes: params.scopes,
    });
    const grants = expandScopedGrants({
      policies,
      subjectKeys: new Set(subjects.map(subjectKey)),
    });
    return new Set(
      params.scopes.filter((scope) =>
        hasScopedPermission({
          grants,
          required: {
            organizationId: params.organizationId,
            resource: params.resource,
            scope,
            action: params.action,
          },
        }),
      ),
    );
  }

  /** Resolve a catalog page in batches; never query once per listed resource. */
  static async getCatalogActions(params: {
    organizationId: string;
    userId: string;
    targets: Pick<ListInternalMcpCatalog, "id" | "organizationId">[];
    /** A request's memoized lookups, so the caller is resolved once. */
    lookups?: Pick<RequestLookups, "principal" | "permissions">;
  }): Promise<Map<string, ResourcePermissionAction[]>> {
    const result = new Map<string, ResourcePermissionAction[]>();
    const subjects = await ResourcePermissions.getSubjects(params);
    if (subjects.length === 0) return result;
    const subjectKeys = new Set(subjects.map(subjectKey));
    const caller = {
      userId: params.userId,
      organizationId: params.organizationId,
    };
    const [permissions, policies] = await Promise.all([
      params.lookups
        ? params.lookups.permissions(caller)
        : getPermissionsForUserContext(caller),
      ResourcePermissionPolicyModel.findApplicableBatch({
        ...params,
        resource: "mcpRegistry",
        scopes: params.targets.map((target) => target.id),
      }),
    ]);
    const explicit = expandScopedGrants({ policies, subjectKeys });
    for (const target of params.targets) {
      if (
        isBuiltInCatalogId(target.id) ||
        (target.organizationId !== null &&
          target.organizationId !== params.organizationId)
      ) {
        result.set(
          target.id,
          target.organizationId === null &&
            permissions.mcpRegistry?.includes("read")
            ? ["read", "use"]
            : [],
        );
        continue;
      }
      const required = {
        ...params,
        resource: "mcpRegistry" as const,
        scope: target.id,
      };
      result.set(
        target.id,
        ResourcePermissionActionSchema.options.filter((action) =>
          hasScopedPermission({
            grants:
              target.id === SRE_CATALOG_ID
                ? explicit.filter((grant) => grant.scope === target.id)
                : explicit,
            required: { ...required, action },
          }),
        ),
      );
    }
    return result;
  }

  /**
   * Ownership transfer re-homes the creator's grant. The caller must be able
   * to change who can manage the object, and the recipient must be a member
   * who will then hold the transferred grant; no legacy scope rules apply.
   */
  static async authorizeOwnershipTransfer(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    scope: string;
    ownerId: string;
  }): Promise<void> {
    const effective = await ResourcePermissions.getEffective(params);
    for (const action of ["update", "manage-permissions"] as const) {
      if (
        !hasScopedPermission({
          grants: effective.grants,
          required: { ...params, action },
        })
      )
        throw new ApiError(
          403,
          "You do not have permission to transfer this resource",
        );
    }
    if (
      params.ownerId.startsWith(SERVICE_ACCOUNT_USER_ID_PREFIX) ||
      !(await MemberModel.getByUserId(params.ownerId, params.organizationId))
    )
      throw new ApiError(
        400,
        "The new owner must be a user in this organization",
      );
  }

  /**
   * Give the new owner the previous owner's direct grant after the row
   * changed hands. The previous owner keeps theirs, so a handoff never locks
   * out the person who made it; removing them is an ordinary grant edit.
   */
  static async transferOwnerGrant(params: {
    organizationId: string;
    resource: ScopedResource;
    scope: string;
    previousOwnerId: string | null;
    ownerId: string;
  }): Promise<void> {
    if (!params.previousOwnerId) return;
    const from = subjectForUserId(params.previousOwnerId);
    const to = { type: "user" as const, id: params.ownerId };
    const copied = await ResourcePermissionPolicyModel.copySubjectGrant({
      organizationId: params.organizationId,
      resource: params.resource,
      scope: params.scope,
      from,
      to,
    });
    // Most of what a service account creates carries no grant for it: its
    // role reaches the object. The person taking over cannot rely on that.
    if (!copied && from.type === "serviceAccount")
      await ResourcePermissionPolicyModel.addSubjectGrant({
        organizationId: params.organizationId,
        resource: params.resource,
        scope: params.scope,
        subject: to,
        actions: [...resourcePermissionPresets.manage.actions],
      });
  }

  /** Require the Registry grant for an interactive call on an installed server. */
  static async requireMcpCatalogUse(params: {
    organizationId: string;
    userId: string;
    catalogId: string;
  }): Promise<void> {
    const { catalogId, organizationId, userId } = params;
    const target = await InternalMcpCatalogModel.findNameCheckTarget(catalogId);
    if (
      target &&
      (target.organizationId === null ||
        target.organizationId === organizationId)
    ) {
      const rootId = target.parentCatalogItemId ?? target.id;
      if (!isBuiltInCatalogId(rootId)) {
        await ResourcePermissions.require({
          organizationId,
          userId,
          resource: "mcpRegistry",
          scope: catalogId,
          action: "use",
        });
        return;
      }

      // Managed runtimes inherit the root entry's implicit built-in access.
      const root =
        rootId === catalogId
          ? target
          : await InternalMcpCatalogModel.findNameCheckTarget(rootId);
      if (root) {
        const actions = await ResourcePermissions.getCatalogActions({
          organizationId,
          userId,
          targets: [root],
        });
        if (actions.get(rootId)?.includes("use")) return;
      }
    }
    throw new ApiError(
      403,
      "You don't have access to this MCP server's registry entry.",
    );
  }

  static async require(
    params: PermissionContext & {
      action: ResourcePermissionAction;
      includeDeleted?: boolean;
    },
  ): Promise<void> {
    const effective = await ResourcePermissions.getEffective(params);
    if (!hasScopedPermission({ grants: effective.grants, required: params }))
      throw new ApiError(
        403,
        "You do not have permission to perform this action on this resource",
      );
  }

  static async searchInitialSubjects(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    query: string;
    exclude?: PermissionSubject[];
  }) {
    const permissions = await getPermissionsForUserContext(params);
    if (
      !permissions[roleActionResourceFor(params.resource)]?.includes("create")
    )
      throw new ApiError(
        403,
        "You do not have permission to create this resource",
      );
    return ResourcePermissions.findRecipients(params);
  }

  static async searchSubjects(
    params: PermissionContext & {
      query: string;
      exclude?: PermissionSubject[];
    },
  ) {
    const effective = await ResourcePermissions.getEffective(params);
    const canManage =
      params.scope === "*"
        ? await ResourcePermissions.canManageGlobalPolicy(params)
        : hasScopedPermission({
            grants: effective.grants,
            required: { ...params, action: "manage-permissions" },
          });
    if (!canManage)
      throw new ApiError(
        403,
        "You do not have permission to manage access to this resource",
      );
    return ResourcePermissions.findRecipients(params);
  }

  static async getEffective(
    params: PermissionContext & { includeDeleted?: boolean },
  ) {
    if (!ManagedResourceSchema.safeParse(params.resource).success)
      throw new ApiError(400, "Logs use Read and Admin role permissions");
    if (!ResourcePermissionScopeSchema.safeParse(params.scope).success)
      throw new ApiError(400, "Invalid permission scope");
    if (
      params.scope !== "*" &&
      ORGANIZATION_WIDE_RESOURCES.has(params.resource)
    )
      throw new ApiError(
        400,
        "This resource only supports organization-wide permissions",
      );
    const target =
      params.scope === "*"
        ? null
        : await ResourcePermissionTargetModel.find({
            ...params,
            id: params.scope,
          });
    if (params.scope !== "*" && !target)
      throw new ApiError(404, "Resource not found");
    if (reservedToAuthor({ ...params, target }))
      return { target, grants: [] as ScopedPermission[] };
    // Stored grants are authoritative. `resolve` answers nothing for a
    // disabled service account or a user whose membership has been removed.
    const grants = await ResourcePermissions.resolve(params);
    if (
      params.resource !== "project" ||
      !target ||
      target.authorId !== params.userId ||
      (await ResourcePermissions.getSubjects(params)).length === 0
    )
      return { target, grants };
    // A project is its owner's whatever its policy lists. A service account
    // that made one through Terraform holds no grant once the declared sharing
    // replaces the creator's, and must still reach the sharing it manages.
    return {
      target,
      grants: [
        ...grants,
        ...PROJECT_OWNER_ACTIONS.map((action): ScopedPermission => ({
          organizationId: params.organizationId,
          resource: "project",
          scope: target.id,
          action,
        })),
      ],
    };
  }

  static async getPolicy(params: PermissionContext) {
    const effective = await ResourcePermissions.getEffective(params);
    const canView =
      params.scope === "*"
        ? await ResourcePermissions.canViewGlobalPolicy(params)
        : hasScopedPermission({
            grants: effective.grants,
            required: { ...params, action: "read" },
          }) ||
          hasScopedPermission({
            grants: effective.grants,
            required: { ...params, action: "manage-permissions" },
          });
    const canViewTeamKey =
      !canView &&
      params.resource === "llmVirtualKey" &&
      params.scope !== "*" &&
      (await VirtualApiKeyModel.getTeamManagedIds(params)).includes(
        params.scope,
      );
    if (!canView && !canViewTeamKey)
      throw new ApiError(
        403,
        "You do not have permission to view this resource's permissions",
      );
    const policy = await ResourcePermissionPolicyModel.find(params);
    const applicable =
      await ResourcePermissionPolicyModel.findApplicable(params);
    const actorSubjects = await ResourcePermissions.getSubjects(params);
    const inherited = inheritedPolicyGrants({
      policies: applicable,
      scope: params.scope,
    });
    return {
      resource: ManagedResourceSchema.parse(params.resource),
      scope: params.scope,
      name: effective.target?.name ?? "All resources",
      ownerId: ownerUserId(effective.target?.authorId),
      revision: policy?.revision ?? 0,
      grants: await ResourcePermissions.describeDirectGrants({
        organizationId: params.organizationId,
        grants: policy?.grants ?? [],
      }),
      inheritedGrants: await ResourcePermissions.describeGrants({
        organizationId: params.organizationId,
        grants: inherited,
      }),
      effectiveActions: effectiveActionsForPolicy({
        ...params,
        grants: effective.grants,
      }),
      canShareOrganizationWide:
        await ResourcePermissions.mayAddOrganizationWide({
          ...params,
          subjects: actorSubjects,
        }),
      actorSubjects,
    };
  }

  static async updatePolicy(
    params: PermissionContext & {
      revision: number;
      grants: ResourcePermissionGrant[];
    },
  ) {
    if (params.resource === "conversation" || params.resource === "agentRun") {
      if (
        params.grants.some((grant) =>
          grant.actions.some(
            (action) => action !== "read" && action !== "manage-permissions",
          ),
        )
      )
        throw new ApiError(
          400,
          "Sessions support viewing and managing access only",
        );
      const target = await ResourcePermissionTargetModel.find({
        ...params,
        id: params.scope,
      });
      if (target?.enabled === false)
        throw new ApiError(400, "Encrypted chats cannot be shared");
    }
    if (params.resource === "mcpGateway" && params.scope !== "*") {
      // A personal gateway serves its owner's own installs and credentials,
      // and is cleaned up with them when the owner's account goes.
      const personal = await AgentModel.findPersonalMcpGatewayAuthor({
        id: params.scope,
        organizationId: params.organizationId,
      });
      if (
        personal &&
        params.grants.some(
          (grant) =>
            grant.subject.type !== "user" ||
            grant.subject.id !== personal.authorId,
        )
      )
        throw new ApiError(400, "Personal MCP gateways cannot be shared");
    }
    const effective = await ResourcePermissions.getEffective(params);
    // A grants change can move an MCP server between personal and shared.
    // Sharing a personal server can put its name next to a shared server
    // that already has it in the same environment. Narrowing a shared server
    // to its author can put it next to that author's personal server of the
    // same name. The check runs before the grants change, so a conflict
    // leaves them as they are. A change that keeps the audience is not
    // checked, so an existing duplicate can still be edited.
    if (params.resource === "mcpRegistry" && params.scope !== "*") {
      const catalog = await InternalMcpCatalogModel.findNameCheckTarget(
        params.scope,
      );
      if (
        catalog &&
        catalog.organizationId === params.organizationId &&
        catalog.serverType !== "app" &&
        catalog.parentCatalogItemId === null
      ) {
        const nextAudience = catalogNameAudienceFromGrants({
          grants: params.grants,
          authorId: catalog.authorId,
        });
        if ((await catalogNameAudienceOf(catalog)).kind !== nextAudience.kind) {
          await InternalMcpCatalogModel.assertRootNameAvailable({
            name: catalog.name,
            organizationId: params.organizationId,
            environmentId: catalog.environmentId,
            sharedEnvironmentIds: catalog.sharedEnvironmentIds,
            audience: nextAudience,
            excludeId: catalog.id,
            toolPrefix: catalog.toolPrefix,
          });
        }
      }
    }
    await ResourcePermissions.assertNoStaticPinsBroken({
      ...params,
      authorId: effective.target?.authorId ?? null,
    });
    // Read once: the recipient checks and the response both need them, and
    // the write does not change who the caller is.
    const [actorSubjects, priorPolicy] = await Promise.all([
      ResourcePermissions.getSubjects(params),
      params.resource === "knowledgeFile" || params.resource === "knowledgeBase"
        ? ResourcePermissionPolicyModel.find(params)
        : Promise.resolve(undefined),
    ]);
    const policy = await ResourcePermissions.replace({
      ...params,
      authority: effective.grants,
      subjects: actorSubjects,
    });
    // An app's backing install follows the app's audience.
    if (params.resource === "app" && params.scope !== "*") {
      await resyncAppBackingInstallScope({
        appId: params.scope,
        organizationId: params.organizationId,
      });
    }
    // A file's indexed documents carry its audience and its knowledge base's as
    // ACL tokens, so they follow an edit on either when `use` grants or the
    // legacy organization audience marker change, a revocation included.
    const aclInputsChanged =
      priorPolicy?.legacyOrganizationAudience !==
        policy.legacyOrganizationAudience ||
      !haveSameUseGrants(priorPolicy?.grants ?? [], policy.grants);
    if (aclInputsChanged && params.resource === "knowledgeFile") {
      if (params.scope === "*") {
        await KbFileModel.refreshDocumentAclForOrganization({
          organizationId: params.organizationId,
        });
      } else {
        await KbFileModel.refreshDocumentAcl({
          fileId: params.scope,
          organizationId: params.organizationId,
        });
      }
    } else if (aclInputsChanged && params.resource === "knowledgeBase") {
      if (params.scope === "*") {
        await KbFileModel.refreshDocumentAclForOrganization({
          organizationId: params.organizationId,
        });
      } else {
        await KbFileModel.refreshDocumentAclForKnowledgeBase({
          knowledgeBaseId: params.scope,
          organizationId: params.organizationId,
        });
      }
    }
    const updated = await ResourcePermissions.getEffective(params);
    return {
      resource: ManagedResourceSchema.parse(params.resource),
      scope: params.scope,
      name: effective.target?.name ?? "All resources",
      ownerId: ownerUserId(effective.target?.authorId),
      revision: policy.revision,
      grants: await ResourcePermissions.describeDirectGrants({
        organizationId: params.organizationId,
        grants: policy.grants,
      }),
      inheritedGrants: await ResourcePermissions.describeGrants({
        organizationId: params.organizationId,
        grants: inheritedPolicyGrants({
          policies: await ResourcePermissionPolicyModel.findApplicable(params),
          scope: params.scope,
        }),
      }),
      effectiveActions: effectiveActionsForPolicy({
        ...params,
        grants: updated.grants,
      }),
      canShareOrganizationWide:
        await ResourcePermissions.mayAddOrganizationWide({
          ...params,
          subjects: actorSubjects,
        }),
      actorSubjects,
    };
  }
  /**
   * Whether the stored grants allow this action, without loading the object.
   * `getEffective` answers the same question from the same grants, and also
   * 404s a missing object and hides a locked app or chat from everyone but
   * its author.
   */
  static async allows(
    params: PermissionContext & {
      action: ResourcePermissionAction;
      lookups?: PrincipalSource;
    },
  ): Promise<boolean> {
    const grants = await ResourcePermissions.resolve(params);
    return hasScopedPermission({ grants, required: params });
  }

  static async resolve(
    context: PermissionContext & { lookups?: PrincipalSource },
  ): Promise<ScopedPermission[]> {
    if (!ManagedResourceSchema.safeParse(context.resource).success) return [];
    const params = await ResourcePermissions.grantContext(context);
    const subjects = await ResourcePermissions.getSubjects(params);
    if (subjects.length === 0) return [];
    const policies = await ResourcePermissionPolicyModel.findApplicable(params);
    // The SRE agent and Kubernetes catalog require their own grants. General
    // wildcard policies must not expose the installation's pod specs or logs.
    const effectivePolicies =
      (context.resource === "agent" && context.scope === SRE_AGENT_ID) ||
      (context.resource === "mcpRegistry" && context.scope === SRE_CATALOG_ID)
        ? policies.filter((policy) => policy.scope === params.scope)
        : policies;
    const subjectKeys = new Set(subjects.map(subjectKey));
    return expandScopedGrants({ policies: effectivePolicies, subjectKeys })
      .filter(
        (grant) =>
          grant.scope === params.scope ||
          (grant.scope === "*" && !sessionOversightOnly(params)),
      )
      .map((grant) =>
        // A parent's grant answers for the variant that was asked about.
        grant.scope === params.scope
          ? { ...grant, scope: context.scope }
          : grant,
      );
  }

  static async validateRecipients(params: {
    organizationId: string;
    resource: ScopedResource;
    grants: ResourcePermissionGrant[];
    scope?: ResourcePermissionScope;
  }): Promise<void> {
    // Every stored grant is one preset. A set between two presets has no
    // label in the editor and no single meaning, so it is refused rather than
    // silently widened into authority the caller did not ask for.
    if (
      params.grants.some(
        (grant) => !isResourcePermissionPreset(grant.actions, params.resource),
      )
    )
      throw new ApiError(
        400,
        "Each grant must be one of the permission levels this resource offers",
      );
    const subjects = params.grants.map((grant) => grant.subject);
    if (
      subjects.some((subject) => subject.type === "oauthClient") &&
      !supportsOauthClientSubject(params.resource)
    )
      throw new ApiError(
        400,
        "OAuth clients can only be granted access to agents, knowledge bases, connectors, and files",
      );
    if (new Set(subjects.map(subjectKey)).size !== subjects.length)
      throw new ApiError(400, "Each recipient can have only one direct grant");
    if (
      params.grants.some(
        (grant) =>
          grant.promotion &&
          !isPromotableGrant({ ...params, subject: grant.subject }),
      )
    )
      throw new ApiError(
        400,
        "Only an agent, skill or MCP server can be suggested or required, and only for a team or everyone",
      );
    const existing = await ResourcePermissionSubjectModel.findExisting({
      ...params,
      subjects,
    });
    const keys = new Set(existing.map(subjectKey));
    for (const subject of subjects) {
      if (
        subject.type === "organization" ||
        (subject.type === "role" &&
          PredefinedRoleNameSchema.safeParse(subject.id).success)
      )
        continue;
      if (!keys.has(subjectKey(subject)))
        throw new ApiError(
          400,
          "A permission recipient does not exist in this organization or is disabled",
        );
    }
  }

  /** The caller's complete effective grants must include inherited authority. */
  static async replace(
    params: PermissionContext & {
      revision: number;
      grants: ResourcePermissionGrant[];
      authority: readonly ScopedPermission[];
      /** The caller's subjects, when the request has read them already. */
      subjects?: PermissionSubject[];
    },
  ) {
    await CredentialResourcePermissions.validatePolicy(params);
    const current = await ResourcePermissionPolicyModel.find(params);
    // Retaining an existing grant does not delegate new authority. A limited
    // permission manager may revoke access without removing stronger grants
    // held by other recipients, but may add only actions they hold themselves.
    const added = addedGrants({
      grants: params.grants,
      current: current?.grants ?? [],
    });
    const requested = added.flatMap((grant) =>
      grant.actions.map((action) => ({
        organizationId: params.organizationId,
        resource: params.resource,
        scope: params.scope,
        action,
      })),
    );
    // Global policy administration is an explicit organization role action.
    // It does not grant access to the underlying resources, and scoped
    // manage-permissions never substitutes for it on a wildcard policy.
    const canManage =
      params.scope === "*"
        ? await ResourcePermissions.canManageGlobalPolicy(params)
        : hasScopedPermission({
            grants: params.authority,
            required: { ...params, action: "manage-permissions" },
          }) &&
          canDelegateScopedPermissions({ grants: params.authority, requested });
    if (!canManage) {
      throw new ApiError(
        403,
        params.scope === "*"
          ? "You need accessPolicies:update to edit access policies"
          : "You can only grant permissions you hold on this resource",
      );
    }
    // After authorization, so the refusal never reveals that an object the
    // caller may not manage is managed as code.
    await assertPermissionPolicyWritable(params);
    if (params.scope !== "*")
      await ResourcePermissions.assertMayAddRecipients({
        ...params,
        current: current?.grants ?? [],
      });
    if (!enterpriseTier.isCoreActive()) {
      if (
        added.length > 0 ||
        raisedPromotions({
          grants: params.grants,
          current: current?.grants ?? [],
        }).length > 0
      )
        throw new ApiError(
          403,
          "Granular access control requires an active Enterprise entitlement or the small-team allowance.",
        );
    }
    await ResourcePermissions.assertSomeoneStillManages(params);
    await ResourcePermissions.validateRecipients(params);
    const policy = await ResourcePermissionPolicyModel.replace(params);
    if (!policy)
      throw new ApiError(
        409,
        "Permissions changed since you opened this editor. Reload before saving.",
      );
    return policy;
  }

  /**
   * A static tool pin trusts its connection for good. A policy edit that takes
   * an agent or app out of the connection's team would leave the pin using a
   * credential its audience no longer shares, so the edit is refused.
   */
  private static async assertNoStaticPinsBroken(
    params: PermissionContext & {
      grants: ResourcePermissionGrant[];
      authorId: string | null;
    },
  ) {
    const { resource, scope, organizationId } = params;
    if (scope === "*") return;
    if (resource !== "agent" && resource !== "mcpGateway" && resource !== "app")
      return;
    const current = await ResourcePermissionPolicyModel.findAudience(params);
    const next = ResourcePermissionPolicyModel.audienceOfGrants(params.grants);
    const target = { organizationId, authorId: params.authorId };
    await assertNoStaticPinsBrokenByTargetChange({
      ...(resource === "app" ? { appId: scope } : { agentId: scope }),
      currentTarget: {
        ...target,
        scope: current.audience,
        teamIds: current.teamIds,
      },
      nextTarget: { ...target, scope: next.audience, teamIds: next.teamIds },
    });
  }

  /** Object managers can add any team in their organization. Org-wide and
   * service-account recipients still require their separate authority. */
  private static async assertMayAddRecipients(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    grants: ResourcePermissionGrant[];
    current: ResourcePermissionGrant[];
    subjects?: PermissionSubject[];
  }) {
    if (isSessionResource(params.resource)) return;
    const added = addedGrants(params).map((grant) => grant.subject);
    // Putting it in everyone's list reaches everyone, like sharing it does.
    if (
      [...added, ...raisedPromotions(params)].some(isOrganizationWideSubject) &&
      !(await ResourcePermissions.canShareOrganizationWide(params))
    )
      throw new ApiError(
        403,
        `Only someone with Full access to every ${scopedResourceNouns[params.resource]} can share it with everyone in the organization or with a role.`,
      );
    if (
      added.some((subject) => subject.type === "serviceAccount") &&
      !(await ResourcePermissions.maySeeServiceAccounts(params))
    )
      throw new ApiError(
        403,
        "Sharing with a service account needs permission to see service accounts.",
      );
    if (
      added.some((subject) => subject.type === "oauthClient") &&
      supportsOauthClientSubject(params.resource) &&
      !(await ResourcePermissions.maySeeOauthClients(params))
    )
      throw new ApiError(
        403,
        "Sharing with an OAuth client needs permission to see OAuth clients.",
      );
  }

  private static async maySeeServiceAccounts(params: {
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
    const permissions = await getPermissionsForUserContext(params);
    return permissions.serviceAccount?.includes("read") ?? false;
  }

  private static async maySeeOauthClients(params: {
    organizationId: string;
    userId: string;
  }): Promise<boolean> {
    const permissions = await getPermissionsForUserContext(params);
    return permissions.oauthClient?.includes("read") ?? false;
  }

  /**
   * The roles the `*` policy already gives every action this kind of object
   * has. A person holding one gains nothing from a grant on a single object.
   */
  private static async rolesWithEveryAction(params: {
    organizationId: string;
    resource: ScopedResource;
  }): Promise<Set<string>> {
    const everyAction = topResourcePermissionPreset(params.resource).actions;
    const policy = await ResourcePermissionPolicyModel.find({
      ...params,
      scope: "*",
    });
    return new Set(
      (policy?.grants ?? [])
        .filter(
          (grant) =>
            grant.subject.type === "role" &&
            everyAction.every((action) => grant.actions.includes(action)),
        )
        .map((grant) => grant.subject.id),
    );
  }

  /**
   * Whether this editor may add everyone or a role. A chat or agent run is
   * its owner's to share, and the `*` policy has its own gate
   * (`accessPolicies:update`).
   */
  private static async mayAddOrganizationWide(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    scope?: ResourcePermissionScope;
    subjects?: PermissionSubject[];
  }): Promise<boolean> {
    return (
      isSessionResource(params.resource) ||
      params.scope === "*" ||
      ResourcePermissions.canShareOrganizationWide(params)
    );
  }

  private static async canViewGlobalPolicy(params: {
    userId: string;
    organizationId: string;
  }) {
    const permissions = await getPermissionsForUserContext(params);
    return (
      permissions.accessPolicies?.some(
        (action) => action === "read" || action === "update",
      ) ?? false
    );
  }

  /**
   * Refuse a save that leaves nobody able to manage what the policy covers.
   *
   * On `*` this is what keeps an organization from lowering every role to
   * "Can view": afterwards nobody can edit, delete, or share an object
   * somebody else created, and the editor that undoes it is a screen few
   * people find. On one object an inherited `*` manager still reaches it, so
   * only a save that removes the last manager of both is refused. A policy
   * nobody managed before the save is left alone, so this never blocks
   * tidying an already orphaned one. Sessions are skipped: their owner always
   * manages them.
   */
  private static async assertSomeoneStillManages(
    params: PermissionContext & { grants: ResourcePermissionGrant[] },
  ) {
    if (isSessionObject(params)) return;
    const manages = (grants: readonly ResourcePermissionGrant[]) =>
      grants.some((grant) => grant.actions.includes("manage-permissions"));
    if (params.scope !== "*") {
      const inherited = inheritedPolicyGrants({
        policies: await ResourcePermissionPolicyModel.findApplicable(params),
        scope: params.scope,
      });
      if (manages(inherited)) return;
    }
    if (manages(params.grants)) return;
    const current = await ResourcePermissionPolicyModel.find(params);
    if (!manages(current?.grants ?? [])) return;
    throw new ApiError(
      400,
      "At least one recipient must keep Manage access so someone can continue changing who can access these items.",
      PERMISSIONS_LOCKOUT_CODE,
    );
  }

  private static async canManageGlobalPolicy(params: {
    userId: string;
    organizationId: string;
  }) {
    const permissions = await getPermissionsForUserContext(params);
    return permissions.accessPolicies?.includes("update") ?? false;
  }

  /**
   * The context whose grants answer for an object. A registry runtime variant
   * has no policy of its own: its parent's grants decide, as they do for reads.
   */
  private static async grantContext(
    params: PermissionContext,
  ): Promise<PermissionContext> {
    if (params.resource !== "mcpRegistry" || params.scope === "*")
      return params;
    const parentId = await ResourcePermissionTargetModel.findRegistryParentId(
      params.scope,
    );
    return parentId ? { ...params, scope: parentId } : params;
  }

  private static async findRecipients(params: {
    organizationId: string;
    userId: string;
    resource: ScopedResource;
    query: string;
    scope?: ResourcePermissionScope;
    exclude?: PermissionSubject[];
  }) {
    // Offer only recipients the caller may add. Everyone and the roles make
    // an object org-wide, which a manager of this one object alone cannot;
    // they share it with teams in their organization, and with people a grant here would
    // give something to.
    const subjects = await ResourcePermissions.getSubjects(params);
    const [
      organizationWide,
      seesServiceAccounts,
      seesOauthClients,
      coveredRoles,
    ] = await Promise.all([
      ResourcePermissions.mayAddOrganizationWide({ ...params, subjects }),
      ResourcePermissions.maySeeServiceAccounts(params),
      supportsOauthClientSubject(params.resource)
        ? ResourcePermissions.maySeeOauthClients(params)
        : Promise.resolve(false),
      ResourcePermissions.rolesWithEveryAction(params),
    ]);
    // Filter before the per-kind limit so already selected or ineligible
    // recipients cannot hide someone on a later page.
    const recipients = await ResourcePermissionSubjectModel.search({
      ...params,
      excludedUserRoles: organizationWide ? undefined : [...coveredRoles],
    });
    const excluded = new Set(params.exclude?.map(subjectKey));
    const defaults: { subject: PermissionSubject; name: string }[] = [
      {
        subject: { type: "organization" as const, id: "*" as const },
        name: "Everyone in the organization",
      },
      ...PredefinedRoleNameSchema.options.map((id) => ({
        subject: { type: "role" as const, id },
        name: roleDisplayNames[id],
      })),
    ];
    return defaults
      .filter((recipient) =>
        recipient.name.toLowerCase().includes(params.query.toLowerCase()),
      )
      .concat(recipients)
      .filter(
        (recipient) =>
          !excluded.has(subjectKey(recipient.subject)) &&
          (organizationWide || !isOrganizationWideSubject(recipient.subject)) &&
          (seesServiceAccounts ||
            recipient.subject.type !== "serviceAccount") &&
          (seesOauthClients || recipient.subject.type !== "oauthClient"),
      );
  }

  /** The object's own grants, with what the editor shows under each name. */
  private static async describeDirectGrants(params: {
    organizationId: string;
    grants: ResourcePermissionGrant[];
  }) {
    const [grants, details] = await Promise.all([
      ResourcePermissions.describeGrants(params),
      ResourcePermissionSubjectModel.findRecipientDetails({
        organizationId: params.organizationId,
        subjects: params.grants.map((grant) => grant.subject),
      }),
    ]);
    return grants.map((grant) => ({
      ...grant,
      ...details.get(`${grant.subject.type}:${grant.subject.id}`),
    }));
  }

  private static async describeGrants(params: {
    organizationId: string;
    grants: (ResourcePermissionGrant & {
      sourceScope?: ResourcePermissionScope;
    })[];
  }) {
    const recipients = await ResourcePermissionSubjectModel.findExisting({
      organizationId: params.organizationId,
      subjects: params.grants.map((grant) => grant.subject),
    });
    const names = new Map(
      recipients.map((recipient) => [subjectKey(recipient), recipient.name]),
    );
    return params.grants.map((grant) => {
      const role =
        grant.subject.type === "role"
          ? PredefinedRoleNameSchema.safeParse(grant.subject.id)
          : null;
      const name =
        grant.subject.type === "organization"
          ? "Everyone in the organization"
          : role?.success
            ? roleDisplayNames[role.data]
            : (names.get(subjectKey(grant.subject)) ?? "Unavailable recipient");
      return { ...grant, name };
    });
  }

  private static async getSubjects(params: {
    userId: string;
    organizationId: string;
    lookups?: PrincipalSource;
  }): Promise<PermissionSubject[]> {
    const { subjects } =
      await ResourcePermissionSubjectModel.resolvePrincipalFrom(
        params.lookups,
        { userId: params.userId, organizationId: params.organizationId },
      );
    return subjects;
  }
}

type ManagedScopedPermission = ScopedPermission & {
  resource: Exclude<
    ScopedResource,
    "log" | "auditLog" | "mcpOauthClient" | "llmOauthClient"
  >;
};

type PermissionContext = {
  userId: string;
  organizationId: string;
  resource: ScopedResource;
  scope: ResourcePermissionScope;
};

/**
 * A grant on every chat is the oversight that used to be the `project:read-all`
 * role action: reading other members' chats inside a project the reader can
 * open. It is consulted there alone (see `ProjectService` and
 * `ConversationModel.findAccessibleById`), never when a single chat is
 * resolved, so it cannot reach a private chat outside a project.
 */
function sessionOversightOnly(params: PermissionContext): boolean {
  return params.resource === "conversation" && params.scope !== "*";
}

/** A single chat or agent run. Only its owner holds authority over it. */
function isSessionObject(params: {
  resource: string;
  scope: ResourcePermissionScope;
}): boolean {
  return isSessionResource(params.resource) && params.scope !== "*";
}

/** Chats and agent runs, which their owner shares with whomever they like. */
function isSessionResource(resource: string): boolean {
  return resource === "conversation" || resource === "agentRun";
}

/**
 * An object only its author reaches, whatever `*` grants anyone else holds: an
 * encrypted chat or a disabled app, and a provider key with an owner, which is
 * that person's own key.
 */
function reservedToAuthor(params: {
  userId: string;
  resource: ScopedResource;
  target: Awaited<ReturnType<typeof ResourcePermissionTargetModel.find>>;
}): boolean {
  const { target } = params;
  if (!target || target.authorId === params.userId) return false;
  if (
    (params.resource === "app" || params.resource === "conversation") &&
    target.enabled === false
  )
    return true;
  return params.resource === "llmProviderApiKey" && !!target.authorId;
}

/** The refusal names at most this many objects; `total` counts the rest. */
const MAX_BLOCKED_ITEMS = 20;

function roleAssignmentBlockedError(params: {
  subjectType: RoleAssignmentBlockedDetails["subjectType"];
  items: RoleAssignmentBlockedDetails["items"];
}): ApiError {
  const total = params.items.length;
  const error = new ApiError(
    403,
    `Giving someone a ${params.subjectType} also shares every item in that ${params.subjectType}. ` +
      "You can only share an item if you can manage its permissions. " +
      `You don't have manage-permissions on ${total} ${total === 1 ? "item" : "items"} in this ${params.subjectType}. ` +
      `accessPolicies:update would let you assign any ${params.subjectType}.`,
    ROLE_ASSIGNMENT_BLOCKED_CODE,
  );
  error.details = {
    subjectType: params.subjectType,
    items: params.items.slice(0, MAX_BLOCKED_ITEMS),
    total,
  } satisfies RoleAssignmentBlockedDetails;
  return error;
}

function subjectKey(subject: PermissionSubject): string {
  return JSON.stringify([subject.type, subject.id]);
}

function haveSameUseGrants(
  current: readonly ResourcePermissionGrant[],
  next: readonly ResourcePermissionGrant[],
): boolean {
  const collectUseSubjectKeys = (grants: readonly ResourcePermissionGrant[]) =>
    grants
      .filter((grant) => grant.actions.includes("use"))
      .map((grant) => subjectKey(grant.subject))
      .sort();
  const a = collectUseSubjectKeys(current);
  const b = collectUseSubjectKeys(next);
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/** Everyone, or a role: a grant to either makes an object org-wide. */
function isOrganizationWideSubject(subject: PermissionSubject): boolean {
  return subject.type === "organization" || subject.type === "role";
}

/**
 * The actions each grant adds over `current`, the stored policy. Grants that
 * add nothing are left out, so a kept or lowered grant never counts as new.
 */
function addedGrants(params: {
  grants: ResourcePermissionGrant[];
  current: readonly ResourcePermissionGrant[];
}): ResourcePermissionGrant[] {
  return params.grants.flatMap((grant) => {
    const existing = params.current.find(
      (candidate) =>
        subjectKey(candidate.subject) === subjectKey(grant.subject),
    );
    const actions = grant.actions.filter(
      (action) => !existing?.actions.includes(action),
    );
    return actions.length ? [{ subject: grant.subject, actions }] : [];
  });
}

/** The recipients newly suggested or required the object, over `current`. */
function raisedPromotions(params: {
  grants: ResourcePermissionGrant[];
  current: readonly ResourcePermissionGrant[];
}): PermissionSubject[] {
  return params.grants
    .filter((grant) => {
      const existing = params.current.find(
        (candidate) =>
          subjectKey(candidate.subject) === subjectKey(grant.subject),
      )?.promotion;
      return (
        !!grant.promotion &&
        grant.promotion !== existing &&
        existing !== "required"
      );
    })
    .map((grant) => grant.subject);
}

/** A stored author id is either a member or a `service-account:<id>` marker. */
function subjectForUserId(userId: string): PermissionSubject {
  return userId.startsWith(SERVICE_ACCOUNT_USER_ID_PREFIX)
    ? {
        type: "serviceAccount",
        id: userId.slice(SERVICE_ACCOUNT_USER_ID_PREFIX.length),
      }
    : { type: "user", id: userId };
}

/** Resolve only explicit resource and organization-wide policies. */
function expandScopedGrants(params: {
  policies: Awaited<
    ReturnType<typeof ResourcePermissionPolicyModel.findForSubjects>
  >;
  subjectKeys: Set<string>;
}): ManagedScopedPermission[] {
  return params.policies.flatMap((policy) => {
    const { resource } = policy;
    if (
      !isManagedResource(resource) ||
      !isResourcePermissionScope(policy.scope)
    )
      return [];
    return policy.grants.flatMap((grant) =>
      params.subjectKeys.has(subjectKey(grant.subject))
        ? heldActions(resource, grant.actions).flatMap((action) => {
            // Historical documents can retain actions removed from the API.
            // Ignore those without widening the remaining grant to a preset.
            const parsed = ResourcePermissionActionSchema.safeParse(action);
            return parsed.success
              ? [
                  {
                    organizationId: policy.organizationId,
                    resource,
                    scope: policy.scope,
                    action: parsed.data,
                  },
                ]
              : [];
          })
        : [],
    );
  });
}

/**
 * The actions a stored grant confers. `use` on an environment deploys every
 * kind of object, so it also holds each per-kind deploy action: whoever may
 * deploy anything may deploy one kind, and may hand that one kind on.
 */
function heldActions(
  resource: ScopedResource,
  actions: readonly ResourcePermissionAction[],
): readonly ResourcePermissionAction[] {
  if (resource !== "environment" || !actions.includes("use")) return actions;
  return [
    ...new Set([...actions, ...Object.values(ENVIRONMENT_DEPLOY_ACTIONS)]),
  ];
}

function inheritedPolicyGrants(params: {
  policies: Awaited<
    ReturnType<typeof ResourcePermissionPolicyModel.findApplicable>
  >;
  scope: string;
}) {
  return params.policies
    .filter((policy) => policy.scope === "*" && policy.scope !== params.scope)
    .flatMap((policy) =>
      policy.grants.map((grant) => ({ ...grant, sourceScope: policy.scope })),
    );
}

function effectiveActionsForPolicy(
  params: PermissionContext & { grants: ScopedPermission[] },
) {
  return ResourcePermissionActionSchema.options.filter((action) =>
    hasScopedPermission({
      grants: params.grants,
      required: {
        ...params,
        action,
        scope: params.scope,
      },
    }),
  );
}

/** What a project's owner may do with it, granted or not. */
const PROJECT_OWNER_ACTIONS = [
  "read",
  "use",
  "update",
  "delete",
  "manage-permissions",
] as const satisfies readonly ResourcePermissionAction[];

/** The author as a person, or null when nobody or a service account is. */
function ownerUserId(authorId: string | null | undefined): string | null {
  if (!authorId || authorId.startsWith(SERVICE_ACCOUNT_USER_ID_PREFIX))
    return null;
  return authorId;
}
