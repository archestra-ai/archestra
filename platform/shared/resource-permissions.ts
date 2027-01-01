// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { z } from "zod";

export const ScopedResourceSchema = z.enum([
  "agent",
  "mcpGateway",
  "mcpRegistry",
  "skill",
  "app",
  "llmModel",
  // Objects with their own audience, the same shape as the six above.
  "project",
  "conversation",
  "agentRun",
  "plugin",
  "knowledgeBase",
  "knowledgeConnector",
  "knowledgeFile",
  "llmVirtualKey",
  "llmProviderApiKey",
  // An agent hosted elsewhere and reached over A2A. Using one means assigning
  // it as a subagent or delegating to it.
  "externalAgent",
  // An OAuth client registration. Its tokens never consult these grants: they
  // decide who can see and manage the registration, not what it reaches.
  "oauthClient",
  // Retained only for decoding old policies during the startup conversion.
  "mcpOauthClient",
  "llmOauthClient",
  // Deploying into an environment is `use` on that environment, or one of the
  // per-kind deploy actions when the grant is limited to some kinds of object.
  "environment",
  // An Agent Runtime: `use` puts agents on it with its own settings, and
  // `configure` lets an agent of it change those settings.
  "agentRuntime",
  // A service account carries no audience of its own — the organization owns
  // every one of them — but it is still an object somebody has to be allowed
  // to manage, so it is scoped by id like the rest rather than being
  // organization-wide.
  "serviceAccount",
  // A saved credential: a secret, a GitHub App, or a GitHub user credential.
  // Like a service account the organization owns it; who may see, connect,
  // change or delete one is a grant on it, or at \`*\` for every credential.
  "credential",
  // A team. Membership decides what the team's members reach; these grants
  // decide who may see, edit and delete the team itself. Nothing is done
  // "with" a team, so it has no `use`.
  "team",
  // Retained only to decode historical stored policies during migration.
  "log",
  "auditLog",
]);

/** Resource types whose policies can be managed through the current API. */
export const ManagedResourceSchema = ScopedResourceSchema.exclude([
  "log",
  "auditLog",
  "mcpOauthClient",
  "llmOauthClient",
]);

/** Resources with no individual object policy. Logs use role actions instead. */
export const ORGANIZATION_WIDE_RESOURCES = new Set<ScopedResource>();

export const ResourcePermissionActionSchema = z.enum([
  "read",
  "use",
  "update",
  "delete",
  "manage-permissions",
  // MCP registry only: view and change how a self-hosted server is deployed
  // (deployment spec, service account, secret sources). It reaches past the
  // server into the cluster it runs on, so it sits above Full access rather
  // than inside it, and a creator's automatic Full access never carries it.
  "configure-deployment-spec",
  // Agent Runtime only: change the runtime's settings on an agent of it,
  // rather than taking the runtime's own.
  "configure",
  // Environment only: deploy one kind of object into it. `use` deploys every
  // kind; a grant holding some of these instead is limited to those kinds.
  "deploy-agent",
  "deploy-mcp-gateway",
  "deploy-mcp-registry",
  "deploy-skill",
  "deploy-app",
  "deploy-knowledge-source",
]);

/**
 * The kinds of object deployed into an environment, named by the role
 * resource that creates the object.
 */
export const EnvironmentDeployKindSchema = z.enum([
  "agent",
  "mcpGateway",
  "mcpRegistry",
  "skill",
  "app",
  "knowledgeSource",
]);

export type EnvironmentDeployKind = z.infer<typeof EnvironmentDeployKindSchema>;

export const ENVIRONMENT_DEPLOY_KINDS: readonly EnvironmentDeployKind[] =
  EnvironmentDeployKindSchema.options;

/** The action that deploys only one kind of object into an environment. */
export const ENVIRONMENT_DEPLOY_ACTIONS = {
  agent: "deploy-agent",
  mcpGateway: "deploy-mcp-gateway",
  mcpRegistry: "deploy-mcp-registry",
  skill: "deploy-skill",
  app: "deploy-app",
  knowledgeSource: "deploy-knowledge-source",
} as const satisfies Record<
  EnvironmentDeployKind,
  z.infer<typeof ResourcePermissionActionSchema>
>;

