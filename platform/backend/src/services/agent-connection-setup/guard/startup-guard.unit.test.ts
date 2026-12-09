// oxlint-disable no-template-curly-in-string -- asserts on emitted shell source, where `${VAR}` is shell parameter expansion

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  CLAUDE_CODE_PROXY_ENV_KEYS,
  STARTUP_GUARD_FORMAT_VERSION,
  STARTUP_GUARD_INSTALL,
} from "@archestra/shared/consts";
import { describe, expect, test } from "vitest";
import { renderTerminalScreen } from "@/test/terminal-screen";
import type { SetupScriptContext } from "../index";
import {
  CLAUDE_CODE_GUARD_CLIENT,
  CODEX_GUARD_CLIENT,
  COPILOT_GUARD_CLIENT,
} from "./clients";
import {
  buildStartupGuardContext,
  buildStartupGuardInstallSection,
  renderStartupGuardScript,
  type StartupGuardClient,
  type StartupGuardContext,
  startupGuardUnreachableWarning,
} from "./startup-guard";

const execFileAsync = promisify(execFile);

test("unreachable diagnostics show only the instance origin, without credentials or resource tokens", () => {
  const warning = startupGuardUnreachableWarning(
    {
      appName: "Test Platform",
      healthUrl:
        "https://user:secret@instance.example:8443/private/token?key=secret#secret",
      proxy: null,
      mcp: null,
      skills: null,
    },
    CLAUDE_CODE_GUARD_CLIENT,
  );
  expect(warning).toContain(
    "Test Platform is unreachable at https://instance.example:8443",
  );
  expect(warning).not.toMatch(/user|secret|private|token/);
});

// This suite pins the Claude Code descriptor's rendered guard behavior — the
// reference client for the shared engine.
const {
  scriptRelpath: CLAUDE_CODE_GUARD_SCRIPT_RELPATH,
  skipRelpath: CLAUDE_CODE_GUARD_SKIP_RELPATH,
  markerStart: CLAUDE_CODE_GUARD_MARKER_START,
  markerEnd: CLAUDE_CODE_GUARD_MARKER_END,
} = STARTUP_GUARD_INSTALL["claude-code"];

const CTX: StartupGuardContext = {
  appName: "Archestra",
  healthUrl:
    "https://archestra.example.com/v1/health?mcp=prod-gateway&llm=profile-123",
  proxy: {
    provider: "anthropic",
    providerLabel: "Anthropic",
    url: "https://archestra.example.com/v1/anthropic/profile-123",
    ref: "profile-123",
    proxyName: "default_proxy",
  },
  mcp: {
    serverName: "prod_gateway",
    url: "https://archestra.example.com/v1/mcp/prod-gateway",
    ref: "prod-gateway",
  },
  skills: {
    marketplaceName: "acme-skills",
    cloneUrl:
      "https://archestra.example.com/skill-marketplace/archestra_skl_token123/repo.git",
  },
};

