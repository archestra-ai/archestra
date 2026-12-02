#!/usr/bin/env python3
"""Start the Issue Triage agent on staging for one issue.

issue-triage.yml runs this when an issue is opened. The agent
(archestra-ai/infra, archestra/automation/issue-triage.tf) reads the issue,
decides whether it is a bug that main or the most recent stable line has,
posts its verdict to #approvals, and hands a confirmed bug to the Issue Fixer
agent, which opens the pull request. Neither merges.

Only the issue's number reaches the agent: anyone can open an issue, so its
title and body are never written into the agent's message.

The job holds no Archestra API key (archestra_agent_run.py). It does not wait:
the agent reports in #approvals.

Environment: ISSUE_NUMBER, BASE_URL (the API), PUBLIC_URL (the token audience
and the link to the run), SERVICE_ACCOUNT_ID, AGENT_ID, and the runner's
ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN
(`id-token: write`).
"""

import os
import re
import sys

from archestra_agent_run import UUID, Failure, start_run

REPOSITORY = "archestra-ai/archestra"
ISSUE_NUMBER = re.compile(r"[1-9][0-9]{0,8}")


def main(env):
    number = env.get("ISSUE_NUMBER", "")
    if not ISSUE_NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not an issue number.")
    for name, variable in [("SERVICE_ACCOUNT_ID", "ISSUE_TRIAGE_SERVICE_ACCOUNT_ID"), ("AGENT_ID", "ISSUE_TRIAGE_AGENT_ID")]:
        if not UUID.fullmatch(env.get(name, "")):
            raise Failure(f"Set the {variable} repository variable (an output of archestra/automation in archestra-ai/infra).")
    run_url = start_run(env, message=message(number))
    print(f"Started Issue Triage for #{number}: {run_url}")
    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(
                f"Started the Issue Triage agent for [#{number}](https://github.com/{REPOSITORY}/issues/{number}): "
                f"[agent run]({run_url}).\n\nIts verdict appears in #approvals.\n"
            )


def message(number):
    return (
        f"New issue: #{number} https://github.com/{REPOSITORY}/issues/{number}\n\n"
        "Triage this issue.\n"
    )


if __name__ == "__main__":
    try:
        main(os.environ)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
