import { gitClient } from "@/git-hosts/git-access";
import logger from "@/logging";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import {
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENT_POLICY_FILE,
  ENVIRONMENT_VALIDATIONS_FOLDER,
  environmentLevelScaffold,
  environmentManifests,
  environmentManifestText,
  placedEnvironmentFolders,
} from "@/openappa/environment-folders";
import { environmentKey } from "@/openappa/environment-key";
import {
  serverRulesFolderOf,
  withServerRulesFolderIncluded,
} from "@/openappa/policy-text";
import {
  githubFetch,
  githubJson,
  githubPolicyChangeErrors,
} from "@/services/openappa-github";
import {
  openappaRepositoryIncludes,
  repositoryPath,
  resolveOpenAppaGithubAccess,
  resolveOpenAppaGitlabAccess,
} from "@/services/openappa-github-access";
import {
  checkWrittenPolicy,
  liveEnvironmentNames,
} from "@/services/openappa-github-sync";
import { openappaGitlab } from "@/services/openappa-gitlab";
import { ApiError } from "@/types";

/**
 * Writes to the environments' folders in the Git sync policy repository:
 * each environment's `environments/<name>/` beside the policy, with its
 * manifest, its level and its servers' files. A write is planned on the
 * commit Git sync accepted, checked as the pull after its merge will check
 * it, and proposed as one pull request (a merge request on GitLab).
 */

/** One change a write makes, for one environment by key or for the root. */
export type FolderEdit =
  /**
   * The environment's manifest as Archestra writes it: for a live
   * environment, its name now; for one gone from Archestra, marked deleted
   * with `deleted`. A live environment with no folder gets one.
   */
  | { kind: "manifest"; key: string; deleted?: { at: string; by: string } }
  /** The environment's folder under the name its name gives it now, its files the same bytes. */
  | { kind: "renameFolder"; key: string }
  /** The environment's level, its `appa.toml`. */
  | { kind: "level"; key: string; text: string }
  /**
   * One of the environment's servers' files, removed with null. A file
   * written makes the level include the folder's servers' files.
   */
  | { kind: "serverFile"; key: string; namespace: string; text: string | null }
  /** A file from the policy's own folder, which is the built-in environment's, removed with null. */
  | { kind: "rootFile"; path: string; text: string | null }
  /** One of the environment's own validations, by file name. */
  | { kind: "validation"; key: string; name: string; text: string }
  /**
   * One of the built-in environment's validations, which leaves. Its path
   * is from the repository's root, as the validations' directory is.
   */
  | { kind: "rootValidation"; path: string };

/** What a write changes, planned on one commit. */
export type FolderWrite = {
  /** The accepted commit it was planned on: the pull request's parent. */
  commit: string;
  /** Each environment's folder once it is in, by key, for those it touches. */
  folders: Map<string, string>;
  /** Each policy file it changes, from the policy's folder; null removes the file. */
  documents: Map<string, string | null>;
  /**
   * Each validation it writes into an environment's folder, and each of the
   * built-in environment's it removes (null), as repository paths.
   */
  validations: Map<string, string | null>;
  /** Every file it changes as repository paths, for the commit. */
  files: Array<{ path: string; content: string | null }>;
};

/** A Git sync source with an accepted commit. */
export type FolderSource = NonNullable<
  Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>
> & { repo: string; path: string; sourceCommit: string };

/**
 * Plan a write on the source's accepted commit. Folders are found by their
 * manifests and placed as `placedEnvironmentFolders` places them: a new
 * one starts with its manifest and the level stored for its environment,
 * which includes its servers' files. A file the write would leave as the
 * commit holds it is left out, so a write with no files changes nothing.
 */
