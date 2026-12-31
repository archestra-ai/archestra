import { generateKeyPairSync } from "node:crypto";
import {
  ARCHESTRA_MCP_CATALOG_ID,
  resolveAgentRuntimeTiers,
  type SupportedProvider,
  TOOL_LOAD_SKILL_FULL_NAME,
} from "@archestra/shared";
import { assert, vi } from "vitest";
import config from "@/config";
import { agentEnvironment } from "@/k8s/agent-runtime/manifests";
import {
  AgentModel,
  AgentRuntimeUserAccountModel,
  AgentWorkspaceModel,
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
  OAuthAccessTokenModel,
  SkillModel,
  TeamTokenModel,
  ToolModel,
  UserCredentialModel,
  UserTokenModel,
  VirtualApiKeyModel,
} from "@/models";
import AgentRuntimeTemplateModel from "@/models/agent-runtime-template";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import ServiceAccountModel from "@/models/service-account";
import { storeClaudeSubscription } from "@/routes/agent-runtime/agent-runtime-account.test-helpers";
import { validateMCPGatewayToken } from "@/routes/mcp-gateway/utils";
import { resolveModelRoute } from "@/routes/proxy/model-router-resolver";
import { claudeCodeAccountManager } from "@/services/agent-runtime/claude-code-account";
import {
  createRuntimeCredentialDefinition,
  setRuntimeCredentialConnection,
} from "@/services/agent-runtime/runtime-credentials";
import { resolveAgentRunLimits } from "@/services/agent-runtime/runtime-tiers";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import {
  type Agent,
  AgentRuntimeCredentialsRequiredError,
  OWN_ACCOUNT_ONLY,
  type ResolvedAgentRuntime,
  type User,
} from "@/types";
import { preflightAgentRuntimeCredentials } from "./credentials";
import { buildAgentRunLaunchSpec } from "./launch-spec";
import { agentRunUrl } from "./run-handle";
import { agentRunGatewayTokenId } from "./runtime-contract";

/** The default tiers, as an organization without settings has them. */
const TIERS = resolveAgentRuntimeTiers(null, { defaultWarmSpares: 0 });

