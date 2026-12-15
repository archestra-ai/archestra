import { isDeepStrictEqual } from "node:util";
import { serverAliases } from "@/openappa/environment-identities";
import {
  environmentLevelErrors,
  levelTargets,
} from "@/openappa/environment-levels";
import {
  asRecord,
  foldedRepositoryPaths,
  includesServerRules,
  includesServerRulesFolder,
  parseIncludeGlob,
  parsePolicyToml,
  repositoryIncludePaths,
  ruleKey,
  serverGuardrailsOf,
  serverRulesInclude,
  serverRulesNamespace,
  serverRulesPath,
  withServerGuardrailsAdded,
  withServerRulesFolderIncluded,
} from "@/openappa/policy-text";
import {
  type Claim,
  claimOf,
  claimsOverlap,
  clientToolsRuled,
  type KeptReason,
  labelOf,
  holdsSameRules,
  levelRuleKeys,
  serversReached,
} from "@/openappa/root-rules-move";

/**
 * Moving the policy's MCP server rules files, `mcp/<prefix>.toml` beside
 * the policy, into the other environments' own folders under Git sync, for
 * every server, one environment's, or one server's.
 *
 * The policy's own folder, the root here, is the built-in environment's:
 * every other environment follows it and has a folder of its own. So the
 * root is where the files for the built-in environment's servers belong, and
 * the move concerns the servers of the other environments alone.
 *
 * Composition reads the environments' own rules, the root's own, the
 * environments' server files, then the root's files. A root file moves into
 * an environment as the file of the same name in that environment's folder:
 * the whole file when the folder has none for that prefix, or else its rules
 * of keys the folder's file does not hold yet, after that file's own. The
 * annotators the rules route to go along, and the environment's policy gets
 * the folder's `include` when it has none.
 *
 * The move changes nothing a call is ruled by. In the environment, a copy is
 * read before the rules of the environment's files named after it, before
 * its own file's catch-all, and before the root's files read ahead of the
 * moved one. So it goes in only when none of those could rule one of the
 * calls it would (see `claimOf`); the rules read before both places, the
 * environment's own and the root's own, cannot be overtaken. A copy also
 * stays out where the environment's policy cannot hold it, and where an
 * annotator of the same name is declared another way: in the environment, or
 * in the policy itself, whose declaration a root file's gives way to.
 *
 * A root file leaves once every environment with a server its name reaches
 * reads a file of that prefix with a rule of each of its keys: until then it
 * still rules the others' calls. In an environment the move does not cover,
 * only the same rules count, as an earlier move left them: a file that
 * rules a key another way is that environment's own, and the move was not
 * asked to take the root's from it. Two such environments each leave the
 * other outside a move of one of them, and the file leaves with a move that
 * covers both; a move of every server's files takes it from the
 * environments its caller may not read as it always did. It stays while its
 * name reaches a server of the built-in environment, whose file it is. A
 * move of one server's or one environment's rules still copies it into the
 * environments that move covers; a move of every server's files leaves it
 * alone, as the other environments follow it where it is. It stays
 * under a name the root's `[aliases.mcp]` binds to other servers, and then
 * is not copied either: it stands for those servers in every environment.
 * It stays while it also
 * rules a server no environment's policy can rule, or a client's own tool
 * LLM proxy traffic has shown, which only the root's rules reach; and while
 * a rule elsewhere routes calls to an annotator only it declares.
 */

/** One file the root folds in, as the fold reads it. */
export type RootServerFile = {
  /** Its path from the policy's folder, such as `mcp/payments_api.toml`. */
  path: string;
  /** The rules namespace a server file is named for; null for another included file. */
  namespace: string | null;
  text: string;
};

/** One environment with a folder of its own, as the move reads it. */
export type FilesMoveEnvironment = {
  /** Its key: its id. The built-in environment is not one of these. */
  key: string;
  /** Its own policy's text, as written. */
  level: string;
  /** The server files in its folder's servers' folder, by the prefix each is named for. */
  files: ReadonlyMap<string, string>;
  /** The tool prefixes of its live MCP servers that composition tells apart. */
  servers: readonly string[];
  /** The tool prefixes of its live MCP servers that composition does not tell apart. */
  untold?: readonly string[];
};

