import { AGENT_CATALOG_NAMES, resolveAgentCatalogId } from "@archestra/shared";

/**
 * What an agent runs in, as a chip says it: a catalog runtime's name
 * ("Claude Code"), "Custom image" for any other container, or null for an
 * agent on the platform's own harness.
 */
export function runtimeLabel(runtime: unknown): string | null {
  if (!runtime || typeof runtime !== "object") return null;
  const id = resolveAgentCatalogId(runtime);
  return id ? AGENT_CATALOG_NAMES[id] : "Custom image";
}
