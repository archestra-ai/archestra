#!/usr/bin/env python3
"""Find a pending platform release PR, and start the Release Fixer agent on
staging to merge it.

nightly-releases.yml runs this every night for `main` (release candidates,
X.Y.0-rc.N). A dispatch can name a maintained stable line in
.github/backport-targets.json instead (patches, X.Y.Z on release/X.Y); people
usually ask for those in Slack (@Archestra Release Fixer release 1.5), where
the agent finds the PR itself. `find` picks the branch's open release-please PR
for the platform package and writes it to GITHUB_OUTPUT as a JSON list
`targets` of {branch, pull_request, head_sha, version}. The branch is skipped
while the release freeze is on, while its PR is a draft, already in the merge
queue or set to auto-merge, or while an earlier fix waits on its fix branch. A
PR on a release-please branch that is not the releaser's is refused.

`start` (the default) starts the agent (archestra-ai/infra, archestra/agents.tf,
Release Fixer) for one target and comments on its release PR with the run's
link. The agent puts the release PR in the merge queue, and when the full
release suite evicts it, fixes the cause on automation/release-fixer/<version>,
merges that fix through the merge queue, and queues the release PR again,
until it merges or a blocker needs a person. The agent reports on the release
PR. Merging a release PR publishes nothing by itself: release-publisher waits
for a second Engineering member's approval.

The job holds no Archestra API key (archestra_agent_run.py). It does not wait.

Environment: GH_TOKEN, RUN_URL (this workflow run), RELEASE_FREEZE; for
`find` GITHUB_OUTPUT and REQUESTED_BRANCH (empty for main); for `start` BRANCH, PULL_REQUEST, HEAD_SHA, VERSION,
BASE_URL, PUBLIC_URL, SERVICE_ACCOUNT_ID, AGENT_ID, and the runner's
ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN
(`id-token: write`).
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

from archestra_agent_run import UUID, Failure, start_run

REPOSITORY = "archestra-ai/archestra"
OWNER, NAME = REPOSITORY.split("/")
TARGETS_FILE = Path(__file__).resolve().parent.parent / "backport-targets.json"
RELEASER = "archestra-platform-releaser[bot]"
PENDING_LABEL = "autorelease: pending"
STABLE_BRANCH = re.compile(r"release/(?P<line>[0-9]+\.[0-9]+)")
CANDIDATE = r"[0-9]+\.[0-9]+\.0-rc\.[1-9][0-9]*"
NUMBER = re.compile(r"[1-9][0-9]{0,8}")
SHA = re.compile(r"[0-9a-f]{40}")
FIX_BRANCH = "automation/release-fixer/{version}"
MARKER = "<!-- archestra-release-fixer:{version} -->"

QUEUE_STATE = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      autoMergeRequest { enabledAt }
      mergeQueueEntry { state }
    }
  }
}
"""


def version_pattern(branch):
    """The release PR title's version for `branch`: a candidate on main, a patch of the line on release/X.Y."""
    if branch == "main":
        return CANDIDATE
    match = STABLE_BRANCH.fullmatch(branch)
    if not match:
        raise Failure(f"{branch!r} is neither main nor a release/X.Y line.")
    return re.escape(match["line"]) + r"\.(?:0|[1-9][0-9]*)"


def title_pattern(branch):
    return re.compile(rf"chore\({re.escape(branch)}\): release platform (?P<version>{version_pattern(branch)})")


def release_branches(path=TARGETS_FILE):
    lines = json.loads(path.read_text())["branches"]
    if not all(isinstance(line, str) and STABLE_BRANCH.fullmatch(line) for line in lines):
        raise Failure(f"{path.name} lists a branch that is not release/X.Y.")
    return ["main", *lines]


def requested_branches(requested, maintained):
    """The branch a run checks: `main` unless a dispatch names a maintained line."""
    branch = requested.strip() or "main"
    if branch not in maintained:
        raise Failure(f"{branch!r} is not main or a maintained line ({', '.join(maintained)}).")
    return [branch]


def find_one(branch, api, graphql):
    """The release PR of `branch` to take, as {branch, pull_request, head_sha, version}, or None with the reason printed."""
    head = f"release-please--branches--{branch}--components--platform"
    pulls = api(f"repos/{REPOSITORY}/pulls?state=open&base={branch}&head={OWNER}:{head}&per_page=10")
    if not pulls:
        print(f"{branch}: no pending platform release PR.")
        return None
    if len(pulls) > 1:
        raise Failure(f"{branch}: {len(pulls)} open platform release PRs; expected one.")
    pull = pulls[0]
    number, head_sha = str(pull.get("number", "")), pull.get("head", {}).get("sha", "")
    match = title_pattern(branch).fullmatch(pull.get("title") or "")
    # Only the releaser's own PR, from this repository: anything else on that
    # branch name is not a release.
    if (pull.get("user", {}).get("login") != RELEASER
            or pull.get("head", {}).get("repo", {}).get("full_name") != REPOSITORY
            or not match or not NUMBER.fullmatch(number) or not SHA.fullmatch(head_sha)):
        raise Failure(f"{branch}: #{number} on {head} is not a platform release PR of {RELEASER}.")
    version = match["version"]
    if PENDING_LABEL not in {label.get("name") for label in pull.get("labels", [])}:
        print(f"{branch}: #{number} lacks the `{PENDING_LABEL}` label: release-please has not finished it.")
        return None
    if pull.get("draft"):
        print(f"{branch}: #{number} is a draft.")
        return None
    state = graphql(QUEUE_STATE, owner=OWNER, name=NAME, number=int(number))
    pr = state["data"]["repository"]["pullRequest"]
    if pr.get("mergeQueueEntry") or pr.get("autoMergeRequest"):
        print(f"{branch}: #{number} ({version}) is already queued or set to auto-merge.")
        return None
    # A stable line's fix can wait on main first, on <fix branch>-main.
    for fix_branch in (FIX_BRANCH.format(version=version), FIX_BRANCH.format(version=version) + "-main"):
        fixes = api(f"repos/{REPOSITORY}/pulls?state=open&head={OWNER}:{fix_branch}")
        if fixes:
            print(f"{branch}: a fix for {version} waits for review: #{fixes[0].get('number')}. The next night takes the release.")
            return None
    return {"branch": branch, "pull_request": number, "head_sha": head_sha, "version": version}


