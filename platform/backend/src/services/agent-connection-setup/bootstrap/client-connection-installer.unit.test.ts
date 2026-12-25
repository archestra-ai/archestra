import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import * as fileSystem from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renderSetupScript } from "../index";
import { SETUP_STOPPED_EXIT_CODE } from "../types";
import { CLIENT_CONNECTION_INSTALLER } from "./client-connection-installer";

let directory: string;
let server: Server;
let origin: string;
let status: "pending" | "approved" | "denied" | "expired";
let scriptBody: string;
let downloads: number;
let polls: number;
let transientFailure: boolean;
let readFaultStatus: number;
let interval: number;
let startedAt: number;
let startedAtMono: number;
let firstPollDelay: number;
let starts: number;
let startBody: Record<string, unknown>;
let clockPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "connect-installer-test-"));
  await writeFile(join(directory, "connect.cjs"), CLIENT_CONNECTION_INSTALLER);
  // Most cases verify installer behavior, not wall-clock pacing. Keep the one
  // interval assertion below on real timers.
  clockPath = join(directory, "fast-clock.cjs");
  await writeFile(
    clockPath,
    `const schedule = globalThis.setTimeout;
const realHrtime = process.hrtime.bigint;
let advancedNs = 0n;
process.hrtime.bigint = () => realHrtime() + advancedNs;
globalThis.setTimeout = (callback, timeout, ...args) => {
  const stack = new Error().stack ?? '';
  const installerCall = stack.includes('connect.cjs:');
  const pollSleep = stack.includes('sleepAtLeast');
  const pollOrRetry = timeout === 1000 || timeout === 7000;
  if (installerCall && (pollSleep || pollOrRetry)) {
    const ms = Number(timeout);
    if (pollSleep && Number.isFinite(ms) && ms > 0) advancedNs += BigInt(Math.ceil(ms)) * 1000000n;
    return schedule(callback, 1, ...args);
  }
  return schedule(callback, timeout, ...args);
};
`,
  );
  status = "approved";
  scriptBody = `#!/bin/bash\nprintf applied > '${join(directory, "applied")}'\n`;
  downloads = 0;
  polls = 0;
  transientFailure = false;
  readFaultStatus = 0;
  interval = 1;
  startedAt = 0;
  startedAtMono = 0;
  firstPollDelay = 0;
  starts = 0;
  server = createServer(async (req, res) => {
    if (req.url === "/api/client-connections") {
      starts++;
      startedAt = Date.now();
      startedAtMono = performance.now();
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      await once(req, "end");
      startBody = JSON.parse(raw);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          interval,
          deviceCode: "A".repeat(43),
          userCode: "ABCD-1234",
          verificationPath: "/connection?connectRequest=test",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
    } else if (req.url === "/api/client-connections/poll") {
      polls++;
      if (polls === 1) firstPollDelay = performance.now() - startedAtMono;
      if ((readFaultStatus !== 0 || transientFailure) && polls === 1) {
        res.writeHead(readFaultStatus || 503);
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status }));
    } else if (
      req.url ===
      `/api/connection-setups/script/archestra_con_${"A".repeat(43)}`
    ) {
      downloads++;
      res.setHeader("Content-Type", "text/plain");
      res.end(scriptBody);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test server address");
  origin = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});
function run(url = origin, clientId = "cursor", args: string[] = []) {
  return runInstaller({
    url,
    clientId,
    nodeArgs: ["--require", clockPath],
    args,
  });
}

function runInstaller({
  url,
  clientId,
  nodeArgs = [],
  args = [],
}: {
  url: string;
  clientId: string;
  nodeArgs?: string[];
  args?: string[];
}) {
  return new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [
        ...nodeArgs,
        join(directory, "connect.cjs"),
        "--url",
        url,
        "--client",
        clientId,
        "--no-open",
        "--desktop-terminal",
        ...args,
      ]);
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    },
  );
}

function namedLoopbackOrigin() {
  const url = new URL(origin);
  url.hostname = "stack5.localhost";
  return url.origin;
}

test("downloads and executes the approved script without logging polling credentials", async () => {
  const result = await run();
  expect(result.code).toBe(0);
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
  expect(downloads).toBe(1);
  expect(result.output).toContain("ABCD-1234");
  expect(result.output).not.toContain("A".repeat(43));
  expect(startBody).toMatchObject({
    clientId: "cursor",
    deviceName: hostname().trim().slice(0, 64),
  });
});

test.each([
  { exit: SETUP_STOPPED_EXIT_CODE, ending: "Setup stopped.", generic: false },
  { exit: 1, ending: "Setup failed. Review the output above", generic: true },
])(
  "a setup that exits $exit ends with its own next step only when it explained one",
  async ({ exit, ending, generic }) => {
    scriptBody = `#!/bin/bash\necho 'Run codex login, then start a new installer run.' >&2\nexit ${exit}\n`;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.output).toContain(ending);
    expect(result.output.includes("start the installer again")).toBe(generic);
  },
);

