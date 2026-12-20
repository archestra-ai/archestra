#!/usr/bin/env python3
"""Keep one Slack message per weekly docs refresh current.

docs-refresh.yml re-captures the docs screenshots and re-runs the LLM proxy
benchmark every week, for main and each release line that has the workflow,
and opens one pull request per branch (`automation/docs-refresh/<branch>`).

`announce` posts the run's message: one line per branch, saying what the run
produced (a pull request, no change, or the job that failed). A run that
updates a pull request an earlier run opened rewrites that run's message
instead of posting another. It then ends
each pull request's description with an invisible `<!-- docs-refresh: {...} -->`
comment holding the message's channel and timestamp, the lines of the branches
that got no pull request, and what was already reported.

`sync` runs every few minutes. For each of those pull requests that changed
lately it rewrites the message with every pull request's state (open, in the
merge queue, merged, closed, failing checks, removed from the queue) and
replies in the thread once per new failure. The comment is its only state, so
a run that repeats the last one changes nothing.

Only branch names, pull request numbers, check names and states reach Slack.

Environment: GITHUB_REPOSITORY, GH_TOKEN, SLACK_BOT_TOKEN, SLACK_CHANNEL;
RUN_URL and TARGETS (announce).
"""

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request

# The GitHub App whose installation token the workflow pushes and opens with.
AUTHOR = "archestra-automation-bot[bot]"
BRANCH = re.compile(r"automation/docs-refresh/(main|release/[0-9]+\.[0-9]+)")
BASE = re.compile(r"main|release/[0-9]+\.[0-9]+")
MARKER = re.compile(r"\n*<!-- docs-refresh: (\{.*\}) -->\s*$", re.S)
CHANNEL = re.compile(r"[CG][A-Z0-9]{8,}")
TS = re.compile(r"[0-9]{10}\.[0-9]{6}")
RUN = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/actions/runs/[0-9]+(/job/[0-9]+)?")
NAME = re.compile(r"[\w .()/:,&+#\[\]-]{1,120}")
# A pull request is revisited for this long after it last changed, so a run
# that failed or was skipped is made up for by the next ones.
WINDOW = timedelta(days=3)
SLACK = "https://slack.com/api/"
FAILED = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"}

QUERY = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number url state body baseRefName headRefOid
      mergeQueueEntry { state }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        filteredCount
        nodes { ... on RemovedFromMergeQueueEvent { reason } }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
        ... on CheckRun { name conclusion }
        ... on StatusContext { context state }
      } } } } } }
    }
  }
}
"""


class Failure(Exception):
    pass


# ===
# What a pull request's description remembers
# ===


def read_marker(body):
    """The comment's contents, or None when the description has no valid one."""
    found = MARKER.search(body or "")
    if not found:
        return None
    try:
        marker = json.loads(found.group(1))
    except ValueError:
        return None
    if (
        not isinstance(marker, dict)
        or not CHANNEL.fullmatch(str(marker.get("channel", "")))
        or not TS.fullmatch(str(marker.get("ts", "")))
        or not RUN.fullmatch(str(marker.get("run", "")))
        or not isinstance(marker.get("static", []), list)
        or not isinstance(marker.get("alerted", []), list)
    ):
        return None
    return marker


def write_marker(body, marker):
    """The description with the comment replaced, or added at its end."""
    text = json.dumps(marker, separators=(",", ":"), sort_keys=True)
    if "-->" in text:
        raise Failure("the comment's contents would end it early")
    return f"{MARKER.sub('', body or '').rstrip()}\n\n<!-- docs-refresh: {text} -->\n"


# ===
# What Slack shows
# ===


def failing_checks(pull):
    commits = pull.get("commits", {}).get("nodes") or [{}]
    rollup = (commits[-1].get("commit") or {}).get("statusCheckRollup") or {}
    names = []
    for check in (rollup.get("contexts") or {}).get("nodes") or []:
        name = check.get("name") or check.get("context") or ""
        result = check.get("conclusion") or check.get("state") or ""
        if result in FAILED and NAME.fullmatch(name) and name not in names:
            names.append(name)
    return names


