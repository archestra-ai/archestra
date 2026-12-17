import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseFullToolName } from "@archestra/shared";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

/**
 * Reading policy TOML for the views that show it: the parser keeps no
 * positions, so lines are found by scanning the text for headers and keys.
 */

/** One `[[policy.tool]]` entry, as far as the views read it. */
export type ToolEntry = {
  name: string;
  delta: unknown;
  forwards: unknown;
  requires: unknown;
  annotator: unknown;
  tags: string[];
  excludes: string[];
};

/** The parsed document, or null when the text is not valid TOML. */
export function parsePolicyToml(text: string): Record<string, unknown> | null {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Every `[[policy.tool]]` entry with a string name, in text order. */
export function toolEntries(text: string): ToolEntry[] {
  const policy = asRecord(parsePolicyToml(text)?.policy);
  const tools = Array.isArray(policy?.tool) ? policy.tool : [];
  return tools.flatMap((tool) => {
    const entry = asRecord(tool);
    return entry && typeof entry.name === "string"
      ? [
          {
            name: entry.name,
            delta: entry.delta,
            forwards: entry.forwards,
            requires: entry.requires,
            annotator: entry.annotator,
            tags: stringList(entry.tags),
            excludes: stringList(entry.excludes),
          },
        ]
      : [];
  });
}

/**
 * Names of annotators declared with `builtin = "archestra"` in `text`, read
 * from both `[[policy.annotator]]` and `[externals.annotators.<name>]`.
 */
export function archestraBuiltinAnnotators(text: string): ReadonlySet<string> {
  const document = parsePolicyToml(text);
  const names = new Set<string>();
  const policy = asRecord(document?.policy);
  const annotators = Array.isArray(policy?.annotator) ? policy.annotator : [];
  for (const item of annotators) {
    const entry = asRecord(item);
    if (
      entry &&
      typeof entry.name === "string" &&
      entry.builtin === "archestra"
    ) {
      names.add(entry.name);
    }
  }
  const externalAnnotators = asRecord(
    asRecord(document?.externals)?.annotators,
  );
  if (externalAnnotators) {
    for (const [name, value] of Object.entries(externalAnnotators)) {
      if (asRecord(value)?.builtin === "archestra") {
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * The 1-based line of every `[[policy.tool]]` header. The n-th header is the
 * n-th entry's line whenever every entry is written as a header.
 */
export function toolHeaderLines(text: string): number[] {
  return arrayHeaderLines(text, ["policy", "tool"]);
}

/** The 1-based line of every `[[a.b]]` array-of-tables header for `path`. */
export function arrayHeaderLines(text: string, path: string[]): number[] {
  return text
    .split("\n")
    .flatMap((line, index) =>
      sameKeyPath(ARRAY_HEADER.exec(line)?.[1], path) ? [index + 1] : [],
    );
}

/** The 1-based line of the `[a.b.c]` table header, or null. */
export function tableHeaderLine(text: string, path: string[]): number | null {
  const index = text
    .split("\n")
    .findIndex((line) => sameKeyPath(TABLE_HEADER.exec(line)?.[1], path));
  return index === -1 ? null : index + 1;
}

/**
 * The 1-based line of the first line inside the `[table]` header that
 * satisfies `matches`, or null. Lines of a multi-line value are scanned too.
 */
export function lineInTable(params: {
  text: string;
  table: string[];
  matches: (line: string) => boolean;
}): number | null {
  const lines = params.text.split("\n");
  let inside = false;
  for (const [index, line] of lines.entries()) {
    const header = TABLE_HEADER.exec(line) ?? ARRAY_HEADER.exec(line);
    if (header) {
      inside = sameKeyPath(header[1], params.table);
      continue;
    }
    if (inside && params.matches(line)) return index + 1;
  }
  return null;
}

/** Whether a line assigns the bare or quoted key `key`. */
export function assignsKey(line: string, key: string): boolean {
  const match = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/.exec(line);
  return match !== null && unquote(match[1]) === key;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// =============================================================================
// Repository includes
// =============================================================================

/**
 * Repository includes: policy files that live beside `appa.toml` in the Git
 * sync repository and that the root names in its `include` list, such as
 * `include = ["mcp/*.toml"]`.
 *
 * Batteries are the include entries OpenAPPA's own composer answers. A
 * repository include is the host's: before composing, the host folds each
 * file's rules into the root, after the root's own and in include order, so
 * the root's rules for a tool still win and every battery comes after. A file
 * may set only what an OpenAPPA include may set: `[[policy.tool]]`,
 * `[[policy.annotator]]`, `[[policy.authority]]`, `[[policy.sanitizer]]`, and
 * the `confined_results` of tools it declares under `[policy.deployment]`.
 *
 * `mcp/<prefix>.toml` is one MCP server's own rules file, and `mcp/*.toml`
 * includes every one the commit holds, so a server's first file needs no line
 * of its own in `appa.toml`. Whatever review merged it, such a file reaches
 * only its own server: rules for that server's tools, annotators under its
 * name that no included battery declares too, and none of the helpers that
 * serve every call. The files cannot
 * overlap, so their order does not matter. `<prefix>__*` is the server's own
 * catch-all: the host writes it out as one rule for each of the server's tools
 * the file has no rule of its own for, after the file's other rules. Neither
 * `mcp/*.toml` nor the catch-all is OpenAPPA's own: only the host reads them.
 *
 * A file is named for the rules namespace it writes under. `<prefix>` names
 * every environment's server of that name. `<prefix>.<environment key>`
 * names one environment's alone (`mcp/payments_api.launch.toml`, rules for
 * `payments_api.launch__<tool>`): composition checks those first, so they
 * win over the shared file's for that environment's server (see
 * `environment-identities.ts`).
 *
 * Archestra stores none of these files. They are read from the repository at
 * the commit Git sync accepted, so who may change one, and how, is the
 * repository's to decide: its pull requests and the policy check on them.
 */

/** The `[policy]` arrays an included file may add to. */
const INCLUDABLE = ["tool", "annotator", "authority", "sanitizer"] as const;

type Includable = (typeof INCLUDABLE)[number];

/**
 * The folder of the MCP servers' own rules files, beside `appa.toml`, unless
 * the Git sync source names another: its self-service folder.
 */
const DEFAULT_SERVER_RULES_FOLDER = "mcp";

/**
 * The include entry for every server rules file the commit holds: a folder
 * glob, as OpenAPPA 0.41 reads one, over the servers' folder.
 */
export function serverRulesInclude(folder: string): string {
  return `${folder}/*.toml`;
}

/**
 * Whether `folder` may hold the servers' files: a folder beside the policy
 * file, outside `batteries/`, with no `.` or `..` segment and no `*`.
 */
export function isServerRulesFolder(folder: string): boolean {
  return folder !== "" && REPOSITORY_FOLDER.test(`${folder}/`);
}

/** The folder of a self-service source, or the default for one without. */
export function serverRulesFolderOf(
  source: { selfServiceDirectory?: string | null } | null | undefined,
): string {
  return source?.selfServiceDirectory || DEFAULT_SERVER_RULES_FOLDER;
}

/**
 * An include entry that names every matching file in one folder, as OpenAPPA
 * reads one: only the file name holds `*`, which matches any run of
 * characters, and it ends in `.toml`. The matching files load at the entry's
 * position in name order, as if `include` listed each; a hidden file does
 * not match, nor does a file another entry names on its own, and two such
 * entries cannot match the same file. Null for an entry without `*`.
 * Throws for a glob OpenAPPA would refuse, naming why.
 */
export function parseIncludeGlob(
  entry: string,
): { folder: string; pattern: string } | null {
  if (!entry.includes("*")) return null;
  const slash = entry.lastIndexOf("/");
  const folder = slash < 0 ? "" : entry.slice(0, slash);
  const pattern = entry.slice(slash + 1);
  const refuse = (reason: string) => {
    throw new Error(
      `include: ${JSON.stringify(entry)} is not a valid glob: ${reason}`,
    );
  };
  if (folder.includes("*")) refuse("only the file name may hold `*`");
  if (!pattern.endsWith(".toml")) refuse("the file name must end in `.toml`");
  if (folder !== "" && !REPOSITORY_FOLDER.test(`${folder}/`))
    refuse(
      "the folder must be a folder beside the policy file, outside batteries/, with no `.` or `..` segment",
    );
  if (!GLOB_FILE_NAME.test(pattern))
    refuse("the file name holds a character a policy file name cannot");
  return { folder, pattern };
}

/** A folder segment list as a repository include may name, with its trailing slash. */
const REPOSITORY_FOLDER =
  /^(?!batteries\/)(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*$/;

/** A glob's file name: the characters a policy file name may hold, and `*`. */
const GLOB_FILE_NAME = /^[A-Za-z0-9_*-][A-Za-z0-9_.*-]*\.toml$/;

/**
 * Whether `name` matches a glob's file name, where `*` matches any run of
 * characters, including none, and every other character matches itself.
 */
export function globFileNameMatches(pattern: string, name: string): boolean {
  if (name.startsWith(".")) return false;
  const parts = pattern.split("*");
  const first = parts.shift() ?? "";
  if (!name.startsWith(first)) return false;
  let rest = name.slice(first.length);
  const last = parts.pop();
  if (last === undefined) return rest === "";
  for (const part of parts) {
    const at = rest.indexOf(part);
    if (at < 0) return false;
    rest = rest.slice(at + part.length);
  }
  return rest.length >= last.length && rest.endsWith(last);
}

/** Whether a glob entry names this file: same folder, matching name. */
function globNames(entry: string, path: string): boolean {
  let glob: ReturnType<typeof parseIncludeGlob>;
  try {
    glob = parseIncludeGlob(entry);
  } catch {
    return false;
  }
  if (!glob) return false;
  const slash = path.lastIndexOf("/");
  const folder = slash < 0 ? "" : path.slice(0, slash);
  return (
    folder === glob.folder &&
    globFileNameMatches(glob.pattern, path.slice(slash + 1))
  );
}

/**
 * The rules namespace a server rules file in `folder` is named for, read from
 * a policy-relative path, `<folder>/<namespace>.toml`: a tool prefix, or
 * `<prefix>.<environment key>` for one environment's server. Null for
 * another path, a hidden file, or a file deeper down.
 */
export function serverRulesNamespace(
  folder: string,
  path: string,
): string | null {
  if (!path.startsWith(`${folder}/`)) return null;
  const name = path.slice(folder.length + 1);
  if (!name.endsWith(".toml") || name.startsWith(".") || name.includes("/"))
    return null;
  const namespace = name.slice(0, -".toml".length);
  return namespace === "" ? null : namespace;
}

/** A tool prefix as Archestra writes one: a slugified server name. */
const SERVER_PREFIX = /^[a-z0-9_-]+$/;

/**
 * A rules namespace a server file may be named for: a tool prefix, alone or
 * followed by an environment's key.
 */
const SERVER_NAMESPACE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)?$/;

/** Whether a server rules file may be named for this namespace. */
export function isServerRulesNamespace(namespace: string): boolean {
  return SERVER_NAMESPACE.test(namespace) && !namespace.includes("__");
}

/** Pull request branches this deployment opens for a server's rules. */
const SERVER_RULES_BRANCH = "archestra/openappa-server-";

/**
 * The branch of the pull request this deployment opens to include the
 * servers' folder in the policy file, for MCP Guardrails Self-Service.
 */
export const SELF_SERVICE_INCLUDE_BRANCH = "archestra/openappa-self-service";

/**
 * A repository-relative `.toml` path outside `batteries/`, with no `.` or
 * `..` segment, which the segment pattern rules out by refusing a leading dot.
 */
const REPOSITORY_INCLUDE =
  /^(?!batteries\/)(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.toml$/;

/** A quick test that a text could name one, so most texts skip the parse. */
const MAY_NAME_REPOSITORY_INCLUDE = /["'](?!batteries\/)[^"'\n]*\.toml["']/;

/** The most repository files one root may fold in, every server's counted. */
export const MAX_REPOSITORY_FILES = 512;

/**
 * Whether an `include` entry names a file in the policy repository, or every
 * matching file in one of its folders.
 */
export function isRepositoryInclude(entry: string): boolean {
  if (REPOSITORY_INCLUDE.test(entry)) return true;
  try {
    return parseIncludeGlob(entry) !== null;
  } catch {
    return false;
  }
}

/** The file an MCP server's rules are kept in, by the namespace they are written under. */
export function serverRulesPath(folder: string, namespace: string): string {
  return `${folder}/${namespace}.toml`;
}

/** Whether a policy-relative path is a server rules file `<folder>/*.toml` takes in. */
export function isServerRulesFile(folder: string, path: string): boolean {
  return serverRulesNamespace(folder, path) !== null;
}

/** The branch of a pull request this deployment opens for one server's rules. */
export function serverRulesBranch(toolPrefix: string, suffix: string): string {
  return `${SERVER_RULES_BRANCH}${toolPrefix}-${suffix}`;
}

/**
 * Whether a branch is one this deployment opened for a server's rules: for
 * the server with this tool prefix, or for any server when none is given.
 */
export function isServerRulesBranch(
  branch: string,
  toolPrefix?: string,
): boolean {
  if (!branch.startsWith(SERVER_RULES_BRANCH)) return false;
  const named = /^(.+)-[0-9a-f]{8}$/.exec(
    branch.slice(SERVER_RULES_BRANCH.length),
  )?.[1];
  if (named === undefined) return false;
  return toolPrefix === undefined
    ? SERVER_PREFIX.test(named)
    : named === toolPrefix;
}

/**
 * Pull request branches this deployment opens to carry a server's guardrails
 * over to its clone or its new name.
 */
const CARRY_OVER_BRANCH = "archestra/openappa-carry-over-";

/** The branch of a pull request that carries guardrails over to `toolPrefix`. */
export function carryOverBranch(toolPrefix: string, suffix: string): string {
  return `${CARRY_OVER_BRANCH}${toolPrefix}-${suffix}`;
}

/** Whether a branch is one this deployment opened to carry guardrails over. */
export function isCarryOverBranch(branch: string): boolean {
  return (
    branch.startsWith(CARRY_OVER_BRANCH) &&
    /^[a-z0-9_-]+-[0-9a-f]{8}$/.test(branch.slice(CARRY_OVER_BRANCH.length))
  );
}

/**
 * The branch of a pull request this deployment opens for a policy or
 * validation change from the APPA Keeper or Settings: a fixed prefix and a
 * random UUID, so no other branch Archestra opens matches it.
 */
export function policyChangeBranch(id: string): string {
  return `${POLICY_CHANGE_BRANCH}${id}`;
}

/** Whether a branch is one this deployment opened for a policy or validation change. */
export function isPolicyChangeBranch(branch: string): boolean {
  return (
    branch.startsWith(POLICY_CHANGE_BRANCH) &&
    UUID.test(branch.slice(POLICY_CHANGE_BRANCH.length))
  );
}

/** Pull request branches this deployment opens for a policy or validation change. */
const POLICY_CHANGE_BRANCH = "archestra/openappa-";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The root with `entry` added to its `include` list, through OpenAPPA's own
 * editor so the rest of the text keeps its shape; throws what it refuses.
 */
export async function withIncludeEntry(
  root: string,
  entry: string,
): Promise<string> {
  // A multi-line list gets the entry as a line of its own, as a person would
  // write it; OpenAPPA's editor appends it on the last entry's line.
  const lined = withIncludeLine(root, entry);
  if (lined !== null) return lined;
  const native = await import("@archestra/openappa-rs");
  const edited = await native.editOpenappaPolicy(root, [
    { kind: "addInclude", entry },
  ]);
  if (edited.content === undefined || edited.content === null)
    throw new Error(edited.errors.join("\n"));
  return edited.content;
}

/**
 * A policy text without `entry` in its `include` list, through OpenAPPA's own
 * editor; the text as it is when it does not hold the entry.
 */
export async function withoutIncludeEntry(
  content: string,
  entry: string,
): Promise<string> {
  const native = await import("@archestra/openappa-rs");
  const edited = await native.editOpenappaPolicy(content, [
    { kind: "removeInclude", entry },
  ]);
  if (edited.content === undefined || edited.content === null)
    throw new Error(edited.errors.join("\n"));
  return edited.content;
}

/**
 * The root with `<folder>/*.toml` in its include list. A narrower glob over
 * the same folder, such as `mcp/a*.toml`, is replaced rather than joined:
 * OpenAPPA refuses a file two globs match, so the two could not stand
 * together once such a file exists. Two such entries are refused; that root
 * takes a person's edit.
 */
export async function withServerRulesFolderIncluded(
  root: string,
  folder: string,
): Promise<string> {
  const entry = serverRulesInclude(folder);
  const narrower = narrowerFolderGlobs(root, folder);
  if (narrower.length === 0) return withIncludeEntry(root, entry);
  const [only] = narrower;
  if (narrower.length === 1 && only !== undefined) {
    for (const literal of [JSON.stringify(only), `'${only}'`]) {
      if (root.split(literal).length !== 2) continue;
      const edited = root.replace(literal, JSON.stringify(entry));
      if (
        repositoryIncludePaths(edited).includes(entry) &&
        narrowerFolderGlobs(edited, folder).length === 0
      )
        return edited;
    }
  }
  throw new Error(
    `the policy already includes ${narrower
      .map((item) => JSON.stringify(item))
      .join(
        " and ",
      )}, which takes in only some of the files in ${folder}/; replace it with ${JSON.stringify(entry)} first`,
  );
}

/** The glob entries over `folder` other than its whole glob, `<folder>/*.toml`. */
function narrowerFolderGlobs(root: string, folder: string): string[] {
  const whole = serverRulesInclude(folder);
  return repositoryIncludePaths(root).filter((item) => {
    if (item === whole) return false;
    try {
      return parseIncludeGlob(item)?.folder === folder;
    } catch {
      return false;
    }
  });
}

/**
 * `entry` added as its own line at the end of a multi-line `include` list,
 * indented like the entry before it, or null when the root has no such list
 * or the edit did not read back as expected.
 */
function withIncludeLine(root: string, entry: string): string | null {
  const open = /^[ \t]*include[ \t]*=[ \t]*\[[ \t]*(?:#[^\n]*)?\n/m.exec(root);
  if (!open) return null;
  const start = open.index + open[0].length;
  const close = /^[ \t]*\]/m.exec(root.slice(start));
  if (!close) return null;
  const body = root.slice(start, start + close.index);
  const lines = body.split("\n");
  // The last entry line decides the indent and whether a comma is due.
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i]?.trim() ?? "";
    if (text !== "" && !text.startsWith("#")) {
      last = i;
      break;
    }
  }
  const indent =
    last < 0 ? "  " : (/^[ \t]*/.exec(lines[last] ?? "")?.[0] ?? "");
  if (last >= 0) {
    const line = lines[last] as string;
    const code = line.split("#")[0] as string;
    if (!/,\s*$/.test(code))
      lines[last] = line.replace(code, `${code.trimEnd()},`);
  }
  lines.splice(last + 1, 0, `${indent}${JSON.stringify(entry)},`);
  const edited =
    root.slice(0, start) + lines.join("\n") + root.slice(start + close.index);
  const include = parsePolicyToml(edited)?.include;
  return Array.isArray(include) && include.includes(entry) ? edited : null;
}

/**
 * Whether the root folds in every file of the servers' folder through the
 * one glob entry over it, `<folder>/*.toml`. A narrower entry, one file by
 * name or `mcp/a*.toml`, does not count: a server outside it would still
 * need a root change.
 */
export function includesServerRulesFolder(
  content: string,
  folder: string,
): boolean {
  return repositoryIncludePaths(content).includes(serverRulesInclude(folder));
}

/** The repository include entries a root document lists, in its order. */
export function repositoryIncludePaths(content: string): string[] {
  if (!MAY_NAME_REPOSITORY_INCLUDE.test(content)) return [];
  const include = parsePolicyToml(content)?.include;
  if (!Array.isArray(include)) return [];
  return include.filter(
    (entry): entry is string =>
      typeof entry === "string" && isRepositoryInclude(entry),
  );
}

/**
 * The files among `paths` a policy text folds in, and the files it names on
 * their own, in the order the fold reads them: include order, each glob's
 * files in name order.
 */
export function foldedRepositoryPaths(
  content: string,
  paths: Iterable<string>,
): string[] {
  return includedPaths(
    repositoryIncludePaths(content),
    new Map([...paths].map((path) => [path, ""])),
  ).paths;
}

/** Whether the root folds in this server rules file, by name or by a glob. */
export function includesServerRules(content: string, path: string): boolean {
  return repositoryIncludePaths(content).some(
    (entry) => entry === path || globNames(entry, path),
  );
}

/**
 * A server rules file rewritten for another tool prefix, as a clone's copy of
 * its source's file: every rule name `<from>__<tool>` and `mcp/<from>/<tool>`,
 * `server = "<from>"`, every annotator `<from>.<name>` and each reference to
 * one, and the tools under `confined_results`. Comments are kept, with the
 * same names rewritten in them. Text the rewrite cannot read back as the same
 * document is written out again whole, without its comments.
 */
export function withServerRulesPrefix(params: {
  content: string;
  from: string;
  to: string;
}): string {
  const { content, from, to } = params;
  const document = parsePolicyToml(content);
  if (!document) return content;
  const annotators = new Set(
    tablesOf(asRecord(document.policy)?.annotator)
      .map(nameOf)
      .filter((name) => name.startsWith(`${from}.`)),
  );
  const rename = (value: string, server: boolean): string => {
    if (server && value === from) return to;
    if (value.startsWith(`${from}__`))
      return `${to}__${value.slice(from.length + 2)}`;
    if (value.startsWith(`mcp/${from}/`))
      return `mcp/${to}/${value.slice(from.length + 5)}`;
    if (annotators.has(value)) return `${to}${value.slice(from.length)}`;
    return value;
  };
  const expected = renamedValue(document, rename, false);
  const edited = renamedText(content, rename, { from, to, annotators });
  const reread = parsePolicyToml(edited);
  // Both as plain objects: the parser's tables have no prototype.
  return reread &&
    isDeepStrictEqual(
      renamedValue(reread, (value) => value, false),
      expected,
    )
    ? edited
    : stringifyToml(expected as Record<string, unknown>);
}

/**
 * What becomes of the guardrails a server's tools carry when the server is
 * cloned or renamed: `copy` keeps them and gives the other tool prefix the
 * same, `move` hands them to the other prefix.
 */
export type CarryOverMode = "copy" | "move";

/**
 * A policy document every server shares (`appa.toml`, the deployment's own
 * policy, or another file the root includes) with one server's guardrails
 * carried over to another tool prefix: each `[[policy.tool]]` rule that is
 * the server's own (see `governsServerTool`), each of its tools a list names
 * (such as `confined_results`), its `[aliases.mcp]` targets, and the include
 * entry of its own rules file when `serverFile` says that file goes too.
 * `copy` writes the other prefix's right after the server's own, so the order
 * rules are read in stays; `move` rewrites the server's. A rule for a bare
 * tool name or `*` already governs every server, the other prefix's too, and
 * stays as it is, as does every annotator a rule routes to. Comments are
 * kept; a text the edit cannot read back as the same document is written out
 * again whole, without its comments. The same text when nothing in it is the
 * server's.
 */
export function carriedPolicyText(params: {
  content: string;
  mode: CarryOverMode;
  from: string;
  to: string;
  /** The servers' folder, which holds `<folder>/<from>.toml`. */
  folder: string;
  /** Whether the server's own rules file is carried over too. */
  serverFile: boolean;
  /** False to leave `[aliases.mcp]` targets to the caller. */
  aliasTargets?: boolean;
}): string {
  const document = parsePolicyToml(params.content);
  if (!document) return params.content;
  const before = plainValue(document);
  const expected =
    params.mode === "move"
      ? movedValue(before, [], null, false, params)
      : copiedValue(before, [], params);
  if (isDeepStrictEqual(expected, before)) return params.content;
  const edited =
    params.mode === "move"
      ? editedStrings(
          params.content,
          (raw, site) => {
            const carried = carriedString(raw, site, params);
            return carried === null ? null : { replace: carried };
          },
          (comment) => renamedComment(comment, { ...params, annotators: NONE }),
        )
      : copiedText(params.content, before, params);
  const reread = edited === null ? null : parsePolicyToml(edited);
  return edited !== null &&
    reread &&
    isDeepStrictEqual(plainValue(reread), expected)
    ? edited
    : stringifyToml(expected as Record<string, unknown>);
}

/**
 * Whether a policy document names anything a clone or a rename of the server
 * with this tool prefix carries over: one of its own rules, one of its tools
 * in a list, or an `[aliases.mcp]` target.
 */
export function namesServerGuardrails(params: {
  content: string;
  prefix: string;
  /** False to ask about rules and tool lists alone, not alias targets. */
  aliasTargets?: boolean;
}): boolean {
  const document = parsePolicyToml(params.content);
  if (!document) return false;
  const names = {
    from: params.prefix,
    to: params.prefix,
    folder: "",
    serverFile: false,
    aliasTargets: params.aliasTargets,
  };
  let named = false;
  mapStrings(plainValue(document), [], null, false, (raw, site) => {
    if (carriedString(raw, site, names) !== null) named = true;
    return raw;
  });
  return named;
}

/**
 * What one policy document holds for one MCP server, as a document of its
 * own: each `[[policy.tool]]` rule written under one of `from` (see
 * `governsServerTool`), in the order written and with the comments that
 * introduce it; with `annotators`, each annotator those rules name that the
 * document declares; and those rules' tools it lists under
 * `confined_results`. With `to`, all of it is written under that tool prefix,
 * as `withServerRulesPrefix` writes a server's file for another server. Empty
 * when the document holds no such rule.
 */
export function serverGuardrailsOf(params: {
  content: string;
  /** The names the server's rules are written under in `content`. */
  from: readonly string[];
  /** The tool prefix they are written under where they go; null keeps each name. */
  to: string | null;
  /** Whether the annotators the rules name go along: false for the root's, which every level reads. */
  annotators: boolean;
  /**
   * A text these rules go into, after its own: a rule it already holds under
   * the same key (see `ruleKey`) is left out, since its own is read first
   * every time.
   */
  unless?: string;
  /**
   * Only these of the text's `[[policy.tool]]` entries, by their place among
   * them: the rules of those names a caller picked one by one.
   */
  rules?: ReadonlySet<number>;
}): string {
  const { content, from } = params;
  const policy = asRecord(parsePolicyToml(content)?.policy);
  const entries = Array.isArray(policy?.tool) ? policy.tool : [];
  const held = new Set(
    params.unless === undefined
      ? []
      : tablesOf(asRecord(parsePolicyToml(params.unless)?.policy)?.tool).map(
          ruleKey,
        ),
  );
  const own = entries.map((entry, index) => {
    const rule = asRecord(entry);
    return (
      rule !== null &&
      (params.rules === undefined || params.rules.has(index)) &&
      from.some((namespace) => governsServerTool(namespace, rule)) &&
      !held.has(ruleKey(rule))
    );
  });
  if (!own.some(Boolean)) return "";
  const rules = entries.filter((_, index) => own[index]);
  const routed = new Set(
    rules.flatMap((rule) => {
      const annotator = asRecord(rule)?.annotator;
      return typeof annotator === "string" ? [annotator] : [];
    }),
  );
  const declared = Array.isArray(policy?.annotator) ? policy.annotator : [];
  const taken = declared.map(
    (entry) => params.annotators && routed.has(nameOf(entry)),
  );
  const tools = new Set(rules.map(nameOf));
  const confined = stringList(
    asRecord(policy?.deployment)?.confined_results,
  ).filter((name) => tools.has(name));
  const annotators = declared.filter((_, index) => taken[index]);
  const expected = plainValue({
    policy: {
      ...(annotators.length > 0 ? { annotator: annotators } : {}),
      tool: rules,
      ...(confined.length > 0
        ? { deployment: { confined_results: confined } }
        : {}),
    },
  });
  const ruleBlocks = entryBlocks(content, "tool", entries.length);
  const annotatorBlocks = entryBlocks(content, "annotator", declared.length);
  const text =
    ruleBlocks && annotatorBlocks
      ? `${[
          ...annotatorBlocks.filter((_, index) => taken[index]),
          ...ruleBlocks.filter((_, index) => own[index]),
          ...(confined.length > 0 ? [confinedResultsTable(confined)] : []),
        ].join("\n\n")}\n`
      : null;
  const reread = text === null ? null : parsePolicyToml(text);
  let extracted =
    text !== null && reread && isDeepStrictEqual(plainValue(reread), expected)
      ? text
      : stringifyToml(expected as Record<string, unknown>);
  const { to } = params;
  if (to !== null)
    // The longest name first: a shorter one may begin another.
    for (const namespace of [...from].sort((a, b) => b.length - a.length))
      if (namespace !== to)
        extracted = withServerRulesPrefix({
          content: extracted,
          from: namespace,
          to,
        });
  return extracted;
}

/**
 * What a text holds for each tool of one MCP server, by tool (`*` for the
 * server's catch-all): its `[[policy.tool]]` rules written under the server's
 * own name, in the order written; the annotators those rules name, as the
 * text declares them; and the rules' names it lists under `confined_results`.
 * Two texts that hold the same for a tool rule its calls the same way. Their
 * comments are not compared.
 */
export function serverToolGuardrails(params: {
  content: string | null;
  prefix: string;
}): Map<string, unknown> {
  const policy = asRecord(parsePolicyToml(params.content ?? "")?.policy);
  const declared = tablesOf(plainValue(policy?.annotator));
  const confined = stringList(asRecord(policy?.deployment)?.confined_results);
  const byTool = new Map<string, Record<string, unknown>[]>();
  for (const rule of tablesOf(plainValue(policy?.tool))) {
    const tool = governsServerTool(params.prefix, rule)
      ? serverToolOf(rule)
      : null;
    if (tool !== null) byTool.set(tool, [...(byTool.get(tool) ?? []), rule]);
  }
  return new Map(
    [...byTool].map(([tool, rules]) => {
      const routed = new Set(rules.map((rule) => rule.annotator));
      const names = new Set(rules.map(nameOf));
      return [
        tool,
        {
          rules,
          annotators: declared.filter((entry) => routed.has(nameOf(entry))),
          confined: confined.filter((name) => names.has(name)),
        },
      ];
    }),
  );
}

/**
 * What a reader of several texts in turn holds for each tool of one MCP
 * server, as `serverToolGuardrails` says for one text: the rules each text
 * writes under the server's own name, the first text's first; each
 * annotator those rules route to, as the first text that declares it does,
 * with the texts in `declaring` read after them (the policy they follow);
 * and the rules' names any of them lists under `confined_results`. Two
 * readers that hold the same for a tool rule its calls the same way,
 * whichever of their files a rule is written in. Comments are not compared.
 */
export function serverToolGuardrailsAcross(params: {
  contents: ReadonlyArray<string | null>;
  /** Texts read after these for an annotator they do not declare themselves. */
  declaring?: ReadonlyArray<string | null>;
  prefix: string;
}): Map<string, unknown> {
  const policyOf = (content: string | null) =>
    asRecord(parsePolicyToml(content ?? "")?.policy);
  const own = params.contents.map(policyOf);
  const declared = [...own, ...(params.declaring ?? []).map(policyOf)].flatMap(
    (policy) => tablesOf(plainValue(policy?.annotator)),
  );
  const confined = own.flatMap((policy) =>
    stringList(asRecord(policy?.deployment)?.confined_results),
  );
  const byTool = new Map<string, Record<string, unknown>[]>();
  for (const policy of own)
    for (const rule of tablesOf(plainValue(policy?.tool))) {
      const tool = governsServerTool(params.prefix, rule)
        ? serverToolOf(rule)
        : null;
      if (tool !== null) byTool.set(tool, [...(byTool.get(tool) ?? []), rule]);
    }
  return new Map(
    [...byTool].map(([tool, rules]) => {
      const names = new Set(rules.map(nameOf));
      const routed = [
        ...new Set(
          rules.flatMap((rule) =>
            typeof rule.annotator === "string" ? [rule.annotator] : [],
          ),
        ),
      ];
      return [
        tool,
        {
          rules,
          annotators: routed.map(
            (name) => declared.find((entry) => nameOf(entry) === name) ?? null,
          ),
          confined: [...new Set(confined.filter((name) => names.has(name)))],
        },
      ];
    }),
  );
}

/**
 * A policy document with a server's guardrails, as `serverGuardrailsOf` gives
 * them, written in after its own: the rules after its rules, each annotator
 * it does not declare the same already, and the tools under
 * `confined_results`. `conflict` names an annotator both declare, each its
 * own way: neither can stand for the other. Comments are kept; a text the
 * edit cannot read back as the same document is written out again whole,
 * without its comments.
 */
export function withServerGuardrailsAdded(params: {
  content: string;
  added: string;
}): { content: string } | { conflict: string } {
  const { content } = params;
  const addedPolicy = asRecord(parsePolicyToml(params.added)?.policy);
  const document = content.trim() === "" ? {} : parsePolicyToml(content);
  if (!addedPolicy || !document) return { content };
  const before = asRecord(plainValue(document)) ?? {};
  const policy = asRecord(before.policy) ?? {};
  const declared = tablesOf(policy.annotator);
  const incoming = tablesOf(plainValue(addedPolicy.annotator));
  const fresh: boolean[] = [];
  for (const entry of incoming) {
    const same = declared.find((other) => nameOf(other) === nameOf(entry));
    if (same && !isDeepStrictEqual(same, entry))
      return { conflict: nameOf(entry) };
    fresh.push(same === undefined);
  }
  const rules = tablesOf(plainValue(addedPolicy.tool));
  const listed = stringList(asRecord(policy.deployment)?.confined_results);
  const confined = stringList(
    asRecord(addedPolicy.deployment)?.confined_results,
  ).filter((name) => !listed.includes(name));
  const annotators = incoming.filter((_, index) => fresh[index]);
  if (rules.length === 0 && annotators.length === 0 && confined.length === 0)
    return { content };
  const expected = {
    ...before,
    policy: {
      ...policy,
      ...(annotators.length > 0
        ? {
            annotator: [
              ...(Array.isArray(policy.annotator) ? policy.annotator : []),
              ...annotators,
            ],
          }
        : {}),
      tool: [...(Array.isArray(policy.tool) ? policy.tool : []), ...rules],
      ...(confined.length > 0
        ? {
            deployment: {
              ...(asRecord(policy.deployment) ?? {}),
              confined_results: [...listed, ...confined],
            },
          }
        : {}),
    },
  };
  const ruleBlocks = entryBlocks(params.added, "tool", rules.length);
  const annotatorBlocks = entryBlocks(
    params.added,
    "annotator",
    incoming.length,
  );
  let text: string | null = null;
  if (ruleBlocks && annotatorBlocks) {
    text = `${[
      content.trimEnd(),
      ...annotatorBlocks.filter((_, index) => fresh[index]),
      ...ruleBlocks,
    ]
      .filter((part) => part !== "")
      .join("\n\n")}\n`;
    const last = listed.at(-1);
    if (confined.length > 0 && last === undefined)
      text += `\n${confinedResultsTable(confined)}\n`;
    else if (confined.length > 0)
      text = editedStrings(text, (raw, site) =>
        site.element &&
        site.path.join(".") === "policy.deployment.confined_results" &&
        raw === last
          ? { after: confined }
          : null,
      );
  }
  const reread = text === null ? null : parsePolicyToml(text);
  return {
    content:
      text !== null && reread && isDeepStrictEqual(plainValue(reread), expected)
        ? text
        : stringifyToml(expected as Record<string, unknown>),
  };
}

/** The identity of one included file's bytes, for fingerprints and views. */
export function repositoryFileHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Why `content` could not be an included file, or none. The same check the
 * fold makes, scope included, for a caller that refuses a file before any
 * review sees it.
 */
export function includedFileErrors(
  path: string,
  content: string,
  folder: string = DEFAULT_SERVER_RULES_FOLDER,
): string[] {
  const parsed = parseIncluded(path, content, 2, folder);
  return "errors" in parsed ? parsed.errors : [];
}

/**
 * The root with every repository include folded in, or the root unchanged
 * when it includes none. `files` holds each included file's text by path,
 * and every server rules file the commit holds when the root includes them
 * all. `paths` lists the files folded in, in order. Comments in the root do
 * not survive a fold; the result is composition input, never stored or shown
 * as the policy text.
 */
export function expandRepositoryIncludes(params: {
  content: string;
  files: ReadonlyMap<string, string>;
  /**
   * The current tools each server file's namespace reaches, named under it
   * (`<namespace>__<tool>`), for the files' `<namespace>__*` rules.
   */
  serverTools?: ReadonlyMap<string, readonly string[]>;
  /**
   * The annotators the root's batteries declare, each with its battery. A
   * folded annotator is the root's, and a root's helper replaces a battery's
   * of the same name, so a server file may declare none of these.
   */
  batteryHelpers?: ReadonlyMap<string, string>;
  /** The servers' folder; a file there is held to its server. */
  serverRulesFolder?: string;
}): {
  content: string;
  errors: string[];
  paths: string[];
  /** The tools each file's `<prefix>__*` rules were written out for, by path. */
  covered: Map<string, string[]>;
} {
  const entries = repositoryIncludePaths(params.content);
  const covered = new Map<string, string[]>();
  const folder = params.serverRulesFolder ?? DEFAULT_SERVER_RULES_FOLDER;
  const malformed = malformedGlobs(params.content);
  if (entries.length === 0 && malformed.length === 0)
    return { content: params.content, errors: [], paths: [], covered };
  // The text parsed above, so this is a table.
  const document = parsePolicyToml(params.content) as Record<string, unknown>;
  const errors: string[] = [...malformed];
  const duplicated = entries.filter(
    (entry, index) => entries.indexOf(entry) !== index,
  );
  for (const entry of new Set(duplicated))
    errors.push(`include: ${JSON.stringify(entry)} is included more than once`);
  const { paths, twice } = includedPaths(entries, params.files);
  for (const path of twice)
    errors.push(
      `include: ${JSON.stringify(path)} matches more than one glob entry; a file loads at one entry only`,
    );
  if (paths.length > MAX_REPOSITORY_FILES)
    errors.push(
      `include: ${paths.length} repository files are included; at most ${MAX_REPOSITORY_FILES} are allowed`,
    );
  const policy = asRecord(document.policy) ?? {};
  for (const kind of INCLUDABLE)
    if (policy[kind] !== undefined && !Array.isArray(policy[kind]))
      errors.push(
        `policy.${kind} must be written as [[policy.${kind}]] entries to include repository files`,
      );
  if (policy.deployment !== undefined && !asRecord(policy.deployment))
    errors.push(
      "policy.deployment must be a table to include repository files",
    );
  if (errors.length > 0)
    return { content: params.content, errors, paths: [], covered };

  const rootHelpers = {
    annotator: helperNames(policy.annotator),
    authority: helperNames(policy.authority),
    sanitizer: helperNames(policy.sanitizer),
  };
  for (const path of paths) {
    const text = params.files.get(path);
    if (text === undefined) {
      errors.push(
        `include: ${JSON.stringify(path)} names no file in the policy repository at this commit`,
      );
      continue;
    }
    const parsed = parseIncluded(path, text, policy.version, folder);
    if ("errors" in parsed) {
      errors.push(...parsed.errors);
      continue;
    }
    const prefix = serverRulesNamespace(folder, path) ?? undefined;
    const replaced =
      prefix === undefined
        ? []
        : tablesOf(parsed.policy.annotator).flatMap((annotator) => {
            const battery = params.batteryHelpers?.get(nameOf(annotator));
            return battery === undefined
              ? []
              : [
                  `${path}: the ${battery} battery also declares annotator ${JSON.stringify(nameOf(annotator))}, and a server file cannot replace a battery's annotator. Name it ${prefix}.<another name>.`,
                ];
          });
    if (replaced.length > 0) {
      errors.push(...replaced);
      continue;
    }
    if (prefix !== undefined && parsed.policy.tool) {
      const written = withServerCatchAll({
        prefix,
        rules: parsed.policy.tool,
        tools: params.serverTools?.get(prefix) ?? [],
      });
      parsed.policy.tool = written.rules;
      if (written.covered) covered.set(path, written.covered);
    }
    for (const kind of INCLUDABLE) {
      const added = parsed.policy[kind];
      if (!added) continue;
      // As in OpenAPPA, a helper the root declares under the same name
      // replaces an included one; rules for one tool all stay, root first.
      const kept =
        kind === "tool"
          ? added
          : added.filter((entry) => !rootHelpers[kind].has(nameOf(entry)));
      policy[kind] = [...((policy[kind] as unknown[]) ?? []), ...kept];
    }
    if (parsed.confined.length > 0) {
      // As in OpenAPPA, a file's confined tools join the root's list.
      const deployment = asRecord(policy.deployment) ?? {};
      const listed = Array.isArray(deployment.confined_results)
        ? deployment.confined_results
        : [];
      deployment.confined_results = [
        ...listed,
        ...parsed.confined.filter((name) => !listed.includes(name)),
      ];
      policy.deployment = deployment;
    }
  }
  if (errors.length > 0)
    return { content: params.content, errors, paths: [], covered };

  const include = (document.include as unknown[]).filter(
    (entry) => typeof entry !== "string" || !isRepositoryInclude(entry),
  );
  if (include.length > 0) document.include = include;
  else delete document.include;
  document.policy = policy;
  return { content: stringifyToml(document), errors: [], paths, covered };
}

/**
 * Whether a server file among `files` declares an annotator: only then does
 * a fold need the names of the batteries' annotators. Read from the parsed
 * file, as the fold reads it, since TOML can spell a key many ways.
 */
export function serverFilesDeclareAnnotators(
  files: ReadonlyMap<string, string>,
  folder: string = DEFAULT_SERVER_RULES_FOLDER,
): boolean {
  for (const [path, text] of files)
    if (
      isServerRulesFile(folder, path) &&
      tablesOf(asRecord(parsePolicyToml(text)?.policy)?.annotator).length > 0
    )
      return true;
  return false;
}

/**
 * The server files among `files` whose rules include the file's own
 * catch-all, `<namespace>__*`, by namespace: those whose tools a fold needs.
 */
export function serverCatchAllNamespaces(
  files: ReadonlyMap<string, string>,
  folder: string = DEFAULT_SERVER_RULES_FOLDER,
): string[] {
  const prefixes = new Set<string>();
  for (const [path, text] of files) {
    const prefix = serverRulesNamespace(folder, path);
    if (prefix === null) continue;
    // The parsed names, as the fold reads them: an escaped spelling counts.
    const rules = tablesOf(asRecord(parsePolicyToml(text)?.policy)?.tool);
    if (rules.some((rule) => isServerCatchAll(prefix, rule)))
      prefixes.add(prefix);
  }
  return [...prefixes].sort();
}

/** Whether a rule is `<prefix>__*`, with or without an argument selector. */
function isServerCatchAll(
  prefix: string,
  rule: Record<string, unknown>,
): boolean {
  return (
    typeof rule.name === "string" &&
    rule.server === undefined &&
    ruleTool(rule.name) === `${prefix}__*`
  );
}

/**
 * A server file's rules with its `<prefix>__*` rules written out: one copy of
 * each for every tool of the server the file has no plain rule for, after
 * the file's other rules, as OpenAPPA's catch-all comes after every contract.
 */
function withServerCatchAll(params: {
  prefix: string;
  rules: unknown[];
  tools: readonly string[];
}): { rules: unknown[]; covered?: string[] } {
  const { prefix } = params;
  const rules = tablesOf(params.rules);
  const catchAll = rules.filter((rule) => isServerCatchAll(prefix, rule));
  if (catchAll.length === 0) return { rules: params.rules };
  const own = rules.filter((rule) => !isServerCatchAll(prefix, rule));
  // A plain rule always matches its tool, so the catch-all never reaches it;
  // a rule with an argument selector leaves the tool's other calls to it.
  const ruled = new Set(
    own.flatMap((rule) =>
      typeof rule.name === "string" && !rule.name.includes("(")
        ? [rule.name]
        : [],
    ),
  );
  const covered = [...new Set(params.tools)]
    .filter(
      (tool) =>
        parseFullToolName(tool).serverName === prefix && !ruled.has(tool),
    )
    .sort();
  return {
    rules: [
      ...own,
      ...catchAll.flatMap((rule) =>
        covered.map((tool) => ({
          ...rule,
          name: `${tool}${(rule.name as string).slice(`${prefix}__*`.length)}`,
        })),
      ),
    ],
    covered,
  };
}

/** A rule name without its argument selector. */
function ruleTool(name: string): string {
  return name.split("(", 1)[0] ?? "";
}

/**
 * Whether one `[[policy.tool]]` entry names only tools of the MCP server with
 * this prefix: `<prefix>__<tool>`, the server's catch-all `<prefix>__*`,
 * `mcp/<prefix>/<tool>`, or a tool name with `server = "<prefix>"`. A bare
 * tool name matches across servers, and `*` matches every tool, so neither is
 * the server's own.
 */
export function governsServerTool(
  prefix: string,
  rule: Record<string, unknown>,
): boolean {
  if (typeof rule.name !== "string") return false;
  // A rule's argument selector narrows it; it never widens the tools it names.
  const bare = ruleTool(rule.name);
  if (bare === "" || bare === "*") return false;
  if (rule.server !== undefined)
    return rule.server === prefix && !bare.includes("/");
  const canonical = /^mcp\/([^/]+)\/[^/]+$/.exec(bare);
  if (canonical) return canonical[1] === prefix;
  // Split as the runtime splits a tool name: at its last separator.
  return parseFullToolName(bare).serverName === prefix;
}

/**
 * The tool a rule that `governsServerTool` reads as a server's own names,
 * without its argument selector: `*` for the server's catch-all.
 */
export function serverToolOf(rule: Record<string, unknown>): string | null {
  if (typeof rule.name !== "string") return null;
  const bare = ruleTool(rule.name);
  if (rule.server !== undefined) return bare;
  if (bare.startsWith("mcp/")) return bare.split("/")[2] ?? null;
  return parseFullToolName(bare).toolName;
}

/**
 * Every file the entries fold in, in order. A glob entry stands for each
 * file in `files` it matches that the root does not name on its own, in
 * name order; `twice` lists the files two globs match, which OpenAPPA refuses.
 */
function includedPaths(
  entries: readonly string[],
  files: ReadonlyMap<string, string>,
): { paths: string[]; twice: string[] } {
  const named = new Set(entries.filter((entry) => !entry.includes("*")));
  const seen = new Set<string>();
  const twice: string[] = [];
  const paths = [...new Set(entries)].flatMap((entry) => {
    if (!entry.includes("*")) return [entry];
    const matched = [...files.keys()]
      .filter((path) => !named.has(path) && globNames(entry, path))
      .sort();
    for (const path of matched)
      if (seen.has(path)) twice.push(path);
      else seen.add(path);
    return matched.filter((path) => !twice.includes(path));
  });
  return { paths, twice: [...new Set(twice)] };
}

/** Why each `include` entry with `*` that OpenAPPA would refuse is refused. */
function malformedGlobs(content: string): string[] {
  if (!content.includes("*")) return [];
  const include = parsePolicyToml(content)?.include;
  if (!Array.isArray(include)) return [];
  return include.flatMap((entry) => {
    if (typeof entry !== "string" || !entry.includes("*")) return [];
    try {
      parseIncludeGlob(entry);
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  });
}

/** A parsed value with every string, and every key, renamed; `server` keys' values too. */
function renamedValue(
  value: unknown,
  rename: (value: string, server: boolean) => string,
  server: boolean,
): unknown {
  if (typeof value === "string") return rename(value, server);
  if (Array.isArray(value))
    return value.map((entry) => renamedValue(entry, rename, false));
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(table).map(([key, entry]) => [
      rename(key, false),
      renamedValue(entry, rename, key === "server"),
    ]),
  );
}

/**
 * The TOML text with every string renamed in place, and the same names in
 * comments, so the rest of the text keeps its shape.
 */
function renamedText(
  text: string,
  rename: (value: string, server: boolean) => string,
  names: { from: string; to: string; annotators: ReadonlySet<string> },
): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === "#") {
      const end = text.indexOf("\n", at);
      const stop = end === -1 ? text.length : end;
      out += renamedComment(text.slice(at, stop), names);
      at = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      const triple = text.startsWith(char.repeat(3), at);
      const quote = triple ? char.repeat(3) : char;
      let end = at + quote.length;
      while (end < text.length && !text.startsWith(quote, end)) {
        // Only a basic string escapes; a literal one has no escapes.
        end += char === '"' && text[end] === "\\" ? 2 : 1;
      }
      const body = text.slice(at + quote.length, end);
      const lineStart = text.lastIndexOf("\n", at) + 1;
      const server = /(?:^|[\s,{])server\s*=\s*$/.test(
        text.slice(lineStart, at),
      );
      out += quote + rename(body, server) + quote;
      at = Math.min(text.length, end + quote.length);
      continue;
    }
    out += char;
    at += 1;
  }
  return out;
}

/** A comment with the file's names rewritten where they stand alone. */
function renamedComment(
  comment: string,
  names: { from: string; to: string; annotators: ReadonlySet<string> },
): string {
  const { from, to } = names;
  const escaped = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  let edited = comment
    .replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped(from)}__`, "g"), `${to}__`)
    .replace(
      new RegExp(`(?<![A-Za-z0-9_-])mcp/${escaped(from)}/`, "g"),
      `mcp/${to}/`,
    )
    .replace(
      new RegExp(`(server\\s*=\\s*)(["'])${escaped(from)}\\2`, "g"),
      `$1$2${to}$2`,
    );
  for (const name of names.annotators)
    edited = edited.replace(
      new RegExp(`(?<![A-Za-z0-9_.-])${escaped(name)}(?![A-Za-z0-9_-])`, "g"),
      `${to}${name.slice(from.length)}`,
    );
  return edited;
}

function helperNames(entries: unknown): Set<string> {
  return new Set(Array.isArray(entries) ? entries.map(nameOf) : []);
}

function nameOf(entry: unknown): string {
  const name = asRecord(entry)?.name;
  return typeof name === "string" ? name : "";
}

/**
 * What tells one `[[policy.tool]]` rule from another in a text: its name as
 * written, selector included, with its `server` qualifier. Two rules of the
 * same key name the same calls, so the first is the only one ever read.
 */
export function ruleKey(rule: Record<string, unknown>): string {
  return `${typeof rule.server === "string" ? rule.server : ""}\n${nameOf(rule)}`;
}

function tablesOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => {
        const table = asRecord(entry);
        return table ? [table] : [];
      })
    : [];
}

type IncludedFile = {
  policy: Partial<Record<Includable, unknown[]>>;
  /** The tools it lists under `[policy.deployment] confined_results`. */
  confined: string[];
};

function parseIncluded(
  path: string,
  content: string,
  /** The root's `policy.version`, which an included file must state too. */
  version: unknown = 2,
  /** The servers' folder: a file there may set only its server's rules. */
  folder: string = DEFAULT_SERVER_RULES_FOLDER,
): IncludedFile | { errors: string[] } {
  let document: Record<string, unknown>;
  try {
    document = parseToml(content) as Record<string, unknown>;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : "";
    return {
      errors: [`${path}: not valid TOML${reason ? `: ${reason}` : ""}`],
    };
  }
  const allowed =
    "may set only [policy] version, [[policy.tool]], [[policy.annotator]], [[policy.authority]], [[policy.sanitizer]] and [policy.deployment] confined_results";
  const extra = Object.keys(document).filter((key) => key !== "policy");
  if (extra.length > 0)
    return {
      errors: [
        `${path}: an included file ${allowed}; it sets ${extra.join(", ")}`,
      ],
    };
  const {
    version: stated,
    deployment,
    ...policy
  } = asRecord(document.policy) ?? {};
  // OpenAPPA refuses an included file without the policy version, so a file
  // the root names loads in the repository's own `appa` checks as it folds here.
  const errors: string[] =
    stated === version
      ? []
      : [
          `${path}: start the file with [policy] version = ${JSON.stringify(version)}, as appa.toml does`,
        ];
  for (const [key, value] of Object.entries(policy)) {
    if (!(INCLUDABLE as readonly string[]).includes(key))
      errors.push(
        `${path}: an included file ${allowed}; it sets policy.${key}`,
      );
    else if (!Array.isArray(value) || value.some((entry) => !asRecord(entry)))
      errors.push(`${path}: write policy.${key} as [[policy.${key}]] entries`);
  }
  const settings = asRecord(deployment);
  if (deployment !== undefined && !settings)
    errors.push(`${path}: write [policy.deployment] as a table`);
  for (const key of Object.keys(settings ?? {}))
    if (key !== "confined_results")
      errors.push(
        `${path}: an included file ${allowed}; it sets policy.deployment.${key}`,
      );
  const confined = settings?.confined_results ?? [];
  if (
    !Array.isArray(confined) ||
    confined.some((name) => typeof name !== "string")
  )
    errors.push(`${path}: list tool names in confined_results`);
  if (errors.length > 0) return { errors };

  // As in OpenAPPA, a file confines only results of tools it declares itself.
  const declared = new Set(tablesOf(policy.tool).map(nameOf));
  for (const name of confined as string[])
    if (!declared.has(name))
      errors.push(
        `${path}: confined_results may list only tools this file declares; ${JSON.stringify(name)} is not one`,
      );
  const namespace = serverRulesNamespace(folder, path);
  if (namespace !== null)
    errors.push(...serverScopeErrors(path, folder, namespace, policy));
  if (errors.length > 0) return { errors };
  return {
    policy: policy as Partial<Record<Includable, unknown[]>>,
    confined: confined as string[],
  };
}

/**
 * What a server's own rules file sets outside that server. An authority or a
 * sanitizer serves every call its tags cover, not only this server's, so the
 * file declares neither: its rules reach the organization's own through
 * attention marks and tags.
 */
function serverScopeErrors(
  path: string,
  folder: string,
  prefix: string,
  policy: Record<string, unknown>,
): string[] {
  if (!isServerRulesNamespace(prefix))
    return [
      `${path}: ${folder}/ holds MCP servers' rules files, each named by its tools' prefix, or <prefix>.<environment> for one environment's server; ${JSON.stringify(prefix)} is neither`,
    ];
  const outside = [
    ...tablesOf(policy.tool)
      .filter((rule) => !governsServerTool(prefix, rule))
      .map((rule) =>
        typeof rule.name !== "string"
          ? "a rule without a name"
          : rule.server === undefined
            ? rule.name
            : `${rule.name} on server ${JSON.stringify(rule.server)}`,
      ),
    ...tablesOf(policy.annotator)
      .map(nameOf)
      .filter((name) => !name.startsWith(`${prefix}.`))
      .map((name) => `annotator ${JSON.stringify(name)}`),
    ...(["authority", "sanitizer"] as const).flatMap((kind) =>
      tablesOf(policy[kind]).map(
        (entry) => `[[policy.${kind}]] ${nameOf(entry)}`,
      ),
    ),
  ];
  return outside.length === 0
    ? []
    : [
        `${path} may hold only rules for the tools of the MCP server it is named for (${prefix}__<tool>) and annotators named ${prefix}.<name>, and declares no authority or sanitizer; it sets ${outside.join(", ")}`,
      ];
}

/**
 * The root without its repository includes, for a comparison that cannot read
 * their files: it composes as the root would were the files empty.
 */
export function withoutRepositoryIncludes(content: string): string {
  if (repositoryIncludePaths(content).length === 0) return content;
  const document = parsePolicyToml(content) as Record<string, unknown>;
  const include = (document.include as unknown[]).filter(
    (entry) => typeof entry !== "string" || !isRepositoryInclude(entry),
  );
  if (include.length > 0) document.include = include;
  else delete document.include;
  return stringifyToml(document);
}

// =============================================================================
// Internal helpers
// =============================================================================

function sameKeyPath(spelled: string | undefined, path: string[]): boolean {
  if (spelled === undefined) return false;
  const keys = spelled.match(KEY_SEGMENT)?.map(unquote) ?? [];
  return keys.length === path.length && keys.every((key, i) => key === path[i]);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function unquote(key: string): string {
  return /^(["']).*\1$/.test(key) ? key.slice(1, -1) : key;
}

const TABLE_HEADER = /^\s*\[(?!\[)\s*([^\]]+?)\s*\](?!\])/;
const ARRAY_HEADER = /^\s*\[\[\s*([^\]]+?)\s*\]\]/;
const KEY_SEGMENT = /"[^"]*"|'[^']*'|[A-Za-z0-9_-]+/g;

// --- Carrying a server's guardrails over: the document, then its text ---

/** No annotator is renamed in a document every server shares. */
const NONE: ReadonlySet<string> = new Set();

/** The names a carry-over moves between, and the file it may take along. */
type CarriedNames = {
  from: string;
  to: string;
  folder: string;
  serverFile: boolean;
  /**
   * False to leave `[aliases.mcp]` targets as they are: the caller binds
   * them itself, or asks about rules and tool lists alone.
   */
  aliasTargets?: boolean;
};

/** Where one string of a TOML document stands. */
type StringSite = {
  /** The keys from the root down to it: its table's, its key's, an inline table's. */
  path: string[];
  /** The key it is the value of, or of the list it is in. */
  key: string | null;
  /** Whether it is an element of a list rather than a key's own value. */
  element: boolean;
  /** The list's string elements as written, while it is in one. */
  siblings: ReadonlySet<string>;
};

/**
 * What one string of a shared document becomes when the server's guardrails
 * go to `to`, or null when it is not the server's: an `[aliases.mcp]` target,
 * the include entry of the server's own file, a `server` qualifier, or one of
 * the server's tools.
 */
function carriedString(
  raw: string,
  site: Pick<StringSite, "path" | "key" | "element">,
  names: CarriedNames,
): string | null {
  const { path } = site;
  if (
    site.element &&
    path.length === 3 &&
    path[0] === "aliases" &&
    path[1] === "mcp"
  )
    return names.aliasTargets !== false && raw === names.from ? names.to : null;
  if (site.element && path.length === 1 && path[0] === "include")
    return names.serverFile && raw === serverRulesPath(names.folder, names.from)
      ? serverRulesPath(names.folder, names.to)
      : null;
  if (site.key === "server" && !site.element)
    return raw === names.from ? names.to : null;
  return renamedTool(raw, names.from, names.to);
}

/**
 * A tool name of the server with the `from` prefix, as rules and lists spell
 * one, under the `to` prefix; null for another server's. Split as the runtime
 * splits a tool name, at its last separator, so `pay__x__tool` is not `pay`'s.
 */
function renamedTool(raw: string, from: string, to: string): string | null {
  if (raw.startsWith(`mcp/${from}/`))
    return `mcp/${to}/${raw.slice(from.length + 5)}`;
  if (!raw.startsWith(`${from}__`)) return null;
  return parseFullToolName(ruleTool(raw)).serverName === from
    ? `${to}${raw.slice(from.length)}`
    : null;
}

/** A parsed document as plain objects, which compare with each other. */
function plainValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainValue);
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(table).map(([key, entry]) => [key, plainValue(entry)]),
  );
}

