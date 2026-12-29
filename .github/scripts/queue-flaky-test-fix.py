"""Queue the CI Fixer agent's pull request for a flaky test when it changes
only tests, so nobody has to watch it into the merge queue.

merge-queue-flaky-tests.py starts the agent for a test that failed a merge
group and passed when the same commit was queued again. The agent opens a
pull request on automation/ci-fixer/flaky-test-<hash> and never merges it.
This runs on that pull request's opened, reopened, synchronize and
ready_for_review events and turns on auto-merge, which puts it in the merge
queue once its checks pass, only when:

- the agent's App opened it, from this repository, into main, not as a draft;
- every file it adds or changes is a test file (TEST_FILE), none is a
  dependency, configuration, workflow or documentation file (NEVER), and it
  removes or renames away no file;
- no line it adds skips, focuses, marks as failing or retries a test
  (LOOSENING).

Otherwise auto-merge is turned off, if it was on, and one comment per head
commit says why the pull request waits for a person's review. Each push is
checked again. Runs trusted default-branch code only and reads the pull
request through the API: nothing from it is checked out or run.
"""

import os
import re
import sys
import urllib.parse
from pathlib import Path
import importlib.util

SPEC = importlib.util.spec_from_file_location("requeue", Path(__file__).with_name("requeue-after-runner-loss.py"))
requeue = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(requeue)

BRANCH_PREFIX = "automation/ci-fixer/flaky-test-"
AUTHOR = "archestra-coding-agents[bot]"
TEST_FILE = re.compile(
    r"(^|/)(tests?|__tests__|__mocks__|test-utils|fixtures)/"
    r"|^platform/e2e-tests/|^platform/backend/src/test/"
    r"|\.(test|spec|unit\.test|e2e)\.[cm]?[jt]sx?$"
    r"|(^|/)(tests|[^/]+_tests?)\.rs$|(^|/)test_[^/]+\.py$")
NEVER = re.compile(
    r"^\.github/|^docs/|(^|/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|Cargo\.(toml|lock)|"
    r"tsconfig[^/]*\.json|Dockerfile[^/]*|[^/]+\.config\.[cm]?[jt]s|\.env[^/]*|[^/]+\.(sh|ya?ml|toml))$")
LOOSENING = re.compile(
    r"\.(skip|only|todo|fixme|fails|skipIf|runIf)\b|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|"
    r"test\.fail\s*\(|#\[ignore\b|@(pytest\.mark\.(skip|xfail)|unittest\.skip)|\bretr(y|ies)\s*[:=]")
REVIEW_MARKER = "<!-- queue-flaky-test-fix:review:{head} -->"

PR_QUERY = """
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id headRefOid autoMergeRequest { enabledAt }
      comments(last: 100) { nodes { body } }
    }
  }
}"""


def file_problem(entry):
    """Why one changed file keeps the pull request out of the queue, or None."""
    path = entry["filename"]
    if entry.get("status") == "removed":
        return f"it removes `{path}`"
    for name in (path, entry.get("previous_filename")):
        if name and (NEVER.search(name) or not TEST_FILE.search(name)):
            return f"`{name}` is not a test file"
    patch = entry.get("patch")
    if patch is None and entry.get("changes"):
        return f"GitHub shows no diff for `{path}`"
    for line in (patch or "").splitlines():
        if line.startswith("+") and not line.startswith("+++") and LOOSENING.search(line):
            return f"it adds `{line[1:].strip()[:120]}` to `{path}`, which skips, focuses or retries a test"
    return None


def problem(pull, files):
    """Why the pull request waits for a review, or None when it can queue itself."""
    if pull["user"]["login"] != AUTHOR:
        return f'{pull["user"]["login"]} opened it, not the CI Fixer agent'
    if not pull["head"]["ref"].startswith(BRANCH_PREFIX):
        return f'its branch is not a flaky-test fix ({pull["head"]["ref"]})'
    if pull["head"]["repo"] is None or pull["head"]["repo"]["full_name"] != pull["base"]["repo"]["full_name"]:
        return "it comes from another repository"
    if pull["base"]["ref"] != "main":
        return f'it targets {pull["base"]["ref"]}'
    if pull["draft"]:
        return "it is a draft"
    if not files:
        return "it changes no file"
    for entry in files:
        reason = file_problem(entry)
        if reason:
            return reason
    return None


def review_comment(head, reason):
    return (f"{REVIEW_MARKER.format(head=head)}\n"
            f"This flaky-test fix waits for a review instead of joining the merge queue by itself: {reason}. "
            "Only a change to test files that skips, focuses or retries no test is queued without one.")


def main(env=os.environ):
    owner, repo = env["GITHUB_REPOSITORY"].split("/")
    number = int(env["PR_NUMBER"])
    actions, app = requeue.GitHub(env["ACTIONS_TOKEN"]), requeue.GitHub(env["APP_TOKEN"])
    pull = actions.rest(f"/pulls/{number}")
    if pull["state"] != "open":
        print(f"PR #{number} is {pull['state']}.")
        return
    files = []
    for page in range(1, 31):
        batch = actions.rest(f"/pulls/{number}/files?per_page=100&page={page}")
        files += batch
        if len(batch) < 100:
            break
    reason = problem(pull, files)
    state = app.graphql(PR_QUERY, owner=owner, repo=repo, number=number)["repository"]["pullRequest"]
    head = pull["head"]["sha"]
    if state["headRefOid"] != head:
        print(f"PR #{number} moved on to {state['headRefOid']}; its own event checks it.")
        return
    if reason is None:
        if state["autoMergeRequest"]:
            print(f"PR #{number} changes only tests and already merges when ready.")
            return
        # No merge method: main's merge queue sets it.
        app.graphql("mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: "
                    "{pullRequestId: $id, expectedHeadOid: $head}) { clientMutationId } }", id=state["id"], head=head)
        print(f"PR #{number} changes only tests: it joins the merge queue once its checks pass.")
        return
    print(f"PR #{number} waits for a review: {reason}.")
    if state["autoMergeRequest"]:
        app.graphql("mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId } }",
                    id=state["id"])
    marker = REVIEW_MARKER.format(head=head)
    if not any(marker in (comment.get("body") or "") for comment in state["comments"]["nodes"]):
        app.graphql("mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { clientMutationId } }",
                    id=state["id"], body=review_comment(head, reason))


if __name__ == "__main__":
    sys.exit(main())
