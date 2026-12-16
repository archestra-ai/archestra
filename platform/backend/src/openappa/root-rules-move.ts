import { isDeepStrictEqual } from "node:util";
import { parseFullToolName } from "@archestra/shared/utils";
import { stringify as stringifyToml } from "smol-toml";
import { serverAliases } from "@/openappa/environment-identities";
import {
  environmentLevelErrors,
  levelTargets,
} from "@/openappa/environment-levels";
import {
  asRecord,
  parsePolicyToml,
  ruleKey,
  serverGuardrailsOf,
  withRulesRemoved,
  withServerGuardrailsAdded,
} from "@/openappa/policy-text";

/**
 * Moving the policy's rules for MCP servers into the other environments' own
 * policies, for every server, one environment's, or one server's.
 *
 * The policy, the root here, is the built-in environment's: every other
 * environment follows it and may hold rules of its own. So the root is where
 * the rules for the built-in environment's servers belong, and the move
 * concerns the servers of the other environments alone.
 *
 * A root rule is written under a name, `<name>__<tool>`, and in each
 * environment that name reaches the servers `levelTargets` says. The move
 * copies the root's rules under each name that reaches a server it moves
 * into that server's environment, after the environment's own rules and
 * under the same name, so they reach the same servers there. A rule the
 * environment holds under the same key already is not copied: its own is
 * read first anyway. The annotators the rules route to stay in the root,
 * which every environment reads.
 *
 * The move changes nothing a call is ruled by. An environment's rules come
 * before every root rule in the composed policy, so a copy overtakes the
 * root rules written before it. A rule is copied only when no root rule
 * written before it that stays could rule one of the calls the copy would:
 * a rule for the same tool under a bare tool name, which any server may
 * answer, or under another name that reaches the same server there. Such a
 * rule, and every later rule for the same tool under its name, stays where
 * it is. The wildcard `*` is read only when no other rule names the call,
 * wherever it stands, and a rule for a host's or an agent's tool rules no MCP
 * server's call, so neither holds a rule back.
 *
 * A root rule leaves the root once every environment with a live server its
 * name reaches holds it: a rule of the same key in its policy, which is read
 * first there. Until then the root's copy still rules the others' calls. A
 * rule whose name reaches a server of the built-in environment never leaves:
 * the root is that environment's policy, and its copy there is the one that
 * rules that server's calls. It is still copied into the other environments
 * the move covers. In
 * an environment the move does not cover, only the same rule counts, as an
 * earlier move left it: a rule of its own under that key is another rule,
 * and a move into one environment was not asked to take the root's from the
 * others. So moves of one server at a time finish with the last of them,
 * where at most one environment has such a rule of its own. Two that do each
 * leave the other outside, and the rule leaves with a move that covers both.
 * A move of every server's rules covers every environment its caller may
 * read, and takes the root's rule from the rest as it always did.
 *
 * A client's own MCP tool, one LLM proxy traffic has shown that no MCP
 * server in the registry provides, is ruled by the root's rules alone, under
 * its plain name: no environment's policy reaches it. So a root rule that
 * rules such a tool stays at the root while traffic has shown it, copied or
 * not.
 */

/** One environment with a policy of its own, as the move reads it. */
export type MoveEnvironment = {
  /** Its key: its id. The built-in environment is not one of these. */
  key: string;
  /** Its own policy's text. */
  level: string;
  /** The tool prefixes of its live MCP servers that composition tells apart. */
  servers: readonly string[];
  /**
   * The tool prefixes of its live MCP servers that composition does not tell
   * apart, a prefix with `.` or `__`: its own policy cannot rule them.
   */
  untold?: readonly string[];
};