test("Copilot prints saved credentials once in the final instructions, after the summary and before sign-in", async () => {
  const bin = join(directory, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "copilot"),
    '#!/bin/sh\nif [ "$1" = --version ]; then echo "GitHub Copilot CLI 1.0.95"; fi\n',
    { mode: 0o755 },
  );
  vi.stubEnv("HOME", directory);
  vi.stubEnv("ZDOTDIR", directory);
  vi.stubEnv("XDG_CONFIG_HOME", join(directory, ".config"));
  vi.stubEnv("COPILOT_HOME", join(directory, ".copilot"));
  vi.stubEnv("COPILOT_PROVIDERS_CONFIG", "");
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("SHELL", "/bin/bash");
  scriptBody = renderSetupScript({
    clientId: "copilot-cli",
    platform: "macos",
    appName: "Test",
    mcp: {
      serverName: "test",
      toolPrefix: "test",
      url: "https://example.com/mcp",
    },
    skills: null,
    proxy: {
      authMode: "virtual-key",
      provider: "openai",
      providerLabel: "OpenAI",
      baseUrl: "https://example.com/v1",
      url: "https://example.com/v1/openai",
      proxyName: "test",
      virtualKey: "test-key",
      virtualKeyName: "Test",
      passthroughVirtualKey: null,
      model: "gpt-4o",
    },
  });
  const result = await run(origin, "copilot-cli");
  expect(result.code).toBe(0);
  const summary = result.output.indexOf(
    "Copilot CLI connection settings are saved",
  );
  const modelNote = result.output.indexOf("Model selection");
  const signIn = result.output.indexOf("Authorize Copilot CLI for the");
  expect(summary).toBeGreaterThan(-1);
  expect(modelNote).toBeGreaterThan(summary);
  expect(signIn).toBeGreaterThan(modelNote);
  expect(result.output).toContain("Copilot starts with archestra/gpt-4o");
  // The former "optional" exports told people to set COPILOT_MODEL, which
  // Copilot CLI then refuses to start a provider model with.
  expect(result.output).not.toContain("export COPILOT_");
  expect(result.output).toContain(
    "copilot -i 'What can you do with my Test tools from the test MCP server? Do not call, test, reconnect or sign in to my other MCP servers. Leave them out of your answer.'",
  );
});

test("sends the gateway and plugins picked on the Connect page", async () => {
  const result = await run(origin, "cursor", [
    "--gateway",
    "coding-gateway",
    "--plugins",
    "openappa-1a2b3c4d,pm-5e6f7a8b",
  ]);
  expect(result.code).toBe(0);
  expect(startBody).toMatchObject({
    gateway: "coding-gateway",
    plugins: ["openappa-1a2b3c4d", "pm-5e6f7a8b"],
  });
});

test("refuses a gateway that is not a slug", async () => {
  const result = await run(origin, "cursor", ["--gateway", "../x"]);
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("--gateway takes a gateway slug.");
});

function installerPlatform() {
  switch (process.platform) {
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      throw new Error("Unsupported test platform");
  }
}

function connectionLockPath(url: string, clientId: string) {
  const digest = createHash("sha256")
    .update(`${url}\n${clientId}\n${installerPlatform()}`)
    .digest("hex")
    .slice(0, 24);
  return join(tmpdir(), `archestra-connect-${digest}.lock`);
}

test("a concurrent installer cannot create a second approval request", async () => {
  status = "pending";
  const first = spawn(process.execPath, [
    join(directory, "connect.cjs"),
    "--url",
    origin,
    "--client",
    "opencode",
    "--no-open",
  ]);
  first.stdout.resume();
  first.stderr.resume();
  while (starts === 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const duplicate = await run(origin, "opencode");
  expect(duplicate.code).toBe(1);
  expect(duplicate.output).toContain(
    "Another connection installer is already running",
  );
  expect(starts).toBe(1);

  first.kill();
  await once(first, "close");
  status = "approved";
  const retry = await run(origin, "opencode");
  expect(retry.code).toBe(0);
  expect(starts).toBe(2);
});

test("reclaims a lock whose owner process has already exited", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await once(child, "close");
  const lockPath = connectionLockPath(origin, "opencode");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: child.pid, createdAt: Date.now() }),
  );
  try {
    const result = await run(origin, "opencode");
    expect(result.code).toBe(0);
    expect(starts).toBe(1);
  } finally {
    await rm(lockPath, { force: true });
  }
});

test("reclaims a lock older than the installer lifetime even if the pid is still running", async () => {
  const lockPath = connectionLockPath(origin, "opencode");
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      createdAt: Date.now() - 16 * 60 * 1000,
    }),
  );
  try {
    const result = await run(origin, "opencode");
    expect(result.code).toBe(0);
    expect(starts).toBe(1);
  } finally {
    await rm(lockPath, { force: true });
  }
});

test("keeps a live lock that is still within the installer lifetime", async () => {
  const lockPath = connectionLockPath(origin, "opencode");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
  );
  try {
    const result = await run(origin, "opencode");
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "Another connection installer is already running",
    );
    expect(starts).toBe(0);
  } finally {
    await rm(lockPath, { force: true });
  }
});

test("ChatGPT cannot edit the same configuration while a Codex installer is running", async () => {
  const lockPath = connectionLockPath(origin, "codex");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
  );
  try {
    const result = await run(origin, "chatgpt");
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "Another connection installer is already running",
    );
    expect(starts).toBe(0);
  } finally {
    await rm(lockPath, { force: true });
  }
});

test("Desktop downloads and executes its approved setup through the same protocol", async () => {
  const result = await run(origin, "claude-desktop");
  expect(result.code).toBe(0);
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
  expect(downloads).toBe(1);
  expect(result.output).not.toContain("A".repeat(43));
});

/** node:fs for the installer's terminal questions: no terminal here. */
const noTerminal = {
  openSync() {
    throw new Error("no terminal");
  },
  readSync: () => 0,
  closeSync() {},
};

test("writes the approved Windows setup with a UTF-8 BOM so powershell.exe -File decodes its glyphs", async () => {
  // Windows PowerShell 5.1 reads a BOM-less .ps1 in the system ANSI codepage,
  // garbling the banner's Unicode mark and the startup-guard body the script
  // installs — the BOM is what makes -File decode UTF-8.
  scriptBody = "# ⣾⣿ banner mark\nWrite-Host 'setup'\n";
  let written: Buffer | null = null;
  const applied = new Promise<void>((resolve, reject) => {
    runInNewContext(CLIENT_CONNECTION_INSTALLER, {
      __filename: join(directory, "connect.cjs"),
      process: {
        hrtime: process.hrtime,
        argv: [
          process.execPath,
          "connect.cjs",
          "--url",
          namedLoopbackOrigin(),
          "--client",
          "claude-code",
          "--no-open",
        ],
        platform: "win32",
        execPath: process.execPath,
      },
      URL,
      fetch,
      AbortSignal,
      setTimeout,
      clearTimeout,
      console: {
        log: (message: string) => {
          if (message.includes("Setup applied")) resolve();
        },
        error: (message: string) => reject(new Error(message)),
      },
      require: (name: string) => {
        if (name === "node:crypto") return { createHash };
        if (name === "node:fs") return noTerminal;
        if (name === "node:fs/promises") return fileSystem;
        if (name === "node:path") return { join };
        if (name === "node:os")
          return {
            hostname: () => "test-host",
            tmpdir: () => directory,
            homedir: () => "C:/User name 日本語",
          };
        if (name === "node:child_process")
          return {
            spawn,
            spawnSync: (_command: string, args: string[]) => {
              written = readFileSync(args[args.length - 1] as string);
              return { status: 0 };
            },
          };
        throw new Error(`Unexpected module ${name}`);
      },
    });
  });
  await applied;
  expect(downloads).toBe(1);
  if (!written) throw new Error("setup.ps1 was never executed");
  const bytes: Buffer = written;
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  expect(bytes.subarray(3).toString("utf8")).toBe(scriptBody);
});

