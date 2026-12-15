import type { EnforcedStatus } from "./battery-status";

/**
 * One file the Policy page lists. For the built-in environment: the policy
 * itself, a battery, a file the policy includes from its repository, or a
 * validation. For another environment: its own rules, or a validation of its
 * own.
 */
export type PolicyFile = {
  /**
   * "root" for the policy itself, one key per environment for another
   * environment's own rules, else the include entry.
   */
  key: string;
  /**
   * What the URL's `entry` carries: the include entry or the validation's.
   * Null for the file the selected environment opens on: the policy itself,
   * or another environment's own rules.
   */
  entry: string | null;
  /** Repository-style path, such as "batteries/archestra/github.toml". */
  path: string;
  /** The path's last segment. */
  name: string;
  kind: "root" | "environment" | "battery" | "repository" | "validation";
  /**
   * The policy's own name, an environment's name,
   * a battery's display name, or the file's path.
   */
  label: string;
  /**
   * An environment's own rules only: the environment's id. Left out until
   * the environments are read.
   */
  environmentId?: string;
  /** Batteries only: how the enforced composition holds it. */
  status?: EnforcedStatus;
  statusLabel?: string;
  severity?: "ok" | "warning" | "critical";
  /** A repository file in the self-service folder holds an MCP server's rules. */
  mcpServerRules?: boolean;
  /**
   * A repository file of another environment's own folder only: that
   * environment's id, which its text is read with.
   */
  ownerEnvironmentId?: string;
  /**
   * For a reader of MCP servers' rules alone: the servers this file governs
   * that they may open, and whether they may change it from the registry.
   */
  servers?: { id: string; name: string; environmentId: string | null }[];
  canEdit?: boolean;
  /** Batteries only: the battery's name, as its settings know it. */
  batteryName?: string;
  /** Validations only: what the newest run that replayed the file decided. */
  validation?: {
    status: "passed" | "failed" | "cannot_run" | "not_run";
    /** The name its author gave it: its first comment line. */
    title: string;
  };
  /** A battery whose package is missing has no source to open. */
  disabled: boolean;
};

/**
 * An `entry` a link may carry for "the selected environment's own rules".
 * Which environment that is travels in the URL's `environment`. Another
 * environment opens on its own rules whatever the entry; for the built-in
 * one, whose rules are the policy itself, the entry opens the policy.
 */
export const ENVIRONMENT_RULES_ENTRY = "environment:rules";

/**
 * What stands in place of the rules of an environment that has none of its
 * own: whose policy it follows. The built-in environment's name is left out
 * until it is read.
 */
export function noOwnRulesText(name: string, builtInName?: string): string {
  return `${name} has no rules of its own and follows ${
    builtInName ? `${builtInName}'s policy` : "the policy"
  }.`;
}

/** Where an environment's own rules sit among the policy's files. */
export function environmentRulesPath(environmentName: string): string {
  return `environments/${environmentName}/appa.toml`;
}

/** The name of each `[[policy.tool]]` rule, with the line its name is on. */
export function parsePolicyRules(
  content: string,
): { name: string; line: number }[] {
  const rules: { name: string; line: number }[] = [];
  let inRule = false;
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index];
    if (/^\s*\[/.test(text)) {
      inRule = /^\s*\[\[policy\.tool\]\]/.test(text);
      continue;
    }
    if (!inRule) continue;
    const match = /^\s*name\s*=\s*"([^"]*)"/.exec(text);
    if (match) {
      rules.push({ name: match[1], line: index + 1 });
      inRule = false;
    }
  }
  return rules;
}

/**
 * Where the policy's `include` list names a file that can be opened: the line
 * and the columns of the path between its quotes, both 1-based, the end
 * column exclusive.
 */
export function policyIncludeLinks(
  content: string,
  entries: ReadonlySet<string>,
): { entry: string; line: number; startColumn: number; endColumn: number }[] {
  const links: {
    entry: string;
    line: number;
    startColumn: number;
    endColumn: number;
  }[] = [];
  let inInclude = false;
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index];
    if (!inInclude) {
      if (!/^\s*include\s*=\s*\[/.test(text)) continue;
      inInclude = true;
    }
    for (const match of text.matchAll(/"([^"]+)"/g)) {
      if (!entries.has(match[1])) continue;
      const startColumn = match.index + 2;
      links.push({
        entry: match[1],
        line: index + 1,
        startColumn,
        endColumn: startColumn + match[1].length,
      });
    }
    if (text.includes("]")) break;
  }
  return links;
}
