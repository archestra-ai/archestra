import { parseFullToolName } from "@archestra/shared/utils";
import { serverAliases } from "@/openappa/environment-identities";
import { asRecord, parsePolicyToml, ruleKey } from "@/openappa/policy-text";

/**
 * The rules a call of one MCP server's tool meets in a composed policy as
 * one environment follows it (`environmentView`), in the order they are
 * read: each rule that names the tool, short of one of a key read already, up
 * to the first that takes every call of it; the wildcard last, since it is
 * read only when no other rule names the call. Two policies that give every
 * call the same list rule every call the same way.
 */
export function callRuling(params: {
  view: string;
  server: string;
  tool: string;
}): Record<string, unknown>[] {
  const { server, tool } = params;
  const aliases = serverAliases(params.view);
  const entries = asRecord(parsePolicyToml(params.view)?.policy)?.tool;
  const rules = (Array.isArray(entries) ? entries : []).flatMap((entry) => {
    const rule = asRecord(entry);
    return rule ? [rule] : [];
  });
  const met: Record<string, unknown>[] = [];
  const read = new Set<string>();
  for (const rule of rules) {
    const name = String(rule.name);
    const bare = name.split("(", 1)[0] ?? "";
    if (bare === "*") continue;
    const canonical = /^mcp\/([^/]+)\/([^/]+)$/.exec(bare);
    const { serverName, toolName } =
      typeof rule.server === "string"
        ? { serverName: rule.server, toolName: bare }
        : canonical
          ? { serverName: canonical[1] as string, toolName: canonical[2] }
          : parseFullToolName(bare);
    const named =
      serverName === null
        ? !bare.includes("/") && bare === tool
        : (aliases.get(serverName) ?? [serverName]).includes(server) &&
          toolName === tool;
    if (!named || read.has(ruleKey(rule))) continue;
    read.add(ruleKey(rule));
    met.push(rule);
    if (!name.includes("(")) break;
  }
  return [...met, ...rules.filter((rule) => rule.name === "*")];
}

/**
 * Everything that decides a call of one MCP server's tool: the rules it
 * meets in the composed policy as one environment follows it
 * (`callRuling`), and, read in the composed policy itself under the name the
 * call is ruled by there, the declaration of each annotator those rules
 * route calls to (null for one it does not declare) and whether the tool's
 * results are confined. The view names an environment's own annotator as
 * the root names its own, so only the composed policy tells which of the two
 * a rule routes to.
 */
export function callOutcome(params: {
  /** The composed policy as the environment follows it (`environmentView`). */
  view: string;
  /** The composed policy itself (`lowerEnvironmentLevels`). */
  composed: string;
  /**
   * The name the call is ruled by in it: the server's identity
   * `<prefix>.<environment key>` where composition tells it apart, else its
   * tool prefix.
   */
  ruledAs: string;
  server: string;
  tool: string;
}): {
  rules: Record<string, unknown>[];
  annotators: unknown[];
  confined: boolean;
} {
  const { composed, ruledAs, tool } = params;
  const policy = asRecord(parsePolicyToml(composed)?.policy);
  const declared = Array.isArray(policy?.annotator) ? policy.annotator : [];
  const annotators = callRuling({ view: composed, server: ruledAs, tool })
    .flatMap((rule) =>
      typeof rule.annotator === "string" ? [rule.annotator] : [],
    )
    .map((name) => {
      // Declared under the environment's identity or the root's name alike.
      const { name: _, ...declaration } =
        asRecord(declared.find((entry) => asRecord(entry)?.name === name)) ??
        {};
      return Object.keys(declaration).length > 0 ? declaration : null;
    });
  const aliases = serverAliases(composed);
  const listed = asRecord(policy?.deployment)?.confined_results;
  const confined = (Array.isArray(listed) ? listed : []).some((name) => {
    if (typeof name !== "string") return false;
    const { serverName, toolName } = parseFullToolName(name);
    return (
      serverName !== null &&
      toolName === tool &&
      (aliases.get(serverName) ?? [serverName]).includes(ruledAs)
    );
  });
  return {
    rules: callRuling({ view: params.view, server: params.server, tool }),
    annotators,
    confined,
  };
}
