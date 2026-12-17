import { createHash } from "node:crypto";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { enterpriseTier } from "@/enterprise-tier";
import { gitClient } from "@/git-hosts/git-access";
import logger from "@/logging";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  ENVIRONMENT_MANIFEST_FILE,
  ENVIRONMENTS_BRANCH,
  ENVIRONMENTS_FOLDER,
  environmentManifests,
  environmentManifestText,
  placedEnvironmentFolders,
  resolveEnvironmentFolders,
} from "@/openappa/environment-folders";
import { environmentKey } from "@/openappa/environment-key";
import { levelAccess } from "@/services/guardrails-policy";
import { policyDiff } from "@/services/guardrails-policy-proposal";
import {
  checkFolderWrite,
  type FolderEdit,
  type FolderSource,
  openFolderPull,
  planFolderWrite,
} from "@/services/openappa-environment-folder-writes";
import {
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
  liveEnvironmentNames,
  POLICY_CHECK_NAME,
} from "@/services/openappa-github-sync";
import { withOpenAppaLease } from "@/services/openappa-leases";
import { ApiError } from "@/types";
import type {
  AppaEnvironmentFolders,
  EnvironmentFoldersPreview,
} from "@/types/openappa-github-sync";
import { trackBackgroundWork } from "@/utils/background-work";

/**
 * The environments' folders in the Git sync policy repository follow the
 * environments in Archestra. Each environment has its folder under
 * `environments/`, named for it, with a manifest that names it by its id; a
 * deleted one's manifest is marked deleted, so the folder is read no more
 * and its history stays. The built-in environment has none: its files are
 * the policy's own folder, so no folder is created for it, and renaming it
 * changes nothing in the repository. When an environment is created,
 * renamed or deleted, and after each pull, the folders are compared with the
 * environments and what differs is proposed as one pull request on a fixed
 * branch (a merge request on GitLab): replaced while it waits, closed once
 * the repository is current. It changes no rule, so the policy check accepts
 * it as Archestra's own and the GitHub App merges it, auto-merge on or off.
 */

/** The last look for an organization's source, as the settings show it. */
export async function getEnvironmentFoldersState(
  organizationId: string,
): Promise<AppaEnvironmentFolders | undefined> {
  return (await recorded(organizationId))?.status;
}

/** Forget the last look: the source moved, so the next pull looks anew. */
export async function forgetEnvironmentFoldersState(organizationId: string) {
  await cacheManager
    .delete(stateKey(organizationId))
    .catch((error) =>
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not forget the environments' folders' state",
      ),
    );
}

/**
 * Compare the environments' folders at the accepted commit with the
 * environments and bring them in line: open the pull request when none
 * waits, replace the one that does when the change differs, close it when
 * nothing differs. Only for a Git sync source with an accepted commit.
 * Never fails: the outcome is recorded for the settings page. One look runs
 * at a time across replicas; another that finds one running leaves the
 * outcome to it.
 */
export async function maintainEnvironmentFolders(
  organizationId: string,
): Promise<AppaEnvironmentFolders | undefined> {
  return look({ organizationId });
}

/**
 * Look soon, in the background: an environment was just created, renamed or
 * deleted. The changes of the next moment share one look, and a look that
 * runs already is waited for, so none is missed. Never fails.
 */
export function environmentFoldersSoon(organizationId: string): Promise<void> {
  return soonLooks.schedule(organizationId);
}

export { environmentRulesLeaving } from "@/services/openappa-server-carry-over";

/**
 * An environment was just deleted: the policy is composed again without its
 * own rules, and its folder is looked at soon. Never fails.
 */
export async function environmentDeleted(
  organizationId: string,
): Promise<void> {
  await openappaBatteriesService
    .recompileOrganizations([organizationId])
    .catch((error) =>
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not compose the policy again after an environment was deleted",
      ),
    );
  await environmentFoldersSoon(organizationId);
}

// ===

/** How long one look may take to compare and propose before another may. */
const LOOK_LEASE_MS = 2 * 60_000;

/** How long a look soon after a change waits for one another replica runs. */
const LOOK_WAIT_MS = 30_000;

