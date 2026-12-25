/* oxlint-disable no-empty-pattern -- oddly enough in extend below this is required */
// see https://vitest.dev/guide/test-context.html#extend-test-context
import type { SupportedProvider } from "@archestra/shared";
import { ARCHESTRA_MCP_CATALOG_ID } from "@archestra/shared/archestra-mcp-server";
import { DEFAULT_APP_NAME } from "@archestra/shared/consts";
import { MEMBER_ROLE_NAME } from "@archestra/shared/roles";
import { and, eq, ne } from "drizzle-orm";
import { beforeEach as baseBeforeEach, test as baseTest } from "vitest";
import db, { schema } from "@/database";
import AgentModel from "@/models/agent";
import AgentToolModel from "@/models/agent-tool";
import AgentUsageModel from "@/models/agent-usage";
import AppModel from "@/models/app";
import AppDataModel from "@/models/app-data";
import AppToolModel from "@/models/app-tool";
import AppVersionModel from "@/models/app-version";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import KnowledgeBaseModel from "@/models/knowledge-base";
import KnowledgeBaseConnectorModel from "@/models/knowledge-base-connector";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import MemberModel from "@/models/member";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import ScheduleTriggerRunModel from "@/models/schedule-trigger-run";
import SecretModel from "@/models/secret";
import ServiceAccountModel from "@/models/service-account";
import SessionModel from "@/models/session";
import SkillModel from "@/models/skill";
import TeamModel from "@/models/team";
import ToolModel from "@/models/tool";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { createAppBacking } from "@/services/apps/app-mcp-backing";
import type {
  Agent,
  AgentTool,
  App,
  AppTool,
  AppVersion,
  ConnectorRun,
  InsertAccount,
  InsertAgent,
  InsertApp,
  InsertConnectorRun,
  InsertConversation,
  InsertInteraction,
  InsertInternalMcpCatalog,
  InsertInvitation,
  InsertKnowledgeBase,
  InsertKnowledgeBaseConnector,
  InsertLlmProviderApiKey,
  InsertMember,
  InsertOrganization,
  InsertOrganizationRole,
  InsertScheduleTrigger,
  InsertSession,
  InsertSkill,
  InsertSkillFile,
  InsertTeam,
  InsertUser,
  InsertVirtualApiKey,
  KnowledgeBase,
  KnowledgeBaseConnector,
  OrganizationRole,
  ScheduleTrigger,
  ScheduleTriggerRun,
  Skill,
  TeamMember,
  Tool,
} from "@/types";
import { accessGrants, type TestAccess } from "./access-grants";
import { type LegacySharing, seedLegacySharing } from "./legacy-sharing";

type MakeUserOverrides = Partial<
  Pick<
    InsertUser,
    "email" | "name" | "emailVerified" | "role" | "twoFactorEnabled"
  >
>;

/**
 * Vitest test extension with fixtures
 * https://vitest.dev/guide/test-context.html#extend-test-context
 */
export interface TestFixtures {
  makeUser: typeof makeUser;
  makeAdmin: typeof makeAdmin;
  makeVirtualApiKey: typeof makeVirtualApiKey;
  makeOrganization: typeof makeOrganization;
  makeTeam: typeof makeTeam;
  makeTeamMember: typeof makeTeamMember;
  makeAgent: typeof makeAgent;
  makeInternalAgent: typeof makeInternalAgent;
  makeScheduleTrigger: typeof makeScheduleTrigger;
  makeScheduleTriggerRun: typeof makeScheduleTriggerRun;
  makeTool: typeof makeTool;
  makeAgentTool: typeof makeAgentTool;
  makeApp: typeof makeApp;
  makeAppVersion: typeof makeAppVersion;
  makeAppTool: typeof makeAppTool;
  makeAppData: typeof makeAppData;
  makeCustomRole: typeof makeCustomRole;
  makeServiceAccount: typeof makeServiceAccount;
  makeMember: typeof makeMember;
  makeMcpServer: typeof makeMcpServer;
  makeInternalMcpCatalog: typeof makeInternalMcpCatalog;
  makeInvitation: typeof makeInvitation;
  makeAccount: typeof makeAccount;
  makeSession: typeof makeSession;
  makeAuthHeaders: typeof makeAuthHeaders;
  makeKnowledgeBase: typeof makeKnowledgeBase;
  makeSkill: typeof makeSkill;
  makeKnowledgeBaseConnector: typeof makeKnowledgeBaseConnector;
  makeConnectorRun: typeof makeConnectorRun;
  makeConversation: typeof makeConversation;
  makeInteraction: typeof makeInteraction;
  makeSecret: typeof makeSecret;
  makeServiceAccountToken: typeof makeServiceAccountToken;
  makeLlmProviderApiKey: typeof makeLlmProviderApiKey;
  makeIdentityProvider: typeof makeIdentityProvider;
  makeOAuthClient: typeof makeOAuthClient;
  makeOAuthAccessToken: typeof makeOAuthAccessToken;
  makeOAuthRefreshToken: typeof makeOAuthRefreshToken;
  seedAndAssignArchestraTools: typeof seedAndAssignArchestraTools;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  removeObjectPolicies: typeof removeObjectPolicies;
  makeWorkloadIdentityProvider: typeof makeWorkloadIdentityProvider;
  // SPDX-SnippetEnd
}

async function _makeUser(
  namePrefix: string,
  overrides: MakeUserOverrides = {},
) {
  const userId = crypto.randomUUID();
  const [user] = await db
    .insert(schema.usersTable)
    .values({
      id: userId,
      name: `${namePrefix} ${userId.substring(0, 8)}`,
      email: `${userId}@test.com`,
      emailVerified: true,
      ...overrides,
    })
    .returning();
  return user;
}

/**
 * Creates a test user in the database (without organization membership)
 * Use makeMember() to create the user-organization-role relationship
 */
async function makeUser(overrides: MakeUserOverrides = {}) {
  return await _makeUser("Test User", overrides);
}

/**
 * Creates a test admin user in the database (without organization membership)
 * Use makeMember() with role override to create the user-organization-role relationship
 */
async function makeAdmin(overrides: MakeUserOverrides = {}) {
  return await _makeUser("Admin User", overrides);
}

