import { createHash, randomUUID } from "node:crypto";
import {
  BUILT_IN_AGENT_IDS,
  catalogToolPrefix,
  getGithubWebOrigin,
  gitHostFromUrl,
  isBuiltInCatalogId,
  parseFullToolName,
  TimeInMs,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import {
  type AllowedCacheKey,
  CacheKey,
  cacheManager,
  LRUCacheManager,
} from "@/cache-manager";
import config, {
  OPENAPPA_SELF_SERVICE_AUTO_MERGE_VARIABLE,
  OPENAPPA_SELF_SERVICE_VARIABLE,
} from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import { gitClient } from "@/git-hosts/git-access";
import logger from "@/logging";
import { RuntimeCredentialDefinitionModel } from "@/models";
import AgentModel from "@/models/agent";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import MemberModel from "@/models/member";
import OpenAppaBatteryPackageModel from "@/models/openappa-battery-package";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import { port } from "@/models/ports";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import RoleCompositionModel from "@/models/role-composition";
import UserModel from "@/models/user";
import {
  catalogToolPrefixes,
  openappaBatteriesService,
} from "@/openappa/batteries";
import { batteryRootChange } from "@/openappa/battery-root-change";
import { declaredCredentials } from "@/openappa/battery-target";
import {
  addedGrants,
  openappaDeclarations,
  type PolicyResolution,
} from "@/openappa/declarations";
import {
  ENVIRONMENT_POLICY_FILE,
  ENVIRONMENTS_BRANCH,
  ENVIRONMENTS_MOVE_BRANCH,
  ENVIRONMENTS_FOLDER,
  type EnvironmentFolderListing,
  type EnvironmentPath,
  environmentLevelScaffold,
  environmentManifests,
  environmentManifestText,
  environmentPathOf,
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENT_VALIDATIONS_FOLDER,
  isArchestraManifest,
  placedEnvironmentFolders,
  resolveEnvironmentFolders,
} from "@/openappa/environment-folders";
import {
  namespaceParts,
  reachedBy,
  serverAliases,
} from "@/openappa/environment-identities";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import {
  bundledBatteryName,
  environmentLevelErrors,
  levelBatteries,
} from "@/openappa/environment-levels";
import {
  carriedFolderFiles,
  type FolderCarryOver,
  folderCarryOverOf,
} from "@/openappa/folder-carry-over";
import { withoutServerGuardrails } from "@/openappa/level-carry-over";
import {
  asRecord,
  carriedPolicyText,
  carryOverOf,
  commentedOutServerFile,
  type GuardrailsDeletion,
  guardrailsDeletionOf,
  isCarryOverBranch,
  isPolicyChangeBranch,
  isServerRulesBranch,
  isServerRulesFile,
  isServerRulesFolder,
  parsePolicyToml,
  repositoryIncludePaths,
  requesterOf,
  SELF_SERVICE_INCLUDE_BRANCH,
  serverFileHoldsRules,
  serverRulesFolderOf,
  serverRulesInclude,
  serverRulesPath,
  serverRulesNamespace,
  withIncludeEntry,
  withoutRepositoryIncludes,
  withRequester,
  withServerGuardrailsCommentedOut,
  withServerGuardrailsRemoved,
  withServerGuardrailsRestored,
  withServerRulesPrefix,
} from "@/openappa/policy-text";
import { OPENAPPA_TEMPLATE } from "@/openappa/template.generated";
import {
  localValidationFolder,
  validationPlace,
} from "@/openappa/validation-environments";
import { readResponseBodyWithLimit } from "@/plugins/bounded-response";
import { CredentialAccess } from "@/services/credential-access";
import {
  defaultEnvironmentName,
  guardrailsPolicyService,
  type LevelReplacement,
  levelAccess,
} from "@/services/guardrails-policy";
import {
  checkGrantsAfterRefusal,
  githubFetch,
  githubJson,
  githubSetupRead,
  githubSourceFetch,
  githubSyncErrors,
  isEmptyGithubRepository,
  withGithubMessage,
} from "@/services/openappa-github";
import {
  catalogEnvironmentKeys,
  firstFileAtEachPath,
  githubAppLogin,
  githubAppPermissionGrants,
  githubAppProfile,
  githubAppRequestedPermissions,
  hasRepositoryIncludeGlob,
  MissingGithubPermission,
  openappaRepositoryIncludes,
  type RepositoryOverlay,
  type RepositorySource,
  rememberSetupCommit,
  repositoryPath,
  resolveOpenAppaGithubAccess,
  resolveOpenAppaGitlabAccess,
  strayGlobMatches,
  templateExampleBlob,
} from "@/services/openappa-github-access";
import { openappaGitlab } from "@/services/openappa-gitlab";
import {
  driftedTemplateFiles,
  forgetTemplateFilesState,
  getTemplateFilesState,
  maintainTemplateFiles,
  templateFilesApply,
} from "@/services/openappa-template-files";
import { ApiError } from "@/types";
import type {
  AppaGithubAppPermissions,
  AppaGithubSource,
  AppaPolicyCheck,
} from "@/types/openappa-github-sync";
import { mapWithConcurrency } from "@/utils/concurrency";

export async function getAppaGithubSync(organizationId: string) {
  const [row, suite] = await Promise.all([
    OpenAppaGithubSyncModel.find(organizationId),
    OpenAppaPolicyTestsModel.find(organizationId),
  ]);
  const validationDirectory = row?.repo ? (suite?.directory ?? "traces") : "";
  const { webUrl: githubWebUrl, provider } = await sourceWebOrigin({
    organizationId,
    githubAppConfigId: row?.githubAppConfigId ?? null,
    gitlabTokenId: row?.gitlabTokenId ?? null,
  });
  if (!row)
    return {
      enabled: enterpriseTier.isOpenappaActive(),
      source: null,
      selfService: selfServiceState(row),
      autoMerge: autoMergeState(row),
      hasPolicy: false,
      validationDirectory,
      githubWebUrl,
      provider,
    };
  // The accepted bytes never leave the database.
  const { content, ...source } = row;
  const stuck = row.repo
    ? await stuckMergeReasons({ organizationId, repo: row.repo })
    : {};
  // A pull request the App merges by itself asks nothing of anyone unless
  // something keeps it from merging.
  const mergeHeld = (pull: { number: number } | undefined) => {
    const reason = pull ? stuck[String(pull.number)] : undefined;
    return reason ? { mergeHeld: reason } : {};
  };
  const [templateFiles, environmentFolders, environmentsMove, check] =
    await Promise.all([
      row.repo ? getTemplateFilesState(organizationId) : undefined,
      row.repo
        ? port("environmentFolders").then((folders) =>
            folders.getEnvironmentFoldersState(organizationId),
          )
        : undefined,
      row.repo
        ? port("environmentsMove").then((move) =>
            move.getEnvironmentsMoveState(organizationId),
          )
        : undefined,
      policyCheckState(row),
    ]);
  // The rest of what the App merges by itself and could not: a moved
  // server's rules, a change a person asked for.
  const named = new Set(
    [environmentFolders?.pull, environmentsMove?.pull].flatMap((pull) =>
      pull ? [String(pull.number)] : [],
    ),
  );
  const heldMerges = Object.entries(stuck)
    .filter(([number]) => !named.has(number))
    .map(([number, reason]) => ({ number: Number(number), reason }))
    .sort((a, b) => a.number - b.number);
  return {
    enabled: enterpriseTier.isOpenappaActive(),
    source,
    selfService: {
      ...selfServiceState(row),
      ...(await leftoverRule(row)),
    },
    autoMerge: autoMergeState(row),
    hasPolicy: content !== null,
    validationDirectory,
    githubWebUrl,
    provider,
    ...(templateFiles ? { templateFiles } : {}),
    ...(environmentFolders
      ? {
          environmentFolders: {
            ...environmentFolders,
            ...mergeHeld(environmentFolders.pull),
          },
        }
      : {}),
    ...(environmentsMove
      ? {
          environmentsMove: {
            ...environmentsMove,
            autoMerge: autoMergeActive(row),
            ...mergeHeld(environmentsMove.pull),
          },
        }
      : {}),
    ...(check ? { check } : {}),
    ...(heldMerges.length > 0 ? { heldMerges } : {}),
  };
}

/**
 * The policy check as the settings show it: posted on every pull request of
 * a GitHub App source, or refused by GitHub for a permission the App lacks,
 * which the last round of checks recorded.
 */
async function policyCheckState(
  row: SyncRow,
): Promise<AppaPolicyCheck | undefined> {
  if (!row.repo || !row.interval) return undefined;
  const name = POLICY_CHECK_NAME;
  if (!row.githubAppConfigId) return { name, state: "none" };
  const refused = await cacheManager
    .get<{ reason?: string } | true>(
      refusedChecksKey(row.organizationId, row.repo),
    )
    .catch(() => undefined);
  if (!refused) return { name, state: "posted" };
  return {
    name,
    state: "refused",
    ...(typeof refused === "object" && refused.reason
      ? { detail: refused.reason }
      : {}),
  };
}

type SyncRow = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
>;

/**
 * Whether each MCP server's editors change its own rules through pull
 * requests, and what decides it: ARCHESTRA_OPENAPPA_SELF_SERVICE while it is
 * set, else the setting saved with the source. Off by default.
 */
function selfServiceState(
  row: Pick<SyncRow, "selfService" | "selfServiceDirectory"> | null,
): {
  enabled: boolean;
  setting: boolean;
  directory: string;
  environment?: { variable: string; value: "enabled" | "disabled" };
  /** Off, a branch rule that still requires the check; see `leftoverRule`. */
  leftoverRule?: LeftoverRule;
} {
  const value = config.openappa.selfService;
  const setting = row?.selfService ?? false;
  return {
    enabled: value ? value === "enabled" : setting,
    setting,
    directory: serverRulesFolderOf(row),
    ...(value
      ? { environment: { variable: OPENAPPA_SELF_SERVICE_VARIABLE, value } }
      : {}),
  };
}

/**
 * Whether the GitHub App merges each pull request Archestra opens for a
 * policy change once its checks pass, and what decides it:
 * ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE while it is set, else the
 * setting saved with the source. Off by default.
 */
function autoMergeState(row: Pick<SyncRow, "selfServiceAutoMerge"> | null) {
  const value = config.openappa.selfServiceAutoMerge;
  const setting = row?.selfServiceAutoMerge ?? false;
  return {
    enabled: value ? value === "enabled" : setting,
    setting,
    ...(value
      ? {
          environment: {
            variable: OPENAPPA_SELF_SERVICE_AUTO_MERGE_VARIABLE,
            value,
          },
        }
      : {}),
  };
}

/**
 * Whether self-service is in force on a source: on, and a GitHub App
 * source that syncs, since the policy check is the App's and the branch
 * ruleset requires it from the App. A token or a GitLab source never gets
 * them.
 */
export function selfServiceActive(row: SyncRow | null): row is SyncRow & {
  interval: NonNullable<SyncRow["interval"]>;
  repo: string;
  path: string;
  githubAppConfigId: string;
} {
  return (
    !!row?.interval &&
    !!row.repo &&
    !!row.path &&
    !!row.githubAppConfigId &&
    selfServiceState(row).enabled
  );
}

/**
 * Whether the GitHub App merges each pull request Archestra opens for a
 * policy change (the APPA Keeper's, Settings', and a server's self-served
 * rules) once its checks pass: on, for a GitHub App source that syncs. The
 * App posts the policy check and merges, so a token or a GitLab source never
 * gets it.
 */
export function autoMergeActive(row: AutoMergeSource | null): boolean {
  return autoMergeEligible(row) && autoMergeState(row).enabled;
}

type AutoMergeSource = Pick<
  SyncRow,
  "interval" | "repo" | "path" | "githubAppConfigId" | "selfServiceAutoMerge"
>;

/** A GitHub App source that syncs: the only kind the App merges for. */
function autoMergeEligible(row: AutoMergeSource | null): boolean {
  return !!row?.interval && !!row.repo && !!row.path && !!row.githubAppConfigId;
}

/** What the MCP registry asks: whether its servers' editors may change their rules now. */
export async function getAppaSelfService(organizationId: string) {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  return {
    enabled:
      enterpriseTier.isOpenappaActive() &&
      selfServiceActive(row) &&
      !!row?.sourceCommit,
  };
}

/**
 * The same for one member, with the environments their own grants keep them
 * out of: self-service is on for every environment at once, and each
 * environment's own access decides who reads and changes its servers' rules.
 */
export async function getAppaSelfServiceFor(params: {
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  const { enabled } = await getAppaSelfService(organizationId);
  if (!enabled) return { enabled, closedEnvironments: [] };
  const ids = (await EnvironmentModel.listForOrganization(organizationId)).map(
    (environment) => environment.id,
  );
  const access = await levelAccess({
    organizationId,
    userId,
    environmentIds: ids,
  });
  return {
    enabled,
    closedEnvironments: ids.filter(
      (id) => !access.readable(environmentKey(id)),
    ),
  };
}

export async function configureAppaGithubSync(params: {
  organizationId: string;
  userId: string;
  source: AppaGithubSource;
}) {
  assertEnabled();
  const current = await OpenAppaGithubSyncModel.find(params.organizationId);
  await saveSource({
    ...params,
    // Editing the same repository keeps waiting on its setup pull request;
    // dropping it would pull the template's policy before the merge.
    source:
      current?.repo === params.source.repo && current.setupPullRequestNumber
        ? {
            ...params.source,
            setupPullRequestNumber: current.setupPullRequestNumber,
          }
        : params.source,
  });
  await OpenAppaGithubSyncModel.enqueue(params.organizationId);
  return getAppaGithubSync(params.organizationId);
}

/**
 * Make an existing repository's policy file the organization's policy source
 * and pull it before answering, so the caller learns at once whether the
 * repository, file and credential work. A first pull that fails leaves the
 * sync stopped and the current policy in force.
 */
export async function connectAppaGithubRepository(params: {
  organizationId: string;
  userId: string;
  source: AppaGithubSource;
  /** Switch a running sync to this repository instead of refusing. */
  replace?: boolean;
}) {
  assertEnabled();
  if (
    !params.replace &&
    (await OpenAppaGithubSyncModel.find(params.organizationId))?.interval
  )
    throw new ApiError(
      409,
      "Stop the current Git sync before connecting another repository",
    );
  const before = await saveSource({ ...params, deferKeeperShare: true });
  await syncAppaGithubPolicy(params.organizationId);
  const row = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (row?.lastSyncError) {
    await OpenAppaGithubSyncModel.setInterval(params.organizationId, null);
    throw new ApiError(
      400,
      `Could not connect ${params.source.repo}: ${row.lastSyncError} The current policy is unchanged.`,
    );
  }
  await shareKeeperOnceInForce(params.organizationId, before);
  return getAppaGithubSync(params.organizationId);
}

/** Seed a private policy repository, falling back to a PR when rules block the commit. */
export async function createAppaGithubRepository(params: {
  organizationId: string;
  userId: string;
  owner: string;
  name: string;
  githubAppConfigId?: string;
  gitlabTokenId?: string;
  interval: AppaGithubSource["interval"];
  existing?: boolean;
  ref?: string | null;
  path?: string;
  validationDirectory?: string;
  replace?: boolean;
  selfService?: boolean;
  selfServiceDirectory?: string;
  selfServiceAutoMerge?: boolean;
}) {
  assertEnabled();
  if (
    !params.replace &&
    (await OpenAppaGithubSyncModel.find(params.organizationId))?.interval
  )
    throw new ApiError(
      409,
      "Stop the current Git sync before creating a repository",
    );
  const selfService = params.selfService ?? false;
  const selfServiceDirectory = params.selfServiceDirectory ?? "mcp";
  // Auto-merge takes the GitHub App, which merges; off unless asked for.
  const selfServiceAutoMerge =
    !!params.githubAppConfigId && (params.selfServiceAutoMerge ?? false);
  if (selfService) checkSelfServiceDirectory(selfServiceDirectory, params);
  if (
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "credential",
      "read",
    ))
  )
    throw new ApiError(403, "You do not have access to GitHub credentials");
  if (params.gitlabTokenId)
    return createAppaGitlabProject({
      ...params,
      gitlabTokenId: params.gitlabTokenId,
    });
  if (!params.githubAppConfigId)
    throw new ApiError(400, "Choose a GitHub App or a GitLab token");
  const githubAppConfigId = params.githubAppConfigId;
  // A rule on the branch left behind refuses the move before anything is
  // created on GitHub; the save checks again with the branch resolved.
  await beforeSourceChange(params.organizationId, {
    repo: `${params.owner}/${params.name}`,
    ref: params.ref ?? null,
    githubAppConfigId,
  });
  // The installation-wide token: the repository does not exist yet.
  const { token: appToken, api } = await resolveOpenAppaGithubAccess({
    organizationId: params.organizationId,
    githubPatId: null,
    githubAppConfigId,
  });
  const token = appToken as string;
  const policy = await guardrailsPolicyService.get(params.organizationId);
  // A repository setup starts gets the servers' folder included from the
  // first commit, so no later pull request has to add the line.
  const seed =
    selfService && params.githubAppConfigId
      ? await withServerRulesInclude(policy.content, selfServiceDirectory)
      : policy.content;
  if (Buffer.byteLength(seed) > 1024 * 1024)
    throw new ApiError(
      400,
      "The current policy exceeds the 1 MiB Git sync limit",
    );
  // A policy kept elsewhere than appa.toml on the default branch is never a fresh copy.
  const validationDirectory =
    params.validationDirectory ?? VALIDATION_DIRECTORY;
  // Everything the policy reads from its repository is read before anything
  // is written, so a transfer that cannot be complete creates nothing. The
  // seed's include list decides, so a servers' folder the seed starts
  // including comes along with the files already in it.
  const transfer = await collectSetupTransfer({
    organizationId: params.organizationId,
    seed,
    current: policy.content,
    servers: selfService ? selfServiceDirectory : undefined,
  });
  // As a repository that holds no environment's folder yet takes them.
  const fresh = placedTransfer(transfer, {
    path: "appa.toml",
    validationDirectory,
  });

  let created: {
    full_name?: string;
    default_branch?: string;
    private?: boolean;
  };
  const repo = `${params.owner}/${params.name}`;
  let setupPullRequestNumber: number | undefined;
  let setupCommit: string | undefined;
  let seededEmpty = false;
  const custom =
    params.existing &&
    (!!params.ref ||
      (!!params.path && params.path !== "appa.toml") ||
      validationDirectory !== VALIDATION_DIRECTORY);
  if (
    params.existing &&
    !custom &&
    (await isEmptyGithubRepository({ api, repo, token }))
  ) {
    // Where the template is out of reach (GitHub Enterprise Server), the admin
    // creates an empty repository and setup writes the template into it.
    const seeded = await seedEmptyRepository({
      api,
      repo,
      token,
      policy: seed,
      transferred: fresh.files,
      carried: fresh.carried,
    });
    created = { full_name: repo, default_branch: seeded.branch, private: true };
    setupPullRequestNumber = seeded.setupPullRequestNumber;
    setupCommit = seeded.setupCommit;
    seededEmpty = true;
  } else if (params.existing) {
    const notTemplate = new ApiError(400, "Not a template copy");
    try {
      if (custom) throw notTemplate;
      created = await recoverPristineTemplateRepository({
        api,
        repo,
        token,
        error: notTemplate,
      });
    } catch (error) {
      if (error !== notTemplate) throw error;
      // A repository that already holds a policy keeps it until the pull
      // request that carries the current policy and its files is merged.
      return proposeSetupPullRequest({
        organizationId: params.organizationId,
        userId: params.userId,
        api,
        repo,
        token,
        ref: params.ref ?? null,
        path: params.path ?? "appa.toml",
        seed,
        transfer,
        policy,
        source: {
          interval: params.interval,
          githubAppConfigId,
          // Kept even before the folder exists: validations run once it does.
          validationDirectory,
          selfService,
          selfServiceDirectory,
          selfServiceAutoMerge,
        },
      });
    }
  } else {
    try {
      created = await githubJson({
        url: `${api}/repos/${TEMPLATE_REPO}/generate`,
        token,
        method: "POST",
        body: {
          owner: params.owner,
          name: params.name,
          private: true,
          include_all_branches: false,
        },
        errors: withGithubMessage(
          (status) =>
            new ApiError(
              status === 422 ? 409 : 502,
              status === 422
                ? `GitHub rejected ${repo} (HTTP 422). If this is a new repository from an earlier attempt, retry setup after the App can access it. Otherwise choose a different name.`
                : status === 404
                  ? `GitHub could not create a repository under ${params.owner} (HTTP 404). Check that the selected App is installed on that exact account with All repositories access and the required permissions.`
                  : `GitHub returned HTTP ${status} while creating ${repo}. Check the App installation and permissions.`,
            ),
        ),
      });
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode !== 409) throw error;
      created = await recoverPristineTemplateRepository({
        api,
        repo,
        token,
        error,
      });
    }
  }
  if (
    created.full_name?.toLowerCase() !== repo.toLowerCase() ||
    !created.default_branch ||
    !/^[^\p{Cc}\s~^:?*[\\]+$/u.test(created.default_branch)
  )
    throw new ApiError(502, "GitHub returned an unexpected repository");
  if (!seededEmpty)
    try {
      const base = `${api}/repos/${repo}`;
      const branch = created.default_branch;
      const parent = await branchHead({ base, token, branch, setup: true });
      // A copy made from an older template gets the current files too, so
      // its checks work from the first pull request.
      const files = firstFileAtEachPath([
        { path: "appa.toml", content: seed },
        ...fresh.files,
        ...(templateFilesApply({ path: "appa.toml", validationDirectory })
          ? await driftedTemplateFiles((path) =>
              githubFileAt({ base, token, commit: parent, path }),
            )
          : []),
      ]);
      // The template's own example is replaced in one commit with the current
      // policy and what it reads beside it; identical bytes need no commit.
      // A copy that already holds files the policy's globs would read, and
      // that were never in the policy, loses them in the same commit.
      const outcome = await commitSetupFiles({
        base,
        token,
        branch,
        parent,
        files,
        remove: await regularStrayFilesToRemove({
          base,
          token,
          commit: parent,
          content: seed,
          policyPath: "appa.toml",
          files,
        }),
        message: await setupMessage(params.userId),
        pull: {
          title: SETUP_TITLE,
          body: setupPullBody(fresh.carried, false, "github"),
        },
        direct: true,
      });
      setupPullRequestNumber = outcome.setupPullRequestNumber;
      setupCommit = outcome.setupCommit;
    } catch (error) {
      if (error instanceof ApiError)
        throw new ApiError(
          error.statusCode,
          `Repository ${repo} exists, but its initial policy setup failed: ${error.message}`,
        );
      throw error;
    }
  if (
    (await guardrailsPolicyService.get(params.organizationId)).revision !==
    policy.revision
  )
    throw new ApiError(
      409,
      `The policy changed while creating ${repo}. Review the repository and connect it manually.`,
    );
  const source = {
    repo,
    ref: created.default_branch,
    path: "appa.toml",
    interval: params.interval,
    githubPatId: null,
    githubAppConfigId,
    gitlabTokenId: null,
    // The template ships this folder, so validations work without a setup step.
    validationDirectory,
    setupPullRequestNumber,
    selfService,
    selfServiceDirectory,
    selfServiceAutoMerge,
  };
  await beforeSourceChange(params.organizationId, source);
  await saveAndShareKeeper(params.organizationId, source);
  if (setupPullRequestNumber && setupCommit)
    await rememberSetupCommit({
      organizationId: params.organizationId,
      host: "github",
      api,
      repo,
      number: setupPullRequestNumber,
      sha: setupCommit,
    });
  await syncAppaGithubPolicy(params.organizationId);
  return getAppaGithubSync(params.organizationId);
}

/**
 * An existing repository that already holds a policy at `path`: the current
 * policy and what it reads beside it go in as a pull request against the
 * branch, so the repository's own policy is replaced only by a merge, and the
 * current one stays in force until then. The merging user combines the two
 * where they want both. A repository whose files already match connects
 * without a pull request.
 */
async function proposeSetupPullRequest(params: {
  organizationId: string;
  userId: string;
  api: string;
  repo: string;
  token: string;
  ref: string | null;
  path: string;
  seed: string;
  transfer: SetupTransfer;
  policy: { revision: number };
  source: Pick<
    AppaGithubSource,
    | "interval"
    | "githubAppConfigId"
    | "validationDirectory"
    | "selfService"
    | "selfServiceDirectory"
    | "selfServiceAutoMerge"
  >;
}) {
  const { api, repo, token, path } = params;
  const base = `${api}/repos/${repo}`;
  let setupPullRequestNumber: number | undefined;
  let setupCommit: string | undefined;
  let branch = params.ref;
  try {
    branch ??= await defaultBranch({ token, base });
    const parent = await branchHead({ base, token, branch });
    const validationDirectory =
      params.source.validationDirectory ?? VALIDATION_DIRECTORY;
    // The files beside the policy that this version ships, where the
    // repository lacks them or holds older ones: the pull request that brings
    // the policy brings its checks too, so they pass from the first review.
    const placed = placedTransfer(
      params.transfer,
      { path, validationDirectory },
      // The folders the repository has for these environments already.
      params.transfer.environments
        ? await openappaRepositoryIncludes.environmentFolders({
            source: {
              organizationId: params.organizationId,
              repo,
              path,
              githubPatId: null,
              githubAppConfigId: params.source.githubAppConfigId ?? null,
              gitlabTokenId: null,
            },
            commit: parent,
          })
        : [],
    );
    const files = firstFileAtEachPath([
      { path, content: params.seed },
      ...placed.files,
      ...(templateFilesApply({ path, validationDirectory })
        ? await driftedTemplateFiles((file) =>
            githubFileAt({ base, token, commit: parent, path: file }),
          )
        : []),
    ]);
    const outcome = await commitSetupFiles({
      base,
      token,
      branch,
      parent,
      files,
      // Files the repository holds that the policy's globs would read, and
      // that were never in the policy, go in the same commit.
      remove: await regularStrayFilesToRemove({
        base,
        token,
        commit: parent,
        content: params.seed,
        policyPath: path,
        files,
      }),
      message: await setupMessage(params.userId),
      pull: {
        title: SETUP_TITLE,
        body: setupPullBody(placed.carried, true, "github"),
      },
      direct: false,
    });
    setupPullRequestNumber = outcome.setupPullRequestNumber;
    setupCommit = outcome.setupCommit;
  } catch (error) {
    if (error instanceof ApiError)
      throw new ApiError(
        error.statusCode,
        `Repository ${repo} holds a policy, but the pull request carrying the current one failed: ${error.message}`,
      );
    throw error;
  }
  if (
    (await guardrailsPolicyService.get(params.organizationId)).revision !==
    params.policy.revision
  )
    throw new ApiError(
      409,
      `The policy changed while proposing it to ${repo}. Review the repository and connect it manually.`,
    );
  const source = {
    ...params.source,
    repo,
    // A pull request merges into the branch it was opened against: the
    // source follows that branch, not a default that may move meanwhile.
    ref: setupPullRequestNumber ? branch : params.ref,
    path,
    githubPatId: null,
    gitlabTokenId: null,
    setupPullRequestNumber,
  };
  await beforeSourceChange(params.organizationId, source);
  const before = await saveAndShareKeeper(params.organizationId, source, {
    deferShare: true,
  });
  if (setupPullRequestNumber && setupCommit)
    await rememberSetupCommit({
      organizationId: params.organizationId,
      host: "github",
      api,
      repo,
      number: setupPullRequestNumber,
      sha: setupCommit,
    });
  await syncAppaGithubPolicy(params.organizationId);
  const row = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (row?.lastSyncError) {
    await OpenAppaGithubSyncModel.setInterval(params.organizationId, null);
    throw new ApiError(
      400,
      `Could not connect ${repo}: ${row.lastSyncError} The current policy is unchanged.`,
    );
  }
  await shareKeeperOnceInForce(params.organizationId, before);
  return getAppaGithubSync(params.organizationId);
}

/**
 * The GitLab side of creating a policy repository: a new private project (or
 * an existing empty one) seeded from the bundled template, or an existing
 * project that already holds a policy, proposed the current one as a merge
 * request.
 */
