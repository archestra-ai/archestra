"""Retry a merge group that failed only on tests the PR did not touch, and
start the CI Fixer agent once a retry shows a test is flaky.

A flaky test evicts whichever PR's group it fails in, and that PR's author
then has to notice, check that the failure is not theirs and queue the PR
again. This runs when a merge-group workflow run completes:

- **The run failed.** Each failed job's log is read for the tests that
  failed (Vitest, Playwright and Rust's test harness). The PR goes back in the
  queue when every failed job of the group is a test job with failed tests,
  or the aggregate gate over such jobs, and no failed test is in a directory
  the PR changed. A build, lint or type failure, a failed job whose log names
  no test, or a test beside a changed file leaves the PR out. A marker
  comment allows one retry per head commit and records the tests.
- **The run succeeded.** When the PR's head commit was retried for failed
  tests of this same workflow and its new group passed, those tests failed
  and then passed on the same commit: they are flaky. For a PR into main the
  run outputs one CI Fixer start per test (at most MAX_FIXES), for the
  flaky-test kind of start-alert-fix-agent.yml, unless an open pull request on
  that test's branch already fixes it. A second marker comment keeps a later
  success from starting them again.

Runs trusted default-branch code only; it reads the run and its logs through
the API and never checks out or downloads anything from it.
"""

import base64
import hashlib
import importlib.util
import json
import os
import posixpath
import re
import sys
import time
import urllib.error
import urllib.parse
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("requeue", Path(__file__).with_name("requeue-after-runner-loss.py"))
requeue = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(requeue)

FIX_BRANCH_PREFIX = "automation/ci-fixer/flaky-test-"
MAX_FIXES = 3
# A PR this large, or one that changes what every test runs with, can break
# any test: its failures are its own to look at.
MAX_CHANGED_FILES = 300
GLOBAL_INPUTS = re.compile(
    r"(^|/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json|Cargo\.lock|"
    r"(vitest|vite|playwright)\.config\.[cm]?[jt]s|tsconfig[^/]*\.json)$|^\.github/(workflows|actions)/")
# Aggregate gates over test jobs whose names do not share the jobs' base name.
KNOWN_GATES = {"Merge E2E Test Reports", "Publish E2E Report", "Docs Screenshot Validation"}
FAILED = {"failure", "timed_out"}
RETRY_MARKER = "<!-- merge-queue-flaky-tests:retry:{head}:{data} -->"
RETRY_MARKER_RE = re.compile(r"<!-- merge-queue-flaky-tests:retry:(?P<head>[0-9a-f]{40}):(?P<data>[A-Za-z0-9+/=]+) -->")
FIXING_MARKER = "<!-- merge-queue-flaky-tests:fixing:{head}:{workflow} -->"

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
TIMESTAMP = re.compile(r"^\d{4}-\d\d-\d\dT[0-9:.]+Z ")
VITEST_FAIL = re.compile(r"^ FAIL\s+(?:(?P<project>[\w:.-]+)\s+)?(?P<file>[^\s>]+\.[cm]?[jt]sx?) > (?P<name>.+?)\s*$")
# A file that failed as a whole (it did not load) prints FAIL without " > ".
VITEST_FILE_FAIL = re.compile(r"^ FAIL\s+(?:[\w:.-]+\s+)?[^\s>]+\.[cm]?[jt]sx?(\s+\[.*\])?\s*$")
VITEST_UNHANDLED = re.compile(r"Unhandled (Errors?|Rejection)")
PLAYWRIGHT_FAILED_HEADER = re.compile(r"^\s+\d+ failed\s*$")
PLAYWRIGHT_TEST = re.compile(r"^\s+\[[^\]]+\] › (?P<file>[^\s:]+):\d+:\d+ › (?P<name>.+?)\s*$")
RUST_FAILED = re.compile(r"^test (?P<name>\S+) \.\.\. FAILED\s*$")
RUST_PANIC = re.compile(r"^thread '(?P<name>[^']+)'(?: \(\d+\))? panicked at (?P<file>[^:\s]+\.rs):\d+:\d+")

