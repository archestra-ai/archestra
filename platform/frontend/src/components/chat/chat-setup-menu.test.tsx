import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { autoModelChoice } from "@/lib/chat/auto-model";
import { useFeature } from "@/lib/config/config.query";
import type { LlmProviderApiKey } from "@/lib/llm-provider-api-keys.query";
import { useOrganizationDefaultModelSummary } from "@/lib/organization.query";
import { ChatSetupMenu, type ChatSetupMenuProps } from "./chat-setup-menu";

const {
  agents,
  models,
  keys,
  readiness,
  pools,
  mutateConversation,
  hiddenProviders,
  hiddenCopilotPlans,
  hiddenPersonalSubscriptions,
  subscriptionNames,
  navigate,
  pinnedIcons,
} = vi.hoisted(() => ({
  pinnedIcons: new Map<string, string | null>(),
  agents: [
    {
      id: "agent-mine",
      name: "My Assistant",
      description: null,
      icon: null,
      scope: "personal",
      authorId: "user-1",
      builtIn: false,
      runtime: null,
      modelId: undefined as string | undefined,
    },
    {
      id: "agent-research",
      name: "Research",
      description: null,
      icon: null,
      scope: "org",
      authorId: "someone-else",
      builtIn: false,
      runtime: null,
    },
  ],
  models: [
    {
      dbId: "model-thinker",
      id: "qwen3-32b",
      provider: "vllm",
      displayName: "Qwen3 32B",
      isBest: true,
      isFree: false,
      requiresUserConnection: false,
      isConnected: true,
      capabilities: {
        contextLength: 128_000,
        supportsReasoningEffort: true,
        hiddenReasoningEfforts: [] as string[],
        supportsToolCalling: true,
        inputModalities: ["text", "image"],
        pricePerMillionInput: "3",
        pricePerMillionOutput: "15",
      },
    },
    {
      dbId: "model-plain",
      id: "llama-3-8b",
      provider: "vllm",
      displayName: "Llama 3 8B",
      isBest: false,
      isFree: false,
      requiresUserConnection: false,
      isConnected: true,
      capabilities: { contextLength: 8_000, supportsReasoningEffort: false },
    },
  ],
  hiddenProviders: new Set<string>(),
  hiddenCopilotPlans: new Set<string>(),
  hiddenPersonalSubscriptions: new Set<string>(),
  subscriptionNames: new Map<string, string>(),
  keys: [
    {
      id: "key-org",
      name: "Org vLLM",
      provider: "vllm",
      scope: "org",
      userId: null,
      teamName: null,
    },
    {
      id: "key-team",
      name: "Team vLLM",
      provider: "vllm",
      scope: "team",
      userId: null,
      teamName: "Platform",
    },
  ] as unknown as LlmProviderApiKey[],
  readiness: [] as unknown[],
  pools: [] as { id: string; name: string; providers: string[] }[],
  mutateConversation: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/lib/navigation", () => ({
  useRouter: () => ({ push: navigate }),
}));

vi.mock("@/lib/auth/auth.query", () => ({
  useSession: () => ({ data: { user: { id: "user-1" } } }),
  useHasPermissions: () => ({ data: true }),
}));

vi.mock("@/lib/agent.query", () => ({
  useChatAgents: () => ({ data: agents }),
  useChatAgentPages: () => ({
    data: undefined,
    hasNextPage: false,
    isFetching: false,
    isError: false,
    fetchNextPage: vi.fn(),
  }),
  useChatAgentReferences: () => ({ data: [] }),
  usePinnedAgentIds: () => ({
    data: [...pinnedIcons.keys()],
    icons: pinnedIcons,
  }),
  useProfile: () => ({ data: undefined }),
  useAgentCredentialReadinessPages: () => ({ data: readiness }),
}));

vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: () => ({
    data: models,
    isLoading: false,
    isPlaceholderData: false,
  }),
}));

vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useAvailableLlmProviderApiKeys: () => ({ data: keys }),
}));

vi.mock("@/lib/model-pools.query", () => ({
  useAvailableModelPools: () => ({ data: pools }),
}));

