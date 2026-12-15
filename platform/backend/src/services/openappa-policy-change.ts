import { randomUUID } from "node:crypto";
import { userHasPermission } from "@/auth";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import UserModel from "@/models/user";
import { openappaBatteriesService } from "@/openappa/batteries";
import { declaredCredentials } from "@/openappa/battery-target";
import {
  addedGrants,
  openappaDeclarations,
  type PolicyResolution,
} from "@/openappa/declarations";
import { ENVIRONMENT_POLICY_FILE } from "@/openappa/environment-folders";
import { policyChangeBranch, withRequester } from "@/openappa/policy-text";
import { validationPlace } from "@/openappa/validation-environments";
import {
  guardrailsPolicyService,
  requireGrantPermission,
} from "@/services/guardrails-policy";
import { resolveProposedPolicy } from "@/services/guardrails-policy-proposal";
import {
  openFolderPull,
  planFolderWrite,
} from "@/services/openappa-environment-folder-writes";
import {
  githubJson,
  githubPolicyChangeErrors,
} from "@/services/openappa-github";
import {
  repositoryPath,
  resolveOpenAppaGithubAccess,
  resolveOpenAppaGitlabAccess,
} from "@/services/openappa-github-access";
import {
  autoMergeActive,
  checkAppaPullRequestsSoon,
  POLICY_CHECK_NAME,
} from "@/services/openappa-github-sync";
import { openappaGitlab } from "@/services/openappa-gitlab";
import { getOpenAppaPolicyTests } from "@/services/openappa-policy-tests";
import { ApiError } from "@/types";
import type { GuardrailsPolicyProposal } from "@/types/guardrails-policy-proposal";
import {
  PolicyTestDirectorySchema,
  PolicyTestFilesSchema,
} from "@/types/openappa-policy-tests";

/** The organization's Git sync source, as its row reads. */
type SyncSource = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
>;

type ChangeRequest = GuardrailsPolicyProposal & {
  organizationId: string;
  userId: string;
  expectedRevision: number;
  title: string;
  summary: string;
  includePolicy?: boolean;
  validationChanges?: {
    upsert: { path: string; content: string }[];
    delete: string[];
    directory: string;
    expectedVersion: string;
  };
};

/**
 * Publish a policy change through the configured source of truth. GitHub sync
 * writes a reviewable PR; a locally managed policy saves a revision.
 */
