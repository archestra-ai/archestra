import { createHash, randomBytes } from "node:crypto";
import {
  GIT_HOST_RATE_LIMITED_CODE,
  GIT_REPOSITORY_NOT_FOUND_CODE,
  type GitHost,
  type GitReadFailureCode,
  isCloudGitHost,
  TimeInMs,
} from "@archestra/shared";
import { LRUCacheManager } from "@/in-memory-lru-cache";
import { readResponseBodyWithLimit } from "@/plugins/bounded-response";

/** A file or folder in a repository tree. */
interface GitTreeEntry {
  path: string;
  type: "blob" | "tree";
  /** Bytes, when the host reports it (GitHub does, GitLab does not). */
  size?: number;
  /** Git file mode, e.g. `100644`, `100755`, or `120000` for a symlink. */
  mode?: string;
}

export interface GitlabProject {
  id: number;
  path_with_namespace: string;
  default_branch?: string | null;
  visibility?: string;
  empty_repo?: boolean;
  web_url?: string;
}

/** A repository the credential can reach. */
interface GitRepositorySummary {
  path: string;
  private: boolean;
  defaultBranch: string | null;
}

/** An HTTP failure from the host; `status` is 0 when the request never landed. */
export class GitHostError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The host refused for its request quota, not for the request itself. */
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "GitHostError";
  }
}

/**
 * A repository that could not be read, with the cause when it is one of the
 * two an import explains in its own words (see `GitReadFailureCode`).
 */
export class GitReadError extends Error {
  constructor(
    message: string,
    readonly code: GitReadFailureCode | null = null,
  ) {
    super(message);
    this.name = "GitReadError";
  }
}

/**
 * The cause an error carries, if any. `lookup` is for the first request of a
 * read, the one that resolves the repository: there a 404 means the
 * repository (or the ref in it) was not found. Later requests fetch paths
 * inside it, where a 404 is only a missing file.
 */
export function gitReadFailureCode(
  error: unknown,
  options: { lookup?: boolean } = {},
): GitReadFailureCode | null {
  if (error instanceof GitReadError) return error.code;
  if (!(error instanceof GitHostError)) return null;
  if (error.rateLimited) return GIT_HOST_RATE_LIMITED_CODE;
  return options.lookup && error.status === 404
    ? GIT_REPOSITORY_NOT_FOUND_CODE
    : null;
}

/**
 * Read-only access to one repository host, GitHub (any host) or GitLab (any
 * host), with an optional token. Every request is bounded and cancellable.
 */
export class GitHostClient {
  constructor(
    readonly host: GitHost,
    private readonly token?: string,
  ) {}

  /** Identifies the token for cache keys without ever exposing it. */
  cacheFingerprint(): string {
    return this.token ? cacheKey([this.token]).slice(0, 16) : "public";
  }

  /** The commit a branch, tag, or SHA points at; null `ref` means the default branch. */
  async resolveCommit(repo: string, ref: string | null): Promise<string> {
    if (this.host.provider === "github") {
      const commit = await this.json<{ sha: string }>(
        `${this.repoApi(repo)}/commits/${encodeURIComponent(ref ?? "HEAD")}`,
      );
      return commit.sha;
    }
    const target = ref ?? (await this.defaultBranch(repo));
    const commit = await this.json<{ id: string }>(
      `${this.repoApi(repo)}/repository/commits/${encodeURIComponent(target)}`,
    );
    return commit.id;
  }

  async defaultBranch(repo: string): Promise<string> {
    const project = await this.json<{ default_branch?: string | null }>(
      this.repoApi(repo),
    );
    if (!project.default_branch)
      throw new GitHostError(409, `${repo} has no commits yet`);
    return project.default_branch;
  }

  /** Every file and folder at a commit, cached because commits never change. */
  async listTree(repo: string, commitSha: string): Promise<GitTreeEntry[]> {
    const key = cacheKey([this.host.apiUrl, repo, commitSha, this.token]);
    const cached = treeCache.get(key);
    if (cached) return cached;
    const tree =
      this.host.provider === "github"
        ? await this.listGithubTree(repo, commitSha)
        : await this.listGitlabTree(repo, commitSha);
    treeCache.set(key, tree);
    return tree;
  }

  /** Every file and folder below a GitLab folder at a commit; none when it does not exist. */
  async listGitlabFolder(params: {
    repo: string;
    commitSha: string;
    folder: string;
  }): Promise<GitTreeEntry[]> {
    return this.listGitlabTree(params.repo, params.commitSha, params.folder);
  }

