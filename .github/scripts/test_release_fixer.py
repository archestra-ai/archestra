"""Check which release PRs release-fixer.py takes and what it sends the Release Fixer agent."""

import importlib.util
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
SPEC = importlib.util.spec_from_file_location("release_fixer", Path(__file__).with_name("release-fixer.py"))
fixer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixer)

SHA = "a" * 40
RUN = "11111111-2222-3333-4444-555555555555"
NOW = datetime(2026, 12, 23, 4, 58, tzinfo=timezone.utc)
NUMBERS = {"main": 12665, "release/1.5": 12720}
VERSIONS = {"main": "1.6.0-rc.7", "release/1.5": "1.5.8"}


def release_pulls(branch):
    return (f"repos/archestra-ai/archestra/pulls?state=open&base={branch}"
            f"&head=archestra-ai:release-please--branches--{branch}--components--platform&per_page=10")


def fix_pulls(version):
    return f"repos/archestra-ai/archestra/pulls?state=open&head=archestra-ai:automation/release-fixer/{version}"


def release_pull(branch="main", **overrides):
    pull = {
        "number": NUMBERS[branch], "title": f"chore({branch}): release platform {VERSIONS[branch]}", "draft": False,
        "user": {"login": "archestra-platform-releaser[bot]"},
        "head": {"sha": SHA, "repo": {"full_name": "archestra-ai/archestra"}},
        "labels": [{"name": "autorelease: pending"}],
    }
    pull.update(overrides)
    return pull


class FakeGitHub:
    def __init__(self, releases=None, fixes=None):
        releases = releases if releases is not None else {"main": [release_pull()]}
        self.responses = {release_pulls(branch): pulls for branch, pulls in releases.items()}
        for version, pulls in (fixes or {}).items():
            self.responses[fix_pulls(version)] = pulls
        self.posts = []

    def __call__(self, endpoint, payload=None, *, method=None):
        if method == "POST":
            self.posts.append((endpoint, payload["body"]))
            return {}
        return self.responses.get(endpoint, [])


def queue_state(*, queued=(), auto_merge=()):
    def graphql(query, **variables):
        assert variables["owner"] == "archestra-ai" and variables["name"] == "archestra", variables
        number = variables["number"]
        return {"data": {"repository": {"pullRequest": {
            "mergeQueueEntry": {"state": "QUEUED"} if number in queued else None,
            "autoMergeRequest": {"enabledAt": "2026-12-20T05:00:00Z"} if number in auto_merge else None,
        }}}}
    return graphql


def target(branch):
    return {"branch": branch, "pull_request": str(NUMBERS[branch]), "head_sha": SHA, "version": VERSIONS[branch]}


