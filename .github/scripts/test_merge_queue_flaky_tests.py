"""Check when merge-queue-flaky-tests.py retries a merge group and when it
starts the CI Fixer agent for a flaky test."""

import base64
import importlib.util
import json
import unittest
import urllib.error
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("flaky", Path(__file__).with_name("merge-queue-flaky-tests.py"))
flaky = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(flaky)

GROUP = "a" * 40
HEAD = "b" * 40
NEXT_GROUP = "c" * 40

VITEST_LOG = """\
2026-12-18T14:23:57.2567599Z \x1b[31m   \x1b[31m×\x1b[31m one interaction row per provider attempt, without the input text\x1b[39m
2026-12-18T14:23:57.2575415Z  FAIL   clean  src/knowledge-base/embedder-raw.test.ts > embedBatchRaw > one interaction row per provider attempt, without the input text
2026-12-18T14:23:57.2575416Z AssertionError: expected '[{"id":"01a2"}]' not to contain '0.5'
2026-12-18T14:23:57.2575417Z  Test Files  1 failed | 555 passed | 3 skipped (559)
"""

PLAYWRIGHT_LOG = """\
2026-12-17T19:41:00.0000000Z   \x1b[31m✘\x1b[39m  2 [manifest] › tests/manifest.spec.ts:39:5 › every asset has a capture (7ms)
2026-12-17T19:41:00.0000001Z   1) [manifest] › tests/manifest.spec.ts:39:5 › every asset has a capture
2026-12-17T19:41:00.0000002Z   1 failed
2026-12-17T19:41:00.0000003Z     [manifest] › tests/manifest.spec.ts:39:5 › every asset has a capture
2026-12-17T19:41:00.0000004Z   1 flaky
2026-12-17T19:41:00.0000005Z     [manifest] › tests/other.spec.ts:10:5 › passed on its retry
2026-12-17T19:41:00.0000006Z   1 passed (1.3s)
"""

RUST_LOG = """\
2026-12-18T15:58:00.0000000Z test guardrails_native::tests::injected_node_writes_files ... FAILED
2026-12-18T15:58:00.0000001Z failures:
2026-12-18T15:58:00.0000002Z thread 'guardrails_native::tests::injected_node_writes_files' (3156) panicked at runner\\src\\guardrails_native.rs:821:73:
2026-12-18T15:58:00.0000003Z test result: FAILED. 166 passed; 1 failed; 0 ignored
"""

LINT_LOG = """\
2026-12-18T16:02:00.0000000Z src/foo.ts:1:1 error  Unexpected any
2026-12-18T16:02:00.0000001Z ##[error]Process completed with exit code 1.
"""


def job(id, name):
    return {"id": id, "name": name, "conclusion": "failure"}


class FakeActions:
    def __init__(self, logs):
        self.logs = logs

    def job_log(self, job_id):
        if job_id not in self.logs:
            raise urllib.error.HTTPError("https://example/logs", 404, "The specified blob does not exist.", {}, None)
        return self.logs[job_id]


class FakeCheck:
    def __init__(self, logs):
        self.actions = FakeActions(logs)


class FailedTests(unittest.TestCase):
    def test_vitest_names_the_file_and_the_test(self):
        tests, explained = flaky.failed_tests(VITEST_LOG)
        self.assertTrue(explained)
        self.assertEqual(tests, [("src/knowledge-base/embedder-raw.test.ts",
                                  "embedBatchRaw > one interaction row per provider attempt, without the input text")])

    def test_playwright_counts_failed_tests_and_not_flaky_ones(self):
        tests, explained = flaky.failed_tests(PLAYWRIGHT_LOG)
        self.assertTrue(explained)
        self.assertEqual(tests, [("tests/manifest.spec.ts", "every asset has a capture")])

    def test_rust_takes_the_file_from_the_panic(self):
        tests, explained = flaky.failed_tests(RUST_LOG)
        self.assertTrue(explained)
        self.assertEqual(tests, [("runner/src/guardrails_native.rs", "guardrails_native::tests::injected_node_writes_files")])

    def test_a_failure_without_a_test_is_not_explained(self):
        self.assertEqual(flaky.failed_tests(LINT_LOG), ([], False))

    def test_a_file_that_did_not_load_is_not_explained(self):
        log = VITEST_LOG + "2026-12-18T14:23:57.3Z  FAIL   unit  src/broken.test.ts [ src/broken.test.ts ]\n"
        self.assertFalse(flaky.failed_tests(log)[1])

    def test_an_unhandled_error_is_not_explained(self):
        log = VITEST_LOG + "2026-12-18T14:23:57.3Z Vitest caught 1 unhandled error during the test run.\n"
        log = log.replace("Vitest caught 1 unhandled error", "Vitest caught 1 Unhandled Error")
        self.assertFalse(flaky.failed_tests(log)[1])


