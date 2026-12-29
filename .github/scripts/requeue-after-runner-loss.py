"""Put a PR back in the merge queue when its group failed only because a CI
runner was lost.

When Google Cloud preempts a spot VM, the job on it dies with the VM, and the
merge queue removes the PR although none of its checks failed. Most often the
VM shuts down in order: the runner is told to stop, cancels the step it is on
and GitHub fails the job with "The operation was canceled." When the VM
vanishes first, GitHub fails the job with "The self-hosted runner lost
communication with the server". Sometimes GitHub ends the job "cancelled",
with "The operation was canceled." as its only annotation, as a job someone
cancelled ends; the runner's "received a shutdown signal" is then only in
the job's log, which is read for that case. This runs when a merge-group
workflow run completes, and queues the PR again when:

- a job of the run lost its runner (a ci-runner-* VM), and no job of the
  group failed before it. Later failures are the aggregate gates and the
  cleanup that follow the eviction;
- the PR's last queue or push event is the queue removing it for failed
  checks on this group commit. A push, a manual removal or a re-queue since
  then leaves it alone;
- this head commit was not re-queued for a lost runner before. The marker
  comment allows one re-queue per head commit, so a group that keeps losing
  runners stays out of the queue for someone to look at.

Runs trusted default-branch code only; it reads the run through the API and
never checks out or downloads anything from it.
"""

import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

QUEUE_REF = re.compile(r"^gh-readonly-queue/.+/pr-(?P<pr>[0-9]+)-[0-9a-f]{40}$")
SHA = re.compile(r"^[0-9a-f]{40}$")
# GitHub's annotation when the VM vanished, and the runner's when GCE shut it
# down for the preemption.
LOST_RUNNER = ("The self-hosted runner lost communication with the server",
               "The runner has received a shutdown signal")
# The runner's annotation when the VM's shutdown stopped it mid-step. A job
# someone cancelled, or one the queue cancelled, ends "cancelled" with it too,
# so a "cancelled" job with it is a lost runner only when its log says the
# runner was shut down.
STOPPED_RUNNER = "The operation was canceled."
RUNNER_PREFIX = "ci-runner-"
FAILED = {"failure", "timed_out"}
MARKER = "<!-- requeue-after-runner-loss:{head} -->"
# The queue removes the PR a few seconds after the job fails; wait this long
# for the removal to show up in the PR's timeline.
EVICTION_WAIT = (20, 20, 20, 30, 30, 60)

PR_QUERY = """
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state headRefOid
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


class GitHub:
    def __init__(self, token):
        self.token = token

    def fetch(self, url, payload=None):
        request = urllib.request.Request(
            url, data=None if payload is None else json.dumps(payload).encode(),
            method="GET" if payload is None else "POST",
            headers={"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"},
        )
        # Unredirected: a job's log redirects to signed storage, which must not get the token.
        request.add_unredirected_header("Authorization", "Bearer " + self.token)
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read()

    def call(self, url, payload=None):
        return json.loads(self.fetch(url, payload))

    def url(self, path):
        return os.environ["GITHUB_API_URL"] + "/repos/" + os.environ["GITHUB_REPOSITORY"] + path

    def rest(self, path):
        return self.call(self.url(path))

    def job_log(self, job_id):
        return self.fetch(self.url(f"/actions/jobs/{job_id}/logs")).decode("utf-8", "replace")

    def graphql(self, query, **variables):
        body = self.call(os.environ["GITHUB_GRAPHQL_URL"], {"query": query, "variables": variables})
        if body.get("errors"):
            raise RuntimeError(f'GraphQL: {body["errors"]}')
        return body["data"]


def jobs_of(api, path):
    jobs = []
    for page in range(1, 11):
        batch = api.rest(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")["jobs"]
        jobs += batch
        if len(batch) < 100:
            return jobs
    raise RuntimeError(f"more than 1000 jobs in {path}")


def might_have_lost_runner(job):
    """A failed job on a CI VM where no step failed: the job ended under its
    steps. The annotation then says whether the runner was lost."""
    return (job.get("conclusion") in ("failure", "cancelled")
            and (job.get("runner_name") or "").startswith(RUNNER_PREFIX)
            and not any(step.get("conclusion") == "failure" for step in job.get("steps") or []))


def lost_runner(job, messages):
    """Whether the job's annotations say its runner was lost."""
    if not might_have_lost_runner(job):
        return False
    if any(text in message for message in messages for text in LOST_RUNNER):
        return True
    return job.get("conclusion") == "failure" and any(message.strip() == STOPPED_RUNNER for message in messages)


def log_needed(job, messages):
    """A cancelled job whose annotations only say "The operation was
    canceled.": a cancel or a runner shut down under it, which only the
    job's log tells apart."""
    return (job.get("conclusion") == "cancelled" and might_have_lost_runner(job)
            and any(message.strip() == STOPPED_RUNNER for message in messages))


