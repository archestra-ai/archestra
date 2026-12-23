import { createHash } from "node:crypto";
import { parseFullToolName } from "@archestra/shared";
import {
  type AllowedCacheKey,
  CacheKey,
  cacheManager,
  LRUCacheManager,
} from "@/cache-manager";
import {
  type GitAccess,
  gitClient,
  resolveGitCredentialAccess,
} from "@/git-hosts/git-access";
import { GitHostError } from "@/git-hosts/git-host-client";
import { fetchAsGithubApp } from "@/integrations/github/app-auth";
import logger from "@/logging";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ToolModel from "@/models/tool";
import { declaredAnnotators } from "@/openappa/battery-target";
import {
  expandRepositoryIncludes,
  globFileNameMatches,
  includesRepositoryBatteries,
  isRepositoryInclude,
  MAX_REPOSITORY_FILES,
  parseIncludeGlob,
  REPOSITORY_BATTERIES_INCLUDE,
  repositoryFileHash,
  repositoryIncludePaths,
  serverCatchAllPrefixes,
  serverFilesDeclareAnnotators,
  serverRulesFolderOf,
  withoutRepositoryIncludes,
} from "@/openappa/policy-text";
import {
  batteriesSizeError,
  batteryFolderErrors,
  batteryFolders,
  inspectBatteryFolders,
  REPOSITORY_BATTERIES_FOLDER,
  REPOSITORY_BATTERIES_MAX_BYTES,
  type RepositoryBatteries,
  type RepositoryTree,
  type RepositoryTreeFile,
} from "@/openappa/repository-batteries";
import { OPENAPPA_TEMPLATE } from "@/openappa/template.generated";
import { readResponseBodyWithLimit } from "@/plugins/bounded-response";
import {
  checkGrantsAfterRefusal,
  checkGrantsOnRefusal,
  githubFetch,
} from "@/services/openappa-github";
import {
  resolveGithubPatToken,
  resolveGithubSkillAppCredentials,
} from "@/skills/github-app-token";
import {
  GITHUB_DOT_COM_SOURCE,
  githubSkillSourceFromApiUrl,
} from "@/skills/github-source";
import { ApiError } from "@/types";
import type { BatteryPackageFile } from "@/types/openappa-batteries";
import type { RuntimeCredentialDefinition } from "@/types/runtime-credential-definition";
import { mapWithConcurrency } from "@/utils/concurrency";

/**
 * What one job may do in the policy repository: the permissions its GitHub
 * App token carries, by GitHub's permission names.
 */
export type GithubJobPermissions = Partial<
  Record<
    "contents" | "pull_requests" | "checks" | "metadata" | "workflows",
    "read" | "write"
  >
>;

/**
 * A GitHub App installation that was not granted what a job asks for, or does
 * not include the policy repository: the job reports it rather than failing.
 * The message names exactly what is missing: the permissions the
 * installation lacks (`missing`), or access to the repository itself
 * (`repositoryAccess` false).
 */
export class MissingGithubPermission extends ApiError {
  readonly repo: string;
  /** The permissions the installation lacks, of those the job asked for. */
  readonly missing: GithubJobPermissions;
  /** False when the installation does not include the repository. */
  readonly repositoryAccess: boolean;
  constructor(
    params:
      | { repo: string; missing: GithubJobPermissions }
      | { repo: string; repositoryAccess: false },
  ) {
    const missing = "missing" in params ? params.missing : {};
    const count = Object.keys(missing).length;
    super(
      403,
      "missing" in params
        ? `The GitHub App is missing the ${describePermissions(missing)} permission${count > 1 ? "s" : ""}. Grant ${count > 1 ? "them" : "it"} in the App's settings on GitHub, then accept the change on its installation.`
        : `The GitHub App has no access to ${params.repo}. Add the repository to the App's installation on GitHub. If ${params.repo} was deleted or renamed, pick another with Edit source.`,
    );
    this.repo = params.repo;
    this.missing = missing;
    this.repositoryAccess = "missing" in params;
  }
}

/**
 * Permissions as GitHub's App settings name them, e.g. "Checks (read and
 * write)" or "Contents (read), Pull requests (read) and Checks (read and
 * write)".
 */
function describePermissions(permissions: GithubJobPermissions): string {
  const names: Record<keyof GithubJobPermissions, string> = {
    contents: "Contents",
    pull_requests: "Pull requests",
    checks: "Checks",
    metadata: "Metadata",
    workflows: "Workflows",
  };
  const labels = Object.entries(permissions).map(
    ([name, level]) =>
      `${names[name as keyof GithubJobPermissions]} (${level === "write" ? "read and write" : "read"})`,
  );
  return labels.length > 1
    ? `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`
    : (labels[0] ?? "");
}

/**
 * The token and GitHub origins for an OpenAPPA policy source. A GitHub App
 * carries its own API URL, so GitHub Enterprise Server works like github.com;
 * personal access tokens and public reads are github.com only.
 *
 * Given a job's `permissions` and the source's repository, a GitHub App's
 * token is minted for that job alone: the policy repository and those
 * permissions, for under an hour, so a job never holds more than it does. A
 * personal access token cannot be narrowed and is returned as it is.
 */
export async function resolveOpenAppaGithubAccess(
  source: {
    organizationId: string;
    githubPatId: string | null;
    githubAppConfigId: string | null;
    repo?: string | null;
  },
  permissions?: GithubJobPermissions,
  options?: {
    /** Mint the job's token anew, past a cached one: a check of what GitHub grants now. */
    fresh?: boolean;
  },
): Promise<OpenAppaGithubAccess> {
  if (source.githubAppConfigId && permissions && source.repo)
    return jobAccess({
      organizationId: source.organizationId,
      githubAppConfigId: source.githubAppConfigId,
      repo: source.repo,
      permissions,
      fresh: options?.fresh ?? false,
    });
  if (source.githubAppConfigId) {
    const { githubToken, githubSource } =
      await resolveGithubSkillAppCredentials({
        organizationId: source.organizationId,
        githubAppConfigId: source.githubAppConfigId,
      });
    return {
      token: githubToken,
      api: githubSource.apiBaseUrl,
      web: githubSource.webOrigin,
    };
  }
  const origins = {
    api: GITHUB_DOT_COM_SOURCE.apiBaseUrl,
    web: GITHUB_DOT_COM_SOURCE.webOrigin,
  };
  if (source.githubPatId)
    return {
      token: await resolveGithubPatToken({
        organizationId: source.organizationId,
        githubPatId: source.githubPatId,
      }),
      ...origins,
    };
  return { token: undefined, ...origins };
}

/**
 * Each permission tried as its own job token: GitHub refuses a token for a
 * permission the installation was not granted. An installation that does
 * not include the repository refuses every one (`repositoryAccess` false).
 */
export async function githubAppPermissionGrants<
  Name extends keyof GithubJobPermissions,
