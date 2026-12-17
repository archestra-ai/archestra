import { buildFullToolName, parseFullToolName } from "@archestra/shared";
import { stringify as stringifyToml } from "smol-toml";
import { DEFAULT_ENVIRONMENT_KEY } from "@/openappa/environment-key";
import { asRecord, parsePolicyToml } from "@/openappa/policy-text";

/**
 * The policy, the named environments' own levels, and how they become the
 * one policy OpenAPPA runs.
 *
 * The policy is the built-in environment's: its text, the batteries it
 * includes and its repository files. Every other environment follows all of
 * it, and has a level of its own on top: rules for the tools of the MCP
 * servers in that environment, the annotators those rules name,
 * `[aliases.mcp]` lines that bind a rules namespace to that environment's
 * servers, and the bundled batteries it connects for its own servers (see
 * `scopeBatteryPolicy`). Such an environment's effective policy is the policy with its own
 * level applied: where both rule a tool, the environment's rule wins. One
 * whose level holds nothing follows the policy alone. The built-in
 * environment has no level: what belongs to it is in the policy.
 *
 * OpenAPPA runs one composed policy for the organization, and matches a call
 * to the first rule that names its tool. So the levels are written into the
 * policy's root document before composing. Each MCP server in a named
 * environment becomes an identity of its own, `<prefix>.<environment id>`: a
 * call from that environment is ruled under that name (see
 * `environment-identities.ts`). An environment's rules are written under its
 * identities, ahead of the root's own rules, so they win tool by tool. Every
 * name the root's rules and its batteries' are written under is bound to
 * those identities as well, so the policy covers what the environment does
 * not rule itself. A call from a server of the built-in environment is
 * ruled under its plain name, by the root, always.
 *
 * The order is: the named environments' own rules, the root's own rules, the
 * environments' server files, the root's server files, and then the
 * batteries. Nothing a server's own file sets wins over what a person wrote
 * in a policy.
 *
 * Servers are told apart wherever two environments can hold one of the same
 * name: in every named environment that holds a server, or whose level holds
 * anything. So a root with no such environment is returned as it is, and an
 * organization that uses no environments composes as it always did.
 */

/** One named environment's level, as composition reads it. */
export type EnvironmentLevel = {
  /** The environment's key: its id. The built-in environment has no level. */
  key: string;
  /** Its text, with its repository files folded in after its own rules. */
  content: string;
  /** Its text as written, when `content` has files folded in. */
  written?: string;
  /** The tool prefixes of the MCP servers in the environment. */
  servers: readonly string[];
};

/**
 * Why a text cannot be an environment's level, or none. A level holds rules
 * for MCP servers' tools, the annotators those rules name, the results of
 * its own tools to confine, `[aliases.mcp]` lines, and, with Git sync, the
 * `include` of its own servers' files. Everything else is set in the policy
 * itself, which is the built-in environment's.
 */
