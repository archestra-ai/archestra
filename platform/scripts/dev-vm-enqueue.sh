#!/bin/sh
# pnpm enqueue (scripts/enqueue.mjs) for the dev VM (IS_DEV_VM_USED, see
# dev-vm/): runs on the Mac without Node or pnpm, with git, gh and jq.
#
# The preflight needs the dependencies, so it runs in the dev VM through
# `dev-vm run`, on this checkout's VM copy, after checking that the copy is the
# exact PR head with no change. Everything that talks to GitHub runs here with
# your gh login, which never enters the VM. The guards are enqueue.mjs's: a
# clean, unchanged checkout of the exact PR head, an open and ready PR, a
# target branch that requires the merge queue, and a queue-only request for
# that revision.
#
# Usage, from inside the checkout:
#   platform/scripts/dev-vm-enqueue.sh <PR-number> [--repo [HOST/]OWNER/REPO]
set -eu

USAGE="Usage: platform/scripts/dev-vm-enqueue.sh <PR-number> [--repo [HOST/]OWNER/REPO]"

refuse() {
  printf '%s\n' "$*" >&2
  exit 1
}

# run COMMAND...: its output; a failure ends the script with the command's own
# error, which it has already printed.
run() {
  "$@" || {
    status=$?
    [ "$status" -ne 127 ] || printf '%s is not installed\n' "$1" >&2
    exit 1
  }
}

valid_host() { case $1 in '' | [!A-Za-z0-9]* | *[!A-Za-z0-9.-]*) return 1 ;; esac; }
valid_name() { case $1 in '' | . | .. | *[!A-Za-z0-9_.-]*) return 1 ;; esac; }

# Sets host, owner, name and selector from --repo, or from the origin remote.
resolve_repository() {
  if [ -n "$1" ]; then
    spec=$1
    case $spec in
      */*/*) ;;
      */*) spec=github.com/$spec ;;
    esac
  else
    remote=$(run git remote get-url origin)
    spec=$(printf '%s\n' "$remote" | sed -E -e 's#^git@([^:]+):#ssh://git@\1/#' \
      -n -e 's#^(https|ssh)://([^/@]*@)?([^/:]+)(:[0-9]+)?/+(.*)$#\3/\5#p')
    [ -n "$spec" ] || refuse "Cannot resolve origin as a GitHub repository. Pass --repo [HOST/]OWNER/REPO."
    spec=$(printf '%s' "${spec%%/*}" | tr '[:upper:]' '[:lower:]')/${spec#*/}
    spec=${spec%.git}
  fi
  host=${spec%%/*}
  rest=${spec#*/}
  owner=${rest%%/*}
  name=${rest#*/}
  if [ "$rest" = "$spec" ] || [ "$name" = "$rest" ] ||
    ! valid_host "$host" || ! valid_name "$owner" || ! valid_name "$name"; then
    refuse "Invalid repository. Use --repo [HOST/]OWNER/REPO."
  fi
  selector=$host/$owner/$name
}

# Sets the pr_* variables from GitHub's current view of the PR.
read_pull_request() {
  pr=$(run gh pr view "$number" --repo "$selector" \
    --json id,number,url,state,isDraft,headRefOid,baseRefName,mergeable)
  pr_id=$(field "$pr" .id)
  [ "$(field "$pr" .number)" = "$number" ] && [ -n "$pr_id" ] ||
    refuse "GitHub did not return the requested PR identity."
  pr_url=$(field "$pr" .url)
  pr_base=$(field "$pr" .baseRefName)
  if [ "$(field "$pr" .state)" != OPEN ] || [ "$(field "$pr" .isDraft)" != false ] ||
    [ "$(field "$pr" .mergeable)" = CONFLICTING ]; then
    refuse "The PR must be open, ready for review, and free of merge conflicts before enqueueing."
  fi
  [ "$(field "$pr" .headRefOid)" = "$head" ] ||
    refuse "Local HEAD does not match the current PR head. Check out the exact revision before enqueueing."
}

# field JSON PATH: the value, or nothing for null or what is not JSON.
field() { printf '%s' "$1" | jq -r "$2 | if . == null then empty else tostring end" 2> /dev/null || true; }

