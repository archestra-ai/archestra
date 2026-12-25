/**
 * Follows a change to top-level code (see coverage-map.ts) to the code that
 * reads it. `export const LIMITS = { max: 10 }` runs once at module load, so
 * no test "runs" it; the functions that read `LIMITS.max` do. This finds them,
 * in the declaring file and in every file that imports the binding (through
 * re-exports and namespace imports too), so the coverage map can select the
 * tests that ran them.
 *
 * Object literals are followed property by property: a change to
 * `RouteId.GetAgents` reaches `RouteId.GetAgents` and uses of the whole
 * `RouteId`, not `RouteId.GetTools`. A reference that is itself top-level
 * code continues from the binding it sits in. A changed or referencing
 * statement that binds nothing (a top-level call) cannot be followed; the
 * caller selects its file by imports.
 *
 * The analysis is syntactic: it ignores shadowing and aliasing through
 * assignment, which over-selects; a binding passed whole to another function
 * counts as a use of every property.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";

/** A property path below a binding; [] is the whole binding. */
export type PropertyPath = string[];

/** The top-level bindings a set of changed lines touches. */
export interface TopLevelChange {
  /** Local binding name -> changed property paths below it. */
  bindings: Map<string, PropertyPath[]>;
  /** A changed top-level statement binds nothing that can be followed. */
  unbound: boolean;
}

/** Where a reference to changed top-level code sits. */
export interface ReferenceUses {
  /** Source file (relative to platform/) -> function names; "*" for anonymous. */
  functions: Map<string, Set<string>>;
  /** Test files (relative to platform/backend) that reference it directly. */
  tests: Set<string>;
  /** Source files with an unbound top-level reference: select by imports. */
  unbound: Set<string>;
}

/**
 * The binding and property path the code at `pos` belongs to, when `pos` is
 * top-level code of `file` (not inside a function); undefined when the
 * statement binds nothing that can be followed.
 */
export function topLevelBinding(
  file: ts.SourceFile,
  pos: number,
): { name: string; path: PropertyPath } | undefined {
  const statement = file.statements.find(
    (s) => s.getStart(file) <= pos && pos < s.getEnd(),
  );
  if (!statement) return undefined;
  if (ts.isVariableStatement(statement)) {
    const declarations = statement.declarationList.declarations;
    // `export const` and the closing `;` belong to a lone declaration.
    const declaration =
      declarations.find((d) => d.getStart(file) <= pos && pos < d.getEnd()) ??
      (declarations.length === 1 ? declarations[0] : undefined);
    if (!declaration || !ts.isIdentifier(declaration.name)) return undefined;
    return {
      name: declaration.name.text,
      path: declaration.initializer
        ? propertyPath(declaration.initializer, pos, file)
        : [],
    };
  }
  if (
    (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) &&
    statement.name
  ) {
    return { name: statement.name.text, path: [] };
  }
  if (ts.isEnumDeclaration(statement)) {
    const member = statement.members.find(
      (m) => m.getStart(file) <= pos && pos < m.getEnd(),
    );
    const key = member && staticName(member.name);
    return { name: statement.name.text, path: key ? [key] : [] };
  }
  if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
    return {
      name: "default",
      path: propertyPath(statement.expression, pos, file),
    };
  }
  return undefined;
}

