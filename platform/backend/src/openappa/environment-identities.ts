import { buildFullToolName, parseFullToolName } from "@archestra/shared";
import { DEFAULT_ENVIRONMENT_KEY } from "@/openappa/environment-key";
import { ruleNamespace } from "@/openappa/environment-levels";
import { asRecord, parsePolicyToml } from "@/openappa/policy-text";

/**
 * MCP servers by environment, as a composed policy tells them apart.
 *
 * Rules match a tool by its server's name, and two environments can each hold
 * a server of the same name. Where composition tells a named environment's
 * servers apart (see `environment-levels.ts`), each one is its own identity
 * to OpenAPPA: `<prefix>.<environment key>`, the key being the environment's
 * id. A prefix never holds a `.`, so no server's own prefix is ever another's
 * identity. The built-in environment's servers have no identity: they are
 * ruled under their plain prefix.
 *
 * These names are written by composition alone: the policy and the named
 * environments' own levels name servers by their plain prefix. This module
 * reads them back from a composed document.
 */

/** A server's identity: its prefix, with its environment's key where one tells it apart. */
export function serverIdentity(params: {
  prefix: string;
  environmentKey: string | null;
}): string {
  return params.environmentKey === null
    ? params.prefix
    : `${params.prefix}.${params.environmentKey}`;
}

/**
 * The name a call is ruled under: `<prefix>.<key>__<tool>` for a server in
 * the named environment with this key, where the composed policy binds that
 * identity. Any other name is ruled as it is: a tool of the built-in
 * environment's server, always; a built-in server's tool, which serves every
 * environment; a tool no server carries; or a server the policy was not
 * composed for yet.
 */
export function environmentTool(params: {
  tool: string;
  environmentKey: string;
  bound: ReadonlySet<string>;
}): string {
  if (params.environmentKey === DEFAULT_ENVIRONMENT_KEY) return params.tool;
  const { serverName, toolName } = parseFullToolName(params.tool);
  if (serverName === null) return params.tool;
  const identity = serverIdentity({
    prefix: serverName,
    environmentKey: params.environmentKey,
  });
  return params.bound.has(identity)
    ? buildFullToolName(identity, toolName)
    : params.tool;
}

/**
 * The names composition alone writes into a composed policy. No agent holds a
 * tool under one and no person wrote one, so nothing a person or an agent
 * reads shows one: see `plainToolNames`.
 */
export type ComposedNames = {
  /**
   * Each server identity the policy names, `<prefix>.<key>`: the ones it
   * binds, and the ones an environment's rules are written under for a server
   * it does not hold yet.
   */
  identities: ReadonlySet<string>;
  /** Each annotator an environment declares, as composed: `<name>.<key>`. */
  annotators: ReadonlySet<string>;
};

/**
 * The names composition wrote into a composed document: the ones that end in
 * an environment's key, which is its id. The policy's author can write a name
 * with a `.` too, a host as an alias target or a battery's annotator, so a
 * name counts only by that ending.
 */
export function composedNames(composed: string): ComposedNames {
  const document = parsePolicyToml(composed);
  const policy = asRecord(document?.policy);
  return {
    identities: new Set(
      keyed([
        ...boundTargets(document),
        ...Object.keys(aliasTable(document)),
        ...records(policy?.tool).map(ruleNamespace),
      ]),
    ),
    annotators: new Set(
      keyed(records(policy?.annotator).map((entry) => entry.name)),
    ),
  };
}

/**
 * A text the runtime wrote, with each tool named the way it is called. The
 * runtime rules a call under its server's identity and names it so in what
 * it says: a block, the retry after a remedy, a validation's result. No agent
 * holds a tool of that name and no reviewer knows it, so each
 * `<prefix>.<key>__` the composed policy names reads `<prefix>__` here, and
 * each `mcp/<prefix>.<key>/` reads `mcp/<prefix>/`. A list that then names
 * one tool once per environment names it once. An environment's annotator,
 * which the runtime names between backticks, reads by the name its policy
 * declares.
 *
 * A retry repeats the call's arguments, which the runtime compares with the
 * released call: they stay as they are. Only a retry through the dispatch
 * tool, whose arguments start with the tool to run, has that tool renamed.
 * A review prints the call's arguments too: see `plainReviewText`.
 */
export function plainToolNames(params: {
  text: string;
  names: ComposedNames;
}): string {
  const { text, names } = params;
  if (isEmpty(names) || !text.includes(".")) return text;
  const at = text.indexOf(RETRY_ARGUMENTS);
  if (at < 0) return plainWords(text, names);
  const split = at + RETRY_ARGUMENTS.length;
  const repeated = text.slice(split);
  const target = DISPATCH_TARGET.exec(repeated)?.[0] ?? "";
  return (
    plainWords(text.slice(0, split), names) +
    plainIdentities(target, names) +
    repeated.slice(target.length)
  );
}

