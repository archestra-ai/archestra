"""Exercise the required gate against failed, cancelled, and skipped captures."""

import os
import pathlib
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name("check-docs-screenshot-result.py")


class ScreenshotResultTests(unittest.TestCase):
    def gate(self, event, result, validation_only="false", require_labeled_capture="false", e2e_required="true"):
        with tempfile.TemporaryDirectory() as directory:
            summary = pathlib.Path(directory) / "summary"
            process = subprocess.run(
                ["python3", str(SCRIPT)],
                env={**os.environ, "EVENT_NAME": event, "CAPTURE_RESULT": result,
                     "VALIDATION_ONLY": validation_only, "E2E_REQUIRED": e2e_required,
                     "REQUIRE_LABELED_CAPTURE": require_labeled_capture,
                     "GITHUB_STEP_SUMMARY": str(summary)},
                capture_output=True, text=True,
            )
            return process, summary.read_text() if summary.exists() else ""

    def test_queue_fails_closed_for_every_non_success_result(self):
        for result in ("failure", "cancelled", "skipped", "", "pending", "timed_out"):
            with self.subTest(result=result):
                process, summary = self.gate("merge_group", result)
                self.assertNotEqual(process.returncode, 0)
                self.assertEqual(summary, "")

    def test_queue_reports_capture_success(self):
        process, summary = self.gate("merge_group", "success")
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("All docs screenshots captured", summary)

    def test_pr_explicitly_reports_deferred_execution(self):
        process, summary = self.gate("pull_request", "skipped")
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("does not validate screenshots", summary)

    def test_intentional_queue_skip_still_rejects_failed_capture(self):
        process, summary = self.gate("merge_group", "skipped", e2e_required="false")
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("intentionally skipped", summary)
        for result in ("failure", "cancelled", "success", ""):
            process, _ = self.gate("merge_group", result, e2e_required="false")
            self.assertNotEqual(process.returncode, 0)

    def test_labeled_pr_capture_fails_closed(self):
        for result in ("skipped", "failure", "cancelled"):
            with self.subTest(result=result):
                process, _ = self.gate("pull_request", result, require_labeled_capture="true")
                self.assertNotEqual(process.returncode, 0)
        process, summary = self.gate("pull_request", "success", require_labeled_capture="true")
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("All docs screenshots captured", summary)

    def test_missing_queue_decision_cannot_authorize_a_skip(self):
        process, _ = self.gate("merge_group", "skipped", e2e_required="")
        self.assertNotEqual(process.returncode, 0)

    def test_manual_validation_cannot_skip_or_fail(self):
        for result in ("skipped", "failure", "cancelled"):
            with self.subTest(result=result):
                process, _ = self.gate("workflow_dispatch", result, "true")
                self.assertNotEqual(process.returncode, 0)
        process, _ = self.gate("workflow_dispatch", "success", "true")
        self.assertEqual(process.returncode, 0, process.stderr)

    def test_manual_publication_is_separate_from_validation(self):
        process, summary = self.gate("workflow_dispatch", "skipped")
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("deferred", summary)

    def test_unknown_events_and_unexpected_execution_fail(self):
        for event, result in (("push", "success"), ("pull_request", "success"),
                              ("pull_request", "failure")):
            with self.subTest(event=event, result=result):
                process, _ = self.gate(event, result)
                self.assertNotEqual(process.returncode, 0)