/** Why a root rule stays at the root. */
export type KeptReason =
  /** In this environment, a rule written before it stays and could rule the same calls of this server. */
  | { kind: "order"; environment: string; server: string; after: string }
  /** This environment's policy cannot hold it. */
  | { kind: "refused"; environment: string; errors: string[] }
  /** It still rules servers in these environments, which the move leaves on the root. */
  | { kind: "followed"; environments: string[] }
  /**
   * The move does not cover these environments, which hold a server its name
   * reaches and another rule of their own under its key. `covered` names
   * the environments it does cover that hold such a rule too: with any, or
   * with more than one outside, no move of one environment takes the rule
   * out, since each leaves another outside.
   */
  | { kind: "uncovered"; environments: string[]; covered: string[] }
  /** It also rules these servers, which no environment's policy can rule. */
  | { kind: "untold"; servers: string[] }
  /**
   * It rules these servers of the built-in environment, whose policy the
   * root is: the rule is where it belongs.
   */
  | { kind: "default"; servers: string[] }
  /** Its name reaches no live MCP server. */
  | { kind: "unreached" }
  /**
   * It rules these clients' own tools, which LLM proxy traffic has shown
   * and only the root's rules reach.
   */
  | { kind: "client_tool"; tools: string[] };

/** One root rule the move concerns. */
export type MovedRule = {
  /** Its place among the root's `[[policy.tool]]` entries. */
  index: number;
  /** Its name as written, and its `server` qualifier. */
  name: string;
  server: string | null;
  /** The environments whose policy gets a copy of it, by key. */
  copiedTo: string[];
  /** Why it stays at the root; empty when it leaves. */
  kept: KeptReason[];
};

/** The texts a move leaves, and what became of each rule it concerns. */
export type RootRulesMove = {
  /** The root's text: the same when no rule leaves it. */
  root: string;
  /** The environments' policies it changes, by key. */
  levels: Map<string, string>;
  rules: MovedRule[];
  /**
   * The servers whose rules the move brings into an environment's policy,
   * each by its environment's key and its tool prefix: those it copies a
   * rule for, and those whose rule leaves the root for a copy the
   * environment held already.
   */
  carried: Array<{ key: string; prefix: string }>;
};

/**
 * The move of the root's rules for the servers in `scope` into their
 * environments' own policies: see the module comment. Null when the root is
 * laid out in a way the rules that leave it cannot be taken out of.
 */
