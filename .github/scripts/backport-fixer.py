#!/usr/bin/env python3
"""Start the Backport Fixer agent on staging for one conflicting backport.

backport.yml runs this once per cherry-pick that backport.py could not apply
(its `agent_requests` output). The agent (archestra-ai/infra,
archestra/automation/backport-fixer.tf) replays the cherry-pick onto the
release branch, resolves the conflicts, opens the backport pull request on the
branch backport.py would have used, and edits the status comment on the source
pull request as it goes. It never merges.

This script claims that status comment first: it adds the agent marker, so a
later scan leaves the comment alone and starts no second run. A run that fails
to start keeps the marker too, with the failure, so the five-minute scan does
not retry it; dispatch backport.yml with `restart_agent` to try again.

The job holds no Archestra API key (archestra_agent_run.py). It does not wait:
the agent reports in the status comment.

Environment: PULL_REQUEST, TARGET, COMMIT, MERGE_COMMIT ("true"/"false"),
COMMENT_ID, GH_TOKEN (edits the comment), GH_REPO, RUN_URL (this workflow
run), BASE_URL, PUBLIC_URL, SERVICE_ACCOUNT_ID, AGENT_ID, and the runner's
ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN
(`id-token: write`).
"""

import json
import os
import re
import subprocess
import sys

from archestra_agent_run import UUID, Failure, start_run

REPOSITORY = "archestra-ai/archestra"
NUMBER = re.compile(r"[1-9][0-9]{0,8}")
TARGET = re.compile(r"release/[0-9]+\.[0-9]+")
SHA = re.compile(r"[0-9a-f]{40}")
COMMENT_ID = re.compile(r"[1-9][0-9]{0,19}")
AGENT_MARKER = "<!-- archestra-backport-agent -->"