/** Plural, for the "limited to" list in the environment permissions editor. */
export const ENVIRONMENT_DEPLOY_KIND_LABELS: Record<
  EnvironmentDeployKind,
  string
> = {
  agent: "Agents",
  mcpGateway: "MCP gateways",
  mcpRegistry: "MCP servers",
  skill: "Skills",
  app: "MCP Apps",
  knowledgeSource: "Knowledge connectors",
};

/** Every selector is local to one resource type and one organization. */
export const ResourcePermissionScopeSchema = z.union([
  z.literal("*"),
  z.string().uuid(),
]);

/**
 * Plain-function forms of {@link ManagedResourceSchema} and
 * {@link ResourcePermissionScopeSchema}. Loops over every policy a caller
 * holds use them, because a schema parse per row is slow. The scope pattern
 * is the RFC 9562 form that `z.string().uuid()` accepts, plus the nil and
 * max ids.
 */
export function isManagedResource(
  value: string,
): value is z.infer<typeof ManagedResourceSchema> {
  return MANAGED_RESOURCES.has(value);
}

export function isResourcePermissionScope(value: string): boolean {
  return value === "*" || RESOURCE_PERMISSION_SCOPE_UUID.test(value);
}

export const PermissionSubjectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), id: z.string().min(1) }),
  z.object({ type: z.literal("team"), id: z.string().min(1) }),
  z.object({ type: z.literal("serviceAccount"), id: z.string().uuid() }),
  z.object({ type: z.literal("oauthClient"), id: z.string().uuid() }),
  z.object({ type: z.literal("role"), id: z.string().min(1) }),
  z.object({ type: z.literal("organization"), id: z.literal("*") }),
]);

/**
 * Resource types whose grants may name an `oauthClient` recipient. On a
 * knowledge resource the grant is what the client's tokens reach. On an agent
 * it lets a client-credentials client bound to a service account run the agent
 * on Agent Runtime; which agents the client's tokens reach stays the client's
 * own list.
 */
export const OAUTH_CLIENT_SUBJECT_RESOURCES: ReadonlySet<ScopedResource> =
  new Set<ScopedResource>([
    "agent",
    "knowledgeBase",
    "knowledgeConnector",
    "knowledgeFile",
  ]);

export function supportsOauthClientSubject(resource: ScopedResource): boolean {
  return OAUTH_CLIENT_SUBJECT_RESOURCES.has(resource);
}

/**
 * How hard a grant to a team or to everyone puts the object in front of them.
 * `suggested`: they see it as new and add or dismiss it. `required`: it is in
 * their list and they can't remove it. Without one they only may use it.
 */
export const ResourcePromotionSchema = z.enum(["suggested", "required"]);
export type ResourcePromotion = z.infer<typeof ResourcePromotionSchema>;

/** The kinds of object a person keeps a list of ("My list"). */
export const MyListResourceSchema = z.enum([
  "agent",
  "externalAgent",
  "skill",
  "mcpRegistry",
]);
export type MyListResource = z.infer<typeof MyListResourceSchema>;

export const ResourcePermissionGrantSchema = z.object({
  subject: PermissionSubjectSchema,
  actions: z.array(ResourcePermissionActionSchema).min(1).max(8),
  promotion: ResourcePromotionSchema.optional().describe(
    "Only on a team or whole-organization grant of one agent, external agent, skill or MCP registry entry. suggested: members see it as new and add or dismiss it. required: it is in every member's list and they can't remove it. Omit to share without promoting.",
  ),
});

/** Whether a grant to this subject can carry a promotion. */
export function isPromotableGrant(params: {
  resource: ScopedResource;
  scope?: string;
  subject: PermissionSubject;
}): boolean {
  return (
    params.scope !== "*" &&
    MyListResourceSchema.safeParse(params.resource).success &&
    (params.subject.type === "team" || params.subject.type === "organization")
  );
}

export type ScopedResource = z.infer<typeof ScopedResourceSchema>;