export function plannedRootRulesMove(params: {
  root: string;
  /**
   * Every environment with a policy of its own, those the move leaves alone
   * too. The built-in one is not among them: the root is its policy.
   */
  environments: readonly MoveEnvironment[];
  /**
   * The tool prefixes of the built-in environment's live MCP servers: a
   * root rule that reaches one stays in the root.
   */
  defaultServers?: readonly string[];
  /** The built-in environment's name, for the errors of a rule a policy cannot hold. */
  defaultName?: string;
  /** The servers whose rules move, each by its environment's key and its tool prefix. */
  scope: ReadonlyArray<{ key: string; prefix: string }>;
  /**
   * Whether every server's rules move: the rules under a server's name that
   * reach none it could move are then told about too.
   */
  everything?: boolean;
  /**
   * The tool prefixes of the built-in servers, which serve every
   * environment: only the root rules their calls.
   */
  shared?: readonly string[];
  /**
   * The clients' own MCP tools LLM proxy traffic has shown, by their full
   * names, `<prefix>__<tool>`: those no MCP server in the registry provides.
   */
  clientTools?: ReadonlySet<string>;
}): RootRulesMove | null {
  const { root } = params;
  const shared = new Set(params.shared ?? []);
  const defaultServers = new Set(params.defaultServers ?? []);
  const { defaultName } = params;
  const clientTools = params.clientTools ?? new Set<string>();
  const rootAliases = serverAliases(root);
  const entries = asRecord(parsePolicyToml(root)?.policy)?.tool;
  const rules = Array.isArray(entries) ? entries : [];
  const reasons = new Map<number, KeptReason[]>();
  const kept = (index: number, reason: KeptReason) =>
    reasons.set(index, [...(reasons.get(index) ?? []), reason]);

  // Each environment's copies, rule by rule in the root's order.
  const copies = new Map<string, Set<number>>();
  const carried = new Map<string, { key: string; prefix: string }>();
  for (const environment of params.environments) {
    const scoped = new Set(
      params.scope.flatMap((server) =>
        server.key === environment.key &&
        environment.servers.includes(server.prefix)
          ? [server.prefix]
          : [],
      ),
    );
    if (scoped.size === 0) continue;
    const aliases = serverAliases(environment.level);
    const held = new Set(levelRuleKeys(environment.level));
    const unreadable = environmentLevelErrors(environment.level, {
      defaultName,
    });
    // A rule copied here routes to the environment's own annotator of the
    // name it gives, where the policy declares one: not to the root's.
    const declared = new Set(
      (() => {
        const list = asRecord(
          parsePolicyToml(environment.level)?.policy,
        )?.annotator;
        return Array.isArray(list)
          ? list.flatMap((entry) => {
              const annotator = asRecord(entry);
              return annotator && typeof annotator.name === "string"
                ? [annotator.name]
                : [];
            })
          : [];
      })(),
    );
    const copied = new Set<number>();
    // The calls each rule that stays here could rule, in order.
    const standing: Array<Claim & { label: string }> = [];
    for (const [index, entry] of rules.entries()) {
      const rule = asRecord(entry);
      // The environment's own rule of that key is read first: this one never is.
      if (rule && held.has(ruleKey(rule))) continue;
      const claim = claimOf({
        rule,
        servers: environment.servers,
        aliases,
        rootAliases,
      });
      if (claim === null) continue;
      const namespace = rule ? namespaceOf(rule) : null;
      if (
        claim.servers === "all" ||
        namespace === null ||
        !levelTargets({ namespace, level: aliases, root: rootAliases }).some(
          (target) => scoped.has(target),
        )
      ) {
        standing.push({ ...claim, label: labelOf(rule) });
        continue;
      }
      const servers = claim.servers;
      const earlier = standing.find((other) => claimsOverlap(other, claim));
      const errors =
        earlier !== undefined
          ? []
          : unreadable.length > 0
            ? unreadable
            : typeof rule?.annotator === "string" &&
                declared.has(rule.annotator)
              ? [
                  `It routes calls to the annotator ${rule.annotator}, and this environment's policy declares its own annotator of that name: there, calls would go to that one. Rename one of the two annotators.`,
                ]
              : environmentLevelErrors(
                  stringifyToml({ policy: { tool: [rule] } }),
                  { defaultName },
                );
      if (earlier === undefined && errors.length === 0) {
        copied.add(index);
        for (const prefix of levelTargets({
          namespace,
          level: aliases,
          root: rootAliases,
        }))
          if (scoped.has(prefix))
            carried.set(`${environment.key}\n${prefix}`, {
              key: environment.key,
              prefix,
            });
        continue;
      }
      kept(
        index,
        earlier
          ? {
              kind: "order",
              environment: environment.key,
              server:
                (earlier.servers === "all"
                  ? undefined
                  : servers.find((server) =>
                      (earlier.servers as string[]).includes(server),
                    )) ?? (servers[0] as string),
              after: earlier.label,
            }
          : { kind: "refused", environment: environment.key, errors },
      );
      standing.push({ ...claim, label: labelOf(rule) });
    }
    if (copied.size > 0) copies.set(environment.key, copied);
  }

  const levels = new Map<string, string>();
  for (const environment of params.environments) {
    const copied = copies.get(environment.key);
    if (!copied) continue;
    const written = withServerGuardrailsAdded({
      content: environment.level,
      added: serverGuardrailsOf({
        content: root,
        from: [
          ...new Set(
            [...copied].flatMap((index) => {
              const rule = asRecord(rules[index]);
              return (rule && namespaceOf(rule)) ?? [];
            }),
          ),
        ],
        to: null,
        // The root's annotators are every environment's to route to.
        annotators: false,
        unless: environment.level,
        rules: copied,
      }),
    });
    // No annotator goes along, so none can be declared both ways.
    if ("conflict" in written) return null;
    if (written.content !== environment.level)
      levels.set(environment.key, written.content);
  }

  // What each environment holds once the copies are in.
  const heldAfter = new Map(
    params.environments.map((environment) => [
      environment.key,
      rulesByKey(levels.get(environment.key) ?? environment.level),
    ]),
  );
  const moved: MovedRule[] = [];
  const removed = new Set<number>();
  const finished = new Map<string, { key: string; prefix: string }>();
  // The rule the root reads under each key: of two, the first.
  const read = rulesByKey(root);
  for (const [index, entry] of rules.entries()) {
    const rule = asRecord(entry);
    const namespace = rule ? namespaceOf(rule) : null;
    if (!rule || namespace === null) continue;
    const reached = params.environments.map((environment) => {
      const targets = levelTargets({
        namespace,
        level: serverAliases(environment.level),
        root: rootAliases,
      });
      return {
        environment,
        told: targets.filter((target) => environment.servers.includes(target)),
        untold: targets.filter(
          (target) =>
            shared.has(target) || environment.untold?.includes(target) === true,
        ),
      };
    });
    // The environments the move covers a server of, among those it reaches.
    const covered = new Set(
      reached.flatMap(({ environment, told }) =>
        told.some((target) =>
          params.scope.some(
            (server) =>
              server.key === environment.key && server.prefix === target,
          ),
        )
          ? [environment.key]
          : [],
      ),
    );
    const inScope = covered.size > 0;
    // The servers it reaches as the root itself reads it, which is how the
    // built-in environment's servers and the built-in servers are ruled.
    const plain = levelTargets({
      namespace,
      level: undefined,
      root: rootAliases,
    });
    const ofDefault = plain.filter((target) => defaultServers.has(target));
    // A rule for those servers alone is where it belongs: nothing becomes
    // of it, and nothing is said about it.
    const atHome = plain.every(
      (target) => shared.has(target) || defaultServers.has(target),
    );
    if (!inScope && !(params.everything && !atHome)) continue;
    const key = ruleKey(rule);
    // An environment a reason names already is not told about twice.
    const explained = new Set(reasons.get(index)?.map(environmentOf) ?? []);
    const followers = reached.flatMap(({ environment, told }) =>
      told.length > 0 &&
      !heldAfter.get(environment.key)?.has(key) &&
      !explained.has(environment.key)
        ? [environment.key]
        : [],
    );
    const untold = [
      ...new Set([
        ...plain.filter((target) => shared.has(target)),
        ...reached.flatMap((each) => each.untold),
      ]),
    ];
    const live =
      ofDefault.length > 0 ||
      untold.length > 0 ||
      reached.some((each) => each.told.length > 0);
    if (!live) kept(index, { kind: "unreached" });
    if (ofDefault.length > 0)
      kept(index, { kind: "default", servers: ofDefault });
    if (untold.length > 0) kept(index, { kind: "untold", servers: untold });
    if (followers.length > 0)
      kept(index, { kind: "followed", environments: followers });
    // The environments that read another rule of their own under this key:
    // not the one the root reads, as a move wrote it.
    const own = reached.flatMap(({ environment, told }) =>
      told.length > 0 &&
      !followers.includes(environment.key) &&
      !explained.has(environment.key) &&
      !isDeepStrictEqual(
        heldAfter.get(environment.key)?.get(key),
        read.get(key),
      )
        ? [environment.key]
        : [],
    );
    // A move of every server's rules leaves out only what its caller may
    // not read, and takes the root's rule from those as it always did.
    const uncovered = params.everything
      ? []
      : own.filter((environment) => !covered.has(environment));
    if (uncovered.length > 0)
      kept(index, {
        kind: "uncovered",
        environments: uncovered,
        covered: own.filter((environment) => covered.has(environment)),
      });
    const tools = clientToolsRuled({ rule, rootAliases, clientTools });
    if (tools.length > 0) kept(index, { kind: "client_tool", tools });
    const stays = reasons.get(index) ?? [];
    if (inScope && stays.length === 0) {
      removed.add(index);
      // The environments it leaves the root for keep the server's rules
      // now, whether this move wrote their copy or one before it did.
      for (const { environment, told } of reached)
        for (const prefix of told)
          if (
            params.scope.some(
              (server) =>
                server.key === environment.key && server.prefix === prefix,
            )
          )
            finished.set(`${environment.key}\n${prefix}`, {
              key: environment.key,
              prefix,
            });
    }
    // It reaches only servers the move leaves alone, whose environments
    // hold it: nothing becomes of it.
    if (!inScope && stays.length === 0) continue;
    moved.push({
      index,
      name: typeof rule.name === "string" ? rule.name : "",
      server: typeof rule.server === "string" ? rule.server : null,
      copiedTo: params.environments.flatMap((environment) =>
        copies.get(environment.key)?.has(index) ? [environment.key] : [],
      ),
      kept: stays,
    });
  }

  const after = withRulesRemoved({ content: root, rules: removed });
  if (after === null) return null;
  return {
    root: after,
    levels,
    rules: moved,
    // A copy that is written carries, and so does a rule that leaves the
    // root for an environment that held it already: a move that stopped
    // after the copies is finished by the next.
    carried: [
      ...new Map([
        ...[...carried].filter(([, { key }]) => levels.has(key)),
        ...finished,
      ]).values(),
    ],
  };
}

