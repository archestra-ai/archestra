"""Run issue-catalog-request.py with a stand-in gh that records its arguments."""

import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("issue-catalog-request.py")

# Titles of real requests in archestra-ai/archestra.
REQUESTS = [
    "[MCP Catalog] Add ShopSavvy",
    "[MCP Catalog] Add",
    "[MCP Catalog] Add caido-mcp, wakatime-mcp, shopnex-mcp, trefle-mcp, blender-mcp-suite",
    "[MCP Catalog] Add Sports Odds API (BetRivers, Unibet & 22 more books)",
    "MCP Catalog: add CallMeMCP (remote server https://callmemcp.com/mcp)",
    "Add MCP server: Z-API Omni (remote, https://mcp.omni.z-api.io/mcp)",
    "Add MCP server: CheapCarRent Search",
    "Add RankJet remote MCP server to the MCP catalog",
    "Add CodeRabbit hosted MCP to the catalog",
]

# Titles of real issues that are not requests and must stay open.
NOT_REQUESTS = [
    "[MCP Catalog] Issue with upstash__context7",
    "[MCP Catalog] Make WhatsApp MCP to work in Archestra",
    "MCP catalog: update himalayas-app__himalayas-mcp (/sse retired, now /mcp with OAuth)",
    "Model catalogue: expose supported reasoning-effort levels, output limit and endpoints for all providers",
    "Gemini on Vertex AI: multi-region locations (`eu`, `us`) not supported — wrong endpoint host and Gemini 3+ hidden from the model catalog",
    "Refresh tools fails with 401 invalid_token for OAuth MCP servers once the access token expires; reload never refreshes the token",
    "Add ability to connect mcp server org-wide",
    "Support custom static auth header injection for remote MCP catalog entries",
    "Workflow to request adding MCP servers to \"internal/approved registry\"",
    "bug with adding remote MCP server to registry",
    "Add sorting to the MCP catalog",
    "[LLM Provider] Add VLLM",
]


class IssueCatalogRequestTest(unittest.TestCase):
    def run_script(self, title, **overrides):
        directory = Path(tempfile.mkdtemp())
        calls = directory / "gh-calls"
        gh = directory / "gh"
        gh.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{calls}"\nexit "${{GH_EXIT:-0}}"\n')
        gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
        output = directory / "output"
        summary = directory / "summary.md"
        env = {
            "PATH": f"{directory}{os.pathsep}{os.environ['PATH']}",
            "ISSUE_NUMBER": "11561",
            "ISSUE_TITLE": title,
            "GITHUB_REPOSITORY": "archestra-ai/archestra",
            "GITHUB_OUTPUT": str(output),
            "GITHUB_STEP_SUMMARY": str(summary),
            **overrides,
        }
        result = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, timeout=60)
        read = lambda path: path.read_text() if path.exists() else ""
        return result, read(calls).splitlines(), read(output), read(summary)

    def test_closes_a_request_as_not_planned_without_a_comment(self):
        for title in REQUESTS:
            with self.subTest(title=title):
                result, calls, output, summary = self.run_script(title)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(
                    calls,
                    ["issue", "close", "11561", "--repo", "archestra-ai/archestra", "--reason", "not planned"],
                )
                self.assertEqual(output, "closed=true\n")
                self.assertIn("Issue Triage was not started", summary)

    def test_leaves_other_issues_open(self):
        for title in NOT_REQUESTS:
            with self.subTest(title=title):
                result, calls, output, summary = self.run_script(title)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(calls, [])
                self.assertEqual(output, "closed=false\n")
                self.assertEqual(summary, "")

    def test_never_runs_the_title(self):
        result, calls, output, _ = self.run_script('Add MCP server: $(exit 7) `exit 7`; "x"')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls[:3], ["issue", "close", "11561"])
        self.assertEqual(output, "closed=true\n")

    def test_fails_without_writing_closed_when_gh_fails(self):
        result, _, output, summary = self.run_script(REQUESTS[0], GH_EXIT="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn("gh issue close failed", result.stdout)
        self.assertEqual(output, "")
        self.assertEqual(summary, "")

    def test_rejects_anything_but_an_issue_number_before_gh(self):
        for number in ["", "0", "#11561", "11561\nmore", "-1"]:
            with self.subTest(number=number):
                result, calls, output, _ = self.run_script(REQUESTS[0], ISSUE_NUMBER=number)
                self.assertEqual(result.returncode, 1)
                self.assertIn("is not an issue number", result.stdout)
                self.assertEqual(calls, [])
                self.assertEqual(output, "")


if __name__ == "__main__":
    unittest.main()
