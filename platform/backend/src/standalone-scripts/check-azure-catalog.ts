/**
 * Compares Azure AI Foundry's live model catalog with the rules in
 * `@archestra/shared/azure-models`, and reports where they disagree.
 *
 * A resource's data plane lists its deployments with the backing model's name
 * and no capability flags, so model sync types a deployment from the name
 * alone. The catalog does carry the flags. A name the rules type differently
 * from its flags is a deployment the proxy sends to the wrong route or
 * rejects, as Whisper (404 on the v1 route) and MAI-Image (refused as a text
 * model) once were.
 *
 * - `unrecognized`: the rules cannot place the name, so the proxy cannot
 *   route or check a deployment of it.
 * - `wrong-kind`: the rules place it in another kind than its flags say.
 * - `missing-operation`: an operation its flags name (speech, transcription)
 *   that the rules do not give it.
 *
 * Read-only and free: it lists the catalog of each region. The scheduled
 * model-catalog-check.yml workflow runs it and hands any drift to the CI
 * Fixer agent.
 *
 * Usage (Reader on the subscription; az login locally):
 *   AZURE_SUBSCRIPTION_ID=<id> [AZURE_CATALOG_REGIONS=eastus2,swedencentral] \
 *     pnpm --filter @backend check:azure-catalog
 * or, without credentials, a saved `locations/<region>/models` response:
 *   AZURE_CATALOG_FILE=models.json pnpm --filter @backend check:azure-catalog
 */
import "@/server/composition";
import {
  type AzureModelKind,
  type AzureModelOperation,
  azureModelEvidence,
} from "@archestra/shared/azure-models";
import {
  ClientAssertionCredential,
  DefaultAzureCredential,
  type TokenCredential,
} from "@azure/identity";
import { assertPortsBound } from "@/models/ports";
import {
  failCatalogCheck,
  finishCatalogCheck,
  githubOidcToken,
  markdownTable,
  readCatalogFile,
} from "./catalog-check-support";

// The composition module, imported first, bound the ports of the layers
// below; fail fast if it did not.
assertPortsBound();

const DEFAULT_REGIONS = ["eastus2", "swedencentral"];
const ARM = "https://management.azure.com";

/** One entry of `GET .../locations/<region>/models`. */
export interface AzureCatalogEntry {
  kind?: string;
  model?: {
    format?: string;
    name?: string;
    version?: string;
    lifecycleStatus?: string;
    deprecation?: { inference?: string };
    capabilities?: Record<string, string>;
    skus?: { name?: string }[];
  };
}

export type AzureDriftKind =
  | "unrecognized"
  | "wrong-kind"
  | "missing-operation";

export interface AzureCatalogDrift {
  modelId: string;
  kind: AzureDriftKind;
  detail: string;
}

interface Expectation {
  kind: AzureModelKind;
  operations: AzureModelOperation[];
}

/**
 * What a model's catalog flags say it is, or null for what the proxy does not
 * serve through the typed routes (video, decision models, rerankers and
 * other vendor APIs without OpenAI flags).
 */
export function expectedAzureModel(
  flags: Record<string, string>,
): Expectation | null {
  const on = (key: string) => flags[key] === "true";
  if (on("videoGenerations") || on("decision")) return null;
  if (on("realtimeTranslation"))
    return { kind: "translation", operations: ["realtime-turn"] };
  // Transcription models also flag `realtime` (live transcription sessions);
  // the proxy serves them on the transcription route.
  if (on("audioSpeech")) return { kind: "audio", operations: ["audio-speech"] };
  if (on("audioTranscriptions"))
    return { kind: "audio", operations: ["audio-transcription"] };
  if (on("realtime"))
    return { kind: "realtime", operations: ["realtime-turn"] };
  if (on("imageGenerations"))
    return { kind: "image", operations: ["image-generation"] };
  if (on("embeddings")) return { kind: "embedding", operations: ["embedding"] };
  if ((on("chatCompletion") || on("responses")) && on("audio"))
    return { kind: "audio", operations: ["chat"] };
  if (on("chatCompletion") || on("responses"))
    return { kind: "text", operations: [] };
  return null;
}

/**
 * Models Foundry serves only on their vendor's native API
 * (`/providers/<vendor>/...`), not on the OpenAI routes the rules type. Not
 * drift; remove an entry once its route exists.
 */
export const UNSERVED_AZURE_MODELS: readonly {
  matches: (name: string, format: string) => boolean;
  reason: string;
}[] = [
  {
    // The catalog flags them `chatCompletion`, but they only rerank.
    matches: (name) => /rerank/i.test(name),
    reason: "Cohere rerank, served at /providers/cohere/v2/rerank",
  },
  {
    matches: (_, format) => format === "Black Forest Labs",
    reason: "FLUX, served at /providers/blackforestlabs/v1/<model>",
  },
];

/**
 * Still callable: deployable, not deprecated, and its inference retirement
 * not past.
 */
function isCurrent(entry: AzureCatalogEntry, now: Date): boolean {
  if (Array.isArray(entry.model?.skus) && entry.model.skus.length === 0)
    return false;
  const status = entry.model?.lifecycleStatus?.toLowerCase() ?? "";
  if (status === "deprecated" || status === "retired") return false;
  const retires = entry.model?.deprecation?.inference;
  return !retires || new Date(retires) > now;
}

