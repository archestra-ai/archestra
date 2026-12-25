#!/usr/bin/env python3
"""Close one issue that asks to add an MCP server to the catalog.

close-catalog-request.yml runs this when it is dispatched with an issue's
number. Archestra does not take catalog submissions through issues, so the
request is closed as not planned, without a comment.

issue-triage.yml closes most of these by title (issue-catalog-request.py). The
Issue Triage agent dispatches this workflow for a request that match missed:
the agent can read issues and cannot write to them, and this is the one change
it can ask for. Whoever dispatches it supplies a number and nothing else.

Nothing is closed when the number is a pull request, when the issue is already
closed, or when a bot opened it. The issue's text is never read.

Environment: ISSUE_NUMBER, GITHUB_REPOSITORY, GH_TOKEN (`issues: write`), and
GITHUB_OUTPUT and GITHUB_STEP_SUMMARY when run in a job. Writes `closed=true`
or `closed=false` to GITHUB_OUTPUT.
"""

import json
import os
import re
import subprocess
import sys

ISSUE_NUMBER = re.compile(r"[1-9][0-9]{0,8}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")


class Failure(Exception):
    pass


def why_not(issue):
    """The reason this issue is left alone, or None when it may be closed."""
    if "pull_request" in issue:
        return "it is a pull request"
    if issue.get("state") != "open":
        return "it is not open"
    if (issue.get("user") or {}).get("type") == "Bot":
        return "a bot opened it"
    return None


def main(env):
    number = env.get("ISSUE_NUMBER", "")
    repository = env.get("GITHUB_REPOSITORY", "")
    if not ISSUE_NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not an issue number.")
    if not REPOSITORY.fullmatch(repository):
        raise Failure(f"{repository!r} is not a repository.")

    read = subprocess.run(
        ["gh", "api", f"repos/{repository}/issues/{number}"], check=True, capture_output=True, text=True
    )
    try:
        issue = json.loads(read.stdout)
    except json.JSONDecodeError as error:
        raise Failure(f"GitHub's answer for #{number} is not JSON.") from error
    if not isinstance(issue, dict):
        raise Failure(f"GitHub's answer for #{number} is not an issue.")

    reason = why_not(issue)
    link = f"[#{number}](https://github.com/{repository}/issues/{number})"
    if reason is None:
        subprocess.run(
            ["gh", "issue", "close", number, "--repo", repository, "--reason", "not planned"],
            check=True,
        )
        print(f"Closed #{number} as not planned: it asks to add an MCP server to the catalog.")
        line = f"Closed {link} as not planned: it asks to add an MCP server to the catalog.\n"
    else:
        print(f"Left #{number} as it is: {reason}.")
        line = f"Left {link} as it is: {reason}.\n"

    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(line)
    if env.get("GITHUB_OUTPUT"):
        with open(env["GITHUB_OUTPUT"], "a") as output:
            output.write(f"closed={'true' if reason is None else 'false'}\n")


if __name__ == "__main__":
    try:
        main(os.environ)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
    except subprocess.CalledProcessError as error:
        print(f"::error::gh {error.cmd[1]} failed with exit code {error.returncode}.")
        sys.exit(1)