/**
 * Where a rule is written: a file the root folds in (`environment` null), or
 * a file in an environment's folder, by its path from that folder.
 */
export type RuleFile = { environment: string | null; path: string };

/** Why a root server file stays at the root. */
export type ServerFileKeptReason =
  /**
   * In this environment, a rule read before the copy would be and after the
   * root's file could rule the same calls of this server's tool (every tool
   * for null).
   */
  | {
      kind: "order";
      environment: string;
      server: string;
      tool: string | null;
      after: string;
      file: RuleFile;
    }
  /**
   * An annotator of the file's: declared another way in this environment
   * (null: in the policy itself), in `file` or else in that policy's own text;
   * or, with `routed`, one a rule there routes calls to that no policy
   * there declares, which needs the root's file.
   */
  | {
      kind: "annotator";
      annotator: string;
      environment: string | null;
      file: RuleFile | null;
      routed: boolean;
    }
  /** Its name is one the root's `[aliases.mcp]` binds to these servers. */
  | { kind: "aliased"; targets: string[] }
  | Exclude<KeptReason, { kind: "order" }>;

/** What becomes of one root server file. */
export type ServerFileMove = {
  path: string;
  /** The environments whose file for its prefix gets its rules, by key. */
  copiedTo: string[];
  /** Why it stays at the root; empty when it leaves. */
  kept: ServerFileKeptReason[];
};

/** The texts a move writes, and what becomes of each root server file it concerns. */
export type ServerFilesMove = {
  /** Each environment's server files the move writes, by key, then by prefix. */
  files: Map<string, Map<string, string>>;
  /** The environments' policies that take the servers' folder `include`, by key. */
  levels: Map<string, string>;
  /** The root files that leave, by path. */
  removed: string[];
  moves: ServerFileMove[];
  /**
   * The servers the move copies a file's rules for, each by its
   * environment's key and its tool prefix.
   */
  carried: Array<{ key: string; prefix: string }>;
};

/**
 * The move of the root's server files for the servers in `scope` into their
 * environments' folders: see the module comment. Null when a root file does
 * not parse.
 */