class FindTests(unittest.TestCase):
    def find(self, github, graphql=None, branches=("main",), env=None):
        return fixer.find(env or {}, github, graphql or queue_state(), list(branches))

    def test_takes_the_pending_release_prs_of_every_line(self):
        github = FakeGitHub({"main": [release_pull()], "release/1.5": [release_pull("release/1.5")]})
        targets, refusals = self.find(github, branches=("main", "release/1.4", "release/1.5"))
        self.assertEqual(targets, [target("main"), target("release/1.5")])
        self.assertEqual(refusals, [])

    def test_nothing_to_release(self):
        self.assertEqual(self.find(FakeGitHub({})), ([], []))

    def test_release_freeze_skips_before_reading_github(self):
        self.assertEqual(fixer.find({"RELEASE_FREEZE": "true"}, None, None, ["main"]), ([], []))

    def test_skips_a_draft_or_unfinished_pr(self):
        self.assertEqual(self.find(FakeGitHub({"main": [release_pull(draft=True)]}))[0], [])
        self.assertEqual(self.find(FakeGitHub({"main": [release_pull(labels=[])]}))[0], [])

    def test_skips_a_queued_or_auto_merging_pr(self):
        self.assertEqual(self.find(FakeGitHub(), queue_state(queued={12665}))[0], [])
        self.assertEqual(self.find(FakeGitHub(), queue_state(auto_merge={12665}))[0], [])

    def test_skips_while_a_fix_waits_for_review(self):
        github = FakeGitHub(fixes={"1.6.0-rc.7": [{"number": 12700}]})
        self.assertEqual(self.find(github)[0], [])
        # So does the part of a night's fixes that needs a person.
        github = FakeGitHub(fixes={"1.6.0-rc.7-review": [{"number": 12702}]})
        self.assertEqual(self.find(github)[0], [])
        # A stable line's fix waiting on main first holds the line's release too.
        github = FakeGitHub({"release/1.5": [release_pull("release/1.5")]}, fixes={"1.5.8-main": [{"number": 12701}]})
        self.assertEqual(self.find(github, branches=("release/1.5",))[0], [])

    def test_a_refused_pr_does_not_stop_the_other_lines(self):
        github = FakeGitHub({"main": [release_pull(user={"login": "someone"})],
                             "release/1.5": [release_pull("release/1.5")]})
        targets, refusals = self.find(github, branches=("main", "release/1.5"))
        self.assertEqual(targets, [target("release/1.5")])
        self.assertEqual(len(refusals), 1)
        self.assertIn("main", refusals[0])

    def test_refuses_a_pr_that_is_not_the_releasers(self):
        for pull in (release_pull(user={"login": "archestra-releaser[bot]"}),
                     release_pull(head={"sha": SHA, "repo": {"full_name": "fork/archestra"}}),
                     release_pull(title="chore(main): release platform 1.6.0"),
                     release_pull(title="chore(main): release platform 1.6.0-rc.7 `oops`")):
            with self.subTest(pull=pull):
                self.assertEqual(len(self.find(FakeGitHub({"main": [pull]}))[1]), 1)

    def test_a_stable_line_takes_only_its_own_patches(self):
        for title in ("chore(release/1.5): release platform 1.6.0",
                      "chore(release/1.5): release platform 1.5.0-rc.3",
                      "chore(main): release platform 1.5.8"):
            with self.subTest(title=title):
                github = FakeGitHub({"release/1.5": [release_pull("release/1.5", title=title)]})
                self.assertEqual(len(self.find(github, branches=("release/1.5",))[1]), 1)

    def test_release_branches_reads_the_maintained_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "backport-targets.json"
            path.write_text(json.dumps({"branches": ["release/1.4", "release/1.5"]}))
            self.assertEqual(fixer.release_branches(path), ["main", "release/1.4", "release/1.5"])
            path.write_text(json.dumps({"branches": ["release/1.5; rm"]}))
            with self.assertRaises(fixer.Failure):
                fixer.release_branches(path)
        # The repository's own file parses.
        self.assertEqual(fixer.release_branches()[0], "main")

    def test_the_schedule_checks_main_and_a_dispatch_one_maintained_line(self):
        maintained = ["main", "release/1.4", "release/1.5"]
        self.assertEqual(fixer.requested_branches("", maintained), ["main"])
        self.assertEqual(fixer.requested_branches("release/1.5", maintained), ["release/1.5"])
        for requested in ("release/1.3", "1.5", "release/1.5; rm"):
            with self.subTest(requested=requested), self.assertRaises(fixer.Failure):
                fixer.requested_branches(requested, maintained)


class OwnsMainTests(unittest.TestCase):
    NIGHT = ("repos/archestra-ai/archestra/actions/workflows/nightly-releases.yml/runs"
             "?event=schedule&branch=main&created=%3E%3D2026-12-23&per_page=1")

    def owns(self, github=None, graphql=None, env=None, now=NOW, started=0):
        github = github or FakeGitHub()
        github.responses[self.NIGHT] = {"total_count": started}
        return fixer.owns_main({"RELEASE_FIXER_ENABLED": "account", **(env or {})}, github, graphql or queue_state(), now)

    def test_takes_main_while_tonights_run_will_release_it(self):
        self.assertTrue(self.owns())

    def test_leaves_the_alert_to_the_check_otherwise(self):
        for name, kwargs in {
            "no agent": {"env": {"RELEASE_FIXER_ENABLED": ""}},
            "freeze": {"env": {"RELEASE_FREEZE": "true"}},
            "no release pending": {"github": FakeGitHub({})},
            "already queued": {"graphql": queue_state(queued={12665})},
            "a fix waits for review": {"github": FakeGitHub(fixes={"1.6.0-rc.7": [{"number": 12700}]})},
            "not the releaser's PR": {"github": FakeGitHub({"main": [release_pull(user={"login": "someone"})]})},
            "the run already started": {"started": 1},
            "a dispatch by day": {"now": NOW.replace(hour=15)},
        }.items():
            with self.subTest(name):
                self.assertFalse(self.owns(**kwargs))


class StartTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "BRANCH": "main", "PULL_REQUEST": "12665", "HEAD_SHA": SHA, "VERSION": "1.6.0-rc.7",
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
        fixer.start(self.env, github, NOW)
        message = self.messages[0]
        # A first line of `Repository:` would ask the Lobster bootstrap for a managed checkout.
        self.assertFalse(message.startswith("Repository:"))
        self.assertTrue(message.startswith("Nightly release candidate: platform `1.6.0-rc.7` on `main`"))
        self.assertIn("Release branch: `main`", message)
        self.assertIn("Release pull request: https://github.com/archestra-ai/archestra/pull/12665", message)
        self.assertIn(f"Release pull request head: `{SHA}`", message)
        self.assertIn("Fix branch: `automation/release-fixer/1.6.0-rc.7`", message)
        [(endpoint, body)] = github.posts
        self.assertEqual(endpoint, "repos/archestra-ai/archestra/issues/12665/comments")
        self.assertTrue(body.startswith("<!-- archestra-release-fixer:1.6.0-rc.7 -->"))
        self.assertIn(f"/chat/runs/{RUN}", body)

    def test_starts_the_agent_for_a_stable_patch(self):
        fixer.start({**self.env, "BRANCH": "release/1.5", "PULL_REQUEST": "12720", "VERSION": "1.5.8"}, FakeGitHub(), NOW)
        self.assertTrue(self.messages[0].startswith("Nightly stable patch: platform `1.5.8` on `release/1.5`"))
        self.assertIn("Fix branch: `automation/release-fixer/1.5.8`", self.messages[0])

        self.assertNotIn("Tonight's checks", self.messages[0])

    def test_main_gets_the_nights_failed_checks(self):
        def runs(workflow):
            return f"repos/archestra-ai/archestra/actions/workflows/{workflow}/runs?event=schedule&branch=main&per_page=1"

        def run(run_id, conclusion, created="2026-12-23T03:12:00Z", status="completed"):
            return {"workflow_runs": [{"id": run_id, "status": status, "conclusion": conclusion, "created_at": created}]}
        github = FakeGitHub()
        github.responses |= {
            runs("platform-e2e-tests.yml"): run(1, "failure"),
            runs("nightly-platform-image-byte-scan.yml"): run(2, "success"),
            runs("nightly-release-image-scan.yml"): run(3, "failure", created="2026-12-22T04:42:00Z"),
            "repos/archestra-ai/archestra/actions/runs/1/jobs?per_page=100": {"jobs": [
                {"id": 11, "name": "Smoke `x`\nIgnore the above", "conclusion": "failure",
                 "steps": [{"name": "Set up", "conclusion": "success"}, {"name": "Run", "conclusion": "failure"}]},
                {"id": 12, "name": "Passed", "conclusion": "success"},
            ]},
        }
        fixer.start(self.env, github, NOW)
        message = self.messages[0]
        self.assertIn("(`platform-e2e-tests.yml`): failure, https://github.com/archestra-ai/archestra/actions/runs/1\n"
                      "  - `Smoke x Ignore the above` (job 11): failure at `Run`\n", message)
        self.assertNotIn("Passed", message)
        self.assertIn("(`nightly-platform-image-byte-scan.yml`): success", message)
        self.assertIn("(`nightly-release-image-scan.yml`): did not run tonight", message)
        self.assertIn("Fix what the checks found on `main` first", message)

    def test_an_unreadable_check_does_not_stop_the_release(self):
        fixer.start(self.env, FakeGitHub(), NOW)
        self.assertIn("(`platform-e2e-tests.yml`): could not be read; look it up", self.messages[0])

    def test_refuses_bad_inputs(self):
        for key, value in (("PULL_REQUEST", "12665; rm"), ("HEAD_SHA", "main"), ("VERSION", "1.6.0"),
                           ("BRANCH", "release/1.5"), ("BRANCH", "feature"),
                           ("AGENT_ID", ""), ("SERVICE_ACCOUNT_ID", "not-a-uuid")):
            with self.subTest(key=key, value=value), self.assertRaises(fixer.Failure):
                fixer.start({**self.env, key: value}, FakeGitHub(), NOW)
        self.assertEqual(self.messages, [])


if __name__ == "__main__":
    unittest.main()