export async function publishOpenAppaPolicyChange(params: ChangeRequest) {
  const source = await OpenAppaGithubSyncModel.find(params.organizationId);
  const before = await guardrailsPolicyService.get(params.organizationId);
  const includePolicy = params.includePolicy ?? true;
  if (!includePolicy && !params.validationChanges)
    throw new ApiError(
      400,
      "A validations-only change requires validation changes",
    );
  if (before.revision !== params.expectedRevision)
    throw new ApiError(
      409,
      "The policy changed. Read it again before proposing changes.",
    );
  const content = resolveProposedPolicy({ current: before, proposal: params });
  // Revision 0 is an unsaved starter, even when its text needs no edits.
  if (
    !params.validationChanges &&
    before.content === content &&
    (before.revision > 0 || source?.interval)
  )
    throw new ApiError(400, "The proposed policy has no changes");
  await refuseCredentialLines({
    organizationId: params.organizationId,
    userId: params.userId,
    before: before.content,
    after: content,
  });

  if (!source?.interval) {
    if (params.validationChanges || !includePolicy)
      throw new ApiError(
        409,
        "Save local policy and validation changes together through the validation workflow",
      );
    const saved = await guardrailsPolicyService.update({
      organizationId: params.organizationId,
      userId: params.userId,
      content,
      expectedRevision: params.expectedRevision,
    });
    return {
      delivery: "revision" as const,
      revision: saved.revision,
      warnings: saved.warnings,
      before: before.content,
      after: saved.content,
    };
  }

  if (!includePolicy && content !== before.content)
    throw new ApiError(
      400,
      "A validations-only change must keep the current policy",
    );

  if (
    !source.repo ||
    !source.path ||
    !(source.githubAppConfigId || source.githubPatId || source.gitlabTokenId)
  )
    throw new ApiError(
      409,
      "Connect a Git credential and policy file before proposing changes.",
    );
  if (
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "credential",
      "read",
    ))
  )
    throw new ApiError(403, "GitHub credential read permission is required");

  const validation = await guardrailsPolicyService.validate(content, {
    organizationId: params.organizationId,
    userId: params.userId,
    previous: before.content,
  });
  if (!validation.valid) throw new ApiError(400, validation.errors.join("\n"));

  if (source.gitlabTokenId)
    return publishGitlabChange({
      params,
      source: { ...source, repo: source.repo, path: source.path },
      gitlabTokenId: source.gitlabTokenId,
      includePolicy,
      content,
      before: before.content,
      warnings: validation.warnings,
    });

  const { token, api, web } = await resolveWriteToken(source);
  const base = `${api}/repos/${source.repo}`;
  const branch =
    source.ref ??
    (
      await githubJson<{ default_branch: string }>({
        url: base,
        token,
        errors: githubPolicyChangeErrors,
      })
    ).default_branch;
  if (!branch || !/^[^\p{Cc}\s~^:?*[\\]+$/u.test(branch))
    throw new ApiError(409, "The configured GitHub branch is invalid");

  const branchData = await githubJson<{ commit: { sha: string } }>({
    url: `${base}/branches/${encodeURIComponent(branch)}`,
    token,
    errors: githubPolicyChangeErrors,
  });
  const baseSha = branchData.commit?.sha;
  if (!baseSha || !/^[a-f0-9]{40}$/.test(baseSha))
    throw new ApiError(502, "GitHub returned an invalid branch commit");
  if (!source.sourceCommit || source.sourceCommit !== baseSha)
    throw new ApiError(
      409,
      "GitHub has changed since the last policy sync. Sync the policy, then review the new revision.",
    );

  // The commit names the person who asked, in a trailer GitHub's signature
  // for the App covers; an author of its own would leave the commit unsigned.
  const requester = await UserModel.getById(params.userId);
  const message = requester
    ? withRequester(params.title, requester.email)
    : params.title;
  let head: string;
  if (params.validationChanges) {
    await assertValidationSource(params);
    const commit = await githubJson<{ tree: { sha: string } }>({
      url: `${base}/git/commits/${baseSha}`,
      token,
      errors: githubPolicyChangeErrors,
    });
    const baseTree = checkedSha(commit.tree?.sha);
    const changes = params.validationChanges;
    const paths = [
      ...changes.upsert.map((file) => file.path),
      ...changes.delete,
      ...(includePolicy ? [source.path] : []),
    ];
    await assertRegularGitPaths({ paths, base, baseTree, token });
    await assertPublishSource({ params, source });
    await assertBranchUnchanged({ base, branch, baseSha, token });
    const tree = await githubJson<{ sha: string }>({
      method: "POST",
      url: `${base}/git/trees`,
      token,
      errors: githubPolicyChangeErrors,
      body: {
        base_tree: baseTree,
        tree: [
          ...changes.upsert.map((file) => ({
            path: file.path,
            mode: "100644",
            type: "blob",
            content: file.content,
          })),
          ...changes.delete.map((path) => ({
            path,
            mode: "100644",
            type: "blob",
            sha: null,
          })),
          ...(includePolicy
            ? [
                {
                  path: source.path,
                  mode: "100644",
                  type: "blob",
                  content,
                },
              ]
            : []),
        ],
      },
    });
    const commitResult = await githubJson<{ sha: string }>({
      method: "POST",
      url: `${base}/git/commits`,
      token,
      errors: githubPolicyChangeErrors,
      body: {
        message,
        tree: checkedSha(tree.sha),
        parents: [baseSha],
      },
    });
    const commitSha = checkedSha(commitResult.sha);
    await assertPublishSource({ params, source });
    await assertBranchUnchanged({ base, branch, baseSha, token });
    head = policyChangeBranch(randomUUID());
    await githubJson({
      method: "POST",
      url: `${base}/git/refs`,
      token,
      errors: githubPolicyChangeErrors,
      body: { ref: `refs/heads/${head}`, sha: commitSha },
    });
  } else {
    const path = source.path.split("/").map(encodeURIComponent).join("/");
    const file = await githubJson<{ sha: string }>({
      url: `${base}/contents/${path}?ref=${baseSha}`,
      token,
      errors: githubPolicyChangeErrors,
    });
    if (!file.sha || !/^[a-f0-9]{40}$/.test(file.sha))
      throw new ApiError(502, "GitHub returned an invalid policy file");

    await assertPublishSource({ params, source });
    await assertBranchUnchanged({ base, branch, baseSha, token });

    head = policyChangeBranch(randomUUID());
    await githubJson({
      method: "POST",
      url: `${base}/git/refs`,
      token,
      errors: githubPolicyChangeErrors,
      body: { ref: `refs/heads/${head}`, sha: baseSha },
    });
    await githubJson({
      method: "PUT",
      url: `${base}/contents/${path}`,
      token,
      errors: githubPolicyChangeErrors,
      body: {
        message,
        content: Buffer.from(content).toString("base64"),
        sha: file.sha,
        branch: head,
      },
    });
  }
  const pull = await githubJson<{ number: number; html_url: string }>({
    method: "POST",
    url: `${base}/pulls`,
    token,
    errors: githubPolicyChangeErrors,
    body: {
      title: params.title,
      body: params.summary,
      head,
      base: branch,
    },
  });
  const url = checkedPullUrl({
    url: pull.html_url,
    web,
    repo: source.repo,
    number: pull.number,
  });
  return {
    delivery: "pull_request" as const,
    number: pull.number,
    url,
    repo: source.repo,
    path: source.path,
    warnings: validation.warnings,
    before: before.content,
    after: content,
    ...pullRequestFollowUp({ organizationId: params.organizationId, source }),
  };
}