/**
 * A review's text with its tool named the way it is called. A review prints
 * the call a person rules on: its arguments, a shell command and its
 * description, and the hint the policy's author wrote. Those are not the
 * runtime's words and stay exactly as they are, so a person approves the call
 * that runs. In each review only three places are rewritten: the headline's
 * row when it shows the call, the `Tool:` line, and the lines on what the
 * ruling covers, where only names between backticks change: a recipient
 * is the call's own, or the policy author's.
 *
 * One text can hold several reviews, one per authority that rules on the
 * call, each with its own headline: each is read on its own. A review's call
 * is the last `Tool:` line before its coverage: arguments are printed with no
 * raw line break, so only a hint, which comes first, can hold such a line. A
 * text laid out any other way is returned as it is.
 */
export function plainReviewText(params: {
  text: string;
  names: ComposedNames;
}): string {
  const { text, names } = params;
  if (isEmpty(names) || !text.includes(".")) return text;
  const starts = reviewStarts(text);
  return starts
    .map((start, at) => plainReview(text.slice(start, starts[at + 1]), names))
    .join("");
}

/**
 * One tool's name out of a text of the runtime's: a reviewed call's own.
 * Where the composed names are not at hand, every name that ends in an
 * environment's id is read as composed.
 */
export function plainToolName(params: {
  tool: string;
  names?: ComposedNames;
}): string {
  const { tool, names } = params;
  if (!names) return tool.replace(KEYED_TOOL, "$1");
  return isEmpty(names) ? tool : plainIdentities(tool, names);
}

/**
 * An annotator's name as its policy declares it: composition adds its
 * environment's key, which is its id, to the name of one a named environment
 * declares.
 */
export function plainAnnotatorName(name: string): string {
  return name.replace(KEY_SUFFIX, "");
}

/**
 * The identities a composed document binds under `[aliases.mcp]`: a call
 * reported as one of them meets the rules composed for it. One outside it was
 * composed for no server yet, and reports its bare name instead.
 */
export function boundIdentities(composed: string): ReadonlySet<string> {
  return new Set(boundTargets(parsePolicyToml(composed)));
}

/** The `[aliases.mcp]` table as a document writes it: namespace → targets. */
export function serverAliases(content: string): Map<string, string[]> {
  return new Map(
    Object.entries(aliasTable(parsePolicyToml(content))).map(
      ([namespace, targets]) => [
        namespace,
        Array.isArray(targets)
          ? targets.filter(
              (target): target is string => typeof target === "string",
            )
          : [],
      ],
    ),
  );
}

/** One MCP server as rules reach it: its tool prefix and its identity. */
export type BoundServer = { prefix: string; identity: string };

/**
 * A server name as rules and aliases write one, in its parts: the tool
 * prefix, and the environment's key when it names one environment's server
 * (`payments_api.launch`). A prefix never holds a `.`.
 */
export function namespaceParts(namespace: string): {
  prefix: string;
  environmentKey: string | null;
} {
  const dot = namespace.indexOf(".");
  return dot < 0
    ? { prefix: namespace, environmentKey: null }
    : {
        prefix: namespace.slice(0, dot),
        environmentKey: namespace.slice(dot + 1),
      };
}

/**
 * The servers a rules namespace reaches, as composition resolves it: the
 * targets an `[aliases.mcp]` line binds it to, or itself when no line does or
 * the line lists none. A bare target is that name's server in every
 * environment, `<prefix>.<key>` one environment's. Rules written under the
 * namespace govern exactly these.
 */
export function reachedBy(params: {
  aliases: ReadonlyMap<string, readonly string[]>;
  namespace: string;
}): Array<{ prefix: string; environmentKey: string | null }> {
  const bound = params.aliases.get(params.namespace) ?? [];
  const targets = bound.length > 0 ? bound : [params.namespace];
  return [...new Set(targets)].map(namespaceParts);
}

/**
 * The rule namespaces that reach a server: each alias whose targets name its
 * identity, or its prefix for every environment's server of that name; its
 * identity itself; and its bare prefix, which every environment's server of
 * that name shares. A name that is an alias stands for its targets alone.
 */
export function namespacesOf(params: {
  aliases: ReadonlyMap<string, readonly string[]>;
  server: BoundServer;
}): string[] {
  const { aliases, server } = params;
  const reached = [...aliases]
    .filter(([, targets]) =>
      targets.some(
        (target) => target === server.identity || target === server.prefix,
      ),
    )
    .map(([namespace]) => namespace);
  return [
    ...new Set([
      ...(aliases.has(server.identity) ? [] : [server.identity]),
      ...reached,
      ...(aliases.has(server.prefix) ? [] : [server.prefix]),
    ]),
  ];
}