export async function plannedServerFilesMove(params: {
  /** The policy as written: its own rules, annotators and `[aliases.mcp]`. */
  root: string;
  /** Every file the root folds in, in the order it folds them. */
  rootFiles: readonly RootServerFile[];
  /** The servers' folder, beside the policy and in each environment's folder. */
  folder: string;
  /**
   * Every environment with a folder of its own, those the move leaves alone
   * too. The built-in one is not among them: the root is its folder.
   */
  environments: readonly FilesMoveEnvironment[];
  /**
   * The tool prefixes of the built-in environment's live MCP servers: a
   * root file whose name reaches one stays in the root.
   */
  defaultServers?: readonly string[];
  /** The built-in environment's name, for the errors of a rule a policy cannot hold. */
  defaultName?: string;
  /** The servers whose rules move, each by its environment's key and its tool prefix. */
  scope: ReadonlyArray<{ key: string; prefix: string }>;
  /** Whether every server's rules move: files that reach none it could move are told about too. */
  everything?: boolean;
  /**
   * Whether nobody asked for the move: it is the one proposed after a pull.
   * It leaves the file of a built-in environment's server alone.
   */
  unasked?: boolean;
  /** The tool prefixes of the built-in servers: only the root rules their calls. */
  shared?: readonly string[];
  /** The clients' own MCP tools LLM proxy traffic has shown, by their full names. */
  clientTools?: ReadonlySet<string>;
}): Promise<ServerFilesMove | null> {
  const { root, folder } = params;
  const context: Context = {
    folder,
    rootAliases: serverAliases(root),
    version: asRecord(parsePolicyToml(root)?.policy)?.version,
    defaultName: params.defaultName,
    rootKeys: new Set(levelRuleKeys(root)),
    files: [],
  };
  const rootRead = readText(root);
  const rootDeclared = rootRead?.annotators ?? new Map<string, unknown>();
  for (const file of params.rootFiles) {
    const read = readText(file.text);
    if (!read) return null;
    context.files.push({ ...file, ...read });
  }
  const shared = new Set(params.shared ?? []);
  const defaultServers = new Set(params.defaultServers ?? []);
  const clientTools = params.clientTools ?? new Set<string>();
  const environments = params.environments.map((environment) => ({
    ...environment,
    aliases: serverAliases(environment.level),
  }));
  const placements = new Map<string, Promise<Placement>>();
  const placementOf = (environment: Environment) => {
    let placement = placements.get(environment.key);
    if (!placement) {
      placement = placed({ environment, context });
      placements.set(environment.key, placement);
    }
    return placement;
  };

  // The copies, file by file in the root's order.
  const written = new Map<string, Map<string, string>>();
  const carried = new Map<string, { key: string; prefix: string }>();
  const including = new Set<string>();
  const planned: Planned[] = [];
  for (const [index, file] of context.files.entries()) {
    const namespace = file.namespace;
    if (namespace === null) continue;
    const reached = environments.map((environment) => ({
      environment,
      told: serversReached({
        namespace,
        servers: environment.servers,
        aliases: environment.aliases,
        rootAliases: context.rootAliases,
      }),
      untold: levelTargets({
        namespace,
        level: environment.aliases,
        root: context.rootAliases,
      }).filter(
        (target) =>
          shared.has(target) || environment.untold?.includes(target) === true,
      ),
    }));
    const scoped = reached.filter(({ environment, told }) =>
      told.some((server) =>
        params.scope.some(
          (entry) => entry.key === environment.key && entry.prefix === server,
        ),
      ),
    );
    // The servers it reaches as the root itself reads it, which is how the
    // built-in environment's servers and the built-in servers are ruled.
    const plain = levelTargets({
      namespace,
      level: undefined,
      root: context.rootAliases,
    });
    // A file for those servers alone is where it belongs: nothing becomes
    // of it, and nothing is said about it.
    const atHome = plain.every(
      (target) => shared.has(target) || defaultServers.has(target),
    );
    if (scoped.length === 0 && !(params.everything && !atHome)) continue;
    // A move nobody asked for leaves the file of a built-in
    // environment's server alone: it is that server's own, where it belongs,
    // and the other environments' servers of its name follow it there as
    // they follow everything of that environment's.
    if (params.unasked && plain.some((target) => defaultServers.has(target)))
      continue;

    const kept: ServerFileKeptReason[] = [];
    const aliased = context.rootAliases.get(namespace);
    if (aliased !== undefined)
      kept.push({ kind: "aliased", targets: [...aliased] });
    // The root's own annotator of a name is the one its rules route to; a
    // copy would route the environment's calls to the file's instead.
    const shadowed = [...file.annotators].find(
      ([name, entry]) =>
        rootDeclared.has(name) &&
        !isDeepStrictEqual(rootDeclared.get(name), entry),
    );
    if (aliased === undefined && shadowed)
      kept.push({
        kind: "annotator",
        annotator: shadowed[0],
        environment: null,
        file: null,
        routed: false,
      });
    const everywhere = kept.length > 0;
    const copiedTo: string[] = [];
    if (!everywhere)
      for (const { environment, told } of scoped) {
        const placement = await placementOf(environment);
        const outcome =
          "errors" in placement
            ? {
                reason: {
                  kind: "refused" as const,
                  environment: environment.key,
                  errors: placement.errors,
                },
              }
            : copyOf({ file, index, environment, placement, context });
        if ("reason" in outcome) kept.push(outcome.reason);
        else if ("text" in outcome) {
          const texts = written.get(environment.key) ?? new Map();
          texts.set(namespace, outcome.text);
          written.set(environment.key, texts);
          copiedTo.push(environment.key);
          for (const prefix of told)
            if (
              params.scope.some(
                (entry) =>
                  entry.key === environment.key && entry.prefix === prefix,
              )
            )
              carried.set(`${environment.key}\n${prefix}`, {
                key: environment.key,
                prefix,
              });
          if (
            !includesServerRules(
              environment.level,
              serverRulesPath(folder, namespace),
            )
          )
            including.add(environment.key);
        }
      }
    planned.push({
      file,
      namespace,
      reached,
      ofDefault: plain.filter((target) => defaultServers.has(target)),
      shared: plain.filter((target) => shared.has(target)),
      covered: new Set(scoped.map(({ environment }) => environment.key)),
      inScope: scoped.length > 0,
      everywhere,
      kept,
      copiedTo,
    });
  }

  const levels = new Map<string, string>();
  for (const environment of environments) {
    if (!including.has(environment.key)) continue;
    const placement = await placementOf(environment);
    if ("level" in placement && placement.level !== environment.level)
      levels.set(environment.key, placement.level);
  }
  // What each environment reads once the copies are in.
  const after = environments.map((environment) => ({
    environment,
    level: levels.get(environment.key) ?? environment.level,
    files: new Map([
      ...environment.files,
      ...(written.get(environment.key) ?? []),
    ]),
  }));

  const removed: string[] = [];
  const moves: ServerFileMove[] = [];
  for (const entry of planned) {
    const { file, namespace, kept } = entry;
    const path = serverRulesPath(folder, namespace);
    const keys = file.rules.map(ruleKey);
    if (!entry.everywhere) {
      // An environment a reason names already is not told about twice.
      const explained = new Set(kept.flatMap(environmentOf));
      const followers = entry.reached.flatMap(({ environment, told }) => {
        if (told.length === 0 || explained.has(environment.key)) return [];
        const reading = after.find(
          (each) => each.environment.key === environment.key,
        );
        const text = reading?.files.get(namespace);
        const holds = new Set(text === undefined ? [] : levelRuleKeys(text));
        const held =
          reading !== undefined &&
          text !== undefined &&
          includesServerRules(reading.level, path) &&
          keys.every((key) => holds.has(key));
        return held ? [] : [environment.key];
      });
      if (followers.length > 0)
        kept.push({ kind: "followed", environments: followers });
      // The environments whose file rules a key of this one another way:
      // not this file's rules, as a move wrote them.
      const own = entry.reached.flatMap(({ environment, told }) =>
        told.length === 0 ||
        followers.includes(environment.key) ||
        explained.has(environment.key) ||
        holdsSameRules({
          content:
            after
              .find((each) => each.environment.key === environment.key)
              ?.files.get(namespace) ?? "",
          rules: file.rules,
        })
          ? []
          : [environment.key],
      );
      // A move of every server's files leaves out only what its caller may
      // not read, and takes the root's file from those as it always did.
      const uncovered = params.everything
        ? []
        : own.filter((environment) => !entry.covered.has(environment));
      if (uncovered.length > 0)
        kept.push({
          kind: "uncovered",
          environments: uncovered,
          covered: own.filter((environment) => entry.covered.has(environment)),
        });
    }
    if (entry.ofDefault.length > 0)
      kept.push({ kind: "default", servers: entry.ofDefault });
    const untold = [
      ...new Set([
        ...entry.shared,
        ...entry.reached.flatMap((each) => each.untold),
      ]),
    ];
    if (untold.length > 0) kept.push({ kind: "untold", servers: untold });
    if (
      entry.ofDefault.length === 0 &&
      untold.length === 0 &&
      !entry.reached.some((each) => each.told.length > 0)
    )
      kept.push({ kind: "unreached" });
    const tools = [
      ...new Set(
        file.rules.flatMap((rule) =>
          clientToolsRuled({
            rule,
            rootAliases: context.rootAliases,
            clientTools,
            catchAll: namespace,
          }),
        ),
      ),
    ];
    if (tools.length > 0) kept.push({ kind: "client_tool", tools });
    // Last: a file that leaves must take no annotator a rule elsewhere needs.
    if (kept.length === 0)
      kept.push(
        ...routedAnnotators({
          file,
          declared: rootDeclared,
          root: rootRead?.rules ?? [],
          files: context.files,
          after,
          folder,
        }),
      );
    if (entry.inScope && kept.length === 0) removed.push(file.path);
    moves.push({ path: file.path, copiedTo: entry.copiedTo, kept });
  }
  return {
    files: written,
    levels,
    removed,
    moves,
    carried: [...carried.values()],
  };
}

