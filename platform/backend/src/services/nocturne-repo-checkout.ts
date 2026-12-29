import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { getGithubWebOrigin } from "@archestra/shared";
import type { NocturneRepoAccess } from "@archestra/shared/nocturne";
import config from "@/config";
import {
  createRepositoryInstallationToken,
  GITHUB_INSTALLATION_TOKEN_REFUSED,
  resolveInstallationToken,
} from "@/integrations/github/app-auth";
import logger from "@/logging";
import type { CanonicalRepo } from "@/models/nocturne-canonical-repo";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import { ApiError } from "@/types";

/**
 * A read-only working tree of a repository at its default branch's commit,
 * for the curator agent to read, with the last `HISTORY_DEPTH` commits and,
 * within `HISTORY_MAX_BYTES_SHARE` of its room, every commit since the
 * clone's `historySince`.
 */
export type RepoCheckout = {
  kind: "checkout";
  repoRoot: string;
  commitSha: string;
  /**
   * Lets the cache evict this checkout again. Call it once the scope that
   * reads the checkout is done; until then the checkout is never evicted.
   */
  release: () => void;
};

/** Why the curator works on a repository without reading it. */
type RepoAbstainReason =
  | "not_allowlisted"
  | "private_no_access"
  | "unsupported_host"
  | "clone_failed";

export type RepoAbstain = { kind: "abstain"; reason: RepoAbstainReason };

/** Where a repository is cloned from: an https remote on its GitHub host. */
export type RepoRemote = { webOrigin: string; owner: string; name: string };

const HISTORY_DEPTH = 50;

/**
 * Check out `repo` for the curator, or say why not. A repository on the
 * allowlist is read through the GitHub App, with a token narrowed to that
 * repository and read-only contents, or with the GitHub token the settings
 * name, which is not narrowed (github.com only); any other repository only anonymously
 * on github.com (it must also be on the allowlist, when one is set). No
 * other host is ever contacted, so a repo name from a session cannot point
 * the backend at an internal service or spend the App's access. Without
 * `commitSha`, the default branch's commit is checked out; a run that
 * resumes passes the commit it pinned. A pinned commit is served from the
 * cache only after the remote hands out that exact commit with the current
 * credentials, anonymous or the App's, so losing access, or the name
 * passing to another repository, also ends reading what was cloned. Git
 * runs with none of the host's configuration or credentials
 * (`isolatedGitEnv`).
 */
