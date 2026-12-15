#!/usr/bin/env python3
"""Close a new issue that asks to add an MCP server to the catalog.

issue-triage.yml runs this when an issue is opened, before the Issue Triage
agent starts. Archestra does not take catalog submissions through issues, so a
request is closed as not planned, without a comment, and the agent is not
started for it.

Only the title is matched, against a few narrow patterns, so a bug report or a
feature request about MCP servers or the catalog stays open. A request the
patterns miss still reaches the agent, which posts nothing for it and has it
closed by close-catalog-request.yml.

The title is data: it reaches this script through the environment, is matched
and never run or written into a command line.

Environment: ISSUE_NUMBER, ISSUE_TITLE, GITHUB_REPOSITORY, GH_TOKEN
(`issues: write`), and GITHUB_OUTPUT and GITHUB_STEP_SUMMARY when run in a
job. Writes `closed=true` or `closed=false` to GITHUB_OUTPUT.
"""

import os
import re
import subprocess
import sys

ISSUE_NUMBER = re.compile(r"[1-9][0-9]{0,8}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")

# Each pattern is anchored at the start of the title. Together they match how
# people title these requests: "[MCP Catalog] Add X" (the old issue template),
# "MCP Catalog: add X", "Add MCP server: X" and "Add X MCP server to the
# catalog". "[MCP Catalog] Issue with X", "MCP catalog: update X" and "Add
# sorting to the MCP catalog" do not match.
CATALOG_REQUEST = re.compile(
    r"^\s*(?:"
    r"\[\s*mcp[ -]?catalog\s*\]\s*:?\s*(?:add|request|new|submit)\b"
    r"|mcp[ -]?catalog\s*:\s*(?:add|request|new|submit)\b"
    r"|(?:add|request|submit)\s+(?:an?\s+|new\s+)*(?:remote\s+|hosted\s+)?mcp[ -]server\s*:"
    r"|add\b.*\bmcp\b.*\bto\s+(?:the\s+|your\s+|our\s+)?(?:archestra\s+|mcp\s+)*catalog(?:ue)?\s*$"
    r")",
    re.IGNORECASE,
)


class Failure(Exception):
    pass


def is_catalog_request(title):
    return bool(CATALOG_REQUEST.search(title))


def main(env):
    number = env.get("ISSUE_NUMBER", "")
    repository = env.get("GITHUB_REPOSITORY", "")
    if not ISSUE_NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not an issue number.")
    if not REPOSITORY.fullmatch(repository):
        raise Failure(f"{repository!r} is not a repository.")

    closed = is_catalog_request(env.get("ISSUE_TITLE", ""))
    if closed:
        subprocess.run(
            ["gh", "issue", "close", number, "--repo", repository, "--reason", "not planned"],
            check=True,
        )
        print(f"Closed #{number} as not planned: it asks to add an MCP server to the catalog.")
        if env.get("GITHUB_STEP_SUMMARY"):
            with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
                summary.write(
                    f"Closed [#{number}](https://github.com/{repository}/issues/{number}) as not planned: "
                    "it asks to add an MCP server to the catalog. Issue Triage was not started.\n"
                )
    else:
        print(f"#{number} is not an MCP catalog request.")

    if env.get("GITHUB_OUTPUT"):
        with open(env["GITHUB_OUTPUT"], "a") as output:
            output.write(f"closed={'true' if closed else 'false'}\n")


if __name__ == "__main__":
    try:
        main(os.environ)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
    except subprocess.CalledProcessError as error:
        print(f"::error::gh issue close failed with exit code {error.returncode}.")
        sys.exit(1)
