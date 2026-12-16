#!/usr/bin/env bash
# Removes what this worktree's stack left in the dev VM outside its folder:
# its lite stack's servers and state, its database, its Kubernetes namespace,
# its bridge and its number. A Tilt of this worktree stops first
# (dev-vm run tilt down). From platform/, before you remove the worktree:
#
#   dev-vm run ../dev-vm/cleanup.sh
set -uo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
state="$HOME/.archestra-dev-vm"

# The number names the database to drop, so it is read and given back under
# the lock that start.sh allocates it under: no other worktree can take the
# number, and with it the database's name, while this one is being removed.
mkdir -p "$state"
exec 9> "$state/lock"
flock 9
stack="$(awk -v dir="$repo" '$2 == dir { print $1 }' "$state/stacks" 2>/dev/null)"
[ -n "$stack" ] || { echo "cleanup.sh: this worktree has no stack."; exit 0; }

lite_state="$state/lite/$stack"
if [ -d "$lite_state" ]; then
  # Servers that still run would keep the ports and the database of a number
  # the next worktree gets: the number stays taken until they are stopped.
  if ! ARCHESTRA_DEV_LITE_STATE_DIR="$lite_state" bash "$repo/platform/scripts/dev-lite.sh" down; then
    echo "cleanup.sh: the lite stack did not stop (scripts/dev-lite.sh down). Stack $stack is kept." >&2
    exit 1
  fi
  rm -rf "$lite_state"
fi

if [ "$stack" -lt 6 ]; then bridge=$((19009 + 1000 * stack)); else bridge=$((39009 + 1000 * (stack - 6))); fi
pkill -f "socat TCP-LISTEN:$bridge,bind=" 2>/dev/null || true
name="archestra-dev-$(basename "$repo" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-')"
kubectl --context kind-archestra delete namespace "$name" --ignore-not-found --wait=false

# The database goes with the stack, as the namespace's own did. A server that
# is not running keeps it; the next stack with this number drops it first.
if ! "$repo/dev-vm/postgres.sh" dropdb "archestra_stack_$stack"; then
  echo "cleanup.sh: the database archestra_stack_$stack was not dropped (dev-vm/postgres.sh status)." >&2
fi

grep -v "^$stack " "$state/stacks" > "$state/stacks.new" || true
mv "$state/stacks.new" "$state/stacks"
echo "Freed stack $stack."
