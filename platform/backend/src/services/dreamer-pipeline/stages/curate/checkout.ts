import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type * as Wire from "@archestra/dreamer-rs/wire";
import logger from "@/logging";
import { isolatedGitEnv } from "../../../dreamer-repo-checkout";
import { errorCode } from "../../../dreamer-run-support";
import { dreamerCore } from "../../core";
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
 * @public — exported for testability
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
    const text = wantsText(filePath)
      ? await smallText(path.join(root, filePath))
      : undefined;
    files.push(
      text === undefined ? { path: filePath } : { path: filePath, text },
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
    const found = dreamerCore.checkoutBasePath({
      checkout: repo.index.checkout,
      target,
    });
    if (found === null) return;
    const known = this.read.some(
      (f) => f.destination.kind === "repo" && f.destination.path === found,
    );
    if (known) return;
    if (this.unreadable.has(found)) return this.unreadable.get(found);
    const file = path.join(repo.root, found);
    let bytes: Buffer;
    try {
      const { size } = await stat(file);
      if (size > MAX_BASE_BYTES) {
        const reason = `base_too_large: the file has ${size} bytes, at most ${MAX_BASE_BYTES} can be edited`;
        this.unreadable.set(found, reason);
        return reason;
      }
      bytes = await readFile(file);
    } catch {
      return;
    }
    const text = utf8Text(bytes);
    if (text === undefined) {
      const reason = "base_not_text: the file is not UTF-8 text";
      this.unreadable.set(found, reason);
      return reason;
    }
    this.read.push({
      destination: {
        kind: "repo",
        repo: repo.index.checkout.repo,
        path: found,
      },
      text,
      hash: dreamerCore.frozenTargetHash(text),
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
    for (const { value, pattern } of dreamerCore.groundingLookups(grounding)) {
      if (this.looked.has(value)) continue;
      let found: { fact: boolean; documented: boolean };
      try {
        found = await occurrences(repo, pattern);
      } catch (error) {
        logger.warn(
          { runId: this.runId, code: errorCode(error) },
          "[dreamer] The curator could not search the repository for a grounding value",
        );
        return `grounding_lookup_failed: the repository could not be searched for ${JSON.stringify(value)}; submit again or drop it`;
      }
      this.looked.add(value);
      if (found.fact) this.facts.add(value);
      if (found.documented) this.documented.add(value);
    }
  }
}

/** UTF-8 text without NUL, or undefined. */
function utf8Text(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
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

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Pathspecs per `git grep`, so a long doc list stays within argv. */
const PATHSPEC_CHUNK = 500;

/**
 * Whether the core reads a tracked file's text: mirrors
 * `dreamer_core::checkout::wants_text` (archestra-rs/dreamer-core/src/checkout.rs).
 */
function wantsText(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  return (
    name === "package.json" ||
    name === "SKILL.md" ||
    name === "AGENTS.md" ||
    name === "CLAUDE.md" ||
    name === "GEMINI.md"
  );
}

/** The file's UTF-8 text, or undefined when it is larger than a base, not text, or unreadable. */
async function smallText(file: string): Promise<string | undefined> {
  try {
    const { size } = await stat(file);
    if (size > MAX_BASE_BYTES) return undefined;
    return utf8Text(await readFile(file));
  } catch {
    return undefined;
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
async function git(root: string, args: string[]): Promise<string> {
  const env = await isolatedGitEnv({});
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", root, ...args],
      {
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
