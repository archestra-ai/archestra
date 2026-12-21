import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import logger from "@/logging";
import { isolatedGitEnv } from "../../../nocturne-repo-checkout";
import { errorCode } from "../../../nocturne-run-support";
import { nocturneCore } from "../../core";
import { pool } from "../../run/pool";
import { destinationName } from "./progress";

/** A repository scope's checkout at its pinned commit, as the core indexed it. */
export type ScopeCheckout = {
  root: string;
  commitSha: string;
  index: Wire.CheckoutIndex;
};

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

/**
 * The bases a scope's targets are edited from: its people's pinned setups,
 * and each repo target's file at the pinned commit, read the first time it
 * is named. Their bytes never reach the run's state.
 */
export class FrozenBases {
  private readonly read: Wire.FrozenTarget[] = [];
  /** Tracked files that cannot be a base, with why. */
  private readonly unreadable = new Map<string, string>();

  constructor(
    private readonly repo: ScopeCheckout | null,
    private readonly pinned: Wire.FrozenTarget[],
  ) {}

  all(): Wire.FrozenTarget[] {
    return [...this.pinned, ...this.read];
  }

  /** The text of a frozen base, when the destination still has it at `hash`. */
  text(destination: Wire.Destination, hash: string): string | undefined {
    const name = destinationName(destination);
    return this.all().find(
      (f) => f.hash === hash && destinationName(f.destination) === name,
    )?.text;
  }

  /**
   * Read a repo target's base, the first time it is named. A file too large
   * or not text is no base: why it is not, for the target to abstain with.
   */
  async freeze(target: Wire.TargetRef): Promise<string | undefined> {
    const { repo } = this;
    if (!repo) return;
    const found = nocturneCore.checkoutBasePath({
      checkout: repo.index.checkout,
      target,
    });
    if (found === null) return;
    const known = this.read.some(
      (f) => f.destination.kind === "repo" && f.destination.path === found,
    );
    if (known) return;
    if (this.unreadable.has(found)) return this.unreadable.get(found);
    const base = await readBase(path.join(repo.root, found));
    if (!base) return;
    if ("unfit" in base) {
      this.unreadable.set(found, base.unfit);
      return base.unfit;
    }
    const { text } = base;
    this.read.push({
      destination: {
        kind: "repo",
        repo: repo.index.checkout.repo,
        path: found,
      },
      text,
      hash: nocturneCore.frozenTargetHash(text),
    });
  }
}

/**
 * The grounding values a scope's drafts named, looked up in its checkout,
 * each as a whole token: a fact when a tracked file other than a lockfile
 * or bundle has it, documented when a README, doc, skill or rule file has
 * it (D41).
 */
export class GroundingFacts {
  readonly facts = new Set<string>();
  readonly documented = new Set<string>();
  private readonly looked = new Set<string>();

  constructor(
    private readonly repo: ScopeCheckout | null,
    private readonly runId: string,
  ) {}

  /**
   * Look up each new grounding value of a draft. When the repository could
   * not be searched, why: a value not known absent could pass as new.
   */
  async lookUp(grounding: Wire.Grounding[]): Promise<string | undefined> {
    const { repo } = this;
    if (!repo) return;
    for (const { value, pattern } of nocturneCore.groundingLookups(grounding)) {
      if (this.looked.has(value)) continue;
      let found: { fact: boolean; documented: boolean };
      try {
        found = await occurrences(repo, pattern);
      } catch (error) {
        logger.warn(
          { runId: this.runId, code: errorCode(error) },
          "[nocturne] The curator could not search the repository for a grounding value",
        );
        return `grounding_lookup_failed: the repository could not be searched for ${JSON.stringify(value)}; submit again or drop it`;
      }
      this.looked.add(value);
      if (found.fact) this.facts.add(value);
      if (found.documented) this.documented.add(value);
    }
  }
}

/**
 * Blame of a scope's checkout at its pinned commit, for the lines a routed
 * draft rewrites; the core decides whether one changed after the evidence.
 * Each range is blamed once.
 */
export class CheckoutBlame {
  private readonly ranges = new Map<string, Promise<string | null>>();
  private shallow: Promise<string[] | null> | undefined;

  constructor(private readonly repo: ScopeCheckout) {}