/**
 * Creates a test virtual key in the database
 */
async function makeVirtualApiKey(
  organizationId: string,
  overrides: Partial<Pick<InsertVirtualApiKey, "name" | "authorId">> & {
    providerApiKeys?: {
      provider: SupportedProvider;
      providerApiKeyId: string;
    }[];
    /** Who the key is shared with; see `TestAccess`. Defaults to `"org"`. */
    access?: TestAccess;
  } = {},
) {
  const result = await VirtualApiKeyModel.create({
    organizationId,
    name:
      overrides.name ??
      `Test Virtual Key ${crypto.randomUUID().substring(0, 8)}`,
    authorId: overrides.authorId ?? null,
    providerApiKeys: overrides.providerApiKeys ?? [],
    ...accessGrants(overrides.access ?? "org"),
  });
  return result.virtualKey;
}

/**
 * Creates a test organization in the database
 */
async function makeOrganization(
  overrides: Partial<
    Pick<
      InsertOrganization,
      | "name"
      | "slug"
      | "defaultEnvironmentNamespace"
      | "defaultMemberRole"
      | "defaultNetworkPolicy"
      | "skillMarketplaceAnonymousAccess"
      | "agentRuntimeTiers"
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      | "mcpIdleHibernationEnabled"
      // SPDX-SnippetEnd
    >
  > & { legacyPermissions?: boolean } = {},
) {
  const { legacyPermissions = false, ...organizationOverrides } = overrides;
  const orgId = crypto.randomUUID();
  const [org] = await db
    .insert(schema.organizationsTable)
    .values({
      id: orgId,
      name: `Test Org ${orgId.substring(0, 8)}`,
      slug: `test-org-${orgId.substring(0, 8)}`,
      createdAt: new Date(),
      theme: "cosmic-night",
      customFont: "lato",
      ...organizationOverrides,
    })
    .returning();
  if (!legacyPermissions) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await db.transaction((tx) =>
      ResourcePermissionPolicyModel.initializeOrganization({
        tx,
        organizationId: org.id,
      }),
    );
    // SPDX-SnippetEnd
  }
  return org;
}

/**
 * Creates a test team using the Team model
 */
