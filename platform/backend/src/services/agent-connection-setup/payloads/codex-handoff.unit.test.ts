import { execFile } from "node:child_process";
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
import { describe, expect, test } from "vitest";
import { CODEX_HANDOFF_HELPER } from "./codex-handoff";

const execFileAsync = promisify(execFile);

/**
 * Makes Node take its Windows path on a POSIX host: `process.platform` reads
 * "win32", so the helper starts Codex through a shell and Node builds a
 * `cmd.exe /d /s /c "<line>"` call. It also records a spawn that passes an
 * argument list beside `shell`, which is what Node 24 deprecates (DEP0190).
 */
const WINDOWS_PRELOAD = `
const fs = require('node:fs');
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
  if (Array.isArray(args) && args.length > 0 && options && options.shell) {
    fs.appendFileSync(process.env.ARCHESTRA_TEST_SPAWN_LOG, 'argument list with shell: ' + file + '\\n');
  }
  return spawn.apply(this, arguments);
};
Object.defineProperty(process, 'platform', { value: 'win32' });
`;

/** Stand-in for cmd.exe: runs the one command line Node hands it. */
const CMD_STAND_IN = `#!/bin/sh
line=\${4#\\"}; line=\${line%\\"}
printf '%s\\n' "$line" >> "$ARCHESTRA_TEST_CMD_LOG"
exec /bin/sh -c "$line"
`;

/** Codex's app-server, as far as the helper talks to it. */
const CODEX_APP_SERVER = `#!/usr/bin/env node
if (process.argv[2] !== 'app-server') process.exit(2);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') console.log(JSON.stringify({ id: request.id, result: {} }));
  if (request.method === 'config/read') console.log(JSON.stringify({ id: request.id, result: { config: { developer_instructions: 'Mine first.' } } }));
});
`;

describe.skipIf(process.platform === "win32")(
  "Codex handoff helper on Windows",
  () => {
    test("reads Codex's instructions through the shell without an argument list (DEP0190)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "archestra-handoff-"));
      const bin = path.join(root, "bin");
      const spawnLog = path.join(root, "spawn.log");
      const cmdLog = path.join(root, "cmd.log");
      try {
        await mkdir(bin);
        await Promise.all([
          writeFile(path.join(root, "helper.cjs"), CODEX_HANDOFF_HELPER),
          writeFile(path.join(root, "windows.cjs"), WINDOWS_PRELOAD),
          writeFile(path.join(root, "prompt.md"), "From Archestra."),
          writeFile(path.join(bin, "cmd.exe"), CMD_STAND_IN),
          writeFile(path.join(bin, "codex"), CODEX_APP_SERVER),
          writeFile(spawnLog, ""),
        ]);
        await Promise.all(
          ["cmd.exe", "codex"].map((name) =>
            chmod(path.join(bin, name), 0o755),
          ),
        );
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [
            "--trace-deprecation",
            "-r",
            path.join(root, "windows.cjs"),
            path.join(root, "helper.cjs"),
            path.join(root, "prompt.md"),
          ],
          {
            cwd: root,
            env: {
              PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
              HOME: root,
              // A bare name: Node then calls it the way it calls cmd.exe.
              comspec: "cmd.exe",
              ARCHESTRA_TEST_SPAWN_LOG: spawnLog,
              ARCHESTRA_TEST_CMD_LOG: cmdLog,
            },
            timeout: 30_000,
          },
        );
        expect(stderr).not.toContain("DEP0190");
        expect(await readFile(spawnLog, "utf8")).toBe("");
        // npm installs Codex as codex.cmd, so the shell still starts it.
        expect(await readFile(cmdLog, "utf8")).toBe("codex app-server\n");
        expect(stdout).toBe(
          `developer_instructions=${JSON.stringify("Mine first.\n\nFrom Archestra.")}`,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
