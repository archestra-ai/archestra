"""Check what backport-fixer.py sends the Backport Fixer agent and how it claims the status comment."""

import importlib.util
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
SPEC = importlib.util.spec_from_file_location("backport_fixer", Path(__file__).with_name("backport-fixer.py"))
fixer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixer)

SHA = "a" * 40
RUN = "11111111-2222-3333-4444-555555555555"
MARKER = "<!-- archestra-backport:42:release/1.4 -->"


class FakeGitHub:
    def __init__(self, body):
        self.body = body
        self.edits = []

    def __call__(self, endpoint, payload=None, *, method=None):
        assert endpoint == "repos/archestra-ai/archestra/issues/comments/7", endpoint
        if method == "PATCH":
            self.edits.append(payload["body"])
            self.body = payload["body"]
        return {"id": 7, "body": self.body}


class BackportFixerTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "PULL_REQUEST": "42", "TARGET": "release/1.4", "COMMIT": SHA, "MERGE_COMMIT": "true",
            "COMMENT_ID": "7", "RUN_URL": "https://github.com/archestra-ai/archestra/actions/runs/1",
            "SERVICE_ACCOUNT_ID": RUN, "AGENT_ID": RUN,
        }
        self.messages = []
        self.start_result = f"https://frontend.archestra.dev/chat/runs/{RUN}"
        original = fixer.start_run
        self.addCleanup(setattr, fixer, "start_run", original)

        def start_run(env, *, message):
            self.messages.append(message)
            if isinstance(self.start_result, Exception):
                raise self.start_result
            return self.start_result
        fixer.start_run = start_run

    def test_starts_the_agent_and_claims_the_comment(self):
        github = FakeGitHub(f"{MARKER}\nBackport to `release/1.4`: The cherry-pick conflicts.")
        fixer.main(self.env, github)
        message = self.messages[0]
        # A first line of `Repository:` would ask the Lobster bootstrap for a managed checkout.
        self.assertFalse(message.startswith("Repository:"))
        self.assertTrue(message.startswith("Backport conflict: #42 onto `release/1.4`"))
        self.assertIn("Backport branch: `backport/release-1.4/pr-42`", message)
        self.assertIn("-m 1", message)
        self.assertIn("Status comment ID: `7`", message)
        self.assertNotIn("db:backport-migration --from", message)
        self.assertIn("do not run `db:backport-migration`", message)
        self.assertEqual(len(github.edits), 1)
        self.assertTrue(github.edits[0].startswith(f"{MARKER}\n{fixer.AGENT_MARKER}\n"))
        self.assertIn(self.start_result, github.edits[0])

    def test_non_migration_conflict_with_explicit_false_flag_omits_migration_helper(self):
        github = FakeGitHub(f"{MARKER}\nBackport to `release/1.4`: The cherry-pick conflicts.")
        fixer.main({**self.env, "HAS_MIGRATIONS": "false"}, github)
        message = self.messages[0]
        self.assertTrue(message.startswith("Backport conflict: #42 onto `release/1.4`"))
        self.assertNotIn("db:backport-migration --from", message)
        self.assertIn("do not run `db:backport-migration`", message)
        self.assertIn("The cherry-pick conflicts with this release branch", github.edits[0])

    def test_migration_backport_request_instructs_agent_and_sets_migration_status_comment(self):
        github = FakeGitHub(f"{MARKER}\nBackport to `release/1.4`: This PR changes database schemas or migrations.")
        fixer.main({**self.env, "HAS_MIGRATIONS": "true"}, github)
        message = self.messages[0]
        self.assertFalse(message.startswith("Repository:"))
        self.assertTrue(message.startswith("Backport with database migrations: #42 onto `release/1.4`"))
        self.assertIn(f"db:backport-migration --from {SHA} --base origin/release/1.4", message)
        self.assertIn("regenerating branch-local Drizzle migration metadata", github.edits[0])

    def test_a_claimed_comment_starts_no_second_run(self):
        github = FakeGitHub(f"{MARKER}\n{fixer.AGENT_MARKER}\nBackport to `release/1.4`: working.")
        fixer.main(self.env, github)
        self.assertEqual(self.messages, [])
        self.assertEqual(github.edits, [])

    def test_a_failed_start_is_reported_and_not_retried_by_the_scan(self):
        self.start_result = fixer.Failure("HTTP 503")
        github = FakeGitHub(f"{MARKER}\nBackport to `release/1.4`: The cherry-pick conflicts.")
        with self.assertRaises(fixer.Failure):
            fixer.main(self.env, github)
        self.assertIn(fixer.AGENT_MARKER, github.edits[0])
        self.assertIn("did not start", github.edits[0])
        self.assertIn("restart agent", github.edits[0])

    def test_rejects_inputs_that_are_not_a_backport(self):
        for key, value in [("TARGET", "main"), ("COMMIT", "HEAD"), ("PULL_REQUEST", "0"), ("COMMENT_ID", "x"),
                           ("AGENT_ID", "")]:
            with self.subTest(key=key):
                with self.assertRaises(fixer.Failure):
                    fixer.main({**self.env, key: value}, FakeGitHub(MARKER))
        with self.assertRaises(fixer.Failure):
            fixer.main(self.env, FakeGitHub("<!-- archestra-backport:43:release/1.4 -->"))
        self.assertEqual(self.messages, [])


if __name__ == "__main__":
    unittest.main()