export async function planFolderWrite(params: {
  organizationId: string;
  source: FolderSource;
  edits: readonly FolderEdit[];
  /**
   * The environments' names by key, as a change about to be made leaves
   * them; as they are now when not given.
   */
  live?: ReadonlyMap<string, string>;
}): Promise<FolderWrite> {
  const { organizationId, source } = params;
  const commit = source.sourceCommit;
  const servers = serverRulesFolderOf(source);
  const [listings, live, stored] = await Promise.all([
    openappaRepositoryIncludes.environmentFolders({ source, commit }),
    params.live ?? liveEnvironmentNames(organizationId),
    storedLevels(organizationId),
  ]);
  const placed = placedEnvironmentFolders({
    listings,
    organizationId,
    wanted: [...live].map(([key, name]) => ({ key, name })),
  });
  const manifests = environmentManifests(listings);
  // The folder each environment's manifest names now, gone ones included.
  const named = new Map<string, string>();
  for (const [folder, manifest] of [...manifests].sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    if (
      (manifest.organization === null ||
        manifest.organization === organizationId) &&
      !named.has(manifest.key)
    )
      named.set(manifest.key, folder);
  const renamed = new Set(
    params.edits.flatMap((edit) =>
      edit.kind === "renameFolder" ? [environmentKey(edit.key)] : [],
    ),
  );
  const documents = new Map<string, string | null>();
  const validations = new Map<string, string | null>();
  const folders = new Map<string, string>();
  const manifestFor = (key: string, name: string) =>
    environmentManifestText({ key, name, organizationId });
  // Where a live environment's files go, made or moved first when the
  // write needs it.
  const folderOf = async (key: string): Promise<string> => {
    const known = folders.get(key);
    if (known) return known;
    const place = placed.get(key);
    const name = live.get(key);
    if (!place || name === undefined)
      throw new ApiError(
        409,
        `The environment ${key} is no longer in Archestra, so its folder takes no change.`,
      );
    if (place.from && (place.from === place.folder || !renamed.has(key))) {
      folders.set(key, place.from);
      return place.from;
    }
    if (place.from) {
      // The same bytes under the new name, the manifest naming it anew.
      const files = await openappaRepositoryIncludes.folderFiles({
        source,
        commit,
        folder: place.from,
      });
      for (const path of files.keys()) documents.set(path, null);
      for (const [path, text] of files)
        documents.set(`${place.folder}${path.slice(place.from.length)}`, text);
    } else
      documents.set(
        `${place.folder}/${ENVIRONMENT_POLICY_FILE}`,
        await environmentLevelScaffold({
          level: stored.get(key) ?? "",
          servers,
        }),
      );
    documents.set(
      `${place.folder}/${ENVIRONMENT_MANIFEST_FILE}`,
      manifestFor(key, name),
    );
    folders.set(key, place.folder);
    return place.folder;
  };
  // A level as the write leaves it so far: its own text, else the commit's.
  const levelText = (folder: string) => {
    const path = `${folder}/${ENVIRONMENT_POLICY_FILE}`;
    if (documents.has(path)) return documents.get(path) ?? "";
    return listings.find((listing) => listing.folder === folder)?.policy ?? "";
  };
  // A folder moves before anything is written into it.
  const ordered = [
    ...params.edits.filter((edit) => edit.kind === "renameFolder"),
    ...params.edits.filter((edit) => edit.kind !== "renameFolder"),
  ];
  for (const edit of ordered) {
    if (edit.kind === "rootFile") {
      documents.set(edit.path, edit.text);
      continue;
    }
    if (edit.kind === "rootValidation") {
      validations.set(edit.path, null);
      continue;
    }
    const key = environmentKey(edit.key);
    if (edit.kind === "manifest" && !live.has(key)) {
      // Gone from Archestra: its folder, if any, is marked deleted once.
      const folder = named.get(key);
      const manifest = folder ? manifests.get(folder) : undefined;
      if (!folder || !manifest || manifest.deleted) continue;
      if (!edit.deleted)
        throw new ApiError(
          409,
          `The environment ${key} is no longer in Archestra: its manifest is marked deleted, saying when and by whom.`,
        );
      documents.set(
        `${folder}/${ENVIRONMENT_MANIFEST_FILE}`,
        environmentManifestText({
          key,
          name: manifest.name ?? "",
          organizationId,
          deleted: edit.deleted,
        }),
      );
      folders.set(key, folder);
      continue;
    }
    const folder = await folderOf(key);
    switch (edit.kind) {
      case "manifest":
        documents.set(
          `${folder}/${ENVIRONMENT_MANIFEST_FILE}`,
          manifestFor(key, live.get(key) ?? ""),
        );
        break;
      case "renameFolder":
        break;
      case "level":
        documents.set(`${folder}/${ENVIRONMENT_POLICY_FILE}`, edit.text);
        break;
      case "validation":
        // The planner copies only a name the folder does not hold.
        validations.set(
          repositoryPath(
            source,
            `${folder}/${ENVIRONMENT_VALIDATIONS_FOLDER}/${edit.name}`,
          ),
          edit.text,
        );
        break;
      case "serverFile": {
        documents.set(`${folder}/${servers}/${edit.namespace}.toml`, edit.text);
        if (edit.text === null) break;
        const level = levelText(folder);
        const including = await withServerRulesFolderIncluded(level, servers);
        if (including !== level)
          documents.set(`${folder}/${ENVIRONMENT_POLICY_FILE}`, including);
        break;
      }
    }
  }
  // What the commit holds already is no change.
  const now = await openappaRepositoryIncludes.read({
    source,
    commit,
    paths: [...documents.keys()],
  });
  const changed = new Map(
    [...documents]
      .filter(([path, text]) => (now.get(path) ?? null) !== text)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    commit,
    folders,
    documents: changed,
    validations,
    files: [
      ...[...changed].map(([path, content]) => ({
        path: repositoryPath(source, path),
        content,
      })),
      ...[...validations]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, content]) => ({ path, content })),
    ],
  };
}

