import {
  type DreamerPullRequestState,
  DreamerPullRequestStateSchema,
} from "@archestra/shared/dreamer";
import { z } from "zod";
import config from "@/config";
import { gitClient, resolveGitCredentialAccess } from "@/git-hosts/git-access";
import { GitHostError, type GitHostClient } from "@/git-hosts/git-host-client";
import DreamerSettingsModel from "@/models/dreamer-settings";
import { dreamerCore } from "./dreamer-pipeline/core";
import {
  acceptsPullRequest,
  applyEdits,
  canonicalOf,
  hostRepoOf,
  pullRequestText,
  referencePath,
} from "./dreamer-pull-request-change";
import {
  type DreamerDoneApply,
  type DreamerSink,
  DreamerSinkError,
  type DreamerSinkProposal,
  type DreamerSinkResult,
} from "./dreamer-sink";

/**
 * The pull request Sink: one pull request per shared change, in the repo and
 * the file the Curator chose, with the GitHub App or GitHub token the
 * Dreamer settings name for repository access, and only in a repo they
 * list: a repo name comes from sessions, so an unlisted one never gets the
 * credential. The edits are applied to the file on the default branch (an
 * edit whose text is no longer there adds its new text at the end, named in
 * the description). It finishes once the pull request is open: reviewing
 * and merging it is the repo's, and `check` reads how that went.
 */
export const dreamerPullRequestSink: DreamerSink = {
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
    const pull = await client.json<{ state: string; merged: boolean }>(
      `${client.repoApi(repo)}/pulls/${number}`,
      { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) },
    );
    const state: DreamerPullRequestState = pull.merged
      ? "merged"
      : pull.state === "closed"
        ? "closed"
        : "open";
    return {
      state: "done",
      url,
      ref: { repo: path, number, state } satisfies PullRequestRef,
    };
  },
};

/**
 * Where the pull request of a done apply was when last checked, from its
 * `ref`; null when the `ref` is not one the Sink keeps.
 */
export function pullRequestStateOf(
  ref: Record<string, unknown> | null,
): DreamerPullRequestState | null {
  return PullRequestRefSchema.safeParse(ref).data?.state ?? null;
}

// === internal ===

/** What the Sink keeps of a pull request. */
const PullRequestRefSchema = z.object({
  /** `owner/repo` on the host. */
  repo: z.string(),
  number: z.number().int(),
  state: DreamerPullRequestStateSchema,
});
type PullRequestRef = z.infer<typeof PullRequestRefSchema>;

/** A page waits for the check, so it gives up soon. */
const CHECK_TIMEOUT_MS = 5_000;

/** The largest file the Sink changes. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * The GitHub credential the Dreamer settings name for repository access, for
 * a repo (`host/owner/repo`) they list.
 */
async function githubAccess(params: {
  organizationId: string;
  repo: string | null;
}): Promise<{ client: GitHostClient; repo: string }> {
  const { organizationId } = params;
  const settings = await DreamerSettingsModel.find(organizationId);
  if (!settings?.githubAppConfigId) {
    throw new DreamerSinkError(
      "No GitHub App or GitHub token is chosen. Choose one under Repository access in the Dreamer settings.",
    );
  }
  const repo = canonicalOf(params.repo);
  if (!repo || !settings.repoAllowlist?.includes(repo)) {
    throw new DreamerSinkError(
      `Add ${repo ?? "the repository"} to the repositories under Repository access in the Dreamer settings, then try again.`,
    );
  }
  const access = await resolveGitCredentialAccess({
    organizationId,
    credentialId: settings.githubAppConfigId,
  });
  if (access.host.provider !== "github") {
    throw new DreamerSinkError(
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
 * One commit on `dreamer/<proposal id>` from the default branch, and a pull
 * request from it. Tried again after a failure, it reuses the branch, and an
 * open pull request from it is the result.
 */
async function openPullRequest(params: {
  client: GitHostClient;
  /** `owner/repo` on the host. */
  repo: string;
  proposal: DreamerSinkProposal;
}): Promise<DreamerSinkResult> {
  const { client, repo, proposal } = params;
  const api = client.repoApi(repo);
  const head = `dreamer/${proposal.id}`;
  const open = await client.json<Array<{ number: number; html_url: string }>>(
    `${api}/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${head}`)}`,
  );
  if (open[0]) return opened({ repo, pull: open[0] });

  const branch = await client.defaultBranch(repo);
  const baseSha = await client.resolveCommit(repo, branch);
  const baseCommit = await client.json<{ tree: { sha: string } }>(
    `${api}/git/commits/${baseSha}`,
  );
  const readFile = async (path: string) => {
    const bytes = await client.readFile({
      repo,
      ref: baseSha,
      path,
      maxBytes: MAX_FILE_BYTES,
    });
    if (bytes) return bytes.toString("utf8");
    if (await client.pathExists({ repo, ref: baseSha, path })) {
      throw new DreamerSinkError(`${path} is too large to change.`);
    }
    return null;
  };
  const change = await changedFiles({ proposal, readFile, branch });
  const text = pullRequestText({
    proposal,
    path: change.path,
    atEnd: change.atEnd,
    proposalUrl: new URL(
      `/dreamer/proposals/${proposal.id}`,
      config.frontendBaseUrl,
    ).toString(),
  });

  try {
    const tree = await client.json<{ sha: string }>(`${api}/git/trees`, {
      body: {
        base_tree: baseCommit.tree.sha,
        tree: change.files.map((file) => ({
          path: file.path,
          mode: "100644",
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
      throw new DreamerSinkError(
        `The credential for pull requests could not open a pull request in ${repo}. It needs write access to the repo's contents and pull requests.`,
      );
    }
    throw error;
  }
}

/**
 * The files the proposal writes: its target with the edits applied, and a
 * new skill's reference files. A skill edit needs its file; a new skill
 * must not be there yet.
 */
async function changedFiles(params: {
  proposal: DreamerSinkProposal;
  readFile: (path: string) => Promise<string | null>;
  branch: string;
}): Promise<{
  path: string;
  files: Array<{ path: string; text: string }>;
  atEnd: number[];
}> {
  const { proposal } = params;
  const path = dreamerCore.sinkPath(proposal.target, false);
  if (!path) {
    throw new DreamerSinkError("The proposal names no file in the repo.");
  }
  const file = await params.readFile(path);
  if (proposal.changeKind === "skill_edit" && file === null) {
    throw new DreamerSinkError(
      `The skill's file ${path} is not on ${params.branch}.`,
    );
  }
  // A setup change edits a file of the repo; it never makes one.
  if (proposal.changeKind === "setup" && file === null) {
    throw new DreamerSinkError(`${path} is not on ${params.branch}.`);
  }
  if (proposal.changeKind === "new_skill" && file !== null) {
    throw new DreamerSinkError(`${path} is already on ${params.branch}.`);
  }
  const { text, atEnd } = applyEdits(file ?? "", proposal.body.edits);
  const references =
    proposal.changeKind === "new_skill"
      ? (proposal.body.new_skill?.references ?? []).map((reference) => ({
          path: referencePath(path, reference.file),
          text: reference.text,
        }))
      : [];
  return { path, files: [{ path, text }, ...references], atEnd };
}

function opened(params: {
  repo: string;
  pull: { number: number; html_url: string };
}): DreamerDoneApply {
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
