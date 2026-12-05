import type { ModelInfo } from "./types";

/**
 * Jev publishes no model-listing endpoint, so the catalog is static. These are
 * decision models: the provider is decisions-only, so no chat picker offers
 * them (see `providerSupportsChat`), and their `decisions` output marks them
 * for the auto-routing decision-model picker.
 */
export const JEV_MODELS = [{ id: "jev-1.13.0", displayName: "Jev 1.13" }];

export async function fetchJevModels(): Promise<ModelInfo[]> {
  return JEV_MODELS.map((model) => ({
    ...model,
    provider: "jev" as const,
    capabilities: { outputModalities: ["decisions"], authoritative: true },
  }));
}