/** A value with each string mapped, knowing where it stands. */
function mapStrings(
  value: unknown,
  path: string[],
  key: string | null,
  element: boolean,
  map: (raw: string, site: StringSite) => string,
): unknown {
  if (typeof value === "string")
    return map(value, { path, key, element, siblings: NONE });
  if (Array.isArray(value))
    return value.map((entry) => mapStrings(entry, path, key, true, map));
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(table).map(([name, entry]) => [
      name,
      mapStrings(entry, [...path, name], name, false, map),
    ]),
  );
}

/**
 * The document a move makes: every string of the server's under the other
 * prefix, and a list that named both prefixes naming the other one once.
 */
function movedValue(
  value: unknown,
  path: string[],
  key: string | null,
  element: boolean,
  names: CarriedNames,
): unknown {
  if (typeof value === "string")
    return carriedString(value, { path, key, element }, names) ?? value;
  if (Array.isArray(value)) {
    const written = new Set(value.filter((entry) => typeof entry === "string"));
    const kept = new Set<string>();
    return value.flatMap((entry) => {
      const moved = movedValue(entry, path, key, true, names);
      if (typeof moved !== "string") return [moved];
      if (moved !== entry && (written.has(moved) || kept.has(moved))) return [];
      kept.add(moved);
      return [moved];
    });
  }
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(table).map(([name, entry]) => [
      name,
      movedValue(entry, [...path, name], name, false, names),
    ]),
  );
}

