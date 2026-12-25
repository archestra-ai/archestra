import copy
from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location("docs_refresh", Path(__file__).with_name("docs_refresh.py"))
docs_refresh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(docs_refresh)

REPOSITORY = "archestra-ai/archestra"
RUN = "https://github.com/archestra-ai/archestra/actions/runs/123"
CHANNEL = "C0123456789"
TS = "1796142165.769789"


def pull(number=7, base="main", state="OPEN", body="Summary.", **extra):
    return {
        "number": number, "url": f"https://github.com/{REPOSITORY}/pull/{number}", "state": state, "body": body,
        "baseRefName": base, "headRefOid": "a" * 40, "mergeQueueEntry": None,
        "timelineItems": {"totalCount": 3, "filteredCount": 0, "nodes": []},
        "commits": {"nodes": [{"commit": {"statusCheckRollup": {"contexts": {"nodes": []}}}}]},
        **extra,
    }


def checks(*results):
    nodes = [{"name": name, "conclusion": result} for name, result in results]
    return {"nodes": [{"commit": {"statusCheckRollup": {"contexts": {"nodes": nodes}}}}]}


class World:
    """GitHub and Slack as the script sees them."""

    def __init__(self, *pulls):
        self.pulls = {p["number"]: p for p in pulls}
        self.calls = []

    def load(self, repository, number):
        return copy.deepcopy(self.pulls[number])

    def save(self, repository, number, body):
        self.pulls[number]["body"] = body

    def post(self, method, token, **fields):
        self.calls.append((method, fields))
        return {"ok": True, "ts": TS}

    def run(self, command, *args, **kwargs):
        return command(*args, **kwargs, post=self.post, load=self.load, save=self.save)

    def texts(self, method):
        return [fields["text"] for name, fields in self.calls if name == method]


class MarkerTest(unittest.TestCase):
    def test_a_marker_round_trips_and_replaces_the_previous_one(self):
        marker = {"channel": CHANNEL, "ts": TS, "run": RUN, "static": ["• `release/1.5`: nothing changed"], "alerted": []}
        body = docs_refresh.write_marker("Summary.\n", marker)
        self.assertEqual(docs_refresh.read_marker(body), marker)
        again = docs_refresh.write_marker(body, {**marker, "alerted": ["closed"]})
        self.assertEqual(again.count("<!-- docs-refresh:"), 1)
        self.assertTrue(again.startswith("Summary.\n\n<!-- docs-refresh:"))
        self.assertEqual(docs_refresh.read_marker(again)["alerted"], ["closed"])

    def test_missing_malformed_or_foreign_markers_are_ignored(self):
        for body in [
            None, "", "Summary.", "<!-- docs-refresh: not json -->", "<!-- docs-refresh: [] -->",
            f'<!-- docs-refresh: {{"channel":"general","ts":"{TS}","run":"{RUN}"}} -->',
            f'<!-- docs-refresh: {{"channel":"{CHANNEL}","ts":"1","run":"{RUN}"}} -->',
            f'<!-- docs-refresh: {{"channel":"{CHANNEL}","ts":"{TS}","run":"https://example.com/x"}} -->',
            f'<!-- docs-refresh: {{"channel":"{CHANNEL}","ts":"{TS}","run":"{RUN}"}} -->\nmore text',
        ]:
            self.assertIsNone(docs_refresh.read_marker(body), body)

    def test_a_marker_cannot_close_its_own_comment(self):
        with self.assertRaises(docs_refresh.Failure):
            docs_refresh.write_marker("Summary.", {"static": ["--> injected"]})


