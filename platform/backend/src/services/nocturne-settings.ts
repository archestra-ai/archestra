import type * as Wire from "@archestra/nocturne-rs/wire";
import {
  type NocturneAdminSettings,
  type NocturneRepoAccess,
  type NocturneSettings,
  type NocturneThresholds,
  type NocturneUserSettings,
  MIN_TEAM_PEOPLE,
  type PutNocturneAdminSettingsBody,
  type PutNocturneSettingsBody,
  type PutNocturneUserSettingsBody,
} from "@archestra/shared/nocturne";
import { LlmProviderApiKeyModelLinkModel, OrganizationModel } from "@/models";
import NocturneSettingsModel, {
  adminSettingsOf,
} from "@/models/nocturne-settings";
import NocturneUserSettingsModel from "@/models/nocturne-user-settings";
import GithubAppConfigModel from "@/models/github-app-config";
import GithubPatModel from "@/models/github-pat";
import { CredentialAccess } from "@/services/credential-access";
import { nocturneCore } from "@/services/nocturne-pipeline/core";
import { getAvailableLlmProviderApiKeys } from "@/services/llm-provider-api-key";
import { ApiError } from "@/types";
import { decisionTarget, offersDecisionModel } from "./nocturne-decisions";

/**
 * The organization's settings of the nocturne: the LLM key and the model of
 * the Miner, the same of the run (the Curator, and the Grouper unless it has
 * its own), whether the Miner batches, and the thresholds of the steps. A step with no key uses the organization's
 * default key and model. The repository access is apart: admins only.
 */