export async function materializeRepoCheckout(
  params: {
    organizationId: string;
    repo: CanonicalRepo;
    settings: NocturneRepoAccess;
    commitSha?: string;
    /**
     * The oldest moment the run's evidence may be from: blame tells a line
     * edited after the evidence only when the clone's history reaches back
     * that far. A cached checkout keeps the history it was cloned with.
     */
    historySince?: Date;
  },
  options: {
    cacheDir?: string;
    cacheMaxBytes?: number;
    /** The most a clone may take while it is built; half the cache by default. */
    stagingMaxBytes?: number;
    /** Tests clone from a local repository instead of the host. */
    remoteUrlOf?: (remote: RepoRemote) => string;
  } = {},
): Promise<RepoCheckout | RepoAbstain> {
  const { organizationId, repo, settings } = params;
  // Entries are stored canonical (`host/owner/repo`).
  const allowlist = settings.repoAllowlist ?? undefined;
  if (allowlist && !allowlist.includes(repo)) return abstain("not_allowlisted");
  // A forged session can name any repo: only an admin's entry lends it the App.
  const appMayRead = allowlist !== undefined && allowlist.length > 0;
  const parsed = parseGithubRepo(repo);
  if (!parsed) return abstain("unsupported_host");

  const app =
    appMayRead && settings.githubAppConfigId
      ? await loadGithubAccess({
          organizationId,
          githubAppConfigId: settings.githubAppConfigId,
        })
      : null;
  const onAppHost = app !== null && new URL(app.webOrigin).host === parsed.host;
  if (!onAppHost && parsed.host !== GITHUB_DOT_COM_HOST)
    return abstain("unsupported_host");

  const remote: RepoRemote = {
    webOrigin: onAppHost ? app.webOrigin : `https://${GITHUB_DOT_COM_HOST}`,
    owner: parsed.owner,
    name: parsed.name,
  };
  let token: string | null = null;
  if (onAppHost) {
    try {
      token =
        app.kind === "token" ? app.token : await repositoryToken(app, parsed);
    } catch (error) {
      logger.warn(
        { err: error, organizationId, repo },
        "[nocturne] Could not mint a GitHub App token for the repository",
      );
      return abstain("clone_failed");
    }
    // Without the App, only github.com is read, and only anonymously.
    if (token === null && parsed.host !== GITHUB_DOT_COM_HOST)
      return abstain("private_no_access");
  }

  const url = (options.remoteUrlOf ?? defaultRemoteUrl)(remote);
  const git = gitRunner({ token, url });
  const pinned =
    params.commitSha !== undefined && COMMIT_SHA.test(params.commitSha)
      ? params.commitSha
      : null;
  let commitSha: string;
  try {
    commitSha =
      pinned ??
      parseHeadSha(
        await git(["ls-remote", "--symref", "--", url, "HEAD"], {
          timeoutMs: LS_REMOTE_TIMEOUT_MS,
        }),
      );
  } catch (error) {
    // Anonymous GitHub answers a private or missing repository alike: it
    // asks for credentials.
    if (error instanceof GitError && error.authRequired)
      return abstain("private_no_access");
    logger.warn(
      { err: error, organizationId, repo },
      "[nocturne] Could not resolve the repository's default branch",
    );
    return abstain("clone_failed");
  }

  const maxBytes = options.cacheMaxBytes ?? config.nocturne.repoCacheMaxBytes;
  try {
    return await checkoutAt({
      // Absolute: git runs from elsewhere (`gitRunner`).
      cacheDir: resolvePath(options.cacheDir ?? config.nocturne.repoCacheDir),
      maxBytes,
      stagingMaxBytes: options.stagingMaxBytes ?? Math.floor(maxBytes / 2),
      repo,
      url,
      commitSha,
      // A resolved head came from this remote with these credentials just
      // now. A pin may predate a lost access or a reused name, whatever the
      // credentials: it is served only once the remote hands out that commit.
      provePin: pinned !== null,
      historySince: params.historySince ?? null,
      token,
      git,
    });
  } catch (error) {
    if (error instanceof GitError && error.authRequired)
      return abstain("private_no_access");
    logger.warn(
      { err: error, organizationId, repo, commitSha },
      "[nocturne] Could not check out the repository",
    );
    return abstain("clone_failed");
  }
}

// ===== Internal helpers =====

const GITHUB_DOT_COM_HOST = "github.com";
const GITHUB_OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/;
const GITHUB_REPO = /^[a-z0-9._-]{1,100}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const LS_REMOTE_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;
/** History past `HISTORY_DEPTH` is a bonus: it may not hold a clone up for long. */
const DEEPEN_TIMEOUT_MS = 2 * 60_000;
/**
 * The share of a clone's room its history past `HISTORY_DEPTH` may grow the
 * repository to: the rest is the working tree's.
 */
const HISTORY_MAX_BYTES_SHARE = 0.5;
const LOCAL_GIT_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 64 * 1024;
const GROWTH_CHECK_MS = 2_000;
const REPO_TOKEN_PERMISSIONS = {
  contents: "read",
  metadata: "read",
} as const;

type GithubRepo = { host: string; owner: string; name: string };

type GithubApp = {
  kind: "app";
  apiBaseUrl: string;
  webOrigin: string;
  appId: string;
  installationId: string;
  privateKey: string;
};

/** A GitHub token: it reads every repository its owner reads on github.com. */
type GithubToken = { kind: "token"; webOrigin: string; token: string };

type GithubAccess = GithubApp | GithubToken;

type GitRun = (
  args: string[],
  options: {
    timeoutMs: number;
    /** Checked while git runs: true stops it. */
    exceeds?: () => Promise<boolean>;
    /** Takes stdout as it streams, so it is not kept: true stops git. */
    onStdout?: (chunk: Buffer) => boolean;
  },
) => Promise<string>;

function abstain(reason: RepoAbstainReason): RepoAbstain {
  return { kind: "abstain", reason };
}

/** GitHub names a repository by exactly one owner and one name. */
function parseGithubRepo(repo: CanonicalRepo): GithubRepo | null {
  const [host, owner, name, ...rest] = repo.split("/");
  if (rest.length > 0 || !owner || !name) return null;
  if (!GITHUB_OWNER.test(owner) || owner.endsWith("-")) return null;
  if (!GITHUB_REPO.test(name) || name === "." || name === "..") return null;
  return { host, owner, name };
}