def log_says_lost(log):
    """Whether the job's log has the runner's own word that it was lost."""
    return any(text in log for text in LOST_RUNNER)


def lost_runner_first(group_jobs, lost_ids):
    """Whether a lost runner is the group's first failure: later failures
    follow the eviction, an earlier one caused it."""
    failed = [job for job in group_jobs
              if (job.get("conclusion") in FAILED or job["id"] in lost_ids) and job.get("completed_at")]
    if not failed:
        return False
    first = min(job["completed_at"] for job in failed)
    return any(job["id"] in lost_ids for job in failed if job["completed_at"] == first)


def skip_reason(pr, group_sha):
    """None when the PR is ready to go back in the queue, else why not."""
    if pr["state"] != "OPEN":
        return f'the PR is {pr["state"].lower()}'
    if pr["mergeQueueEntry"]:
        return "the PR is in the merge queue"
    last = (pr["timelineItems"]["nodes"] or [None])[-1]
    if not last or last["__typename"] != "RemovedFromMergeQueueEvent":
        return "the PR changed or was queued again since the eviction"
    if (last.get("beforeCommit") or {}).get("oid") != group_sha:
        return "the PR's last eviction was from another group"
    if last.get("reason") != "failed_checks":
        return f'the PR was removed from the queue for {last.get("reason")}, not failed checks'
    if any(MARKER.format(head=pr["headRefOid"]) in (comment["body"] or "") for comment in pr["comments"]["nodes"]):
        return "this commit was already re-queued once after a lost runner"
    return None


def comment(job, head):
    return (f'{MARKER.format(head=head)}\n'
            f'Back in the merge queue: [{job["name"]}]({job["html_url"]}) lost its CI runner '
            f'(`{job["runner_name"]}`, most likely a spot VM that Google Cloud preempted), '
            'so the merge group failed without a check failing.\n\n'
            'This happens once per commit. If the next group loses a runner too, the PR stays out of the queue.')


def main():
    dry_run = os.environ.get("DRY_RUN") == "true"
    actions = GitHub(os.environ["ACTIONS_TOKEN"])
    run = actions.rest("/actions/runs/" + os.environ["RUN_ID"])
    match = QUEUE_REF.fullmatch(run.get("head_branch") or "")
    if run.get("event") != "merge_group" or not match or not SHA.fullmatch(run.get("head_sha") or ""):
        print(f'Run {run["id"]} is not a merge-group run.')
        return
    group_sha, number = run["head_sha"], int(match["pr"])

    run_jobs = jobs_of(actions, f'/actions/runs/{run["id"]}/attempts/{run["run_attempt"]}/jobs')
    lost = []
    for job in run_jobs:
        if not might_have_lost_runner(job):
            continue
        messages = [note.get("message") or "" for note in
                    actions.rest(f'/check-runs/{job["id"]}/annotations?per_page=100')]
        if lost_runner(job, messages) or (log_needed(job, messages) and log_says_lost(actions.job_log(job["id"]))):
            lost.append(job)
    if not lost:
        print(f'No job of run {run["id"]} lost its runner.')
        return
    for job in lost:
        print(f'{job["name"]} lost its runner {job["runner_name"]} at {job["completed_at"]}.')

    group_runs = actions.rest(f"/actions/runs?head_sha={group_sha}&event=merge_group&per_page=100")["workflow_runs"]
    group_jobs = [job for group_run in group_runs
                  for job in jobs_of(actions, f'/actions/runs/{group_run["id"]}/jobs?filter=latest')]
    if not lost_runner_first(group_jobs, {job["id"] for job in lost}):
        print(f"Another job of group {group_sha} failed first; leaving PR #{number} out of the queue.")
        return

    app = GitHub(os.environ["APP_TOKEN"])
    owner, repo = os.environ["GITHUB_REPOSITORY"].split("/")
    for wait in (0, *EVICTION_WAIT):
        time.sleep(wait)
        pr = app.graphql(PR_QUERY, owner=owner, repo=repo, number=number)["repository"]["pullRequest"]
        entry = pr["mergeQueueEntry"]
        if not entry or (entry.get("headCommit") or {}).get("oid") != group_sha:
            break
    reason = skip_reason(pr, group_sha)
    if reason:
        print(f"Not re-queueing PR #{number}: {reason}.")
        return

    print(f'{"Would re-queue" if dry_run else "Re-queueing"} PR #{number} at {pr["headRefOid"]}.')
    if dry_run:
        return
    # The comment goes first: it is what limits the re-queues to one per commit.
    app.graphql("mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { clientMutationId } }",
                id=pr["id"], body=comment(lost[0], pr["headRefOid"]))
    app.graphql("mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) { clientMutationId } }",
                id=pr["id"], head=pr["headRefOid"])


if __name__ == "__main__":
    sys.exit(main())
