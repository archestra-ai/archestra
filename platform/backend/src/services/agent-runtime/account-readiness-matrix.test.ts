import type { SupportedProvider } from "@archestra/shared";
import { OrganizationModel, SecretModel } from "@/models";
import { makeKeyWithModel } from "@/routes/agent-runtime/agent-runtime-account.test-helpers";
import { encodeGithubAppReference } from "@/services/github-app-copilot-token";
import { afterEach, beforeEach, describe, expect, test, vi } from "@/test";
import {
  type Agent,
  OWN_ACCOUNT_ONLY,
  type ResolvedAgentRuntime,
} from "@/types";
import { kubernetesAgentRuntimeBackendDriver } from "./backends/kubernetes";
import { getResolvedAgentRuntimeModelCompatibility } from "./model-compatibility";
import { canLaunchAgentRuntimeModel } from "./preflight";

/**
 * Whether an agent is ready for a person who chose no account for it and
 * signed in to no subscription: what a load-balanced pool asks of each worker
 * before it picks one, and of the next worker before a failed run moves on.
 *
 * One rule on every runtime: the agent is ready only where an account that
 * fits it is configured, under the account setting it has. Nothing configured
 * that fits leaves it not ready under every setting; a connection and model
 * set on the agent, or an organization default that fits, make it ready
 * unless it is locked to each person's own subscription.
 */
