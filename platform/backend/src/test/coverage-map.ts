/**
 * Coverage-based backend test selection for the merge queue.
 *
 * The nightly full run records, per test file, which backend and shared
 * functions it executed (V8 function coverage, see coverage-map-recorder.ts).
 * `buildCoverageMap` merges those records into one map. `selectTests` turns a
 * diff into the test files that executed the changed functions.
 *
 * Selecting by imports does not work here: the test fixtures and the models
 * reach most of the backend, so Vitest's related mode picks nearly the whole
 * suite for almost any change. Selecting by execution does.
 *
 * Top-level code (constants, schemas, class fields) runs once at module
 * load, so no test "runs" it: coverage-map-references.ts follows a changed
 * binding to the functions that read it. A function that runs at module load
 * is followed the same way, through the top-level code that calls it, because
 * a worker that shares modules between test files loads each module once.
 * Only a changed top-level statement that binds nothing (a call at module
 * load) falls back to the import graph (Vitest's related mode).
 *
 * A changed line inside an anonymous function selects every test that ran a
 * function of that file. Changed test files and test files the map has not
 * seen always run. The nightly full run catches what this still misses.
 */
import ts from "typescript";
import { type PropertyPath, topLevelBinding } from "./coverage-map-references";

export const COVERAGE_MAP_VERSION = 1;

/** One line of the recorder's output: the functions a test file ran. */
export interface CoverageRecord {
  /** Test file, relative to platform/backend. */
  test: string;
  /** "file#name" for each function that ran while the test file's tests ran. */
  ran: string[];
  /**
   * "file#name" for each function that ran before the first test: while the
   * setup files and the test file's modules loaded.
   */
  loaded: string[];
}

export interface CoverageMap {
  version: typeof COVERAGE_MAP_VERSION;
  /** Test files, relative to platform/backend; indexes below refer to them. */
  tests: string[];
  /** Source file (relative to platform/) -> function name -> test indexes. */
  ran: Record<string, Record<string, number[]>>;
  /** Source file -> names of functions that ran while modules loaded (or setup ran). */
  loaded: Record<string, string[]>;
}

/** The key that stands for "any function of this file". */
const ANY = "*";

export function buildCoverageMap(records: CoverageRecord[]): CoverageMap {
  const tests = [...new Set(records.map((r) => r.test))].sort();
  const index = new Map(tests.map((t, i) => [t, i]));
  const ran = new Map<string, Map<string, Set<number>>>();
  const loaded = new Map<string, Set<string>>();
  for (const record of records) {
    const id = index.get(record.test) as number;
    // Setup and module loading ran for this test file too.
    for (const entry of new Set([...record.ran, ...record.loaded])) {
      const [file, name] = splitEntry(entry);
      let byName = ran.get(file);
      if (!byName) ran.set(file, (byName = new Map()));
      for (const key of name ? [ANY, name] : [ANY]) {
        let ids = byName.get(key);
        if (!ids) byName.set(key, (ids = new Set()));
        ids.add(id);
      }
    }
    for (const entry of record.loaded) {
      const [file, name] = splitEntry(entry);
      let names = loaded.get(file);
      if (!names) loaded.set(file, (names = new Set()));
      names.add(name);
    }
  }
  return {
    version: COVERAGE_MAP_VERSION,
    tests,
    ran: Object.fromEntries(
      [...ran]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, byName]) => [
          file,
          Object.fromEntries(
            [...byName].map(([name, ids]) => [
              name,
              [...ids].sort((a, b) => a - b),
            ]),
          ),
        ]),
    ),
    loaded: Object.fromEntries(
      [...loaded].map(([file, names]) => [file, [...names].sort()]),
    ),
  };
}

function splitEntry(entry: string): [string, string] {
  const at = entry.indexOf("#");
  return [entry.slice(0, at), entry.slice(at + 1)];
}

/** What changed lines of one version of a source file touch. */
export interface ChangedCode {
  /** Names of the innermost named functions the changed code sits in. */
  functions: Set<string>;
  /** Changed code sits in an anonymous function. */
  anonymous: boolean;
  /**
   * Function name ("*" for anonymous) -> the top-level bindings it sits in,
   * to follow when the function runs at module load.
   */
  owners: Map<string, { name: string; path: PropertyPath }[]>;
  /**
   * Changed top-level code (it runs at module load) in a binding that can be
   * followed to its readers: local name -> changed property paths.
   */
  bindings: Map<string, PropertyPath[]>;
  /** Changed top-level code that binds nothing (a call at module load). */
  topLevel: boolean;
}

