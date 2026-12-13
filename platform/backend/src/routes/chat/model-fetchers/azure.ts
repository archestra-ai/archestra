import { azureModelEvidence, getAzureModelKind } from "@archestra/shared";
import {
  getAzureManagementBearerTokenProvider,
  getAzureOpenAiBearerTokenProvider,
  isAzureOpenAiEntraIdEnabled,
} from "@/clients/azure-openai-credentials";
import {
  buildAzureDeploymentsUrl,
  buildAzureModelsUrl,
  buildAzureOpenAiV1ModelsUrl,
  buildAzureV1DeploymentsUrl,
  extractAzureDeploymentName,
  normalizeAzureApiKey,
} from "@/clients/azure-url";
import config from "@/config";
import logger from "@/logging";
import type { AzureIdentity } from "@/types";
import type { ModelFetchOptions, ModelInfo } from "./types";

export async function fetchAzureModels(
  apiKey: string,
  baseUrlOverride?: string | null,
  extraHeaders?: Record<string, string> | null,
  opts?: ModelFetchOptions,
): Promise<ModelInfo[]> {
  const models = await listAzureModels(
    apiKey,
    baseUrlOverride,
    extraHeaders,
    opts?.azureIdentity,
  );
  return models.map(markAzureDecisionModel);
}

/**
 * Microsoft's decision models (`Microsoft-Decision-*`) answer Foundry's
 * decisions endpoint only: a `decisions` output and no text keeps them out of
 * chat pickers and offers them to the auto-routing decision-model picker.
 */
function markAzureDecisionModel(model: ModelInfo): ModelInfo {
  if (!/^microsoft-decision-/i.test(model.underlyingModelName ?? model.id)) {
    return model;
  }
  return {
    ...model,
    capabilities: {
      ...model.capabilities,
      outputModalities: ["decisions"],
      authoritative: true,
    },
  };
}

