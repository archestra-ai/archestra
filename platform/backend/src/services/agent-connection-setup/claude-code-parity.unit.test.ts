import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import {
  filesOf,
  INSTALLED_PROGRAM,
  PLAN_ORIGIN,
  PROGRAM_SKIP_REASON,
  programBin,
  removeComputer,
  runSetup,
  type ScratchComputer,
  scratchComputer,
  undoSetup,
} from "./claude-code.test-runners";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "./types";

/**
 * Today's installer script and the `archestra` program set Claude Code up
 * the same way: each case runs both on the same home folder, and the two
 * folders must hold the same files afterwards. Only each one's own files
 * may differ: the launch wrapper (the script's startup guard, the program's
 * startup check), the receipt, and the program's folders under
 * `~/.archestra`. Every other difference is listed in
 * {@link KNOWN_DIFFERENCES} with its reason, and a case fails on a
 * difference that is not listed, and on a listed one that is gone.
 *
 * Then the program takes its setup off (`archestra dev undo`), and the home
 * folder must be as it was before. The script has no such command.
 *
 * The program's runs need its test build (see `claude-code.test-runners.ts`);
 * without it, the cases are skipped with a message that says how to build it.
 */

const MCP = {
  serverName: "archestra",
  toolPrefix: "archestra__",
  url: `${PLAN_ORIGIN}/v1/mcp/default-gateway`,
};

const ANTHROPIC_KEY: SetupScriptProxySection = {
  authMode: "virtual-key",
  provider: "anthropic",
  providerLabel: "Anthropic",
  baseUrl: `${PLAN_ORIGIN}/v1`,
  url: `${PLAN_ORIGIN}/v1/anthropic/profile-1`,
  proxyName: "default_proxy",
  virtualKey: "arch_test_value",
  virtualKeyName: "Connection setup",
  passthroughVirtualKey: null,
  model: null,
};

const ANTHROPIC_PASSTHROUGH: SetupScriptProxySection = {
  ...ANTHROPIC_KEY,
  authMode: "provider-key",
  virtualKey: null,
  virtualKeyName: null,
  passthroughVirtualKey: "arch_test_passthrough_value",
};

const BEDROCK_KEY: SetupScriptProxySection = {
  ...ANTHROPIC_KEY,
  provider: "bedrock",
  providerLabel: "Amazon Bedrock",
  url: `${PLAN_ORIGIN}/v1/bedrock/profile-1`,
};

const SKILLS: SetupScriptSkillsSection = {
  cloneUrl: `${PLAN_ORIGIN}/skill-marketplace/archestra_skl_test_value/repo.git`,
  marketplaceName: "acme-skills",
  hasSkills: true,
  pluginNames: ["acme-tools", "Acme Review"],
};

/** The system the script is written for: the one the test runs on. */
const PLATFORM = process.platform === "darwin" ? "macos" : "linux";

function context(
  overrides: Partial<SetupScriptContext> = {},
): SetupScriptContext {
  return {
    clientId: "claude-code",
    platform: PLATFORM,
    appName: "Archestra",
    mcp: MCP,
    proxy: ANTHROPIC_KEY,
    skills: SKILLS,
    managedInstructionsSource: {
      url: `${PLAN_ORIGIN}/v1/connection-instructions`,
      token: "cmi1_test_value",
    },
    ...overrides,
  };
}

const ONLY = { mcp: null, proxy: null, skills: null };

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A person's own Claude Code files from before any setup. */
const USER_CLAUDE_JSON = json({
  numStartups: 12,
  projects: {
    "/work/app": {
      allowedTools: [],
      mcpServers: { notes: { type: "stdio", command: "notes-server" } },
    },
  },
  theme: "dark",
});

const USER_SETTINGS = json({
  model: "opus",
  env: {
    ANTHROPIC_BASE_URL: "https://llm.internal.example",
    ANTHROPIC_CUSTOM_HEADERS: "X-Team: platform",
    AWS_REGION: "eu-west-1",
  },
  permissions: { allow: ["Bash(ls:*)"] },
});

/**
 * The differences between the script's home folder and the program's that
 * are not a defect, by path: why each one is right.
 */
const LEDGER =
  "The script's list of the permission rules it added, so that its startup guard removes only those. The program keeps the same in its receipt.";