/**
 * The document a copy makes: each of the server's rules followed by the same
 * rule for the other prefix, and each list that names one of the server's
 * tools, its `[aliases.mcp]` target or its file naming the other prefix's
 * right after, once. Inside a rule nothing else changes.
 */
function copiedValue(
  value: unknown,
  path: string[],
  names: CarriedNames & { content: string },
): unknown {
  if (Array.isArray(value)) {
    if (path.length === 2 && path[0] === "policy" && path[1] === "tool")
      return value.flatMap((entry) => {
        const rule = asRecord(entry);
        return rule && governsServerTool(names.from, rule)
          ? [
              entry,
              mapStrings(
                entry,
                path,
                null,
                true,
                (raw, site) => carriedString(raw, site, names) ?? raw,
              ),
            ]
          : [entry];
      });
    const strings = new Set(
      value.filter((entry): entry is string => typeof entry === "string"),
    );
    return value.flatMap((entry) => {
      if (typeof entry !== "string") return [copiedValue(entry, path, names)];
      const added = addedBeside(
        entry,
        {
          path,
          key: path.at(-1) ?? null,
          element: true,
          siblings: strings,
        },
        names,
      );
      if (added === null) return [entry];
      strings.add(added);
      return [entry, added];
    });
  }
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(table).map(([name, entry]) => [
      name,
      copiedValue(entry, [...path, name], names),
    ]),
  );
}