/** How long changes gather before a look soon after them. */
const SOON_DELAY_MS = 1_000;

/** How long the last look stands, past any sync interval. */
const STATE_TTL = 30 * 24 * 60 * 60_000;

const PULL_TITLE = "Bring the environments' folders in line with Archestra";

type Recorded = {
  status: AppaEnvironmentFolders;
  /** What the open pull request writes, as a hash: one that differs replaces it. */
  written?: string;
  /** The commit it was left at: one pushed on top of it is replaced. */
  head?: string;
};

/** The looks soon after a change, one waiting per organization. */
class SoonLooks {
  private readonly waiting = new Map<string, Promise<void>>();
  private readonly last = new Map<string, Promise<void>>();

  schedule(organizationId: string): Promise<void> {
    const waiting = this.waiting.get(organizationId);
    if (waiting) return waiting;
    const before = this.last.get(organizationId);
    const run = (async () => {
      // A source that is not synced has no folders to keep: nothing waits.
      if (!syncedSource(await OpenAppaGithubSyncModel.find(organizationId)))
        return;
      await new Promise((resolve) => setTimeout(resolve, SOON_DELAY_MS));
      await before;
      // A change from here on takes a look of its own.
      this.waiting.delete(organizationId);
      await look({ organizationId, waitMs: LOOK_WAIT_MS });
    })()
      .catch((error) =>
        logger.warn(
          { organizationId, error },
          "OpenAPPA could not bring the environments' folders in line",
        ),
      )
      .finally(() => {
        if (this.waiting.get(organizationId) === run)
          this.waiting.delete(organizationId);
        if (this.last.get(organizationId) === run)
          this.last.delete(organizationId);
      });
    this.waiting.set(organizationId, run);
    this.last.set(organizationId, run);
    trackBackgroundWork(run);
    return run;
  }
}

const soonLooks = new SoonLooks();

async function look(params: {
  organizationId: string;
  waitMs?: number;
}): Promise<AppaEnvironmentFolders | undefined> {
  const { organizationId } = params;
  try {
    const source = syncedSource(
      await OpenAppaGithubSyncModel.find(organizationId),
    );
    if (!source) return undefined;
    const leased = await withOpenAppaLease({
      key: `${CacheKey.OpenAppaPolicyCheck}-environments-lease-${organizationId}`,
      ttlMs: LOOK_LEASE_MS,
      waitMs: params.waitMs,
      work: () => lookAndRecord(source),
    });
    return leased.ran
      ? leased.value
      : await getEnvironmentFoldersState(organizationId);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not bring the environments' folders in line",
    );
    return undefined;
  }
}

/** A Git sync source with an accepted commit, or null. */
function syncedSource(
  row: Awaited<ReturnType<typeof OpenAppaGithubSyncModel.find>>,
): FolderSource | null {
  if (!row?.interval || !row.repo || !row.path || !row.sourceCommit)
    return null;
  return {
    ...row,
    repo: row.repo,
    path: row.path,
    sourceCommit: row.sourceCommit,
  };
}

async function lookAndRecord(
  source: FolderSource,
): Promise<AppaEnvironmentFolders> {
  const { organizationId } = source;
  const previous = await recorded(organizationId);
  let next: Recorded;
  try {
    next = await compareAndPropose(source, previous);
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not compare the environments' folders with the environments",
    );
    // The pull request already open stays known: the next look updates or
    // closes it, and the settings keep pointing at it meanwhile.
    next = {
      ...previous,
      status: {
        state: "unavailable",
        changes: previous?.status.changes ?? [],
        autoMerge: autoMerges(source),
        ...(previous?.status.pull ? { pull: previous.status.pull } : {}),
        detail:
          error instanceof ApiError
            ? error.message
            : "Could not reach the policy repository",
        checkedAt: new Date().toISOString(),
      },
    };
  }
  await cacheManager
    .set(stateKey(organizationId), next, STATE_TTL)
    .catch((error) =>
      logger.warn(
        { organizationId, error },
        "OpenAPPA could not record the environments' folders' state",
      ),
    );
  return next.status;
}

