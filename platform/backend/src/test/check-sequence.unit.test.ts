import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  runWorkspaceChecks,
  type WorkspaceCheck,
} from "../../../scripts/check-sequence";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "check sequence "));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a later tool starts only after the earlier process releases its resources", () => {
  const completed = path.join(dir, "completed");
  const observed = path.join(dir, "observed");
  const status = runWorkspaceChecks([
    nodeCheck(
      "first",
      "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'done'), 100)",
      completed,
    ),
    nodeCheck(
      "second",
      "const fs = require('node:fs'); fs.writeFileSync(process.argv[2], fs.readFileSync(process.argv[1]))",
      completed,
      observed,
    ),
  ]);
  expect(status).toBe(0);
  expect(fs.readFileSync(observed, "utf8")).toBe("done");
});

test("a tool failure preserves its exit code and prevents later tools from running", () => {
  const later = path.join(dir, "later");
  expect(
    runWorkspaceChecks([
      nodeCheck("fails", "process.exit(7)"),
      nodeCheck(
        "never",
        "require('node:fs').writeFileSync(process.argv[1], 'ran')",
        later,
      ),
    ]),
  ).toBe(7);
  expect(fs.existsSync(later)).toBe(false);
});

test("tool arguments containing spaces and shell syntax arrive unchanged", () => {
  const result = path.join(dir, "arguments");
  const args = ["two words", '"quoted"', "$literal", "semi;colon"];
  const check = nodeCheck(
    "arguments",
    "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))",
    result,
    ...args,
  );
  check.managesLane = true;
  expect(runWorkspaceChecks([check])).toBe(0);
  expect(JSON.parse(fs.readFileSync(result, "utf8"))).toEqual(args);
});

test("an unavailable tool surfaces its spawn error and stops the sequence", () => {
  const later = path.join(dir, "later");
  expect(() =>
    runWorkspaceChecks([
      {
        ...nodeCheck("missing", ""),
        command: path.join(dir, "missing-tool"),
      },
      nodeCheck(
        "never",
        "require('node:fs').writeFileSync(process.argv[1], 'ran')",
        later,
      ),
    ]),
  ).toThrow(/ENOENT/);
  expect(fs.existsSync(later)).toBe(false);
});

test.each([
  { mode: "all-commit", task: "check:commit" },
  { mode: "all-ci", task: "check:ci" },
  { mode: "all-type-check", task: "type-check" },
  { mode: "all-test", task: "test" },
  { mode: "all-knip", task: "knip" },
  { mode: "all-build", task: "build" },
  { mode: "all-lint", task: "lint" },
  {
    mode: "all-test",
    task: "test",
    forwarded: ["--", "run"],
    expected: ["--concurrency=1", "--", "run"],
  },
  {
    mode: "all-build",
    task: "build",
    forwarded: ["--", "--profile"],
    expected: ["--concurrency=1", "--", "--profile"],
  },
  {
    mode: "all-test",
    task: "test",
    forwarded: ["--concurrency=2", "--", "run"],
    expected: ["--concurrency=2", "--", "run"],
  },
])(
  "$mode works without native TypeScript support and limits workspace concurrency",
  ({ mode, task, forwarded = [], expected = ["--concurrency=1"] }) => {
    const recorded = path.join(dir, "turbo-arguments");
    const turbo = path.join(dir, "turbo");
    fs.writeFileSync(
      turbo,
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
    fs.chmodSync(turbo, 0o755);
    const platform = path.resolve(__dirname, "../../..");
    const result = spawnSync(
      process.execPath,
      [
        ...(process.features.typescript
          ? ["--no-experimental-strip-types"]
          : []),
        path.join(platform, "scripts/check-workspace.mjs"),
        mode,
        "--filter=@backend",
        ...forwarded,
      ],
      {
        cwd: platform,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}${path.delimiter}${process.env.PATH}`,
          ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT: "4Gi",
          ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST: "1",
          ARCHESTRA_DEV_LITE_STATE_DIR: path.join(dir, "dev-lite"),
          ARCHESTRA_HEAVY_LANE: "held",
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(recorded, "utf8"))).toEqual([
      task,
      "--filter=@backend",
      ...expected,
    ]);
  },
);

test("a frontend build runs the bundler with the options it is given", () => {
  const recorded = path.join(dir, "vite-build");
  const vite = path.join(dir, "vite");
  fs.writeFileSync(
    vite,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`,
  );
  fs.chmodSync(vite, 0o755);
  const platform = path.resolve(__dirname, "../../..");
  const result = spawnSync(
    process.execPath,
    [path.join(platform, "scripts/check-workspace.mjs"), "build", "--debug"],
    {
      cwd: path.join(platform, "frontend"),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        ARCHESTRA_HEAVY_LANE: "held",
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(fs.readFileSync(recorded, "utf8"))).toEqual([
    "build",
    "--debug",
  ]);
});

function nodeCheck(
  label: string,
  code: string,
  ...args: string[]
): WorkspaceCheck {
  return {
    label,
    command: process.execPath,
    args: ["-e", code, ...args],
    // Lane behavior has its own subprocess suite. Exercise sequencing directly
    // even when this test itself runs inside a small container's lane.
    env: { ...process.env, ARCHESTRA_HEAVY_LANE: "held" },
  };
}

test.each([false, true])(
  "shared checks run the compiler once with Turbo (%s)",
  (turbo) => {
    const platform = path.join(dir, "shared checks");
    const shared = path.join(platform, "shared");
    const scripts = path.join(platform, "scripts");
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(scripts);
    fs.writeFileSync(
      path.join(shared, "package.json"),
      '{"name":"@archestra/shared"}',
    );
    const source = path.resolve(__dirname, "../../..");
    fs.symlinkSync(
      path.join(source, "node_modules"),
      path.join(platform, "node_modules"),
      "junction",
    );
    for (const file of [
      "check-workspace.mjs",
      "check-workspace.ts",
      "check-sequence.ts",
      "commit-scope.ts",
      "heavy-lane.ts",
    ]) {
      fs.copyFileSync(
        path.join(source, "scripts", file),
        path.join(scripts, file),
      );
    }
    fs.copyFileSync(
      path.join(source, "vitest.resources.ts"),
      path.join(platform, "vitest.resources.ts"),
    );
    const recorded = path.join(dir, "shared-tools");
    const record = `require("node:fs").appendFileSync(${JSON.stringify(recorded)}, require("node:path").basename(process.argv[1]) + "\\n");`;
    fs.writeFileSync(path.join(scripts, "type-check.ts"), record);
    for (const tool of ["knip", "oxlint", "oxfmt"]) {
      fs.writeFileSync(
        path.join(dir, tool),
        `#!${process.execPath}\n${record}`,
      );
      fs.chmodSync(path.join(dir, tool), 0o755);
    }
    const result = spawnSync(
      process.execPath,
      [
        ...(process.features.typescript
          ? ["--no-experimental-strip-types"]
          : []),
        path.join(scripts, "check-workspace.mjs"),
        "commit",
      ],
      {
        cwd: shared,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}${path.delimiter}${process.env.PATH}`,
          TURBO_HASH: turbo ? "task-hash" : "",
          ARCHESTRA_HEAVY_LANE: "held",
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(recorded, "utf8").trim().split("\n")).toEqual(
      turbo
        ? ["knip", "oxlint", "oxfmt"]
        : ["type-check.ts", "knip", "oxlint", "oxfmt"],
    );
  },
);