export function findAzureCatalogDrift(params: {
  entries: AzureCatalogEntry[];
  now?: Date;
}): { drift: AzureCatalogDrift[]; modelCount: number } {
  const now = params.now ?? new Date();
  // One model, many entries: versions, and the OpenAI, AIServices and MaaS
  // listings of it. Its flags are what any current entry says.
  const byName = new Map<
    string,
    { name: string; format?: string; flags: Record<string, string> }
  >();
  for (const entry of params.entries) {
    const name = entry.model?.name?.trim();
    if (!name || !isCurrent(entry, now)) continue;
    const key = name.toLowerCase();
    const model = byName.get(key) ?? {
      name,
      format: entry.model?.format,
      flags: {},
    };
    for (const [flag, value] of Object.entries(entry.model?.capabilities ?? {}))
      if (value === "true") model.flags[flag] = "true";
    byName.set(key, model);
  }

  const drift: AzureCatalogDrift[] = [];
  const models = [...byName.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const { name, format, flags } of models) {
    const expected = expectedAzureModel(flags);
    if (
      !expected ||
      UNSERVED_AZURE_MODELS.some((model) => model.matches(name, format ?? ""))
    )
      continue;
    // What model sync sees: the backing name and format, no flags.
    const evidence = azureModelEvidence({
      underlyingModelName: name,
      modelFormat: format,
      source: "catalog",
    });
    if (!evidence) {
      drift.push({
        modelId: name,
        kind: "unrecognized",
        detail: `its catalog flags make it a ${expected.kind} model, but no rule in shared/azure-models.ts places the name`,
      });
      continue;
    }
    // A chat model the rules know more about (gpt-audio: audio over chat)
    // still serves chat.
    const servesChat =
      expected.kind === "text" &&
      evidence.operations.some((op) => op === "chat" || op === "responses");
    if (evidence.kind !== expected.kind && !servesChat) {
      drift.push({
        modelId: name,
        kind: "wrong-kind",
        detail: `its catalog flags make it a ${expected.kind} model, but shared/azure-models.ts types it as ${evidence.kind}`,
      });
      continue;
    }
    const missing = expected.operations.filter(
      (operation) => !evidence.operations.includes(operation),
    );
    if (missing.length > 0) {
      drift.push({
        modelId: name,
        kind: "missing-operation",
        detail: `its catalog flags allow ${missing.join(", ")}, but shared/azure-models.ts gives it ${evidence.operations.join(", ") || "no operation"}`,
      });
    }
  }
  return { drift, modelCount: models.length };
}

export function formatAzureDriftReport(params: {
  drift: AzureCatalogDrift[];
  modelCount: number;
  regions: string[];
}): string {
  const { drift, modelCount, regions } = params;
  const where = regions.join(", ");
  if (drift.length === 0) {
    return `Azure AI Foundry catalog check: the ${modelCount} current models listed in ${where} all match the rules.\n`;
  }
  return [
    `Azure AI Foundry catalog check: ${drift.length} model(s) out of ${modelCount} current models listed in ${where} do not match the rules.`,
    "",
    ...markdownTable(drift),
    "",
    "Fix: make getAzureModelKind() and azureModelEvidence() in platform/shared/azure-models.ts",
    "place each name as its catalog flags do, and route any operation the OpenAI v1 surface",
    "does not serve (backend/src/routes/proxy/adapters), from Microsoft's page for the model.",
    "",
  ].join("\n");
}

async function credential(): Promise<TokenCredential> {
  const tenantId = process.env.AZURE_TENANT_ID;
  const clientId = process.env.AZURE_CLIENT_ID;
  if (
    tenantId &&
    clientId &&
    (await githubOidcToken("api://AzureADTokenExchange"))
  ) {
    // A fresh GitHub token for each exchange: they last minutes.
    return new ClientAssertionCredential(tenantId, clientId, async () => {
      const token = await githubOidcToken("api://AzureADTokenExchange");
      if (!token) throw new Error("No GitHub OIDC token");
      return token;
    });
  }
  return new DefaultAzureCredential();
}

async function listRegion(
  subscriptionId: string,
  region: string,
  token: string,
): Promise<AzureCatalogEntry[]> {
  const entries: AzureCatalogEntry[] = [];
  let url: string | undefined =
    `${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.CognitiveServices/locations/${region}/models?api-version=2024-10-01`;
  while (url) {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new Error(
        `listing the ${region} catalog failed (${response.status}): ${(await response.text()).slice(0, 300)}`,
      );
    }
    const page = (await response.json()) as {
      value?: AzureCatalogEntry[];
      nextLink?: string;
    };
    entries.push(...(page.value ?? []));
    url = page.nextLink;
  }
  if (entries.length === 0) {
    throw new Error(`Azure listed no models in ${region}`);
  }
  return entries;
}

async function main(): Promise<void> {
  const file = process.env.AZURE_CATALOG_FILE;
  const regions = file
    ? [file]
    : (
        process.env.AZURE_CATALOG_REGIONS?.split(",").map((r) => r.trim()) ??
        DEFAULT_REGIONS
      ).filter(Boolean);
  let entries: AzureCatalogEntry[];
  if (file) {
    entries =
      readCatalogFile<{ value?: AzureCatalogEntry[] }>(file).value ?? [];
  } else {
    const subscriptionId = process.env.AZURE_SUBSCRIPTION_ID;
    if (!subscriptionId) {
      process.stderr.write(
        "Set AZURE_SUBSCRIPTION_ID or AZURE_CATALOG_FILE.\n",
      );
      process.exit(2);
    }
    const accessToken = await (await credential()).getToken(`${ARM}/.default`);
    if (!accessToken) throw new Error("Azure returned no access token");
    const { token } = accessToken;
    entries = (
      await Promise.all(
        regions.map((region) => listRegion(subscriptionId, region, token)),
      )
    ).flat();
  }
  const { drift, modelCount } = findAzureCatalogDrift({ entries });
  finishCatalogCheck(
    formatAzureDriftReport({ drift, modelCount, regions }),
    drift.length,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => failCatalogCheck("Azure AI Foundry", error));
}