describe("buildAgentRunLaunchSpec", () => {
  let previousPlatformBaseUrl: string;

  beforeEach(() => {
    // Subscription tests must not inherit a developer's global Vertex routing.
    config.llm.anthropic.vertexAi.enabled = false;
    previousPlatformBaseUrl = config.agentRuntime.platformBaseUrl;
    config.agentRuntime.platformBaseUrl = "https://platform.example.test";
    // The Kubernetes account adapter is the external storage/process boundary.
    vi.spyOn(claudeCodeAccountManager, "requireConnection").mockImplementation(
      async ({ runtime }) => {
        throw new AgentRuntimeCredentialsRequiredError(runtime.agentId, [
          { key: "CLAUDE_CODE_ACCOUNT", label: "Claude Code account" },
        ]);
      },
    );
  });

  afterEach(() => {
    config.agentRuntime.platformBaseUrl = previousPlatformBaseUrl;
    vi.restoreAllMocks();
  });

  test("an account run receives its own expiring gateway and attributed virtual key", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
    makeServiceAccount,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const account = await makeServiceAccount(setup.agent.organizationId);
    const launchedAt = Date.now();
    const launch = () =>
      buildAgentRunLaunchSpec({
        runtime: { ...runtime(setup.agent, "openai_chat"), ttlHours: 1 },
        limits: resolveAgentRunLimits({
          tiers: TIERS,
          runtime: { ...runtime(setup.agent, "openai_chat"), ttlHours: 1 },
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          kind: "serviceAccount",
          id: account.id,
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
    const result = await launch();
    const token = result.spec.secretEnv.ARCHESTRA_MCP_GATEWAY_TOKEN;
    const verified = await ServiceAccountModel.verifyToken(token);
    expect(verified).toMatchObject({
      serviceAccount: { id: account.id },
      token: { id: result.gatewayTokenId },
    });
    expect(verified?.token.expiresAt?.getTime()).toBeGreaterThanOrEqual(
      launchedAt + 3600000,
    );
    expect(verified?.token.expiresAt?.getTime()).toBeLessThan(
      Date.now() + 3600001,
    );
    expect(await validateMCPGatewayToken(setup.agent.id, token)).toMatchObject({
      serviceAccountId: account.id,
    });
    const virtualKey = await VirtualApiKeyModel.findById(
      result.virtualApiKeyId as string,
    );
    expect(virtualKey?.createdByServiceAccountId).toBe(account.id);
    await ServiceAccountModel.updateToken({
      serviceAccountId: account.id,
      organizationId: setup.agent.organizationId,
      tokenId: result.gatewayTokenId as string,
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect(await validateMCPGatewayToken(setup.agent.id, token)).toBeNull();
    await ServiceAccountModel.deleteToken({
      serviceAccountId: account.id,
      organizationId: setup.agent.organizationId,
      tokenId: result.gatewayTokenId as string,
    });
    expect(await validateMCPGatewayToken(setup.agent.id, token)).toBeNull();
    await ServiceAccountModel.update(account.id, setup.agent.organizationId, {
      disabled: true,
    });
    await expect(launch()).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a user run receives an expiring, agent-scoped gateway token instead of the personal user token", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const otherAgent = await makeAgent({
      organizationId: setup.agent.organizationId,
      authorId: setup.user.id,
      agentType: "agent",
    });
    const personalToken = await UserTokenModel.ensureUserToken(
      setup.user.id,
      setup.agent.organizationId,
    );
    const personalTokenValue = await UserTokenModel.getTokenValue(
      personalToken.id,
    );

    const runId = crypto.randomUUID();
    const launchedAt = Date.now();
    const result = await buildAgentRunLaunchSpec({
      runtime: { ...runtime(setup.agent, "openai_chat"), ttlHours: 1 },
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: { ...runtime(setup.agent, "openai_chat"), ttlHours: 1 },
      }),
      taskId: crypto.randomUUID(),
      runId,
      agentId: setup.agent.id,
      actor: {
        kind: "user",
        id: setup.user.id,
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    const token = result.spec.secretEnv.ARCHESTRA_MCP_GATEWAY_TOKEN;
    expect(token).not.toBe(personalTokenValue);
    expect(token).not.toMatch(/^arch_/);

    const tokenHash = OAuthAccessTokenModel.hashTokenForLookup(token);
    const stored = await OAuthAccessTokenModel.getByTokenHash(tokenHash);
    expect(stored).toMatchObject({
      id: agentRunGatewayTokenId(runId),
      userId: setup.user.id,
      referenceId: `mcp-resource:${setup.agent.id}`,
      scopes: ["mcp"],
    });
    expect(stored?.expiresAt.getTime()).toBeGreaterThanOrEqual(
      launchedAt + 3600000,
    );
    expect(stored?.expiresAt.getTime()).toBeLessThan(Date.now() + 3600001);

    const validated = await validateMCPGatewayToken(setup.agent.id, token);
    expect(validated).toEqual({
      tokenId: agentRunGatewayTokenId(runId),
      teamId: null,
      isOrganizationToken: false,
      organizationId: setup.agent.organizationId,
      isUserToken: true,
      userId: setup.user.id,
    });

    // Cannot be used on any other Agent or MCP Gateway in the organization
    expect(await validateMCPGatewayToken(otherAgent.id, token)).toBeNull();

    // Expired token is rejected
    await OAuthAccessTokenModel.updateExpiresAtByTokenHash({
      tokenHash,
      expiresAt: new Date(Date.now() - 1),
    });
    expect(await validateMCPGatewayToken(setup.agent.id, token)).toBeNull();

    // Revoked token is deleted by runId
    await OAuthAccessTokenModel.updateExpiresAtByTokenHash({
      tokenHash,
      expiresAt: new Date(Date.now() + 3600000),
    });
    expect(await validateMCPGatewayToken(setup.agent.id, token)).not.toBeNull();
    await OAuthAccessTokenModel.deleteById(agentRunGatewayTokenId(runId));
    expect(await validateMCPGatewayToken(setup.agent.id, token)).toBeNull();
  });

  test("tells the client when Guardrails v2 governs the run", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const launch = () =>
      buildAgentRunLaunchSpec({
        limits: resolveAgentRunLimits({
          tiers: TIERS,
          runtime: runtime(setup.agent, "openai_responses"),
        }),
        runtime: {
          ...runtime(setup.agent, "openai_responses"),
          // The switch is the platform's to report, not the Agent's to fake.
          environment: [
            { key: "ARCHESTRA_AGENT_RUNTIME_OPENAPPA", value: "1" },
          ],
        },
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
    const previousOpenAppa = config.openappa.enabled;
    try {
      config.openappa.enabled = true;
      expect((await launch()).spec.env).not.toHaveProperty(
        "ARCHESTRA_AGENT_RUNTIME_OPENAPPA",
      );
      await GuardrailsDeploymentModel.setEnabled(true);
      expect((await launch()).spec.env.ARCHESTRA_AGENT_RUNTIME_OPENAPPA).toBe(
        "1",
      );
    } finally {
      config.openappa.enabled = previousOpenAppa;
    }
  });

  test("names the run by the id its page and the run tools use, on every turn", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const launch = (taskId: string, workspaceId?: string) =>
      buildAgentRunLaunchSpec({
        limits: resolveAgentRunLimits({
          tiers: TIERS,
          runtime: runtime(setup.agent, "openai_responses"),
        }),
        runtime: runtime(setup.agent, "openai_responses"),
        taskId,
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
        ...(workspaceId ? { workspaceId } : {}),
      });

    const firstTaskId = crypto.randomUUID();
    const first = await launch(firstTaskId);
    expect(first.spec.env).toMatchObject({
      ARCHESTRA_AGENT_RUNTIME_RUN_ID: firstTaskId,
      ARCHESTRA_AGENT_RUNTIME_RUN_URL: agentRunUrl(firstTaskId),
      ARCHESTRA_AGENT_RUNTIME_TASK_ID: firstTaskId,
    });

    // A follow-up is a new task in the workspace the first turn created.
    await AgentWorkspaceModel.create({
      id: firstTaskId,
      organizationId: setup.agent.organizationId,
      agentId: setup.agent.id,
      actorKind: "user",
      actorId: setup.user.id,
      backend: "kubernetes",
      runtimeScope: "agent-tests",
      workloadName: `agent-run-test-${firstTaskId.slice(0, 8)}`,
      state: "idle",
      lastTaskId: firstTaskId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const followUpTaskId = crypto.randomUUID();
    const followUp = await launch(followUpTaskId, firstTaskId);
    expect(followUp.spec.env).toMatchObject({
      ARCHESTRA_AGENT_RUNTIME_RUN_ID: firstTaskId,
      ARCHESTRA_AGENT_RUNTIME_RUN_URL: agentRunUrl(firstTaskId),
      ARCHESTRA_AGENT_RUNTIME_TASK_ID: followUpTaskId,
    });
  });

  test("tells the run its size and the largest tier it may move to, and offers it the larger warm pool", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    // A lite worker: M by default, may move its work up to L.
    const sized = {
      ...runtime(setup.agent, "openai_responses"),
      tier: "M" as const,
      maxTier: "L" as const,
    };
    const { spec } = await buildAgentRunLaunchSpec({
      limits: resolveAgentRunLimits({ runtime: sized, tiers: TIERS }),
      runtime: {
        ...sized,
        // Reserved: the Agent cannot claim another size. A toolchain thread
        // count is the Agent's to change.
        environment: [
          { key: "ARCHESTRA_AGENT_RUNTIME_MAX_TIER", value: "S" },
          { key: "ARCHESTRA_AGENT_RUNTIME_POD_CPUS", value: "64" },
          { key: "CARGO_BUILD_JOBS", value: "1" },
        ],
      },
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });
    expect(spec.env).toMatchObject({
      ARCHESTRA_AGENT_RUNTIME_TIER: "M",
      ARCHESTRA_AGENT_RUNTIME_MAX_TIER: "L",
      ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST: "4",
      ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_REQUEST: "8Gi",
      ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT: "16Gi",
      ARCHESTRA_AGENT_RUNTIME_POD_CPUS: "4",
      GOMAXPROCS: "4",
      RAYON_NUM_THREADS: "4",
      CARGO_BUILD_JOBS: "1",
      ARCHESTRA_AGENT_RUNTIME_SIZED_ENV: "GOMAXPROCS,RAYON_NUM_THREADS",
    });
    expect(spec.env).not.toHaveProperty(
      "ARCHESTRA_AGENT_RUNTIME_POD_CPU_LIMIT",
    );
    expect(spec.resources).toEqual({
      cpuRequest: "4",
      memoryRequest: "8Gi",
      memoryLimit: "16Gi",
    });
    expect(spec.warmTiers.map(({ tier }) => tier)).toEqual(["M", "L"]);
  });

  test("routes the Agent's selected model through its scoped model router", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
    makeAgentTool,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "gemini",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
    const loadTool = await ToolModel.findByName(TOOL_LOAD_SKILL_FULL_NAME);
    assert(loadTool);
    await makeAgentTool(setup.agent.id, loadTool.id);
    await SkillModel.createWithFiles({
      skill: {
        organizationId: setup.agent.organizationId,
        name: "release-review",
        description: "Evaluate changes against the release checklist.",
        content: "PRIVATE_INSTRUCTIONS_LOADED_ON_DEMAND",
        metadata: {},
        sourceType: "manual",
      },
      files: [],
      ...accessGrants("org"),
    });
    const systemPrompt = "Review the repository's release instructions.";
    await AgentModel.update(setup.agent.id, { systemPrompt });
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();

    const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: runtime(setup.agent, "openai_responses"),
      }),
      runtime: {
        ...runtime(setup.agent, "openai_responses"),
        ports: [3000, 9000, 3000],
        environment: [
          { key: "CUSTOM_SETTING", value: "preserved" },
          {
            key: "ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT",
            value: "stale instructions",
          },
          { key: "OPENAI_BASE_URL", value: "https://bypass.invalid" },
          { key: "ARCHESTRA_MCP_GATEWAY_TOKEN", value: "bypass-token" },
          { key: "ARCHESTRA_AGENT_RUNTIME_RUN_ID", value: "bypass-run" },
          {
            key: "ARCHESTRA_AGENT_RUNTIME_RUN_URL",
            value: "https://bypass.invalid/run",
          },
        ],
      },
      taskId,
      runId,
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Example AI",
      runMode: "one_shot",
      task: "Inspect the repository and report the result.",
    });

    expect(spec.env).toMatchObject({
      CUSTOM_SETTING: "preserved",
      ARCHESTRA_AGENT_RUNTIME_MODEL: "gemini:selected-model",
      ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL: "selected-model",
      ARCHESTRA_AGENT_RUNTIME_MODEL_PROVIDER: "gemini",
      ARCHESTRA_AGENT_RUNTIME_MODEL_OUTPUT_LENGTH: "16384",
      ARCHESTRA_AGENT_RUNTIME_RUN_ID: taskId,
      ARCHESTRA_AGENT_RUNTIME_RUN_URL: agentRunUrl(taskId),
      ARCHESTRA_LLM_PROXY_PROTOCOL: "openai_responses",
      ARCHESTRA_LLM_PROXY_URL: `https://platform.example.test/v1/unified-model/${setup.agent.id}`,
      OPENAI_BASE_URL: `https://platform.example.test/v1/unified-model/${setup.agent.id}`,
      ARCHESTRA_MCP_GATEWAY_URL: `https://platform.example.test/v1/mcp/${setup.agent.id}`,
      ARCHESTRA_AGENT_RUNTIME_BANNER:
        "Example AI\nSecure access to your AI tools",
    });
    expect(spec.env.ARCHESTRA_AGENT_RUNTIME_BANNER).not.toContain("⣾⣿");
    expect(spec.secretEnv.OPENAI_API_KEY).toMatch(/^arch_/);
    expect(spec.secretEnv.OPENAI_API_KEY).not.toBe("upstream-secret");
    expect(spec.env.OPENAI_BASE_URL).not.toBe("https://bypass.invalid");
    expect(spec.env).not.toHaveProperty("ARCHESTRA_MCP_GATEWAY_TOKEN");
    expect(spec.env).not.toHaveProperty(
      "ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT",
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      systemPrompt,
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).not.toContain(
      "stale instructions",
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      "Files under /home/node persist across this conversation's turns",
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      "ARCHESTRA_AGENT_RUNTIME_RUN_URL is this run's page",
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      "The user can forward ports 3000, 9000 from this workspace",
    );
    const fixedNote =
      "Scaling up this agent runtime instance is disabled: the runtime tier is fixed to M (4 CPU, 8 GiB (16 GiB limit), 20 GiB workspace). You cannot scale up this instance; do not attempt to start a run at a larger tier.";
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      fixedNote,
    );
    // The note sits after the volume sentence, in the part a served tier's
    // rebuild keeps as written.
    expect(spec.systemPromptParts?.afterVolume).toContain(fixedNote);
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toMatch(
      /The workspace volume is 20 GiB in all, including any Docker data\.[\s\S]*Scaling up this agent runtime instance is disabled/,
    );

    const sRunSpec = await buildAgentRunLaunchSpec({
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: runtime(setup.agent, "openai_responses"),
        requested: { tier: "S" },
      }),
      runtime: runtime(setup.agent, "openai_responses"),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Example AI",
      runMode: "one_shot",
    });
    expect(
      sRunSpec.spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT,
    ).toContain(
      "Scaling up this agent runtime instance is disabled: the runtime tier is fixed to S (2 CPU, 4 GiB (8 GiB limit), 20 GiB workspace). You cannot scale up this instance; do not attempt to start a run at a larger tier.",
    );

    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      'name="release-review"',
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).toContain(
      "Evaluate changes against the release checklist.",
    );
    expect(spec.secretEnv.ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT).not.toContain(
      "PRIVATE_INSTRUCTIONS_LOADED_ON_DEMAND",
    );

    assert(virtualApiKeyId);
    const virtualKey = await VirtualApiKeyModel.findById(virtualApiKeyId);
    expect(virtualKey?.scope).toBe("personal");
    expect(virtualKey?.authorId).toBe(setup.user.id);
  });

  test("routes a Gemini Vertex AI run through its keyless stored credential", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeAgent,
  }) => {
    config.llm.gemini.vertexAi.enabled = true;
    config.llm.gemini.vertexAi.project = "test-project";

    const organization = await makeOrganization();
    const user = await makeAdmin();
    await makeMember(user.id, organization.id, { role: "admin" });
    const providerKey = await LlmProviderApiKeyModel.create({
      organizationId: organization.id,
      secretId: null,
      name: "Vertex AI workload identity",
      provider: "gemini",
      scope: "org",
      userId: null,
      teamId: null,
      baseUrl: null,
      inferenceBaseUrl: null,
    });
    const model = await ModelModel.create({
      externalId: "gemini/keyless-model",
      provider: "gemini",
      modelId: "keyless-model",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
      model.id,
    ]);
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: user.id,
      agentType: "agent",
      modelId: model.id,
      llmApiKeyId: providerKey.id,
    });

    const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
      runtime: runtime(agent, "openai_responses"),
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: runtime(agent, "openai_responses"),
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: agent.id,
      actor: {
        id: user.id,
        kind: "user",
        organizationId: organization.id,
      },
      organizationId: organization.id,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    expect(spec.secretEnv.OPENAI_API_KEY).toMatch(/^arch_/);
    const providerVirtualKeys = await VirtualApiKeyModel.findByProviderApiKeyId(
      providerKey.id,
    );
    expect(providerVirtualKeys.map(({ id }) => id)).toContain(virtualApiKeyId);
  });

  test("uses organization-scoped access for a system run actor", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "gemini",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    await TeamTokenModel.create({
      organizationId: setup.agent.organizationId,
      isOrganizationToken: true,
      name: "Automation token",
    });

    const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
      runtime: runtime(setup.agent, "openai_responses"),
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: runtime(setup.agent, "openai_responses"),
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: "system",
        kind: "system",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
      task: "Process an incoming message.",
    });

    expect(spec.secretEnv.ARCHESTRA_MCP_GATEWAY_TOKEN).toEqual(
      expect.any(String),
    );
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    expect(config.enterpriseFeatures.fullWhiteLabeling).toBe(true);
    expect(spec.env.ARCHESTRA_AGENT_RUNTIME_BANNER).toBe(
      "Archestra\nSecure access to your AI tools",
    );
    // SPDX-SnippetEnd
    assert(virtualApiKeyId);
    const virtualKey = await VirtualApiKeyModel.findById(virtualApiKeyId);
    expect(virtualKey).toMatchObject({ scope: "org", authorId: null });
  });

  test("uses the Agent-scoped Anthropic endpoint for an Anthropic image", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });

    const { spec } = await buildAgentRunLaunchSpec({
      runtime: runtime(setup.agent, "anthropic"),
      limits: resolveAgentRunLimits({
        tiers: TIERS,
        runtime: runtime(setup.agent, "anthropic"),
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    expect(spec.env.ARCHESTRA_LLM_PROXY_URL).toBe(
      `https://platform.example.test/v1/anthropic/${setup.agent.id}`,
    );
    expect(spec.env.ARCHESTRA_AGENT_RUNTIME_MODEL).toBe("selected-model");
    expect(spec.env.ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL).toBe(
      "selected-model",
    );
    expect(spec.secretEnv.ANTHROPIC_API_KEY).toMatch(/^arch_/);
  });

  test("rejects an image protocol that cannot serve the selected provider", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "gemini",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });

    await expect(
      buildAgentRunLaunchSpec({
        runtime: runtime(setup.agent, "anthropic"),
        limits: resolveAgentRunLimits({
          tiers: TIERS,
          runtime: runtime(setup.agent, "anthropic"),
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("refuses a privileged Agent once the operator disables privileged runs", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const privileged = {
      ...runtime(setup.agent, "openai_chat"),
      privileged: true,
    };
    const launch = () =>
      buildAgentRunLaunchSpec({
        runtime: privileged,
        limits: resolveAgentRunLimits({ tiers: TIERS, runtime: privileged }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
    const previous = config.agentRuntime.allowPrivileged;
    try {
      // The Agent was saved while privileged runs were allowed.
      config.agentRuntime.allowPrivileged = true;
      expect((await launch()).spec.privileged).toBe(true);

      config.agentRuntime.allowPrivileged = false;
      const providerKeyId = setup.agent.llmApiKeyId as string;
      const keysBefore =
        await VirtualApiKeyModel.countByProviderApiKeyId(providerKeyId);
      await expect(launch()).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining("privileged"),
      });
      // Refused before anything was minted for the run.
      expect(
        await VirtualApiKeyModel.countByProviderApiKeyId(providerKeyId),
      ).toBe(keysBefore);
    } finally {
      config.agentRuntime.allowPrivileged = previous;
    }
  });

  test("a run lands on its Agent's node pool, then its Environment's, then the organization's, and a privileged run only where the pool allows", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const launch = (params: {
      privileged: boolean;
      environment?: { name: string; nodePool: string | null } | null;
      agentNodePool?: string;
    }) => {
      const agentRuntime = {
        ...runtime(setup.agent, "openai_chat"),
        privileged: params.privileged,
        runtimeNodePool: params.agentNodePool ?? null,
      };
      return buildAgentRunLaunchSpec({
        runtime: agentRuntime,
        limits: resolveAgentRunLimits({ tiers: TIERS, runtime: agentRuntime }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        environment: params.environment,
        organization: {
          agentRuntimeNodePool: "runtime",
          agentRuntimePrivilegedNodePool: "untrusted-docker",
        },
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
    };
    config.agentRuntime.allowPrivileged = true;
    config.orchestrator.kubernetes.nodePools = [
      {
        name: "runtime",
        nodeSelector: { pool: "runtime" },
        runtimeClassName: "kata-qemu",
        allowPrivileged: false,
      },
      {
        name: "untrusted",
        nodeSelector: { pool: "untrusted" },
        runtimeClassName: "gvisor",
        allowPrivileged: false,
      },
      {
        name: "untrusted-docker",
        nodeSelector: { pool: "untrusted-docker" },
        allowPrivileged: true,
      },
    ];

    // No Environment, or one without a node pool: the organization's.
    for (const environment of [null, { name: "Staging", nodePool: null }]) {
      const { spec } = await launch({ privileged: false, environment });
      expect(spec.nodeSelector).toEqual({ pool: "runtime" });
      expect(spec.runtimeClassName).toBe("kata-qemu");
      const privileged = await launch({ privileged: true, environment });
      expect(privileged.spec.nodeSelector).toEqual({
        pool: "untrusted-docker",
      });
    }

    // The Agent's own node pool wins over its Environment's.
    const onOwnPool = await launch({
      privileged: false,
      environment: { name: "Public", nodePool: "untrusted" },
      agentNodePool: "runtime",
    });
    expect(onOwnPool.spec.nodeSelector).toEqual({ pool: "runtime" });

    const onPool = await launch({
      privileged: false,
      environment: { name: "Public", nodePool: "untrusted" },
    });
    expect(onPool.spec.nodeSelector).toEqual({ pool: "untrusted" });
    expect(onPool.spec.runtimeClassName).toBe("gvisor");

    const privilegedAllowed = await launch({
      privileged: true,
      environment: { name: "Public Docker", nodePool: "untrusted-docker" },
    });
    expect(privilegedAllowed.spec.privileged).toBe(true);
    expect(privilegedAllowed.spec.nodeSelector).toEqual({
      pool: "untrusted-docker",
    });
    expect(privilegedAllowed.spec.runtimeClassName).toBeUndefined();

    const providerKeyId = setup.agent.llmApiKeyId as string;
    const keysBefore =
      await VirtualApiKeyModel.countByProviderApiKeyId(providerKeyId);
    await expect(
      launch({
        privileged: true,
        environment: { name: "Public", nodePool: "untrusted" },
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/"untrusted".*"Public"/),
    });
    // A pool the deployment no longer declares refuses every run there.
    await expect(
      launch({
        privileged: false,
        environment: { name: "Public", nodePool: "retired" },
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/"Public".*"retired"/),
    });
    // Both were refused before anything was minted for the run.
    expect(
      await VirtualApiKeyModel.countByProviderApiKeyId(providerKeyId),
    ).toBe(keysBefore);
  });

  test("rejects a Responses-only model for a Chat Completions image", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      modelId: "gpt-5.6-sol",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });

    await expect(
      buildAgentRunLaunchSpec({
        runtime: runtime(setup.agent, "openai_chat"),
        limits: resolveAgentRunLimits({
          tiers: TIERS,
          runtime: runtime(setup.agent, "openai_chat"),
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("requires the Responses API"),
    });
  });

  test("aliases a declared GitHub token for native gh clients", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "openai_responses");
    configuredRuntime.credentials = [
      {
        key: "GITHUB_TOKEN",
        scope: "per_user",
        label: "GitHub token",
        required: true,
      },
    ];
    await UserCredentialModel.upsert({
      organizationId: setup.agent.organizationId,
      userId: setup.user.id,
      agentId: setup.agent.id,
      key: "GITHUB_TOKEN",
      value: "github-token",
    });

    const { spec } = await buildAgentRunLaunchSpec({
      runtime: configuredRuntime,
      limits: resolveAgentRunLimits({
        runtime: configuredRuntime,
        tiers: TIERS,
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    expect(spec.secretEnv.GITHUB_TOKEN).toBe("github-token");
    expect(spec.secretEnv.GH_TOKEN).toBe("github-token");
    // A value typed for the agent names no hosts, so the agent holds it.
    expect(spec.hostCredentials).toBeUndefined();
  });

  test("keeps an SSH key credential out of everything the agent gets", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const owner = {
      organizationId: setup.agent.organizationId,
      userId: setup.user.id,
    };
    await createRuntimeCredentialDefinition({
      ...owner,
      definition: {
        key: "deploy-key",
        name: "Deploy key",
        kind: "ssh_key",
        allowPersonal: false,
        allowOrganization: true,
      } as Parameters<
        typeof createRuntimeCredentialDefinition
      >[0]["definition"],
    });
    await setRuntimeCredentialConnection({
      ...owner,
      credentialId: "deploy-key",
      scope: "organization",
      value: generateKeyPairSync("ed25519")
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
    });
    const configuredRuntime = runtime(setup.agent, "openai_responses");
    // The name that is also copied to GH_TOKEN.
    configuredRuntime.credentials = [
      {
        key: "GITHUB_TOKEN",
        scope: "shared",
        credentialId: "deploy-key",
        label: "Deploy key",
        required: true,
      },
    ];

    const { spec } = await buildAgentRunLaunchSpec({
      runtime: configuredRuntime,
      limits: resolveAgentRunLimits({
        runtime: configuredRuntime,
        tiers: TIERS,
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: { id: setup.user.id, kind: "user", ...owner },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    expect(spec.sshKeys).toEqual(["GITHUB_TOKEN"]);
    const { bundle, ...agent } = agentEnvironment({
      ...spec,
      egress: {
        image: "runtime-egress:test",
        upstream: config.agentRuntime.platformBaseUrl.replace(/\/+$/, ""),
      },
    } as Parameters<typeof agentEnvironment>[0]);
    expect(agent.secretEnv.GITHUB_TOKEN).toMatch(/^ssh-ed25519 \S+$/);
    expect(JSON.stringify(agent)).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(bundle?.sshKeys)).toContain("PRIVATE KEY");
    // A workspace without a sidecar gets no key at all.
    expect(() => agentEnvironment({ ...spec, egress: null })).toThrow(
      "Start a new run",
    );
  });

  test("keeps Archestra's own credentials over Agent credentials of the same name", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "openai",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "openai_responses");
    configuredRuntime.credentials = [
      "ARCHESTRA_VIRTUAL_KEY",
      "ARCHESTRA_MCP_GATEWAY_TOKEN",
    ].map((key) => ({
      key,
      scope: "per_user" as const,
      label: key,
      required: true,
    }));
    for (const key of ["ARCHESTRA_VIRTUAL_KEY", "ARCHESTRA_MCP_GATEWAY_TOKEN"])
      await UserCredentialModel.upsert({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
        agentId: setup.agent.id,
        key,
        value: "agent-supplied",
      });

    const { spec } = await buildAgentRunLaunchSpec({
      runtime: configuredRuntime,
      limits: resolveAgentRunLimits({
        runtime: configuredRuntime,
        tiers: TIERS,
      }),
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: setup.agent.id,
      actor: {
        id: setup.user.id,
        kind: "user",
        organizationId: setup.agent.organizationId,
      },
      organizationId: setup.agent.organizationId,
      runtimeScope: "agent-tests",
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      appName: "Archestra",
      runMode: "one_shot",
    });

    expect(spec.secretEnv.ARCHESTRA_VIRTUAL_KEY).toMatch(/^arch_/);
    expect(spec.secretEnv.ARCHESTRA_VIRTUAL_KEY).toBe(
      spec.secretEnv.OPENAI_API_KEY,
    );
    expect(spec.secretEnv.ARCHESTRA_MCP_GATEWAY_TOKEN).not.toBe(
      "agent-supplied",
    );
  });

  test.for([
    { vertexEnabled: false, model: undefined, expectedModel: "opus" },
    { vertexEnabled: true, model: "opus[1m]", expectedModel: "opus[1m]" },
    { vertexEnabled: false, model: "sonnet", expectedModel: "sonnet" },
    { vertexEnabled: false, model: "default", expectedModel: "default" },
  ])(
    "routes managed Claude subscription inference through a personal passthrough key (%j)",
    async (
      { vertexEnabled, model, expectedModel },
      {
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      },
    ) => {
      config.llm.anthropic.vertexAi.enabled = vertexEnabled;
      vi.mocked(claudeCodeAccountManager.requireConnection).mockResolvedValue(
        "managed-subscription-token",
      );
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        modelId: "claude-opus-4-8",
        contextLength: 1_000_000,
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      await storeClaudeSubscription({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
      });
      const configuredRuntime = runtime(setup.agent, "anthropic");
      configuredRuntime.command = ["archestra-claude-code"];
      configuredRuntime.environment = [
        {
          key: "ANTHROPIC_CUSTOM_HEADERS",
          value: "X-Archestra-Run-Id: bypass",
        },
      ];
      configuredRuntime.claudeCode = {
        authentication: "subscription",
        model,
      };
      configuredRuntime.credentials = [
        {
          key: "CLAUDE_CODE_OAUTH_TOKEN",
          scope: "per_user",
          label: "Claude Code subscription token",
          required: false,
        },
      ];
      await UserCredentialModel.upsert({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
        agentId: setup.agent.id,
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "claude-subscription-token",
      });
      const taskId = crypto.randomUUID();
      const runId = crypto.randomUUID();

      const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId,
        runId,
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });

      expect(spec.secretEnv.ARCHESTRA_VIRTUAL_KEY).toMatch(/^arch_/);
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe(
        spec.secretEnv.ARCHESTRA_VIRTUAL_KEY,
      );
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).not.toBe(
        "managed-subscription-token",
      );
      expect(JSON.stringify(spec)).not.toContain("managed-subscription-token");
      expect(JSON.stringify(spec)).not.toContain("claude-subscription-token");
      expect(spec.secretEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(spec.secretEnv).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      expect(spec.secretEnv).not.toHaveProperty("OPENAI_API_KEY");
      expect(spec.env.ANTHROPIC_BASE_URL).toBe(
        `https://platform.example.test/v1/anthropic/${setup.agent.id}`,
      );
      expect(spec.env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toContain(
        `X-Archestra-Virtual-Key: ${spec.secretEnv.ARCHESTRA_VIRTUAL_KEY}`,
      );
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toContain(
        `X-Archestra-Run-Id: ${taskId}`,
      );
      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL).toBe(expectedModel);
      expect(spec.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(spec.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_RUN_ID).toBe(taskId);

      expect(virtualApiKeyId).toBeTruthy();
      expect(
        await VirtualApiKeyModel.validateToken(
          spec.secretEnv.ARCHESTRA_VIRTUAL_KEY,
        ),
      ).toMatchObject({
        virtualKey: {
          id: virtualApiKeyId,
          keyType: "passthrough",
          scope: "personal",
          authorId: setup.user.id,
        },
      });
      expect(claudeCodeAccountManager.requireConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: setup.user.id,
          runtime: configuredRuntime,
        }),
      );

      const secondLaunch = await buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
      expect(secondLaunch.virtualApiKeyId).not.toBe(virtualApiKeyId);
      expect(secondLaunch.spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe(
        secondLaunch.spec.secretEnv.ARCHESTRA_VIRTUAL_KEY,
      );
      expect(secondLaunch.spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).not.toBe(
        spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN,
      );
    },
  );

  test.for([false, true])(
    "runs Claude Code on Bedrock with a provider key (subscription connected: %s)",
    async (
      connected,
      {
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      },
    ) => {
      const setup = await makeConfiguredAgent({
        provider: "bedrock",
        modelId: "us.anthropic.claude-sonnet-4-6",
        contextLength: 1_000_000,
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = runtime(setup.agent, "anthropic");
      configuredRuntime.command = ["archestra-claude-code"];
      configuredRuntime.credentials = [
        {
          key: "CLAUDE_CODE_OAUTH_TOKEN",
          scope: "per_user",
          label: "Claude subscription",
          required: true,
        },
      ];
      configuredRuntime.environment = [
        { key: "ANTHROPIC_BEDROCK_BASE_URL", value: "https://bypass.invalid" },
        { key: "AWS_BEARER_TOKEN_BEDROCK", value: "bypass-token" },
        { key: "CLAUDE_CODE_USE_BEDROCK", value: "0" },
        { key: "CLAUDE_CODE_SKIP_BEDROCK_AUTH", value: "1" },
      ];
      if (connected)
        await UserCredentialModel.upsert({
          organizationId: setup.agent.organizationId,
          userId: setup.user.id,
          agentId: setup.agent.id,
          key: "CLAUDE_CODE_OAUTH_TOKEN",
          value: "unused-subscription-token",
        });
      const preflight = await preflightAgentRuntimeCredentials({
        runtime: configuredRuntime,
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
      });
      expect(preflight).toEqual({
        configured: [],
        missing: [],
        misconfigured: [],
      });
      const taskId = crypto.randomUUID();
      const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId,
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
      expect(spec.env).toMatchObject({
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_BEDROCK_BASE_URL: `https://platform.example.test/v1/bedrock/${setup.agent.id}`,
        ARCHESTRA_LLM_PROXY_URL: `https://platform.example.test/v1/bedrock/${setup.agent.id}`,
        ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL: "us.anthropic.claude-sonnet-4-6",
      });
      expect(spec.env).not.toHaveProperty("AWS_BEARER_TOKEN_BEDROCK");
      expect(spec.env).not.toHaveProperty("CLAUDE_CODE_SKIP_BEDROCK_AUTH");
      expect(spec.secretEnv.AWS_BEARER_TOKEN_BEDROCK).toBe(
        spec.secretEnv.ARCHESTRA_VIRTUAL_KEY,
      );
      expect(spec.secretEnv.AWS_BEARER_TOKEN_BEDROCK).toMatch(/^arch_/);
      expect(spec.secretEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(spec.secretEnv).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      // Only a run on the Anthropic API is asked for the one-hour cache.
      expect(spec.env).not.toHaveProperty("ENABLE_PROMPT_CACHING_1H");
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toContain(
        `X-Archestra-Run-Id: ${taskId}`,
      );
      assert(virtualApiKeyId);
      const key = await VirtualApiKeyModel.findById(virtualApiKeyId);
      expect(key).toMatchObject({
        keyType: "standard",
        scope: "personal",
        authorId: setup.user.id,
      });
      expect(
        await VirtualApiKeyModel.getProviderApiKeys(virtualApiKeyId),
      ).toEqual([
        expect.objectContaining({
          provider: "bedrock",
          providerApiKeyId: setup.agent.llmApiKeyId,
        }),
      ]);
    },
  );

  test.for([false, true])(
    "runs Claude Code on Vertex without a subscription (connected: %s)",
    async (
      connected,
      {
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      },
    ) => {
      config.llm.anthropic.vertexAi.enabled = true;
      config.llm.anthropic.vertexAi.project = "test-project";
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        contextLength: 1_000_000,
        apiKey: "",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = runtime(setup.agent, "anthropic");
      configuredRuntime.command = ["archestra-claude-code"];
      configuredRuntime.credentials = [
        {
          key: "CLAUDE_CODE_OAUTH_TOKEN",
          scope: "per_user",
          label: "Claude subscription",
          required: true,
        },
      ];
      if (connected)
        await UserCredentialModel.upsert({
          organizationId: setup.agent.organizationId,
          userId: setup.user.id,
          agentId: setup.agent.id,
          key: "CLAUDE_CODE_OAUTH_TOKEN",
          value: "unused-subscription-token",
        });
      await expect(
        preflightAgentRuntimeCredentials({
          runtime: configuredRuntime,
          organizationId: setup.agent.organizationId,
          userId: setup.user.id,
        }),
      ).resolves.toEqual({ configured: [], missing: [], misconfigured: [] });
      const taskId = crypto.randomUUID();
      const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId,
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      });
      expect(spec.env).toMatchObject({
        ANTHROPIC_BASE_URL: `https://platform.example.test/v1/anthropic/${setup.agent.id}`,
        ARCHESTRA_LLM_PROXY_URL: `https://platform.example.test/v1/anthropic/${setup.agent.id}`,
        ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL: "claude-sonnet-4-6",
      });
      expect(spec.env).not.toHaveProperty("CLAUDE_CODE_USE_BEDROCK");
      expect(spec.env).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
      expect(spec.secretEnv.ANTHROPIC_AUTH_TOKEN).toBe(
        spec.secretEnv.ARCHESTRA_VIRTUAL_KEY,
      );
      expect(spec.secretEnv.ANTHROPIC_AUTH_TOKEN).toMatch(/^arch_/);
      expect(spec.secretEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toContain(
        `X-Archestra-Run-Id: ${taskId}`,
      );
      assert(virtualApiKeyId);
      expect(await VirtualApiKeyModel.findById(virtualApiKeyId)).toMatchObject({
        keyType: "standard",
        scope: "personal",
        authorId: setup.user.id,
      });
      expect(
        await VirtualApiKeyModel.getProviderApiKeys(virtualApiKeyId),
      ).toEqual([
        expect.objectContaining({
          provider: "anthropic",
          providerApiKeyId: setup.agent.llmApiKeyId,
        }),
      ]);
    },
  );

  // Held to each person's own subscription: saved before people could
  // choose its account, or locked to subscriptions since.
  for (const accountLock of [OWN_ACCOUNT_ONLY, "subscription"] as const) {
    test(`never falls back to Anthropic API billing for Claude Code (account lock: ${accountLock})`, async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = runtime(setup.agent, "anthropic");
      configuredRuntime.command = ["archestra-claude-code"];
      configuredRuntime.accountLock = accountLock;

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "AGENT_RUNTIME_CREDENTIALS_REQUIRED",
        agentId: setup.agent.id,
        missing: [{ key: "CLAUDE_CODE_ACCOUNT", label: "Claude Code account" }],
      });
    });
  }

  test("where each person chooses, Claude Code runs on the agent's API key for someone who never connected Claude", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "anthropic");
    configuredRuntime.command = ["archestra-claude-code"];

    const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec(
      launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
    );

    assert(virtualApiKeyId && setup.agent.llmApiKeyId);
    expect(
      (await VirtualApiKeyModel.getProviderApiKeys(virtualApiKeyId)).map(
        (entry) => entry.providerApiKeyId,
      ),
    ).toEqual([setup.agent.llmApiKeyId]);
    expect(spec.env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH).toBeUndefined();
    expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(claudeCodeAccountManager.requireConnection).not.toHaveBeenCalled();
    expect(spec.env.ENABLE_PROMPT_CACHING_1H).toBe("1");
  });

  test("leaves the prompt cache lifetime of a provider-billed Claude Code run to the Agent's own environment", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "anthropic");
    configuredRuntime.command = ["archestra-claude-code"];
    configuredRuntime.environment = [
      { key: "ENABLE_PROMPT_CACHING_1H", value: "0" },
      { key: "FORCE_PROMPT_CACHING_5M", value: "1" },
    ];

    const { spec } = await buildAgentRunLaunchSpec(
      launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
    );

    expect(spec.env.ENABLE_PROMPT_CACHING_1H).toBe("0");
    expect(spec.env.FORCE_PROMPT_CACHING_5M).toBe("1");
  });

  for (const { scenario, modelId, linked, authRejected, expectedStatus } of [
    {
      scenario: "stale catalog",
      modelId: "gpt-6-astra",
      linked: false,
      authRejected: false,
      expectedStatus: null,
    },
    {
      scenario: "current catalog",
      modelId: "gpt-6-astra",
      linked: true,
      authRejected: false,
      expectedStatus: null,
    },
    {
      scenario: "unsupported model",
      modelId: "unsupported-codex-model",
      linked: false,
      authRejected: false,
      expectedStatus: 409,
    },
    {
      scenario: "expired connection",
      modelId: "gpt-6-astra",
      linked: false,
      authRejected: true,
      expectedStatus: 401,
    },
  ]) {
    test(`checks the acting user's Codex model before launch: ${scenario}`, async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "openai",
        modelId,
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const subscriptionSecret = await makeSecret({
        secret: {
          apiKey: encodeOpenAiCodexCredential({
            refreshToken: "test-refresh-token",
            accountId: "test-account",
          }),
        },
      });
      const subscriptionKey = await makeLlmProviderApiKey(
        setup.agent.organizationId,
        subscriptionSecret.id,
        {
          provider: "openai",
          userId: setup.user.id,
        },
      );
      // The agent's key knows Astra, but this user's older subscription does not.
      const olderModel = await ModelModel.create({
        externalId: "openai/gpt-5.6-sol",
        provider: "openai",
        modelId: "gpt-5.6-sol",
        inputModalities: ["text"],
        outputModalities: ["text"],
        lastSyncedAt: new Date(),
      });
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
        subscriptionKey.id,
        [olderModel.id],
      );
      if (linked) {
        assert(setup.agent.modelId);
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
          subscriptionKey.id,
          [setup.agent.modelId],
        );
      }
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/oauth/token")) {
            if (authRejected)
              return Response.json({ error: "invalid_grant" }, { status: 400 });
            return Response.json({
              access_token: "test-access-token",
              expires_in: 3600,
            });
          }
          if (url === "https://models.dev/api.json") return Response.json({});
          if (new URL(url).pathname === "/backend-api/codex/models") {
            return Response.json({
              models: [
                {
                  slug: "gpt-6-astra",
                  display_name: "GPT-6 Astra",
                  visibility: "list",
                  priority: 0,
                },
              ],
            });
          }
          throw new Error(`Unexpected request: ${url}`);
        }),
      );
      const configuredRuntime = runtime(setup.agent, "openai_responses");
      configuredRuntime.command = ["archestra-codex"];

      const launch = buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "interactive",
      });

      if (expectedStatus) {
        await expect(launch).rejects.toMatchObject({
          statusCode: expectedStatus,
        });
        expect(
          await VirtualApiKeyModel.findByProviderApiKeyId(subscriptionKey.id),
        ).toEqual([]);
        return;
      }
      const { spec, virtualApiKeyId } = await launch;
      if (linked) expect(fetch).not.toHaveBeenCalled();
      await expect(
        resolveModelRoute({
          requestedModel: spec.env.ARCHESTRA_AGENT_RUNTIME_NATIVE_MODEL,
          allowedProviders: new Set(["openai"]),
          allowedApiKeyIds: [subscriptionKey.id],
        }),
      ).resolves.toMatchObject({ provider: "openai", modelId: "gpt-6-astra" });

      const subscriptionVirtualKeys =
        await VirtualApiKeyModel.findByProviderApiKeyId(subscriptionKey.id);
      expect(subscriptionVirtualKeys.map(({ id }) => id)).toContain(
        virtualApiKeyId,
      );
    });
  }

  for (const command of [
    ["archestra-codex"],
    ["archestra-codex-runtime"],
  ] as const) {
    // Held to each person's own ChatGPT subscription: saved before people
    // could choose its account, or locked to subscriptions since.
    for (const { accountLock, refusedWith } of [
      { accountLock: OWN_ACCOUNT_ONLY, refusedWith: "never falls back" },
      {
        accountLock: "subscription",
        refusedWith: "locked to each person's own subscription",
      },
    ] as const) {
      test(`never falls back to an OpenAI API key for Codex (${command[0]}, account lock: ${accountLock})`, async ({
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      }) => {
        const setup = await makeConfiguredAgent({
          provider: "openai",
          makeOrganization,
          makeAdmin,
          makeMember,
          makeSecret,
          makeLlmProviderApiKey,
          makeAgent,
        });
        const configuredRuntime = runtime(setup.agent, "openai_responses");
        configuredRuntime.command = [...command];
        configuredRuntime.accountLock = accountLock;

        const refused = await buildAgentRunLaunchSpec(
          launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
        ).catch((error) => error);

        expect(refused).toMatchObject({
          statusCode: 409,
          message: expect.stringContaining(refusedWith),
        });
        expect(refused.message).toMatch(/^Connect your own ChatGPT/);
      });
    }

    test(`where each person chooses, Codex runs on the agent's API key for someone who never connected ChatGPT (${command[0]})`, async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "openai",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = runtime(setup.agent, "openai_responses");
      configuredRuntime.command = [...command];

      const { virtualApiKeyId } = await buildAgentRunLaunchSpec(
        launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      );

      assert(virtualApiKeyId && setup.agent.llmApiKeyId);
      expect(
        (await VirtualApiKeyModel.getProviderApiKeys(virtualApiKeyId)).map(
          (entry) => entry.providerApiKeyId,
        ),
      ).toEqual([setup.agent.llmApiKeyId]);
    });
  }

  describe("a custom image that declares Claude Code", () => {
    test("runs on the acting person's connected Claude subscription", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      vi.mocked(claudeCodeAccountManager.requireConnection).mockResolvedValue(
        "connected",
      );
      await storeClaudeSubscription({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
      });
      const configuredRuntime = customClaudeRuntime(setup.agent, {
        authentication: "subscription",
      });

      const { spec } = await buildAgentRunLaunchSpec(
        launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      );

      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH).toBe("subscription");
      expect(spec.env.ANTHROPIC_BASE_URL).toBe(
        `https://platform.example.test/v1/anthropic/${setup.agent.id}`,
      );
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^arch_/);
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toContain(
        `X-Archestra-Virtual-Key: ${spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN}`,
      );
      expect(spec.secretEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(spec.secretEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      // Claude Code picks the one-hour lifetime by itself on a subscription.
      expect(spec.env).not.toHaveProperty("ENABLE_PROMPT_CACHING_1H");
    });

    test("ignores a declared subscription token and refuses it where nothing replaces it", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      vi.mocked(claudeCodeAccountManager.requireConnection).mockResolvedValue(
        "connected",
      );
      await storeClaudeSubscription({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
      });
      await UserCredentialModel.upsert({
        organizationId: setup.agent.organizationId,
        userId: setup.user.id,
        agentId: setup.agent.id,
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "pasted-subscription-token",
      });
      const withPastedToken = (
        authentication: "provider" | "subscription",
      ) => ({
        ...customClaudeRuntime(setup.agent, { authentication }),
        credentials: [
          {
            key: "CLAUDE_CODE_OAUTH_TOKEN",
            scope: "per_user" as const,
            label: "Claude Code subscription token",
            required: false,
          },
        ],
      });

      const { spec } = await buildAgentRunLaunchSpec(
        launchParams({
          setup,
          runtime: withPastedToken("subscription"),
          actor: "user",
        }),
      );
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^arch_/);
      expect(JSON.stringify(spec)).not.toContain("pasted-subscription-token");

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({
            setup,
            runtime: withPastedToken("provider"),
            actor: "user",
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining(
          "Remove the CLAUDE_CODE_OAUTH_TOKEN credential from this runtime",
        ),
      });
    });

    test("locked to each person's own subscription, asks the person to connect a Claude account first", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = {
        ...customClaudeRuntime(setup.agent, { authentication: "subscription" }),
        accountLock: "subscription" as const,
      };

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "AGENT_RUNTIME_CREDENTIALS_REQUIRED",
        missing: [{ key: "CLAUDE_CODE_ACCOUNT" }],
      });
    });

    test("where each person chooses, runs on the agent's API key for someone who never connected Claude", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = customClaudeRuntime(setup.agent, {
        authentication: "subscription",
      });

      const { spec, virtualApiKeyId } = await buildAgentRunLaunchSpec(
        launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      );

      assert(virtualApiKeyId && setup.agent.llmApiKeyId);
      expect(
        (await VirtualApiKeyModel.getProviderApiKeys(virtualApiKeyId)).map(
          (entry) => entry.providerApiKeyId,
        ),
      ).toEqual([setup.agent.llmApiKeyId]);
      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH).toBeUndefined();
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    });

    test("needs a run acting as a signed-in person", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = customClaudeRuntime(setup.agent, {
        authentication: "subscription",
      });

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({ setup, runtime: configuredRuntime, actor: "system" }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("signed-in user"),
      });
    });

    test("bills the agent's provider key when set to provider authentication", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = customClaudeRuntime(setup.agent, {
        authentication: "provider",
      });

      const { spec } = await buildAgentRunLaunchSpec(
        launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      );

      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH).toBeUndefined();
      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_MODEL).toBe("selected-model");
      expect(spec.secretEnv.ANTHROPIC_API_KEY).toMatch(/^arch_/);
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(spec.env.ENABLE_PROMPT_CACHING_1H).toBe("1");
    });

    test("stays on the provider path when the image declares no Claude Code settings", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const configuredRuntime = runtime(setup.agent, "anthropic");
      configuredRuntime.command = ["custom-agent"];

      const { spec } = await buildAgentRunLaunchSpec(
        launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      );

      expect(spec.env.ARCHESTRA_AGENT_RUNTIME_CLAUDE_AUTH).toBeUndefined();
      expect(spec.secretEnv.ANTHROPIC_API_KEY).toMatch(/^arch_/);
      expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(spec.secretEnv.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
      expect(spec.env).not.toHaveProperty("ENABLE_PROMPT_CACHING_1H");
    });
  });

  test("reports the optional personal credentials the run starts without", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "anthropic");
    configuredRuntime.credentials = [
      {
        key: "GITHUB_TOKEN",
        scope: "per_user",
        label: "GitHub token",
        required: false,
      },
      {
        key: "LINEAR_TOKEN",
        scope: "per_user",
        label: "Linear token",
        required: false,
      },
      {
        key: "SENTRY_TOKEN",
        scope: "per_user",
        label: "Sentry token",
        required: false,
      },
    ];
    await UserCredentialModel.upsert({
      organizationId: setup.agent.organizationId,
      userId: setup.user.id,
      agentId: setup.agent.id,
      key: "LINEAR_TOKEN",
      value: "linear-token",
    });

    const { spec, unavailableCredentials } = await buildAgentRunLaunchSpec({
      ...launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
      // A value handed over for this run is one the run has.
      ephemeralCredentials: { SENTRY_TOKEN: "sentry-token" },
    });

    expect(spec.secretEnv.GITHUB_TOKEN).toBeUndefined();
    expect(unavailableCredentials).toEqual([
      { key: "GITHUB_TOKEN", label: "GitHub token" },
    ]);
  });

  test("does not report a credential the runtime gets through its alias or the Agent's environment", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "anthropic");
    configuredRuntime.environment = [
      { key: "DOCS_TOKEN", value: "docs" },
      // An empty value gives the runtime nothing to use.
      { key: "WIKI_TOKEN", value: "" },
    ];
    configuredRuntime.credentials = [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "DOCS_TOKEN",
      "WIKI_TOKEN",
    ].map((key) => ({
      key,
      scope: "per_user" as const,
      label: key,
      required: false,
    }));
    await UserCredentialModel.upsert({
      organizationId: setup.agent.organizationId,
      userId: setup.user.id,
      agentId: setup.agent.id,
      key: "GITHUB_TOKEN",
      value: "github-token",
    });

    const { unavailableCredentials } = await buildAgentRunLaunchSpec(
      launchParams({ setup, runtime: configuredRuntime, actor: "user" }),
    );

    expect(unavailableCredentials).toEqual([
      { key: "WIKI_TOKEN", label: "WIKI_TOKEN" },
    ]);
  });

  test("does not inject a Claude subscription token into a custom runtime", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
    makeAgent,
  }) => {
    const setup = await makeConfiguredAgent({
      provider: "anthropic",
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    });
    const configuredRuntime = runtime(setup.agent, "anthropic");
    configuredRuntime.command = ["custom-agent"];
    configuredRuntime.credentials = [
      {
        key: "CLAUDE_CODE_OAUTH_TOKEN",
        scope: "per_user",
        label: "Claude Code subscription token",
        required: false,
      },
    ];
    await UserCredentialModel.upsert({
      organizationId: setup.agent.organizationId,
      userId: setup.user.id,
      agentId: setup.agent.id,
      key: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "claude-subscription-token",
    });

    await expect(
      buildAgentRunLaunchSpec({
        runtime: configuredRuntime,
        limits: resolveAgentRunLimits({
          runtime: configuredRuntime,
          tiers: TIERS,
        }),
        taskId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentId: setup.agent.id,
        actor: {
          id: setup.user.id,
          kind: "user",
          organizationId: setup.agent.organizationId,
        },
        organizationId: setup.agent.organizationId,
        runtimeScope: "agent-tests",
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        appName: "Archestra",
        runMode: "one_shot",
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(
        "Remove the CLAUDE_CODE_OAUTH_TOKEN credential",
      ),
    });
  });

  describe("an agent on a model pool", () => {
    /** The agent's own key and model as the first member of a new pool. */
    const poolOn = async (
      agent: Agent,
      modelId = "selected-model",
      others: Array<{ providerApiKeyId: string; modelId: string }> = [],
    ) => {
      assert(agent.llmApiKeyId);
      const pool = await ModelPoolModel.create({
        organizationId: agent.organizationId,
        input: {
          name: `pool-${crypto.randomUUID()}`,
          members: [
            {
              providerApiKeyId: agent.llmApiKeyId,
              modelId,
              priority: 1,
              weight: 1,
              enabled: true,
            },
            ...others.map((member, index) => ({
              ...member,
              priority: index + 2,
              weight: 1,
              enabled: true,
            })),
          ],
        },
      });
      await AgentModel.update(agent.id, { modelPoolId: pool.id });
      return pool;
    };

    test("binds the run's key to the pool, and no key of an agent without one", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const launch = async () => {
        const { virtualApiKeyId } = await buildAgentRunLaunchSpec(
          launchParams({
            setup,
            runtime: runtime(setup.agent, "anthropic"),
            actor: "user",
          }),
        );
        assert(virtualApiKeyId);
        return VirtualApiKeyModel.findById(virtualApiKeyId);
      };

      expect(await launch()).toMatchObject({
        modelPoolId: null,
        modelPoolModel: null,
      });

      const pool = await poolOn(setup.agent);

      expect(await launch()).toMatchObject({
        modelPoolId: pool.id,
        modelPoolModel: "anthropic:selected-model",
      });
    });

    test("refuses the run once the pool holds a model the agent's runtime cannot run", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      const openAiKey = await makeLlmProviderApiKey(
        setup.agent.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-openai-test" } })).id,
        { provider: "openai" },
      );
      const pool = await poolOn(setup.agent, "selected-model", [
        { providerApiKeyId: openAiKey.id, modelId: "gpt-5.4" },
      ]);

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({
            setup,
            runtime: runtime(setup.agent, "anthropic"),
            actor: "user",
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: `This agent's runtime cannot run every model in the pool "${pool.name}": gpt-5.4 (OpenAI). Someone who can edit the agent must choose another pool, or a single model.`,
      });
    });

    test("refuses the run once the pool no longer holds the model the agent starts on", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      await poolOn(setup.agent, "another-model");

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({
            setup,
            runtime: runtime(setup.agent, "anthropic"),
            actor: "user",
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining(
          "model pool no longer includes the model the agent starts on",
        ),
      });
    });

    test("refuses a run that would start on another model than the one its pool starts on", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      // A model the agent's key does not serve: its runs fall back to one the
      // key does serve, which the pool does not start on.
      const unserved = await ModelModel.create({
        externalId: "anthropic/unserved-model",
        provider: "anthropic",
        modelId: "unserved-model",
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportsToolCalling: true,
        lastSyncedAt: new Date(),
      });
      await poolOn(setup.agent, "unserved-model");
      await AgentModel.update(setup.agent.id, { modelId: unserved.id });

      await expect(
        buildAgentRunLaunchSpec(
          launchParams({
            setup,
            runtime: runtime(setup.agent, "anthropic"),
            actor: "user",
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message:
          "This run can't start on the API key and model this agent's model pool starts on. Someone who can edit the agent must choose the pool again.",
      });
    });

    test("leaves a run on the connection its runtime sets off the pool", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      await poolOn(setup.agent, "claude-sonnet-4-6");
      assert(setup.agent.modelId);
      const runtimeKey = await makeLlmProviderApiKey(
        setup.agent.organizationId,
        (await makeSecret({ secret: { apiKey: "runtime-secret" } })).id,
        { provider: "anthropic" },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(runtimeKey.id, [
        setup.agent.modelId,
      ]);
      await AgentRuntimeTemplateModel.saveSettings({
        organizationId: setup.agent.organizationId,
        settings: {
          revision: 0,
          templates: [],
          builtIns: {
            "claude-code": {
              settings: {
                accounts: { kind: "key", llmApiKeyId: runtimeKey.id },
              },
            },
          },
        },
        popularAgentOverrides: null,
      });

      const { virtualApiKeyId, boundLlm } = await buildAgentRunLaunchSpec(
        launchParams({
          setup,
          runtime: {
            ...runtime(setup.agent, "anthropic"),
            command: ["archestra-claude-code"],
          },
          actor: "user",
        }),
      );

      assert(virtualApiKeyId);
      expect(boundLlm).toMatchObject({ llmApiKeyId: runtimeKey.id });
      expect(await VirtualApiKeyModel.findById(virtualApiKeyId)).toMatchObject({
        modelPoolId: null,
      });
    });

    test("leaves a run on the account its person chose off the pool", async ({
      makeOrganization,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeAgent,
    }) => {
      const setup = await makeConfiguredAgent({
        provider: "anthropic",
        makeOrganization,
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
        makeAgent,
      });
      await poolOn(setup.agent);
      // The same connection and model as the agent's, picked by the person.
      await AgentRuntimeUserAccountModel.upsert({
        agentId: setup.agent.id,
        userId: setup.user.id,
        authentication: "provider",
        llmApiKeyId: setup.agent.llmApiKeyId,
        modelId: setup.agent.modelId,
      });

      const { virtualApiKeyId } = await buildAgentRunLaunchSpec(
        launchParams({
          setup,
          runtime: runtime(setup.agent, "anthropic"),
          actor: "user",
        }),
      );

      assert(virtualApiKeyId);
      expect(await VirtualApiKeyModel.findById(virtualApiKeyId)).toMatchObject({
        modelPoolId: null,
      });
    });
  });
});