>(params: {
  organizationId: string;
  githubAppConfigId: string;
  repo: string;
  permissions: readonly Name[];
  fresh?: boolean;
}): Promise<{
  repositoryAccess: boolean;
  permissions: { name: Name; granted: boolean }[];
}> {
  const definition = await RuntimeCredentialDefinitionModel.findById({
    id: params.githubAppConfigId,
    organizationId: params.organizationId,
  });
  let repositoryAccess = true;
  const permissions = await Promise.all(
    params.permissions.map(async (name) => {
      try {
        await jobAccess({
          ...params,
          definition,
          permissions: { [name]: "write" },
        });
        return { name, granted: true };
      } catch (error) {
        if (!(error instanceof MissingGithubPermission)) throw error;
        if (!error.repositoryAccess) repositoryAccess = false;
        return { name, granted: false };
      }
    }),
  );
  return { repositoryAccess, permissions };
}

/** Job tokens by App, installation, repository and permissions. */
const jobTokens = new LRUCacheManager<{ token: string; expiresAt: number }>({
  maxSize: 256,
  defaultTtl: 50 * 60_000,
});

/** A token minted is reused while it has this long left. */
const JOB_TOKEN_MARGIN_MS = 5 * 60_000;

/** A refused token older than this has its job's grants checked anew. */
const TOKEN_RECHECK_AFTER_MS = 60_000;

async function jobAccess(params: {
  organizationId: string;
  githubAppConfigId: string;
  repo: string;
  permissions: GithubJobPermissions;
  fresh?: boolean;
  definition?: RuntimeCredentialDefinition | null;
}): Promise<OpenAppaGithubAccess> {
  const { organizationId, repo } = params;
  const definition =
    params.definition === undefined
      ? await RuntimeCredentialDefinitionModel.findById({
          id: params.githubAppConfigId,
          organizationId,
        })
      : params.definition;
  if (
    definition?.kind !== "github_app" ||
    !definition.appId ||
    !definition.installationId
  )
    throw new ApiError(404, "GitHub App credential not found");
  const api = (
    definition.githubUrl ?? GITHUB_DOT_COM_SOURCE.apiBaseUrl
  ).replace(/\/+$/, "");
  const web = githubSkillSourceFromApiUrl(api).webOrigin;
  const permissions = Object.fromEntries(
    Object.entries(params.permissions).sort(([a], [b]) => a.localeCompare(b)),
  ) as GithubJobPermissions;
  const key = [
    definition.id,
    definition.installationId,
    repo.toLowerCase(),
    JSON.stringify(permissions),
  ].join("\u0000");
  const cached = params.fresh ? undefined : jobTokens.get(key);
  if (cached && cached.expiresAt - Date.now() > JOB_TOKEN_MARGIN_MS)
    return { token: cached.token, api, web };
  const privateKey = await RuntimeCredentialConnectionModel.resolveValue({
    organizationId,
    credentialId: definition.key,
    scope: "organization",
  });
  if (!privateKey)
    throw new ApiError(400, "GitHub App credential has no private key");
  let minted: { token?: unknown; expires_at?: unknown };
  try {
    minted = await fetchAsGithubApp({
      githubUrl: api,
      appId: definition.appId,
      privateKey,
      path: `/app/installations/${encodeURIComponent(definition.installationId)}/access_tokens`,
      method: "POST",
      // A repository of the installation's own account, by name.
      body: { repositories: [repo.slice(repo.indexOf("/") + 1)], permissions },
    });
  } catch (error) {
    // GitHub answers 422 for a permission the installation was not granted,
    // or a repository it does not cover. A token minted before then is
    // refused too, so it goes.
    if (error instanceof ApiError && /HTTP 422\b/.test(error.message)) {
      jobTokens.delete(key);
      throw await refusalOf({
        ...params,
        definition,
        permissions,
        message: error.message,
      });
    }
    throw error;
  }
  const expiresAt =
    typeof minted.expires_at === "string" ? Date.parse(minted.expires_at) : NaN;
  if (typeof minted.token !== "string" || Number.isNaN(expiresAt))
    throw new ApiError(502, "GitHub returned an invalid installation token");
  const mintedAt = Date.now();
  jobTokens.set(
    key,
    { token: minted.token, expiresAt },
    Math.max(0, expiresAt - mintedAt - JOB_TOKEN_MARGIN_MS),
  );
  // Refused later, the token may have outlived what GitHub grants: a fresh
  // one says what the installation lacks now. A token minted within the
  // minute already did. A job keeps its token for all its requests, so each
  // token checks at most once a minute. A request refused for its own
  // reasons, such as a file not found, then costs at most one token a minute.
  let checkedAt = mintedAt;
  checkGrantsOnRefusal(
    minted.token,
    async () => {
      if (Date.now() - checkedAt < TOKEN_RECHECK_AFTER_MS) return;
      checkedAt = Date.now();
      try {
        await jobAccess({ ...params, definition, fresh: true });
      } catch (error) {
        // Only a refusal says more than the request's own error.
        if (error instanceof MissingGithubPermission) throw error;
        logger.warn(
          { err: error, repo: params.repo },
          "OpenAPPA could not check the GitHub App's grants",
        );
      }
    },
    Math.max(0, expiresAt - mintedAt),
  );
  return { token: minted.token, api, web };
}

/**
 * What GitHub refused a job's token for. GitHub says when the installation
 * does not include the repository; for permissions it says only that some
 * were not granted, so each one the job asked for is tried alone and the
 * refused ones are named. When the tries do not settle it (one fails for
 * another reason, or none is refused because the grants changed in
 * between), the whole set is named.
 */
async function refusalOf(params: {
  organizationId: string;
  githubAppConfigId: string;
  repo: string;
  permissions: GithubJobPermissions;
  definition: RuntimeCredentialDefinition;
  /** GitHub's answer to the token the job asked for. */
  message: string;
}): Promise<MissingGithubPermission> {
  const { repo, permissions } = params;
  if (NO_REPOSITORY_ACCESS.test(params.message))
    return new MissingGithubPermission({ repo, repositoryAccess: false });
  const asked = Object.entries(permissions) as [
    keyof GithubJobPermissions,
    "read" | "write",
  ][];
  if (asked.length < 2)
    return new MissingGithubPermission({ repo, missing: permissions });
  const tries = await Promise.all(
    asked.map(async ([name, level]) => {
      try {
        await jobAccess({
          organizationId: params.organizationId,
          githubAppConfigId: params.githubAppConfigId,
          definition: params.definition,
          // What GitHub grants now, past a token minted before a change.
          fresh: true,
          repo,
          permissions: { [name]: level },
        });
        return null;
      } catch (error) {
        return error instanceof MissingGithubPermission ? error : undefined;
      }
    }),
  );
  if (tries.some((refusal) => refusal && !refusal.repositoryAccess))
    return new MissingGithubPermission({ repo, repositoryAccess: false });
  const missing: GithubJobPermissions = {};
  asked.forEach(([name, level], index) => {
    if (tries[index]) missing[name] = level;
  });
  return new MissingGithubPermission({
    repo,
    missing:
      tries.includes(undefined) || Object.keys(missing).length === 0
        ? permissions
        : missing,
  });
}

