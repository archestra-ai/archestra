import { spawn, spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  claudeCodeStartupWrapper,
  codexStartupWrapper,
} from "./startup-wrapper";

// The shell functions run in real shells. Only the two programs are stand-ins:
// `claude` records its arguments and exits 23, and `archestra` answers what a
// test chose and records how it was called.

const USER_ARGS = ["two words", "literal $value", ""];

const hasPwsh = spawnSync("pwsh", ["-Version"]).status === 0;
const hasPython = spawnSync("python3", ["--version"]).status === 0;

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "archestra-wrapper-"));
  await mkdir(path.join(home, "path"));
  await executable(
    path.join(home, "path", "claude"),
    `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a"; done > "$HOME/claude-args"
exit 23
`,
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe.each(["bash", "zsh"] as const)("the %s function", (shell) => {
  test("starts the app plainly without the program", async () => {
    const result = await runSh(shell, USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual(USER_ARGS);
    expect(result.stdout + result.stderr).toBe("");
  });

  test.each([
    ["an older program", "echo 'unknown command' >&2\nexit 2"],
    ["garbage", "printf 'hello world\\n'"],
    ["records without R", "printf 'Pextra\\0Sl\\0'"],
    ["a crash after a record", "printf 'Pextra\\0'\nkill -9 $$"],
  ])("fails open on %s", async (_name, body) => {
    await program(body);
    const result = await runSh(shell, USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual(USER_ARGS);
    expect(result.stdout + result.stderr).toBe("");
  });

  test("adds the program's arguments and prints its lines", async () => {
    await program(
      "printf 'P--append-system-prompt-file\\0P/h/p.md\\0Safter\\0Wfirst line\\0Wsecond line\\0R\\0'",
    );
    const result = await runSh(shell, USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual([
      "--append-system-prompt-file",
      "/h/p.md",
      ...USER_ARGS,
      "after",
    ]);
    expect(result.stderr).toBe("first line\nsecond line\n");
    expect(result.stdout).toBe("");
    expect(await calls()).toEqual([
      [
        "startup-check",
        "run",
        "claude-code",
        "--shell",
        "sh",
        "--protocol",
        "1",
        "--",
        ...USER_ARGS,
      ],
      [
        "startup-check",
        "after-exit",
        "claude-code",
        "--shell",
        "sh",
        "--protocol",
        "1",
        "--",
        ...USER_ARGS,
      ],
    ]);
  });

  test("starts a utility of the app without the program", async () => {
    await program("printf 'Pextra\\0R\\0'");
    for (const first of ["mcp", "--version", "plugin"]) {
      const result = await runSh(shell, [first, "list"]);
      expect(result.status).toBe(23);
      expect(await claudeArgs()).toEqual([first, "list"]);
    }
    expect(await calls()).toEqual([]);
  });

  test("keeps nothing in the user's shell", async () => {
    await program("printf 'Pextra\\0R\\0'");
    const result = await runSh(shell, [], {
      // Shell text, not a template.
      after: [
        'echo "$',
        "{archestra_bin-unset}:$",
        "{archestra_run-unset}:$",
        '{archestra_status-unset}"',
      ].join(""),
    });
    expect(result.stdout).toBe("unset:unset:unset\n");
  });
});

test("the bash function works under set -u with nothing to add", async () => {
  await program("printf 'R\\0'");
  const result = await runSh("bash", [], { before: "set -u" });
  expect(result.status).toBe(23);
  expect(result.stderr).toBe("");
  expect(await claudeArgs()).toEqual([]);
});

test.each(["bash", "zsh"] as const)(
  "sh can read a profile with the %s block",
  async (shell) => {
    const profile = path.join(home, ".profile");
    await writeFile(
      profile,
      `before=1\n${claudeCodeStartupWrapper(shell)}after=1\necho "$before$after"\n`,
    );
    const result = await run("sh", ["-c", '. "$HOME/.profile"']);
    expect(result).toMatchObject({ status: 0, stdout: "11\n", stderr: "" });
    // sh did not define the function.
    const defined = await run("sh", [
      "-c",
      '. "$HOME/.profile" >/dev/null; command -v claude',
    ]);
    expect(defined.stdout).toBe(`${path.join(home, "path", "claude")}\n`);
  },
);

test("the zsh function comes back after a terminal replaces claude", async () => {
  await program(`printf 'Pchecked\\0R\\0'`);
  // The terminal installs its own function at the first prompt, after .zshrc.
  await writeFile(
    path.join(home, ".zshrc"),
    `${claudeCodeStartupWrapper("zsh")}
autoload -Uz add-zsh-hook
terminal_startup() {
  claude() {
    printf 'terminal\\n' >> "$HOME/terminal"
    command claude "$@"
  }
  add-zsh-hook -d precmd terminal_startup
}
add-zsh-hook precmd terminal_startup
`,
  );
  const result = await run("zsh", ["-i"], {
    input: `claude 'two words'
print -r -- "STATUS:$?"
print -r -- "HOOKS:$preexec_functions"
exit
`,
    env: { ZDOTDIR: home, TERM: "dumb" },
  });
  expect(result.stdout).toContain("STATUS:23");
  expect(result.stdout).toContain("HOOKS:\n");
  // The startup check ran, and the terminal's function did not.
  expect(await claudeArgs()).toEqual(["checked", "two words"]);
  await expect(readFile(path.join(home, "terminal"), "utf8")).rejects.toThrow();
});

test.skipIf(!hasPython).each(["bash", "zsh"] as const)(
  "the %s function lets the program read keys from the terminal",
  async (shell) => {
    // The program puts the terminal in raw mode and reads one key, as the
    // interactive check does. A program outside the foreground process group
    // would be stopped here instead.
    await mkdir(path.join(home, ".archestra", "bin"), { recursive: true });
    await executable(
      path.join(home, ".archestra", "bin", "archestra"),
      `#!/usr/bin/env python3
import os, sys, termios, tty
if sys.argv[2] != "run":
    sys.exit(0)
fd = os.open("/dev/tty", os.O_RDWR)
old = termios.tcgetattr(fd)
tty.setraw(fd)
try:
    os.write(fd, b"PRESS-A-KEY\\r\\n")
    key = os.read(fd, 1).decode()
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
sys.stdout.write("Pkey=" + key + "\\0R\\0")
`,
    );
    await writeFile(
      path.join(home, "block.sh"),
      claudeCodeStartupWrapper(shell),
    );
    await writeFile(path.join(home, "drive.py"), PTY_DRIVER);
    const shellArgs =
      shell === "bash"
        ? ["bash", "--norc", "--noprofile", "-i"]
        : ["zsh", "-f", "-i"];
    const result = await run("python3", [
      path.join(home, "drive.py"),
      ...shellArgs,
    ]);
    expect(result.stdout).toContain("PRESS-A-KEY");
    expect(result.stdout).not.toMatch(/Stopped|suspended/);
    expect(await claudeArgs()).toEqual(["key=x"]);
  },
);

describe.each(["bash", "zsh"] as const)("Codex's %s function", (shell) => {
  beforeEach(async () => {
    await executable(
      path.join(home, "path", "codex"),
      `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a"; done > "$HOME/codex-args"
exit 23
`,
    );
  });

  test("asks the program about codex and starts codex with its arguments", async () => {
    await program("printf 'P-c\\0Pweb_search=\"disabled\"\\0R\\0'");
    const result = await runCodexSh(shell, ["exec", "hi"]);
    expect(result.status).toBe(23);
    expect(await codexArgs()).toEqual([
      "-c",
      'web_search="disabled"',
      "exec",
      "hi",
    ]);
    expect((await calls()).map((call) => call.slice(0, 3))).toEqual([
      ["startup-check", "run", "codex"],
      ["startup-check", "after-exit", "codex"],
    ]);
  });

  test("starts a utility of codex, and its version, without the program", async () => {
    await program("printf 'Pextra\\0R\\0'");
    for (const first of ["login", "-V", "mcp"]) {
      const result = await runCodexSh(shell, [first]);
      expect(result.status).toBe(23);
      expect(await codexArgs()).toEqual([first]);
    }
    expect(await calls()).toEqual([]);
  });
});

describe.skipIf(!hasPwsh)("the PowerShell function", () => {
  test("starts the app plainly without the program", async () => {
    const result = await runPwsh(USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual(USER_ARGS);
    expect(result.stderr).toBe("");
  });

  test.each([
    ["an older program", "echo 'unknown command' >&2\nexit 2"],
    ["garbage", "printf 'hello world\\n'"],
    [
      "no run",
      `printf '%s\\n' '{"run":false,"prepend":["x"],"append":[],"messages":[]}'`,
    ],
  ])("fails open on %s", async (_name, body) => {
    await program(body, "powershell");
    const result = await runPwsh(USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual(USER_ARGS);
    expect(result.stderr).toBe("");
  });

  test("adds the program's arguments, non-ASCII ones too, and prints its lines", async () => {
    await program(
      `printf '%s\\n' '{"run":true,"prepend":["--append-system-prompt-file","C:\\\\Users\\\\Zo\\u00eb\\\\p.md"],"append":["after"],"messages":["Archestra \\u2014 one","two"]}'`,
      "powershell",
    );
    const result = await runPwsh(USER_ARGS);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual([
      "--append-system-prompt-file",
      "C:\\Users\\Zoë\\p.md",
      ...USER_ARGS,
      "after",
    ]);
    expect(result.stderr).toBe("Archestra — one\ntwo\n");
    expect(await calls()).toEqual([
      [
        "startup-check",
        "run",
        "claude-code",
        "--shell",
        "powershell",
        "--protocol",
        "1",
        "--",
        ...USER_ARGS,
      ],
      [
        "startup-check",
        "after-exit",
        "claude-code",
        "--shell",
        "powershell",
        "--protocol",
        "1",
        "--",
        ...USER_ARGS,
      ],
    ]);
  });

  test("starts a utility of the app without the program", async () => {
    await program(
      `printf '%s\\n' '{"run":true,"prepend":["x"]}'`,
      "powershell",
    );
    const result = await runPwsh(["mcp", "list"]);
    expect(result.status).toBe(23);
    expect(await claudeArgs()).toEqual(["mcp", "list"]);
    expect(await calls()).toEqual([]);
  });

  // Codex takes its settings as `-c key=<TOML>`: quotes inside an
  // argument, often with spaces. Windows PowerShell (the Legacy mode) leaves
  // those quotes as they are, so the function escapes them itself.
  test.each(["Legacy", "Standard"])(
    "passes Codex's quoted settings whole in the %s mode",
    async (mode) => {
      const prepend = [
        "-c",
        'developer_instructions="Use the tools. Say \\"why\\" first."',
        "-c",
        'web_search="disabled"',
        "C:\\a dir\\",
      ];
      await program(
        `cat <<'JSON'\n${JSON.stringify({ run: true, prepend, append: [], messages: [] })}\nJSON`,
        "powershell",
      );
      const result = await runCodexPwsh(mode, ["exec", "hi"]);
      expect(result.status).toBe(23);
      expect(await codexArgs()).toEqual([...prepend, "exec", "hi"]);
    },
  );
});

// ===

/** Runs a shell in a pseudo-terminal, starts claude there, and types a key. */
const PTY_DRIVER = `import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
out = b""
def pump(seconds, until=None):
    global out
    end = time.time() + seconds
    while time.time() < end:
        if until and until in out:
            return
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                out += os.read(fd, 4096)
            except OSError:
                return
pump(0.5)
os.write(fd, b'. "$HOME/block.sh"; claude; echo "DONE:$?"\\n')
pump(10, b"PRESS-A-KEY")
os.write(fd, b"x")
pump(10, b"DONE:23")
os.write(fd, b"exit\\n")
pump(1)
sys.stdout.write(out.decode(errors="replace"))
`;

async function executable(file: string, text: string) {
  await writeFile(file, text);
  await chmod(file, 0o755);
}

/** The stand-in `archestra`: records its arguments, then runs `body`. */
async function program(body: string, shell: "sh" | "powershell" = "sh") {
  const file =
    shell === "sh"
      ? path.join(home, ".archestra", "bin", "archestra")
      : path.join(home, ".archestra", "bin", "archestra.exe");
  await mkdir(path.dirname(file), { recursive: true });
  await executable(
    file,
    `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a"; done >> "$HOME/archestra-calls"
printf '\\n' >> "$HOME/archestra-calls"
if [ "$2" = after-exit ]; then echo 'after-exit output'; exit 0; fi
${body}
`,
  );
}

async function claudeArgs(): Promise<string[]> {
  const text = await readFile(path.join(home, "claude-args"), "utf8");
  return text === "" ? [] : text.slice(0, -1).split("\0");
}

async function calls(): Promise<string[][]> {
  const text = await readFile(path.join(home, "archestra-calls"), "utf8").catch(
    () => "",
  );
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(0, -1).split("\0"));
}

async function runSh(
  shell: "bash" | "zsh",
  args: string[],
  extra: { before?: string; after?: string } = {},
) {
  const block = path.join(home, "block.sh");
  await writeFile(block, claudeCodeStartupWrapper(shell));
  const script = `${extra.before ?? ""}
. "$HOME/block.sh"
claude "$@"
rc=$?
${extra.after ?? ""}
exit $rc`;
  return shell === "bash"
    ? run("bash", ["--norc", "--noprofile", "-c", script, "bash", ...args])
    : run("zsh", ["-f", "-c", script, "zsh", ...args]);
}

async function codexArgs(): Promise<string[]> {
  const text = await readFile(path.join(home, "codex-args"), "utf8");
  return text === "" ? [] : text.slice(0, -1).split("\0");
}

async function runCodexSh(shell: "bash" | "zsh", args: string[]) {
  await writeFile(path.join(home, "block.sh"), codexStartupWrapper(shell));
  const script = `. "$HOME/block.sh"
codex "$@"`;
  return shell === "bash"
    ? run("bash", ["--norc", "--noprofile", "-c", script, "bash", ...args])
    : run("zsh", ["-f", "-c", script, "zsh", ...args]);
}

async function runCodexPwsh(mode: string, args: string[]) {
  await executable(
    path.join(home, "path", "codex"),
    `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a"; done > "$HOME/codex-args"
exit 23
`,
  );
  await writeFile(
    path.join(home, "block.ps1"),
    codexStartupWrapper("powershell"),
  );
  await writeFile(path.join(home, "args.json"), JSON.stringify(args));
  await writeFile(
    path.join(home, "run.ps1"),
    `$ErrorActionPreference = 'Stop'
$PSNativeCommandArgumentPassing = '${mode}'
. (Join-Path $env:HOME 'block.ps1')
$testArgs = @(Get-Content -Raw (Join-Path $env:HOME 'args.json') | ConvertFrom-Json)
codex @testArgs
exit $LASTEXITCODE
`,
  );
  return run("pwsh", [
    "-NoProfile",
    "-NonInteractive",
    "-File",
    path.join(home, "run.ps1"),
  ]);
}

async function runPwsh(args: string[]) {
  await writeFile(
    path.join(home, "block.ps1"),
    claudeCodeStartupWrapper("powershell"),
  );
  await writeFile(path.join(home, "args.json"), JSON.stringify(args));
  await writeFile(
    path.join(home, "run.ps1"),
    `$ErrorActionPreference = 'Stop'
. (Join-Path $env:HOME 'block.ps1')
$testArgs = @(Get-Content -Raw (Join-Path $env:HOME 'args.json') | ConvertFrom-Json)
claude @testArgs
exit $LASTEXITCODE
`,
  );
  return run("pwsh", [
    "-NoProfile",
    "-NonInteractive",
    "-File",
    path.join(home, "run.ps1"),
  ]);
}

function run(
  command: string,
  args: string[],
  options: { input?: string; env?: Record<string, string> } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: `${path.join(home, "path")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        LANG: "C.UTF-8",
        ...options.env,
      },
      cwd: home,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    // A shell that exits before reading its input closes the pipe. The run
    // is judged by its status and output, not by that write.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}