/**
 * The GitHub App or the GitHub token behind the settings, or null for
 * anything else. A token cannot be narrowed to one repository the way an
 * App's is: it is used only for the allowlisted repositories, as the App is,
 * on github.com.
 */
async function loadGithubAccess(params: {
  organizationId: string;
  githubAppConfigId: string;
}): Promise<GithubAccess | null> {
  const definition = await RuntimeCredentialDefinitionModel.findById({
    id: params.githubAppConfigId,
    organizationId: params.organizationId,
  });
  if (definition?.kind === "secret" && !definition.allowPersonal) {
    const token = await RuntimeCredentialConnectionModel.resolveValue({
      organizationId: params.organizationId,
      credentialId: definition.key,
      scope: "organization",
    });
    return token
      ? { kind: "token", webOrigin: `https://${GITHUB_DOT_COM_HOST}`, token }
      : null;
  }
  if (
    definition?.kind !== "github_app" ||
    !definition.appId ||
    !definition.installationId
  )
    return null;
  const privateKey = await RuntimeCredentialConnectionModel.resolveValue({
    organizationId: params.organizationId,
    credentialId: definition.key,
    scope: "organization",
  });
  if (!privateKey) return null;
  const apiBaseUrl = (definition.githubUrl ?? "https://api.github.com").replace(
    /\/+$/,
    "",
  );
  return {
    kind: "app",
    apiBaseUrl,
    webOrigin: getGithubWebOrigin(apiBaseUrl),
    appId: definition.appId,
    installationId: definition.installationId,
    privateKey,
  };
}

/**
 * A token for this repository alone, with read-only contents, or null when
 * the installation does not cover it. The repository is named by id, which
 * the installation looks up by owner and name: a name can pass to another
 * account after a rename, an id cannot.
 */