test("starts Windows PowerShell without the PowerShell 7 module folders it inherited", async () => {
  // Run from a PowerShell 7 window, Node.js inherits pwsh's PSModulePath.
  // Windows PowerShell 5.1 would autoload pwsh's Microsoft.PowerShell.Security
  // from it, fail to load it, and stop the setup at its first Set-Acl.
  const windowsPowerShellPaths = [
    "C:\\Users\\test\\Documents\\WindowsPowerShell\\Modules",
    "C:\\Program Files\\WindowsPowerShell\\Modules",
    "C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules",
    "D:\\Shared modules",
  ];
  const inheritedPath = [
    "C:\\Users\\test\\Documents\\PowerShell\\Modules",
    "C:\\Program Files\\PowerShell\\Modules",
    "c:\\program files\\powershell\\7\\Modules",
    ...windowsPowerShellPaths,
  ].join(";");
  let setupEnv: Record<string, string> | undefined;
  const applied = new Promise<void>((resolve, reject) => {
    runInNewContext(CLIENT_CONNECTION_INSTALLER, {
      __filename: join(directory, "connect.cjs"),
      process: {
        hrtime: process.hrtime,
        argv: [
          process.execPath,
          "connect.cjs",
          "--url",
          namedLoopbackOrigin(),
          "--client",
          "claude-code",
          "--no-open",
        ],
        platform: "win32",
        execPath: process.execPath,
        env: { PSModulePath: inheritedPath, Path: "C:\\Windows" },
      },
      URL,
      fetch,
      AbortSignal,
      setTimeout,
      clearTimeout,
      console: {
        log: (message: string) => {
          if (message.includes("Setup applied")) resolve();
        },
        error: (message: string) => reject(new Error(message)),
      },
      require: (name: string) => {
        if (name === "node:crypto") return { createHash };
        if (name === "node:fs") return noTerminal;
        if (name === "node:fs/promises") return fileSystem;
        if (name === "node:path") return { join };
        if (name === "node:os")
          return {
            hostname: () => "test-host",
            tmpdir: () => directory,
            homedir: () => "C:/Users/test",
          };
        if (name === "node:child_process")
          return {
            spawn,
            spawnSync: (
              command: string,
              _args: string[],
              options: { env: Record<string, string> },
            ) => {
              if (command === "powershell.exe") setupEnv = options.env;
              return { status: 0 };
            },
          };
        throw new Error(`Unexpected module ${name}`);
      },
    });
  });
  await applied;
  expect(setupEnv).toMatchObject({
    PSModulePath: windowsPowerShellPaths.join(";"),
    Path: "C:\\Windows",
    ARCHESTRA_CONNECT_INSTALLER: "1",
  });
});