export async function getNocturneSettings(
  organizationId: string,
): Promise<NocturneSettings> {
  const row = await NocturneSettingsModel.find(organizationId);
  const defaults = pipelineThresholds();
  return {
    minerLlmApiKeyId: row?.minerLlmApiKeyId ?? null,
    minerModelId: row?.minerModelId ?? null,
    runLlmApiKeyId: row?.runLlmApiKeyId ?? null,
    runModelId: row?.runModelId ?? null,
    grouperLlmApiKeyId: row?.grouperLlmApiKeyId ?? null,
    grouperModelId: row?.grouperModelId ?? null,
    minerBatch: row?.minerBatch ?? false,
    ...adminSettingsOf(row),
    thresholds: storedThresholds(row?.thresholds, defaults),
    defaultThresholds: defaults,
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * A key must be one the caller may use, and the model one of that key's. With
 * no key of its own, the Grouper's model must be one of the run's key, or of
 * the organization's default key when the run has none.
 */
export async function putNocturneSettings(params: {
  organizationId: string;
  userId: string;
  body: PutNocturneSettingsBody;
}): Promise<NocturneSettings> {
  const { organizationId, userId, body } = params;
  const available = await getAvailableLlmProviderApiKeys({
    query: {},
    userId,
    organizationId,
  });
  for (const [keyId, modelId] of [
    [body.minerLlmApiKeyId, body.minerModelId],
    [body.runLlmApiKeyId, body.runModelId],
    [body.grouperLlmApiKeyId, body.grouperModelId],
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
  if (body.grouperModelId && !body.grouperLlmApiKeyId) {
    const keyId =
      body.runLlmApiKeyId ??
      (await OrganizationModel.getById(organizationId))?.defaultLlmApiKeyId;
    const models = keyId
      ? await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId)
      : [];
    if (!models.some(({ id }) => id === body.grouperModelId)) {
      throw new ApiError(
        400,
        "Choose a Grouper model of the run's LLM API key.",
      );
    }
  }
  await NocturneSettingsModel.put({ organizationId, ...body });
  return getNocturneSettings(organizationId);
}

/**
 * The key and the model of a step: the settings' key and model, else the
 * organization's default key and model. The Grouper uses its own key while
 * that key still has its model, else the run's key: with its own model if
 * that key has it, else the run's model. Null when there is none.
 */
export async function resolveNocturneModel(
  organizationId: string,
  step: "miner" | "run" | "grouper",
) {
  const row = await NocturneSettingsModel.find(organizationId);
  const grouperModelId = step === "grouper" ? row?.grouperModelId : null;
  if (grouperModelId && row?.grouperLlmApiKeyId) {
    const model = (
      await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(
        row.grouperLlmApiKeyId,
      )
    ).find(({ id }) => id === grouperModelId);
    if (model) return { keyId: row.grouperLlmApiKeyId, model };
  }
  let keyId = step === "miner" ? row?.minerLlmApiKeyId : row?.runLlmApiKeyId;
  let modelId = step === "miner" ? row?.minerModelId : row?.runModelId;
  if (!keyId || !modelId) {
    const organization = await OrganizationModel.getById(organizationId);
    keyId = organization?.defaultLlmApiKeyId ?? null;
    modelId = organization?.defaultModelId ?? null;
  }
  if (!keyId || !modelId) return null;
  const models =
    await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId);
  const model =
    models.find(({ id }) => id === grouperModelId) ??
    models.find(({ id }) => id === modelId);
  return model ? { keyId, model } : null;
}

export async function getNocturneRepoAccess(
  organizationId: string,
): Promise<NocturneRepoAccess> {
  return NocturneSettingsModel.findRepoAccessForAudit(organizationId);
}

/**
 * The credential must be a GitHub App or a GitHub token of the organization
 * that the caller may use: it reads the listed repositories and opens pull
 * requests in them. The allowlist is stored canonical, and empty as null: no
 * repository is cloned with the credential, public ones still anonymously.
 */
export async function putNocturneRepoAccess(params: {
  organizationId: string;
  userId: string;
  body: NocturneRepoAccess;
}): Promise<NocturneRepoAccess> {
  const { organizationId, userId, body } = params;
  if (body.githubAppConfigId) {
    const credential =
      (await GithubAppConfigModel.findByIdForOrganization({
        id: body.githubAppConfigId,
        organizationId,
      })) ??
      (await GithubPatModel.findByIdForOrganization({
        id: body.githubAppConfigId,
        organizationId,
      }));
    if (!credential) {
      throw new ApiError(
        400,
        "Choose a GitHub App or a GitHub token of this organization.",
      );
    }
    await CredentialAccess.require({
      organizationId,
      userId,
      id: credential.id,
      action: "use",
    });
  }
  const repos = body.repoAllowlist?.map((entry) => {
    // A remote, or the canonical `host/owner/repo` the settings show.
    const repo =
      nocturneCore.canonicalRepo({ remote: entry }) ??
      nocturneCore.canonicalRepo({ remote: `https://${entry.trim()}` });
    if (!repo) {
      throw new ApiError(
        400,
        `Write each repository as host/owner/repo: ${entry}`,
      );
    }
    return repo;
  });
  await NocturneSettingsModel.putRepoAccess({
    organizationId,
    githubAppConfigId: body.githubAppConfigId,
    // `[]` denies every repository; only null leaves public reads open.
    repoAllowlist: repos ? [...new Set(repos)] : null,
  });
  return getNocturneRepoAccess(organizationId);
}

/**
 * The decision key and model must be ones a run can use (`decisionTarget`),
 * and the model one the key serves as a decision model.
 */
export async function putNocturneAdminSettings(params: {
  organizationId: string;
  body: PutNocturneAdminSettingsBody;
}): Promise<NocturneAdminSettings> {
  const { organizationId, body } = params;
  if (body.decision) {
    const target = await decisionTarget({
      organizationId,
      llmApiKeyId: body.decision.llmApiKeyId,
      modelId: body.decision.modelId,
    });
    if (!target.ok) throw decisionRefusal(target.problem);
    if (!(await offersDecisionModel(target.key, target.model))) {
      throw decisionRefusal("model");
    }
  }
  await NocturneSettingsModel.putAdminSettings({
    organizationId,
    instructions: storedInstructions(body.instructions),
    decisionLlmApiKeyId: body.decision?.llmApiKeyId ?? null,
    decisionModelId: body.decision?.modelId ?? null,
  });
  return NocturneSettingsModel.findAdminSettingsForAudit(organizationId);
}

export async function getNocturneUserSettings(params: {
  organizationId: string;
  userId: string;
}): Promise<NocturneUserSettings> {
  const row = await NocturneUserSettingsModel.find(params);
  return {
    instructions: row?.instructions ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function putNocturneUserSettings(params: {
  organizationId: string;
  userId: string;
  body: PutNocturneUserSettingsBody;
}): Promise<NocturneUserSettings> {
  const row = await NocturneUserSettingsModel.put({
    organizationId: params.organizationId,
    userId: params.userId,
    instructions: storedInstructions(params.body.instructions),
  });
  return { instructions: row.instructions, updatedAt: row.updatedAt };
}

/** The organization's thresholds, as `nocturne_core::Thresholds` reads them. */
export async function coreThresholds(
  organizationId: string,
): Promise<Wire.Thresholds> {
  const row = await NocturneSettingsModel.find(organizationId);
  const t = storedThresholds(row?.thresholds);
  return {
    min_prompts: t.minPrompts,
    min_minutes: t.minMinutes,
    insight_sessions: t.insightSessions,
    team_people: t.teamPeople,
  };
}

// === internal ===

/**
 * The stored thresholds over the pipeline's own. Settings an older version
 * stored may hold thresholds it no longer has, which are left out, and a
 * team of one person, which reads as the least team.
 */
function storedThresholds(
  stored: Partial<NocturneThresholds> | undefined,
  defaults = pipelineThresholds(),
): NocturneThresholds {
  const t = { ...defaults, ...stored };
  return {
    minPrompts: t.minPrompts,
    minMinutes: t.minMinutes,
    insightSessions: t.insightSessions,
    teamPeople: Math.max(MIN_TEAM_PEOPLE, t.teamPeople),
  };
}

function decisionRefusal(problem: "key" | "model"): ApiError {
  switch (problem) {
    case "key":
      return new ApiError(
        400,
        "Choose a Jev, OpenRouter or OpenAI key of this organization that is shared with the whole organization.",
      );
    case "model":
      return new ApiError(
        400,
        "Choose a decision model the key serves. Only a Jev key may leave the model unset.",
      );
  }
}

/** Trimmed by the body schema; nothing left is no steering. */
function storedInstructions(instructions: string | null): string | null {
  return instructions || null;
}

function pipelineThresholds(): NocturneThresholds {
  const t = nocturneCore.defaultThresholds();
  return {
    minPrompts: t.min_prompts,
    minMinutes: t.min_minutes,
    insightSessions: t.insight_sessions,
    teamPeople: t.team_people,
  };
}
