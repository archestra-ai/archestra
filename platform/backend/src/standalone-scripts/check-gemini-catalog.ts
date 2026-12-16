/**
 * Compares Google's live Vertex AI Gemini catalog with the rules in
 * `@archestra/shared/gemini-models` and the media price table, and reports
 * where they disagree:
 *
 * - `unrecognized`: a `gemini-` id the rules cannot place (a new named release
 *   such as `gemini-nano-banana-3` once was). It never reaches the catalog.
 * - `routed-to-region`: a model the rules route to the configured region that
 *   Vertex AI serves only from `locations/global`. Requests for it 404.
 * - `unpriced-image-model`: an image model with no media price, so its image
 *   output is billed at zero.
 *
 * Read-only and free: it lists the global and one regional catalog and probes
 * models with `countTokens`, which bills nothing. The scheduled
 * gemini-catalog-check.yml workflow runs it and hands any drift to the CI Fixer
 * agent.
 *
 * Usage (Application Default Credentials with `aiplatform.user`):
 *   GOOGLE_CLOUD_PROJECT=<project> [GEMINI_CATALOG_REGION=us-central1] \
 *     pnpm --filter @backend check:gemini-catalog
 */
import "@/server/composition";
import { appendFileSync } from "node:fs";
import {
  classifyGeminiCatalogModel,
  isGeminiImageGenerationModel,
  requiresGlobalVertexEndpoint,
} from "@archestra/shared/gemini-models";
import { GoogleGenAI } from "@google/genai";
import { assertPortsBound } from "@/models/ports";
import { mediaPricingFor } from "@/services/media-pricing";

// The composition module, imported first, bound the ports of the layers
// below; fail fast if it did not.
assertPortsBound();

const GLOBAL = "global";
const DEFAULT_REGION = "us-central1";
const PROBE_CONCURRENCY = 8;

/**
 * What a `countTokens` call at one location said: `served` (any answer but a
 * 404 — embeddings answer 400/501 and are still served), `not-found` (404, the
 * answer Vertex AI gives where it does not serve a model), or `unknown`
 * (throttled or failed; never reported as drift).
 */
export type ProbeResult = "served" | "not-found" | "unknown";

export interface CatalogModel {
  modelId: string;
  /** The locations whose catalog lists the model. */
  listedIn: string[];
  /** Probe results by location, for the models that were probed. */
  probes: Partial<Record<string, ProbeResult>>;
}

export type DriftKind =
  | "unrecognized"
  | "routed-to-region"
  | "unpriced-image-model";

export interface CatalogDrift {
  modelId: string;
  kind: DriftKind;
  detail: string;
}

/** True when the model needs a regional and a global probe to judge its routing. */
export function needsRoutingProbe(modelId: string): boolean {
  const id = modelId.toLowerCase();
  // Gemma MaaS is served regionally only and never routed to global.
  return (
    id.startsWith("gemini-") &&
    classifyGeminiCatalogModel(id) === "usable" &&
    !requiresGlobalVertexEndpoint(id)
  );
}

export function findGeminiCatalogDrift(params: {
  models: CatalogModel[];
  region: string;
}): CatalogDrift[] {
  const { models, region } = params;
  const drift: CatalogDrift[] = [];

  for (const model of [...models].sort((a, b) =>
    a.modelId.localeCompare(b.modelId),
  )) {
    const { modelId, listedIn, probes } = model;
    const classification = classifyGeminiCatalogModel(modelId);

    if (classification === "unrecognized") {
      drift.push({
        modelId,
        kind: "unrecognized",
        detail: `listed in ${listedIn.join(", ")}, but no rule in shared/gemini-models.ts places it, so it is dropped from the catalog`,
      });
      continue;
    }
    if (classification !== "usable") {
      continue;
    }

    if (
      needsRoutingProbe(modelId) &&
      probes[region] === "not-found" &&
      probes[GLOBAL] === "served"
    ) {
      drift.push({
        modelId,
        kind: "routed-to-region",
        detail: `served only from ${GLOBAL} (404 in ${region}), but requiresGlobalVertexEndpoint() routes it to the configured region`,
      });
    }

    if (
      isGeminiImageGenerationModel(modelId) &&
      mediaPricingFor("gemini", modelId) === null
    ) {
      drift.push({
        modelId,
        kind: "unpriced-image-model",
        detail:
          "an image model with no GEMINI_IMAGE entry in backend/src/services/media-pricing.ts, so its image output is not priced",
      });
    }
  }

  return drift;
}

export function formatDriftReport(params: {
  drift: CatalogDrift[];
  modelCount: number;
  region: string;
}): string {
  const { drift, modelCount, region } = params;
  if (drift.length === 0) {
    return `Gemini catalog check: the ${modelCount} models Vertex AI lists in ${GLOBAL} and ${region} all match the rules.\n`;
  }
  return [
    `Gemini catalog check: ${drift.length} model(s) out of ${modelCount} listed in ${GLOBAL} and ${region} do not match the rules.`,
    "",
    "| Model | Drift | Detail |",
    "| --- | --- | --- |",
    ...drift.map(
      ({ modelId, kind, detail }) => `| \`${modelId}\` | ${kind} | ${detail} |`,
    ),
    "",
    "Fix: add a rule for each model in platform/shared/gemini-models.ts (and its limits in",
    "backend/src/services/model-sync.ts, its price in backend/src/services/media-pricing.ts),",
    "from Google's model page for it.",
    "",
  ].join("\n");
}

async function listLocation(
  client: GoogleGenAI,
  location: string,
): Promise<string[]> {
  const ids: string[] = [];
  const pager = await client.models.list({ config: { pageSize: 100 } });
  for await (const model of pager) {
    const id = (model.name ?? "").replace(/^publishers\/google\/models\//, "");
    if (id) {
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    throw new Error(`Vertex AI listed no models in ${location}`);
  }
  return ids;
}

async function probe(
  client: GoogleGenAI,
  modelId: string,
): Promise<ProbeResult> {
  try {
    await client.models.countTokens({ model: modelId, contents: "probe" });
    return "served";
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 404) {
      return "not-found";
    }
    if (status === 429 || (typeof status === "number" && status >= 500)) {
      return "unknown";
    }
    return typeof status === "number" ? "served" : "unknown";
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}

async function main(): Promise<void> {
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  if (!project) {
    process.stderr.write("Set GOOGLE_CLOUD_PROJECT to a Vertex AI project.\n");
    process.exit(2);
  }
  const region = process.env.GEMINI_CATALOG_REGION || DEFAULT_REGION;
  const clients = {
    [region]: new GoogleGenAI({ vertexai: true, project, location: region }),
    [GLOBAL]: new GoogleGenAI({ vertexai: true, project, location: GLOBAL }),
  };

  const byId = new Map<string, CatalogModel>();
  for (const [location, client] of Object.entries(clients)) {
    for (const modelId of await listLocation(client, location)) {
      const model = byId.get(modelId) ?? { modelId, listedIn: [], probes: {} };
      model.listedIn.push(location);
      byId.set(modelId, model);
    }
  }
  const models = [...byId.values()];

  const toProbe = models.filter((model) => needsRoutingProbe(model.modelId));
  await mapWithConcurrency(toProbe, PROBE_CONCURRENCY, async (model) => {
    for (const [location, client] of Object.entries(clients)) {
      model.probes[location] = await probe(client, model.modelId);
    }
  });

  const drift = findGeminiCatalogDrift({ models, region });
  const report = formatDriftReport({
    drift,
    modelCount: models.length,
    region,
  });
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  }
  process.exit(drift.length > 0 ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(
      `Gemini catalog check failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  });
}