/** Singular, for sentences. `resourceLabels` is plural and reads as "every agents". */
export const scopedResourceNouns: Record<ScopedResource, string> = {
  conversation: "chat session",
  agentRun: "runtime session",
  agent: "agent",
  skill: "skill",
  app: "app",
  llmModel: "model",
  mcpGateway: "MCP gateway",
  mcpRegistry: "MCP registry entry",
  project: "project",
  plugin: "plugin",
  knowledgeBase: "knowledge base",
  knowledgeConnector: "connector",
  knowledgeFile: "file",
  llmVirtualKey: "virtual key",
  llmProviderApiKey: "provider key",
  externalAgent: "external agent",
  oauthClient: "OAuth client",
  mcpOauthClient: "OAuth client",
  llmOauthClient: "OAuth client",
  environment: "environment",
  agentRuntime: "runtime",
  log: "log",
  auditLog: "audit log entry",
  serviceAccount: "service account",
  credential: "credential",
  team: "team",
};
export type ResourcePermissionAction = z.infer<
  typeof ResourcePermissionActionSchema
>;
export type ResourcePermissionScope = z.infer<
  typeof ResourcePermissionScopeSchema
>;
export type PermissionSubject = z.infer<typeof PermissionSubjectSchema>;
export type ResourcePermissionGrant = z.infer<
  typeof ResourcePermissionGrantSchema
>;

/** Everyone in the organization can see a credential and connect or bind it. */
export const DEFAULT_CREDENTIAL_GRANTS: ResourcePermissionGrant[] = [
  { subject: { type: "organization", id: "*" }, actions: ["read", "use"] },
];

/**
 * Who a new credential reaches when its creator names nobody. One that each
 * person connects their own value to starts with everyone, since using it
 * reaches no value but one's own. One holding an organization value starts
 * with its creator alone: using it binds that value to what the user runs.
 */
export function defaultCredentialGrants(credential: {
  allowOrganization: boolean;
}): ResourcePermissionGrant[] {
  return credential.allowOrganization ? [] : DEFAULT_CREDENTIAL_GRANTS;
}

/**
 * `internal_code` of a permissions save refused because afterwards nobody
 * could manage the objects the policy covers.
 */
export const PERMISSIONS_LOCKOUT_CODE = "permissions_lockout";

/**
 * `internal_code` of a role or team assignment refused because it would share
 * objects the caller cannot share. The error's `details` follow
 * {@link RoleAssignmentBlockedDetailsSchema}.
 */
export const ROLE_ASSIGNMENT_BLOCKED_CODE = "role_assignment_blocked";

export const RoleAssignmentBlockedDetailsSchema = z.object({
  subjectType: z.enum(["role", "team"]),
  /** The first objects that blocked it; `total` counts all of them. */
  items: z.array(
    z.object({
      resource: ManagedResourceSchema,
      scope: ResourcePermissionScopeSchema,
      /** Null for an organization-wide (`*`) policy. */
      name: z.string().nullable(),
      /** In the trash: nothing to open until someone restores it. */
      trashed: z.boolean(),
      /** The actions on this object the caller would need but lacks. */
      missing: z.array(ResourcePermissionActionSchema),
    }),
  ),
  total: z.number().int(),
});

export type RoleAssignmentBlockedDetails = z.infer<
  typeof RoleAssignmentBlockedDetailsSchema
>;

export type ScopedPermission = {
  organizationId: string;
  resource: ScopedResource;
  scope: ResourcePermissionScope;
  action: ResourcePermissionAction;
};

/**
 * The audience an object's own grants give it, the client twin of the
 * backend's `audienceIs` / `sharedAudience`: only grants that include `read`
 * count; one to the organization or a role is `org`, then one to a team is
 * `team`, and anything else — the owner alone, named people, service
 * accounts — is `personal`. `ownerId` is accepted for symmetry with the
 * server, which reads it only to tell the owner from other named people; both
 * are `personal`, so it never changes the result.
 */
export function grantsAudience(
  grants: readonly ResourcePermissionGrant[],
  _ownerId?: string | null,
): "personal" | "team" | "org" {
  const readers = grants.filter((grant) => grant.actions.includes("read"));
  if (
    readers.some(
      (grant) =>
        grant.subject.type === "organization" || grant.subject.type === "role",
    )
  )
    return "org";
  if (readers.some((grant) => grant.subject.type === "team")) return "team";
  return "personal";
}

/** Check the whole tuple: independent action/scope unions escalate access. */
export function hasScopedPermission(params: {
  grants: readonly ScopedPermission[];
  required: ScopedPermission;
}): boolean {
  return params.grants.some(
    (grant) =>
      grant.organizationId === params.required.organizationId &&
      grant.resource === params.required.resource &&
      grant.action === params.required.action &&
      (grant.scope === "*" || grant.scope === params.required.scope),
  );
}