/**
 * Whether the pull after the write's merge would accept it: the policy
 * check `checkCommitPolicy` runs on the commit it was planned on, with the
 * write's files in place. A preview shows what the pull request's own
 * check will say.
 */
export async function checkFolderWrite(params: {
  organizationId: string;
  source: FolderSource;
  write: FolderWrite;
}): Promise<{ valid: boolean; errors: string[] }> {
  const checked = await checkWrittenPolicy({
    organizationId: params.organizationId,
    source: params.source,
    commit: params.write.commit,
    files: params.write.documents,
  });
  return checked.valid
    ? { valid: true, errors: [] }
    : { valid: false, errors: checked.errors };
}

/**
 * Propose a write as one commit on `head` from the commit it was planned
 * on, then a pull request into the source's branch (a merge request on
 * GitLab). Refused when Git sync has accepted another commit since: the
 * write would undo what that one changed. A head kept for one pull request
 * at a time (`fixedHead`) is cleared first, or, with `replacing` naming its
 * open pull request, moved to the new commit so that one carries it. GitLab
 * opens a new merge request and closes the one it replaces.
 */
export async function openFolderPull(params: {
  organizationId: string;
  source: FolderSource;
  write: FolderWrite;
  title: string;
  body: string;
  /** The commit message: the title, and anything a check reads from it. */
  message: string;
  head: string;
  fixedHead?: boolean;
  replacing?: { number: number; url: string } | null;
}): Promise<{ number: number; url: string; head: string }> {
  const { organizationId, write } = params;
  const current = await OpenAppaGithubSyncModel.find(organizationId);
  if (
    !current?.repo ||
    current.repo !== params.source.repo ||
    current.sourceCommit !== write.commit
  )
    throw new ApiError(
      409,
      "GitHub has changed since the last policy sync. Sync the policy, then review the new revision.",
    );
  if (write.files.length === 0)
    throw new ApiError(
      400,
      "The change leaves the policy repository as it is.",
    );
  const source = { ...params.source, sourceCommit: write.commit };
  return source.gitlabTokenId
    ? openGitlabRequest({
        ...params,
        source,
        gitlabTokenId: source.gitlabTokenId,
      })
    : openGithubRequest({ ...params, source });
}

/**
 * The open pull request from `head`, null when there is none, or undefined
 * when GitHub could not say.
 */
export async function openGithubPullFrom(params: {
  token: string;
  base: string;
  repo: string;
  head: string;
}): Promise<
  { number: number; url: string; headSha?: string } | null | undefined
> {
  const owner = params.repo.slice(0, params.repo.indexOf("/"));
  try {
    const pulls = await githubJson<
      Array<{ number?: number; html_url?: string; head?: { sha?: string } }>
    >({
      token: params.token,
      url: `${params.base}/pulls?state=open&head=${encodeURIComponent(`${owner}:${params.head}`)}`,
      errors: githubPolicyChangeErrors,
    });
    const pull = pulls[0];
    return pull?.number && pull.html_url
      ? {
          number: pull.number,
          url: pull.html_url,
          ...(typeof pull.head?.sha === "string"
            ? { headSha: pull.head.sha }
            : {}),
        }
      : null;
  } catch (err) {
    logger.warn({ err }, "OpenAPPA could not look for an open pull request");
    return undefined;
  }
}

// ===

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

