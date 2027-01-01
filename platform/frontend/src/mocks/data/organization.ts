import type { archestraApiTypes } from "@archestra/shared";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];

export function makeOrganization(
  overrides: Partial<Organization> = {},
): Organization {
  return {
    id: "test-org",
    name: "Test Org",
    slug: "test-org",
    defaultAutoRouterId: null,
    defaultModelPoolId: null,
    autoRoutingEnabled: false,
    analyticsInstanceId: "00000000-0000-4000-8000-000000000001",
    logo: null,
    logoDark: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    metadata: null,
    onboardingComplete: true,
    onboardingSurveyCompletedAt: null,
    firstRunSetupCompletedAt: null,
    telemetryEnabled: true,
    designMode: "choice",
    theme: "modern-minimal",
    customFont: "inter",
    onlineMcpCatalogEnabled: true,
    defaultPersonalAgentAccessAllTools: true,
    mcpIdleHibernationEnabled: false,
    mcpRuntimeTiers: null,
    onlineSkillCatalogEnabled: true,
    skillMarketplaceAnonymousAccess: false,
    skillToolsEnabled: false,
    newAppsDisabledByDefault: false,
    newAppsLockedByDefault: false,
    iacManagedLabel: null,
    playwrightMcpEnabled: true,
    allowChatFileUploads: true,
    fileStorageBlobProviderId: null,
    allowUnauthenticatedLlmProxyRequests: false,
    keepMediaInLogs: false,
    blockUnpricedModels: false,
    allowToolAutoAssignment: true,
    // Configured, so the knowledge section renders its pages rather than the
    // "Configuration is needed" placeholder every route below /knowledge is
    // gated behind (`useIsKnowledgeBaseConfigured` reads exactly these two).
    //
    // The key id is deliberately one no spec creates. The Model Providers page
    // disables Delete on any key the organization names here, so an id that
    // collides with a key a test makes silently turns that key undeletable —
    // which is what `llm-key-1` did to the create/update/delete spec.
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 1536,
    embeddingChatApiKeyId: "seeded-knowledge-embedding-key",
    rerankerChatApiKeyId: null,
    rerankerModel: null,
    ocrChatApiKeyId: null,
    ocrModel: null,
    kbBm25K1: null,
    kbBm25B: null,
    kbContextualRetrievalMode: null,
    defaultLlmModel: null,
    defaultLlmProvider: "openai",
    defaultLlmApiKeyId: null,
    defaultModelId: null,
    defaultFastModelId: null,
    defaultSmartModelId: null,
    defaultUserLimitValue: null,
    defaultUserLimitModel: null,
    defaultUserLimitCleanupInterval: "1h",
    defaultMemberRole: null,
    departingMemberOwnerId: null,
    defaultAgentId: null,
    favicon: null,
    appName: null,
    ogDescription: null,
    footerText: null,
    chatLinks: null,
    onboardingWizard: null,
    chatPlaceholders: null,
    animateChatPlaceholders: false,
    iconLogo: null,
    iconLogoDark: null,
    chatErrorSupportMessage: null,
    slimChatErrorUi: false,
    requireTwoFactor: false,
    sessionMaxAgeSeconds: null,
    oauthAccessTokenLifetimeSeconds: 3600,
    connectionPageHidden: false,
    connectionDefaultMcpGatewayId: null,
    connectionDefaultLlmProxyId: null,
    connectionDefaultClientId: null,
    connectionShownClientIds: null,
    connectionClientOrder: null,
    connectionShownProviders: null,
    connectionBaseUrls: null,
    connectionClientFutureProviders: null,
    connectionClientProviderKeys: null,
    connectionSkillsEnabled: true,
    connectionLlmProxyEnabled: true,
    connectionPluginsEnabled: true,
    connectionRuntimeHandoffEnabled: false,
    connectionRuntimeHandoffInstructions: null,
    modelProviderOverrides: null,
    messagingChannelOverrides: null,
    knowledgeConnectorOverrides: null,
    popularAgentOverrides: null,
    defaultEnvironmentName: null,
    defaultEnvironmentNamespace: null,
    agentRuntimeNamespace: null,
    agentRuntimeNodePool: null,
    agentRuntimePrivilegedNodePool: null,
    mcpServerNodePool: null,
    defaultEnvironmentDescription: null,
    defaultNetworkPolicy: null,
    agentRuntimeTiers: null,
    defaultEnvironmentValidationRegex: null,
    defaultEnvironmentTrustedImageRegistries: null,
    ...overrides,
  };
}