def removals(pull):
    """How often the merge queue removed the pull request, and why last."""
    items = pull.get("timelineItems") or {}
    nodes = items.get("nodes") or [{}]
    reason = str(nodes[-1].get("reason") or "unknown")
    # filteredCount counts the removals; totalCount counts every timeline item.
    return items.get("filteredCount") or 0, reason if re.fullmatch(r"[\w ]{1,40}", reason) else "unknown"


def describe(pull):
    """A pull request's line in the message, and the failures to report once."""
    link = f"`{pull['baseRefName']}`: <{pull['url']}|#{pull['number']}>"
    if pull["state"] == "MERGED":
        return f"• {link} merged :white_check_mark:", []
    if pull["state"] == "CLOSED":
        return f"• {link} closed without merging :x:", [("closed", f":x: {link} was closed without merging.")]
    if pull.get("mergeQueueEntry"):
        return f"• {link} in the merge queue :hourglass_flowing_sand:", []
    count, reason = removals(pull)
    if count:
        text = f":x: {link} was removed from the merge queue ({reason.lower().replace('_', ' ')})."
        return f"• {link} removed from the merge queue ({reason.lower().replace('_', ' ')}) :x:", [(f"removed:{count}", text)]
    failing = failing_checks(pull)
    if failing:
        shown = ", ".join(failing[:5]) + (f" and {len(failing) - 5} more" if len(failing) > 5 else "")
        return f"• {link} failing: {shown} :x:", [(f"failing:{pull['headRefOid']}", f":x: {link} has failing checks: {shown}.")]
    return f"• {link} open, auto-merge waiting on checks :hourglass_flowing_sand:", []


def static_line(target):
    """The line of a branch whose run opened no pull request."""
    base = target["base"]
    if not BASE.fullmatch(base):
        raise Failure(f"unexpected branch: {base!r}")
    if target["outcome"] == "unchanged":
        return f"• `{base}`: nothing changed"
    failures = [f for f in target.get("failures", []) if NAME.fullmatch(f["name"]) and RUN.fullmatch(f["url"])]
    jobs = ", ".join(f"<{f['url']}|{f['name']}>" for f in failures) or "the run"
    return f"• `{base}`: {jobs} failed, no pull request :x:"


def render(run, lines):
    return "\n".join([f":camera_with_flash: *Weekly docs refresh* (<{run}|workflow run>)", *lines])


# ===
# GitHub and Slack
# ===


