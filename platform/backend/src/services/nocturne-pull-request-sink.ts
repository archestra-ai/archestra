import {
  type NocturnePullRequestState,
  NocturnePullRequestStateSchema,
} from "@archestra/shared/nocturne";
import { z } from "zod";
import config from "@/config";
import { gitClient, resolveGitCredentialAccess } from "@/git-hosts/git-access";
import { GitHostError, type GitHostClient } from "@/git-hosts/git-host-client";
import NocturneSettingsModel from "@/models/nocturne-settings";
import {
  acceptsPullRequest,
  canonicalOf,
  changedFiles,
  type NocturneBaseFile,
  type NocturneFileMode,
  hostRepoOf,
  pullRequestText,
  utf8TextOf,
} from "./nocturne-pull-request-change";
import {
  type NocturneDoneApply,
  type NocturneSink,
  NocturneSinkError,
  type NocturneSinkProposal,
  type NocturneSinkResult,
} from "./nocturne-sink";

/**
 * The pull request Sink: one pull request per shared change, in the repo and
 * the file the Curator chose, with the GitHub App or GitHub token the
 * Nocturne settings name for repository access, and only in a repo they
 * list: a repo name comes from sessions, so an unlisted one never gets the
 * credential. The edits are applied to the files on the default branch, all
 * in one commit, each keeping its git mode (an edit whose text is no longer
 * there adds its new text at the end, named in the description). It finishes once the pull request is open: reviewing
 * and merging it is the repo's, and `check` reads how that went.
 */
export const nocturnePullRequestSink: NocturneSink = {
  id: "pull_request",

  staleAfterMs: 10 * 60_000,

  accepts: acceptsPullRequest,

  refusal: ({ superseded }) =>
    superseded ? "A newer proposal supersedes this one." : null,

  async apply({ organizationId, proposal }) {
    const { client, repo } = await githubAccess({
      organizationId,
      repo: proposal.repo,
    });
    return openPullRequest({ client, repo, proposal });
  },

  async check({ organizationId, url, ref }) {
    const { repo: path, number } = PullRequestRefSchema.parse(ref);
    const hostRepo = `${new URL(url).hostname}/${path}`;
    const { client, repo } = await githubAccess({
      organizationId,
      repo: hostRepo,
    });
    const pull = await client.json<{
      state: string;
      merged: boolean;
      merged_at: string | null;
    }>(`${client.repoApi(repo)}/pulls/${number}`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const state: NocturnePullRequestState = pull.merged
      ? "merged"
      : pull.state === "closed"
        ? "closed"
        : "open";
    return {
      state: "done",
      url,
      ref: {
        repo: path,
        number,
        state,
        mergedAt: state === "merged" ? pull.merged_at : null,
      } satisfies PullRequestRef,
    };
  },
};

/**
 * Where the pull request of a done apply was when last checked, from its
 * `ref`; null when the `ref` is not one the Sink keeps.
 */
export function pullRequestStateOf(
  ref: Record<string, unknown> | null,
): NocturnePullRequestState | null {
  return PullRequestRefSchema.safeParse(ref).data?.state ?? null;
}

/**
 * When the pull request of a done apply merged, from its `ref`; null when
 * it has not, or when it merged before the Sink kept the time.
 */
export function pullRequestMergedAtOf(
  ref: Record<string, unknown> | null,
): string | null {
  const parsed = PullRequestRefSchema.safeParse(ref).data;
  return parsed?.state === "merged" ? (parsed.mergedAt ?? null) : null;
}

// === internal ===

/** What the Sink keeps of a pull request. */
const PullRequestRefSchema = z.object({
  /** `owner/repo` on the host. */
  repo: z.string(),
  number: z.number().int(),
  state: NocturnePullRequestStateSchema,
  /** When it merged, as the host says; absent in refs kept before it was. */
  mergedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
type PullRequestRef = z.infer<typeof PullRequestRefSchema>;

/** A page waits for the check, so it gives up soon. */
const CHECK_TIMEOUT_MS = 5_000;

/** The largest file the Sink changes. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * The GitHub credential the Nocturne settings name for repository access, for
 * a repo (`host/owner/repo`) they list.
 */
async function githubAccess(params: {
  organizationId: string;
  repo: string | null;
}): Promise<{ client: GitHostClient; repo: string }> {
  const { organizationId } = params;
  const settings = await NocturneSettingsModel.find(organizationId);
  if (!settings?.githubAppConfigId) {
    throw new NocturneSinkError(
      "No GitHub App or GitHub token is chosen. Choose one under Repository access in the Nocturne settings.",
    );
  }
  const repo = canonicalOf(params.repo);
  if (!repo || !settings.repoAllowlist?.includes(repo)) {
    throw new NocturneSinkError(
      `Add ${repo ?? "the repository"} to the repositories under Repository access in the Nocturne settings, then try again.`,
    );
  }
  const access = await resolveGitCredentialAccess({
    organizationId,
    credentialId: settings.githubAppConfigId,
  });
  if (access.host.provider !== "github") {
    throw new NocturneSinkError(
      "The credential under Repository access is not a GitHub one.",
    );
  }
  return {
    client: gitClient(access),
    // `owner/repo` on the credential's host.
    repo: hostRepoOf({
      repo: params.repo,
      hostname: new URL(access.host.webUrl).hostname,
    }),
  };
}

/**
 * One commit on `nocturne/<proposal id>` from the default branch, and a pull
 * request from it. Tried again after a failure, it reuses the branch, and an
 * open pull request from it is the result.
 *
 * @internal exported for tests
 */
export async function openPullRequest(params: {
  client: GitHostClient;
  /** `owner/repo` on the host. */
  repo: string;
  proposal: NocturneSinkProposal;
}): Promise<NocturneSinkResult> {
  const { client, repo, proposal } = params;
  const api = client.repoApi(repo);
  const head = `nocturne/${proposal.id}`;
  const open = await client.json<Array<{ number: number; html_url: string }>>(
    `${api}/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${head}`)}`,
  );
  if (open[0]) return opened({ repo, pull: open[0] });

  const branch = await client.defaultBranch(repo);
  const baseSha = await client.resolveCommit(repo, branch);
  const baseCommit = await client.json<{ tree: { sha: string } }>(
    `${api}/git/commits/${baseSha}`,
  );
  const modeOf = fileModes({ client, api, rootTree: baseCommit.tree.sha });
  const readBase = async (path: string): Promise<NocturneBaseFile | null> => {
    const bytes = await client.readFile({
      repo,
      ref: baseSha,
      path,
      maxBytes: MAX_FILE_BYTES,
    });
    if (bytes) {
      const text = utf8TextOf(bytes);
      if (text === null) {
        throw new NocturneSinkError(`${path} is not UTF-8 text.`);
      }
      return { text, mode: await modeOf(path) };
    }
    if (await client.pathExists({ repo, ref: baseSha, path })) {
      throw new NocturneSinkError(`${path} is too large to change.`);
    }
    return null;
  };
  const files = await changedFiles({ proposal, readBase, branch });
  const text = pullRequestText({
    proposal,
    files,
    proposalUrl: new URL(
      `/nocturne/proposals/${proposal.id}`,
      config.frontendBaseUrl,
    ).toString(),
  });

  try {
    const tree = await client.json<{ sha: string }>(`${api}/git/trees`, {
      body: {
        base_tree: baseCommit.tree.sha,
        tree: files.map((file) => ({
          path: file.path,
          mode: file.mode,
          type: "blob",
          content: file.text,
        })),
      },
    });
    // No author or committer: GitHub then signs the commit for the App.
    const commit = await client.json<{ sha: string }>(`${api}/git/commits`, {
      body: { message: text.title, tree: tree.sha, parents: [baseSha] },
    });
    try {
      await client.json(`${api}/git/refs`, {
        body: { ref: `refs/heads/${head}`, sha: commit.sha },
      });
    } catch (error) {
      // The branch of an earlier try: point it at this commit.
      if (!(error instanceof GitHostError) || error.status !== 422) throw error;
      await client.json(`${api}/git/refs/heads/${head}`, {
        method: "PATCH",
        body: { sha: commit.sha, force: true },
      });
    }
    const pull = await client.json<{ number: number; html_url: string }>(
      `${api}/pulls`,
      { body: { title: text.title, body: text.body, head, base: branch } },
    );
    return opened({ repo, pull });
  } catch (error) {
    if (error instanceof GitHostError && [403, 404].includes(error.status)) {
      throw new NocturneSinkError(
        `The credential for pull requests could not open a pull request in ${repo}. It needs write access to the repo's contents and pull requests.`,
      );
    }
    throw error;
  }
}