test.each([
  { serverName: "prod_gateway", runs: true, signInStatus: 0 },
  { serverName: "prod_gateway", runs: true, signInStatus: 1 },
  { serverName: "r&d_(prod)", runs: false, signInStatus: 0 },
  { serverName: "prod_gateway", runs: true, signInStatus: 0, pi: true },
  { serverName: "prod_gateway", runs: true, signInStatus: 1, pi: true },
  { serverName: "prod_gateway", runs: true, signInStatus: 0, kimi: true },
  { serverName: "prod_gateway", runs: true, signInStatus: 1, kimi: true },
  { serverName: "prod_gateway", runs: true, signInStatus: 0, grok: true },
  { serverName: "prod_gateway", runs: true, signInStatus: 1, grok: true },
])(
  "Windows sign-in for $serverName (exit $signInStatus) reports success only after sign-in completes",
  async ({ serverName, runs, signInStatus, pi, kimi, grok }) => {
    // Kimi Code signs in through a Node.js helper in the home directory.
    // Grok signs in through an inline Node.js script, not a shell command line.
    const command = grok
      ? [
          "node",
          "-e",
          "require(require('node:os').homedir() + '/.archestra/grok/sign-in.cjs')",
        ]
      : pi
        ? ["arcpi", "--reconnect"]
        : kimi
          ? ["node", "~/.archestra/kimi-code/lifecycle.cjs", "sign-in"]
          : ["opencode", "mcp", "auth", serverName];
    const ending = {
      label: grok ? "Grok" : "OpenCode",
      appName: "Test",
      parts: [],
      signIn: {
        command,
        text: command.join(" "),
        howTo: "Sign in later.",
        gatewayName: "test",
      },
      launch: null,
      notes: [],
    };
    scriptBody = `# archestra-ending: ${Buffer.from(JSON.stringify(ending)).toString("base64")}\nWrite-Host 'setup'\n`;
    const calls: Array<{ command: string; args: unknown }> = [];
    const spawnOptions: unknown[] = [];
    const output: string[] = [];
    await new Promise<void>((resolve, reject) => {
      runInNewContext(CLIENT_CONNECTION_INSTALLER, {
        __filename: join(directory, "connect.cjs"),
        process: {
          hrtime: process.hrtime,
          argv: [
            process.execPath,
            "connect.cjs",
            "--url",
            namedLoopbackOrigin(),
            "--client",
            "opencode",
            "--no-open",
          ],
          platform: "win32",
          execPath: process.execPath,
          env: { NO_COLOR: "1" },
          stdout: { isTTY: true, write: (text: string) => output.push(text) },
        },
        Buffer,
        URL,
        fetch,
        AbortSignal,
        setTimeout,
        clearTimeout,
        console: {
          log: (message: string) => {
            output.push(message);
            if (
              message.includes("Next: open") ||
              message.includes("Grok setup is incomplete")
            )
              resolve();
          },
          error: (message: string) => reject(new Error(message)),
        },
        require: (name: string) => {
          if (name === "node:crypto") return { createHash };
          // The terminal answers the sign-in question with Enter (yes).
          if (name === "node:fs")
            return { openSync: () => 7, readSync: () => 0, closeSync() {} };
          if (name === "node:fs/promises") return fileSystem;
          if (name === "node:path") return { join };
          if (name === "node:os")
            return {
              hostname: () => "test-host",
              tmpdir: () => directory,
              homedir: () => "C:/User name 日本語",
            };
          if (name === "node:child_process")
            return {
              spawn,
              spawnSync: (command: string, args: unknown, options: unknown) => {
                calls.push({ command, args });
                spawnOptions.push(options);
                expect(output.join("\n")).not.toContain("Signed in.");
                return {
                  status: command === "powershell.exe" ? 0 : signInStatus,
                };
              },
            };
          throw new Error(`Unexpected module ${name}`);
        },
      });
    });
    expect(calls[0]?.command).toBe("powershell.exe");
    expect(output.join("\n")).toContain(
      grok
        ? "Browser authorization can be completed or renewed below."
        : "connection settings are saved. MCP sign-in is still required.",
    );
    expect(output.join("\n")).not.toContain("is connected");
    expect(output.join("\n").includes("Signed in.")).toBe(
      runs && signInStatus === 0,
    );
    expect(output.join("\n").includes("Sign-in did not finish.")).toBe(
      runs && signInStatus !== 0,
    );
    const signIn = calls.slice(1);
    if (grok) {
      expect(signIn).toEqual([
        { command: process.execPath, args: command.slice(1) },
      ]);
      expect(spawnOptions[1]).toMatchObject({ shell: false });
      expect(output.join("\n")).toContain(
        "Authorize now? This opens Test in your browser.",
      );
      expect(output.join("\n")).not.toContain("/mcps");
      expect(output.join("\n")).not.toContain("mcp doctor");
    } else if (runs) {
      expect(signIn).toEqual([
        {
          command:
            pi || kimi ? process.execPath : "opencode mcp auth prod_gateway",
          args: pi
            ? [
                join("C:/User name 日本語", ".archestra", "pi", "launch.cjs"),
                "--reconnect",
              ]
            : kimi
              ? [
                  join(
                    "C:/User name 日本語",
                    ".archestra",
                    "kimi-code",
                    "lifecycle.cjs",
                  ),
                  "sign-in",
                ]
              : expect.objectContaining({ shell: true }),
        },
      ]);
    } else {
      expect(signIn).toEqual([]);
      expect(output).toContain("  opencode mcp auth r&d_(prod)");
    }
  },
);