def gh(*args, stdin=None):
    done = subprocess.run(["gh", *args], input=stdin, capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise Failure(f"gh {args[0]} {args[1] if len(args) > 1 else ''}: {done.stderr.strip()[:300]}")
    return done.stdout


def slack(method, token, **fields):
    request = urllib.request.Request(
        SLACK + method,
        data=urllib.parse.urlencode(fields).encode(),
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        answer = json.load(response)
    if not answer.get("ok"):
        raise Failure(f"Slack {method}: {answer.get('error', 'no error given')}")
    return answer


def fetch(repository, number, run=gh):
    owner, name = repository.split("/", 1)
    answer = run("api", "graphql", "-f", f"query={QUERY}", "-f", f"owner={owner}", "-f", f"name={name}",
                 "-F", f"number={number}")
    return json.loads(answer)["data"]["repository"]["pullRequest"]


def set_body(repository, number, body, run=gh):
    run("api", "-X", "PATCH", f"repos/{repository}/pulls/{number}", "--input", "-", stdin=json.dumps({"body": body}))


def recent(pulls, repository, now):
    """Numbers of the refresh pull requests that are open or changed within WINDOW."""
    numbers = []
    for pull in pulls:
        head = pull.get("head") or {}
        if (
            (pull.get("user") or {}).get("login") != AUTHOR
            or (head.get("repo") or {}).get("full_name") != repository
            or not BRANCH.fullmatch(head.get("ref") or "")
        ):
            continue
        updated = datetime.fromisoformat(pull["updated_at"].replace("Z", "+00:00"))
        if pull.get("state") == "open" or now - updated <= WINDOW:
            numbers.append(pull["number"])
    return numbers


# ===
# Commands
# ===


def announce(targets, run_url, token, channel, repository, post=slack, load=fetch, save=set_body):
    """Post the run's message and remember it in each pull request it opened."""
    if not RUN.fullmatch(run_url) or not CHANNEL.fullmatch(channel):
        raise Failure("unexpected run URL or channel")
    opened = [load(repository, t["pr"]) for t in targets if t["outcome"] == "opened"]
    static = [static_line(t) for t in targets if t["outcome"] != "opened"]
    described = [describe(pull) for pull in opened]
    text = render(run_url, [line for line, _ in described] + static)
    # A pull request an earlier run opened keeps its message: this run rewrites it.
    earlier = [m for m in (read_marker(pull.get("body")) for pull in opened) if m and m["channel"] == channel]
    if earlier:
        ts = earlier[0]["ts"]
        post("chat.update", token, channel=channel, ts=ts, text=text)
    else:
        ts = post("chat.postMessage", token, channel=channel, text=text, unfurl_links="false")["ts"]
    for target in targets:
        if target["outcome"] == "failed":
            post("chat.postMessage", token, channel=channel, thread_ts=ts, unfurl_links="false",
                 text=static_line(target).removeprefix("• "))
    for pull in opened:
        known = read_marker(pull.get("body")) or {}
        marker = {"channel": channel, "ts": ts, "run": run_url, "static": static,
                  "alerted": known.get("alerted", []) if known.get("ts") == ts else [],
                  "shown": hashlib.sha256(text.encode()).hexdigest()[:16]}
        save(repository, pull["number"], write_marker(pull["body"], marker))
    return ts


def sync(numbers, token, repository, post=slack, load=fetch, save=set_body):
    """Bring each message up to date; reply once per failure not yet reported."""
    messages = {}
    for number in numbers:
        pull = load(repository, number)
        marker = read_marker(pull.get("body"))
        if marker:
            messages.setdefault((marker["channel"], marker["ts"]), []).append((pull, marker))
    for (channel, ts), entries in messages.items():
        entries.sort(key=lambda entry: entry[0]["baseRefName"])
        described = [describe(pull) for pull, _ in entries]
        first = entries[0][1]
        text = render(first["run"], [line for line, _ in described] + [str(line) for line in first["static"]])
        shown = hashlib.sha256(text.encode()).hexdigest()[:16]
        if any(marker.get("shown") != shown for _, marker in entries):
            post("chat.update", token, channel=channel, ts=ts, text=text)
        for (pull, marker), (_, alerts) in zip(entries, described):
            fresh = [(key, reply) for key, reply in alerts if key not in marker["alerted"]]
            for _, reply in fresh:
                post("chat.postMessage", token, channel=channel, thread_ts=ts, text=reply, unfurl_links="false")
            if fresh or marker.get("shown") != shown:
                updated = {**marker, "shown": shown, "alerted": [*marker["alerted"], *(key for key, _ in fresh)][-20:]}
                save(repository, pull["number"], write_marker(pull["body"], updated))
    return len(messages)


def main(argv, env):
    repository = env["GITHUB_REPOSITORY"]
    if argv[1:] == ["candidates"]:
        listed = gh("api", f"repos/{repository}/pulls?state=all&sort=updated&direction=desc&per_page=50")
        print(json.dumps(recent(json.loads(listed), repository, datetime.now(timezone.utc))))
    elif argv[1:] == ["announce"]:
        print(announce(json.loads(env["TARGETS"]), env["RUN_URL"], env["SLACK_BOT_TOKEN"], env["SLACK_CHANNEL"],
                       repository))
    elif argv[1:] == ["sync"]:
        count = sync(json.loads(env["PULL_REQUESTS"]), env["SLACK_BOT_TOKEN"], repository)
        print(f"{count} message(s) checked")
    else:
        raise Failure("usage: docs_refresh.py candidates | announce | sync")


if __name__ == "__main__":
    try:
        main(sys.argv, os.environ)
    except Failure as failure:
        print(f"::error::{failure}", file=sys.stderr)
        sys.exit(1)
