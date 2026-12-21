/**
 * Compares Amazon Bedrock's live foundation-model catalog with the rules
 * model sync applies to it, and reports where they disagree:
 *
 * - `listed-as-chat`: a model sync offers as a chat model that Converse
 *   rejects. Speech-to-speech models (their output includes SPEECH) answer
 *   only InvokeModelWithBidirectionalStream; the non-chat patterns in
 *   routes/chat/model-fetchers/bedrock.ts must name them.
 * - `unsupported-embedding`: an embedding model with no entry in
 *   knowledge-base/embedding-clients/bedrock-models.ts and no reason below, so
 *   it is never offered.
 *
 * Read-only and free: it lists the catalog of each region. The scheduled
 * model-catalog-check.yml workflow runs it and hands any drift to the CI
 * Fixer agent.
 *
 * Usage (bedrock:ListFoundationModels; the AWS default credential chain
 * locally, e.g. AWS_PROFILE):
 *   [BEDROCK_CATALOG_REGIONS=us-east-1,us-west-2] \
 *     pnpm --filter @backend check:bedrock-catalog
 * or, without credentials, a saved ListFoundationModels response:
 *   BEDROCK_CATALOG_FILE=models.json pnpm --filter @backend check:bedrock-catalog
 */
import "@/server/composition";
import {
  fromNodeProviderChain,
  fromWebToken,
} from "@aws-sdk/credential-providers";
import { AwsV4Signer } from "aws4fetch";
import { findBedrockEmbeddingModel } from "@/knowledge-base/embedding-clients/bedrock-models";
import { assertPortsBound } from "@/models/ports";
import { isNonChatBedrockModel } from "@/routes/chat/model-fetchers/bedrock";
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

const DEFAULT_REGIONS = ["us-east-1", "us-west-2"];

/**
 * Embedding models Archestra does not support on purpose, with why. A model
 * here is not drift; remove it once the embedding client supports it.
 */
export const UNSUPPORTED_BEDROCK_EMBEDDINGS: Readonly<Record<string, string>> =
  {
    "amazon.titan-embed-g1-text-02":
      "the first Titan text embedding generation, superseded by v2",
    "amazon.nova-2-multimodal-embeddings-v1:0":
      "its multimodal request body is not one the embedding client sends",
    "twelvelabs.marengo-embed-2-7-v1:0":
      "video embeddings, served through asynchronous invocation only",
    "twelvelabs.marengo-embed-3-0-v1:0":
      "video embeddings, served through asynchronous invocation only",
  };

/** One entry of ListFoundationModels. */
export interface BedrockCatalogModel {
  modelId?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  inferenceTypesSupported?: string[];
  modelLifecycle?: { status?: string };
}

export type BedrockDriftKind = "listed-as-chat" | "unsupported-embedding";

export interface BedrockCatalogDrift {
  modelId: string;
  kind: BedrockDriftKind;
  detail: string;
}

export function findBedrockCatalogDrift(models: BedrockCatalogModel[]): {
  drift: BedrockCatalogDrift[];
  modelCount: number;
} {
  const byId = new Map<string, BedrockCatalogModel>();
  for (const model of models) {
    if (!model.modelId || byId.has(model.modelId)) continue;
    // Provisioned-throughput variants (`:0:8k`) are not callable as listed.
    const callable = model.inferenceTypesSupported?.some(
      (type) => type === "ON_DEMAND" || type === "INFERENCE_PROFILE",
    );
    if ((model.modelLifecycle?.status ?? "ACTIVE") !== "ACTIVE" || !callable)
      continue;
    byId.set(model.modelId, model);
  }

  const drift: BedrockCatalogDrift[] = [];
  const current = [...byId.values()].sort((a, b) =>
    (a.modelId ?? "").localeCompare(b.modelId ?? ""),
  );
  for (const model of current) {
    const modelId = model.modelId as string;
    const output = model.outputModalities ?? [];
    if (
      output.includes("TEXT") &&
      output.includes("SPEECH") &&
      !isNonChatBedrockModel(modelId)
    ) {
      drift.push({
        modelId,
        kind: "listed-as-chat",
        detail:
          "a speech-to-speech model that Converse rejects, but no NON_CHAT_BEDROCK_MODEL_PATTERNS entry hides it from the chat models",
      });
    }
    if (
      output.includes("EMBEDDING") &&
      !findBedrockEmbeddingModel(modelId) &&
      !UNSUPPORTED_BEDROCK_EMBEDDINGS[modelId]
    ) {
      drift.push({
        modelId,
        kind: "unsupported-embedding",
        detail: `an embedding model (input ${(model.inputModalities ?? []).join(", ")}) with no BEDROCK_EMBEDDING_MODELS entry, so it is never offered`,
      });
    }
  }
  return { drift, modelCount: current.length };
}