  /** A file's bytes at a ref, or null when it does not exist or exceeds `maxBytes`. */
  async readFile(params: {
    repo: string;
    ref: string;
    path: string;
    maxBytes: number;
  }): Promise<Buffer | null> {
    const encodedPath = params.path
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const url =
      this.host.provider === "gitlab"
        ? `${this.repoApi(params.repo)}/repository/files/${encodeURIComponent(params.path)}/raw?ref=${encodeURIComponent(params.ref)}`
        : isCloudGitHost(this.host)
          ? // Not counted against the REST rate limit.
            `https://raw.githubusercontent.com/${params.repo}/${encodeURIComponent(params.ref)}/${encodedPath}`
          : `${this.repoApi(params.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(params.ref)}`;
    const response = await this.request(url, {
      accept: "application/vnd.github.raw",
    });
    if (response.status === 404) return null;
    if (!response.ok) throw await toError(response, params.path);
    return readResponseBodyWithLimit(response, params.maxBytes);
  }

  /** Whether a file or folder exists at a ref. */
  async pathExists(params: {
    repo: string;
    ref: string;
    path: string;
  }): Promise<boolean> {
    if (this.host.provider === "github") {
      const response = await this.request(
        `${this.repoApi(params.repo)}/contents/${params.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(params.ref)}`,
        { method: "HEAD" },
      );
      if (response.status === 404) return false;
      if (!response.ok) throw await toError(response, params.path);
      return true;
    }
    // GitLab has no one call for both: the files API sees only files, and the
    // tree API 404s for a file as it does for a missing path.
    const file = await this.request(
      `${this.repoApi(params.repo)}/repository/files/${encodeURIComponent(params.path)}?ref=${encodeURIComponent(params.ref)}`,
      { method: "HEAD" },
    );
    if (file.ok) return true;
    if (file.status !== 404) throw await toError(file, params.path);
    const tree = await this.request(
      `${this.repoApi(params.repo)}/repository/tree?ref=${encodeURIComponent(params.ref)}&path=${encodeURIComponent(params.path)}&per_page=1`,
    );
    if (tree.status === 404) return false;
    if (!tree.ok) throw await toError(tree, params.path);
    return ((await tree.json()) as unknown[]).length > 0;
  }

  /**
   * Repositories the token can write to (GitLab) or the App is installed on
   * (GitHub installation tokens), filtered by `search`.
   */
  async listRepositories(search?: string): Promise<GitRepositorySummary[]> {
    if (this.host.provider === "github") {
      const repositories: GitRepositorySummary[] = [];
      // The picker searches this list, so fetch every installation page before
      // filtering; searching only the first page hides accessible repositories.
      for (let page = 1; ; page++) {
        const data = await this.json<{
          repositories: {
            full_name: string;
            private: boolean;
            default_branch?: string;
          }[];
        }>(
          `${this.host.apiUrl}/installation/repositories?per_page=100&page=${page}`,
        );
        repositories.push(
          ...data.repositories.map((repo) => ({
            path: repo.full_name,
            private: repo.private,
            defaultBranch: repo.default_branch ?? null,
          })),
        );
        if (data.repositories.length < 100) break;
      }
      const needle = search?.toLowerCase();
      return repositories.filter(
        (repo) => !needle || repo.path.toLowerCase().includes(needle),
      );
    }
    const params = new URLSearchParams({
      membership: "true",
      simple: "true",
      per_page: "100",
      order_by: "last_activity_at",
    });
    if (search) params.set("search", search);
    const projects = await this.json<
      {
        path_with_namespace: string;
        visibility?: string;
        default_branch?: string | null;
      }[]
    >(`${this.host.apiUrl}/projects?${params}`);
    return projects.map((project) => ({
      path: project.path_with_namespace,
      private: project.visibility !== "public",
      defaultBranch: project.default_branch ?? null,
    }));
  }

  // === GitLab writes (GitHub writes live with their callers) ===

  /** A GitLab project's details; null when the token can't see it. */
  async gitlabProject(repo: string): Promise<GitlabProject | null> {
    const response = await this.request(this.repoApi(repo));
    if (response.status === 404) return null;
    if (!response.ok) throw await toError(response, repo);
    return (await response.json()) as GitlabProject;
  }

  /** Groups the token can create projects in. */
  async gitlabNamespaces(): Promise<{ id: number; fullPath: string }[]> {
    const groups = await this.json<{ id: number; full_path: string }[]>(
      `${this.host.apiUrl}/groups?min_access_level=30&per_page=100&order_by=path`,
    );
    return groups.map((group) => ({ id: group.id, fullPath: group.full_path }));
  }

  /** A private project in a group (or the token owner's namespace when omitted). */
  async createGitlabProject(params: {
    namespaceId?: number;
    name: string;
  }): Promise<GitlabProject> {
    return this.json<GitlabProject>(`${this.host.apiUrl}/projects`, {
      body: {
        name: params.name,
        path: params.name,
        ...(params.namespaceId ? { namespace_id: params.namespaceId } : {}),
        visibility: "private",
        initialize_with_readme: false,
      },
    });
  }