/**
 * What a copy adds right after one list element, or null: the other prefix's
 * name for an element that is the server's, unless the list holds it, a rule
 * holds the list, or a glob already includes the file.
 */
function addedBeside(
  raw: string,
  site: StringSite,
  names: CarriedNames & { content: string },
): string | null {
  if (!site.element || (site.path[0] === "policy" && site.path[1] === "tool"))
    return null;
  const added = carriedString(raw, site, names);
  if (added === null || site.siblings.has(added)) return null;
  if (
    site.path.length === 1 &&
    site.path[0] === "include" &&
    includesServerRules(names.content, added)
  )
    return null;
  return added;
}

/**
 * The text a copy makes, or null when the text is laid out in a way the edit
 * cannot follow: each of the server's `[[policy.tool]]` blocks, its tables
 * with it, written again right after itself for the other prefix, then the
 * other prefix's names added to the lists that name the server's.
 */
function copiedText(
  content: string,
  document: unknown,
  names: CarriedNames & { content: string },
): string | null {
  const rules = asRecord(asRecord(document)?.policy)?.tool;
  const entries = Array.isArray(rules) ? rules : [];
  const own = entries.map((entry) => {
    const rule = asRecord(entry);
    return rule !== null && governsServerTool(names.from, rule);
  });
  let text = content;
  if (own.some(Boolean)) {
    const headers = toolHeaderLines(content);
    // The n-th header opens the n-th rule only when every rule has one.
    if (headers.length !== entries.length) return null;
    const lines = content.split("\n");
    // From the last rule up, so the earlier blocks keep their lines.
    for (let index = entries.length - 1; index >= 0; index--) {
      if (!own[index]) continue;
      const start = (headers[index] as number) - 1;
      const end = ruleBlockEnd(lines, start);
      const copy = editedStrings(
        lines.slice(start, end).join("\n"),
        (raw, site) => {
          const carried = carriedString(raw, site, names);
          return carried === null ? null : { replace: carried };
        },
        (comment) => renamedComment(comment, { ...names, annotators: NONE }),
      );
      if (copy === null) return null;
      lines.splice(end, 0, "", ...copy.split("\n"));
    }
    text = lines.join("\n");
  }
  return editedStrings(text, (raw, site) => {
    const added = addedBeside(raw, site, names);
    return added === null ? null : { after: [added] };
  });
}