PR_QUERY = """
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state headRefOid baseRefName
      mergeQueueEntry { headCommit { oid } }
      timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT,
                                         PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT]) {
        nodes {
          __typename
          ... on RemovedFromMergeQueueEvent { reason beforeCommit { oid } }
        }
      }
      comments(last: 100) { nodes { body } }
    }
  }
}"""


def clean(log):
    """The log's lines without timestamps and colours."""
    return [TIMESTAMP.sub("", ANSI.sub("", line)).rstrip("\r") for line in log.splitlines()]


def failed_tests(log):
    """The tests a job's log says failed, as (file or None, name) pairs, and
    whether the log fully explains the failure by them.

    A failure the log does not pin to a test (a file that did not load, an
    unhandled error, a crash before the summary) is not explained.
    """
    lines = clean(log)
    tests, explained = set(), True
    for line in lines:
        match = VITEST_FAIL.match(line)
        if match:
            tests.add((match["file"], match["name"]))
        elif VITEST_FILE_FAIL.match(line):
            explained = False
        if VITEST_UNHANDLED.search(line) and "Vitest caught" in line:
            explained = False
    in_failed = False
    for line in lines:
        if PLAYWRIGHT_FAILED_HEADER.match(line):
            in_failed = True
            continue
        match = PLAYWRIGHT_TEST.match(line) if in_failed else None
        if match:
            tests.add((match["file"], match["name"]))
        else:
            in_failed = False
    rust = [match["name"] for match in map(RUST_FAILED.match, lines) if match]
    panics = {match["name"]: match["file"].replace("\\", "/") for match in map(RUST_PANIC.match, lines) if match}
    tests.update((panics.get(name), name) for name in rust)
    return sorted(tests, key=lambda test: (test[0] or "", test[1])), explained and bool(tests)


def base_name(name):
    return re.sub(r"\s*\([^()]*\)\s*$", "", name or "")


def is_gate(job, test_jobs):
    """An aggregate job over test jobs: a known gate, or a job with the base
    name of a test job ("Backend Unit Tests" over "Backend Unit Tests (shard 1/4)")."""
    return job["name"] in KNOWN_GATES or any(
        job["id"] != other["id"] and base_name(other["name"]) == base_name(job["name"]) for other in test_jobs)


def related(test_file, changed):
    """Whether the PR changed the test's file or a file beside it. An unknown
    file counts as related: only a failure shown to be elsewhere is retried."""
    if not test_file:
        return True
    test = test_file.replace("\\", "/").removeprefix("./")
    folder = posixpath.dirname(test)
    if not folder:
        return True
    for path in changed:
        if path == test or path.endswith("/" + test):
            return True
        changed_folder = posixpath.dirname(path)
        if changed_folder == folder or changed_folder.endswith("/" + folder):
            return True
    return False


def test_id(test):
    file, name = test
    return f"{file} > {name}" if file else name


def plain(value, limit=200):
    """Text from a log, safe to put in a comment, a Slack message or a branch hash.
    alert-fix-agent.py's plain() leaves it as it is, so both name the same branch."""
    return " ".join(re.sub(r"[`<>\r\n\t]", " ", str(value or "")).split())[:limit]


def fix_branch(test):
    return FIX_BRANCH_PREFIX + hashlib.sha256(test.encode()).hexdigest()[:10]


def encode(data):
    return base64.b64encode(json.dumps(data, sort_keys=True).encode()).decode()


def retries(pr):
    """This PR's retry records, newest last."""
    found = []
    for comment in pr["comments"]["nodes"]:
        for match in RETRY_MARKER_RE.finditer(comment.get("body") or ""):
            try:
                data = json.loads(base64.b64decode(match["data"]))
            except ValueError:
                continue
            found.append({"head": match["head"], **data})
    return found


def retry_comment(head, data, tests):
    listed = "\n".join(f"- `{plain(test)}`" for test in tests[:20])
    return (f'{RETRY_MARKER.format(head=head, data=encode(data))}\n'
            f'Back in the merge queue: the group failed only on tests in files this PR does not change, '
            f'so they may be flaky ([{plain(data["workflow"])}]({data["run_url"]})):\n\n{listed}\n\n'
            'This happens once per commit. If the tests pass this time, the CI Fixer agent is started to '
            'fix them; if they fail again, the PR stays out of the queue for you to look at.')


