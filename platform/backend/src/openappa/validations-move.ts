import { serverAliases } from "@/openappa/environment-identities";
import { asRecord, parsePolicyToml } from "@/openappa/policy-text";
import { claimOf, claimsOverlap } from "@/openappa/root-rules-move";

/**
 * Taking the built-in environment's validations along when a server's rules
 * move into the other environments' own policies.
 *
 * A validation kept outside every other environment's folder is the built-in
 * environment's: it is checked there alone, against the policy itself, the
 * root here. When a move copies a server's rules into an environment, each
 * of those validations that calls that server is copied into the
 * environment's own validations under the same file name, so the people who
 * now keep the rules keep the checks of them too. An environment that holds
 * a validation of that name already keeps its own.
 *
 * The built-in environment's file leaves in the same change once the rules
 * it checks left the root: every call it makes is a call to another
 * environment's MCP server that the built-in environment has none of, every
 * environment that has a server it calls holds the same validation, byte for
 * byte, under its name, and the root keeps no rule that could rule one of
 * its calls. Until then it stays and is checked as before, so a move never
 * leaves a call unchecked that was checked before it: an environment's own
 * validation of the same name, saying something else, does not stand in for
 * it.
 */

/** One environment with validations of its own, as the move reads it. */
export type ValidationsMoveEnvironment = {
  /** Its key: its id. The built-in environment is not one of these. */
  key: string;
  /** Its own policy's text once the rules are in. */
  level: string;
  /** The tool prefixes of its live MCP servers that composition tells apart. */
  servers: readonly string[];
  /** The validations it holds now: each one's text, by file name. */
  held: ReadonlyMap<string, string>;
  /**
   * Whether a validation of this name, copied into its folder, would be
   * read there: a path can be too long to be. Every copy is, when absent.
   */
  holds?: (name: string) => boolean;
};

/** Why a validation of the built-in environment stays where it is. */
export type ValidationKeptReason =
  /**
   * It also makes these calls, which the policy itself rules: of no MCP
   * server of another environment, or of one the built-in environment holds.
   */
  | { kind: "other_calls"; calls: string[] }
  /** These environments have a server it calls and hold no validation of its name. */
  | { kind: "uncopied"; environments: string[] }
  /** These environments hold another validation under its name, which stays theirs. */
  | { kind: "different"; environments: string[] }
  /** A copy in these environments' folders would not be read: its path would be too long. */
  | { kind: "unreadable_copy"; environments: string[] }
  /** The root keeps this rule, which could rule its call of this server's tool. */
  | { kind: "root_rule"; server: string; tool: string; rule: string }
  /** Another of the built-in environment's validations has its file name and says something else: that one is copied. */
  | { kind: "same_name"; path: string };

/** What becomes of one of the built-in environment's validations. */
export type MovedValidation = {
  path: string;
  /** Its file name, which its copies keep. */
  name: string;
  /** The environments that get a copy of it, by key. */
  copiedTo: string[];
  /** Why it stays; empty when it leaves. */
  kept: ValidationKeptReason[];
};

/** The validations a move copies and removes. */
export type ValidationsMove = {
  /** Each environment's new validations, by key, then by file name. */
  copies: Map<string, Map<string, string>>;
  /** The built-in environment's validations that leave, by path. */
  removed: string[];
  /** Each of the built-in environment's validations the move concerns. */
  validations: MovedValidation[];
  /**
   * How many files the collection would hold with the copies, when that is
   * more than it may: then nothing is copied and nothing leaves.
   */
  overLimit: { files: number; bytes: number } | null;
};

/** How many validations one collection holds, and their size together. */
export const VALIDATIONS_MAX_FILES = 32;
export const VALIDATIONS_MAX_BYTES = 512 * 1024;

/**
 * The validations that go along with a move of servers' rules: see the
 * module comment.
 */
