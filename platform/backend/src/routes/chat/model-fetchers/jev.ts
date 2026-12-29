import { JEV_MODEL_IDS, type JevModelId } from "@archestra/shared";
import type { ModelInfo } from "./types";

const DISPLAY_NAMES: Record<JevModelId, string> = {
  "jev-1.13.0": "Jev 1.13",
  "jev-1.16.0": "Jev 1.16",
};

/**
 * Jev publishes no model-listing endpoint, so the catalog is static. These are
 * decision models: the provider is decisions-only, so no chat picker offers
 * them (see `providerSupportsChat`), and their `decisions` output marks them
 * for the auto-routing decision-model picker.
 */
export const JEV_MODELS = JEV_MODEL_IDS.map((id) => ({
  id,
  displayName: DISPLAY_NAMES[id],
}));

export async function fetchJevModels(): Promise<ModelInfo[]> {
  return JEV_MODELS.map((model) => ({
    ...model,
    provider: "jev" as const,
    capabilities: { outputModalities: ["decisions"], authoritative: true },
  }));
}