  /**
   * One commit of file changes. A new `branch` starts at `startSha` when given,
   * so it holds exactly the commit that was read; else at `startBranch`'s tip.
   * GitLab takes only one of the two.
   */
  async commitGitlabFiles(params: {
    repo: string;
    branch: string;
    startBranch?: string;
    startSha?: string;
    message: string;
    actions: {
      action: "create" | "update" | "delete";
      path: string;
      content?: string;
    }[];
  }): Promise<string> {
    const commit = await this.json<{ id: string }>(
      `${this.repoApi(params.repo)}/repository/commits`,
      {
        body: {
          branch: params.branch,
          ...(params.startSha
            ? { start_sha: params.startSha }
            : params.startBranch && params.startBranch !== params.branch
              ? { start_branch: params.startBranch }
              : {}),
          commit_message: params.message,
          actions: params.actions.map((action) => ({
            action: action.action,
            file_path: action.path,
            ...(action.content === undefined
              ? {}
              : { content: action.content }),
          })),
        },
      },
    );
    return commit.id;
  }

  async createGitlabMergeRequest(params: {
    repo: string;
    sourceBranch: string;
    targetBranch: string;
    title: string;
    description: string;
  }): Promise<{ iid: number; webUrl: string }> {
    const request = await this.json<{ iid: number; web_url: string }>(
      `${this.repoApi(params.repo)}/merge_requests`,
      {
        body: {
          source_branch: params.sourceBranch,
          target_branch: params.targetBranch,
          title: params.title,
          description: params.description,
          remove_source_branch: true,
        },
      },
    );
    return { iid: request.iid, webUrl: request.web_url };
  }

  async gitlabMergeRequest(
    repo: string,
    iid: number,
  ): Promise<{
    iid: number;
    webUrl: string;
    state: "open" | "merged" | "closed";
    sourceBranch: string;
    /** The request's head commit, which outlives its source branch. */
    sha: string | null;
    /**
     * The commit a merge left on the target branch: the merge or squash
     * commit, or the head itself after a fast-forward. Null until merged.
     */
    mergeCommitSha: string | null;
    mergedAt: string | null;
    mergeable: boolean | null;
  }> {
    const request = await this.json<{
      iid: number;
      web_url: string;
      state: string;
      source_branch: string;
      sha?: string | null;
      merge_commit_sha?: string | null;
      squash_commit_sha?: string | null;
      merged_at?: string | null;
      detailed_merge_status?: string;
    }>(`${this.repoApi(repo)}/merge_requests/${iid}`);
    return {
      iid: request.iid,
      webUrl: request.web_url,
      sha: request.sha ?? null,
      mergeCommitSha:
        request.state === "merged"
          ? (request.merge_commit_sha ??
            request.squash_commit_sha ??
            request.sha ??
            null)
          : null,
      mergedAt: request.merged_at ?? null,
      state:
        request.state === "merged"
          ? "merged"
          : request.state === "opened"
            ? "open"
            : "closed",
      sourceBranch: request.source_branch,
      mergeable:
        request.detailed_merge_status === undefined
          ? null
          : request.detailed_merge_status === "mergeable",
    };
  }

  /** Whether `commit` has `ancestor` in its history, on GitLab. */
  async gitlabContains(
    repo: string,
    commit: string,
    ancestor: string,
  ): Promise<boolean> {
    if (commit === ancestor) return true;
    const base = await this.json<{ id?: string }>(
      `${this.repoApi(repo)}/repository/merge_base?refs[]=${encodeURIComponent(ancestor)}&refs[]=${encodeURIComponent(commit)}`,
    );
    return base.id === ancestor;
  }

  /** The commit a GitLab branch points at. */
  async gitlabBranchCommit(repo: string, branch: string): Promise<string> {
    const data = await this.json<{ commit: { id: string } }>(
      `${this.repoApi(repo)}/repository/branches/${encodeURIComponent(branch)}`,
    );
    return data.commit.id;
  }

  // === requests ===

  /** The API path of a repository: GitHub `repos/o/r`, GitLab `projects/<url-encoded path>`. */
  repoApi(repo: string): string {
    return this.host.provider === "github"
      ? `${this.host.apiUrl}/repos/${repo}`
      : `${this.host.apiUrl}/projects/${encodeURIComponent(repo)}`;
  }

  async json<T>(url: string, init?: RequestOptions): Promise<T> {
    const response = await this.request(url, init);
    if (!response.ok) throw await toError(response, url);
    // A success with an empty or non-JSON body is the host, or a proxy or
    // sign-in page in front of it, answering something else than its API.
    // That is the host's failure to report, not a defect to crash on.
    try {
      return (await response.json()) as T;
    } catch {
      throw new GitHostError(
        502,
        `${new URL(this.host.apiUrl).host} answered with something that is not JSON. Check the API URL of this Git host.`,
      );
    }
  }