async function createAppaGitlabProject(params: {
  organizationId: string;
  userId: string;
  owner: string;
  name: string;
  gitlabTokenId: string;
  interval: AppaGithubSource["interval"];
  existing?: boolean;
  ref?: string | null;
  path?: string;
  validationDirectory?: string;
  replace?: boolean;
}) {
  // A GitLab project in a GitHub App's place posts no check: a rule on the
  // branch left behind refuses the move before the project is created.
  await beforeSourceChange(params.organizationId, {
    repo: params.owner ? `${params.owner}/${params.name}` : params.name,
    ref: params.ref ?? null,
  });
  const access = await resolveOpenAppaGitlabAccess({
    organizationId: params.organizationId,
    gitlabTokenId: params.gitlabTokenId,
  });
  const policy = await guardrailsPolicyService.get(params.organizationId);
  if (Buffer.byteLength(policy.content) > 1024 * 1024)
    throw new ApiError(400, "The current policy exceeds the 1 MiB sync limit");
  const validationDirectory =
    params.validationDirectory ?? VALIDATION_DIRECTORY;
  const transfer = await collectSetupTransfer({
    organizationId: params.organizationId,
    seed: policy.content,
    current: policy.content,
  });
  const repo = params.owner ? `${params.owner}/${params.name}` : params.name;
  let seeded: {
    repo: string;
    branch: string | null;
    path?: string;
    setupPullRequestNumber?: number;
    setupCommit?: string;
  };
  // A project with a policy of its own is connected as a source: a first
  // pull that fails leaves the sync stopped, as connecting does.
  let holdsPolicy = false;
  if (params.existing) {
    const status = await openappaGitlab.repositoryStatus({
      access,
      repo,
      ref: params.ref ?? undefined,
      path: params.path ?? "appa.toml",
      validationDirectory,
    });
    if (status.status !== "empty") {
      // A project that already holds a policy keeps it until the merge
      // request that carries the current policy and its files is merged.
      holdsPolicy = true;
      const path = params.path ?? "appa.toml";
      // The files beside the policy that this version ships, where the
      // project lacks them or holds older ones, go with the proposal.
      const client = gitClient(access);
      const branch =
        params.ref ?? (await openappaGitlab.defaultBranch({ access, repo }));
      const placed = placedTransfer(
        transfer,
        { path, validationDirectory },
        // The folders the project has for these environments already.
        transfer.environments
          ? await openappaRepositoryIncludes.environmentFolders({
              source: {
                organizationId: params.organizationId,
                repo,
                path,
                githubPatId: null,
                githubAppConfigId: null,
                gitlabTokenId: params.gitlabTokenId,
              },
              commit: await openappaGitlab.branchCommit({
                access,
                repo,
                branch,
              }),
            })
          : [],
      );
      const proposed = await openappaGitlab.proposeSetup({
        access,
        repo,
        ref: params.ref ?? null,
        policyPath: path,
        content: policy.content,
        files: [
          { path, content: policy.content },
          ...placed.files,
          ...(templateFilesApply({ path, validationDirectory })
            ? await driftedTemplateFiles(async (file) => {
                const bytes = await client.readFile({
                  repo,
                  ref: branch,
                  path: file,
                  maxBytes: 256 * 1024,
                });
                return bytes ? bytes.toString("utf8") : null;
              })
            : []),
        ],
        title: "Seed current OpenAPPA policy",
        summary: setupPullBody(placed.carried, true, "gitlab"),
      });
      seeded = {
        repo,
        // A merge request merges into the branch it was opened against.
        branch: proposed ? proposed.branch : (params.ref ?? null),
        path,
        setupPullRequestNumber: proposed?.iid,
        setupCommit: proposed?.sha,
      };
    } else
      seeded = {
        repo,
        ...(await openappaGitlab.seedExisting({
          access,
          repo,
          policy: policy.content,
          transferred: placedTransfer(transfer, {
            path: "appa.toml",
            validationDirectory,
          }).files,
        })),
      };
  } else {
    seeded = await openappaGitlab.createProject({
      access,
      namespace: params.owner || null,
      name: params.name,
      policy: policy.content,
      transferred: placedTransfer(transfer, {
        path: "appa.toml",
        validationDirectory,
      }).files,
    });
  }
  if (
    (await guardrailsPolicyService.get(params.organizationId)).revision !==
    policy.revision
  )
    throw new ApiError(
      409,
      `The policy changed while creating ${seeded.repo}. Review the project and connect it manually.`,
    );
  const source = {
    repo: seeded.repo,
    ref: seeded.branch,
    path: seeded.path ?? "appa.toml",
    interval: params.interval,
    githubPatId: null,
    githubAppConfigId: null,
    gitlabTokenId: params.gitlabTokenId,
    validationDirectory,
    setupPullRequestNumber: seeded.setupPullRequestNumber,
    // A GitLab project never gets the App's check or ruleset.
    selfService: false,
    selfServiceAutoMerge: false,
  };
  await beforeSourceChange(params.organizationId, source);
  await saveAndShareKeeper(params.organizationId, source);
  if (seeded.setupPullRequestNumber && seeded.setupCommit)
    await rememberSetupCommit({
      organizationId: params.organizationId,
      host: "gitlab",
      api: access.host.apiUrl,
      repo: seeded.repo,
      number: seeded.setupPullRequestNumber,
      sha: seeded.setupCommit,
    });
  await syncAppaGithubPolicy(params.organizationId);
  const row = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (holdsPolicy && row?.lastSyncError) {
    await OpenAppaGithubSyncModel.setInterval(params.organizationId, null);
    throw new ApiError(
      400,
      `Could not connect ${repo}: ${row.lastSyncError} The current policy is unchanged.`,
    );
  }
  return getAppaGithubSync(params.organizationId);
}

export async function updateAppaGithubSync(params: {
  organizationId: string;
  action:
    | "sync"
    | "disconnect"
    | "schedule"
    | "self_service"
    | "self_service_auto_merge";
  interval?: AppaGithubSource["interval"];
  enabled?: boolean;
  /** The self-service folder to switch on with; the saved one unless set. */
  directory?: string;
}) {
  assertEnabled();
  const row = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (!row || row.interval === null)
    throw new ApiError(409, "Connect a GitHub source first");
  if (params.action === "self_service") {
    await setSelfService({
      organizationId: params.organizationId,
      row,
      enabled: params.enabled === true,
      directory: params.directory,
    });
    // The servers' files apply only under self-service: a pull now reads
    // the repository the way the setting asks, not at the next check.
    await OpenAppaGithubSyncModel.enqueue(params.organizationId);
    return getAppaGithubSync(params.organizationId);
  }
  if (params.action === "self_service_auto_merge") {
    await setSelfServiceAutoMerge({
      organizationId: params.organizationId,
      row,
      enabled: params.enabled === true,
    });
    await OpenAppaGithubSyncModel.enqueue(params.organizationId);
    return getAppaGithubSync(params.organizationId);
  }
  if (params.action === "sync")
    await syncAppaGithubPolicy(params.organizationId);
  else {
    // A stopped sync posts no check: a rule that still requires it would
    // hold every pull request, so the stop waits for the rule's removal.
    if (params.action === "disconnect")
      await beforeSourceChange(params.organizationId, null);
    await OpenAppaGithubSyncModel.setInterval(
      params.organizationId,
      params.action === "disconnect" ? null : (params.interval ?? row.interval),
    );
    // A new schedule counts from a pull now.
    if (params.action === "schedule")
      await OpenAppaGithubSyncModel.enqueue(params.organizationId);
  }
  return getAppaGithubSync(params.organizationId);
}

/**
 * Turn self-service on or off for the source. On reads the branch rules at
 * once, and reports an App that still lacks a permission; off records a
 * rule that still requires the check, which Archestra cannot take away. The
 * environment variable, while set, is the only switch.
 */
async function setSelfService(params: {
  organizationId: string;
  row: SyncRow;
  enabled: boolean;
  directory?: string;
}) {
  const state = selfServiceState(params.row);
  if (state.environment)
    throw new ApiError(
      400,
      `${state.environment.variable} sets self-service for this deployment. Unset it to edit this setting.`,
    );
  if (params.enabled && !params.row.githubAppConfigId)
    throw new ApiError(
      409,
      "Self-service needs a GitHub App: connect the policy repository through one first.",
    );
  // The folder is chosen when turning on. Moving it while on would turn the
  // servers' files into part of the policy alone, so that takes off and on again.
  const directory = params.enabled
    ? (params.directory ?? state.directory)
    : undefined;
  if (directory !== undefined) {
    checkSelfServiceDirectory(directory, {
      validationDirectory: (
        await OpenAppaPolicyTestsModel.find(params.organizationId)
      )?.directory,
    });
    if (state.setting && directory !== state.directory)
      throw new ApiError(
        409,
        `Self-service keeps the servers' files in ${state.directory}/. Turn it off before moving them to ${directory}/.`,
      );
  }
  if (state.setting !== params.enabled || directory !== state.directory) {
    await OpenAppaGithubSyncModel.setSelfService(
      params.organizationId,
      params.enabled,
      directory,
    );
    logger.info(
      { organizationId: params.organizationId, enabled: params.enabled },
      params.enabled
        ? "OpenAPPA self-service Guardrails turned on"
        : "OpenAPPA self-service Guardrails turned off",
    );
  }
  if (params.enabled)
    await shareKeeperOnceInForce(params.organizationId, params.row);
  if (params.enabled && params.row.repo)
    await forgetRefusedChecks(params.organizationId, params.row.repo);
  try {
    await maintainRepositoryProtection(params.organizationId, {
      turnedOff: !params.enabled,
    });
  } catch (error) {
    logger.warn(
      { organizationId: params.organizationId, error },
      "OpenAPPA could not read the policy repository's protection",
    );
  }
}

/**
 * Save the source, and share the Keeper when that puts self-service in
 * force. A caller that still has to learn whether the source works defers
 * the share and gives it, with the row returned here, once the first pull
 * succeeded: a connection that is rolled back shares nothing.
 */
async function saveAndShareKeeper(
  organizationId: string,
  source: Parameters<typeof OpenAppaGithubSyncModel.save>[1],
  options: { deferShare?: boolean } = {},
): Promise<SyncRow | null> {
  const before = await OpenAppaGithubSyncModel.find(organizationId);
  await OpenAppaGithubSyncModel.save(organizationId, source);
  if (!options.deferShare) await shareKeeperOnceInForce(organizationId, before);
  return before;
}

/**
 * A server's editors change its rules through the APPA Keeper, so
 * self-service coming into force shares it with everyone in the
 * organization for use: an ordinary grant on the agent, which its sharing
 * shows and can take away. What a member changes through it still takes
 * their own access to each server. It is given at that moment only, so a
 * grant removed later stays removed while self-service stays on. A share
 * that fails does not undo the setting.
 */
async function shareKeeperOnceInForce(
  organizationId: string,
  before: SyncRow | null,
) {
  if (selfServiceActive(before)) return;
  try {
    if (!selfServiceActive(await OpenAppaGithubSyncModel.find(organizationId)))
      return;
    const keeper = await AgentModel.getBuiltInAgent(
      BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG,
      organizationId,
    );
    if (!keeper) return;
    const shared = await ResourcePermissionPolicyModel.addSubjectGrant({
      organizationId,
      resource: "agent",
      scope: keeper.id,
      subject: { type: "organization", id: "*" },
      actions: ["read", "use"],
    });
    if (shared)
      logger.info(
        { organizationId, agentId: keeper.id },
        "OpenAPPA self-service shared the APPA Keeper with the organization",
      );
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not share the APPA Keeper for self-service",
    );
  }
}

/**
 * Turn auto-merge of the policy pull requests Archestra opens on or off for
 * the source. It takes a GitHub App source that syncs; the environment
 * variable, while set, is the only switch.
 */
async function setSelfServiceAutoMerge(params: {
  organizationId: string;
  row: SyncRow;
  enabled: boolean;
}) {
  const state = autoMergeState(params.row);
  if (state.environment)
    throw new ApiError(
      400,
      `${state.environment.variable} sets auto-merge for this deployment. Unset it to edit this setting.`,
    );
  if (params.enabled && !autoMergeEligible(params.row))
    throw new ApiError(
      409,
      "Auto-merge needs a policy repository connected through a GitHub App that syncs.",
    );
  // The App may just have been granted what it lacked: the next minute's
  // round tries the merge rather than waiting out the hold.
  if (params.enabled && params.row.repo)
    await cacheManager
      .delete(heldMergesKey(params.organizationId, params.row.repo))
      .catch((err) =>
        logger.warn(
          { organizationId: params.organizationId, err },
          "OpenAPPA could not forget a held merge",
        ),
      );
  if (state.setting === params.enabled) return;
  await OpenAppaGithubSyncModel.setSelfServiceAutoMerge(
    params.organizationId,
    params.enabled,
  );
  logger.info(
    { organizationId: params.organizationId, enabled: params.enabled },
    params.enabled
      ? "OpenAPPA auto-merge of policy pull requests turned on"
      : "OpenAPPA auto-merge of policy pull requests turned off",
  );
}

/** Refuse a self-service folder the servers' files cannot live in. */
function checkSelfServiceDirectory(
  directory: string,
  source: { validationDirectory?: string | null; path?: string | null },
) {
  if (!isServerRulesFolder(directory))
    throw new ApiError(
      400,
      `${directory} cannot hold the servers' rules files: use a folder beside the policy file, outside batteries/, such as mcp.`,
    );
  const validations = source.validationDirectory || VALIDATION_DIRECTORY;
  if (
    directory === validations ||
    directory.startsWith(`${validations}/`) ||
    validations.startsWith(`${directory}/`)
  )
    throw new ApiError(
      400,
      `${directory} is the validations folder, or inside it; keep the servers' rules files apart from the validations.`,
    );
}

/**
 * The policy with the servers' folder included through `<folder>/*.toml`,
 * or as it is when it includes the folder already.
 */
async function withServerRulesInclude(
  content: string,
  directory: string,
): Promise<string> {
  const entry = serverRulesInclude(directory);
  if (repositoryIncludePaths(content).includes(entry)) return content;
  try {
    return await withIncludeEntry(content, entry);
  } catch (error) {
    throw new ApiError(
      400,
      `The current policy cannot include ${entry}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function syncAppaGithubPolicy(organizationId: string) {
  if (!enterpriseTier.isOpenappaActive()) return;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.interval) return;
  // A row can exist for its declaration flags alone, with no source configured.
  if (!row.repo || !row.path) {
    await OpenAppaGithubSyncModel.finish({
      organizationId,
      revision: row.revision,
      outcome: { error: "Connect a GitHub repository and file before syncing" },
    });
    return;
  }
  const { repo, path } = row;
  try {
    const read = row.gitlabTokenId
      ? await openappaGitlab.readPolicy({
          access: await resolveOpenAppaGitlabAccess({
            organizationId,
            gitlabTokenId: row.gitlabTokenId,
          }),
          repo,
          ref: row.ref,
          path,
          setupMergeRequest: row.setupPullRequestNumber,
        })
      : await readGithubPolicy({ row, repo, path });
    if (read.pending) {
      await OpenAppaGithubSyncModel.finish({
        organizationId,
        revision: row.revision,
        outcome: {
          error:
            read.pending === "closed"
              ? `The initial policy ${row.gitlabTokenId ? "merge request" : "pull request"} was closed without merging. Reopen and merge it to finish setup, or stop syncing to keep managing the policy locally.`
              : null,
        },
      });
      // Its policy applies only once it merges, but what self-service needs
      // from that policy goes onto its branch now, so one pull request
      // brings both.
      if (read.pending === "open" && selfServiceActive(row))
        await proposeIncludeAfterPull(organizationId);
      return;
    }
    const { content } = read;
    const commit = { sha: read.commitSha };
    const { local, levels } = await checkCommitPolicy({
      organizationId,
      source: { ...row, repo },
      commitSha: commit.sha,
      content,
    });
    const contentHash = createHash("sha256").update(content).digest("hex");
    const published = await OpenAppaGithubSyncModel.finish({
      organizationId,
      revision: row.revision,
      outcome: { content, contentHash, sourceCommit: commit.sha, levels },
    });
    // A download that raced a source edit or a disconnect published nothing, so
    // the declarations it would have carried upstream are still unpublished.
    if (!published) {
      logger.info(
        { organizationId },
        "OpenAPPA discarded a GitHub pull: the source changed while it downloaded",
      );
      return;
    }
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    if (local.revision === 0 || local.contentHash !== contentHash)
      await queuePolicyValidation(organizationId, contentHash);
    // The files beside the policy, from this version's template: what
    // differs at the accepted commit is proposed as a pull request. Never
    // fails the pull; the outcome shows in the Git sync settings.
    await maintainTemplateFiles({
      ...row,
      repo,
      path,
      sourceCommit: commit.sha,
    });
    await maintainEnvironmentFoldersAfterPull(organizationId);
    await maintainEnvironmentsMoveAfterPull(organizationId);
  } catch (error) {
    logger.warn({ err: error, organizationId }, "OpenAPPA GitHub sync failed");
    // Never persist raw transport/native diagnostics, which can contain credentials or policy bytes.
    await OpenAppaGithubSyncModel.finish({
      organizationId,
      revision: row.revision,
      outcome: {
        error:
          error instanceof ApiError
            ? error.message
            : "Could not sync the APPA policy. Check the repository, file, and GitHub credential, then retry.",
      },
    });
  }
  // Every sync also reads the repository's protection for server rules
  // files: whether a branch rule requires the policy check. A failure there
  // shows in the protection status and never fails the pull.
  let protection: RepositoryProtection | null = null;
  try {
    protection = await maintainRepositoryProtection(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read the policy repository's protection",
    );
  }
  if (protection) await proposeIncludeAfterPull(organizationId);
}

/**
 * The environments' folders are brought in line with the organization's
 * environments at the accepted commit: what differs is proposed as a pull
 * request, as the template's files are. Never fails the pull; the outcome
 * shows in the Git sync settings.
 */
async function maintainEnvironmentFoldersAfterPull(organizationId: string) {
  try {
    const folders = await port("environmentFolders");
    await folders.maintainEnvironmentFolders(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not bring the environments' folders in line",
    );
  }
}

/**
 * The servers' rules files beside the policy move into the other
 * environments' folders: what can move at the accepted commit is proposed
 * as one pull request, merged by the App when auto-merge is on and by people
 * otherwise. Never fails the pull;
 * the outcome shows in the Git sync settings.
 */
async function maintainEnvironmentsMoveAfterPull(organizationId: string) {
  try {
    await (
      await port("environmentsMove")
    ).maintainEnvironmentsMove(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not propose moving the servers' rules into the environments' folders",
    );
  }
}

/**
 * What self-service still needs from the policy file is proposed at once,
 * as the template's files are: the include of the servers' folder waits in
 * the Git sync setup as a pull request, never as a step that asks for one.
 * A setup pull request still waiting takes it onto its own branch. An
 * accepted policy that includes it costs no request to GitHub. Never fails
 * the pull.
 */
async function proposeIncludeAfterPull(organizationId: string) {
  try {
    const include = await port("selfServiceInclude");
    if (await include.proposeSelfServiceInclude(organizationId))
      await maintainRepositoryProtection(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not propose the include of the self-service folder",
    );
  }
}
/**
 * Whether a pull would accept `commit` with a write's files in place of its
 * own: every check `checkCommitPolicy` makes, the policy file read from the
 * write when it changes it. A preview sees what the pull request's own check
 * and the pull after its merge will see. Errors are the pull's refusal;
 * a check that could not run for now throws.
 */
export async function checkWrittenPolicy(params: {
  organizationId: string;
  source: RepositorySource & { path: string };
  commit: string;
  files: RepositoryOverlay;
}): Promise<{ valid: true } | { valid: false; errors: string[] }> {
  const { source } = params;
  // The policy file is read like an include entry beside it.
  const name = source.path.slice(source.path.lastIndexOf("/") + 1);
  try {
    const content = (
      await openappaRepositoryIncludes.read({
        source,
        commit: params.commit,
        paths: [name],
        overlay: params.files,
      })
    ).get(name);
    if (content === undefined)
      return {
        valid: false,
        errors: [`${source.path} is not in the repository after this change`],
      };
    await checkCommitPolicy({
      organizationId: params.organizationId,
      source,
      commitSha: params.commit,
      content,
      overlay: params.files,
    });
    return { valid: true };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return { valid: false, errors: error.message.split("\n") };
    throw error;
  }
}

/**
 * Every check a pull makes before it accepts a commit's policy, storing
 * nothing: the repository files folded in at that commit, the environments'
 * own levels in their folders there, the credential declarations, the
 * bindings a pull may not hand to new code, and APPA's own validation of the
 * root with every level. Throws an ApiError naming why the commit would be
 * refused. `levels` are the environments' levels a pull saves with the root.
 */
async function checkCommitPolicy(params: {
  organizationId: string;
  source: RepositorySource;
  commitSha: string;
  content: string;
  /** Files a write changes, read in place of the commit's. */
  overlay?: RepositoryOverlay;
}): Promise<{
  local: Awaited<ReturnType<typeof guardrailsPolicyService.get>>;
  levels: RepositoryLevel[];
}> {
  const { organizationId, content, overlay } = params;
  const local = await guardrailsPolicyService.get(organizationId);
  // The repository files the pulled policy includes are read at the same
  // commit and checked folded in; the policy text is stored as written.
  const pulled = await openappaRepositoryIncludes.foldAt({
    organizationId,
    content,
    files: await openappaRepositoryIncludes.read({
      source: params.source,
      commit: params.commitSha,
      paths: repositoryIncludePaths(content),
      overlay,
    }),
  });
  if (pulled.errors.length > 0)
    throw new ApiError(400, pulled.errors.join("\n"));
  const levels = await commitLevels({
    organizationId,
    source: params.source,
    commitSha: params.commitSha,
    root: content,
    overlay,
  });
  const kept = await openappaRepositoryIncludes.expand({
    organizationId,
    content: local.content,
  });
  const previous =
    kept.errors.length > 0
      ? withoutRepositoryIncludes(local.content)
      : kept.content;
  // Named on its own: the generic refusal below would hide what to change.
  const credentialErrors = await openappaDeclarations.credentialErrors(
    pulled.content,
  );
  if (credentialErrors.length > 0)
    throw new ApiError(400, credentialErrors.join("\n"));
  const resolved = await resolvePair({
    organizationId,
    local: previous,
    pulled: pulled.content,
  });
  const check = (withLevels: boolean) =>
    guardrailsPolicyService
      .validate(pulled.content, {
        organizationId,
        previous,
        resolved: { submitted: resolved.pulled, previous: resolved.local },
        ...(withLevels ? { levels: levels.replacements } : {}),
      })
      .catch((error) => {
        logger.warn(
          { organizationId, error },
          "OpenAPPA could not check a pulled policy",
        );
        // An outage, not a verdict on the policy: the caller tries again.
        throw new ApiError(
          503,
          "APPA could not check this policy right now. Git sync tries again at its next check.",
        );
      });
  const validation = await check(levels.replacements.length > 0);
  if (!validation.valid) {
    // A root that composes with the stored levels leaves the commit's
    // levels to change, so they are named with what the check found.
    if (levels.replacements.length > 0 && (await check(false)).valid)
      throw new ApiError(
        400,
        `The environments' policies under ${ENVIRONMENTS_FOLDER}/ do not compose with this policy:\n${validation.errors.join("\n")}`,
      );
    throw new ApiError(
      400,
      "APPA rejected this policy. Use a valid, self-contained TOML policy whose battery includes this deployment can answer.",
    );
  }
  const granted = uploadedGrants(resolved);
  if (granted.length > 0)
    throw new ApiError(
      400,
      `The repository's policy would hand ${granted
        .map(
          (grant) =>
            `${grant.variable} to the uploaded ${grant.battery} battery`,
        )
        .join(
          ", and ",
        )}. A pull cannot give a credential to new code; remove the include, or unbind the variable.`,
    );
  return { local, levels: levels.saved };
}

/** An environment's level a commit holds, as a pull saves it. */
type RepositoryLevel = {
  environmentRef: string;
  content: string;
  contentHash: string;
};

/**
 * The environments' own levels at a commit, each read from its folder under
 * `environments/` beside the policy file, found by the manifest there and
 * never by the folder's name. Throws, as for any refused commit, when a
 * manifest cannot be read, two folders are for one environment, a level has
 * no manifest beside it, a level holds what a level may not, or a file a
 * level includes is refused. A folder for an environment marked deleted,
 * for one this organization does not have, or for another organization is
 * left out. `replacements` are the levels the commit's root is checked
 * with: each folder's, its files folded in, and each stored level of an
 * environment without a folder that includes repository files, which reads
 * them at this commit as composition will. `saved` are the folders' levels,
 * as written.
 */
async function commitLevels(params: {
  organizationId: string;
  source: RepositorySource;
  commitSha: string;
  /** The root policy at the commit, as written. */
  root: string;
  overlay?: RepositoryOverlay;
}): Promise<{ replacements: LevelReplacement[]; saved: RepositoryLevel[] }> {
  const { organizationId, source, overlay } = params;
  const commit = params.commitSha;
  const [listings, environments, stored] = await Promise.all([
    openappaRepositoryIncludes.environmentFolders({ source, commit, overlay }),
    EnvironmentModel.listForOrganization(organizationId),
    GuardrailsEnvironmentPolicyModel.findLatestForOrganization(organizationId),
  ]);
  // The built-in environment has no folder: its files are the policy's own.
  const live = new Set(
    environments.map((environment) => environmentKey(environment.id)),
  );
  // A folder without a manifest is refused. The manifest it held before
  // says, most often, which environment's folder was renamed away from it,
  // so the refusal can say where its files go now: read only then.
  const formerManifests = new Map<string, string>();
  for (const listing of listings) {
    if (listing.manifest !== null) continue;
    const former = await openappaRepositoryIncludes.formerManifest({
      source,
      commit,
      folder: listing.folder,
    });
    if (former !== null) formerManifests.set(listing.folder, former);
  }
  const { folders, errors, skipped } = resolveEnvironmentFolders({
    listings,
    organizationId,
    live,
    formerManifests,
  });
  if (errors.length > 0) throw new ApiError(400, errors.join("\n"));
  if (skipped.length > 0)
    logger.info(
      { organizationId, commit, skipped },
      "OpenAPPA left environment folders out of a pulled commit",
    );
  const version = asRecord(parsePolicyToml(params.root)?.policy)?.version;
  const written = [...folders].map(([key, listing]) => ({
    key,
    folder: listing.folder,
    // A folder with a manifest and no level holds an empty one.
    content: listing.policy ?? "",
  }));
  const defaultName = await defaultEnvironmentName(organizationId);
  const levelErrors = written.flatMap(({ folder, content }) =>
    environmentLevelErrors(content, { version, defaultName }).map(
      (error) => `${folder}/${ENVIRONMENT_POLICY_FILE}: ${error}`,
    ),
  );
  if (levelErrors.length > 0) throw new ApiError(400, levelErrors.join("\n"));
  const others = stored.flatMap((level) =>
    live.has(level.environmentRef) &&
    !folders.has(level.environmentRef) &&
    repositoryIncludePaths(level.content).length > 0
      ? [{ key: level.environmentRef, content: level.content }]
      : [],
  );
  const folded = await openappaRepositoryIncludes.foldLevels({
    organizationId,
    source,
    commit,
    folders: new Map(written.map(({ key, folder }) => [key, folder])),
    levels: [...written, ...others],
    root: params.root,
    overlay,
  });
  const foldErrors = [...folded.values()].flatMap((result) => result.errors);
  if (foldErrors.length > 0) throw new ApiError(400, foldErrors.join("\n"));
  return {
    replacements: [...written, ...others].map(({ key, content }) => {
      const result = folded.get(key);
      return result
        ? { key, content: result.content, written: content }
        : { key, content };
    }),
    saved: written.map(({ key, content }) => ({
      environmentRef: key,
      content,
      contentHash: createHash("sha256").update(content).digest("hex"),
    })),
  };
}

async function queuePolicyValidation(
  organizationId: string,
  policyHash: string,
) {
  try {
    await OpenAppaPolicyTestsModel.enqueuePolicyValidation(
      organizationId,
      policyHash,
    );
  } catch (error) {
    logger.warn(
      { err: error, organizationId },
      "OpenAPPA could not queue informational validation after a policy change",
    );
  }
}
export async function checkDueAppaGithubSyncs() {
  if (!enterpriseTier.isOpenappaActive()) return;
  for (const row of await OpenAppaGithubSyncModel.findDue())
    await OpenAppaGithubSyncModel.enqueue(row.organizationId);
  // Open pull requests get a pull's checks every minute, before they merge,
  // on every repository read through a GitHub App: the setup pull request
  // included, since the policy it carries is the first one checked.
  await mapWithConcurrency(
    await OpenAppaGithubSyncModel.findGithubAppSources(),
    4,
    async (row) => {
      try {
        await checkAppaGithubPullRequests(row.organizationId);
      } catch (error) {
        logger.warn(
          { organizationId: row.organizationId, error },
          "OpenAPPA could not check the policy repository's pull requests",
        );
      }
    },
  );
}

// =============================================================================
// Pull request checks: a pull's own checks on what a pull request would merge
// =============================================================================

/**
 * The check every policy pull request carries, and the name of the branch
 * ruleset an administrator imports to require it:
 * ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME. A renamed deployment posts the check
 * under the new name; the imported rule is edited by hand to match.
 */
export const POLICY_CHECK_NAME = config.openappa.policyCheckName;

/** The most open pull requests checked in one repository each minute. */
const MAX_CHECKED_PULLS = 50;

/** How long a check stands for one pull request result and deployment. */
const CHECKED_TTL = TimeInMs.Day;

/**
 * How often a refused result is checked again while nothing it is keyed by
 * moves: a refusal can rest on state outside that key, such as a credential's
 * value, and a later repair should not wait for a new commit.
 */
const RECHECK_REFUSED = 15 * TimeInMs.Minute;

/**
 * How long a repository that refused a check is left alone: a credential
 * without the permission is not asked again every minute.
 */
const REFUSED_TTL = 10 * TimeInMs.Minute;

/**
 * How often who asked for a pull request, and whether they still may, is
 * read again while its head stands: an edit grant taken away, or a GitHub
 * account connected, shows within this long.
 */
const RECHECK_AUTHORSHIP = 15 * TimeInMs.Minute;

/**
 * How long a pull request Archestra opened that GitHub refused to merge twice is left
 * to people before the App tries again at the same head. The first refusal
 * is tried again the next minute: a check just posted can take GitHub a
 * moment to count against the branch rules. The same hold applies to a
 * repository whose App cannot merge at all.
 */
export const RETRY_REFUSED_MERGE = 15 * TimeInMs.Minute;

/** How long a pull request that changes no policy file is left alone, per head. */
const UNRELATED_TTL = TimeInMs.Day;

/** The most changed files and commits one pull request may hold to be checked. */
const MAX_PULL_FILES = 1000;
const MAX_PULL_COMMITS = 250;

/** The host refused the credential: it may not list pull requests or post the check. */
class CheckRefused extends ApiError {
  constructor(status: number) {
    super(403, `The policy check was refused (HTTP ${status})`);
  }
}

