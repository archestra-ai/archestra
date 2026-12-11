#!/usr/bin/env python3
"""Open reviewed backport PRs for merged default-branch fixes; never merge them."""

import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlencode


# Labels for a branch missing from backport-targets.json are answered only on
# recent merges, so enabling the scan does not comment on old PRs.
DISABLED_TARGET_REPORT_WINDOW = timedelta(days=1)

# Second line of a status comment the Backport Fixer agent owns (written by
# backport-fixer.py when it starts the agent). The scan leaves such a comment
# alone and starts no second agent for it.
AGENT_MARKER = "<!-- archestra-backport-agent -->"

# At most this many agent runs are requested by one scan.
MAX_AGENT_REQUESTS = 10

# Explicit opt-in label required alongside `backport release/X.Y` (`X.Y >= 1.3`)
# to backport a PR that touches Drizzle schemas or SQL migrations onto a release
# branch that includes the migration-backport tooling.
MIGRATION_BACKPORT_LABEL = "backport-migrations"
MIN_MIGRATION_BACKPORT_LINE = (1, 3)
MIGRATION_BACKPORT_SCRIPT = "platform/backend/scripts/backport-migration.mjs"
STAGE_PENDING_SCRIPT = "platform/backend/scripts/stage-pending-migrations.mjs"

# Status line for a conflict (or opted-in migration backport) that this run hands
# to the agent. backport.yml starts the agent right after the scan, and
# backport-fixer.py then replaces this line with the run link (or with manual
# steps if the run fails to start).
AGENT_STARTING = ("The cherry-pick conflicts with this release branch. Starting the Backport Fixer agent "
                  "to resolve it; this comment links its run once it starts. Nothing merges without review.")
MIGRATION_AGENT_STARTING = (
    "This PR changes database schemas or migrations (`backport-migrations` enabled). "
    "Starting the Backport Fixer agent to regenerate branch-local Drizzle migration metadata "
    "and verify upgrade convergence; this comment links its run once it starts. Nothing merges without review."
)


class ManualBackportRequired(Exception):
    pass


class CherryPickConflict(ManualBackportRequired):
    pass


class MigrationBackportAgentRequired(ManualBackportRequired):
    pass