/**
 * Finds what the given 1-based lines of a TypeScript source change. Comments,
 * blank lines, imports, re-exports and type-only declarations change no
 * behaviour on their own and are ignored.
 */
export function changedCode(
  fileName: string,
  source: string,
  lines: Iterable<number>,
): ChangedCode {
  const result: ChangedCode = {
    functions: new Set(),
    anonymous: false,
    owners: new Map(),
    bindings: new Map(),
    topLevel: false,
  };
  const wanted = new Set(lines);
  if (!wanted.size) return result;
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const lineOf = (pos: number) =>
    file.getLineAndCharacterOfPosition(pos).line + 1;

  const visit = (node: ts.Node, owner: ts.Node | undefined) => {
    if (isIgnoredStatement(node) || isErasedType(node) || ts.isJSDoc(node)) {
      return;
    }
    const ownerHere = ownedFunction(node) ?? owner;
    const children = node.getChildren(file);
    if (children.length === 0) {
      // A token. Multi-line tokens (template literals) touch every line.
      if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
      const first = lineOf(node.getStart(file));
      const last = lineOf(node.getEnd());
      for (let line = first; line <= last; line++) {
        if (!wanted.has(line)) continue;
        if (!ownerHere) {
          const binding = topLevelBinding(file, node.getStart(file));
          if (!binding) result.topLevel = true;
          else {
            const paths = result.bindings.get(binding.name) ?? [];
            const key = binding.path.join("\0");
            if (!paths.some((path) => path.join("\0") === key)) {
              paths.push(binding.path);
            }
            result.bindings.set(binding.name, paths);
          }
        } else {
          const name = functionName(ownerHere);
          if (name === undefined) result.anonymous = true;
          else result.functions.add(name);
          const binding = topLevelBinding(file, node.getStart(file));
          if (binding) {
            const key = name ?? ANY;
            const known = result.owners.get(key) ?? [];
            if (!known.some((b) => b.name === binding.name)) {
              known.push({ name: binding.name, path: [] });
            }
            result.owners.set(key, known);
          }
        }
        break;
      }
      return;
    }
    for (const child of children) visit(child, ownerHere);
  };
  visit(file, undefined);
  return result;
}

/** Type annotations run nothing; `extends Base<T>` does. */
function isErasedType(node: ts.Node): boolean {
  return ts.isTypeNode(node) && !ts.isHeritageClause(node.parent);
}

/**
 * The name of the function the code at `pos` belongs to: its V8 name, "*"
 * when anonymous, or null for top-level code.
 */
export function functionAt(file: ts.SourceFile, pos: number): string | null {
  let owner: ts.Node | undefined;
  let node: ts.Node = file;
  for (;;) {
    owner = ownedFunction(node) ?? owner;
    const child = node
      .getChildren(file)
      .find((c) => c.getStart(file) <= pos && pos < c.getEnd());
    if (!child) break;
    node = child;
  }
  if (!owner) return null;
  return functionName(owner) ?? ANY;
}

function isIgnoredStatement(node: ts.Node): boolean {
  if (
    ts.isImportDeclaration(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node)
  ) {
    return true;
  }
  if (ts.isExportDeclaration(node)) {
    // `export { a } from "./b"` and `export type { ... }` run nothing here.
    return node.isTypeOnly || node.moduleSpecifier !== undefined;
  }
  const modifiers = ts.canHaveModifiers(node)
    ? ts.getModifiers(node)
    : undefined;
  return (
    modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false
  );
}

/**
 * The function this node's code belongs to, when the node is a function or
 * declares one: `const f = () => {}` and `field = () => {}` belong to the
 * arrow, so a changed signature line counts as a change to that function.
 */