  async request(url: string, init: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      Accept:
        init.accept ??
        (this.host.provider === "github"
          ? "application/vnd.github+json"
          : "application/json"),
      "User-Agent": "archestra-git-sync",
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) {
      if (this.host.provider === "gitlab")
        headers["PRIVATE-TOKEN"] = this.token;
      else headers.Authorization = `Bearer ${this.token}`;
    }
    try {
      return await fetch(url, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal ?? AbortSignal.timeout(30_000),
        // Credentials stay on the configured host.
        redirect: url.startsWith("https://raw.githubusercontent.com/")
          ? "follow"
          : "error",
      });
    } catch (error) {
      throw new GitHostError(
        0,
        `Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // === internals ===

  private async listGithubTree(
    repo: string,
    commitSha: string,
  ): Promise<GitTreeEntry[]> {
    const data = await this.json<{
      truncated?: boolean;
      tree: { path?: string; type?: string; size?: number; mode?: string }[];
    }>(`${this.repoApi(repo)}/git/trees/${commitSha}?recursive=1`);
    if (data.truncated)
      throw new GitHostError(
        413,
        `${repo} is too large to read in one pass; point at a folder inside it`,
      );
    return data.tree.flatMap((item) =>
      item.path && (item.type === "blob" || item.type === "tree")
        ? [
            {
              path: item.path,
              type: item.type,
              size: item.size,
              mode: item.mode,
            },
          ]
        : [],
    );
  }

  private async listGitlabTree(
    repo: string,
    commitSha: string,
    folder?: string,
  ): Promise<GitTreeEntry[]> {
    const entries: GitTreeEntry[] = [];
    let url: string | null =
      `${this.repoApi(repo)}/repository/tree?ref=${commitSha}&recursive=true&per_page=100&pagination=keyset${folder ? `&path=${encodeURIComponent(folder)}` : ""}`;
    for (let page = 0; url; page++) {
      if (page >= MAX_GITLAB_TREE_PAGES)
        throw new GitHostError(
          413,
          `${repo} is too large to read in one pass; point at a folder inside it`,
        );
      const response = await this.request(url);
      if (folder && response.status === 404) return [];
      if (!response.ok) throw await toError(response, repo);
      const items = (await response.json()) as {
        path: string;
        type: string;
        mode?: string;
      }[];
      for (const item of items)
        if (item.type === "blob" || item.type === "tree")
          entries.push({ path: item.path, type: item.type, mode: item.mode });
      url = nextLink(response.headers.get("link"));
    }
    return entries;
  }
}

interface RequestOptions {
  method?: string;
  accept?: string;
  body?: unknown;
  signal?: AbortSignal;
}

/** 100 entries a page: 20,000 files is far past any skill or plugin repository. */
const MAX_GITLAB_TREE_PAGES = 200;
const CACHE_SALT = randomBytes(16);
const treeCache = new LRUCacheManager<GitTreeEntry[]>({
  maxSize: 50,
  defaultTtl: 5 * TimeInMs.Minute,
});

/** Never key a cache on a raw token. */
function cacheKey(parts: (string | undefined)[]): string {
  return createHash("sha256")
    .update(CACHE_SALT)
    .update(parts.map((part) => part ?? "").join("\0"))
    .digest("hex");
}

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

async function toError(
  response: Response,
  what: string,
): Promise<GitHostError> {
  let detail = "";
  try {
    const body = (await response.json()) as {
      message?: unknown;
      error?: unknown;
    };
    const message = body.message ?? body.error;
    detail =
      typeof message === "string" ? message : JSON.stringify(message ?? "");
  } catch {
    // Not JSON.
  }
  // A used-up request quota arrives as 429, or as 403 with the quota header
  // at zero. It is not a credential problem, and the host's own text for it
  // names the address the request came from, so that text is left out.
  if (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.get("ratelimit-remaining") === "0" ||
        /rate limit/i.test(detail)))
  ) {
    // Without `what`: for most callers it is the request URL, which says
    // nothing more than the caller's own "could not read <repository>".
    return new GitHostError(
      response.status,
      "the host's request limit is used up. Try again later.",
      true,
    );
  }
  const reason =
    response.status === 401
      ? "the credential was rejected"
      : response.status === 403
        ? "the credential can't read it"
        : response.status === 404
          ? "not found, or the credential can't see it"
          : `HTTP ${response.status}`;
  return new GitHostError(
    response.status,
    `${what}: ${reason}${detail && response.status >= 400 && response.status !== 404 ? ` (${detail.slice(0, 200)})` : ""}`,
  );
}