vi.mock("@/lib/chat/chat.query", () => ({
  useUpdateConversation: () => ({ mutate: mutateConversation }),
}));

vi.mock("@/lib/organization.query");
vi.mock("@/lib/config/config.query");

vi.mock("@/lib/integration-overrides", () => ({
  useModelProviderCatalog: () => ({
    label: (provider: string) => (provider === "vllm" ? "vLLM" : provider),
    isHidden: (provider: string) => hiddenProviders.has(provider),
    isKeyHidden: (key: { provider: string; isGithubAppKey?: boolean }) =>
      hiddenProviders.has(key.provider) ||
      (key.provider === "github-copilot" &&
        hiddenCopilotPlans.has(key.isGithubAppKey ? "enterprise" : "personal")),
    canAddKey: (provider: string) =>
      !hiddenProviders.has(provider) &&
      !(provider === "github-copilot" && hiddenCopilotPlans.has("personal")),
    canAddPersonalSubscription: (provider: string) =>
      !hiddenProviders.has(provider) &&
      !hiddenPersonalSubscriptions.has(provider) &&
      !(provider === "github-copilot" && hiddenCopilotPlans.has("personal")),
    personalSubscriptionLabel: (provider: string, fallback?: string) =>
      subscriptionNames.get(provider) ?? fallback ?? provider,
  }),
}));

const originalKeys = [...keys];

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.mocked(useFeature).mockReturnValue(true);
  keys.splice(0, keys.length, ...originalKeys);
  hiddenProviders.clear();
  hiddenCopilotPlans.clear();
  hiddenPersonalSubscriptions.clear();
  subscriptionNames.clear();
  navigate.mockClear();
  readiness.splice(0);
  pools.splice(0);
  pinnedIcons.clear();
  mutateConversation.mockReset();
  vi.mocked(useOrganizationDefaultModelSummary).mockReturnValue({
    data: undefined,
  } as never);
});

