// Trims the backend tree that `pnpm deploy --prod` writes (Dockerfile builder
// stage) down to what the server can load at runtime.
//
// 1. Cuts optional-peer links the server never follows. better-auth,
//    drizzle-orm and @modelcontextprotocol/ext-apps declare next, vitest,
//    PGlite, react and react-dom as optional peers, and pnpm resolves those
//    peers from the backend's dev dependencies and the frontend. `pnpm deploy
//    --prod` keeps every resolved peer, so the server image used to carry
//    Next.js with its SWC binary, Vitest (with msw, vite and TypeScript behind
//    it), PGlite and React. Only store entries that become unreachable from
//    the backend's own dependencies are deleted, so a package a production
//    dependency still reaches stays.
// 2. Deletes third-party source maps and type declarations. Node never reads
//    declarations. The server keeps its own dist/*.map for when
//    ARCHESTRA_NODE_SOURCE_MAPS=true turns on --enable-source-maps; frames
//    inside dependencies print compiled line numbers.
// 3. Deletes what third-party packages publish for their readers and
//    maintainers: Markdown other than licence files, and a package's own
//    tests, docs, examples and benchmarks folders. A folder stays when the
//    package's package.json or code names a path inside it (pdf-parse reads
//    a file from its test folder). Workspace packages are left whole.
//
// The image prepares dependencies and compiles the server independently.
// Run --check-bundle against the compiled server before copying its dist.
// A combined tree still gets the import check before any files are removed.
//
// Usage: node prune-backend-deploy.mjs <deploy-dir> [--check-bundle]

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

const UNUSED_OPTIONAL_PEERS = [
  "next",
  "vitest",
  "@electric-sql/pglite",
  "react",
  "react-dom",
];
const STRIPPED_FILE = /\.(?:map|d\.ts|d\.mts|d\.cts)$/;
const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
// Licences and the notices they require stay with the code they cover.
const LICENCE_FILE = /licen[sc]e|notice|copying|patents|authors|copyright/i;
const READER_FOLDERS = [
  "test",
  "tests",
  "__tests__",
  "docs",
  "example",
  "examples",
  "benchmark",
  "benchmarks",
];
const WORKSPACE_ENTRY = /^@archestra\+/;

const deployDir = process.argv[2];
const checkOnly = process.argv[3] === "--check-bundle";
if (!deployDir || (process.argv[3] && !checkOnly)) {
  console.error("usage: prune-backend-deploy.mjs <deploy-dir> [--check-bundle]");
  process.exit(2);
}

const nodeModules = path.join(deployDir, "node_modules");
const store = path.join(nodeModules, ".pnpm");

const dist = path.join(deployDir, "dist");
if (checkOnly && !existsSync(path.join(dist, "server.mjs"))) {
  console.error("Missing compiled backend dist/server.mjs");
  process.exit(1);
}
const importer = findBundleImport(dist);
if (importer) {
  console.error(
    `${importer.file} imports ${importer.name}, which this script removes. ` +
      `Drop it from UNUSED_OPTIONAL_PEERS in ${path.basename(import.meta.filename)}.`,
  );
  process.exit(1);
}
if (checkOnly) process.exit(0);

const before = reachableStoreEntries();
let cutLinks = 0;
for (const entry of readdirSync(store)) {
  if (entry === "node_modules") continue;
  for (const name of UNUSED_OPTIONAL_PEERS) {
    const link = path.join(store, entry, "node_modules", name);
    if (isSymlink(link)) {
      unlinkSync(link);
      cutLinks++;
    }
  }
}
const after = reachableStoreEntries();

let freedBytes = 0;
let removedEntries = 0;
for (const entry of before) {
  if (after.has(entry)) continue;
  const dir = path.join(store, entry);
  freedBytes += sizeOf(dir);
  rmSync(dir, { recursive: true, force: true });
  removedEntries++;
}

// pnpm's hoisted links (.pnpm/node_modules) to removed entries now dangle.
for (const link of packageEntries(path.join(store, "node_modules"))) {
  if (isSymlink(link) && !existsSync(link)) unlinkSync(link);
}

let strippedFiles = 0;
for (const file of walkFiles(nodeModules)) {
  if (!STRIPPED_FILE.test(file) || keepsDeclarations(file)) continue;
  freedBytes += statSync(file).size;
  unlinkSync(file);
  strippedFiles++;
}

let removedFolders = 0;
let removedMarkdown = 0;
for (const pkg of thirdPartyPackages()) {
  for (const folder of unreferencedReaderFolders(pkg)) {
    freedBytes += sizeOf(folder);
    rmSync(folder, { recursive: true, force: true });
    removedFolders++;
  }
  for (const file of walkFiles(pkg, { skip: "node_modules" })) {
    const name = path.basename(file);
    if (!MARKDOWN_FILE.test(name) || LICENCE_FILE.test(name)) continue;
    freedBytes += statSync(file).size;
    unlinkSync(file);
    removedMarkdown++;
  }
}