/**
 * GitHub's answer when a token names a repository the installation does not
 * include: "There is at least one repository that does not exist or is not
 * accessible to the parent installation."
 */
const NO_REPOSITORY_ACCESS = /not accessible to the parent installation/i;

/** What GitHub says of a source's App: who it acts as, and where it is managed. */
type GithubAppProfile = {
  /** The login the App acts as, `<slug>[bot]`: the committer of every commit it makes. */
  login: string;
  /** The App's name on GitHub, as its pages show it. */
  name: string;
  /** The App's own page on GitHub. */
  htmlUrl: string | null;
  /** The App's permissions page on GitHub, where an administrator grants more. */
  settingsUrl: string;
  /** The installation's page, where a changed set of permissions is accepted. */
  installationUrl: string | null;
};

/** App profiles by credential, for a day: they do not change. */
const appProfiles = new LRUCacheManager<GithubAppProfile>({
  maxSize: 256,
  defaultTtl: 24 * 60 * 60_000,
});

/**
 * The GitHub login a source's App acts as, `<slug>[bot]`: the committer of
 * every commit the App makes, which GitHub signs. Null for a source without
 * an App.
 */
export async function githubAppLogin(source: {
  organizationId: string;
  githubAppConfigId: string | null;
}): Promise<string | null> {
  return (await githubAppProfile(source))?.login ?? null;
}

/** The source's App as GitHub describes it; null for a source without an App. */
export async function githubAppProfile(source: {
  organizationId: string;
  githubAppConfigId: string | null;
}): Promise<GithubAppProfile | null> {
  if (!source.githubAppConfigId) return null;
  const cached = appProfiles.get(source.githubAppConfigId);
  if (cached) return cached;
  const { definition, api, asApp } = await githubAppCaller({
    organizationId: source.organizationId,
    githubAppConfigId: source.githubAppConfigId,
  });
  const app = await asApp<{
    slug?: unknown;
    name?: unknown;
    html_url?: unknown;
    owner?: { login?: unknown; type?: unknown } | null;
  }>("/app");
  if (typeof app.slug !== "string" || !app.slug)
    throw new ApiError(502, "GitHub did not name the App");
  const web = githubSkillSourceFromApiUrl(api).webOrigin;
  const owner = typeof app.owner?.login === "string" ? app.owner.login : null;
  // A user's App is managed under the user's settings, an organization's
  // under the organization's.
  const settingsUrl =
    owner && app.owner?.type === "Organization"
      ? `${web}/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(app.slug)}/permissions`
      : `${web}/settings/apps/${encodeURIComponent(app.slug)}/permissions`;
  let installationUrl: string | null = null;
  if (definition.installationId) {
    const installation = await asApp<{ html_url?: unknown }>(
      `/app/installations/${encodeURIComponent(definition.installationId)}`,
    ).catch(() => null);
    installationUrl =
      typeof installation?.html_url === "string" ? installation.html_url : null;
  }
  const profile = {
    login: `${app.slug}[bot]`,
    name: typeof app.name === "string" && app.name ? app.name : app.slug,
    htmlUrl: typeof app.html_url === "string" ? app.html_url : null,
    settingsUrl,
    installationUrl,
  };
  appProfiles.set(source.githubAppConfigId, profile);
  return profile;
}

/**
 * The permissions the App's settings ask for now, as GitHub lists them
 * (`{ contents: "write", … }`), read each time: an administrator may just
 * have changed them. An installation holds a new one only once it accepts
 * the change. Null for a source without an App.
 */
export async function githubAppRequestedPermissions(source: {
  organizationId: string;
  githubAppConfigId: string | null;
}): Promise<Record<string, string> | null> {
  if (!source.githubAppConfigId) return null;
  const { asApp } = await githubAppCaller({
    organizationId: source.organizationId,
    githubAppConfigId: source.githubAppConfigId,
  });
  const app = await asApp<{ permissions?: unknown }>("/app");
  const permissions: Record<string, string> = {};
  if (typeof app.permissions === "object" && app.permissions !== null)
    for (const [name, access] of Object.entries(app.permissions))
      if (typeof access === "string") permissions[name] = access;
  return permissions;
}

/** Calls GitHub as the source's App itself, with its saved key. */
async function githubAppCaller(source: {
  organizationId: string;
  githubAppConfigId: string;
}) {
  const definition = await RuntimeCredentialDefinitionModel.findById({
    id: source.githubAppConfigId,
    organizationId: source.organizationId,
  });
  if (definition?.kind !== "github_app" || !definition.appId)
    throw new ApiError(404, "GitHub App credential not found");
  const appId = definition.appId;
  const privateKey = await RuntimeCredentialConnectionModel.resolveValue({
    organizationId: source.organizationId,
    credentialId: definition.key,
    scope: "organization",
  });
  if (!privateKey)
    throw new ApiError(400, "GitHub App credential has no private key");
  const api = (
    definition.githubUrl ?? GITHUB_DOT_COM_SOURCE.apiBaseUrl
  ).replace(/\/+$/, "");
  const asApp = <T>(path: `/app${string}`) =>
    fetchAsGithubApp<T>({ githubUrl: api, appId, privateKey, path });
  return { definition, api, asApp };
}

/** The GitLab host and token behind a source's GitLab token. */
export async function resolveOpenAppaGitlabAccess(source: {
  organizationId: string;
  gitlabTokenId: string;
}): Promise<GitAccess> {
  const access = await resolveGitCredentialAccess({
    organizationId: source.organizationId,
    credentialId: source.gitlabTokenId,
  });
  if (access.host.provider !== "gitlab")
    throw new ApiError(400, "The policy source's credential is not for GitLab");
  return access;
}

type OpenAppaGithubAccess = {
  token: string | undefined;
  /** API base, e.g. https://api.github.com or https://github.example.com/api/v3. */
  api: string;
  /** Web origin, e.g. https://github.com. */
  web: string;
};

// =============================================================================
// Repository includes: the policy repository's files appa.toml includes
// =============================================================================

/** The largest included file read, the same limit as the policy file's. */
const FILE_MAX_BYTES = 1024 * 1024;

/** The repository a policy source reads, and the credential it reads with. */
export type RepositorySource = {
  organizationId: string;
  repo: string;
  /** The policy file's path: include entries are relative to its folder. */
  path: string | null;
  githubPatId: string | null;
  githubAppConfigId: string | null;
  gitlabTokenId: string | null;
};

/** A root with its repository includes folded in, or why they could not be. */
export type ExpandedRoot = {
  content: string;
  errors: string[];
  /**
   * Each included file and the hash of the bytes folded in, in include order,
   * with the tools its `<prefix>__*` rules covered when it has one: a server
   * that gains a tool composes again.
   */
  included: Array<{ path: string; sha256: string; tools?: string[] }>;
  /** The repository's own batteries `content` includes, by the hash it spells. */
  batteries: RepositoryBatteries;
};

/** The battery folders of one commit, or why the policy cannot include them. */
type CommitBatteries = { batteries: RepositoryBatteries; errors: string[] };