export function environmentLevelErrors(
  content: string,
  options: {
    /** The policy's `policy.version`, which a level that states one must match. */
    version?: unknown;
    /** The built-in environment's name, to say whose policy holds the rest. */
    defaultName?: string;
  } = {},
): string[] {
  if (content.trim() === "") return [];
  const document = parsePolicyToml(content);
  if (!document) return ["The text is not valid TOML."];
  const errors: string[] = [];
  // The policy every other environment follows, as its reader knows it.
  const followed = options.defaultName
    ? `${options.defaultName}'s policy`
    : "the built-in environment's policy";
  const belongsToPolicy = (what: string) =>
    `${what} is set in ${followed}, which every other environment follows. An environment's own policy holds rules for its MCP servers' tools, the annotators those rules name, [aliases.mcp] lines, and the bundled batteries it connects.`;
  const outside = Object.keys(document).filter(
    (key) => !["policy", "aliases", "include"].includes(key),
  );
  for (const key of outside) errors.push(belongsToPolicy(`[${key}]`));

  const aliases = asRecord(document.aliases);
  if (document.aliases !== undefined && !aliases)
    errors.push("Write [aliases.mcp] as a table.");
  for (const family of Object.keys(aliases ?? {}))
    if (family !== "mcp") errors.push(belongsToPolicy(`[aliases.${family}]`));
  const mcp = asRecord(aliases?.mcp);
  if (aliases?.mcp !== undefined && !mcp)
    errors.push("Write [aliases.mcp] as a table.");
  for (const [namespace, targets] of Object.entries(mcp ?? {})) {
    if (!isLevelNamespace(namespace))
      errors.push(
        `[aliases.mcp] ${JSON.stringify(namespace)}: a name here is letters, digits, "_" and "-".`,
      );
    if (
      !Array.isArray(targets) ||
      targets.length === 0 ||
      targets.some(
        (target) => typeof target !== "string" || !isLevelNamespace(target),
      )
    )
      errors.push(
        `[aliases.mcp] ${JSON.stringify(namespace)}: list the tool prefixes of this environment's MCP servers it stands for.`,
      );
  }

  const { version, tool, annotator, deployment, ...rest } =
    asRecord(document.policy) ?? {};
  if (document.policy !== undefined && !asRecord(document.policy))
    errors.push("Write [policy] as a table.");
  if (version !== undefined && version !== (options.version ?? 2))
    errors.push(
      `[policy] version must be ${JSON.stringify(options.version ?? 2)}, as in ${followed}.`,
    );
  for (const key of Object.keys(rest))
    errors.push(
      belongsToPolicy(
        ["authority", "sanitizer"].includes(key)
          ? `[[policy.${key}]]`
          : `policy.${key}`,
      ),
    );
  const rules = tables(tool);
  if (tool !== undefined && rules === null)
    errors.push("Write policy.tool as [[policy.tool]] entries.");
  for (const rule of rules ?? []) {
    const named = typeof rule.name === "string" ? rule.name : "";
    const target = ruleTarget(rule);
    if (!target)
      errors.push(
        `[[policy.tool]] ${JSON.stringify(named)}: an environment's policy holds rules for its MCP servers' tools, named <server>__<tool>. A rule for any other tool belongs in ${followed}.`,
      );
    else if (!isLevelNamespace(target.namespace))
      errors.push(
        `[[policy.tool]] ${JSON.stringify(named)}: ${JSON.stringify(target.namespace)} is not a server name an environment's policy can rule: use letters, digits, "_" and "-".`,
      );
  }
  const annotators = tables(annotator);
  if (annotator !== undefined && annotators === null)
    errors.push("Write policy.annotator as [[policy.annotator]] entries.");
  for (const entry of annotators ?? [])
    if (typeof entry.name !== "string" || entry.name === "")
      errors.push("[[policy.annotator]]: give the annotator a name.");
  const settings = asRecord(deployment);
  if (deployment !== undefined && !settings)
    errors.push("Write [policy.deployment] as a table.");
  for (const key of Object.keys(settings ?? {}))
    if (key !== "confined_results")
      errors.push(belongsToPolicy(`policy.deployment.${key}`));
  const confined = settings?.confined_results;
  if (
    confined !== undefined &&
    (!Array.isArray(confined) ||
      confined.some((name) => typeof name !== "string"))
  )
    errors.push("List tool names in confined_results.");
  else {
    const declared = new Set((rules ?? []).map((rule) => rule.name));
    for (const name of (confined as string[] | undefined) ?? [])
      if (!declared.has(name))
        errors.push(
          `confined_results may list only tools this policy has a rule for; ${JSON.stringify(name)} is not one.`,
        );
  }

  const include = document.include;
  if (
    include !== undefined &&
    (!Array.isArray(include) ||
      include.some((entry) => typeof entry !== "string"))
  )
    errors.push("Write include as a list of file paths.");
  else
    for (const entry of (include as string[] | undefined) ?? [])
      // A bundled battery is the environment's own connection of it. An
      // uploaded package carries helper code of its own, which stays with
      // who may update the organization's policy.
      if (entry.startsWith("batteries/") && bundledBatteryName(entry) === null)
        errors.push(
          `include ${JSON.stringify(entry)}: an environment's own policy includes bundled batteries only, as batteries/<name>/appa.toml. An uploaded battery is included in ${followed}, and bound to this environment's servers with an [aliases.mcp] line here.`,
        );
  return errors;
}