/** The outcome posted for one pull request result, and the two checks behind it. */
type CheckedResult = {
  accepted: boolean;
  reason: string | null;
  /**
   * The policy's own check, the deployment it was checked against, and when;
   * absent while the pull request changes nothing Git sync reads.
   */
  policy: (Verdict & { deployment: string }) | null;
  /**
   * What the pull request changes that Git sync reads, whether it may, and
   * whether auto-merge may take it: opened by this deployment's App on a
   * branch it opens for a change, a policy change or one MCP server's rules,
   * for a member who may make that change. `carryOver` marks one the App
   * opened to carry a server's guardrails over to its clone or its new name,
   * checked to be that and nothing more: it merges whoever asked.
   */
  judged: Verdict & {
    governed: string[];
    autoMergeable: boolean;
    carryOver?: boolean;
    /** One that brings the environments' folders in line: it merges whoever asked. */
    mirror?: boolean;
    /** The verified move of the servers' files into the environments' folders. */
    move?: boolean;
  };
};

/** One check's outcome as stored. */
type Verdict = {
  accepted: boolean;
  title: string | null;
  reason: string | null;
  checkedAt: number;
};

/**
 * Check every open pull request (merge request on GitLab) into the synced
 * branch as a pull would check its result, and post the outcome on its head
 * commit as the policy check (ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME). A branch rule that
 * requires the check stops a merge Git sync would refuse; without one, the
 * reviewers still see it.
 *
 * What was checked is kept in the shared cache, so another replica's pass
 * neither checks a result again nor posts it twice. A result is checked again
 * when a commit moves on either side, or when the deployment it was checked
 * against changes (`deploymentState`), and a refusal every fifteen minutes
 * besides. Only a changed outcome is posted.
 *
 * With auto-merge in force, a pull request Archestra opened for a change whose check passed is
 * merged through the App right after, and on later passes while it stays
 * open, so a merge that failed for now is tried again. A pull request that
 * carries a server's guardrails over to its clone or its new name merges the
 * same way whether auto-merge is on or not.
 */
async function checkAppaGithubPullRequests(organizationId: string) {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path || !row.interval || !row.githubAppConfigId)
    return;
  const source = {
    ...row,
    repo: row.repo,
    path: row.path,
    // Where the validations are read from, which the suite keeps.
    validationDirectory:
      (await OpenAppaPolicyTestsModel.find(organizationId))?.directory ??
      VALIDATION_DIRECTORY,
  };
  const refused = refusedChecksKey(organizationId, source.repo);
  if (await cacheManager.get(refused)) return;
  // A merge whose pull was not queued (the process stopped in between) is
  // followed up here: the marker set before the merge is still there.
  if (
    await cacheManager
      .get(pendingResyncKey(organizationId, source.repo))
      .catch(() => null)
  )
    await queueSyncAfterMerge(organizationId, source.repo);
  let pulls: CheckedPull[];
  try {
    pulls = await githubPullRequests(source);
  } catch (error) {
    // A credential the host refuses is not asked again every minute.
    if (
      !(error instanceof MissingGithubPermission) &&
      !(error instanceof CheckRefused)
    )
      throw error;
    await refuseChecks({ key: refused, organizationId, reason: error.message });
    return;
  }
  const deployment = await deploymentState(
    organizationId,
    row.sourceCommit ?? "",
  );
  const checking = pulls.slice(0, MAX_CHECKED_PULLS);
  // A carry-over merges with auto-merge on or off, so the merger is there
  // either way and is told whether auto-merge is in force for the rest.
  const merger = new AutoMerger(source, { changes: autoMergeActive(row) });
  // What the source reads decides which files a pull request governs, so a
  // policy file or servers' folder moved makes every stored result stale,
  // the unrelated ones included.
  const keys = checking.map((pull) => checkedResultKey(source, pull));
  const checked = await cacheManager.getMany<CheckedResult>(keys);
  for (const [index, pull] of checking.entries()) {
    const key = keys[index] as AllowedCacheKey;
    const stored = checked.get(key);
    // A result stored in an earlier shape is checked again whole: one stored
    // before auto-merge took policy changes says nothing about them.
    const previous =
      stored?.judged && "autoMergeable" in stored.judged ? stored : undefined;
    const now = Date.now();
    // What the pull request changes, and who asked, stand for a while; the
    // policy's check while the deployment it was checked against does, a
    // refusal for a while.
    const judgedStands =
      previous !== undefined &&
      now - previous.judged.checkedAt <
        (previous.judged.governed.length === 0
          ? UNRELATED_TTL
          : RECHECK_AUTHORSHIP);
    const policyStands =
      previous !== undefined &&
      (previous.policy === null ||
        (previous.policy.deployment === deployment &&
          (previous.policy.accepted ||
            now - previous.policy.checkedAt < RECHECK_REFUSED)));
    if (judgedStands && policyStands) {
      await merger.mergeIfDue({ pull, result: previous, key });
      continue;
    }
    const judged = judgedStands
      ? previous.judged
      : await (async () => {
          const read: Judged | null = pull.judge
            ? await pull.judge()
            : // A host that cannot tell: check the policy for every request.
              {
                governed: ["*"],
                outcome: { accepted: true },
                autoMergeable: false,
              };
          const made = verdict(read?.outcome ?? null, { checkedAt: now });
          return made && read
            ? {
                ...made,
                governed: read.governed,
                autoMergeable: read.autoMergeable,
                ...(read.carryOver ? { carryOver: true } : {}),
                ...(read.mirror ? { mirror: true } : {}),
                ...(read.move ? { move: true } : {}),
              }
            : null;
        })();
    // A read or a check that failed for now is checked again next minute.
    if (!judged) continue;
    // Nothing Git sync reads changed: nothing to check, and the check says so
    // rather than hold the pull request.
    const unrelated = judged.governed.length === 0 && judged.accepted;
    const policy = unrelated
      ? null
      : policyStands && previous?.policy
        ? previous.policy
        : verdict(await outcomeAt({ source, commitSha: pull.result }), {
            deployment,
            checkedAt: now,
          });
    if (!unrelated && !policy) continue;
    // The policy's own fault first: it is the one a reviewer fixes in the diff.
    const failed = [policy, judged].find((check) => check && !check.accepted);
    const outcome: PullOutcome = failed
      ? {
          accepted: false,
          title: failed.title ?? undefined,
          reason: failed.reason ?? "",
        }
      : unrelated
        ? { accepted: true, skipped: true }
        : { accepted: true };
    const result: CheckedResult = {
      accepted: outcome.accepted,
      reason: outcome.accepted ? null : outcome.reason,
      policy,
      judged,
    };
    // A changed deployment that leaves the outcome as posted posts nothing.
    if (
      previous?.accepted !== result.accepted ||
      previous.reason !== result.reason
    )
      try {
        await pull.post(outcome);
      } catch (error) {
        if (error instanceof CheckRefused) {
          await refuseChecks({
            key: refused,
            organizationId,
            reason:
              "a GitHub App needs the Checks permission (read and write), and a GitLab token the api scope",
          });
          return;
        }
        logger.warn(
          { organizationId, err: error },
          "OpenAPPA could not post the policy check on a pull request; it tries again next minute",
        );
        continue;
      }
    // The verdict stands on GitHub now: a later off round posts skipped over it.
    await cacheManager
      .delete(
        checkKey("leftover-posted", organizationId, source.repo, pull.head),
      )
      .catch(() => undefined);
    await cacheManager
      .set(key, result, CHECKED_TTL)
      .catch((err) =>
        logger.warn(
          { organizationId, err },
          "OpenAPPA could not record a posted policy check; the next pass checks it again",
        ),
      );
    await merger.mergeIfDue({ pull, result, key });
  }
  await merger.forgetSettled(pulls);
}

/**
 * Merges the pull requests Archestra opened for a change through the App
 * while auto-merge is in force, and those that carry a server's guardrails
 * over to its clone or its new name always. The token that may write, and
 * the merge method the repository allows, are read once per pass, and only
 * when a pull request is due.
 */
class AutoMerger {
  private access: Promise<{
    token: string;
    base: string;
    method: "merge" | "squash" | "rebase";
  } | null> | null = null;

  constructor(
    private readonly source: PolicySource,
    /** Whether auto-merge is in force for the pull requests opened for a change. */
    private readonly options: { changes: boolean },
  ) {}

  /** What kept the App's own pull requests from merging, read once per pass. */
  private stuckMerges: Promise<Record<string, string>> | null = null;

  /**
   * Keep why a pull request the App merges by itself did not merge, or
   * forget it once nothing is in its way.
   */
  private async stuck(pull: CheckedPull, reason: string | null) {
    if (!pull.number) return;
    this.stuckMerges ??= stuckMergeReasons(this.source);
    const known = await this.stuckMerges;
    const slot = String(pull.number);
    if ((known[slot] ?? null) === reason) return;
    if (reason === null) delete known[slot];
    else known[slot] = reason;
    await cacheManager
      .set(
        stuckMergesKey(this.source.organizationId, this.source.repo),
        known,
        CHECKED_TTL,
      )
      .catch((err) =>
        logger.warn(
          { organizationId: this.source.organizationId, err },
          "OpenAPPA could not record what keeps a pull request from merging",
        ),
      );
  }

  /**
   * Forget what kept a pull request from merging once it is open no more:
   * merged or closed by someone, it waits on nobody.
   */
  async forgetSettled(open: readonly CheckedPull[]) {
    this.stuckMerges ??= stuckMergeReasons(this.source);
    const known = await this.stuckMerges;
    const numbers = new Set(open.map((pull) => String(pull.number)));
    const settled = Object.keys(known).filter((slot) => !numbers.has(slot));
    if (settled.length === 0) return;
    for (const slot of settled) delete known[slot];
    await cacheManager
      .set(
        stuckMergesKey(this.source.organizationId, this.source.repo),
        known,
        CHECKED_TTL,
      )
      .catch((err) =>
        logger.warn(
          { organizationId: this.source.organizationId, err },
          "OpenAPPA could not forget what kept a settled pull request from merging",
        ),
      );
  }

  /** Whether the branch rules take the check from this App now, read once per pass. */
  private ruleset: Promise<boolean> | null = null;
  private rulesetFixed() {
    this.ruleset ??= protectionRead(this.source.organizationId)
      .then((read) => read?.branchRules.state === "active")
      .catch(() => false);
    return this.ruleset;
  }

  /**
   * Merge a pull request whose check passed when Archestra opened it for a
   * change, or when it carries a server's guardrails over, unless GitHub
   * refused it at this head: once, it is tried again the next minute; more
   * than once, fifteen minutes later.
   */
  async mergeIfDue(params: {
    pull: CheckedPull;
    result: CheckedResult;
    key: AllowedCacheKey;
  }) {
    const { pull, result } = params;
    const { organizationId, repo } = this.source;
    // A carry-over is the policy as it was, under the server's new name or
    // for its clone, and the environments' folders brought in line change no
    // rule: each merges at once, with or without auto-merge.
    const mirror =
      result.judged.mirror === true &&
      !!pull.number &&
      pull.ref === ENVIRONMENTS_BRANCH;
    const carryOver =
      mirror ||
      (result.judged.carryOver === true &&
        !!pull.number &&
        !!pull.ref &&
        isCarryOverBranch(pull.ref));
    // The servers' files moved into the environments' folders change no
    // ruling either, and wait for auto-merge all the same: the move rewrites
    // files people keep, so they merge it themselves unless they chose to
    // have the App merge what it opens.
    const move =
      this.options.changes &&
      result.judged.move === true &&
      !!pull.number &&
      pull.ref === ENVIRONMENTS_MOVE_BRANCH;
    if (!carryOver && !this.options.changes) return;
    // One the App merges by itself once nothing is in its way: what is in
    // its way is kept for the settings, which ask a person for it only then.
    const own =
      !!pull.number &&
      (carryOver ||
        move ||
        (result.judged.autoMergeable &&
          !!pull.ref &&
          isChangeBranch(pull.ref)));
    let refusal = await mergeRefusalOf(this.source, pull);
    // A merge the ruleset held is not left for fifteen minutes once the
    // ruleset is fixed on GitHub: each minute reads the branch rules again,
    // and the merge goes ahead as soon as they take the check from this App.
    if (refusal?.ruleset && (await this.rulesetFixed())) {
      await forgetRulesetRefusals(organizationId, repo);
      refusal = undefined;
    }
    const refusedMoments =
      refusal &&
      Date.now() - refusal.at <
        // A ruleset that takes the check from another App waits for its fix,
        // which forgets the refusal; a first refusal of another kind is
        // tried again next minute.
        (refusal.ruleset || refusal.count > 1 ? RETRY_REFUSED_MERGE : 0);
    const skipped = !result.accepted
      ? "its check did not pass"
      : result.judged.governed.length === 0
        ? "it changes no policy file"
        : carryOver || move
          ? refusedMoments
            ? "GitHub refused it a moment ago"
            : null
          : !result.judged.autoMergeable
            ? `${archestraMcpBranding.appName} did not open it for a change`
            : !pull.number || !pull.ref || !isChangeBranch(pull.ref)
              ? `it is not on a branch ${archestraMcpBranding.appName} opens for a change`
              : refusedMoments
                ? "GitHub refused it a moment ago"
                : null;
    if (skipped) {
      logger.debug(
        { organizationId, repo, number: pull.number, reason: skipped },
        "OpenAPPA is not merging this pull request",
      );
      if (own && !result.accepted)
        await this.stuck(pull, `its ${POLICY_CHECK_NAME} check did not pass`);
      return;
    }
    this.access ??= this.resolveAccess();
    const access = await this.access;
    if (!access) {
      if (own)
        await this.stuck(
          pull,
          (await heldMergeReason(this.source)) ?? HELD_NO_PERMISSION,
        );
      return;
    }
    // Every check on the pull request must have passed, not only this one:
    // GitHub enforces only the checks a rule requires, and the repository's
    // own workflow is rarely one of them. A carry-over does not wait for
    // checks to register: the server runs under its rules again only once
    // it merges, and a check already running or failed still holds it.
    const readiness = await mergeReadiness({
      token: access.token,
      base: access.base,
      number: pull.number as number,
      head: pull.head,
      ...(pull.openedAt !== undefined && !carryOver
        ? { openedAt: pull.openedAt }
        : {}),
    }).catch(() => ({ state: "waiting" as const, waitingFor: [] }));
    if (readiness.state !== "ready") {
      logger.debug(
        { organizationId, repo, number: pull.number, readiness },
        "OpenAPPA waits for the pull request's other checks before merging it",
      );
      // Checks still running are on their way; a failed one or a conflict
      // waits for a person.
      await this.stuck(
        pull,
        readiness.state === "failed"
          ? `${readiness.failed.length === 1 ? "a check" : "checks"} on it failed: ${readiness.failed.join(", ")}`
          : readiness.state === "held"
            ? readiness.reason
            : null,
      );
      return;
    }
    const merged = await githubCall<{ merged?: boolean }>({
      token: access.token,
      url: `${access.base}/pulls/${pull.number}/merge`,
      method: "PUT",
      body: { sha: pull.head, merge_method: access.method },
    }).catch((error: unknown) => ({ ok: false as const, status: 0, error }));
    if (merged.ok) {
      logger.info(
        { organizationId, repo, number: pull.number },
        mirror
          ? "OpenAPPA merged a pull request that brings the environments' folders in line"
          : carryOver
            ? "OpenAPPA merged a pull request that carries an MCP server's Guardrails over to its clone or its new name"
            : "OpenAPPA merged a policy pull request it opened",
      );
      await this.stuck(pull, null);
      // A pull applies the merge now rather than at the next schedule.
      await noteSyncOwed(organizationId, repo);
      await queueSyncAfterMerge(organizationId, repo);
      const deleted = await githubFetch({
        url: `${access.base}/git/refs/heads/${pull.ref}`,
        token: access.token,
        method: "DELETE",
      }).catch(() => null);
      if (!deleted?.ok)
        logger.debug(
          { organizationId, status: deleted?.status, branch: pull.ref },
          "OpenAPPA could not delete a merged rules branch",
        );
      return;
    }
    if ([403, 404, 405, 409, 422].includes(merged.status)) {
      // Merged or closed by someone since the listing: nothing to refuse.
      const gone = await this.settledMeanwhile(pull, access);
      if (gone) return;
      // Another rule blocks it, its head moved, it cannot merge cleanly, or
      // the App may not merge here: people take it from here, and the App
      // tries again in a while.
      logger.warn(
        {
          organizationId,
          repo,
          number: pull.number,
          status: merged.status,
          message: "message" in merged ? merged.message : undefined,
        },
        "GitHub refused to merge a policy pull request OpenAPPA opened; it is left for people, and tried again later",
      );
      const explained = explainMergeRefusal(merged);
      await recordMergeRefusal(this.source, pull, {
        ...explained,
        count: (refusal?.count ?? 0) + 1,
      });
      await this.stuck(pull, explained.reason);
      return;
    }
    logger.warn(
      {
        organizationId,
        repo,
        number: pull.number,
        status: merged.status,
        ...("error" in merged ? { err: merged.error } : {}),
      },
      "OpenAPPA could not merge a policy pull request it opened; it tries again next minute",
    );
  }

  /**
   * Whether the pull request was merged or closed between the listing and
   * the merge: a merge by someone else is followed by a pull like the App's
   * own; a closed one is left alone. False while it is still open, or when
   * GitHub cannot say for now (the refusal is then recorded as such).
   */
  private async settledMeanwhile(
    pull: CheckedPull,
    access: { token: string; base: string },
  ): Promise<boolean> {
    const { organizationId, repo } = this.source;
    const read = await githubCall<{ state?: string; merged?: boolean }>({
      token: access.token,
      url: `${access.base}/pulls/${pull.number}`,
    }).catch(() => null);
    if (!read?.ok) return false;
    if (read.body.merged === true) {
      logger.info(
        { organizationId, repo, number: pull.number },
        "A policy pull request OpenAPPA opened was merged by someone else meanwhile",
      );
      await noteSyncOwed(organizationId, repo);
      await queueSyncAfterMerge(organizationId, repo);
      return true;
    }
    if (read.body.state && read.body.state !== "open") {
      logger.info(
        { organizationId, repo, number: pull.number },
        "A policy pull request OpenAPPA opened was closed meanwhile",
      );
      return true;
    }
    return false;
  }

  private async resolveAccess() {
    const { organizationId, repo } = this.source;
    const held = heldMergesKey(organizationId, repo);
    // A repository the App cannot merge in is not asked again every minute.
    if (await cacheManager.get(held).catch(() => null)) return null;
    const hold = (reason: string) =>
      cacheManager
        .set(held, reason, RETRY_REFUSED_MERGE)
        .catch((err) =>
          logger.warn(
            { organizationId, err },
            "OpenAPPA could not record a held merge",
          ),
        );
    try {
      const { token, api } = await resolveOpenAppaGithubAccess(this.source, {
        contents: "write",
        pull_requests: "write",
        // Every check on a pull request is read before it merges.
        checks: "read",
      });
      if (!token) return null;
      const base = `${api}/repos/${this.source.repo}`;
      const repository = await githubJson<{
        allow_merge_commit?: boolean;
        allow_squash_merge?: boolean;
        allow_rebase_merge?: boolean;
      }>({
        url: base,
        token,
        // A refusal is the App's permissions; anything else is GitHub's for now.
        errors: async ({ status }) =>
          new ApiError(
            [401, 403, 404].includes(status) ? 403 : 502,
            `GitHub returned HTTP ${status} reading the repository`,
          ),
      });
      // A merge commit keeps the signed commit the check read; squash and
      // rebase follow where the repository allows only those.
      const method =
        repository.allow_merge_commit !== false
          ? ("merge" as const)
          : repository.allow_squash_merge !== false
            ? ("squash" as const)
            : repository.allow_rebase_merge !== false
              ? ("rebase" as const)
              : null;
      if (!method) {
        logger.warn(
          { organizationId, repo },
          "The policy repository allows no merge method; policy pull requests are left for people",
        );
        await hold(HELD_NO_MERGE_METHOD);
        return null;
      }
      return { token, base, method };
    } catch (error) {
      // GitHub failing for now is asked again next minute; a refusal is held.
      const refused =
        error instanceof MissingGithubPermission ||
        (error instanceof ApiError && error.statusCode < 500);
      logger.warn(
        { organizationId, repo, error },
        refused
          ? "OpenAPPA cannot merge policy pull requests: the GitHub App needs Contents and Pull requests write"
          : "OpenAPPA could not reach GitHub to merge policy pull requests; it tries again next minute",
      );
      if (refused) await hold(HELD_NO_PERMISSION);
      return null;
    }
  }
}

/**
 * A branch Archestra opens for a change auto-merge may take: a policy or
 * validation change from the APPA Keeper or Settings, or one MCP server's
 * rules or batteries.
 */
function isChangeBranch(ref: string): boolean {
  return isPolicyChangeBranch(ref) || isServerRulesBranch(ref);
}

/** The key under which a repository the App cannot merge in waits fifteen minutes. */
function heldMergesKey(organizationId: string, repo: string) {
  return checkKey("merge", organizationId, repo);
}

/** Why the App holds off merging in a repository, in the user's terms. */
const HELD_NO_PERMISSION =
  "the GitHub App may not merge in the repository: it needs Contents and Pull requests write and Checks read, which an administrator grants on GitHub";
const HELD_NO_MERGE_METHOD =
  "the repository allows no merge method (merge commits, squash and rebase are all off), which an administrator changes in its settings on GitHub";

/**
 * Why the App is not merging in the repository for now, if it is held off:
 * the reason recorded when it last tried, which stands for fifteen minutes.
 */
export async function heldMergeReason(source: {
  organizationId: string;
  repo: string;
}): Promise<string | null> {
  const held = await cacheManager
    .get<unknown>(heldMergesKey(source.organizationId, source.repo))
    .catch(() => null);
  return typeof held === "string" ? held : held ? HELD_NO_PERMISSION : null;
}

/** The key under which a merge still owes a pull of the synced branch. */
function pendingResyncKey(organizationId: string, repo: string) {
  return checkKey("resync", organizationId, repo);
}

/**
 * Note that a merge on the synced branch owes a pull, before the pull is
 * queued: a process that stops in between leaves the note for the next
 * minute's pass to act on. The note is the repository's, not one pull
 * request's, so only a queued pull clears it; a refusal never does.
 */
async function noteSyncOwed(organizationId: string, repo: string) {
  await cacheManager
    .set(pendingResyncKey(organizationId, repo), true, CHECKED_TTL)
    .catch((err) =>
      logger.warn(
        { organizationId, err },
        "OpenAPPA could not note the pull that is to follow a merge",
      ),
    );
}

/**
 * Queue the pull that applies a merge, and clear the note that one is owed.
 * One that cannot be queued stays noted, so the next minute's pass queues
 * it; the schedule applies the merge in any case.
 */
async function queueSyncAfterMerge(organizationId: string, repo: string) {
  try {
    // A pull queued or running already may have read the branch before this
    // merge: the note stays until one queued after the merge is in.
    if (!(await OpenAppaGithubSyncModel.enqueue(organizationId))) {
      logger.debug(
        { organizationId },
        "A pull is queued or running already; the one a merge owes is queued once it is done",
      );
      return;
    }
  } catch (err) {
    logger.warn(
      { organizationId, err },
      "OpenAPPA could not queue the pull that applies a merged rules pull request; the next minute queues it again",
    );
    return;
  }
  await cacheManager
    .delete(pendingResyncKey(organizationId, repo))
    .catch(() => null);
}

/**
 * The key a pull request's posted verdict is kept under. What the source
 * reads decides which files a pull request governs, so a policy file or
 * servers' folder moved makes every stored result stale, the unrelated ones
 * included.
 */
function checkedResultKey(
  source: PolicySource,
  pull: Pick<CheckedPull, "head" | "result">,
) {
  return checkKey(
    "checked",
    "v4",
    source.organizationId,
    source.repo,
    source.ref ?? "",
    source.path,
    serverRulesFolderOf(source),
    String(source.githubAppConfigId ?? ""),
    POLICY_CHECK_NAME,
    pull.head,
    pull.result,
  );
}

/** The conclusions a finished check passes with, as GitHub counts them. */
const PASSING = new Set(["success", "neutral", "skipped"]);

/**
 * How long a pull request opened moments ago waits before it merges: the
 * repository's own checks, a workflow among them, register a few seconds
 * after it opens, and a merge before then would not wait for them.
 */
const CHECKS_SETTLE = 30 * TimeInMs.Second;

/** Whether a pull request Archestra opened may merge now, by every check on it. */
export type MergeReadiness =
  | { state: "ready" }
  /** Checks still running, by name; none named while they register. */
  | { state: "waiting"; waitingFor: string[] }
  | { state: "failed"; failed: string[] }
  /** Held by what a person resolves on GitHub, such as a conflict or a draft. */
  | { state: "held"; reason: string };

/** The most pages of check runs read for one merge: 100 runs a page. */
const CHECK_RUN_PAGES = 10;

/**
 * Whether a pull request Archestra opened may merge now: it neither conflicts nor
 * is a draft, every check run on its head finished and passed, and GitHub's
 * merge state counts no other check or commit status that does not pass. One
 * opened moments ago waits for its checks to register. The token reads checks
 * and pull requests.
 */
export async function mergeReadiness(params: {
  token: string;
  base: string;
  number: number;
  head: string;
  openedAt?: number;
  signal?: AbortSignal;
}): Promise<MergeReadiness> {
  if (
    params.openedAt !== undefined &&
    Date.now() - params.openedAt < CHECKS_SETTLE
  )
    return { state: "waiting", waitingFor: [] };
  const { token, base, signal } = params;
  const checkRuns = (page: number) =>
    githubJson<{
      total_count?: number;
      check_runs?: Array<{
        name?: string;
        status?: string;
        conclusion?: string | null;
      }>;
    }>({
      token,
      url: `${base}/commits/${params.head}/check-runs?filter=latest&per_page=100&page=${page}`,
      signal,
      errors: githubSyncErrors,
    });
  const [first, pull] = await Promise.all([
    checkRuns(1),
    githubJson<{
      mergeable_state?: string;
      draft?: boolean;
      base?: { ref?: string };
    }>({
      token,
      url: `${base}/pulls/${params.number}`,
      signal,
      errors: githubSyncErrors,
    }),
  ]);
  // A conflict or a draft waits for a person, not for a check: the merge
  // would be refused, and a conflict does not even start the workflows.
  if (pull.draft || pull.mergeable_state === "draft")
    return {
      state: "held",
      reason: "it is a draft, which someone marks ready for review on GitHub",
    };
  if (pull.mergeable_state === "dirty")
    return {
      state: "held",
      reason: `it conflicts with the ${pull.base?.ref ?? "base"} branch, which someone with write access resolves on GitHub`,
    };
  // Every page: a check that failed past the first one holds the merge too.
  const listed = [...(first.check_runs ?? [])];
  const total = first.total_count ?? listed.length;
  for (let page = 2; listed.length < total && page <= CHECK_RUN_PAGES; page++) {
    const next = (await checkRuns(page)).check_runs ?? [];
    if (next.length === 0) break;
    listed.push(...next);
  }
  // Runs GitHub counts but the App did not read could be failing ones.
  if (listed.length < total)
    return {
      state: "held",
      reason: `GitHub lists ${total} checks on it, more than the App reads before a merge, so someone with write access merges it on GitHub`,
    };
  const running = new Set<string>();
  const failed = new Set<string>();
  for (const run of listed) {
    const name = run.name || "a check";
    if (run.status !== "completed") running.add(name);
    else if (!PASSING.has(run.conclusion ?? "")) failed.add(name);
  }
  if (failed.size > 0) return { state: "failed", failed: [...failed] };
  if (running.size > 0) return { state: "waiting", waitingFor: [...running] };
  // Commit statuses take a permission the App does not ask for to read, so
  // GitHub's own merge state stands for them: "unstable" is a check or status
  // that does not pass, "unknown" one not worked out yet.
  if (pull.mergeable_state === "unstable")
    return { state: "waiting", waitingFor: ["a commit status"] };
  if (pull.mergeable_state === "unknown")
    return { state: "waiting", waitingFor: [] };
  return { state: "ready" };
}

/**
 * A refused merge of one pull request Archestra opened, at its head: when, how
 * often, and why, in the user's terms. GitHub makes a new test-merge commit
 * after every refused merge, so this is kept by number and head, apart from
 * the check result, which follows the test-merge commit.
 */
export type MergeRefusal = {
  at: number;
  count: number;
  reason: string;
  /**
   * The branch ruleset takes the check from another GitHub App: nothing but
   * fixing the ruleset lets it merge, and that fix forgets the refusal.
   */
  ruleset?: boolean;
};

/** One repository's pull requests the App merges by itself and could not, by number. */
function stuckMergesKey(organizationId: string, repo: string) {
  return checkKey("merge-stuck", organizationId, repo);
}

/**
 * Why each pull request the App merges by itself has not merged, by its
 * number: a check that did not pass, a conflict, a merge GitHub refused.
 * One with nothing in its way is not listed.
 */
export async function stuckMergeReasons(source: {
  organizationId: string;
  repo: string;
}): Promise<Record<string, string>> {
  const stuck = await cacheManager
    .get<Record<string, string>>(
      stuckMergesKey(source.organizationId, source.repo),
    )
    .catch(() => undefined);
  return { ...stuck };
}

/** One repository's refused merges, by pull request number and head. */
function mergeRefusalsKey(organizationId: string, repo: string) {
  return checkKey("merge-refused", organizationId, repo);
}

function refusalSlot(pull: { number?: number; head: string }) {
  return `${pull.number ?? 0}:${pull.head}`;
}

/** The last refused merge of a pull request at its head, if any. */
export async function mergeRefusalOf(
  source: { organizationId: string; repo: string },
  pull: { number?: number; head: string },
): Promise<MergeRefusal | undefined> {
  const refusals = await cacheManager
    .get<Record<string, MergeRefusal>>(
      mergeRefusalsKey(source.organizationId, source.repo),
    )
    .catch(() => undefined);
  return refusals?.[refusalSlot(pull)];
}