export function plannedValidationsMove(params: {
  /** The built-in environment's validations, each by its path. */
  validations: ReadonlyArray<{ path: string; content: string }>;
  /**
   * Every environment with validations of its own, those the move leaves
   * alone too. The built-in one is not among them.
   */
  environments: readonly ValidationsMoveEnvironment[];
  /** The tool prefixes of the built-in environment's live MCP servers. */
  defaultServers?: readonly string[];
  /** The servers whose rules the move copies, each by its environment's key and its tool prefix. */
  carried: ReadonlyArray<{ key: string; prefix: string }>;
  /** The policy's text once the move is in. */
  root: string;
  /** Each file the root still folds in then: its text, and the tool prefix a server file is named for. */
  rootFiles: ReadonlyArray<{ text: string; namespace: string | null }>;
  /** How many files the whole collection holds now, and their size. */
  collection: { files: number; bytes: number };
}): ValidationsMove {
  const empty: ValidationsMove = {
    copies: new Map(),
    removed: [],
    validations: [],
    overLimit: null,
  };
  if (params.carried.length === 0 || params.validations.length === 0)
    return empty;
  const told = new Set(
    params.environments.flatMap((environment) => environment.servers),
  );
  const defaultServers = new Set(params.defaultServers ?? []);
  const rootAliases = serverAliases(params.root);
  const rootRules = [
    ...rulesOf(params.root).map((rule) => ({ rule, catchAll: undefined })),
    ...params.rootFiles.flatMap((file) =>
      rulesOf(file.text).map((rule) => ({
        rule,
        catchAll: file.namespace ?? undefined,
      })),
    ),
  ];
  const holding = new Map(
    params.environments.map((environment) => [
      environment.key,
      new Map(environment.held),
    ]),
  );
  const copies = new Map<string, Map<string, string>>();
  // The file copied under each name: of two of one name that say different
  // things, the first by path.
  const went = new Map<string, { path: string; content: string }>();
  const planned: Array<MovedValidation & { content: string }> = [];
  for (const file of [...params.validations].sort((a, b) =>
    a.path.localeCompare(b.path),
  )) {
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    const calls = traceCalls(file.content);
    const servers = new Set(
      (calls ?? []).flatMap((call) => {
        const mcp = mcpCall(call);
        return mcp ? [mcp.prefix] : [];
      }),
    );
    const into = params.environments.filter((environment) =>
      params.carried.some(
        (pair) =>
          pair.key === environment.key &&
          servers.has(pair.prefix) &&
          environment.servers.includes(pair.prefix),
      ),
    );
    if (into.length === 0) continue;
    const first = went.get(name);
    if (first !== undefined && first.content !== file.content) {
      planned.push({
        path: file.path,
        name,
        content: file.content,
        copiedTo: [],
        kept: [{ kind: "same_name", path: first.path }],
      });
      continue;
    }
    if (first === undefined) went.set(name, file);
    const copiedTo: string[] = [];
    const unreadable: string[] = [];
    for (const environment of into) {
      const held = holding.get(environment.key) as Map<string, string>;
      if (held.has(name)) continue;
      if (environment.holds && !environment.holds(name)) {
        unreadable.push(environment.key);
        continue;
      }
      held.set(name, file.content);
      const texts = copies.get(environment.key) ?? new Map<string, string>();
      texts.set(name, file.content);
      copies.set(environment.key, texts);
      copiedTo.push(environment.key);
    }
    const kept: ValidationKeptReason[] = [];
    // The built-in environment's own server's call is checked where the
    // validation is, whoever else has a server of that name.
    const other = (calls ?? []).filter((call) => {
      const mcp = mcpCall(call);
      return !mcp || !told.has(mcp.prefix) || defaultServers.has(mcp.prefix);
    });
    if (other.length > 0)
      kept.push({ kind: "other_calls", calls: [...new Set(other)] });
    const having = params.environments.filter((environment) =>
      environment.servers.some((server) => servers.has(server)),
    );
    const heldIn = (environment: ValidationsMoveEnvironment) =>
      holding.get(environment.key)?.get(name);
    const uncopied = having
      .filter(
        (environment) =>
          heldIn(environment) === undefined &&
          !unreadable.includes(environment.key),
      )
      .map((environment) => environment.key);
    if (uncopied.length > 0)
      kept.push({ kind: "uncopied", environments: uncopied });
    if (unreadable.length > 0)
      kept.push({ kind: "unreadable_copy", environments: unreadable });
    // Its own validation of that name, saying something else, is no copy.
    const different = having
      .filter((environment) => {
        const held = heldIn(environment);
        return held !== undefined && held !== file.content;
      })
      .map((environment) => environment.key);
    if (different.length > 0)
      kept.push({ kind: "different", environments: different });
    // A call that stays for another reason above is not named twice.
    const ruled = rootRuleFor({
      calls: (calls ?? []).filter((call) => !other.includes(call)),
      rootRules,
      rootAliases,
    });
    if (ruled) kept.push(ruled);
    planned.push({
      path: file.path,
      name,
      content: file.content,
      copiedTo,
      kept,
    });
  }
  if (planned.length === 0) return empty;
  const removed = planned.filter((file) => file.kept.length === 0);
  const size = (text: string) => Buffer.byteLength(text);
  const copied = [...copies.values()].flatMap((texts) => [...texts.values()]);
  const files = params.collection.files + copied.length - removed.length;
  const bytes =
    params.collection.bytes +
    copied.reduce((sum, text) => sum + size(text), 0) -
    removed.reduce((sum, file) => sum + size(file.content), 0);
  const validations = planned.map(({ content: _content, ...file }) => file);
  // Only a copy can take the collection over its limits: with none, the
  // files that leave make it smaller.
  if (
    copied.length > 0 &&
    (files > VALIDATIONS_MAX_FILES || bytes > VALIDATIONS_MAX_BYTES)
  )
    return {
      copies: new Map(),
      removed: [],
      validations: validations.map((file) => ({ ...file, copiedTo: [] })),
      overLimit: { files, bytes },
    };
  return {
    copies,
    removed: removed.map((file) => file.path),
    validations,
    overLimit: null,
  };
}