export const organizationSeed = makeOrganization();

/** The seeded organization has no default model and no auto router that routes. */
export const organizationDefaultModelSeed: archestraApiTypes.GetOrganizationDefaultModelResponses["200"] =
  {
    model: null,
    defaultAutoRouterId: null,
    defaultModelPool: null,
    autoRouters: [],
  };

type AppearanceSettings =
  archestraApiTypes.GetAppearanceSettingsResponses["200"];

export function makeAppearanceSettings(
  overrides: Partial<AppearanceSettings> = {},
): AppearanceSettings {
  return {
    theme: "modern-minimal",
    customFont: "inter",
    logo: null,
    logoDark: null,
    favicon: null,
    iconLogo: null,
    iconLogoDark: null,
    appName: null,
    ogDescription: null,
    footerText: null,
    chatLinks: null,
    chatErrorSupportMessage: null,
    slimChatErrorUi: false,
    animateChatPlaceholders: false,
    ...overrides,
  };
}

export const appearanceSettingsSeed = makeAppearanceSettings();

type TeamsResponse = archestraApiTypes.GetTeamsResponses["200"];
type Team = TeamsResponse["data"][number];

export function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "test-team",
    name: "Test Team",
    description: null,
    organizationId: "test-org",
    parentId: null,
    createdBy: "test-user-admin",
    createdByServiceAccountId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    roles: [],
    memberCount: overrides.members?.length ?? 0,
    ...overrides,
  };
}

/** Paginated teams envelope; pass `teams: [...]` and pagination is derived. */
export function makeTeamsList(
  overrides: {
    teams?: Team[];
    pagination?: Partial<TeamsResponse["pagination"]>;
  } = {},
): TeamsResponse {
  const teams = overrides.teams ?? [];
  return {
    data: teams,
    pagination: {
      currentPage: 1,
      limit: 100,
      total: teams.length,
      totalPages: teams.length === 0 ? 0 : 1,
      hasNext: false,
      hasPrev: false,
      ...overrides.pagination,
    },
  };
}

export const teamsSeed = makeTeamsList();

/** The log archive, as GET /api/organization/log-archive returns it: no blob provider picked, and the last run archived nothing. */
export const logArchiveSeed: archestraApiTypes.GetLogArchiveResponses["200"] = {
  blobProviderId: null,
  afterDays: 35,
  lastRunAt: "2026-01-01T00:00:00.000Z",
  lastRunStatus: "success",
  lastRunError: null,
  archived: { interactions: 0, mcpToolCalls: 0 },
};

/** The default Agent Runtime tiers, as GET /api/organization/agent-runtime-tiers returns them. */
export const agentRuntimeTiersSeed: archestraApiTypes.GetAgentRuntimeTiersResponses["200"] =
  {
    tiers: [
      {
        name: "S",
        cpuRequest: 2,
        cpuLimit: null,
        warmSpares: 1,
        pooled: true,
        memoryRequestMiB: 4096,
        memoryLimitMiB: 8192,
        workspaceGiB: null,
      },
      {
        name: "M",
        cpuRequest: 4,
        cpuLimit: null,
        warmSpares: 1,
        pooled: true,
        memoryRequestMiB: 8192,
        memoryLimitMiB: 16384,
        workspaceGiB: null,
      },
      {
        name: "L",
        cpuRequest: 8,
        cpuLimit: null,
        warmSpares: 0,
        pooled: false,
        memoryRequestMiB: 16384,
        memoryLimitMiB: 32768,
        workspaceGiB: null,
      },
    ],
    defaultTier: "M",
    defaultWorkspaceGiB: 20,
  };