async function listAzureModels(
  apiKey: string,
  baseUrlOverride?: string | null,
  extraHeaders?: Record<string, string> | null,
  identity?: AzureIdentity | null,
): Promise<ModelInfo[]> {
  const baseUrl = baseUrlOverride || config.llm.azure.baseUrl;
  if (!baseUrl) {
    return [];
  }

  const url = buildAzureDeploymentsUrl({ baseUrl });
  const deploymentName = extractAzureDeploymentName(baseUrl);
  const v1ModelsUrl = buildAzureOpenAiV1ModelsUrl(baseUrl);
  const modelsUrl = buildAzureModelsUrl({
    apiVersion: config.llm.azure.apiVersion,
    baseUrl,
  });
  if (v1ModelsUrl) {
    // An explicit key belongs to this endpoint. Ambient Entra credentials may
    // see another account or a same-named Foundry project in a different scope.
    const deployments = apiKey
      ? []
      : await tryAzureManagementDeployments(baseUrl, { identity });
    if (deployments.length > 0) {
      return deployments;
    }

    // /openai/v1/models answers with the regional catalog, not this resource's
    // deployments, and Azure rejects a catalog id as `model` with a 404. Ask
    // the classic data plane what is actually deployed before settling for it.
    const v1DeploymentsUrl = buildAzureV1DeploymentsUrl(baseUrl);
    if (v1DeploymentsUrl) {
      const dataPlaneDeployments = await fetchAzureDeploymentList({
        apiKey,
        extraHeaders,
        url: v1DeploymentsUrl,
        baseUrl,
        identity,
      });
      if (dataPlaneDeployments.length > 0) {
        return dataPlaneDeployments;
      }
    }

    return fetchAzureModelList({
      apiKey,
      extraHeaders,
      url: v1ModelsUrl,
      baseUrl,
      identity,
    });
  }

  if (!url) {
    logger.warn({ baseUrl }, "Could not extract Azure endpoint from baseUrl");
    return [];
  }

  try {
    // Azure lists deployments at GET /openai/deployments?api-version=...
    // and returns { data: [{ id, ... }] }, which we map into ModelInfo.
    const authHeaders = await getAzureAuthHeaders(apiKey, baseUrl, identity);
    const response = await fetch(url, {
      headers: {
        ...(extraHeaders ?? {}),
        ...authHeaders,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error(
        { status: response.status, error: errorText },
        "Failed to fetch Azure deployments",
      );
      if (modelsUrl && !apiKey) {
        const deployments = await tryAzureManagementDeployments(baseUrl, {
          identity,
          warnOnEmpty: true,
        });
        if (deployments.length > 0) {
          return deployments;
        }
      }
      return fallbackToConfiguredDeployment(deploymentName);
    }

    const data = (await response.json()) as {
      data?: {
        id: string;
        model?: string;
        capabilities?: Record<string, unknown>;
      }[];
    };
    const models = (data.data ?? []).map((dep) => ({
      id: dep.id,
      displayName: dep.id,
      provider: "azure" as const,
      capabilities: azureMediaCapabilities(dep.model, dep.capabilities),
      azureCapabilities: azureModelEvidence({
        underlyingModelName: dep.model,
        capabilities: dep.capabilities,
        source: "deployment",
      }),
      // Data-plane deployments carry the backing model name; use it for pricing.
      ...(dep.model ? { underlyingModelName: dep.model } : {}),
    }));
    return models.length > 0
      ? models
      : fallbackToConfiguredDeployment(deploymentName);
  } catch (error) {
    logger.error({ error }, "Error fetching Azure deployments");
    if (modelsUrl && !apiKey) {
      const deployments = await tryAzureManagementDeployments(baseUrl, {
        identity,
        warnOnEmpty: true,
      });
      if (deployments.length > 0) {
        return deployments;
      }
    }
    return fallbackToConfiguredDeployment(deploymentName);
  }
}

/**
 * Read the classic data-plane deployment listing. Absent on some resources, so
 * an unavailable listing is not an error — the caller falls back.
 */
async function fetchAzureDeploymentList(params: {
  apiKey: string;
  baseUrl: string;
  extraHeaders?: Record<string, string> | null;
  identity?: AzureIdentity | null;
  url: string;
}): Promise<ModelInfo[]> {
  try {
    const authHeaders = await getAzureAuthHeaders(
      params.apiKey,
      params.baseUrl,
      params.identity,
    );
    const response = await fetch(params.url, {
      headers: {
        ...(params.extraHeaders ?? {}),
        ...authHeaders,
      },
    });

    if (!response.ok) {
      logger.debug(
        { status: response.status },
        "Azure data-plane deployment listing unavailable",
      );
      return [];
    }

    const data = (await response.json()) as {
      data?: {
        id: string;
        model?: string;
        capabilities?: Record<string, unknown>;
      }[];
    };

    return (data.data ?? []).map((deployment) => ({
      id: deployment.id,
      displayName: deployment.id,
      provider: "azure" as const,
      capabilities: azureMediaCapabilities(
        deployment.model,
        deployment.capabilities,
      ),
      azureCapabilities: azureModelEvidence({
        underlyingModelName: deployment.model,
        capabilities: deployment.capabilities,
        source: "deployment",
      }),
      // Deployments carry the backing model name; use it for pricing.
      ...(deployment.model ? { underlyingModelName: deployment.model } : {}),
    }));
  } catch (error) {
    logger.debug({ error }, "Azure data-plane deployment listing failed");
    return [];
  }
}

async function fetchAzureModelList(params: {
  apiKey: string;
  baseUrl: string;
  extraHeaders?: Record<string, string> | null;
  identity?: AzureIdentity | null;
  url: string;
}): Promise<ModelInfo[]> {
  try {
    const authHeaders = await getAzureAuthHeaders(
      params.apiKey,
      params.baseUrl,
      params.identity,
    );
    const response = await fetch(params.url, {
      headers: {
        ...(params.extraHeaders ?? {}),
        ...authHeaders,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error(
        { status: response.status, error: errorText },
        "Failed to fetch Azure models",
      );
      return [];
    }

    const data = (await response.json()) as {
      data?: {
        id: string;
        capabilities?: { chat_completion?: boolean };
      }[];
    };

    return (data.data ?? [])
      .filter(
        (model) =>
          model.capabilities?.chat_completion !== false ||
          isAzureEmbeddingModelId(model.id) ||
          getAzureModelKind(model.id) !== "text",
      )
      .map((model) => ({
        id: model.id,
        displayName: model.id,
        provider: "azure" as const,
        capabilities: azureMediaCapabilities(model.id),
        azureCapabilities: azureModelEvidence({
          underlyingModelName: model.id,
          source: "catalog",
          capabilities: model.capabilities,
        }),
      }));
  } catch (error) {
    logger.error({ error }, "Error fetching Azure models");
    return [];
  }
}

async function tryAzureManagementDeployments(
  baseUrl: string,
  options?: { identity?: AzureIdentity | null; warnOnEmpty?: boolean },
): Promise<ModelInfo[]> {
  const deployments = await fetchAzureManagementDeployments(
    baseUrl,
    options?.identity,
  );
  if (deployments.length === 0 && options?.warnOnEmpty) {
    logger.warn(
      { baseUrl },
      "Azure deployment discovery failed and management deployment discovery returned no deployments; not falling back to the model catalog for resource-level Azure OpenAI URL",
    );
  }

  return deployments;
}

async function fetchAzureManagementDeployments(
  baseUrl: string,
  identity?: AzureIdentity | null,
): Promise<ModelInfo[]> {
  if (!isAzureOpenAiEntraIdEnabled()) {
    return [];
  }

  const accountName = extractAzureResourceName(baseUrl);
  if (!accountName) {
    return [];
  }

  try {
    const tokenProvider = getAzureManagementBearerTokenProvider(identity);
    const headers = { Authorization: `Bearer ${await tokenProvider()}` };
    // A connection that names its subscription is searched there only: the
    // identity may reach same-named resources in subscriptions it must not use.
    const subscriptions = identity?.subscriptionId
      ? [identity.subscriptionId]
      : await fetchAzureSubscriptions(headers);
    let accountResourceIds = await fetchAzureCognitiveServicesAccountIds({
      accountName,
      subscriptions,
      headers,
    });
    if (accountResourceIds.length === 0) {
      accountResourceIds =
        await fetchAzureCognitiveServicesAccountIdsForProject({
          projectName: accountName,
          subscriptions,
          headers,
        });
    }

    for (const accountResourceId of accountResourceIds) {
      const deployments = await fetchAzureManagementDeploymentsForAccount({
        accountResourceId,
        headers,
      });
      if (deployments.length > 0) {
        return deployments;
      }
    }
  } catch (error) {
    logger.error({ error }, "Error fetching Azure deployments from management");
  }

  return [];
}

async function fetchAzureCognitiveServicesAccountIds(params: {
  accountName: string;
  subscriptions: string[];
  headers: Record<string, string>;
}): Promise<string[]> {
  const safeAccountName = params.accountName.replace(/'/g, "''");
  const filter = `resourceType eq 'Microsoft.CognitiveServices/accounts' and name eq '${safeAccountName}'`;
  const resources = await fetchAzureResourcesForSubscriptions({
    subscriptions: params.subscriptions,
    headers: params.headers,
    filter,
    errorMessage: "Failed to find Azure Cognitive Services account",
  });

  return resources
    .map((resource) => resource.id)
    .filter((id): id is string => Boolean(id));
}

async function fetchAzureCognitiveServicesAccountIdsForProject(params: {
  projectName: string;
  subscriptions: string[];
  headers: Record<string, string>;
}): Promise<string[]> {
  const resources = await fetchAzureResourcesForSubscriptions({
    subscriptions: params.subscriptions,
    headers: params.headers,
    filter: "resourceType eq 'Microsoft.CognitiveServices/accounts/projects'",
    errorMessage: "Failed to find Azure Cognitive Services project",
  });

  return [
    ...new Set(
      resources
        .filter((resource) =>
          isAzureProjectResourceIdForProject(resource.id, params.projectName),
        )
        .map((resource) => extractAccountResourceIdFromProjectId(resource.id))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
}

async function fetchAzureSubscriptions(
  headers: Record<string, string>,
): Promise<string[]> {
  const url = new URL("https://management.azure.com/subscriptions");
  url.searchParams.set("api-version", "2020-01-01");

  const response = await fetch(url, { headers });
  if (!response.ok) {
    const errorText = await response.text();
    logger.error(
      { status: response.status, error: errorText },
      "Failed to fetch Azure subscriptions",
    );
    return [];
  }

  const data = (await response.json()) as {
    value?: { subscriptionId?: string }[];
  };
  return (data.value ?? [])
    .map((subscription) => subscription.subscriptionId)
    .filter((subscriptionId): subscriptionId is string =>
      Boolean(subscriptionId),
    );
}

async function fetchAzureResourcesForSubscriptions(params: {
  subscriptions: string[];
  headers: Record<string, string>;
  filter: string;
  errorMessage: string;
}): Promise<{ id?: string }[]> {
  const resourceLists = await Promise.all(
    params.subscriptions.map(async (subscriptionId) => {
      const url = new URL(
        `https://management.azure.com/subscriptions/${encodeURIComponent(subscriptionId)}/resources`,
      );
      url.searchParams.set("api-version", "2021-04-01");
      url.searchParams.set("$filter", params.filter);

      const response = await fetch(url, { headers: params.headers });
      if (!response.ok) {
        const errorText = await response.text();
        logger.error(
          { status: response.status, error: errorText, subscriptionId },
          params.errorMessage,
        );
        return [];
      }

      const data = (await response.json()) as { value?: { id?: string }[] };
      return data.value ?? [];
    }),
  );

  return resourceLists.flat();
}

async function fetchAzureManagementDeploymentsForAccount(params: {
  accountResourceId: string;
  headers: Record<string, string>;
}): Promise<ModelInfo[]> {
  if (!isAzureAccountResourceId(params.accountResourceId)) {
    logger.error(
      { accountResourceId: params.accountResourceId },
      "Unexpected Azure Cognitive Services account resource ID",
    );
    return [];
  }

  const url = new URL(
    `https://management.azure.com${params.accountResourceId}/deployments`,
  );
  url.searchParams.set("api-version", "2024-10-01");

  const response = await fetch(url, { headers: params.headers });
  if (!response.ok) {
    const errorText = await response.text();
    logger.error(
      { status: response.status, error: errorText },
      "Failed to fetch Azure deployments from management",
    );
    return [];
  }

  const data = (await response.json()) as {
    value?: {
      name?: string;
      properties?: {
        provisioningState?: string;
        model?: { name?: string; format?: string };
      };
    }[];
  };

  return (data.value ?? [])
    .filter(
      (deployment) => deployment.properties?.provisioningState !== "Failed",
    )
    .filter((deployment): deployment is typeof deployment & { name: string } =>
      Boolean(deployment.name),
    )
    .map((deployment) => ({
      id: deployment.name,
      displayName: deployment.name,
      provider: "azure" as const,
      capabilities: azureMediaCapabilities(deployment.properties?.model?.name),
      azureCapabilities: azureModelEvidence({
        underlyingModelName: deployment.properties?.model?.name,
        modelFormat: deployment.properties?.model?.format,
        source: "deployment",
      }),
      // Management deployments expose the backing model name; use it for pricing.
      ...(deployment.properties?.model?.name
        ? { underlyingModelName: deployment.properties.model.name }
        : {}),
    }));
}

async function getAzureAuthHeaders(
  apiKey: string | undefined,
  baseUrl?: string,
  identity?: AzureIdentity | null,
): Promise<Record<string, string>> {
  if (apiKey) {
    return { "api-key": normalizeAzureApiKey(apiKey) ?? "" };
  }

  if (!isAzureOpenAiEntraIdEnabled()) {
    return { "api-key": "" };
  }

  const tokenProvider = getAzureOpenAiBearerTokenProvider(baseUrl, identity);
  return { Authorization: `Bearer ${await tokenProvider()}` };
}

function fallbackToConfiguredDeployment(
  deploymentName: string | null,
): ModelInfo[] {
  if (!deploymentName) {
    return [];
  }

  return [
    {
      id: deploymentName,
      displayName: deploymentName,
      provider: "azure",
    },
  ];
}

function isAzureEmbeddingModelId(modelId: string): boolean {
  return modelId.toLowerCase().includes("embedding");
}

function extractAzureResourceName(baseUrl: string): string | null {
  try {
    const hostname = new URL(baseUrl).hostname;
    for (const suffix of AZURE_RESOURCE_HOST_SUFFIXES) {
      if (hostname.endsWith(suffix)) {
        return hostname.slice(0, -suffix.length);
      }
    }
  } catch {
    return null;
  }

  return null;
}

function isAzureProjectResourceIdForProject(
  projectResourceId: string | undefined,
  projectName: string,
): boolean {
  if (!projectResourceId) {
    return false;
  }

  const segments = projectResourceId.split("/");
  const projectsIndex = segments.findIndex(
    (segment) => segment.toLowerCase() === "projects",
  );
  if (projectsIndex === -1) {
    return false;
  }

  return (
    segments[projectsIndex + 1]?.toLowerCase() === projectName.toLowerCase()
  );
}

function extractAccountResourceIdFromProjectId(
  projectResourceId: string | undefined,
): string | null {
  if (!projectResourceId) {
    return null;
  }

  const match = projectResourceId.match(
    /^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[^/]+)\/projects\/[^/]+$/i,
  );
  return match?.[1] ?? null;
}

function isAzureAccountResourceId(accountResourceId: string): boolean {
  return /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[^/]+$/i.test(
    accountResourceId,
  );
}

const AZURE_RESOURCE_HOST_SUFFIXES = [
  ".openai.azure.com",
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
];

function azureMediaCapabilities(
  modelName?: string,
  capabilities?: Record<string, unknown>,
): ModelInfo["capabilities"] {
  const evidence = azureModelEvidence({
    underlyingModelName: modelName,
    capabilities,
    source: "deployment",
  });
  switch (evidence?.kind) {
    case "image":
      return {
        inputModalities: ["text"],
        outputModalities: ["image"],
        supportsToolCalling: false,
      };
    case "audio":
      return {
        inputModalities: ["text", "audio"],
        outputModalities: ["text", "audio"],
        supportsToolCalling: false,
      };
    case "realtime":
      return {
        inputModalities: ["text", "audio"],
        outputModalities: ["text", "audio"],
        supportsToolCalling: false,
      };
    case "translation":
      return {
        inputModalities: ["audio"],
        outputModalities: ["text", "audio"],
        supportsToolCalling: false,
      };
    default:
      return undefined;
  }
}