/** The object-literal keys from `node` down to the one containing `pos`. */
function propertyPath(
  node: ts.Expression,
  pos: number,
  file: ts.SourceFile,
): PropertyPath {
  const path: PropertyPath = [];
  let current: ts.Node = unwrap(node);
  while (ts.isObjectLiteralExpression(current)) {
    const property = current.properties.find(
      (p) => p.getStart(file) <= pos && pos < p.getEnd(),
    );
    const key = property?.name && staticName(property.name);
    if (!property || !key) break;
    path.push(key);
    if (!ts.isPropertyAssignment(property)) break;
    // The key itself (or the line holding only the key) changes the property.
    if (pos < property.initializer.getStart(file)) break;
    current = unwrap(property.initializer);
  }
  return path;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticName(name: ts.Node): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

/** Two paths overlap when one is a prefix of the other. */
function overlaps(a: PropertyPath, b: PropertyPath): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface ModuleInfo {
  path: string; // relative to platform/
  source: string;
  file?: ts.SourceFile;
}

/**
 * Indexes the backend and shared sources of a platform/ checkout. `owner`
 * names the function a position belongs to (see coverage-map.ts), or returns
 * null for top-level code.
 */
export class ReferenceIndex {
  private readonly modules = new Map<string, ModuleInfo>();
  /** Module -> the import and re-export statements that name it. */
  private importEdges?: Map<
    string,
    {
      info: ModuleInfo;
      statement: ts.ImportDeclaration | ts.ExportDeclaration;
    }[]
  >;
  private readonly sharedExports: Record<string, string>;

  constructor(
    private readonly platform: string,
    private readonly owner: (file: ts.SourceFile, pos: number) => string | null,
    /** Whether a function ran at module load; its top-level callers count. */
    private readonly ranAtLoad: (file: string, name: string) => boolean = () =>
      false,
  ) {
    for (const root of ["backend/src", "shared"]) {
      for (const abs of walk(join(platform, root))) {
        const path = relative(platform, abs);
        this.modules.set(path, { path, source: readFileSync(abs, "utf8") });
      }
    }
    const pkg = JSON.parse(
      readFileSync(join(platform, "shared/package.json"), "utf8"),
    ) as {
      exports?: Record<string, string | { import?: string; default?: string }>;
    };
    this.sharedExports = Object.fromEntries(
      Object.entries(pkg.exports ?? {}).flatMap(([key, value]) => {
        const target =
          typeof value === "string" ? value : (value.import ?? value.default);
        return target ? [[key, target]] : [];
      }),
    );
  }

  /** Every place that reads the changed bindings of `changes`' files. */
  uses(changes: Map<string, Map<string, PropertyPath[]>>): ReferenceUses {
    const result: ReferenceUses = {
      functions: new Map(),
      tests: new Set(),
      unbound: new Set(),
    };
    const seen = new Set<string>();
    const queue: { module: string; local: string; paths: PropertyPath[] }[] =
      [];
    const enqueue = (module: string, local: string, paths: PropertyPath[]) => {
      const fresh = paths.filter(
        (path) => !seen.has(`${module}\0${local}\0${path.join(".")}`),
      );
      for (const path of fresh)
        seen.add(`${module}\0${local}\0${path.join(".")}`);
      if (fresh.length) queue.push({ module, local, paths: fresh });
    };
    for (const [module, bindings] of changes) {
      for (const [local, paths] of bindings) enqueue(module, local, paths);
    }
    while (queue.length) {
      const { module, local, paths } = queue.shift() as (typeof queue)[number];
      const info = this.modules.get(module);
      if (!info) continue;
      // Reads in the declaring module itself.
      this.readsOf(info, local, paths, result, enqueue);
      // Reads through imports, following re-exports.
      for (const exported of this.exportNames(info, local)) {
        this.importersOf(module, exported, paths, result, enqueue, new Set());
      }
    }
    return result;
  }

  private edgesTo(module: string) {
    if (!this.importEdges) {
      this.importEdges = new Map();
      for (const info of this.modules.values()) {
        // Only parse files that import or re-export something of ours.
        if (!/from\s+["'](?:@\/|\.|@archestra\/shared)/.test(info.source))
          continue;
        for (const statement of this.parsed(info).statements) {
          if (
            (!ts.isImportDeclaration(statement) &&
              !ts.isExportDeclaration(statement)) ||
            !statement.moduleSpecifier ||
            !ts.isStringLiteral(statement.moduleSpecifier)
          ) {
            continue;
          }
          const target = this.resolve(
            statement.moduleSpecifier.text,
            info.path,
          );
          if (!target) continue;
          const edges = this.importEdges.get(target) ?? [];
          edges.push({ info, statement });
          this.importEdges.set(target, edges);
        }
      }
    }
    return this.importEdges.get(module) ?? [];
  }

  private parsed(info: ModuleInfo): ts.SourceFile {
    info.file ??= ts.createSourceFile(
      info.path,
      info.source,
      ts.ScriptTarget.Latest,
      true,
      info.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    return info.file;
  }

  /** The names a module exports its local binding under. */
  private exportNames(info: ModuleInfo, local: string): string[] {
    if (local === "default") return ["default"];
    const file = this.parsed(info);
    const names: string[] = [];
    for (const statement of file.statements) {
      const exported = ts.canHaveModifiers(statement)
        ? ts
            .getModifiers(statement)
            ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        : false;
      if (exported && declares(statement, local)) {
        const isDefault = ts
          .getModifiers(statement as ts.HasModifiers)
          ?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        names.push(isDefault ? "default" : local);
      }
      if (
        ts.isExportDeclaration(statement) &&
        !statement.moduleSpecifier &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        for (const element of statement.exportClause.elements) {
          if ((element.propertyName ?? element.name).getText(file) === local) {
            names.push(element.name.getText(file));
          }
        }
      }
      if (
        ts.isExportAssignment(statement) &&
        !statement.isExportEquals &&
        ts.isIdentifier(statement.expression) &&
        statement.expression.text === local
      ) {
        names.push("default");
      }
    }
    return names;
  }

  /** Files that import `exported` from `module`, and what they read of it. */
  private importersOf(
    module: string,
    exported: string,
    paths: PropertyPath[],
    result: ReferenceUses,
    enqueue: (module: string, local: string, paths: PropertyPath[]) => void,
    visited: Set<string>,
  ) {
    const key = `${module}\0${exported}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const { info, statement } of this.edgesTo(module)) {
      const file = this.parsed(info);
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (!clause || clause.isTypeOnly) continue;
        if (exported === "default" && clause.name) {
          enqueue(info.path, clause.name.text, paths);
        }
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          enqueue(
            info.path,
            bindings.name.text,
            paths.map((p) => [exported, ...p]),
          );
        } else if (bindings) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === exported) {
              enqueue(info.path, element.name.text, paths);
            }
          }
        }
        continue;
      }
      // Re-exports: `export * from`, `export { a as b } from`.
      if (statement.isTypeOnly) continue;
      const clause = statement.exportClause;
      if (!clause) {
        if (exported !== "default") {
          this.importersOf(
            info.path,
            exported,
            paths,
            result,
            enqueue,
            visited,
          );
        }
      } else if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const imported = (element.propertyName ?? element.name).getText(file);
          if (imported === exported) {
            this.importersOf(
              info.path,
              element.name.getText(file),
              paths,
              result,
              enqueue,
              visited,
            );
          }
        }
      } else {
        // `export * as ns from`
        this.importersOf(
          info.path,
          clause.name.getText(file),
          paths.map((p) => [exported, ...p]),
          result,
          enqueue,
          visited,
        );
      }
    }
  }

  /** Reads of a local binding inside one module. */
  private readsOf(
    info: ModuleInfo,
    local: string,
    paths: PropertyPath[],
    result: ReferenceUses,
    enqueue: (module: string, local: string, paths: PropertyPath[]) => void,
  ) {
    if (!info.source.includes(local)) return;
    const file = this.parsed(info);
    const isTest = /\.test\.tsx?$/.test(info.path);
    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isTypeNode(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        return;
      }
      if (ts.isIdentifier(node) && node.text === local && isRead(node)) {
        if (
          this.destructured(info, file, node, paths, isTest, result, enqueue)
        ) {
          return;
        }
        const path = readPath(node);
        if (paths.some((changed) => overlaps(changed, path))) {
          this.record(info, file, node.getStart(file), isTest, result, enqueue);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  /**
   * `const { a, b: c } = binding` binds each key to its own local. When the
   * pattern sits in top-level code, follow only the locals whose key the
   * change reaches; inside a function it is an ordinary read of those keys.
   */
  private destructured(
    info: ModuleInfo,
    file: ts.SourceFile,
    node: ts.Identifier,
    paths: PropertyPath[],
    isTest: boolean,
    result: ReferenceUses,
    enqueue: (module: string, local: string, paths: PropertyPath[]) => void,
  ): boolean {
    let current: ts.Node = node;
    while (
      ts.isNonNullExpression(current.parent) ||
      ts.isParenthesizedExpression(current.parent)
    ) {
      current = current.parent;
    }
    const declaration = current.parent;
    if (
      !ts.isVariableDeclaration(declaration) ||
      declaration.initializer !== current ||
      !ts.isObjectBindingPattern(declaration.name)
    ) {
      return false;
    }
    const leaves = bindingLeaves(declaration.name, []);
    // An array pattern or computed key reads it all: not ours to narrow.
    if (!leaves) return false;
    const reached = leaves.flatMap(({ keys, local }) => {
      const rest = paths
        .filter((path) => overlaps(path, keys))
        .map((path) => path.slice(keys.length));
      return rest.length ? [{ local, rest }] : [];
    });
    if (!reached.length) return true;
    const pos = node.getStart(file);
    if (isTest || this.owner(file, pos) !== null) {
      this.record(info, file, pos, isTest, result, enqueue);
    } else {
      for (const { local, rest } of reached) enqueue(info.path, local, rest);
    }
    return true;
  }

  private record(
    info: ModuleInfo,
    file: ts.SourceFile,
    pos: number,
    isTest: boolean,
    result: ReferenceUses,
    enqueue: (module: string, local: string, paths: PropertyPath[]) => void,
  ) {
    if (isTest) {
      result.tests.add(relative("backend", info.path));
      return;
    }
    const name = this.owner(file, pos);
    if (name !== null) {
      let names = result.functions.get(info.path);
      if (!names) result.functions.set(info.path, (names = new Set()));
      names.add(name);
      if (!this.ranAtLoad(info.path, name)) return;
      // It ran at load: what it computed lives in the top-level code around it.
    }
    const binding = topLevelBinding(file, pos);
    if (binding) {
      enqueue(info.path, binding.name, [name === null ? binding.path : []]);
    } else if (name === null) {
      result.unbound.add(info.path);
    }
  }

  /** The platform-relative module a specifier names, if it is ours. */
  private resolve(specifier: string, from: string): string | undefined {
    let base: string | undefined;
    if (specifier.startsWith("@/")) {
      base = join("backend/src", specifier.slice(2));
    } else if (specifier.startsWith(".")) {
      base = join(dirname(from), specifier);
    } else if (
      specifier === "@archestra/shared" ||
      specifier.startsWith("@archestra/shared/")
    ) {
      const sub =
        specifier === "@archestra/shared"
          ? "."
          : `./${specifier.slice("@archestra/shared/".length)}`;
      base = join("shared", this.sharedExports[sub] ?? sub);
    }
    if (base === undefined) return undefined;
    base = base.replace(/\.js$/, "");
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}/index.ts`,
    ]) {
      if (this.modules.has(candidate)) return candidate;
    }
    return undefined;
  }
}

/**
 * The locals an object pattern binds, each with the key path it reads:
 * `{ a: { b }, ...c }` binds b to [a, b] and c to [] (the rest of it).
 */
function bindingLeaves(
  pattern: ts.ObjectBindingPattern,
  prefix: PropertyPath,
): { keys: PropertyPath; local: string }[] | undefined {
  const out: { keys: PropertyPath; local: string }[] = [];
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) {
      if (!ts.isIdentifier(element.name)) return undefined;
      out.push({ keys: prefix, local: element.name.text });
      continue;
    }
    const key = staticName(element.propertyName ?? element.name);
    if (!key) return undefined;
    if (ts.isIdentifier(element.name)) {
      out.push({ keys: [...prefix, key], local: element.name.text });
    } else if (ts.isObjectBindingPattern(element.name)) {
      const nested = bindingLeaves(element.name, [...prefix, key]);
      if (!nested) return undefined;
      out.push(...nested);
    } else {
      return undefined;
    }
  }
  return out;
}