async function expectValidBash(script: string): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "archestra-guard-"));
  const file = path.join(dir, "guard.sh");
  try {
    await writeFile(file, script, "utf8");
    await execFileAsync("bash", ["-n", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A sandboxed $HOME the guard can freely mutate: the guard file at its real
 * install path, shell profiles carrying the wrapper marker block, a proxy
 * settings.json, a `claude` stub that logs its argv, and a `curl` stub that
 * answers the health fetch. Everything the guard's disconnect/uninstall
 * actions touch lives here, never in the developer's real home.
 */
interface GuardHome {
  dir: string;
  home: string;
  guardFile: string;
  skipFile: string;
  claudeLog: string;
  settingsFile: string;
  env: Record<string, string>;
}

const PROFILE_SENTINEL = "export ARCHESTRA_TEST_SENTINEL=1";

async function makeGuardHome(params: {
  script: string;
  curlExitCode: number;
  curlBody?: string;
  /** Pre-recorded disconnected kinds, one per line. */
  skipFileContent?: string;
}): Promise<GuardHome> {
  const dir = await mkdtemp(path.join(tmpdir(), "archestra-guard-run-"));
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  const guardFile = path.join(home, CLAUDE_CODE_GUARD_SCRIPT_RELPATH);
  const skipFile = path.join(home, CLAUDE_CODE_GUARD_SKIP_RELPATH);
  const claudeLog = path.join(home, "claude-calls.log");
  const settingsFile = path.join(home, ".claude", "settings.json");

  await mkdir(path.dirname(guardFile), { recursive: true });
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await mkdir(bin, { recursive: true });

  // Keep the real shell flow and frame count while shortening visual waits.
  // Separate source assertions below pin the production pacing values.
  const testScript = params.script
    .replace("FRAME_SLEEP=0.25", "FRAME_SLEEP=0.025")
    .replace("KEYS_WAIT=1.5", "KEYS_WAIT=0.05")
    .replace("-t 6 key", "-t 1 key")
    .replace("sleep 1.2\n", "sleep 0.05\n");
  await writeFile(guardFile, testScript, "utf8");
  await chmod(guardFile, 0o755);
  if (params.skipFileContent !== undefined) {
    await writeFile(skipFile, params.skipFileContent, "utf8");
  }

  const profileBlock = `${PROFILE_SENTINEL}\n${CLAUDE_CODE_GUARD_MARKER_START}\nclaude() { command claude "$@"; }\n${CLAUDE_CODE_GUARD_MARKER_END}\n`;
  await writeFile(path.join(home, ".zshrc"), profileBlock, "utf8");
  await writeFile(path.join(home, ".bashrc"), profileBlock, "utf8");

  await writeFile(
    settingsFile,
    `${JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: "https://archestra.example.com/v1/anthropic/p",
          ANTHROPIC_AUTH_TOKEN: "vk-secret",
          ANTHROPIC_CUSTOM_HEADERS:
            "X-Archestra-Agent-Id: claude-code\nX-Archestra-Virtual-Key: vk-secret",
          USER_OWNED_KEY: "keep-me",
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const curlStub = path.join(bin, "curl");
  await writeFile(
    curlStub,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/curl-calls.log"
case "$*" in *" -o "*) exit ${params.curlExitCode};; esac
printf '%s' '${params.curlBody ?? '{"mcp":"ok","llm":"ok"}'}'
exit ${params.curlExitCode}
`,
    "utf8",
  );
  const claudeStub = path.join(bin, "claude");
  await writeFile(
    claudeStub,
    `#!/bin/sh
echo "$@" >> "$HOME/claude-calls.log"
exit 0
`,
    "utf8",
  );
  await chmod(curlStub, 0o755);
  await chmod(claudeStub, 0o755);

  return {
    dir,
    home,
    guardFile,
    skipFile,
    claudeLog,
    settingsFile,
    env: {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: "",
      PATH: `${bin}:${process.env.PATH}`,
    } as Record<string, string>,
  };
}

/**
 * Runs the guard with stdin/stdout as pipes, so it takes its non-interactive
 * path — the one automation hits — which must never prompt and always exit 0
 * (execFile rejects on non-zero exit, so a resolved promise IS that
 * assertion).
 */
async function runGuardNonInteractive(params: {
  script: string;
  curlExitCode: number;
  curlBody?: string;
  skipFileContent?: string;
  args?: string[];
  env?: Record<string, string>;
}): Promise<{ stdout: string; stderr: string; guardHome: GuardHome }> {
  const guardHome = await makeGuardHome(params);
  const { stdout, stderr } = await execFileAsync(
    "bash",
    [guardHome.guardFile, ...(params.args ?? [])],
    { env: { ...guardHome.env, ...params.env } },
  );
  return { stdout, stderr, guardHome };
}

/**
 * A python pty driver, so the guard sees a real tty on both ends and takes
 * its interactive path. `keys` is typed into the pty up front and sits in
 * the input queue until the guard reads it — during the retry ladder or at
 * the combined down prompt. Each step's keys are typed only once its marker
 * is on screen, after the marker of the step before it: the answers of someone
 * who reads each screen first. With `strict`, a step whose screen never
 * appeared fails the run.
 */
const OUTAGE_PANEL_ENTER_LINE = "Disconnect and start";
const CONFIRM_TITLE = "Disconnect Claude Code from Archestra?";
const KEY_COLUMN_LINE = "Skip this check";
// No `import pty`: the driver is saved as pty.py, and would import itself and
// play the whole scenario twice.
const PTY_DRIVER = `import fcntl, json, os, select, struct, sys, termios, time
guard = sys.argv[1]
keys = sys.argv[2]
steps = [(marker.encode(), typed) for marker, typed in json.loads(sys.argv[3])]
strict = sys.argv[4] == "1"
rows = int(sys.argv[5])
seen = 0
pid, master = os.forkpty()
if pid == 0:
    os.execvp("bash", ["bash", guard])
# 0 leaves the size unset, which the launch check reads as unknown
if rows:
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, 100, 0, 0))
if keys:
    os.write(master, keys.encode())
out = b""
while True:
    try:
        r, _, _ = select.select([master], [], [], 30)
    except OSError:
        break
    if not r:
        os.kill(pid, 9)
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    while steps:
        at = out.find(steps[0][0], seen)
        if at < 0:
            break
        seen = at + len(steps[0][0])
        os.write(master, steps.pop(0)[1].encode())
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
if strict and steps:
    sys.stderr.write("never on screen: %r, after: %r" % (steps[0][0], out[-900:]))
    sys.exit(3)
`;

async function runGuardInteractive(params: {
  script: string;
  curlExitCode: number;
  curlBody?: string;
  skipFileContent?: string;
  keys: string;
  /** Typed once the outage panel is on screen. */
  keysAtOutagePanel?: string;
  /** Screens to answer in order: [text on that screen, keys typed at it]. */
  steps?: [string, string][];
  /** The terminal's height; unset, the launch check does not know it. */
  rows?: number;
}): Promise<{ output: string; guardHome: GuardHome }> {
  const guardHome = await makeGuardHome(params);
  return { output: await runPtyDriver(guardHome, params), guardHome };
}

/** Runs the guard already written to `guardHome` on a pty; returns what it drew. */
async function runPtyDriver(
  guardHome: GuardHome,
  params: {
    keys: string;
    keysAtOutagePanel?: string;
    steps?: [string, string][];
    rows?: number;
  },
): Promise<string> {
  const driver = path.join(guardHome.dir, "pty.py");
  await writeFile(driver, PTY_DRIVER, "utf8");
  const steps =
    params.steps ??
    (params.keysAtOutagePanel
      ? [[OUTAGE_PANEL_ENTER_LINE, params.keysAtOutagePanel]]
      : []);
  const { stdout } = await execFileAsync(
    "python3",
    [
      driver,
      guardHome.guardFile,
      params.keys,
      JSON.stringify(steps),
      params.steps ? "1" : "0",
      String(params.rows ?? 0),
    ],
    { env: guardHome.env, timeout: 60_000 },
  );
  return stdout;
}

async function readClaudeLog(guardHome: GuardHome): Promise<string> {
  return existsSync(guardHome.claudeLog)
    ? await readFile(guardHome.claudeLog, "utf8")
    : "";
}

/**
 * Runs the real install section (the connect step that writes the guard) in a
 * sandboxed $HOME, with a minimal preamble supplying the setup script's say/ok
 * helpers. `preExistingGuard`, when given, is written to the guard path first so
 * the section's pre-feature detection has a prior guard to inspect. Returns the
 * install's stdout and the path of the guard it wrote.
 */
async function runInstallSection(params: {
  preExistingGuard?: string;
  ctx?: StartupGuardContext;
  client?: StartupGuardClient;
}): Promise<{ stdout: string; guardFile: string; home: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "archestra-guard-install-"));
  const home = path.join(dir, "home");
  const client = params.client ?? CLAUDE_CODE_GUARD_CLIENT;
  const guardFile = path.join(home, client.scriptRelpath);
  await mkdir(path.dirname(guardFile), { recursive: true });
  if (params.preExistingGuard !== undefined) {
    await writeFile(guardFile, params.preExistingGuard, "utf8");
  }
  const preamble = [
    "ARCH_C_RESET=''; ARCH_C_HEAD=''; ARCH_C_OK=''",
    `say()  { printf '\\n==> %s\\n' "$1"; }`,
    `ok()   { printf '==> %s\\n' "$1"; }`,
    "",
  ].join("\n");
  const scriptFile = path.join(dir, "install.sh");
  await writeFile(
    scriptFile,
    preamble + buildStartupGuardInstallSection(params.ctx ?? CTX, client),
    "utf8",
  );
  const { stdout } = await execFileAsync("bash", [scriptFile], {
    env: {
      ...process.env,
      HOME: home,
      SHELL: "/bin/bash",
    } as Record<string, string>,
  });
  // the sandbox $HOME (and the guard it wrote) is left on disk for the caller to
  // read back, then reaped by the OS temp sweeper.
  return { stdout, guardFile, home };
}

describe("buildStartupGuardContext", () => {
  test("derives refs and the single health URL from the connect-wired URLs", () => {
    const setupCtx: SetupScriptContext = {
      clientId: "claude-code",
      platform: "macos",
      appName: "Archestra",
      mcp: {
        serverName: "prod_gateway",
        toolPrefix: "archestra__",
        url: "https://archestra.example.com/v1/mcp/prod-gateway",
      },
      proxy: {
        authMode: "provider-key",
        provider: "anthropic",
        providerLabel: "Anthropic",
        baseUrl: "https://archestra.example.com/v1",
        url: "https://archestra.example.com/v1/anthropic/profile-123",
        proxyName: "default_proxy",
        virtualKey: null,
        virtualKeyName: null,
        passthroughVirtualKey: null,
        model: null,
      },
      skills: null,
    };
    const guardCtx = buildStartupGuardContext(setupCtx);
    expect(guardCtx.healthUrl).toBe(
      "https://archestra.example.com/v1/health?mcp=prod-gateway&llm=profile-123",
    );
    expect(guardCtx.mcp?.ref).toBe("prod-gateway");
    expect(guardCtx.proxy?.ref).toBe("profile-123");

    // gateway-only connects still get a health URL with just the mcp param
    const mcpOnly = buildStartupGuardContext({
      ...setupCtx,
      proxy: null,
    });
    expect(mcpOnly.healthUrl).toBe(
      "https://archestra.example.com/v1/health?mcp=prod-gateway",
    );
  });
});

describe("renderStartupGuardScript", () => {
  test("renders parseable bash with no unrendered placeholders", async () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    await expectValidBash(script);
    expect(script).not.toMatch(/<[a-z-]+>/);
    expect(script.startsWith("#!/usr/bin/env bash")).toBe(true);
  });

  test("shows the remotes in pre-loader order: proxy, gateway, skills", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    const proxyAt = script.indexOf("LLM proxy (Anthropic)");
    const mcpAt = script.indexOf("MCP gateway (prod_gateway)");
    const skillsAt = script.indexOf("Skills marketplace (acme-skills)");
    expect(proxyAt).toBeGreaterThan(-1);
    expect(mcpAt).toBeGreaterThan(proxyAt);
    expect(skillsAt).toBeGreaterThan(mcpAt);
  });

  test("stamps the monotonic guard format version for the strict-newer update check", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(
      `GUARD_FORMAT_VERSION=${STARTUP_GUARD_FORMAT_VERSION}`,
    );
    // reads the live integer out of the same health body and only flags when
    // it is strictly greater
    expect(script).toContain("version_is_stale");
    expect(script).toContain(`'"guardVersion":'`);
    expect(script).toContain('-gt "$GUARD_FORMAT_VERSION"');
    // Interactive runs refresh without another keypress.
    expect(script).not.toContain("[U]");
    expect(script).toContain("refresh_version_update");
    expect(script).not.toContain("/connection page and pick");
    expect(script).toContain('read -rs -n 1 -t "$KEYS_WAIT" key');
  });

  test("makes ONE health request for the launch; skills has no per-resource marker", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(`HEALTH_URL='${CTX.healthUrl}'`);
    expect(script).toContain(`'"mcp":"down"'`);
    expect(script).toContain(`'"llm":"down"'`);
    // skills follows overall endpoint reachability: empty down marker
    expect(script).toMatch(/GUARD_DOWN_MARKERS=\([^)]*''\)/);
    expect(script).toContain("wait_for_health");
    expect(script).not.toContain("curl -f");
  });

  test("every down remote gets the failure copy; ONE prompt then covers them all", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain("✗ Failed to connect to");
    expect(script).toContain("'LLM proxy (profile-123)'");
    expect(script).toContain("'MCP gateway (prod-gateway)'");
    expect(script).toContain("'Skills marketplace (acme-skills)'");
    // a single down remote gets the classic Y/n removal prompt naming it…
    expect(script).toContain(
      "Disconnect ${GUARD_FAIL_NAMES[$1]} from Claude now? (Y/n)",
    );
    // …several down remotes get the remove-all-at-once variant
    expect(script).toContain(
      "Disconnect all $DOWN_COUNT unreachable resources from Claude now? (Y/n)",
    );
  });

  test("always offers a key column under the rows, and no per-resource chooser", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the persistent column, present on every launch, offers both keys
    expect(script).toContain("[Space]%s  Skip this check");
    expect(script).toContain("[D]%s      Disconnect Claude Code from %s");
    expect(script).toContain("offer_launch_keys_tail");
    // it is drawn BEFORE the first probe (so it shows the whole run), not
    // just in the closing tail: the call sits right after the rows are
    // printed and immediately before the cursor moves back up to probe
    expect(script).toContain(
      `draw_launch_keys\nprintf '\\033[%dA' "$ACTIVE_TOTAL"`,
    );
    // the healthy pass waits a beat for [D] before launching
    expect(script).toContain("KEYS_WAIT=1.5");
    expect(script).toContain('read -rs -n 1 -t "$KEYS_WAIT" key');
    // [D] disconnects the whole client: no screen offers to pick resources
    expect(script).not.toContain("[C]");
  });

  test("keeps a skip entry live the whole run: Space in the hint, the retry wait, and between animation frames", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the persistent key column names the key
    expect(script).toContain("[Space]%s  Skip this check");
    // the retry ladder answers it directly
    expect(script).toContain("' ') SKIP_NOW=1; break ;;");
    // animation frames poll the tty on bash >= 4, so the key lands
    // mid-probe; 3.2 keeps plain sleep frames (no fractional read -t) and
    // honors the buffered key at the closing beat instead. IFS= keeps the
    // read space from collapsing to '' — Enter — on every read that must
    // hear it.
    expect(script).toContain('IFS= read -rs -n 1 -t "$FRAME_SLEEP" key');
    expect(script).toContain('sleep "$FRAME_SLEEP"');
    // skipping goes straight to finish_guard: no disconnect, no skip file
    expect(script).toContain(
      'if [ "$SKIP_NOW" = "1" ]; then\n  finish_guard\nfi',
    );
  });

  test("encodes the retry contract on the single request: 15s budget, countdown and outage panel from 3s", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain("RETRY_TOTAL_SECONDS=15");
    expect(script).toContain("NOTICE_AFTER_SECONDS=3");
    expect(script).toContain("next_delay=$((next_delay * 2))");
    expect(script).toContain("RANDOM % 2");
    // the budget running out downs everything
    expect(script).toContain("HEALTH_STATE='down'");
  });

  test("paces every check with ~0.75s of appended dots, on the alternate screen", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // ~0.75s per row, one appended dot per ~250ms tick — append-only output
    // cannot flicker (glyph spinners strobed on Windows Terminal)
    expect(script).toContain("MIN_CHECK_FRAMES=3");
    expect(script).toContain("FRAME_SLEEP=0.25");
    expect(script).toContain("spin_tick()");
    // a tick appends; it never clears or rewrites the line
    expect(script).not.toMatch(/spin_tick\(\) \{[^}]*2K/);
    // every row is visible from the start — pending rows dim below the
    // probing one, two leading spaces reserving the glyph column so text
    // aligns across pending, probing, and probed rows
    expect(script).toContain(`printf '  %s%s%s\\n' "$C_DIM"`);
    expect(script).toContain(`printf '\\033[%dA' "$ACTIVE_TOTAL"`);
    expect(script).toContain("printf '  %s' \"$1\"");
    // alternate screen in, restored on ANY exit — the terminal stays clean
    // after claude exits
    expect(script).toContain("\\033[?1049h");
    expect(script).toContain(
      `trap 'stop_frame_key_reader; stty echo </dev/tty 2>/dev/null; printf "\\033[?7h\\033[?1049l"; warn_unreachable' EXIT`,
    );
    // echo off for the whole interactive run so keys buffered during the
    // probe animation leave no smudge
    expect(script).toContain("stty -echo </dev/tty");
    expect(script).toContain(
      'if [ "${BASH_VERSINFO[0]:-3}" -ge 4 ]; then TICK=0.25; fi',
    );
    expect(script).toContain('read -rs -n 1 -t "$TICK" key');
  });

  test("renders the Archestra mark for the default brand and its own variants, plain title when genuinely white-labeled", () => {
    const branded = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(branded).toContain("⣾⣿⣿⣿⣿⣷");
    expect(branded).toContain("Secure access to your AI tools");

    // an org named "Archestra Staging" is still Archestra's own brand — the
    // mark must not disappear just because the name isn't an exact match
    const variant = renderStartupGuardScript(
      { ...CTX, appName: "Archestra Staging" },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(variant).toContain("⣾⣿⣿⣿⣿⣷");
    expect(variant).toContain("'Archestra Staging'");

    const whiteLabel = renderStartupGuardScript(
      { ...CTX, appName: "Acme AI" },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(whiteLabel).not.toContain("⣾⣿⣿⣿⣿⣷");
    expect(whiteLabel).toContain("'Acme AI'");
  });

  test("disconnect actions mirror the connect steps for each remote", () => {
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the variables the disconnect actions dereference MUST be assigned —
    // under set -u a missing assignment kills the guard exactly when the
    // user presses d (caught live; pinned here)
    expect(script).toContain("MCP_SERVER_NAME='prod_gateway'");
    expect(script).toContain("SKILLS_MARKETPLACE_NAME='acme-skills'");
    expect(script).toContain(
      'command claude mcp remove --scope user "$MCP_SERVER_NAME"',
    );
    expect(script).toContain(
      'command claude mcp remove --scope local "$MCP_SERVER_NAME"',
    );
    expect(script).toContain(
      'command claude plugin marketplace remove "$SKILLS_MARKETPLACE_NAME"',
    );
    for (const key of CLAUDE_CODE_PROXY_ENV_KEYS.anthropic) {
      expect(script).toContain(`"${key}"`);
    }
    expect(script).toContain('"x-archestra-agent-id"');
    expect(script).toContain('"x-archestra-virtual-key"');
    // every interactive path funnels through finish_guard (dwell + exit 0)
    expect(script.trimEnd().endsWith("finish_guard")).toBe(true);
  });

  test("uninstalls every plugin before removing its marketplace", () => {
    const script = renderStartupGuardScript(
      {
        ...CTX,
        skills: {
          marketplaceName: "acme-skills",
          cloneUrl:
            "https://archestra.example.com/skill-marketplace/archestra_skl_token123/repo.git",
          pluginNames: ["plugin-one", "plugin-two"],
        },
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );

    expect(script).toContain("PLUGIN_NAMES='plugin-one\nplugin-two'");
    const uninstallAt = script.indexOf(
      'command claude plugin uninstall "$arch_plugin@$SKILLS_MARKETPLACE_NAME"',
    );
    const marketplaceRemoveAt = script.indexOf(
      'command claude plugin marketplace remove "$SKILLS_MARKETPLACE_NAME"',
    );
    expect(uninstallAt).toBeGreaterThan(-1);
    expect(marketplaceRemoveAt).toBeGreaterThan(uninstallAt);
  });

  test("bedrock variant strips the bedrock env keys and flags the shell-profile token", () => {
    const script = renderStartupGuardScript(
      {
        ...CTX,
        proxy: {
          provider: "bedrock",
          providerLabel: "AWS Bedrock",
          url: "https://archestra.example.com/v1/bedrock/profile-123",
          ref: "profile-123",
          proxyName: "default_proxy",
        },
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    for (const key of CLAUDE_CODE_PROXY_ENV_KEYS.bedrock) {
      expect(script).toContain(`"${key}"`);
    }
    expect(script).toContain("AWS_BEARER_TOKEN_BEDROCK");
  });

  test("omitted sections render no row for them", () => {
    const script = renderStartupGuardScript(
      {
        ...CTX,
        healthUrl: "https://archestra.example.com/v1/health?mcp=prod-gateway",
        skills: null,
        proxy: null,
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(script).not.toContain("Skills marketplace");
    expect(script).not.toContain("LLM proxy");
    expect(script).toContain("MCP gateway (prod_gateway)");
  });

  test("non-interactive run with healthy remotes is silent and exits 0", async () => {
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"ok","llm":"ok"}',
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  test("non-interactive run with the platform unreachable downs every remote on stderr, exit 0", async () => {
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 7,
    });
    expect(stdout).toBe("");
    expect(stderr).toContain("failed to connect to LLM proxy (profile-123)");
    expect(stderr).toContain(
      "Archestra is unreachable at https://archestra.example.com",
    );
    expect(stderr).toContain("failed to connect to MCP gateway (prod-gateway)");
    expect(stderr).toContain(
      "failed to connect to Skills marketplace (acme-skills)",
    );
  });

  test("non-interactive run with platform-reported down remotes warns per remote — the false-green regression", async () => {
    // The platform answers (reachability fine) but reports both resources
    // down. The old reachability-only guard showed green here.
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"down"}',
    });
    expect(stdout).toBe("");
    expect(stderr).toContain("failed to connect to LLM proxy (profile-123)");
    expect(stderr).toContain("failed to connect to MCP gateway (prod-gateway)");
    // endpoint reachable => the same-origin skills marketplace is fine
    expect(stderr).not.toContain("Skills marketplace");
  });

  test("one down resource warns only for itself", async () => {
    const { stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"ok"}',
    });
    expect(stderr).toContain("failed to connect to MCP gateway (prod-gateway)");
    expect(stderr).not.toContain("LLM proxy");
  });

  test("down markers match pretty-printed JSON too (whitespace-normalized body)", async () => {
    const { stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp": "down", "llm": "ok"}',
    });
    expect(stderr).toContain("failed to connect to MCP gateway (prod-gateway)");
    expect(stderr).not.toContain("LLM proxy");
  });

  test("an older backend without the health route degrades to reachable-silent, never false-down", async () => {
    const { stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"error":{"message":"Route GET:/v1/health not found"}}',
    });
    expect(stderr).toBe("");
  });

  test("non-interactive run attempts an update only when the instance reports a strictly newer guard version", async () => {
    // Remotes healthy; the instance reports a guard format one past the one
    // this guard was stamped with.
    const { stdout, stderr, guardHome } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
    });
    expect(stdout).toBe("");
    expect(stderr).toContain(
      "Could not update Archestra launch check automatically",
    );
    expect(stderr).not.toContain("/connection");
    expect(
      (await readFile(path.join(guardHome.home, "curl-calls.log"), "utf8"))
        .trim()
        .split("\n"),
    ).toHaveLength(1);
  });

  test("non-interactive run stays silent when the instance reports the same guard version", async () => {
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION}}`,
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  test("an older instance or a rollback (lower guard version) stays silent — no downgrade nag", async () => {
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION - 1}}`,
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  test("the guard version is read from the same whitespace-normalized body the down markers are", async () => {
    const { stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"mcp": "ok", "llm": "ok", "guardVersion": ${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
    });
    expect(stderr).toContain(
      "Could not update Archestra launch check automatically",
    );
  });

  test("ARCHESTRA_CLAUDE_GUARD=0 disables the guard entirely", async () => {
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 7,
      env: { ARCHESTRA_CLAUDE_GUARD: "0" },
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  test("a remote the guard already disconnected is never re-checked or re-flagged", async () => {
    // The platform still reports the gateway down (it was deleted there),
    // but a previous launch already disconnected it from Claude Code — the
    // skip file must silence it for good instead of re-prompting forever.
    const { stdout, stderr } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"ok"}',
      skipFileContent: "mcp\n",
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  test("with every remote already disconnected the guard uninstalls itself and gets out of the way", async () => {
    const { stdout, stderr, guardHome } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 7,
      skipFileContent: "proxy\nmcp\nskills\n",
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
    expect(existsSync(guardHome.guardFile)).toBe(false);
    expect(existsSync(guardHome.skipFile)).toBe(false);
    for (const profile of [".zshrc", ".bashrc"]) {
      const content = await readFile(
        path.join(guardHome.home, profile),
        "utf8",
      );
      expect(content).not.toContain(CLAUDE_CODE_GUARD_MARKER_START);
      expect(content).toContain(PROFILE_SENTINEL);
    }
  });

  test("interactive outage diagnostics survive the alternate screen when keeping the connection", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 7,
      keys: "n",
    });
    const normalScreen = output.split("\x1b[?1049l").at(-1);
    expect(normalScreen).toContain(
      "Archestra is unreachable at https://archestra.example.com",
    );
    // what to check, and the way out for someone who would rather disconnect
    expect(normalScreen).toContain("Check that Archestra is running");
    expect(normalScreen).toContain("press Enter");
    expect(normalScreen).not.toContain("archestra_skl_token123");
    const settings = JSON.parse(await readFile(guardHome.settingsFile, "utf8"));
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("vk-secret");
    expect(await readClaudeLog(guardHome)).toBe("");
  });

  // The reported launch: nothing answers, and the person wants the client
  // back without the platform. The panel's Enter line is on screen from the
  // third second of the retries and stays as the closing prompt once they end.
  test.each([
    ["while the retries still run", "RETRY_TOTAL_SECONDS=15", false],
    ["once the retries have ended", "RETRY_TOTAL_SECONDS=0", true],
  ])(
    "interactive outage, Enter %s: one key disconnects the client and removes the launch check",
    async (_when, budget, rowsLandedFirst) => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT)
          .replace("RETRY_TOTAL_SECONDS=15", budget)
          .replace("NOTICE_AFTER_SECONDS=3", "NOTICE_AFTER_SECONDS=1"),
        curlExitCode: 7,
        keys: "",
        keysAtOutagePanel: "\r",
      });
      // every connect step is reversed, and what the person owns stays
      const log = await readClaudeLog(guardHome);
      expect(log).toContain("mcp remove --scope user prod_gateway");
      expect(log).toContain("plugin marketplace remove acme-skills");
      const settings = JSON.parse(
        await readFile(guardHome.settingsFile, "utf8"),
      );
      expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(settings.env.USER_OWNED_KEY).toBe("keep-me");
      // nothing is left to check, so the next launch starts the client directly
      expect(existsSync(guardHome.guardFile)).toBe(false);
      expect(existsSync(guardHome.skipFile)).toBe(false);
      for (const profile of [".zshrc", ".bashrc"]) {
        const content = await readFile(
          path.join(guardHome.home, profile),
          "utf8",
        );
        expect(content).not.toContain(CLAUDE_CODE_GUARD_MARKER_START);
        expect(content).toContain(PROFILE_SENTINEL);
      }
      // The answer on screen is one line for the whole client, not a row per
      // resource. Pressed during the retries, Enter also skips the failed rows.
      const guardScreen = output.split("\x1b[?1049l")[0];
      expect(guardScreen).toContain("Disconnecting Claude Code from Archestra");
      expect(guardScreen).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(guardScreen).not.toContain("Disconnected ");
      // Once the retries end, one failed line stands for every remote.
      expect(guardScreen.includes("✗ Failed to connect to Archestra")).toBe(
        rowsLandedFirst,
      );
      expect(guardScreen).not.toContain("Failed to connect to LLM proxy");
      // the alternate screen closes over the rows; the reason and the way back
      // stay in the scrollback
      const normalScreen = output.split("\x1b[?1049l").at(-1);
      expect(normalScreen).toContain(
        "Archestra is unreachable at https://archestra.example.com",
      );
      expect(normalScreen).toContain("Disconnected Claude Code from Archestra");
      expect(normalScreen).toContain("Connect page");
      expect(normalScreen).not.toContain("still connected");
    },
  );

  test("interactive outage, Enter with a removal that fails: says so and keeps the launch check for a retry", async () => {
    const guardHome = await makeGuardHome({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT).replace(
        "RETRY_TOTAL_SECONDS=15",
        "RETRY_TOTAL_SECONDS=0",
      ),
      curlExitCode: 7,
    });
    // The claude stub removes nothing, so the user-scope entry survives.
    await writeFile(
      path.join(guardHome.home, ".claude.json"),
      JSON.stringify({ mcpServers: { prod_gateway: { url: "x" } } }),
      "utf8",
    );
    const output = await runPtyDriver(guardHome, {
      keys: "",
      keysAtOutagePanel: "\r",
    });
    expect(output).toContain("Could not disconnect MCP gateway (prod_gateway)");
    expect(output).not.toContain("is fully disconnected");
    expect(existsSync(guardHome.guardFile)).toBe(true);
    const normalScreen = output.split("\x1b[?1049l").at(-1);
    expect(normalScreen).not.toContain("Disconnected Claude Code");
    expect(normalScreen).toContain("press Enter");
  });

  // A key pressed before the panel appeared answered nothing the person had
  // read: most likely a prompt meant for Claude Code, sent with Enter. It must
  // never count as the disconnect, whether the retry wait read it or it was
  // still in the terminal's queue when the panel was drawn. Space at the panel
  // then starts the client still connected.
  test.each([
    ["read during the retries", "RETRY_TOTAL_SECONDS=2", "\r"],
    ["still queued when the panel appears", "RETRY_TOTAL_SECONDS=0", "\r\r\r"],
  ])(
    "interactive outage, Enter typed before the panel is on screen (%s) disconnects nothing; Space keeps the connection",
    async (_how, budget, keys) => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT)
          .replace("RETRY_TOTAL_SECONDS=15", budget)
          .replace("NOTICE_AFTER_SECONDS=3", "NOTICE_AFTER_SECONDS=1"),
        curlExitCode: 7,
        keys,
        keysAtOutagePanel: " ",
      });
      expect(output).not.toContain("Disconnected");
      expect(await readClaudeLog(guardHome)).toBe("");
      const settings = JSON.parse(
        await readFile(guardHome.settingsFile, "utf8"),
      );
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("vk-secret");
      expect(existsSync(guardHome.guardFile)).toBe(true);
      expect(existsSync(guardHome.skipFile)).toBe(false);
    },
  );

  // Rows are redrawn in place with a carriage return, which reaches only the
  // last terminal line of a wrapped row. With wrapping left on, a row one
  // column wider than the window stacked a new copy on every redraw.
  test.each([
    ["healthy", 0, " "],
    ["unreachable", 7, "n"],
  ])(
    "interactive, %s: line wrapping is off while rows redraw and back on before the terminal is handed over",
    async (_state, curlExitCode, keys) => {
      const { output } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode,
        keys,
      });
      const wrapOff = output.indexOf("\x1b[?7l");
      const firstRow = output.indexOf("LLM proxy (Anthropic)");
      const wrapOn = output.lastIndexOf("\x1b[?7h");
      expect(wrapOff).toBeGreaterThan(-1);
      expect(wrapOff).toBeLessThan(firstRow);
      expect(wrapOn).toBeGreaterThan(output.lastIndexOf("\x1b[?7l"));
      expect(wrapOn).toBeLessThan(output.lastIndexOf("\x1b[?1049l"));
    },
  );

  test("interactive, one remote down, d at the prompt: disconnects only it and keeps the guard for the rest", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"ok"}',
      keys: "y",
    });
    expect(output).toContain("Failed to connect to MCP gateway (prod-gateway)");
    expect(output).toContain(
      "Disconnect MCP gateway (prod-gateway) from Claude now? (Y/n)",
    );
    expect(output).toContain("Disconnected MCP gateway (prod_gateway)");
    const log = await readClaudeLog(guardHome);
    expect(log).toContain("mcp remove --scope user prod_gateway");
    expect(log).not.toContain("plugin marketplace remove");
    // the proxy stays wired up
    const settings = JSON.parse(await readFile(guardHome.settingsFile, "utf8"));
    expect(settings.env.ANTHROPIC_BASE_URL).toBeDefined();
    // guard survives (other remotes still connected) and remembers the
    // disconnect so later launches skip the gateway
    expect(existsSync(guardHome.guardFile)).toBe(true);
    expect(await readFile(guardHome.skipFile, "utf8")).toBe("mcp\n");
    const zshrc = await readFile(path.join(guardHome.home, ".zshrc"), "utf8");
    expect(zshrc).toContain(CLAUDE_CODE_GUARD_MARKER_START);
  });

  test("interactive, several remotes down: ONE prompt disconnects them all at once", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"down"}',
      // Enter alone accepts the (Y/n) default: remove
      keys: "\r",
    });
    expect(output).toContain("Failed to connect to LLM proxy (profile-123)");
    expect(output).toContain("Failed to connect to MCP gateway (prod-gateway)");
    expect(output).toContain(
      "Disconnect all 2 unreachable resources from Claude now? (Y/n)",
    );
    const log = await readClaudeLog(guardHome);
    expect(log).toContain("mcp remove --scope user prod_gateway");
    expect(log).not.toContain("plugin marketplace remove");
    const settings = JSON.parse(await readFile(guardHome.settingsFile, "utf8"));
    expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
    // skills is still healthy and connected, so the guard stays installed
    expect(existsSync(guardHome.guardFile)).toBe(true);
    const skip = await readFile(guardHome.skipFile, "utf8");
    expect(skip).toContain("proxy");
    expect(skip).toContain("mcp");
    expect(skip).not.toContain("skills");
  });

  test("interactive, down remotes skipped: nothing is disconnected and nothing is remembered", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"ok"}',
      keys: "n",
    });
    expect(output).toContain("Skipped");
    expect(await readClaudeLog(guardHome)).toBe("");
    expect(existsSync(guardHome.skipFile)).toBe(false);
    expect(existsSync(guardHome.guardFile)).toBe(true);
  });

  test("interactive, all healthy, Space skips straight to launch touching nothing", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"ok","llm":"ok"}',
      keys: " ",
    });
    expect(output).toContain("Skip this check");
    // nothing is disconnected, nothing remembered, the guard stays installed
    expect(await readClaudeLog(guardHome)).toBe("");
    expect(output).not.toContain("Disconnected");
    expect(output).not.toContain("Archestra is unreachable");
    expect(existsSync(guardHome.skipFile)).toBe(false);
    expect(existsSync(guardHome.guardFile)).toBe(true);
  });

  test("interactive, all healthy but the instance reports a newer guard version: keeps the installed config when no updater is installed", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
      keys: "",
    });
    expect(output).toContain(
      "Could not update Archestra launch check automatically",
    );
    expect(output).not.toContain("/connection page and pick");
    expect(output).not.toContain("[U]");
    // purely advisory: nothing disconnected, guard stays installed
    expect(output).not.toContain("Disconnected");
    expect(existsSync(guardHome.guardFile)).toBe(true);
    expect(existsSync(guardHome.skipFile)).toBe(false);
  });

  test.each(["u", "U", "uu", "UU"])(
    "interactive, stale: an early %s does not request a manual update",
    async (key) => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
        keys: key,
      });
      expect(output).toContain(
        "Could not update Archestra launch check automatically",
      );
      expect(output).not.toContain("To update, re-run");
      // advisory only — the guard never disconnects or removes anything, and it
      // still exits cleanly so the wrapper can launch the client
      expect(output).not.toContain("Disconnected");
      expect(existsSync(guardHome.guardFile)).toBe(true);
      expect(existsSync(guardHome.skipFile)).toBe(false);
    },
  );

  // The Enter queued behind the key answered nothing the person had read: it
  // is dropped when the confirmation appears, and Esc there goes back to the
  // key column with nothing removed.
  test.each(["d", "D"])(
    "interactive, stale: a queued %s still asks to disconnect after a refresh attempt; Esc goes back and keeps the connection",
    async (key) => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
        keys: `${key}\r`,
        keysAtOutagePanel: "\x1b",
      });
      expect(output).toContain(
        "Could not update Archestra launch check automatically",
      );
      expect(output).toContain(CONFIRM_TITLE);
      expect(output).not.toContain("Cancel and start");
      // the key column is on screen again after the confirmation
      expect(output.lastIndexOf(KEY_COLUMN_LINE)).toBeGreaterThan(
        output.lastIndexOf(CONFIRM_TITLE),
      );
      expect(output).not.toContain("Disconnected");
      expect(output).not.toContain("is fully disconnected");
      expect(await readClaudeLog(guardHome)).toBe("");
      expect(existsSync(guardHome.guardFile)).toBe(true);
      expect(existsSync(guardHome.skipFile)).toBe(false);
    },
  );

  // Nothing is wrong with the instance, and the person still wants the client
  // without it: [D], then Enter at the confirmation.
  test("interactive, all healthy, [D] then Enter disconnects the whole client and removes the launch check", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"ok","llm":"ok"}',
      keys: "d",
      keysAtOutagePanel: "\r",
    });
    const log = await readClaudeLog(guardHome);
    expect(log).toContain("mcp remove --scope user prod_gateway");
    expect(log).toContain("plugin marketplace remove acme-skills");
    const settings = JSON.parse(await readFile(guardHome.settingsFile, "utf8"));
    expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(settings.env.USER_OWNED_KEY).toBe("keep-me");
    expect(existsSync(guardHome.guardFile)).toBe(false);
    expect(existsSync(guardHome.skipFile)).toBe(false);
    const guardScreen = output.split("\x1b[?1049l")[0];
    expect(guardScreen).toContain("Disconnect Claude Code from Archestra?");
    expect(guardScreen).toContain(
      "Claude Code is fully disconnected from Archestra",
    );
    // the way back stays in the scrollback, with no outage to report
    const normalScreen = output.split("\x1b[?1049l").at(-1);
    expect(normalScreen).toContain("Disconnected Claude Code from Archestra");
    expect(normalScreen).toContain("Connect page");
    expect(normalScreen).not.toContain("is unreachable");
  });

  test.each(["Archestra", "Archestra Staging", "Acme AI"])(
    "interactive branding: %s only draws its own brand",
    async (appName) => {
      const { output } = await runGuardInteractive({
        script: renderStartupGuardScript(
          { ...CTX, appName },
          CLAUDE_CODE_GUARD_CLIENT,
        ),
        curlExitCode: 0,
        curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION}}`,
        keys: "",
      });
      expect(output).toContain(appName);
      expect(output.includes("⣾⣿⣿⣿⣿⣷")).toBe(appName !== "Acme AI");
      expect(output.includes("Secure access to your AI tools")).toBe(
        appName !== "Acme AI",
      );
      expect(output).not.toContain("Update available");
    },
  );

  test("interactive, disconnecting the last remote uninstalls the guard: no update nag for a guard that's gone", async () => {
    // A single-remote guard whose only remote the platform reports down, plus a
    // strictly-newer guard version in the same body. Answering the down prompt
    // disconnects it and uninstalls the guard — so the update notice, which
    // would tell you to re-run connect to refresh a startup check that no longer
    // exists, must not fire.
    const proxyOnly: StartupGuardContext = {
      appName: "Archestra",
      healthUrl: "https://archestra.example.com/v1/health?llm=profile-123",
      proxy: {
        provider: "anthropic",
        providerLabel: "Anthropic",
        url: "https://archestra.example.com/v1/anthropic/profile-123",
        ref: "profile-123",
        proxyName: "default_proxy",
      },
      mcp: null,
      skills: null,
    };
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(proxyOnly, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: `{"llm":"down","guardVersion":${STARTUP_GUARD_FORMAT_VERSION + 1}}`,
      keys: "y",
    });
    // the down remote is disconnected and the guard removes itself…
    expect(output).toContain("Disconnected");
    expect(existsSync(guardHome.guardFile)).toBe(false);
    // …and it never advertises an update for the guard it just uninstalled
    expect(output).not.toContain("a newer Archestra setup is available");
  });

  test("interactive, Bash 3.2 fallback hears Space between animation frames", async () => {
    // The fallback hears keys through a background `read` that has to fork
    // first. Three test-speed frames (~75ms) is shorter than that fork can
    // take on a loaded CI runner, so the first row's ✓ could print before
    // the already-sent Space was read. More frames give the reader seconds
    // to start; the loop still ends as soon as the Space is heard.
    const script = renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT)
      .replace(
        'if [ "${BASH_VERSINFO[0]:-3}" -ge 4 ]; then FRAME_KEYS=1; fi',
        ":",
      )
      .replace("MIN_CHECK_FRAMES=3", "MIN_CHECK_FRAMES=80");
    const { output, guardHome } = await runGuardInteractive({
      script,
      curlExitCode: 0,
      curlBody: '{"mcp":"ok","llm":"ok"}',
      keys: " ",
    });
    expect(output).not.toContain("✓");
    expect(await readClaudeLog(guardHome)).toBe("");
    expect(existsSync(guardHome.skipFile)).toBe(false);
    expect(existsSync(guardHome.guardFile)).toBe(true);
  });

  test("interactive, platform unreachable, Space during the wait: launches at once, disconnecting and remembering nothing", async () => {
    const { output, guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 7,
      keys: " ",
    });
    expect(await readClaudeLog(guardHome)).toBe("");
    expect(output).not.toContain("Disconnected");
    expect(output).not.toContain("Failed to connect");
    // no "Skipped — still configured" summary either: Space exits silently
    expect(output).not.toContain("Skipped");
    expect(existsSync(guardHome.skipFile)).toBe(false);
    expect(existsSync(guardHome.guardFile)).toBe(true);
  });

  test("interactive, a remote down, Space never disconnects — the skip key cannot read as the (Y/n) Enter-default", async () => {
    // Space must skip whether it lands mid-probe (bash >= 4 frame polling)
    // or, buffered, at the down prompt (bash 3.2): default IFS would strip
    // the read space to '' — Enter — and Enter at that prompt DISCONNECTS.
    const { guardHome } = await runGuardInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
      curlBody: '{"mcp":"down","llm":"ok"}',
      keys: " ",
    });
    expect(await readClaudeLog(guardHome)).toBe("");
    expect(existsSync(guardHome.skipFile)).toBe(false);
    expect(existsSync(guardHome.guardFile)).toBe(true);
  });

  // Esc leaves the [D] confirmation for the screen that opened it; it never
  // ends the launch check. Each test answers the screens in order, so a screen that
  // did not come back fails the run.
  describe("Esc goes back one level", () => {
    const outageScript = (budget: string) =>
      renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT)
        .replace("RETRY_TOTAL_SECONDS=15", budget)
        .replace("NOTICE_AFTER_SECONDS=3", "NOTICE_AFTER_SECONDS=1");

    async function expectStillConnected(guardHome: GuardHome) {
      expect(await readClaudeLog(guardHome)).toBe("");
      const settings = JSON.parse(
        await readFile(guardHome.settingsFile, "utf8"),
      );
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("vk-secret");
      expect(existsSync(guardHome.guardFile)).toBe(true);
      expect(existsSync(guardHome.skipFile)).toBe(false);
    }

    test("[D] then Esc: the key column is back and still takes [D]; Enter then disconnects", async () => {
      const { output, guardHome } = await runGuardInteractive({
        // the closing beat stays long enough to press [D] a second time
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT).replace(
          "KEYS_WAIT=1.5",
          "KEYS_WAIT=10",
        ),
        curlExitCode: 0,
        keys: "d",
        steps: [
          [CONFIRM_TITLE, "\x1b"],
          [KEY_COLUMN_LINE, "d"],
          [CONFIRM_TITLE, "\r"],
        ],
      });
      expect(output).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(existsSync(guardHome.guardFile)).toBe(false);
    });

    test("[D] then Esc: back on the key column, the launch goes on with nothing removed", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        keys: "d",
        steps: [[CONFIRM_TITLE, "\x1b"]],
      });
      expect(output.lastIndexOf(KEY_COLUMN_LINE)).toBeGreaterThan(
        output.lastIndexOf(CONFIRM_TITLE),
      );
      expect(output).not.toContain("Disconnected");
      await expectStillConnected(guardHome);
    });

    // [D] while nothing answers yet: Esc goes back to the retries, which carry
    // on, and the outage panel still disconnects once it is up.
    test("[D] during the retries, then Esc: the wait carries on and its panel's Enter disconnects", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: outageScript("RETRY_TOTAL_SECONDS=15"),
        curlExitCode: 7,
        keys: "",
        steps: [
          [KEY_COLUMN_LINE, "d"],
          [CONFIRM_TITLE, "\x1b"],
          ["cannot answer until", "\r"],
        ],
      });
      expect(output).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(existsSync(guardHome.guardFile)).toBe(false);
    });

    // An arrow key sends Esc and more bytes in one go (Left is Esc [ D). Its
    // last byte must not read as [D], and its Esc must not read as Back: the
    // PowerShell check sees one key and ignores it, and so does bash.
    test("an arrow key during the retries opens nothing; the panel then comes up", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: outageScript("RETRY_TOTAL_SECONDS=15"),
        curlExitCode: 7,
        keys: "",
        steps: [
          [KEY_COLUMN_LINE, "\x1b[D"],
          ["cannot answer until", " "],
        ],
      });
      expect(output).not.toContain(CONFIRM_TITLE);
      await expectStillConnected(guardHome);
    });

    test("an arrow key at the confirmation is not Esc: Enter after it still disconnects", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        keys: "d",
        steps: [[CONFIRM_TITLE, "\x1b[A\r"]],
      });
      expect(output).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(existsSync(guardHome.guardFile)).toBe(false);
    });

    // The gateway is down and model routing is up: the rows end in the prompt
    // for what is down. [D] is pressed once the first row has landed, so the
    // health request has answered and only the rows can take it.
    const PARTIAL_OUTAGE_BODY = '{"mcp":"down","llm":"ok"}';

    test("[D] while the rows land, with a resource down, still asks first; Enter disconnects the whole client", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        curlBody: PARTIAL_OUTAGE_BODY,
        keys: "",
        steps: [
          ["✓", "d"],
          [CONFIRM_TITLE, "\r"],
        ],
      });
      expect(output).not.toContain("(Y/n)");
      expect(output).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(existsSync(guardHome.guardFile)).toBe(false);
    });

    test("[D] while the rows land, with a resource down, then Esc: back to the prompt for what is down", async () => {
      const { output, guardHome } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
        curlExitCode: 0,
        curlBody: PARTIAL_OUTAGE_BODY,
        keys: "",
        steps: [
          ["✓", "d"],
          [CONFIRM_TITLE, "\x1b"],
          ["(Y/n)", "n"],
        ],
      });
      expect(output.lastIndexOf("(Y/n)")).toBeGreaterThan(
        output.lastIndexOf(CONFIRM_TITLE),
      );
      expect(output).not.toContain("fully disconnected");
      expect(existsSync(guardHome.guardFile)).toBe(true);
    });
  });

  // Some stty builds (uutils, the default on newer Ubuntu) print a -g string
  // they cannot read back. Dropping typed-ahead keys turns line mode off for a
  // moment; it must come back, or the client starts with line editing off.
  test("a stty that cannot read back its own -g string still gets line mode back before the client starts", async () => {
    const guardHome = await makeGuardHome({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT).replace(
        "RETRY_TOTAL_SECONDS=15",
        "RETRY_TOTAL_SECONDS=0",
      ),
      curlExitCode: 7,
    });
    const { stdout: realStty } = await execFileAsync("sh", [
      "-c",
      "command -v stty",
    ]);
    const bin = path.join(guardHome.dir, "bin");
    await writeFile(
      path.join(bin, "stty"),
      `#!/bin/sh\ncase "$1" in *:*) exit 1 ;; esac\nexec ${realStty.trim()} "$@"\n`,
      { mode: 0o755 },
    );
    // The shell wrapper starts the client once the launch check is done: read
    // the terminal's mode at that point.
    const launch = path.join(guardHome.dir, "launch.sh");
    await writeFile(
      launch,
      `bash ${JSON.stringify(guardHome.guardFile)}\n${realStty.trim()} -a </dev/tty | tr ' ;' '\\n\\n' | grep -x -e icanon -e -icanon >> "$HOME/tty-mode.log"\n`,
    );
    await runPtyDriver(
      { ...guardHome, guardFile: launch },
      { keys: "", steps: [[OUTAGE_PANEL_ENTER_LINE, " "]] },
    );
    expect(
      (
        await readFile(path.join(guardHome.home, "tty-mode.log"), "utf8")
      ).trim(),
    ).toBe("icanon");
  });

  // The panel's lines are placed under the rows. In a terminal shorter than
  // the rows plus the whole panel they used to land on each other, and the
  // hint covered the Enter line. A short terminal gets fewer lines instead.
  test.each([8, 6])(
    "in a %i-row terminal the outage panel shows its Enter line and no key column",
    async (rows) => {
      const { output } = await runGuardInteractive({
        script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT)
          .replace("RETRY_TOTAL_SECONDS=15", "RETRY_TOTAL_SECONDS=4")
          .replace("NOTICE_AFTER_SECONDS=3", "NOTICE_AFTER_SECONDS=1"),
        curlExitCode: 7,
        keys: "",
        rows,
        steps: [["Failed to connect to Archestra", " "]],
      });
      // the screen once the first panel is fully drawn, during the retries
      const landed = output.indexOf("Failed to connect to Archestra");
      const enterAt = output.indexOf(OUTAGE_PANEL_ENTER_LINE);
      const hintAt = output.indexOf("use the Connect page.", enterAt);
      const lastLine = hintAt >= 0 && hintAt < landed ? hintAt : enterAt;
      expect(enterAt).toBeGreaterThan(-1);
      const screen = renderTerminalScreen(
        output.slice(0, output.indexOf("\x1b[u", lastLine) + 3),
        rows,
      );
      expect(screen.join("\n")).toContain(
        "[Enter]  Disconnect and start Claude Code",
      );
      // the rows above the panel stay where they were, and so does its title
      expect(screen.join("\n")).toContain("Skills marketplace (acme-skills)");
      expect(screen.join("\n")).toContain("Archestra is unreachable at");
      expect(screen.join("\n")).not.toContain("[D]");
    },
  );
});