describe("the readiness of an Agent Runtime agent follows one rule on every runtime", () => {
  beforeEach(() => {
    // Whether the cluster offers the runtime backend is the deployment's.
    vi.spyOn(
      kubernetesAgentRuntimeBackendDriver,
      "isEnabled",
      "get",
    ).mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.for(RUNTIMES)(
    "$name",
    async (
      runtimeCase,
      { makeAgent, makeAdmin, makeMember, makeOrganization },
    ) => {
      const organization = await makeOrganization();
      const person = await makeAdmin();
      await makeMember(person.id, organization.id, { role: "admin" });
      const connect = (spec: ConnectionSpec) =>
        makeKeyWithModel({
          organizationId: organization.id,
          provider: spec.provider,
          modelId: spec.modelId,
          ...(spec.enterprisePlan && {
            apiKeyValue: encodeGithubAppReference({
              ref: { organizationId: organization.id, credentialId: "app" },
              installationId: "1",
              organization: "example",
              githubUrl: "https://github.com",
            }),
          }),
        });
      const useAsDefault = (set: Awaited<ReturnType<typeof connect>>) =>
        OrganizationModel.patch(organization.id, {
          defaultModelId: set.model.id,
          defaultLlmApiKeyId: set.key.id,
        });
      const readiness = async (agent: Agent) => ({
        eachPersonChooses: await ready({
          runtimeCase,
          agent,
          person,
          lock: null,
        }),
        lockedToCompanyAccount: await ready({
          runtimeCase,
          agent,
          person,
          lock: "key",
        }),
        lockedToOwnSubscription: await ready({
          runtimeCase,
          agent,
          person,
          lock: "subscription",
        }),
      });
      const nothingSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: null,
        modelId: null,
      });

      // The organization's default is a model this runtime does not fit, so it
      // counts as none: the agent has no account.
      await useAsDefault(await connect(runtimeCase.unfit));
      expect(await readiness(nothingSet)).toEqual(NOT_READY);

      // A connection that fits and that nobody set for the agent changes
      // nothing. The Copilot CLI differs by design: its company account is the
      // organization's enterprise plan, and the one plan there is its default.
      const fitting = await connect(runtimeCase.fits);
      if (!runtimeCase.fits.enterprisePlan) {
        expect(await readiness(nothingSet)).toEqual(NOT_READY);
      }

      // Set on the agent, it is the agent's account, whatever the default.
      const fittingSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: fitting.key.id,
        modelId: fitting.model.id,
      });
      expect(await readiness(fittingSet)).toEqual(READY_ON_COMPANY_ACCOUNT);

      // As the organization's default, it is the account of an agent with
      // nothing set.
      await useAsDefault(fitting);
      expect(await readiness(nothingSet)).toEqual(READY_ON_COMPANY_ACCOUNT);
    },
  );

  // An agent stored without an account lock was saved before people could
  // choose: it keeps running the one way its own settings say.
  test.for(RUNTIMES.filter(({ ranOnOwnSubscription }) => ranOnOwnSubscription))(
    "$name saved before people could choose its account still needs the subscription it runs on",
    async (
      runtimeCase,
      { makeAgent, makeAdmin, makeMember, makeOrganization },
    ) => {
      const organization = await makeOrganization();
      const person = await makeAdmin();
      await makeMember(person.id, organization.id, { role: "admin" });
      const fitting = await makeKeyWithModel({
        organizationId: organization.id,
        ...runtimeCase.fits,
      });
      await OrganizationModel.patch(organization.id, {
        defaultModelId: fitting.model.id,
        defaultLlmApiKeyId: fitting.key.id,
      });
      const fittingSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: fitting.key.id,
        modelId: fitting.model.id,
      });

      await expect(
        ready({
          runtimeCase,
          agent: fittingSet,
          person,
          lock: OWN_ACCOUNT_ONLY,
        }),
      ).resolves.toBe(false);
    },
  );

  // Someone chose the connection, so a default of its provider keeps the
  // rules a set connection keeps, also on an agent saved before people could
  // choose its account. With no connection, the default must fit. Grok Build
  // runs other providers' models where they are set, so only the fit tells
  // these apart.
  test.for(RUNTIMES.filter(({ name }) => name === "Grok Build"))(
    "$name runs the default of a connection set without a model, however long ago it was saved",
    async (
      runtimeCase,
      { makeAgent, makeAdmin, makeMember, makeOrganization },
    ) => {
      const organization = await makeOrganization();
      const person = await makeAdmin();
      await makeMember(person.id, organization.id, { role: "admin" });
      const unfitDefault = await makeKeyWithModel({
        organizationId: organization.id,
        ...runtimeCase.unfit,
      });
      await OrganizationModel.patch(organization.id, {
        defaultModelId: unfitDefault.model.id,
        defaultLlmApiKeyId: unfitDefault.key.id,
      });
      const chosen = await makeKeyWithModel({
        organizationId: organization.id,
        ...runtimeCase.unfit,
      });
      const connectionSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: chosen.key.id,
        modelId: null,
      });
      const nothingSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: null,
        modelId: null,
      });
      // A connection of another provider does not serve the default, so the
      // default still has to fit.
      const otherProvider = await makeKeyWithModel({
        organizationId: organization.id,
        ...runtimeCase.fits,
      });
      const otherConnectionSet = await makeAgent({
        organizationId: organization.id,
        authorId: person.id,
        agentType: "agent",
        llmApiKeyId: otherProvider.key.id,
        modelId: null,
      });

      const locks: AccountLock[] = [OWN_ACCOUNT_ONLY, null];
      for (const lock of locks) {
        await expect(
          ready({ runtimeCase, agent: connectionSet, person, lock }),
        ).resolves.toBe(true);
        await expect(
          ready({ runtimeCase, agent: nothingSet, person, lock }),
        ).resolves.toBe(false);
        await expect(
          ready({ runtimeCase, agent: otherConnectionSet, person, lock }),
        ).resolves.toBe(false);
      }
    },
  );

  // Only a subscription the person never connected moves their runs to the
  // company's account. One they connected stays theirs while it needs
  // connecting again, as when its stored credential cannot be read.
  test("a ChatGPT subscription the person connected keeps a Codex agent on it, also while it cannot be read", async ({
    makeAgent,
    makeAdmin,
    makeMember,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const person = await makeAdmin();
    await makeMember(person.id, organization.id, { role: "admin" });
    const company = await makeKeyWithModel({
      organizationId: organization.id,
      ...GPT,
    });
    await OrganizationModel.patch(organization.id, {
      defaultModelId: company.model.id,
      defaultLlmApiKeyId: company.key.id,
    });
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: person.id,
      agentType: "agent",
      llmApiKeyId: null,
      modelId: null,
    });
    const account = async () =>
      (
        await getResolvedAgentRuntimeModelCompatibility({
          runtime: {
            command: ["archestra-codex"],
            inferenceProtocol: "openai_responses",
            image: "agent-image:dev",
            accountLock: null,
          },
          agent,
          agentId: agent.id,
          organizationId: organization.id,
          userId: person.id,
        })
      ).account;

    expect(await account()).toMatchObject({
      subscriptionKind: null,
      keyId: company.key.id,
    });

    const subscription = await makeKeyWithModel({
      organizationId: organization.id,
      ...GPT,
      userId: person.id,
      apiKeyValue: "chatgpt-oauth:example-subscription",
    });
    const { secretId } = subscription.key;
    if (!secretId) throw new Error("the subscription stores no secret");
    await SecretModel.update(secretId, { secret: {} });

    const onSubscription = await account();
    expect(onSubscription).toMatchObject({ subscriptionKind: "chatgpt" });
    expect(onSubscription).not.toHaveProperty("keyId");
  });
});

// === Internal helpers ===

type AccountLock = ResolvedAgentRuntime["accountLock"];

type ConnectionSpec = {
  provider: SupportedProvider;
  modelId: string;
  /** A GitHub Copilot enterprise plan, the Copilot CLI's company account. */
  enterprisePlan?: true;
};