/**
 * Where the `[[policy.tool]]` block opening at line index `start` ends: the
 * next header that is not one of the rule's own tables, less the blank lines
 * and comments that introduce whatever follows.
 */
function ruleBlockEnd(
  lines: readonly string[],
  start: number,
  /** The `[[policy.<kind>]]` array the block is an entry of. */
  kind: "tool" | "annotator" = "tool",
): number {
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] as string;
    const spelled =
      ARRAY_HEADER.exec(line)?.[1] ?? TABLE_HEADER.exec(line)?.[1];
    if (spelled === undefined) continue;
    const keys = spelled.match(KEY_SEGMENT)?.map(unquote) ?? [];
    if (!(keys.length > 2 && keys[0] === "policy" && keys[1] === kind)) {
      end = index;
      break;
    }
  }
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1] as string))
    end -= 1;
  return end;
}

/**
 * The text of each `[[policy.<kind>]]` entry, in order, with the comments
 * that introduce it; null when the entries are not each written under a
 * header of their own, `count` of them.
 */
function entryBlocks(
  content: string,
  kind: "tool" | "annotator",
  count: number,
): string[] | null {
  const headers = arrayHeaderLines(content, ["policy", kind]);
  if (headers.length !== count) return null;
  const lines = content.split("\n");
  return headers.map((header) =>
    lines
      .slice(
        introducedFrom(lines, header - 1),
        ruleBlockEnd(lines, header - 1, kind),
      )
      .join("\n"),
  );
}

