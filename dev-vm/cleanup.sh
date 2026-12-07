#!/usr/bin/env bash
# Removes what this worktree's stack left in the dev VM outside its folder:
# its Kubernetes namespace (its database too), its bridge and its number.
# From platform/, before you remove the worktree:
#
#   dev-vm run ../dev-vm/cleanup.sh
set -uo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
state="$HOME/.archestra-dev-vm"
stack="$(awk -v dir="$repo" '$2 == dir { print $1 }' "$state/stacks" 2>/dev/null)"
[ -n "$stack" ] || { echo "cleanup.sh: this worktree has no stack."; exit 0; }

bridge=$((19009 + 1000 * stack))
pkill -f "socat TCP-LISTEN:$bridge,bind=" 2>/dev/null || true
name="archestra-dev-$(basename "$repo" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-')"
kubectl --context kind-archestra delete namespace "$name" --ignore-not-found --wait=false

exec 9> "$state/lock"
flock 9
grep -v "^$stack " "$state/stacks" > "$state/stacks.new" || true
mv "$state/stacks.new" "$state/stacks"
echo "Freed stack $stack."