async function openGithubRequest(params: {
  source: FolderSource;
  write: FolderWrite;
  title: string;
  body: string;
  message: string;
  head: string;
  fixedHead?: boolean;
  replacing?: { number: number; url: string } | null;
}): Promise<{ number: number; url: string; head: string }> {
  const { source, write } = params;
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    contents: "write",
    pull_requests: "write",
  });
  if (!token)
    throw new ApiError(
      409,
      "The policy repository is read without a credential that can open pull requests.",
    );
  const base = `${api}/repos/${source.repo}`;
  const github = <T>(request: {
    url: string;
    method?: "GET" | "POST" | "PATCH";
    body?: object;
  }) => githubJson<T>({ ...request, token, errors: githubPolicyChangeErrors });
  const parent = await github<{ tree?: { sha?: string } }>({
    url: `${base}/git/commits/${write.commit}`,
  });
  const tree = await github<{ sha?: string }>({
    url: `${base}/git/trees`,
    method: "POST",
    body: {
      base_tree: checkedSha(parent.tree?.sha),
      // A null sha removes the file from the tree.
      tree: write.files.map((file) => ({
        path: file.path,
        mode: "100644",
        type: "blob",
        ...(file.content === null ? { sha: null } : { content: file.content }),
      })),
    },
  });
  const commit = await github<{ sha?: string }>({
    url: `${base}/git/commits`,
    method: "POST",
    // No author or committer: GitHub signs the commit for the App only then.
    body: {
      message: params.message,
      tree: checkedSha(tree.sha),
      parents: [write.commit],
    },
  });
  const sha = checkedSha(commit.sha);
  const ref = `${base}/git/refs/heads/${params.head}`;
  if (params.replacing) {
    // The waiting pull request's branch moves to the new commit: the same
    // pull request carries the change, its text brought along.
    await github({ url: ref, method: "PATCH", body: { sha, force: true } });
    await github({
      url: `${base}/pulls/${params.replacing.number}`,
      method: "PATCH",
      body: { title: params.title, body: params.body },
    });
    return { ...params.replacing, head: sha };
  }
  // A branch left by an earlier, closed pull request would refuse the new one.
  if (params.fixedHead)
    await githubFetch({ url: ref, token, method: "DELETE" }).catch(() => null);
  await github({
    url: `${base}/git/refs`,
    method: "POST",
    body: { ref: `refs/heads/${params.head}`, sha },
  });
  let answered = false;
  try {
    const branch =
      source.ref ??
      (await github<{ default_branch: string }>({ url: base })).default_branch;
    const pull = await githubJson<{ number: number; html_url: string }>({
      url: `${base}/pulls`,
      token,
      method: "POST",
      body: {
        title: params.title,
        body: params.body,
        head: params.head,
        base: branch,
      },
      errors: (response) => {
        answered = true;
        return githubPolicyChangeErrors(response);
      },
    });
    return { number: pull.number, url: pull.html_url, head: sha };
  } catch (error) {
    // Without GitHub's answer the pull request may have opened all the same.
    const opened = answered
      ? null
      : await openGithubPullFrom({
          token,
          base,
          repo: source.repo,
          head: params.head,
        });
    if (opened) return { number: opened.number, url: opened.url, head: sha };
    // A branch with no pull request goes, so the next try starts clean. A
    // lookup that failed too leaves it: it may hold a pull request.
    if (opened === null)
      await githubFetch({ url: ref, token, method: "DELETE" }).catch(
        () => null,
      );
    throw error;
  }
}

function checkedSha(sha: unknown): string {
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
    throw new ApiError(502, "GitHub returned an invalid object");
  return sha;
}

async function openGitlabRequest(params: {
  source: FolderSource;
  gitlabTokenId: string;
  write: FolderWrite;
  title: string;
  body: string;
  replacing?: { number: number; url: string } | null;
}): Promise<{ number: number; url: string; head: string }> {
  const { source, write } = params;
  const access = await resolveOpenAppaGitlabAccess({
    organizationId: source.organizationId,
    gitlabTokenId: params.gitlabTokenId,
  });
  const branch =
    source.ref ??
    (await openappaGitlab.defaultBranch({ access, repo: source.repo }));
  const opened = await openappaGitlab.proposeChange({
    access,
    repo: source.repo,
    branch,
    baseSha: write.commit,
    title: params.title,
    summary: params.body,
    upsert: write.files.flatMap((file) =>
      file.content === null ? [] : [{ path: file.path, content: file.content }],
    ),
    delete: write.files.flatMap((file) =>
      file.content === null ? [file.path] : [],
    ),
  });
  // Each merge request has a branch of its own: the one this replaces
  // gives way only now that its successor is open.
  if (params.replacing && params.replacing.number !== opened.iid)
    await gitClient(access)
      .json(
        `${gitClient(access).repoApi(source.repo)}/merge_requests/${params.replacing.number}`,
        {
          method: "PUT",
          body: {
            state_event: "close",
            description: `Closed: !${opened.iid} replaces it.`,
          },
        },
      )
      .catch((error: unknown) =>
        logger.warn(
          { repo: source.repo, number: params.replacing?.number, error },
          "OpenAPPA could not close a merge request another replaces",
        ),
      );
  return { number: opened.iid, url: opened.webUrl, head: opened.sha };
}