type RuntimeCase = {
  name: string;
  command: string[] | null;
  inferenceProtocol: ResolvedAgentRuntime["inferenceProtocol"];
  /**
   * The Claude account the runtime keeps where each person chooses. A lock
   * always stores the account it holds the agent to.
   */
  claudeAccount?: "provider" | "subscription";
  /** A company connection and model the runtime fits. */
  fits: ConnectionSpec;
  /** One it does not fit: as the organization's default it counts as none. */
  unfit: ConnectionSpec;
  /**
   * Before people could choose an agent's account, its runs here were on
   * each person's own subscription, never on a company connection.
   */
  ranOnOwnSubscription?: true;
};

const CLAUDE = { provider: "anthropic", modelId: "claude-sonnet-4-6" } as const;
const GPT = { provider: "openai", modelId: "gpt-5.4" } as const;
/** An OpenAI model the Chat Completions endpoint does not serve. */
const GPT_RESPONSES_ONLY = {
  provider: "openai",
  modelId: "gpt-6-astra",
} as const;
/** A provider the model router serves on Chat Completions only. */
const KIMI = { provider: "kimi", modelId: "kimi-k2" } as const;

const RUNTIMES: RuntimeCase[] = [
  {
    name: "Claude Code",
    command: ["archestra-claude-code"],
    inferenceProtocol: "anthropic",
    claudeAccount: "subscription",
    fits: CLAUDE,
    unfit: GPT,
    ranOnOwnSubscription: true,
  },
  {
    name: "Claude Code that keeps a company API key as its account",
    command: ["archestra-claude-code"],
    inferenceProtocol: "anthropic",
    claudeAccount: "provider",
    fits: CLAUDE,
    unfit: GPT,
  },
  {
    name: "Codex",
    command: ["archestra-codex"],
    inferenceProtocol: "openai_responses",
    fits: GPT,
    unfit: CLAUDE,
    ranOnOwnSubscription: true,
  },
  {
    name: "OpenCode",
    command: ["archestra-opencode"],
    inferenceProtocol: "openai_responses",
    fits: GPT,
    unfit: KIMI,
  },
  {
    name: "Hermes",
    command: ["archestra-hermes"],
    inferenceProtocol: "openai_chat",
    fits: CLAUDE,
    unfit: GPT_RESPONSES_ONLY,
  },
  {
    name: "OpenClaw",
    command: ["archestra-openclaw"],
    inferenceProtocol: "openai_chat",
    fits: GPT,
    unfit: GPT_RESPONSES_ONLY,
  },
  {
    name: "Grok Build",
    command: ["archestra-grok"],
    inferenceProtocol: "openai_chat",
    fits: { provider: "xai", modelId: "grok-4.3" },
    unfit: CLAUDE,
  },
  {
    name: "Kimi Code",
    command: ["archestra-kimi"],
    inferenceProtocol: "openai_chat",
    fits: { provider: "kimi-code", modelId: "kimi-for-coding" },
    unfit: CLAUDE,
  },
  {
    name: "Copilot CLI",
    command: ["archestra-copilot"],
    inferenceProtocol: "openai_chat",
    fits: {
      provider: "github-copilot",
      modelId: "gpt-5.4",
      enterprisePlan: true,
    },
    unfit: CLAUDE,
  },
  {
    name: "a custom image",
    command: null,
    inferenceProtocol: "openai_responses",
    fits: GPT,
    unfit: KIMI,
  },
  {
    name: "a custom image that declares a Claude subscription",
    command: ["custom-agent"],
    inferenceProtocol: "anthropic",
    claudeAccount: "subscription",
    fits: CLAUDE,
    unfit: GPT,
  },
];

const NOT_READY = {
  eachPersonChooses: false,
  lockedToCompanyAccount: false,
  lockedToOwnSubscription: false,
};

const READY_ON_COMPANY_ACCOUNT = {
  eachPersonChooses: true,
  lockedToCompanyAccount: true,
  lockedToOwnSubscription: false,
};

function ready(params: {
  runtimeCase: RuntimeCase;
  agent: Agent;
  person: { id: string };
  lock: AccountLock;
}): Promise<boolean> {
  const { runtimeCase, agent, lock } = params;
  const claudeAccount =
    lock === "key"
      ? "provider"
      : lock === "subscription"
        ? "subscription"
        : runtimeCase.claudeAccount;
  return canLaunchAgentRuntimeModel({
    runtime: {
      agentId: agent.id,
      accountLock: lock,
      organizationId: agent.organizationId,
      environmentId: null,
      secretId: null,
      image: "agent-image:dev",
      command: runtimeCase.command,
      inferenceProtocol: runtimeCase.inferenceProtocol,
      ...(runtimeCase.claudeAccount &&
        claudeAccount && { claudeCode: { authentication: claudeAccount } }),
      backend: "kubernetes",
      steerMode: "pipe",
      privileged: false,
      environment: null,
      credentials: null,
      ttlHours: null,
      maxCostUsd: null,
      idleTimeoutMinutes: null,
    },
    agent,
    actor: {
      kind: "user",
      id: params.person.id,
      organizationId: agent.organizationId,
    },
  });
}