describe("copilot guard repair of Copilot's provider variables", () => {
  // The gateway stays connected, so skipping the proxy below leaves a remote
  // for the guard to keep checking instead of uninstalling itself.
  const copilotCtx: StartupGuardContext = { ...CTX, skills: null };

  test("a refreshed guard removes the exports an earlier setup wrote and reports the live shell", async () => {
    const script = renderStartupGuardScript(copilotCtx, COPILOT_GUARD_CLIENT);
    const guardHome = await makeGuardHome({
      script,
      curlExitCode: 0,
      curlBody: '{"mcp":"ok","llm":"ok"}',
    });
    const zshrc = path.join(guardHome.home, ".zshrc");
    const before = await readFile(zshrc, "utf8");
    await writeFile(
      zshrc,
      `${before}export COPILOT_PROVIDER_BASE_URL='https://archestra.example.com/v1/connection-setup/cps1_old/openai'\nexport COPILOT_PROVIDER_API_KEY='arch_old'\nexport COPILOT_MODEL='archestra/old'\nexport KEEP_ME=1\n`,
      "utf8",
    );
    const other = path.join(guardHome.home, ".bash_profile");
    await writeFile(
      other,
      "export COPILOT_MODEL='gpt-4o'\nexport COPILOT_PROVIDER_BASE_URL='http://localhost:11434/v1'\n",
      "utf8",
    );
    const run = (env: Record<string, string>) =>
      execFileAsync("bash", [guardHome.guardFile], {
        env: { ...guardHome.env, ...env },
      });
    const first = await run({ COPILOT_MODEL: "archestra/old" });
    // our group went, the other profile's own provider stayed
    expect(await readFile(zshrc, "utf8")).toBe(`${before}export KEEP_ME=1\n`);
    expect(await readFile(other, "utf8")).toBe(
      "export COPILOT_MODEL='gpt-4o'\nexport COPILOT_PROVIDER_BASE_URL='http://localhost:11434/v1'\n",
    );
    expect(first.stderr).toContain(
      "Archestra: removed the COPILOT_PROVIDER_* and COPILOT_MODEL exports an earlier setup added to your shell profile",
    );
    // an old wrapper cannot drop the live variables; say what to do
    expect(first.stderr).toContain(
      "Archestra: COPILOT_MODEL set in this shell: Copilot CLI uses it instead of providers.json",
    );
    expect(first.stderr).toContain("Run: unset COPILOT_MODEL");
    // a new wrapper drops them itself and says so
    const handled = await run({
      COPILOT_MODEL: "archestra/old",
      ARCHESTRA_COPILOT_ENV_HANDLED: "1",
    });
    expect(handled.stderr).not.toContain("set in this shell");
    expect(handled.stderr).not.toContain("removed the COPILOT_PROVIDER_*");
    // a disconnected proxy leaves everything alone
    await writeFile(
      path.join(guardHome.home, COPILOT_GUARD_CLIENT.skipRelpath),
      "proxy\n",
      "utf8",
    );
    await writeFile(
      zshrc,
      `${before}export COPILOT_MODEL='archestra/old'\n`,
      "utf8",
    );
    const skipped = await run({ COPILOT_MODEL: "archestra/old" });
    expect(skipped.stderr).not.toContain("COPILOT_MODEL");
    expect(await readFile(zshrc, "utf8")).toBe(
      `${before}export COPILOT_MODEL='archestra/old'\n`,
    );
  });

  test("other clients' guards carry no Copilot repair", () => {
    expect(
      renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
    ).not.toContain("copilot_legacy_env_repair");
    expect(
      renderStartupGuardScript(
        { ...copilotCtx, proxy: null },
        COPILOT_GUARD_CLIENT,
      ),
    ).not.toContain("copilot_legacy_env_repair");
  });
});