/**
 * Drops each single-object grant that a `*` grant for the same organization,
 * resource and action already covers, so {@link hasScopedPermission} answers
 * every check the same. An admin's list is mostly such rows: every object they
 * created carries its own grant next to their organization-wide one.
 *
 * Sharing one chat is the exception: a `*` grant on conversations is project
 * oversight and never manages a single chat's sharing, so those rows stay.
 */
export function withoutWildcardCoveredGrants<T extends ScopedPermission>(
  grants: readonly T[],
): T[] {
  const key = (grant: ScopedPermission) =>
    `${grant.organizationId}:${grant.resource}:${grant.action}`;
  const wildcards = new Set(
    grants.filter((grant) => grant.scope === "*").map(key),
  );
  return grants.filter(
    (grant) =>
      grant.scope === "*" ||
      (grant.resource === "conversation" &&
        grant.action === "manage-permissions") ||
      !wildcards.has(key(grant)),
  );
}

/** Grant management alone never authorizes delegating actions not held. */
export function canDelegateScopedPermissions(params: {
  grants: readonly ScopedPermission[];
  requested: readonly ScopedPermission[];
}): boolean {
  return params.requested.every((requested) => {
    const required = requested;
    return (
      hasScopedPermission({ grants: params.grants, required }) &&
      hasScopedPermission({
        grants: params.grants,
        required: { ...required, action: "manage-permissions" },
      })
    );
  });
}

export const resourcePermissionPresets = {
  view: { label: "Can read", actions: ["read"] },
  use: { label: "Can use", actions: ["read", "use"] },
  edit: { label: "Can edit", actions: ["read", "use", "update"] },
  manage: {
    label: "Full access",
    actions: ["read", "use", "update", "delete", "manage-permissions"],
  },
} satisfies Record<
  string,
  { label: string; actions: ResourcePermissionAction[] }
>;

type ResourcePermissionPreset = {
  label: string;
  actions: readonly ResourcePermissionAction[];
};

/**
 * The presets one resource offers, smallest first. Sessions and logs have no
 * use, update, or delete, so their top preset is read plus manage-permissions.
 */
export function resourcePermissionPresetsFor(
  resource?: ScopedResource,
): Record<string, ResourcePermissionPreset> {
  if (resource === "conversation" || resource === "agentRun") {
    return {
      view: resourcePermissionPresets.view,
      manage: {
        label: "Can manage access",
        actions: ["read", "manage-permissions"],
      },
    };
  }
  if (resource === "log" || resource === "auditLog") {
    return {
      view: resourcePermissionPresets.view,
      manage: { label: "Full access", actions: ["read", "manage-permissions"] },
    };
  }
  // Nothing is done "with" an OAuth client registration: its tokens are
  // checked against the client's own configuration, never against a grant.
  // So there is no `use` to offer, only seeing, editing, and the rest.
  // The same holds for a team: its members reach things through membership,
  // not through a grant on the team.
  if (
    resource === "oauthClient" ||
    resource === "mcpOauthClient" ||
    resource === "llmOauthClient" ||
    resource === "team"
  ) {
    return {
      view: resourcePermissionPresets.view,
      edit: { label: "Can edit", actions: ["read", "update"] },
      manage: {
        label: "Full access",
        actions: ["read", "update", "delete", "manage-permissions"],
      },
    };
  }
  // A runtime's settings and its place in the list are organization settings,
  // so a runtime grant is only about putting agents on it.
  if (resource === "agentRuntime") {
    return {
      use: resourcePermissionPresets.use,
      configure: {
        label: "Can use and configure",
        actions: ["read", "use", "configure"],
      },
      manage: {
        label: "Full access",
        actions: ["read", "use", "configure", "manage-permissions"],
      },
    };
  }
  if (resource === "mcpRegistry") {
    return {
      ...resourcePermissionPresets,
      deploy: {
        label: "Full access + deploy",
        actions: [
          ...resourcePermissionPresets.manage.actions,
          "configure-deployment-spec",
        ],
      },
    };
  }
  return resourcePermissionPresets;
}