/**
 * The git mode of a file at the base commit, so a change keeps an
 * executable script executable. The contents API does not give it, and a
 * whole recursive tree can be truncated in a large repo, so this walks one
 * tree per folder on the way to the file, each fetched once per apply. A
 * link or a submodule is refused: the Sink writes the text of regular files
 * only.
 */
function fileModes(params: {
  client: GitHostClient;
  api: string;
  rootTree: string;
}): (path: string) => Promise<NocturneFileMode> {
  const { client, api } = params;
  const trees = new Map<string, Promise<GitTree>>();
  const treeOf = (sha: string) => {
    const tree =
      trees.get(sha) ?? client.json<GitTree>(`${api}/git/trees/${sha}`);
    trees.set(sha, tree);
    return tree;
  };
  return async (path) => {
    const parts = path.split("/");
    let tree = await treeOf(params.rootTree);
    for (const [index, name] of parts.entries()) {
      const entry = tree.tree.find((item) => item.path === name);
      if (!entry && tree.truncated) {
        throw new NocturneSinkError(
          `The folder of ${path} is too large to read its file mode.`,
        );
      }
      if (index < parts.length - 1) {
        if (entry?.type !== "tree") {
          throw new NocturneSinkError(`${path} is not a file in the repo.`);
        }
        tree = await treeOf(entry.sha);
        continue;
      }
      switch (entry?.mode) {
        case "100644":
        case "100755":
          return entry.mode;
        default:
          throw new NocturneSinkError(
            `${path} is not a regular file in the repo, such as a link, so it is not changed.`,
          );
      }
    }
    throw new NocturneSinkError("The proposal names no file in the repo.");
  };
}

/** A folder as the git trees API gives it, without `recursive`. */
interface GitTree {
  tree: Array<{ path: string; mode: string; type: string; sha: string }>;
  truncated?: boolean;
}

function opened(params: {
  repo: string;
  pull: { number: number; html_url: string };
}): NocturneDoneApply {
  return {
    state: "done",
    url: params.pull.html_url,
    ref: {
      repo: params.repo,
      number: params.pull.number,
      state: "open",
    } satisfies PullRequestRef,
  };
}
