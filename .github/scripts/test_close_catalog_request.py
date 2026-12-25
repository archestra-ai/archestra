"""Run close-catalog-request.py with a stand-in gh that records its arguments."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("close-catalog-request.py")

OPEN_ISSUE = {"number": 12161, "state": "open", "user": {"login": "someone", "type": "User"}}
CLOSE = ["issue", "close", "12161", "--repo", "archestra-ai/archestra", "--reason", "not planned"]


class CloseCatalogRequestTest(unittest.TestCase):
    def run_script(self, issue=OPEN_ISSUE, answer=None, **overrides):
        directory = Path(tempfile.mkdtemp())
        calls = directory / "gh-calls"
        (directory / "issue.json").write_text(json.dumps(issue) if answer is None else answer)
        gh = directory / "gh"
        # `gh api` prints the issue; every call is recorded, one line each.
        gh.write_text(
            "#!/bin/sh\n"
            f'{{ printf "%s\\t" "$@"; echo; }} >> "{calls}"\n'
            f'if [ "$1" = api ]; then cat "{directory}/issue.json"; exit "${{GH_API_EXIT:-0}}"; fi\n'
            'exit "${GH_CLOSE_EXIT:-0}"\n'
        )
        gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
        output = directory / "output"
        summary = directory / "summary.md"
        env = {
            "PATH": f"{directory}{os.pathsep}{os.environ['PATH']}",
            "ISSUE_NUMBER": "12161",
            "GITHUB_REPOSITORY": "archestra-ai/archestra",
            "GITHUB_OUTPUT": str(output),
            "GITHUB_STEP_SUMMARY": str(summary),
            **overrides,
        }
        result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, timeout=60)
        read = lambda path: path.read_text() if path.exists() else ""
        return result, [line.rstrip("\t").split("\t") for line in read(calls).splitlines()], read(output), read(summary)

    def test_closes_an_open_issue_as_not_planned_without_a_comment(self):
        result, calls, output, summary = self.run_script()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls, [["api", "repos/archestra-ai/archestra/issues/12161"], CLOSE])
        self.assertEqual(output, "closed=true\n")
        self.assertIn("Closed [#12161]", summary)

    def test_leaves_what_is_not_an_open_issue_a_person_opened(self):
        cases = {
            "it is a pull request": {**OPEN_ISSUE, "pull_request": {"url": "x"}},
            "it is not open": {**OPEN_ISSUE, "state": "closed"},
            "a bot opened it": {**OPEN_ISSUE, "user": {"login": "renovate[bot]", "type": "Bot"}},
        }
        for reason, issue in cases.items():
            with self.subTest(reason=reason):
                result, calls, output, summary = self.run_script(issue)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(calls, [["api", "repos/archestra-ai/archestra/issues/12161"]])
                self.assertEqual(output, "closed=false\n")
                self.assertIn(reason, summary)

    def test_fails_without_closing_when_the_issue_cannot_be_read(self):
        for overrides in [{"GH_API_EXIT": "1"}, {"answer": "not json"}, {"answer": "[]"}]:
            with self.subTest(overrides=overrides):
                answer = overrides.pop("answer", None)
                result, calls, output, summary = self.run_script(answer=answer, **overrides)
                self.assertEqual(result.returncode, 1)
                self.assertIn("::error::", result.stdout)
                self.assertEqual(len(calls), 1)
                self.assertEqual(output, "")
                self.assertEqual(summary, "")

    def test_fails_without_writing_closed_when_the_close_fails(self):
        result, _, output, summary = self.run_script(GH_CLOSE_EXIT="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn("gh issue failed", result.stdout)
        self.assertEqual(output, "")
        self.assertEqual(summary, "")

    def test_rejects_anything_but_an_issue_number_before_gh(self):
        for number in ["", "0", "#12161", "12161\nmore", "-1", "12161/comments", "../pulls/1"]:
            with self.subTest(number=number):
                result, calls, output, _ = self.run_script(ISSUE_NUMBER=number)
                self.assertEqual(result.returncode, 1)
                self.assertIn("is not an issue number", result.stdout)
                self.assertEqual(calls, [])
                self.assertEqual(output, "")


if __name__ == "__main__":
    unittest.main()