/**
 * Where the comments that introduce the entry opening at line index `start`
 * begin: the comment lines right over it, short of a deleted server's
 * guardrails commented out there.
 */
function introducedFrom(lines: readonly string[], start: number): number {
  let from = start;
  while (from > 0 && /^\s*#/.test(lines[from - 1] as string)) from -= 1;
  for (const region of deletionRegions(lines))
    if (region.to > from && region.to <= start) from = region.to;
  return from;
}

/** A `[policy.deployment]` table that confines these tools' results. */
function confinedResultsTable(tools: readonly string[]): string {
  return `[policy.deployment]\nconfined_results = [${tools.map((tool) => JSON.stringify(tool)).join(", ")}]`;
}

/** Where one quoted value stands in the text, and the list it is in. */
type StringSpan = {
  /** Its opening quote, and just past its closing one. */
  start: number;
  end: number;
  list: {
    /** The list's `[`. */
    open: number;
    /** Where the line of the key the list belongs to starts. */
    statement: number;
    /** Whether the list sits in another list or an inline table. */
    nested: boolean;
  } | null;
};

/**
 * The TOML text with its quoted values edited in place, the rest as written:
 * `edit` sees each value's text between its quotes, where it stands, and its
 * place in the text, and may replace it or add elements after it in its list.
 * Keys stay as they are; comments go through `comment`. Null for text the
 * scan cannot follow, which the caller writes out whole instead.
 */
function editedStrings(
  text: string,
  edit: (
    raw: string,
    site: StringSite,
    span: StringSpan,
  ) => { replace?: string; after?: string[] } | null,
  comment: (text: string) => string = (written) => written,
): string | null {
  type Frame =
    | { kind: "array"; strings: Set<string>; open: number }
    | { kind: "inline"; key: string[] };
  const stack: Frame[] = [];
  let out = "";
  let at = 0;
  let table: string[] = [];
  let assigned: string[] = [];
  let lineStart = true;
  let keyNext = false;
  let statement = 0;
  // A dotted key at `at`, copied out as written, up to its `=`.
  const readKey = (): string[] | null => {
    const keys: string[] = [];
    for (;;) {
      while (text[at] === " " || text[at] === "\t") out += text[at++];
      const char = text[at];
      if (char === '"' || char === "'") {
        const end = quotedEnd(text, at);
        if (end === null || text.startsWith(char.repeat(3), at)) return null;
        keys.push(unquote(text.slice(at, end)));
        out += text.slice(at, end);
        at = end;
      } else {
        const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(at, at + 256))?.[0];
        if (!bare) return null;
        keys.push(bare);
        out += bare;
        at += bare.length;
      }
      while (text[at] === " " || text[at] === "\t") out += text[at++];
      if (text[at] !== ".") break;
      out += ".";
      at += 1;
    }
    if (text[at] !== "=") return null;
    out += "=";
    at += 1;
    return keys;
  };
  while (at < text.length) {
    const char = text[at] as string;
    if (char === "\n") {
      out += char;
      at += 1;
      if (stack.length === 0) lineStart = true;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      out += char;
      at += 1;
      continue;
    }
    if (char === "#") {
      const end = text.indexOf("\n", at);
      const stop = end === -1 ? text.length : end;
      out += comment(text.slice(at, stop));
      at = stop;
      continue;
    }
    if (stack.length === 0 && lineStart) {
      lineStart = false;
      if (char === "[") {
        const line = text.slice(at, text.indexOf("\n", at) >>> 0);
        const header = ARRAY_HEADER.exec(line) ?? TABLE_HEADER.exec(line);
        if (!header) return null;
        table = (header[1] ?? "").match(KEY_SEGMENT)?.map(unquote) ?? [];
        assigned = [];
        out += header[0];
        at += header[0].length;
        continue;
      }
      statement = text.lastIndexOf("\n", at - 1) + 1;
      const keys = readKey();
      if (keys === null) return null;
      assigned = keys;
      continue;
    }
    if (keyNext) {
      keyNext = false;
      if (char === "}") {
        stack.pop();
        out += char;
        at += 1;
        continue;
      }
      const keys = readKey();
      const top = stack.at(-1);
      if (keys === null || top?.kind !== "inline") return null;
      top.key = keys;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = quotedEnd(text, at);
      if (end === null) return null;
      const quote = text.startsWith(char.repeat(3), at) ? char.repeat(3) : char;
      const raw = text.slice(at + quote.length, end - quote.length);
      const top = stack.at(-1);
      const path = [
        ...table,
        ...assigned,
        ...stack.flatMap((frame) => (frame.kind === "inline" ? frame.key : [])),
      ];
      const list = top?.kind === "array" ? top : null;
      const change = edit(
        raw,
        {
          path,
          key: path.at(-1) ?? null,
          element: list !== null,
          siblings: list?.strings ?? NONE,
        },
        {
          start: at,
          end,
          list: list
            ? { open: list.open, statement, nested: stack.length > 1 }
            : null,
        },
      );
      out += quote + (change?.replace ?? raw) + quote;
      if (list)
        for (const added of change?.after ?? []) {
          out += `, ${quote}${added}${quote}`;
          list.strings.add(added);
        }
      at = end;
      continue;
    }
    if (char === "[") {
      const strings = listStrings(text, at);
      if (strings === null) return null;
      stack.push({ kind: "array", strings, open: at });
    } else if (char === "{") {
      stack.push({ kind: "inline", key: [] });
      keyNext = true;
    } else if (char === "]" || char === "}") {
      if (stack.pop() === undefined) return null;
    } else if (char === "," && stack.at(-1)?.kind === "inline") keyNext = true;
    out += char;
    at += 1;
  }
  return stack.length === 0 ? out : null;
}

/** Where the string opening at `at` ends, past its closing quotes; null if it does not. */
function quotedEnd(text: string, at: number): number | null {
  const char = text[at] as string;
  const triple = text.startsWith(char.repeat(3), at);
  const quote = triple ? char.repeat(3) : char;
  let end = at + quote.length;
  while (end < text.length) {
    // Only a basic string escapes; a literal one has no escapes.
    if (char === '"' && text[end] === "\\") {
      end += 2;
      continue;
    }
    if (text.startsWith(quote, end)) {
      // A multi-line string may end in one or two quotes of its own.
      let close = end;
      for (
        let extra = 0;
        triple && extra < 2 && text[close + 3] === char;
        extra++
      )
        close += 1;
      return close + quote.length;
    }
    if (!triple && text[end] === "\n") return null;
    end += 1;
  }
  return null;
}

/** The strings written directly in the list that opens at `open`, as written. */
function listStrings(text: string, open: number): Set<string> | null {
  const strings = new Set<string>();
  let depth = 0;
  for (let at = open; at < text.length;) {
    const char = text[at] as string;
    if (char === "#") {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = quotedEnd(text, at);
      if (end === null) return null;
      const quote = text.startsWith(char.repeat(3), at) ? 3 : 1;
      if (depth === 1) strings.add(text.slice(at + quote, end - quote));
      at = end;
      continue;
    }
    if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return strings;
    }
    at += 1;
  }
  return null;
}

// =============================================================================
// A deleted server's guardrails: commented out under a note, and back again
// =============================================================================

/**
 * When the last MCP server whose tools carry a prefix is deleted, its
 * guardrails are commented out where they stand, each part under a note that
 * says who deleted the server and when, as the audit log records it. They no
 * longer govern anything, nor hold the name for the next server to take it,
 * and they come back when the server is restored. A rule goes whole; a line
 * that names the server among others stays without it, its old self kept
 * under it (`# was: …`); a list only the server filled goes with its key.
 */

/** Who deleted a server and when, for the note over its commented-out guardrails. */
export function deletionNote(params: {
  name: string;
  /** The server's environment, unless it was in the Default one. */
  environment?: string | null;
  actor: { name: string | null; email: string };
  at: Date;
}): string {
  const at = params.at.toISOString();
  const actor = params.actor.name?.replace(/\s+/g, " ").trim();
  return `${deletedServerLabel(params)} was deleted by ${actor ? `${actor} (${params.actor.email})` : params.actor.email} on ${at.slice(0, 10)} at ${at.slice(11, 16)} UTC`;
}

/**
 * How a deletion's note names the server: its name, and its environment
 * outside the Default one, which tells it from a server of the same name.
 */
export function deletedServerLabel(params: {
  name: string;
  environment?: string | null;
}): string {
  const one = (text: string) => text.replace(/\s+/g, " ").trim();
  return params.environment
    ? `${one(params.name)} in ${one(params.environment)}`
    : one(params.name);
}

/**
 * A policy document every server shares with one deleted server's guardrails
 * commented out under `note`: each `[[policy.tool]]` rule that is its own
 * (see `governsServerTool`), and each of its tools a list names and its
 * `[aliases.mcp]` target. The include entry of its own rules file stays, the
 * file staying too. The same text when nothing in it is the server's; null
 * for a text laid out in a way the edit cannot follow.
 */
export function withServerGuardrailsCommentedOut(params: {
  content: string;
  /**
   * The names its guardrails are written under: its tool prefix, and with it
   * a namespace only it is bound to.
   */
  prefix: string | readonly string[];
  note: string;
  /**
   * Whether the server's annotators, named `<prefix>.<name>`, go too: in its
   * own rules file, where they are its own.
   */
  annotators?: boolean;
}): string | null {
  return withServerGuardrailsOut(params, params.note);
}

/**
 * A policy document with one server's guardrails taken out of it for good, as
 * `withServerGuardrailsCommentedOut` comments them out: for a server that
 * moved, whose guardrails are written where it is now. The comments that
 * introduce a rule go with it. The same text when nothing in it is the
 * server's; null for a text laid out in a way the edit cannot follow.
 */
export function withServerGuardrailsRemoved(params: {
  content: string;
  prefix: string | readonly string[];
  annotators?: boolean;
}): string | null {
  return withServerGuardrailsOut(params, null);
}

/**
 * A policy document without these `[[policy.tool]]` rules, by their place
 * among them, and nothing else of it: the comments that introduce a rule go
 * with it, and so do its tool's entries in `confined_results` once no rule
 * left has its name. `[aliases.mcp]` lines, `include`, annotators and every
 * other list stay as written. The same text when no rule goes; null for a
 * text laid out in a way the edit cannot follow.
 */
export function withRulesRemoved(params: {
  content: string;
  rules: ReadonlySet<number>;
}): string | null {
  const { content, rules } = params;
  const entries = asRecord(parsePolicyToml(content)?.policy)?.tool;
  const listed = Array.isArray(entries) ? entries : [];
  const left = new Set(
    listed.flatMap((entry, index) => (rules.has(index) ? [] : [nameOf(entry)])),
  );
  const unconfined = new Set(
    listed.flatMap((entry, index) =>
      rules.has(index) && !left.has(nameOf(entry)) ? [nameOf(entry)] : [],
    ),
  );
  const confinedList = (path: readonly string[]) =>
    path.length === 3 &&
    path[0] === "policy" &&
    path[1] === "deployment" &&
    path[2] === "confined_results";
  return withEntriesOut({
    content,
    expected: (before) => withoutRulesValue({ before, rules, unconfined }),
    entry: (kind, _entry, index) => kind === "tool" && rules.has(index),
    element: (raw, path) => confinedList(path) && unconfined.has(raw),
    note: null,
  });
}

/** The document without the server's guardrails: under `note`, or gone when it is null. */
function withServerGuardrailsOut(
  params: {
    content: string;
    prefix: string | readonly string[];
    annotators?: boolean;
  },
  note: string | null,
): string | null {
  const prefixes =
    typeof params.prefix === "string" ? [params.prefix] : params.prefix;
  const server = { prefixes, annotators: params.annotators ?? false };
  return withEntriesOut({
    content: params.content,
    expected: (before) => commentedOutValue(before, [], server),
    entry: (kind, entry) => isServerEntry(asRecord(entry), kind, server),
    element: (raw, path) => isServerElement(raw, path, prefixes),
    note,
  });
}

/**
 * The document with the entries and list elements that go taken out of it:
 * under `note`, or gone when it is null. `expected` is the document the edit
 * must read back as; null when it does not, or the text is laid out in a way
 * the edit cannot follow.
 */
