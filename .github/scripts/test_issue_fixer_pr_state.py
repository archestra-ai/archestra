"""Check which pull requests issue_fixer_pr_state.py selects and which reactions it sets."""

from datetime import datetime, timezone
import unittest

import issue_fixer_pr_state as pr_state

REPOSITORY = "archestra-ai/archestra"
NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def pull(**overrides):
    base = {
        "number": 11500,
        "state": "open",
        "merged_at": None,
        "updated_at": "2026-12-01T11:30:00Z",
        "user": {"login": pr_state.AUTHOR},
        "head": {"ref": "automation/issue-fixer/11395", "repo": {"full_name": REPOSITORY}},
        "body": "Fixes the cache key.\n\nFixes #11395\n<!-- thread: 1764590400.123456 -->",
    }
    return {**base, **overrides}


class SelectTest(unittest.TestCase):
    def select(self, *pulls):
        return pr_state.select(list(pulls), REPOSITORY, NOW)

    def test_states(self):
        self.assertEqual(
            self.select(
                pull(),
                pull(number=2, state="closed", merged_at="2026-12-01T11:00:00Z"),
                pull(number=3, state="closed"),
            ),
            [
                {"number": 11500, "state": "open", "ts": "1764590400.123456"},
                {"number": 2, "state": "merged", "ts": "1764590400.123456"},
                {"number": 3, "state": "closed", "ts": "1764590400.123456"},
            ],
        )

    def test_only_issue_fixer_pull_requests_with_a_thread(self):
        self.assertEqual(
            self.select(
                pull(user={"login": "someone"}),
                pull(head={"ref": "automation/issue-fixer/11395", "repo": {"full_name": "fork/archestra"}}),
                pull(head={"ref": "automation/issue-fixer/11395", "repo": None}),
                pull(head={"ref": "feat/other", "repo": {"full_name": REPOSITORY}}),
                pull(head={"ref": "automation/issue-fixer/11395-x", "repo": {"full_name": REPOSITORY}}),
                pull(body=None),
                pull(body="<!-- thread: C0123/1764590400.123456 -->"),
                pull(updated_at="2026-12-01T08:59:00Z"),
            ),
            [],
        )


class SelectAllTest(unittest.TestCase):
    def test_every_repository_tagged(self):
        listed = {
            "archestra-ai/archestra": [pull()],
            "archestra-ai/OpenAPPA": [
                pull(number=9, head={"ref": "automation/issue-fixer/1064", "repo": {"full_name": "archestra-ai/OpenAPPA"}}),
                # Another repository's branch listed here is not this one's.
                pull(number=10),
            ],
        }
        self.assertEqual(
            pr_state.select_all(listed.__getitem__, NOW),
            [
                {"repository": "archestra-ai/archestra", "number": 11500, "state": "open", "ts": "1764590400.123456"},
                {"repository": "archestra-ai/OpenAPPA", "number": 9, "state": "open", "ts": "1764590400.123456"},
            ],
        )


class ReactTest(unittest.TestCase):
    def react(self, state, answers=None):
        calls = []

        def call(method, token, **fields):
            calls.append((method, fields["name"], fields["channel"], fields["timestamp"]))
            return (answers or {}).get((method, fields["name"]), {"ok": True})

        errors = pr_state.react([{"number": 7, "state": state, "ts": "1764590400.123456"}], "token", "C0CHANNEL1", call)
        return calls, errors

    def test_sets_one_reaction_and_removes_the_others(self):
        calls, errors = self.react("merged")
        self.assertEqual(errors, [])
        self.assertEqual(
            calls,
            [
                ("reactions.remove", "new-pull-request", "C0CHANNEL1", "1764590400.123456"),
                ("reactions.add", "pr-merged", "C0CHANNEL1", "1764590400.123456"),
                ("reactions.remove", "git-sad", "C0CHANNEL1", "1764590400.123456"),
            ],
        )

    def test_a_repeat_is_not_an_error(self):
        _, errors = self.react(
            "open",
            {
                ("reactions.add", "new-pull-request"): {"ok": False, "error": "already_reacted"},
                ("reactions.remove", "pr-merged"): {"ok": False, "error": "no_reaction"},
            },
        )
        self.assertEqual(errors, [])

    def test_reports_what_slack_refused(self):
        _, errors = self.react("closed", {("reactions.add", "git-sad"): {"ok": False, "error": "missing_scope"}})
        self.assertEqual(errors, ["#7: reactions.add git-sad: missing_scope"])


if __name__ == "__main__":
    unittest.main()
