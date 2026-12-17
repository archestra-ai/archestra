import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { getGithubWebOrigin } from "@archestra/shared";
import config from "@/config";
import {
  createRepositoryInstallationToken,
  GITHUB_INSTALLATION_TOKEN_REFUSED,
  resolveInstallationToken,
} from "@/integrations/github/app-auth";
import logger from "@/logging";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import {
  type CanonicalRepo,
  canonicalRepoOf,
} from "@/services/dreamer-canonical-repo";
import { ApiError } from "@/types";

/**
 * A read-only working tree of a repository at its default branch's commit,
 * for the curator agent to read. The history goes back `historyDepth`
 * commits; past that it is unknown unless `historyComplete`.
 */
export type RepoCheckout = {
  kind: "checkout";
  repoRoot: string;
  commitSha: string;
  historyDepth: typeof HISTORY_DEPTH;
  historyComplete: boolean;
};

/** Why the curator works on a repository without reading it. */
type RepoAbstainReason =
  | "not_allowlisted"
  | "private_no_access"
  | "unsupported_host"
  | "clone_failed";

export type RepoAbstain = { kind: "abstain"; reason: RepoAbstainReason };

/** The dreamer settings that decide which repositories may be read, and how. */
export type RepoAccessSettings = {
  githubAppConfigId: string | null;
  /** The only repos read, with or without the App; null for any. */
  repoAllowlist: readonly string[] | null;
};

/** Where a repository is cloned from: an https remote on its GitHub host. */
export type RepoRemote = { webOrigin: string; owner: string; name: string };

const HISTORY_DEPTH = 50;

/**
 * Check out `repo` for the curator, or say why not. Reads only what the
 * organization allows (its allowlist, when set): a repository through its GitHub App,
 * with a token narrowed to that repository and read-only contents, or a
 * repository on github.com anonymously. No other host is ever contacted,
 * so a repo name from a session cannot point the backend at an internal
 * service. Without `commitSha`, the default branch's commit is checked out;
 * a run that resumes passes the commit it pinned.
 */
export async function materializeRepoCheckout(
  params: {
    organizationId: string;
    repo: CanonicalRepo;
    settings: RepoAccessSettings;
    commitSha?: string;
  },
  options: {
    cacheDir?: string;
    /** Tests clone from a local repository instead of the host. */
    remoteUrlOf?: (remote: RepoRemote) => string;
  } = {},
): Promise<RepoCheckout | RepoAbstain> {
  const { organizationId, repo, settings } = params;
  // Entries are canonical `host/owner/repo`, or any remote spelling of one.
  const allowlist = settings.repoAllowlist?.map(
    (entry) => canonicalRepoOf(entry) ?? entry.trim().toLowerCase(),
  );
  if (allowlist && !allowlist.includes(repo)) return abstain("not_allowlisted");
  const parsed = parseGithubRepo(repo);
  if (!parsed) return abstain("unsupported_host");

  const app = settings.githubAppConfigId
    ? await loadGithubApp({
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
      token = await repositoryToken(app, parsed);
    } catch (error) {
      logger.warn(
        { err: error, organizationId, repo },
        "[dreamer] Could not mint a GitHub App token for the repository",
      );
      return abstain("clone_failed");
    }
    // Without the App, only github.com is read, and only anonymously.
    if (token === null && parsed.host !== GITHUB_DOT_COM_HOST)
      return abstain("private_no_access");
  }

  const url = (options.remoteUrlOf ?? defaultRemoteUrl)(remote);
  const git = gitRunner(token);
  let commitSha: string;
  try {
    commitSha =
      params.commitSha !== undefined && COMMIT_SHA.test(params.commitSha)
        ? params.commitSha
        : parseHeadSha(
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
      "[dreamer] Could not resolve the repository's default branch",
    );
    return abstain("clone_failed");
  }

  try {
    return await checkoutAt({
      cacheDir: options.cacheDir ?? config.dreamer.repoCacheDir,
      repo,
      url,
      commitSha,
      token,
      git,
    });
  } catch (error) {
    logger.warn(
      { err: error, organizationId, repo, commitSha },
      "[dreamer] Could not check out the repository",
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
const LOCAL_GIT_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 64 * 1024;
const REPO_TOKEN_PERMISSIONS = {
  contents: "read",
  metadata: "read",
} as const;

type GithubRepo = { host: string; owner: string; name: string };

type GithubApp = {
  apiBaseUrl: string;
  webOrigin: string;
  appId: string;
  installationId: string;
  privateKey: string;
};

type GitRun = (
  args: string[],
  options: { timeoutMs: number },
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
 * The App behind the settings, or null for anything else: a personal
 * access token cannot be narrowed to one repository, so it is never used.
 */
async function loadGithubApp(params: {
  organizationId: string;
  githubAppConfigId: string;
}): Promise<GithubApp | null> {
  const definition = await RuntimeCredentialDefinitionModel.findById({
    id: params.githubAppConfigId,
    organizationId: params.organizationId,
  });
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
  repo: CanonicalRepo;
  url: string;
  commitSha: string;
  token: string | null;
  git: GitRun;
}): Promise<RepoCheckout> {
  const { commitSha, git } = params;
  const repoDir = join(
    params.cacheDir,
    createHash("sha256").update(params.repo).digest("hex").slice(0, 32),
  );
  const repoRoot = join(repoDir, commitSha);
  if (!(await isDirectory(repoRoot))) {
    await mkdir(repoDir, { recursive: true });
    const staging = join(
      repoDir,
      `.${commitSha}.${randomBytes(6).toString("hex")}`,
    );
    try {
      await clone({ ...params, directory: staging });
      try {
        await rename(staging, repoRoot);
      } catch (error) {
        if (!(await isDirectory(repoRoot))) throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    await makeReadOnly(repoRoot);
  }
  const shallow = await git(
    ["-C", repoRoot, "rev-parse", "--is-shallow-repository"],
    { timeoutMs: LOCAL_GIT_TIMEOUT_MS },
  );
  return {
    kind: "checkout",
    repoRoot,
    commitSha,
    historyDepth: HISTORY_DEPTH,
    historyComplete: shallow.trim() === "false",
  };
}

/**
 * A detached working tree at `commitSha` with the last `HISTORY_DEPTH`
 * commits and all their blobs, so the agent reads history offline. The
 * token travels only in the environment of the fetch, never in the
 * repository's config.
 */
async function clone(params: {
  directory: string;
  url: string;
  commitSha: string;
  token: string | null;
  git: GitRun;
}): Promise<void> {
  const { directory, git } = params;
  const local = { timeoutMs: LOCAL_GIT_TIMEOUT_MS };
  await git(["init", "--quiet", directory], local);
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
      `--depth=${HISTORY_DEPTH}`,
      params.url,
      params.commitSha,
    ],
    { timeoutMs: FETCH_TIMEOUT_MS },
  );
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
 * Runs git with the host's GIT_* settings removed and no prompt. With a
 * token, every command sends it as a basic-auth header through git's
 * environment config, which neither the process list nor `.git/config`
 * shows.
 */
function gitRunner(token: string | null): GitRun {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("GIT_")) env[key] = value;
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    LC_ALL: "C",
  });
  if (token)
    Object.assign(env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    });
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve(Buffer.concat(stdout).toString("utf8"));
          return;
        }
        const detail = (
          token ? stderr.replaceAll(token, "***") : stderr
        ).trim();
        reject(
          new GitError(
            `git exited with ${code ?? signal}: ${detail}`,
            /could not read Username|terminal prompts disabled|Authentication failed|Repository not found/i.test(
              stderr,
            ),
          ),
        );
      });
    });
}