function withEntriesOut(params: {
  content: string;
  /** The document as the edit leaves it, from the document as written. */
  expected: (before: unknown) => unknown;
  /** Whether a `[[policy.<kind>]]` entry goes, by its place among them. */
  entry: (kind: "tool" | "annotator", entry: unknown, index: number) => boolean;
  /** Whether a list element outside the entries that go goes too. */
  element: (raw: string, path: readonly string[]) => boolean;
  note: string | null;
}): string | null {
  const { content, note } = params;
  const document = parsePolicyToml(content);
  if (!document) return content;
  const before = plainValue(document);
  const expected = params.expected(before);
  if (isDeepStrictEqual(expected, before)) return content;
  const lines = content.split("\n");
  const lineOf = (offset: number) =>
    content.slice(0, offset).split("\n").length - 1;
  // Ranges of lines commented out whole, from `from` up to `to`.
  const ranges: Array<{ from: number; to: number; indent: string }> = [];
  for (const kind of ["tool", "annotator"] as const) {
    const listed = asRecord(asRecord(before)?.policy)?.[kind];
    const entries = Array.isArray(listed) ? listed : [];
    const own = entries.map((entry, index) => params.entry(kind, entry, index));
    if (!own.some(Boolean)) continue;
    const headers = arrayHeaderLines(content, ["policy", kind]);
    // The n-th header opens the n-th entry only when every entry has one.
    if (headers.length !== entries.length) return null;
    for (const [index, mine] of own.entries()) {
      if (!mine) continue;
      const start = (headers[index] as number) - 1;
      ranges.push({
        // Taken out for good, an entry takes the comments over it along.
        from: note === null ? introducedFrom(lines, start) : start,
        to: ruleBlockEnd(lines, start, kind),
        indent: "",
      });
    }
  }
  const inRule = (line: number) =>
    ranges.some((range) => line >= range.from && line < range.to);
  const spans: Array<
    { start: number; end: number } & NonNullable<StringSpan["list"]>
  > = [];
  const scanned = editedStrings(content, (raw, site, span) => {
    if (
      span.list &&
      params.element(raw, site.path) &&
      !inRule(lineOf(span.start))
    )
      spans.push({ start: span.start, end: span.end, ...span.list });
    return null;
  });
  if (scanned === null) return null;
  // A list the server alone filled goes with its key, every line of it.
  const emptied = new Set<number>();
  for (const open of new Set(spans.map((span) => span.open))) {
    const close = listClose(content, open);
    if (close === null) return null;
    const mine = spans.filter((span) => span.open === open);
    let left = content.slice(open + 1, close);
    for (const span of [...mine].reverse())
      left =
        left.slice(0, span.start - open - 1) + left.slice(span.end - open - 1);
    if (left.replace(/#[^\n]*/g, "").replace(/[\s,]/g, "") !== "") continue;
    const first = mine[0] as (typeof mine)[number];
    // Commenting out a list inside an inline table takes the table along.
    if (first.nested) return null;
    const from = lineOf(first.statement);
    ranges.push({
      // Taken out for good, a key takes the comments over it along.
      from: note === null ? introducedFrom(lines, from) : from,
      to: lineOf(close) + 1,
      indent: /^[ \t]*/.exec(lines[from] as string)?.[0] ?? "",
    });
    emptied.add(open);
  }
  // The rest: each line kept without the server's names, or commented out
  // when nothing else is left on it.
  const edits = new Map<number, { rewritten: string; indent: string }>();
  const byLine = new Map<number, Array<{ start: number; end: number }>>();
  for (const span of spans) {
    if (emptied.has(span.open)) continue;
    const line = lineOf(span.start);
    if (lineOf(span.end) !== line) return null;
    const lineStart = content.lastIndexOf("\n", span.start - 1) + 1;
    byLine.set(line, [
      ...(byLine.get(line) ?? []),
      { start: span.start - lineStart, end: span.end - lineStart },
    ]);
  }
  for (const [line, removed] of byLine) {
    const written = lines[line] as string;
    const indent = /^[ \t]*/.exec(written)?.[0] ?? "";
    const rewritten = withoutSpans(written, removed);
    if (/^\s*(#.*)?$/.test(rewritten))
      ranges.push({ from: line, to: line + 1, indent });
    else edits.set(line, { rewritten, indent });
  }
  ranges.sort((a, b) => a.from - b.from);
  for (const [index, range] of ranges.entries()) {
    const next = ranges[index + 1];
    if (next && next.from < range.to) return null;
    for (const line of edits.keys())
      if (line >= range.from && line < range.to) return null;
  }
  const out: string[] = [];
  for (let index = 0; index < lines.length;) {
    const range = ranges.find((candidate) => candidate.from === index);
    if (range) {
      index = range.to;
      if (note === null) {
        // One blank line stays between what stood on either side.
        if (out.at(-1)?.trim() === "" || out.length === 0)
          while (lines[index]?.trim() === "") index += 1;
        continue;
      }
      out.push(`${range.indent}# ${note}; ${COMMENTED_OUT}`);
      for (let line = range.from; line < range.to; line++)
        out.push(commentedLine(lines[line] as string, range.indent));
      // A comment right after would read as part of it when it comes back.
      if (lines[index]?.startsWith(`${range.indent}#`)) out.push("");
      continue;
    }
    const edit = edits.get(index);
    const written = lines[index] as string;
    if (edit && note === null) out.push(edit.rewritten);
    else if (edit)
      out.push(
        `${edit.indent}# ${note}; ${LEFT_OUT}`,
        edit.rewritten,
        `${edit.indent}${WAS}${written.slice(edit.indent.length)}`,
      );
    else out.push(written);
    index += 1;
  }
  const text = (
    note === null ? withoutEmptiedTableHeaders(out, lines) : out
  ).join("\n");
  const reread = parsePolicyToml(text);
  return reread &&
    isDeepStrictEqual(
      withoutEmptyTables(plainValue(reread)),
      withoutEmptyTables(expected),
    )
    ? text
    : null;
}

/**
 * The lines without each `[table]` header a removal left nothing under: only
 * blank lines and comments up to the next header, or the end. The comments
 * stay, over what they introduce. A header that stood over nothing in
 * `before` stays as written.
 */
function withoutEmptiedTableHeaders(
  lines: readonly string[],
  before: readonly string[],
): string[] {
  const stoodEmpty = new Set(
    emptyTableHeaders(before).map((index) => (before[index] as string).trim()),
  );
  const emptied = new Set(
    emptyTableHeaders(lines).filter(
      (index) => !stoodEmpty.has((lines[index] as string).trim()),
    ),
  );
  if (emptied.size === 0) return [...lines];
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!emptied.has(index)) {
      out.push(lines[index] as string);
      continue;
    }
    // The blank lines under it go too.
    while ((lines[index + 1] as string | undefined)?.trim() === "") index += 1;
  }
  // What stood last keeps one line end, and no blank lines after it.
  while (out.length > 1 && out.at(-1) === "" && out.at(-2)?.trim() === "")
    out.pop();
  return out;
}

/**
 * The index of each `[table]` header with only blank lines and comments up
 * to the next header, or the end.
 */
function emptyTableHeaders(lines: readonly string[]): number[] {
  return lines.flatMap((line, index) => {
    if (!TABLE_HEADER.test(line)) return [];
    let next = index + 1;
    while (next < lines.length && /^\s*(#.*)?$/.test(lines[next] as string))
      next += 1;
    const under = lines[next];
    return under === undefined ||
      TABLE_HEADER.test(under) ||
      ARRAY_HEADER.test(under)
      ? [index]
      : [];
  });
}

/**
 * A deleted server's own rules file with all it holds commented out under
 * `note`: its rules, its annotators and its tools' `confined_results`. The
 * `[policy]` version every included file starts with stays, so the file
 * still reads as one, holding nothing. Null as for a shared document.
 */
export function commentedOutServerFile(params: {
  content: string;
  prefix: string | readonly string[];
  note: string;
}): string | null {
  return withServerGuardrailsCommentedOut({ ...params, annotators: true });
}

/**
 * When the server a deletion's note names was last deleted with guardrails of
 * its own, among the documents given: the note's date and time,
 * `YYYY-MM-DDTHH:MM`. Null when none of them holds any.
 */
export function lastDeletionOf(params: {
  contents: readonly string[];
  /** How the deletion's note names the server: see `deletedServerLabel`. */
  label: string;
}): string | null {
  let last: string | null = null;
  for (const content of params.contents)
    for (const region of deletionRegions(content.split("\n")))
      if (
        regionIsOf(region, params.label) &&
        (last === null || region.stamp > last)
      )
        last = region.stamp;
  return last;
}

/**
 * A policy document every server shares with the server's guardrails
 * uncommented that its deletion at `deleted` (see `lastDeletionOf`)
 * commented out. The same text when it holds none; null when one of them was
 * changed since in a way that cannot be taken back here.
 */
export function withServerGuardrailsRestored(params: {
  content: string;
  label: string;
  deleted: string;
}): string | null {
  const lines = params.content.split("\n");
  const regions = deletionRegions(lines).filter(
    (region) =>
      region.stamp === params.deleted && regionIsOf(region, params.label),
  );
  if (regions.length === 0) return params.content;
  const out: string[] = [];
  let index = 0;
  for (const region of regions) {
    const restored = restoredRegion(region);
    if (restored === null) return null;
    out.push(...lines.slice(index, region.from), ...restored);
    index = region.to;
  }
  out.push(...lines.slice(index));
  const text = out.join("\n");
  return parsePolicyToml(text) ? text : null;
}

/**
 * Whether a server's own rules file holds anything but the `[policy]`
 * version: one a deletion commented out holds nothing.
 */
export function serverFileHoldsRules(content: string): boolean {
  const document = parsePolicyToml(content);
  if (!document) return true;
  const policy = asRecord(document.policy);
  const rest = withoutEmptyTables(
    plainValue(
      policy
        ? {
            ...document,
            policy: Object.fromEntries(
              Object.entries(policy).filter(([key]) => key !== "version"),
            ),
          }
        : document,
    ),
  );
  return Object.keys(rest as object).length > 0;
}

const COMMENTED_OUT = "commented out:";
const LEFT_OUT = "left out of the next line:";
const WAS = "# was: ";
const DELETION_NOTE =
  /^([ \t]*)# (.+ was deleted by .+ on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) UTC); (commented out:|left out of the next line:)$/;

/** One part of a deleted server's guardrails, under its note. */
type DeletionRegion = {
  /** The note's line, and the line after the part. */
  from: number;
  to: number;
  stamp: string;
  /** The note: who deleted which server, and when. */
  note: string;
} & (
  | {
      kind: "commented";
      /** The lines commented out, uncommented. */
      body: string[];
    }
  | {
      kind: "left-out";
      /** The line as it stands, and as it was before; null when the shape broke. */
      written: string | null;
      was: string | null;
    }
);

/** Every part under a deletion note, in text order. */
function deletionRegions(lines: readonly string[]): DeletionRegion[] {
  const regions: DeletionRegion[] = [];
  for (let index = 0; index < lines.length; index++) {
    const note = DELETION_NOTE.exec(lines[index] as string);
    if (!note) continue;
    const indent = note[1] ?? "";
    const stamp = `${note[3]}T${note[4]}`;
    const said = note[2] ?? "";
    if (note[5] === COMMENTED_OUT) {
      let end = index + 1;
      while (
        end < lines.length &&
        !DELETION_NOTE.test(lines[end] as string) &&
        isCommentedLine(lines[end] as string, indent)
      )
        end += 1;
      regions.push({
        from: index,
        to: end,
        stamp,
        note: said,
        kind: "commented",
        body: lines
          .slice(index + 1, end)
          .map((line) =>
            line === `${indent}#`
              ? ""
              : `${indent}${line.slice(indent.length + 2)}`,
          ),
      });
      index = end - 1;
      continue;
    }
    const written = lines[index + 1];
    const was = lines[index + 2];
    const kept =
      written !== undefined &&
      !/^\s*#/.test(written) &&
      was?.startsWith(`${indent}${WAS}`) === true;
    regions.push({
      from: index,
      to: kept ? index + 3 : index + 1,
      stamp,
      note: said,
      kind: "left-out",
      written: kept ? written : null,
      was:
        kept && was
          ? `${indent}${was.slice(indent.length + WAS.length)}`
          : null,
    });
    if (kept) index += 2;
  }
  return regions;
}

/** Whether the part under a deletion note is of the server it names. */
function regionIsOf(region: DeletionRegion, label: string): boolean {
  return region.note.startsWith(`${label} was deleted by `);
}

/**
 * Whether one `[[policy.tool]]` or `[[policy.annotator]]` entry is the
 * server's own: a rule that governs its tools, or, where its annotators go
 * too, an annotator named `<prefix>.<name>`.
 */
function isServerEntry(
  entry: Record<string, unknown> | null,
  kind: "tool" | "annotator",
  server: { prefixes: readonly string[]; annotators: boolean },
): boolean {
  if (!entry) return false;
  if (kind === "tool")
    return server.prefixes.some((prefix) => governsServerTool(prefix, entry));
  return (
    server.annotators &&
    server.prefixes.some((prefix) => nameOf(entry).startsWith(`${prefix}.`))
  );
}

/** The lines a part comes back as; null when its line changed since. */
function restoredRegion(region: DeletionRegion): string[] | null {
  if (region.kind === "commented") return region.body;
  if (region.written === null || region.was === null) return null;
  const { was, written } = region;
  // Only a line still as the deletion left it takes its old self back: the
  // line as it was, less the values it no longer holds.
  const kept = new Set(quotedValues(written));
  const removed = quotedSpans(was).filter(
    (span) => !kept.has(was.slice(span.start + 1, span.end - 1)),
  );
  return removed.length > 0 && withoutSpans(was, removed) === written
    ? [was]
    : null;
}

/**
 * The document a deletion leaves: the server's rules gone, its names out of
 * every list but `include`, and a list only they filled gone with its key.
 */
function commentedOutValue(
  value: unknown,
  path: string[],
  server: { prefixes: readonly string[]; annotators: boolean },
): unknown {
  if (Array.isArray(value)) {
    const kind =
      path.length === 2 &&
      path[0] === "policy" &&
      (path[1] === "tool" || path[1] === "annotator")
        ? path[1]
        : null;
    return value.flatMap((entry) => {
      if (kind && isServerEntry(asRecord(entry), kind, server)) return [];
      if (typeof entry === "string")
        return isServerElement(entry, path, server.prefixes) ? [] : [entry];
      return [commentedOutValue(entry, path, server)];
    });
  }
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(table)) {
    const after = commentedOutValue(entry, [...path, key], server);
    if (
      Array.isArray(entry) &&
      entry.length > 0 &&
      Array.isArray(after) &&
      after.length === 0
    )
      continue;
    out[key] = after;
  }
  return out;
}

/**
 * The document `withRulesRemoved` leaves: those rules gone, the tools no rule
 * left names out of `confined_results`, and a list they emptied gone with its
 * key, as a deletion leaves one.
 */
function withoutRulesValue(params: {
  before: unknown;
  rules: ReadonlySet<number>;
  unconfined: ReadonlySet<string>;
}): unknown {
  const document = asRecord(params.before) ?? {};
  const policy = asRecord(document.policy);
  if (!policy) return params.before;
  const { tool, deployment, ...rest } = policy;
  const rules = Array.isArray(tool)
    ? tool.filter((_, index) => !params.rules.has(index))
    : tool;
  const settings = asRecord(deployment);
  const confined = settings?.confined_results;
  const kept = Array.isArray(confined)
    ? confined.filter(
        (name) => typeof name !== "string" || !params.unconfined.has(name),
      )
    : confined;
  const emptied = (from: unknown, to: unknown) =>
    Array.isArray(from) &&
    from.length > 0 &&
    Array.isArray(to) &&
    to.length === 0;
  const { confined_results: _confined, ...others } = settings ?? {};
  return {
    ...document,
    policy: {
      ...rest,
      ...(tool === undefined || emptied(tool, rules) ? {} : { tool: rules }),
      ...(deployment === undefined
        ? {}
        : {
            deployment: settings
              ? {
                  ...others,
                  ...(confined === undefined || emptied(confined, kept)
                    ? {}
                    : { confined_results: kept }),
                }
              : deployment,
          }),
    },
  };
}

/**
 * Whether a list element is the server's: its `[aliases.mcp]` target, or one
 * of its tools. The include entry of its own file is not: the file stays.
 */
function isServerElement(
  raw: string,
  path: readonly string[],
  prefixes: readonly string[],
): boolean {
  if (path[0] === "include") return false;
  if (path.length === 3 && path[0] === "aliases" && path[1] === "mcp")
    return prefixes.includes(raw);
  return prefixes.some((prefix) => renamedTool(raw, prefix, prefix) !== null);
}

/** A parsed value with every empty table left out, for comparing two documents. */
function withoutEmptyTables(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmptyTables);
  const table = asRecord(value);
  if (!table || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(table)) {
    const kept = withoutEmptyTables(entry);
    const inner = asRecord(kept);
    if (inner && !(kept instanceof Date) && Object.keys(inner).length === 0)
      continue;
    out[key] = kept;
  }
  return out;
}

/** One line commented out under a note indented by `indent`. */
function commentedLine(line: string, indent: string): string {
  const rest = line.startsWith(indent)
    ? line.slice(indent.length)
    : line.trimStart();
  return rest.trim() === "" ? `${indent}#` : `${indent}# ${rest}`;
}

/** Whether a line is commented out under a note indented by `indent`. */
function isCommentedLine(line: string, indent: string): boolean {
  return line === `${indent}#` || line.startsWith(`${indent}# `);
}

/** A line without the quoted values at `spans`, with a comma beside each. */
function withoutSpans(
  line: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
): string {
  let out = line;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    const after = /^\s*,[ \t]*/.exec(out.slice(span.end))?.[0];
    if (after !== undefined) {
      out = out.slice(0, span.start) + out.slice(span.end + after.length);
      continue;
    }
    const before = /,[ \t]*$/.exec(out.slice(0, span.start))?.[0] ?? "";
    out = out.slice(0, span.start - before.length) + out.slice(span.end);
  }
  return out;
}

/** The quoted values written on a line, with their quotes, outside comments. */
function quotedSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (let at = 0; at < text.length;) {
    const char = text[at] as string;
    if (char === "#") {
      const end = text.indexOf("\n", at);
      if (end === -1) break;
      at = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = quotedEnd(text, at);
      if (end === null) break;
      if (!text.startsWith(char.repeat(3), at)) spans.push({ start: at, end });
      at = end;
      continue;
    }
    at += 1;
  }
  return spans;
}