test.each<{
  answer: string;
  starts: boolean;
  grok: boolean;
  launchStatus?: number;
  nativeLogin?: boolean;
  loginStatus?: number;
  platform?: "linux" | "win32";
}>([
  { answer: "", starts: true, grok: false },
  { answer: "n\n", starts: false, grok: false },
  { answer: "", starts: true, grok: true },
  { answer: "", starts: true, grok: true, launchStatus: 23 },
  { answer: "n\n", starts: false, grok: true },
  ...(["linux", "win32"] as const).flatMap((platform) => [
    {
      answer: "y\n\n",
      starts: true,
      grok: true,
      nativeLogin: true,
      loginStatus: 0,
      platform,
    },
    {
      answer: "y\n\n",
      starts: false,
      grok: true,
      nativeLogin: true,
      loginStatus: 17,
      platform,
    },
    {
      answer: "\n\n",
      starts: true,
      grok: true,
      nativeLogin: true,
      loginStatus: 17,
      platform,
    },
    {
      answer: "n\n\n",
      starts: true,
      grok: true,
      nativeLogin: true,
      loginStatus: 0,
      platform,
    },
  ]),
])(
  "runs Grok login before managed launch and preserves failures (answer $answer, grok=$grok, platform=$platform, login=$loginStatus)",
  async ({
    answer,
    starts,
    grok,
    launchStatus = 0,
    nativeLogin = false,
    loginStatus = 0,
    platform = grok ? "win32" : "linux",
  }) => {
    const ending = {
      label: grok ? "Grok" : "Claude Code",
      appName: "Test",
      parts: [],
      signIn: null,
      ...(nativeLogin
        ? {
            providerSignIn: {
              label: "SuperGrok in the managed Grok profile",
              command: ["node", "~/.archestra/grok/login.cjs"],
              text: "node ~/.archestra/grok/login.cjs",
              howTo: "Run the managed login helper to sign in later.",
            },
          }
        : {}),
      launch: grok
        ? {
            command: [
              "node",
              "-e",
              "require(require('node:os').homedir() + '/.archestra/grok/launch.cjs')",
            ],
            text: "node '<shell-only display; must not execute>'",
          }
        : { command: ["claude", "hi there"], text: "claude 'hi there'" },
      notes: [],
    };
    scriptBody = `# archestra-ending: ${Buffer.from(JSON.stringify(ending)).toString("base64")}\necho setup\n`;
    const calls: Array<{ command: string; args: unknown; options: unknown }> =
      [];
    const output: string[] = [];
    const typed = Buffer.from(answer);
    let offset = 0;
    const sigintListeners: unknown[] = [];
    let managedExit: number | undefined;
    await new Promise<void>((resolve, reject) => {
      runInNewContext(CLIENT_CONNECTION_INSTALLER, {
        __filename: join(directory, "connect.cjs"),
        process: {
          hrtime: process.hrtime,
          argv: [
            process.execPath,
            "connect.cjs",
            "--url",
            namedLoopbackOrigin(),
            "--client",
            grok ? "grok-build" : "claude-code",
            "--no-open",
          ],
          platform,
          execPath: process.execPath,
          env: { NO_COLOR: "1", SHELL: "/bin/zsh" },
          stdout: { isTTY: true, write: (text: string) => output.push(text) },
          on: (event: string, listener: unknown) => {
            if (event === "SIGINT") sigintListeners.push(listener);
          },
          removeListener: (event: string, listener: unknown) => {
            if (event === "SIGINT")
              sigintListeners.splice(sigintListeners.indexOf(listener), 1);
          },
          set exitCode(code: number) {
            managedExit = code;
          },
        },
        Buffer,
        URL,
        fetch,
        AbortSignal,
        setTimeout,
        clearTimeout,
        console: {
          log: (message: string) => {
            output.push(message);
            if (message.includes("Next: open")) resolve();
          },
          error: (message: string) => reject(new Error(message)),
        },
        require: (name: string) => {
          if (name === "node:crypto") return { createHash };
          if (name === "node:fs")
            return {
              openSync: () => 7,
              readSync: (_fd: number, byte: Buffer) => {
                if (offset >= typed.length) return 0;
                byte[0] = typed[offset++];
                return 1;
              },
              closeSync() {},
            };
          if (name === "node:fs/promises") return fileSystem;
          if (name === "node:path") return { join };
          if (name === "node:os")
            return {
              hostname: () => "test-host",
              tmpdir: () => directory,
              homedir: () => "C:/User name 日本語",
            };
          if (name === "node:child_process")
            return {
              spawn,
              spawnSync: (command: string, args: unknown, options: unknown) => {
                calls.push({ command, args, options });
                if (
                  command === process.execPath &&
                  (args as string[])[0]?.endsWith("login.cjs")
                ) {
                  expect(sigintListeners).toHaveLength(0);
                  return { status: loginStatus };
                }
                if (command === "/bin/zsh" || command === process.execPath) {
                  // The agent owns Ctrl+C while it runs.
                  expect(sigintListeners).toHaveLength(1);
                  setTimeout(resolve, 0);
                }
                return {
                  status: command === process.execPath ? launchStatus : 0,
                };
              },
            };
          throw new Error(`Unexpected module ${name}`);
        },
      });
    });
    const shellRuns = calls.filter((call) => call.command === "/bin/zsh");
    const loginSkipped = nativeLogin && !/^\s*y/i.test(answer.split("\n")[0]);
    const loginFailed = nativeLogin && !loginSkipped && loginStatus !== 0;
    expect(output.join("\n").includes(`Start ${ending.label} now? [Y/n]`)).toBe(
      !loginFailed,
    );
    if (grok) {
      expect(managedExit).toBe(
        loginFailed
          ? loginStatus
          : starts && launchStatus !== 0
            ? launchStatus
            : undefined,
      );
      expect(output.join("\n")).not.toContain("is connected to");
      expect(shellRuns).toEqual([]);
      expect(calls.filter((call) => call.command === process.execPath)).toEqual(
        [
          ...(nativeLogin && !loginSkipped
            ? [
                {
                  command: process.execPath,
                  args: [
                    join(
                      "C:/User name 日本語",
                      ".archestra",
                      "grok",
                      "login.cjs",
                    ),
                  ],
                  options: { stdio: [7, "inherit", "inherit"], shell: false },
                },
              ]
            : []),
          ...(starts
            ? [
                {
                  command: process.execPath,
                  args: ending.launch.command.slice(1),
                  options: { stdio: [7, "inherit", "inherit"], shell: false },
                },
              ]
            : []),
        ],
      );
      if (nativeLogin) {
        expect(output.join("\n")).toContain(
          "This is separate from MCP gateway authorization.",
        );
        expect(output.join("\n")).toContain(
          loginSkipped
            ? "Native sign-in skipped."
            : loginFailed
              ? "Subscription sign-in did not finish."
              : "Proxy guardrails admission is still pending",
        );
      }
      expect(sigintListeners).toHaveLength(0);
      expect(output.join("\n").includes("Next: open")).toBe(!starts);
      return;
    }
    if (starts) {
      expect(shellRuns).toEqual([
        {
          command: "/bin/zsh",
          args: ["-ic", "claude 'hi there'"],
          options: { stdio: [7, "inherit", "inherit"] },
        },
      ]);
      expect(sigintListeners).toHaveLength(0);
      expect(output.join("\n")).not.toContain("Next: open");
    } else {
      expect(shellRuns).toEqual([]);
      expect(output.join("\n")).toContain(
        "Next: open a new terminal and run:\n\n  claude 'hi there'",
      );
    }
  },
);

test("a downloaded Desktop setup redeems its reviewed ticket without another approval flow", async () => {
  const token = `archestra_con_${"A".repeat(43)}`;
  const result = await promisify(execFile)(process.execPath, [
    join(directory, "connect.cjs"),
    "--url",
    origin,
    "--client",
    "claude-desktop",
    "--desktop-terminal",
    "--setup-token",
    token,
  ]);
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
  expect(downloads).toBe(1);
  expect(polls).toBe(0);
  expect(startedAt).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(token);
});