const NO_BATTERIES: CommitBatteries = { batteries: new Map(), errors: [] };

/**
 * The bytes of the repository files a root includes. They are read at the
 * commit Git sync accepted and kept in memory by that commit: the bytes under
 * one commit never change, so a cached file is never stale, and nothing is
 * stored in the database.
 */
class OpenAppaRepositoryIncludes {
  /** File texts by blob id, which names the bytes themselves. */
  private readonly cache = new LRUCacheManager<string>({
    maxSize: 1024,
    maxBytes: 64 * 1024 * 1024,
    sizeOf: (text) => text.length,
    defaultTtl: 0,
  });
  /** The files directly in one folder at one commit, by name. */
  private readonly listings = new LRUCacheManager<Map<string, string>>({
    maxSize: 512,
    defaultTtl: 0,
  });
  /** The checked battery folders of one commit: its bytes fix the result. */
  private readonly checkedBatteries = new LRUCacheManager<CommitBatteries>({
    maxSize: 64,
    maxBytes: 64 * 1024 * 1024,
    sizeOf: ({ batteries }) =>
      [...batteries.values()]
        .flatMap((battery) => battery.files)
        .reduce((total, file) => total + file.text.length, 0),
    defaultTtl: 0,
  });
  /**
   * A read that failed, for a minute: every composition that cannot read the
   * repository is refused anyway, so it is not asked again on each call.
   */
  private readonly failures = new LRUCacheManager<string>({
    maxSize: 256,
    defaultTtl: 60_000,
  });
  /** The setup request's head commit, by repository and number, for a minute. */
  private readonly pendingSetups = new LRUCacheManager<string>({
    maxSize: 64,
    defaultTtl: 60_000,
  });

  /** Whether an `include` entry names a file in the policy repository. */
  isRepositoryFile(entry: string): boolean {
    return isRepositoryInclude(entry);
  }

  /** The root without its repository includes. */
  withoutFiles(content: string): string {
    return withoutRepositoryIncludes(content);
  }

  /**
   * Fold the repository files `content` includes into it. A file given in
   * `files` is used as given, which is how a preview checks a proposed file,
   * also a server's first one under `mcp/*.toml`; every other file, and the
   * repository's batteries, are read at the accepted commit.
   */
  async expand(params: {
    organizationId: string;
    content: string;
    files?: ReadonlyMap<string, string>;
    /** The servers' folder; the source's, or the default, unless given. */
    serverRulesFolder?: string;
  }): Promise<ExpandedRoot> {
    const paths = repositoryIncludePaths(params.content);
    const includesBatteries = includesRepositoryBatteries(params.content);
    if (paths.length === 0 && !includesBatteries)
      return {
        content: params.content,
        errors: [],
        included: [],
        batteries: new Map(),
      };
    const serverRulesFolder =
      params.serverRulesFolder ??
      (await serverRulesFolderFor(params.organizationId));
    const files = new Map(params.files ?? []);
    const missing = [...new Set(paths)].filter((path) => !files.has(path));
    let repository = NO_BATTERIES;
    if (missing.length > 0 || includesBatteries) {
      const { organizationId } = params;
      try {
        const [accepted, batteries] = await Promise.all([
          missing.length > 0
            ? this.readAccepted({ organizationId, paths: missing })
            : new Map<string, string>(),
          includesBatteries
            ? this.accepted(organizationId, REPOSITORY_BATTERIES_INCLUDE).then(
                (at) => this.readBatteries(at),
              )
            : NO_BATTERIES,
        ]);
        // A given file stays as given, also among every server's files.
        for (const [path, text] of accepted)
          if (!files.has(path)) files.set(path, text);
        repository = batteries;
      } catch (error) {
        if (error instanceof ApiError)
          return {
            content: params.content,
            errors: [error.message],
            included: [],
            batteries: new Map(),
          };
        throw error;
      }
    }
    return fold({
      content: params.content,
      files,
      repository,
      serverRulesFolder,
      serverTools: await serverToolsFor(
        params.organizationId,
        files,
        serverRulesFolder,
      ),
      batteryHelpers: await batteryHelpersFor({
        ...params,
        files,
        repository,
        serverRulesFolder,
      }),
    });
  }

  /**
   * Fold in the files and batteries of one commit: a path the commit does not
   * hold refuses the fold, rather than being read anywhere else.
   */
  async foldAt(params: {
    source: RepositorySource;
    commit: string;
    content: string;
    /** The servers' folder; the source's, or the default, unless given. */
    serverRulesFolder?: string;
  }): Promise<ExpandedRoot> {
    const { source, commit, content } = params;
    const { organizationId } = source;
    const serverRulesFolder =
      params.serverRulesFolder ?? (await serverRulesFolderFor(organizationId));
    const [files, repository] = await Promise.all([
      this.read({ source, commit, paths: repositoryIncludePaths(content) }),
      includesRepositoryBatteries(content)
        ? this.readBatteries({ source, commit })
        : NO_BATTERIES,
    ]);
    return fold({
      content,
      files,
      repository,
      serverRulesFolder,
      serverTools: await serverToolsFor(
        organizationId,
        files,
        serverRulesFolder,
      ),
      batteryHelpers: await batteryHelpersFor({
        organizationId,
        content,
        files,
        repository,
        serverRulesFolder,
      }),
    });
  }

  /** Files at the commit Git sync accepted; a path not there is left out. */
  async readAccepted(params: {
    organizationId: string;
    paths: readonly string[];
  }): Promise<Map<string, string>> {
    return this.read({
      ...(await this.accepted(params.organizationId, String(params.paths[0]))),
      paths: params.paths,
    });
  }

  /** The commit Git sync accepted, for the include `entry` that is read there. */
  private async accepted(
    organizationId: string,
    entry: string,
  ): Promise<{ source: RepositorySource; commit: string }> {
    const source = await OpenAppaGithubSyncModel.find(organizationId);
    // While a setup pull request carries the policy and its files to a
    // repository, nothing is accepted there yet: the files are read from
    // the request's commit, which holds what was accepted before, until the
    // merge accepts a commit.
    const commit =
      source?.repo &&
      (source.sourceCommit ??
        (source.setupPullRequestNumber
          ? await this.pendingSetupCommit({
              ...source,
              repo: source.repo,
              setupPullRequestNumber: source.setupPullRequestNumber,
            })
          : null));
    if (!source?.repo || !commit)
      throw new ApiError(
        409,
        `include: ${JSON.stringify(entry)} is read from the policy repository, and Git sync has accepted no repository commit. Connect Git sync, or remove the include.`,
      );
    return { source: { ...source, repo: source.repo }, commit };
  }