/**
 * The calls of one environment's MCP servers a root rule could rule: of the
 * servers its name reaches there, or of every one for a bare tool name or an
 * entry that cannot be read, and of its tool, or of every tool. Null for one
 * that rules none: the wildcard, read only when no other rule names a call,
 * and a host's or an agent's tool.
 */
export type Claim = { servers: "all" | string[]; tool: string | null };

/** The calls a rule could rule in one environment; see `Claim`. */
export function claimOf(params: {
  rule: Record<string, unknown> | null;
  /** The tool prefixes of the environment's told-apart MCP servers. */
  servers: readonly string[];
  /** The environment's own `[aliases.mcp]` lines, and the root's. */
  aliases: ReadonlyMap<string, readonly string[]>;
  rootAliases: ReadonlyMap<string, readonly string[]>;
  /**
   * The tool prefix of the server file the rule is read from: its
   * `<prefix>__*` rules are written out for every tool of its servers. A
   * root rule of that name is not, and names a tool `*`.
   */
  catchAll?: string;
}): Claim | null {
  const { rule } = params;
  if (!rule || typeof rule.name !== "string")
    return { servers: "all", tool: null };
  const bare = rule.name.split("(", 1)[0] ?? "";
  if (bare === "*") return null;
  const namespace = namespaceOf(rule);
  if (namespace === null) {
    if (bare === "" || rule.server !== undefined)
      return { servers: "all", tool: null };
    if (bare.includes("/"))
      // Another family's canonical id names no MCP server's tool.
      return bare.startsWith("mcp/") ? { servers: "all", tool: null } : null;
    // A bare tool name: that tool of any server.
    return { servers: "all", tool: bare };
  }
  const tool =
    params.catchAll !== undefined &&
    rule.server === undefined &&
    bare === `${params.catchAll}__*`
      ? null
      : toolOf(rule, bare);
  const reached = serversReached({ ...params, namespace });
  return reached.length === 0 ? null : { servers: reached, tool };
}