/**
 * Publish a change to one environment's own policy: a new revision of that
 * environment's level, which the organization's policy is then composed
 * with. It takes the caller's access to the environment. Under Git sync the
 * level is the `appa.toml` in the environment's folder of the policy
 * repository, so the change is a pull request on that file, as one to the
 * organization's policy is on its own: a folder the environment does not
 * have yet comes with it.
 */
export async function publishOpenAppaLevelChange(
  params: GuardrailsPolicyProposal & {
    organizationId: string;
    userId: string;
    /**
     * The named environment's id. The built-in environment's key is refused:
     * its policy is the policy itself.
     */
    environment: string;
    expectedRevision: number;
    /** The pull request's title and description, under Git sync. */
    title?: string;
    summary?: string;
  },
) {
  const { organizationId, userId } = params;
  const environment = await guardrailsPolicyService.requireNamedEnvironment({
    organizationId,
    userId,
    environment: params.environment,
    change: true,
  });
  const before = await guardrailsPolicyService.getLevel({
    organizationId,
    environment,
  });
  if (before.revision !== params.expectedRevision)
    throw new ApiError(
      409,
      "The policy changed. Read it again before proposing changes.",
    );
  const content = resolveProposedPolicy({
    current: before,
    proposal: params,
    mayBeEmpty: true,
  });
  if (before.content === content)
    throw new ApiError(400, "The proposed policy has no changes");
  const source = await OpenAppaGithubSyncModel.find(organizationId);
  if (source?.interval)
    return publishLevelPullRequest({
      organizationId,
      userId,
      environment,
      source,
      revision: before.revision,
      before: before.content,
      content,
      title: params.title ?? "Update OpenAPPA policy",
      summary: params.summary ?? "OpenAPPA policy change proposed in chat.",
    });
  const saved = await guardrailsPolicyService.saveLevel({
    organizationId,
    userId,
    environment,
    content,
    expectedRevision: params.expectedRevision,
  });
  await openappaBatteriesService.recompileOrganizations([organizationId]);
  return {
    delivery: "revision" as const,
    environment,
    revision: saved.revision,
    warnings: saved.warnings,
    before: before.content,
    after: saved.content,
  };
}

/**
 * Where a change to an environment's level goes under Git sync, as its
 * preview tells it: the path, from the repository's root, of the
 * `appa.toml` in the environment's folder that its pull request changes,
 * and whether that pull request merges by itself. Null without Git sync,
 * where the change is saved as a revision.
 */
export async function levelPullRequestTarget(params: {
  organizationId: string;
  /** The environment's key: its id, or `default`. */
  environment: string;
  content: string;
}): Promise<{ path: string; autoMerge: boolean } | null> {
  const source = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (!source?.interval) return null;
  const { path } = await plannedLevelWrite({ ...params, source });
  return { path, autoMerge: autoMergeActive(source) };
}

