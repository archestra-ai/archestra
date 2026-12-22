import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import { isolatedGitEnv } from "../../../nocturne-repo-checkout";
import { errorCode } from "../../../nocturne-run-support";
import { pool } from "../../run/pool";

/** A repository scope's checkout, as the core indexed it. */
export type ScopeCheckout = Wire.PinnedCheckout & { root: string };

/**
 * The checkout's tracked files: symlinks with their targets, and the text
 * of the files the core reads (`checkout::wants_text`: package scripts,
 * skills, rule files) when it is UTF-8 and no larger than a base may be.
 */
export async function trackedFiles(root: string): Promise<Wire.TrackedFile[]> {
  const listing = await git(root, ["ls-files", "-s", "-z"]);
  const files: Wire.TrackedFile[] = [];
  for (const line of listing.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const filePath = line.slice(tab + 1);
    if (line.startsWith("120000")) {
      // A link's target is its blob: the checkout holds it as a symlink.
      const object = line.slice(7, tab).split(" ")[0];
      const target = await git(root, ["cat-file", "blob", object]).catch(
        () => null,
      );
      if (target !== null) files.push({ path: filePath, link: target });
      continue;
    }
    const base = TEXT_FILE_NAMES.has(path.basename(filePath))
      ? await readBase(path.join(root, filePath))
      : undefined;
    files.push(
      base && "text" in base
        ? { path: filePath, text: base.text }
        : { path: filePath },
    );
  }
  return files;
}

/** Run git commands the core asks for in the checkout, a few at once. */
export async function runGit(
  root: string,
  calls: Wire.GitCall[],
): Promise<Wire.GitRun[]> {
  const runs: Wire.GitRun[] = [];
  await pool({
    items: calls.map((call, index) => ({ call, index })),
    limit: GIT_CONCURRENCY,
    signal: NEVER,
    fn: async ({ call: { args, timeout_ms, max_bytes }, index }) => {
      const limits = { timeoutMs: timeout_ms, maxBuffer: max_bytes };
      runs[index] = await git(root, args, limits).then(
        (stdout) => ({ args, code: 0, stdout }),
        ({ code }: { code?: unknown }) => ({
          args,
          code: typeof code === "number" ? code : null,
          stdout: "",
        }),
      );
    },
  });
  return runs;
}

/** Read a tracked file as a target's base. */
export async function baseOf(
  root: string,
  file: string,
): Promise<Wire.BaseRead> {
  const read = await readBase(path.join(root, file));
  return { path: file, text: null, unfit: null, ...read };
}

/**
 * The commits at the checkout's shallow boundary: none for a full history
 * (no shallow file), null when they cannot be read.
 */
export async function shallowCommits(root: string): Promise<string[] | null> {
  try {
    const file = await git(root, ["rev-parse", "--git-path", "shallow"]);
    const listed = await readFile(path.resolve(root, file.trim()), "utf8");
    return listed
      .split("\n")
      .filter((line) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(line));
  } catch (error) {
    return errorCode(error) === "ENOENT" ? [] : null;
  }
}

// === internal ===

/** The largest file a target's base may be; `checkout::MAX_BASE_BYTES` in the core. */
const MAX_BASE_BYTES = 256 * 1024;

const GIT_LIMITS: GitLimits = { timeoutMs: 60_000, maxBuffer: 64 << 20 };
/**
 * Git processes of one tool call at once: a model-written replacement may
 * blame many disjoint ranges, and the limits are per process.
 */
const GIT_CONCURRENCY = 4;
/** These have nothing to cancel: each process ends by its own timeout. */
const NEVER = new AbortController().signal;

type GitLimits = { timeoutMs: number; maxBuffer: number };

/**
 * The files whose text the core reads: mirrors
 * `nocturne_core::checkout::wants_text` (archestra-rs/nocturne-core/src/checkout.rs).
 */
const TEXT_FILE_NAMES = new Set([
  "package.json",
  "SKILL.md",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
]);

/**
 * A file's UTF-8 text (without NUL) as a base, or why it cannot be one;
 * undefined when it cannot be read.
 */
async function readBase(
  file: string,
): Promise<{ text: string } | { unfit: string } | undefined> {
  let bytes: Buffer;
  try {
    const { size } = await stat(file);
    if (size > MAX_BASE_BYTES) {
      return {
        unfit: `base_too_large: the file has ${size} bytes, at most ${MAX_BASE_BYTES} can be edited`,
      };
    }
    bytes = await readFile(file);
  } catch {
    return undefined;
  }
  const notText = { unfit: "base_not_text: the file is not UTF-8 text" };
  if (bytes.includes(0)) return notText;
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
    };
  } catch {
    return notText;
  }
}

/** Local git in a read-only checkout, with none of the host's git setup. */
async function git(
  root: string,
  args: string[],
  limits: GitLimits = GIT_LIMITS,
): Promise<string> {
  const env = await isolatedGitEnv({});
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", root, ...args],
      {
        env,
        timeout: limits.timeoutMs,
        maxBuffer: limits.maxBuffer,
        encoding: "utf8",
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