async function recordMergeRefusal(
  source: { organizationId: string; repo: string },
  pull: { number?: number; head: string },
  refusal: Omit<MergeRefusal, "at">,
) {
  const key = mergeRefusalsKey(source.organizationId, source.repo);
  const refusals =
    (await cacheManager
      .get<Record<string, MergeRefusal>>(key)
      .catch(() => undefined)) ?? {};
  await cacheManager
    .set(
      key,
      { ...refusals, [refusalSlot(pull)]: { ...refusal, at: Date.now() } },
      CHECKED_TTL,
    )
    .catch((err) =>
      logger.warn(
        { organizationId: source.organizationId, err },
        "OpenAPPA could not record a refused merge",
      ),
    );
}

/**
 * Forget the refusals a ruleset caused: it requires the check from this App
 * now. True when there were any, so their pull requests are merged at once.
 */
async function forgetRulesetRefusals(
  organizationId: string,
  repo: string,
): Promise<boolean> {
  const key = mergeRefusalsKey(organizationId, repo);
  const refusals = await cacheManager
    .get<Record<string, MergeRefusal>>(key)
    .catch(() => undefined);
  if (!refusals) return false;
  const kept = Object.fromEntries(
    Object.entries(refusals).filter(([, refusal]) => !refusal.ruleset),
  );
  if (Object.keys(kept).length === Object.keys(refusals).length) return false;
  await cacheManager.set(key, kept, CHECKED_TTL).catch(() => undefined);
  return true;
}

/**
 * Check one organization's pull requests now, outside the minute's round:
 * one just opened, or a ruleset just fixed, need not wait for it. Failures
 * are logged; the minute's round checks them again.
 */
export function checkAppaPullRequestsSoon(organizationId: string) {
  return checkAppaGithubPullRequests(organizationId).catch((error) =>
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not check the policy repository's pull requests",
    ),
  );
}

/**
 * Check one organization's pull requests now because one the App opened is
 * ready to merge: whoever follows it need not wait for the minute's round.
 * One such round runs at a time for an organization; a look meanwhile waits
 * for it rather than start another.
 */
export function mergeReadyPullRequestsSoon(organizationId: string) {
  const running = mergeRounds.get(organizationId);
  if (running) return running;
  const round = checkAppaPullRequestsSoon(organizationId).finally(() =>
    mergeRounds.delete(organizationId),
  );
  mergeRounds.set(organizationId, round);
  return round;
}

const mergeRounds = new Map<string, Promise<unknown>>();

/**
 * Why GitHub refused a merge, in the user's terms. A ruleset that takes the
 * check from another App is named with its fix, since only that lets it
 * merge.
 */
function explainMergeRefusal(refused: { status: number; message?: string }): {
  reason: string;
  ruleset: boolean;
} {
  if (/not set by the expected GitHub App/i.test(refused.message ?? ""))
    return {
      ruleset: true,
      reason: `the branch ruleset takes the ${POLICY_CHECK_NAME} check from another GitHub App, so GitHub does not count the one this App posts. An administrator makes the ruleset take it from this App under Settings → Guardrails → Finish setup, and the App merges the pull request soon after`,
    };
  return { ruleset: false, reason: refusalReason(refused) };
}

/**
 * Why GitHub refused a merge, in its words where it gave any, as one line a
 * sentence can end: GitHub writes a rule's refusal as a heading that says
 * only that a rule refused, then the rules, each on a line that ends itself.
 */
function refusalReason(refused: { status: number; message?: string }): string {
  const lines = (refused.message ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const said = (
    lines.length > 1 && /^Repository rule violations found$/i.test(lines[0])
      ? lines.slice(1)
      : lines
  )
    .join(" ")
    .replace(/[.\s]+$/, "");
  return said
    ? `GitHub answered ${refused.status}: ${said}`
    : `GitHub answered ${refused.status}`;
}

/** The key under which a refused round of checks waits ten minutes. */
function refusedChecksKey(organizationId: string, repo: string) {
  return checkKey("refused", organizationId, repo);
}

/**
 * Forget a refusal: the App was just granted what it lacked, so the next
 * minute's round posts the checks instead of waiting out the ten minutes.
 */
async function forgetRefusedChecks(organizationId: string, repo: string) {
  await cacheManager
    .delete(refusedChecksKey(organizationId, repo))
    .catch((err) =>
      logger.warn(
        { organizationId, err },
        "OpenAPPA could not forget a refused policy check",
      ),
    );
}

/** A shared cache key for the policy check, from its parts. */
function checkKey(
  kind:
    | "checked"
    | "refused"
    | "merge"
    | "merge-refused"
    | "merge-stuck"
    | "resync"
    | "leftover"
    | "leftover-posted"
    | "leftover-read"
    | "self-service-seen"
    | "setup-posted",
  ...parts: string[]
) {
  return `${CacheKey.OpenAppaPolicyCheck}-${kind}-${createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")}` as const;
}

async function refuseChecks(params: {
  key: AllowedCacheKey;
  organizationId: string;
  reason: string;
}) {
  logger.warn(
    { organizationId: params.organizationId, reason: params.reason },
    "OpenAPPA cannot check the policy repository's pull requests; it asks again in ten minutes",
  );
  await cacheManager
    .set(params.key, { reason: params.reason }, REFUSED_TTL)
    .catch((err) =>
      logger.warn(
        { organizationId: params.organizationId, err },
        "OpenAPPA could not record a refused policy check",
      ),
    );
}

/**
 * What a pull's checks depend on besides the commit checked: the accepted
 * commit, whose files the current policy folds in; the composition the
 * organization serves; and the battery packages and credential bindings it
 * holds, which a pull request can use before the served policy does, such as
 * a package uploaded after the pull request first named it.
 */
async function deploymentState(
  organizationId: string,
  sourceCommit: string,
): Promise<string> {
  const [served, packages, bindings] = await Promise.all([
    OpenAppaEffectivePolicyModel.findState(organizationId),
    OpenAppaBatteryPackageModel.list(organizationId),
    OpenAppaCredentialBindingModel.list(organizationId),
  ]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        sourceCommit,
        served?.rootRevision ?? null,
        served?.contentHash ?? null,
        served?.installFingerprint ?? null,
        packages.map((stored) => stored.contentHash).sort(),
        bindings.map((binding) => [binding.variable, binding.credentialKey]),
      ]),
    )
    .digest("hex");
}

type PullOutcome =
  /**
   * Passed; `skipped` when the pull request changes nothing Git sync reads,
   * or when self-service is off and a leftover rule still asks for the
   * check, which `title` and `reason` then say.
   */
  | { accepted: true; skipped?: true; title?: string; reason?: string }
  | { accepted: false; title?: string; reason: string };

type CheckedPull = {
  head: string;
  /** The pull request's number and head branch, where the host gives them. */
  number?: number;
  ref?: string;
  /** The commit checked: GitHub's merge result when it has one, else the head. */
  result: string;
  /** When it was opened, where the host says: its checks register after it. */
  openedAt?: number;
  post: (outcome: PullOutcome) => Promise<void>;
  /**
   * The files Git sync reads that the pull request changes, and, for one
   * Archestra opened, whether the person who asked may change them; null for
   * a read that failed for now. Absent where the host cannot tell, in which
   * case the policy is checked for every pull request.
   */
  judge?: () => Promise<Judged | null>;
};

/**
 * What a pull request changes that Git sync reads, whether it may, and
 * whether auto-merge may take it: one this deployment's App opened on a
 * branch it opens for a change, for a member it names.
 */
type Judged = {
  governed: string[];
  outcome: PullOutcome;
  autoMergeable: boolean;
  /** A verified carry-over of a server's guardrails, which merges whoever asked. */
  carryOver?: boolean;
  /**
   * A verified pull request that brings the environments' folders in line
   * with the environments in Archestra, which merges whoever asked.
   */
  mirror?: boolean;
  /**
   * The verified move of the servers' rules files into the environments'
   * folders, which changes no ruling: it merges while auto-merge is on.
   */
  move?: boolean;
};

export type PolicySource = RepositorySource & {
  path: string;
  ref: string | null;
  validationDirectory?: string | null;
  selfServiceDirectory?: string | null;
  /** The pull request setup opened, while it waits for its merge. */
  setupPullRequestNumber?: number | null;
};

/** An outcome as stored, or null for one that is not in yet. */
function verdict<Extra extends object>(
  outcome: PullOutcome | null,
  extra: Extra & { checkedAt: number },
): (Verdict & Extra) | null {
  if (!outcome) return null;
  return {
    accepted: outcome.accepted,
    title: outcome.accepted ? null : (outcome.title ?? null),
    reason: outcome.accepted ? null : outcome.reason,
    ...extra,
  };
}

/** Whether a pull would accept the policy at `commitSha`; null for a passing failure. */
async function outcomeAt(params: {
  source: PolicySource;
  commitSha: string;
}): Promise<PullOutcome | null> {
  const { source } = params;
  // The policy file is read like an include entry beside it.
  const name = source.path.slice(source.path.lastIndexOf("/") + 1);
  try {
    const content = (
      await openappaRepositoryIncludes.read({
        source,
        commit: params.commitSha,
        paths: [name],
      })
    ).get(name);
    if (content === undefined)
      return {
        accepted: false,
        reason: `${source.path} is not in this pull request's result`,
      };
    await checkCommitPolicy({
      organizationId: source.organizationId,
      source,
      commitSha: params.commitSha,
      content,
    });
    return { accepted: true };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return { accepted: false, reason: error.message };
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not check a policy pull request",
    );
    return null;
  }
}

function checkSummary(outcome: PullOutcome) {
  if (outcome.accepted && outcome.title && outcome.reason)
    return { title: outcome.title, summary: outcome.reason };
  if (outcome.accepted && outcome.skipped)
    return {
      title: "No policy files changed",
      summary: `This pull request changes nothing Git sync reads: not the policy file, no file it includes, no MCP server rules file and no validation. ${archestraMcpBranding.appName} checked nothing.`,
    };
  return outcome.accepted
    ? {
        title: "Git sync would accept this policy",
        summary: `${archestraMcpBranding.appName} checked the policy this pull request would merge, with every file it includes, as Git sync checks a commit before applying it.`,
      }
    : {
        title: outcome.title ?? "Git sync would refuse this policy",
        summary: outcome.reason,
      };
}

async function githubPullRequests(
  source: PolicySource,
): Promise<CheckedPull[]> {
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    pull_requests: "read",
    checks: "write",
  });
  if (!token) return [];
  const base = `${api}/repos/${source.repo}`;
  const checkName = POLICY_CHECK_NAME;
  const appId = await checkIntegrationId(source);
  const branch =
    source.ref ??
    (
      await githubJson<{ default_branch: string }>({
        url: base,
        token,
        errors: githubSyncErrors,
      })
    ).default_branch;
  const pulls = await githubJson<
    Array<{
      number?: number;
      head?: { sha?: string; ref?: string };
      merge_commit_sha?: string | null;
      created_at?: string;
      user?: { id?: number; login?: string; type?: string } | null;
    }>
  >({
    url: `${base}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=${MAX_CHECKED_PULLS}`,
    token,
    errors: async ({ status }) =>
      status === 401 || status === 403
        ? new CheckRefused(status)
        : new ApiError(502, `GitHub returned HTTP ${status}`),
  });
  const checked = pulls.flatMap((pull): CheckedPull[] => {
    const head = pull.head?.sha;
    if (!head || !/^[a-f0-9]{40}$/.test(head)) return [];
    const merged = pull.merge_commit_sha;
    const number = pull.number;
    const ref = pull.head?.ref;
    return [
      {
        head,
        ...(number ? { number } : {}),
        ...(ref ? { ref } : {}),
        result: merged && /^[a-f0-9]{40}$/.test(merged) ? merged : head,
        ...(pull.created_at && !Number.isNaN(Date.parse(pull.created_at))
          ? { openedAt: Date.parse(pull.created_at) }
          : {}),
        post: (outcome) =>
          postGithubCheck({ base, token, head, appId, outcome, checkName }),
        ...(number
          ? {
              judge: () =>
                judgeGithubPull({
                  source,
                  token,
                  api,
                  base,
                  number,
                  ref: ref ?? null,
                  head,
                  branch,
                  user: pull.user ?? null,
                }),
            }
          : {}),
      },
    ];
  });
  return checked;
}

// --- Authorship: who asked for a pull request, and whether they may ---

type GithubPullUser = { id?: number; login?: string; type?: string };

/**
 * Whether the person behind a pull request may change what it changes: each
 * server rules file takes edit access to that server in the MCP registry,
 * and the policy file, any other `.toml` beside it and the validations take
 * the guardrailsPolicy:update permission. Files Git sync never reads are
 * nobody's concern here.
 *
 * Who asked is read from what GitHub vouches for. A pull request Archestra
 * opened, from the APPA Keeper or Settings, is made of commits GitHub signed
 * for Archestra's credential, whose author is the person who asked; any other
 * commit on it means someone else pushed, and the pull request is refused.
 * A pull request a person opened is theirs, found by the GitHub account they
 * connected in Archestra. Null for a read that failed for now.
 */
/**
 * What a pull request changes that Git sync reads, and whether the person who
 * asked may change it. Who asked is judged for a pull request Archestra
 * opened, from the APPA Keeper or Settings: its commits are signed by GitHub
 * for Archestra's App, and their author is the requester, who must still
 * hold edit access to each MCP server whose file it changes (the policy file
 * and the rest take guardrailsPolicy:update); a commit someone else pushed
 * onto that branch refuses it. A pull request a person opened on GitHub is
 * the repository's own business: who may open and merge one is decided by
 * GitHub's permissions and reviews, and this check reads its policy alone.
 * Null for a read that failed for now.
 */
async function judgeGithubPull(params: {
  source: PolicySource;
  token: string;
  api: string;
  base: string;
  number: number;
  /** The head branch: only a branch Archestra opens for a change is auto-merged. */
  ref: string | null;
  /** The head commit, and the branch the pull request merges into. */
  head: string;
  branch: string;
  user: GithubPullUser | null;
}): Promise<Judged | null> {
  const { source, token, base, number } = params;
  const appName = archestraMcpBranding.appName;
  const changed = await pagedGithub<{
    filename?: string;
    previous_filename?: string;
  }>({
    token,
    url: `${base}/pulls/${number}/files`,
    max: MAX_PULL_FILES,
  });
  if (changed === null) return null;
  // A pull request just opened can list no files for a moment, before GitHub
  // has its diff: one that says it changes files is checked next minute
  // rather than passed as changing nothing.
  if (changed.length === 0) {
    const opened = await githubCall<{ changed_files?: number }>({
      token,
      url: `${base}/pulls/${number}`,
    }).catch(() => null);
    if (!opened?.ok) return null;
    if ((opened.body.changed_files ?? 0) > 0) {
      logger.debug(
        { organizationId: source.organizationId, number },
        "A pull request lists no files yet; its check waits for the next minute",
      );
      return null;
    }
  }
  if (changed === "over")
    return {
      governed: [],
      autoMergeable: false,
      outcome: {
        accepted: false,
        title: "This pull request changes too many files to check",
        reason: `${appName} checks who may change each file in a pull request of up to ${MAX_PULL_FILES} files. Split this one.`,
      },
    };
  const governed = governedFiles(
    source,
    changed.flatMap((file) =>
      [file.filename, file.previous_filename].filter(
        (path): path is string => typeof path === "string",
      ),
    ),
  );
  const paths = governed.map((file) => file.path);
  if (governed.length === 0)
    return {
      governed: paths,
      autoMergeable: false,
      outcome: { accepted: true },
    };
  const own = await ownIdentity({ source });
  if (own === null) return null;
  const byArchestra =
    own !== undefined &&
    own.login.toLowerCase() === params.user?.login?.toLowerCase();
  if (!byArchestra)
    return {
      governed: paths,
      autoMergeable: false,
      outcome: { accepted: true },
    };
  // The environments' folders brought in line with the environments in
  // Archestra change no rule: whoever created, renamed or deleted an
  // environment brings them along, once the change is shown to be that.
  if (params.ref === ENVIRONMENTS_BRANCH) {
    const mirrored = await judgeEnvironmentsMirror({
      source,
      token,
      base,
      number,
      own,
      changed,
    });
    if (mirrored === null) return null;
    return {
      governed: paths,
      autoMergeable: false,
      ...(mirrored.accepted ? { mirror: true } : {}),
      outcome: mirrored,
    };
  }
  // The servers' rules files moved from beside the policy into the
  // environments' folders change no ruling. Once the pull request is shown
  // to be exactly the move Archestra proposes, the App merges it while
  // auto-merge is on, and people review and merge it otherwise.
  if (params.ref === ENVIRONMENTS_MOVE_BRANCH) {
    const moved = await judgeEnvironmentsMove({
      source,
      token,
      base,
      number,
      own,
      changed,
    });
    if (moved === null) return null;
    return {
      governed: paths,
      autoMergeable: false,
      ...(moved.accepted ? { move: true } : {}),
      outcome: moved,
    };
  }
  // A server's guardrails carried over to its clone or its new name are the
  // policy as it was: whoever cloned or renamed the server may carry them,
  // once the change is shown to be that carry-over and nothing more.
  if (isCarryOverBranch(params.ref ?? "")) {
    const carried = await judgeCarryOver({
      source,
      token,
      base,
      number,
      own,
      changed,
    });
    if (carried === null) return null;
    return {
      governed: paths,
      autoMergeable: false,
      ...(carried.accepted ? { carryOver: true } : {}),
      outcome: carried,
    };
  }
  const requester = await archestraPullRequester({
    ...params,
    own,
    governed,
    // The setup pull request, and the include a pull proposed for
    // self-service: setup and the switch took the permission, not a person.
    setup:
      source.setupPullRequestNumber === number ||
      params.ref === SELF_SERVICE_INCLUDE_BRANCH,
  });
  if (requester === null) return null;
  if ("refused" in requester)
    return {
      governed: paths,
      autoMergeable: false,
      outcome: requester.refused,
    };
  if ("setup" in requester)
    return {
      governed: paths,
      autoMergeable: false,
      outcome: { accepted: true },
    };
  const { userId, email } = requester;
  // The validations that go along with the servers' rules the pull request
  // moves into environments' folders take what moving those rules takes,
  // and nothing more: each copy is the built-in environment's validation as it was.
  const alongside = await validationsTakenAlong({ ...params, governed });
  if (alongside === null) return null;
  const judged = governed.filter((file) => !alongside.has(file.path));
  // An environment's folder is that environment's: who may change each of
  // its files is judged against it alone.
  const inEnvironments = judged.filter((file) => file.environment);
  if (inEnvironments.length > 0) {
    const refusal = await environmentFilesRefusal({
      source,
      base,
      head: params.head,
      branch: params.branch,
      ref: params.ref,
      userId,
      email,
      files: inEnvironments,
    });
    if (refusal === null) return null;
    if (refusal)
      return { governed: paths, autoMergeable: false, outcome: refusal };
  }
  // A server's rules file beside the policy that the pull request
  // removes once every environment with a server it governs holds all its
  // rules in its own folder rules no call any more: removing it takes no
  // access to those servers. One that some call is still ruled by is judged
  // as any change to it.
  const removable = await shadowedRootFiles({
    ...params,
    files: judged.filter(
      (file) => !file.environment && file.namespace !== null,
    ),
  });
  if (removable === null) return null;
  const beside = judged.filter(
    (file) => !file.environment && !removable.has(file.path),
  );
  const prefixes = beside.some((file) => file.namespace !== null)
    ? await catalogToolPrefixes(source.organizationId)
    : null;
  // The names the policy in force binds: a file named for one governs the
  // servers it is bound to.
  const aliases = prefixes
    ? serverAliases(
        (await guardrailsPolicyService.get(source.organizationId)).content,
      )
    : new Map<string, string[]>();
  // The files that are the policy's own matter: the policy file, the rest
  // beside it, the validations, and a server file that governs no server.
  const policyFiles: string[] = [];
  for (const file of beside) {
    const servers =
      file.namespace && prefixes
        ? await rulesFileServers({
            organizationId: source.organizationId,
            namespace: file.namespace,
            aliases,
            prefixes,
          })
        : [];
    if (
      !file.namespace ||
      !prefixes ||
      servers.length === 0 ||
      reachesBuiltInTools(
        reachedBy({ aliases, namespace: file.namespace }),
        prefixes,
      )
    ) {
      // No server is governed by it, or the built-in tools are: the policy's
      // own matter.
      policyFiles.push(file.path);
      continue;
    }
    // The file governs every server its name reaches, so the requester needs
    // edit access to each one that owns it.
    const refused = await ownersNotEditable({
      organizationId: source.organizationId,
      userId,
      servers,
    });
    if (refused.length > 0)
      return {
        governed: paths,
        autoMergeable: false,
        outcome: {
          accepted: false,
          title: "The requester may not change these rules",
          reason: `${email} may not change ${file.path}: that takes edit access to ${await ownersAsNamedFor(
            {
              organizationId: source.organizationId,
              userId,
              servers: refused,
            },
          )} in the MCP registry.`,
        },
      };
  }
  if (policyFiles.length > 0) {
    const permissions = await RoleCompositionModel.getUserPermissions({
      userId,
      organizationId: source.organizationId,
    });
    if (!permissions.guardrailsPolicy?.includes("update")) {
      // A server's editor may change the policy file only to attach or
      // detach a bundled battery for servers they may edit, from a server's
      // branch, while self-service is in force.
      const batteries =
        policyFiles.length === 1 &&
        policyFiles[0] === source.path &&
        isServerRulesBranch(params.ref ?? "") &&
        selfServiceActive(
          await OpenAppaGithubSyncModel.find(source.organizationId),
        )
          ? await batteryChangeRefusal({
              ...params,
              userId,
              email,
              prefixes:
                prefixes ?? (await catalogToolPrefixes(source.organizationId)),
            })
          : undefined;
      if (batteries === null) return null;
      if (batteries !== false)
        return {
          governed: paths,
          autoMergeable: false,
          outcome: batteries ?? {
            accepted: false,
            title: "The requester may not change the policy",
            reason: `${email} may not change ${policyFiles[0] ?? source.path}: that takes the guardrailsPolicy:update permission.`,
          },
        };
    }
  }
  return {
    governed: paths,
    // Opened by the App for a member who may make the change: auto-merge
    // takes it only on a branch Archestra opens for a change, never on the
    // setup, the template files or the self-service include.
    autoMergeable: isChangeBranch(params.ref ?? ""),
    outcome: { accepted: true },
  };
}

/**
 * Whether a member without the permission to update guardrails may make a
 * pull request's change to the policy file: false when it only attaches or
 * detaches bundled batteries for MCP servers they may edit, else the refusal
 * to post. Null for a read that failed for now.
 */
async function batteryChangeRefusal(params: {
  source: PolicySource;
  base: string;
  head: string;
  branch: string;
  userId: string;
  email: string;
  prefixes: Awaited<ReturnType<typeof catalogToolPrefixes>>;
}): Promise<PullOutcome | false | null> {
  const { source, base, prefixes } = params;
  const refuse = (reason: string): PullOutcome => ({
    accepted: false,
    title: "The requester may not change the policy",
    reason: `${params.email} may not change ${source.path}: ${reason}. Anything else there takes the guardrailsPolicy:update permission.`,
  });
  // The policy file before and after is read with a token for the
  // repository's contents: the check's own token posts checks and reads pull
  // requests, and GitHub refuses it the files.
  const { token } = await resolveOpenAppaGithubAccess(source, {
    contents: "read",
  });
  if (!token) return null;
  const compared = await githubCall<{ merge_base_commit?: { sha?: string } }>({
    token,
    url: `${base}/compare/${encodeURIComponent(params.branch)}...${params.head}`,
  }).catch(() => null);
  const mergeBase = compared?.ok ? compared.body.merge_base_commit?.sha : null;
  if (!mergeBase || !/^[a-f0-9]{40}$/.test(mergeBase)) {
    logger.warn(
      {
        organizationId: source.organizationId,
        repo: source.repo,
        status: compared?.status,
        message: compared && !compared.ok ? compared.message : undefined,
      },
      "OpenAPPA could not compare a pull request with its base branch to check a battery change; it tries again next minute",
    );
    return null;
  }
  let before: string | null;
  let after: string | null;
  try {
    [before, after] = await Promise.all([
      githubFileAt({ base, token, commit: mergeBase, path: source.path }),
      githubFileAt({ base, token, commit: params.head, path: source.path }),
    ]);
  } catch (err) {
    logger.warn(
      { organizationId: source.organizationId, repo: source.repo, err },
      "OpenAPPA could not read the policy file of a pull request to check a battery change; it tries again next minute",
    );
    return null;
  }
  if (before === null || after === null)
    return refuse("it adds or removes the policy file");
  // What every battery either version includes declares, uploaded packages
  // too: a binding another battery declares is that battery's server list.
  let included: Map<string, readonly string[] | null>;
  try {
    const resolutions = await Promise.all(
      [before, after].map((content) =>
        openappaDeclarations.resolve({
          organizationId: source.organizationId,
          content,
        }),
      ),
    );
    included = new Map(
      resolutions.flatMap(({ entries }) =>
        entries.map(
          ({ entry, battery }) => [entry, battery?.namespaces ?? null] as const,
        ),
      ),
    );
  } catch (err) {
    logger.warn(
      { organizationId: source.organizationId, repo: source.repo, err },
      "OpenAPPA could not read the batteries a pull request's policy file includes to check a battery change; it tries again next minute",
    );
    return null;
  }
  const change = await batteryRootChange({
    before,
    after,
    namespacesOf: async (name) =>
      (
        await openappaDeclarations.resolveInstalled({
          organizationId: source.organizationId,
          name,
          packageHash: null,
        })
      )?.namespaces ?? null,
    // A repository file folds in rules, not a battery.
    includedNamespacesOf: async (entry) =>
      openappaRepositoryIncludes.isRepositoryFile(entry)
        ? []
        : (included.get(entry) ?? null),
  });
  if ("refused" in change) return refuse(change.refused);
  // A binding that appears or goes also moves the rules written under the
  // battery's own name: a server whose tools carry that name is held too.
  const touched = new Set([
    ...change.prefixes,
    ...[...change.selves].filter(
      (namespace) => prefixes.byPrefix.get(namespace)?.size,
    ),
  ]);
  for (const prefix of touched) {
    // A target is a tool prefix, or one environment's server of it.
    const target = namespaceParts(prefix);
    const servers = governsBuiltInTools(target.prefix, prefixes)
      ? []
      : await targetServers({
          organizationId: source.organizationId,
          targets: [target],
          prefixes,
        });
    if (!servers.some((server) => server.owner))
      return refuse(
        `it changes the batteries of the tool prefix ${JSON.stringify(prefix)}, which no MCP server a member may edit carries`,
      );
    // As a server's rules file: the editors of every server that owns the
    // prefix change its batteries.
    const refused = await ownersNotEditable({
      organizationId: source.organizationId,
      userId: params.userId,
      servers,
    });
    if (refused.length > 0)
      return refuse(
        `changing the batteries of ${prefix} takes edit access to ${await ownersAsNamedFor(
          {
            organizationId: source.organizationId,
            userId: params.userId,
            servers: refused,
          },
        )} in the MCP registry`,
      );
  }
  return false;
}

/** A changed file Git sync reads, and what it is to the policy. */
type GovernedFile = {
  /** Its path in the repository. */
  path: string;
  /** A server rules file's namespace; null for any other file. */
  namespace: string | null;
  /** Where it sits in an environment's folder, with its policy-relative path. */
  environment?: EnvironmentPath & { path: string };
};

/**
 * The changed files Git sync reads, with the rules namespace of each server
 * rules file: the policy file and any `.toml` beside or below it, and the
 * validations folder.
 */
function governedFiles(source: PolicySource, paths: string[]): GovernedFile[] {
  const folder = repositoryPath(source, "");
  // From the repository's root, as the validations are read; empty when
  // they are turned off.
  const validations = source.validationDirectory ?? VALIDATION_DIRECTORY;
  const within = (path: string, parent: string) =>
    parent === "" || path === parent || path.startsWith(`${parent}/`);
  // Sync reads the `.appa` files directly in the validations folder and
  // nothing else there: a README beside them is not the policy's. An
  // environment's own validations are in its folder, and judged with it.
  const validation = (path: string) =>
    validations !== "" &&
    path.startsWith(`${validations}/`) &&
    path.endsWith(".appa") &&
    !path.slice(validations.length + 1).includes("/");
  const servers = serverRulesFolderOf(source);
  const seen = new Set<string>();
  return paths.flatMap((path) => {
    if (seen.has(path)) return [];
    seen.add(path);
    const relative = folder === "" ? path : path.slice(folder.length + 1);
    // An environment's folder: its servers' files are server files, in that
    // environment alone, and the rest is that environment's policy.
    const environment = within(path, folder)
      ? environmentPathOf(relative, servers)
      : null;
    if (environment && (environment.file !== "other" || path.endsWith(".toml")))
      return [
        {
          path,
          namespace: environment.namespace ?? null,
          environment: { ...environment, path: relative },
        },
      ];
    if (within(path, folder) && isServerRulesFile(servers, relative))
      return [{ path, namespace: serverRulesNamespace(servers, relative) }];
    if (
      path === source.path ||
      (within(path, folder) && path.endsWith(".toml")) ||
      validation(path)
    )
      return [{ path, namespace: null }];
    return [];
  });
}

/**
 * The member who asked for a pull request Archestra's App opened, read from
 * its commits: every one must be signed by GitHub for the App, which signs a
 * commit the App makes through its API as its author (the committer is the
 * App, or GitHub's own web-flow on the Contents API), and the trailer
 * Archestra wrote into each message names the member. Otherwise why that
 * cannot be told; null for a read that failed for now.
 */