describe("buildStartupGuardInstallSection", () => {
  test.each([
    [CLAUDE_CODE_GUARD_CLIENT, ["stop session-123", "login", "upgrade"]],
    [CODEX_GUARD_CLIENT, ["upgrade", "login"]],
  ])(
    "%s utility commands bypass the guard and keep their arguments",
    async (client, commands) => {
      const { home } = await runInstallSection({
        client,
        ctx: { ...CTX, runtimeHandoffInstructions: "runtime instructions" },
      });
      const bin = path.join(home, "bin");
      await mkdir(bin);
      await writeFile(
        path.join(bin, client.binary),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> "$HOME/client-args.log"\n`,
        { mode: 0o755 },
      );
      await writeFile(
        path.join(bin, "curl"),
        "#!/usr/bin/env bash\nprintf 'called\\n' >> \"$HOME/curl.log\"\n",
        { mode: 0o755 },
      );
      const shells = ["bash", ...(existsSync("/bin/zsh") ? ["zsh"] : [])];
      for (const shell of shells) {
        for (const args of commands) {
          await execFileAsync(
            shell,
            ["-c", `source "$HOME/.${shell}rc"; ${client.binary} ${args}`],
            {
              env: {
                ...process.env,
                HOME: home,
                PATH: `${bin}:${process.env.PATH}`,
              },
            },
          );
        }
      }
      expect(await readFile(path.join(home, "client-args.log"), "utf8")).toBe(
        `${Array.from({ length: shells.length }, () => commands.flatMap((command) => command.split(" ")).join("\n")).join("\n")}\n`,
      );
      expect(existsSync(path.join(home, "curl.log"))).toBe(false);
    },
  );

  test("writes the guard file and hooks an idempotent marker block into shell profiles", () => {
    const section = buildStartupGuardInstallSection(
      CTX,
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(section).toContain(`$HOME/${CLAUDE_CODE_GUARD_SCRIPT_RELPATH}`);
    expect(section).toContain(CLAUDE_CODE_GUARD_MARKER_START);
    expect(section).toContain(CLAUDE_CODE_GUARD_MARKER_END);
    expect(section).toContain(
      `chmod +x "$HOME/${CLAUDE_CODE_GUARD_SCRIPT_RELPATH}"`,
    );
    // a fresh connect re-arms checks a previous guard disconnected
    expect(section).toContain(
      `rm -f "$HOME/${CLAUDE_CODE_GUARD_SKIP_RELPATH}"`,
    );
    // wrapper always falls through to the real binary
    expect(section).toContain('command claude "$@"');
    // strip-then-append keeps re-runs from duplicating the block
    expect(section).toContain("awk -v start=");
  });

  test("the copilot wrapper launches without Copilot's provider variables while the proxy is connected, and keeps them in the shell", async () => {
    // Copilot CLI uses COPILOT_MODEL / COPILOT_PROVIDER_* instead of
    // providers.json, so the wrapper drops them for the launch only.
    const { home, guardFile } = await runInstallSection({
      ctx: { ...CTX, mcp: null, skills: null },
      client: COPILOT_GUARD_CLIENT,
    });
    // The launch check itself is covered above; record what the wrapper tells it.
    await writeFile(
      guardFile,
      `#!/bin/sh\nprintf 'handled=%s\\n' "\${ARCHESTRA_COPILOT_ENV_HANDLED-none}" >&2\nexit 0\n`,
      "utf8",
    );
    const bin = path.join(home, "bin");
    await mkdir(bin);
    const fake = path.join(bin, "copilot");
    await writeFile(
      fake,
      `#!/bin/sh\nprintf 'model=%s base=%s args=%s\\n' "\${COPILOT_MODEL-unset}" "\${COPILOT_PROVIDER_BASE_URL-unset}" "$*"\n`,
      "utf8",
    );
    await chmod(fake, 0o755);
    const launch = (shell: string, rc: string, env: Record<string, string>) =>
      execFileAsync(
        shell,
        [
          "-c",
          `source "$HOME/${rc}" && copilot -p hi && printf 'after=%s\\n' "$COPILOT_MODEL"`,
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            ZDOTDIR: home,
            PATH: `${bin}:${process.env.PATH}`,
            ...env,
          } as Record<string, string>,
        },
      );
    const legacy = {
      COPILOT_MODEL: "gpt-4o",
      COPILOT_PROVIDER_BASE_URL: "http://localhost:11434/v1",
    };
    for (const [shell, rc] of [
      ["bash", ".bashrc"],
      ["zsh", ".zshrc"],
    ] as const) {
      const stripped = await launch(shell, rc, legacy);
      expect(stripped.stdout).toBe(
        "model=unset base=unset args=-p hi\nafter=gpt-4o\n",
      );
      expect(stripped.stderr).toContain(
        "archestra: ignoring COPILOT_MODEL COPILOT_PROVIDER_BASE_URL for this launch. The LLM proxy connection is active, and Copilot CLI would use those variables instead of providers.json; unset them to silence this notice.",
      );
      expect(stripped.stderr).toContain("handled=1");
      // one variable is named as one
      const single = await launch(shell, rc, { COPILOT_MODEL: "gpt-4o" });
      expect(single.stderr).toContain(
        "archestra: ignoring COPILOT_MODEL for this launch. The LLM proxy connection is active, and Copilot CLI would use that variable instead of providers.json; unset it to silence this notice.",
      );
      const clean = await launch(shell, rc, {});
      expect(clean.stdout).toBe("model=unset base=unset args=-p hi\nafter=\n");
      expect(clean.stderr).not.toContain("ignoring");
      expect(clean.stderr).toContain("handled=0");
    }
    // Once the proxy remote is disconnected the variables are Copilot's business again.
    await writeFile(
      path.join(home, COPILOT_GUARD_CLIENT.skipRelpath),
      "proxy\n",
      "utf8",
    );
    const kept = await launch("bash", ".bashrc", legacy);
    expect(kept.stdout).toBe(
      "model=gpt-4o base=http://localhost:11434/v1 args=-p hi\nafter=gpt-4o\n",
    );
    expect(kept.stderr).not.toContain("ignoring");
  });

  test("a copilot wrapper without a proxy never touches Copilot's provider variables", () => {
    const section = buildStartupGuardInstallSection(
      { ...CTX, proxy: null },
      COPILOT_GUARD_CLIENT,
    );
    expect(section).not.toContain("archestra_copilot_strip");
    expect(section).toContain('command copilot "$@"');
  });

  test("detects a pre-feature guard (no version stamp) and upgrades it without prompting", () => {
    const section = buildStartupGuardInstallSection(
      CTX,
      CLAUDE_CODE_GUARD_CLIENT,
    );
    // a guard installed before the version check has no GUARD_FORMAT_VERSION
    // line; the install reads the existing file before overwriting it
    expect(section).toContain("grep -q 'GUARD_FORMAT_VERSION='");
    expect(section).toContain("archestra_guard_pre_feature=1");
    // and announces the automatic, prompt-free upgrade
    expect(section).toContain(
      "Upgraded your existing Claude Code startup guard",
    );
  });

  test("auto-upgrades a pre-feature guard in place; a stamped or absent guard is refreshed silently", async () => {
    // A guard from before the version-check feature: no GUARD_FORMAT_VERSION.
    const preFeature = await runInstallSection({
      preExistingGuard:
        "#!/usr/bin/env bash\n# archestra guard (pre version-check)\nexit 0\n",
    });
    expect(preFeature.stdout).toContain(
      "Upgraded your existing Claude Code startup guard",
    );
    // the replacement now carries the current version stamp
    expect(await readFile(preFeature.guardFile, "utf8")).toContain(
      `GUARD_FORMAT_VERSION=${STARTUP_GUARD_FORMAT_VERSION}`,
    );

    // a guard that already carries the stamp is refreshed, but NOT announced as
    // an upgrade — a version-behind feature guard reaches connect via its own
    // [U] launch nudge, not this pre-feature path
    const stamped = await runInstallSection({
      preExistingGuard: `#!/usr/bin/env bash\nGUARD_FORMAT_VERSION=${STARTUP_GUARD_FORMAT_VERSION}\nexit 0\n`,
    });
    expect(stamped.stdout).not.toContain("Upgraded your existing");

    // first-ever connect (no guard yet) is a plain install, not an upgrade
    const fresh = await runInstallSection({});
    expect(fresh.stdout).not.toContain("Upgraded your existing");
  });

  test("the auto-upgraded guard is stamped current, so it does not then immediately nag to update", async () => {
    // Reconciles with the stale-version [U] behavior: right after connect lifts
    // a pre-feature user onto the current guard, that guard sees the instance at
    // an EQUAL version and stays silent — no [U] nag on the very next launch.
    const { guardFile } = await runInstallSection({
      preExistingGuard:
        "#!/usr/bin/env bash\n# archestra guard (pre version-check)\nexit 0\n",
    });
    const { stdout, stderr } = await runGuardNonInteractive({
      script: await readFile(guardFile, "utf8"),
      curlExitCode: 0,
      curlBody: `{"mcp":"ok","llm":"ok","guardVersion":${STARTUP_GUARD_FORMAT_VERSION}}`,
    });
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });
});