// ===

type Rule = Record<string, unknown>;

/** A text's rules and the annotators it declares, by name. */
type ReadText = { rules: Rule[]; annotators: Map<string, unknown> };

type ReadFile = RootServerFile & ReadText;

type Environment = FilesMoveEnvironment & {
  aliases: ReadonlyMap<string, readonly string[]>;
};

type Context = {
  folder: string;
  rootAliases: ReadonlyMap<string, readonly string[]>;
  /** The root's `policy.version`. */
  version: unknown;
  /** The built-in environment's name, for a refusal's words. */
  defaultName: string | undefined;
  /** The keys of the root's own rules, read before every file. */
  rootKeys: ReadonlySet<string>;
  /** The files the root folds in, in order, read. */
  files: ReadFile[];
};

/** How an environment's folder reads its server files, once copies may go in. */
type Placement =
  | {
      /** Its policy with the servers' folder included. */
      level: string;
      /** The order its files are read in, with one more file among them. */
      orderWith: (path: string) => string[];
      /** The keys of its policy's own rules, read before every file. */
      levelKeys: ReadonlySet<string>;
      levelAnnotators: ReadonlyMap<string, unknown>;
      /** Its server files, read, by prefix. */
      files: ReadonlyMap<string, ReadText>;
    }
  | { errors: string[] };