// ===

type PolicyDocument = ReturnType<typeof parsePolicyToml>;

/** A document's `[aliases.mcp]` table, under either spelling. */
function aliasTable(document: PolicyDocument): Record<string, unknown> {
  return (
    asRecord(document?.server_aliases) ??
    asRecord(asRecord(document?.aliases)?.mcp) ??
    {}
  );
}

/** The identities among a document's alias targets. */
function boundTargets(document: PolicyDocument): string[] {
  return Object.values(aliasTable(document)).flatMap((targets) =>
    Array.isArray(targets)
      ? targets.filter(
          (target): target is string =>
            typeof target === "string" && target.includes("."),
        )
      : [],
  );
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => {
        const record = asRecord(entry);
        return record ? [record] : [];
      })
    : [];
}

/** The names among `names` that end in an environment's key. */
function keyed(names: readonly unknown[]): string[] {
  return names.filter(
    (name): name is string => typeof name === "string" && KEY_SUFFIX.test(name),
  );
}

function isEmpty(names: ComposedNames): boolean {
  return names.identities.size === 0 && names.annotators.size === 0;
}

/** The runtime's own words, with composed names read back as plain ones. */
function plainWords(text: string, names: ComposedNames): string {
  const tools = plainIdentities(plainLists(text, names), names);
  return names.annotators.size === 0
    ? tools
    : tools.replace(BACKTICKED_NAME, (quoted: string, name: string) =>
        names.annotators.has(name) ? `\`${plainAnnotatorName(name)}\`` : quoted,
      );
}

/** Each identity the composed policy names, read as its server's prefix. */
function plainIdentities(text: string, names: ComposedNames): string {
  return text.replace(IDENTITY_TOOL, (identity: string, prefix: string) =>
    names.identities.has(identity) ? prefix : identity,
  );
}

/**
 * The tools the runtime lists between backticks, each named the way it is
 * called, and nothing outside the backticks. A list that then names one tool
 * more than once names it once: two environments' servers of one name read
 * the same by their plain names. A list no name changed in is left as it is,
 * repeats included: it may not be a list of tools at all. The runtime counts
 * the tools a long list leaves out, and some of those may be repeats too, so
 * a shortened list that lost a repeat no longer says how many.
 */
function plainLists(text: string, names: ComposedNames): string {
  if (names.identities.size === 0) return text;
  return text.replace(
    NAME_LIST,
    (
      list: string,
      run: string,
      word: string | undefined,
      last: string | undefined,
    ) => {
      // What follows the joiner: the last tool, or how many more there are.
      const count = last !== undefined && !last.startsWith("`") ? last : null;
      const listed = [
        ...run.split(ITEM_BOUNDARY),
        ...(last !== undefined && count === null ? [last] : []),
      ];
      const plain = listed.map((item) => plainIdentities(item, names));
      if (plain.every((item, at) => item === listed[at])) return list;
      const once = [...new Set(plain)];
      if (count !== null)
        return `${once.join(", ")} ${word} ${once.length < plain.length ? "more" : count}`;
      if (!word || once.length === 1) return once.join(", ");
      return `${once.slice(0, -1).join(", ")} ${word} ${once.at(-1)}`;
    },
  );
}

/**
 * Where each review of a text starts: the first at the start of the text,
 * each later one at its headline, after the empty line that joins two.
 */
function reviewStarts(text: string): number[] {
  const joined = `\n\n${HEADLINE_LEAD}`;
  const starts = [0];
  for (
    let at = text.indexOf(joined);
    at >= 0;
    at = text.indexOf(joined, at + joined.length)
  )
    starts.push(at + 2);
  return starts;
}

/** One review of a text that may join several: see `plainReviewText`. */
function plainReview(review: string, names: ComposedNames): string {
  const coverageAt = review.lastIndexOf(REVIEW_COVERAGE);
  if (coverageAt < 0) return review;
  const call = [...review.slice(0, coverageAt).matchAll(REVIEWED_CALL)].at(-1);
  if (!call) return review;
  const tool = call[1] as string;
  const named = plainIdentities(tool, names);
  const linesAt = coverageAt + REVIEW_COVERAGE.length;
  // The lines on what the ruling covers end at the next empty line.
  const empty = review.startsWith("\n", linesAt)
    ? linesAt
    : review.indexOf("\n\n", linesAt);
  const linesEnd = empty < 0 ? review.length : empty;
  return (
    plainHeadline({ text: review.slice(0, call.index), tool, named }) +
    `Tool: ${named}\nArguments:\n` +
    review.slice(call.index + call[0].length, linesAt) +
    plainLists(review.slice(linesAt, linesEnd), names) +
    review.slice(linesEnd)
  );
}