/** Whether two rules could rule one call. */
export function claimsOverlap(a: Claim, b: Claim): boolean {
  return (
    (a.tool === null || b.tool === null || a.tool === b.tool) &&
    (a.servers === "all" ||
      b.servers === "all" ||
      a.servers.some((server) => (b.servers as string[]).includes(server)))
  );
}

/**
 * The told-apart servers of one environment a rules namespace reaches: what
 * its `[aliases.mcp]` lines bind it to there, else the server of that name.
 * A name no environment's policy can write, such as a server's identity
 * `<prefix>.<key>`, is taken to reach every server it begins with.
 */
export function serversReached(params: {
  namespace: string;
  servers: readonly string[];
  aliases: ReadonlyMap<string, readonly string[]>;
  rootAliases: ReadonlyMap<string, readonly string[]>;
}): string[] {
  const { namespace, servers } = params;
  return params.aliases.has(namespace) || params.rootAliases.has(namespace)
    ? levelTargets({
        namespace,
        level: params.aliases,
        root: params.rootAliases,
      }).filter((target) => servers.includes(target))
    : servers.filter(
        (server) =>
          namespace === server ||
          namespace.startsWith(`${server}.`) ||
          namespace.startsWith(`${server}__`),
      );
}

/**
 * The clients' own tools, among `clientTools`, a root rule rules under their
 * plain names: those of a server its name reaches through the root's
 * `[aliases.mcp]` lines, or its own, with its tool. A server file's
 * catch-all is written out for the registry's tools alone, so it rules none.
 */