async function archestraPullRequester(params: {
  source: PolicySource;
  token: string;
  base: string;
  number: number;
  own: { login: string };
  governed: Array<{ path: string }>;
  /** The source's own setup pull request. */
  setup: boolean;
}): Promise<
  | { userId: string; email: string }
  | { refused: PullOutcome }
  | { setup: true }
  | null
> {
  const { source, token, base, number, own } = params;
  const appName = archestraMcpBranding.appName;
  const commits = await pagedGithub<{
    sha?: string;
    commit?: {
      message?: string;
      verification?: { verified?: boolean };
    };
    author?: { login?: string } | null;
    committer?: { login?: string } | null;
  }>({ token, url: `${base}/pulls/${number}/commits`, max: MAX_PULL_COMMITS });
  if (commits === null) return null;
  const ours = (login: string | undefined) =>
    login?.toLowerCase() === own.login.toLowerCase();
  const foreign =
    commits === "over" ||
    commits.some(
      (entry) =>
        entry.commit?.verification?.verified !== true ||
        !(ours(entry.author?.login) || ours(entry.committer?.login)),
    );
  if (foreign)
    return {
      refused: {
        accepted: false,
        title: "Could not tell who asked for this change",
        reason: `This pull request has commits ${appName} did not make, so ${appName} cannot tell who asked for them. Propose the change again from the APPA Keeper or Settings → Guardrails, or open a pull request as yourself.`,
      },
    };
  const emails = new Set(
    commits.map((entry) => requesterOf(entry.commit?.message)),
  );
  const [email] = [...emails];
  // A setup pull request opened before setup named who asked for it: setup
  // itself took the permission to set the policy. So did turning
  // self-service on, for the include a pull proposes with no requester.
  if (params.setup && emails.size === 1 && !email) return { setup: true };
  const member =
    emails.size === 1 && email
      ? await MemberModel.findByIdOrEmail(email, source.organizationId)
      : null;
  if (member) return { userId: member.id, email: member.email };
  return {
    refused: {
      accepted: false,
      title: "Could not tell who asked for this change",
      reason: `${appName} opened this pull request for someone who is no longer a member. Propose the change again from the APPA Keeper or Settings → Guardrails.`,
    },
  };
}

/**
 * Whether a pull request on a carry-over branch is what it says: an MCP
 * server's guardrails carried over to its clone or its new name, and nothing
 * more. It holds one commit GitHub signed for the App, whose trailer names
 * the carry-over, and each file it changes is exactly that carry-over of the
 * same file at the commit it was made on: the server's own rules file copied
 * or moved under the other prefix, every other policy file rewritten for it.
 * A move takes its prefix only from a server that no longer has it. Who asked
 * is not judged: whoever may clone or rename a server carries its guardrails
 * along. Null for a read that failed for now.
 */
async function judgeCarryOver(params: {
  source: PolicySource;
  token: string;
  base: string;
  number: number;
  own: { login: string };
  changed: ReadonlyArray<{ filename?: string; previous_filename?: string }>;
}): Promise<PullOutcome | null> {
  const { source, own } = params;
  const appName = archestraMcpBranding.appName;
  const refused = (reason: string): PullOutcome => ({
    accepted: false,
    title:
      "This pull request is not only a carry-over of a server's guardrails",
    reason,
  });
  const commits = await pagedGithub<{
    sha?: string;
    parents?: Array<{ sha?: string }>;
    commit?: { message?: string; verification?: { verified?: boolean } };
    author?: { login?: string } | null;
    committer?: { login?: string } | null;
  }>({
    token: params.token,
    url: `${params.base}/pulls/${params.number}/commits`,
    max: MAX_PULL_COMMITS,
  });
  if (commits === null) return null;
  const ours = (login: string | undefined) =>
    login?.toLowerCase() === own.login.toLowerCase();
  const commit = commits === "over" || commits.length !== 1 ? null : commits[0];
  if (
    !commit ||
    commit.commit?.verification?.verified !== true ||
    !(ours(commit.author?.login) || ours(commit.committer?.login))
  )
    return refused(
      `It has commits ${appName} did not make, so it is not the carry-over ${appName} opened. Close it; clone or rename the server again to carry its guardrails over.`,
    );
  const carry = carryOverOf(commit.commit?.message);
  // The same carry-over in the environments' folders, beside the root's or,
  // for a clone into another environment under the same prefix, alone.
  const folderCarry = folderCarryOverOf(commit.commit?.message);
  const head = commit.sha ?? "";
  const parent = commit.parents?.[0]?.sha ?? "";
  const shas = /^[a-f0-9]{40}$/.test(head) && /^[a-f0-9]{40}$/.test(parent);
  // A deleted server's guardrails commented out, or back on its restore.
  const deletion =
    carry || folderCarry ? null : guardrailsDeletionOf(commit.commit?.message);
  if (deletion && shas)
    return judgeDeletionChange({ ...params, head, parent, deletion, refused });
  if ((!carry && !folderCarry) || !shas)
    return refused(`Its commit names no carry-over ${appName} can read.`);
  if (carry) {
    const prefixes = await catalogToolPrefixes(source.organizationId, {
      targets: [carry.from, carry.to],
      catalogIds: [],
    });
    // Rules for a prefix govern every server whose tools carry it: carried to
    // one that two servers carry, they would change the other one's too.
    if ((prefixes.byPrefix.get(carry.to)?.size ?? 0) > 1)
      return refused(
        `More than one MCP server's tools carry the prefix ${carry.to}__, so rules carried over to it would govern each of them.`,
      );
    if (carry.mode === "move" && prefixes.byPrefix.get(carry.from)?.size)
      return refused(
        `An MCP server's tools still carry the prefix ${carry.from}__, so its rules cannot move to ${carry.to}__.`,
      );
  }
  // A carry-over under the same prefix touches the environments' folders
  // only; under another prefix the root's carry-over goes with it, between
  // the same two prefixes.
  if (
    folderCarry &&
    (folderCarry.from === folderCarry.to
      ? carry !== null
      : carry?.from !== folderCarry.from || carry?.to !== folderCarry.to)
  )
    return refused(
      `Its commit names carry-overs ${appName} does not make together.`,
    );
  const named = (carry ?? folderCarry) as { from: string; to: string };
  const what =
    folderCarry && folderCarry.mode !== "move"
      ? folderCarry.mode === "clone"
        ? "a copy"
        : "a rename"
      : carry?.mode === "copy"
        ? "a copy"
        : "a move";
  const notOnly = (path: string) =>
    refused(
      `${path} is not ${what} of the guardrails of the ${named.from}__ tools to ${named.to}__ and nothing more.`,
    );
  const changedPaths = policyPathsOf(source, params.changed);
  if ("outside" in changedPaths)
    return refused(
      `It changes ${changedPaths.outside}, which is outside the policy.`,
    );
  const paths = changedPaths.inside;
  // Out of the built-in environment, whose policy is the root: the move of
  // that one server's rules into its environment's folder, made again at
  // the commit it was made on.
  if (
    folderCarry?.mode === "move" &&
    folderCarry.source === DEFAULT_ENVIRONMENT_KEY
  )
    return judgeServerLeavingDefault({
      source,
      head,
      parent,
      carry: folderCarry,
      paths,
      refused,
    });
  const servers = serverRulesFolderOf(source);
  const fromFile = serverRulesPath(servers, named.from);
  const toFile = serverRulesPath(servers, named.to);
  const root = source.path.slice(source.path.lastIndexOf("/") + 1);
  let after: Map<string, string>;
  let before: Map<string, string>;
  // What the carry-over writes in the environments' folders, made again at
  // the commit it was made on.
  let folderPlan: Awaited<ReturnType<typeof carriedFolderFiles>> | null = null;
  try {
    [after, before] = await Promise.all(
      [head, parent].map((commitSha) =>
        openappaRepositoryIncludes.read({
          source,
          commit: commitSha,
          paths: [...new Set([...paths, fromFile])],
        }),
      ),
    );
    if (folderCarry) {
      const live = await liveEnvironmentNames(source.organizationId);
      folderPlan = await carriedFolderFiles({
        carry: folderCarry,
        rootCarry: carry,
        organizationId: source.organizationId,
        rootName: root,
        servers,
        listings: await openappaRepositoryIncludes.environmentFolders({
          source,
          commit: parent,
        }),
        read: (wanted) =>
          openappaRepositoryIncludes.read({
            source,
            commit: parent,
            paths: [...wanted],
          }),
        environment: async (key) => ({
          name: live.get(key) ?? key,
          level: (
            await guardrailsPolicyService.getLevel({
              organizationId: source.organizationId,
              environment: key,
            })
          ).content,
        }),
      });
    }
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return refused(error.message);
    return null;
  }
  if (folderPlan && "refusal" in folderPlan)
    return refused(
      folderPlan.refusal === "conflict"
        ? `The guardrails of the ${named.from}__ tools use the annotator ${folderPlan.annotator}, which the environment they go to declares differently.`
        : folderPlan.refusal === "held"
          ? `The environment the ${named.from}__ tools go to holds rules under that name already, and its commit does not say which ones stand.`
          : `The guardrails of the ${named.from}__ tools cannot follow the server into that environment as they are.`,
    );
  const folderFiles =
    folderPlan && "files" in folderPlan ? folderPlan.files : null;
  // Written into the policy every environment follows, a moved server's
  // rules would rule another server of its name too. Where that policy held
  // rules under the name already, each such server follows them as it did.
  if (
    folderCarry?.mode === "move" &&
    folderCarry.target === DEFAULT_ENVIRONMENT_KEY &&
    folderPlan &&
    "files" in folderPlan &&
    !folderPlan.held
  ) {
    const carrying = await catalogToolPrefixes(source.organizationId, {
      targets: [folderCarry.to],
      catalogIds: [],
    });
    if ((carrying.byPrefix.get(folderCarry.to)?.size ?? 0) > 1)
      return refused(
        `More than one MCP server's tools carry the prefix ${folderCarry.to}__, so rules moved into the policy every environment follows would govern each of them.`,
      );
  }
  const carriesFile = paths.has(toFile);
  const ownFile = before.get(fromFile);
  for (const path of paths) {
    // A file in an environment's folder, or one beside the policy that a
    // move into the built-in environment writes: exactly what the
    // carry-over writes there.
    if (folderFiles?.has(path) || environmentPathOf(path, servers) !== null) {
      const expected = folderFiles?.get(path);
      if (expected === undefined || expected !== (after.get(path) ?? null))
        return notOnly(path);
      continue;
    }
    // The root's files change only with the root's own carry-over.
    if (!carry) return notOnly(path);
    const was = before.get(path) ?? null;
    // What the carry-over makes of this file: the server's own file under
    // the other prefix, over one a deletion commented out whole, the
    // server's file gone after a move, or another policy file with the
    // server's names carried over. Undefined: a file a carry-over never
    // changes.
    const expected =
      path === toFile
        ? (was === null || !serverFileHoldsRules(was)) &&
          ownFile !== undefined &&
          serverFileHoldsRules(ownFile)
          ? withServerRulesPrefix({
              content: ownFile,
              from: carry.from,
              to: carry.to,
            })
          : undefined
        : path === fromFile
          ? carry.mode === "move" && carriesFile
            ? null
            : undefined
          : was !== null &&
              (path === root || path.endsWith(".toml")) &&
              !isServerRulesFile(servers, path)
            ? carriedPolicyText({
                content: was,
                mode: carry.mode,
                from: carry.from,
                to: carry.to,
                folder: servers,
                serverFile: path === root && carriesFile,
              })
            : undefined;
    if (expected === undefined || expected !== (after.get(path) ?? null))
      return notOnly(path);
  }
  // Every file the carry-over writes in a folder is in it.
  const missing = folderFiles
    ? [...folderFiles.keys()].find((path) => !paths.has(path))
    : undefined;
  if (missing !== undefined)
    return refused(
      `It leaves out ${missing}, which ${what.replace("a ", "the ")} of the guardrails of the ${named.from}__ tools writes.`,
    );
  return { accepted: true };
}

/**
 * Whether a pull request on a carry-over branch is what an MCP server that
 * left the built-in environment takes along, and nothing more: the rules
 * the policy holds for it and the policy's file for it, moved into the
 * folder of the environment it is in now as `plannedServerLeavingDefault`
 * moves them at the commit the pull request was made on. Null for a read
 * that failed for now.
 */
async function judgeServerLeavingDefault(params: {
  source: PolicySource;
  head: string;
  parent: string;
  carry: FolderCarryOver;
  /** Every file the pull request changes, by path from the policy's folder. */
  paths: ReadonlySet<string>;
  refused: (reason: string) => PullOutcome;
}): Promise<PullOutcome | null> {
  const { source, carry, paths, refused } = params;
  const what = `the move of the guardrails of the ${carry.from}__ tools out of the built-in environment's policy`;
  try {
    const expected = await (
      await port("environmentsMove")
    ).serverLeavingDefaultDocuments({
      organizationId: source.organizationId,
      parent: params.parent,
      environment: carry.target,
      prefix: carry.from,
      ...(carry.held ? { held: carry.held } : {}),
    });
    if (expected === null || expected.size === 0)
      return refused(
        `The guardrails of the ${carry.from}__ tools cannot follow the server into that environment as they are.`,
      );
    const after = await openappaRepositoryIncludes.read({
      source,
      commit: params.head,
      paths: [...new Set([...paths, ...expected.keys()])],
    });
    for (const path of paths)
      if (
        !expected.has(path) ||
        expected.get(path) !== (after.get(path) ?? null)
      )
        return refused(`${path} is not ${what} and nothing more.`);
    const missing = [...expected.keys()].find((path) => !paths.has(path));
    if (missing !== undefined)
      return refused(`It leaves out ${missing}, which ${what} writes.`);
    return { accepted: true };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return refused(error.message);
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not check the guardrails of a server that left the built-in environment; it tries again next minute",
    );
    return null;
  }
}

/**
 * Whether a pull request on a carry-over branch is a deleted server's
 * guardrails deleted, or commented out under the note its trailer names (as
 * deletions did before), or uncommented again when the server was restored,
 * and nothing more: each file it changes is exactly that change of the same
 * file at the commit it was made on, and the server's own file may go whole.
 * The rules go only while no server's tools carry the prefix, and come back
 * only while one does. Null for a read that failed for now.
 */
async function judgeDeletionChange(params: {
  source: PolicySource;
  head: string;
  parent: string;
  deletion: GuardrailsDeletion;
  changed: ReadonlyArray<{ filename?: string; previous_filename?: string }>;
  refused: (reason: string) => PullOutcome;
}): Promise<PullOutcome | null> {
  const { source, deletion, refused } = params;
  // A name with a `.` is one environment's server, and one no server carries
  // is a name an alias bound: neither is a tool prefix a server could carry.
  const prefixes =
    deletion.kind === "restore"
      ? [deletion.prefix]
      : deletion.names.filter((name) => !name.includes("."));
  const carried =
    prefixes.length === 0
      ? new Map<string, Set<string>>()
      : (
          await catalogToolPrefixes(source.organizationId, {
            targets: prefixes,
            catalogIds: [],
          })
        ).byPrefix;
  const stillCarried = prefixes.find((prefix) => carried.get(prefix)?.size);
  if (deletion.kind !== "restore" && stillCarried)
    return refused(
      `An MCP server's tools carry the prefix ${stillCarried}__ again, so its Guardrails rules stay in force.`,
    );
  if (deletion.kind === "restore" && !stillCarried)
    return refused(
      `No MCP server's tools carry the prefix ${deletion.prefix}__ any more, so its Guardrails rules stay commented out.`,
    );
  const changedPaths = policyPathsOf(source, params.changed);
  if ("outside" in changedPaths)
    return refused(
      `It changes ${changedPaths.outside}, which is outside the policy.`,
    );
  const paths = changedPaths.inside;
  const servers = serverRulesFolderOf(source);
  const root = source.path.slice(source.path.lastIndexOf("/") + 1);
  let after: Map<string, string>;
  let before: Map<string, string>;
  try {
    [after, before] = await Promise.all(
      [params.head, params.parent].map((commitSha) =>
        openappaRepositoryIncludes.read({
          source,
          commit: commitSha,
          paths: [...paths],
        }),
      ),
    );
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return refused(error.message);
    return null;
  }
  // The folder of the server's own environment, whose rules for it go too:
  // as it was at the commit the change was made on.
  let inFolder: {
    folder: string;
    prefix: string;
    rootBefore: string;
  } | null = null;
  if (deletion.kind === "remove" && deletion.environment) {
    const { key, prefix } = deletion.environment;
    const there =
      (
        await catalogToolPrefixes(source.organizationId, {
          targets: [prefix],
          catalogIds: [],
        })
      ).byPrefix.get(prefix) ?? [];
    for (const catalogId of there) {
      const other = await InternalMcpCatalogModel.findById(catalogId, {
        expandSecrets: false,
      });
      if (other && environmentKey(other.environmentId) === key)
        return refused(
          `An MCP server in that environment carries the prefix ${prefix}__ again, so its Guardrails rules there stay in force.`,
        );
    }
    try {
      const [listings, rootBefore] = await Promise.all([
        openappaRepositoryIncludes.environmentFolders({
          source,
          commit: params.parent,
        }),
        openappaRepositoryIncludes.read({
          source,
          commit: params.parent,
          paths: [root],
        }),
      ]);
      const folder = placedEnvironmentFolders({
        listings,
        organizationId: source.organizationId,
        wanted: [{ key, name: key }],
      }).get(key)?.from;
      if (!folder)
        return refused(
          "No folder is that of the environment whose Guardrails rules it deletes.",
        );
      inFolder = { folder, prefix, rootBefore: rootBefore.get(root) ?? "" };
    } catch (error) {
      if (error instanceof ApiError && error.statusCode < 500)
        return refused(error.message);
      return null;
    }
  }
  const nothingMore = (path: string) =>
    refused(
      `${path} is not the guardrails of ${deletion.kind === "remove" ? `${[...deletion.names, ...(deletion.names.length === 0 && deletion.environment ? [deletion.environment.prefix] : [])].join(", ")} deleted` : deletion.kind === "comment-out" ? `${deletion.names.join(", ")} commented out` : "the restored server uncommented"} and nothing more.`,
    );
  for (const path of paths) {
    const was = before.get(path);
    if (inFolder && path.startsWith(`${inFolder.folder}/`)) {
      const ownFile = `${inFolder.folder}/${serverRulesPath(servers, inFolder.prefix)}`;
      // Its file there goes whole, or stays without its rules.
      if (path === ownFile && was !== undefined && !after.has(path)) continue;
      const left =
        was === undefined
          ? undefined
          : path === ownFile
            ? withServerGuardrailsRemoved({
                content: was,
                prefix: [inFolder.prefix],
                annotators: true,
              })
            : path === `${inFolder.folder}/${ENVIRONMENT_POLICY_FILE}`
              ? withoutServerGuardrails({
                  root: inFolder.rootBefore,
                  level: was,
                  prefix: inFolder.prefix,
                })
              : undefined;
      if (
        left === undefined ||
        left === null ||
        left === was ||
        left !== after.get(path)
      )
        return nothingMore(path);
      continue;
    }
    // What the change makes of this file: its parts that are the server's
    // commented out, or back. A deleted server's own file takes its
    // annotators along; another server's file is never changed by a deletion.
    // Undefined: a file it never changes.
    let expected: string | null | undefined;
    if (was !== undefined && (path === root || path.endsWith(".toml"))) {
      const own =
        deletion.kind === "restore"
          ? []
          : deletion.names.filter(
              (name) => serverRulesPath(servers, name) === path,
            );
      if (deletion.kind === "remove") {
        // Its own file goes whole, or stays without its rules.
        if (own.length > 0 && !after.has(path)) continue;
        expected = withServerGuardrailsRemoved({
          content: was,
          prefix: own.length > 0 ? own : deletion.names,
          annotators: own.length > 0,
        });
        if (own.length === 0 && isServerRulesFile(servers, path))
          expected = undefined;
      } else if (deletion.kind === "restore")
        expected = withServerGuardrailsRestored({
          content: was,
          label: deletion.label,
          deleted: deletion.deleted,
        });
      else if (own.length > 0)
        expected = commentedOutServerFile({
          content: was,
          prefix: own,
          note: deletion.note,
        });
      else if (!isServerRulesFile(servers, path))
        expected = withServerGuardrailsCommentedOut({
          content: was,
          prefix: deletion.names,
          note: deletion.note,
        });
    }
    if (
      expected === undefined ||
      expected === null ||
      expected === was ||
      expected !== after.get(path)
    )
      return nothingMore(path);
  }
  return { accepted: true };
}

/**
 * Whether a pull request on the environments' branch is what it says: the
 * environments' folders brought in line with the environments in Archestra,
 * and nothing more. It holds one commit GitHub signed for the App, changes
 * only files under `environments/`, and each file it changes is one of
 * these at the commit it was made on: a manifest as Archestra writes it for
 * a live environment; a new folder's level as the environment's stored
 * level starts it; a renamed folder's files, the same bytes under the
 * folder's new name, and gone from its old one; a file gone from the folder
 * of an environment gone from Archestra, which leaves no folder for it.
 * No rule changes, so who asked is not judged. Null for a read that failed
 * for now.
 */
async function judgeEnvironmentsMirror(params: {
  source: PolicySource;
  token: string;
  base: string;
  number: number;
  own: { login: string };
  changed: ReadonlyArray<{ filename?: string; previous_filename?: string }>;
}): Promise<PullOutcome | null> {
  const { source, own } = params;
  const { organizationId } = source;
  const appName = archestraMcpBranding.appName;
  const refused = (reason: string): PullOutcome => ({
    accepted: false,
    title:
      "This pull request is not only the environments' folders brought in line",
    reason,
  });
  const commits = await pagedGithub<{
    sha?: string;
    parents?: Array<{ sha?: string }>;
    commit?: { verification?: { verified?: boolean } };
    author?: { login?: string } | null;
    committer?: { login?: string } | null;
  }>({
    token: params.token,
    url: `${params.base}/pulls/${params.number}/commits`,
    max: MAX_PULL_COMMITS,
  });
  if (commits === null) return null;
  const ours = (login: string | undefined) =>
    login?.toLowerCase() === own.login.toLowerCase();
  const commit = commits === "over" || commits.length !== 1 ? null : commits[0];
  const head = commit?.sha ?? "";
  const parent = commit?.parents?.[0]?.sha ?? "";
  if (
    !commit ||
    commit.commit?.verification?.verified !== true ||
    !(ours(commit.author?.login) || ours(commit.committer?.login)) ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !/^[a-f0-9]{40}$/.test(parent)
  )
    return refused(
      `It has commits ${appName} did not make, so it is not the pull request ${appName} opened. Close it: ${appName} opens a new one when an environment changes again.`,
    );
  const changedPaths = policyPathsOf(source, params.changed);
  if ("outside" in changedPaths)
    return refused(
      `It changes ${changedPaths.outside}, which is outside the policy.`,
    );
  const servers = serverRulesFolderOf(source);
  const paths = [...changedPaths.inside];
  const stray = paths.find((path) => !environmentPathOf(path, servers));
  if (stray)
    return refused(
      `It changes ${stray}, which is outside the environments' folders.`,
    );
  let manifests: { before: Map<string, string>; after: Map<string, string> };
  let texts: { before: Map<string, string>; after: Map<string, string> };
  // The folders the pull request leaves, with or without a manifest.
  let foldersAfter: Set<string>;
  try {
    const [listingsBefore, listingsAfter] = await Promise.all(
      [parent, head].map((commitSha) =>
        openappaRepositoryIncludes.environmentFolders({
          source,
          commit: commitSha,
        }),
      ),
    );
    manifests = {
      before: folderKeys(listingsBefore, organizationId),
      after: folderKeys(listingsAfter, organizationId),
    };
    foldersAfter = new Set(listingsAfter.map((listing) => listing.folder));
    // A renamed folder's file is read under both names, at both commits.
    const counterparts = paths.flatMap((path) => {
      const at = environmentPathOf(path, servers);
      if (!at) return [];
      const rest = path.slice(at.folder.length);
      const key =
        manifests.after.get(at.folder) ?? manifests.before.get(at.folder);
      return [
        ...folderOfKey(manifests.before, key),
        ...folderOfKey(manifests.after, key),
      ].map((folder) => `${folder}${rest}`);
    });
    const wanted = [...new Set([...paths, ...counterparts])];
    const [textsBefore, textsAfter] = await Promise.all(
      [parent, head].map((commitSha) =>
        openappaRepositoryIncludes.read({
          source,
          commit: commitSha,
          paths: wanted,
        }),
      ),
    );
    texts = {
      before: textsBefore as Map<string, string>,
      after: textsAfter as Map<string, string>,
    };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return refused(error.message);
    return null;
  }
  const [live, stored] = await Promise.all([
    liveEnvironmentNames(organizationId),
    storedLevels(organizationId),
  ]);
  for (const path of paths) {
    const at = environmentPathOf(path, servers);
    if (!at) continue;
    const rest = path.slice(at.folder.length);
    const before = texts.before.get(path) ?? null;
    const after = texts.after.get(path) ?? null;
    const notMirror = refused(
      `${path} is not ${appName}'s record of an environment, nor its folder moved under the environment's name, and nothing more.`,
    );
    if (at.file === "manifest" && after !== null) {
      if (!isArchestraManifest({ text: after, organizationId, live }))
        return notMirror;
      continue;
    }
    // A file that stays, or comes: a renamed folder's file in its new
    // folder, as it was in the old one, or a new folder's level.
    if (after !== null) {
      const key = manifests.after.get(at.folder);
      if (key === undefined) return notMirror;
      const [from] = folderOfKey(manifests.before, key);
      if (from !== undefined && from !== at.folder) {
        if (texts.before.get(`${from}${rest}`) !== after) return notMirror;
        continue;
      }
      if (
        from === undefined &&
        at.file === "level" &&
        after ===
          (await environmentLevelScaffold({
            level: stored.get(key) ?? "",
            servers,
          }))
      )
        continue;
      return notMirror;
    }
    // A file that goes: from the folder of an environment gone from
    // Archestra, which keeps no folder; or from a folder renamed away, where
    // the new folder holds it as it was, the manifest there naming the new
    // name.
    const key = manifests.before.get(at.folder);
    const [to] = folderOfKey(manifests.after, key);
    if (
      key !== undefined &&
      !live.has(key) &&
      to === undefined &&
      !foldersAfter.has(at.folder)
    )
      continue;
    if (
      key === undefined ||
      to === undefined ||
      to === at.folder ||
      (at.file !== "manifest" && texts.after.get(`${to}${rest}`) !== before)
    )
      return notMirror;
  }
  return { accepted: true };
}

/**
 * Whether a pull request on the move's branch is the move of the servers'
 * rules files into the environments' folders Archestra would propose on the
 * commit it was made on, and nothing more: one commit Archestra made, whose
 * files are exactly those the move writes, each with the same text. Null for
 * a read that failed for now.
 */
async function judgeEnvironmentsMove(params: {
  source: PolicySource;
  token: string;
  base: string;
  number: number;
  own: { login: string };
  changed: ReadonlyArray<{ filename?: string; previous_filename?: string }>;
}): Promise<PullOutcome | null> {
  const { source, own } = params;
  const appName = archestraMcpBranding.appName;
  const refused = (reason: string): PullOutcome => ({
    accepted: false,
    title:
      "This pull request is not only the move of the servers' rules into the environments' folders",
    reason,
  });
  const commits = await pagedGithub<{
    sha?: string;
    parents?: Array<{ sha?: string }>;
    commit?: { verification?: { verified?: boolean } };
    author?: { login?: string } | null;
    committer?: { login?: string } | null;
  }>({
    token: params.token,
    url: `${params.base}/pulls/${params.number}/commits`,
    max: MAX_PULL_COMMITS,
  });
  if (commits === null) return null;
  const ours = (login: string | undefined) =>
    login?.toLowerCase() === own.login.toLowerCase();
  const commit = commits === "over" || commits.length !== 1 ? null : commits[0];
  const head = commit?.sha ?? "";
  const parent = commit?.parents?.[0]?.sha ?? "";
  if (
    !commit ||
    commit.commit?.verification?.verified !== true ||
    !(ours(commit.author?.login) || ours(commit.committer?.login)) ||
    !/^[a-f0-9]{40}$/.test(head) ||
    !/^[a-f0-9]{40}$/.test(parent)
  )
    return refused(
      `It has commits ${appName} did not make, so it is not the pull request ${appName} opened. Close it: ${appName} proposes the move again after the next sync.`,
    );
  // Every file it changes, from the repository's root: the move also takes
  // validations out of the validations' directory, which may sit outside
  // the policy's folder, and the comparison below refuses any other path.
  const changedPaths = new Set(
    params.changed.flatMap((file) =>
      [file.filename, file.previous_filename].filter(
        (path): path is string => typeof path === "string",
      ),
    ),
  );
  try {
    const refusal = await (
      await port("environmentsMove")
    ).environmentsMoveRefusal({
      organizationId: source.organizationId,
      parent,
      head,
      paths: changedPaths,
    });
    return refusal === null ? { accepted: true } : refused(refusal);
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return refused(error.message);
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not check the move of the servers' rules; it tries again next minute",
    );
    return null;
  }
}

/**
 * The servers' rules files beside the policy that a pull request
 * removes and no call is ruled by any more: every environment with a server
 * such a file governs holds all its rules in its own folder at the pull
 * request's head, and nothing else keeps it (see `unshadowedRootFile`).
 * Empty when it removes none, or one some call is still ruled by; null for
 * a read that failed for now.
 */
