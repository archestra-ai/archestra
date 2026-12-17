import { defaultThresholds } from "@archestra/dreamer-rs";
import { LlmProviderApiKeyModelLinkModel, OrganizationModel } from "@/models";
import DreamerSettingsModel from "@/models/dreamer-settings";
import { getAvailableLlmProviderApiKeys } from "@/services/llm-provider-api-key";
import { ApiError } from "@/types";
import type {
  DreamerSettings,
  DreamerThresholds,
  PutDreamerSettingsBody,
} from "@/types/dreamer";

/**
 * The organization's settings of the dreamer: the LLM key and the model of
 * the Miner, the same of the run (the Grouper and the Curator), and the
 * thresholds of the steps. A step with no key uses the organization's
 * default key and model.
 */
export async function getDreamerSettings(
  organizationId: string,
): Promise<DreamerSettings> {
  const row = await DreamerSettingsModel.find(organizationId);
  const defaults = pipelineThresholds();
  return {
    minerLlmApiKeyId: row?.minerLlmApiKeyId ?? null,
    minerModelId: row?.minerModelId ?? null,
    runLlmApiKeyId: row?.runLlmApiKeyId ?? null,
    runModelId: row?.runModelId ?? null,
    thresholds: { ...defaults, ...row?.thresholds },
    defaultThresholds: defaults,
    updatedAt: row?.updatedAt ?? null,
  };
}

/** A key must be one the caller may use, and the model one of that key's. */
export async function putDreamerSettings(params: {
  organizationId: string;
  userId: string;
  body: PutDreamerSettingsBody;
}): Promise<DreamerSettings> {
  const { organizationId, userId, body } = params;
  const available = await getAvailableLlmProviderApiKeys({
    query: {},
    userId,
    organizationId,
  });
  for (const [keyId, modelId] of [
    [body.minerLlmApiKeyId, body.minerModelId],
    [body.runLlmApiKeyId, body.runModelId],
  ]) {
    if (!keyId || !modelId) continue;
    if (!available.some(({ id }) => id === keyId)) {
      throw new ApiError(400, "Choose an LLM API key you may use.");
    }
    const models =
      await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId);
    if (!models.some(({ id }) => id === modelId)) {
      throw new ApiError(400, "Choose a model of the chosen LLM API key.");
    }
  }
  await DreamerSettingsModel.put({ organizationId, ...body });
  return getDreamerSettings(organizationId);
}

/**
 * The key and the model of a step: the settings' key and model, else the
 * organization's default key and model. Null when there is none.
 */
export async function resolveDreamerModel(
  organizationId: string,
  step: "miner" | "run",
) {
  const row = await DreamerSettingsModel.find(organizationId);
  let keyId = step === "miner" ? row?.minerLlmApiKeyId : row?.runLlmApiKeyId;
  let modelId = step === "miner" ? row?.minerModelId : row?.runModelId;
  if (!keyId || !modelId) {
    const organization = await OrganizationModel.getById(organizationId);
    keyId = organization?.defaultLlmApiKeyId ?? null;
    modelId = organization?.defaultModelId ?? null;
  }
  if (!keyId || !modelId) return null;
  const model = (
    await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId)
  ).find(({ id }) => id === modelId);
  return model ? { keyId, model } : null;
}

/** The organization's thresholds, as `dreamer_core::Thresholds` reads them. */
export async function coreThresholds(
  organizationId: string,
): Promise<Record<string, number>> {
  const row = await DreamerSettingsModel.find(organizationId);
  const t: DreamerThresholds = { ...pipelineThresholds(), ...row?.thresholds };
  return {
    min_prompts: t.minPrompts,
    min_minutes: t.minMinutes,
    insight_sessions: t.insightSessions,
    rule_sessions: t.ruleSessions,
    edit_sessions: t.editSessions,
    setup_sessions: t.setupSessions,
    skill_sessions: t.skillSessions,
    skill_days: t.skillDays,
    team_people: t.teamPeople,
  };
}

// === internal ===

function pipelineThresholds(): DreamerThresholds {
  const t = JSON.parse(defaultThresholds()) as Record<string, number>;
  return {
    minPrompts: t.min_prompts,
    minMinutes: t.min_minutes,
    insightSessions: t.insight_sessions,
    ruleSessions: t.rule_sessions,
    editSessions: t.edit_sessions,
    setupSessions: t.setup_sessions,
    skillSessions: t.skill_sessions,
    skillDays: t.skill_days,
    teamPeople: t.team_people,
  };
}