async function compareAndPropose(
  source: FolderSource,
  previous: Recorded | undefined,
): Promise<Recorded> {
  const { organizationId } = source;
  const checkedAt = new Date().toISOString();
  const autoMerge = autoMerges(source);
  const host = await repositoryHost(source);
  if (!host)
    return {
      status: {
        state: "unavailable",
        changes: [],
        autoMerge,
        detail:
          "The policy repository is read without a credential that can open pull requests, so the environments' folders are not kept.",
        checkedAt,
      },
    };
  // Our earlier pull request: still waiting, merged, or closed.
  const earlier = previous?.status.pull
    ? await host.pull(previous.status.pull.number)
    : null;
  const open = earlier?.state === "open" ? earlier.pull : null;
  // Merged after the commit this look reads: the pull it starts reads the
  // folders it wrote, and looks again then.
  if (
    earlier?.state === "merged" &&
    !(await host.contains(source.sourceCommit, earlier.mergeCommit))
  )
    return {
      ...previous,
      status: {
        state: "current",
        changes: [],
        autoMerge,
        checkedAt,
      },
    };
  const planned = await plannedEdits(source);
  const write = await planFolderWrite({
    organizationId,
    source,
    edits: planned.edits,
  });
  if (write.files.length === 0) {
    if (open)
      await host.closePull(
        open.number,
        "the environments' folders are in line with the environments now",
      );
    return {
      status: { state: "current", changes: [], autoMerge, checkedAt },
    };
  }
  const written = writeHash(write.files);
  // The waiting pull request stands while it writes the same, as written.
  if (
    open &&
    previous?.written === written &&
    earlier?.state === "open" &&
    earlier.head === previous.head
  )
    return {
      status: {
        state: "pull_open",
        changes: planned.changes,
        pull: open,
        autoMerge,
        checkedAt,
      },
      written,
      head: previous.head,
    };
  // A pull that would refuse the folders as written is not proposed: the
  // policy stays as it is, and the settings say why.
  const checked = await checkFolderWrite({ organizationId, source, write });
  if (!checked.valid) {
    if (open)
      await host.closePull(
        open.number,
        "the environments changed, and Git sync could not read the folders as this would write them",
      );
    return {
      status: {
        state: "unavailable",
        changes: planned.changes,
        autoMerge,
        detail: `Git sync could not read the folders as they would be written: ${checked.errors.join(" ")}`,
        checkedAt,
      },
    };
  }
  const pull = await openFolderPull({
    organizationId,
    source,
    write,
    title: PULL_TITLE,
    body: pullBody(planned.changes, autoMerge),
    message: PULL_TITLE,
    head: ENVIRONMENTS_BRANCH,
    fixedHead: true,
    replacing: open,
  });
  logger.info(
    {
      organizationId,
      repo: source.repo,
      changes: planned.changes,
      pull: pull.number,
      updated: open?.number === pull.number,
    },
    "OpenAPPA proposed the environments' folders to the policy repository",
  );
  return {
    status: {
      state: "pull_open",
      changes: planned.changes,
      pull: { number: pull.number, url: pull.url },
      autoMerge,
      checkedAt,
    },
    written,
    head: pull.head,
  };
}

/**
 * The edits that bring the folders in line, each with the line that says
 * it: a folder for each environment that has none, a folder moved for one
 * renamed, a manifest named anew, and a deleted one's folder removed.
 */