require_merge_queue() {
  rules=$(run gh api --hostname "$host" "repos/$owner/$name/rules/branches/$(jq -rn --arg base "$1" '$base | @uri')")
  printf '%s' "$rules" |
    jq -e 'type == "array" and any(.[]; type == "object" and .type == "merge_queue")' > /dev/null 2>&1 ||
    refuse "The target branch $1 does not require a merge queue; refusing to enqueue."
}

assert_revision() {
  if [ "$(run git rev-parse HEAD)" != "$head" ] ||
    [ -n "$(run git status --porcelain --untracked-files=normal)" ]; then
    refuse "Enqueue requires a clean, unchanged checkout of the checked PR head."
  fi
}

if [ "$#" -eq 1 ] && [ "$1" = --help ]; then
  printf '%s\n' "$USAGE"
  exit 0
fi
number=${1:-}
option=${2:-}
repository=${3:-}
case $number in '' | 0* | *[!0-9]*) refuse "$USAGE" ;; esac
# At most 2^53 - 1, the largest number GitHub's JSON carries exactly.
if [ "${#number}" -gt 16 ] || [ "$number" -gt 9007199254740991 ] || [ "$#" -gt 3 ] ||
  { [ "$#" -ge 2 ] && { [ "$option" != --repo ] || [ -z "$repository" ]; }; }; then
  refuse "$USAGE"
fi

cd "$(dirname "$0")/.."
resolve_repository "$repository"
head=$(run git rev-parse HEAD)
assert_revision
read_pull_request
base=$pr_base
require_merge_queue "$base"

printf 'Checking %s at %s before queue entry, in the dev VM.\n' "$pr_url" "$head"
# The VM copy must be the PR head, unchanged, or the preflight would check
# other files. dev-vm sends the VM this checkout's git state before the command.
# One preflight at a time in the VM: every worktree shares its memory, and two
# static check runs side by side take it from the stacks. The lock is the shell's
# descriptor 8, so the kernel frees it however the preflight ends.
preflight="[ \"\$(git rev-parse HEAD)\" = $head ] && git diff --quiet HEAD -- || { echo \"The dev VM copy is not $head unchanged yet: dev-vm status\" >&2; exit 1; }; mkdir -p \"\$HOME/.archestra-dev-vm\" && exec 8> \"\$HOME/.archestra-dev-vm/preflight.lock\" && { flock -n 8 || { echo \"Another checkout has a preflight running in the dev VM: waiting for it.\" >&2; flock 8; }; } || exit 1; pnpm preflight $head"
status=0
dev-vm run "$preflight" || status=$?
[ "$status" -ne 127 ] || refuse "Cannot run dev-vm; nothing was queued."
[ "$status" -eq 0 ] || refuse "Preflight failed in the dev VM; nothing was queued."

read_pull_request
[ "$pr_base" = "$base" ] || refuse "The PR target branch changed during preflight. Inspect it before retrying."
# Refresh the target branch policy after the potentially long preflight.
require_merge_queue "$base"
assert_revision
# Queue-only: a concurrent rule change must never turn this into a direct merge.
run gh api graphql --hostname "$host" -f 'query=mutation($id:ID!, $head:GitObjectID!) {
  enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$head}) {
    mergeQueueEntry { id }
  }
}' -f "id=$pr_id" -f "head=$head" > /dev/null

queued=$(run gh api graphql --hostname "$host" -f 'query=query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      state headRefOid
      mergeQueueEntry { position }
    }
  }
}' -f "owner=$owner" -f "name=$name" -F "number=$number")
[ "$(field "$queued" .data.repository.pullRequest.headRefOid)" = "$head" ] ||
  refuse "Could not confirm queue entry for the checked revision. Inspect $pr_url before retrying."
if [ "$(field "$queued" .data.repository.pullRequest.state)" = MERGED ]; then
  printf 'Merged %s at checked PR revision %s.\n' "$pr_url" "$head"
elif [ -n "$(field "$queued" .data.repository.pullRequest.mergeQueueEntry)" ]; then
  printf 'Queued %s at %s (position %s). Monitor CI until merged.\n' "$pr_url" "$head" \
    "$(field "$queued" .data.repository.pullRequest.mergeQueueEntry.position)"
else
  refuse "GitHub has not confirmed queue entry. Inspect $pr_url before retrying."
fi