test.each([0, 1])(
  "Desktop terminal handoff handles launcher exit %s",
  async (exitCode) => {
    let launcher = "";
    const opened = new Promise<void>((resolve, reject) => {
      runInNewContext(CLIENT_CONNECTION_INSTALLER, {
        __filename: join(directory, "connect.cjs"),
        process: {
          hrtime: process.hrtime,
          argv: [
            process.execPath,
            "connect.cjs",
            "--url",
            origin,
            "--client",
            "claude-desktop",
            "--no-open",
          ],
          platform: "darwin",
          execPath: process.execPath,
        },
        URL,
        fetch,
        setTimeout,
        clearTimeout,
        console: {
          log: () => resolve(),
          error: (message: string) => reject(new Error(message)),
        },
        require: (name: string) => {
          if (name === "node:crypto") return { createHash };
          if (name === "node:fs") return noTerminal;
          if (name === "node:fs/promises") return fileSystem;
          if (name === "node:path") return { join };
          if (name === "node:os")
            return {
              hostname: () => "test-host",
              tmpdir: () => directory,
              homedir: () => "C:/User name 日本語",
            };
          if (name === "node:child_process")
            return {
              spawnSync,
              spawn: (command: string, args: string[]) => {
                expect(command).toBe("open");
                expect(args.slice(0, 2)).toEqual(["-a", "Terminal"]);
                launcher = args[2];
                const child = Object.assign(new EventEmitter(), {
                  unref() {},
                  stderr: Object.assign(new EventEmitter(), { destroy() {} }),
                });
                queueMicrotask(() => {
                  child.stderr.emit(
                    "data",
                    Buffer.from("Terminal launch refused"),
                  );
                  child.emit("exit", exitCode);
                });
                return child;
              },
            };
          throw new Error(`Unexpected module ${name}`);
        },
      });
    });
    if (exitCode !== 0) {
      await expect(opened).rejects.toThrow("Terminal launch refused");
      expect(downloads).toBe(0);
      await expect(readFile(join(directory, "applied"))).rejects.toThrow();
      return;
    }
    await opened;
    expect(downloads).toBe(0);
    await promisify(execFile)("bash", [launcher]);
    expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
    expect(downloads).toBe(1);
  },
);

test.each(["denied", "expired"] as const)(
  "%s never downloads or executes a setup",
  async (state) => {
    status = state;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.output).toContain(state);
    expect(downloads).toBe(0);
    await expect(readFile(join(directory, "applied"))).rejects.toThrow();
  },
);

test("polling survives a temporary deployment outage", async () => {
  transientFailure = true;
  const result = await run();
  expect(result.code).toBe(0);
  expect(polls).toBe(2);
  expect(downloads).toBe(1);
}, 25_000);

test("an approved-state read fault does not open a second approval", async () => {
  readFaultStatus = 500;
  const result = await run();
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  expect(polls).toBe(2);
  expect(downloads).toBe(1);
  expect(result.output.match(/ABCD-1234/g)).toEqual(["ABCD-1234"]);
  expect(result.output.match(/Open /g)).toEqual(["Open "]);
  expect(result.output.match(/Browser approval confirmed\./g)).toEqual([
    "Browser approval confirmed.",
  ]);
  expect(result.output).not.toContain("xdg-open");
  expect(result.output).not.toContain("Start the installer again");
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
});

test("refuses plaintext remote origins before requesting credentials", async () => {
  const result = await run("http://deployment.example");
  expect(result.code).toBe(1);
  expect(result.output).toContain("Use HTTPS");
  expect(downloads).toBe(0);
});

test("uses named localhost for browser approval and loopback IP for network requests", async () => {
  const result = await run(namedLoopbackOrigin(), "opencode");
  expect(result.code).toBe(0);
  expect(result.output).toContain("http://stack5.localhost:");
  expect(result.output).toContain("Browser approval confirmed.");
  expect(result.output).toMatch(
    /Downloaded approved setup \(\d+ lines\)\. Applying now\./,
  );
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
});

test("waits for the server-provided polling interval before requesting approval status", async () => {
  interval = 4;
  const result = await runInstaller({ url: origin, clientId: "cursor" });
  expect(result.code).toBe(0);
  expect(firstPollDelay).toBeGreaterThanOrEqual(4_000);
  expect(downloads).toBe(1);
});

test("still waits out the server polling interval when the wait timer returns early", async () => {
  interval = 4;
  const earlyClock = join(directory, "early-clock.cjs");
  await writeFile(
    earlyClock,
    `const schedule = globalThis.setTimeout;
let shortened = false;
globalThis.setTimeout = (callback, timeout, ...args) => {
  const installerCall = new Error().stack?.includes('connect.cjs:');
  if (!shortened && installerCall && timeout >= 4000) {
    shortened = true;
    return schedule(callback, 1, ...args);
  }
  return schedule(callback, timeout, ...args);
};
`,
  );
  const result = await runInstaller({
    url: origin,
    clientId: "cursor",
    nodeArgs: ["--require", earlyClock],
  });
  expect(result.code).toBe(0);
  expect(firstPollDelay).toBeGreaterThanOrEqual(4_000);
  expect(downloads).toBe(1);
});

test.each([0, -1, 0.5, 601])(
  "rejects invalid polling interval %s without downloading setup",
  async (value) => {
    interval = value;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("Invalid polling interval");
    expect(polls).toBe(0);
    expect(downloads).toBe(0);
  },
);

// Node's fetch reports every transport failure as "fetch failed" and hides the
// reason on error.cause. An untrusted certificate is the one cause the caller
// can fix, and it is easy to misread: curl reads the system CA store, so the
// same URL succeeds in the shell and fails inside the installer.
test("an untrusted certificate fails immediately and names the fix", async () => {
  const tls = await mkdtemp(join(tmpdir(), "connect-installer-tls-"));
  try {
    await promisify(execFile)("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      join(tls, "key.pem"),
      "-out",
      join(tls, "cert.pem"),
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);

    let requests = 0;
    const secure = createSecureServer(
      {
        key: readFileSync(join(tls, "key.pem")),
        cert: readFileSync(join(tls, "cert.pem")),
      },
      (_request, response) => {
        requests++;
        response.end("{}");
      },
    );
    secure.listen(0, "127.0.0.1");
    await once(secure, "listening");
    const { port } = secure.address() as { port: number };

    try {
      const started = Date.now();
      const result = await run(`https://127.0.0.1:${port}`, "opencode");
      const elapsed = Date.now() - started;

      expect(result.code).toBe(1);
      // The cause code, not the bare "fetch failed" the runtime hands us.
      expect(result.output).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(result.output).toContain("NODE_EXTRA_CA_CERTS");
      // The handshake never completed, so the deployment saw nothing, and the
      // installer must not sit in its retry loop waiting for approval.
      expect(requests).toBe(0);
      expect(result.output).not.toContain("Retrying while approval is pending");
      expect(elapsed).toBeLessThan(20_000);
    } finally {
      secure.close();
      await once(secure, "close");
    }
  } finally {
    await rm(tls, { recursive: true, force: true });
  }
}, 40_000);