  /**
   * The commit a pending setup pull or merge request is read at: the one
   * Archestra opened it with, kept when the request was opened, while the
   * request is open or merged and not pulled yet. Whatever was pushed onto
   * the request's branch since is not read; a request closed unmerged, or
   * one whose commit is not kept, has none, and the last composition that
   * opened stays in force.
   */
  private async pendingSetupCommit(
    source: RepositorySource & { setupPullRequestNumber: number },
  ): Promise<string | null> {
    const number = source.setupPullRequestNumber;
    const gitlab = source.gitlabTokenId
      ? gitClient(
          await resolveOpenAppaGitlabAccess({
            organizationId: source.organizationId,
            gitlabTokenId: source.gitlabTokenId,
          }),
        )
      : null;
    const github = gitlab
      ? null
      : await resolveOpenAppaGithubAccess(source, { pull_requests: "read" });
    const key = setupCommitKey({
      organizationId: source.organizationId,
      host: gitlab ? "gitlab" : "github",
      api: gitlab ? gitlab.host.apiUrl : (github?.api ?? ""),
      repo: source.repo,
      number,
    });
    const cached = this.pendingSetups.get(key);
    if (cached !== undefined) return cached;
    const kept = await cacheManager.get<string>(key);
    if (typeof kept !== "string" || !/^[a-f0-9]{40}$/.test(kept)) return null;
    const state = gitlab
      ? await this.gitlabSetupState(gitlab, source.repo, number)
      : await this.githubSetupState(
          github as { token: string | null; api: string },
          source.repo,
          number,
        );
    if (state === "closed") return null;
    this.pendingSetups.set(key, kept);
    return kept;
  }

  private async githubSetupState(
    access: { token: string | null; api: string },
    repo: string,
    number: number,
  ): Promise<"open" | "merged" | "closed"> {
    const response = await githubFetch({
      url: `${access.api}/repos/${repo}/pulls/${number}`,
      token: access.token || undefined,
    });
    if (!response.ok)
      throw new ApiError(
        502,
        `GitHub returned HTTP ${response.status} for the setup pull request. Check repository access and App permissions.`,
      );
    const pull = (await response.json()) as {
      state?: string;
      merged?: boolean;
    };
    return pull.merged === true
      ? "merged"
      : pull.state === "open"
        ? "open"
        : "closed";
  }

  private async gitlabSetupState(
    client: ReturnType<typeof gitClient>,
    repo: string,
    number: number,
  ): Promise<"open" | "merged" | "closed"> {
    try {
      return (await client.gitlabMergeRequest(repo, number)).state;
    } catch (error) {
      if (error instanceof GitHostError)
        throw new ApiError(
          502,
          `GitLab returned HTTP ${error.status} for the setup merge request. Check project access and the token.`,
        );
      throw error;
    }
  }

  /**
   * Files at `commit` in the source's repository, by include entry; an entry
   * the commit holds no file for is left out, and `mcp/*.toml` reads every
   * server rules file there. Each folder is listed once per commit, and a
   * file's text is kept by its blob id: a commit that changed one server's
   * file reads that file alone.
   */
  async read(params: {
    source: RepositorySource;
    commit: string;
    paths: readonly string[];
  }): Promise<Map<string, string>> {
    const { source, commit } = params;
    return this.reading({ source, commit }, async (open) => {
      const listed = async (folder: string) => {
        // Keyed by the folder in the repository: entries relative to another
        // policy folder name other folders.
        const inRepository = repositoryPath(source, folder);
        const key = cacheKey(source, commit, inRepository);
        let names = this.listings.get(key);
        if (!names) {
          names = await (await open()).list(commit, inRepository);
          this.listings.set(key, names);
        }
        return names;
      };
      // Each file the entries name, by include entry, with its blob id.
      const wanted = new Map<string, string>();
      for (const entry of params.paths) {
        let glob: ReturnType<typeof parseIncludeGlob> = null;
        try {
          glob = parseIncludeGlob(entry);
        } catch {
          // The fold names the malformed entry; nothing to read for it.
          continue;
        }
        if (glob) {
          const names = await listed(glob.folder);
          const matched = [...names].filter(([name]) =>
            globFileNameMatches(glob.pattern, name),
          );
          if (matched.length > MAX_REPOSITORY_FILES)
            throw new ApiError(
              400,
              `${entry} names ${matched.length} files; at most ${MAX_REPOSITORY_FILES} repository files are read`,
            );
          for (const [name, blob] of matched)
            wanted.set(glob.folder ? `${glob.folder}/${name}` : name, blob);
          continue;
        }
        const slash = entry.lastIndexOf("/");
        const blob = (await listed(slash < 0 ? "" : entry.slice(0, slash))).get(
          entry.slice(slash + 1),
        );
        if (blob) wanted.set(entry, blob);
      }
      return this.texts({ source, commit, wanted, open });
    });
  }

  /**
   * The battery folders beside the policy file at `commit`, checked together,
   * or why the policy cannot include them. A commit without the folder has none.
   */
  async readBatteries(params: {
    source: RepositorySource;
    commit: string;
  }): Promise<CommitBatteries> {
    const { source, commit } = params;
    const key = cacheKey(
      source,
      commit,
      repositoryPath(source, REPOSITORY_BATTERIES_FOLDER),
    );
    const cached = this.checkedBatteries.get(key);
    if (cached) return cached;
    const read = await this.readBatteryFolders(params);
    // Loaded when used: the declarations fold repository files through here.
    const { packageContentHash } = await import("@/openappa/declarations");
    const checked =
      "errors" in read
        ? { batteries: new Map(), errors: read.errors }
        : await inspectBatteryFolders({
            folders: read.folders,
            hash: packageContentHash,
          });
    this.checkedBatteries.set(key, checked);
    return checked;
  }

  /** The files of each battery folder at `commit`, by folder name. */
  async readBatteryFolders(params: {
    source: RepositorySource;
    commit: string;
  }): Promise<
    { folders: Map<string, BatteryPackageFile[]> } | { errors: string[] }
  > {
    const { source, commit } = params;
    return this.reading(params, async (open) => {
      const { files, links } = await (
        await open()
      ).tree(commit, repositoryPath(source, REPOSITORY_BATTERIES_FOLDER));
      const folders = batteryFolders(files);
      const errors = batteryFolderErrors(folders, links);
      if (errors.length > 0) return { errors };
      const pathOf = (name: string, file: RepositoryTreeFile) =>
        `${REPOSITORY_BATTERIES_FOLDER}/${name}/${file.path}`;
      // GitLab lists no sizes, so there they count as the files are read.
      const budget = { bytes: REPOSITORY_BATTERIES_MAX_BYTES };
      const texts = await this.texts({
        source,
        commit,
        budget,
        wanted: new Map(
          [...folders].flatMap(([name, files]) =>
            files.map((file) => [pathOf(name, file), file.blob] as const),
          ),
        ),
        open,
      });
      if (budget.bytes < 0) return { errors: [batteriesSizeError()] };
      return {
        folders: new Map(
          [...folders].map(([name, files]) => [
            name,
            files.map((file) => ({
              path: file.path,
              text: texts.get(pathOf(name, file)) as string,
            })),
          ]),
        ),
      };
    });
  }

