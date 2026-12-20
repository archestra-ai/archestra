import { describe, expect, it } from "vitest";
import {
  type Agent,
  changedSections,
  createBody,
  type Draft,
  draftProblem,
  rebaseDraft,
  savedDraft,
  updateBody,
} from "./agent-draft";

function agent(fields: Partial<Agent> = {}): Agent {
  return {
    id: "a1",
    name: "Helper",
    description: "Answers questions",
    icon: null,
    systemPrompt: "Be brief",
    llmApiKeyId: "k1",
    modelId: "m1",
    modelPoolId: null,
    autoRouterId: null,
    suggestedPrompts: [],
    labels: [],
    accessAllTools: false,
    accessAllSubagents: true,
    builtIn: false,
    builtInAgentConfig: null,
    runtime: null,
    ...fields,
  } as unknown as Agent;
}

describe("savedDraft", () => {
  it("starts a new agent on All tools and All subagents", () => {
    const draft = savedDraft({ seed: {} });
    expect(draft.accessAllTools).toBe(true);
    expect(draft.accessAllSubagents).toBe(true);
    expect(draft.name).toBe("");
  });

  it("takes a template's name, prompt and icon", () => {
    const draft = savedDraft({
      seed: { name: "Claude Code", systemPrompt: "Code", icon: "x" },
    });
    expect(draft).toMatchObject({
      name: "Claude Code",
      systemPrompt: "Code",
      icon: "x",
    });
  });

  it("reads a saved agent's model choice", () => {
    expect(savedDraft({ agent: agent() }).model).toEqual({
      llmApiKeyId: "k1",
      modelId: "m1",
      modelPoolId: null,
      autoRouterId: null,
    });
  });
});

describe("changedSections", () => {
  const saved = savedDraft({ agent: agent() });
  const edit = (fields: Partial<Draft>) => ({ ...saved, ...fields });

  it("is empty for an untouched draft", () => {
    expect(
      changedSections({ saved, draft: saved, permissionsDirty: false }),
    ).toEqual([]);
  });

  it("ignores whitespace around the name and instructions", () => {
    expect(
      changedSections({
        saved,
        draft: edit({ name: " Helper ", systemPrompt: "Be brief\n" }),
        permissionsDirty: false,
      }),
    ).toEqual([]);
  });

  it("names each changed section", () => {
    expect(
      changedSections({
        saved,
        draft: edit({
          name: "Other",
          systemPrompt: "Be long",
          model: { ...saved.model, modelId: "m2" },
          suggestedPrompts: [{ summaryTitle: "Hi", prompt: "" }],
        }),
        permissionsDirty: true,
      }),
    ).toEqual([
      "Name",
      "Instructions",
      "Model",
      "Suggested prompts",
      "Who can use it",
    ]);
  });

  it("does not count a prompt row with no title", () => {
    expect(
      changedSections({
        saved,
        draft: edit({ suggestedPrompts: [{ summaryTitle: " ", prompt: "" }] }),
        permissionsDirty: false,
      }),
    ).toEqual([]);
  });
});

describe("updateBody", () => {
  it("sends the model only when it changed", () => {
    const saved = savedDraft({ agent: agent() });
    const body = updateBody({
      agent: agent(),
      saved,
      draft: { ...saved, name: "New" },
      labels: [],
    });
    expect(body).not.toHaveProperty("llmApiKeyId");
    expect(body.name).toBe("New");
  });

  it("clears the key and model for a pool", () => {
    const saved = savedDraft({ agent: agent() });
    const body = updateBody({
      agent: agent(),
      saved,
      draft: {
        ...saved,
        model: {
          llmApiKeyId: null,
          modelId: null,
          modelPoolId: "p1",
          autoRouterId: null,
        },
      },
      labels: [],
    });
    expect(body).toMatchObject({
      llmApiKeyId: null,
      modelId: null,
      modelPoolId: "p1",
    });
  });

  it("sends a built-in agent's instructions and model alone", () => {
    const builtIn = agent({
      builtIn: true,
      builtInAgentConfig: { name: "sre-agent" },
    } as Partial<Agent>);
    const saved = savedDraft({ agent: builtIn });
    const body = updateBody({
      agent: builtIn,
      saved,
      draft: { ...saved, systemPrompt: "  " },
      labels: [],
    });
    expect(body).toEqual({
      builtInAgentConfig: { name: "sre-agent" },
      systemPrompt: null,
    });
  });

  it("leaves a runtime agent's model to its runtime account", () => {
    const runtimeAgent = agent({ runtime: { image: "x" } } as Partial<Agent>);
    const saved = savedDraft({ agent: runtimeAgent });
    const body = updateBody({
      agent: runtimeAgent,
      saved,
      draft: { ...saved, model: { ...saved.model, modelId: "m9" } },
      labels: [],
    });
    expect(body).not.toHaveProperty("modelId");
  });
});

describe("createBody", () => {
  it("carries the grants and the access modes", () => {
    const draft = { ...savedDraft({ seed: {} }), name: " Bot " };
    const body = createBody({
      draft,
      labels: [],
      runtime: null,
      grants: [
        {
          subject: { type: "organization" },
          actions: ["read"],
          name: "Everyone",
        } as never,
      ],
    });
    expect(body).toMatchObject({
      name: "Bot",
      agentType: "agent",
      accessAllTools: true,
      accessAllSubagents: true,
      initialGrants: [{ subject: { type: "organization" }, actions: ["read"] }],
    });
    expect(body.initialGrants?.[0]).not.toHaveProperty("name");
  });

  it("leaves the model out of a runtime agent", () => {
    const body = createBody({
      draft: savedDraft({ seed: { name: "Codex" } }),
      labels: [],
      runtime: { image: "img" } as never,
      grants: [],
    });
    expect(body).not.toHaveProperty("llmApiKeyId");
    expect(body.runtime).toEqual({ image: "img" });
  });
});

describe("draftProblem", () => {
  it("asks for a name, except on a built-in agent", () => {
    const draft = savedDraft({ seed: {} });
    expect(draftProblem(draft, false)).toBe("Enter a name.");
    expect(draftProblem(draft, true)).toBeNull();
  });
});

describe("rebaseDraft", () => {
  it("follows the saved agent where the reader left a field alone", () => {
    const previous = savedDraft({ agent: agent() });
    const next = savedDraft({
      agent: agent({ accessAllTools: true, description: "New" }),
    });
    const draft = { ...previous, systemPrompt: "Typed" };
    expect(rebaseDraft({ previous, next, draft })).toEqual({
      ...next,
      systemPrompt: "Typed",
    });
  });
});
