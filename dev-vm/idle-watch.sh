#!/usr/bin/env bash
# Stops what nobody uses in the dev VM, which is one machine for every
# worktree's stack. start.sh starts one watcher for the VM; it runs from a
# copy in ~/.archestra-dev-vm, logs to idle-watch.log beside it, and stops
# with the VM.
#
# For every lite stack (scripts/dev-lite.sh), each minute:
#   - a Vite dev server no browser is connected to for DEV_SERVER_IDLE_MIN is
#     stopped (`dev-lite.sh frontend stop`). The backend starts it again at
#     the next page request.
#   - a stack with no request to its backend, no browser and no command
#     running in its worktree for STACK_IDLE_MIN has its backend and frontend
#     stopped (`dev-lite.sh idle-stop`). `scripts/dev-lite.sh up` starts them
#     again from the builds on disk.
#
# Never a database, a build or a file; never a Tilt stack, whose resources
# belong to its Tilt; never a stack started with --e2e or --keycloak, or one a
# memory-heavy command has paused (dev-lite.sh decides both, under the stack's
# lock).
#
#   ARCHESTRA_DEV_VM_IDLE_STOP=off   in a worktree's platform/.env: this
#                                    stack is left alone
#   ARCHESTRA_DEV_VM_DEV_SERVER_IDLE_MIN, ARCHESTRA_DEV_VM_STACK_IDLE_MIN
#                                    the two limits, in the watcher's
#                                    environment (15 and 120)
set -uo pipefail

STATE="$HOME/.archestra-dev-vm"
DEV_SERVER_IDLE_MIN="${ARCHESTRA_DEV_VM_DEV_SERVER_IDLE_MIN:-15}"
STACK_IDLE_MIN="${ARCHESTRA_DEV_VM_STACK_IDLE_MIN:-120}"
INTERVAL_S="${ARCHESTRA_DEV_VM_IDLE_INTERVAL_S:-60}"

log() {
  printf '%s %s\n' "$(date '+%F %T')" "$*"
}

env_value() {
  sed -n "s/^$2=//p" "$1/platform/.env" 2>/dev/null | tail -n 1
}

# Established connections to a local port: a browser's hot-reload socket to
# the dev server, by way of the backend.
connections() {
  ss -Htn state established "( sport = :$1 )" 2>/dev/null | wc -l
}

# Requests the backend has answered, from its metrics. Empty when it does not
# answer. Health probes are not counted there; an MCP client that is
# configured for the stack and merely checks whether it is there asks for `/`
# and the OAuth discovery documents every few seconds, which is not use.
requests() {
  local metrics
  metrics="$(curl -fsS --max-time 5 "http://127.0.0.1:$1/metrics" 2>/dev/null)" || return 0
  awk '/^http_request_duration_seconds_count/ {
      if ($0 ~ /route="\/"/ || $0 ~ /route="\/\.well-known\//) next
      sum += $NF
    } END { printf "%d", sum }' <<< "$metrics"
}

# Processes working in the worktree that are not the stack's own: a shell, an
# editor's language server, a test run, an agent.
foreign_processes() {
  local repo="$1" socket="$2" pid cwd count=0
  for pid in $(pgrep -u "$(id -u)" 2>/dev/null); do
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || continue
    case "$cwd/" in "$repo"/*) ;; *) continue ;; esac
    # The stack's own: its servers, which run under its tmux server, that
    # tmux server, and the bridge start.sh keeps for the stack's pods.
    grep -qz "^TMUX=.*/$socket," "/proc/$pid/environ" 2>/dev/null && continue
    case "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" in
      "tmux -L $socket "* | "socat TCP-LISTEN:"*) continue ;;
    esac
    count=$((count + 1))
  done
  echo "$count"
}

# Minutes since the stack's marker file `$1` was last touched; the marker is
# touched whenever there was activity, and made on first sight.
idle_minutes() {
  [ -f "$1" ] || touch "$1"
  echo $((($(date +%s) - $(stat -c %Y "$1")) / 60))
}

check_stack() {
  local stack="$1" repo="$2" lite="$STATE/lite/$1" platform="$2/platform"
  [ -f "$lite/servers-started" ] || return 0
  [ "$(env_value "$repo" ARCHESTRA_DEV_VM_IDLE_STOP)" = off ] && return 0
  [ -f "$lite/idle-stopped" ] && return 0

  local socket frontend_port vite_port metrics_port
  socket="archestra-dev-lite-$(printf '%s' "$lite" | cksum | cut -d' ' -f1)"
  tmux -L "$socket" has-session -t backend 2>/dev/null || return 0
  frontend_port="$(env_value "$repo" ARCHESTRA_FRONTEND_PORT)"
  metrics_port="$(env_value "$repo" ARCHESTRA_METRICS_PORT)"
  vite_port=$((frontend_port + 2173))

  # The dev server: in use while a browser holds its hot-reload socket.
  if tmux -L "$socket" has-session -t frontend 2>/dev/null; then
    if [ "$(connections "$vite_port")" -gt 0 ]; then
      touch "$lite/dev-server-used"
    elif [ "$(idle_minutes "$lite/dev-server-used")" -ge "$DEV_SERVER_IDLE_MIN" ]; then
      log "stack $stack ($repo): no browser for ${DEV_SERVER_IDLE_MIN} min, stopping the dev server"
      (cd "$platform" && bash scripts/dev-lite.sh frontend stop) 2>&1 | sed 's/^/  /'
      rm -f "$lite/dev-server-used"
    fi
  else
    rm -f "$lite/dev-server-used"
  fi

  # The stack: in use while its backend answers requests, a browser is
  # connected, or something runs in the worktree.
  local now last
  now="$(requests "$metrics_port")"
  last="$(cat "$lite/idle-requests" 2>/dev/null)"
  if [ -z "$now" ] || [ "$now" != "$last" ] \
    || [ "$(connections "$vite_port")" -gt 0 ] \
    || [ "$(foreign_processes "$repo" "$socket")" -gt 0 ]; then
    [ -n "$now" ] && echo "$now" > "$lite/idle-requests"
    touch "$lite/stack-used"
  elif [ "$(idle_minutes "$lite/stack-used")" -ge "$STACK_IDLE_MIN" ]; then
    log "stack $stack ($repo): unused for ${STACK_IDLE_MIN} min, stopping its backend and frontend"
    (cd "$platform" && bash scripts/dev-lite.sh idle-stop) 2>&1 | sed 's/^/  /'
    rm -f "$lite/stack-used" "$lite/idle-requests"
  fi
}

pass() {
  local stack repo
  while read -r stack repo; do
    [ -n "$repo" ] && [ -d "$repo/platform" ] || continue
    check_stack "$stack" "$repo"
  done < "$STATE/stacks"
}

# Sourced by its test for the functions above.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  # Not in the worktree that started it: it would count as work there.
  cd /
  log "watching: dev servers idle ${DEV_SERVER_IDLE_MIN} min, stacks idle ${STACK_IDLE_MIN} min"
  while :; do
    [ -f "$STATE/stacks" ] && pass
    sleep "$INTERVAL_S"
  done
fi