class Backporter:
    def __init__(self, repo, checkout, targets):
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
            raise ValueError("Invalid repository name")
        if not targets or any(not re.fullmatch(r"release/\d+\.\d+", target) for target in targets):
            raise ValueError("Backport targets must be explicit release/X.Y branches")
        self.repo = repo
        self.checkout = Path(checkout)
        self.targets = set(targets)
        # Set by main(): whether this run may hand conflicts to the Backport
        # Fixer agent, and whether a dispatch asked to replace its earlier run.
        self.agent_enabled = False
        self.restart_agent = False
        self.agent_requests = []
        # The default branch is looked up and fetched once per run, not once
        # per labelled PR.
        self.default_branch = None

    def poll(self):
        # Scan the durable label requests, including old PRs after an outage.
        # Fetch existing backports once per target to avoid reprocessing them.
        for target in sorted(self.targets):
            query = urlencode({"state": "all", "base": target, "per_page": 100})
            existing = self.api(f"repos/{self.repo}/pulls?{query}", paginate=True)
            heads = {pr["head"]["ref"] for pr in existing
                     if (pr["head"].get("repo") or {}).get("full_name") == self.repo}
            query = urlencode({"state": "closed", "labels": f"backport {target}", "per_page": 100})
            requests = self.api(f"repos/{self.repo}/issues?{query}", paginate=True)
            for issue in requests:
                if "pull_request" not in issue:
                    continue
                branch = backport_branch(issue["number"], target)
                if branch in heads:
                    continue
                try:
                    self.run(issue["number"], target)
                except ValueError as error:
                    print(f"Ignoring ineligible PR #{issue['number']}: {error}")
        self.answer_disabled_targets()

    def answer_disabled_targets(self):
        # The scan above only queries enabled targets, so a label for any other
        # release branch would otherwise get no backport and no explanation.
        cutoff = (datetime.now(timezone.utc) - DISABLED_TARGET_REPORT_WINDOW).strftime("%Y-%m-%dT%H:%M:%SZ")
        labels = self.api(f"repos/{self.repo}/labels?per_page=100", paginate=True)
        for label in labels:
            target = label["name"].removeprefix("backport ")
            if target == label["name"] or target in self.targets or not re.fullmatch(r"release/\d+\.\d+", target):
                continue
            query = urlencode({"state": "closed", "labels": label["name"], "since": cutoff, "per_page": 100})
            for issue in self.api(f"repos/{self.repo}/issues?{query}", paginate=True):
                if ((issue.get("pull_request") or {}).get("merged_at") or "") < cutoff:
                    continue
                try:
                    self.run(issue["number"], target)
                except ValueError as error:
                    print(f"Ignoring ineligible PR #{issue['number']}: {error}")

    def run(self, number, target_override=""):
        pr = self.api(f"repos/{self.repo}/pulls/{number}")
        if self.default_branch is None:
            self.default_branch = self.api(f"repos/{self.repo}")["default_branch"]
            self.fetch(self.default_branch)
        default = self.default_branch
        if not pr["merged"] or pr["base"]["ref"] != default:
            raise ValueError("Only merged default-branch PRs can be backported")
        # Fork PRs are eligible: only the reviewed merge commit on the default
        # branch is cherry-picked, never the contributor's branch, and only
        # maintainers can add backport labels.
        sha = pr["merge_commit_sha"]
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("Invalid merge commit SHA")
        requested = {label["name"].removeprefix("backport ") for label in pr["labels"]
                     if label["name"].startswith("backport ")}
        allow_migrations = any(label["name"] == MIGRATION_BACKPORT_LABEL for label in pr["labels"])
        if target_override:
            requested = {target_override}
        if not requested:
            print("No backport labels found.")
            return
        if self.git("merge-base", "--is-ancestor", sha, f"origin/{default}", check=False).returncode:
            # Merged after this run's fetch (a long scan); fetch it once more.
            self.fetch(default)
            self.git("merge-base", "--is-ancestor", sha, f"origin/{default}")
        parents = self.git("show", "-s", "--format=%P", sha).stdout.split()
        if not parents:
            raise ValueError("Cannot backport a root commit")
        files = self.git("diff", "--name-only", parents[0], sha).stdout.splitlines()
        for target in sorted(requested):
            if not re.fullmatch(r"release/\d+\.\d+", target):
                raise ValueError("Backport labels must use backport release/X.Y")
            if target not in self.targets:
                # Stay quiet when someone already opened the backport by hand.
                if not self.find_backport(number, target):
                    self.report(number, target, self.disabled_target_message(target))
                continue
            # Once the agent owns the status comment, it reports there; rewriting
            # the comment or starting another agent would undo its progress.
            # Checked before the cherry-pick so that every scan does not repeat
            # one for each request the agent already handled.
            comment = self.find_comment(number, target)
            if comment and AGENT_MARKER in comment["body"] and not self.restart_agent:
                print(f"The Backport Fixer agent already handles #{number} onto {target}.")
                continue
            try:
                if has_schema_changes(files):
                    if line_version(target) < MIN_MIGRATION_BACKPORT_LINE:
                        raise ManualBackportRequired(
                            "This PR changes database schemas or migrations. Stable fixes on lines before "
                            "`release/1.3` exclude schema migrations; prepare a separately reviewed fix without those changes."
                        )
                    if not self.target_supports_migration_backports(target):
                        raise ManualBackportRequired(
                            f"This PR changes database schemas or migrations, and `{target}` does not yet include "
                            f"the migration-backport tooling (`{MIGRATION_BACKPORT_SCRIPT}`). Backport the "
                            f"migration-backport infrastructure PR onto `{target}` first, or prepare a separately "
                            "reviewed fix without schema migrations."
                        )
                    if not allow_migrations:
                        raise ManualBackportRequired(
                            "This PR changes database schemas or migrations. If the migration is expand-only and "
                            f"commutes with skipped `main` migrations, add the `{MIGRATION_BACKPORT_LABEL}` label "
                            "(or backport manually with `git cherry-pick -x` and `pnpm --dir backend db:backport-migration`); "
                            "otherwise prepare a separately reviewed fix without those changes."
                        )
                    # Branch-local Drizzle snapshots and _journal.json must always be regenerated via
                    # `db:backport-migration` (even when Git's 3-way merge would not textually conflict),
                    # which requires an environment with dependencies installed (the Backport Fixer agent or local dev).
                    if self.find_backport(number, target):
                        print(f"Backport already exists for #{number} onto {target}.")
                        continue
                    raise MigrationBackportAgentRequired(
                        "This PR changes database schemas or migrations (`backport-migrations` enabled). "
                        "Backport it manually with `git cherry-pick -x` followed by "
                        "`pnpm --dir platform/backend db:backport-migration` and "
                        "`pnpm --dir platform/backend test:migration-upgrades`; no branch was pushed."
                    )
                self.backport(pr, target, sha, len(parents) > 1)
            except MigrationBackportAgentRequired as error:
                self.conflict(
                    number,
                    target,
                    sha,
                    len(parents) > 1,
                    str(error),
                    starting_message=MIGRATION_AGENT_STARTING,
                )
            except CherryPickConflict as error:
                self.conflict(number, target, sha, len(parents) > 1, str(error))
            except ManualBackportRequired as error:
                self.report(number, target, str(error))

    def conflict(self, number, target, sha, is_merge, message, *, starting_message=AGENT_STARTING):
        if not self.agent_enabled or len(self.agent_requests) >= MAX_AGENT_REQUESTS:
            self.report(number, target, message)
            return
        comment_id = self.report(number, target, starting_message)
        self.agent_requests.append({"pull_request": number, "target": target, "commit": sha,
                                    "merge_commit": is_merge, "comment_id": comment_id})

    def backport(self, pr, target, sha, is_merge):
        number = pr["number"]
        branch = backport_branch(number, target)
        existing = self.find_backport(number, target)
        if existing:
            print(f"Backport already exists: {existing[0]['html_url']} ({existing[0]['state']})")
            return
        self.git("fetch", "origin", f"+refs/heads/{target}:refs/remotes/origin/{target}")
        remote = self.git("ls-remote", "--exit-code", "--heads", "origin", f"refs/heads/{branch}", check=False)
        if remote.returncode == 0:
            # Recover a push that succeeded before PR creation failed. Never
            # replace a branch or discard edits made by a reviewer.
            self.git("fetch", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}")
            message = self.git("show", "-s", "--format=%B", f"origin/{branch}").stdout
            if f"(cherry picked from commit {sha})" not in message:
                raise ManualBackportRequired(f"Branch `{branch}` already exists without the expected source commit. Inspect it manually; it was not modified.")
        elif remote.returncode == 2:
            self.create_branch(target=target, branch=branch, sha=sha, is_merge=is_merge)
        else:
            raise RuntimeError("Cannot inspect the remote backport branch")
        suffix = f" (backport {target})"
        title = " ".join(pr["title"].split())[:100 - len(suffix)] + suffix
        body = (f"Backports #{number} to `{target}` using `git cherry-pick -x`.\n\n"
                f"Source commit: `{sha}`.\n\n"
                "Review this branch's diff and CI results before adding it to the merge queue. "
                "Stable publication still requires the existing release approval.\n")
        result = self.api(f"repos/{self.repo}/pulls", {"title": title, "head": branch, "base": target, "body": body})
        self.report(number, target, f"Opened {result['html_url']} for review. This automation does not merge or approve releases.")
        print(result["html_url"])

    def create_branch(self, *, target, branch, sha, is_merge):
        with tempfile.TemporaryDirectory(prefix="archestra-backport-") as directory:
            worktree = Path(directory) / "checkout"
            self.git("worktree", "add", "--detach", str(worktree), f"origin/{target}")
            try:
                args = ["cherry-pick", "-x"] + (["-m", "1"] if is_merge else []) + [sha]
                result = self.git(*args, cwd=worktree, check=False)
                if result.returncode:
                    conflicts = self.git("ls-files", "--unmerged", cwd=worktree).stdout
                    empty = self.git("diff", "--quiet", "HEAD", cwd=worktree, check=False).returncode == 0
                    if not conflicts and empty:
                        raise ManualBackportRequired("The change is already present on this branch. No duplicate backport PR was created.")
                    raise CherryPickConflict("The cherry-pick conflicts with this release branch. Resolve it manually with `git cherry-pick -x`; no branch was pushed.")
                self.git("push", "origin", f"HEAD:refs/heads/{branch}", cwd=worktree)
            finally:
                self.git("worktree", "remove", "--force", str(worktree))

    def disabled_target_message(self, target):
        # A cut line newer than every enabled one has no published X.Y.0 yet:
        # Move Release Line enables it after publication, and the poll then
        # picks up this label on its own.
        upcoming = (self.targets and all(line_version(target) > line_version(enabled) for enabled in self.targets)
                    and self.git("ls-remote", "--exit-code", "--heads", "origin", target, check=False).returncode == 0)
        if upcoming:
            version = target.removeprefix("release/")
            return (f"This branch gets backports once `platform-v{version}.0` is published and "
                    "Move Release Line enables it in .github/backport-targets.json. Keep the label: "
                    "the backport opens on its own then, so there is no need to open one by hand.")
        return ("This branch is not enabled in .github/backport-targets.json. No backport was created; "
                "open one by hand if this release needs the change.")

    def find_backport(self, number, target):
        branch = backport_branch(number, target)
        query = urlencode({"state": "all", "head": f"{self.repo.split('/')[0]}:{branch}", "base": target})
        return self.api(f"repos/{self.repo}/pulls?{query}")

    def report(self, number, target, message):
        """Writes the status comment for this PR and target, and returns its ID."""
        body = f"{status_marker(number, target)}\nBackport to `{target}`: {message}"
        comment = self.find_comment(number, target)
        if comment:
            if comment["body"] != body:
                self.api(f"repos/{self.repo}/issues/comments/{comment['id']}", {"body": body}, method="PATCH")
            return comment["id"]
        return self.api(f"repos/{self.repo}/issues/{number}/comments", {"body": body})["id"]

    def find_comment(self, number, target):
        marker = status_marker(number, target)
        comments = self.api(f"repos/{self.repo}/issues/{number}/comments", paginate=True)
        return next((comment for comment in comments
                     if comment.get("user", {}).get("type") == "Bot" and comment["body"].startswith(marker)), None)

    def api(self, endpoint, payload=None, *, method=None, paginate=False):
        args = ["gh", "api", endpoint]
        if method:
            args += ["--method", method]
        if payload is not None:
            args += ["--input", "-"]
        if paginate:
            args += ["--paginate", "--slurp"]
        result = subprocess.run(args, input=json.dumps(payload) if payload is not None else None,
                                text=True, capture_output=True, check=True)
        data = json.loads(result.stdout)
        return [item for page in data for item in page] if paginate else data

    def target_supports_migration_backports(self, target):
        self.fetch(target)
        return all(
            self.git("cat-file", "-e", f"origin/{target}:{script}", check=False).returncode == 0
            for script in (MIGRATION_BACKPORT_SCRIPT, STAGE_PENDING_SCRIPT)
        )

    def fetch(self, branch):
        self.git("fetch", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}")

    def git(self, *args, cwd=None, check=True):
        # Commit identity comes from the workflow-configured checkout and is
        # shared with its worktrees. No credentials are written to the checkout
        # or included in argv.
        command = ["git", "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
                   "-c", 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f',
                   *args]
        return subprocess.run(command, cwd=cwd or self.checkout, text=True, capture_output=True,
                              check=check, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})