async function repositoryToken(
  app: GithubApp,
  repo: GithubRepo,
): Promise<string | null> {
  const credentials = {
    githubUrl: app.apiBaseUrl,
    appId: app.appId,
    installationId: app.installationId,
    privateKey: app.privateKey,
  };
  const lookup = await fetch(
    `${app.apiBaseUrl}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${await resolveInstallationToken(credentials)}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(LS_REMOTE_TIMEOUT_MS),
    },
  );
  if (lookup.status === 404 || lookup.status === 403) return null;
  if (!lookup.ok)
    throw new ApiError(
      502,
      `GitHub returned HTTP ${lookup.status} for the repository`,
    );
  const { id } = (await lookup.json()) as { id?: unknown };
  if (typeof id !== "number")
    throw new ApiError(502, "GitHub returned a repository without an id");
  try {
    const { token } = await createRepositoryInstallationToken({
      ...credentials,
      repositoryId: id,
      permissions: REPO_TOKEN_PERMISSIONS,
    });
    return token;
  } catch (error) {
    // A public repository outside the installation is visible but refused.
    if (
      error instanceof ApiError &&
      error.internalCode === GITHUB_INSTALLATION_TOKEN_REFUSED
    )
      return null;
    throw error;
  }
}

function defaultRemoteUrl(remote: RepoRemote): string {
  return `${remote.webOrigin}/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.name)}.git`;
}

function parseHeadSha(lsRemote: string): string {
  for (const line of lsRemote.split("\n")) {
    const [sha, ref] = line.trim().split("\t");
    if (ref === "HEAD" && COMMIT_SHA.test(sha)) return sha;
  }
  throw new Error("The remote has no default branch");
}

/**
 * The checkout of (repo, sha) from the cache, cloning it first when absent.
 * A clone is built aside and renamed into place, so a cached directory is
 * always complete and concurrent clones of one key keep the first.
 */
async function checkoutAt(params: {
  cacheDir: string;
  maxBytes: number;
  stagingMaxBytes: number;
  repo: CanonicalRepo;
  url: string;
  commitSha: string;
  provePin: boolean;
  historySince: Date | null;
  token: string | null;
  git: GitRun;
}): Promise<RepoCheckout> {
  const { commitSha } = params;
  const repoDir = join(
    params.cacheDir,
    createHash("sha256").update(params.repo).digest("hex").slice(0, 32),
  );
  const repoRoot = join(repoDir, commitSha);
  const trim = () =>
    void trimCache({ cacheDir: params.cacheDir, maxBytes: params.maxBytes });
  // Leased and looked for under the cache's lock, which every eviction
  // holds throughout: one either removed the checkout before (it is not
  // found) or finds it leased. The last release trims too: a leased
  // checkout may have kept the cache over its bound.
  const { release, cached } = await withCacheLock(
    params.cacheDir,
    async () => ({
      release: leaseCheckout(repoRoot, trim),
      cached: await isDirectory(repoRoot),
    }),
  );
  try {
    await ensureCheckout({ ...params, repoDir, repoRoot, cached });
    // Recency for the cache's eviction order.
    const now = new Date();
    await utimes(repoRoot, now, now);
    await trimCache({ cacheDir: params.cacheDir, maxBytes: params.maxBytes });
    return { kind: "checkout", repoRoot, commitSha, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function ensureCheckout(
  params: Parameters<typeof checkoutAt>[0] & {
    repoDir: string;
    repoRoot: string;
    /** Found in the cache when it was leased. */
    cached: boolean;
  },
): Promise<void> {
  const { commitSha, repoDir, repoRoot } = params;
  if (!params.provePin && params.cached) return;
  // Both a clone and a pin's proof stage objects: room for them is held
  // in the cache's bound until they are done.
  const releaseRoom = await reserveStaging({
    cacheDir: params.cacheDir,
    maxBytes: params.maxBytes,
    bytes: params.stagingMaxBytes,
  });
  try {
    // A concurrent clone of the same key may have finished while we waited.
    const cached = await isDirectory(repoRoot);
    if (cached && !params.provePin) return;
    await mkdir(repoDir, { recursive: true });
    const staging = join(repoDir, `.${commitSha}.${randomSuffix()}`);
    building.add(staging);
    try {
      if (cached) {
        // The commit, to depth one, into an empty store: the remote serves
        // it with these credentials, or the cached tree is not read.
        await fetchCommit({
          ...params,
          directory: staging,
          depth: 1,
          maxBytes: params.stagingMaxBytes,
        });
        return;
      }
      await clone({
        ...params,
        directory: staging,
        maxBytes: params.stagingMaxBytes,
      });
      // Read-only before the rename: a checkout under its key is never writable.
      await makeReadOnly(staging);
      try {
        await rename(staging, repoRoot);
      } catch (error) {
        if (!(await isDirectory(repoRoot))) throw error;
      }
    } finally {
      try {
        if (await isDirectory(staging)) await removeTree(staging);
      } finally {
        building.delete(staging);
      }
    }
  } finally {
    releaseRoom();
  }
}

/**
 * Checkouts some scope of this process is reading, by root. Leases are
 * process-local, so the cache directory must belong to one process: it is in
 * the process's temp directory, and a directory shared between processes
 * would let one evict a checkout another still reads.
 */
const leases = new Map<string, number>();
/** Clones this process is building, by staging directory. */
const building = new Set<string>();
/**
 * Room held in a cache's bound for clones and proofs being staged, by cache
 * root, with the stagings waiting for room. Trims leave it free.
 */
const stagings = new Map<string, { bytes: number; waiters: (() => void)[] }>();
/** Each cache root's evictions and reservations, one at a time. */
const cacheLocks = new Map<string, Promise<unknown>>();
/** A cached checkout never changes, so its size is measured once. */
const checkoutBytes = new Map<string, number>();
/**
 * Older than any clone could take (fetches, a deepening that fell back, plus
 * local steps), a staging or evicting directory was left by a process that
 * died, such as this container's process before a restart.
 */
const ABANDONED_AFTER_MS = 4 * FETCH_TIMEOUT_MS;
/** The names the cache gives: repository folders, then what is in them. */
const REPO_DIR_NAME = /^[0-9a-f]{32}$/;
const STAGING_NAME = /^\.[0-9a-f]{40}\.[0-9a-f]{12}$/;
const EVICTING_NAME = /^\.evicting\.[0-9a-f]{12}$/;

function randomSuffix(): string {
  return randomBytes(6).toString("hex");
}

function leaseCheckout(root: string, onLastRelease: () => void): () => void {
  leases.set(root, (leases.get(root) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (leases.get(root) ?? 1) - 1;
    if (left > 0) {
      leases.set(root, left);
      return;
    }
    leases.delete(root);
    onLastRelease();
  };
}

function withCacheLock<T>(cacheDir: string, task: () => Promise<T>) {
  const run = (cacheLocks.get(cacheDir) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  cacheLocks.set(cacheDir, tail);
  void tail.then(() => {
    if (cacheLocks.get(cacheDir) === tail) cacheLocks.delete(cacheDir);
  });
  return run;
}

/** Evicts down to `maxBytes` less the staging room held; the cache's bytes left. */
function trimCache(params: { cacheDir: string; maxBytes: number }) {
  return withCacheLock(params.cacheDir, () => evictLogged(params));
}

/** A cache that could not be trimmed is used as it is, as before a trim. */
function evictLogged(params: {
  cacheDir: string;
  maxBytes: number;
}): Promise<number> {
  return evictOverBudget(params.cacheDir, params.maxBytes).catch((error) => {
    logger.warn({ err: error }, "[nocturne] Could not trim the repo cache");
    return 0;
  });
}

/**
 * Holds `bytes` of the cache's bound for one staging, evicting to make
 * room, until the returned release. Concurrent stagings of one cache root
 * share its bound: one that does not fit beside the others waits for them.
 * A lone staging always goes ahead, as leased checkouts may keep the cache
 * over its bound and no wait would free them.
 */
async function reserveStaging(params: {
  cacheDir: string;
  maxBytes: number;
  bytes: number;
}): Promise<() => void> {
  const { cacheDir, maxBytes, bytes } = params;
  for (;;) {
    // Wrapped: a promise returned from the locked task would hold the lock.
    const turn = await withCacheLock(cacheDir, async () => {
      const cached = await evictLogged({
        cacheDir,
        maxBytes: maxBytes - bytes,
      });
      const held = stagings.get(cacheDir) ?? { bytes: 0, waiters: [] };
      if (held.bytes > 0 && cached + held.bytes + bytes > maxBytes)
        return {
          wait: new Promise<void>((resolve) => held.waiters.push(resolve)),
        };
      held.bytes += bytes;
      stagings.set(cacheDir, held);
      return null;
    });
    if (turn === null) break;
    await turn.wait;
  }
  let released = false;
  return () => {
    const held = stagings.get(cacheDir);
    if (released || !held) return;
    released = true;
    held.bytes -= bytes;
    const waiters = held.waiters.splice(0);
    if (held.bytes === 0) stagings.delete(cacheDir);
    for (const wake of waiters) wake();
  };
}

/**
 * Removes the least recently used checkouts until the cache fits `maxBytes`
 * less the room held for stagings, skipping the ones leased. Leased
 * checkouts may keep it above the bound. Only what the cache named is
 * touched: the folder may hold other things. Returns the bytes left.
 */
async function evictOverBudget(
  cacheDir: string,
  maxBytes: number,
): Promise<number> {
  const target = maxBytes - (stagings.get(cacheDir)?.bytes ?? 0);
  const cached: { root: string; usedAtMs: number; bytes: number }[] = [];
  const repoEntries = await readdir(cacheDir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory() || !REPO_DIR_NAME.test(repoEntry.name))
      continue;
    const repoDir = join(cacheDir, repoEntry.name);
    for (const entry of await readdir(repoDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = join(repoDir, entry.name);
      if (STAGING_NAME.test(entry.name) || EVICTING_NAME.test(entry.name)) {
        if (await isAbandoned(root))
          await removeTree(root).catch((error) =>
            logger.warn(
              { err: error },
              "[nocturne] Could not remove an abandoned repo cache directory",
            ),
          );
        continue;
      }
      if (!COMMIT_SHA.test(entry.name)) continue;
      let bytes = checkoutBytes.get(root);
      if (bytes === undefined) {
        bytes = await treeBytes(root);
        checkoutBytes.set(root, bytes);
      }
      cached.push({ root, usedAtMs: (await stat(root)).mtimeMs, bytes });
    }
  }
  let total = cached.reduce((sum, { bytes }) => sum + bytes, 0);
  for (const entry of cached.sort((a, b) => a.usedAtMs - b.usedAtMs)) {
    if (total <= target) break;
    if (leases.has(entry.root)) continue;
    await removeCheckout(entry.root);
    checkoutBytes.delete(entry.root);
    total -= entry.bytes;
  }
  return total;
}

async function treeBytes(root: string): Promise<number> {
  let bytes = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else bytes += (await lstat(path)).size;
    }
  }
  return bytes;
}

/** Checkouts are read-only; give write back to the directories to unlink. */
async function removeCheckout(root: string): Promise<void> {
  // Renamed first, so a crash mid-removal never leaves a partial checkout
  // under its cache key.
  const doomed = join(dirname(root), `.evicting.${randomSuffix()}`);
  await rename(root, doomed);
  await removeTree(doomed);
}

async function isAbandoned(path: string): Promise<boolean> {
  if (building.has(path)) return false;
  try {
    return Date.now() - (await stat(path)).mtimeMs > ABANDONED_AFTER_MS;
  } catch {
    return false;
  }
}

/** Removes a tree whose directories may be read-only. */
async function removeTree(root: string): Promise<void> {
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) pending.push(join(directory, entry.name));
  }
  await rm(root, { recursive: true, force: true });
}

/**
 * A detached working tree at `commitSha` with the last `HISTORY_DEPTH`
 * commits, deepened when it fits (`deepenHistory`), and all their blobs, so the agent reads history offline. The token travels
 * only in the environment of the fetch, never in the repository's config.
 * A clone that would grow past `maxBytes` stops: the fetch when its objects
 * do, the checkout before it starts.
 */
async function clone(params: {
  directory: string;
  url: string;
  commitSha: string;
  historySince: Date | null;
  token: string | null;
  git: GitRun;
  maxBytes: number;
}): Promise<void> {
  const { directory, git, maxBytes } = params;
  const local = { timeoutMs: LOCAL_GIT_TIMEOUT_MS };
  await fetchCommit({ ...params, depth: HISTORY_DEPTH });
  // A listing can dwarf the blobs it sizes: it is tallied as it streams.
  const room = maxBytes - (await treeBytes(directory));
  const tally = new BlobBytesTally();
  await git(["-C", directory, "ls-tree", "-r", "-l", "-z", params.commitSha], {
    ...local,
    onStdout: (chunk) => tally.push(chunk) > room,
  });
  if (tally.bytes > room)
    throw new Error("The checkout would exceed the cache's room for a clone");
  // The working tree's room is kept: history only takes what is left.
  if (params.historySince !== null)
    await deepenHistory({
      ...params,
      since: params.historySince,
      maxBytes: Math.min(
        Math.floor(maxBytes * HISTORY_MAX_BYTES_SHARE),
        maxBytes - tally.bytes,
      ),
    });
  await git(
    [
      "-C",
      directory,
      "-c",
      "advice.detachedHead=false",
      "checkout",
      "--quiet",
      "--detach",
      params.commitSha,
    ],
    local,
  );
  const gitConfig = await readFile(join(directory, ".git", "config"), "utf8");
  if (
    (params.token && gitConfig.includes(params.token)) ||
    /extraheader/i.test(gitConfig)
  )
    throw new Error("The clone's git config holds a credential");
}

/**
 * Deepens the clone in `directory`, at `HISTORY_DEPTH`, to every commit
 * since `since`. A shallow boundary commit's lines blame to it whatever
 * their real date, so the deepening goes one commit past the first
 * boundary within reach. The repository may grow to `maxBytes`, within
 * `DEEPEN_TIMEOUT_MS`: past either, the clone is fetched again to the depth
 * alone, and lines edited before its boundary stay unknown to blame.
 */
async function deepenHistory(params: {
  directory: string;
  url: string;
  commitSha: string;
  since: Date;
  git: GitRun;
  maxBytes: number;
}): Promise<void> {
  const { directory, since, maxBytes } = params;
  // `--shallow-since` sets the boundary rather than deepening it: a history
  // already past the moment is kept as it is.
  if (await reachesBack(params)) return;
  if ((await treeBytes(directory)) > maxBytes) return;
  const deepen = { ...params, maxBytes, timeoutMs: DEEPEN_TIMEOUT_MS };
  try {
    await fetchMore({
      ...deepen,
      shallow: `--shallow-since=${since.toISOString()}`,
    });
    await fetchMore({ ...deepen, shallow: "--deepen=1" });
    // The fetch is checked as it grows only now and then: a fast one is
    // measured once done.
    if ((await treeBytes(directory)) > maxBytes)
      throw new Error("The history exceeds its share of the clone's room");
  } catch (error) {
    if (error instanceof GitError && error.authRequired) throw error;
    logger.info(
      { err: error, since: since.toISOString() },
      "[nocturne] The checkout's history stays at its depth",
    );
    // A stopped fetch leaves partial packs: the clone starts over.
    await removeTree(directory);
    await fetchCommit({ ...params, depth: HISTORY_DEPTH });
  }
}

/**
 * Whether no shallow boundary commit is from `since` on: the history
 * already holds every commit since then (a full history has no boundary).
 */
async function reachesBack(params: {
  directory: string;
  git: GitRun;
  since: Date;
}): Promise<boolean> {
  const { directory, git } = params;
  let listed: string;
  try {
    listed = await readFile(join(directory, ".git", "shallow"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const boundary = listed.split("\n").filter((line) => COMMIT_SHA.test(line));
  if (boundary.length === 0) return true;
  const times = await git(
    ["-C", directory, "show", "--no-patch", "--format=%ct", ...boundary],
    { timeoutMs: LOCAL_GIT_TIMEOUT_MS },
  );
  const sinceSeconds = params.since.getTime() / 1000;
  return times
    .split("\n")
    .filter((line) => line !== "")
    .every((seconds) => Number(seconds) < sinceSeconds);
}

/** A new repository in `directory` holding `commitSha` to `depth`, from `url`. */
async function fetchCommit(params: {
  directory: string;
  url: string;
  commitSha: string;
  git: GitRun;
  depth: number;
  maxBytes: number;
}): Promise<void> {
  await params.git(["init", "--quiet", params.directory], {
    timeoutMs: LOCAL_GIT_TIMEOUT_MS,
  });
  await fetchMore({
    ...params,
    shallow: `--depth=${params.depth}`,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
}

/** Fetches `commitSha` into the repository in `directory`, shaped by `shallow`. */
async function fetchMore(params: {
  directory: string;
  url: string;
  commitSha: string;
  git: GitRun;
  shallow:
    | `--depth=${number}`
    | `--deepen=${number}`
    | `--shallow-since=${string}`;
  maxBytes: number;
  timeoutMs: number;
}): Promise<void> {
  const { directory, git, maxBytes } = params;
  await git(
    [
      "-C",
      directory,
      "-c",
      "protocol.version=2",
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      "fetch",
      "--quiet",
      "--no-tags",
      params.shallow,
      params.url,
      params.commitSha,
    ],
    {
      timeoutMs: params.timeoutMs,
      exceeds: async () => (await treeBytes(directory)) > maxBytes,
    },
  );
}

/**
 * The blob bytes of a `git ls-tree -r -l -z` listing, fed in chunks as it
 * streams: a record may be split anywhere between two chunks.
 * @public — exported for testability
 */
export class BlobBytesTally {
  bytes = 0;
  private carry = Buffer.alloc(0);

  /** Adds a chunk's whole records; returns the bytes so far. */
  push(chunk: Buffer): number {
    const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    let start = 0;
    for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
      const record = data.subarray(start, end);
      // `<mode> <type> <object> <size>\t<path>`: only the header is decoded.
      const header = record.subarray(0, record.indexOf(9)).toString("latin1");
      this.bytes += Number(/^\S+ blob \S+\s+(\d+)$/.exec(header)?.[1] ?? 0);
      start = end + 1;
    }
    // Copied: the carry would otherwise pin the whole chunk.
    this.carry = Buffer.from(data.subarray(start));
    return this.bytes;
  }
}

/** The agent reads the checkout; nothing writes to it once cached. */
async function makeReadOnly(root: string): Promise<void> {
  const pending = [root];
  const directories: string[] = [];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    directories.push(directory);
    const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile())
        await chmod(path, (await lstat(path)).mode & 0o555);
    }
  }
  // Directories after their contents, deepest first, once the walk is done.
  for (const directory of directories.reverse())
    await chmod(directory, (await lstat(directory)).mode & 0o555);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

class GitError extends Error {
  constructor(
    message: string,
    readonly authRequired: boolean,
  ) {
    super(message);
  }
}

/**
 * The environment of every git the nocturne runs: the host's own git setup
 * (system and global config, `insteadOf` rewrites, credential helpers, SSH
 * agents and askpass programs) is out of reach, so git reads only what
 * `config` lists and contacts only remotes of `protocols`, by default
 * none. A HOME of its own, empty and read-only, holds nothing for git to
 * find.
 */
export async function isolatedGitEnv(params: {
  config?: ReadonlyArray<readonly [key: string, value: string]>;
  protocols?: readonly string[];
}): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!/^(GIT_|SSH_)/.test(key) || GIT_CA_SETTINGS.has(key)) env[key] = value;
  const home = await emptyHome();
  const config: Array<readonly [string, string]> = [
    // An empty value clears any helper configured before it.
    ["credential.helper", ""],
    ["core.fsmonitor", "false"],
    ["protocol.allow", "never"],
    ...(params.protocols ?? []).map(
      (protocol) => [`protocol.${protocol}.allow`, "always"] as const,
    ),
    ...(params.config ?? []),
  ];
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    GIT_SSH_COMMAND: "false",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
    GIT_CONFIG_COUNT: String(config.length),
  });
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * A private CA, as a GitHub Enterprise host may use, is trusted only through
 * these. They add trust, never a credential or a skipped check.
 */
const GIT_CA_SETTINGS = new Set(["GIT_SSL_CAINFO", "GIT_SSL_CAPATH"]);

const emptyHome = memoizedUntilFailure(async () => {
  const dir = await mkdtemp(join(tmpdir(), "archestra-nocturne-git-home-"));
  await chmod(dir, 0o500);
  return dir;
});

/**
 * `make`'s first result, shared by every call; a failure is not kept, so a
 * passing fault (a full temp disk) does not fail the process's later calls.
 * @public — exported for testability
 */
export function memoizedUntilFailure<T>(
  make: () => Promise<T>,
): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => {
    made ??= make().catch((error) => {
      made = undefined;
      throw error;
    });
    return made;
  };
}

/**
 * Runs git in `isolatedGitEnv`, contacting only `url`'s protocol, with no
 * prompt. With a token, every command sends it as a basic-auth header
 * through git's environment config, which neither the process list nor
 * `.git/config` shows.
 * @public — exported for testability
 */
export function gitRunner(params: {
  token: string | null;
  url: string;
}): GitRun {
  const { token, url } = params;
  const protocol = new URL(url).protocol.replace(/:$/, "");
  // Made at the first git call, whose caller sees its failure (a full temp
  // disk), never as a rejection nobody awaits.
  const env = memoizedUntilFailure(() =>
    isolatedGitEnv({
      protocols: [protocol],
      config: token
        ? [
            [
              "http.extraHeader",
              `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
            ],
          ]
        : [],
    }),
  );
  return async (args, options) => {
    const childEnv = await env();
    return new Promise((resolve, reject) => {
      // A group of its own, so a stop reaches git's transport helpers too:
      // they inherit its stderr, and one left running would hold it open.
      // Run from the empty home (every path it is given is absolute): git
      // finds no repository, and no repository's config, where the worker
      // happens to run.
      const child = spawn("git", args, {
        env: childEnv,
        cwd: childEnv.HOME,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      const stdout: Buffer[] = [];
      let stderr = "";
      let settled = false;
      const settle = (outcome: { output: string } | { error: Error }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(watch);
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.output);
      };
      // Settled at once: a helper the kill missed must not hold the caller.
      const stop = (error: Error) => {
        killGroup(child);
        child.stdout.destroy();
        child.stderr.destroy();
        settle({ error });
      };
      const overRoom = () =>
        stop(new Error("The clone exceeded the cache's room for it"));
      const timer = setTimeout(
        () => stop(new Error(`git timed out after ${options.timeoutMs} ms`)),
        options.timeoutMs,
      );
      const { exceeds, onStdout } = options;
      const watch = exceeds
        ? setInterval(() => {
            void exceeds().then(
              (over) => {
                if (over) overRoom();
              },
              () => {},
            );
          }, GROWTH_CHECK_MS)
        : undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        if (!onStdout) stdout.push(chunk);
        else if (!settled && onStdout(chunk)) overRoom();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => settle({ error }));
      child.once("close", (code, signal) => {
        if (code === 0) {
          settle({ output: Buffer.concat(stdout).toString("utf8") });
          return;
        }
        const detail = (
          token ? stderr.replaceAll(token, "***") : stderr
        ).trim();
        settle({
          error: new GitError(
            `git exited with ${code ?? signal}: ${detail}`,
            /could not read Username|terminal prompts disabled|Authentication failed|Repository not found/i.test(
              stderr,
            ),
          ),
        });
      });
    });
  };
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is gone already.
  }
}
