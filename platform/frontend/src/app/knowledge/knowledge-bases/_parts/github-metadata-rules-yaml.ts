import { dump as dumpYaml, load as parseYaml } from "js-yaml";

export const GITHUB_METADATA_RULES_EXAMPLE = `- paths: ["**"]
  metadata:
    audiences: [users, operators]
- repositories: [my-org/helm-charts]
  paths: ["charts/app/**"]
  metadata:
    chartName: app
  notes:
    - Standard application chart.
- paths: ["charts/**/tests/**"]
  metadata:
    audiences: [operators]
  notes:
    - Test fixture; not a recommended default.`;

/** Render stored rules as the YAML the form edits. */
export function githubMetadataRulesToYaml(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.length === 0) return "";
  return dumpYaml(value, { lineWidth: -1 }).trimEnd();
}

/**
 * Parse the form's YAML into the list the API takes. Blank text is an empty
 * list, which removes every rule. Field-level checks (key names, value
 * lengths) are left to the API, which names the offending field.
 */
export function parseGithubMetadataRulesYaml(
  text: string,
): { rules: unknown[] } | { error: string } {
  if (!text.trim()) return { rules: [] };
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : "";
    return { error: `Invalid YAML${message ? `: ${message}` : ""}` };
  }
  if (!Array.isArray(parsed)) {
    return { error: "Metadata rules must be a list of rules." };
  }
  for (const [index, rule] of parsed.entries()) {
    const paths =
      rule && typeof rule === "object"
        ? (rule as Record<string, unknown>).paths
        : undefined;
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      !paths.every((path) => typeof path === "string" && path.trim())
    ) {
      return {
        error: `Rule ${index + 1} needs a "paths" list, for example paths: ["docs/**"].`,
      };
    }
  }
  return { rules: parsed };
}
