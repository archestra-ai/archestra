import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import {
  CLAUDE_CODE_GUARD_CLIENT,
  CODEX_GUARD_CLIENT,
  COPILOT_GUARD_CLIENT,
  KILO_GUARD_CLIENT,
  KIMI_CODE_GUARD_CLIENT,
  OPENCODE_GUARD_CLIENT,
} from "./clients";
import { GROK_GUARD_CLIENT } from "./clients/grok";
import { PI_GUARD_CLIENT } from "./clients/pi";
import {
  renderStartupGuardScript,
  type StartupGuardClient,
  type StartupGuardContext,
} from "./startup-guard";
import { renderStartupGuardPowerShell } from "./startup-guard.windows";

// Every client that connect installs a launch check for draws the same
// screens, from one engine per platform. This runs each client's real launch
// check in a terminal and compares what it shows with Claude Code's, once the
// client's own names are taken out. A screen that one client shows and the
// others do not fails here.

const execFileAsync = promisify(execFile);
const ESC = "\u001b";

const CLIENTS = [
  CODEX_GUARD_CLIENT,
  COPILOT_GUARD_CLIENT,
  KILO_GUARD_CLIENT,
  OPENCODE_GUARD_CLIENT,
  KIMI_CODE_GUARD_CLIENT,
  PI_GUARD_CLIENT,
  GROK_GUARD_CLIENT,
];

type Platform = "bash" | "powershell";
type Scenario = "healthy" | "outage";

// Screens to answer in order: [text on that screen, keys typed at it].
const STEPS: Record<Scenario, [string, string][]> = {
  // [D] from the key column, then Esc at the confirmation: the launch goes on
  healthy: [
    ["Skip this check", "d"],
    ["Back", ESC],
  ],
  // nothing answers and the retries are over: Space at the outage panel
  outage: [["Disconnect and start", " "]],
};

const powershellAvailable =
  spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

describe.each<Platform>([
  "bash",
  ...(powershellAvailable ? (["powershell"] as const) : []),
])("%s launch check", (platform) => {
  const reference = new Map<Scenario, Promise<string[]>>();
  const referenceScreens = (scenario: Scenario) => {
    let screens = reference.get(scenario);
    if (!screens) {
      screens = runLaunchCheck({
        platform,
        client: CLAUDE_CODE_GUARD_CLIENT,
        scenario,
      });
      reference.set(scenario, screens);
    }
    return screens;
  };

  test.each(CLIENTS.map((client) => [client.label, client] as const))(
    "%s draws the same screens as Claude Code",
    async (_label, client) => {
      for (const scenario of ["healthy", "outage"] as const) {
        const [own, claude] = await Promise.all([
          runLaunchCheck({ platform, client, scenario }),
          referenceScreens(scenario),
        ]);
        expect(own, scenario).toEqual(claude);
      }
    },
    90_000,
  );
});

// === helpers ===

const PTY_DRIVER = `import fcntl, json, os, select, struct, sys, termios, time
argv = json.loads(sys.argv[1])
steps = [(marker.encode(), typed) for marker, typed in json.loads(sys.argv[2])]
seen = 0
answered = 0
pid, master = os.forkpty()
if pid == 0:
    os.execvp(argv[0], argv)
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 100, 0, 0))
# A key typed before the check reads it would be echoed wherever the cursor
# is at that moment, so the same run draws it in different places.
attrs = termios.tcgetattr(master)
attrs[3] &= ~termios.ECHO
termios.tcsetattr(master, termios.TCSANOW, attrs)
out = b""
end = time.time() + 40
while time.time() < end:
    ready, _, _ = select.select([master], [], [], 1)
    if not ready: continue
    try: chunk = os.read(master, 65536)
    except OSError: break
    if not chunk: break
    out += chunk
    # .NET asks where the cursor is; unanswered, the query turns into key presses
    while out.count(b"\\x1b[6n") > answered:
        answered += 1
        os.write(master, b"\\x1b[12;1R")
    while steps:
        at = out.find(steps[0][0], seen)
        if at < 0: break
        seen = at + len(steps[0][0])
        os.write(master, steps.pop(0)[1].encode())
else:
    os.kill(pid, 9)
os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
if steps:
    sys.stderr.write("never on screen: %r, after: %r" % (steps[0][0], out[-600:]))
    sys.exit(3)
`;

const HEALTHY_BODY = '{"mcp":"ok","llm":"ok"}';