async function plannedEdits(
  source: FolderSource,
  /**
   * The environments' names by key, as a change about to be made leaves
   * them; as they are now when not given.
   */
  names?: ReadonlyMap<string, string>,
): Promise<{ edits: FolderEdit[]; changes: string[] }> {
  const { organizationId } = source;
  const [listings, live] = await Promise.all([
    openappaRepositoryIncludes.environmentFolders({
      source,
      commit: source.sourceCommit,
    }),
    names ?? liveEnvironmentNames(organizationId),
  ]);
  const placed = placedEnvironmentFolders({
    listings,
    organizationId,
    wanted: [...live].map(([key, name]) => ({ key, name })),
  });
  const manifests = environmentManifests(listings);
  const edits: FolderEdit[] = [];
  const changes: string[] = [];
  for (const [key, place] of [...placed].sort(([, a], [, b]) =>
    a.folder.localeCompare(b.folder),
  )) {
    const name = live.get(key) ?? "";
    if (!place.from) {
      edits.push({ kind: "manifest", key });
      changes.push(`Creates ${place.folder} for the ${name} environment.`);
      continue;
    }
    if (place.from !== place.folder) {
      edits.push({ kind: "renameFolder", key }, { kind: "manifest", key });
      changes.push(
        `Renames ${place.from} to ${place.folder}: the environment is named ${name} now.`,
      );
      continue;
    }
    const text = listings.find(
      (listing) => listing.folder === place.folder,
    )?.manifest;
    if (text !== environmentManifestText({ key, name, organizationId })) {
      edits.push({ kind: "manifest", key });
      changes.push(
        `Names the ${name} environment as it is now in ${place.folder}/${ENVIRONMENT_MANIFEST_FILE}.`,
      );
    }
  }
  // An environment gone from Archestra: its folder goes, with every file in
  // it, one an earlier deletion marked deleted too.
  const removed = new Set<string>();
  for (const [folder, manifest] of [...manifests].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const { key } = manifest;
    if (
      live.has(key) ||
      removed.has(key) ||
      (manifest.organization !== null &&
        manifest.organization !== organizationId)
    )
      continue;
    removed.add(key);
    edits.push({ kind: "removeFolder", key });
    changes.push(
      `Removes ${folder}: the ${manifest.name ?? key} environment was deleted in ${archestraMcpBranding.appName}.`,
    );
  }
  return { edits, changes };
}

/**
 * What creating an environment, or renaming one, writes in the Git sync
 * policy repository, for the form to show before it is saved: the pull
 * request that brings the environments' folders in line, as the look after
 * the change would propose it, with whatever else it would bring in line
 * too. Nothing without Git sync, whose levels are kept by the environment's
 * id. The texts are shown to someone who may read the Guardrails policy;
 * anyone else sees what each change does, one line each.
 */