test("a transport failure that is not a certificate problem still reports its cause", async () => {
  const idle = createServer();
  idle.listen(0, "127.0.0.1");
  await once(idle, "listening");
  const { port } = idle.address() as { port: number };
  idle.close();
  await once(idle, "close");

  const result = await run(`https://127.0.0.1:${port}`, "opencode");

  expect(result.code).toBe(1);
  expect(result.output).toContain("ECONNREFUSED");
  expect(result.output).not.toContain("NODE_EXTRA_CA_CERTS");
}, 40_000);

function openerEnv(bin: string, wsl: boolean) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Never fall back to a browser executable on the developer's PATH.
    PATH: bin,
  };
  delete env.WSL_DISTRO_NAME;
  delete env.WSL_INTEROP;
  delete env.WSL2_GUI_APPS_ENABLED;
  delete env.WSLENV;
  if (wsl) {
    env.WSL_DISTRO_NAME = "test-distro";
    env.WSL_INTEROP = "/run/WSL/test-interop";
  }
  return env;
}

async function runOpened({
  env,
  extraArgs = [],
  platform = "linux",
}: {
  env: NodeJS.ProcessEnv;
  extraArgs?: string[];
  platform?: "linux" | "darwin";
}) {
  // These subprocess tests must exercise the requested platform on every host.
  const platformPath = join(directory, "platform.cjs");
  await writeFile(
    platformPath,
    `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });\n`,
  );
  return new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--require",
          clockPath,
          "--require",
          platformPath,
          join(directory, "connect.cjs"),
          "--url",
          origin,
          "--client",
          "codex",
          ...extraArgs,
        ],
        { env },
      );
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    },
  );
}

async function writeOpener(name: string, body: string) {
  const bin = join(directory, "bin");
  await mkdir(bin, { recursive: true });
  // Only approval/setup tools supplied by the fixture can be executed.
  await symlink("/bin/bash", join(bin, "bash"));
  await symlink("/usr/bin/which", join(bin, "which"));
  await writeFile(join(bin, name), body, { mode: 0o755 });
  return bin;
}

function approvalUrl() {
  return `${origin}/connection?connectRequest=test`;
}

test("WSL uses wslview arguments and keeps one approval request", async () => {
  const log = join(directory, "opener.log");
  const bin = await writeOpener(
    "wslview",
    `#!/bin/sh\nprintf '%s\\n' "$0" "$@" > '${log}'\n`,
  );
  const result = await runOpened({ env: openerEnv(bin, true) });
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
  expect(result.output).toContain("ABCD-1234");
  expect(result.output).toContain(approvalUrl());
  expect(result.output.match(/Open /g)).toEqual(["Open "]);
  expect(result.output).not.toContain("A".repeat(43));
  expect(result.output).not.toContain("Browser did not open");
  expect((await readFile(log, "utf8")).trim().split("\n").slice(1)).toEqual([
    approvalUrl(),
  ]);
  expect(await readFile(log, "utf8")).not.toContain("cmd");
  expect(await readFile(log, "utf8")).not.toContain("start");
});

test("WSL rundll32 receives the protocol-handler arguments and no shell", async () => {
  const log = join(directory, "opener.log");
  const bin = await writeOpener(
    "rundll32.exe",
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`,
  );
  const result = await runOpened({ env: openerEnv(bin, true) });
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
  expect((await readFile(log, "utf8")).trim().split("\n")).toEqual([
    "url.dll,FileProtocolHandler",
    approvalUrl(),
  ]);
  expect(result.output).not.toContain("A".repeat(43));
  expect(result.output).not.toContain("Browser did not open");
});

test("a browser opener nonzero exit keeps the same approval URL and poller", async () => {
  const bin = await writeOpener("wslview", "#!/bin/sh\nexit 1\n");
  const result = await runOpened({ env: openerEnv(bin, true) });
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
  expect(result.output).toContain(
    "Browser did not open. Use the approval URL above.",
  );
  expect(result.output.match(/Open /g)).toEqual(["Open "]);
  expect(result.output).toContain(approvalUrl());
  expect(result.output).toContain("ABCD-1234");
  expect(result.output).not.toContain("A".repeat(43));
});

test("Linux without WSL still opens through xdg-open", async () => {
  const log = join(directory, "opener.log");
  const bin = await writeOpener(
    "xdg-open",
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`,
  );
  const result = await runOpened({ env: openerEnv(bin, false) });
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  expect((await readFile(log, "utf8")).trim()).toBe(approvalUrl());
  expect(result.output).not.toContain("Browser did not open");
});

test("--no-open does not launch a WSL browser", async () => {
  const log = join(directory, "opener.log");
  const bin = await writeOpener(
    "wslview",
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`,
  );
  const result = await runOpened({
    env: openerEnv(bin, true),
    extraArgs: ["--no-open"],
  });
  expect(result.code).toBe(0);
  expect(starts).toBe(1);
  await expect(readFile(log, "utf8")).rejects.toThrow();
  expect(result.output).toContain(approvalUrl());
});

test("macOS opens only the fixture browser and applies the approved setup", async () => {
  const log = join(directory, "opener.log");
  const bin = await writeOpener(
    "open",
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`,
  );
  const result = await runOpened({
    env: openerEnv(bin, false),
    platform: "darwin",
  });
  expect(result.code).toBe(0);
  expect((await readFile(log, "utf8")).trim()).toBe(approvalUrl());
  expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
  expect(starts).toBe(1);
  expect(downloads).toBe(1);
});

