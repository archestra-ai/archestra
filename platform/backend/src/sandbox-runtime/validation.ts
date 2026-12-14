import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { SandboxRuntimeError } from "./sandbox-runtime-error";
import type { ReplayEntry, SecretEnvVar } from "./types";

/**
 * Checks on what a request asks a sandbox to do, run before any of it reaches
 * a pod. Callers validate earlier for friendlier errors; these hold whatever
 * they accept.
 */

const SANDBOX_SKILLS_ROOT = "/skills";
const SANDBOX_HOME = "/home/sandbox";
/** Set on every command to its id; the sandbox owns it. */
const COMMAND_ID_ENV = "ARCHESTRA_SANDBOX_COMMAND_ID";

const MAX_SECRET_ENV_VARS = 16;
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_COMMAND_ID_BYTES = 128;
const MAX_ENV_NAME_BYTES = 128;
/** Variables the sandbox sets itself: a secret must not change which tools run. */
const RESERVED_ENV_NAMES = new Set([
  COMMAND_ID_ENV,
  "HOME",
  "PATH",
  "PYTHONPATH",
  "VIRTUAL_ENV",
  "SKILL_SANDBOX_ROOT",
]);
const SHELL_SPECIAL = /["$`\\\n\r]/;

export function validateRun(params: {
  cwd: string;
  replayEntries: ReplayEntry[];
  spoolRoot?: string;
  secretEnv?: SecretEnvVar[];
  stdin?: string;
  commandId?: string;
}): void {
  validateCwd(params.cwd);
  validateHistory(params.replayEntries, params.spoolRoot);
  validateSecretEnv(params.secretEnv ?? []);
  if (params.stdin !== undefined) {
    if (Buffer.byteLength(params.stdin) > MAX_STDIN_BYTES) {
      invalid(`stdin exceeds ${MAX_STDIN_BYTES} bytes`);
    }
  }
  if (params.commandId !== undefined) validateCommandId(params.commandId);
}

export function validateArtifactRead(params: {
  path: string;
  defaultCwd: string;
  replayEntries: ReplayEntry[];
  spoolRoot?: string;
}): void {
  validateArtifactPath(params.path);
  validateCwd(params.defaultCwd);
  validateHistory(params.replayEntries, params.spoolRoot);
}

/** @internal exported for tests */
export function validateHistory(
  entries: ReplayEntry[],
  spoolRoot: string | undefined,
): void {
  for (const entry of entries) {
    switch (entry.kind) {
      case "command": {
        const command = entry.command;
        if (!command || entry.file || entry.skillMount) {
          invalid("a command step must carry only its command");
        }
        validateCommandId(command.id);
        if (command.cwd !== undefined) validateCwd(command.cwd);
        break;
      }
      case "file": {
        const file = entry.file;
        if (!file || entry.command || entry.skillMount) {
          invalid("a file step must carry only its file");
        }
        validateUploadPath(file.path);
        if (file.hostPath === undefined) {
          validateEncoding(file.encoding);
        } else {
          if (!spoolRoot) {
            invalid("a host-synced file needs the request's spool root");
          }
          // One source of bytes: the file, never an inline payload too.
          if (file.content !== "" || file.encoding !== "binary") {
            invalid(
              'a host-synced file must use encoding "binary" and no content',
            );
          }
          validateHostFile(file.hostPath, spoolRoot);
        }
        break;
      }
      case "skill_mount": {
        const mount = entry.skillMount;
        if (!mount || entry.command || entry.file) {
          invalid("a skill mount step must carry only its skill");
        }
        skillRootPath(mount.skillName);
        for (const file of mount.files) {
          if (
            file.path.startsWith("/") ||
            file.path.split("/").includes("..")
          ) {
            invalid(`invalid skill file path: ${JSON.stringify(file.path)}`);
          }
          validateEncoding(file.encoding);
        }
        break;
      }
      default:
        invalid(`unknown history step: ${JSON.stringify(entry.kind)}`);
    }
  }
}

/** @internal exported for tests */
export function validateSecretEnv(vars: SecretEnvVar[]): void {
  if (vars.length > MAX_SECRET_ENV_VARS) {
    invalid(
      `too many secret environment variables: ${vars.length} (max ${MAX_SECRET_ENV_VARS})`,
    );
  }
  const seen = new Set<string>();
  for (const { name, value } of vars) {
    if (!isEnvName(name)) {
      invalid(
        `invalid secret environment variable name: ${JSON.stringify(name)}`,
      );
    }
    if (RESERVED_ENV_NAMES.has(name)) {
      invalid(
        `secret environment variable name is reserved by the sandbox: ${name}`,
      );
    }
    if (seen.has(name)) {
      invalid(`duplicate secret environment variable name: ${name}`);
    }
    seen.add(name);
    if (Buffer.byteLength(value) > MAX_SECRET_VALUE_BYTES) {
      invalid(
        `secret environment variable ${name} exceeds ${MAX_SECRET_VALUE_BYTES} bytes`,
      );
    }
  }
}

/** @internal exported for tests */
export function validateCommandId(id: string): void {
  if (id.length === 0 || Buffer.byteLength(id) > MAX_COMMAND_ID_BYTES) {
    invalid(`command id must be 1 to ${MAX_COMMAND_ID_BYTES} bytes`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    invalid("command id may only contain ascii letters, digits, '-' and '_'");
  }
}

/** @internal exported for tests */
export function validateCwd(cwd: string): void {
  if (cwd.includes("\0") || cwd.split("/").includes("..")) {
    invalid(`invalid cwd: ${JSON.stringify(cwd)}`);
  }
  if (!cwd.startsWith("/")) {
    invalid(`cwd must be an absolute path: ${JSON.stringify(cwd)}`);
  }
  if (!withinSandboxRoots(cwd)) {
    invalid(
      `cwd must be under ${SANDBOX_SKILLS_ROOT} or ${SANDBOX_HOME}: ${JSON.stringify(cwd)}`,
    );
  }
}

/** @internal exported for tests */
export function validateArtifactPath(artifactPath: string): void {
  if (
    artifactPath.includes("\0") ||
    artifactPath.split("/").includes("..") ||
    SHELL_SPECIAL.test(artifactPath)
  ) {
    invalid(`invalid artifact path: ${JSON.stringify(artifactPath)}`);
  }
  if (artifactPath.startsWith("/") && !withinSandboxRoots(artifactPath)) {
    invalid(
      `artifact path must be under ${SANDBOX_SKILLS_ROOT} or ${SANDBOX_HOME}: ${JSON.stringify(artifactPath)}`,
    );
  }
}

/** @internal exported for tests */
export function validateUploadPath(uploadPath: string): void {
  if (
    uploadPath.includes("\0") ||
    uploadPath.split("/").includes("..") ||
    SHELL_SPECIAL.test(uploadPath)
  ) {
    invalid(`invalid upload path: ${JSON.stringify(uploadPath)}`);
  }
  if (!uploadPath.startsWith("/")) {
    invalid(
      `upload path must be an absolute path: ${JSON.stringify(uploadPath)}`,
    );
  }
  if (uploadPath.endsWith("/")) {
    invalid(
      `upload path must be a file, not a directory: ${JSON.stringify(uploadPath)}`,
    );
  }
  if (!withinSandboxRoots(uploadPath)) {
    invalid(
      `upload path must be under ${SANDBOX_SKILLS_ROOT} or ${SANDBOX_HOME}: ${JSON.stringify(uploadPath)}`,
    );
  }
}

/**
 * A host-synced upload is read from the platform's own disk, so it must be a
 * regular file inside the spool root once symlinks are resolved: never any
 * other file the platform can read.
 *
 * @internal exported for tests
 */
export function validateHostFile(hostPath: string, spoolRoot: string): void {
  let root: string;
  let file: string;
  try {
    root = realpathSync(spoolRoot);
  } catch {
    invalid(`spool root ${JSON.stringify(spoolRoot)} is not accessible`);
  }
  try {
    file = realpathSync(hostPath);
  } catch {
    invalid(`host-synced file ${JSON.stringify(hostPath)} is not accessible`);
  }
  if (!file.startsWith(root + path.sep)) {
    invalid(
      `host-synced file ${JSON.stringify(hostPath)} escapes the spool root`,
    );
  }
  if (!statSync(file).isFile()) {
    invalid(
      `host-synced path ${JSON.stringify(hostPath)} is not a regular file`,
    );
  }
}

function skillRootPath(skillName: string): string {
  if (
    skillName === "" ||
    skillName === "." ||
    skillName.includes("/") ||
    skillName.includes("..")
  ) {
    invalid(`invalid skill name: ${JSON.stringify(skillName)}`);
  }
  return `${SANDBOX_SKILLS_ROOT}/${skillName}`;
}

function validateEncoding(encoding: string): void {
  if (encoding !== "utf8" && encoding !== "base64") {
    invalid(`unsupported file encoding: ${JSON.stringify(encoding)}`);
  }
}

/** An upper-case POSIX identifier; bash overwrites `$_`, so `_` is refused. */
function isEnvName(name: string): boolean {
  return (
    Buffer.byteLength(name) <= MAX_ENV_NAME_BYTES &&
    name !== "_" &&
    /^[A-Z_][A-Z0-9_]*$/.test(name)
  );
}

function withinSandboxRoots(candidate: string): boolean {
  return [SANDBOX_SKILLS_ROOT, SANDBOX_HOME].some(
    (root) => candidate === root || candidate.startsWith(`${root}/`),
  );
}

function invalid(message: string): never {
  throw new SandboxRuntimeError(message, "ARCHESTRA_INVALID_INPUT");
}