export async function getOpenAppaPolicyChangeStatus(params: {
  organizationId: string;
  userId: string;
  number: number;
}) {
  const source = await OpenAppaGithubSyncModel.find(params.organizationId);
  if (
    !source?.interval ||
    !source.repo ||
    !(source.githubAppConfigId || source.githubPatId || source.gitlabTokenId)
  )
    throw new ApiError(409, "Git sync with a credential is not configured");
  if (
    !(await userHasPermission(
      params.userId,
      params.organizationId,
      "credential",
      "read",
    ))
  )
    throw new ApiError(403, "GitHub credential read permission is required");
  const repo = source.repo;
  if (source.gitlabTokenId) {
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: params.organizationId,
      gitlabTokenId: source.gitlabTokenId,
    });
    const request = await openappaGitlab.changeStatus({
      access,
      repo,
      iid: params.number,
    });
    return {
      number: request.iid,
      url: request.webUrl,
      state: request.state,
      mergeable: request.mergeable,
      ...(request.state === "merged"
        ? await mergedChangeSync({
            organizationId: params.organizationId,
            source,
            mergeCommit: request.mergeCommitSha,
            mergedAt: request.mergedAt,
            contains: (commit, ancestor) =>
              openappaGitlab.contains({ access, repo, commit, ancestor }),
          })
        : {}),
      sync: {
        sourceCommit: source.sourceCommit,
        lastSyncedAt: source.lastSyncedAt,
        lastSyncError: source.lastSyncError,
      },
    };
  }
  const { token, api, web } = await resolveWriteToken(source);
  const pull = await githubJson<{
    number: number;
    html_url: string;
    state: "open" | "closed";
    merged: boolean;
    merged_at?: string | null;
    merge_commit_sha?: string | null;
    mergeable: boolean | null;
    head: { ref: string };
  }>({
    url: `${api}/repos/${repo}/pulls/${params.number}`,
    token,
    errors: githubPolicyChangeErrors,
  });
  if (!pull.head?.ref?.startsWith("archestra/openappa-"))
    throw new ApiError(404, "OpenAPPA policy pull request not found");
  return {
    number: pull.number,
    url: checkedPullUrl({
      url: pull.html_url,
      web,
      repo,
      number: pull.number,
    }),
    state: pull.merged ? "merged" : pull.state,
    mergeable: pull.mergeable,
    ...(pull.merged
      ? await mergedChangeSync({
          organizationId: params.organizationId,
          source,
          mergeCommit: pull.merge_commit_sha ?? null,
          mergedAt: pull.merged_at ?? null,
          contains: async (commit, ancestor) =>
            commit === ancestor ||
            ["ahead", "identical"].includes(
              (
                await githubJson<{ status?: string }>({
                  url: `${api}/repos/${repo}/compare/${ancestor}...${commit}`,
                  token,
                  errors: githubPolicyChangeErrors,
                })
              ).status ?? "",
            ),
        })
      : {}),
    sync: {
      sourceCommit: source.sourceCommit,
      lastSyncedAt: source.lastSyncedAt,
      lastSyncError: source.lastSyncError,
    },
  };
}

/**
 * Whether Git sync applied a merged change: the accepted commit contains its
 * merge. Until it does, a pull is queued rather than left to the schedule,
 * unless a pull since the merge failed: nothing applies until that is put
 * right, so the failure is the answer.
 */
async function mergedChangeSync(params: {
  organizationId: string;
  source: {
    sourceCommit: string | null;
    lastSyncedAt: Date | null;
    lastSyncError: string | null;
  };
  /** The commit the merge left on the branch; null when the host gives none. */
  mergeCommit: string | null;
  mergedAt: string | null;
  contains: (commit: string, ancestor: string) => Promise<boolean>;
}): Promise<{
  applied: boolean;
  syncQueued?: boolean;
  syncFailed?: { reason: string };
  instruction: string;
}> {
  const { source } = params;
  if (
    source.sourceCommit &&
    params.mergeCommit &&
    (await params.contains(source.sourceCommit, params.mergeCommit))
  )
    return {
      applied: true,
      instruction:
        "Git sync applied the merged change: the policy it carries is the one in force.",
    };
  const mergedAt = params.mergedAt ? Date.parse(params.mergedAt) : Number.NaN;
  if (
    source.lastSyncError &&
    source.lastSyncedAt &&
    (Number.isNaN(mergedAt) || source.lastSyncedAt.getTime() > mergedAt)
  )
    return {
      applied: false,
      syncFailed: { reason: source.lastSyncError },
      instruction:
        "The change merged, but Git sync failed since: say why, from syncFailed.reason. The merged policy is not in force until that is fixed.",
    };
  await OpenAppaGithubSyncModel.enqueue(params.organizationId);
  return {
    applied: false,
    syncQueued: true,
    instruction:
      "The change merged and Git sync is applying it now. Check again in a minute before you say it is in force.",
  };
}