/** The single-line quoted values written in a text, as written between their quotes. */
function quotedValues(text: string): string[] {
  return quotedSpans(text).map((span) =>
    text.slice(span.start + 1, span.end - 1),
  );
}

/** Where the list opening at `open` closes; null if it does not. */
function listClose(text: string, open: number): number | null {
  let depth = 0;
  for (let at = open; at < text.length;) {
    const char = text[at] as string;
    if (char === "#") {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = quotedEnd(text, at);
      if (end === null) return null;
      at = end;
      continue;
    }
    if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return at;
    }
    at += 1;
  }
  return null;
}

/**
 * The trailers of a commit that comments out a deleted server's guardrails,
 * or uncomments them when it is restored: the tool prefix, and the note the
 * policy check writes again, or the deletion they come back from.
 */
const COMMENTS_OUT_TRAILER = "Comments-out-guardrails";
const REMOVES_TRAILER = "Removes-guardrails";
const DELETION_NOTE_TRAILER = "Deletion-note";
const RESTORES_TRAILER = "Restores-guardrails";
const REMOVES_IN_ENVIRONMENT_TRAILER = "Removes-environment-guardrails";

/**
 * A deleted server's guardrails: deleted, or commented out (as deletions did
 * before), or uncommented.
 */
export type GuardrailsDeletion =
  | {
      kind: "remove";
      /** The names they are written under, the server's tool prefix first. */
      names: string[];
      /**
       * Its rules in its own environment's folder, which go too: the
       * environment's key, and the server's tool prefix there.
       */
      environment?: { key: string; prefix: string };
    }
  | {
      kind: "comment-out";
      /** The names they are written under, the server's tool prefix first. */
      names: string[];
      note: string;
    }
  | {
      kind: "restore";
      prefix: string;
      /** The deletion they come back from, and how its note names the server. */
      deleted: string;
      label: string;
    };

/** A commit message with the trailers of a deletion's commented-out guardrails. */
export function withGuardrailsDeletion(
  message: string,
  change: GuardrailsDeletion,
): string {
  const trimmed = message.trimEnd();
  const paragraphs = trimmed.split("\n\n");
  const trailers =
    paragraphs.length > 1 &&
    (paragraphs.at(-1) ?? "")
      .split("\n")
      .every((line) => /^[A-Za-z][A-Za-z-]*:\s/.test(line));
  const one = (text: string) => text.replace(/\s+/g, " ").trim();
  const added =
    change.kind === "remove"
      ? [
          ...(change.names.length > 0
            ? [`${REMOVES_TRAILER}: ${change.names.join(" ")}`]
            : []),
          ...(change.environment
            ? [
                `${REMOVES_IN_ENVIRONMENT_TRAILER}: ${change.environment.key} ${change.environment.prefix}`,
              ]
            : []),
        ].join("\n")
      : change.kind === "comment-out"
        ? `${COMMENTS_OUT_TRAILER}: ${change.names.join(" ")}\n${DELETION_NOTE_TRAILER}: ${one(change.note)}`
        : `${RESTORES_TRAILER}: ${change.prefix} ${change.deleted} ${one(change.label)}`;
  return `${trimmed}${trailers ? "\n" : "\n\n"}${added}`;
}

/** The one deletion change a commit message names; null for none, several or a malformed one. */
export function guardrailsDeletionOf(
  message: string | undefined | null,
): GuardrailsDeletion | null {
  const found: GuardrailsDeletion[] = [];
  const notes: string[] = [];
  const environments: Array<{ key: string; prefix: string }> = [];
  for (const raw of (message ?? "").split("\n")) {
    const line = raw.trim();
    const out =
      /^Comments-out-guardrails:\s*([a-z0-9_.-]+(?: [a-z0-9_.-]+)*)$/.exec(
        line,
      );
    if (out?.[1])
      found.push({ kind: "comment-out", names: out[1].split(" "), note: "" });
    const removes =
      /^Removes-guardrails:\s*([a-z0-9_.-]+(?: [a-z0-9_.-]+)*)$/.exec(line);
    if (removes?.[1])
      found.push({ kind: "remove", names: removes[1].split(" ") });
    const inEnvironment =
      /^Removes-environment-guardrails:\s*([a-z0-9-]+) ([a-z0-9_.-]+)$/.exec(
        line,
      );
    if (inEnvironment?.[1] && inEnvironment[2])
      environments.push({ key: inEnvironment[1], prefix: inEnvironment[2] });
    const back =
      /^Restores-guardrails:\s*([a-z0-9_.-]+)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\s+(\S.*)$/.exec(
        line,
      );
    if (back?.[1] && back[2] && back[3])
      found.push({
        kind: "restore",
        prefix: back[1],
        deleted: back[2],
        label: back[3],
      });
    const note = /^Deletion-note:\s*(.+)$/.exec(line);
    if (note?.[1]) notes.push(note[1].trim());
  }
  // A server's rules in its environment's folder go with a deletion's, or
  // alone when no name outside the folder is its own.
  const [environment] = environments;
  if (environments.length > 1) return null;
  if (environment && found.length === 0)
    return notes.length === 0
      ? { kind: "remove", names: [], environment }
      : null;
  const [change] = found;
  if (found.length !== 1 || !change) return null;
  if (environment && change.kind !== "remove") return null;
  if (change.kind === "remove")
    return notes.length === 0
      ? { ...change, ...(environment ? { environment } : {}) }
      : null;
  if (change.kind === "restore") return notes.length === 0 ? change : null;
  const [note] = notes;
  // The note is written into the policy as a comment, so it must read as one.
  return notes.length === 1 && note && !/[\r\n]/.test(note)
    ? { ...change, note }
    : null;
}

// =============================================================================
// Who asked: the trailer Archestra writes into the commits it makes
// =============================================================================

/**
 * The trailer a commit Archestra makes for a person carries. GitHub signs a
 * commit the App makes through its API only while the App is its author and
 * committer, so the person who asked is named in the message, which the
 * signature covers, and never as the git author.
 */
const REQUESTED_BY_TRAILER = "Requested-by";

/** A commit message with the requester's trailer. */
export function withRequester(message: string, email: string): string {
  return `${message.trimEnd()}\n\n${REQUESTED_BY_TRAILER}: ${email}`;
}

/** The one requester a commit message names, lowercased; null for none or several. */
export function requesterOf(message: string | undefined | null): string | null {
  const emails = new Set<string>();
  for (const line of (message ?? "").split("\n")) {
    const match = /^Requested-by:\s*(\S+@\S+)\s*$/i.exec(line.trim());
    if (match?.[1]) emails.add(match[1].toLowerCase());
  }
  const [email] = [...emails];
  return emails.size === 1 && email ? email : null;
}

/**
 * The trailer of a commit that carries a server's guardrails over to its
 * clone or its new name: the mode and both tool prefixes, which the policy
 * check reads to tell the change is that carry-over and nothing more.
 */
const CARRIES_GUARDRAILS_TRAILER = "Carries-guardrails";

/** One server's guardrails carried over from one tool prefix to another. */
export type CarryOver = { mode: CarryOverMode; from: string; to: string };

/** A commit message with the carry-over's trailer, after any other trailer. */
export function withCarryOver(message: string, carry: CarryOver): string {
  const trimmed = message.trimEnd();
  const paragraphs = trimmed.split("\n\n");
  const trailers =
    paragraphs.length > 1 &&
    (paragraphs.at(-1) ?? "")
      .split("\n")
      .every((line) => /^[A-Za-z][A-Za-z-]*:\s/.test(line));
  return `${trimmed}${trailers ? "\n" : "\n\n"}${CARRIES_GUARDRAILS_TRAILER}: ${carry.mode} ${carry.from} ${carry.to}`;
}

/** The one carry-over a commit message names; null for none or several. */
export function carryOverOf(
  message: string | undefined | null,
): CarryOver | null {
  const named = new Map<string, CarryOver>();
  for (const line of (message ?? "").split("\n")) {
    const match =
      /^Carries-guardrails:\s*(copy|move)\s+([a-z0-9_-]+)\s+([a-z0-9_-]+)$/.exec(
        line.trim(),
      );
    if (match?.[1] && match[2] && match[3])
      named.set(match[0], {
        mode: match[1] as CarryOverMode,
        from: match[2],
        to: match[3],
      });
  }
  const [carry] = [...named.values()];
  return named.size === 1 && carry && carry.from !== carry.to ? carry : null;
}