type Planned = {
  file: ReadFile;
  namespace: string;
  reached: Array<{
    environment: Environment;
    told: string[];
    untold: string[];
  }>;
  /** The built-in environment's servers its name reaches, as the root reads it. */
  ofDefault: string[];
  /** The built-in servers its name reaches, as the root reads it. */
  shared: string[];
  /** The environments the move covers a server of, among those it reaches. */
  covered: ReadonlySet<string>;
  inScope: boolean;
  /** Whether a reason keeps it out of every environment. */
  everywhere: boolean;
  kept: ServerFileKeptReason[];
  copiedTo: string[];
};

/**
 * How an environment reads its files with the servers' folder included, or
 * why copies cannot go into its folder: its policy cannot be an
 * environment's, it includes a file the move does not read, or including the
 * folder would read a file it does not read now.
 */
async function placed(params: {
  environment: Environment;
  context: Context;
}): Promise<Placement> {
  const { environment, context } = params;
  const { folder } = context;
  const errors = environmentLevelErrors(environment.level, {
    version: context.version,
    defaultName: context.defaultName,
  });
  for (const entry of repositoryIncludePaths(environment.level))
    if (!isOverFolder(entry, folder))
      errors.push(
        `include ${JSON.stringify(entry)}: the move does not read this file, so it cannot tell where a copy would stand against its rules.`,
      );
  const files = new Map<string, ReadText>();
  for (const [prefix, text] of environment.files) {
    const read = readText(text);
    if (read) files.set(prefix, read);
    else
      errors.push(
        `${serverRulesPath(folder, prefix)} is not valid TOML, so the move cannot read it.`,
      );
  }
  const level = readText(environment.level);
  if (errors.length > 0 || !level) return { errors };
  let included: string;
  try {
    included = includesServerRulesFolder(environment.level, folder)
      ? environment.level
      : await withServerRulesFolderIncluded(environment.level, folder);
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : String(error)] };
  }
  const paths = [...environment.files.keys()].map((prefix) =>
    serverRulesPath(folder, prefix),
  );
  const now = foldedRepositoryPaths(environment.level, paths);
  const then = foldedRepositoryPaths(included, paths);
  if (!isDeepStrictEqual(now, then))
    return {
      errors: [
        `Including ${serverRulesInclude(folder)} in its policy would also read ${then
          .filter((path) => !now.includes(path))
          .join(", ")}, which it does not read now.`,
      ],
    };
  return {
    level: included,
    orderWith: (path) => foldedRepositoryPaths(included, [...paths, path]),
    levelKeys: new Set(levelRuleKeys(environment.level)),
    levelAnnotators: level.annotators,
    files,
  };
}