/**
 * The bundled batteries a level's text includes, each once: the environment's
 * own connections. Its servers read the credentials bound for the
 * environment, not the organization's.
 */
export function levelBatteries(content: string): string[] {
  const include = parsePolicyToml(content)?.include;
  if (!Array.isArray(include)) return [];
  return [
    ...new Set(
      include.flatMap((entry) => {
        const name =
          typeof entry === "string" ? bundledBatteryName(entry) : null;
        return name === null ? [] : [name];
      }),
    ),
  ];
}

/** The battery a bundled `include` entry names; null for any other entry. */
export function bundledBatteryName(entry: string): string | null {
  return BUNDLED_BATTERY.exec(entry)?.[1] ?? null;
}

const BUNDLED_BATTERY = /^batteries\/([a-z0-9][a-z0-9-]*)\/appa\.toml$/;

/**
 * A battery's policy text with its MCP server rules written for some
 * environments alone: each rule once per environment, under that
 * environment's name for the rule's namespace (`<namespace>.<key>`, which
 * `lowerEnvironmentLevels` binds to the environment's servers). A rule that
 * names no server's tool stays as it is, once.
 *
 * The composed policy holds one copy of a battery, and the names it writes
 * rules under reach every environment. So a battery only some environments
 * connect, or whose lookups only some may run, is written under their names
 * before it is composed.
 */
export function scopeBatteryPolicy(params: {
  policy: string;
  keys: readonly string[];
}): string {
  const document = parsePolicyToml(params.policy);
  const policy = asRecord(document?.policy);
  const rules = tables(policy?.tool);
  if (!document || !policy || !rules) return params.policy;
  const names = new Map<string, string[]>();
  policy.tool = rules.flatMap((rule) => {
    const target = ruleTarget(rule);
    if (!target) return [rule];
    const scoped = params.keys.map((key) =>
      target.renamed(identityOf(target.namespace, key)),
    );
    if (typeof rule.name === "string")
      names.set(
        rule.name,
        scoped.flatMap(({ name }) => (typeof name === "string" ? [name] : [])),
      );
    return scoped;
  });
  const deployment = asRecord(policy.deployment);
  if (deployment && Array.isArray(deployment.confined_results))
    deployment.confined_results = deployment.confined_results.flatMap((name) =>
      typeof name === "string" ? (names.get(name) ?? [name]) : [name],
    );
  return stringifyToml(document);
}

/**
 * Whether a level's text holds anything of its own: a rule, an annotator or
 * an alias line. One that holds nothing leaves its environment on the policy
 * alone, whatever comments it carries.
 */
export function holdsOverrides(content: string): boolean {
  const parsed = parseLevel({ key: "", content, servers: [] });
  return parsed !== null && !isEmpty(parsed);
}

/**
 * The rules namespaces a level's text is written under, each once: the
 * server a rule names, and every name its `[aliases.mcp]` lines bind.
 */
export function levelNamespaces(content: string): string[] {
  const parsed = parseLevel({ key: "", content, servers: [] });
  if (!parsed) return [];
  return [
    ...new Set([
      ...[...parsed.own, ...parsed.files].flatMap(
        (rule) => ruleTarget(rule)?.namespace ?? [],
      ),
      ...parsed.aliases.keys(),
    ]),
  ];
}

/**
 * What the author of a valid level should know: a name its rules are written
 * under that no server of the environment answers to, and an `[aliases.mcp]`
 * target that is no server there, unless the root's line for that name lists
 * it too. Such rules and lines govern nothing until a server of that name is
 * installed in the environment.
 */
