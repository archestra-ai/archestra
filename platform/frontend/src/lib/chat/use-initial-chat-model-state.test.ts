import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { LlmModel } from "@/lib/llm-models.query";
import type { SupportedProvider } from "@/lib/llm-provider-api-keys.query";
import { CHAT_STORAGE_KEYS } from "./use-chat-preferences";
import { useInitialChatModelState } from "./use-initial-chat-model-state";

const model = (dbId: string, provider: string, isBest = false) =>
  ({ id: dbId, dbId, provider, isBest }) as unknown as LlmModel;

type Agent = {
  id: string;
  modelId?: string | null;
  llmApiKeyId?: string | null;
};

const agents: Agent[] = [
  { id: "agent-1", modelId: "uuid-gpt", llmApiKeyId: "key-openai" },
  { id: "agent-2", modelId: null, llmApiKeyId: null },
];

const modelsByProvider: Record<string, LlmModel[]> = {
  openai: [model("uuid-gpt", "openai", true), model("uuid-gpt-mini", "openai")],
  anthropic: [model("uuid-claude", "anthropic", true)],
};

const chatApiKeys = [
  { id: "key-openai", provider: "openai" },
  { id: "key-anthropic", provider: "anthropic" },
];

const baseParams = {
  agents,
  organization: null,
  defaultAgentId: null as string | null,
  modelsByProvider,
  chatApiKeys,
  canUseSavedAgent: true,
  isPermissionResolving: false,
  isOrgLoading: false,
};

beforeEach(() => {
  localStorage.clear();
});

