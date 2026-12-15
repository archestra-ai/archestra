import { isDeepStrictEqual } from "node:util";
import { serverAliases } from "@/openappa/environment-identities";
import { levelNamespaces, levelTargets } from "@/openappa/environment-levels";
import {
  asRecord,
  governsServerTool,
  lastDeletionOf,
  namesServerGuardrails,
  parsePolicyToml,
  serverGuardrailsOf,
  serverToolGuardrails,
  serverToolGuardrailsAcross,
  serverToolOf,
  withRulesRemoved,
  withServerGuardrailsAdded,
  withServerGuardrailsCommentedOut,
  withServerGuardrailsRemoved,
  withServerGuardrailsRestored,
} from "@/openappa/policy-text";

/**
 * How an MCP server's Guardrails follow it across the policy's two levels.
 *
 * A server's guardrails are what reaches its tools in its environment: the
 * rules its environment's level holds for it, the root's rules written under
 * a name that stands for it there, and the batteries bound to it. What the
 * root holds is every environment's; what a level holds is its own. So a
 * change to one server is written in its environment's level, and the root
 * changes only when no server anywhere is left under a name.
 *
 * - A rename rewrites no rule. Each name that stood for the server in its
 *   environment gets one `[aliases.mcp]` line in that environment's level,
 *   which binds it to the server as it is called now.
 * - A clone gets a copy of the rules that reach its source, written under its
 *   own name in its own environment's level, and joins the batteries bound to
 *   its source. The root's rules that reach the clone by its name already are
 *   shared, not copied.
 * - A server moved to another environment takes the rules its old
 *   environment's level holds for it along, and stays bound to the root's
 *   names that stood for it.
 * - A deleted server's guardrails are commented out in its environment's
 *   level, and in the root once no server in any environment answers to the
 *   name they are written under.
 */

/** One `[aliases.mcp]` line of a level: the name, and the servers it stands for there. */
export type ServerBinding = { namespace: string; servers: string[] };

/** One environment's level and the tool prefixes of the servers in it. */
type EnvironmentServers = { level: string; servers: readonly string[] };

/**
 * The `[aliases.mcp]` lines a rename writes in the level of the server's
 * environment: one for each name rules are written under, or a battery is
 * bound by, that stood for the server there.
 */
export function renamedServerBindings(params: {
  root: string;
  level: string;
  from: string;
  to: string;
}): ServerBinding[] {
  const { from, to } = params;
  if (from === to) return [];
  return namesReaching({ ...params, prefix: from }).flatMap((name) =>
    // A name nothing is written under and no line binds holds nothing.
    name.bound || name.inLevel || name.inRoot
      ? [
          {
            namespace: name.namespace,
            servers: [
              ...new Set(
                name.targets.map((target) => (target === from ? to : target)),
              ),
            ],
          },
        ]
      : [],
  );
}

/**
 * The level of a clone's environment with its source's guardrails written in
 * for it, and the lines that bind it to its source's batteries. `conflict`
 * names an annotator the two levels declare each its own way.
 *
 * The rules the source's level holds for it are copied under the clone's
 * name, after the rules the clone's level holds already, with the annotators
 * they name; one named for the source (`<source>.<name>`) is the clone's own
 * under its name. The root's rules that reach the source and would not reach
 * the clone by its name are copied too (`rootRules: "copy"`), or bound to it
 * by a line (`"bind"`), which a move does: the server is the same one. With
 * `sparing`, a rule the clone's level holds already under the same key is not
 * written again: its own is read first every time.
 */