async function shadowedRootFiles(params: {
  source: PolicySource;
  base: string;
  head: string;
  branch: string;
  files: ReadonlyArray<{ path: string }>;
}): Promise<Set<string> | null> {
  const { source } = params;
  if (params.files.length === 0) return new Set();
  // Read and judged by path from the policy's folder; returned as the
  // repository's paths, as the files came.
  const folder = repositoryPath(source, "");
  const relative = new Map(
    params.files.map((file) => [
      folder === "" ? file.path : file.path.slice(folder.length + 1),
      file.path,
    ]),
  );
  try {
    const paths = [...relative.keys()];
    const atHead = await openappaRepositoryIncludes.read({
      source,
      commit: params.head,
      paths,
    });
    const removed = paths.filter((path) => !atHead.has(path));
    if (removed.length === 0) return new Set();
    const parent = await mergeBaseOf(params);
    if (parent === null) return null;
    const unshadowed = await (
      await port("environmentsMove")
    ).unshadowedRootFile({
      organizationId: source.organizationId,
      parent,
      head: params.head,
      paths: removed,
    });
    // One file a call is still ruled by: every removed file is judged as a
    // change, and that one refuses the pull request with its reason.
    return unshadowed === null
      ? new Set(removed.map((path) => relative.get(path) ?? path))
      : new Set();
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500) return new Set();
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not read whether the removed server files still rule a call; it tries again next minute",
    );
    return null;
  }
}

/**
 * The validations a pull request copies into environments' folders and
 * removes from the built-in environment's that go along with the servers' rules it
 * moves there (see `validationsTakenAlong` of the environments' move), by
 * path. Empty when it changes none, or changes them another way; null for a
 * read that failed for now.
 */
async function validationsTakenAlong(params: {
  source: PolicySource;
  base: string;
  head: string;
  branch: string;
  governed: readonly GovernedFile[];
}): Promise<Set<string> | null> {
  const { source } = params;
  const paths = params.governed
    .filter(
      (file) =>
        file.path.endsWith(".appa") &&
        (file.environment
          ? file.environment.file === "validation"
          : file.namespace === null),
    )
    .map((file) => file.path);
  if (paths.length === 0) return new Set();
  try {
    const parent = await mergeBaseOf(params);
    if (parent === null) return null;
    return await (
      await port("environmentsMove")
    ).validationsTakenAlong({
      organizationId: source.organizationId,
      parent,
      head: params.head,
      paths,
    });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500) return new Set();
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not read whether a pull request's validations go along with the rules it moves; it tries again next minute",
    );
    return null;
  }
}

/**
 * Whether the member who asked may make a pull request's changes to the
 * environments' folders: false when they may, else the refusal to post; null
 * for a read that failed for now. A manifest is Archestra's record of the
 * environment and is accepted only as Archestra writes it. A server file in
 * an environment's folder takes what a server file takes, over that
 * environment's servers alone. A new folder's level as Archestra starts it
 * takes nothing more, nor does a server's branch that only includes the
 * folder's servers' files. Every other change is that environment's own
 * policy: the guardrailsPolicy:update permission, and access that lets the
 * member deploy MCP servers in the environment.
 */
async function environmentFilesRefusal(params: {
  source: PolicySource;
  base: string;
  head: string;
  branch: string;
  ref: string | null;
  userId: string;
  email: string;
  files: readonly GovernedFile[];
}): Promise<PullOutcome | false | null> {
  const { source, userId, email } = params;
  const { organizationId } = source;
  const appName = archestraMcpBranding.appName;
  const refuse = (path: string, reason: string): PullOutcome => ({
    accepted: false,
    title: "The requester may not change these rules",
    reason: `${email} may not change ${path}: ${reason}`,
  });
  const mergeBase = await mergeBaseOf(params);
  if (!mergeBase) return null;
  const relative = params.files.flatMap((file) =>
    file.environment ? [file.environment.path] : [],
  );
  let keys: { before: Map<string, string>; after: Map<string, string> };
  let texts: { before: Map<string, string>; after: Map<string, string> };
  try {
    const [keysBefore, keysAfter, textsBefore, textsAfter] = await Promise.all([
      ...[mergeBase, params.head].map(async (commit) =>
        folderKeys(
          await openappaRepositoryIncludes.environmentFolders({
            source,
            commit,
          }),
          organizationId,
        ),
      ),
      ...[mergeBase, params.head].map((commit) =>
        openappaRepositoryIncludes.read({ source, commit, paths: relative }),
      ),
    ]);
    keys = {
      before: keysBefore as Map<string, string>,
      after: keysAfter as Map<string, string>,
    };
    texts = {
      before: textsBefore as Map<string, string>,
      after: textsAfter as Map<string, string>,
    };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      return { accepted: false, reason: error.message };
    logger.warn(
      { organizationId, repo: source.repo, error },
      "OpenAPPA could not read the environments' folders of a pull request; it tries again next minute",
    );
    return null;
  }
  const [live, stored] = await Promise.all([
    liveEnvironmentNames(organizationId),
    storedLevels(organizationId),
  ]);
  const servers = serverRulesFolderOf(source);
  // What the member may do, read once and only when a file needs it.
  let permissions: Promise<{ update: boolean }> | undefined;
  const mayUpdate = async () => {
    permissions ??= RoleCompositionModel.getUserPermissions({
      userId,
      organizationId,
    }).then((granted) => ({
      update: granted.guardrailsPolicy?.includes("update") === true,
    }));
    return (await permissions).update;
  };
  /** What the member's own grants give them in that environment. */
  const levels = new Map<string, ReturnType<typeof levelAccess>>();
  const levelOf = (key: string) => {
    const read =
      levels.get(key) ??
      levelAccess({ organizationId, userId, environmentIds: [key] });
    levels.set(key, read);
    return read;
  };
  /** Whether the member may see that environment, as the Guardrails page shows it. */
  const maySee = async (key: string) => (await levelOf(key)).readable(key);
  /** Whether the member may change that environment's own policy. */
  const mayChange = async (key: string) => (await levelOf(key)).changeable(key);
  let prefixes: ToolPrefixes | undefined;
  let rootAliases: Map<string, string[]> | undefined;
  for (const file of params.files) {
    const at = file.environment;
    if (!at) continue;
    const key = keys.after.get(at.folder) ?? keys.before.get(at.folder) ?? null;
    const before = texts.before.get(at.path) ?? null;
    const after = texts.after.get(at.path) ?? null;
    if (at.file === "manifest") {
      if (
        after !== null &&
        isArchestraManifest({ text: after, organizationId, live })
      )
        continue;
      return refuse(
        file.path,
        `it names the environment its folder is for, and ${appName} writes it from the environment in Archestra. Create, rename or delete the environment in Archestra, and ${appName} proposes its folder's change.`,
      );
    }
    if (at.file === "level" && key !== null && after !== null) {
      // A new folder's level as Archestra starts it.
      if (
        !folderOfKey(keys.before, key).length &&
        after ===
          (await environmentLevelScaffold({
            level: stored.get(key) ?? "",
            servers,
          }))
      )
        continue;
      // A server's change that only includes the folder's servers' files.
      if (
        before !== null &&
        isServerRulesBranch(params.ref ?? "") &&
        after !== before &&
        after === (await environmentLevelScaffold({ level: before, servers }))
      )
        continue;
    }
    if (at.file === "server" && key !== null && at.namespace) {
      prefixes ??= await catalogToolPrefixes(organizationId);
      rootAliases ??= serverAliases(
        (await guardrailsPolicyService.get(organizationId)).content,
      );
      const aliases = new Map([
        ...rootAliases,
        ...serverAliases(stored.get(key) ?? ""),
      ]);
      const owners = (
        await rulesFileServers({
          organizationId,
          namespace: at.namespace,
          aliases,
          prefixes,
        })
      ).filter((server) => environmentKey(server.environmentId) === key);
      if (
        owners.length > 0 &&
        !reachesBuiltInTools(
          reachedBy({ aliases, namespace: at.namespace }),
          prefixes,
        )
      ) {
        // Its servers' editors change it, in an environment they may see.
        const notEditable = await ownersNotEditable({
          organizationId,
          userId,
          servers: owners,
        });
        const editor = notEditable.length === 0;
        if (editor && (await maySee(key))) continue;
        // Who may change this environment's own policy may write the same
        // rule there, so its servers' files are theirs to change too.
        if ((await mayUpdate()) && (await mayChange(key))) continue;
        return refuse(
          file.path,
          editor
            ? `that takes access to the ${live.get(key) ?? "removed"} environment.`
            : `that takes edit access to ${await ownersAsNamedFor({
                organizationId,
                userId,
                servers: notEditable,
              })} in the MCP registry.`,
        );
      }
    }
    // A server editor's change of which bundled batteries the environment
    // connects for its servers: held to the servers the requester may edit.
    if (
      at.file === "level" &&
      key !== null &&
      before !== null &&
      after !== null &&
      isServerRulesBranch(params.ref ?? "")
    ) {
      prefixes ??= await catalogToolPrefixes(organizationId);
      const connection = await connectionChangeBy({
        organizationId,
        userId,
        key,
        before,
        after,
        prefixes,
      });
      if (connection.kind === "refused")
        return refuse(file.path, connection.reason);
      if (connection.kind === "allowed" && (await maySee(key))) continue;
    }
    // The environment's own policy.
    if (!(await mayUpdate()))
      return refuse(
        file.path,
        "that takes the guardrailsPolicy:update permission.",
      );
    if (key !== null && !(await mayChange(key)))
      return refuse(
        file.path,
        `that takes access that lets them deploy MCP servers in the ${live.get(key) ?? "removed"} environment.`,
      );
  }
  return false;
}

/**
 * Whether a change to an environment's own policy is one a server's editor
 * may propose: it only connects bundled batteries for MCP servers of that
 * environment, or takes them off (`batteryRootChange`, read over the
 * environment's file), and the requester may edit every server whose
 * batteries it changes. A battery it connects reads the credentials bound
 * for that environment, so the requester must be able to use each one
 * already saved there. `other` for any other change, which takes the right
 * to change that environment's policy.
 *
 * @public — exported for testability
 */
export async function connectionChangeBy(params: {
  organizationId: string;
  userId: string;
  /** The environment's key. */
  key: string;
  before: string;
  after: string;
  prefixes: ToolPrefixes;
}): Promise<
  { kind: "allowed" } | { kind: "other" } | { kind: "refused"; reason: string }
> {
  const { organizationId, userId, key, prefixes } = params;
  const bundled = async (name: string) =>
    await openappaDeclarations.resolveInstalled({
      organizationId,
      name,
      packageHash: null,
    });
  const change = await batteryRootChange({
    before: params.before,
    after: params.after,
    namespacesOf: async (name) => (await bundled(name))?.namespaces ?? null,
    includedNamespacesOf: async (entry) => {
      // A repository file folds in rules, not a battery.
      if (openappaRepositoryIncludes.isRepositoryFile(entry)) return [];
      const name = bundledBatteryName(entry);
      return name === null ? null : ((await bundled(name))?.namespaces ?? null);
    },
  });
  if ("refused" in change) return { kind: "other" };
  const serversOf = async (prefix: string) =>
    governsBuiltInTools(prefix, prefixes)
      ? []
      : await targetServers({
          organizationId,
          targets: [{ prefix, environmentKey: key }],
          prefixes,
        });
  // A binding that appears or goes also moves the rules written under the
  // battery's own name: a server of the environment whose tools carry that
  // name is held too.
  const selves: string[] = [];
  for (const namespace of change.selves)
    if ((await serversOf(namespace)).length > 0) selves.push(namespace);
  const touched = new Set([...change.prefixes, ...selves]);
  if (touched.size === 0) return { kind: "other" };
  for (const prefix of touched) {
    const servers = await serversOf(prefix);
    // A name no server of the environment carries binds nothing there yet:
    // writing it is the environment's policy editors' to do.
    if (!servers.some((server) => server.owner)) return { kind: "other" };
    const refused = await ownersNotEditable({
      organizationId,
      userId,
      servers,
    });
    if (refused.length > 0)
      return {
        kind: "refused",
        reason: `changing the batteries of ${prefix} there takes edit access to ${await ownersAsNamedFor(
          { organizationId, userId, servers: refused },
        )} in the MCP registry.`,
      };
  }
  // A battery the change connects reads what is bound for the environment.
  const connected = new Set(levelBatteries(params.before));
  const added = levelBatteries(params.after).filter(
    (name) => !connected.has(name),
  );
  if (added.length > 0) {
    const bindings =
      await OpenAppaEnvironmentCredentialBindingModel.listForEnvironment({
        organizationId,
        environmentRef: key,
      });
    const keys: string[] = [];
    for (const name of added) {
      const battery = await bundled(name);
      const variables = battery ? declaredCredentials(battery) : [];
      keys.push(
        ...bindings
          .filter((binding) => variables.includes(binding.variable))
          .map((binding) => binding.credentialKey),
      );
    }
    const usable = await CredentialAccess.usableKeys({
      organizationId,
      userId,
      keys,
    });
    const withheld = keys.filter((bound) => !usable.has(bound));
    if (withheld.length > 0)
      return {
        kind: "refused",
        reason: `the batteries it connects would read the ${withheld.length === 1 ? "credential" : "credentials"} ${withheld.join(", ")} bound for that environment, which takes use access to ${withheld.length === 1 ? "it" : "them"}.`,
      };
  }
  return { kind: "allowed" };
}

/**
 * The organization's environments that have a folder now, by key, with
 * their names: the names manifests are written with, and checked against.
 * The built-in environment is not among them: its files are the policy's
 * own folder, whatever it is named.
 */
export async function liveEnvironmentNames(
  organizationId: string,
): Promise<Map<string, string>> {
  const environments =
    await EnvironmentModel.listForOrganization(organizationId);
  return new Map(
    environments.map(
      (environment) =>
        [environmentKey(environment.id), environment.name] as const,
    ),
  );
}

/** Each environment's level as stored, by key. */
async function storedLevels(
  organizationId: string,
): Promise<Map<string, string>> {
  return new Map(
    (
      await GuardrailsEnvironmentPolicyModel.findLatestForOrganization(
        organizationId,
      )
    ).map((level) => [level.environmentRef, level.content]),
  );
}

/**
 * The key of the environment each folder's manifest names for this
 * organization, by folder; a manifest marked deleted counts.
 */
function folderKeys(
  listings: readonly EnvironmentFolderListing[],
  organizationId: string,
): Map<string, string> {
  return new Map(
    [...environmentManifests(listings)].flatMap(([folder, manifest]) =>
      manifest.organization === null || manifest.organization === organizationId
        ? [[folder, manifest.key] as const]
        : [],
    ),
  );
}

/** The folders a key's manifest is in, by name; none for no key. */
function folderOfKey(
  keys: ReadonlyMap<string, string>,
  key: string | undefined | null,
): string[] {
  if (!key) return [];
  return [...keys]
    .filter(([, named]) => named === key)
    .map(([folder]) => folder)
    .sort();
}

/**
 * The commit a pull request's branch left the base branch at, read with a
 * token for the repository's contents: the check's own token posts checks
 * and reads pull requests. Null when GitHub cannot say now.
 */
async function mergeBaseOf(params: {
  source: PolicySource;
  base: string;
  branch: string;
  head: string;
}): Promise<string | null> {
  const { source } = params;
  const { token } = await resolveOpenAppaGithubAccess(source, {
    contents: "read",
  });
  if (!token) return null;
  const compared = await githubCall<{ merge_base_commit?: { sha?: string } }>({
    token,
    url: `${params.base}/compare/${encodeURIComponent(params.branch)}...${params.head}`,
  }).catch(() => null);
  const sha = compared?.ok ? compared.body.merge_base_commit?.sha : null;
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) {
    logger.warn(
      {
        organizationId: source.organizationId,
        repo: source.repo,
        status: compared?.status,
      },
      "OpenAPPA could not compare a pull request with its base branch; it tries again next minute",
    );
    return null;
  }
  return sha;
}

/**
 * The paths a pull request changes, beside the policy file, or the first one
 * outside the policy's folder.
 */
function policyPathsOf(
  source: PolicySource,
  changed: ReadonlyArray<{ filename?: string; previous_filename?: string }>,
): { inside: Set<string> } | { outside: string } {
  const folder = repositoryPath(source, "");
  const inside = new Set<string>();
  for (const file of changed)
    for (const path of [file.filename, file.previous_filename]) {
      if (typeof path !== "string") continue;
      const inPolicy =
        folder === ""
          ? path
          : path.startsWith(`${folder}/`)
            ? path.slice(folder.length + 1)
            : null;
      if (inPolicy === null) return { outside: path };
      inside.add(inPolicy);
    }
  return { inside };
}

/**
 * The GitHub account Archestra's App acts as, `<slug>[bot]`. Undefined
 * without an App, null for a read that failed for now.
 */
async function ownIdentity(params: {
  source: PolicySource;
}): Promise<{ login: string } | null | undefined> {
  const { source } = params;
  if (!source.githubAppConfigId) return undefined;
  try {
    const login = await githubAppLogin(source);
    return login ? { login } : undefined;
  } catch (error) {
    logger.warn(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not read the GitHub App's own login",
    );
    return null;
  }
}

/**
 * Every page of a GitHub list, up to `max` entries: "over" past that, null
 * when a page could not be read.
 */