async function makeTeam(
  organizationId: string,
  createdBy: string,
  overrides: Partial<
    Pick<InsertTeam, "name" | "description" | "parentId">
  > = {},
) {
  const [team] = await db
    .insert(schema.teamsTable)
    .values({
      id: crypto.randomUUID(),
      name: `Test Team ${crypto.randomUUID().substring(0, 8)}`,
      organizationId,
      createdBy,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return team;
}

/**
 * Creates a test team member using the TeamModel
 */
async function makeTeamMember(
  teamId: string,
  userId: string,
  overrides: {
    /** Also gives the user edit access to the team ("Can edit"). */
    manages?: boolean;
    syncedFromSso?: boolean;
  } = {},
): Promise<TeamMember> {
  // Team members are organization members in the product. Keep fixtures valid
  // now that grant resolution enforces that boundary for every principal.
  const team = await TeamModel.findById(teamId);
  if (!team) throw new Error("Team fixture does not exist");
  if (!(await MemberModel.getByUserId(userId, team.organizationId))) {
    await makeMember(userId, team.organizationId);
  }
  const member = await TeamModel.addMember(teamId, userId, {
    syncedFromSso: overrides.syncedFromSso ?? false,
  });
  if (overrides.manages) {
    await ResourcePermissionPolicyModel.addSubjectGrant({
      organizationId: team.organizationId,
      resource: "team",
      scope: teamId,
      subject: { type: "user", id: userId },
      actions: ["read", "update"],
    });
  }
  return member;
}

type MakeAgentOverrides = Partial<
  Omit<InsertAgent, "scope" | "teams" | "users">
> & {
  authorId?: string;
  // `isPersonalGateway`, `accessAllSkills` and `slug` mirror
  // AgentModel.create's own signature: real columns create() honours, but not
  // part of InsertAgent.
  isPersonalGateway?: boolean;
  accessAllSkills?: boolean;
  slug?: string;
  /** Who the agent is shared with; see `TestAccess`. Defaults to `"org"`. */
  access?: TestAccess;
  /** Retired sharing columns, for upgrade (cutover) tests only. */
  legacy?: LegacySharing;
};

/**
 * Creates a test agent using the Agent model.
 * Auto-creates an organization if not provided.
 */
async function makeAgent(overrides: MakeAgentOverrides = {}): Promise<Agent> {
  // Auto-create organization if not provided
  let organizationId = overrides.organizationId;
  if (!organizationId) {
    const org = await makeOrganization();
    organizationId = org.id;
  }

  const { authorId, access, legacy, ...agentOverrides } = overrides;

  const defaults: InsertAgent = {
    name: `Test Agent ${crypto.randomUUID().substring(0, 8)}`,
    organizationId,
    // The retired visibility column; like the create route, it is always
    // "personal" and nothing reads it. `access` decides who sees the agent.
    scope: "personal",
    teams: [],
    labels: [],
    knowledgeBaseIds: [],
    connectorIds: [],
  };
  const agent = await AgentModel.create(
    { ...defaults, ...agentOverrides },
    authorId,
    accessGrants(access ?? "org"),
  );
  if (legacy) {
    await seedLegacySharing({ resource: "agent", id: agent.id, legacy });
    return (await AgentModel.findById(agent.id)) ?? agent;
  }
  return agent;
}

/**
 * Creates an internal test agent (with prompts/chat capabilities).
 */
async function makeInternalAgent(
  overrides: MakeAgentOverrides = {},
): Promise<Agent> {
  return await makeAgent({
    agentType: "agent",
    systemPrompt: "You are a test agent",
    ...overrides,
  });
}

/**
 * Creates a test schedule trigger linked to an internal agent
 */
async function makeScheduleTrigger(
  overrides: Partial<InsertScheduleTrigger> & {
    actorUserId?: string;
    agentId?: string;
    organizationId?: string;
  } = {},
): Promise<ScheduleTrigger> {
  let organizationId = overrides.organizationId;
  if (!organizationId) {
    const org = await makeOrganization();
    organizationId = org.id;
  }

  let actorUserId = overrides.actorUserId;
  if (!actorUserId) {
    const user = await makeUser();
    actorUserId = user.id;
  }

  let agentId = overrides.agentId;
  if (!agentId) {
    const agent = await makeInternalAgent({ organizationId });
    agentId = agent.id;
  }

  return await ScheduleTriggerModel.create({
    organizationId,
    name: `Test Trigger ${crypto.randomUUID().substring(0, 8)}`,
    agentId,
    messageTemplate: "Run the scheduled task",
    cronExpression: "* * * * *",
    timezone: "UTC",
    enabled: true,
    actorUserId,
    ...overrides,
  });
}

/**
 * Creates a test schedule trigger run
 */
async function makeScheduleTriggerRun(
  triggerId: string,
  overrides: {
    organizationId?: string;
    runKind?: "due" | "manual";
    initiatedByUserId?: string;
  } = {},
): Promise<ScheduleTriggerRun> {
  const trigger = await ScheduleTriggerModel.findById(triggerId);
  if (!trigger) {
    throw new Error(`Trigger ${triggerId} not found`);
  }

  return await ScheduleTriggerRunModel.create({
    organizationId: overrides.organizationId ?? trigger.organizationId,
    triggerId,
    runKind: overrides.runKind ?? "due",
    initiatedByUserId: overrides.initiatedByUserId,
  });
}

/**
 * Creates a test tool using the Tool model
 */
async function makeTool(
  overrides: Partial<
    Pick<
      Tool,
      | "name"
      | "rawName"
      | "description"
      | "parameters"
      | "catalogId"
      | "agentId"
      | "meta"
    >
  > = {},
): Promise<Tool> {
  const name =
    overrides.name ?? `test-tool-${crypto.randomUUID().substring(0, 8)}`;
  const toolData = {
    name,
    // Mirror production: catalog-backed tools carry the raw upstream name.
    rawName: ToolModel.unslugifyName(name),
    description: "Test tool description",
    parameters: {},
    ...overrides,
  };

  await ToolModel.createToolIfNotExists(toolData);
  const tool = await ToolModel.findByName(toolData.name);

  if (!tool) {
    throw new Error(`Failed to create tool: ${toolData.name}`);
  }

  return tool;
}

/**
 * Creates a test agent-tool relationship using the AgentTool model
 */
async function makeAgentTool(
  agentId: string,
  toolId: string,
  overrides: Partial<
    Pick<AgentTool, "mcpServerId" | "credentialResolutionMode">
  > = {},
) {
  return await AgentToolModel.create(agentId, toolId, {
    mcpServerId: overrides.mcpServerId,
    credentialResolutionMode: overrides.credentialResolutionMode,
  });
}

/**
 * Creates a test app (with its version 1) via the App model. Auto-creates an
 * organization if not provided; defaults to org scope.
 */
async function makeApp(
  overrides: Partial<InsertApp> & {
    html?: string;
    /** Who the app is shared with; see `TestAccess`. Defaults to `"org"`. */
    access?: TestAccess;
    /** Retired sharing on the backing catalog, for upgrade tests only. */
    legacy?: LegacySharing;
    environmentId?: string | null;
    /** Display icon; like scope and environment it lives on the backing catalog. */
    icon?: string | null;
  } = {},
): Promise<App> {
  let organizationId = overrides.organizationId;
  if (!organizationId) {
    const org = await makeOrganization();
    organizationId = org.id;
  }
  const { html, access, legacy, environmentId, icon, ...appOverrides } =
    overrides;
  // Visibility/environment live on the backing catalog, so an author is needed
  // (catalog authorId + personal-scope access checks).
  const authorId = appOverrides.authorId ?? (await makeUser()).id;

  const name =
    appOverrides.name ?? `Test App ${crypto.randomUUID().substring(0, 8)}`;

  const created = await AppModel.create({
    ...accessGrants(access ?? "org"),
    app: {
      // Derived like the real create paths, so fixtures carry the slug a
      // production app has; a test that pins one overrides it below.
      slug: await AppModel.generateUniqueSlug({ name, organizationId }),
      // Default to a live (enabled) app so existing tests exercise normal
      // visibility/consumption; disabled-specific tests pass `enabled: false`.
      enabled: true,
      ...appOverrides,
      name,
      authorId,
      organizationId,
    },
    payload: {
      html: html ?? "<!doctype html><title>test app</title>",
      uiPermissions: null,
    },
  });
  await createAppBacking({
    app: created,
    environmentId: environmentId ?? null,
    icon: icon ?? null,
    userId: authorId,
    organizationId,
  });

  if (legacy) {
    const [backing] = await db
      .select({ catalogId: schema.mcpServersTable.catalogId })
      .from(schema.mcpServersTable)
      .innerJoin(
        schema.appsTable,
        eq(schema.appsTable.mcpServerId, schema.mcpServersTable.id),
      )
      .where(eq(schema.appsTable.id, created.id));
    if (backing?.catalogId) {
      await seedLegacySharing({
        resource: "mcpCatalog",
        id: backing.catalogId,
        legacy,
      });
    }
  }

  const app = await AppModel.findById(created.id);
  if (!app) throw new Error("makeApp: failed to load created app");
  return app;
}

/** Forks a new app version (changing the html) and returns the new head version. */
async function makeAppVersion(
  appId: string,
  html?: string,
): Promise<AppVersion> {
  const app = await AppModel.update({
    id: appId,
    version: {
      html:
        html ??
        `<!doctype html><title>v ${crypto.randomUUID().substring(0, 8)}</title>`,
      uiPermissions: null,
    },
  });
  if (!app) throw new Error("makeAppVersion: app not found");
  const head = await AppVersionModel.findByAppAndVersion(
    appId,
    app.latestVersion,
  );
  if (!head) throw new Error("makeAppVersion: head version missing");
  return head;
}

/** Attaches a tool to an app via the AppTool model. */
async function makeAppTool(
  appId: string,
  toolId: string,
  overrides: Partial<
    Pick<AppTool, "mcpServerId" | "credentialResolutionMode">
  > = {},
) {
  return await AppToolModel.create(appId, toolId, {
    mcpServerId: overrides.mcpServerId,
    credentialResolutionMode: overrides.credentialResolutionMode,
  });
}

/** Writes an App Data Store entry (shared partition unless a userId is given). */
async function makeAppData(
  appId: string,
  key: string,
  value: unknown,
  userId: string | null = null,
) {
  return await AppDataModel.set({
    appId,
    userId,
    key,
    value,
    // Fixtures write collaborative (unowned) data; override keeps any future
    // ownership check a no-op and callerUserId is otherwise unused here.
    callerUserId: userId ?? "fixture",
    callerCanOverrideOwner: true,
  });
}

/**
 * Creates a test custom organization role via direct DB insert
 * (bypasses Better Auth API for test simplicity)
 */
async function makeCustomRole(
  organizationId: string,
  overrides: Partial<Pick<InsertOrganizationRole, "role" | "name">> & {
    /**
     * Stored as-is. A role saved before an action was retired can still carry
     * it in its stored JSON, so this accepts any action name, not only the
     * current vocabulary.
     */
    permission?: Record<string, string[]>;
  } = {},
): Promise<OrganizationRole> {
  const roleName = `test_role_${crypto.randomUUID().substring(0, 8)}`;
  const roleData = {
    role: roleName,
    name: `Test Role ${crypto.randomUUID().substring(0, 8)}`,
    organizationId,
    permission: { agent: ["read"] },
    ...overrides,
  };

  const id = crypto.randomUUID();
  const [result] = await db
    .insert(schema.organizationRolesTable)
    .values({
      id,
      ...roleData,
      permission: JSON.stringify(roleData.permission),
    })
    .returning();

  return {
    ...result,
    predefined: false,
    permission: JSON.parse(result.permission),
  };
}

/**
 * Creates a service account. Inserted directly rather than through the model
 * so a test can seed one for a deployment that has not converted yet, where
 * the model would also write an access policy.
 */
async function makeServiceAccount(
  organizationId: string,
  overrides: Partial<{
    name: string;
    role: string;
    disabled: boolean;
    teamId: string | null;
    createdBy: string | null;
  }> = {},
) {
  const [result] = await db
    .insert(schema.serviceAccountsTable)
    .values({
      organizationId,
      name: `test-service-account-${crypto.randomUUID().substring(0, 8)}`,
      role: MEMBER_ROLE_NAME,
      ...overrides,
    })
    .returning();
  return result;
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Creates a workload identity provider, by default one that reads its keys
 * from the issuer's metadata.
 */
async function makeWorkloadIdentityProvider(
  organizationId: string,
  overrides: Partial<
    Pick<
      typeof schema.workloadIdentityProvidersTable.$inferInsert,
      "name" | "issuer" | "keySource" | "jwksUrl" | "jwks"
    >
  > = {},
) {
  const suffix = crypto.randomUUID().substring(0, 8);
  const [result] = await db
    .insert(schema.workloadIdentityProvidersTable)
    .values({
      organizationId,
      name: `test-provider-${suffix}`,
      issuer: `https://issuer-${suffix}.example.com`,
      keySource: "issuer_metadata",
      ...overrides,
    })
    .returning();
  return result;
}
// SPDX-SnippetEnd

/**
 * Creates a test member relationship between user and organization
 */
async function makeMember(
  userId: string,
  organizationId: string,
  overrides: Partial<Pick<InsertMember, "role" | "createdAt">> = {},
) {
  const [member] = await db
    .insert(schema.membersTable)
    .values({
      id: crypto.randomUUID(),
      userId,
      organizationId,
      role: MEMBER_ROLE_NAME,
      createdAt: new Date(),
      ...overrides,
    })
    .returning();
  return member;
}

/**
 * Creates a test MCP server in the database
 */
async function makeMcpServer(
  // Typed against the raw Drizzle insert shape, not the API-validated
  // `InsertMcpServer` — this fixture writes directly via `db.insert`, and
  // `oauthRefreshError` (server-owned state) is intentionally excluded from
  // the API-facing insert schema.
  overrides: Partial<
    Pick<
      typeof schema.mcpServersTable.$inferInsert,
      | "name"
      | "catalogId"
      | "ownerId"
      | "teamId"
      | "scope"
      | "serverType"
      | "secretId"
      | "localInstallationStatus"
      | "oauthRefreshError"
      | "deploymentName"
      | "deletedAt"
    >
  > = {},
) {
  // Create a catalog if catalogId is not provided
  let catalogId = overrides.catalogId;
  if (!catalogId) {
    const catalog = await makeInternalMcpCatalog();
    catalogId = catalog.id;
  }

  const [mcpServer] = await db
    .insert(schema.mcpServersTable)
    .values({
      name: `test-server-${crypto.randomUUID().substring(0, 8)}`,
      serverType: "local",
      catalogId,
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return mcpServer;
}

/**
 * Creates a test internal MCP catalog item
 */
async function makeInternalMcpCatalog(
  overrides: Partial<
    Pick<
      InsertInternalMcpCatalog,
      | "id"
      | "name"
      | "icon"
      | "serverType"
      | "serverUrl"
      | "description"
      | "version"
      | "repository"
      | "installationCommand"
      | "requiresAuth"
      | "authDescription"
      | "authFields"
      | "localConfig"
      | "desktopConfig"
      | "localConfigSecretId"
      | "userConfig"
      | "oauthConfig"
      | "enterpriseManagedConfig"
      | "clonedFrom"
      | "environmentId"
      | "multitenant"
      | "deploymentSpecYaml"
    >
  > & {
    organizationId?: string | null;
    authorId?: string;
    /** Who the catalog item is shared with; see `TestAccess`. Defaults to `"org"`. */
    access?: TestAccess;
    /** Retired sharing columns, for upgrade (cutover) tests only. */
    legacy?: LegacySharing;
  } = {},
) {
  const { organizationId, authorId, access, legacy, ...catalogOverrides } =
    overrides;

  // Auto-create organization if omitted; explicit null creates a global item.
  let orgId = organizationId;
  if (orgId === undefined) {
    const org = await makeOrganization();
    orgId = org.id;
  }

  const catalog = {
    name: `test-catalog-${crypto.randomUUID().substring(0, 8)}`,
    serverType: "remote" as const,
    serverUrl: "https://api.example.com/mcp/",
    // The retired visibility column; `access` decides who sees the item.
    scope: "personal" as const,
    ...catalogOverrides,
  };
  const created = await InternalMcpCatalogModel.create(
    catalog,
    orgId === null
      ? undefined
      : {
          organizationId: orgId,
          authorId,
          ...accessGrants(access ?? "org"),
        },
  );
  if (legacy) {
    await seedLegacySharing({ resource: "mcpCatalog", id: created.id, legacy });
    return (await InternalMcpCatalogModel.findById(created.id)) ?? created;
  }
  return created;
}

/**
 * Creates a test invitation
 */
async function makeInvitation(
  organizationId: string,
  inviterId: string,
  overrides: Partial<
    Pick<
      InsertInvitation,
      "email" | "role" | "status" | "expiresAt" | "createdAt"
    >
  > = {},
) {
  const [invitation] = await db
    .insert(schema.invitationsTable)
    .values({
      id: crypto.randomUUID(),
      organizationId,
      email: `test-${crypto.randomUUID().substring(0, 8)}@example.com`,
      role: MEMBER_ROLE_NAME,
      status: "pending",
      expiresAt: new Date(Date.now() + 86400000),
      inviterId,
      ...overrides,
    })
    .returning();
  return invitation;
}

/**
 * Creates a test account
 */
async function makeAccount(
  userId: string,
  overrides: Partial<
    Pick<
      InsertAccount,
      | "accountId"
      | "providerId"
      | "accessToken"
      | "refreshToken"
      | "idToken"
      | "accessTokenExpiresAt"
      | "refreshTokenExpiresAt"
    >
  > = {},
) {
  const [account] = await db
    .insert(schema.accountsTable)
    .values({
      id: crypto.randomUUID(),
      accountId: `oauth-account-${crypto.randomUUID().substring(0, 8)}`,
      providerId: "google",
      userId,
      accessToken: `access-token-${crypto.randomUUID().substring(0, 8)}`,
      refreshToken: `refresh-token-${crypto.randomUUID().substring(0, 8)}`,
      idToken: `id-token-${crypto.randomUUID().substring(0, 8)}`,
      accessTokenExpiresAt: new Date(Date.now() + 3600000),
      refreshTokenExpiresAt: new Date(Date.now() + 86400000),
      scope: "email profile",
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return account;
}

async function makeSession(
  userId: string,
  overrides: Partial<
    Pick<
      InsertSession,
      | "token"
      | "expiresAt"
      | "ipAddress"
      | "userAgent"
      | "activeOrganizationId"
      | "impersonatedBy"
      | "createdAt"
    >
  > = {},
) {
  return await SessionModel.create({
    id: crypto.randomUUID(),
    userId,
    token: `test-token-${crypto.randomUUID().substring(0, 8)}`,
    expiresAt: new Date(Date.now() + 86400000),
    ipAddress: "192.168.1.1",
    userAgent: "Mozilla/5.0 Test Agent",
    ...overrides,
  });
}

/**
 * Creates authenticated headers from a session token for Better Auth API calls
 */
function makeAuthHeaders(sessionToken: string): HeadersInit {
  return {
    cookie: `archestra.session_token=${sessionToken}`,
  };
}

/**
 * Creates a test conversation in the database
 */
async function makeConversation(
  agentId: string,
  overrides: Partial<
    Pick<
      InsertConversation,
      | "userId"
      | "organizationId"
      | "title"
      | "modelId"
      | "chatApiKeyId"
      | "thinkingEffort"
      | "encryptedChat"
    >
  > = {},
) {
  const [conversation] = await db
    .insert(schema.conversationsTable)
    .values({
      id: crypto.randomUUID(),
      userId: `user-${crypto.randomUUID().substring(0, 8)}`,
      organizationId: `org-${crypto.randomUUID().substring(0, 8)}`,
      agentId,
      title: `Test Conversation ${crypto.randomUUID().substring(0, 8)}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return conversation;
}

/**
 * Creates a test interaction in the database
 */
async function makeInteraction(
  profileId: string,
  overrides: Partial<
    Pick<
      InsertInteraction,
      | "request"
      | "response"
      | "type"
      | "model"
      | "inputTokens"
      | "inputTokensEstimated"
      | "outputTokens"
      | "cost"
      | "baselineCost"
      | "cacheSavings"
      | "cacheCost"
      | "authMethod"
      | "virtualKeyId"
      | "passthroughVirtualKeyId"
      | "authenticatedAppId"
      | "authenticatedAppName"
      | "billingTeamId"
      | "attributionLabels"
      | "billingMode"
      | "sessionId"
      | "sessionSource"
      | "parentId"
      | "encryptedChatConversationId"
      | "runId"
      | "cacheReadTokens"
      | "cacheWriteTokens"
      | "cacheWrite1hTokens"
      | "baselineModel"
      | "externalAgentId"
      | "userId"
      | "serviceAccountId"
      | "appId"
      | "source"
      | "providerApiKeyId"
      | "modelPoolId"
      | "attempt"
      | "attemptOutcome"
      | "failureReason"
      | "failed"
      | "toolCallBlock"
      | "createdAt"
    >
  > = {},
) {
  const [interaction] = await db
    .insert(schema.interactionsTable)
    .values({
      profileId,
      request: {
        model: "gpt-4",
        messages: [
          {
            role: "user",
            content: "Read the file at /etc/passwd",
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read a file from the filesystem",
              parameters: {
                type: "object",
                properties: {
                  file_path: {
                    type: "string",
                    description: "The path to the file to read",
                  },
                },
                required: ["file_path"],
              },
            },
          },
        ],
      },
      response: {
        id: "chatcmpl-test-123",
        object: "chat.completion",
        created: 1234567890,
        model: "gpt-4",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: "call_test_123",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: '{"file_path":"/etc/passwd"}',
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
            logprobs: null,
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
        },
      },
      type: "openai:chatCompletions",
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 200,
      ...overrides,
    })
    .returning();
  // Inserted directly, so stamp the agent as InteractionModel.create would.
  if (interaction.profileId) {
    await AgentUsageModel.recordUse({
      agentId: interaction.profileId,
      usedAt: interaction.createdAt,
    });
  }
  return interaction;
}

/**
 * Creates a test secret in the database
 */
async function makeSecret(
  overrides: Partial<{ name: string; secret: Record<string, unknown> }> = {},
) {
  return SecretModel.create({
    name: `testsecret`,
    secret: {
      access_token: `test-token-${crypto.randomUUID().substring(0, 8)}`,
    },
    ...overrides,
  });
}

/**
 * Creates a service account and one key for it, the credential automation
 * presents at the MCP gateway and A2A. `teamId` makes the account act for a
 * team; omitted, it reaches what is shared with the whole organization.
 */
async function makeServiceAccountToken(params: {
  organizationId: string;
  teamId?: string | null;
  role?: string;
  name?: string;
}) {
  const serviceAccount = await ServiceAccountModel.create({
    organizationId: params.organizationId,
    name: params.name ?? `service-account-${crypto.randomUUID().slice(0, 8)}`,
    role: params.role ?? MEMBER_ROLE_NAME,
    teamId: params.teamId ?? null,
    createdBy: null,
  });
  const { token, id } = await ServiceAccountModel.createToken({
    serviceAccountId: serviceAccount.id,
    organizationId: params.organizationId,
    name: "test key",
  });
  return { serviceAccount, tokenId: id, value: token };
}

/**
 * Creates a test chat API key in the database.
 * Used for testing features that require LLM API keys.
 */
async function makeLlmProviderApiKey(
  organizationId: string,
  secretId: string | null,
  overrides: Partial<
    Pick<
      InsertLlmProviderApiKey,
      | "name"
      | "provider"
      | "userId"
      | "isPrimary"
      | "baseUrl"
      | "inferenceBaseUrl"
    >
  > & {
    /**
     * Who the key is shared with; see `TestAccess`. Defaults to its owner
     * alone for an own key (`userId` set), else to `"org"`.
     */
    access?: TestAccess;
  } = {},
) {
  return await LlmProviderApiKeyModel.create(
    {
      organizationId,
      secretId,
      name:
        overrides.name ?? `Test API Key ${crypto.randomUUID().substring(0, 8)}`,
      provider: overrides.provider ?? "anthropic",
      // The retired visibility column, written like the create route does:
      // "personal" for an own key, "org" for a shared one. Ownership is
      // `userId`, the audience its grants.
      scope: overrides.userId ? "personal" : "org",
      userId: overrides.userId ?? null,
      ...(overrides.isPrimary !== undefined && {
        isPrimary: overrides.isPrimary,
      }),
      baseUrl: overrides.baseUrl ?? null,
      inferenceBaseUrl: overrides.inferenceBaseUrl ?? null,
    },
    accessGrants(overrides.access ?? (overrides.userId ? "personal" : "org")),
  );
}

/**
 * Creates a test identity provider in the database.
 * Bypasses Better Auth API for test simplicity.
 */
async function makeIdentityProvider(
  organizationId: string,
  overrides: {
    providerId?: string;
    issuer?: string;
    domain?: string;
    oidcConfig?: Record<string, unknown>;
    samlConfig?: Record<string, unknown>;
    roleMapping?: Record<string, unknown>;
    teamSyncConfig?: Record<string, unknown>;
    ssoLoginEnabled?: boolean;
    userId?: string | null;
  } = {},
) {
  const id = crypto.randomUUID().replace(/-/g, "").substring(0, 32);
  const providerId =
    overrides.providerId ?? `TestProvider-${id.substring(0, 8)}`;

  const [provider] = await db
    .insert(schema.identityProvidersTable)
    .values({
      id,
      providerId,
      issuer:
        overrides.issuer ?? `https://issuer-${id.substring(0, 8)}.example.com`,
      domain: overrides.domain ?? "example.com",
      organizationId,
      ssoLoginEnabled: overrides.ssoLoginEnabled ?? true,
      oidcConfig: overrides.oidcConfig
        ? (JSON.stringify(overrides.oidcConfig) as unknown as undefined)
        : undefined,
      samlConfig: overrides.samlConfig
        ? (JSON.stringify(overrides.samlConfig) as unknown as undefined)
        : undefined,
      roleMapping: overrides.roleMapping
        ? (JSON.stringify(overrides.roleMapping) as unknown as undefined)
        : undefined,
      teamSyncConfig: overrides.teamSyncConfig
        ? (JSON.stringify(overrides.teamSyncConfig) as unknown as undefined)
        : undefined,
      userId: overrides.userId ?? null,
      // Model administrator-configured domains as trusted for account linking.
      domainVerified: true,
    })
    .returning();

  return provider;
}

/**
 * Creates a test OAuth client
 */
async function makeOAuthClient(
  overrides: {
    clientId?: string;
    name?: string;
    redirectUris?: string[];
    userId?: string;
    scopes?: string[] | null;
    grantTypes?: string[];
  } = {},
) {
  const id = crypto.randomUUID();
  const [client] = await db
    .insert(schema.oauthClientsTable)
    .values({
      id,
      clientId: overrides.clientId ?? `client-${id.substring(0, 8)}`,
      name: overrides.name ?? `Test Client ${id.substring(0, 8)}`,
      redirectUris: overrides.redirectUris ?? [
        "http://localhost:8005/callback",
      ],
      tokenEndpointAuthMethod: "none",
      grantTypes: overrides.grantTypes ?? [
        "authorization_code",
        "refresh_token",
      ],
      responseTypes: ["code"],
      public: true,
      type: "web",
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(overrides.scopes !== undefined ? { scopes: overrides.scopes } : {}),
      ...(overrides.userId ? { userId: overrides.userId } : {}),
    })
    .returning();
  return client;
}

/**
 * Creates a test OAuth access token
 */
async function makeOAuthAccessToken(
  clientId: string,
  userId: string,
  overrides: {
    token?: string;
    expiresAt?: Date;
    scopes?: string[];
    refreshId?: string;
    referenceId?: string | null;
  } = {},
) {
  const id = crypto.randomUUID();
  const [accessToken] = await db
    .insert(schema.oauthAccessTokensTable)
    .values({
      id,
      token: overrides.token ?? `token-hash-${id.substring(0, 8)}`,
      clientId,
      userId,
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 3600000),
      scopes: overrides.scopes ?? ["mcp"],
      refreshId: overrides.refreshId ?? null,
      referenceId: overrides.referenceId ?? null,
      createdAt: new Date(),
    })
    .returning();
  return accessToken;
}

/**
 * Creates a test OAuth refresh token
 */
async function makeOAuthRefreshToken(
  clientId: string,
  userId: string,
  overrides: {
    token?: string;
    expiresAt?: Date;
    scopes?: string[];
    revoked?: Date | null;
  } = {},
) {
  const id = crypto.randomUUID();
  const [refreshToken] = await db
    .insert(schema.oauthRefreshTokensTable)
    .values({
      id,
      token: overrides.token ?? `refresh-token-hash-${id.substring(0, 8)}`,
      clientId,
      userId,
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 86400000),
      scopes: overrides.scopes ?? ["mcp"],
      revoked: overrides.revoked ?? null,
      createdAt: new Date(),
    })
    .returning();
  return refreshToken;
}

/**
 * Creates a test knowledge base in the database
 */
async function makeKnowledgeBase(
  organizationId: string,
  overrides: Partial<
    Pick<InsertKnowledgeBase, "name" | "description" | "status" | "createdBy">
  > & {
    /** Retired sharing columns, for upgrade (cutover) tests only. */
    legacy?: Pick<InsertKnowledgeBase, "visibility" | "teamIds">;
    /**
     * Who the knowledge base is shared with; see `TestAccess`. When set, the
     * knowledge base is created through `KnowledgeBaseModel.create`, which
     * writes the grants. Without it the row is inserted with no policy.
     */
    access?: TestAccess;
  } = {},
): Promise<KnowledgeBase> {
  const { access, legacy, ...values } = overrides;
  if (access !== undefined) {
    return await KnowledgeBaseModel.create(
      {
        organizationId,
        name: `Test Knowledge Base ${crypto.randomUUID().substring(0, 8)}`,
        ...values,
        ...legacy,
      },
      accessGrants(access),
    );
  }
  const [result] = await db
    .insert(schema.knowledgeBasesTable)
    .values({
      organizationId,
      name: `Test Knowledge Base ${crypto.randomUUID().substring(0, 8)}`,
      ...values,
      ...legacy,
    })
    .returning();
  return result;
}

/**
 * Creates a skill through `SkillModel.createWithFiles`, the production path,
 * with the grants `access` gives (author only by default).
 *
 * @example
 *   const skill = await makeSkill(org.id, {
 *     name: "refunds",
 *     authorId: alice.id,
 *     access: { teams: [team.id] },
 *   });
 */
async function makeSkill(
  organizationId: string,
  overrides: Partial<Omit<InsertSkill, "organizationId" | "scope">> & {
    files?: Omit<InsertSkillFile, "skillId">[];
    /** Environments the skill is restricted to; omitted = every environment. */
    environmentIds?: string[];
    /** Who the skill is shared with; see `TestAccess`. Defaults to the author. */
    access?: TestAccess;
  } = {},
): Promise<Skill> {
  const { files, environmentIds, access, ...skillOverrides } = overrides;
  const name =
    skillOverrides.name ?? `test-skill-${crypto.randomUUID().substring(0, 8)}`;
  const description = skillOverrides.description ?? `The ${name} skill`;
  const skill = await SkillModel.createWithFiles({
    skill: {
      content: `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.`,
      authorId: null,
      ...skillOverrides,
      organizationId,
      name,
      description,
    },
    files: files ?? [],
    ...(environmentIds && { environmentIds }),
    ...accessGrants(access),
  });
  if (!skill) throw new Error(`makeSkill: the name "${name}" is taken`);
  return skill;
}

/**
 * Creates a test knowledge base connector in the database
 */
async function makeKnowledgeBaseConnector(
  knowledgeBaseId: string,
  organizationId: string,
  overrides: Partial<
    Pick<
      InsertKnowledgeBaseConnector,
      | "name"
      | "description"
      | "syncPermissionsFromSource"
      | "connectorType"
      | "config"
      | "schedule"
      | "enabled"
      | "ftsLanguage"
      | "environmentId"
    >
  > & {
    /**
     * Who the connector is shared with; see `TestAccess`. Defaults to `"org"`,
     * like the other object fixtures. The connector is created through
     * `KnowledgeBaseConnectorModel.create`, which writes the grants.
     */
    access?: TestAccess;
    /**
     * Retired sharing columns, for upgrade (cutover) tests only. The row is
     * then inserted with no policy, as it was before the upgrade.
     */
    legacy?: Pick<InsertKnowledgeBaseConnector, "visibility" | "teamIds">;
  } = {},
): Promise<KnowledgeBaseConnector> {
  const { access, legacy, ...values } = overrides;
  const row = {
    organizationId,
    name: `Test Connector ${crypto.randomUUID().substring(0, 8)}`,
    connectorType: "jira" as const,
    config: {
      type: "jira" as const,
      jiraBaseUrl: "https://test.atlassian.net",
      isCloud: true,
      projectKey: "TEST",
    },
    ...values,
    ...legacy,
  };
  const [result] =
    legacy === undefined
      ? [
          await KnowledgeBaseConnectorModel.create(
            row,
            accessGrants(access ?? "org"),
          ),
        ]
      : await db
          .insert(schema.knowledgeBaseConnectorsTable)
          .values(row)
          .returning();

  // Assign connector to the knowledge base via junction table
  await db.insert(schema.knowledgeBaseConnectorAssignmentsTable).values({
    connectorId: result.id,
    knowledgeBaseId,
  });

  return result;
}

/**
 * Creates a test connector run in the database
 */
async function makeConnectorRun(
  connectorId: string,
  overrides: Partial<
    Pick<
      InsertConnectorRun,
      | "status"
      | "startedAt"
      | "documentsProcessed"
      | "documentsIngested"
      | "stats"
      | "leaseOwner"
      | "leaseExpiresAt"
      | "leaseEpoch"
      | "runType"
    >
  > = {},
): Promise<ConnectorRun> {
  const [result] = await db
    .insert(schema.connectorRunsTable)
    .values({
      // Default to a terminal status: the single-flight unique index allows only
      // one "running" run per connector, so tests that create several runs for a
      // connector must not all be running. Pass `status: "running"` explicitly
      // (one per connector) when a live run is needed.
      status: "success",
      connectorId,
      startedAt: new Date(),
      ...overrides,
    })
    .returning();
  return result;
}

/**
 * Seeds and assigns Archestra tools to an agent.
 * Creates the Archestra catalog entry if it doesn't exist, then seeds tools.
 * This is useful for tests that need Archestra tools to be available.
 */
async function seedAndAssignArchestraTools(agentId: string): Promise<void> {
  // Create Archestra catalog entry if it doesn't exist
  const existing = await InternalMcpCatalogModel.findById(
    ARCHESTRA_MCP_CATALOG_ID,
  );
  if (!existing) {
    await db.insert(schema.internalMcpCatalogTable).values({
      id: ARCHESTRA_MCP_CATALOG_ID,
      name: DEFAULT_APP_NAME,
      description: `Built-in ${DEFAULT_APP_NAME} tools for managing profiles, limits, and MCP servers.`,
      serverType: "builtin",
    });
  }

  // Seed and assign Archestra tools
  await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
  await ToolModel.assignArchestraToolsToAgent(
    agentId,
    ARCHESTRA_MCP_CATALOG_ID,
  );
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Removes the per-object permission policies that creation wrote in an
 * organization, keeping its `*` policies. Pair it with
 * `makeOrganization({ legacyPermissions: true })` to simulate data written
 * before the upgrade, when objects carried no policy. Call it after creating
 * the objects and before writing any policy the test models on purpose.
 */
async function removeObjectPolicies(organizationId: string): Promise<void> {
  await db
    .delete(schema.resourcePermissionPoliciesTable)
    .where(
      and(
        eq(
          schema.resourcePermissionPoliciesTable.organizationId,
          organizationId,
        ),
        ne(schema.resourcePermissionPoliciesTable.scope, "*"),
      ),
    );
}
// SPDX-SnippetEnd

export const beforeEach: typeof baseBeforeEach<TestFixtures> = baseBeforeEach;
export const test = baseTest.extend<TestFixtures>({
  makeUser: async ({}, use) => {
    await use(makeUser);
  },
  makeAdmin: async ({}, use) => {
    await use(makeAdmin);
  },
  makeOrganization: async ({}, use) => {
    await use(makeOrganization);
  },
  makeTeam: async ({}, use) => {
    await use(makeTeam);
  },
  makeTeamMember: async ({}, use) => {
    await use(makeTeamMember);
  },
  makeAgent: async ({}, use) => {
    await use(makeAgent);
  },
  makeInternalAgent: async ({}, use) => {
    await use(makeInternalAgent);
  },
  makeScheduleTrigger: async ({}, use) => {
    await use(makeScheduleTrigger);
  },
  makeScheduleTriggerRun: async ({}, use) => {
    await use(makeScheduleTriggerRun);
  },
  makeTool: async ({}, use) => {
    await use(makeTool);
  },
  makeAgentTool: async ({}, use) => {
    await use(makeAgentTool);
  },
  makeApp: async ({}, use) => {
    await use(makeApp);
  },
  makeAppVersion: async ({}, use) => {
    await use(makeAppVersion);
  },
  makeAppTool: async ({}, use) => {
    await use(makeAppTool);
  },
  makeAppData: async ({}, use) => {
    await use(makeAppData);
  },
  makeCustomRole: async ({}, use) => {
    await use(makeCustomRole);
  },
  makeServiceAccount: async ({}, use) => {
    await use(makeServiceAccount);
  },
  makeWorkloadIdentityProvider: async ({}, use) => {
    await use(makeWorkloadIdentityProvider);
  },
  makeMember: async ({}, use) => {
    await use(makeMember);
  },
  makeMcpServer: async ({}, use) => {
    await use(makeMcpServer);
  },
  makeInternalMcpCatalog: async ({}, use) => {
    await use(makeInternalMcpCatalog);
  },
  makeInvitation: async ({}, use) => {
    await use(makeInvitation);
  },
  makeAccount: async ({}, use) => {
    await use(makeAccount);
  },
  makeSession: async ({}, use) => {
    await use(makeSession);
  },
  makeAuthHeaders: async ({}, use) => {
    await use(makeAuthHeaders);
  },
  makeSkill: async ({}, use) => {
    await use(makeSkill);
  },
  makeKnowledgeBase: async ({}, use) => {
    await use(makeKnowledgeBase);
  },
  makeKnowledgeBaseConnector: async ({}, use) => {
    await use(makeKnowledgeBaseConnector);
  },
  makeConnectorRun: async ({}, use) => {
    await use(makeConnectorRun);
  },
  makeConversation: async ({}, use) => {
    await use(makeConversation);
  },
  makeInteraction: async ({}, use) => {
    await use(makeInteraction);
  },
  makeSecret: async ({}, use) => {
    await use(makeSecret);
  },
  makeServiceAccountToken: async ({}, use) => {
    await use(makeServiceAccountToken);
  },
  makeLlmProviderApiKey: async ({}, use) => {
    await use(makeLlmProviderApiKey);
  },
  makeVirtualApiKey: async ({}, use) => {
    await use(makeVirtualApiKey);
  },
  makeIdentityProvider: async ({}, use) => {
    await use(makeIdentityProvider);
  },
  makeOAuthClient: async ({}, use) => {
    await use(makeOAuthClient);
  },
  makeOAuthAccessToken: async ({}, use) => {
    await use(makeOAuthAccessToken);
  },
  makeOAuthRefreshToken: async ({}, use) => {
    await use(makeOAuthRefreshToken);
  },
  seedAndAssignArchestraTools: async ({}, use) => {
    await use(seedAndAssignArchestraTools);
  },
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  removeObjectPolicies: async ({}, use) => {
    await use(removeObjectPolicies);
  },
  // SPDX-SnippetEnd
});