const BACKUP =
  "The script's copy of settings.json from before its change. The program writes no copy: its receipt holds the value of each key it changed, and a disconnect puts each back.";
const KNOWN_DIFFERENCES: Record<string, string> = {
  ".archestra/claude-appa-permissions.json": LEDGER,
  "claude-config/.archestra/claude-appa-permissions.json": LEDGER,
  ".claude/settings.json.archestra-backup": BACKUP,
  "claude-config/settings.json.archestra-backup": BACKUP,
  ".claude/settings.json":
    "With CLAUDE_CONFIG_DIR, the script writes the LLM proxy keys to ~/.claude/settings.json, which Claude Code does not read then. The program writes them to the config folder's settings.json (the next difference). A defect of the script: the program is right.",
  "claude-config/settings.json":
    "With CLAUDE_CONFIG_DIR, the program writes the LLM proxy keys to the config folder's settings.json, where Claude Code reads them; the script leaves them out there (see ~/.claude/settings.json).",
};

/** The program's own files (the program, its receipts, its state): never a difference. */
function isProgramOwn(file: string): boolean {
  return ["bin", "connections", "connect"].some((folder) =>
    file.startsWith(`.archestra/${folder}/`),
  );
}

/** The script's launch wrapper: its startup guard and the guard's files. */
function isScriptLaunchWrapper(file: string): boolean {
  return (
    file.startsWith(".archestra/claude-startup-guard.") ||
    file.startsWith(".archestra/claude/")
  );
}

const PROFILE_FILES = new Set([
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".zshrc",
  ".zprofile",
]);

/**
 * A shell profile file without the marked blocks of archestra: the launch
 * wrappers of both. A file that held only a block is as if it were not there.
 */
function withoutBlocks(text: string): string | undefined {
  const kept = text.replace(
    /^# >>> archestra ([^\n]+) >>>\n[\s\S]*?^# <<< archestra \1 <<<\n?/gm,
    "",
  );
  return kept.trim() === "" ? undefined : kept.replace(/\n{2,}$/, "\n");
}

/** What a file says, for the comparison: JSON as its value. */
function content(file: string, text: string | undefined): unknown {
  if (text === undefined) return undefined;
  if (file.endsWith(".json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** The files of the two home folders that differ, apart from the plan's. */
function differences(
  script: Record<string, string>,
  program: Record<string, string>,
): Record<string, { script: unknown; program: unknown }> {
  const found: Record<string, { script: unknown; program: unknown }> = {};
  const names = new Set([...Object.keys(script), ...Object.keys(program)]);
  // A folder that holds only the plan's own files is the plan's too.
  const holdsOnlyOwn = (folder: string, files: Record<string, string>) =>
    Object.keys(files).some((name) => name.startsWith(folder)) &&
    Object.keys(files)
      .filter((name) => name.startsWith(folder) && name !== folder)
      .every((name) => isProgramOwn(name) || isScriptLaunchWrapper(name));
  for (const name of [...names].sort()) {
    if (isProgramOwn(name) || isScriptLaunchWrapper(name)) continue;
    if (name.endsWith("/") && holdsOnlyOwn(name, { ...script, ...program }))
      continue;
    let a: string | undefined = script[name];
    let b: string | undefined = program[name];
    if (PROFILE_FILES.has(name)) {
      a = a === undefined ? undefined : withoutBlocks(a);
      b = b === undefined ? undefined : withoutBlocks(b);
    }
    const left = content(name, a);
    const right = content(name, b);
    if (!isDeepStrictEqual(left, right)) {
      found[name] = { script: left, program: right };
    }
  }
  return found;
}

interface Case {
  context: SetupScriptContext;
  /** The home folder before the setup, by path with `/`. */
  before: Record<string, string>;
  /** `CLAUDE_CONFIG_DIR`, as a folder of the home folder. */
  configDir?: string;
  /** How many times each runs the setup. */
  runs?: number;
  /** The keys of {@link KNOWN_DIFFERENCES} this case shows. */
  differs: string[];
}

const CASES: Record<string, Case> = {
  // Everything, over a person's own settings and shell profile.
  everything: {
    context: context(),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".claude/settings.json": USER_SETTINGS,
      ".bashrc": "alias ll='ls -l'\n",
    },
    differs: [
      ".archestra/claude-appa-permissions.json",
      ".claude/settings.json.archestra-backup",
    ],
  },
  // The same setup again: a second run changes nothing more.
  "everything, run twice": {
    context: context(),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".claude/settings.json": USER_SETTINGS,
      ".bashrc": "alias ll='ls -l'\n",
    },
    runs: 2,
    differs: [
      ".archestra/claude-appa-permissions.json",
      ".claude/settings.json.archestra-backup",
    ],
  },
  // On a computer where Claude Code made nothing yet: Bedrock, and plugins
  // with no skills of their own.
  "bedrock and plugins on an empty home": {
    context: context({
      proxy: BEDROCK_KEY,
      skills: { ...SKILLS, hasSkills: false, pluginNames: ["acme-tools"] },
    }),
    before: {},
    differs: [
      ".archestra/claude-appa-permissions.json",
      // Claude Code's `plugin marketplace add` made settings.json before the
      // script changed it.
      ".claude/settings.json.archestra-backup",
    ],
  },
  // The subscription passes through; skills with no plugins.
  "passthrough and skills": {
    context: context({
      ...ONLY,
      proxy: ANTHROPIC_PASSTHROUGH,
      skills: { ...SKILLS, pluginNames: [] },
    }),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".claude/settings.json": USER_SETTINGS,
    },
    differs: [".claude/settings.json.archestra-backup"],
  },
  // Only the tools.
  "tools only": {
    context: context({ ...ONLY, mcp: MCP }),
    before: {
      ".claude.json": USER_CLAUDE_JSON,
      ".zshrc": "export EDITOR=vi\n",
    },
    differs: [".archestra/claude-appa-permissions.json"],
  },
  // Claude Code in a config folder of its own (CLAUDE_CONFIG_DIR).
  "everything in a config folder of its own": {
    context: context(),
    before: {
      "claude-config/.claude.json": USER_CLAUDE_JSON,
      "claude-config/settings.json": USER_SETTINGS,
    },
    configDir: "claude-config",
    differs: [
      ".claude/settings.json",
      "claude-config/.archestra/claude-appa-permissions.json",
      "claude-config/settings.json",
      "claude-config/settings.json.archestra-backup",
    ],
  },
};