export async function previewEnvironmentFolders(params: {
  organizationId: string;
  userId: string;
  /** The environment renamed or deleted; null for one about to be created. */
  environmentId: string | null;
  /** Its name once saved; absent for one about to be deleted. */
  name?: string;
}): Promise<EnvironmentFoldersPreview> {
  const { organizationId } = params;
  const row = await OpenAppaGithubSyncModel.find(organizationId);
  const source = syncedSource(row);
  const nothing: EnvironmentFoldersPreview = {
    delivery: row?.interval ? "pull_request" : "policy",
    outcome: "none",
    changes: [],
    documents: [],
  };
  if (!enterpriseTier.isOpenappaActive() || !source) return nothing;
  const live = new Map(await liveEnvironmentNames(organizationId));
  const names = new Map(live);
  const changed = params.environmentId
    ? environmentKey(params.environmentId)
    : NEW_ENVIRONMENT_KEY;
  if (params.name === undefined) names.delete(changed);
  else names.set(changed, params.name.trim());
  const planned = await plannedEdits(source, names);
  const write = await planFolderWrite({
    organizationId,
    source,
    edits: planned.edits,
    live: names,
  });
  if (write.files.length === 0) return nothing;
  const mayRead = await userHasPermission(
    params.userId,
    organizationId,
    "guardrailsPolicy",
    "read",
  );
  if (!mayRead)
    return { ...nothing, outcome: "moves", changes: planned.changes };
  const paths = [...write.documents.keys()];
  const [before, listings] = await Promise.all([
    openappaRepositoryIncludes.readAccepted({ organizationId, paths }),
    openappaRepositoryIncludes.environmentFolders({
      source,
      commit: source.sourceCommit,
    }),
  ]);
  // Each environment's folder now and as the write leaves it: a renamed
  // one's files leave the first for the second.
  const folders = new Map(write.folders);
  for (const [key, listing] of resolveEnvironmentFolders({
    listings,
    organizationId,
  }).folders)
    if (folders.get(key) !== listing.folder)
      folders.set(`${key}\u0000before`, listing.folder);
  // A deleted one's folder is named by the name it had: in Archestra, or as
  // its manifest says for one deleted before.
  const nameOf = new Map([
    ...[...environmentManifests(listings).values()].flatMap((manifest) =>
      manifest.name ? [[manifest.key, manifest.name] as const] : [],
    ),
    ...live,
    ...names,
  ]);
  for (const key of folders.keys())
    if (key.endsWith("\u0000before"))
      nameOf.set(key, live.get(key.slice(0, -"\u0000before".length)) ?? key);
  // A folder's texts are its environment's policy: shown to who may read
  // that one. The other folders' changes stay named, one line each.
  const keyOf = (path: string) => {
    for (const [key, folder] of folders)
      if (path.startsWith(`${folder}/`)) return key.split("\u0000")[0] ?? key;
    return null;
  };
  const keys = [
    ...new Set([...folders.keys()].map((key) => key.split("\u0000")[0] ?? key)),
  ].filter((key) => key !== NEW_ENVIRONMENT_KEY);
  const access = await levelAccess({
    organizationId,
    userId: params.userId,
    environmentIds: keys,
  });
  const readsAll = keys.every((key) => access.readable(key));
  const shows = (path: string) => {
    const key = keyOf(path);
    // A file in no environment's folder is shown to who reads them all.
    if (key === null) return readsAll;
    return key === NEW_ENVIRONMENT_KEY || access.readable(key);
  };
  const documents = [...write.documents]
    .filter(([path]) => shows(path))
    .map(([path, after]) => {
      const was = before.get(path) ?? null;
      const shown = repositoryPath(source, path);
      return {
        path: shown,
        change:
          was === null
            ? ("added" as const)
            : after === null
              ? ("removed" as const)
              : ("changed" as const),
        before: was ?? "",
        after: after ?? "",
        diff: policyDiff({ before: was ?? "", after: after ?? "", path: shown })
          .diff,
        kind: path.endsWith(`/${ENVIRONMENT_MANIFEST_FILE}`)
          ? ("manifest" as const)
          : ("policy" as const),
        environment: environmentOfFolder(path, folders, nameOf),
      };
    });
  return {
    ...nothing,
    outcome: "moves",
    changes: planned.changes,
    documents,
  };
}

/**
 * The key a new environment's folder is planned under before it has an id:
 * its manifest shows this in place of the id it gets.
 */
const NEW_ENVIRONMENT_KEY = "(given when saved)";

/**
 * The name of the environment whose folder holds a file: by the folder a
 * write leaves it in, or the one it leaves.
 */
function environmentOfFolder(
  path: string,
  folders: ReadonlyMap<string, string>,
  names: ReadonlyMap<string, string>,
): string {
  for (const [key, folder] of folders)
    if (path.startsWith(`${folder}/`)) return names.get(key) ?? key;
  return path.split("/").slice(0, 2).join("/");
}

/** Whether Archestra merges the pull request itself: a GitHub App source's only. */
function autoMerges(source: FolderSource): boolean {
  return !source.gitlabTokenId && !!source.githubAppConfigId;
}

function pullBody(changes: readonly string[], autoMerge: boolean): string {
  const appName = archestraMcpBranding.appName;
  return [
    `Environments were created, renamed or deleted in ${appName}. This brings their folders under \`${ENVIRONMENTS_FOLDER}/\` in line:`,
    "",
    ...changes.map((change) => `- ${change}`),
    "",
    `It changes no rule: each folder is found by the environment's id in its \`${ENVIRONMENT_MANIFEST_FILE}\`, so the policy reads as before.`,
    "",
    autoMerge
      ? `The ${POLICY_CHECK_NAME} check confirms this pull request changes nothing else; ${appName} merges it once its checks pass, and Git sync applies it right after.`
      : `Merge it to keep the folders in line; ${appName} replaces it when environments change again.`,
  ].join("\n");
}

