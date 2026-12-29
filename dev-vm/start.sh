#!/usr/bin/env bash
# Gives this worktree a stack of its own in the dev VM, so several worktrees
# run side by side: a number, and from it its ports, its database, its
# Kubernetes namespace and its login cookies, written into platform/.env. Once
# per worktree, from platform/, and again after the VM restarts (the swap, the
# database server and the bridge below stop with it):
#
#   dev-vm run ../dev-vm/start.sh
#
# Then the stack itself. The lite one is plain processes, about a third of the
# memory, and what most work needs:
#
#   dev-vm run scripts/dev-lite.sh up
#
# Work that needs Kubernetes (MCP server installs, nested Agent Runtime, the
# code runtime) needs Tilt, with the same ports and database:
#
#   dev-vm run tilt up
#
# What every stack shares: the VM's memory and swap, one PostgreSQL server
# (dev-vm/postgres.sh) and the watcher that stops the servers of a stack
# nobody uses (dev-vm/idle-watch.sh).
#
# In a worktree whose platform/.env is a link to the main checkout's (what
# `git worktree add` makes here), the link does not sync: pass the file in,
# and again after you edit it.
#
#   dev-vm run ../dev-vm/start.sh --env < .env
#
# Safe to run again: the worktree keeps its number.
set -euo pipefail

env_from_stdin=
case "${1:-}" in
  "") ;;
  --env) env_from_stdin=1 ;;
  *) echo "usage: start.sh [--env < .env]" >&2; exit 1 ;;
esac

# What the port scheme below has room for.
MAX_STACKS=12
# The VM is one machine for every worktree's stack: short of memory it slows
# down for all of them. Setting a stack up installs and builds, and a Tilt
# stack holds about 3 GiB, so a new one needs that and room for a check run.
NEW_STACK_FREE_KIB=$((4 * 1024 * 1024))
# The kind network's gateway, which provision.sh fixes.
KIND_GATEWAY=172.30.0.1

repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo/platform"
command -v pnpm >/dev/null || { echo "start.sh: the VM has no dev tools yet. First: dev-vm run sudo ../dev-vm/provision.sh" >&2; exit 1; }

# One line per worktree: its number and its folder in the VM. A worktree whose
# folder is gone gives its number back.
state="$HOME/.archestra-dev-vm"
mkdir -p "$state"
exec 9> "$state/lock"
flock 9
touch "$state/stacks"
kept="$(while read -r n dir; do [ ! -d "$dir" ] || echo "$n $dir"; done < "$state/stacks")"
stack="$(awk -v dir="$repo" '$2 == dir { print $1 }' <<< "$kept")"
new_stack=
if [ -z "$stack" ]; then
  new_stack=1
  free_kib="$(awk '$1 == "MemAvailable:" { print $2; exit }' /proc/meminfo)"
  if [ "${free_kib:-$NEW_STACK_FREE_KIB}" -lt "$NEW_STACK_FREE_KIB" ]; then
    {
      echo "start.sh: the VM has $(awk -v kib="$free_kib" 'BEGIN { printf "%.1f", kib / 1048576 }') GiB of memory available, and a new stack needs 4. The stacks it has:"
      sed 's/^/  /' <<< "${kept:-  none: something else holds the memory (top)}"
      echo "Free one that is no longer used. In its worktree: dev-vm run tilt down, then dev-vm run ../dev-vm/cleanup.sh."
    } >&2
    exit 1
  fi
  for n in $(seq 0 $((MAX_STACKS - 1))); do
    grep -q "^$n " <<< "$kept" || { stack=$n; break; }
  done
  [ -n "$stack" ] || { echo "start.sh: all $MAX_STACKS stacks are taken. Free one: dev-vm run ../dev-vm/cleanup.sh in a worktree you no longer run." >&2; exit 1; }
  kept="${kept:+$kept$'\n'}$stack $repo"
fi
printf '%s\n' "$kept" > "$state/stacks"

# The swap file provision.sh made is off again after a VM restart.
if [ -f /swapfile ] && ! grep -q '^/swapfile ' /proc/swaps; then
  sudo swapon /swapfile || echo "start.sh: the kernel refused /swapfile as swap (sudo swapon /swapfile). The VM runs without swap: out of memory it stops answering." >&2
fi

# The stack's database in the VM's one PostgreSQL server, and the lite stack's
# state. Both are named by the stack's number, so a new stack first removes
# what an earlier worktree with that number left behind: a worktree whose
# folder was deleted without cleanup.sh.
database="archestra_stack_$stack"
lite_state="$state/lite/$stack"
# Without the allocation lock's descriptor: the server outlives this script.
"$repo/dev-vm/postgres.sh" start 9>&-
if [ -n "$new_stack" ]; then
  if [ -d "$lite_state" ]; then
    ARCHESTRA_DEV_LITE_STATE_DIR="$lite_state" bash scripts/dev-lite.sh down >/dev/null 2>&1 || true
    rm -rf "$lite_state"
  fi
  "$repo/dev-vm/postgres.sh" dropdb "$database"
fi
"$repo/dev-vm/postgres.sh" createdb "$database"
# Held until here: a second start.sh for this worktree, or a cleanup.sh, must
# not see the stack's number before its database is the stack's own.
flock -u 9