def main(env, api):
    number, target, sha, comment_id = (env.get(key, "") for key in ("PULL_REQUEST", "TARGET", "COMMIT", "COMMENT_ID"))
    if not NUMBER.fullmatch(number):
        raise Failure(f"{number!r} is not a pull request number.")
    if not TARGET.fullmatch(target):
        raise Failure(f"{target!r} is not a release/X.Y branch.")
    if not SHA.fullmatch(sha):
        raise Failure(f"{sha!r} is not a commit SHA.")
    if not COMMENT_ID.fullmatch(comment_id):
        raise Failure(f"{comment_id!r} is not a comment ID.")
    is_merge = env.get("MERGE_COMMIT", "") == "true"
    has_migrations = env.get("HAS_MIGRATIONS", "") == "true"
    for key, variable in [("SERVICE_ACCOUNT_ID", "BACKPORT_FIXER_SERVICE_ACCOUNT_ID"), ("AGENT_ID", "BACKPORT_FIXER_AGENT_ID")]:
        if not UUID.fullmatch(env.get(key, "")):
            raise Failure(f"Set the {variable} repository variable (an output of archestra/automation in archestra-ai/infra).")

    marker = f"<!-- archestra-backport:{number}:{target} -->"
    comment = api(f"repos/{REPOSITORY}/issues/comments/{comment_id}")
    body = comment.get("body") or ""
    if not body.startswith(marker):
        raise Failure(f"Comment {comment_id} is not the backport status comment of #{number} onto {target}.")
    # backport.py rewrites the comment without the agent marker when it asks
    # for a run (including a dispatch with restart_agent), so a marker here
    # means another job of this scan already started one.
    if AGENT_MARKER in body:
        print(f"The Backport Fixer agent already handles #{number} onto {target}.")
        return

    def status(text):
        api(f"repos/{REPOSITORY}/issues/comments/{comment_id}",
            {"body": f"{marker}\n{AGENT_MARKER}\nBackport to `{target}`: {text}"}, method="PATCH")

    try:
        run_url = start_run(
            env,
            message=message(
                number,
                target,
                sha,
                is_merge,
                comment_id,
                has_migrations=has_migrations,
            ),
        )
    except Failure:
        if has_migrations:
            status(
                "This PR changes database schemas or migrations, and the Backport Fixer agent did not start "
                f"([workflow run]({env.get('RUN_URL', '')})). Backport it manually with `git cherry-pick -x` and "
                "`pnpm --dir platform/backend db:backport-migration`, or run **Open Backport PRs** for this PR "
                "with *restart agent* checked."
            )
        else:
            status(
                "The cherry-pick conflicts with this release branch, and the Backport Fixer agent did not start "
                f"([workflow run]({env.get('RUN_URL', '')})). Resolve it manually with `git cherry-pick -x`, "
                "or run **Open Backport PRs** for this PR with *restart agent* checked."
            )
        raise
    if has_migrations:
        status(
            "This PR changes database schemas or migrations. The Backport Fixer agent is regenerating "
            f"branch-local Drizzle migration metadata and opening the backport ([agent run]({run_url})). "
            "This comment shows its progress and links the backport PR once it is open. "
            "Nothing merges without review."
        )
    else:
        status(
            "The cherry-pick conflicts with this release branch. The Backport Fixer agent is resolving it "
            f"([agent run]({run_url})). This comment shows its progress and links the backport PR once it is open. "
            "Nothing merges without review."
        )
    print(f"Started the Backport Fixer agent for #{number} onto {target}: {run_url}")
    if env.get("GITHUB_STEP_SUMMARY"):
        with open(env["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(f"Started the Backport Fixer agent for #{number} onto `{target}`: [agent run]({run_url}).\n")


def message(number, target, sha, is_merge, comment_id, *, has_migrations=False):
    # The agent runs the Lobster image, whose bootstrap reads a first line of
    # `Repository: <repo>` as a request for a managed checkout that pushes to
    # the private mirror. The agent clones the public repository and opens a
    # public pull request itself, so the first line must not be that one. The
    # source pull request's title is left out: the agent reads it with gh.
    pick = "a merge commit: cherry-pick it with `-m 1`" if is_merge else "cherry-pick it as is"
    heading = (
        f"Backport with database migrations: #{number} onto `{target}`"
        if has_migrations
        else f"Backport conflict: #{number} onto `{target}`"
    )
    procedure = (
        [
            "Database schema / Drizzle migration procedure (REQUIRED because this commit changes "
            "`platform/backend/src/database/migrations/`):",
            f"1. Run `git cherry-pick -x{' -m 1' if is_merge else ''} {sha}` onto `backport/{target.replace('/', '-')}/pr-{number}` "
            f"(branched from `origin/{target}`). Resolve any non-migration code or TypeScript schema "
            "(`platform/backend/src/database/schemas/*.ts`) merge conflicts first. Never keep `main`'s "
            "`meta/*_snapshot.json` or `meta/_journal.json` entry, and do not run raw `drizzle-kit generate` by hand.",
            "2. Ensure workspace dependencies are installed (`pnpm --dir platform install --frozen-lockfile`), then run:",
            f"   `pnpm --dir platform/backend db:backport-migration --from {sha} --base origin/{target}`",
            f"   This resets `migrations/` to `origin/{target}`, runs `drizzle-kit generate` to create a valid branch-local "
            "snapshot chain and compact fork-gap `_journal.json` timestamp (`maxPriorWhen + 1`), copies `main`'s exact `.sql` "
            "bytes so the SHA-256 SQL hash matches `main`, verifies `drizzle-kit check` + zero schema drift, and stages "
            "`platform/backend/src/database/migrations`.",
            "3. Complete the cherry-pick commit (if `git cherry-pick` paused on conflicts, finish with `git cherry-pick --continue` "
            "or `git commit --no-edit`; if `git cherry-pick` already auto-committed locally without pausing, fold the staged "
            "`migrations/` metadata into that unpushed commit via `git commit --amend --no-edit` so the backport branch stays a "
            "single commit preserving `(cherry picked from commit ...)`).",
            "4. Verify from `platform/` before pushing:",
            f"   - `python3 ../.github/scripts/check-migration-upgrades.py --base-branch {target}`",
            f"   - `ARCHESTRA_MIGRATION_BASE_REF={target} pnpm --dir backend check:migrations`",
            "   - `pnpm --dir backend test:migration-upgrades`",
        ]
        if has_migrations
        else [
            "Conflict resolution procedure (this commit does not change Drizzle SQL or `meta/` files under "
            "`platform/backend/src/database/migrations/`, so do not run `db:backport-migration` and do not add or edit "
            "files under `platform/backend/src/database/migrations/`):",
            f"1. Run `git cherry-pick -x{' -m 1' if is_merge else ''} {sha}` onto `backport/{target.replace('/', '-')}/pr-{number}` "
            f"(branched from `origin/{target}`) and resolve the cherry-pick conflicts.",
        ]
    )
    return "\n".join([
        heading,
        f"Repository: {REPOSITORY}",
        f"Source pull request: https://github.com/{REPOSITORY}/pull/{number}",
        f"Target branch: `{target}`",
        f"Source commit: `{sha}` ({pick})",
        f"Backport branch: `backport/{target.replace('/', '-')}/pr-{number}`",
        f"Status comment ID: `{comment_id}` (https://github.com/{REPOSITORY}/pull/{number}#issuecomment-{comment_id})",
        "",
        *procedure,
        "",
        "Resolve this backport.",
    ]) + "\n"


def gh_api(endpoint, payload=None, *, method=None):
    args = ["gh", "api", endpoint] + (["--method", method] if method else []) + (["--input", "-"] if payload is not None else [])
    result = subprocess.run(args, input=json.dumps(payload) if payload is not None else None,
                            text=True, capture_output=True)
    if result.returncode:
        raise Failure(f"GitHub refused {method or 'GET'} {endpoint}: {result.stderr.strip()}")
    return json.loads(result.stdout)


if __name__ == "__main__":
    try:
        main(os.environ, gh_api)
    except Failure as failure:
        print(f"::error::{failure}")
        sys.exit(1)