/**
 * The agent path binds battery credentials with bind_guardrails_credential. A
 * `[credentials]` line wins over that binding and locks it in the Batteries
 * dialog, so an agent may not add a line, or change its key, for a variable an
 * included battery reads. Removing a line is allowed. A credential a root
 * external or profile reads as its `token_env` has no stored binding, so adding
 * or rekeying it, or pointing another reader at it, takes `credential:update`
 * as it does on the Policy route.
 */
export async function refuseCredentialLines(params: {
  organizationId: string;
  userId: string;
  before: string;
  after: string;
}): Promise<void> {
  const [previous, submitted] = await Promise.all(
    [params.before, params.after].map((content) =>
      openappaDeclarations.resolveWithBindings({
        organizationId: params.organizationId,
        content,
      }),
    ),
  );
  const before = textLines(previous);
  const written = [
    ...batteryLines(submitted.resolution.entries, textLines(submitted)),
  ]
    .filter(([variable, key]) => before[variable] !== key)
    .map(([variable]) => variable);
  if (written.length > 0)
    throw new ApiError(
      400,
      `Bind ${written.join(", ")} with bind_guardrails_credential instead of a [credentials] line; the policy text is for rules and includes.`,
    );
  await requireGrantPermission({
    organizationId: params.organizationId,
    userId: params.userId,
    granted: addedGrants(
      openappaDeclarations.rootGrants(previous.resolution),
      openappaDeclarations.rootGrants(submitted.resolution),
    ),
  });
}

export function checkedPullUrl(params: {
  url: string;
  web: string;
  repo: string;
  number: number;
}) {
  const { url, number } = params;
  const expected = `${params.web}/${params.repo}/pull/${number}`;
  if (url !== expected || !Number.isSafeInteger(number) || number < 1)
    throw new ApiError(502, "GitHub returned an invalid pull request");
  return url;
}

async function assertPublishSource(params: {
  params: ChangeRequest;
  source: SyncSource;
}) {
  const [current, policy, suite] = await Promise.all([
    OpenAppaGithubSyncModel.find(params.params.organizationId),
    guardrailsPolicyService.get(params.params.organizationId),
    params.params.validationChanges
      ? OpenAppaPolicyTestsModel.find(params.params.organizationId)
      : Promise.resolve(null),
  ]);
  if (
    sourceChanged(current, params.source) ||
    policy.revision !== params.params.expectedRevision ||
    (params.params.validationChanges &&
      ((suite?.directory ?? "traces") !==
        params.params.validationChanges.directory ||
        suite?.sourceCommit !== params.source.sourceCommit))
  )
    throw new ApiError(
      409,
      "The policy or GitHub source changed. Read it again before proposing changes.",
    );
}

/**
 * Whether the Git sync source is not the one read before: gone or stopped,
 * pulled since, or pointed at another repository, branch, file or
 * credential.
 */
export function sourceChanged(
  current: SyncSource | null,
  source: SyncSource,
): boolean {
  return (
    !current?.interval ||
    current.revision !== source.revision ||
    current.sourceCommit !== source.sourceCommit ||
    current.repo !== source.repo ||
    current.ref !== source.ref ||
    current.path !== source.path ||
    current.githubAppConfigId !== source.githubAppConfigId ||
    current.githubPatId !== source.githubPatId ||
    current.gitlabTokenId !== source.gitlabTokenId
  );
}

/**
 * What is left to do once a policy change opened its pull request on
 * GitHub. Under auto-merge it is checked and merged now, not at the next
 * minute's round of checks, and the Keeper follows it; otherwise someone
 * merges it.
 */
export function pullRequestFollowUp(params: {
  organizationId: string;
  source: SyncSource;
}) {
  const autoMerge = autoMergeActive(params.source);
  if (autoMerge) void checkAppaPullRequestsSoon(params.organizationId);
  return {
    autoMerge,
    instruction: autoMerge
      ? `Give the user the link. The pull request merges by itself once its ${POLICY_CHECK_NAME} check and the repository's other checks pass; nobody needs to merge it, and Git sync then applies it. Follow it now: call get_guardrails_policy_change_status with this number and wait=true; on each later call also pass the phase the last call returned as since. Tell the user each change in one short sentence, and keep calling until done is true. Then say whether the change is in force, or what went wrong and what to do.`
      : "Give the user the link. The change applies once someone with write access merges it on GitHub and Git sync pulls it.",
  };
}

/**
 * A change to an environment's level under Git sync: one pull request (a
 * merge request on GitLab) from the commit Git sync applied last, on the
 * `appa.toml` in the environment's folder, with the folder's manifest when
 * the folder is new. It takes what a change to the organization's policy
 * takes: a Git credential, the permission to read it, and a level, a source
 * and a branch unchanged since they were read.
 */