function ownedFunction(node: ts.Node): ts.Node | undefined {
  if (isFunctionLike(node)) return node;
  const init =
    ts.isVariableDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertyAssignment(node)
      ? node.initializer
      : ts.isVariableStatement(node) &&
          node.declarationList.declarations.length === 1
        ? node.declarationList.declarations[0].initializer
        : ts.isExportAssignment(node)
          ? node.expression
          : undefined;
  const fn = init && unwrap(init);
  return fn && isFunctionLike(fn) ? fn : undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

/**
 * The name V8 reports for a function, or undefined when it has none we can
 * match reliably. A wrong guess costs precision, never a missed test: a name
 * the map does not know selects the whole file.
 */
function functionName(node: ts.Node): string | undefined {
  const text = (name: ts.Node | undefined): string | undefined => {
    if (!name) return undefined;
    if (
      ts.isIdentifier(name) ||
      ts.isPrivateIdentifier(name) ||
      ts.isStringLiteral(name) ||
      ts.isNumericLiteral(name)
    ) {
      return name.text;
    }
    return undefined; // computed names
  };
  if (ts.isConstructorDeclaration(node)) {
    return text(node.parent.name);
  }
  if (ts.isGetAccessorDeclaration(node)) {
    const name = text(node.name);
    return name === undefined ? undefined : `get ${name}`;
  }
  if (ts.isSetAccessorDeclaration(node)) {
    const name = text(node.name);
    return name === undefined ? undefined : `set ${name}`;
  }
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  ) {
    const own = text(node.name);
    if (own !== undefined) return own;
    if (ts.isFunctionDeclaration(node)) {
      // `export default function () {}`
      return node.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
      )
        ? "default"
        : undefined;
    }
  }
  // An anonymous function takes the name of what it is assigned to.
  let parent = node.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent))
  ) {
    parent = parent.parent;
  }
  if (!parent) return undefined;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertyAssignment(parent)
  ) {
    return text(parent.name);
  }
  if (ts.isExportAssignment(parent)) return "default";
  return undefined;
}

/** One changed source file, as the diff gives it. */
export interface ChangedFile {
  /** Relative to platform/, e.g. "backend/src/models/agent.ts". */
  path: string;
  /** Code before the change; undefined for a new file. */
  before?: ChangedCode;
  /** Code after the change; undefined for a deleted file. */
  after?: ChangedCode;
}

export interface Selection {
  /** Test files (relative to platform/backend) the map selects. */
  tests: Set<string>;
  /** Source files (relative to platform/) to select by imports instead. */
  byImports: Set<string>;
}

export function selectTests(
  map: CoverageMap,
  changed: ChangedFile[],
): Selection {
  const tests = new Set<string>();
  const byImports = new Set<string>();
  const add = (ids: number[] | undefined) => {
    for (const id of ids ?? []) tests.add(map.tests[id]);
  };
  for (const file of changed) {
    const byName = map.ran[file.path];
    for (const code of [file.before, file.after]) {
      if (!code) continue;
      if (code.topLevel) byImports.add(file.path);
      if (code.anonymous) add(byName?.[ANY]);
      for (const name of code.functions) {
        // A name no test ran: new, untested, or named differently by V8.
        add(byName?.[name] ?? byName?.[ANY]);
      }
    }
  }
  return { tests, byImports };
}

/** Whether a function of a file ran at module load ("*": any anonymous one). */
export function ranAtLoad(
  map: CoverageMap,
  file: string,
  name: string,
): boolean {
  const loaded = map.loaded[file];
  return loaded?.includes(name === ANY ? "" : name) ?? false;
}

/**
 * The top-level bindings to follow: changed top-level code, and the bindings
 * around changed functions that ran at module load.
 */
export function bindingsToFollow(
  map: CoverageMap,
  changed: ChangedFile[],
): Map<string, Map<string, PropertyPath[]>> {
  const out = new Map<string, Map<string, PropertyPath[]>>();
  const add = (file: string, name: string, paths: PropertyPath[]) => {
    let byName = out.get(file);
    if (!byName) out.set(file, (byName = new Map()));
    byName.set(name, [...(byName.get(name) ?? []), ...paths]);
  };
  for (const file of changed) {
    for (const code of [file.before, file.after]) {
      if (!code) continue;
      for (const [name, paths] of code.bindings) add(file.path, name, paths);
      for (const [fn, owners] of code.owners) {
        if (!ranAtLoad(map, file.path, fn)) continue;
        for (const owner of owners) add(file.path, owner.name, [owner.path]);
      }
    }
  }
  return out;
}