async function runLaunchCheck(params: {
  platform: Platform;
  client: StartupGuardClient;
  scenario: Scenario;
}): Promise<string[]> {
  const { platform, client, scenario } = params;
  const root = await mkdtemp(path.join(tmpdir(), "archestra-screens-"));
  let server: Server | null = null;
  try {
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, client.binary), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    // Pi asks its own helper instead of the health endpoint.
    await mkdir(path.join(home, ".archestra/pi"), { recursive: true });
    await writeFile(
      path.join(home, ".archestra/pi/lifecycle.cjs"),
      `process.stdout.write(${JSON.stringify(HEALTHY_BODY)});\nprocess.exit(${scenario === "healthy" ? 0 : 1});\n`,
    );

    server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(HEALTHY_BODY);
    });
    const listening = server;
    await new Promise<void>((resolve) =>
      listening.listen(0, "127.0.0.1", resolve),
    );
    const address = listening.address();
    if (!address || typeof address === "string")
      throw new Error("missing port");
    const origin = `http://127.0.0.1:${address.port}`;
    // nothing listens on the port any more: every request is refused at once
    if (scenario === "outage") {
      await new Promise<void>((resolve) => listening.close(() => resolve()));
      server = null;
    }

    const ctx: StartupGuardContext = {
      appName: "Archestra",
      healthUrl: `${origin}/v1/health?mcp=prod-gateway&llm=profile-123`,
      proxy: {
        provider: "anthropic",
        providerLabel: "Anthropic",
        url: `${origin}/v1/anthropic/profile-123`,
        ref: "profile-123",
        proxyName: "default_proxy",
      },
      mcp: {
        serverName: "prod_gateway",
        ref: "prod-gateway",
        url: `${origin}/v1/mcp/prod-gateway`,
      },
      skills: {
        marketplaceName: "acme-skills",
        cloneUrl: `${origin}/skills/marketplace.git`,
      },
    };

    let argv: string[];
    if (platform === "bash") {
      const guard = path.join(home, client.scriptRelpath);
      await mkdir(path.dirname(guard), { recursive: true });
      let script = renderStartupGuardScript(ctx, client).replace(
        "FRAME_SLEEP=0.25",
        "FRAME_SLEEP=0.05",
      );
      if (scenario === "outage")
        script = script.replace(
          "RETRY_TOTAL_SECONDS=15",
          "RETRY_TOTAL_SECONDS=0",
        );
      await writeFile(guard, script);
      argv = ["bash", guard];
    } else {
      const guard = path.join(home, client.psScriptRelpath);
      await mkdir(path.dirname(guard), { recursive: true });
      let script = renderStartupGuardPowerShell(ctx, client).replace(
        "$FrameSleepMs = 250",
        "$FrameSleepMs = 50",
      );
      if (scenario === "outage")
        script = script.replace(
          "$RetryTotalSeconds = 15",
          "$RetryTotalSeconds = 0",
        );
      await writeFile(guard, script);
      argv = ["pwsh", "-NoLogo", "-NoProfile", "-File", guard];
    }

    const { stdout } = await execFileAsync(
      "python3",
      ["-c", PTY_DRIVER, JSON.stringify(argv), JSON.stringify(STEPS[scenario])],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: "",
          PATH: `${bin}:${process.env.PATH}`,
        },
        timeout: 60_000,
      },
    );
    return screenLines({ raw: stdout, client, origin });
  } finally {
    const open = server;
    if (open?.listening)
      await new Promise<void>((resolve) => open.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Every distinct line the terminal showed, in the order it first appeared,
 * with the client's own names replaced and the growing dots of a running
 * check dropped.
 */
function screenLines(params: {
  raw: string;
  client: StartupGuardClient;
  origin: string;
}): string[] {
  let text = params.raw.split(params.origin).join("<origin>");
  for (const [value, name] of [
    [params.client.label, "<client>"],
    [params.client.promptName, "<client>"],
    [params.client.binary, "<binary>"],
  ]) {
    text = text.split(value).join(name);
  }
  const lineBreak = new RegExp(`[\\r\\n]|${ESC}\\[[0-9;?]*[ABHJK]|${ESC}[78]`);
  const control = new RegExp(
    `${ESC}(\\[[0-9;?]*[A-Za-z]|[=>]|\\][^\\u0007]*\\u0007)`,
    "g",
  );
  const lines: string[] = [];
  for (const part of text.split(lineBreak)) {
    const line = part
      .replace(control, "")
      .replace(/\s+/g, " ")
      .replace(/[ .]+$/, "")
      .trim();
    if (line && !lines.includes(line)) lines.push(line);
  }
  return lines;
}
