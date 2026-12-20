#!/usr/bin/env python3
"""Find the pending platform release candidate PR on main, and start the
Release Fixer agent on staging to merge it.

nightly-rc-release.yml runs this every night. `find` picks the open
release-please PR for the platform package on main and writes its number,
head commit and version to GITHUB_OUTPUT, or nothing when there is no PR to
take. The PR is skipped while the release freeze is on, while it is a draft,
while it is already in the merge queue or set to auto-merge, and while a fix
from an earlier night waits on its fix branch.

`start` (the default) starts the agent (archestra-ai/infra, archestra/agents.tf,
Release Fixer) and comments on the release PR with the run's link. The agent
puts the release PR in the merge queue, and when the full release suite
evicts it, fixes the cause on automation/release-fixer/<version>, merges that
fix through the merge queue, and queues the release PR again, until it merges
or a blocker needs a person. The agent reports on the release PR.

The job holds no Archestra API key (archestra_agent_run.py). It does not wait.

Environment: GH_TOKEN, RUN_URL (this workflow run), RELEASE_FREEZE; for
`find` GITHUB_OUTPUT; for `start` PULL_REQUEST, HEAD_SHA, VERSION, BASE_URL,
PUBLIC_URL, SERVICE_ACCOUNT_ID, AGENT_ID, and the runner's
ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN
(`id-token: write`).
"""

import json
import os
import re
import subprocess
import sys

from archestra_agent_run import UUID, Failure, start_run

REPOSITORY = "archestra-ai/archestra"
OWNER = REPOSITORY.split("/")[0]
HEAD_BRANCH = "release-please--branches--main--components--platform"
RELEASER = "archestra-releaser[bot]"
PENDING_LABEL = "autorelease: pending"
TITLE = re.compile(r"chore\(main\): release platform (?P<version>[0-9]+\.[0-9]+\.0-rc\.[1-9][0-9]*)")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.0-rc\.[1-9][0-9]*")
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


def find(env, api, graphql):
    """The release PR to take, as {pull_request, head_sha, version}, or None with the reason printed."""
    if env.get("RELEASE_FREEZE", "") == "true":
        print("The release freeze is on: no release candidate tonight.")
        return None
    pulls = api(f"repos/{REPOSITORY}/pulls?state=open&base=main&head={OWNER}:{HEAD_BRANCH}&per_page=10")
    if not pulls:
        print("No pending platform release PR on main: nothing to release.")
        return None
    if len(pulls) > 1:
        raise Failure(f"{len(pulls)} open platform release PRs on main; expected one.")
    pull = pulls[0]
    number, head_sha = str(pull.get("number", "")), pull.get("head", {}).get("sha", "")
    match = TITLE.fullmatch(pull.get("title") or "")
    # Only the releaser's own PR, from this repository: anything else on that
    # branch name is not a release.
    if (pull.get("user", {}).get("login") != RELEASER
            or pull.get("head", {}).get("repo", {}).get("full_name") != REPOSITORY
            or not match or not NUMBER.fullmatch(number) or not SHA.fullmatch(head_sha)):
        raise Failure(f"#{number} on {HEAD_BRANCH} is not a platform release candidate PR of {RELEASER}.")
    version = match["version"]
    if PENDING_LABEL not in {label.get("name") for label in pull.get("labels", [])}:
        print(f"#{number} lacks the `{PENDING_LABEL}` label: release-please has not finished it.")
        return None
    if pull.get("draft"):
        print(f"#{number} is a draft.")
        return None
    state = graphql(QUEUE_STATE, owner=OWNER, name=REPOSITORY.split("/")[1], number=int(number))
    pr = state["data"]["repository"]["pullRequest"]
    if pr.get("mergeQueueEntry") or pr.get("autoMergeRequest"):
        print(f"#{number} ({version}) is already queued or set to auto-merge.")
        return None
    fixes = api(f"repos/{REPOSITORY}/pulls?state=open&base=main&head={OWNER}:{FIX_BRANCH.format(version=version)}")
    if fixes:
        print(f"A fix for {version} waits for review: #{fixes[0].get('number')}. The next night takes the release.")
        return None
    return {"pull_request": number, "head_sha": head_sha, "version": version}


def start(env, api):
    number, head_sha, version = (env.get(key, "") for key in ("PULL_REQUEST", "HEAD_SHA", "VERSION"))
    if not NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not a pull request number.")
    if not SHA.fullmatch(head_sha):
        raise Failure(f"{head_sha!r} is not a commit SHA.")
    if not VERSION.fullmatch(version):
        raise Failure(f"{version!r} is not a platform release candidate version.")
    for key, variable in [("SERVICE_ACCOUNT_ID", "RELEASE_FIXER_SERVICE_ACCOUNT_ID"), ("AGENT_ID", "RELEASE_FIXER_AGENT_ID")]:
        if not UUID.fullmatch(env.get(key, "")):
            raise Failure(f"Set the {variable} repository variable (an output of archestra/ in archestra-ai/infra).")

    run_url = start_run(env, message=message(number, head_sha, version, env.get("RUN_URL", "")))
    api(f"repos/{REPOSITORY}/issues/{number}/comments", {"body": "\n".join([
        MARKER.format(version=version),
        f":robot: Nightly release candidate: the Release Fixer agent is merging `{version}` "
        f"([agent run]({run_url})). It queues this PR, fixes what the release suite finds on "
        f"`{FIX_BRANCH.format(version=version)}`, and comments here when it merges or needs a person.",
    ])}, method="POST")
    print(f"Started the Release Fixer agent for #{number} ({version}): {run_url}")
    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(f"Started the Release Fixer agent for #{number} (`{version}`): [agent run]({run_url}).\n")


def message(number, head_sha, version, run_url):
    # The agent runs the Lobster image, whose bootstrap reads a first line of
    # `Repository: <repo>` as a request for a managed checkout. The agent
    # clones the public repository itself, so the first line must not be that.
    return "\n".join([
        f"Nightly release candidate: platform `{version}`",
        f"Repository: {REPOSITORY}",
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
            found = find(os.environ, gh_api, gh_graphql)
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                for key, value in (found or {}).items():
                    output.write(f"{key}={value}\n")
        else:
            start(os.environ, gh_api)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