/**
 * One root file's copy into one environment's folder: its text there, why
 * it stays out, or that the folder's file holds a rule of each of its keys
 * already.
 */
function copyOf(params: {
  file: ReadFile;
  /** Its place among the root's files. */
  index: number;
  environment: Environment;
  placement: Exclude<Placement, { errors: string[] }>;
  context: Context;
}): { text: string } | { reason: ServerFileKeptReason } | { held: true } {
  const { file, environment, placement, context } = params;
  const { key } = environment;
  const namespace = file.namespace as string;
  const path = serverRulesPath(context.folder, namespace);
  const own = environment.files.get(namespace);
  const ownRead = placement.files.get(namespace);
  let text = file.text;
  let added: ReadText = file;
  if (own !== undefined && ownRead) {
    const rules = serverGuardrailsOf({
      content: file.text,
      from: [namespace],
      to: null,
      annotators: true,
      unless: own,
    });
    if (rules === "") return { held: true };
    const merged = withServerGuardrailsAdded({ content: own, added: rules });
    if ("conflict" in merged)
      return {
        reason: {
          kind: "annotator",
          annotator: merged.conflict,
          environment: key,
          file: { environment: key, path },
          routed: false,
        },
      };
    text = merged.content;
    added = readText(rules) ?? { rules: [], annotators: new Map() };
  }

  // An annotator the environment's policy declares another way would take
  // the copy's calls; one another file of its declares too cannot stand
  // beside it.
  for (const [name, entry] of added.annotators) {
    const declared = placement.levelAnnotators.get(name);
    if (declared !== undefined && !isDeepStrictEqual(declared, entry))
      return {
        reason: {
          kind: "annotator",
          annotator: name,
          environment: key,
          file: null,
          routed: false,
        },
      };
    for (const [prefix, other] of placement.files)
      if (prefix !== namespace && other.annotators.has(name))
        return {
          reason: {
            kind: "annotator",
            annotator: name,
            environment: key,
            file: {
              environment: key,
              path: serverRulesPath(context.folder, prefix),
            },
            routed: false,
          },
        };
  }

  // The environment's fold reads a file at its policy's version, 2 unless
  // the policy states one.
  const errors = environmentLevelErrors(text, {
    version: asRecord(parsePolicyToml(placement.level)?.policy)?.version ?? 2,
    defaultName: context.defaultName,
  });
  if (errors.length > 0)
    return { reason: { kind: "refused", environment: key, errors } };

  // The rules read before the copy both now and then: a rule of the same
  // key among them is read first, and the copy's never is.
  const order = placement.orderWith(path);
  const at = order.indexOf(path);
  const dead = new Set([
    ...context.rootKeys,
    ...placement.levelKeys,
    ...order.slice(0, at).flatMap((each) => {
      const prefix = serverRulesNamespace(context.folder, each);
      return (
        (prefix === null ? undefined : placement.files.get(prefix))?.rules.map(
          ruleKey,
        ) ?? []
      );
    }),
  ]);
  const claimed = (rule: Rule, catchAll?: string) =>
    claimOf({
      rule,
      servers: environment.servers,
      aliases: environment.aliases,
      rootAliases: context.rootAliases,
      catchAll,
    });
  // The rules the copy overtakes: its own file's catch-all, which is written
  // out after every other rule of the file; the environment's files named
  // after it; the root's files read before the one that moves.
  const standing: Array<Claim & { label: string; file: RuleFile }> = [];
  const stand = (rule: Rule, file: RuleFile, catchAll?: string) => {
    const claim = claimed(rule, catchAll);
    if (claim) standing.push({ ...claim, label: labelOf(rule), file });
  };
  for (const rule of ownRead?.rules ?? [])
    if (
      rule.server === undefined &&
      typeof rule.name === "string" &&
      rule.name.split("(", 1)[0] === `${namespace}__*`
    )
      stand(rule, { environment: key, path }, namespace);
  for (const each of order.slice(at + 1)) {
    const prefix = serverRulesNamespace(context.folder, each);
    const read = prefix === null ? undefined : placement.files.get(prefix);
    for (const rule of read?.rules ?? [])
      stand(rule, { environment: key, path: each }, prefix ?? undefined);
  }
  for (const before of context.files.slice(0, params.index))
    for (const rule of before.rules)
      stand(
        rule,
        { environment: null, path: before.path },
        before.namespace ?? undefined,
      );

  for (const rule of added.rules) {
    if (dead.has(ruleKey(rule))) continue;
    const claim = claimed(rule, namespace);
    if (claim === null) continue;
    const earlier = standing.find((other) => claimsOverlap(other, claim));
    if (!earlier) continue;
    const theirs = earlier.servers === "all" ? null : earlier.servers;
    return {
      reason: {
        kind: "order",
        environment: key,
        server:
          (claim.servers === "all" ? [] : claim.servers).find(
            (server) => theirs === null || theirs.includes(server),
          ) ??
          theirs?.[0] ??
          "",
        tool: claim.tool ?? earlier.tool,
        after: earlier.label,
        file: earlier.file,
      },
    };
  }
  return { text };
}