async function pagedGithub<T>(params: {
  token: string;
  url: string;
  max: number;
}): Promise<T[] | "over" | null> {
  const all: T[] = [];
  for (let page = 1; all.length <= params.max; page++) {
    const read = await githubCall<T[]>({
      token: params.token,
      url: `${params.url}${params.url.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    });
    if (!read.ok || !Array.isArray(read.body)) return null;
    all.push(...read.body);
    if (read.body.length < 100) return all.length > params.max ? "over" : all;
  }
  return "over";
}

/**
 * The check run on a pull request's head, posted as the App. A run this App
 * already has on the head is updated in place, name included: GitHub never
 * removes a completed run, so a renamed check (ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME)
 * would otherwise leave its old self beside the new one on every open pull
 * request.
 */
async function postGithubCheck(params: {
  base: string;
  token: string;
  head: string;
  appId: number | undefined;
  outcome: PullOutcome;
  checkName: string;
}) {
  const { base, token, head, outcome } = params;
  const { title, summary } = checkSummary(outcome);
  const refused = async ({ status }: { status: number }) =>
    status === 403 || status === 404
      ? new CheckRefused(status)
      : new ApiError(502, `GitHub returned HTTP ${status}`);
  // Best effort: a listing that fails for now means a new run, which GitHub
  // shows in place of the earlier one of the same name.
  const existing = params.appId
    ? await githubCall<{ check_runs?: Array<{ id?: number }> }>({
        token,
        url: `${base}/commits/${head}/check-runs?app_id=${params.appId}&per_page=100`,
      }).catch(() => null)
    : null;
  const runs = (existing?.ok ? (existing.body.check_runs ?? []) : []).flatMap(
    (run) => (typeof run.id === "number" ? [run.id] : []),
  );
  const body = {
    name: params.checkName,
    status: "completed",
    conclusion: !outcome.accepted
      ? "failure"
      : outcome.skipped
        ? "skipped"
        : "success",
    output: { title, summary: summary.slice(0, 60_000) },
  };
  // Every run of this App on the head takes the name and the outcome, so a
  // run under an earlier name shows no stale verdict; GitHub shows the latest.
  if (runs.length > 0)
    for (const run of runs)
      await githubJson({
        url: `${base}/check-runs/${run}`,
        token,
        method: "PATCH",
        body,
        errors: refused,
      });
  else
    await githubJson({
      url: `${base}/check-runs`,
      token,
      method: "POST",
      body: { ...body, head_sha: head },
      errors: refused,
    });
}

/**
 * The stored bindings a pull would newly hand to an uploaded battery. The
 * pulled text names no credential (`credentialErrors` refuses it), so every
 * grant is a binding reaching an included battery. A bundled battery is code
 * this deployment ships and the binding was set for it; an uploaded package
 * reading a bound variable is code the repository chose, so the pull is
 * refused rather than left for someone to approve.
 */
function uploadedGrants(params: {
  local: PolicyResolution;
  pulled: PolicyResolution;
}): Array<{ battery: string; variable: string; key: string }> {
  const { local, pulled } = params;
  const uploaded = new Set(
    pulled.entries
      .filter((entry) => entry.source !== "bundled")
      .map((entry) => entry.name),
  );
  return addedGrants(
    openappaDeclarations.grants(local),
    openappaDeclarations.grants(pulled),
  ).filter((grant) => uploaded.has(grant.battery));
}

/**
 * The local text and the pulled one, resolved together with the stored
 * credential bindings applied: neither answers for the other.
 */
async function resolvePair(params: {
  organizationId: string;
  local: string;
  pulled: string;
}): Promise<{ local: PolicyResolution; pulled: PolicyResolution }> {
  const { organizationId } = params;
  const [local, pulled] = await Promise.all([
    openappaDeclarations.resolveWithBindings({
      organizationId,
      content: params.local,
    }),
    openappaDeclarations.resolveWithBindings({
      organizationId,
      content: params.pulled,
    }),
  ]);
  return { local: local.resolution, pulled: pulled.resolution };
}

async function saveSource(params: {
  organizationId: string;
  userId: string;
  source: AppaGithubSource & { setupPullRequestNumber?: number };
  /** The caller shares the Keeper itself, once the source proved to work. */
  deferKeeperShare?: boolean;
}): Promise<SyncRow | null> {
  // Auto-merge takes a GitHub App, which merges: a source saved without
  // one keeps it off, so a later switch to an App merges nothing nobody
  // asked for.
  params.source = {
    ...params.source,
    selfServiceAutoMerge:
      !!params.source.githubAppConfigId && params.source.selfServiceAutoMerge,
  };
  if (
    (params.source.githubPatId ||
      params.source.githubAppConfigId ||
      params.source.gitlabTokenId) &&
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "credential",
      "read",
    ))
  ) {
    throw new ApiError(403, "You do not have access to GitHub credentials");
  }
  if (params.source.gitlabTokenId) {
    // Resolve now to reject a missing, foreign or non-GitLab credential.
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: params.organizationId,
      gitlabTokenId: params.source.gitlabTokenId,
    });
    if (params.source.validationDirectory) {
      const ref =
        params.source.ref ??
        (await openappaGitlab.defaultBranch({
          access,
          repo: params.source.repo,
        }));
      await openappaGitlab.loadPolicyTests({
        access,
        repo: params.source.repo,
        commitSha: await openappaGitlab.branchCommit({
          access,
          repo: params.source.repo,
          branch: ref,
        }),
        directory: params.source.validationDirectory,
        allowEmpty: true,
      });
    }
    await beforeSourceChange(params.organizationId, params.source);
    return saveAndShareKeeper(params.organizationId, params.source, {
      deferShare: params.deferKeeperShare,
    });
  }
  // Resolve now to reject a missing or cross-organization credential, or an
  // App that cannot read the repository, before saving it.
  const { token, api } = await resolveOpenAppaGithubAccess(
    { ...params.source, organizationId: params.organizationId },
    { contents: "read" },
  );
  if (params.source.validationDirectory) {
    const response = await githubSourceFetch({
      url: `${api}/repos/${params.source.repo}/commits/${encodeURIComponent(params.source.ref ?? "HEAD")}`,
      token: token || undefined,
    });
    const bytes = await readResponseBodyWithLimit(response, 2 * 1024 * 1024);
    if (!bytes) throw new ApiError(400, "GitHub commit response is too large");
    const commit = JSON.parse(bytes.toString()) as { sha?: string };
    if (!commit.sha || !/^[a-f0-9]{40}$/.test(commit.sha))
      throw new ApiError(400, "GitHub returned an invalid commit");
    await loadAppaGithubPolicyTests({
      source: {
        ...params.source,
        organizationId: params.organizationId,
        sourceCommit: commit.sha,
      },
      directory: params.source.validationDirectory,
      allowEmpty: true,
    });
  }
  // Only now, with the new source checked: a save that fails leaves the
  // branch it would have left protected.
  await beforeSourceChange(params.organizationId, params.source);
  const before = await saveAndShareKeeper(
    params.organizationId,
    params.source,
    { deferShare: params.deferKeeperShare },
  );
  // Saved with auto-merge on, the App may just have been granted what it
  // lacked: the next minute's round tries the merge rather than waiting out
  // a hold. A save that failed above lifts nothing.
  if (params.source.selfServiceAutoMerge)
    await cacheManager
      .delete(heldMergesKey(params.organizationId, params.source.repo))
      .catch((err) =>
        logger.warn(
          { organizationId: params.organizationId, err },
          "OpenAPPA could not forget a held merge",
        ),
      );
  return before;
}

/** The policy at a GitHub source's ref, or the setup pull request's state while it is open. */
async function readGithubPolicy(params: {
  row: NonNullable<Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>>;
  repo: string;
  path: string;
}): Promise<
  | { pending: "open" | "closed" }
  | { pending: null; commitSha: string; content: string }
> {
  const { row, repo, path } = params;
  const { token, api } = await resolveOpenAppaGithubAccess(
    { ...row, repo },
    { contents: "read", pull_requests: "read" },
  );
  const base = `${api}/repos/${repo}`;
  if (row.setupPullRequestNumber) {
    const pull = await githubJson<{ merged?: boolean; state?: string }>({
      url: `${base}/pulls/${row.setupPullRequestNumber}`,
      token: token ?? "",
      errors: githubSyncErrors,
    });
    if (pull.merged !== true) {
      if (pull.state !== "open" && pull.state !== "closed")
        throw new ApiError(
          502,
          "GitHub returned an invalid setup pull request",
        );
      return { pending: pull.state };
    }
  }
  const commitResponse = await githubSourceFetch(
    {
      url: `${base}/commits/${encodeURIComponent(row.ref ?? "HEAD")}`,
      token: token || undefined,
    },
    row.ref
      ? `Repository not found: ${repo}, or its ${row.ref} branch. It may have been deleted or renamed, or the App lost access. Pick another with Edit source.`
      : `Repository not found: ${repo}. It may have been deleted or renamed, or the App lost access. Pick another with Edit source.`,
  );
  const commitBytes = await readResponseBodyWithLimit(
    commitResponse,
    2 * 1024 * 1024,
  );
  if (!commitBytes)
    throw new ApiError(400, "GitHub commit response is too large");
  const commit = JSON.parse(commitBytes.toString()) as { sha?: unknown };
  if (typeof commit.sha !== "string" || !/^[a-f0-9]{40}$/.test(commit.sha))
    throw new ApiError(400, "GitHub returned an invalid commit");
  const response = await githubSourceFetch(
    {
      url: `${base}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit.sha}`,
      token: token || undefined,
      accept: "application/vnd.github.raw+json",
    },
    `Policy file not found: ${path} in ${repo}. Check the policy file with Edit source.`,
  );
  const bytes = await readResponseBodyWithLimit(response, 1024 * 1024);
  if (!bytes) throw new ApiError(400, "APPA policy exceeds the 1 MiB limit");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { pending: null, commitSha: commit.sha, content };
}

/** Read from the credential's definition alone, so status reads never touch its secret. */
async function sourceWebOrigin(params: {
  organizationId: string;
  githubAppConfigId: string | null;
  gitlabTokenId: string | null;
}): Promise<{ webUrl: string; provider: "github" | "gitlab" }> {
  const id = params.gitlabTokenId ?? params.githubAppConfigId;
  const definition = id
    ? await RuntimeCredentialDefinitionModel.findById({
        id,
        organizationId: params.organizationId,
      })
    : null;
  if (params.gitlabTokenId)
    return {
      webUrl: gitHostFromUrl({
        provider: "gitlab",
        url: definition?.gitlabUrl,
      }).webUrl,
      provider: "gitlab",
    };
  return {
    webUrl: getGithubWebOrigin(definition?.githubUrl ?? undefined),
    provider: "github",
  };
}

function assertEnabled() {
  if (!enterpriseTier.isOpenappaActive())
    throw new ApiError(
      409,
      "Enable OpenAPPA on the server before configuring Git sync",
    );
}
async function recoverPristineTemplateRepository(params: {
  api: string;
  repo: string;
  token: string;
  error: ApiError;
}) {
  try {
    const repository = await githubJson<{
      full_name?: string;
      default_branch?: string;
      private?: boolean;
      template_repository?: { full_name?: string };
    }>({
      url: `${params.api}/repos/${params.repo}`,
      token: params.token,
      errors: githubSyncErrors,
    });
    if (
      !repository.private ||
      repository.full_name?.toLowerCase() !== params.repo.toLowerCase()
    )
      throw params.error;
    // A copy GitHub made from the template, or any private repository that
    // holds the template's example unchanged: both are fresh copies to seed.
    const existing = await githubJson<{ sha?: string }>({
      url: `${params.api}/repos/${params.repo}/contents/appa.toml`,
      token: params.token,
      errors: githubSyncErrors,
    });
    if (!existing.sha) throw params.error;
    if (existing.sha === templateExampleBlob()) return repository;
    if (
      repository.template_repository?.full_name?.toLowerCase() !==
      TEMPLATE_REPO.toLowerCase()
    )
      throw params.error;
    const template = await githubJson<{ sha?: string }>({
      url: `${params.api}/repos/${TEMPLATE_REPO}/contents/appa.toml`,
      token: params.token,
      errors: githubSyncErrors,
    });
    if (existing.sha !== template.sha) throw params.error;
    return repository;
  } catch {
    throw params.error;
  }
}

const TEMPLATE_REPO = OPENAPPA_TEMPLATE.repo;
const REPOSITORY_RULES =
  /repository rule violations|protected branch update failed|changes must be made through a pull request|required (?:status check|workflow)/i;

/**
 * Writes the bundled template, with the current policy as appa.toml, into an
 * empty repository. Only a contents write can start an empty repository, so
 * the first file goes in alone and the rest follow in one commit, through a
 * pull request when rules protect the branch. An App without the Workflows
 * permission gets everything but the validation workflow.
 */
async function seedEmptyRepository(params: {
  api: string;
  repo: string;
  token: string;
  policy: string;
  transferred: SetupFile[];
  /** What of them the pull request says it carries. */
  carried: SetupCarried;
}): Promise<{
  branch: string;
  setupPullRequestNumber?: number;
  setupCommit?: string;
}> {
  const { token } = params;
  const base = `${params.api}/repos/${params.repo}`;
  const files = OPENAPPA_TEMPLATE.files.map((file) =>
    file.path === "appa.toml" ? { ...file, content: params.policy } : file,
  );
  const [first, ...rest] = files;
  const initial = await githubJson<{ commit?: { sha?: string } }>({
    url: `${base}/contents/${first.path.split("/").map(encodeURIComponent).join("/")}`,
    token,
    method: "PUT",
    body: {
      message: "Start the OpenAPPA policy repository",
      content: Buffer.from(first.content).toString("base64"),
    },
    errors: githubSyncErrors,
  });
  const repository = await githubSetupRead<{ default_branch?: string }>({
    url: base,
    token,
  });
  const branch = repository.default_branch;
  const parent = initial.commit?.sha;
  if (!branch || !parent || !/^[a-f0-9]{40}$/.test(parent))
    throw new ApiError(502, "GitHub returned an unexpected repository");
  const message = "Add the OpenAPPA template and current policy";
  const { setupPullRequestNumber, setupCommit } = await commitSetupFiles({
    base,
    token,
    branch,
    parent,
    files: [...rest, ...params.transferred],
    message,
    pull: {
      title: message,
      body: setupPullBody(params.carried, false, "github"),
    },
    direct: true,
  });
  return { branch, setupPullRequestNumber, setupCommit };
}

/** A file setup writes into the policy repository, by its path there. */
type SetupFile = { path: string; content: string };

const SETUP_TITLE = "Seed current OpenAPPA policy";

/**
 * The setup commit's message names who set the sync up, in the trailer the
 * policy check reads a requester from, so the setup pull request gets the
 * check like any other Archestra opens.
 */
async function setupMessage(userId: string): Promise<string> {
  const requester = await UserModel.getById(userId);
  return requester ? withRequester(SETUP_TITLE, requester.email) : SETUP_TITLE;
}

/** One file's text at a commit, or null when the commit has no such file. */
async function githubFileAt(params: {
  base: string;
  token: string;
  commit: string;
  path: string;
}): Promise<string | null> {
  const response = await githubFetch({
    url: `${params.base}/contents/${params.path.split("/").map(encodeURIComponent).join("/")}?ref=${params.commit}`,
    token: params.token,
    accept: "application/vnd.github.raw+json",
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new ApiError(
      502,
      `GitHub returned HTTP ${response.status} for ${params.path}. Check repository access.`,
    );
  const bytes = await readResponseBodyWithLimit(response, 256 * 1024);
  return bytes ? bytes.toString("utf8") : "";
}

/**
 * What the current policy reads beside itself in its repository, read at the
 * commit Git sync accepted so a new repository composes the same policy:
 * every file its `include` list names (a glob's matches with it), and the
 * validations in the validation folder. Without a connected repository the
 * validations are the ones kept locally.
 */
type SetupTransfer = {
  /** By include entry, as the policy names it. */
  includes: Map<string, string>;
  /** The built-in environment's validations, by file name. */
  validations: SetupFile[];
  /**
   * The environments that keep validations of their own, or servers' files
   * in the repository left behind, so the same rules decide and are checked
   * for the same environment from the first pull. Their folders are named
   * once the repository they go to is known: `placedTransfer`.
   */
  environments: {
    organizationId: string;
    /** Every live environment, so a folder is named as their folders are. */
    live: Array<{ key: string; name: string }>;
    /** The servers' folder in each environment's folder, as its level includes it. */
    servers: string;
    own: Array<{
      key: string;
      /** The manifest that says whose folder it is, and the level kept for it. */
      manifest: string;
      level: string;
      /** The servers' files its level includes, by file name. */
      serverFiles: SetupFile[];
      /** Its validations, by file name. */
      validations: SetupFile[];
    }>;
  } | null;
};

async function collectSetupTransfer(params: {
  organizationId: string;
  /** The policy text setup writes, whose include list decides what comes along. */
  seed: string;
  /** The current policy, whose own includes must be readable; an entry only the seed adds has no files to carry yet. */
  current: string;
  /** The folder the new source keeps its servers' files in, when it names one. */
  servers?: string;
}): Promise<SetupTransfer> {
  const { organizationId } = params;
  const entries = repositoryIncludePaths(params.seed);
  const required = new Set(repositoryIncludePaths(params.current));
  const [current, suite] = await Promise.all([
    OpenAppaGithubSyncModel.find(organizationId),
    OpenAppaPolicyTestsModel.find(organizationId),
  ]);
  // The commit the files are read at, as a composition reads them: kept
  // after a disconnect, until another source replaces it.
  const accepted =
    current?.repo && current.sourceCommit
      ? { ...current, repo: current.repo, sourceCommit: current.sourceCommit }
      : null;
  const includes = new Map<string, string>();
  const missing = entries.find((entry) => required.has(entry));
  if (!accepted && missing !== undefined)
    throw new ApiError(
      409,
      `The current policy includes ${missing} from its repository, and Git sync has accepted no commit to copy it from. Connect the repository that holds it, or remove the include, before setting up another repository.`,
    );
  if (entries.length > 0 && accepted) {
    for (const [path, text] of await openappaRepositoryIncludes.read({
      source: accepted,
      commit: accepted.sourceCommit,
      paths: entries,
    }))
      includes.set(path, text);
  }
  const validations: SetupFile[] = [];
  const own = new Map<string, SetupFile[]>();
  const serverFiles = new Map<string, SetupFile[]>();
  const live = await liveEnvironmentNames(organizationId);
  if (accepted?.interval) {
    const directory = suite?.directory || VALIDATION_DIRECTORY;
    for (const file of await loadAppaGithubPolicyTests({
      source: accepted,
      directory,
      allowEmpty: true,
    }))
      validations.push({
        path: file.path.slice(directory.length + 1),
        content: file.content,
      });
    // Each environment's own, from its folder in the repository left behind.
    const folders = placedEnvironmentFolders({
      listings: await openappaRepositoryIncludes.environmentFolders({
        source: accepted,
        commit: accepted.sourceCommit,
      }),
      organizationId,
      wanted: [...live].map(([key, name]) => ({ key, name })),
    });
    // And the servers' files its level includes there: without them the
    // new repository would decide that environment's calls by fewer rules.
    const leftServers = serverRulesFolderOf(accepted);
    for (const [key, place] of folders) {
      if (place.from === null) continue;
      const folder = `${place.from}/${ENVIRONMENT_VALIDATIONS_FOLDER}`;
      const files = await openappaRepositoryIncludes.filesDirectlyIn({
        source: accepted,
        commit: accepted.sourceCommit,
        folder,
        suffix: ".appa",
      });
      if (files.size > 0)
        own.set(
          key,
          [...files].map(([path, content]) => ({
            path: path.slice(folder.length + 1),
            content,
          })),
        );
      const rules = `${place.from}/${leftServers}`;
      const ruleFiles = await openappaRepositoryIncludes.filesDirectlyIn({
        source: accepted,
        commit: accepted.sourceCommit,
        folder: rules,
        suffix: ".toml",
      });
      if (ruleFiles.size > 0)
        serverFiles.set(
          key,
          [...ruleFiles].map(([path, content]) => ({
            path: path.slice(rules.length + 1),
            content,
          })),
        );
    }
  } else {
    const kept = [...live.keys()].map((key) => ({
      environment: key,
      folder: localValidationFolder(key),
    }));
    for (const file of suite?.files ?? []) {
      const place = validationPlace({
        path: file.path,
        source: "local",
        directory: "",
        environments: kept,
      });
      // One kept for an environment that is gone is checked nowhere, and
      // stays behind.
      if ("error" in place) continue;
      const name = file.path.slice(file.path.lastIndexOf("/") + 1);
      const files =
        place.environment === null
          ? validations
          : (own.get(place.environment) ?? []);
      if (place.environment !== null) own.set(place.environment, files);
      if (files.some((other) => other.path === name))
        throw new ApiError(
          400,
          `Two validations are both named ${name}. Rename one before setting up the repository.`,
        );
      files.push({ path: name, content: file.content });
    }
  }
  const carried = [...new Set([...own.keys(), ...serverFiles.keys()])];
  if (carried.length === 0)
    return { includes, validations, environments: null };
  // An environment's validations go where its policy will be: a folder named
  // as the environments' folders are, with the manifest that says whose it
  // is and the level stored for it.
  const stored = await storedLevels(organizationId);
  const servers = serverRulesFolderOf({ selfServiceDirectory: params.servers });
  return {
    includes,
    validations,
    environments: {
      organizationId,
      live: [...live].map(([key, name]) => ({ key, name })),
      servers,
      own: await Promise.all(
        carried.map(async (key) => ({
          key,
          manifest: environmentManifestText({
            key,
            name: live.get(key) ?? "",
            organizationId,
          }),
          level: await environmentLevelScaffold({
            level: stored.get(key) ?? "",
            servers,
          }),
          serverFiles: serverFiles.get(key) ?? [],
          validations: own.get(key) ?? [],
        })),
      ),
    },
  };
}

/**
 * The transfer's files at their paths beside the policy file at `path`, and
 * what the pull request says of them. `listings` are the environments'
 * folders the repository holds already: an environment that has one there
 * keeps it, policy and servers' files, and gets its validations alone; any
 * other gets a folder of its own, with its manifest, level and servers'
 * files.
 */
function placedTransfer(
  transfer: SetupTransfer,
  target: { path: string; validationDirectory: string },
  listings: readonly EnvironmentFolderListing[] = [],
): { files: SetupFile[]; carried: SetupCarried } {
  const environments = transfer.environments;
  const placed = environments
    ? placedEnvironmentFolders({
        listings,
        organizationId: environments.organizationId,
        wanted: environments.live,
      })
    : new Map<string, { folder: string; from: string | null }>();
  const carried: SetupCarried = {
    included: transfer.includes.size,
    validations: transfer.validations.length,
    keptFolders: false,
  };
  const ofEnvironments = (environments?.own ?? []).flatMap((own) => {
    const place = placed.get(environmentKey(own.key));
    if (!place) return [];
    const folder = place.from ?? place.folder;
    carried.validations += own.validations.length;
    if (place.from === null) carried.included += own.serverFiles.length;
    else carried.keptFolders = true;
    return [
      ...(place.from === null
        ? [
            {
              path: `${folder}/${ENVIRONMENT_MANIFEST_FILE}`,
              content: own.manifest,
            },
            {
              path: `${folder}/${ENVIRONMENT_POLICY_FILE}`,
              content: own.level,
            },
            ...own.serverFiles.map((file) => ({
              path: `${folder}/${environments?.servers}/${file.path}`,
              content: file.content,
            })),
          ]
        : []),
      ...own.validations.map((file) => ({
        path: `${folder}/${ENVIRONMENT_VALIDATIONS_FOLDER}/${file.path}`,
        content: file.content,
      })),
    ];
  });
  return {
    files: [
      ...[...transfer.includes].map(([entry, content]) => ({
        path: repositoryPath({ path: target.path }, entry),
        content,
      })),
      ...transfer.validations.map((file) => ({
        path: `${target.validationDirectory}/${file.path}`,
        content: file.content,
      })),
      ...ofEnvironments.map((file) => ({
        path: repositoryPath({ path: target.path }, file.path),
        content: file.content,
      })),
    ],
    carried,
  };
}

/** What a setup pull request carries beside the policy, as its text says it. */
type SetupCarried = {
  /** Files the policy, or an environment's, reads beside itself. */
  included: number;
  validations: number;
  /** An environment's folder was in the repository already, and keeps its policy. */
  keptFolders: boolean;
};

/** What the setup pull request tells its reviewer. */
function setupPullBody(
  carried: SetupCarried,
  existing: boolean,
  host: "github" | "gitlab",
): string {
  const request = host === "gitlab" ? "merge request" : "pull request";
  const hostName = host === "gitlab" ? "GitLab" : "GitHub";
  const parts = [
    ...(carried.included === 0
      ? []
      : [
          `${carried.included === 1 ? "the file" : `the ${carried.included} files`} the policy reads beside itself`,
        ]),
    ...(carried.validations === 0
      ? []
      : [
          carried.validations === 1
            ? "the validation"
            : `the ${carried.validations} validations`,
        ]),
  ];
  const files =
    parts.length === 0 ? "" : ` It also carries ${parts.join(" and ")}.`;
  const kept = carried.keptFolders
    ? " An environment's folder this repository already holds keeps its own policy, and gets that environment's validations."
    : "";
  return existing
    ? `This ${request} puts your current OpenAPPA policy in place of the one in this repository.${files}${kept} Merge it as it is, or change this branch first to combine the two. Your current policy stays active until this ${request} is merged.`
    : `Review and merge this ${request} to finish ${hostName} policy sync setup.${files} Your current policy stays active until this ${request} is merged.`;
}

/** The commit a branch points at; `setup` waits for a repository GitHub is still creating. */
async function branchHead(params: {
  base: string;
  token: string;
  branch: string;
  setup?: boolean;
}): Promise<string> {
  const request = {
    url: `${params.base}/git/ref/heads/${params.branch.split("/").map(encodeURIComponent).join("/")}`,
    token: params.token,
  };
  const ref = params.setup
    ? await githubSetupRead<{ object?: { sha?: string } }>(request)
    : await githubJson<{ object?: { sha?: string } }>({
        ...request,
        errors: githubSyncErrors,
      });
  const sha = ref.object?.sha;
  if (!sha || !/^[a-f0-9]{40}$/.test(sha))
    throw new ApiError(502, "GitHub returned an invalid branch");
  return sha;
}

/** An entry of the repository's tree: a file, a link or a folder, with its mode. */
type TreeEntry = { path: string; type: string; mode?: string; sha?: string };

/** Everything the repository holds at `commit`, with each entry's mode. */
async function treeEntries(params: {
  base: string;
  token: string;
  commit: string;
}): Promise<TreeEntry[]> {
  const tree = await githubJson<{
    truncated?: boolean;
    tree?: Array<{ path?: string; type?: string; mode?: string }>;
  }>({
    url: `${params.base}/git/trees/${params.commit}?recursive=1`,
    token: params.token,
    errors: githubSyncErrors,
  });
  if (tree.truncated)
    throw new ApiError(
      400,
      "The repository holds too many files to read in one pass",
    );
  return (tree.tree ?? []).flatMap((entry) =>
    entry.path && entry.type
      ? [{ path: entry.path, type: entry.type, mode: entry.mode }]
      : [],
  );
}

/**
 * What setup removes from a repository whose policy includes globs: the
 * files those globs would read that it does not write. A path among the
 * written or removed ones that is not a regular file, a symbolic link or a
 * folder, is refused, as any proposal refuses it.
 */
async function strayFilesToRemove(params: {
  base: string;
  token: string;
  commit: string;
  content: string;
  policyPath: string;
  files: SetupFile[];
}): Promise<string[]> {
  if (!hasRepositoryIncludeGlob(params.content)) return [];
  const entries = await treeEntries(params);
  const remove = strayGlobMatches({
    content: params.content,
    policyPath: params.policyPath,
    paths: entries
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path),
    written: params.files.map((file) => file.path),
  });
  return remove;
}

/**
 * Refuse a setup write or removal at a path that is not a regular file, or
 * under a folder that is not a folder: a symbolic link or a submodule there
 * is left alone, as any proposal leaves it. Only the trees along the paths
 * are read, so a large repository costs a few small reads, and a path that
 * does not exist yet is fine: setup creates it.
 */
async function assertRegularSetupPaths(params: {
  base: string;
  token: string;
  commit: string;
  paths: string[];
}): Promise<void> {
  const trees = new Map<string, TreeEntry[]>();
  const read = async (sha: string) => {
    const cached = trees.get(sha);
    if (cached) return cached;
    const tree = await githubJson<{
      truncated?: boolean;
      tree?: Array<{
        path?: string;
        type?: string;
        mode?: string;
        sha?: string;
      }>;
    }>({
      url: `${params.base}/git/trees/${sha}`,
      token: params.token,
      errors: githubSyncErrors,
    });
    const entries = (tree.tree ?? []).flatMap((entry) =>
      entry.path && entry.type
        ? [
            {
              path: entry.path,
              type: entry.type,
              mode: entry.mode,
              sha: entry.sha,
            },
          ]
        : [],
    );
    trees.set(sha, entries);
    return entries;
  };
  for (const path of new Set(params.paths)) {
    const segments = path.split("/");
    let sha = params.commit;
    for (const [index, segment] of segments.entries()) {
      const entry = (await read(sha)).find((item) => item.path === segment);
      if (!entry) break;
      const last = index === segments.length - 1;
      const regular = last
        ? entry.type === "blob" &&
          (entry.mode === undefined || REGULAR_FILE_MODES.has(entry.mode))
        : entry.type === "tree";
      if (!regular)
        throw new ApiError(
          400,
          `${path} is not a regular file in the repository`,
        );
      if (last || !entry.sha) break;
      sha = entry.sha;
    }
  }
}

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/** The stray files to remove, once every written and removed path is checked. */
async function regularStrayFilesToRemove(params: {
  base: string;
  token: string;
  commit: string;
  content: string;
  policyPath: string;
  files: SetupFile[];
}): Promise<string[]> {
  const remove = await strayFilesToRemove(params);
  await assertRegularSetupPaths({
    base: params.base,
    token: params.token,
    commit: params.commit,
    paths: [...params.files.map((file) => file.path), ...remove],
  });
  return remove;
}

/**
 * One commit on top of `parent` that writes `files`, advanced onto `branch`
 * when `direct`, else proposed as a pull request against it; rules that
 * protect the branch turn a direct write into the pull request too. An App
 * without the Workflows permission gets everything but the validation
 * workflow. Files that leave the tree as it is make no commit at all.
 */
async function commitSetupFiles(params: {
  base: string;
  token: string;
  branch: string;
  parent: string;
  files: SetupFile[];
  /** Paths the commit removes. */
  remove?: string[];
  message: string;
  pull: { title: string; body: string };
  direct: boolean;
}): Promise<{ setupPullRequestNumber?: number; setupCommit?: string }> {
  const { base, token, branch, parent } = params;
  const files = firstFileAtEachPath(params.files);
  const removed = (params.remove ?? []).map((path) => ({
    path,
    mode: "100644",
    type: "blob",
    sha: null,
  }));
  const parentCommit = await githubJson<{ tree?: { sha?: string } }>({
    url: `${base}/git/commits/${parent}`,
    token,
    errors: githubSyncErrors,
  });
  const commitFiles = async (entries: SetupFile[]) => {
    const tree = await githubJson<{ sha: string }>({
      url: `${base}/git/trees`,
      token,
      method: "POST",
      body: {
        base_tree: parentCommit.tree?.sha,
        tree: [
          ...entries.map((file) => ({
            path: file.path,
            mode: "100644",
            type: "blob",
            content: file.content,
          })),
          ...removed,
        ],
      },
      errors: githubSyncErrors,
    });
    // Identical bytes make the same tree: nothing to commit, and GitHub
    // cannot open a pull request with an empty diff.
    if (tree.sha === parentCommit.tree?.sha) return null;
    return githubJson<{ sha: string }>({
      url: `${base}/git/commits`,
      token,
      method: "POST",
      body: { message: params.message, tree: tree.sha, parents: [parent] },
      errors: githubSyncErrors,
    });
  };
  const propose = async (sha: string) => {
    const head = `archestra/openappa-setup-${randomUUID()}`;
    await githubJson({
      url: `${base}/git/refs`,
      token,
      method: "POST",
      body: { ref: `refs/heads/${head}`, sha },
      errors: withGithubMessage((status, message) => {
        if (/workflow/i.test(message ?? "")) workflowRefused = true;
        return new ApiError(
          status === 422 ? 409 : 502,
          `GitHub returned HTTP ${status}. Check repository access and App permissions.`,
        );
      }),
    });
    const pull = await githubJson<{ number?: number }>({
      url: `${base}/pulls`,
      token,
      method: "POST",
      errors: githubSyncErrors,
      body: { ...params.pull, head, base: branch },
    });
    if (!Number.isSafeInteger(pull.number) || (pull.number ?? 0) <= 0)
      throw new ApiError(502, "GitHub returned an invalid pull request");
    return { setupPullRequestNumber: pull.number, setupCommit: sha };
  };
  let commit = await commitFiles(files);
  if (!commit) return {};
  // A workflow file takes the App's Workflows permission; without it the
  // proposal goes out with everything else, as a direct write does.
  let workflowRefused = false;
  if (!params.direct)
    try {
      return await propose(commit.sha);
    } catch (error) {
      if (
        !workflowRefused ||
        !files.some((file) => file.path.startsWith(".github/workflows/"))
      )
        throw error;
      commit = await commitFiles(
        files.filter((file) => !file.path.startsWith(".github/workflows/")),
      );
      if (!commit) return {};
      return propose(commit.sha);
    }
  let outcome: "rules" | "workflow" | null = null;
  const advance = (sha: string) =>
    githubJson({
      url: `${base}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
      token,
      method: "PATCH",
      body: { sha },
      errors: withGithubMessage((status, message) => {
        if (
          /workflow/i.test(message ?? "") &&
          !REPOSITORY_RULES.test(message ?? "")
        )
          outcome = "workflow";
        else if (
          [403, 409, 422].includes(status) &&
          REPOSITORY_RULES.test(message ?? "")
        )
          outcome = "rules";
        return new ApiError(
          502,
          `GitHub returned HTTP ${status} while committing the initial policy. Check repository access and App permissions.`,
        );
      }),
    });
  for (let attempt = 0; attempt < 2; attempt++) {
    outcome = null;
    try {
      await advance(commit.sha);
      return {};
    } catch (error) {
      if (outcome === "workflow" && attempt === 0) {
        // Only workflow files need that permission; a validation folder
        // under .github stays.
        commit = await commitFiles(
          files.filter((file) => !file.path.startsWith(".github/workflows/")),
        );
        if (!commit) return {};
        continue;
      }
      if (outcome !== "rules") throw error;
      return propose(commit.sha);
    }
  }
  throw new ApiError(502, "GitHub didn't accept the initial policy");
}
/** Where the template keeps policy validations; also the default elsewhere. */
const VALIDATION_DIRECTORY = "traces";

/** Read direct .appa files at the supplied pinned commit; no ref drift or writeback. */
export async function loadAppaGithubPolicyTests(params: {
  source: Pick<
    NonNullable<Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>>,
    | "interval"
    | "repo"
    | "sourceCommit"
    | "organizationId"
    | "githubPatId"
    | "githubAppConfigId"
    | "gitlabTokenId"
  >;
  directory: string;
  allowEmpty?: boolean;
}): Promise<{ path: string; content: string }[]> {
  const { source, directory } = params;
  if (!source.interval || !source.repo)
    throw new ApiError(
      409,
      "Connect a GitHub policy repository before loading tests",
    );
  if (!source.sourceCommit || !/^[a-f0-9]{40}$/.test(source.sourceCommit))
    throw new ApiError(409, "GitHub policy sync has no accepted commit yet");
  if (source.gitlabTokenId)
    return openappaGitlab.loadPolicyTests({
      access: await resolveOpenAppaGitlabAccess({
        organizationId: source.organizationId,
        gitlabTokenId: source.gitlabTokenId,
      }),
      repo: source.repo,
      commitSha: source.sourceCommit,
      directory,
      allowEmpty: params.allowEmpty,
    });
  const { token, api } = await resolveOpenAppaGithubAccess(
    { ...source, organizationId: source.organizationId },
    { contents: "read" },
  ).catch((err) => {
    if (err instanceof MissingGithubPermission) throw err;
    logger.warn({ err }, "OpenAPPA could not resolve the GitHub credential");
    // A credential that is gone is an answer; one GitHub could not be
    // asked for is a read to try again.
    throw new ApiError(
      err instanceof ApiError && err.statusCode < 500 ? 400 : 503,
      "The configured GitHub credential is unavailable",
    );
  });
  const signal = AbortSignal.timeout(20000);
  const base = `${api}/repos/${source.repo}/contents/`;
  const read = async (path: string, raw: boolean, limit: number) => {
    const response = await githubFetch({
      url: `${base}${path.split("/").map(encodeURIComponent).join("/")}?ref=${source.sourceCommit}`,
      token: token || undefined,
      accept: raw ? "application/vnd.github.raw+json" : undefined,
      signal,
    });
    // A used-up request quota arrives as 403 too: a read to try again,
    // not the credential's answer.
    if (
      response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after"))
    )
      throw new ApiError(
        503,
        "GitHub's request limit is used up, so the policy tests could not be loaded. Try again later.",
      );
    if (response.status === 401 || response.status === 403)
      throw new ApiError(
        400,
        "GitHub denied access to the policy tests; check the configured credential",
      );
    if (response.status === 404)
      throw new ApiError(
        404,
        "Policy test directory or file was not found at the accepted commit; check repository access and path",
      );
    if (!response.ok)
      throw new ApiError(
        // GitHub's own failure says nothing of the files: the read is one
        // to try again, not an answer.
        response.status >= 500 || response.status === 429 ? 503 : 400,
        `GitHub could not load policy tests (HTTP ${response.status})`,
      );
    const bytes = await readResponseBodyWithLimit(response, limit);
    if (!bytes)
      throw new ApiError(
        400,
        "GitHub policy test response exceeds the size limit",
      );
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ApiError(400, `${path} is not UTF-8 text`);
    }
  };
  let listing: string;
  try {
    listing = await read(directory, false, 262144);
  } catch (error) {
    // A folder not created yet holds no validations; they run once it exists.
    if (
      params.allowEmpty &&
      error instanceof ApiError &&
      error.statusCode === 404
    )
      return [];
    throw error;
  }
  const entries: unknown = JSON.parse(listing);
  if (!Array.isArray(entries))
    throw new ApiError(400, "Select a directory containing .appa files");
  if (entries.length >= 1000)
    throw new ApiError(
      400,
      "GitHub directory listing may be truncated; choose a smaller test directory",
    );
  const paths = entries
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const file = entry as { type?: unknown; path?: unknown; size?: unknown };
      if (
        file.type !== "file" ||
        typeof file.path !== "string" ||
        !file.path.endsWith(".appa")
      )
        return [];
      if (
        !file.path.startsWith(`${directory}/`) ||
        file.path.slice(directory.length + 1).includes("/")
      )
        throw new ApiError(400, "GitHub returned an unexpected test path");
      if (typeof file.size !== "number" || file.size > 65536)
        throw new ApiError(400, "A policy test exceeds the 64 KiB file limit");
      return [file.path];
    })
    .sort();
  if (paths.length > 32)
    throw new ApiError(
      400,
      "Choose a test directory with at most 32 .appa files",
    );
  if (paths.length === 0 && !params.allowEmpty)
    throw new ApiError(
      404,
      "No .appa test files exist directly inside this directory at the accepted commit",
    );
  const files: { path: string; content: string }[] = [];
  let bytes = 0;
  for (const path of paths) {
    const content = await read(path, true, 65536);
    bytes += Buffer.byteLength(content);
    if (bytes > 524288)
      throw new ApiError(
        400,
        "Policy test collection exceeds the 512 KiB limit",
      );
    files.push({ path, content });
  }
  return files;
}

/** A tool prefix that is also a safe file name. */
const SAFE_PREFIX = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** Which servers carry which tool prefixes, as `catalogToolPrefixes` reads them. */
type ToolPrefixes = Awaited<ReturnType<typeof catalogToolPrefixes>>;

/**
 * Why a server has no rules file, or `null` when it has one. The file is
 * named by the server's own tool prefix, which must be a safe file name, and every
 * one of its tools carries that prefix, so no server reaches another's file,
 * or the built-in tools, through its name. Other servers whose tools carry
 * the same prefix share the file.
 */
export function rulesFileRefusal(params: {
  catalog: { id: string; name: string; toolPrefix?: string | null };
  /** The server's own tool names. */
  tools: readonly string[];
  prefixes: ToolPrefixes;
}): string | null {
  const { catalog, tools, prefixes } = params;
  const prefix = catalogToolPrefix(catalog);
  if (!SAFE_PREFIX.test(prefix) || prefix.includes("__"))
    return `${catalog.name} has no rules file: its tool prefix, ${prefix}, is not a safe file name or holds "__".`;
  const stray = [
    ...new Set(
      tools.flatMap((tool) => {
        const { serverName } = parseFullToolName(tool);
        if (serverName === prefix) return [];
        return [
          serverName === null ? `${tool} (no prefix)` : `${serverName}__`,
        ];
      }),
    ),
  ].sort();
  if (stray.length > 0)
    return `${catalog.name} has no rules file: some of its tools carry other prefixes than ${prefix}__ (${stray.join(", ")}).`;
  if (governsBuiltInTools(prefix, prefixes))
    return `${catalog.name} has no rules file: its tools carry the prefix ${prefix}__ of the built-in ${archestraMcpBranding.catalogName} tools, which the policy itself governs, not a server's rules.`;
  if (
    [...(prefixes.byPrefix.get(prefix) ?? [])].some(
      (id) => id !== catalog.id && prefixes.conflicting.has(id),
    )
  )
    return `${catalog.name} has no rules file: another MCP server's tools put "__" inside its tool prefix, ${prefix}__.`;
  return null;
}

/**
 * Whether a prefix is the built-in tools' own: their catalog carries it, or it
 * is one of their names (a white-labeled deployment's, and the default name
 * they still answer to). A catalog that predates the name check can still
 * carry it, and a rules file for it would govern the built-in tools too.
 */