  /** The rejection of a line edited after the plan's evidence, or null. */
  async check(plan: Wire.BlamePlan): Promise<Wire.Rejected | null> {
    const shallow = await (this.shallow ??= shallowCommits(this.repo.root));
    // Without the boundary, a boundary commit's date would pass as known.
    if (shallow === null) return null;
    const ranges = plan.files.flatMap((file) =>
      file.ranges.map((range) => ({ path: file.path, range })),
    );
    const blames: Wire.RangeBlame[] = [];
    await pool({
      items: ranges.map((item, index) => ({ ...item, index })),
      limit: BLAME_CONCURRENCY,
      signal: NEVER,
      fn: async ({ path: file, range, index }) => {
        blames[index] = {
          path: file,
          porcelain: await this.range(file, range),
        };
      },
    });
    return nocturneCore.laterEditCheck({
      evidence_day: plan.evidence_day,
      shallow,
      blames,
    });
  }

  /**
   * The porcelain of one range; null when git cannot say (a missing object,
   * a timeout, output past its bound), which leaves its lines unknown.
   */
  private range(file: string, range: Wire.LineRange): Promise<string | null> {
    const { root, commitSha } = this.repo;
    const lines = `${range.start},${range.end}`;
    const key = JSON.stringify([commitSha, file, lines]);
    let blamed = this.ranges.get(key);
    if (!blamed) {
      // `--root`: a root commit is no boundary; the shallow list says which are.
      blamed = git(
        root,
        [
          "blame",
          "--line-porcelain",
          "--root",
          "-L",
          lines,
          commitSha,
          "--",
          file,
        ],
        BLAME_LIMITS,
      ).catch(() => null);
      this.ranges.set(key, blamed);
    }
    return blamed;
  }
}

/**
 * The commits at the checkout's shallow boundary: none for a full history
 * (no shallow file), null when they cannot be read.
 */
async function shallowCommits(root: string): Promise<string[] | null> {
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

/**
 * Where a grounding value's `pattern` occurs: in a tracked file that states
 * facts, and in a doc. Doc paths go literally: a `[id].mdx` is no glob.
 */
async function occurrences(
  repo: ScopeCheckout,
  pattern: string,
): Promise<{ fact: boolean; documented: boolean }> {
  const notFacts = repo.index.not_facts.map((glob) => `:(exclude,glob)${glob}`);
  if (!(await grepFound(repo.root, pattern, notFacts))) {
    return { fact: false, documented: false };
  }
  for (let k = 0; k < repo.index.docs.length; k += PATHSPEC_CHUNK) {
    const docs = repo.index.docs
      .slice(k, k + PATHSPEC_CHUNK)
      .map((doc) => `:(literal)${doc}`);
    if (await grepFound(repo.root, pattern, docs)) {
      return { fact: true, documented: true };
    }
  }
  return { fact: true, documented: false };
}

// === internal ===

/** The largest file a target's base may be; `checkout::MAX_BASE_BYTES` in the core. */
const MAX_BASE_BYTES = 256 * 1024;

const GIT_LIMITS: GitLimits = { timeoutMs: 60_000, maxBuffer: 64 << 20 };
/** A blamed range of a base no larger than a base may be prints far less. */
const BLAME_LIMITS: GitLimits = { timeoutMs: 20_000, maxBuffer: 8 << 20 };
/**
 * Git processes one draft's blame runs at once: a model-written replacement
 * may split into many disjoint ranges, and the limits above are per process.
 */
const BLAME_CONCURRENCY = 4;
/** Blame has nothing to cancel: each process ends by its own timeout. */
const NEVER = new AbortController().signal;

type GitLimits = { timeoutMs: number; maxBuffer: number };
/** Pathspecs per `git grep`, so a long doc list stays within argv. */
const PATHSPEC_CHUNK = 500;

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

/**
 * Whether the ERE `pattern` matches a line of a tracked text file of
 * `pathspecs`. Only git's "no match" (exit 1) is absence: an error or a
 * timeout throws.
 */
async function grepFound(
  root: string,
  pattern: string,
  pathspecs: string[],
): Promise<boolean> {
  try {
    await git(root, [
      "grep",
      "-q",
      "-E",
      "-I",
      "-e",
      pattern,
      "--",
      ...pathspecs,
    ]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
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