  /** The text of each wanted file, by path, kept by its blob id. */
  private async texts(params: {
    source: RepositorySource;
    commit: string;
    /** Each file's blob id, by its path beside the policy file. */
    wanted: ReadonlyMap<string, string>;
    open: () => Promise<RepositoryReader>;
    /** What the files may hold together. Once below zero, nothing more is read or returned. */
    budget?: { bytes: number };
  }): Promise<Map<string, string>> {
    const { source, commit, wanted } = params;
    const budget = params.budget ?? { bytes: Number.POSITIVE_INFINITY };
    const texts = new Map<string, string>();
    // One path for each blob: a file repeated at many paths is read once.
    const misses = new Map<string, string>();
    for (const [path, blob] of wanted) {
      const cached = this.cache.get(blobKey(source, blob));
      if (cached === undefined) misses.set(blob, path);
      else texts.set(blob, cached);
    }
    const missing = [...misses];
    const reader = missing.length > 0 ? await params.open() : null;
    let unread = budget.bytes;
    const settled = await mapWithConcurrency(missing, 8, async ([, path]) => {
      if (!reader || unread < 0) return null;
      const text = await reader.text(commit, repositoryPath(source, path));
      unread -= Buffer.byteLength(text ?? "");
      return text;
    });
    if (unread < 0) {
      budget.bytes = unread;
      return new Map();
    }
    for (const [index, result] of settled.entries()) {
      if (result.status === "rejected") throw result.reason;
      const [blob, path] = missing[index] as [string, string];
      // Listed at this commit, so a file that cannot be read is an error,
      // never a file to leave out.
      if (result.value === null)
        throw new ApiError(
          400,
          `${path} could not be read at ${commit.slice(0, 7)}: it is over the 1 MiB limit or no longer there`,
        );
      this.cache.set(blobKey(source, blob), result.value);
      texts.set(blob, result.value);
    }
    const files = new Map<string, string>();
    for (const [path, blob] of wanted) {
      const text = texts.get(blob) as string;
      budget.bytes -= Buffer.byteLength(text);
      files.set(path, text);
    }
    return files;
  }

  /** Read one commit with `run`, not asking again within a minute of a failure. */
  private async reading<T>(
    params: { source: RepositorySource; commit: string },
    run: (open: () => Promise<RepositoryReader>) => Promise<T>,
  ): Promise<T> {
    const failureKey = cacheKey(params.source, params.commit);
    const failed = this.failures.get(failureKey);
    if (failed !== undefined) throw new ApiError(502, failed);
    let reader: RepositoryReader | undefined;
    try {
      return await run(async () => {
        reader ??= await repositoryReader(params.source);
        return reader;
      });
    } catch (error) {
      if (error instanceof ApiError && error.statusCode >= 500)
        this.failures.set(failureKey, error.message);
      throw error;
    }
  }
}

/** Where an include entry sits in the repository: beside the policy file. */
export function repositoryPath(
  source: Pick<RepositorySource, "path">,
  entry: string,
): string {
  const slash = source.path?.lastIndexOf("/") ?? -1;
  if (slash <= 0) return entry;
  const folder = source.path?.slice(0, slash) ?? "";
  return entry ? `${folder}/${entry}` : folder;
}

export const openappaRepositoryIncludes = new OpenAppaRepositoryIncludes();

/**
 * The files setup writes, one per path: the first given at a path is kept,
 * so the policy, given first, wins over a transferred file at its path.
 */
export function firstFileAtEachPath<T extends { path: string }>(
  files: readonly T[],
): T[] {
  const kept = new Map<string, T>();
  for (const file of files) if (!kept.has(file.path)) kept.set(file.path, file);
  return [...kept.values()];
}

/**
 * The git blob id of the bundled template's example `appa.toml`: a repository
 * holding exactly that file is a fresh template copy, however it was made.
 */
export function templateExampleBlob(): string {
  const example =
    OPENAPPA_TEMPLATE.files.find((file) => file.path === "appa.toml")
      ?.content ?? "";
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(example)}\0`)
    .update(example)
    .digest("hex");
}

/**
 * The files a repository already holds that `content`'s include globs would
 * read beside the policy file at `policyPath`, and that setup does not write:
 * left there, they would join the policy after the merge without ever having
 * been in it, so setup removes them in the same commit, where the reviewer
 * sees them go and can keep any on the branch.
 */
/**
 * The one commit Archestra opened a setup pull or merge request with, kept
 * in the shared cache until the request is long merged: what a pending read
 * reads, whatever the request's branch holds later.
 */
export async function rememberSetupCommit(
  params: SetupRequest & { sha: string },
): Promise<void> {
  try {
    await cacheManager.set(
      setupCommitKey(params),
      params.sha,
      SETUP_COMMIT_TTL,
    );
  } catch (error) {
    // Without it the request's files are not read until the merge is
    // pulled, which is the safe side.
    logger.warn(
      { repo: params.repo, number: params.number, error },
      "OpenAPPA could not keep the setup request's commit",
    );
  }
}

/** A setup request: one organization's, on one host, by repository and number. */
type SetupRequest = {
  organizationId: string;
  host: "github" | "gitlab";
  /** The host's API origin: one GitHub Enterprise Server or GitLab from another. */
  api: string;
  repo: string;
  number: number;
};

function setupCommitKey(request: SetupRequest): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-setup-${createHash("sha256")
    .update(
      JSON.stringify([
        request.organizationId,
        request.host,
        request.api.replace(/\/+$/, "").toLowerCase(),
        request.repo.toLowerCase(),
        request.number,
      ]),
    )
    .digest("hex")}`;
}

/** Long past any review; a merge pulls the files from the accepted commit anyway. */
const SETUP_COMMIT_TTL = 90 * 24 * 60 * 60_000;

/** Whether the policy's include list has a glob over repository files. */
export function hasRepositoryIncludeGlob(content: string): boolean {
  return repositoryIncludePaths(content).some((entry) => {
    try {
      return parseIncludeGlob(entry) !== null;
    } catch {
      return false;
    }
  });
}

export function strayGlobMatches(params: {
  content: string;
  policyPath: string;
  /** Every blob path the repository holds at the commit setup writes over. */
  paths: Iterable<string>;
  /** The paths setup writes. */
  written: Iterable<string>;
}): string[] {
  const globs = repositoryIncludePaths(params.content).flatMap((entry) => {
    try {
      const glob = parseIncludeGlob(entry);
      return glob
        ? [
            {
              folder: repositoryPath({ path: params.policyPath }, glob.folder),
              pattern: glob.pattern,
            },
          ]
        : [];
    } catch {
      return [];
    }
  });
  if (globs.length === 0) return [];
  const written = new Set(params.written);
  const stray: string[] = [];
  for (const path of params.paths) {
    if (written.has(path)) continue;
    const slash = path.lastIndexOf("/");
    const folder = slash < 0 ? "" : path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (
      globs.some(
        (glob) =>
          glob.folder === folder && globFileNameMatches(glob.pattern, name),
      )
    )
      stray.push(path);
  }
  return stray.sort();
}