console.log(
  `prune-backend-deploy: cut ${cutLinks} optional-peer links, removed ` +
    `${removedEntries} store entries, ${strippedFiles} maps/declarations, ` +
    `${removedFolders} test/docs/example folders and ${removedMarkdown} ` +
    `Markdown files, freed ${(freedBytes / 1e6).toFixed(1)} MB`,
);

// === Internal helpers

/** Store entries (`.pnpm/<id>`) reachable from the top-level dependencies. */
function reachableStoreEntries() {
  const seen = new Set();
  const queue = [];
  const visit = (link) => {
    const id = storeEntryOf(link);
    if (id && !seen.has(id)) {
      seen.add(id);
      queue.push(id);
    }
  };
  for (const link of packageEntries(nodeModules)) visit(link);
  while (queue.length > 0) {
    const id = queue.pop();
    for (const link of packageEntries(path.join(store, id, "node_modules"))) {
      if (isSymlink(link)) visit(link);
    }
  }
  return seen;
}

/** `<id>` when `link` resolves into `.pnpm/<id>/`, else null. */
function storeEntryOf(link) {
  let target;
  try {
    target = realpathSync(link);
  } catch {
    return null;
  }
  const relative = path.relative(realpathSync(store), target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  const id = relative.split(path.sep)[0];
  return id === "node_modules" ? null : id;
}

/** Package paths in a node_modules directory, with scopes expanded. */
function packageEntries(dir) {
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (name.startsWith("@") && !isSymlink(full)) {
      for (const scoped of readdirSync(full)) {
        entries.push(path.join(full, scoped));
      }
    } else {
      entries.push(full);
    }
  }
  return entries;
}

function findBundleImport(distDir) {
  if (!existsSync(distDir)) return null;
  const names = UNUSED_OPTIONAL_PEERS.map((n) => n.replace(/[/.]/g, "\\$&"));
  const specifier = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*)["'](${names.join("|")})(?:/[^"']*)?["']`,
  );
  for (const file of walkFiles(distDir)) {
    if (!/\.(?:mjs|cjs|js)$/.test(file)) continue;
    const match = specifier.exec(readFileSync(file, "utf8"));
    if (match) return { file, name: match[1] };
  }
  return null;
}

function* walkFiles(dir, { skip } = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== skip) yield* walkFiles(full, { skip });
    } else if (entry.isFile()) yield full;
  }
}

/** The directory of every third-party package in the store. */
function thirdPartyPackages() {
  const dirs = [];
  for (const entry of readdirSync(store)) {
    if (entry === "node_modules" || WORKSPACE_ENTRY.test(entry)) continue;
    for (const dir of packageEntries(path.join(store, entry, "node_modules"))) {
      if (!isSymlink(dir) && lstatSync(dir).isDirectory()) dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * A package's top-level tests, docs, examples and benchmarks folders that
 * neither its package.json nor its code outside them names a path into.
 */
function unreferencedReaderFolders(pkg) {
  const present = READER_FOLDERS.filter((name) => {
    const dir = path.join(pkg, name);
    return existsSync(dir) && lstatSync(dir).isDirectory();
  });
  if (present.length === 0) return [];

  const named = new Set();
  const pathInto = new RegExp(
    `["'\`](?:\\.{0,2}/)?(?:[^"'\`\\n]*/)?(${present.join("|")})/`,
    "g",
  );
  const scan = (text) => {
    for (const match of text.matchAll(pathInto)) named.add(match[1]);
  };
  const manifest = path.join(pkg, "package.json");
  if (existsSync(manifest)) scan(readFileSync(manifest, "utf8"));
  for (const entry of readdirSync(pkg, { withFileTypes: true })) {
    if (present.includes(entry.name) || entry.name === "node_modules") continue;
    const full = path.join(pkg, entry.name);
    const files = entry.isDirectory()
      ? walkFiles(full, { skip: "node_modules" })
      : entry.isFile()
        ? [full]
        : [];
    for (const file of files) {
      if (/\.(?:mjs|cjs|js|json)$/.test(file) && file !== manifest) {
        scan(readFileSync(file, "utf8"));
      }
    }
  }
  return present
    .filter((name) => !named.has(name))
    .map((name) => path.join(pkg, name));
}

/** TypeScript reads its own lib.*.d.ts when something compiles at runtime. */
function keepsDeclarations(file) {
  const relative = path.relative(store, file);
  return (
    !relative.startsWith("..") &&
    relative.split(path.sep)[0].startsWith("typescript@") &&
    !file.endsWith(".map")
  );
}

function sizeOf(target) {
  const stat = lstatSync(target);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of readdirSync(target)) {
    total += sizeOf(path.join(target, name));
  }
  return total;
}

function isSymlink(target) {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}