export function clonedServerLevel(params: {
  root: string;
  /** The level of the source's environment. */
  source: string;
  /** The level of the clone's environment: the same text when it is the source's. */
  target: string;
  from: string;
  to: string;
  rootRules: "copy" | "bind";
  sparing?: boolean;
}): { content: string; bindings: ServerBinding[] } | { conflict: string } {
  const { root, source, from, to } = params;
  const names = namesReaching({ root, level: source, prefix: from });
  const rootAliases = serverAliases(root);
  const targetAliases = serverAliases(params.target);
  const inTarget = (namespace: string) =>
    levelTargets({ namespace, level: targetAliases, root: rootAliases });
  const reachesClone = (namespace: string) => inTarget(namespace).includes(to);

  let content = params.target;
  const shared = names.filter(
    (name) => name.inRoot && !reachesClone(name.namespace),
  );
  for (const added of [
    {
      content: source,
      from: names.flatMap((name) => (name.inLevel ? [name.namespace] : [])),
      annotators: true,
    },
    {
      content: root,
      from:
        params.rootRules === "copy" ? shared.map((name) => name.namespace) : [],
      // The root's annotators are every level's to route to.
      annotators: false,
    },
  ]) {
    if (added.from.length === 0) continue;
    const copied = serverGuardrailsOf({ ...added, to });
    const written = withServerGuardrailsAdded({
      content,
      added:
        params.sparing && copied !== ""
          ? serverGuardrailsOf({
              content: copied,
              from: [to],
              to: null,
              annotators: added.annotators,
              unless: content,
            })
          : copied,
    });
    if ("conflict" in written) return written;
    content = written.content;
  }

  // A name that holds no rules of its own is a battery's: the clone joins it.
  const joined = [
    ...names.filter(
      (name) =>
        name.bound &&
        !name.inLevel &&
        !name.inRoot &&
        !reachesClone(name.namespace),
    ),
    ...(params.rootRules === "bind" ? shared : []),
  ];
  return {
    content,
    bindings: joined.map((name) => ({
      namespace: name.namespace,
      servers: [...new Set([...inTarget(name.namespace), to])],
    })),
  };
}

/**
 * Both levels after a server moved from one environment to the other: its
 * guardrails written in where it is now, and taken out of where it was.
 * `unfollowable` when the level it left is written in a way they could not be
 * taken out of.
 */
export function movedServerLevels(params: {
  root: string;
  source: string;
  target: string;
  prefix: string;
  /** Leaves out each rule the level it goes to holds already under the same key. */
  sparing?: boolean;
}):
  | { source: string; target: string; bindings: ServerBinding[] }
  | { conflict: string }
  | { unfollowable: true } {
  const { root, source, prefix } = params;
  const moved = clonedServerLevel({
    ...params,
    from: prefix,
    to: prefix,
    rootRules: "bind",
  });
  if ("conflict" in moved) return moved;
  const left = withoutServerGuardrails({ root, level: source, prefix });
  if (left === null) return { unfollowable: true };
  return { source: left, target: moved.content, bindings: moved.bindings };
}

/**
 * Both levels after a server moved to an environment whose level already
 * holds rules under its name, with the rules it brings standing in for
 * those: each rule the level holds for a tool the server brings other rules
 * for is taken out, and the server's are written in as `movedServerLevels`
 * writes them. A tool the level already holds the very rules for that the
 * server brings keeps them as they are written, where they are; so do the
 * server's other tools. Each of its calls is ruled as it was where it came
 * from. `unfollowable` when either level is written in a way its rules could
 * not be taken out of.
 */
export function movedServerLevelsReplacing(params: {
  root: string;
  source: string;
  target: string;
  prefix: string;
}):
  | { source: string; target: string; bindings: ServerBinding[] }
  | { conflict: string }
  | { unfollowable: true } {
  const { prefix } = params;
  // What the server brings, as it is written into a level that holds nothing.
  const brought = movedServerLevels({ ...params, target: "" });
  if ("conflict" in brought || "unfollowable" in brought) return brought;
  const cleared = withoutRulesBrought({
    content: params.target,
    tools: toolsGivingWay({
      pairs: [{ held: params.target, brought: brought.target }],
      prefix,
    }),
    prefix,
  });
  if (cleared === null) return { unfollowable: true };
  return movedServerLevels({ ...params, target: cleared, sparing: true });
}

/**
 * The tools of a server whose rules give way where it goes to the rules it
 * brings: each tool a text it brings holds a rule for, less each one the
 * texts those rules go into hold the same for already (see
 * `serverToolGuardrails`). There is nothing to put in place of those.
 */
export function toolsGivingWay(params: {
  /** Each text the server's rules go into, with the text that brings them. */
  pairs: ReadonlyArray<{ held: string | null; brought: string | null }>;
  prefix: string;
}): Set<string> {
  const { prefix } = params;
  const pairs = params.pairs.map((pair) => ({
    held: serverToolGuardrails({ content: pair.held, prefix }),
    brought: serverToolGuardrails({ content: pair.brought, prefix }),
  }));
  return new Set(
    pairs
      .flatMap((pair) => [...pair.brought.keys()])
      .filter((tool) =>
        pairs.some(
          (pair) =>
            !isDeepStrictEqual(pair.held.get(tool), pair.brought.get(tool)),
        ),
      ),
  );
}