# A port is the usual one, plus 10000, plus 1000 for each stack: 3000 is 13000
# in stack 0 and 14000 in stack 1. The same number in the VM and on the Mac.
# Stack N's ports are the default ones moved up by 10000 + 1000 N. The app
# (3000) and the API (9000) are 6000 apart, so that holds for six stacks;
# stacks 6 to 11 are moved up by a further 20000, clear of the first six.
port() {
  if [ "$stack" -lt 6 ]; then
    echo $(($1 + 10000 + 1000 * stack))
  else
    echo $(($1 + 30000 + 1000 * (stack - 6)))
  fi
}
name="archestra-dev-$(basename "$repo" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-')"

settings="$(cat <<SETTINGS
ARCHESTRA_FRONTEND_PORT=$(port 3000)
ARCHESTRA_FRONTEND_INT_TESTS_PORT=$(port 3010)
ARCHESTRA_INTERNAL_API_BASE_URL=http://localhost:$(port 9000)
ARCHESTRA_METRICS_PORT=$(port 9050)
ARCHESTRA_DATABASE_URL=$("$repo/dev-vm/postgres.sh" url "$database")
ARCHESTRA_DEV_EXTERNAL_DATABASE=1
ARCHESTRA_DEV_LITE_STATE_DIR=$lite_state
ARCHESTRA_DEV_LITE_BACKEND_PORT=$(port 9000)
ARCHESTRA_DEV_LITE_WIREMOCK_PORT=$(port 9092)
ARCHESTRA_DEV_LITE_A2A_PORT=$(port 9191)
ARCHESTRA_DEV_LITE_KEYCLOAK_PORT=$(port 30081)
ARCHESTRA_DEV_LITE_KEYCLOAK_MANAGEMENT_PORT=$(port 30091)
ARCHESTRA_TILT_PORT=$(port 10350)
ARCHESTRA_FRONTEND_URL=http://localhost:$(port 3000)
ARCHESTRA_API_BASE_URL=http://localhost:$(port 9000)
ARCHESTRA_K8S_NAMESPACE=$name
ARCHESTRA_ORCHESTRATOR_K8S_NAMESPACE=$name
ARCHESTRA_AUTH_COOKIE_PREFIX=$name
ARCHESTRA_BETA=true
ARCHESTRA_AGENT_RUNTIME_PLATFORM_BASE_URL=http://$KIND_GATEWAY:$(port 9009)
ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE=0
SETTINGS
)"

# Your own lines stay, except the keys above: those are replaced. Where
# platform/.env is a file of the worktree's own it syncs both ways, so this is
# also the file on the Mac.
if [ -n "$env_from_stdin" ]; then
  cat > .env
  [ -s .env ] || { echo "start.sh: --env got an empty file on standard input" >&2; exit 1; }
fi
[ -f .env ] || cp .env.example .env
marker="# dev-vm/start.sh: this worktree's stack. Rewritten at every start."
tmp="$(mktemp)"
awk -F= -v marker="$marker" 'NR == FNR { managed[$1] = 1; next }
  $0 == marker || ($0 !~ /^[[:space:]]*#/ && ($1 in managed)) { next } { print }' \
  <(printf '%s\n' "$settings") .env > "$tmp"
{ cat "$tmp"; echo "$marker"; printf '%s\n' "$settings"; } > .env
rm -f "$tmp"

# Agent Runtime pods in kind call this worktree's backend back (LLM proxy, MCP
# gateway) through the kind network's gateway. The backend listens on the
# VM's localhost, so bridge the two. The bridge has a port of its own: when
# the backend starts under Tilt it kills every listener on its own port
# (dev/run-backend-dev.sh), whatever address that listener is on.
backend="$(port 9000)"
bridge="$(port 9009)"
if ! pgrep -f "socat TCP-LISTEN:$bridge,bind=$KIND_GATEWAY," >/dev/null; then
  setsid nohup socat "TCP-LISTEN:$bridge,bind=$KIND_GATEWAY,reuseaddr,fork" "TCP:127.0.0.1:$backend" \
    > /dev/null 2>&1 < /dev/null &
fi

# Dependencies, so the commit check and `dev-vm run` work before Tilt does.
pnpm install --frozen-lockfile --reporter=append-only

# The Rust add-ons the backend loads, so tests and builds work before Tilt
# does. CI's ready-made copies are x64 only, so on an ARM VM they compile; the
# Tiltfile's shared cargo folder lets a new worktree reuse earlier work.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/archestra-rs-target}"
for addon in app-runtime-rs nocturne-rs image-rs openappa-rs router-rs; do
  node scripts/napi-prebuilt.mjs "$addon" || pnpm --filter "@archestra/$addon" build:dev
done

# One watcher for the VM, whichever worktree starts it. It runs from a copy,
# so removing this worktree does not take it away; a changed script replaces
# the one that runs.
if ! cmp -s "$repo/dev-vm/idle-watch.sh" "$state/idle-watch.sh"; then
  pkill -f "^bash $state/idle-watch.sh" 2>/dev/null || true
  cp "$repo/dev-vm/idle-watch.sh" "$state/idle-watch.sh"
fi
if ! pgrep -f "^bash $state/idle-watch.sh" >/dev/null; then
  setsid nohup bash "$state/idle-watch.sh" >> "$state/idle-watch.log" 2>&1 < /dev/null &
fi

cat <<DONE

Stack $stack for $(basename "$repo"):
  App       http://localhost:$(port 3000)
  API       http://localhost:$(port 9000)
  Database  $database in the VM's PostgreSQL (dev-vm/postgres.sh status)

The stack:                 dev-vm run scripts/dev-lite.sh up
On the Mac, to open it:    dev-vm forward $(port 3000) $(port 9000)
For work that needs Kubernetes, Tilt in its place (http://localhost:$(port 10350)):
                           dev-vm run tilt up
DONE