def find(env, api, graphql, branches):
    """The release PRs to take, and the refusals. A refused branch does not stop the others."""
    if env.get("RELEASE_FREEZE", "") == "true":
        print("The release freeze is on: no releases tonight.")
        return [], []
    targets, refusals = [], []
    for branch in branches:
        try:
            target = find_one(branch, api, graphql)
        except Failure as failure:
            refusals.append(str(failure))
            continue
        if target:
            targets.append(target)
    return targets, refusals


def start(env, api):
    branch, number, head_sha, version = (env.get(key, "") for key in ("BRANCH", "PULL_REQUEST", "HEAD_SHA", "VERSION"))
    if not NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not a pull request number.")
    if not SHA.fullmatch(head_sha):
        raise Failure(f"{head_sha!r} is not a commit SHA.")
    if not re.fullmatch(version_pattern(branch), version):
        raise Failure(f"{version!r} is not a platform release version of {branch}.")
    for key, variable in [("SERVICE_ACCOUNT_ID", "RELEASE_FIXER_SERVICE_ACCOUNT_ID"), ("AGENT_ID", "RELEASE_FIXER_AGENT_ID")]:
        if not UUID.fullmatch(env.get(key, "")):
            raise Failure(f"Set the {variable} repository variable (an output of archestra/ in archestra-ai/infra).")

    run_url = start_run(env, message=message(branch, number, head_sha, version, env.get("RUN_URL", "")))
    api(f"repos/{REPOSITORY}/issues/{number}/comments", {"body": "\n".join([
        MARKER.format(version=version),
        f":robot: Nightly release: the Release Fixer agent is merging `{version}` "
        f"([agent run]({run_url})). It queues this PR, fixes what the release suite finds on "
        f"`{FIX_BRANCH.format(version=version)}`, and comments here when it merges or needs a person. "
        "Publishing still waits for a release-publisher approval.",
    ])}, method="POST")
    print(f"Started the Release Fixer agent for #{number} ({version} on {branch}): {run_url}")
    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(f"Started the Release Fixer agent for #{number} (`{version}` on `{branch}`): [agent run]({run_url}).\n")


def message(branch, number, head_sha, version, run_url):
    # The agent runs the Coding Agents image, whose bootstrap reads a first line of
    # `Repository: <repo>` as a request for a managed checkout. The agent
    # clones the public repository itself, so the first line must not be that.
    kind = "release candidate" if branch == "main" else "stable patch"
    return "\n".join([
        f"Nightly {kind}: platform `{version}` on `{branch}`",
        f"Repository: {REPOSITORY}",
        f"Release branch: `{branch}`",
        f"Release pull request: https://github.com/{REPOSITORY}/pull/{number}",
        f"Release pull request head: `{head_sha}`",
        f"Fix branch: `{FIX_BRANCH.format(version=version)}`",
        f"Started by: {run_url}",
        "",
        "Merge this release pull request.",
    ]) + "\n"


def gh_api(endpoint, payload=None, *, method=None):
    args = ["gh", "api", endpoint] + (["--method", method] if method else []) + (["--input", "-"] if payload is not None else [])
    result = subprocess.run(args, input=json.dumps(payload) if payload is not None else None,
                            text=True, capture_output=True)
    if result.returncode:
        raise Failure(f"GitHub refused {method or 'GET'} {endpoint}: {result.stderr.strip()}")
    return json.loads(result.stdout)


def gh_graphql(query, **variables):
    args = ["gh", "api", "graphql", "-f", f"query={query}"]
    for key, value in variables.items():
        args += ["-F" if isinstance(value, int) else "-f", f"{key}={value}"]
    result = subprocess.run(args, text=True, capture_output=True)
    if result.returncode:
        raise Failure(f"GitHub refused the GraphQL query: {result.stderr.strip()}")
    return json.loads(result.stdout)


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["find"]:
            branches = requested_branches(os.environ.get("REQUESTED_BRANCH", ""), release_branches())
            targets, refusals = find(os.environ, gh_api, gh_graphql, branches)
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                output.write(f"targets={json.dumps(targets, separators=(',', ':'))}\n")
            for refusal in refusals:
                print(f"::error::{refusal}")
            sys.exit(1 if refusals else 0)
        start(os.environ, gh_api)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