function declares(statement: ts.Statement, local: string): boolean {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some(
      (d) => ts.isIdentifier(d.name) && d.name.text === local,
    );
  }
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isEnumDeclaration(statement)
  ) {
    return statement.name?.text === local;
  }
  return false;
}

/** An identifier that reads a binding (not a declaration, key or member name). */
function isRead(node: ts.Identifier): boolean {
  const parent = node.parent;
  // `export default config` exports it; importers are followed separately.
  if (ts.isExportAssignment(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isPropertySignature(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isQualifiedName(parent)) return false; // types
  return true;
}

/** The static property path a read selects: `RouteId.GetAgents` -> [GetAgents]. */
function readPath(node: ts.Identifier): PropertyPath {
  const path: PropertyPath = [];
  let current: ts.Node = node;
  for (;;) {
    const parent: ts.Node = current.parent;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === current
    ) {
      path.push(parent.name.text);
      current = parent;
      continue;
    }
    if (
      ts.isElementAccessExpression(parent) &&
      parent.expression === current &&
      ts.isStringLiteralLike(parent.argumentExpression)
    ) {
      path.push(parent.argumentExpression.text);
      current = parent;
      continue;
    }
    if (
      ts.isNonNullExpression(parent) ||
      ts.isParenthesizedExpression(parent)
    ) {
      current = parent;
      continue;
    }
    // `const { a } = binding` reads binding.a.
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === current &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      const keys = parent.name.elements.map((e) =>
        e.dotDotDotToken ? undefined : staticName(e.propertyName ?? e.name),
      );
      // One key narrows the path; several or a rest element read them all.
      if (keys.length === 1 && keys[0]) path.push(keys[0]);
    }
    return path;
  }
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) walk(abs, out);
    else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) out.push(abs);
  }
  return out;
}