/**
 * The calls a validation proposes, each by the name it is written under, in
 * order: read line by line as the trace parser reads them. Null for a text
 * laid out as no validation is.
 *
 * @public — exported for testability
 */
export function traceCalls(content: string): string[] | null {
  const calls: string[] = [];
  let state: "outside" | "block" | "after" = "outside";
  for (const raw of content.split("\n")) {
    const line = trimmed(raw);
    if (line === "" || line.startsWith("#")) continue;
    if (state === "block") {
      if (line === "}") state = "after";
      continue;
    }
    if (state === "after" && line.split(WHITE_SPACE, 1)[0] === "expect") {
      state = "outside";
      continue;
    }
    const brace = line.indexOf("{");
    if (brace < 0) return null;
    calls.push(trimmed(line.slice(0, brace)));
    const rest = trimmed(line.slice(brace + 1));
    if (rest === "") state = "block";
    else if (rest === "}") state = "after";
    else return null;
  }
  return state === "block" ? null : calls;
}

// ===

/** The server and tool a call names, when it is an MCP server's. */
function mcpCall(call: string): { prefix: string; tool: string } | null {
  const named = /^mcp\/([^/]+)\/([^/]+)$/.exec(call);
  return named
    ? { prefix: named[1] as string, tool: named[2] as string }
    : null;
}

/**
 * The first root rule that could rule one of the calls as the root itself
 * reads them, under their plain names: how the validation, which is the
 * built-in environment's, is checked.
 */
function rootRuleFor(params: {
  calls: readonly string[];
  rootRules: ReadonlyArray<{
    rule: Record<string, unknown>;
    catchAll: string | undefined;
  }>;
  rootAliases: ReadonlyMap<string, readonly string[]>;
}): Extract<ValidationKeptReason, { kind: "root_rule" }> | null {
  const called = params.calls.flatMap((call) => mcpCall(call) ?? []);
  const servers = [...new Set(called.map((mcp) => mcp.prefix))];
  for (const { rule, catchAll } of params.rootRules) {
    const claim = claimOf({
      rule,
      servers,
      aliases: NO_ALIASES,
      rootAliases: params.rootAliases,
      catchAll,
    });
    if (claim === null) continue;
    for (const mcp of called)
      if (claimsOverlap(claim, { servers: [mcp.prefix], tool: mcp.tool }))
        return {
          kind: "root_rule",
          server: mcp.prefix,
          tool: mcp.tool,
          rule: typeof rule.name === "string" ? rule.name : "",
        };
  }
  return null;
}

/** The root is read through its own `[aliases.mcp]` lines alone. */
const NO_ALIASES: ReadonlyMap<string, readonly string[]> = new Map();

/** A text's `[[policy.tool]]` entries; none for a text that cannot be read. */
function rulesOf(text: string): Array<Record<string, unknown>> {
  const entries = asRecord(parsePolicyToml(text)?.policy)?.tool;
  return Array.isArray(entries)
    ? entries.flatMap((entry) => {
        const rule = asRecord(entry);
        return rule ? [rule] : [];
      })
    : [];
}

/** A line without the white space the trace parser trims from both ends. */
function trimmed(text: string): string {
  return text.replace(TRIM, "");
}

/** Unicode's white space, which is not quite what `\s` matches. */
const SPACE =
  "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "g");
const WHITE_SPACE = new RegExp(`[${SPACE}]+`);
