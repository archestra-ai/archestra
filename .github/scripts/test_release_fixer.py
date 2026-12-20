"""Check which release PR release-fixer.py takes and what it sends the Release Fixer agent."""

import importlib.util
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
SPEC = importlib.util.spec_from_file_location("release_fixer", Path(__file__).with_name("release-fixer.py"))
fixer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixer)

SHA = "a" * 40
RUN = "11111111-2222-3333-4444-555555555555"
RELEASE_PULLS = "repos/archestra-ai/archestra/pulls?state=open&base=main&head=archestra-ai:release-please--branches--main--components--platform&per_page=10"
FIX_PULLS = "repos/archestra-ai/archestra/pulls?state=open&base=main&head=archestra-ai:automation/release-fixer/1.6.0-rc.7"


def release_pull(**overrides):
    pull = {
        "number": 12665, "title": "chore(main): release platform 1.6.0-rc.7", "draft": False,
        "user": {"login": "archestra-releaser[bot]"},
        "head": {"sha": SHA, "repo": {"full_name": "archestra-ai/archestra"}},
        "labels": [{"name": "autorelease: pending"}],
    }
    pull.update(overrides)
    return pull


class FakeGitHub:
    def __init__(self, release=None, fixes=None):
        self.responses = {RELEASE_PULLS: release if release is not None else [release_pull()], FIX_PULLS: fixes or []}
        self.posts = []

    def __call__(self, endpoint, payload=None, *, method=None):
        if method == "POST":
            self.posts.append((endpoint, payload["body"]))
            return {}
        return self.responses[endpoint]


def queue_state(*, queued=False, auto_merge=False):
    def graphql(query, **variables):
        assert variables == {"owner": "archestra-ai", "name": "archestra", "number": 12665}, variables
        return {"data": {"repository": {"pullRequest": {
            "mergeQueueEntry": {"state": "QUEUED"} if queued else None,
            "autoMergeRequest": {"enabledAt": "2026-12-20T05:00:00Z"} if auto_merge else None,
        }}}}
    return graphql


class FindTests(unittest.TestCase):
    def test_takes_the_pending_release_pr(self):
        found = fixer.find({}, FakeGitHub(), queue_state())
        self.assertEqual(found, {"pull_request": "12665", "head_sha": SHA, "version": "1.6.0-rc.7"})

    def test_nothing_to_release(self):
        self.assertIsNone(fixer.find({}, FakeGitHub(release=[]), queue_state()))

    def test_release_freeze_skips_before_reading_github(self):
        self.assertIsNone(fixer.find({"RELEASE_FREEZE": "true"}, None, None))

    def test_skips_a_draft_or_unfinished_pr(self):
        self.assertIsNone(fixer.find({}, FakeGitHub(release=[release_pull(draft=True)]), queue_state()))
        self.assertIsNone(fixer.find({}, FakeGitHub(release=[release_pull(labels=[])]), queue_state()))

    def test_skips_a_queued_or_auto_merging_pr(self):
        self.assertIsNone(fixer.find({}, FakeGitHub(), queue_state(queued=True)))
        self.assertIsNone(fixer.find({}, FakeGitHub(), queue_state(auto_merge=True)))

    def test_skips_while_a_fix_waits_for_review(self):
        self.assertIsNone(fixer.find({}, FakeGitHub(fixes=[{"number": 12700}]), queue_state()))

    def test_refuses_a_pr_that_is_not_the_releasers(self):
        for pull in (release_pull(user={"login": "someone"}),
                     release_pull(head={"sha": SHA, "repo": {"full_name": "fork/archestra"}}),
                     release_pull(title="chore(main): release platform 1.6.0"),
                     release_pull(title="chore(main): release platform 1.6.0-rc.7 `oops`")):
            with self.assertRaises(fixer.Failure):
                fixer.find({}, FakeGitHub(release=[pull]), queue_state())


class StartTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "PULL_REQUEST": "12665", "HEAD_SHA": SHA, "VERSION": "1.6.0-rc.7",
            "RUN_URL": "https://github.com/archestra-ai/archestra/actions/runs/1",
            "SERVICE_ACCOUNT_ID": RUN, "AGENT_ID": RUN,
        }
        self.messages = []
        original = fixer.start_run
        self.addCleanup(setattr, fixer, "start_run", original)

        def start_run(env, *, message):
            self.messages.append(message)
            return f"https://frontend.archestra.dev/chat/runs/{RUN}"
        fixer.start_run = start_run

    def test_starts_the_agent_and_comments_on_the_release_pr(self):
        github = FakeGitHub()
        fixer.start(self.env, github)
        message = self.messages[0]
        # A first line of `Repository:` would ask the Lobster bootstrap for a managed checkout.
        self.assertFalse(message.startswith("Repository:"))
        self.assertTrue(message.startswith("Nightly release candidate: platform `1.6.0-rc.7`"))
        self.assertIn("Release pull request: https://github.com/archestra-ai/archestra/pull/12665", message)
        self.assertIn(f"Release pull request head: `{SHA}`", message)
        self.assertIn("Fix branch: `automation/release-fixer/1.6.0-rc.7`", message)
        [(endpoint, body)] = github.posts
        self.assertEqual(endpoint, "repos/archestra-ai/archestra/issues/12665/comments")
        self.assertTrue(body.startswith("<!-- archestra-release-fixer:1.6.0-rc.7 -->"))
        self.assertIn(f"/chat/runs/{RUN}", body)

    def test_refuses_bad_inputs(self):
        for key, value in (("PULL_REQUEST", "12665; rm"), ("HEAD_SHA", "main"), ("VERSION", "1.6.0"),
                           ("AGENT_ID", ""), ("SERVICE_ACCOUNT_ID", "not-a-uuid")):
            with self.subTest(key=key), self.assertRaises(fixer.Failure):
                fixer.start({**self.env, key: value}, FakeGitHub())
        self.assertEqual(self.messages, [])


if __name__ == "__main__":
    unittest.main()