export function clientToolsRuled(params: {
  rule: Record<string, unknown> | null;
  rootAliases: ReadonlyMap<string, readonly string[]>;
  clientTools: ReadonlySet<string>;
  /** The tool prefix of the server file the rule is read from. */
  catchAll?: string;
}): string[] {
  const { rule, clientTools } = params;
  if (!rule || clientTools.size === 0) return [];
  const namespace = namespaceOf(rule);
  if (namespace === null || typeof rule.name !== "string") return [];
  const bare = rule.name.split("(", 1)[0] ?? "";
  if (
    params.catchAll !== undefined &&
    rule.server === undefined &&
    bare === `${params.catchAll}__*`
  )
    return [];
  const tool = toolOf(rule, bare);
  const servers = levelTargets({
    namespace,
    level: undefined,
    root: params.rootAliases,
  });
  return [...clientTools].filter((name) => {
    const { serverName, toolName } = parseFullToolName(name);
    return (
      serverName !== null &&
      servers.includes(serverName) &&
      (tool === null || tool === toolName)
    );
  });
}

/** How a reason names a rule: its name, and its `server` qualifier. */
export function labelOf(rule: Record<string, unknown> | null): string {
  const name = typeof rule?.name === "string" ? rule.name : "";
  return typeof rule?.server === "string"
    ? `${name} (server ${rule.server})`
    : name;
}

/** The keys of a text's `[[policy.tool]]` rules. */
export function levelRuleKeys(content: string): string[] {
  return [...rulesByKey(content).keys()];
}

/**
 * A text's `[[policy.tool]]` rules by key. Of two rules of one key the first
 * is the only one ever read, so it is the one kept.
 */
function rulesByKey(content: string): Map<string, Record<string, unknown>> {
  const rules = asRecord(parsePolicyToml(content)?.policy)?.tool;
  return firstByKey(Array.isArray(rules) ? rules : []);
}

/**
 * Whether a text reads the same rule as these do under each of their keys:
 * of two rules of one key, the first on either side.
 */
export function holdsSameRules(params: {
  content: string;
  rules: readonly unknown[];
}): boolean {
  const held = rulesByKey(params.content);
  return [...firstByKey(params.rules)].every(([key, rule]) =>
    isDeepStrictEqual(held.get(key), rule),
  );
}

// ===

/** Rules by key, the first of each key. */
function firstByKey(
  rules: readonly unknown[],
): Map<string, Record<string, unknown>> {
  const byKey = new Map<string, Record<string, unknown>>();
  for (const entry of rules) {
    const rule = asRecord(entry);
    if (rule && !byKey.has(ruleKey(rule))) byKey.set(ruleKey(rule), rule);
  }
  return byKey;
}

/**
 * The MCP server name a rule is written under, as `governsServerTool` reads
 * it: its `server` qualifier, its canonical `mcp/<name>/<tool>` name, or the
 * name of its `<name>__<tool>` one. Null for a bare tool name, the wildcard,
 * and another family's canonical id.
 */
function namespaceOf(rule: Record<string, unknown>): string | null {
  if (typeof rule.name !== "string") return null;
  const bare = rule.name.split("(", 1)[0] ?? "";
  if (bare === "" || bare === "*") return null;
  if (rule.server !== undefined)
    return typeof rule.server === "string" && !bare.includes("/")
      ? rule.server
      : null;
  const canonical = /^mcp\/([^/]+)\/[^/]+$/.exec(bare);
  if (canonical) return canonical[1] as string;
  if (bare.includes("/")) return null;
  // Split as the runtime splits a tool name: at its last separator.
  return parseFullToolName(bare).serverName;
}

/** The tool a rule under a server's name names, from its name without a selector. */
function toolOf(rule: Record<string, unknown>, bare: string): string | null {
  return rule.server !== undefined
    ? bare
    : bare.startsWith("mcp/")
      ? (bare.split("/")[2] ?? null)
      : parseFullToolName(bare).toolName;
}

/** The environment a reason is about, when it is about one. */
function environmentOf(reason: KeptReason): string | null {
  return reason.kind === "order" || reason.kind === "refused"
    ? reason.environment
    : null;
}