def fixing_comment(head, workflow, fixes):
    listed = "\n".join(f'- `{plain(fix["subject"])}`' for fix in fixes) or "- (an open fix exists for each)"
    return (f'{FIXING_MARKER.format(head=head, workflow=plain(workflow))}\n'
            'The tests that failed this PR\'s earlier group passed on the retry, so they are flaky. '
            f'The CI Fixer agent is fixing them:\n\n{listed}\n\n'
            'Its pull request joins the merge queue by itself when it changes only tests.')


class Check:
    def __init__(self, actions, app, owner, repo):
        self.actions, self.app, self.owner, self.repo = actions, app, owner, repo

    def pr(self, number):
        return self.app.graphql(PR_QUERY, owner=self.owner, repo=self.repo, number=number)["repository"]["pullRequest"]

    def changed_files(self, number):
        files = []
        for page in range(1, 31):
            batch = self.actions.rest(f"/pulls/{number}/files?per_page=100&page={page}")
            files += [entry["filename"] for entry in batch]
            files += [entry["previous_filename"] for entry in batch if entry.get("previous_filename")]
            if len(batch) < 100:
                break
        return files

    def group_failures(self, group_sha):
        """The latest failed jobs of every merge-group run of the group commit."""
        runs = self.actions.rest(f"/actions/runs?head_sha={group_sha}&event=merge_group&per_page=100")["workflow_runs"]
        return [job for run in runs for job in requeue.jobs_of(self.actions, f'/actions/runs/{run["id"]}/jobs?filter=latest')
                if job.get("conclusion") in FAILED]

    def open_fix(self, branch):
        head = urllib.parse.quote(f"{self.owner}:{branch}", safe="")
        return bool(self.actions.rest(f"/pulls?state=open&head={head}&per_page=1"))


def flaky_failure(check, failed_jobs, changed):
    """The group's failed tests when the PR's own changes do not explain the
    failure, else None and why not."""
    if len(changed) > MAX_CHANGED_FILES:
        return None, f"the PR changes {len(changed)} files"
    shared = [path for path in changed if GLOBAL_INPUTS.search(path)]
    if shared:
        return None, f"the PR changes {shared[0]}, which every test depends on"
    test_jobs, tests, others = [], [], []
    for job in failed_jobs:
        try:
            log = check.actions.job_log(job["id"])
        except urllib.error.HTTPError as error:
            # An expired or missing log explains nothing.
            print(f'No log for {job["name"]}: HTTP {error.code}.')
            log = ""
        found, explained = failed_tests(log)
        if explained:
            test_jobs.append(job)
            tests += found
        else:
            others.append(job)
    unexplained = [job for job in others if not is_gate(job, test_jobs)]
    if not test_jobs:
        return None, "no failed job names a failed test"
    if unexplained:
        return None, f'{unexplained[0]["name"]} failed without a failed test'
    near = [test for test in tests if related(test[0], changed)]
    if near:
        return None, f"{test_id(near[0])} is beside a file the PR changes"
    return sorted({test_id(test) for test in tests}), None


def on_failure(check, run, number, group_sha, dry_run):
    pr = None
    for wait in (0, *requeue.EVICTION_WAIT):
        time.sleep(wait)
        pr = check.pr(number)
        entry = pr["mergeQueueEntry"]
        if not entry or (entry.get("headCommit") or {}).get("oid") != group_sha:
            break
    reason = requeue.skip_reason(pr, group_sha)
    if not reason and any(retry["head"] == pr["headRefOid"] for retry in retries(pr)):
        reason = "this commit was already retried once for failed tests"
    if reason:
        print(f"Not retrying PR #{number}: {reason}.")
        return
    tests, reason = flaky_failure(check, check.group_failures(group_sha), check.changed_files(number))
    if reason:
        print(f"Not retrying PR #{number}: {reason}.")
        return
    print(f'{"Would retry" if dry_run else "Retrying"} PR #{number} at {pr["headRefOid"]}; failed tests:')
    for test in tests:
        print(f"  {test}")
    if dry_run:
        return
    data = {"workflow": run["name"], "run": run["id"], "run_url": run["html_url"], "group": group_sha,
            "tests": [plain(test) for test in tests[:MAX_FIXES * 4]]}
    # The comment goes first: it is what limits the retries to one per commit.
    check.app.graphql("mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { clientMutationId } }",
                      id=pr["id"], body=retry_comment(pr["headRefOid"], data, tests))
    check.app.graphql("mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) { clientMutationId } }",
                      id=pr["id"], head=pr["headRefOid"])