async function makeConfiguredAgent(params: {
  apiKey?: string;
  provider: SupportedProvider;
  modelId?: string;
  contextLength?: number;
  makeOrganization: () => Promise<{ id: string }>;
  makeAdmin: () => Promise<User>;
  makeMember: (
    userId: string,
    organizationId: string,
    overrides: { role: "admin" },
  ) => Promise<unknown>;
  makeSecret: (overrides: {
    secret: Record<string, unknown>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string,
    overrides: { provider: SupportedProvider },
  ) => Promise<{ id: string }>;
  makeAgent: (overrides: {
    organizationId: string;
    authorId: string;
    agentType: "agent";
    modelId: string;
    llmApiKeyId: string;
  }) => Promise<Agent>;
}): Promise<{ agent: Agent; user: User }> {
  const organization = await params.makeOrganization();
  const user = await params.makeAdmin();
  await params.makeMember(user.id, organization.id, { role: "admin" });
  const secret = await params.makeSecret({
    secret: { apiKey: params.apiKey ?? "upstream-secret" },
  });
  const providerKey = await params.makeLlmProviderApiKey(
    organization.id,
    secret.id,
    { provider: params.provider },
  );
  const modelId = params.modelId ?? "selected-model";
  const model = await ModelModel.create({
    externalId: `${params.provider}/${modelId}`,
    provider: params.provider,
    modelId,
    inputModalities: ["text"],
    outputModalities: ["text"],
    contextLength: params.contextLength,
    outputLength: 16_384,
    supportsToolCalling: true,
    lastSyncedAt: new Date(),
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
    model.id,
  ]);
  const agent = await params.makeAgent({
    organizationId: organization.id,
    authorId: user.id,
    agentType: "agent",
    modelId: model.id,
    llmApiKeyId: providerKey.id,
  });
  return { agent, user };
}

function runtime(
  agent: Agent,
  inferenceProtocol: ResolvedAgentRuntime["inferenceProtocol"],
): ResolvedAgentRuntime {
  return {
    agentId: agent.id,
    accountLock: null,
    organizationId: agent.organizationId,
    environmentId: null,
    secretId: null,
    image: "agent-image:dev",
    command: null,
    inferenceProtocol,
    backend: "kubernetes",
    steerMode: "pipe",
    privileged: false,
    environment: null,
    credentials: null,
    ttlHours: null,
    maxCostUsd: null,
    idleTimeoutMinutes: null,
  };
}

function customClaudeRuntime(
  agent: Agent,
  claudeCode: NonNullable<ResolvedAgentRuntime["claudeCode"]>,
): ResolvedAgentRuntime {
  return {
    ...runtime(agent, "anthropic"),
    command: ["custom-agent"],
    claudeCode,
  };
}

function launchParams(params: {
  setup: { agent: Agent; user: User };
  runtime: ResolvedAgentRuntime;
  actor: "user" | "system";
}): Parameters<typeof buildAgentRunLaunchSpec>[0] {
  const { agent, user } = params.setup;
  return {
    runtime: params.runtime,
    limits: resolveAgentRunLimits({ runtime: params.runtime, tiers: TIERS }),
    taskId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    agentId: agent.id,
    actor:
      params.actor === "user"
        ? { id: user.id, kind: "user", organizationId: agent.organizationId }
        : {
            id: "system",
            kind: "system",
            organizationId: agent.organizationId,
          },
    organizationId: agent.organizationId,
    runtimeScope: "agent-tests",
    effectiveNetworkPolicy: { source: "built_in", policy: null },
    appName: "Archestra",
    runMode: "one_shot",
  };
}