async function publishLevelPullRequest(params: {
  organizationId: string;
  userId: string;
  /** The environment's key: its id, or `default`. */
  environment: string;
  source: SyncSource;
  /** The level's revision the change was made on. */
  revision: number;
  before: string;
  content: string;
  title: string;
  summary: string;
}) {
  const { organizationId, userId, environment, source } = params;
  if (
    !source.repo ||
    !source.path ||
    !(source.githubAppConfigId || source.githubPatId || source.gitlabTokenId)
  )
    throw new ApiError(
      409,
      "Connect a Git credential and policy file before proposing changes.",
    );
  if (!(await userHasPermission(userId, organizationId, "credential", "read")))
    throw new ApiError(403, "GitHub credential read permission is required");
  const validation = await guardrailsPolicyService.validateLevel(
    params.content,
    { organizationId, environment, previous: params.before, userId },
  );
  if (!validation.valid) throw new ApiError(400, validation.errors.join("\n"));
  const web = await assertBranchAtAcceptedCommit({
    ...source,
    repo: source.repo,
  });
  const planned = await plannedLevelWrite({
    organizationId,
    source,
    environment,
    content: params.content,
  });
  // Planning read the repository: a pull or another change meanwhile would
  // leave the pull request on a level or a commit nobody reviewed.
  const [current, level] = await Promise.all([
    OpenAppaGithubSyncModel.find(organizationId),
    guardrailsPolicyService.getLevel({ organizationId, environment }),
  ]);
  if (sourceChanged(current, source) || level.revision !== params.revision)
    throw new ApiError(
      409,
      "The policy or GitHub source changed. Read it again before proposing changes.",
    );
  // The commit names the person who asked, as one on the organization's
  // policy does.
  const requester = await UserModel.getById(userId);
  const pull = await openFolderPull({
    organizationId,
    source: planned.source,
    write: planned.write,
    title: params.title,
    body: params.summary,
    message: requester
      ? withRequester(params.title, requester.email)
      : params.title,
    head: policyChangeBranch(randomUUID()),
  });
  return {
    delivery: "pull_request" as const,
    environment,
    number: pull.number,
    url:
      web === null
        ? pull.url
        : checkedPullUrl({
            url: pull.url,
            web,
            repo: source.repo,
            number: pull.number,
          }),
    repo: source.repo,
    path: planned.path,
    warnings: validation.warnings,
    before: params.before,
    after: params.content,
    // As for the organization's policy: a GitLab merge request is left to
    // people, and carries no policy check to follow.
    ...(source.gitlabTokenId
      ? {}
      : pullRequestFollowUp({ organizationId, source })),
  };
}

/**
 * The write a change to an environment's level makes in the policy
 * repository at the commit Git sync applied last, and the path, from the
 * repository's root, of the level it changes.
 */
async function plannedLevelWrite(params: {
  organizationId: string;
  source: SyncSource;
  environment: string;
  content: string;
}) {
  const { source: row, environment } = params;
  if (!row.repo || !row.path)
    throw new ApiError(
      409,
      "Connect a Git credential and policy file before proposing changes.",
    );
  if (!row.sourceCommit)
    throw new ApiError(
      409,
      `${row.gitlabTokenId ? "GitLab" : "GitHub"} has changed since the last policy sync. Sync the policy, then review the new revision.`,
    );
  const source = {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: row.sourceCommit,
  };
  const write = await planFolderWrite({
    organizationId: params.organizationId,
    source,
    edits: [{ kind: "level", key: environment, text: params.content }],
  });
  const folder = write.folders.get(environment);
  if (!folder)
    throw new ApiError(500, "The environment's folder could not be placed");
  return {
    source,
    write,
    path: repositoryPath(source, `${folder}/${ENVIRONMENT_POLICY_FILE}`),
  };
}

/**
 * Refuse a change while the source's branch is past the commit Git sync
 * applied last, as a change to the organization's policy is refused: the
 * pull request would undo what came since. Returns the host's web address
 * for a GitHub source, whose pull request links are checked against it,
 * and null for GitLab.
 */