/**
 * The texts a server's rules go into, without their rules for each tool
 * they rule another way than the texts that bring them, and whether that
 * takes out anything: whether they hold rules of their own for one of the
 * server's tools that it brings other rules for, so the move asks which
 * ones stand. Each side is read as a whole (see `serverToolGuardrailsAcross`):
 * the same rule written in the other file is the same rule, and an
 * annotator the held texts do not declare is read from the texts that bring
 * the rules, the policy they follow. Null when a text that would change is
 * written in a way its rules could not be taken out of.
 */
export function heldRulesGivingWay(params: {
  /** The texts the server's rules go into, in the order they are read there. */
  held: ReadonlyArray<string | null>;
  /** The texts that bring them, in the order they were read where it was. */
  brought: ReadonlyArray<string | null>;
  prefix: string;
}): { held: Array<string | null>; changed: boolean } | null {
  const { prefix } = params;
  const held = serverToolGuardrailsAcross({
    contents: params.held,
    declaring: params.brought,
    prefix,
  });
  const brought = serverToolGuardrailsAcross({
    contents: params.brought,
    prefix,
  });
  const tools = new Set(
    [...brought.keys()].filter(
      (tool) =>
        held.has(tool) && !isDeepStrictEqual(held.get(tool), brought.get(tool)),
    ),
  );
  if (tools.size === 0) return { held: [...params.held], changed: false };
  const cleared: Array<string | null> = [];
  for (const text of params.held) {
    if (text === null) {
      cleared.push(null);
      continue;
    }
    const without = withoutRulesBrought({ content: text, tools, prefix });
    if (without === null) return null;
    cleared.push(without);
  }
  return { held: cleared, changed: true };
}

/**
 * A text without its rules for these tools of the server: the rules it
 * brings stand in for those. Its rules for the server's other tools stay.
 * Null when it is written in a way they could not be taken out of.
 */
export function withoutRulesBrought(params: {
  content: string;
  /** The tools whose rules give way: see `toolsGivingWay`. */
  tools: ReadonlySet<string>;
  prefix: string;
}): string | null {
  const { content, prefix, tools } = params;
  return withRulesRemoved({
    content,
    rules: new Set(
      serverRules(content, prefix).flatMap(({ index, tool }) =>
        tools.has(tool) ? [index] : [],
      ),
    ),
  });
}

/**
 * The level of the environment a server left, without the guardrails it
 * held for that server; null when they are written in a way that cannot be
 * taken out.
 */
export function withoutServerGuardrails(params: {
  root: string;
  level: string;
  prefix: string;
}): string | null {
  return withServerGuardrailsRemoved({
    content: params.level,
    prefix: ownNames(params),
    annotators: true,
  });
}

/**
 * The names a server's guardrails are written under in the level of its
 * environment that are its alone: its tool prefix, and a name the level's
 * rules are written under, each while it stands for no other server there.
 * A name a line binds to another server too, or to another one instead, is
 * not: the rules under it are that server's as well.
 */
export function ownNames(params: {
  root: string;
  level: string;
  prefix: string;
}): string[] {
  return namesReaching(params).flatMap((name) =>
    (name.namespace === params.prefix || name.inLevel) &&
    name.targets.every((target) => target === params.prefix)
      ? [name.namespace]
      : [],
  );
}

/**
 * The names the root's guardrails for a deleted server are written under
 * that go with it: each name that stood for it, and now stands for no server
 * in any environment. `environments` are the ones left, each with its level
 * as the deletion leaves it and its servers without the deleted one.
 */
export function unreachedRootNames(params: {
  root: string;
  /** The level of the deleted server's environment, as it was. */
  level: string;
  prefix: string;
  environments: readonly EnvironmentServers[];
}): string[] {
  const rootAliases = serverAliases(params.root);
  const stands = (namespace: string) =>
    params.environments.some(({ level, servers }) =>
      levelTargets({
        namespace,
        level: serverAliases(level),
        root: rootAliases,
      }).some((target) => servers.includes(target)),
    );
  return [
    ...new Set([
      params.prefix,
      ...namesReaching(params).flatMap((name) =>
        name.inRoot ? [name.namespace] : [],
      ),
    ]),
  ].filter((namespace) => !stands(namespace));
}

/**
 * A level or the root with these names' guardrails commented out under
 * `note`. In a level, the annotators named `<name>.<annotator>` go with
 * them: they are that server's own there, as a move takes them along.
 */
