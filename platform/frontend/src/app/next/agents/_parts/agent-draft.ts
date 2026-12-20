import type { archestraApiTypes } from "@archestra/shared";
import { normalizeSuggestedPrompts } from "@/components/agent-form.utils";
import type { ProfileLabel } from "@/components/agent-labels";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";

export type Agent = archestraApiTypes.GetAgentResponses["200"];
type UpdateBody = archestraApiTypes.UpdateAgentData["body"];
type CreateBody = archestraApiTypes.CreateAgentData["body"];
export type AgentRuntime = NonNullable<CreateBody["runtime"]>;

/**
 * Which model the agent runs on: a provider key and one of its models, a
 * model pool, an auto router, or (all empty) the organization default.
 */
export type ModelChoice = {
  llmApiKeyId: string | null;
  modelId: string | null;
  modelPoolId: string | null;
  autoRouterId: string | null;
};

export type SuggestedPrompt = { summaryTitle: string; prompt: string };

/** What the page edits and saves with one bar. */
export type Draft = {
  name: string;
  description: string;
  icon: string | null;
  systemPrompt: string;
  model: ModelChoice;
  suggestedPrompts: SuggestedPrompt[];
  labels: ProfileLabel[];
  /** Saved agents switch these at once (with Undo); a new one keeps them here. */
  accessAllTools: boolean;
  accessAllSubagents: boolean;
};

/** What a New page starts from: a runtime template, or nothing. */
export type DraftSeed = {
  name?: string;
  description?: string;
  icon?: string | null;
  systemPrompt?: string;
  accessAllTools?: boolean;
  runtime?: AgentRuntime | null;
};

export const EMPTY_MODEL: ModelChoice = {
  llmApiKeyId: null,
  modelId: null,
  modelPoolId: null,
  autoRouterId: null,
};

/** The draft a saved agent, or a New page's seed, starts as. */
export function savedDraft(
  source: { agent: Agent } | { seed: DraftSeed },
): Draft {
  if ("seed" in source) {
    const seed = source.seed;
    return {
      name: seed.name ?? "",
      description: seed.description ?? "",
      icon: seed.icon ?? null,
      systemPrompt: seed.systemPrompt ?? "",
      model: EMPTY_MODEL,
      suggestedPrompts: [],
      labels: [],
      // New agents start on All tools and All subagents, as the old form.
      accessAllTools: seed.accessAllTools ?? true,
      accessAllSubagents: true,
    };
  }
  const agent = source.agent;
  return {
    name: agent.name,
    description: agent.description ?? "",
    icon: (agent.icon as string | null) ?? null,
    systemPrompt: agent.systemPrompt ?? "",
    model: {
      llmApiKeyId: agent.llmApiKeyId ?? null,
      modelId: agent.modelId ?? null,
      modelPoolId: agent.modelPoolId ?? null,
      autoRouterId: agent.autoRouterId ?? null,
    },
    suggestedPrompts: (agent.suggestedPrompts ?? []).map(
      ({ summaryTitle, prompt }) => ({ summaryTitle, prompt }),
    ),
    labels: agent.labels ?? [],
    accessAllTools: agent.accessAllTools ?? false,
    accessAllSubagents: agent.accessAllSubagents ?? false,
  };
}

/** The section names whose draft differs from what is saved, for the bar. */
export function changedSections({
  saved,
  draft,
  permissionsDirty,
}: {
  saved: Draft;
  draft: Draft;
  permissionsDirty: boolean;
}): string[] {
  const differs = (a: unknown, b: unknown) => hasUnsavedChanges(a, b);
  const labelPairs = (labels: ProfileLabel[]) =>
    labels.map(({ key, value }) => [key, value]);
  return [
    differs(saved.name, draft.name.trim()) && "Name",
    differs(saved.icon, draft.icon) && "Icon",
    differs(saved.description.trim(), draft.description.trim()) &&
      "Description",
    differs(saved.systemPrompt.trim(), draft.systemPrompt.trim()) &&
      "Instructions",
    differs(saved.model, draft.model) && "Model",
    differs(
      normalizeSuggestedPrompts(saved.suggestedPrompts),
      normalizeSuggestedPrompts(draft.suggestedPrompts),
    ) && "Suggested prompts",
    differs(labelPairs(saved.labels), labelPairs(draft.labels)) && "Labels",
    permissionsDirty && "Who can use it",
  ].filter((name): name is string => typeof name === "string");
}