class DescribeTest(unittest.TestCase):
    def line(self, **extra):
        return docs_refresh.describe(pull(**extra))

    def test_each_state_has_its_line_and_only_failures_are_reported(self):
        link = f"`main`: <https://github.com/{REPOSITORY}/pull/7|#7>"
        self.assertEqual(self.line(), (f"• {link} open, auto-merge waiting on checks :hourglass_flowing_sand:", []))
        self.assertEqual(self.line(state="MERGED"), (f"• {link} merged :white_check_mark:", []))
        self.assertEqual(self.line(mergeQueueEntry={"state": "AWAITING_CHECKS"}),
                         (f"• {link} in the merge queue :hourglass_flowing_sand:", []))
        line, alerts = self.line(state="CLOSED")
        self.assertEqual(line, f"• {link} closed without merging :x:")
        self.assertEqual([key for key, _ in alerts], ["closed"])

    def test_failing_checks_are_named_once_and_keyed_by_the_head_commit(self):
        line, alerts = self.line(commits=checks(("Docs Link Check", "FAILURE"), ("Docs Link Check", "FAILURE"),
                                                ("PR Title Linter", "SUCCESS"), ("CI Script Tests", "TIMED_OUT")))
        self.assertIn("failing: Docs Link Check, CI Script Tests :x:", line)
        self.assertEqual([key for key, _ in alerts], ["failing:" + "a" * 40])

    def test_more_than_five_failing_checks_are_counted_not_listed(self):
        line, _ = self.line(commits=checks(*[(f"Check {n}", "FAILURE") for n in range(8)]))
        self.assertIn("Check 0, Check 1, Check 2, Check 3, Check 4 and 3 more", line)

    def test_a_check_name_that_could_carry_markup_is_left_out(self):
        line, alerts = self.line(commits=checks(("<!channel> <https://example.com|x>", "FAILURE")))
        self.assertIn("open, auto-merge waiting on checks", line)
        self.assertEqual(alerts, [])

    def test_a_removal_from_the_queue_is_reported_once_per_removal(self):
        removed = {"totalCount": 9, "filteredCount": 2, "nodes": [{"reason": "FAILED_CHECKS"}]}
        line, alerts = self.line(timelineItems=removed)
        self.assertIn("removed from the merge queue (failed checks) :x:", line)
        self.assertEqual([key for key, _ in alerts], ["removed:2"])
        # Back in the queue, or merged, it is no longer a failure.
        self.assertEqual(self.line(timelineItems=removed, mergeQueueEntry={"state": "QUEUED"})[1], [])
        self.assertEqual(self.line(timelineItems=removed, state="MERGED")[1], [])


class AnnounceTest(unittest.TestCase):
    def test_one_message_covers_every_branch_and_each_pull_request_remembers_it(self):
        world = World(pull(7), pull(8, base="release/1.5"))
        targets = [
            {"base": "main", "outcome": "opened", "pr": 7},
            {"base": "release/1.5", "outcome": "opened", "pr": 8},
            {"base": "release/1.6", "outcome": "unchanged"},
        ]
        ts = world.run(docs_refresh.announce, targets, RUN, "token", CHANNEL, REPOSITORY)
        self.assertEqual(ts, TS)
        [message] = world.texts("chat.postMessage")
        self.assertEqual(message.split("\n"), [
            f":camera_with_flash: *Weekly docs refresh* (<{RUN}|workflow run>)",
            f"• `main`: <https://github.com/{REPOSITORY}/pull/7|#7> open, auto-merge waiting on checks :hourglass_flowing_sand:",
            f"• `release/1.5`: <https://github.com/{REPOSITORY}/pull/8|#8> open, auto-merge waiting on checks :hourglass_flowing_sand:",
            "• `release/1.6`: nothing changed",
        ])
        for number in (7, 8):
            marker = docs_refresh.read_marker(world.pulls[number]["body"])
            self.assertEqual((marker["channel"], marker["ts"], marker["run"]), (CHANNEL, TS, RUN))
            self.assertEqual(marker["static"], ["• `release/1.6`: nothing changed"])
            self.assertTrue(world.pulls[number]["body"].startswith("Summary.\n\n"))

    def test_a_rerun_for_the_same_pull_request_rewrites_its_message(self):
        world = World(pull(7))
        targets = [{"base": "main", "outcome": "opened", "pr": 7}]
        world.run(docs_refresh.announce, targets, RUN, "token", CHANNEL, REPOSITORY)
        marker = docs_refresh.read_marker(world.pulls[7]["body"])
        world.pulls[7]["body"] = docs_refresh.write_marker(world.pulls[7]["body"], {**marker, "alerted": ["failing:" + "a" * 40]})
        world.calls.clear()
        rerun = "https://github.com/archestra-ai/archestra/actions/runs/456"
        self.assertEqual(world.run(docs_refresh.announce, targets, rerun, "token", CHANNEL, REPOSITORY), TS)
        [(method, fields)] = world.calls
        self.assertEqual((method, fields["ts"]), ("chat.update", TS))
        self.assertIn(f"<{rerun}|workflow run>", fields["text"])
        marker = docs_refresh.read_marker(world.pulls[7]["body"])
        self.assertEqual((marker["ts"], marker["run"], marker["alerted"]), (TS, rerun, ["failing:" + "a" * 40]))
        self.assertEqual(world.pulls[7]["body"].count("<!-- docs-refresh:"), 1)

    def test_a_failed_branch_is_named_in_the_message_and_in_its_thread(self):
        world = World()
        failures = [{"name": "Capture screenshots (main)", "url": RUN + "/job/9"}]
        world.run(docs_refresh.announce, [{"base": "main", "outcome": "failed", "failures": failures}], RUN, "token",
                  CHANNEL, REPOSITORY)
        message, reply = world.texts("chat.postMessage")
        self.assertIn(f"• `main`: <{RUN}/job/9|Capture screenshots (main)> failed, no pull request :x:", message)
        self.assertEqual(reply, f"`main`: <{RUN}/job/9|Capture screenshots (main)> failed, no pull request :x:")
        self.assertEqual(world.calls[1][1]["thread_ts"], TS)

    def test_unexpected_branches_run_urls_and_channels_are_refused(self):
        for targets, run, channel in [
            ([{"base": "main` <!channel>", "outcome": "unchanged"}], RUN, CHANNEL),
            ([], "https://example.com/actions/runs/1", CHANNEL),
            ([], RUN, "#alerts"),
        ]:
            with self.assertRaises(docs_refresh.Failure):
                World().run(docs_refresh.announce, targets, run, "token", channel, REPOSITORY)