class Related(unittest.TestCase):
    def test_the_test_itself_or_a_file_beside_it(self):
        test = "src/k8s/agent-runtime/completion-recovery.test.ts"
        self.assertTrue(flaky.related(test, ["platform/backend/src/k8s/agent-runtime/completion-recovery.test.ts"]))
        self.assertTrue(flaky.related(test, ["platform/backend/src/k8s/agent-runtime/manager.ts"]))

    def test_elsewhere_is_unrelated(self):
        self.assertFalse(flaky.related("src/knowledge-base/embedder-raw.test.ts",
                                       ["platform/backend/src/k8s/agent-runtime/manager.ts"]))

    def test_an_unknown_file_counts_as_related(self):
        self.assertTrue(flaky.related(None, []))
        self.assertTrue(flaky.related("lonely.test.ts", []))

    def test_windows_paths(self):
        self.assertTrue(flaky.related("tests\\integration\\connect.rs", ["platform/archestra-cli/tests/integration/connect.rs"]))


class FlakyFailure(unittest.TestCase):
    def decide(self, jobs, logs, changed):
        return flaky.flaky_failure(FakeCheck(logs), jobs, changed)

    def test_a_test_away_from_the_change_with_its_gate(self):
        jobs = [job(1, "Backend Unit Tests (shard 3/4)"), job(2, "Backend Unit Tests")]
        tests, reason = self.decide(jobs, {1: VITEST_LOG, 2: LINT_LOG}, ["platform/backend/src/k8s/agent-runtime/manager.ts"])
        self.assertIsNone(reason)
        self.assertEqual(tests, ["src/knowledge-base/embedder-raw.test.ts > embedBatchRaw > one interaction row per "
                                 "provider attempt, without the input text"])

    def test_a_known_gate_over_e2e_legs(self):
        jobs = [job(1, "Platform E2E Tests (K8s)"), job(2, "Merge E2E Test Reports")]
        tests, reason = self.decide(jobs, {1: PLAYWRIGHT_LOG, 2: LINT_LOG}, ["platform/frontend/src/app/page.tsx"])
        self.assertIsNone(reason)
        self.assertEqual(tests, ["tests/manifest.spec.ts > every asset has a capture"])

    def test_a_test_beside_the_change_is_the_prs_own(self):
        jobs = [job(1, "Backend Unit Tests (shard 3/4)")]
        tests, reason = self.decide(jobs, {1: VITEST_LOG}, ["platform/backend/src/knowledge-base/embedder-raw.ts"])
        self.assertIsNone(tests)
        self.assertIn("beside a file the PR changes", reason)

    def test_another_failed_job_keeps_the_pr_out(self):
        jobs = [job(1, "Backend Unit Tests (shard 3/4)"), job(2, "Platform Lint and Unit Tests")]
        tests, reason = self.decide(jobs, {1: VITEST_LOG, 2: LINT_LOG}, ["platform/frontend/x.ts"])
        self.assertIsNone(tests)
        self.assertEqual(reason, "Platform Lint and Unit Tests failed without a failed test")

    def test_a_job_without_a_log_explains_nothing(self):
        jobs = [job(1, "Backend Unit Tests (shard 3/4)"), job(3, "Platform Rust Checks")]
        tests, reason = self.decide(jobs, {1: VITEST_LOG}, ["platform/frontend/x.ts"])
        self.assertIsNone(tests)
        self.assertEqual(reason, "Platform Rust Checks failed without a failed test")

    def test_a_gate_alone_is_not_a_test_failure(self):
        tests, reason = self.decide([job(2, "Backend Unit Tests")], {2: LINT_LOG}, ["platform/frontend/x.ts"])
        self.assertIsNone(tests)
        self.assertEqual(reason, "no failed job names a failed test")

    def test_shared_inputs_and_large_prs_can_break_any_test(self):
        jobs = [job(1, "Backend Unit Tests (shard 3/4)")]
        for changed in (["platform/pnpm-lock.yaml"], ["platform/backend/vitest.config.ts"],
                        [".github/workflows/on-pull-requests.yml"], [f"platform/f{i}.ts" for i in range(301)]):
            self.assertIsNone(self.decide(jobs, {1: VITEST_LOG}, changed)[0], changed[0])
        self.assertIsNotNone(self.decide(jobs, {1: VITEST_LOG}, [".github/scripts/other.py"])[0])


def pr(comments=(), head=HEAD):
    return {"id": "PR_1", "headRefOid": head, "comments": {"nodes": [{"body": body} for body in comments]}}


def retry_body(workflow="On Pull Requests", group=GROUP, head=HEAD, tests=("a.test.ts > works",)):
    data = {"workflow": workflow, "run": 7, "run_url": "https://example/runs/7", "group": group, "tests": list(tests)}
    return flaky.retry_comment(head, data, list(tests))


