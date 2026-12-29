import { useModelProvidersTabs } from "@/app/llm/model-providers/_parts/model-providers-tabs";
import type { PageTabsProps } from "@/components/kit/tabs";

export const MODEL_PROVIDERS_HREF = "/next/llm/model-providers";
export const MODELS_HREF = "/next/llm/model-providers/models";

/**
 * Model Providers' pages for the page bar: Overview (the providers) and
 * Models Catalog. Only the pages the viewer may open; none when that is one.
 */
export function useModelProviderPageTabs(
  value: "overview" | "models",
): PageTabsProps | undefined {
  const allowed = useModelProvidersTabs();
  if (allowed.length < 2) return undefined;
  return {
    "aria-label": "Model Providers",
    value,
    items: [
      { value: "overview", label: "Overview", href: MODEL_PROVIDERS_HREF },
      { value: "models", label: "Models Catalog", href: MODELS_HREF },
    ],
  };
}