def confirmed(pr, run):
    """The retry record this successful run confirms: same head commit, same
    workflow, a later group."""
    for retry in reversed(retries(pr)):
        if (retry["head"] == pr["headRefOid"] and retry.get("workflow") == run["name"]
                and retry.get("group") != run["head_sha"]):
            return retry
    return None


def on_success(check, run, number, base, dry_run, output):
    pr = check.pr(number)
    retry = confirmed(pr, run)
    if not retry:
        print(f"PR #{number} was not retried for failed tests of {run['name']}.")
        return
    marker = FIXING_MARKER.format(head=pr["headRefOid"], workflow=plain(run["name"]))
    if any(marker in (comment.get("body") or "") for comment in pr["comments"]["nodes"]):
        print(f"The flaky tests of PR #{number} are already being fixed.")
        return
    if base != "main":
        print(f"Flaky on {base}: the CI Fixer agent fixes main only.")
        return
    fixes = []
    for test in retry["tests"]:
        if len(fixes) == MAX_FIXES:
            break
        branch = fix_branch(test)
        if check.open_fix(branch):
            print(f"{test}: an open pull request on {branch} already fixes it.")
            continue
        fixes.append({
            "subject": test,
            "source_run_id": str(retry["run"]),
            "passing_run_id": str(run["id"]),
            "alert_summary": (f"Flaky test in the merge queue: `{plain(test)}` failed in the group of "
                              f"#{number} and passed when the same commit was queued again. "
                              "The CI Fixer agent is on it; its pull request joins the merge queue by itself "
                              "when it changes only tests."),
        })
    print(f'{"Would start" if dry_run else "Starting"} the CI Fixer agent for {len(fixes)} flaky test(s) of PR #{number}.')
    for fix in fixes:
        print(f'  {fix["subject"]}')
    if dry_run:
        return
    check.app.graphql("mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { clientMutationId } }",
                      id=pr["id"], body=fixing_comment(pr["headRefOid"], run["name"], fixes))
    output["fixes"] = fixes


def main(env=os.environ):
    dry_run = env.get("DRY_RUN") == "true"
    actions = requeue.GitHub(env["ACTIONS_TOKEN"])
    run = actions.rest("/actions/runs/" + env["RUN_ID"])
    match = requeue.QUEUE_REF.fullmatch(run.get("head_branch") or "")
    if run.get("event") != "merge_group" or not match or not requeue.SHA.fullmatch(run.get("head_sha") or ""):
        print(f'Run {run["id"]} is not a merge-group run.')
        return
    base = re.sub(r"^gh-readonly-queue/(.+)/pr-[0-9]+-[0-9a-f]{40}$", r"\1", run["head_branch"])
    owner, repo = env["GITHUB_REPOSITORY"].split("/")
    check = Check(actions, requeue.GitHub(env["APP_TOKEN"]), owner, repo)
    output = {"fixes": []}
    if run.get("conclusion") in FAILED:
        on_failure(check, run, int(match["pr"]), run["head_sha"], dry_run)
    elif run.get("conclusion") == "success":
        on_success(check, run, int(match["pr"]), base, dry_run, output)
    else:
        print(f'Run {run["id"]} ended {run.get("conclusion")}: nothing to do.')
    if env.get("GITHUB_OUTPUT"):
        with open(env["GITHUB_OUTPUT"], "a") as file:
            file.write(f'fixes={json.dumps(output["fixes"])}\n')


if __name__ == "__main__":
    sys.exit(main())