def status_marker(number, target):
    return f"<!-- archestra-backport:{number}:{target} -->"


def line_version(target):
    major, minor = target.removeprefix("release/").split(".")
    return int(major), int(minor)


def backport_branch(number, target):
    return f"backport/{target.replace('/', '-')}/pr-{number}"


def has_schema_changes(files):
    return any(name.startswith("platform/backend/src/database/schemas/") or
               (name.startswith("platform/backend/src/database/migrations/") and
                (name.endswith(".sql") or "/meta/" in name)) for name in files)


def main():
    root = Path(__file__).resolve().parents[2]
    targets = json.loads((root / ".github/backport-targets.json").read_text())["branches"]
    bot = Backporter(os.environ["GH_REPO"], root, targets)
    bot.agent_enabled = os.environ.get("BACKPORT_FIXER", "") == "true"
    source = os.environ.get("SOURCE_PR", "")
    if source:
        number = int(source)
        if number <= 0:
            raise ValueError("PR number must be positive")
        bot.restart_agent = os.environ.get("RESTART_AGENT", "") == "true"
        bot.run(number, os.environ.get("TARGET_BRANCH", ""))
    else:
        bot.poll()
    # backport.yml starts one Backport Fixer run per entry.
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            output.write(f"agent_requests={json.dumps(bot.agent_requests)}\n")



if __name__ == "__main__":
    main()