/**
 * The PUT for a saved agent. A built-in agent keeps its other fields at
 * their shipped values, so it sends its instructions and model alone. A
 * runtime agent's model is its runtime account's, edited apart, so its
 * model fields are left out.
 */
export function updateBody({
  agent,
  saved,
  draft,
  labels,
}: {
  agent: Agent;
  saved: Draft;
  draft: Draft;
  /** The labels with any half-typed one added. */
  labels: ProfileLabel[];
}): UpdateBody {
  const modelChanged =
    !agent.runtime && hasUnsavedChanges(saved.model, draft.model);
  const model = modelChanged ? modelFields(draft.model) : {};
  if (agent.builtIn) {
    return {
      ...(agent.builtInAgentConfig && {
        builtInAgentConfig: agent.builtInAgentConfig,
      }),
      systemPrompt: draft.systemPrompt.trim() || null,
      ...model,
    } as UpdateBody;
  }
  return {
    name: draft.name.trim(),
    icon: draft.icon || null,
    description: draft.description.trim() || null,
    systemPrompt: draft.systemPrompt.trim() || null,
    ...model,
    labels,
    suggestedPrompts: normalizeSuggestedPrompts(draft.suggestedPrompts),
  };
}

/** The POST for a new agent, with its runtime and who can use it. */
export function createBody({
  draft,
  labels,
  runtime,
  grants,
}: {
  draft: Draft;
  labels: ProfileLabel[];
  runtime: AgentRuntime | null;
  grants: InitialPermissionGrant[];
}): CreateBody {
  return {
    name: draft.name.trim(),
    agentType: "agent",
    icon: draft.icon || null,
    ...(draft.description.trim() && {
      description: draft.description.trim(),
    }),
    systemPrompt: draft.systemPrompt.trim() || null,
    // A runtime agent's account is set on its page once it exists.
    ...(runtime ? {} : modelFields(draft.model)),
    suggestedPrompts: normalizeSuggestedPrompts(draft.suggestedPrompts),
    labels,
    accessAllTools: draft.accessAllTools,
    accessAllSubagents: draft.accessAllSubagents,
    ...(runtime && { runtime }),
    initialGrants: grants.map(({ subject, actions }) => ({ subject, actions })),
  };
}

function modelFields(model: ModelChoice) {
  return {
    llmApiKeyId: model.llmApiKeyId || null,
    modelId: model.modelId || null,
    modelPoolId: model.modelPoolId || null,
    autoRouterId: model.autoRouterId || null,
  };
}

/** Why the page can't be saved as it stands, or null. */
export function draftProblem(draft: Draft, isBuiltIn: boolean): string | null {
  if (!isBuiltIn && !draft.name.trim()) return "Enter a name.";
  return null;
}

/**
 * The draft after the saved agent changed under it (a save, an All/Manual
 * switch, another tab's edit): each field the reader left alone follows the
 * new saved value, and each one they changed keeps their edit.
 */
export function rebaseDraft({
  previous,
  next,
  draft,
}: {
  previous: Draft;
  next: Draft;
  draft: Draft;
}): Draft {
  const result = { ...draft };
  for (const key of Object.keys(next) as Array<keyof Draft>) {
    if (!hasUnsavedChanges(previous[key], draft[key])) {
      (result as Record<keyof Draft, unknown>)[key] = next[key];
    }
  }
  return result;
}