export function levelWarnings(params: {
  content: string;
  /** The tool prefixes of the MCP servers in the environment. */
  servers: readonly string[];
  /** The root's `[aliases.mcp]` lines, which the level's stand ahead of. */
  rootAliases: ReadonlyMap<string, readonly string[]>;
}): string[] {
  const level = parseLevel({
    key: "",
    content: params.content,
    servers: params.servers,
  });
  if (!level) return [];
  const warnings: string[] = [];
  for (const [namespace, targets] of level.aliases)
    for (const target of targets)
      // A target the root's own line lists is the root's to explain: a line
      // written here for a clone or a moved server keeps the root's beside it.
      if (
        !level.servers.has(target) &&
        !params.rootAliases.get(namespace)?.includes(target)
      )
        warnings.push(
          `[aliases.mcp] ${JSON.stringify(namespace)}: no MCP server in this environment has tools that start with ${JSON.stringify(target)}. The line binds nothing until one is installed here.`,
        );
  const named = new Set(
    [...level.own, ...level.files].flatMap(
      (rule) => ruleTarget(rule)?.namespace ?? [],
    ),
  );
  for (const namespace of named)
    if (
      !level.aliases.has(namespace) &&
      identitiesOf({ namespace, level, rootAliases: params.rootAliases })
        .length === 0
    )
      warnings.push(
        `No MCP server in this environment answers to ${JSON.stringify(namespace)}: the rules written for it apply once one is installed here.`,
      );
  return warnings;
}

/**
 * The servers a rules namespace reaches in one environment: what the
 * environment's own `[aliases.mcp]` binds it to, else what the root's does,
 * else the server of that name. An environment's line replaces the root's
 * for that environment, for its own rules and the root's alike.
 */
export function levelTargets(params: {
  namespace: string;
  level: ReadonlyMap<string, readonly string[]> | undefined;
  root: ReadonlyMap<string, readonly string[]>;
}): readonly string[] {
  return (
    params.level?.get(params.namespace) ??
    params.root.get(params.namespace) ?? [params.namespace]
  );
}

/** Where one rule of a lowered root was written. */
export type RuleOrigin = {
  /** The environment whose level holds it; null for the root. */
  key: string | null;
  /** Its place among the `[[policy.tool]]` entries of that text, files folded in. */
  index: number;
};

/** The root with the named environments' levels written in; see the module comment. */
export type LoweredRoot = {
  /** The text to compose: `root` itself when there is nothing to tell apart. */
  content: string;
  /** The keys of the environments whose servers it tells apart, sorted. */
  keys: string[];
  /** Its `[aliases.mcp]` table: namespace → targets, identities included. */
  aliases: Map<string, string[]>;
  /** Where each of its `[[policy.tool]]` entries was written, in order. */
  origins: RuleOrigin[];
  /**
   * The annotators the levels' rules route calls to and do not declare
   * themselves: the root's, or a battery's.
   */
  routedAnnotators: string[];
};

/**
 * The root as composition reads it, with every named environment's level
 * written in: see the module comment.
 */