export function withNamesCommentedOut(params: {
  content: string;
  names: readonly string[];
  note: string;
  level: boolean;
}): string | null {
  if (params.names.length === 0) return params.content;
  return withServerGuardrailsCommentedOut({
    content: params.content,
    prefix: params.names,
    note: params.note,
    annotators: params.level,
  });
}

/**
 * The root and a level with the guardrails back that a server's last
 * deletion commented out. A text that holds rules for the server's name
 * again stays as it is: those are the ones it runs under. Null for a text
 * that was changed since in a way that cannot be taken back.
 */
export function restoredServerGuardrails(params: {
  root: string;
  level: string;
  prefix: string;
  /** How the deletion's note names the server. */
  label: string;
}): { root: string | null; level: string | null } {
  const { label, prefix } = params;
  const deleted = lastDeletionOf({
    contents: [params.root, params.level],
    label,
  });
  const restored = (content: string) =>
    deleted === null || namesServerGuardrails({ content, prefix })
      ? content
      : withServerGuardrailsRestored({ content, label, deleted });
  return { root: restored(params.root), level: restored(params.level) };
}

/** One name that stands for a server in its environment. */
export type ReachingName = {
  namespace: string;
  /** What the name stands for there. */
  targets: readonly string[];
  /** Whether the environment's level, or the root, writes rules under it. */
  inLevel: boolean;
  inRoot: boolean;
  /** Whether an `[aliases.mcp]` line binds it, at either level. */
  bound: boolean;
};

/**
 * Every name that stands for the server with this tool prefix in the
 * environment whose level is given, and where rules are written under each:
 * what `clonedServerLevel` copies from, for a caller that writes the copies
 * somewhere else, such as an environment's folder in the policy repository.
 */
export function serverNamesReaching(params: {
  root: string;
  level: string;
  prefix: string;
}): ReachingName[] {
  return namesReaching(params);
}

/**
 * Whether a name is taken in one environment: the environment's level writes
 * rules under it or binds it, or, with `root`, the root does.
 */
export function nameHeld(params: {
  root: string | null;
  level: string;
  name: string;
}): boolean {
  return [params.level, ...(params.root === null ? [] : [params.root])].some(
    (content) =>
      namesServerGuardrails({ content, prefix: params.name }) ||
      serverAliases(content).has(params.name),
  );
}

/**
 * Whether rules written under a name reach another server in one
 * environment: a line binds the name there, and rules are written under it.
 * A new server of that name would run without the rules its name suggests.
 */
export function nameBoundElsewhere(params: {
  root: string;
  level: string;
  name: string;
}): boolean {
  const { root, level, name } = params;
  return (
    (serverAliases(level).has(name) || serverAliases(root).has(name)) &&
    (written(level, name) || written(root, name))
  );
}

// ===

/**
 * Every name that stands for the server with this tool prefix in the
 * environment whose level is given: its own, and each one a line binds to
 * it, the level's line standing ahead of the root's.
 */
function namesReaching(params: {
  root: string;
  level: string;
  prefix: string;
}): ReachingName[] {
  const { root, level, prefix } = params;
  const rootAliases = serverAliases(root);
  const levelAliases = serverAliases(level);
  return [
    ...new Set([
      prefix,
      ...levelNamespaces(root),
      ...levelNamespaces(level),
      ...rootAliases.keys(),
      ...levelAliases.keys(),
    ]),
  ].flatMap((namespace) => {
    const targets = levelTargets({
      namespace,
      level: levelAliases,
      root: rootAliases,
    });
    return targets.includes(prefix)
      ? [
          {
            namespace,
            targets,
            inLevel: written(level, namespace),
            inRoot: written(root, namespace),
            bound: levelAliases.has(namespace) || rootAliases.has(namespace),
          },
        ]
      : [];
  });
}

/** Whether a text writes rules, or lists tools, under a name. */
function written(content: string, name: string): boolean {
  return namesServerGuardrails({ content, prefix: name, aliasTargets: false });
}

/**
 * A text's `[[policy.tool]]` rules written under a server's own name, each
 * by its place among them and the tool it names.
 */
function serverRules(
  content: string,
  prefix: string,
): Array<{ index: number; tool: string }> {
  const entries = asRecord(parsePolicyToml(content)?.policy)?.tool;
  return (Array.isArray(entries) ? entries : []).flatMap((entry, index) => {
    const rule = asRecord(entry);
    const tool =
      rule && governsServerTool(prefix, rule) ? serverToolOf(rule) : null;
    return tool === null ? [] : [{ index, tool }];
  });
}