describe("startup guard disconnect mode (/disconnect.md)", () => {
  const DISCONNECT_ENV = { ARCHESTRA_GUARD_ACTION: "disconnect" };

  test("reverses every remote, then removes itself, with plain output", async () => {
    const { stdout, guardHome } = await runGuardNonInteractive({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      // The platform being unreachable must not matter to a local cleanup.
      curlExitCode: 7,
      env: DISCONNECT_ENV,
    });
    try {
      expect(stdout).not.toContain("\u001b[");
      expect(stdout.match(/^Disconnected /gm)).toHaveLength(3);
      expect(stdout).toContain(
        "Removed the Claude Code startup check and its shell profile blocks.",
      );

      const calls = await readFile(guardHome.claudeLog, "utf8");
      expect(calls).toContain("mcp remove --scope user prod_gateway");
      expect(calls).toContain("plugin marketplace remove acme-skills");

      const settings = JSON.parse(
        await readFile(guardHome.settingsFile, "utf8"),
      );
      expect(settings.env).toEqual({ USER_OWNED_KEY: "keep-me" });

      expect(existsSync(guardHome.guardFile)).toBe(false);
      const zshrc = await readFile(path.join(guardHome.home, ".zshrc"), "utf8");
      expect(zshrc).toBe(`${PROFILE_SENTINEL}\n`);
    } finally {
      await rm(guardHome.dir, { recursive: true, force: true });
    }
  });

  test("keeps the guard and exits 1 when a removal cannot be proven", async () => {
    const guardHome = await makeGuardHome({
      script: renderStartupGuardScript(CTX, CLAUDE_CODE_GUARD_CLIENT),
      curlExitCode: 0,
    });
    try {
      // The claude stub removes nothing, so the user-scope entry survives.
      await writeFile(
        path.join(guardHome.home, ".claude.json"),
        JSON.stringify({ mcpServers: { prod_gateway: { url: "x" } } }),
        "utf8",
      );
      const result = await execFileAsync("bash", [guardHome.guardFile], {
        env: { ...guardHome.env, ...DISCONNECT_ENV },
      }).catch((error: { code: number; stdout: string }) => error);
      expect(result).toMatchObject({ code: 1 });
      expect(result.stdout).toMatch(/^Could not disconnect /m);
      expect(result.stdout).toContain(
        "Kept the Claude Code startup check so the failed steps can be retried.",
      );
      expect(existsSync(guardHome.guardFile)).toBe(true);
    } finally {
      await rm(guardHome.dir, { recursive: true, force: true });
    }
  });
});