/**
 * The lines of a review before its call, with the call's tool named plainly
 * on the headline's row. The row shows the tool and its arguments, cut where
 * it is full, or a shell command instead, which is the caller's own text and
 * stays as it is.
 */
function plainHeadline(params: {
  text: string;
  tool: string;
  named: string;
}): string {
  const { text, tool, named } = params;
  if (named === tool || !text.startsWith(HEADLINE_LEAD)) return text;
  const at = HEADLINE_LEAD.length;
  const lineEnd = text.indexOf("\n", at);
  const end = lineEnd < 0 ? text.length : lineEnd;
  return (
    text.slice(0, at) +
    plainRow({ row: text.slice(at, end), tool, named }) +
    text.slice(end)
  );
}

/**
 * The headline's row with its tool named plainly, when the row is the call:
 * it starts with the tool's whole name, or the row was full before the name
 * ended and it is the name cut short. A name cut before its environment's key
 * shows nothing to rewrite.
 */
function plainRow(params: {
  row: string;
  tool: string;
  named: string;
}): string {
  const { row, tool, named } = params;
  if (row.startsWith("$ ")) return row;
  if (row.startsWith(`${tool} `))
    return oneRow(`${named}${row.slice(tool.length)}`);
  const cut = row.endsWith(CUT) ? row.slice(0, -CUT.length) : null;
  return cut !== null && tool.startsWith(cut) && !named.startsWith(cut)
    ? oneRow(`${named} ${CUT}`)
    : row;
}

/** A row cut to the width the runtime keeps a headline's row to. */
function oneRow(row: string): string {
  const characters = [...row];
  return characters.length > HEADLINE_WIDTH
    ? `${characters.slice(0, HEADLINE_WIDTH - 1).join("")}${CUT}`
    : row;
}

/**
 * A server's identity before a tool's separator, `__` in a tool's name or `/`
 * in a canonical one: a prefix, which holds no `.`, then an environment's
 * key, which holds no `_`. It starts where a name does, so a long text is
 * read once.
 */
const IDENTITY_TOOL =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_-]+)\.[A-Za-z0-9-]+(?=__|\/)/g;

/** An environment's id, as a key is written: in lower case. */
const ENVIRONMENT_ID =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * An environment's key at the end of a name composition wrote: its id, which
 * no author's own name ends in by chance.
 */
const KEY_SUFFIX = new RegExp(`\\.${ENVIRONMENT_ID}$`);

/** A server's identity under an environment's id, before a tool's separator. */
const KEYED_TOOL = new RegExp(
  `(?<![A-Za-z0-9_.-])([A-Za-z0-9_-]+)\\.${ENVIRONMENT_ID}(?=__|/)`,
  "g",
);

/** A name the runtime writes between backticks: an annotator's, in a notice. */
const BACKTICKED_NAME = /`([^`\s]+)`/g;

/**
 * Tools as the runtime lists them: "`a`, `b` and `c`", "`a` or `b`", or
 * "`a`, `b` and 2 more" for a list too long to name in full. A tool's name
 * holds no white space, comma or backtick, so a stray backtick in the text
 * around a list starts no item.
 */
const NAME_LIST =
  /(`[^`\s,]+`(?:, `[^`\s,]+`)*)(?: (and|or) (`[^`\s,]+`|\d+ more))?/g;

/** Where one listed tool ends and the next starts. */
const ITEM_BOUNDARY = /(?<=`), (?=`)/;

/** What a remedy's retry says before it repeats the call's arguments. */
const RETRY_ARGUMENTS = "with exactly these arguments: ";

/**
 * The tool a retry through the dispatch tool names, at the start of its
 * arguments as the runtime writes them. A call of any other tool may hold an
 * argument named `tool_name` too, and that one is the caller's.
 */
const DISPATCH_TARGET = /^\{"tool_name":"(?:[^"\\]|\\.)*"(?=,"tool_args":)/;

/**
 * How a review's headline starts: the runtime's mark over two rows, with the
 * question on the first and the call, in brief, after this on the second.
 */
const HEADLINE_LEAD = "▄█▄▄▄█▄  ▀▀█  Approve this call?\n██▄█▄██   ▄   ";

/** The most characters the runtime puts on a headline's row. */
const HEADLINE_WIDTH = 64;

/** The call a review shows: its tool, then its arguments on the lines after. */
const REVIEWED_CALL = /(?<=^|\n)Tool: ([^\n]*)\nArguments:\n/g;

/** Where a review's arguments end: they hold no empty line. */
const REVIEW_COVERAGE = "\n\nWhat this ruling would cover:\n";

/** How the runtime marks a row it cut short. */
const CUT = "\u2026";