export function formatBedrockDriftReport(params: {
  drift: BedrockCatalogDrift[];
  modelCount: number;
  regions: string[];
}): string {
  const { drift, modelCount, regions } = params;
  const where = regions.join(", ");
  if (drift.length === 0) {
    return `Amazon Bedrock catalog check: the ${modelCount} active models listed in ${where} all match the rules.\n`;
  }
  return [
    `Amazon Bedrock catalog check: ${drift.length} model(s) out of ${modelCount} active models listed in ${where} do not match the rules.`,
    "",
    ...markdownTable(drift),
    "",
    "Fix: hide models Converse rejects with a NON_CHAT_BEDROCK_MODEL_PATTERNS entry in",
    "backend/src/routes/chat/model-fetchers/bedrock.ts; add a supported embedding model to",
    "BEDROCK_EMBEDDING_MODELS in backend/src/knowledge-base/embedding-clients/bedrock-models.ts,",
    "or, when its API is not one the client speaks, to UNSUPPORTED_BEDROCK_EMBEDDINGS in",
    "backend/src/standalone-scripts/check-bedrock-catalog.ts with the reason.",
    "",
  ].join("\n");
}

async function credentials() {
  const roleArn = process.env.AWS_ROLE_ARN;
  const webIdentityToken = roleArn
    ? await githubOidcToken("sts.amazonaws.com")
    : undefined;
  return roleArn && webIdentityToken
    ? fromWebToken({
        roleArn,
        webIdentityToken,
        roleSessionName: "model-catalog-check",
      })()
    : fromNodeProviderChain()();
}

async function listRegion(
  region: string,
  creds: Awaited<ReturnType<typeof credentials>>,
): Promise<BedrockCatalogModel[]> {
  const signer = new AwsV4Signer({
    url: `https://bedrock.${region}.amazonaws.com/foundation-models`,
    method: "GET",
    region,
    service: "bedrock",
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
  });
  const signed = await signer.sign();
  const response = await fetch(signed.url, { headers: signed.headers });
  if (!response.ok) {
    throw new Error(
      `listing the ${region} catalog failed (${response.status}): ${(await response.text()).slice(0, 300)}`,
    );
  }
  const { modelSummaries } = (await response.json()) as {
    modelSummaries?: BedrockCatalogModel[];
  };
  if (!modelSummaries?.length) {
    throw new Error(`Bedrock listed no models in ${region}`);
  }
  return modelSummaries;
}

async function main(): Promise<void> {
  const file = process.env.BEDROCK_CATALOG_FILE;
  const regions = file
    ? [file]
    : (
        process.env.BEDROCK_CATALOG_REGIONS?.split(",").map((r) => r.trim()) ??
        DEFAULT_REGIONS
      ).filter(Boolean);
  let models: BedrockCatalogModel[];
  if (file) {
    models =
      readCatalogFile<{ modelSummaries?: BedrockCatalogModel[] }>(file)
        .modelSummaries ?? [];
  } else {
    const creds = await credentials();
    models = (
      await Promise.all(regions.map((region) => listRegion(region, creds)))
    ).flat();
  }
  const { drift, modelCount } = findBedrockCatalogDrift(models);
  finishCatalogCheck(
    formatBedrockDriftReport({ drift, modelCount, regions }),
    drift.length,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => failCatalogCheck("Amazon Bedrock", error));
}