function writeHash(
  files: ReadonlyArray<{ path: string; content: string | null }>,
): string {
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

async function recorded(organizationId: string): Promise<Recorded | undefined> {
  try {
    return await cacheManager.get<Recorded>(stateKey(organizationId));
  } catch (error) {
    logger.warn(
      { organizationId, error },
      "OpenAPPA could not read the environments' folders' state",
    );
    return undefined;
  }
}

function stateKey(organizationId: string): AllowedCacheKey {
  return `${CacheKey.OpenAppaPolicyCheck}-environments-${organizationId}`;
}

/** Where a pull request of ours stands: a merge names the commit it left. */
type PullState =
  | { state: "open"; pull: { number: number; url: string }; head: string }
  | { state: "merged"; mergeCommit: string }
  | { state: "closed" };

type RepositoryHost = {
  /** Our pull request by number: open, merged, or closed unmerged. */
  pull(number: number): Promise<PullState>;
  /** Whether `commit` has `ancestor` in its history. */
  contains(commit: string, ancestor: string): Promise<boolean>;
  /** Close a pull request of ours, saying why; a failure is logged. */
  closePull(number: number, why: string): Promise<void>;
};

async function repositoryHost(
  source: FolderSource,
): Promise<RepositoryHost | null> {
  if (source.gitlabTokenId) {
    const access = await resolveOpenAppaGitlabAccess({
      organizationId: source.organizationId,
      gitlabTokenId: source.gitlabTokenId,
    });
    const client = gitClient(access);
    return {
      async pull(number) {
        const request = await client.gitlabMergeRequest(source.repo, number);
        if (request.state === "open")
          return {
            state: "open",
            pull: { number: request.iid, url: request.webUrl },
            head: request.sha ?? "",
          };
        return request.state === "merged" && request.mergeCommitSha
          ? { state: "merged", mergeCommit: request.mergeCommitSha }
          : { state: "closed" };
      },
      contains: (commit, ancestor) =>
        client.gitlabContains(source.repo, commit, ancestor),
      async closePull(number, why) {
        await client
          .json(`${client.repoApi(source.repo)}/merge_requests/${number}`, {
            method: "PUT",
            body: { state_event: "close", description: `Closed: ${why}.` },
          })
          .catch((error: unknown) =>
            logger.warn(
              { repo: source.repo, number, error },
              "OpenAPPA could not close an environments' folders merge request",
            ),
          );
      },
    };
  }
  const { token, api } = await resolveOpenAppaGithubAccess(source, {
    contents: "write",
    pull_requests: "write",
  });
  if (!token) return null;
  const base = `${api}/repos/${source.repo}`;
  const github = <T>(request: {
    url: string;
    method?: "GET" | "PATCH";
    body?: object;
  }) => githubJson<T>({ ...request, token, errors: githubPolicyChangeErrors });
  return {
    async pull(number) {
      const pull = await github<{
        number?: number;
        html_url?: string;
        state?: string;
        merged?: boolean;
        merge_commit_sha?: string | null;
        head?: { sha?: string };
      }>({ url: `${base}/pulls/${number}` });
      if (pull.state === "open" && pull.number && pull.html_url)
        return {
          state: "open",
          pull: { number: pull.number, url: pull.html_url },
          head: pull.head?.sha ?? "",
        };
      return pull.merged && pull.merge_commit_sha
        ? { state: "merged", mergeCommit: pull.merge_commit_sha }
        : { state: "closed" };
    },
    async contains(commit, ancestor) {
      if (commit === ancestor) return true;
      const compared = await github<{ status?: string }>({
        url: `${base}/compare/${ancestor}...${commit}`,
      });
      return compared.status === "ahead" || compared.status === "identical";
    },
    async closePull(number, why) {
      await github({
        url: `${base}/pulls/${number}`,
        method: "PATCH",
        body: { state: "closed", body: `Closed: ${why}.` },
      }).catch((error: unknown) =>
        logger.warn(
          { repo: source.repo, number, error },
          "OpenAPPA could not close an environments' folders pull request",
        ),
      );
    },
  };
}
