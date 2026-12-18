import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ConnectPlanSchema } from "@archestra/shared/connect";
import { renderSetupScript } from "./index";
import { buildClaudeCodePlan } from "./plans/claude-code";
import type { SetupScriptContext } from "./types";

/**
 * Two ways to run Claude Code's setup on a scratch home folder:
 *
 * - `script`: today's installer script, run with bash;
 * - `program`: the `archestra` program with the plan of the same setup
 *   (`archestra dev apply-plan <plan.json>`).
 *
 * The tests of Claude Code's setup run against both, so that the program
 * keeps doing what the script does. Both use the program's stand-in for
 * `claude` (`archestra-cli/tests/fixtures/claude_stub.py`) unless a test
 * brings its own, and neither touches the network or the real home folder.
 *
 * The program is a debug build with the Cargo feature `dev-commands`, which
 * release builds leave out. A test finds it by {@link PROGRAM_BIN_ENV}:
 *
 *   cd platform/archestra-cli && cargo build --locked --features dev-commands
 *   ARCHESTRA_CLI_TEST_BIN=$PWD/target/debug/archestra npx vitest run ...
 *
 * Without it, the program's runs are skipped with {@link PROGRAM_SKIP_REASON}
 * and only the script runs: the backend's test run does not build Rust.
 * The CI job that builds the program also sets {@link PROGRAM_REQUIRED_ENV},
 * so that a missing build fails the test files instead.
 */

/** The environment variable with the path of the `archestra` test build. */
const PROGRAM_BIN_ENV = "ARCHESTRA_CLI_TEST_BIN";

/** `true`: the program's runs must not be skipped. */
const PROGRAM_REQUIRED_ENV = "ARCHESTRA_CLI_TEST_BIN_REQUIRED";

const BUILD_HINT = `Build it with \`cargo build --locked --features dev-commands\` in platform/archestra-cli, and set ${PROGRAM_BIN_ENV} to target/debug/archestra.`;

export const PROGRAM_SKIP_REASON = `${PROGRAM_BIN_ENV} is not set: the runs of the archestra program are skipped. ${BUILD_HINT}`;

export type SetupTarget = "script" | "program";

/**
 * The `archestra` test build, or `null` when the tests have none. Throws
 * when {@link PROGRAM_REQUIRED_ENV} is `true` and there is no build.
 */
export function programBin(): string | null {
  const bin = process.env[PROGRAM_BIN_ENV] || null;
  if (!bin && process.env[PROGRAM_REQUIRED_ENV] === "true") {
    throw new Error(
      `${PROGRAM_BIN_ENV} is not set, and ${PROGRAM_REQUIRED_ENV} is true: the runs of the archestra program must not be skipped. ${BUILD_HINT}`,
    );
  }
  return bin;
}

/** The targets a test runs against here: the program only with its build. */
export function setupTargets(): SetupTarget[] {
  return programBin() ? ["script", "program"] : ["script"];
}

const CLI_DIR = path.resolve(__dirname, "../../../../archestra-cli");
const CLAUDE_STUB = path.join(CLI_DIR, "tests/fixtures/claude_stub.py");

/** The deployment of the plans: the address the contexts name. */
export const PLAN_ORIGIN = "https://archestra.example.com";
const PLAN_SETUP_ID = "00000000-0000-4000-8000-000000000001";

/** The home folder as the tree of a scratch computer names it. */
const HOME = "{{HOME}}";

/**
 * The program as `archestra connect` leaves it before the setup: it copies
 * itself to `~/.archestra/bin` first. A program run starts from a home folder
 * with this file, as a real connect does.
 */
export const INSTALLED_PROGRAM: Record<string, string> = {
  ".archestra/bin/archestra": "the archestra program\n",
};

const execFileAsync = promisify(execFile);

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** A scratch computer: a home folder, a folder of shims, the stand-in's log. */
export interface ScratchComputer {
  root: string;
  home: string;
  bin: string;
  /** The log of the stand-in for `claude`, one JSON line per call. */
  log: string;
  /** `CLAUDE_CONFIG_DIR`, when the computer has one. */
  configDir: string | null;
}