/** The self-service folder of the organization's source, or the default. */
async function serverRulesFolderFor(organizationId: string): Promise<string> {
  return serverRulesFolderOf(
    await OpenAppaGithubSyncModel.find(organizationId),
  );
}

async function fold(params: {
  content: string;
  files: ReadonlyMap<string, string>;
  repository: CommitBatteries;
  serverRulesFolder: string;
  serverTools?: ReadonlyMap<string, readonly string[]>;
  batteryHelpers?: ReadonlyMap<string, string>;
}): Promise<ExpandedRoot> {
  const { repository } = params;
  // Loaded when used: the declarations fold repository files through here.
  const { uploadedEntry } = await import("@/openappa/declarations");
  const { paths, covered, content, errors } = expandRepositoryIncludes({
    ...params,
    batteries: [...repository.batteries].map(([contentHash, { name }]) =>
      uploadedEntry({ name, contentHash }),
    ),
  });
  if (repository.errors.length > 0)
    return {
      content: params.content,
      errors: [...errors, ...repository.errors],
      included: [],
      batteries: new Map(),
    };
  return {
    content,
    errors,
    batteries: repository.batteries,
    included: paths.map((path) => {
      const tools = covered.get(path);
      return {
        path,
        sha256: repositoryFileHash(params.files.get(path) as string),
        ...(tools ? { tools } : {}),
      };
    }),
  };
}

/**
 * The annotators the batteries `content` includes declare, by name, when a
 * server file among `files` declares an annotator; nothing is read otherwise.
 */
async function batteryHelpersFor(params: {
  organizationId: string;
  content: string;
  files: ReadonlyMap<string, string>;
  repository: CommitBatteries;
  serverRulesFolder: string;
}): Promise<Map<string, string> | undefined> {
  if (!serverFilesDeclareAnnotators(params.files, params.serverRulesFolder))
    return undefined;
  // Loaded when used: the declarations fold repository files through here.
  const { openappaDeclarations } = await import("@/openappa/declarations");
  const helpers = await openappaDeclarations.batteryHelpers(params);
  for (const battery of params.repository.batteries.values())
    for (const name of declaredAnnotators(battery))
      helpers.set(name, battery.name);
  return helpers;
}

/**
 * The current tools of each server whose file has a `<prefix>__*` rule, by
 * prefix; nothing is read when no file has one.
 */
async function serverToolsFor(
  organizationId: string,
  files: ReadonlyMap<string, string>,
  serverRulesFolder: string,
): Promise<Map<string, string[]> | undefined> {
  const prefixes = serverCatchAllPrefixes(files, serverRulesFolder);
  if (prefixes.length === 0) return undefined;
  const tools = await ToolModel.getToolNamesByPrefixes({
    scopeCatalogIds:
      await InternalMcpCatalogModel.findIdsVisibleToOrganization(
        organizationId,
      ),
    prefixes,
    catalogIds: [],
  });
  const byPrefix = new Map<string, string[]>();
  for (const { name } of tools) {
    // A tool whose own name holds the separator belongs to a longer prefix.
    const server = parseFullToolName(name).serverName;
    if (server && prefixes.includes(server))
      byPrefix.set(server, [...(byPrefix.get(server) ?? []), name]);
  }
  return byPrefix;
}

/** One commit's key, or one folder's at that commit. */
function cacheKey(source: RepositorySource, commit: string, folder?: string) {
  return [source.organizationId, source.repo, commit, folder ?? "\u0001"].join(
    "\u0000",
  );
}

function blobKey(source: RepositorySource, blob: string) {
  return [source.organizationId, source.repo, blob].join("\u0000");
}

/** Reads one repository at a commit, with the source's credential. */
type RepositoryReader = {
  /** The files directly in `folder` ("" for the top), by name, with their blob ids. */
  list(commit: string, folder: string): Promise<Map<string, string>>;
  /** Everything below `folder`, by its path in it; nothing when the commit has no such folder. */
  tree(commit: string, folder: string): Promise<RepositoryTree>;
  /** One file's text; null when the commit has no such file. */
  text(commit: string, path: string): Promise<string | null>;
};