export async function assertBranchAtAcceptedCommit(
  source: SyncSource & { repo: string },
): Promise<string | null> {
  if (source.gitlabTokenId) {
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: source.organizationId,
      gitlabTokenId: source.gitlabTokenId,
    });
    const branch =
      source.ref ??
      (await openappaGitlab.defaultBranch({ access, repo: source.repo }));
    const head = await openappaGitlab.branchCommit({
      access,
      repo: source.repo,
      branch,
    });
    if (!source.sourceCommit || source.sourceCommit !== head)
      throw new ApiError(
        409,
        "GitLab has changed since the last policy sync. Sync the policy, then review the new revision.",
      );
    return null;
  }
  const { token, api, web } = await resolveWriteToken(source);
  const base = `${api}/repos/${source.repo}`;
  const branch =
    source.ref ??
    (
      await githubJson<{ default_branch: string }>({
        url: base,
        token,
        errors: githubPolicyChangeErrors,
      })
    ).default_branch;
  if (!branch || !/^[^\p{Cc}\s~^:?*[\\]+$/u.test(branch))
    throw new ApiError(409, "The configured GitHub branch is invalid");
  const head = await githubJson<{ commit: { sha: string } }>({
    url: `${base}/branches/${encodeURIComponent(branch)}`,
    token,
    errors: githubPolicyChangeErrors,
  });
  if (!source.sourceCommit || source.sourceCommit !== head.commit?.sha)
    throw new ApiError(
      409,
      "GitHub has changed since the last policy sync. Sync the policy, then review the new revision.",
    );
  return web;
}

/**
 * The GitLab write path: one commit on a new branch from the synced commit,
 * then a merge request. The same freshness checks as GitHub guard it, and
 * GitLab's `start_sha` refuses the commit if the branch moved meanwhile.
 */
async function publishGitlabChange(args: {
  params: ChangeRequest;
  source: NonNullable<
    Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
  > & { repo: string; path: string };
  gitlabTokenId: string;
  includePolicy: boolean;
  content: string;
  before: string;
  warnings: string[];
}) {
  const { params, source } = args;
  const access = await resolveOpenAppaGitlabAccess({
    organizationId: params.organizationId,
    gitlabTokenId: args.gitlabTokenId,
  });
  const branch =
    source.ref ??
    (await openappaGitlab.defaultBranch({ access, repo: source.repo }));
  const baseSha = await openappaGitlab.branchCommit({
    access,
    repo: source.repo,
    branch,
  });
  if (!source.sourceCommit || source.sourceCommit !== baseSha)
    throw new ApiError(
      409,
      "GitLab has changed since the last policy sync. Sync the policy, then review the new revision.",
    );
  if (params.validationChanges) await assertValidationSource(params);
  await assertPublishSource({ params, source });
  const changes = params.validationChanges;
  const request = await openappaGitlab.proposeChange({
    access,
    repo: source.repo,
    branch,
    baseSha,
    title: params.title,
    summary: params.summary,
    upsert: [
      ...(changes?.upsert ?? []),
      ...(args.includePolicy
        ? [{ path: source.path, content: args.content }]
        : []),
    ],
    delete: changes?.delete ?? [],
  });
  return {
    delivery: "pull_request" as const,
    number: request.iid,
    url: request.webUrl,
    repo: source.repo,
    path: source.path,
    warnings: args.warnings,
    before: args.before,
    after: args.content,
  };
}

async function resolveWriteToken(source: {
  organizationId: string;
  githubPatId: string | null;
  githubAppConfigId: string | null;
  repo: string | null;
}) {
  if (!source.githubPatId && !source.githubAppConfigId)
    throw new ApiError(409, "A GitHub write credential is required");
  const access = await resolveOpenAppaGithubAccess(source, {
    contents: "write",
    pull_requests: "write",
  });
  return { ...access, token: access.token as string };
}