/**
 * The kinds an environment grant's actions deploy. `use` deploys every kind,
 * so the per-kind actions only count on a grant that lacks it.
 */
export function environmentDeployKinds(
  actions: readonly ResourcePermissionAction[],
): EnvironmentDeployKind[] {
  if (actions.includes("use")) return [...ENVIRONMENT_DEPLOY_KINDS];
  return ENVIRONMENT_DEPLOY_KINDS.filter((kind) =>
    actions.includes(ENVIRONMENT_DEPLOY_ACTIONS[kind]),
  );
}

/**
 * The actions of an environment grant that deploys only `kinds`: read plus one
 * action per kind. Every kind is plain `use`, so the two never differ in
 * meaning; no kind is read alone.
 */
export function environmentDeployGrantActions(
  kinds: readonly EnvironmentDeployKind[],
): ResourcePermissionAction[] {
  const held = ENVIRONMENT_DEPLOY_KINDS.filter((kind) => kinds.includes(kind));
  if (held.length === ENVIRONMENT_DEPLOY_KINDS.length) return ["read", "use"];
  return ["read", ...held.map((kind) => ENVIRONMENT_DEPLOY_ACTIONS[kind])];
}

/** The widest preset a resource offers: what its administrators hold. */
export function topResourcePermissionPreset(
  resource?: ScopedResource,
): ResourcePermissionPreset {
  const presets = Object.values(resourcePermissionPresetsFor(resource));
  return presets[presets.length - 1];
}

/**
 * The smallest preset holding every action in `actions`. A grant is always one
 * preset: an action set between two presets widens to the larger one, and an
 * action the resource has no preset for is dropped first. A set left with no
 * action widens to nothing, never to read.
 */
export function widenToPreset(
  actions: readonly ResourcePermissionAction[],
  resource: ScopedResource,
): ResourcePermissionAction[] {
  // An environment grant limited to some kinds of object is a level of its
  // own between "Can read" and "Can use": it stays as it is rather than
  // widening to every kind. Anything above read already deploys every kind.
  let requested = actions;
  if (resource === "environment") {
    const kinds = environmentDeployKinds(actions);
    const others = actions.filter((action) => !DEPLOY_ACTIONS.has(action));
    if (
      kinds.length > 0 &&
      kinds.length < ENVIRONMENT_DEPLOY_KINDS.length &&
      others.every((action) => action === "read")
    )
      return environmentDeployGrantActions(kinds);
    if (kinds.length === ENVIRONMENT_DEPLOY_KINDS.length)
      requested = [...others, "read", "use"];
  }
  const presets = Object.values(resourcePermissionPresetsFor(resource));
  const offered = new Set(presets.flatMap((preset) => preset.actions));
  const wanted = requested.filter((action) => offered.has(action));
  if (!wanted.length) return [];
  const preset =
    presets.find((candidate) =>
      wanted.every((action) => candidate.actions.includes(action)),
    ) ?? presets[presets.length - 1];
  return [...preset.actions];
}

/**
 * The actions a grant of `actions` holds beyond what creating an object hands
 * its creator. A creator receives Full access, so only a level above it has
 * any; sharing one at creation delegates authority the creation never gave.
 */
export function actionsBeyondCreatorGrant(
  actions: readonly ResourcePermissionAction[],
  resource: ScopedResource,
): ResourcePermissionAction[] {
  const creator = widenToPreset(
    resourcePermissionPresets.manage.actions,
    resource,
  );
  return widenToPreset([...creator, ...actions], resource).filter(
    (action) => !creator.includes(action),
  );
}

/** Whether `actions` is exactly one preset of `resource`, in any order. */
export function isResourcePermissionPreset(
  actions: readonly ResourcePermissionAction[],
  resource: ScopedResource,
): boolean {
  const preset = widenToPreset(actions, resource);
  return (
    preset.length === new Set(actions).size &&
    actions.every((action) => preset.includes(action))
  );
}

const DEPLOY_ACTIONS: ReadonlySet<ResourcePermissionAction> = new Set(
  Object.values(ENVIRONMENT_DEPLOY_ACTIONS),
);

const MANAGED_RESOURCES: ReadonlySet<string> = new Set(
  ManagedResourceSchema.options,
);

const RESOURCE_PERMISSION_SCOPE_UUID =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