describe.skipIf(!programBin())(
  "Claude Code: the program sets up what today's script sets up",
  () => {
    test.each(Object.entries(CASES))(
      "%s",
      async (_name, setup) => {
        const options = { before: setup.before, configDir: setup.configDir };
        const computers: ScratchComputer[] = [];
        try {
          const script = await scratchComputer(options);
          const program = await scratchComputer(options);
          computers.push(script, program);
          for (let run = 0; run < (setup.runs ?? 1); run++) {
            const bySCript = await runSetup("script", script, setup.context);
            expect(bySCript.code, bySCript.stdout + bySCript.stderr).toBe(0);
            const byProgram = await runSetup("program", program, setup.context);
            expect(byProgram.code, byProgram.stdout + byProgram.stderr).toBe(0);
          }

          const found = differences(
            await filesOf(script),
            await filesOf(program),
          );
          expect(
            Object.keys(found).filter((name) => !(name in KNOWN_DIFFERENCES)),
            `differences no list names: ${JSON.stringify(found, null, 2)}`,
          ).toEqual([]);
          expect(Object.keys(found).sort()).toEqual([...setup.differs].sort());

          // The program takes its setup off: the home folder is as before
          // the setup, with the program in it.
          const undone = await undoSetup(program);
          expect(undone.code, undone.stdout + undone.stderr).toBe(0);
          const before = await scratchComputer({
            ...options,
            before: { ...setup.before, ...INSTALLED_PROGRAM },
          });
          computers.push(before);
          expect(await filesOf(program)).toEqual(await filesOf(before));
        } finally {
          for (const computer of computers) await removeComputer(computer);
        }
      },
      60_000,
    );
  },
);

test("each known difference is the reason of a case", () => {
  const shown = new Set(Object.values(CASES).flatMap((c) => c.differs));
  expect(Object.keys(KNOWN_DIFFERENCES).sort()).toEqual([...shown].sort());
});

// Without the build, the test output says why the comparison did not run.
if (!programBin()) test.skip(PROGRAM_SKIP_REASON, () => {});