async function assertValidationSource(params: ChangeRequest) {
  const changes = params.validationChanges;
  if (!changes) return;
  if (!PolicyTestDirectorySchema.safeParse(changes.directory).success)
    throw new ApiError(
      400,
      "Use a configured repository-relative validation directory",
    );
  if (
    !PolicyTestFilesSchema.safeParse(changes.upsert).success ||
    changes.delete.length > 32
  )
    throw new ApiError(
      400,
      "The validation changes exceed the collection limits or contain invalid files",
    );
  const paths = [...changes.upsert.map((file) => file.path), ...changes.delete];
  const source = await OpenAppaGithubSyncModel.find(params.organizationId);
  const collection = await getOpenAppaPolicyTests(
    params.organizationId,
    params.userId,
  );
  if (
    new Set(paths).size !== paths.length ||
    paths.some(
      (path) =>
        !PolicyTestDirectorySchema.safeParse(path).success ||
        !path.endsWith(".appa") ||
        "error" in
          validationPlace({
            path,
            ...collection,
            source: "github",
            directory: changes.directory,
          }) ||
        path === source?.path,
    )
  )
    throw new ApiError(
      400,
      "Change only distinct .appa files directly inside the configured validation directory or an environment's own validation folder",
    );
  if (
    collection.source !== "github" ||
    collection.error ||
    !collection.activeDirectory ||
    collection.activeDirectory !== changes.directory ||
    collection.directory !== changes.directory ||
    collection.sourceCommit !== source?.sourceCommit ||
    collection.version !== changes.expectedVersion
  )
    throw new ApiError(
      409,
      "The GitHub validations changed or are unavailable. Read them again before proposing changes.",
    );
  const current = new Map(collection.files.map((file) => [file.path, file]));
  if (changes.delete.some((path) => !current.has(path)))
    throw new ApiError(
      409,
      "A validation selected for deletion no longer exists",
    );
  for (const path of changes.delete) current.delete(path);
  for (const file of changes.upsert) current.set(file.path, file);
  if (!PolicyTestFilesSchema.safeParse([...current.values()]).success)
    throw new ApiError(
      400,
      "The resulting validation collection exceeds the collection limits",
    );
  if (
    !(params.includePolicy ?? true) &&
    changes.delete.length === 0 &&
    changes.upsert.every(
      (file) =>
        collection.files.find((existing) => existing.path === file.path)
          ?.content === file.content,
    )
  )
    throw new ApiError(400, "The proposed validations have no changes");
}

async function assertBranchUnchanged(params: {
  base: string;
  branch: string;
  baseSha: string;
  token: string;
}) {
  const branch = await githubJson<{ commit: { sha: string } }>({
    url: `${params.base}/branches/${encodeURIComponent(params.branch)}`,
    token: params.token,
    errors: githubPolicyChangeErrors,
  });
  if (branch.commit?.sha !== params.baseSha)
    throw new ApiError(
      409,
      "GitHub has changed since the last policy sync. Sync and review the new revision.",
    );
}

function checkedSha(sha: unknown): string {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
    throw new ApiError(502, "GitHub returned an invalid Git object");
  return sha;
}

async function assertRegularGitPaths(params: {
  paths: string[];
  base: string;
  baseTree: string;
  token: string;
}) {
  const cache = new Map<
    string,
    { path: string; mode: string; type: string; sha: string }[]
  >();
  for (const path of params.paths) {
    const segments = path.split("/");
    let treeSha = params.baseTree;
    for (const [index, segment] of segments.entries()) {
      let entries = cache.get(treeSha);
      if (!entries) {
        const result = await githubJson<{
          truncated: boolean;
          tree: { path: string; mode: string; type: string; sha: string }[];
        }>({
          url: `${params.base}/git/trees/${treeSha}`,
          token: params.token,
          errors: githubPolicyChangeErrors,
        });
        if (result.truncated || !Array.isArray(result.tree))
          throw new ApiError(
            502,
            "GitHub returned an incomplete repository tree",
          );
        entries = result.tree;
        cache.set(treeSha, entries);
      }
      const entry = entries.find((item) => item.path === segment);
      // A folder the commit does not hold yet is created by the change: an
      // environment's first validation, or the first one of all.
      if (!entry) break;
      if (index < segments.length - 1) {
        if (entry.type !== "tree" || entry.mode !== "040000")
          throw new ApiError(
            409,
            "The policy or validation directory must be a regular Git directory",
          );
        treeSha = checkedSha(entry.sha);
      } else if (
        entry.type !== "blob" ||
        !["100644", "100755"].includes(entry.mode)
      ) {
        throw new ApiError(
          409,
          "Policy and validation changes cannot replace symlinks, directories or submodules",
        );
      }
    }
  }
}

function batteryLines(
  entries: PolicyResolution["entries"],
  credentials: Record<string, string>,
): Map<string, string> {
  const read = new Set(
    entries.flatMap((entry) =>
      entry.battery ? declaredCredentials(entry.battery) : [],
    ),
  );
  return new Map(
    Object.entries(credentials).filter(([variable]) => read.has(variable)),
  );
}

/** The `[credentials]` lines the text itself spells, without stored bindings. */
function textLines(
  bound: Awaited<ReturnType<typeof openappaDeclarations.resolveWithBindings>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(bound.resolution.credentials).filter(
      ([variable]) => bound.credentialSource[variable] === "policy",
    ),
  );
}