describe("useInitialChatModelState", () => {
  it("starts a new chat with no depth chosen", () => {
    // No depth is the only state that leaves every model reasoning as it would
    // have; a new chat must not silently pick a depth on the user's behalf.
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    expect(result.current.thinkingEffort).toBeNull();
  });

  it("resolves the first agent and its model/key when nothing else is set", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("key-openai");
  });

  it("uses an available model chosen by a launch page with its provider key", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        urlModelId: "uuid-claude",
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    expect(result.current.modelId).toBe("uuid-claude");
    expect(result.current.apiKeyId).toBe("key-anthropic");
  });

  it("ignores a launch model without an available credential", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        urlModelId: "uuid-claude",
        chatApiKeys: [chatApiKeys[0]],
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("key-openai");
  });

  it("honors the org default agent over the first agent", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        organization: { defaultAgentId: "agent-2" },
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
  });

  it("uses the saved agent when canUseSavedAgent is true", async () => {
    localStorage.setItem(CHAT_STORAGE_KEYS.selectedAgent, "agent-2");

    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
  });

  it("skips a saved-but-not-permitted agent when canUseSavedAgent is false", async () => {
    localStorage.setItem(CHAT_STORAGE_KEYS.selectedAgent, "agent-2");

    const { result } = renderHook(() =>
      useInitialChatModelState({ ...baseParams, canUseSavedAgent: false }),
    );

    // Falls through to the first available agent instead of the saved one.
    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
  });

  it("holds resolution while permissions are resolving", async () => {
    const { result, rerender } = renderHook(
      (props: typeof baseParams) => useInitialChatModelState(props),
      { initialProps: { ...baseParams, isPermissionResolving: true } },
    );

    // Give effects a chance to run; nothing should resolve yet.
    await Promise.resolve();
    expect(result.current.agentId).toBeNull();

    rerender({ ...baseParams, isPermissionResolving: false });
    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
  });

  it("holds resolution while the organization data is loading", async () => {
    const { result, rerender } = renderHook(
      (props: typeof baseParams) => useInitialChatModelState(props),
      { initialProps: { ...baseParams, isOrgLoading: true } },
    );

    await Promise.resolve();
    expect(result.current.agentId).toBeNull();

    rerender({ ...baseParams, isOrgLoading: false });
    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
  });

  it("reports the agent as resolving on every render until one is chosen", async () => {
    // A picker that sees "no agent, not resolving" falls back to a guess, so
    // no render may report that before the resolution lands.
    const renders: Array<{ agentId: string | null; resolving: boolean }> = [];
    const { result, rerender } = renderHook(
      (props: typeof baseParams) => {
        const state = useInitialChatModelState(props);
        renders.push({
          agentId: state.agentId,
          resolving: state.isAgentResolving,
        });
        return state;
      },
      { initialProps: { ...baseParams, isOrgLoading: true } },
    );

    rerender({ ...baseParams, isOrgLoading: false });
    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));

    expect(result.current.isAgentResolving).toBe(false);
    expect(renders.filter((r) => r.agentId === null)).not.toHaveLength(0);
    expect(
      renders.filter((r) => r.agentId === null && !r.resolving),
    ).toHaveLength(0);
  });

  it("does not report resolving when there is no agent to choose", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({ ...baseParams, agents: [] }),
    );

    await Promise.resolve();
    expect(result.current.agentId).toBeNull();
    expect(result.current.isAgentResolving).toBe(false);
  });

  it("honors the project default over the org default", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        organization: { defaultAgentId: "agent-1" },
        projectDefaultAgentId: "agent-2",
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
  });

  it("holds resolution while the project is loading, then applies its pinned agent", async () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useInitialChatModelState>[0]) =>
        useInitialChatModelState(props),
      {
        initialProps: {
          ...baseParams,
          organization: { defaultAgentId: "agent-1" },
          isProjectLoading: true,
          projectDefaultAgentId: null as string | null,
        },
      },
    );

    await Promise.resolve();
    expect(result.current.agentId).toBeNull();

    // The org default should never be selected while waiting for the pin.
    rerender({
      ...baseParams,
      organization: { defaultAgentId: "agent-1" },
      isProjectLoading: false,
      projectDefaultAgentId: "agent-2",
    });
    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
  });

  it("does not persist a project-resolved agent as the global saved pick", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        projectDefaultAgentId: "agent-2",
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
    // The store is global, so persisting here would carry the project's agent
    // into later unrelated chats.
    expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBeNull();
  });

  it("persists a manual pick made inside a project", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        projectDefaultAgentId: "agent-2",
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));

    act(() => result.current.onAgentChange("agent-1"));

    expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBe(
      "agent-1",
    );
  });

  it("still persists a non-project resolution as the saved pick", async () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        organization: { defaultAgentId: "agent-2" },
      }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
    expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBe(
      "agent-2",
    );
  });

  it("resolves the URL agent when supplied, regardless of the saved agent", async () => {
    localStorage.setItem(CHAT_STORAGE_KEYS.selectedAgent, "agent-1");

    const { result } = renderHook(() =>
      useInitialChatModelState({ ...baseParams, urlAgentId: "agent-2" }),
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
  });

  it("keeps inheritance through a model repair, and records a deliberate pick even at the same model", () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        defaultAgentId: "agent-2",
        organization: {
          defaultModelId: "unavailable-model",
          defaultLlmApiKeyId: "unavailable-key",
        },
      }),
    );

    expect(result.current.hasModelOverride).toBe(false);
    expect(result.current.modelSource).toBeNull();
    act(() => result.current.onModelChange("uuid-gpt-mini", true));
    expect(result.current.hasModelOverride).toBe(false);
    act(() => result.current.onModelChange("uuid-gpt-mini"));
    expect(result.current.hasModelOverride).toBe(true);
    act(() => result.current.onModelChange("uuid-claude", true));
    expect(result.current.modelId).toBe("uuid-gpt-mini");
    act(() => result.current.onResetModelOverride());
    expect(result.current.hasModelOverride).toBe(false);
  });

  it("pairs a catalog fallback with a credential that serves it, not the first key for its provider", () => {
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        defaultAgentId: "agent-2",
        modelsByProvider: {
          openai: [
            { ...model("uuid-gpt", "openai", true), apiKeyIds: ["linked-key"] },
          ],
        },
        chatApiKeys: [
          { id: "other-key", provider: "openai" },
          { id: "linked-key", provider: "openai" },
        ],
      }),
    );
    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("linked-key");
  });

  it("reports a new deep link as pending until its explicit model is applied", () => {
    const snapshots: Array<{
      pending: boolean;
      modelId: string;
      override: boolean;
    }> = [];
    const { result, rerender } = renderHook(
      ({ urlModelId }: { urlModelId: string | null }) => {
        const state = useInitialChatModelState({
          ...baseParams,
          defaultAgentId: "agent-2",
          urlModelId,
        });
        snapshots.push({
          pending: state.isUrlModelSelectionPending,
          modelId: state.modelId,
          override: state.hasModelOverride,
        });
        return state;
      },
      { initialProps: { urlModelId: null as string | null } },
    );

    snapshots.length = 0;
    rerender({ urlModelId: "uuid-gpt-mini" });
    expect(snapshots[0]?.pending).toBe(true);
    expect(result.current).toMatchObject({
      isUrlModelSelectionPending: false,
      modelId: "uuid-gpt-mini",
      hasModelOverride: true,
    });
  });

  it("never turns a personal Copilot pick into an App-key pick for the same model", () => {
    const shared = {
      ...model("copilot-model", "github-copilot", true),
      apiKeyIds: ["app-key"],
    };
    const { result } = renderHook(() =>
      useInitialChatModelState({
        ...baseParams,
        defaultAgentId: "agent-2",
        modelsByProvider: {
          "github-copilot": [
            shared,
            { ...shared, apiKeyIds: [], requiresUserConnection: true },
          ],
        },
        chatApiKeys: [
          { id: "app-key", provider: "github-copilot", isGithubAppKey: true },
        ],
      }),
    );
    expect(result.current.apiKeyId).toBe("app-key");
    act(() => result.current.onModelChange("copilot-model", undefined, true));
    act(() => result.current.setApiKeyId("app-key"));
    expect(result.current.modelId).toBe("copilot-model");
    expect(result.current.apiKeyId).toBeNull();
    expect(result.current.hasModelOverride).toBe(true);
  });

  it("derives the provider on a model change", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    expect(result.current.provider).toBe("openai");

    act(() => result.current.onModelChange("uuid-gpt-mini"));

    expect(result.current.modelId).toBe("uuid-gpt-mini");
  });

  it("preserves the api-key two-step: key set first, then provider re-resolves the model", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.apiKeyId).toBe("key-openai"));

    // Same shape as the api-key selector: setApiKeyId then onProviderChange.
    act(() => {
      result.current.setApiKeyId("key-anthropic");
      result.current.onProviderChange("anthropic" as SupportedProvider);
    });

    expect(result.current.apiKeyId).toBe("key-anthropic");
    // The best model for the new provider is selected.
    expect(result.current.modelId).toBe("uuid-claude");
  });

  it("selecting a key for the same provider keeps that provider's best model", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.apiKeyId).toBe("key-openai"));

    act(() => {
      result.current.setApiKeyId("key-openai");
      result.current.onProviderChange("openai" as SupportedProvider);
    });

    expect(result.current.apiKeyId).toBe("key-openai");
    expect(result.current.modelId).toBe("uuid-gpt");
  });

  it("writes the saved-agent key on auto-select and on a manual change", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    // Auto-selection writes the saved agent.
    expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBe(
      "agent-1",
    );

    act(() => result.current.onAgentChange("agent-2"));

    expect(result.current.agentId).toBe("agent-2");
    expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBe(
      "agent-2",
    );
  });

  // agent-2 carries an explicit anthropic model/key so the reset's re-resolution
  // is observable across all three fields (agent-2's null defaults would
  // otherwise resolve to the same model/key as agent-1).
  const resetAgents: Agent[] = [
    { id: "agent-1", modelId: "uuid-gpt", llmApiKeyId: "key-openai" },
    { id: "agent-2", modelId: "uuid-claude", llmApiKeyId: "key-anthropic" },
  ];
  type ResetProps = Omit<typeof baseParams, "organization"> & {
    organization: { defaultAgentId?: string | null } | null;
    routeConversationId?: string;
  };

  it.each([
    ["agent-1", "agent-2"],
    [null, "agent-2"],
    ["agent-2", null],
  ])(
    "follows a project default change from %s to %s",
    async (before, after) => {
      const props = {
        ...baseParams,
        agents: resetAgents,
        projectDefaultAgentId: before,
      };
      const { result, rerender } = renderHook(
        (params) => useInitialChatModelState(params),
        { initialProps: props },
      );
      await waitFor(() =>
        expect(result.current.agentId).toBe(before ?? "agent-1"),
      );

      rerender({ ...props, projectDefaultAgentId: after });

      const expected = resetAgents[after === "agent-2" ? 1 : 0];
      await waitFor(() => expect(result.current.agentId).toBe(expected.id));
      expect(result.current.modelId).toBe(expected.modelId);
      expect(result.current.apiKeyId).toBe(expected.llmApiKeyId);
    },
  );

  it.each(["manual", "url", "conversation"])(
    "preserves a %s agent choice when the project default changes",
    async (source) => {
      const props = {
        ...baseParams,
        projectDefaultAgentId: "agent-1",
        urlAgentId: source === "url" ? "agent-1" : undefined,
        routeConversationId: source === "conversation" ? "conv-1" : undefined,
      };
      const { result, rerender } = renderHook(
        (params) => useInitialChatModelState(params),
        { initialProps: props },
      );
      await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
      if (source === "manual") {
        act(() => result.current.onAgentChange("agent-1"));
      }

      rerender({ ...props, projectDefaultAgentId: "agent-2" });

      expect(result.current.agentId).toBe("agent-1");
      expect(result.current.modelId).toBe("uuid-gpt");
      expect(result.current.apiKeyId).toBe("key-openai");
    },
  );

  it("resets the resolved selection when leaving a conversation for the initial chat route", async () => {
    const { result, rerender } = renderHook(
      (props: ResetProps) => useInitialChatModelState(props),
      {
        initialProps: {
          ...baseParams,
          agents: resetAgents,
          routeConversationId: "conv-1",
        } as ResetProps,
      },
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("key-openai");

    // defined -> undefined: leaving a conversation for the new-chat route resets
    // the resolved agent/model/key (agentId -> null, modelId -> "", apiKeyId ->
    // null), so the next new chat re-resolves from scratch instead of inheriting
    // the prior selection. The reset clears agentId, which lets the agent-
    // resolution effect re-run and pick up the now-current org default; without
    // the reset the stale agentId would block re-resolution and keep agent-1.
    rerender({
      ...baseParams,
      agents: resetAgents,
      organization: { defaultAgentId: "agent-2" },
      routeConversationId: undefined,
    } as ResetProps);

    await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
    expect(result.current.modelId).toBe("uuid-claude");
    expect(result.current.apiKeyId).toBe("key-anthropic");
  });

  it("does not reset on a rerender while the conversation route stays defined", async () => {
    const { result, rerender } = renderHook(
      (props: ResetProps) => useInitialChatModelState(props),
      {
        initialProps: {
          ...baseParams,
          agents: resetAgents,
          routeConversationId: "conv-1",
        } as ResetProps,
      },
    );

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));

    // Same conversation id on rerender (and an unrelated org-default change):
    // the route did not go defined -> undefined, so the resolved selection is
    // preserved and the new org default is NOT applied.
    rerender({
      ...baseParams,
      agents: resetAgents,
      organization: { defaultAgentId: "agent-2" },
      routeConversationId: "conv-1",
    } as ResetProps);

    expect(result.current.agentId).toBe("agent-1");
    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("key-openai");
  });

  it("reset drops a manual model pick and re-resolves the agent's model", async () => {
    const { result } = renderHook(() => useInitialChatModelState(baseParams));

    await waitFor(() => expect(result.current.agentId).toBe("agent-1"));
    act(() => result.current.onModelChange("uuid-gpt-mini"));
    act(() => result.current.onResetModelOverride());

    expect(result.current.modelId).toBe("uuid-gpt");
    expect(result.current.apiKeyId).toBe("key-openai");
  });

  describe("with the data in the cache on the first render", () => {
    it("starts on the organization's default agent and its model in that render", () => {
      const renders: Array<{ agentId: string | null; modelId: string }> = [];
      renderHook(() => {
        const state = useInitialChatModelState({
          ...baseParams,
          organization: { defaultAgentId: "agent-2" },
        });
        renders.push({ agentId: state.agentId, modelId: state.modelId });
        return state;
      });

      // The first render, before any effect: a server render draws the same
      // composer, and no later render switches agents.
      expect(renders[0]?.agentId).toBe("agent-2");
      expect(renders[0]?.modelId).not.toBe("");
      expect(new Set(renders.map((r) => r.agentId))).toEqual(
        new Set(["agent-2"]),
      );
    });

    it("saves a first-render choice as the effect would", async () => {
      renderHook(() =>
        useInitialChatModelState({
          ...baseParams,
          defaultAgentId: "agent-2",
        }),
      );

      await waitFor(() =>
        expect(localStorage.getItem(CHAT_STORAGE_KEYS.selectedAgent)).toBe(
          "agent-2",
        ),
      );
    });

    it("waits for the effect when a saved pick could outrank the fallback", async () => {
      localStorage.setItem(CHAT_STORAGE_KEYS.selectedAgent, "agent-2");

      const { result } = renderHook(() => useInitialChatModelState(baseParams));

      // The server cannot read the saved pick, so the first render does not
      // guess; the saved agent wins once the effect runs.
      await waitFor(() => expect(result.current.agentId).toBe("agent-2"));
    });

    it("never resolves before the keys it would pair the model with are loaded", () => {
      const { result } = renderHook(() =>
        useInitialChatModelState({
          ...baseParams,
          organization: { defaultAgentId: "agent-2" },
          isApiKeysLoading: true,
        }),
      );

      expect(result.current.agentId).toBeNull();
    });
  });
});

describe("PR 8485 live project default regression", () => {
  const choices = [
    { id: "agent-1", modelId: "uuid-gpt", llmApiKeyId: "key-openai" },
    { id: "agent-2", modelId: "uuid-claude", llmApiKeyId: "key-anthropic" },
  ];
  it("uses the changed project default after a refresh/remount", async () => {
    const props = {
      ...baseParams,
      agents: choices,
      projectDefaultAgentId: "agent-1",
    };
    const first = renderHook(() => useInitialChatModelState(props));
    await waitFor(() => expect(first.result.current.agentId).toBe("agent-1"));
    first.unmount();
    const second = renderHook(() =>
      useInitialChatModelState({ ...props, projectDefaultAgentId: "agent-2" }),
    );
    await waitFor(() => expect(second.result.current.agentId).toBe("agent-2"));
    expect(second.result.current.modelId).toBe("uuid-claude");
    expect(second.result.current.apiKeyId).toBe("key-anthropic");
  });
});
