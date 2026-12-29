import {
  AGENT_CATALOG_IMAGE_REGISTRY,
  type archestraApiTypes,
  DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
  getAgentCatalogImages,
} from "@archestra/shared";

type Config = archestraApiTypes.GetConfigResponses["200"];

export function makeConfig(
  overrides: {
    enterpriseFeatures?: Partial<Config["enterpriseFeatures"]>;
    smallTeamTier?: Partial<Config["smallTeamTier"]>;
    features?: Partial<Config["features"]>;
    providerBaseUrls?: Config["providerBaseUrls"];
  } = {},
): Config {
  return {
    version: "0.0.0-test",
    enterpriseFeatures: {
      core: false,
      knowledgeBase: false,
      fullWhiteLabeling: false,
      ...overrides.enterpriseFeatures,
    },
    smallTeamTier: {
      threshold: 30,
      userCount: 0,
      smallTeam: true,
      envFlag: false,
      communicate: true,
      ...overrides.smallTeamTier,
    },
    features: {
      localMcpServers: false,
      orchestratorBackend: "kubernetes",
      orchestratorK8sRuntime: false,
      agentIdentitySpiffe: {
        trustDomain: "localhost",
        issuer: "http://localhost:3000/api/agent-identity/spiffe",
        jwksUri: "http://localhost:3000/api/agent-identity/spiffe/keys",
        bundleUri: "http://localhost:3000/api/agent-identity/spiffe/bundle",
      },
      agentIdentityWorkloadGrant: {
        issuerBase: "http://localhost:3000/api/agent-identity/wag",
      },
      sandbox: false,
      agentRuntime: false,
      agentRuntimeCatalogImages: getAgentCatalogImages({
        registry: AGENT_CATALOG_IMAGE_REGISTRY,
        tag: "latest",
      }),
      agentRuntimeBackend: {
        name: "kubernetes",
        available: false,
        defaultTtlHours: 24,
        defaultIdleTimeoutMinutes: 60,
        allowPrivileged: false,
      },
      plugins: false,
      sandboxArtifactBytesLimit: DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
      chatAttachmentStorageBytesLimit: DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
      apiBodyLimitBytes: 70 * 1024 * 1024,

      azureOpenAiEntraIdEnabled: false,
      anthropicWifEnabled: false,
      anthropicKeylessAuthEnabled: false,
      anthropicVertexAiEnabled: false,
      bedrockIamAuthEnabled: false,
      geminiVertexAiEnabled: false,
      incomingEmail: { enabled: false },
      mcpServerBaseImage: "",
      orchestratorK8sNamespace: "",
      environmentNamespaces: [],
      workloadNamespaces: ["default"],
      nodePlacements: [],
      isQuickstart: false,
      ngrokDomain: "",
      virtualKeyDefaultExpirationSeconds: 30 * 24 * 60 * 60,
      mcpSandboxDomain: null,
      chatSecretScanEnabled: true,
      encryptedChatEnabled: false,
      openappaEnabled: true,
      agentHooksEnabled: false,
      chatopsTelegramEnabled: false,
      // On in the mock: the connector-dialog tests exercise the M-Files form,
      // including its Application Account (OAuth) fields.
      kbMfilesConnectorEnabled: true,
      kbMfilesOauthEnabled: true,
      kbBm25DefaultK1: 1.2,
      kbBm25DefaultB: 0.75,
      kbContextualRetrievalDefaultMode: "disabled",
      kbGoogleDriveOAuth: {
        configured: false,
        redirectUri:
          "http://localhost:3000/api/connectors/gdrive/oauth/callback",
      },
      devFeedbackEnabled: false,
      webhookTriggersEnabled: false,
      ...overrides.features,
      maintenanceMode: overrides.features?.maintenanceMode ?? null,
    },
    providerBaseUrls: overrides.providerBaseUrls ?? {},
  };
}

export const configSeed = makeConfig();

type PublicConfig = archestraApiTypes.GetPublicConfigResponses["200"];

export function makePublicConfig(
  overrides: Partial<PublicConfig> = {},
): PublicConfig {
  return {
    disableBasicAuth: false,
    disableInvitations: false,
    disableImpersonation: false,
    devAutoLoginEnabled: false,
    enterpriseCoreActive: false,
    analytics: {
      enabled: false,
      instanceId: null,
      posthog: { key: "", host: "" },
    },
    rum: { enabled: false, sampleRate: 1 },
    ...overrides,
    maintenanceMode: overrides.maintenanceMode ?? null,
    siteNotificationMessage: overrides.siteNotificationMessage ?? null,
  };
}

export const publicConfigSeed = makePublicConfig();

type Health = archestraApiTypes.GetHealthResponses["200"];

export function makeHealth(overrides: Partial<Health> = {}): Health {
  return {
    name: "archestra-test",
    status: "ok",
    version: "0.0.0-test",
    ...overrides,
  };
}

export const healthSeed = makeHealth();
