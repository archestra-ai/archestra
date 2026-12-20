// Run once in backend-test-dependencies, from platform/backend, for a merge
// group whose backend changes are TypeScript sources only. Reads the exact
// two-tree diff (depth-one queue checkouts have no merge base for Vitest's
// --changed), keeping paths out of Actions outputs.
//
// With the nightly coverage map (COVERAGE_MAP_DIR, see coverage-map.ts) it
// selects the tests that ran the changed functions; without it, every test
// that imports a changed file (Vitest's related mode).
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { createVitest } from "vitest/node";
import {
  buildCoverageMap,
  type ChangedFile,
  type CoverageMap,
  type CoverageRecord,
  bindingsToFollow,
  changedCode,
  functionAt,
  ranAtLoad,
  selectTests,
} from "./coverage-map";
import { ReferenceIndex } from "./coverage-map-references";

const NO_CODE = {
  functions: new Set<string>(),
  anonymous: false,
  owners: new Map(),
  bindings: new Map(),
  topLevel: false,
};

const output = process.env.GITHUB_OUTPUT;
const base = process.env.BASE_SHA;
if (!output) throw new Error("Missing Actions output file");
if (!base) throw new Error("Missing merge group base");

const backend = process.cwd();
const platform = resolve(backend, "..");
const hunks = changedLines(base);
if (!hunks.size) throw new Error("Missing backend diff for affected tests");

const vitest = await createVitest("test", { watch: false });
try {
  const all = (await vitest.globTestSpecifications()).map((spec) =>
    relative(backend, spec.moduleId),
  );
  const known = new Set(all);
  const map = readCoverageMap(process.env.COVERAGE_MAP_DIR);
  const selected = new Set<string>();

  // Changed test files run themselves.
  for (const path of hunks.keys()) {
    const test = relative(backend, join(platform, path));
    if (known.has(test)) selected.add(test);
  }

  let byImports: string[];
  if (map) {
    const changed: ChangedFile[] = [];
    for (const [path, lines] of hunks) {
      if (/\.test\.tsx?$/.test(path)) continue;
      if (!/\.tsx?$/.test(path)) {
        // Data files the queue scope lets through still select by imports.
        changed.push({ path, after: { ...NO_CODE, topLevel: true } });
        continue;
      }
      const before = gitShow(`${base}:platform/${path}`);
      const afterPath = join(platform, path);
      const after = existsSync(afterPath)
        ? readFileSync(afterPath, "utf8")
        : undefined;
      changed.push({
        path,
        before:
          before === undefined
            ? undefined
            : changedCode(path, before, lines.before),
        after:
          after === undefined
            ? undefined
            : changedCode(path, after, lines.after),
      });
    }
    // Top-level code runs at load; follow it to the functions that read it.
    const bindings = bindingsToFollow(map, changed);
    if (bindings.size) {
      const uses = new ReferenceIndex(platform, functionAt, (file, name) =>
        ranAtLoad(map, file, name),
      ).uses(bindings);
      for (const [path, names] of uses.functions) {
        changed.push({
          path,
          after: {
            functions: new Set([...names].filter((n) => n !== "*")),
            anonymous: names.has("*"),
            owners: new Map(),
            bindings: new Map(),
            topLevel: false,
          },
        });
      }
      for (const path of uses.unbound) {
        changed.push({
          path,
          after: { ...NO_CODE, topLevel: true },
        });
      }
      for (const test of uses.tests) if (known.has(test)) selected.add(test);
      console.info(
        `Top-level changes reach ${uses.functions.size} files' functions, ` +
          `${uses.tests.size} test files directly and ${uses.unbound.size} module-load statements.`,
      );
    }
    const selection = selectTests(map, changed);
    for (const test of selection.tests) if (known.has(test)) selected.add(test);
    // Tests newer than the map have no coverage yet.
    const mapped = new Set(map.tests);
    const unmapped = all.filter((test) => !mapped.has(test));
    for (const test of unmapped) selected.add(test);
    byImports = [...selection.byImports];
    console.info(
      `Coverage map: ${selection.tests.size} test files ran the changed functions; ` +
        `${unmapped.length} test files are newer than the map; ` +
        `${byImports.length} changed files select by imports (top-level or load-time code).`,
    );
    for (const path of byImports) console.info(`  by imports: ${path}`);
  } else {
    console.info(
      "No coverage map. Selecting every test that imports a changed file.",
    );
    byImports = [...hunks.keys()].filter((path) => !/\.test\.tsx?$/.test(path));
  }

  if (byImports.length) {
    vitest.config.related = byImports.map((path) => join(platform, path));
    const specs = await vitest.getRelevantTestSpecifications();
    for (const spec of specs) selected.add(relative(backend, spec.moduleId));
    if (!map && !specs.length && !selected.size) {
      console.info("No related tests found. Running the full backend suite.");
      for (const test of all) selected.add(test);
    }
  }

  const files = [...selected].sort();
  if (files.some((file) => !file.startsWith("src/"))) {
    throw new Error("Invalid backend test selection");
  }
  // Keep small selections on one runner. Larger selections share the same
  // deterministic file list and project-aware sequencer as release shards.
  const shards = files.length <= 100 ? [1] : [1, 2, 3, 4];
  console.info(
    `Selected ${files.length} of ${all.length} test files. Shard count is ${shards.length}.`,
  );
  writeFileSync("../backend-test-files", files.map((f) => `${f}\0`).join(""));
  appendFileSync(output, `shards=${JSON.stringify(shards)}\n`);
} finally {
  await vitest.close();
}

/** Changed line numbers per file (relative to platform/), on both sides. */
function changedLines(
  base: string,
): Map<string, { before: number[]; after: number[] }> {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  const paths = git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    "HEAD",
    "--",
    ":(top)platform/backend/src",
    ":(top)platform/shared",
  )
    .split("\0")
    .filter(Boolean);
  const files = new Map<string, { before: number[]; after: number[] }>();
  for (const path of paths) {
    const lines = { before: [] as number[], after: [] as number[] };
    const patch = git(
      "diff",
      "-U0",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      base,
      "HEAD",
      "--",
      `:(top,literal)${path}`,
    );
    for (const hunk of patch.matchAll(
      /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
    )) {
      lines.before.push(...lineRange(hunk[1], hunk[2]));
      lines.after.push(...lineRange(hunk[3], hunk[4]));
    }
    files.set(path.replace(/^platform\//, ""), lines);
  }
  return files;
}

function lineRange(start: string, count: string | undefined): number[] {
  const n = count === undefined ? 1 : Number(count);
  return Array.from({ length: n }, (_, i) => Number(start) + i);
}

function gitShow(spec: string): string | undefined {
  try {
    return execFileSync("git", ["show", spec], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined; // added in this merge group
  }
}

/** Builds the map from the nightly shards' records, when all are present. */
function readCoverageMap(dir: string | undefined): CoverageMap | undefined {
  if (!dir || !existsSync(dir)) return undefined;
  const parts = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
    (name) => name.endsWith(".jsonl"),
  );
  if (!parts.length) return undefined;
  const records: CoverageRecord[] = [];
  for (const part of parts) {
    for (const line of readFileSync(join(dir, part), "utf8").split("\n")) {
      if (line) records.push(JSON.parse(line) as CoverageRecord);
    }
  }
  return buildCoverageMap(records);
}