/**
 * Why a root file cannot leave for the annotators it declares: a rule that
 * stays routes calls to one of them, in a policy that does not declare it
 * itself. One reason for each such annotator, at the first place found.
 */
function routedAnnotators(params: {
  file: ReadFile;
  /** The policy's own annotators, which stand ahead of a file's. */
  declared: ReadonlyMap<string, unknown>;
  /** The policy's own rules. */
  root: readonly Rule[];
  files: readonly ReadFile[];
  after: ReadonlyArray<{
    environment: Environment;
    level: string;
    files: ReadonlyMap<string, string>;
  }>;
  folder: string;
}): ServerFileKeptReason[] {
  const { file } = params;
  const routes = (rules: readonly Rule[], name: string) =>
    rules.some((rule) => rule.annotator === name);
  return [...file.annotators.keys()].flatMap((name) => {
    if (params.declared.has(name)) return [];
    const reason = (environment: string | null, at: RuleFile | null) => [
      {
        kind: "annotator" as const,
        annotator: name,
        environment,
        file: at,
        routed: true,
      },
    ];
    if (routes(params.root, name)) return reason(null, null);
    for (const other of params.files)
      if (other !== file && routes(other.rules, name))
        return reason(null, { environment: null, path: other.path });
    for (const { environment, level, files } of params.after) {
      const texts = [
        { at: null, read: readText(level) },
        ...[...files].map(([prefix, text]) => ({
          at: {
            environment: environment.key,
            path: serverRulesPath(params.folder, prefix),
          },
          read: readText(text),
        })),
      ];
      if (texts.some(({ read }) => read?.annotators.has(name))) continue;
      const routing = texts.find(({ read }) => routes(read?.rules ?? [], name));
      if (routing) return reason(environment.key, routing.at);
    }
    return [];
  });
}

/** Whether an include entry names files in the servers' folder: one of them, or a glob over it. */
function isOverFolder(entry: string, folder: string): boolean {
  if (serverRulesNamespace(folder, entry) !== null && !entry.includes("*"))
    return true;
  try {
    return parseIncludeGlob(entry)?.folder === folder;
  } catch {
    return false;
  }
}

/** The environment a reason is about, when it is about one. */
function environmentOf(reason: ServerFileKeptReason): string[] {
  return (reason.kind === "order" ||
    reason.kind === "refused" ||
    reason.kind === "annotator") &&
    reason.environment !== null
    ? [reason.environment]
    : [];
}

/** A text's rules and annotators; null when it does not parse. */
function readText(text: string): ReadText | null {
  const document = text.trim() === "" ? {} : parsePolicyToml(text);
  if (!document) return null;
  const policy = asRecord(document.policy);
  const tables = (value: unknown): Rule[] =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const table = asRecord(entry);
          return table ? [table] : [];
        })
      : [];
  const annotators = new Map<string, unknown>();
  for (const entry of tables(policy?.annotator))
    if (typeof entry.name === "string" && !annotators.has(entry.name))
      annotators.set(entry.name, entry);
  return { rules: tables(policy?.tool), annotators };
}
