import type { SupportedProvider } from "@archestra/shared/model-constants";

/**
 * The model id Archestra records and prices a GitHub Copilot call under.
 *
 * Copilot's catalog spells a Claude version with a dot (`claude-sonnet-4.5`),
 * but its native Messages surface also accepts Anthropic's dashed spelling
 * (`claude-sonnet-4-5`) and answers with it. Both name the same catalog model,
 * so the dashed spelling is read as the dotted one: the call gets the model's
 * catalog price, and cost recalculation for that model finds the call.
 * Other providers' ids are returned unchanged.
 */
export function githubCopilotCatalogModelId(
  provider: SupportedProvider,
  model: string,
): string {
  if (provider !== "github-copilot" || !/^claude-/i.test(model)) return model;
  // A 1-2 digit pair is a version; a dated snapshot suffix is left alone.
  return model.replace(/-(\d{1,2})-(\d{1,2})(?=-|$)/g, "-$1.$2");
}
