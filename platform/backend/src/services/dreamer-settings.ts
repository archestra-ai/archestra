import { defaultThresholds } from "@archestra/dreamer-rs";
import {
  LlmProviderApiKeyModelLinkModel,
  OrganizationModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import DreamerSettingsModel from "@/models/dreamer-settings";
import GithubAppConfigModel from "@/models/github-app-config";
import { CredentialAccess } from "@/services/credential-access";
import { canonicalRepoOf } from "@/services/dreamer-canonical-repo";
import { getAvailableLlmProviderApiKeys } from "@/services/llm-provider-api-key";
import { ApiError } from "@/types";
import type {
  DreamerRepoAccess,
  DreamerSettings,
  DreamerThresholds,
  PutDreamerSettingsBody,
} from "@/types/dreamer";

/**
 * The organization's settings of the dreamer: the LLM key and the model of
 * the Miner, the same of the run (the Grouper and the Curator), the Grouper's
 * own model under the run's key, whether the Miner batches, and the
 * thresholds of the steps. A step with no key uses the organization's
 * default key and model. The repository access is apart: admins only. The
 * credential that opens pull requests with shared changes is apart from it.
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
    grouperModelId: row?.grouperModelId ?? null,
    minerBatch: row?.minerBatch ?? false,
    thresholds: { ...defaults, ...row?.thresholds },
    pullRequestCredentialId: row?.pullRequestCredentialId ?? null,
    defaultThresholds: defaults,
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * A key must be one the caller may use, and the model one of that key's. The
 * Grouper's model must be one of the run's key, or of the organization's
 * default key when the run has none. A newly chosen credential for pull
 * requests must give a GitHub token (a GitHub App, a GitHub sign-in or a
 * token) and be one the caller may use.
 */
export async function putDreamerSettings(params: {
  organizationId: string;
  userId: string;
  body: PutDreamerSettingsBody;
}): Promise<DreamerSettings> {
  const { organizationId, userId, body } = params;
  const current = await DreamerSettingsModel.find(organizationId);
  const pullRequestCredentialId =
    body.pullRequestCredentialId === undefined
      ? (current?.pullRequestCredentialId ?? null)
      : body.pullRequestCredentialId;
  if (
    pullRequestCredentialId &&
    pullRequestCredentialId !== current?.pullRequestCredentialId
  ) {
    const definition = await RuntimeCredentialDefinitionModel.findById({
      id: pullRequestCredentialId,
      organizationId,
    });
    if (!definition || !PULL_REQUEST_KINDS.has(definition.kind)) {
      throw new ApiError(
        400,
        "Choose a GitHub App, a GitHub sign-in or a GitHub token.",
      );
    }
    await CredentialAccess.requireUseOfKey({
      organizationId,
      userId,
      key: definition.key,
      message: `You don't have access to the "${definition.name}" credential, so you can't choose it. Ask an admin to share it with you.`,
    });
  }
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
  if (body.grouperModelId) {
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
  await DreamerSettingsModel.put({
    organizationId,
    ...body,
    pullRequestCredentialId,
  });
  return getDreamerSettings(organizationId);
}

/**
 * The key and the model of a step: the settings' key and model, else the
 * organization's default key and model. The Grouper runs under the run's
 * key, with its own model while that key still has it, else the run's model.
 * Null when there is none.
 */
export async function resolveDreamerModel(
  organizationId: string,
  step: "miner" | "run" | "grouper",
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
  const models =
    await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId);
  const grouperModelId = step === "grouper" ? row?.grouperModelId : null;
  const model =
    models.find(({ id }) => id === grouperModelId) ??
    models.find(({ id }) => id === modelId);
  return model ? { keyId, model } : null;
}

export async function getDreamerRepoAccess(
  organizationId: string,
): Promise<DreamerRepoAccess> {
  const row = await DreamerSettingsModel.find(organizationId);
  return {
    githubAppConfigId: row?.githubAppConfigId ?? null,
    repoAllowlist: row?.repoAllowlist ?? null,
  };
}

/**
 * The App must be a GitHub App config of the organization the caller may
 * read: a personal access token cannot be narrowed to one repository. The
 * allowlist is stored canonical, and empty as null: no repository is cloned
 * with the App, public ones still anonymously.
 */
export async function putDreamerRepoAccess(params: {
  organizationId: string;
  userId: string;
  body: DreamerRepoAccess;
}): Promise<DreamerRepoAccess> {
  const { organizationId, userId, body } = params;
  if (body.githubAppConfigId) {
    const app = await GithubAppConfigModel.findByIdForOrganization({
      id: body.githubAppConfigId,
      organizationId,
    });
    if (!app) {
      throw new ApiError(400, "Choose a GitHub App of this organization.");
    }
    await CredentialAccess.require({
      organizationId,
      userId,
      id: app.id,
      action: "read",
    });
  }
  const repos = (body.repoAllowlist ?? []).map((entry) => {
    // A remote, or the canonical `host/owner/repo` the settings show.
    const repo =
      canonicalRepoOf(entry) ?? canonicalRepoOf(`https://${entry.trim()}`);
    if (!repo) {
      throw new ApiError(
        400,
        `Write each repository as host/owner/repo: ${entry}`,
      );
    }
    return repo;
  });
  await DreamerSettingsModel.putRepoAccess({
    organizationId,
    githubAppConfigId: body.githubAppConfigId,
    repoAllowlist: repos.length > 0 ? [...new Set(repos)] : null,
  });
  return getDreamerRepoAccess(organizationId);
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

/** The credential kinds that give a GitHub token. */
const PULL_REQUEST_KINDS = new Set(["github_app", "github_app_user", "secret"]);
