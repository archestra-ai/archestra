"""Check when requeue-after-runner-loss.py puts a PR back in the merge queue."""

import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("requeue", Path(__file__).with_name("requeue-after-runner-loss.py"))
requeue = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(requeue)

GROUP = "a" * 40
HEAD = "b" * 40


def job(id, conclusion="failure", completed_at="2026-12-04T00:40:06Z", runner="ci-runner-1-j1-us-central1-b", steps=None):
    return {"id": id, "conclusion": conclusion, "completed_at": completed_at, "runner_name": runner,
            "steps": steps if steps is not None else [{"name": "Set up job", "conclusion": None}]}


def pr(last=None, state="OPEN", queued=None, comments=()):
    if last is None:
        last = {"__typename": "RemovedFromMergeQueueEvent", "reason": "failed_checks", "beforeCommit": {"oid": GROUP}}
    return {"id": "PR_1", "state": state, "headRefOid": HEAD, "mergeQueueEntry": queued,
            "timelineItems": {"nodes": [last]}, "comments": {"nodes": [{"body": body} for body in comments]}}


class LostRunner(unittest.TestCase):
    def test_a_job_that_ended_under_its_steps_on_a_ci_vm(self):
        self.assertTrue(requeue.might_have_lost_runner(job(1)))
        self.assertTrue(requeue.might_have_lost_runner(job(1, conclusion="cancelled")))

    def test_not_a_failed_step_a_success_or_a_hosted_runner(self):
        self.assertFalse(requeue.might_have_lost_runner(job(1, steps=[{"name": "Test", "conclusion": "failure"}])))
        self.assertFalse(requeue.might_have_lost_runner(job(1, conclusion="success")))
        self.assertFalse(requeue.might_have_lost_runner(job(1, runner="GitHub Actions 12")))
        self.assertFalse(requeue.might_have_lost_runner(job(1, runner=None)))

    def test_the_annotation_says_the_runner_was_lost(self):
        self.assertTrue(requeue.lost_runner(job(1), ["The self-hosted runner lost communication with the server. Verify the machine."]))
        self.assertTrue(requeue.lost_runner(job(1, conclusion="cancelled"), ["The runner has received a shutdown signal."]))
        self.assertFalse(requeue.lost_runner(job(1), ["Process completed with exit code 1."]))
        self.assertFalse(requeue.lost_runner(job(1), []))

    def test_a_runner_stopped_mid_step_fails_the_job_as_canceled(self):
        stopped = [{"name": "Build", "conclusion": "cancelled"}, {"name": "Complete job", "conclusion": "success"}]
        self.assertTrue(requeue.lost_runner(job(1, steps=stopped), ["The operation was canceled."]))

    def test_a_cancelled_job_is_not_a_stopped_runner(self):
        self.assertFalse(requeue.lost_runner(job(1, conclusion="cancelled"), ["The operation was canceled."]))
        self.assertFalse(requeue.lost_runner(job(1, runner="GitHub Actions 12"), ["The operation was canceled."]))
        failed = [{"name": "Test", "conclusion": "failure"}]
        self.assertFalse(requeue.lost_runner(job(1, steps=failed), ["The operation was canceled."]))
        self.assertFalse(requeue.lost_runner(job(1), ["Tests failed. The operation was canceled. 70 passed"]))

    def test_a_cancelled_job_needs_its_log(self):
        cancelled = job(1, conclusion="cancelled", steps=[{"name": "Install", "conclusion": "cancelled"}])
        self.assertTrue(requeue.log_needed(cancelled, ["The operation was canceled."]))
        self.assertFalse(requeue.log_needed(job(1), ["The operation was canceled."]))
        self.assertFalse(requeue.log_needed(cancelled, ["Process completed with exit code 1."]))
        self.assertFalse(requeue.log_needed(job(1, conclusion="cancelled", runner="GitHub Actions 12"),
                                            ["The operation was canceled."]))

    def test_the_log_says_the_runner_was_shut_down(self):
        self.assertTrue(requeue.log_says_lost(
            "Progress: resolved 1809\n##[error]The runner has received a shutdown signal. This can happen when"
            " the runner service is stopped.\n##[error]The operation was canceled.\n"))
        self.assertFalse(requeue.log_says_lost("Run pnpm test\n##[error]The operation was canceled.\n"))

    def test_lost_runner_first(self):
        gate = job(2, completed_at="2026-12-04T00:41:00Z", steps=[{"conclusion": "failure"}])
        self.assertTrue(requeue.lost_runner_first([job(1), gate, job(3, conclusion="cancelled")], {1}))

    def test_a_cancelled_lost_job_still_counts(self):
        self.assertTrue(requeue.lost_runner_first([job(1, conclusion="cancelled")], {1}))

    def test_an_earlier_real_failure_caused_the_eviction(self):
        real = job(2, completed_at="2026-12-04T00:30:00Z", steps=[{"conclusion": "failure"}])
        self.assertFalse(requeue.lost_runner_first([job(1), real], {1}))
        timed_out = job(3, conclusion="timed_out", completed_at="2026-12-04T00:30:00Z")
        self.assertFalse(requeue.lost_runner_first([job(1), timed_out], {1}))

    def test_jobs_still_running_do_not_count(self):
        self.assertTrue(requeue.lost_runner_first([job(1), job(2, conclusion=None, completed_at=None)], {1}))


class SkipReason(unittest.TestCase):
    def test_evicted_for_this_group(self):
        self.assertIsNone(requeue.skip_reason(pr(), GROUP))

    def test_closed_or_already_queued(self):
        self.assertIn("merged", requeue.skip_reason(pr(state="MERGED"), GROUP))
        self.assertIn("in the merge queue", requeue.skip_reason(pr(queued={"headCommit": {"oid": "c" * 40}}), GROUP))

    def test_a_push_or_a_new_queue_entry_since(self):
        for typename in ("PullRequestCommit", "HeadRefForcePushedEvent", "AddedToMergeQueueEvent"):
            self.assertIn("changed", requeue.skip_reason(pr(last={"__typename": typename}), GROUP))

    def test_another_group_or_reason(self):
        other = {"__typename": "RemovedFromMergeQueueEvent", "reason": "failed_checks", "beforeCommit": {"oid": "c" * 40}}
        self.assertIn("another group", requeue.skip_reason(pr(last=other), GROUP))
        manual = {"__typename": "RemovedFromMergeQueueEvent", "reason": "manual", "beforeCommit": {"oid": GROUP}}
        self.assertIn("manual", requeue.skip_reason(pr(last=manual), GROUP))

    def test_once_per_head_commit(self):
        done = requeue.MARKER.format(head=HEAD)
        self.assertIn("already re-queued", requeue.skip_reason(pr(comments=["x", done + "\nBack in the queue"]), GROUP))
        older = requeue.MARKER.format(head="d" * 40)
        self.assertIsNone(requeue.skip_reason(pr(comments=[older]), GROUP))

    def test_the_comment_carries_the_marker(self):
        body = requeue.comment({"name": "Backend Unit Tests (shard 1/4)", "html_url": "https://x/job/1",
                                "runner_name": "ci-runner-1-j1"}, HEAD)
        self.assertTrue(body.startswith(requeue.MARKER.format(head=HEAD)))
        self.assertIn("Backend Unit Tests (shard 1/4)", body)


if __name__ == "__main__":
    unittest.main()