async function repositoryReader(
  source: RepositorySource,
): Promise<RepositoryReader> {
  if (source.gitlabTokenId) {
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: source.organizationId,
      gitlabTokenId: source.gitlabTokenId,
    });
    const client = gitClient(access);
    const assertReadable = onceEach(async (commit) => {
      const response = await client.request(
        `${client.repoApi(source.repo)}/repository/commits/${commit}`,
      );
      if (!response.ok) throw unreadableCommit("GitLab", response, commit);
    });
    const entries = (commit: string, folder: string, recursive: boolean) =>
      hostErrors(folder, async () => {
        const items: Array<{
          id?: string;
          name?: string;
          path?: string;
          type?: string;
          mode?: string;
        }> = [];
        let url: string | null =
          `${client.repoApi(source.repo)}/repository/tree?ref=${commit}&per_page=100&pagination=keyset${recursive ? "&recursive=true" : ""}${folder ? `&path=${encodeURIComponent(folder)}` : ""}`;
        for (let page = 0; url; page++) {
          if (page >= LISTING_PAGES)
            throw new ApiError(
              400,
              `${folder || "The repository's top folder"} holds too many files to read`,
            );
          const response = await client.request(url);
          // A folder the commit does not hold, or a project out of reach.
          if (response.status === 404) {
            await assertReadable(commit);
            return items;
          }
          if (!response.ok)
            throw new ApiError(
              502,
              `GitLab returned HTTP ${response.status} listing ${folder || "the policy repository"}. Check repository access.`,
            );
          items.push(...((await response.json()) as typeof items));
          url = nextPage(
            response.headers.get("link"),
            client.repoApi(source.repo),
          );
        }
        return items;
      });
    return {
      async list(commit, folder) {
        const names = new Map<string, string>();
        for (const item of await entries(commit, folder, false))
          if (item.type === "blob" && item.id && item.name)
            names.set(item.name, item.id);
        return names;
      },
      async tree(commit, folder) {
        const below = await entries(commit, folder, true);
        if (below.length === 0) {
          const { parent, name } = splitPath(folder);
          const entry = (await entries(commit, parent, false)).find(
            (item) => item.name === name,
          );
          if (entry) throw notAFolder(folder);
        }
        return repositoryTree(
          below.flatMap((item) =>
            item.path?.startsWith(`${folder}/`)
              ? [
                  {
                    ...item,
                    path: item.path.slice(folder.length + 1),
                    sha: item.id,
                  },
                ]
              : [],
          ),
        );
      },
      text: (commit, path) =>
        hostErrors(path, async () => {
          const bytes = await client.readFile({
            repo: source.repo,
            ref: commit,
            path,
            maxBytes: FILE_MAX_BYTES,
          });
          return bytes ? utf8(path, bytes) : null;
        }),
    };
  }
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    contents: "read",
  });
  const get = async (
    url: string,
    accept: "application/vnd.github+json" | "application/vnd.github.raw+json",
    what: string,
  ) => {
    try {
      return await githubFetch({ url, token: token || undefined, accept });
    } catch (err) {
      logger.warn({ err }, "OpenAPPA could not reach GitHub");
      throw new ApiError(502, `Could not reach GitHub to read ${what}`);
    }
  };
  const json = async (url: string, what: string): Promise<unknown> => {
    const response = await get(url, "application/vnd.github+json", what);
    if (response.status === 404) return null;
    if (!response.ok)
      throw new ApiError(
        502,
        `GitHub returned HTTP ${response.status} listing ${what}. Check repository access.`,
      );
    const bytes = await readResponseBodyWithLimit(response, LISTING_MAX_BYTES);
    if (!bytes)
      throw new ApiError(502, `GitHub's listing of ${what} is too large`);
    try {
      return JSON.parse(bytes.toString());
    } catch {
      throw new ApiError(502, `GitHub returned an invalid listing of ${what}`);
    }
  };
  const assertReadable = onceEach(async (commit) => {
    const response = await get(
      `${api}/repos/${source.repo}/git/commits/${commit}`,
      "application/vnd.github+json",
      "the policy repository",
    );
    if (response.ok) return;
    await checkGrantsAfterRefusal(token || undefined, response.status);
    throw unreadableCommit("GitHub", response, commit);
  });
  const entries = async (commit: string, folder: string) => {
    const what = folder || "the policy repository";
    const items = await json(
      `${api}/repos/${source.repo}/contents${folder ? `/${encodePath(folder)}` : ""}?ref=${commit}`,
      what,
    );
    // GitHub also answers 404 for a repository the token cannot see.
    if (items === null) await assertReadable(commit);
    // Absent, or a file, not a folder: it holds no include.
    if (!Array.isArray(items)) return [];
    // GitHub lists at most 1,000 entries of a folder, so a full page may
    // leave files out.
    if (items.length >= GITHUB_LISTING_LIMIT)
      throw new ApiError(
        400,
        `${what} holds ${GITHUB_LISTING_LIMIT} entries or more, more than GitHub lists at once`,
      );
    return items as Array<{ type?: string; name?: string; sha?: string }>;
  };
  return {
    async list(commit, folder) {
      const names = new Map<string, string>();
      for (const item of await entries(commit, folder))
        if (item.type === "file" && item.sha && item.name)
          names.set(item.name, item.sha);
      return names;
    },
    async tree(commit, folder) {
      const { parent, name } = splitPath(folder);
      const entry = (await entries(commit, parent)).find(
        (item) => item.name === name,
      );
      if (!entry) return { files: [], links: [] };
      if (entry.type !== "dir") throw notAFolder(folder);
      const tree = (await json(
        `${api}/repos/${source.repo}/git/trees/${entry.sha}?recursive=1`,
        folder,
      )) as { truncated?: boolean; tree?: HostTreeEntry[] } | null;
      if (!tree)
        throw new ApiError(
          502,
          `GitHub does not show ${folder}, which it lists. Check repository access.`,
        );
      if (tree.truncated)
        throw new ApiError(400, `${folder} holds too many files to read`);
      return repositoryTree(tree.tree ?? []);
    },
    async text(commit, path) {
      const response = await get(
        `${api}/repos/${source.repo}/contents/${encodePath(path)}?ref=${commit}`,
        "application/vnd.github.raw+json",
        path,
      );
      if (response.status === 404) return null;
      if (!response.ok)
        throw new ApiError(
          502,
          `GitHub returned HTTP ${response.status} for ${path}. Check repository access.`,
        );
      const bytes = await readResponseBodyWithLimit(response, FILE_MAX_BYTES);
      if (!bytes) throw new ApiError(400, `${path} exceeds the 1 MiB limit`);
      return utf8(path, bytes);
    },
  };
}

/** GitHub's most entries in one folder listing. */
const GITHUB_LISTING_LIMIT = 1000;

/** The most bytes one GitHub folder listing is read to, as other GitHub reads. */
const LISTING_MAX_BYTES = 2 * 1024 * 1024;

/** GitLab tree pages of 100 read for one folder. */
const LISTING_PAGES = 10;

/** One entry of a folder as both Git hosts list it. */
type HostTreeEntry = {
  path?: string;
  type?: string;
  mode?: string;
  sha?: string;
  /** GitHub alone gives it. */
  size?: number;
};

/**
 * A commit the host does not show at all. The hosts answer 404 for this as for
 * a missing folder, and read as "no such folder" it would drop what the policy
 * includes from there.
 */
function unreadableCommit(
  host: "GitHub" | "GitLab",
  response: Response,
  commit: string,
): ApiError {
  return new ApiError(
    502,
    `${host} returned HTTP ${response.status} for commit ${commit.slice(0, 7)} of the policy repository. Check repository access.`,
  );
}

/** `check`, asked at most once for each commit it passes. */
function onceEach(
  check: (commit: string) => Promise<void>,
): (commit: string) => Promise<void> {
  const passed = new Set<string>();
  return async (commit) => {
    if (passed.has(commit)) return;
    await check(commit);
    passed.add(commit);
  };
}

function notAFolder(path: string): ApiError {
  return new ApiError(
    400,
    `${path} is a Git submodule, a symbolic link or a file, and only a folder is read. Commit the folder itself there instead.`,
  );
}

function splitPath(path: string): { parent: string; name: string } {
  const slash = path.lastIndexOf("/");
  return {
    parent: slash < 0 ? "" : path.slice(0, slash),
    name: path.slice(slash + 1),
  };
}

/** Tell the regular files of a listing from its submodules and symbolic links. */
function repositoryTree(entries: readonly HostTreeEntry[]): RepositoryTree {
  const tree: RepositoryTree = { files: [], links: [] };
  for (const { path, type, mode, sha, size } of entries) {
    if (!path) continue;
    if (type === "commit") tree.links.push({ path, kind: "submodule" });
    else if (type === "blob" && mode === "120000")
      tree.links.push({ path, kind: "symlink" });
    else if (type === "blob" && sha) tree.files.push({ path, blob: sha, size });
  }
  return tree;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function utf8(path: string, bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiError(400, `${path} is not UTF-8 text`);
  }
  // PostgreSQL stores no NUL, so the file would pass here and fail when saved.
  if (text.includes("\u0000"))
    throw new ApiError(400, `${path} holds a NUL character, so it is not text`);
  return text;
}

/**
 * The `rel="next"` URL of a GitLab Link header, or null on the last page. The
 * token goes with the request, so only a page on the API's own origin is read.
 */
function nextPage(link: string | null, api: string): string | null {
  const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  if (!next) return null;
  let origin: string | null = null;
  try {
    origin = new URL(next).origin;
  } catch {
    origin = null;
  }
  if (origin !== new URL(api).origin)
    throw new ApiError(502, "GitLab named a next page on another host");
  return next;
}

/** A host client's failure as the API error the fold reports. */
async function hostErrors<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GitHostError)
      throw new ApiError(
        502,
        `Could not read ${what || "the policy repository"}: ${error.message}`,
      );
    throw error;
  }
}