class Confirmed(unittest.TestCase):
    def run_(self, name="On Pull Requests", sha=NEXT_GROUP):
        return {"name": name, "head_sha": sha}

    def test_the_same_workflow_passing_on_a_later_group_confirms(self):
        retry = flaky.confirmed(pr([retry_body()]), self.run_())
        self.assertEqual(retry["tests"], ["a.test.ts > works"])
        self.assertEqual(retry["run"], 7)

    def test_another_workflow_the_same_group_or_a_new_head_does_not(self):
        self.assertIsNone(flaky.confirmed(pr([retry_body()]), self.run_(name="Platform E2E Tests")))
        self.assertIsNone(flaky.confirmed(pr([retry_body()]), self.run_(sha=GROUP)))
        self.assertIsNone(flaky.confirmed(pr([retry_body(head="d" * 40)]), self.run_()))
        self.assertIsNone(flaky.confirmed(pr(["unrelated comment"]), self.run_()))

    def test_the_marker_survives_any_test_name(self):
        name = "a.test.ts > closes --> and `ticks` <b>"
        body = retry_body(tests=(name,))
        self.assertEqual(body.count("-->"), 1)
        self.assertEqual(flaky.retries(pr([body]))[0]["tests"], [name])


class FixBranch(unittest.TestCase):
    def test_one_stable_branch_per_test(self):
        branch = flaky.fix_branch("a.test.ts > works")
        self.assertTrue(branch.startswith("automation/ci-fixer/flaky-test-"))
        self.assertEqual(branch, flaky.fix_branch("a.test.ts > works"))
        self.assertNotEqual(branch, flaky.fix_branch("a.test.ts > other"))

    def test_the_agent_names_the_same_branch(self):
        spec = importlib.util.spec_from_file_location("alert", Path(__file__).with_name("alert-fix-agent.py"))
        alert = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(alert)
        for test in ("a.test.ts > works", "x" * 500 + " > `long` <name>"):
            subject = flaky.plain(test)
            self.assertEqual(alert.branch("flaky-test", alert.plain(subject)), flaky.fix_branch(subject))

    def test_plain_text_for_slack_and_comments(self):
        self.assertEqual(flaky.plain("x `y` <!channel>\nz"), "x y !channel z")


class OnSuccess(unittest.TestCase):
    class Check:
        def __init__(self, pull, open_branches=()):
            self.pull, self.open_branches, self.comments = pull, set(open_branches), []
            self.app = self

        def pr(self, number):
            return self.pull

        def open_fix(self, branch):
            return branch in self.open_branches

        def graphql(self, query, **variables):
            self.comments.append(variables["body"])

    def run_(self):
        return {"id": 9, "name": "On Pull Requests", "head_sha": NEXT_GROUP}

    def test_starts_one_fix_per_test_and_records_it(self):
        check = self.Check(pr([retry_body(tests=("a.test.ts > one", "b.test.ts > two"))]))
        output = {"fixes": []}
        flaky.on_success(check, self.run_(), 42, "main", False, output)
        self.assertEqual([fix["subject"] for fix in output["fixes"]], ["a.test.ts > one", "b.test.ts > two"])
        self.assertEqual(output["fixes"][0]["source_run_id"], "7")
        self.assertEqual(output["fixes"][0]["passing_run_id"], "9")
        self.assertIn(flaky.FIXING_MARKER.format(head=HEAD, workflow="On Pull Requests"), check.comments[0])

    def test_skips_tests_with_an_open_fix_and_never_starts_twice(self):
        tests = ("a.test.ts > one", "b.test.ts > two")
        check = self.Check(pr([retry_body(tests=tests)]), open_branches=[flaky.fix_branch(tests[0])])
        output = {"fixes": []}
        flaky.on_success(check, self.run_(), 42, "main", False, output)
        self.assertEqual([fix["subject"] for fix in output["fixes"]], ["b.test.ts > two"])
        again = {"fixes": []}
        flaky.on_success(self.Check(pr([retry_body(tests=tests), check.comments[0]])), self.run_(), 42, "main", False, again)
        self.assertEqual(again["fixes"], [])

    def test_release_lines_are_retried_but_not_fixed(self):
        output = {"fixes": []}
        check = self.Check(pr([retry_body()]))
        flaky.on_success(check, self.run_(), 42, "release/1.5", False, output)
        self.assertEqual((output["fixes"], check.comments), ([], []))

    def test_caps_the_fixes_per_pr(self):
        tests = tuple(f"t{i}.test.ts > x" for i in range(6))
        output = {"fixes": []}
        flaky.on_success(self.Check(pr([retry_body(tests=tests)])), self.run_(), 42, "main", False, output)
        self.assertEqual(len(output["fixes"]), flaky.MAX_FIXES)


class Marker(unittest.TestCase):
    def test_retry_data_is_base64_json(self):
        body = retry_body()
        match = flaky.RETRY_MARKER_RE.search(body)
        self.assertEqual(match["head"], HEAD)
        self.assertEqual(json.loads(base64.b64decode(match["data"]))["group"], GROUP)


if __name__ == "__main__":
    unittest.main()
