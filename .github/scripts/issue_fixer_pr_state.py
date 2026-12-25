#!/usr/bin/env python3
"""Show each Issue Fixer pull request's state as a reaction in its Slack thread.

Issue Fixer (archestra-ai/infra, archestra/automation/issue-triage.tf) opens a
pull request for a confirmed bug and ends its description with an invisible
`<!-- thread: <ts> -->` comment: the timestamp of the bug's message in
#approvals. issue-fixer-pr-state.yml runs this every few minutes. For each of
those pull requests that changed lately, it sets one reaction on that message
and removes the other two:

    open                    :new-pull-request:
    merged                  :pr-merged:
    closed without merging  :git-sad:

It keeps no state. Slack answers a reaction that is already there, or one that
is not there to remove, with an error this script reads as done, so a run
that repeats the last one changes nothing.

`select` prints the pull requests to update as JSON, with `gh` and the job's
own token, for each repository Issue Fixer works in (REPOSITORIES; both are
public, so the job's token reads them). `react` reads that JSON and calls Slack as the Kesha Great Success
app. Only a pull request's number, state and timestamp ever reach Slack: its
title and text are never read past the one comment.

Environment: GH_TOKEN (select); SLACK_BOT_TOKEN,
SLACK_CHANNEL, PULL_REQUESTS (react).
"""

from datetime import datetime, timedelta, timezone
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request

# The repositories whose issues Issue Triage and Issue Fixer take
# (archestra-ai/infra, archestra/agents.tf, local.issue_triage).
REPOSITORIES = ["archestra-ai/archestra", "archestra-ai/OpenAPPA"]
# The GitHub App whose installation token Issue Fixer pushes and opens with.
AUTHOR = "archestra-coding-agents[bot]"
BRANCH = re.compile(r"automation/issue-fixer/[1-9][0-9]{0,8}")
THREAD = re.compile(r"<!-- thread: ([0-9]{10}\.[0-9]{6}) -->")
CHANNEL = re.compile(r"[CG][A-Z0-9]{8,}")
REACTIONS = {"open": "new-pull-request", "merged": "pr-merged", "closed": "git-sad"}
# A pull request is revisited for this long after it last changed, so a run
# that failed or was skipped is made up for by the next ones.
WINDOW = timedelta(hours=3)
SLACK = "https://slack.com/api/"


class Failure(Exception):
    pass


def state(pull):
    if pull.get("merged_at"):
        return "merged"
    return "closed" if pull.get("state") == "closed" else "open"


def select(pulls, repository, now):
    """The Issue Fixer pull requests that changed within WINDOW, as [{number, state, ts}]."""
    selected = []
    for pull in pulls:
        head = pull.get("head") or {}
        if (pull.get("user") or {}).get("login") != AUTHOR:
            continue
        # A fork's branch of the same name is not Issue Fixer's.
        if ((head.get("repo") or {}).get("full_name")) != repository or not BRANCH.fullmatch(head.get("ref") or ""):
            continue
        updated = datetime.strptime(pull["updated_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        if now - updated > WINDOW:
            continue
        thread = THREAD.search(pull.get("body") or "")
        if thread:
            selected.append({"number": pull["number"], "state": state(pull), "ts": thread.group(1)})
    return selected


def select_all(list_pulls, now):
    """select() over every repository, each pull request tagged with its repository."""
    return [
        {"repository": repository, **pull}
        for repository in REPOSITORIES
        for pull in select(list_pulls(repository), repository, now)
    ]


def list_pulls(repository):
    listed = subprocess.run(
        ["gh", "api", f"repos/{repository}/pulls?state=all&sort=updated&direction=desc&per_page=100"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(listed)


def slack(method, token, **fields):
    request = urllib.request.Request(
        SLACK + method,
        data=urllib.parse.urlencode(fields).encode(),
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def react(pulls, token, channel, call=slack):
    """Set each pull request's reaction. Returns the errors, one line each."""
    errors = []
    for pull in pulls:
        wanted = REACTIONS[pull["state"]]
        for name in REACTIONS.values():
            method, done = ("reactions.add", "already_reacted") if name == wanted else ("reactions.remove", "no_reaction")
            answer = call(method, token, channel=channel, timestamp=pull["ts"], name=name)
            if not answer.get("ok") and answer.get("error") != done:
                errors.append(f"#{pull['number']}: {method} {name}: {answer.get('error')}")
    return errors


def main(argv, env):
    if argv[1:] == ["select"]:
        print(json.dumps(select_all(list_pulls, datetime.now(timezone.utc))))
    elif argv[1:] == ["react"]:
        pulls = json.loads(env.get("PULL_REQUESTS") or "[]")
        for pull in pulls:
            if pull.get("state") not in REACTIONS or not THREAD.fullmatch(f"<!-- thread: {pull.get('ts')} -->"):
                raise Failure(f"Not a pull request to react for: {pull!r}")
        if not env.get("SLACK_BOT_TOKEN"):
            raise Failure("The Kesha Great Success bot token is empty.")
        if not CHANNEL.fullmatch(env.get("SLACK_CHANNEL", "")):
            raise Failure("Set the ISSUE_FIXER_SLACK_CHANNEL_ID repository variable to the #approvals channel ID.")
        errors = react(pulls, env["SLACK_BOT_TOKEN"], env["SLACK_CHANNEL"])
        for pull in pulls:
            print(f"{pull.get('repository', '')}#{pull['number']}: {pull['state']}")
        if errors:
            raise Failure("; ".join(errors))
    else:
        raise Failure("usage: issue_fixer_pr_state.py select|react")


if __name__ == "__main__":
    try:
        main(sys.argv, os.environ)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