describe("ChatSetupMenu", () => {
  it("shows a pinned agent's uploaded logo in the composer's agent picker", async () => {
    const icon = `data:image/png;base64,${"a".repeat(2048)}`;
    pinnedIcons.set("agent-research", icon);
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByRole("tab", { name: /^Agent:/ }));

    const option = screen.getByRole("option", { name: /Research/ });
    expect(
      within(option).getByRole("img", { name: "Agent icon" }),
    ).toHaveAttribute("src", icon);
  });

  it("shows the current setup as tabs and applies a model choice", async () => {
    const user = userEvent.setup();
    const props = renderMenu();

    const tabs = screen.getByRole("tablist");
    expect(
      within(tabs).getByRole("tab", { name: "Model: Qwen3 32B" }),
    ).toHaveAttribute("aria-selected", "true");
    within(tabs).getByRole("tab", { name: "Agent: My Assistant" });
    within(tabs).getByRole("tab", { name: /^Key: Org vLLM/ });

    const thinker = screen.getByRole("option", { name: /Qwen3 32B/ });
    expect(thinker).toHaveTextContent("128K context·$3 / $15");
    expect(
      within(thinker).getByRole("img", { name: "Current" }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("option", { name: /Llama 3 8B/ })).queryByRole(
        "img",
        { name: "Current" },
      ),
    ).not.toBeInTheDocument();
    for (const capability of [
      "Reads images",
      "Uses tools",
      "Adjustable reasoning",
    ]) {
      within(thinker).getByRole("img", { name: capability });
    }

    await user.click(screen.getByRole("option", { name: /Llama 3 8B/ }));

    expect(props.onModelChange).toHaveBeenCalledWith("model-plain");
    expect(props.close).toHaveBeenCalled();
  });

  it("keeps the model when a draft's current connection is picked again", async () => {
    const user = userEvent.setup();
    const props = renderMenu({
      conversationId: undefined,
      onApiKeyChange: vi.fn(),
    });
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    await user.click(screen.getByRole("option", { name: /Org vLLM/ }));
    expect(props.onApiKeyChange).not.toHaveBeenCalled();
    expect(props.onProviderChange).not.toHaveBeenCalled();
  });

  it("switches a conversation's key in one update and stays open", async () => {
    const user = userEvent.setup();
    const props = renderMenu();

    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    await user.click(screen.getByRole("option", { name: /Team vLLM/ }));

    expect(props.onProviderChange).toHaveBeenCalledWith("vllm", "key-team");
    expect(mutateConversation).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
    // Back on the model tab: the new key decides which models exist.
    expect(
      screen.getByRole("tab", { name: "Model: Qwen3 32B" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("picks a model pool at once and hides the model choice while in it", async () => {
    pools.push({ id: "pool-1", name: "qwen3-32b", providers: ["vllm"] });
    const user = userEvent.setup();
    const props = renderMenu({ onModelPoolChange: vi.fn() });

    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    const group = screen.getByRole("group", { name: "Model pools" });
    await user.click(within(group).getByRole("option", { name: /qwen3-32b/ }));

    expect(props.onModelPoolChange).toHaveBeenCalledWith("pool-1");
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("offers each auto router beside the keys while auto routing is on, and picks one at once", async () => {
    const tier = (id: string, displayName: string) => ({
      id,
      provider: "vllm" as const,
      displayName,
    });
    const tiers = {
      fast: tier("model-fast", "Fast tier"),
      normal: tier("model-plain", "Normal tier"),
      smart: tier("model-smart", "Smart tier"),
    };
    const supportTiers = {
      fast: tier("support-fast", "Support fast"),
      normal: tier("support-plain", "Support normal"),
      smart: tier("support-smart", "Support smart"),
    };
    vi.mocked(useOrganizationDefaultModelSummary).mockReturnValue({
      data: {
        model: tiers.normal,
        defaultAutoRouterId: null,
        autoRouters: [
          { id: "router-a", name: "auto", tiers },
          { id: "router-b", name: "auto:support", tiers: supportTiers },
          {
            id: "router-c",
            name: "auto:restricted",
            tiers,
            unavailableReason: "Ask an admin for access to this router.",
          },
        ],
      },
    } as never);
    const user = userEvent.setup();
    const props = renderMenu({ onModelPoolChange: vi.fn() });

    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    expect(
      screen.getByRole("option", { name: /^Auto\s*Fast tier/ }),
    ).toHaveTextContent(/Fast tier.*Normal tier.*Smart tier/);
    const support = screen.getByRole("option", { name: /^Auto · support/ });
    expect(support).toHaveTextContent(
      /Support fast.*Support normal.*Support smart/,
    );
    const restricted = screen.getByRole("option", {
      name: /^Auto · restricted/,
    });
    expect(restricted).toHaveAttribute("aria-disabled", "true");
    expect(restricted).toHaveTextContent(
      "Ask an admin for access to this router.",
    );
    await user.click(restricted);
    expect(props.onModelPoolChange).not.toHaveBeenCalled();
    await user.click(support);

    expect(props.onModelPoolChange).toHaveBeenCalledWith(
      autoModelChoice("router-b"),
    );
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("shows the picked auto router in place of the key, with no model tab", () => {
    const tier = (id: string) => ({
      id,
      provider: "vllm" as const,
      displayName: id,
    });
    vi.mocked(useOrganizationDefaultModelSummary).mockReturnValue({
      data: {
        model: null,
        defaultAutoRouterId: null,
        autoRouters: [
          {
            id: "router-b",
            name: "auto:support",
            tiers: { fast: tier("f"), normal: tier("n"), smart: tier("s") },
          },
        ],
      },
    } as never);
    renderMenu({
      modelPoolId: autoModelChoice("router-b"),
      onModelPoolChange: vi.fn(),
    });

    expect(
      screen.getByRole("tab", { name: "Model: Auto · support" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("tab", { name: /^Model: (?!Auto)/ }),
    ).not.toBeInTheDocument();
  });

  it("shows Auto in place of the key for a router that is not offered", () => {
    renderMenu({
      modelPoolId: autoModelChoice("router-gone"),
      onModelPoolChange: vi.fn(),
    });

    expect(screen.getByRole("tab", { name: "Model: Auto" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("shows a picked pool in place of the key, with no model tab", () => {
    pools.push({ id: "pool-1", name: "qwen3-32b", providers: ["vllm"] });
    renderMenu({ modelPoolId: "pool-1", onModelPoolChange: vi.fn() });

    expect(
      screen.getByRole("tab", { name: "Model pool: qwen3-32b" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      screen.queryByRole("tab", { name: /^Model:/ }),
    ).not.toBeInTheDocument();
  });

  it("offers subscription connections even without an API key and supports keyboard selection", async () => {
    keys.splice(0);
    const user = userEvent.setup();
    const props = renderMenu();
    await user.click(screen.getByRole("tab", { name: "Key: Default key" }));
    expect(screen.getByText("Personal subscriptions")).toBeInTheDocument();
    const search = screen.getByRole("combobox", { name: "Chat options" });
    await user.type(search, "ChatGPT");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(props.onSubscriptionSelect).toHaveBeenCalledWith(
      "connect-subscription-chatgpt",
    );
    expect(props.close).toHaveBeenCalledOnce();
    expect(props.onProviderChange).not.toHaveBeenCalled();
  });

  it("keeps subscriptions separate from keys, private to their owner, and does not hide a second connection", async () => {
    const user = userEvent.setup();
    keys.push(
      ...[
        { id: "my-sub", name: "My ChatGPT", userId: "user-1" },
        { id: "my-second-sub", name: "Second ChatGPT", userId: "user-1" },
        {
          id: "other-sub",
          name: "Another person's subscription",
          userId: "user-2",
        },
      ].map(
        (key) =>
          ({
            ...key,
            provider: "openai",
            scope: "personal",
            subscriptionKind: "chatgpt",
          }) as LlmProviderApiKey,
      ),
    );
    const props = renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    const group = screen.getByRole("group", { name: "Personal subscriptions" });
    expect(within(group).getAllByRole("option")).toHaveLength(5);
    expect(
      screen.queryByText("Another person's subscription"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("ChatGPT Subscription")).not.toBeInTheDocument();
    expect(screen.getAllByRole("option", { name: /My ChatGPT/ })).toHaveLength(
      1,
    );
    await user.click(screen.getByRole("option", { name: /Second ChatGPT/ }));
    expect(props.onProviderChange).toHaveBeenCalledWith(
      "openai",
      "my-second-sub",
    );
    expect(props.onSubscriptionSelect).not.toHaveBeenCalled();
    expect(props.close).not.toHaveBeenCalled();
  });

  it("opens reconnect for an expired subscription without switching the conversation to it", async () => {
    keys.push({
      id: "expired-sub",
      name: "My ChatGPT",
      provider: "openai",
      scope: "personal",
      userId: "user-1",
      subscriptionKind: "chatgpt",
      requiresReauthentication: true,
    } as LlmProviderApiKey);
    const user = userEvent.setup();
    const props = renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    const expired = screen.getByRole("option", { name: /My ChatGPT/ });
    expect(expired).toHaveTextContent("Reconnect");
    await user.click(expired);
    expect(props.onSubscriptionSelect).toHaveBeenCalledWith("expired-sub");
    expect(props.onProviderChange).not.toHaveBeenCalled();
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("omits connections for disabled providers and keeps manage keys available during a search", async () => {
    hiddenProviders.add("openai");
    const user = userEvent.setup();
    renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    expect(screen.queryByText("ChatGPT Subscription")).not.toBeInTheDocument();
    await user.type(
      screen.getByRole("combobox", { name: "Chat options" }),
      "no match",
    );
    expect(
      screen.getByRole("button", { name: "Manage provider keys" }),
    ).toBeInTheDocument();
  });

  it("omits a sign-in for a personal subscription that is turned off, and names one the organization renamed", async () => {
    hiddenPersonalSubscriptions.add("openai");
    subscriptionNames.set("xai", "Company Grok");
    const user = userEvent.setup();
    renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));

    expect(screen.queryByText("ChatGPT Subscription")).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /Company Grok/ }),
    ).toBeInTheDocument();
  });

  it("lists each GitHub Copilot account by its own plan's switch, and names a plan after its organization", async () => {
    keys.push(
      {
        id: "copilot-plan",
        name: "GitHub Copilot (acme)",
        provider: "github-copilot",
        scope: "org",
        userId: null,
        isGithubAppKey: true,
        githubOrganization: "acme",
        githubOrganizationName: "Acme Inc",
      } as LlmProviderApiKey,
      {
        id: "copilot-mine",
        name: "My Copilot",
        provider: "github-copilot",
        scope: "personal",
        userId: "user-1",
      } as LlmProviderApiKey,
    );
    const user = userEvent.setup();
    renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    expect(
      screen.getByRole("option", { name: /GitHub Copilot Acme Inc/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /My Copilot/ }),
    ).toBeInTheDocument();
    cleanup();

    hiddenCopilotPlans.add("enterprise");
    renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    expect(screen.queryByText("Enterprise plans")).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /My Copilot/ }),
    ).toBeInTheDocument();
  });

  it("lets the footer keep its own Enter key without selecting the highlighted credential", async () => {
    const user = userEvent.setup();
    const props = renderMenu();
    await user.click(screen.getByRole("tab", { name: /^Key:/ }));
    screen.getByRole("button", { name: "Manage provider keys" }).focus();
    await user.keyboard("{Enter}");
    expect(navigate).toHaveBeenCalledWith("/llm/model-providers");
    expect(props.onSubscriptionSelect).not.toHaveBeenCalled();
    expect(props.onProviderChange).not.toHaveBeenCalled();
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("does not let the user pick an agent blocked by a missing connection", async () => {
    readiness.push({
      agentId: "agent-research",
      missingCredentialBehavior: "block",
      missingConnections: [{ catalogId: "github", catalogName: "GitHub" }],
    });
    const user = userEvent.setup();
    const props = renderMenu();

    await user.click(screen.getByRole("tab", { name: /^Agent:/ }));
    const blocked = screen.getByRole("option", { name: /Research/ });

    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveTextContent("Needs GitHub");
    await user.click(blocked);
    expect(props.onAgentChange).not.toHaveBeenCalled();
  });

  it("marks reasoning only where the reasoning control is offered", () => {
    // The catalog says Opus 4.8 reasons, but the composer offers no depth for
    // it (thinking stays off by default), so the row must not promise one.
    models.push({
      dbId: "model-opus",
      id: "claude-opus-4-8",
      provider: "anthropic",
      displayName: "Claude Opus 4.8",
      isBest: false,
      isFree: false,
      requiresUserConnection: false,
      isConnected: true,
      capabilities: { contextLength: 1_000_000, supportsReasoningEffort: true },
    });
    try {
      renderMenu();
      const opus = screen.getByRole("option", { name: /Claude Opus 4\.8/ });
      expect(
        within(opus).queryByRole("img", { name: "Adjustable reasoning" }),
      ).not.toBeInTheDocument();
    } finally {
      models.pop();
    }
  });

  it("offers the existing reasoning control for verified Bedrock models but not unverified GPT", async () => {
    models.push(
      {
        dbId: "bedrock-nova",
        id: "eu.amazon.nova-2-lite-v1:0",
        provider: "bedrock",
        displayName: "Nova 2 Lite",
        isBest: false,
        isFree: false,
        requiresUserConnection: false,
        isConnected: true,
        capabilities: {
          contextLength: 1_000_000,
          supportsReasoningEffort: true,
        },
      },
      {
        dbId: "bedrock-gpt",
        id: "global.openai.gpt-6-luna",
        provider: "bedrock",
        displayName: "Bedrock GPT",
        isBest: false,
        isFree: false,
        requiresUserConnection: false,
        isConnected: true,
        capabilities: {
          contextLength: 1_000_000,
          supportsReasoningEffort: true,
        },
      },
    );
    try {
      const user = userEvent.setup();
      const props = menuProps({
        selectedModel: "bedrock-nova",
        currentProvider: "bedrock",
      });
      const { rerender } = render(<ChatSetupMenu {...props} />);
      const reasoning = screen.getByRole("radiogroup", {
        name: "Reasoning effort",
      });
      await user.click(
        within(reasoning).getByRole("radio", { name: "Reasoning: Auto" }),
      );
      expect(props.onThinkingEffortChange).toHaveBeenCalledWith("low");
      rerender(<ChatSetupMenu {...props} selectedModel="bedrock-gpt" />);
      expect(
        screen.queryByRole("radiogroup", { name: "Reasoning effort" }),
      ).not.toBeInTheDocument();
    } finally {
      models.splice(-2);
    }
  });

  it("offers reasoning depth only for models that support it", async () => {
    const user = userEvent.setup();
    const props = renderMenu();

    const reasoning = screen.getByRole("radiogroup", {
      name: "Reasoning effort",
    });
    // One chip: a click steps from Auto to the next level.
    await user.click(
      within(reasoning).getByRole("radio", { name: "Reasoning: Auto" }),
    );
    expect(props.onThinkingEffortChange).toHaveBeenCalledWith("low");

    renderMenu({ selectedModel: "model-plain" });
    expect(
      screen.getAllByRole("radiogroup", { name: "Reasoning effort" }),
    ).toHaveLength(1);
  });

  it("leaves out the reasoning depths an administrator hid for the model", async () => {
    const curated = (dbId: string, hiddenReasoningEfforts: string[]) => ({
      dbId,
      id: dbId,
      provider: "vllm" as const,
      displayName: dbId,
      isBest: false,
      isFree: false,
      requiresUserConnection: false,
      isConnected: true,
      capabilities: {
        contextLength: 128_000,
        supportsReasoningEffort: true,
        hiddenReasoningEfforts,
        supportsToolCalling: true,
        inputModalities: ["text"],
        pricePerMillionInput: "3",
        pricePerMillionOutput: "15",
      },
    });
    models.push(
      curated("model-medium-only", ["low", "high"]),
      curated("model-auto-only", ["low", "medium", "high"]),
    );
    try {
      const user = userEvent.setup();
      const props = menuProps({ selectedModel: "model-medium-only" });
      const { rerender } = render(<ChatSetupMenu {...props} />);
      // Low is hidden, so the step after Auto is Med.
      await user.click(screen.getByRole("radio", { name: "Reasoning: Auto" }));
      expect(props.onThinkingEffortChange).toHaveBeenCalledWith("medium");

      // A chat already on a level hidden since keeps showing it.
      rerender(<ChatSetupMenu {...props} thinkingEffort="high" />);
      expect(
        screen.getByRole("radio", { name: "Reasoning: High" }),
      ).toBeInTheDocument();

      // Every depth hidden leaves only Auto, so there is nothing to choose.
      rerender(<ChatSetupMenu {...props} selectedModel="model-auto-only" />);
      expect(
        screen.queryByRole("radiogroup", { name: "Reasoning effort" }),
      ).not.toBeInTheDocument();
    } finally {
      models.splice(-2);
    }
  });

  it("names the trio an auto organization default runs on, for an agent on the default", () => {
    const tier = (id: string, displayName: string) => ({
      id,
      provider: "vllm" as const,
      displayName,
    });
    const tiers = {
      fast: tier("model-fast", "Fast tier"),
      normal: tier("model-plain", "Llama 3 8B"),
      smart: tier("model-smart", "Smart tier"),
    };
    vi.mocked(useOrganizationDefaultModelSummary).mockReturnValue({
      data: {
        model: tiers.normal,
        defaultAutoRouterId: "router-a",
        autoRouters: [{ id: "router-a", name: "auto", tiers }],
      },
    } as never);
    const defaultRow = () =>
      screen.getByRole("option", { name: /Llama 3 8B/ }).nextElementSibling;

    const { unmount } = render(<ChatSetupMenu {...menuProps()} />);
    expect(defaultRow()).toHaveTextContent(/Fast tier.*Llama 3 8B.*Smart tier/);
    unmount();

    agents[0].modelId = "model-thinker";
    try {
      render(<ChatSetupMenu {...menuProps()} />);
      expect(defaultRow()).not.toHaveTextContent(/Fast tier/);
    } finally {
      agents[0].modelId = undefined;
    }
  });
});

describe("ChatSetupMenu behind one form field", () => {
  const formProps: Partial<ChatSetupMenuProps> = {
    conversationId: undefined,
    agentId: null,
    onAgentChange: undefined,
    onProviderChange: undefined,
    suppressAutoSelect: true,
  };

  it("lists only keys, only the caller's, offers no sign-in, and closes on a choice", async () => {
    const user = userEvent.setup();
    const onApiKeyChange = vi.fn();
    const props = renderMenu({
      ...formProps,
      onApiKeyChange,
      only: "key",
      keyFilter: (key) => key.scope === "team",
      keyNote: "1 other is hidden.",
    });

    // One setting, so no tabs and no way to the models from here.
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Qwen3 32B/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Team vLLM/ })).toBeVisible();
    expect(
      screen.queryByRole("option", { name: /Org vLLM/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Personal subscriptions"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("1 other is hidden.")).toBeVisible();
    expect(screen.getByPlaceholderText("Search keys…")).toBeVisible();

    await user.click(screen.getByRole("option", { name: /Team vLLM/ }));
    expect(onApiKeyChange).toHaveBeenCalledWith("key-team");
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("lists no model pools and no auto routers where the caller cannot set one, though both exist", async () => {
    pools.push({ id: "pool-1", name: "qwen3-32b", providers: ["vllm"] });
    const tier = (id: string) => ({
      id,
      provider: "vllm" as const,
      displayName: id,
    });
    vi.mocked(useOrganizationDefaultModelSummary).mockReturnValue({
      data: {
        model: null,
        defaultAutoRouterId: null,
        autoRouters: [
          {
            id: "router-a",
            name: "auto",
            tiers: { fast: tier("f"), normal: tier("n"), smart: tier("s") },
          },
        ],
      },
    } as never);
    renderMenu({
      ...formProps,
      only: "key",
      keyFilter: (key) => key.scope === "team",
    });

    expect(screen.getByPlaceholderText("Search keys…")).toBeVisible();
    expect(
      screen.queryByRole("group", { name: "Model pools" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /^Auto/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Team vLLM/ })).toBeVisible();
  });

  it("adds a key from the key list, even while it is empty", async () => {
    const user = userEvent.setup();
    const onAddKey = vi.fn();
    const props = renderMenu({
      ...formProps,
      apiKeyId: null,
      only: "key",
      keyFilter: () => false,
      onAddKey,
    });

    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a key" }));
    expect(onAddKey).toHaveBeenCalledOnce();
    expect(props.close).toHaveBeenCalledOnce();
  });

  it("lists only models, and only those that pass the caller's filter", async () => {
    const user = userEvent.setup();
    const props = renderMenu({
      ...formProps,
      apiKeyId: "key-team",
      only: "model",
      modelFilter: (model) => model.dbId === "model-plain",
    });

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Team vLLM/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Qwen3 32B/ }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /Llama 3 8B/ }));
    expect(props.onModelChange).toHaveBeenCalledWith("model-plain");
    expect(props.close).toHaveBeenCalledOnce();
  });
});

function renderMenu(overrides: Partial<ChatSetupMenuProps> = {}) {
  const props = menuProps(overrides);
  render(<ChatSetupMenu {...props} />);
  return props;
}

function menuProps(
  overrides: Partial<ChatSetupMenuProps> = {},
): ChatSetupMenuProps {
  return {
    conversationId: "conversation-1",
    close: vi.fn(),
    agentId: "agent-mine",
    onAgentChange: vi.fn(),
    canShowProviderSettings: true,
    selectedModel: "model-thinker",
    onModelChange: vi.fn(),
    suppressAutoSelect: false,
    apiKeyId: "key-org",
    currentProvider: "vllm",
    canChangeCredential: true,
    onProviderChange: vi.fn(),
    subscriptionConnectRequired: false,
    subscriptionSignInTitle: "Sign in",
    onSubscriptionSelect: vi.fn(),
    thinkingEffort: null,
    onThinkingEffortChange: vi.fn(),
    toolsUnavailable: false,
    notRecommendedForAgents: false,
    ...overrides,
  };
}