export function lowerEnvironmentLevels(params: {
  /** The root, with its repository files folded in after its own rules. */
  root: string;
  /** The root as written, when `root` has files folded in. */
  written?: string;
  levels: readonly EnvironmentLevel[];
  /**
   * The batteries the levels connect: the `include` entries the root does
   * not spell itself, which are added to it, and each battery namespace with
   * the environments it is written for (see `scopeBatteryPolicy`), whose
   * names are bound to those environments' servers.
   */
  batteries?: {
    include: readonly string[];
    scoped: ReadonlyArray<{ namespace: string; key: string }>;
  };
}): LoweredRoot {
  const document = parsePolicyToml(params.root);
  // The legacy spelling stands for `aliases.mcp`; a document may not use both.
  const legacy = asRecord(document?.server_aliases);
  const rootAliases = aliasTable(
    legacy ?? asRecord(asRecord(document?.aliases)?.mcp),
  );
  const policy = asRecord(document?.policy) ?? {};
  const rules = Array.isArray(policy.tool) ? policy.tool : [];
  const active = params.levels
    .flatMap((level) => {
      // The built-in environment has no level: a text under its key is not
      // one, and its servers keep their plain names.
      if (level.key === DEFAULT_ENVIRONMENT_KEY) return [];
      const parsed = parseLevel(level);
      // Told apart: the level holds something, or the environment a server.
      return parsed && (!isEmpty(parsed) || parsed.servers.size > 0)
        ? [parsed]
        : [];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  if (!document || active.length === 0)
    return {
      content: params.root,
      keys: [],
      aliases: rootAliases,
      origins: rules.map((_, index) => ({ key: null, index })),
      routedAnnotators: [],
    };

  const bound = new Map<string, string[]>(
    [...rootAliases].map(([namespace, targets]) => [namespace, [...targets]]),
  );
  // Every name rules may be written under at the root, or in a battery, that
  // an environment's servers answer to: the root's own lines, the lines the
  // environments write, and the servers themselves.
  const shared = new Set([
    ...rootAliases.keys(),
    ...active.flatMap((level) => [...level.aliases.keys(), ...level.servers]),
  ]);
  for (const namespace of shared)
    for (const level of active) {
      const identities = identitiesOf({ namespace, level, rootAliases });
      if (identities.length === 0) continue;
      const targets = bound.get(namespace) ?? [namespace];
      bound.set(namespace, [...new Set([...targets, ...identities])]);
    }

  const lowered = active.map((level) => {
    const declared = new Set(
      level.annotators.flatMap((entry) =>
        typeof entry.name === "string" ? [entry.name] : [],
      ),
    );
    // Whether rules this level writes under a name govern anything, with the
    // name bound to what it stands for here. A server's own name is its
    // identity; a name that stands for other servers gets a line of its own;
    // one that stands for none here would read as the server of that name.
    const governs = new Map<string, boolean>();
    const governing = (namespace: string): boolean => {
      const known = governs.get(namespace);
      if (known !== undefined) return known;
      const targets = levelTargets({
        namespace,
        level: level.aliases,
        root: rootAliases,
      });
      const identities = identitiesOf({ namespace, level, rootAliases });
      const plain = targets.length === 1 && targets[0] === namespace;
      if (!plain && identities.length > 0)
        bound.set(identityOf(namespace, level.key), identities);
      const answer = plain || identities.length > 0;
      governs.set(namespace, answer);
      return answer;
    };
    const routed = (name: string) =>
      declared.has(name) ? identityOf(name, level.key) : name;
    const rulesOf = (entries: readonly Record<string, unknown>[], from = 0) =>
      entries.flatMap((rule, index) => {
        const target = ruleTarget(rule);
        if (!target || !governing(target.namespace)) return [];
        const renamed = target.renamed(identityOf(target.namespace, level.key));
        return [
          {
            origin: { key: level.key, index: from + index },
            rule:
              typeof renamed.annotator === "string"
                ? { ...renamed, annotator: routed(renamed.annotator) }
                : renamed,
          },
        ];
      });
    const names = new Map<string, string>();
    for (const rule of [...level.own, ...level.files]) {
      const target = ruleTarget(rule);
      if (target && typeof rule.name === "string")
        names.set(
          rule.name,
          target.renamed(identityOf(target.namespace, level.key))
            .name as string,
        );
    }
    return {
      own: rulesOf(level.own),
      files: rulesOf(level.files, level.own.length),
      annotators: level.annotators.map((entry) =>
        typeof entry.name === "string"
          ? { ...entry, name: identityOf(entry.name, level.key) }
          : entry,
      ),
      confined: level.confined.map((name) => names.get(name) ?? name),
      routedAnnotators: [...level.own, ...level.files].flatMap((rule) =>
        typeof rule.annotator === "string" && !declared.has(rule.annotator)
          ? [rule.annotator]
          : [],
      ),
    };
  });
  // A battery written for an environment alone is bound there as that
  // environment's own rules are: a server's own name is its identity, and a
  // name that stands for other servers gets a line of its own.
  for (const { namespace, key } of params.batteries?.scoped ?? []) {
    const level = active.find((candidate) => candidate.key === key);
    if (!level) continue;
    const targets = levelTargets({
      namespace,
      level: level.aliases,
      root: rootAliases,
    });
    const identities = identitiesOf({ namespace, level, rootAliases });
    const plain = targets.length === 1 && targets[0] === namespace;
    if (!plain && identities.length > 0)
      bound.set(identityOf(namespace, key), identities);
  }
  // A server whose own name stands for other servers here is still told
  // apart: its calls are ruled under its identity, which nothing reaches.
  const reached = new Set([...bound.values()].flat());
  for (const level of active)
    for (const server of level.servers) {
      const identity = identityOf(server, level.key);
      if (!reached.has(identity) && !bound.has(identity))
        bound.set(identity, [identity]);
    }

  const own =
    params.written === undefined
      ? rules.length
      : Math.min(rules.length, ruleCount(params.written) ?? rules.length);
  const fromRoot = (from: number, to: number) =>
    rules.slice(from, to).map((rule, index) => ({
      origin: { key: null, index: from + index },
      rule,
    }));
  const ordered = [
    ...lowered.flatMap((level) => level.own),
    ...fromRoot(0, own),
    ...lowered.flatMap((level) => level.files),
    ...fromRoot(own, rules.length),
  ];
  policy.tool = ordered.map(({ rule }) => rule);
  const annotators = lowered.flatMap((level) => level.annotators);
  if (annotators.length > 0)
    policy.annotator = [
      ...(Array.isArray(policy.annotator) ? policy.annotator : []),
      ...annotators,
    ];
  const confined = lowered.flatMap((level) => level.confined);
  if (confined.length > 0) {
    const deployment = asRecord(policy.deployment) ?? {};
    const listed = Array.isArray(deployment.confined_results)
      ? deployment.confined_results
      : [];
    deployment.confined_results = [
      ...listed,
      ...confined.filter((name) => !listed.includes(name)),
    ];
    policy.deployment = deployment;
  }
  document.policy = policy;
  const connected = params.batteries?.include ?? [];
  if (connected.length > 0) {
    const included = Array.isArray(document.include) ? document.include : [];
    document.include = [
      ...included,
      ...connected.filter((entry) => !included.includes(entry)),
    ];
  }
  if (bound.size > 0) {
    const table = Object.fromEntries(bound);
    if (legacy) document.server_aliases = table;
    else
      document.aliases = { ...(asRecord(document.aliases) ?? {}), mcp: table };
  }
  return {
    content: stringifyToml(document),
    keys: active.map((level) => level.key),
    aliases: bound,
    origins: ordered.map(({ origin }) => origin),
    routedAnnotators: [
      ...new Set(lowered.flatMap((level) => level.routedAnnotators)),
    ],
  };
}

/**
 * The MCP server namespace a `[[policy.tool]]` rule is written under, or null
 * for a rule that names no server's tool.
 */
export function ruleNamespace(rule: Record<string, unknown>): string | null {
  return ruleTarget(rule)?.namespace ?? null;
}

/**
 * A composed policy as one environment follows it, for reading: the rules
 * that can reach that environment's servers, under their plain names, with
 * every other environment's left out. `keys` are the keys of the
 * environments whose servers the composition tells apart; an environment
 * that is not among them, as the built-in one never is, follows the root's
 * rules under their plain names.
 */
export function environmentView(params: {
  composed: string;
  key: string;
  keys: readonly string[];
}): string {
  const document = parsePolicyToml(params.composed);
  if (!document) return params.composed;
  const keys = new Set(params.keys);
  if (keys.size === 0) return params.composed;
  const own = keys.has(params.key);
  // A name as this environment reads it: its own identity loses its key, a
  // plain name stays, and another environment's is not this one's to read.
  const read = (name: string): string | null => {
    const key = keyOf(name, keys);
    if (key === null) return name;
    return key === params.key ? name.slice(0, -(key.length + 1)) : null;
  };
  // What a target stands for here: an environment told apart is reached
  // through its identities alone, any other through the plain names alone.
  const here = (target: string): string | null => {
    const key = keyOf(target, keys);
    if (own) return key === params.key ? read(target) : null;
    return key === null ? target : null;
  };

  const legacy = asRecord(document.server_aliases);
  const table = aliasTable(legacy ?? asRecord(asRecord(document.aliases)?.mcp));
  const shown = new Map<string, string[]>();
  const dead = new Set<string>();
  for (const [namespace, targets] of table) {
    const name = read(namespace);
    if (name === null) continue;
    const reached = targets.flatMap((target) => here(target) ?? []);
    if (reached.length === 0) {
      // A name that stands for no server here rules nothing here.
      if (!shown.has(name)) dead.add(namespace);
      continue;
    }
    shown.set(name, [...new Set([...(shown.get(name) ?? []), ...reached])]);
  }
  const mcp = Object.fromEntries(
    [...shown].filter(
      ([namespace, targets]) =>
        !(targets.length === 1 && targets[0] === namespace),
    ),
  );
  if (legacy) {
    if (Object.keys(mcp).length > 0) document.server_aliases = mcp;
    else delete document.server_aliases;
  } else if (document.aliases !== undefined) {
    const { mcp: _mcp, ...others } = asRecord(document.aliases) ?? {};
    const aliases = Object.keys(mcp).length > 0 ? { ...others, mcp } : others;
    if (Object.keys(aliases).length > 0) document.aliases = aliases;
    else delete document.aliases;
  }

  const policy = asRecord(document.policy);
  if (policy) {
    const names = new Map<string, string>();
    if (Array.isArray(policy.tool))
      policy.tool = policy.tool.flatMap((entry) => {
        const rule = asRecord(entry);
        const target = rule ? ruleTarget(rule) : null;
        if (!rule || !target) return [entry];
        const namespace = read(target.namespace);
        if (namespace === null || dead.has(target.namespace)) return [];
        // Not told apart: an identity's own rules are another environment's.
        if (!own && keyOf(target.namespace, keys) !== null) return [];
        const renamed = target.renamed(namespace);
        if (typeof rule.name === "string" && renamed.name !== rule.name)
          names.set(rule.name, renamed.name as string);
        const annotator =
          typeof renamed.annotator === "string"
            ? read(renamed.annotator)
            : null;
        return [annotator === null ? renamed : { ...renamed, annotator }];
      });
    if (Array.isArray(policy.annotator)) {
      const annotators = policy.annotator.flatMap((entry) => {
        const annotator = asRecord(entry);
        if (!annotator || typeof annotator.name !== "string") return [entry];
        const name = read(annotator.name);
        return name === null ? [] : [{ ...annotator, name }];
      });
      if (annotators.length > 0) policy.annotator = annotators;
      else delete policy.annotator;
    }
    const deployment = asRecord(policy.deployment);
    if (deployment && Array.isArray(deployment.confined_results))
      deployment.confined_results = [
        ...new Set(
          deployment.confined_results.flatMap((name) => {
            if (typeof name !== "string") return [name];
            const { serverName } = parseFullToolName(name.split("(", 1)[0]);
            if (serverName !== null && read(serverName) === null) return [];
            return [names.get(name) ?? name];
          }),
        ),
      ];
  }
  return stringifyToml(document);
}

// ===

type ParsedLevel = {
  key: string;
  servers: ReadonlySet<string>;
  aliases: Map<string, string[]>;
  /** The rules the level's own text holds, then its repository files'. */
  own: Record<string, unknown>[];
  files: Record<string, unknown>[];
  annotators: Record<string, unknown>[];
  confined: string[];
  /** The bundled batteries its `include` names: its own connections. */
  batteries: string[];
};

/** A level read for composition; null for a text that does not parse. */
function parseLevel(level: EnvironmentLevel): ParsedLevel | null {
  const document = parsePolicyToml(level.content);
  if (!document) return null;
  const policy = asRecord(document.policy);
  const rules = tables(policy?.tool) ?? [];
  const own =
    level.written === undefined
      ? rules.length
      : Math.min(rules.length, ruleCount(level.written) ?? rules.length);
  const confined = asRecord(policy?.deployment)?.confined_results;
  return {
    key: level.key,
    servers: new Set(level.servers),
    aliases: aliasTable(asRecord(asRecord(document.aliases)?.mcp)),
    own: rules.slice(0, own),
    files: rules.slice(own),
    annotators: tables(policy?.annotator) ?? [],
    confined: Array.isArray(confined)
      ? confined.filter((name): name is string => typeof name === "string")
      : [],
    batteries: levelBatteries(level.content),
  };
}

/** The identities a rules namespace stands for in one environment. */
function identitiesOf(params: {
  namespace: string;
  level: ParsedLevel;
  rootAliases: ReadonlyMap<string, readonly string[]>;
}): string[] {
  const { namespace, level } = params;
  return levelTargets({
    namespace,
    level: level.aliases,
    root: params.rootAliases,
  })
    .filter((target) => level.servers.has(target))
    .map((target) => identityOf(target, level.key));
}

function isEmpty(level: ParsedLevel): boolean {
  return (
    level.own.length === 0 &&
    level.files.length === 0 &&
    level.annotators.length === 0 &&
    level.aliases.size === 0 &&
    level.batteries.length === 0
  );
}

/** A name in one environment: `<name>.<environment key>`. */
function identityOf(name: string, key: string): string {
  return `${name}.${key}`;
}

/** The environment key a composed name ends in, among `keys`; null for a plain name. */
function keyOf(name: string, keys: ReadonlySet<string>): string | null {
  for (const key of keys) if (name.endsWith(`.${key}`)) return key;
  return null;
}

/**
 * The MCP server namespace a `[[policy.tool]]` rule is written under, and
 * the same rule under another: its `server` qualifier, its canonical
 * `mcp/<namespace>/<tool>` name, or the namespace of its
 * `<namespace>__<tool>` name. Null for a rule that names no server's tool: a
 * bare tool name, `*`, or another family's canonical name.
 */
function ruleTarget(rule: Record<string, unknown>): {
  namespace: string;
  renamed: (namespace: string) => Record<string, unknown>;
} | null {
  if (typeof rule.name !== "string") return null;
  const open = rule.name.indexOf("(");
  const bare = open < 0 ? rule.name : rule.name.slice(0, open);
  const selector = open < 0 ? "" : rule.name.slice(open);
  if (bare === "" || bare === "*") return null;
  if (rule.server !== undefined) {
    const server = rule.server;
    if (typeof server !== "string" || bare.includes("/")) return null;
    return {
      namespace: server,
      renamed: (namespace) => ({ ...rule, server: namespace }),
    };
  }
  const canonical = /^mcp\/([^/]+)\/([^/]+)$/.exec(bare);
  if (canonical)
    return {
      namespace: canonical[1] as string,
      renamed: (namespace) => ({
        ...rule,
        name: `mcp/${namespace}/${canonical[2]}${selector}`,
      }),
    };
  if (bare.includes("/")) return null;
  // Split as the runtime splits a tool name: at its last separator.
  const { serverName, toolName } = parseFullToolName(bare);
  if (serverName === null) return null;
  return {
    namespace: serverName,
    renamed: (namespace) => ({
      ...rule,
      name: `${buildFullToolName(namespace, toolName)}${selector}`,
    }),
  };
}

/** A rules namespace an environment's level may write: no `.`, no `__`. */
function isLevelNamespace(namespace: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(namespace) && !namespace.includes("__");
}

/** An array of tables as a list; null for anything else. */
function tables(value: unknown): Record<string, unknown>[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const entries = value.map(asRecord);
  return entries.every((entry) => entry !== null)
    ? (entries as Record<string, unknown>[])
    : null;
}

/** An `[aliases.mcp]` table as namespace → targets. */
function aliasTable(
  table: Record<string, unknown> | null | undefined,
): Map<string, string[]> {
  return new Map(
    Object.entries(table ?? {}).map(([namespace, targets]) => [
      namespace,
      Array.isArray(targets)
        ? targets.filter(
            (target): target is string => typeof target === "string",
          )
        : [],
    ]),
  );
}

/** How many `[[policy.tool]]` entries a text holds; null when it does not parse. */
function ruleCount(text: string): number | null {
  const document = parsePolicyToml(text);
  if (!document) return null;
  const rules = asRecord(document.policy)?.tool;
  return Array.isArray(rules) ? rules.length : 0;
}