export async function scratchComputer(
  options: {
    /** The home folder's files before the setup, by path with `/`. */
    before?: Record<string, string>;
    /** The text of `bin/claude`; the default starts the stand-in. */
    claude?: string;
    /** A `CLAUDE_CONFIG_DIR` in the home folder, by path with `/`. */
    configDir?: string;
  } = {},
): Promise<ScratchComputer> {
  const root = await mkdtemp(path.join(tmpdir(), "archestra-claude-code-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const log = path.join(root, "claude.log");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  for (const [rel, text] of Object.entries(options.before ?? {})) {
    const file = path.join(home, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const claude = path.join(bin, "claude");
  await writeFile(
    claude,
    options.claude ??
      `#!/bin/sh\nexec python3 '${CLAUDE_STUB}' '${log}' "$@"\n`,
  );
  await chmod(claude, 0o755);
  const configDir = options.configDir
    ? path.join(home, options.configDir)
    : null;
  return { root, home, bin, log, configDir };
}

export async function removeComputer(computer: ScratchComputer): Promise<void> {
  await rm(computer.root, { recursive: true, force: true });
}

/** Claude Code's plan for `context`, as a deployment would send it. */
function planFor(context: SetupScriptContext): unknown {
  return ConnectPlanSchema.parse(
    buildClaudeCodePlan({
      setup: {} as never,
      grant: null,
      context,
      plan: {
        format: 1,
        clientId: "claude-code",
        setupId: PLAN_SETUP_ID,
        revision: 1,
        baseUrl: PLAN_ORIGIN,
        deploymentId: "deployment-1",
        revokeToken: "archestra_cst_test_revoke_token",
      },
    }),
  );
}

/**
 * Runs the setup of `context` on the computer with `target`. A run that
 * fails is a result too: the test decides.
 */
export async function runSetup(
  target: SetupTarget,
  computer: ScratchComputer,
  context: SetupScriptContext,
  env: Record<string, string> = {},
): Promise<RunResult> {
  // The stand-in cannot read the name a repository gives its marketplace.
  const skills = context.skills;
  if (skills) {
    await writeFile(
      `${computer.log}.marketplaces.json`,
      JSON.stringify({ [skills.cloneUrl]: skills.marketplaceName }),
    );
  }
  if (target === "script") {
    const script = path.join(computer.root, "setup.sh");
    await writeFile(script, renderSetupScript(context));
    return run("bash", [script], computer, env);
  }
  const bin = programBin();
  if (!bin) throw new Error(PROGRAM_SKIP_REASON);
  for (const [rel, text] of Object.entries(INSTALLED_PROGRAM)) {
    const file = path.join(computer.home, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const planFile = path.join(computer.root, "plan.json");
  await writeFile(planFile, JSON.stringify(planFor(context)));
  return run(bin, ["dev", "apply-plan", planFile], computer, env);
}

/** `archestra dev undo claude-code`: the program takes its setup off. */
export async function undoSetup(
  computer: ScratchComputer,
  env: Record<string, string> = {},
): Promise<RunResult> {
  const bin = programBin();
  if (!bin) throw new Error(PROGRAM_SKIP_REASON);
  return run(bin, ["dev", "undo", "claude-code"], computer, env);
}

async function run(
  program: string,
  args: string[],
  computer: ScratchComputer,
  env: Record<string, string>,
): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(program, args, {
      cwd: computer.home,
      env: {
        HOME: computer.home,
        PATH: `${computer.bin}${path.delimiter}${process.env.PATH ?? ""}`,
        LANG: "C.UTF-8",
        TMPDIR: computer.root,
        NO_COLOR: "1",
        // A scratch home has no keychain: the program keeps sign-ins in a file.
        ARCHESTRA_CLI_CREDENTIAL_STORE: "file",
        ...(computer.configDir
          ? { CLAUDE_CONFIG_DIR: computer.configDir }
          : {}),
        ...env,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    if (typeof failed.code !== "number") throw error;
    return {
      code: failed.code,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

/**
 * Every file of the home folder, by path with `/`, with the home folder's
 * path written as {@link HOME}. Empty folders are listed with a `/` at the
 * end and no text.
 */
export async function filesOf(
  computer: ScratchComputer,
): Promise<Record<string, string>> {
  const root = computer.home;
  const files: Record<string, string> = {};
  async function walk(folder: string): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true });
    if (entries.length === 0 && folder !== root) {
      files[`${path.relative(root, folder).split(path.sep).join("/")}/`] = "";
    }
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
        continue;
      }
      const rel = path.relative(root, file).split(path.sep).join("/");
      files[rel] = (await readFile(file, "utf8")).split(root).join(HOME);
    }
  }
  await walk(root);
  return Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** A JSON file of the home folder. */
export async function readJson(
  computer: ScratchComputer,
  rel: string,
): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(computer.home, rel), "utf8"));
}