class SyncTest(unittest.TestCase):
    def announced(self, *pulls):
        world = World(*pulls)
        targets = [{"base": p["baseRefName"], "outcome": "opened", "pr": p["number"]} for p in pulls]
        world.run(docs_refresh.announce, targets, RUN, "token", CHANNEL, REPOSITORY)
        world.calls.clear()
        return world

    def sync(self, world):
        world.calls.clear()
        return world.run(docs_refresh.sync, sorted(world.pulls), "token", REPOSITORY)

    def test_nothing_is_sent_while_nothing_changed(self):
        world = self.announced(pull(7))
        self.assertEqual(self.sync(world), 1)
        self.assertEqual(world.calls, [])

    def test_a_merge_rewrites_the_message_once(self):
        world = self.announced(pull(7), pull(8, base="release/1.5"))
        world.pulls[7]["state"] = "MERGED"
        self.sync(world)
        [(method, fields)] = world.calls
        self.assertEqual((method, fields["channel"], fields["ts"]), ("chat.update", CHANNEL, TS))
        self.assertIn("#7> merged :white_check_mark:", fields["text"])
        self.assertIn("#8> open, auto-merge waiting on checks", fields["text"])
        self.sync(world)
        self.assertEqual(world.calls, [])

    def test_a_failure_is_replied_once_and_a_new_head_reports_again(self):
        world = self.announced(pull(7))
        world.pulls[7]["commits"] = checks(("Docs Link Check", "FAILURE"))
        self.sync(world)
        self.assertEqual([method for method, _ in world.calls], ["chat.update", "chat.postMessage"])
        self.assertEqual(world.calls[1][1]["thread_ts"], TS)
        self.assertIn("has failing checks: Docs Link Check.", world.calls[1][1]["text"])
        self.sync(world)
        self.assertEqual(world.calls, [])
        world.pulls[7]["headRefOid"] = "b" * 40
        self.sync(world)
        self.assertEqual([method for method, _ in world.calls], ["chat.postMessage"])

    def test_pull_requests_without_a_marker_are_left_alone(self):
        world = World(pull(7))
        self.assertEqual(self.sync(world), 0)
        self.assertEqual(world.calls, [])
        self.assertEqual(world.pulls[7]["body"], "Summary.")


class RecentTest(unittest.TestCase):
    NOW = datetime(2026, 12, 7, 12, tzinfo=timezone.utc)

    def listed(self, **extra):
        return {
            "number": 7, "state": "open", "updated_at": "2026-12-07T06:30:00Z",
            "user": {"login": "archestra-automation-bot[bot]"},
            "head": {"ref": "automation/docs-refresh/main", "repo": {"full_name": REPOSITORY}},
            **extra,
        }

    def test_open_and_recently_changed_refresh_pull_requests_are_selected(self):
        old = self.listed(number=8, state="closed", updated_at="2026-12-01T06:30:00Z")
        closed = self.listed(number=9, state="closed", updated_at="2026-12-06T06:30:00Z",
                             head={"ref": "automation/docs-refresh/release/1.5", "repo": {"full_name": REPOSITORY}})
        self.assertEqual(docs_refresh.recent([self.listed(), old, closed], REPOSITORY, self.NOW), [7, 9])

    def test_other_authors_branches_and_forks_are_never_selected(self):
        for pull_request in [
            self.listed(user={"login": "contributor"}),
            self.listed(head={"ref": "automation/docs-refresh/main", "repo": {"full_name": "fork/archestra"}}),
            self.listed(head={"ref": "automation/docs-refresh/feature", "repo": {"full_name": REPOSITORY}}),
            self.listed(head={"ref": "automation/client-versions", "repo": {"full_name": REPOSITORY}}),
            self.listed(head={"ref": "automation/docs-refresh/main", "repo": None}),
        ]:
            self.assertEqual(docs_refresh.recent([pull_request], REPOSITORY, self.NOW), [])


if __name__ == "__main__":
    unittest.main()
