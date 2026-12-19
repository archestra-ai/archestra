"""Exercise stale-run races."""

import importlib.util
from pathlib import Path
import unittest
import urllib.error


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cancel = load("cancel-obsolete-queue-runs")
SHA = "a" * 40
RUN = dict(id=12, event="merge_group", status="in_progress", head_sha=SHA,
           head_branch="gh-readonly-queue/main/pr-99-" + "b" * 40,
           created_at="2026-10-01T00:00:00Z", run_attempt=1)
CUTOFF = "2026-10-01T01:00:00Z"


class FakeAPI:
    def __init__(self, refs, current=None):
        self.refs = iter(refs)
        self.current = current or RUN
        self.cancelled = []

    def ref_sha(self, branch):
        return next(self.refs)

    def request(self, path, method="GET"):
        if method == "POST":
            self.cancelled.append(path)
        else:
            return self.current


class CancellationTests(unittest.TestCase):
    def test_current_group_is_never_cancelled(self):
        api = FakeAPI([SHA])
        self.assertFalse(cancel.cancel_obsolete(api, RUN, CUTOFF, False))
        self.assertEqual(api.cancelled, [])

    def test_deleted_and_replaced_refs_cancel_only_exact_run(self):
        for ref in (None, "c" * 40):
            api = FakeAPI([ref, ref])
            self.assertTrue(cancel.cancel_obsolete(api, RUN, CUTOFF, False))
            self.assertEqual(api.cancelled, ["/actions/runs/12/cancel"])

    def test_recreated_current_ref_survives(self):
        api = FakeAPI([None, SHA])
        self.assertFalse(cancel.cancel_obsolete(api, RUN, CUTOFF, False))
        self.assertEqual(api.cancelled, [])

    def test_rerun_completed_or_changed_identity_survives(self):
        for patch in ({"run_attempt": 2}, {"status": "completed"}, {"head_sha": "d" * 40},
                      {"created_at": CUTOFF}):
            api = FakeAPI([None], {**RUN, **patch})
            self.assertFalse(cancel.cancel_obsolete(api, RUN, CUTOFF, False))
            self.assertEqual(api.cancelled, [])

    def test_scope_and_cutoff(self):
        for patch in ({"event": "pull_request"}, {"head_branch": "main"},
                      {"head_branch": "gh-readonly-queue/main/not-a-queue-entry"},
                      {"created_at": CUTOFF}):
            api = FakeAPI([])
            self.assertFalse(cancel.cancel_obsolete(api, {**RUN, **patch}, CUTOFF, False))

    def test_dry_run_only_reports(self):
        api = FakeAPI([None, None])
        self.assertTrue(cancel.cancel_obsolete(api, RUN, CUTOFF, True))
        self.assertEqual(api.cancelled, [])

    def test_api_error_never_becomes_missing_ref(self):
        class BrokenAPI(FakeAPI):
            def ref_sha(self, branch):
                raise urllib.error.HTTPError("", 403, "Forbidden", {}, None)
        api = BrokenAPI([])
        with self.assertRaises(urllib.error.HTTPError) as raised:
            cancel.cancel_obsolete(api, RUN, CUTOFF, False)
        raised.exception.close()
        self.assertEqual(api.cancelled, [])


if __name__ == "__main__":
    unittest.main()