test.each(["darwin", "linux"] as const)(
  "%s cannot fall back to a host browser when the fixture opener is missing",
  async (platform) => {
    const bin = await writeOpener("unused", "#!/bin/sh\nexit 1\n");
    // A regression must hit this fake host browser, never the real browser.
    const hostBin = join(directory, "host-bin");
    const hostLog = join(directory, "host-browser.log");
    await mkdir(hostBin);
    await writeFile(
      join(hostBin, platform === "darwin" ? "open" : "xdg-open"),
      `#!/bin/sh\nprintf launched > '${hostLog}'\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", hostBin);
    const result = await runOpened({ env: openerEnv(bin, false), platform });
    expect(result.code).toBe(0);
    await expect(readFile(hostLog, "utf8")).rejects.toThrow();
    expect(result.output).toContain(
      "Browser did not open. Use the approval URL above.",
    );
    expect(await readFile(join(directory, "applied"), "utf8")).toBe("applied");
    expect(starts).toBe(1);
    expect(downloads).toBe(1);
  },
);

function installWithBrowser(params: {
  platform: string;
  env: Record<string, string>;
  which: (name: string) => { status: number; stdout: string };
  onSpawn: (
    command: string,
    args: string[],
  ) => { errorCode?: string; exit?: number; pending?: boolean };
  initExists?: boolean;
  fakeSetup?: boolean;
}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const logs: string[] = [];
  const done = new Promise<void>((resolve, reject) => {
    runInNewContext(CLIENT_CONNECTION_INSTALLER, {
      __filename: join(directory, "connect.cjs"),
      process: {
        hrtime: process.hrtime,
        argv: [
          process.execPath,
          join(directory, "connect.cjs"),
          "--url",
          origin,
          "--client",
          "codex",
        ],
        platform: params.platform,
        env: params.env,
        execPath: process.execPath,
        pid: process.pid,
        kill: process.kill.bind(process),
      },
      URL,
      fetch,
      AbortSignal,
      setTimeout,
      clearTimeout,
      console: {
        log: (message: string) => {
          logs.push(String(message));
          if (String(message).includes("Setup applied")) resolve();
        },
        error: (message: string) => reject(new Error(String(message))),
      },
      require: (name: string) => {
        if (name === "node:fs/promises" && params.initExists) {
          const real = require("node:fs/promises");
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "access") {
                return async (filePath: string, mode?: number) => {
                  if (filePath === "/init") return;
                  return target.access(filePath, mode);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        if (name === "node:child_process") {
          return {
            spawn: (command: string, args: string[]) => {
              calls.push({ command, args: [...args] });
              const outcome = params.onSpawn(command, args);
              const child = Object.assign(new EventEmitter(), { unref() {} });
              queueMicrotask(() => {
                if (outcome.pending) return;
                if (outcome.errorCode) {
                  const error = new Error(
                    outcome.errorCode,
                  ) as NodeJS.ErrnoException;
                  error.code = outcome.errorCode;
                  child.emit("error", error);
                  return;
                }
                child.emit("exit", outcome.exit ?? 0);
              });
              return child;
            },
            spawnSync: (
              command: string,
              args: string[] = [],
              options?: object,
            ) => {
              if (command === "which") return params.which(args[0] ?? "");
              if (params.fakeSetup) return { status: 0 };
              return spawnSync(command, args, options);
            },
          };
        }
        return require(name);
      },
    });
  });
  return { calls, logs, done };
}

test("WSL ENOEXEC uses /init with the protocol-handler arguments", async () => {
  const opener = "/tmp/fake-rundll32.exe";
  const { calls, logs, done } = installWithBrowser({
    platform: "linux",
    env: {
      WSL_DISTRO_NAME: "test-distro",
      WSL_INTEROP: "/run/WSL/test-interop",
    },
    which: (name) =>
      name === "rundll32.exe"
        ? { status: 0, stdout: `${opener}\n` }
        : { status: 1, stdout: "" },
    onSpawn: (command) =>
      command === "/init" ? { exit: 0 } : { errorCode: "ENOEXEC" },
    initExists: true,
  });
  await done;
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
  expect(calls.map((call) => call.command)).toEqual([opener, "/init"]);
  expect(calls[1]?.args).toEqual([
    opener,
    "url.dll,FileProtocolHandler",
    approvalUrl(),
  ]);
  expect(logs.join("\n")).toContain("ABCD-1234");
  expect(logs.join("\n")).not.toContain("A".repeat(43));
  expect(logs.join("\n")).not.toContain("Browser did not open");
});

test("browser launch EACCES stops and still polls the same request", async () => {
  const { calls, logs, done } = installWithBrowser({
    platform: "linux",
    env: {
      WSL_DISTRO_NAME: "test-distro",
      WSL_INTEROP: "/run/WSL/test-interop",
    },
    which: (name) =>
      name === "wslview"
        ? { status: 0, stdout: "/tmp/wslview\n" }
        : { status: 1, stdout: "" },
    onSpawn: () => ({ errorCode: "EACCES" }),
  });
  await done;
  expect(calls).toEqual([{ command: "/tmp/wslview", args: [approvalUrl()] }]);
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
  expect(logs.join("\n")).toContain(
    "Browser did not open. Use the approval URL above.",
  );
  expect(logs.join("\n")).not.toContain("A".repeat(43));
});

test("an unfinished browser launcher retains the manual fallback", async () => {
  const { logs, done } = installWithBrowser({
    platform: "linux",
    env: {},
    which: () => ({ status: 1, stdout: "" }),
    onSpawn: () => ({ pending: true }),
  });
  await done;
  expect(logs.join("\n")).toContain("Browser did not open");
  expect(starts).toBe(1);
  expect(polls).toBeGreaterThanOrEqual(1);
  expect(downloads).toBe(1);
});

test.each([
  ["darwin", "open", []],
  ["win32", "rundll32.exe", ["url.dll,FileProtocolHandler"]],
] as const)(
  "preserves the %s browser launcher",
  async (platform, command, prefix) => {
    const { calls, done } = installWithBrowser({
      platform,
      env: {},
      which: () => ({ status: 1, stdout: "" }),
      onSpawn: () => ({ exit: 0 }),
      fakeSetup: platform === "win32",
    });
    await done;
    expect(calls).toEqual([{ command, args: [...prefix, approvalUrl()] }]);
    expect(starts).toBe(1);
  },
);