function governsBuiltInTools(prefix: string, prefixes: ToolPrefixes): boolean {
  return (
    archestraMcpBranding.allowedServerNames.includes(prefix) ||
    [...(prefixes.byPrefix.get(prefix) ?? [])].some(isBuiltInCatalogId)
  );
}

/** A server a rules file governs, and whether its editors gate the file. */
type RulesFileServer = {
  id: string;
  name: string;
  scope: "personal" | "team" | "org";
  owner: boolean;
  /** The server's environment; null is the Default environment. */
  environmentId: string | null;
};

/**
 * Every server a rules file governs: the servers its namespace reaches, as
 * composition resolves the name. The file's own namespace, or the targets an
 * `[aliases.mcp]` line of the policy in force binds it to (a renamed server's
 * file keeps its earlier name), each a tool prefix for that name's server in
 * every environment, or `<prefix>.<environment key>` for one environment's.
 * Whoever the rules govern owns the file: the shared entries (scope `org` or
 * `team`); members' personal copies follow it and gate nothing, unless no
 * shared entry is reached.
 */
export async function rulesFileServers(params: {
  organizationId: string;
  /** The rules namespace the file is named for. */
  namespace: string;
  /** The `[aliases.mcp]` lines of the policy in force. */
  aliases: ReadonlyMap<string, readonly string[]>;
  prefixes: ToolPrefixes;
}): Promise<RulesFileServer[]> {
  return targetServers({ ...params, targets: reachedBy(params) });
}

/**
 * The servers these targets name: each catalog whose tools carry a target's
 * prefix, in the target's environment when it names one.
 */
async function targetServers(params: {
  organizationId: string;
  targets: ReadonlyArray<{ prefix: string; environmentKey: string | null }>;
  prefixes: ToolPrefixes;
}): Promise<RulesFileServer[]> {
  const { targets, prefixes } = params;
  const catalogs = await InternalMcpCatalogModel.getByIds([
    ...new Set(
      targets.flatMap(({ prefix }) => [
        ...(prefixes.byPrefix.get(prefix) ?? []),
      ]),
    ),
  ]);
  // A target's environment is named by key, so only then are keys read.
  const keys = targets.some((target) => target.environmentKey !== null)
    ? await catalogEnvironmentKeys([...catalogs.keys()])
    : new Map<string, string>();
  const reached = [...catalogs.values()].filter((catalog) =>
    targets.some(
      ({ prefix, environmentKey: key }) =>
        prefixes.byPrefix.get(prefix)?.has(catalog.id) === true &&
        (key === null || keys.get(catalog.id) === key),
    ),
  );
  const shared = reached.some((catalog) => catalog.scope !== "personal");
  return reached
    .map((catalog) => ({
      id: catalog.id,
      name: catalog.name,
      scope: catalog.scope,
      owner: !shared || catalog.scope !== "personal",
      environmentId: catalog.environmentId ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Whether any server these targets name is one of the built-in tools' own,
 * which only the policy itself governs.
 */
function reachesBuiltInTools(
  targets: ReadonlyArray<{ prefix: string }>,
  prefixes: ToolPrefixes,
): boolean {
  return targets.some(({ prefix }) => governsBuiltInTools(prefix, prefixes));
}

/** Names as a sentence lists them: "a", "a and b", "a, b and c". */
export function listedNames(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Owners as a check summary or pull request body names them: by name when
 * the member may open them in the MCP registry, counted otherwise, since
 * everyone who reads the repository reads both.
 */
export async function ownersAsNamedFor(params: {
  organizationId: string;
  userId: string;
  servers: readonly RulesFileServer[];
}): Promise<string> {
  const permissions = await port("scopedPermissions");
  const readable = await Promise.all(
    params.servers.map((server) =>
      permissions.allows({
        organizationId: params.organizationId,
        userId: params.userId,
        resource: "mcpRegistry",
        scope: server.id,
        action: "read",
      }),
    ),
  );
  const named = params.servers
    .filter((_, index) => readable[index])
    .map((server) => server.name);
  const unseen = params.servers.length - named.length;
  const hidden =
    unseen === 0
      ? []
      : [
          unseen === 1
            ? "an MCP server they cannot see"
            : `${unseen} MCP servers they cannot see`,
        ];
  if (named.length === 0) return listedNames(hidden);
  const items = [...named, ...hidden];
  return `the MCP server${items.length > 1 ? "s" : ""} ${listedNames(items)}`;
}

/**
 * The names of environments as messages show them, by id: the Default
 * environment (null) under the organization's name for it.
 */
export async function environmentLabels(params: {
  organizationId: string;
  environmentIds: ReadonlyArray<string | null>;
}): Promise<Map<string | null, string>> {
  const ids = [...new Set(params.environmentIds)];
  const named = ids.filter((id): id is string => id !== null);
  const [names, defaultName] = await Promise.all([
    EnvironmentModel.findNamesForOrganization(params.organizationId, named),
    ids.includes(null)
      ? defaultEnvironmentName(params.organizationId)
      : Promise.resolve(""),
  ]);
  return new Map(
    ids.map((id) => [
      id,
      id === null ? defaultName : (names.get(id) ?? "removed"),
    ]),
  );
}

/** The owners of a rules file a member may not edit in the MCP registry. */
export async function ownersNotEditable(params: {
  organizationId: string;
  userId: string;
  servers: readonly RulesFileServer[];
}): Promise<RulesFileServer[]> {
  const permissions = await port("scopedPermissions");
  const owners = params.servers.filter((server) => server.owner);
  const allowed = await Promise.all(
    owners.map((server) =>
      permissions.allows({
        organizationId: params.organizationId,
        userId: params.userId,
        resource: "mcpRegistry",
        scope: server.id,
        action: "update",
      }),
    ),
  );
  return owners.filter((_, index) => !allowed[index]);
}

// =============================================================================
// Repository protection: who reviews each server's file, and the branch rules
// =============================================================================

/** The permissions the GitHub App needs, each tried as its own job token. */
const GITHUB_APP_PERMISSIONS = [
  "contents",
  "pull_requests",
  "checks",
  "workflows",
] as const;

/** What posting the policy check takes, of those. */
const CHECK_PERMISSIONS = ["contents", "pull_requests", "checks"] as const;

export type RepositoryProtection = {
  /** The name of the policy check, and of the ruleset that requires it. */
  checkName: string;
  /**
   * The GitHub App's grants against what this feature needs, with where to
   * change them: an App created before a part existed is upgraded there.
   * Absent for GitLab.
   */
  app?: {
    /** The App's name on GitHub, and its page there. */
    name: string;
    url: string | null;
    settingsUrl: string;
    installationUrl: string | null;
    /** False when the App's installation does not include the repository. */
    repositoryAccess: boolean;
    permissions: Array<{
      name: (typeof GITHUB_APP_PERMISSIONS)[number];
      granted: boolean;
    }>;
  };
  /**
   * Whether a rule on the synced branch requires the policy check, as GitHub
   * evaluates the branch. Archestra writes no rule: `missing` and
   * `incomplete` carry the ruleset an administrator imports, and the page to
   * import it on.
   */
  branchRules: {
    state:
      | "active"
      | "incomplete"
      | "missing"
      | "needs_permission"
      | "unavailable"
      | "error";
    /** The ruleset that requires the check, on its host. */
    url?: string;
    detail?: string;
    /**
     * A rule requires the check while the App cannot post it, so pull
     * requests wait on it. Absent while the check is posted.
     */
    checkRule?: "unposted";
    /** The repository's Rulesets page, where a ruleset is imported or edited. */
    settingsUrl?: string;
    /** The ruleset to import, while no rule requires the check as it should. */
    ruleset?: ImportRuleset;
  };
};

/**
 * The policy repository's protection while self-service is on: whether a
 * branch rule requires the policy check, which is where who may change each
 * file is decided, and what the GitHub App may do. Null while self-service
 * is off, or without a connected GitHub App source. The rules are read with
 * Metadata, which every App has; Archestra never writes them.
 */
async function repositoryProtection(
  organizationId: string,
): Promise<RepositoryProtection | null> {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!selfServiceActive(row)) return null;
  // The branch's rules and the App's grants are there to read as soon as
  // the repository is connected, a setup pull request still open or not:
  // the administrator imports the ruleset while it waits.
  const source = {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: row.sourceCommit ?? "",
  };
  const checkName = POLICY_CHECK_NAME;
  const [branchRules, app] = await Promise.all([
    githubBranchRules(source, checkName).catch((error) => ({
      state: "error" as const,
      detail: protectionError(error),
    })),
    githubAppReadiness(source).catch((error) => {
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not read the GitHub App's permissions",
      );
      return undefined;
    }),
  ]);
  return { checkName, ...(app ? { app } : {}), branchRules };
}

/**
 * The GitHub App's grants against what self-service needs, read whether or
 * not self-service is on: the switch's dialog asks before turning it on.
 * Null without a GitHub App source.
 */
export async function getAppaGithubAppGrants(
  organizationId: string,
): Promise<RepositoryProtection["app"] | null> {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row?.repo || !row.path || !row.githubAppConfigId) return null;
  // Asked by the switch's dialog and its check-again: what GitHub grants
  // now, not what a token minted earlier still carries.
  const grants = await githubAppReadiness(
    {
      ...row,
      repo: row.repo,
      path: row.path,
      sourceCommit: row.sourceCommit ?? "",
    },
    { fresh: true },
  );
  // Read when the switch's dialog checks again: a grant that just arrived
  // should not wait out a refused round of checks, whatever else, such as
  // Workflows, the App still lacks.
  if (
    grants &&
    CHECK_PERMISSIONS.every((name) =>
      grants.permissions.some(
        (permission) => permission.name === name && permission.granted,
      ),
    )
  )
    await forgetRefusedChecks(organizationId, row.repo);
  return grants ?? null;
}

/**
 * The App's grants, each with whether the App's settings ask for it now: a
 * permission saved there and not yet accepted by the installation is told
 * apart from one never asked for. Where the settings cannot be read, the
 * grants stand alone.
 */
export async function getAppaGithubAppPermissions(
  organizationId: string,
): Promise<AppaGithubAppPermissions | null> {
  const grants = await getAppaGithubAppGrants(organizationId);
  if (!grants) return null;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (!row) return grants;
  const asked = await githubAppRequestedPermissions(row).catch((error) => {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read the permissions the GitHub App asks for",
    );
    return null;
  });
  return asked
    ? {
        ...grants,
        permissions: grants.permissions.map((permission) => ({
          ...permission,
          requested: asked[permission.name] === "write",
        })),
      }
    : grants;
}

/** The last protection read, by organization, for a minute. */
const protectionStatus = new LRUCacheManager<RepositoryProtection | null>({
  maxSize: 1024,
  defaultTtl: 60_000,
});

/**
 * The repository's protection as the Git sync settings show it: read at most
 * once a minute, and replaced by what each sync reads.
 */
export async function getRepositoryProtection(
  organizationId: string,
  options: {
    /** Read GitHub now: the administrator just imported or edited the ruleset. */
    fresh?: boolean;
  } = {},
): Promise<RepositoryProtection | null> {
  const cached = options.fresh
    ? undefined
    : protectionStatus.get(organizationId);
  if (cached !== undefined) return cached;
  const read = await repositoryProtection(organizationId);
  protectionStatus.set(organizationId, read);
  await mergeWhatTheRulesetHeld(organizationId, read);
  return read;
}

/**
 * The protection for a round of merges: the minute's cached read, or GitHub
 * once it has expired. The round merges what a fixed ruleset held itself.
 */
async function protectionRead(organizationId: string) {
  const cached = protectionStatus.get(organizationId);
  if (cached !== undefined) return cached;
  const read = await repositoryProtection(organizationId);
  protectionStatus.set(organizationId, read);
  return read;
}

/**
 * A ruleset that requires the check from this App now: the pull requests
 * GitHub refused to merge for it are merged at once, not fifteen minutes on.
 */
async function mergeWhatTheRulesetHeld(
  organizationId: string,
  read: RepositoryProtection | null,
) {
  if (read?.branchRules.state !== "active") return;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (row?.repo && (await forgetRulesetRefusals(organizationId, row.repo)))
    void checkAppaPullRequestsSoon(organizationId);
}

/**
 * Read the repository's protection, as each sync does. On, the branch rules
 * are read and shown. Off, a rule that still requires the check is recorded:
 * Archestra cannot take it off, so it keeps posting the check, and the
 * settings name the rule to remove before a move or a stop.
 */
async function maintainRepositoryProtection(
  organizationId: string,
  options: {
    /** Self-service was just turned off: read the rules whatever was seen. */
    turnedOff?: boolean;
  } = {},
): Promise<RepositoryProtection | null> {
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  if (selfServiceActive(row)) {
    const read = await repositoryProtection(organizationId);
    protectionStatus.set(organizationId, read);
    await mergeWhatTheRulesetHeld(organizationId, read);
    await forgetLeftoverRule(organizationId, row.repo);
    await cacheManager
      .set(selfServiceSeenKey(organizationId, row.repo), true, LEFTOVER_TTL)
      .catch(() => undefined);
    return read;
  }
  protectionStatus.set(organizationId, null);
  if (row?.interval && row.repo && row.path && row.githubAppConfigId) {
    // Only a repository self-service was on for lately can have a rule left
    // behind; the rest is not read for one.
    const source = { ...row, repo: row.repo };
    if (
      options.turnedOff ||
      (await recordedLeftoverRule(source)) ||
      (await cacheManager
        .get(selfServiceSeenKey(organizationId, row.repo))
        .catch(() => undefined))
    )
      await recordLeftoverRule(source);
  }
  return null;
}

/**
 * Before a source is saved or stopped: a rule on the branch the sync leaves
 * that requires the check would hold every pull request there once nothing
 * posts it, and Archestra cannot take a rule off. The change waits until the
 * administrator removes the rule; a branch that cannot be read is theirs to
 * look after.
 */
async function beforeSourceChange(
  organizationId: string,
  next: {
    repo: string;
    ref?: string | null;
    githubAppConfigId?: string | null;
  } | null,
) {
  const current = await OpenAppaGithubSyncModel.find(organizationId);
  // Another repository or branch, or none: its files are compared anew.
  if (
    !next ||
    current?.repo !== next.repo ||
    (current.ref ?? null) !== (next.ref ?? null)
  ) {
    await forgetTemplateFilesState(organizationId);
    await (
      await port("environmentFolders")
    ).forgetEnvironmentFoldersState(organizationId);
    await (
      await port("environmentsMove")
    ).forgetEnvironmentsMoveState(organizationId);
  }
  if (
    !current?.interval ||
    !current.repo ||
    !current.path ||
    !current.githubAppConfigId
  )
    return;
  const source = { ...current, repo: current.repo };
  // Off, only a rule recorded as left behind can hold the change; it is
  // read again below, so one removed on GitHub meanwhile holds nothing.
  if (!selfServiceActive(current) && !(await recordedLeftoverRule(source)))
    return;
  const leaves =
    !next ||
    current.repo !== next.repo ||
    (current.ref ?? null) !== (next.ref ?? null) ||
    // A token or a GitLab project in the App's place posts no check either.
    !next.githubAppConfigId;
  if (!leaves) return;
  let read: Awaited<ReturnType<typeof readPolicyCheckRule>>;
  try {
    read = await readPolicyCheckRule(source, POLICY_CHECK_NAME);
  } catch {
    return;
  }
  if (!read.ok || !read.found) return;
  throw new ApiError(
    409,
    `A branch rule on ${current.repo} still requires the ${POLICY_CHECK_NAME} check${read.url ? ` (${read.url})` : ""}. Remove it first: once ${archestraMcpBranding.appName} stops posting the check there, every pull request would wait on it.`,
  );
}

type ConnectedSource = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
> & { repo: string; path: string; sourceCommit: string };

/**
 * Each permission this feature needs, tried as its own job token: GitHub
 * refuses a token for a permission the installation was not granted, so the
 * refusals are the list of what to add on the App and accept on the
 * installation. An installation that does not include the repository
 * refuses them all, and says so. Undefined without an App.
 */
async function githubAppReadiness(
  source: ConnectedSource,
  options?: { fresh?: boolean },
): Promise<RepositoryProtection["app"]> {
  if (!source.githubAppConfigId) return undefined;
  const profile = await githubAppProfile(source);
  if (!profile) return undefined;
  const { repositoryAccess, permissions } = await githubAppPermissionGrants({
    organizationId: source.organizationId,
    githubAppConfigId: source.githubAppConfigId,
    repo: source.repo,
    permissions: GITHUB_APP_PERMISSIONS,
    fresh: options?.fresh,
  });
  return {
    name: profile.name,
    url: profile.htmlUrl,
    settingsUrl: profile.settingsUrl,
    installationUrl: profile.installationUrl,
    repositoryAccess,
    permissions,
  };
}

function protectionError(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : "Could not reach the policy repository";
}

// === Branch rules ===

type Rule = { type: string; parameters?: Record<string, unknown> };

/**
 * The ruleset an administrator imports, in the shape GitHub's "Import a
 * ruleset" takes and its export gives.
 */
type ImportRuleset = {
  name: string;
  target: "branch";
  source_type: "Repository";
  source: string;
  enforcement: "active";
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  bypass_actors: unknown[];
  rules: Rule[];
};

/** One active rule on a branch, as GitHub lists them, with the ruleset it comes from. */
type BranchRule = Rule & {
  ruleset_id?: number;
  ruleset_source_type?: string;
  ruleset_source?: string;
};

type RequiredCheck = { context?: string; integration_id?: number };

/** A source whose branch rules are read: the sync row, connected or not. */
type RuledSource = {
  organizationId: string;
  repo: string;
  ref: string | null;
  githubAppConfigId: string | null;
  githubPatId: string | null;
};

/**
 * Whether a rule on the synced branch requires the policy check, read as
 * GitHub evaluates the branch: every active ruleset counts, the repository's
 * and the organization's alike, and the read takes Metadata, which every App
 * has. Writing a ruleset takes Administration over the whole repository, so
 * Archestra never does: an administrator imports the one returned here on
 * the repository's Rulesets page, and the next read finds it.
 */
async function readPolicyCheckRule(
  source: RuledSource,
  checkName: string,
): Promise<
  | {
      ok: true;
      /** The rule that requires the check from this App, else one that names it. */
      found: { rule: BranchRule; entry: RequiredCheck } | null;
      url?: string;
      integrationId?: number;
      settingsUrl: string;
      ruleset: ImportRuleset;
    }
  | {
      ok: false;
      state: "needs_permission" | "unavailable" | "error";
      detail: string;
      settingsUrl?: string;
      ruleset?: ImportRuleset;
    }
> {
  const { token, api, web } = await resolveOpenAppaGithubAccess(source, {
    metadata: "read",
  });
  if (!token)
    return {
      ok: false,
      state: "needs_permission",
      detail:
        "The policy repository is read without a credential. Connect it through a GitHub App, which posts the check.",
    };
  const base = `${api}/repos/${source.repo}`;
  const branch = source.ref ?? (await defaultBranch({ token, base }));
  const integrationId = await checkIntegrationId(source);
  const settingsUrl = `${web}/${source.repo}/settings/rules`;
  const ruleset = desiredRuleset({
    repo: source.repo,
    branch,
    integrationId,
    checkName,
  });
  const rules = await githubCall<BranchRule[]>({
    token,
    url: `${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
  });
  if (!rules.ok)
    return { ok: false, ...unavailable(rules), settingsUrl, ruleset };
  const matches = (Array.isArray(rules.body) ? rules.body : []).flatMap(
    (rule) =>
      rule.type !== "required_status_checks"
        ? []
        : ((rule.parameters?.required_status_checks ?? []) as RequiredCheck[])
            .filter((entry) => entry.context === checkName)
            .map((entry) => ({ rule, entry })),
  );
  const found =
    matches.find(
      (match) =>
        integrationId !== undefined &&
        match.entry.integration_id === integrationId,
    ) ??
    matches[0] ??
    null;
  const url = found
    ? rulesetPage({ web, repo: source.repo, rule: found.rule })
    : undefined;
  return {
    ok: true,
    found,
    ...(url ? { url } : {}),
    ...(integrationId !== undefined ? { integrationId } : {}),
    settingsUrl,
    ruleset,
  };
}

/** The ruleset's page on its host: the repository's, or the organization's. */
function rulesetPage(params: {
  web: string;
  repo: string;
  rule: BranchRule;
}): string | undefined {
  const { rule } = params;
  if (typeof rule.ruleset_id !== "number") return undefined;
  return rule.ruleset_source_type === "Organization" && rule.ruleset_source
    ? `${params.web}/organizations/${rule.ruleset_source}/settings/rules/${rule.ruleset_id}`
    : `${params.web}/${params.repo}/rules/${rule.ruleset_id}`;
}

/**
 * The protection as the settings show it: whether a rule requires the check
 * from this App, and whether the App may post it. A required check nobody
 * posts holds every pull request, so without the Checks permission the
 * import waits, and a rule already there is reported as holding them.
 */
async function githubBranchRules(
  source: RuledSource,
  checkName: string,
): Promise<RepositoryProtection["branchRules"]> {
  const read = await readPolicyCheckRule(source, checkName);
  if (!read.ok)
    return {
      state: read.state,
      detail: read.detail,
      ...(read.settingsUrl ? { settingsUrl: read.settingsUrl } : {}),
      ...(read.ruleset ? { ruleset: read.ruleset } : {}),
    };
  const { found, url, integrationId, settingsUrl, ruleset } = read;
  const check = await policyCheckAccess(source, checkName);
  if (!found) {
    if (!check.postable)
      return {
        state: "needs_permission",
        detail: check.detail,
        settingsUrl,
        ruleset,
      };
    return { state: "missing", settingsUrl, ruleset };
  }
  // With the App's own id unknown, the rule offered takes the check from
  // any source, and one that does is what was asked for.
  const from = found.entry.integration_id;
  if (integrationId !== undefined && from !== integrationId)
    return {
      state: "incomplete",
      ...(url ? { url } : {}),
      settingsUrl,
      ruleset,
      detail:
        from === undefined
          ? `The rule takes the ${checkName} check from any source, so a passing one could be posted with any token. Edit it to take the check from the GitHub App only.`
          : `The rule takes the ${checkName} check from another app, so the one this GitHub App posts does not count. Edit it to take the check from this App.`,
    };
  if (!check.postable)
    return {
      state: "active",
      ...(url ? { url } : {}),
      checkRule: "unposted",
      detail: check.detail,
    };
  return { state: "active", ...(url ? { url } : {}) };
}

/**
 * Whether the source's credential may post the policy check: a token posts
 * a commit status; a GitHub App needs Checks and Pull requests, and one not
 * granted them says so.
 */
async function policyCheckAccess(
  source: RuledSource,
  checkName: string,
): Promise<{ postable: true } | { postable: false; detail: string }> {
  if (!source.githubAppConfigId) return { postable: true };
  try {
    await resolveOpenAppaGithubAccess(source, {
      pull_requests: "read",
      checks: "write",
    });
    return { postable: true };
  } catch (error) {
    if (error instanceof MissingGithubPermission)
      return {
        postable: false,
        detail: `The GitHub App cannot post the ${checkName} check: ${error.message}`,
      };
    throw error;
  }
}

/**
 * The ruleset an administrator imports on the policy repository's Rulesets
 * page (New ruleset → Import a ruleset): one rule, the policy check required
 * from this App, so a pull request that would break the policy, or change a
 * server's rules without its editor asking, cannot merge. Only this App's
 * check counts: no one posts a passing one with a token of their own. The
 * check posts on every pull request and is skipped when no policy file
 * changed, so the rule holds nobody up. Nothing else about the branch is
 * Archestra's, and the rule stays the repository's: whoever administers it
 * adds, edits or removes it.
 */
function desiredRuleset(params: {
  repo: string;
  branch: string;
  integrationId?: number;
  checkName: string;
}): ImportRuleset {
  return {
    name: params.checkName,
    target: "branch",
    source_type: "Repository",
    source: params.repo,
    enforcement: "active",
    conditions: {
      ref_name: { include: [`refs/heads/${params.branch}`], exclude: [] },
    },
    bypass_actors: [],
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [
            {
              context: params.checkName,
              ...(params.integrationId
                ? { integration_id: params.integrationId }
                : {}),
            },
          ],
        },
      },
    ],
  };
}

// === A rule left behind with self-service off ===

/** Off, a branch rule that still requires the check: shown, and it holds a move or a stop. */
type LeftoverRule = { checkName: string; url: string | null };

/** How long a leftover rule stands recorded between syncs. */
const LEFTOVER_TTL = 2 * TimeInMs.Day;

function leftoverRuleKey(organizationId: string, repo: string) {
  return checkKey("leftover", organizationId, repo);
}

/** Self-service was on for the repository lately: a rule may be left behind. */
function selfServiceSeenKey(organizationId: string, repo: string) {
  return checkKey("self-service-seen", organizationId, repo);
}

async function recordedLeftoverRule(
  source: Pick<RuledSource, "organizationId" | "repo">,
): Promise<LeftoverRule | undefined> {
  return cacheManager
    .get<LeftoverRule>(leftoverRuleKey(source.organizationId, source.repo))
    .catch(() => undefined);
}

/**
 * Self-service off: whether a branch rule still requires the check. Archestra
 * cannot take the rule off (that takes Administration, which it never
 * holds), so the record tells the administrator which rule to remove
 * before a move or a stop. Read at each sync; a read that fails keeps the
 * last record.
 */
async function recordLeftoverRule(source: RuledSource) {
  const checkName = POLICY_CHECK_NAME;
  const key = leftoverRuleKey(source.organizationId, source.repo);
  let read: Awaited<ReturnType<typeof readPolicyCheckRule>>;
  try {
    read = await readPolicyCheckRule(source, checkName);
  } catch (error) {
    logger.debug(
      { organizationId: source.organizationId, error },
      "OpenAPPA could not read the policy repository's branch rules",
    );
    return;
  }
  if (!read.ok) return;
  if (read.found) {
    const leftover: LeftoverRule = { checkName, url: read.url ?? null };
    await cacheManager.set(key, leftover, LEFTOVER_TTL);
    // Just read: the settings need no second look for a minute.
    await cacheManager
      .set(
        checkKey("leftover-read", source.organizationId, source.repo),
        true,
        TimeInMs.Minute,
      )
      .catch(() => undefined);
  } else {
    // Nothing left behind: the repository needs no read until self-service
    // is on again.
    await cacheManager.delete(key);
    await cacheManager.delete(
      selfServiceSeenKey(source.organizationId, source.repo),
    );
  }
}

async function forgetLeftoverRule(organizationId: string, repo: string) {
  await cacheManager
    .delete(leftoverRuleKey(organizationId, repo))
    .catch((err) =>
      logger.warn(
        { organizationId, err },
        "OpenAPPA could not forget a leftover branch rule",
      ),
    );
}

/** The leftover rule recorded for a source with self-service off, for the settings. */
async function leftoverRule(
  row: SyncRow,
): Promise<{ leftoverRule?: LeftoverRule }> {
  if (selfServiceActive(row) || !row.repo || !row.githubAppConfigId) return {};
  const source = { ...row, repo: row.repo };
  const found = await recordedLeftoverRule(source);
  if (!found) return {};
  // Read again, at most once a minute: a rule removed on GitHub leaves the
  // settings without waiting for the next sync.
  const read = checkKey("leftover-read", row.organizationId, row.repo);
  if (await cacheManager.get(read).catch(() => true))
    return { leftoverRule: found };
  await cacheManager.set(read, true, TimeInMs.Minute).catch(() => undefined);
  await recordLeftoverRule(source);
  const again = await recordedLeftoverRule(source);
  return again ? { leftoverRule: again } : {};
}

/** The App whose check the ruleset requires, or none for a token. */
export async function checkIntegrationId(source: {
  organizationId: string;
  githubAppConfigId: string | null;
}): Promise<number | undefined> {
  if (!source.githubAppConfigId) return undefined;
  const definition = await RuntimeCredentialDefinitionModel.findById({
    id: source.githubAppConfigId,
    organizationId: source.organizationId,
  });
  const id = Number(definition?.appId);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** A refusal GitHub explains: a plan without rulesets, or a missing permission. */
function unavailable(response: { status: number; message?: string }): {
  state: "unavailable" | "error";
  detail: string;
} {
  return {
    state:
      response.status === 403 || response.status === 404
        ? "unavailable"
        : "error",
    detail: response.message
      ? `GitHub answered ${response.status}: ${response.message}`
      : `GitHub answered ${response.status}`,
  };
}

// === GitHub calls ===

async function defaultBranch(params: { token: string; base: string }) {
  return (
    await githubJson<{ default_branch: string }>({
      token: params.token,
      url: params.base,
      errors: githubSyncErrors,
    })
  ).default_branch;
}

/**
 * One GitHub request whose refusal the caller reads: the status and GitHub's
 * own message rather than an error. A refusal of a token that lost its
 * repository or a permission still throws, with what the App lacks.
 */
async function githubCall<T = unknown>(params: {
  token: string;
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: object;
}): Promise<
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; message?: string }
> {
  let response: Response;
  try {
    response = await githubFetch({ ...params, apiVersion: true });
  } catch (err) {
    logger.warn({ err }, "OpenAPPA could not reach GitHub");
    throw new ApiError(502, "Could not reach GitHub");
  }
  const bytes = await readResponseBodyWithLimit(response, 2 * 1024 * 1024);
  let parsed: unknown = null;
  try {
    parsed = bytes && bytes.length > 0 ? JSON.parse(bytes.toString()) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    await checkGrantsAfterRefusal(params.token, response.status);
    const message = asRecord(parsed)?.message;
    return {
      ok: false,
      status: response.status,
      ...(typeof message === "string"
        ? { message: message.slice(0, 300) }
        : {}),
    };
  }
  return { ok: true, status: response.status, body: parsed as T };
}
