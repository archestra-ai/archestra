#!/usr/bin/env bash
#
# Run the Archestra dev stack as plain processes in this platform/ checkout:
# PostgreSQL, the backend and the frontend it serves. No Docker,
# kind, Helm or Tilt. A lite Agent Runtime image runs this for previews,
# manual QA, unit tests and the Playwright lite projects. Work that needs
# Kubernetes (MCP server installs, nested Agent Runtime, the code runtime)
# still needs the Tilt stack (scripts/dev-stack.sh, or a full image); MCP
# servers alone also run on Docker, with ARCHESTRA_ORCHESTRATOR_BACKEND=docker.
#
# Usage (from platform/):
#   scripts/dev-lite.sh up [--e2e] [--keycloak] [--mock-data]
#                              start PostgreSQL, migrate, start the backend
#                              and frontend, wait until they answer. --keycloak
#                              adds Keycloak with the e2e realm, for the
#                              identity-provider and JWKS specs
#   scripts/dev-lite.sh start [same options]   start without waiting
#   scripts/dev-lite.sh prepare                dependencies, prebuilt native addons,
#                              PostgreSQL and migrations only: no build and no server.
#                              An Agent Runtime's bootstrap runs this, so a pod does
#                              not build while its agent starts; `up` builds what is
#                              missing and starts the rest when the stack is needed
#   scripts/dev-lite.sh wait                   wait until backend and frontend answer
#   scripts/dev-lite.sh status                 processes, memory, disk, URLs
#   scripts/dev-lite.sh logs <component> [n]   tail a component log (db, migrate,
#                              backend, frontend, wiremock, a2a, keycloak)
#   scripts/dev-lite.sh e2e [playwright args]  run the Playwright lite projects
#                              against this stack (needs --e2e). --e2e rewrites
#                              platform/.env for the suite; delete the file to
#                              get the defaults back on the next up. With
#                              --e2e the frontend is a production build, as CI
#                              serves it; e2e scales the timeouts and workers to
#                              the CPUs available and skips the specs tagged for
#                              Kubernetes or Keycloak (E2E_UNAVAILABLE)
#   scripts/dev-lite.sh restart [options]      down, then up again
#   scripts/dev-lite.sh reload backend|frontend  restart one component, rebuilt
#                              first when it runs a build (the backend without
#                              its watcher, the frontend as a production build)
#   scripts/dev-lite.sh pause                  stop the backend and frontend servers and
#                              keep PostgreSQL and the builds: room for one command
#                              that needs the memory they hold
#   scripts/dev-lite.sh resume                 start the paused servers again from their
#                              builds, without rebuilding
#   scripts/dev-lite.sh frontend start|stop    the Vite dev server alone, in the
#                              lazy mode: the backend runs `start` at the
#                              first page request, the dev VM's idle watcher
#                              runs `stop` when no browser is connected
#   scripts/dev-lite.sh idle-stop              stop the backend and frontend of a stack
#                              nobody uses; `up` starts them again without
#                              rebuilding. The dev VM's idle watcher runs it
#   scripts/dev-lite.sh down                   stop everything; data and caches stay
#   scripts/dev-lite.sh reset                  down, then delete the database and state
#
# The database is the installed PostgreSQL (postgresql-18 with pgvector in the
# agent image), initialised under the state dir with durability settings off.
# A PGlite socket server was tried and does not work: it multiplexes every
# client through one session, so the backend's named prepared statements and
# concurrent transactions collide (see dev/lite-runtime/README.md).
#
# Several stacks run side by side on one machine when each has a state dir
# and ports of its own: the dev VM gives every worktree both (dev-vm/start.sh
# writes them to platform/.env). The settings marked [.env] are read from
# platform/.env when the environment does not set them, so `up` in a worktree
# finds its own stack without being told.
#
# Environment:
#   ARCHESTRA_DEV_LITE_STATE_DIR [.env]
#       data, logs, pid files (default $HOME/.archestra-dev-lite)
#   ARCHESTRA_DEV_LITE_DB_PORT
#       PostgreSQL port (5432)
#   ARCHESTRA_DEV_EXTERNAL_DATABASE [.env]
#       set: the database is ARCHESTRA_DATABASE_URL in platform/.env, on a
#       server this stack does not own (the dev VM's, dev-vm/postgres.sh). The
#       stack never starts, stops or initialises PostgreSQL and leaves the URL
#       alone
#   ARCHESTRA_DEV_LITE_BACKEND_PORT [.env], ARCHESTRA_METRICS_PORT [.env],
#   ARCHESTRA_DEV_LITE_WIREMOCK_PORT [.env], ARCHESTRA_DEV_LITE_A2A_PORT [.env],
#   ARCHESTRA_DEV_LITE_KEYCLOAK_PORT [.env],
#   ARCHESTRA_DEV_LITE_KEYCLOAK_MANAGEMENT_PORT [.env]
#       the API's former port (9000), the metrics port (9050) and the ports of
#       the --e2e and --keycloak sidecars (9092, 9191, 30081, 30091)
#   ARCHESTRA_DEV_LITE_WIREMOCK_JAR
#       WireMock standalone jar for --e2e (default: the jar .agents/setup
#       installs in an Amp orb, the version the lite image pins)
#   ARCHESTRA_DEV_LITE_KEYCLOAK_DIST
#       an unpacked Keycloak distribution for --keycloak (default: the pinned
#       release, downloaded into the state dir on first use; needs Java 21)
#   ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL
#       backend log level (info; Tilt uses debug). Above info the backend does
#       not say that its Kubernetes runtime runs: e2e skips what needs it.
#   ARCHESTRA_DEV_LITE_KUBERNETES_WAIT
#       seconds that e2e waits for the Kubernetes runtime to say whether it
#       runs (default 60)
#   ARCHESTRA_DEV_BACKEND_WATCH
#       true: tsdown --watch rebuilds and restarts the backend on every save and
#       keeps the build resident (about 1.2 GB); false: build once (3 s) and run
#       the server alone, `reload backend` rebuilds. Default false inside an
#       Agent Runtime and in the dev VM, true elsewhere.
#   ARCHESTRA_DEV_LITE_SOURCE_MAPS
#       true: the backend server (without the watcher) runs with
#       --enable-source-maps, about 300 MB more at idle, and the frontend's
#       production build writes source maps. Default false inside an Agent
#       Runtime and in the dev VM, true elsewhere.
#   ARCHESTRA_DEV_LITE_FRONTEND
#       dev: the Vite dev server behind the backend, with hot reload; lazy:
#       the same, but the dev server (about 1 GB) starts when a page is first
#       requested and the dev VM's idle watcher stops it when no browser is
#       connected; build: a production build the backend serves (`reload
#       frontend` rebuilds it after changes). Default build inside an Agent
#       Runtime, lazy in the dev VM, dev elsewhere. --e2e always builds.
#   ARCHESTRA_DEV_LITE_KUBECONFIG
#       kubeconfig for the MCP orchestrator (default: none, orchestrator
#       disabled); kept for later reloads of this stack, never written to .env
#   ARCHESTRA_ORCHESTRATOR_BACKEND=docker [.env], DOCKER_HOST [.env]
#       run MCP servers as containers of this Docker engine (default
#       unix:///var/run/docker.sock), without Kubernetes; the engine is kept
#       for later reloads and resumes of this stack until `down`
#   ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL, ARCHESTRA_DEV_LITE_PUBLIC_API_URL
#       browser-facing origins when the stack is reached through a tunnel
#   ARCHESTRA_DEV_LITE_BANNER
#       one line shown in the UI banner
#   ARCHESTRA_DEV_AUTO_LOGIN_EMAIL
#       dev auto-login (default admin@example.com; empty disables)
#   ARCHESTRA_FRONTEND_PORT [.env]
#       the port of the app and the API (3000). The API also answers on its
#       former port, 9000, which is deprecated

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLATFORM_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PLATFORM_DIR/.env"

env_value() {
  local line
  line="$(grep "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%\"}"
  line="${line#\"}"
  printf '%s' "$line"
}

# The value of $1 in .env as the backend's dotenv reads it: `export ` before
# the name may be there, `=` or `:` with spaces around it, a value in
# double, single or back quotes up to its closing quote, else the text
# before a comment without the spaces around it. Only for the settings the
# backend reads: what this script and heavy-lane.ts share stays env_value.
dotenv_value() {
  [ -f "$ENV_FILE" ] || return 0
  # The pattern of a line of dotenv 17, which the backend reads .env with:
  # a value may start on the next line, a value in quotes may go on over
  # lines (an assignment inside it is no setting), the last one wins.
  perl -e '
    use Encode qw(decode encode);
    my ($key, $path) = @ARGV;
    open(my $file, "<:raw", $path) or exit 3;
    local $/;
    # Read as the text it is, with the white space of JavaScript, as
    # dotenv reads it: a no-break space around a value is no part of it.
    my $src = decode("UTF-8", scalar <$file>);
    my $ws = "[\\t\\n\\x{0B}\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]";
    $src =~ s/\r\n?/\n/g;
    my $out;
    # A line begins and ends at a line or paragraph separator too, as in
    # JavaScript.
    my $bol = "(?:\\A|(?<=[\\n\\x{2028}\\x{2029}]))";
    my $eol = "(?=[\\n\\x{2028}\\x{2029}]|\\z)";
    while ($src =~ /$bol$ws*(?:export$ws+)?([A-Za-z0-9_.-]+)(?:$ws*=$ws*?|:$ws+?)($ws*\x27(?:\\\x27|[^\x27])*\x27|$ws*"(?:\\"|[^"])*"|$ws*`(?:\\`|[^`])*`|[^#\r\n]+)?$ws*(?:#[^\n\r\x{2028}\x{2029}]*)?$eol/g) {
      my ($name, $value) = ($1, defined $2 ? $2 : "");
      next unless $name eq $key;
      $value =~ s/^$ws+|$ws+$//g;
      my $quote = substr($value, 0, 1);
      $value =~ s/^([\x27"`])([\s\S]*)\1$/$2/mg;
      if ($quote eq "\"") { $value =~ s/\\n/\n/g; $value =~ s/\\r/\r/g; }
      $out = $value;
    }
    print encode("UTF-8", $out) if defined $out;
  ' "$1" "$ENV_FILE"
}

# The value the backend reads for $1: the environment wins over .env, as
# dotenv does not replace a variable that is set.
effective_value() {
  if [ -n "${!1+set}" ]; then
    printf '%s' "${!1}"
  else
    dotenv_value "$1"
  fi
}

# What tells this stack from another on the same machine comes from the
# checkout's own .env when the environment does not say: a value set in the
# environment, even an empty one, wins.
for setting in ARCHESTRA_DEV_LITE_STATE_DIR ARCHESTRA_DEV_EXTERNAL_DATABASE ARCHESTRA_FRONTEND_PORT \
  ARCHESTRA_METRICS_PORT ARCHESTRA_DEV_LITE_BACKEND_PORT ARCHESTRA_DEV_LITE_WIREMOCK_PORT \
  ARCHESTRA_DEV_LITE_A2A_PORT ARCHESTRA_DEV_LITE_KEYCLOAK_PORT ARCHESTRA_DEV_LITE_KEYCLOAK_MANAGEMENT_PORT; do
  if [ -z "${!setting+set}" ] && [ -n "$(env_value "$setting")" ]; then
    export "$setting=$(env_value "$setting")"
  fi
done
unset setting

DEFAULT_STATE_DIR="$HOME/.archestra-dev-lite"
STATE_DIR="${ARCHESTRA_DEV_LITE_STATE_DIR:-$DEFAULT_STATE_DIR}"
LOG_DIR="$STATE_DIR/logs"
# The frontend's production build, which the backend serves.
FRONTEND_DIST_DIR="$PLATFORM_DIR/frontend/dist"
# Which frontend is running (dev, build or e2e): recorded when it starts, so
# reload and up --e2e keep or change it on purpose.
FRONTEND_MODE_FILE="$STATE_DIR/frontend-mode"
# How the running backend serves the frontend, recorded when it starts: `dev`
# (it forwards to the Vite dev server) or `built` (it serves the build). A
# backend serves one of them from start to exit.
BACKEND_SERVES_FILE="$STATE_DIR/backend-serves"
# "on" or "off": whether the running backend started with Kubernetes, for
# `e2e`, which skips the specs that need it when it is off.
BACKEND_KUBERNETES_FILE="$STATE_DIR/backend-kubernetes"
# Whether Keycloak is part of this stack: written by `up --keycloak` once it
# starts, removed by `down`. Readiness and `e2e` fail when a requested Keycloak
# is not running, instead of treating it as never asked for.
KEYCLOAK_REQUESTED_FILE="$STATE_DIR/keycloak-requested"
# Written by `pause` with the frontend mode it stopped (or `none`), removed by
# `resume`/`up`/`down`: the servers were stopped on purpose, to give one
# memory-heavy command their memory, and come back from the same builds.
PAUSED_FILE="$STATE_DIR/paused"
# Written by `idle-stop` with what it stopped, in the format of the pause
# marker, and removed by `up` and `down`: the servers were stopped because
# nobody used the stack, and `up` starts them from the same builds.
IDLE_FILE="$STATE_DIR/idle-stopped"
# Written whenever a backend or frontend session starts, with the platform/
# directory it serves, and removed by `down`: after `prepare` alone there is
# nothing to wait for yet, and `pause`/`resume` from another checkout (a
# worktree's type check) act on the checkout that runs the stack.
SERVERS_FILE="$STATE_DIR/servers-started"
PGDATA="$STATE_DIR/postgres"
DB_PORT="${ARCHESTRA_DEV_LITE_DB_PORT:-5432}"
DB_USER=archestra
DB_NAME=archestra_dev
DB_PASSWORD=archestra_dev_password
# The API's former port, which the backend still answers on (deprecated).
BACKEND_PORT="${ARCHESTRA_DEV_LITE_BACKEND_PORT:-9000}"
METRICS_PORT="${ARCHESTRA_METRICS_PORT:-9050}"
# The port of the app and the API.
FRONTEND_PORT="${ARCHESTRA_FRONTEND_PORT:-3000}"
# The Vite dev server's own port, in dev mode. Browsers use FRONTEND_PORT.
VITE_PORT=$((FRONTEND_PORT + 2173))
WIREMOCK_PORT="${ARCHESTRA_DEV_LITE_WIREMOCK_PORT:-9092}"
A2A_PORT="${ARCHESTRA_DEV_LITE_A2A_PORT:-9191}"
KEYCLOAK_PORT="${ARCHESTRA_DEV_LITE_KEYCLOAK_PORT:-30081}"
# Keycloak's management interface would otherwise take the backend's :9000.
KEYCLOAK_MANAGEMENT_PORT="${ARCHESTRA_DEV_LITE_KEYCLOAK_MANAGEMENT_PORT:-30091}"
KEYCLOAK_VERSION=26.8.1
KEYCLOAK_SHA256=4e2740b181faa2ea623a1c2ecf00855935311e546046e2f857615a47ed24cbe8
KEYCLOAK_REALM_FILE="$PLATFORM_DIR/helm/e2e-tests/files/archestra-realm.json"
# One tmux server per state dir, so a stack's `down` ends its own sessions and
# no other stack's.
if [ "$STATE_DIR" = "$DEFAULT_STATE_DIR" ]; then
  TMUX_SOCKET=archestra-dev-lite
else
  TMUX_SOCKET="archestra-dev-lite-$(printf '%s' "$STATE_DIR" | cksum | cut -d' ' -f1)"
fi
CRATES=(app-runtime-rs nocturne-rs image-rs openappa-rs router-rs)

usage() {
  sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

die() {
  echo "dev-lite: $*" >&2
  exit 1
}

log() {
  echo "→ $*" >&2
}

# Without the stack lock's descriptor (stack_lock): the tmux server this
# starts would otherwise hold the lock for as long as it lives.
tmx() {
  env -u ARCHESTRA_DEV_LITE_LOCK_HELD tmux -L "$TMUX_SOCKET" "$@" 7>&-
}

# One at a time per stack for what stops and starts its servers: `up`,
# `down`, `restart` and `reload` (the developer), `pause` and `resume` (a
# memory-heavy command), `idle-stop` and `frontend stop` (the dev VM's idle
# watcher), `frontend start` (the backend, at a page request). Held until the
# script exits. Without flock (macOS) there is one stack and no watcher.
#
# A command this script runs can run the script again: `up` installs through
# the heavy lane, which pauses the stack when memory is short. That child is
# part of the command that holds the lock and does not wait for it; the
# servers, which tmux starts, are not (tmx).
stack_lock() {
  [ "${ARCHESTRA_DEV_LITE_LOCK_HELD:-}" != "$STATE_DIR" ] || return 0
  command -v flock >/dev/null 2>&1 || return 0
  mkdir -p "$STATE_DIR"
  exec 7>> "$STATE_DIR/stack.lock"
  flock 7
  export ARCHESTRA_DEV_LITE_LOCK_HELD="$STATE_DIR"
}

# The dev VM (dev-vm/start.sh marks it): one machine for every worktree's
# stack, so a stack runs as lean as inside an Agent Runtime.
on_shared_machine() {
  [ -f "$HOME/.archestra-dev-vm/stacks" ]
}

# The database is on a server this stack does not own.
external_database() {
  [ -n "${ARCHESTRA_DEV_EXTERNAL_DATABASE:-}" ]
}

require_platform_dir() {
  [ -f "$PLATFORM_DIR/Tiltfile" ] && [ -d "$PLATFORM_DIR/backend" ] \
    || die "not an Archestra platform/ directory: $PLATFORM_DIR"
}

database_url() {
  if external_database; then
    env_value ARCHESTRA_DATABASE_URL
    return
  fi
  printf 'postgresql://%s:%s@127.0.0.1:%s/%s?schema=public' "$DB_USER" "$DB_PASSWORD" "$DB_PORT" "$DB_NAME"
}

# --- .env ------------------------------------------------------------------

# ARCHESTRA_INTERNAL_API_BASE_URL with this stack's former API port: the
# one of .env with its port replaced (its scheme, host and path stay), else
# the loopback address.
internal_api_url() {
  local url
  url="$(effective_value ARCHESTRA_INTERNAL_API_BASE_URL)" || url=""
  with_backend_port "$url"
}

# The URL $1 with the port of this stack's backend, or the loopback with it.
with_backend_port() {
  local url="$1" scheme rest authority tail host
  if [[ "$url" =~ ^([A-Za-z][A-Za-z0-9+.-]*://)(.*)$ ]]; then
    scheme="${BASH_REMATCH[1]}"
    rest="${BASH_REMATCH[2]}"
    # The authority ends at the first /, ? or #: the path, the query and
    # the fragment stay as they are.
    authority="${rest%%[/?#]*}"
    tail="${rest#"$authority"}"
    host="${authority##*@}"
    if [[ "$host" =~ ^(\[[^]]+\])(:[0-9]*)?$ ]] || [[ "$host" =~ ^([^:]+)(:[0-9]*)?$ ]]; then
      printf '%s%s:%s%s' "$scheme" "${BASH_REMATCH[1]}" "$BACKEND_PORT" "$tail"
      return
    fi
  fi
  printf 'http://127.0.0.1:%s' "$BACKEND_PORT"
}

# The kubeconfig of this lite stack, as an absolute path: the backend runs
# in backend/, not in platform/. One given now (ARCHESTRA_DEV_LITE_KUBECONFIG,
# or an exported ARCHESTRA_ORCHESTRATOR_KUBECONFIG) is kept with the stack's
# state once Kubernetes runs with it (start_backend), so a reload and a
# resume use it too; `down`, an empty ARCHESTRA_DEV_LITE_KUBECONFIG and a
# start that turns Kubernetes off forget it. Empty: none.
lite_kubeconfig() {
  # A resume starts the stack as it was: the kubeconfig kept, never one
  # given in the environment of whoever resumes it (a relative path there
  # names a file of another folder).
  if [ "${STACK_AS_KEPT:-0}" = 1 ]; then
    if [ -f "$STATE_DIR/kubeconfig-path" ]; then cat "$STATE_DIR/kubeconfig-path"; fi
    return
  fi
  # Set and empty: none, and the one kept is forgotten.
  if [ -n "${ARCHESTRA_DEV_LITE_KUBECONFIG+set}" ] && [ -z "$ARCHESTRA_DEV_LITE_KUBECONFIG" ]; then
    rm -f "$STATE_DIR/kubeconfig-path"
    return
  fi
  local given="${ARCHESTRA_DEV_LITE_KUBECONFIG:-${ARCHESTRA_ORCHESTRATOR_KUBECONFIG:-}}"
  if [ -n "$given" ]; then
    case "$given" in
      /*) ;;
      *) given="$PWD/$given" ;;
    esac
    printf '%s' "$given"
  elif [ -f "$STATE_DIR/kubeconfig-path" ]; then
    cat "$STATE_DIR/kubeconfig-path"
  fi
}

# The Docker engine this stack runs MCP servers on, or nothing when it does
# not use Docker. Kept until `down`, so a reload or a resume from another
# shell never moves to another engine, where its containers are not.
lite_docker_host() {
  local kept="" backend
  if [ -f "$STATE_DIR/docker-host" ]; then kept="$(cat "$STATE_DIR/docker-host")"; fi
  if [ "${STACK_AS_KEPT:-0}" = 1 ]; then
    printf '%s' "$kept"
    return
  fi
  backend="$(effective_value ARCHESTRA_ORCHESTRATOR_BACKEND | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" || backend=kubernetes
  case "$backend" in
    docker) ;;
    "") printf '%s' "$kept"; return ;;
    kubernetes) return ;;
    *) log "ARCHESTRA_ORCHESTRATOR_BACKEND must be kubernetes or docker, got $backend" >&2; return 1 ;;
  esac
  local given
  given="$(effective_value DOCKER_HOST)"
  if [ -n "$kept" ] && [ -n "$given" ] && [ "$given" != "$kept" ]; then
    log "this stack stays on the Docker engine at $kept; run down first to move it to $given" >&2
  fi
  printf '%s' "${kept:-${given:-unix:///var/run/docker.sock}}"
}

set_env_kv() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  { grep -v "^${key}=" "$ENV_FILE" || true; printf '%s=%s\n' "$key" "$value"; } > "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}

unset_env_key() {
  local tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  { grep -v "^$1=" "$ENV_FILE" || true; } > "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}

ensure_env() {
  local e2e="$1" keycloak="$2" email origins=()
  # A worktree bootstrap links .env to the main checkout's file; this stack
  # must not rewrite that one.
  if [ -L "$ENV_FILE" ]; then
    cp -L "$ENV_FILE" "$ENV_FILE.dev-lite" && mv -f "$ENV_FILE.dev-lite" "$ENV_FILE"
    log "replaced the linked .env with a copy for this stack"
  fi
  if [ ! -f "$ENV_FILE" ]; then
    cp "$PLATFORM_DIR/.env.example" "$ENV_FILE"
    log "created .env from .env.example"
  fi
  if external_database; then
    [ -n "$(database_url)" ] || die "ARCHESTRA_DEV_EXTERNAL_DATABASE is set, and $ENV_FILE has no ARCHESTRA_DATABASE_URL"
  else
    set_env_kv ARCHESTRA_DATABASE_URL "$(database_url)"
  fi
  # The settings of the orchestrator stay out of .env, which the checkout's
  # Tilt stack reads too: start_backend gives them to the lite backend.
  email="${ARCHESTRA_DEV_AUTO_LOGIN_EMAIL-admin@example.com}"
  if [ -n "$email" ]; then
    set_env_kv ARCHESTRA_AUTH_DEV_AUTO_AUTHENTICATE_EMAIL "$email"
  else
    unset_env_key ARCHESTRA_AUTH_DEV_AUTO_AUTHENTICATE_EMAIL
  fi
  if [ "$e2e" = 1 ]; then
    apply_e2e_env
  fi
  # Origins the auth server trusts besides the frontend's own: the tunnel's
  # browser-facing origin, and Keycloak's for the sign-in redirect back.
  if [ -n "${ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL:-}" ]; then
    set_env_kv ARCHESTRA_FRONTEND_URL "$ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL"
    origins+=("$ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL" "http://localhost:$FRONTEND_PORT" "http://127.0.0.1:$FRONTEND_PORT")
  fi
  if [ "$keycloak" = 1 ]; then
    origins+=("http://localhost:$KEYCLOAK_PORT" "http://127.0.0.1:$KEYCLOAK_PORT")
  fi
  if [ ${#origins[@]} -gt 0 ]; then
    set_env_kv ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS "$(IFS=,; printf '%s' "${origins[*]}")"
  fi
  if [ -n "${ARCHESTRA_DEV_LITE_PUBLIC_API_URL:-}" ]; then
    set_env_kv ARCHESTRA_API_BASE_URL "$ARCHESTRA_DEV_LITE_PUBLIC_API_URL"
  fi
  if [ -n "${ARCHESTRA_DEV_LITE_BANNER:-}" ]; then
    set_env_kv ARCHESTRA_SITE_NOTIFICATION_MESSAGE "\"$(printf '%s' "$ARCHESTRA_DEV_LITE_BANNER" | tr -d '"')\""
  fi
}

# The Playwright lite projects expect the platform configured as in
# scripts/e2e-lite-platform.env. Reuse that file so the two cannot drift;
# only the container-only lines and the sidecar hostnames change.
apply_e2e_env() {
  local line key value
  while IFS= read -r line; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      ARCHESTRA_QUICKSTART|ARCHESTRA_AUTH_SECRET|ARCHESTRA_FRONTEND_URL|ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS) continue ;;
    esac
    value="${value//http:\/\/e2e-tests-wiremock:8080/http://127.0.0.1:$WIREMOCK_PORT}"
    set_env_kv "$key" "$value"
  done < "$SCRIPT_DIR/e2e-lite-platform.env"
  # The specs sign in themselves, so the dev auto-login must stay off.
  unset_env_key ARCHESTRA_AUTH_DEV_AUTO_AUTHENTICATE_EMAIL
  log "applied the e2e-lite platform environment (providers → WireMock on :$WIREMOCK_PORT)"
}

# --- processes -------------------------------------------------------------

session_alive() {
  tmx has-session -t "=$1" 2>/dev/null
}

session_pid() {
  tmx list-panes -t "=$1" -F '#{pane_pid}' 2>/dev/null | head -n 1 || true
}

# Each component runs in its own tmux session: a shell tool that cleans up
# its command's process group then cannot stop the stack, and the session
# can be attached for a look. Output goes to the component's log file.
start_session() {
  local name="$1" dir="$2" cmd="$3"
  if session_alive "$name"; then
    log "$name already running"
    return 0
  fi
  mkdir -p "$LOG_DIR"
  case "$name" in
    backend | frontend) printf '%s\n' "$PLATFORM_DIR" > "$SERVERS_FILE" ;;
  esac
  # One log per run: readiness checks must not read an earlier run's crash.
  if [ -f "$LOG_DIR/$name.log" ]; then mv -f "$LOG_DIR/$name.log" "$LOG_DIR/$name.previous.log"; fi
  tmx new-session -d -s "$name" -c "$dir" \
    "exec bash -c $(printf '%q' "$cmd") >> $(printf '%q' "$LOG_DIR/$name.log") 2>&1"
}

# tmux makes the pane process a session leader, so its pid is the process
# group of everything it started.
# PostgreSQL and the rest get 15 s for a clean shutdown; a dev backend gets 5 s,
# like Tilt's runner (dev/run-backend-dev.sh).
stop_session() {
  local name="$1" pid polls=30
  [ "$name" = backend ] && polls=10
  pid="$(session_pid "$name")"
  if [ -n "$pid" ]; then
    kill -TERM -- "-$pid" 2>/dev/null || true
    for _ in $(seq 1 "$polls"); do
      group_alive "$pid" || break
      sleep 0.5
    done
    group_alive "$pid" && kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  tmx kill-session -t "=$name" 2>/dev/null || true
}

# A process of the group that has not exited. Exited ones linger as zombies
# until PID 1 reaps them, and a container whose PID 1 never does (a plain
# `sleep`) would otherwise make every stop wait out its cap.
group_alive() {
  ps -e -o pgid=,stat= | awk -v group="$1" '$1 == group && $2 !~ /^Z/ { found = 1 } END { exit !found }'
}

tree_rss_mb() {
  ps -e -o pid=,ppid=,rss= | awk -v root="$1" '
    { pid[NR] = $1; ppid[NR] = $2; rss[NR] = $3 }
    END {
      set[root] = 1; changed = 1
      while (changed) {
        changed = 0
        for (i = 1; i <= NR; i++)
          if (!(pid[i] in set) && (ppid[i] in set)) { set[pid[i]] = 1; changed = 1 }
      }
      for (i = 1; i <= NR; i++) if (pid[i] in set) sum += rss[i]
      printf "%d", sum / 1024
    }'
}

# --- database --------------------------------------------------------------

db_ready() {
  if external_database; then
    # The stack's own database on that server, not only the server. psql does
    # not know the URL's `schema` parameter.
    local url
    url="$(database_url)"
    psql "${url%%\?*}" -tAc 'select 1' >/dev/null 2>&1
    return
  fi
  pg_isready -q -h 127.0.0.1 -p "$DB_PORT" 2>/dev/null
}

postgres_pid() {
  [ -s "$PGDATA/postmaster.pid" ] && head -n 1 "$PGDATA/postmaster.pid" || true
}

start_postgres() {
  if external_database; then
    command -v psql >/dev/null 2>&1 || die "psql is not on PATH (postgresql-18)"
    db_ready || die "the database in ARCHESTRA_DATABASE_URL does not answer; in the dev VM, dev-vm/start.sh starts the server and makes it"
    return 0
  fi
  command -v initdb >/dev/null 2>&1 \
    || die "PostgreSQL binaries are not on PATH (postgresql-18)"
  mkdir -p "$LOG_DIR"
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    log "initialising PostgreSQL in $PGDATA"
    initdb -D "$PGDATA" -U "$DB_USER" --auth=trust -E UTF8 > "$LOG_DIR/db-initdb.log" 2>&1
  fi
  if pg_ctl -D "$PGDATA" status >/dev/null 2>&1; then
    log "postgres already running"
  else
    # A single developer's database: small buffers, no durability guarantees.
    # The time zone is UTC, as in a deployment: initdb takes the machine's,
    # and the columns without a zone hold UTC, so on a machine in another
    # zone every `now()` the server compares them with is hours off (a setup
    # made a moment ago reads as expired, and its approval is refused).
    pg_ctl -D "$PGDATA" -w -t 90 -l "$LOG_DIR/db.log" -o "-p $DB_PORT -k $STATE_DIR \
      -c listen_addresses=127.0.0.1 -c shared_buffers=${ARCHESTRA_DEV_LITE_PG_SHARED_BUFFERS:-64MB} \
      -c max_connections=${ARCHESTRA_DEV_LITE_PG_MAX_CONNECTIONS:-60} -c fsync=off -c synchronous_commit=off \
      -c full_page_writes=off -c log_min_messages=warning -c log_checkpoints=off \
      -c timezone=UTC -c log_timezone=UTC" start >> "$LOG_DIR/db-ctl.log" 2>&1 7>&-
  fi
  psql -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d postgres -tAc \
    "select 1 from pg_database where datname='$DB_NAME'" | grep -qx 1 \
    || createdb -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" "$DB_NAME"
}

wait_for_db() {
  for _ in $(seq 1 90); do
    db_ready && return 0
    sleep 1
  done
  external_database && die "the database in ARCHESTRA_DATABASE_URL did not answer"
  tail -n 30 "$LOG_DIR/db.log" >&2 2>/dev/null || true
  die "database did not answer on 127.0.0.1:$DB_PORT"
}

migrate() {
  log "running migrations"
  (cd "$PLATFORM_DIR/backend" && pnpm db:migrate) > "$LOG_DIR/migrate.log" 2>&1 \
    || { tail -n 40 "$LOG_DIR/migrate.log" >&2; die "migrations failed"; }
}

# --- checkout preparation --------------------------------------------------

install_dependencies() {
  log "pnpm install"
  (cd "$PLATFORM_DIR" && CI=true pnpm install --frozen-lockfile) > "$LOG_DIR/pnpm-install.log" 2>&1 \
    || { tail -n 40 "$LOG_DIR/pnpm-install.log" >&2; die "pnpm install failed"; }
}

# The backend lazily loads NAPI addons whose .node binaries are gitignored and
# never built by pnpm install. Install the prebuilt ones published for main's
# archestra-rs tree (scripts/napi-prebuilt.mjs, about a second). Those still
# missing (a changed archestra-rs tree, or none published) are built by `up`,
# with the other builds: never by `prepare`, which runs beside the agent.
install_native_addons() {
  (cd "$PLATFORM_DIR" && node scripts/napi-prebuilt.mjs "${CRATES[@]}") >&2 || true
}

# Restore before the agent edits source; later checks reuse the compiler's
# incremental state. A missing publication never makes bootstrap compile.
install_backend_declarations() {
  (cd "$PLATFORM_DIR" && node --import tsx scripts/heavy-lane.ts \
    --label "backend declaration cache" --peak-gib 0.8 \
    -- node scripts/backend-types-prebuilt.mjs install) >&2 || true
}

# The crates whose addon is not built, one per line.
missing_native_addons() {
  local crate
  for crate in "${CRATES[@]}"; do
    ls "$PLATFORM_DIR/archestra-rs/$crate"/*.node >/dev/null 2>&1 || echo "$crate"
  done
}

# Several minutes of cargo, more on a small pod: one crate at a time, as the
# other builds run.
build_native_addons() {
  local crate filters=()
  while IFS= read -r crate; do
    filters+=("--filter" "@archestra/$crate")
  done < <(missing_native_addons)
  [ ${#filters[@]} -eq 0 ] && return 0
  command -v cargo >/dev/null 2>&1 \
    || die "Rust toolchain not found; cannot build ${filters[*]}"
  # Each napi build asks rustup for the components in rust-toolchain.toml;
  # install them once first.
  (cd "$PLATFORM_DIR" && rustup show > /dev/null 2>&1) || true
  log "building native addons (several minutes): ${filters[*]}"
  (cd "$PLATFORM_DIR" && pnpm --workspace-concurrency=1 "${filters[@]}" build:dev) > "$LOG_DIR/napi-build.log" 2>&1 \
    || { tail -n 40 "$LOG_DIR/napi-build.log" >&2; die "native addon build failed"; }
}

# --- application -----------------------------------------------------------

# The builds run one after the other, and before the servers start, so their
# memory peaks never add up in a small pod.

# A survivor from an earlier run keeps a port bound and the next server dies
# with EADDRINUSE, so sweep the dev ports before starting (as
# dev/run-backend-dev.sh does under Tilt). Only this stack's survivors: on a
# machine with several stacks a listener that runs from another checkout is
# another stack's server, and the port is the mistake.
free_ports() {
  local port pid pids
  command -v lsof > /dev/null 2>&1 || return 0
  for port in "$@"; do
    pids="$(lsof -t -i "tcp:$port" -s tcp:LISTEN 2>/dev/null || true)"
    [ -n "$pids" ] || continue
    for pid in $pids; do
      own_process "$pid" \
        || die "port $port is held by process $pid ($(ps -o args= -p "$pid" 2>/dev/null | cut -c1-80)), which is not this stack's: stop it, or give this stack another port"
    done
    log "killing stale listener(s) on :$port: $pids"
    # shellcheck disable=SC2086
    kill -TERM $pids 2>/dev/null || true
    sleep 1
  done
}

# Whether a process runs from this checkout or this stack's state dir. A
# process's folder is reported with its links resolved, so both are compared
# that way too.
own_process() {
  local cwd platform state
  platform="$(cd "$PLATFORM_DIR" && pwd -P)"
  state="$(cd "$STATE_DIR" 2>/dev/null && pwd -P || echo "$STATE_DIR")"
  cwd="$(readlink "/proc/$1/cwd" 2>/dev/null || lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
  case "$cwd/" in
    "$platform"/* | "$state"/* | "$PLATFORM_DIR"/* | "$STATE_DIR"/*) return 0 ;;
  esac
  case "$(ps -o args= -p "$1" 2>/dev/null)" in
    *"$platform"/* | *"$state"/* | *"$PLATFORM_DIR"/* | *"$STATE_DIR"/*) return 0 ;;
  esac
  return 1
}

# The backend and the Vite dev server run their commands directly. Tilt goes
# through `pnpm dev --filter`, which costs four extra Node processes per server
# (pnpm, turbo, pnpm again, the pnpm shim) and about 1 GB of RSS in total. The
# turbo `dev` task has no dependencies, so nothing is skipped.
backend_watch() {
  local watch="${ARCHESTRA_DEV_BACKEND_WATCH:-}"
  if [ -z "$watch" ]; then
    # Inside an Agent Runtime and in the dev VM the agent reloads on demand;
    # elsewhere keep the watcher.
    if in_agent_runtime || on_shared_machine; then watch=false; else watch=true; fi
  fi
  [ "$watch" != false ]
}

# Without the watcher the backend is built here, in the foreground, so the
# build never overlaps the frontend's. The watcher builds in its own session.
build_backend() {
  local started=$SECONDS dist="$PLATFORM_DIR/backend/dist" kept="$STATE_DIR/backend-dist.previous"
  log "building the backend; log in $LOG_DIR/backend-build.log"
  # tsdown empties dist/ before it compiles: keep the last build, so a failed
  # one leaves a backend to start again.
  rm -rf "$kept"
  if [ -f "$dist/server.mjs" ]; then
    mkdir -p "$STATE_DIR" && cp -a "$dist" "$kept" || die "could not keep the last backend build"
  fi
  if ! (cd "$PLATFORM_DIR/backend" && ./node_modules/.bin/tsdown) > "$LOG_DIR/backend-build.log" 2>&1; then
    tail -n 30 "$LOG_DIR/backend-build.log" >&2
    if [ -d "$kept" ]; then
      rm -rf "$dist" && mv "$kept" "$dist" && log "kept the last backend build"
    fi
    die "backend build failed"
  fi
  rm -rf "$kept"
  log "backend built in $((SECONDS - started)) s"
}

start_backend() {
  # A running server owns the ports: freeing them first would kill it.
  if session_alive backend; then
    log "backend already running"
    return 0
  fi
  # However it is started, the stack is no longer stopped as unused.
  rm -f "$IDLE_FILE"
  free_ports "$FRONTEND_PORT" "$BACKEND_PORT" "$METRICS_PORT"
  # It serves the frontend too: the build in build and e2e mode, the Vite dev
  # server's pages in dev and lazy mode. In lazy mode it also starts that
  # server, at the first page request.
  # The backend also listens on the port of ARCHESTRA_INTERNAL_API_BASE_URL
  # (the API's former port): a .env copied from another checkout names 9000,
  # which another stack may hold. Each stack gets its own port; a host named
  # there (host.docker.internal, for containers) stays.
  # The address the backend gives containers for its API: a resume keeps
  # the stack's, whatever the environment of whoever resumes it says.
  local internal
  if [ "${STACK_AS_KEPT:-0}" = 1 ] && [ -s "$STATE_DIR/internal-api-url" ]; then
    # Its host and path; the port is the backend's, which the stack has.
    internal="$(with_backend_port "$(cat "$STATE_DIR/internal-api-url")")"
  else
    internal="$(internal_api_url)"
  fi
  local serves=built frontend_env="ARCHESTRA_PORT=$FRONTEND_PORT ARCHESTRA_DEPRECATED_API_PORT=$BACKEND_PORT ARCHESTRA_INTERNAL_API_BASE_URL=$(printf '%q' "$internal")"
  if dev_server_mode "$(frontend_mode)"; then
    serves=dev
    frontend_env="$frontend_env ARCHESTRA_FRONTEND_DEV_SERVER_URL=http://127.0.0.1:$VITE_PORT"
  fi
  # Kubernetes runs only with a kubeconfig of this stack that is a file. The
  # backend gets every setting of the orchestrator in its start command, so
  # neither .env nor the environment of the tmux server can say another
  # thing; e2e reads the same decision.
  # The same holds for Docker, which takes the place of Kubernetes.
  local kubeconfig switch kubernetes=off docker_host
  kubeconfig="$(lite_kubeconfig)"
  docker_host="$(lite_docker_host)" || return 1
  # The off switch of the checkout always holds. A start again of the stack
  # as it ran (a resume, a restore) reads it from .env alone: the
  # environment of whoever resumes it is not the stack's. A switch that
  # cannot be read (no perl to read .env with) is off: the stack never
  # turns on what may have been turned off.
  if [ "${STACK_AS_KEPT:-0}" = 1 ]; then
    switch="$(dotenv_value ARCHESTRA_ORCHESTRATOR_ENABLED)" || switch=unreadable
  else
    switch="$(effective_value ARCHESTRA_ORCHESTRATOR_ENABLED)" || switch=unreadable
  fi
  if [ "$switch" = unreadable ]; then
    log "ARCHESTRA_ORCHESTRATOR_ENABLED in $ENV_FILE cannot be read: Kubernetes stays off"
    switch=false
  fi
  if on_shared_machine || [ "$switch" = false ]; then docker_host=""; fi
  if [ -n "$docker_host" ]; then
    frontend_env="$frontend_env ARCHESTRA_ORCHESTRATOR_ENABLED=true ARCHESTRA_ORCHESTRATOR_BACKEND=docker DOCKER_HOST=$(printf '%q' "$docker_host")"
  elif ! on_shared_machine && [ -n "$kubeconfig" ] && [ -f "$kubeconfig" ] && [ "$switch" != false ]; then
    kubernetes=on
    frontend_env="$frontend_env ARCHESTRA_ORCHESTRATOR_ENABLED=true ARCHESTRA_ORCHESTRATOR_BACKEND=kubernetes ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$(printf '%q' "$kubeconfig") ARCHESTRA_ORCHESTRATOR_LOAD_KUBECONFIG_FROM_CURRENT_CLUSTER=false"
  else
    frontend_env="$frontend_env ARCHESTRA_ORCHESTRATOR_ENABLED=false ARCHESTRA_ORCHESTRATOR_BACKEND=kubernetes"
  fi
  if [ "$(frontend_mode)" = lazy ]; then
    frontend_env="$frontend_env ARCHESTRA_FRONTEND_DEV_SERVER_START_COMMAND=$(printf '%q' "bash $(printf '%q' "$SCRIPT_DIR/dev-lite.sh") frontend start")"
  fi
  echo "$serves" > "$BACKEND_SERVES_FILE"
  # The backend loads platform/.env itself. With the watcher on, tsdown rebuilds
  # on every save and restarts the server (backend/tsdown.config.ts); with it
  # off, the server runs the last build alone until `reload backend`.
  local run="exec ./node_modules/.bin/tsdown --watch"
  if ! backend_watch; then
    log "backend watcher off: run 'archestra-dev-lite reload backend' after backend changes"
    [ -f "$PLATFORM_DIR/backend/dist/server.mjs" ] || build_backend
    # Run the server in a restart loop: this session is the server, so a crash
    # or an OOM kill would otherwise end it. Five exits within 60 s of starting
    # end the loop so a server that cannot start does not spin.
    local flags
    flags="$(backend_node_flags)"
    # shellcheck disable=SC2016 # expanded by the session's own shell
    run='quick_exits=0; while :; do started=$(date +%s); node'"$flags"' dist/server.mjs; status=$?; if [ $(( $(date +%s) - started )) -ge 60 ]; then quick_exits=0; else quick_exits=$((quick_exits + 1)); fi; if [ "$quick_exits" -ge 5 ]; then echo "backend exited ($status) five times right after starting; giving up" >&2; exit "$status"; fi; echo "backend exited ($status); restarting in 1 s" >&2; sleep 1; done'
  fi
  start_session backend "$PLATFORM_DIR/backend" \
    "export ARCHESTRA_LOGGING_LEVEL=${ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL:-info} ARCHESTRA_ANALYTICS=disabled ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE=0 $frontend_env; $run" \
    || return
  # Kept once the backend started with them: a start that failed leaves
  # the settings of the backend before, for a restore.
  printf '%s\n' "$internal" > "$STATE_DIR/internal-api-url"
  if [ -n "$docker_host" ]; then
    printf '%s\n' "$docker_host" > "$STATE_DIR/docker-host"
  else
    rm -f "$STATE_DIR/docker-host"
  fi
  if [ "$kubernetes" = on ]; then
    # The path only, in a file of its own name: a kubeconfig the developer
    # keeps in the state folder is never written over.
    printf '%s\n' "$kubeconfig" > "$STATE_DIR/kubeconfig-path"
    # e2e counts on Kubernetes once the log of this start (start_session
    # begins a new one) says that its runtime runs: a kubeconfig it cannot
    # use turns the runtime off. The log level says which words it shows.
    echo "on ${ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL:-info}" > "$BACKEND_KUBERNETES_FILE"
  else
    # Off, also by hand: a later resume stays off.
    rm -f "$STATE_DIR/kubeconfig-path"
    echo off > "$BACKEND_KUBERNETES_FILE"
  fi
}

# The frontend runs in one of four modes, and the backend serves it in all of
# them. `dev` is the Vite dev server behind the backend: pages reload as their
# source changes. `lazy` is `dev` whose server is not started with the stack:
# the backend starts it at the first page request (`frontend start`) and the
# dev VM's idle watcher stops it when no browser is connected, so a stack
# nobody looks at does not hold its memory. `build` is a production build, as
# CI and the released image serve it: no second server, at the cost of a build
# before the backend starts and again after every frontend change (`reload
# frontend`). `e2e` is `build` with the e2e environment, for the Playwright
# suite. Inside an Agent Runtime the default is `build`, in the dev VM `lazy`,
# elsewhere `dev`; ARCHESTRA_DEV_LITE_FRONTEND chooses.
#
# The backend reads the mode when it starts (start_backend), so the mode is
# recorded before it does and a change of mode restarts it.
start_frontend() {
  local mode="${1:-dev}" build="${2:-rebuild}"
  echo "$mode" > "$FRONTEND_MODE_FILE"
  # The backend starts the dev server when a page is requested.
  [ "$mode" = lazy ] && return 0
  if [ "$mode" != dev ]; then
    # `keep` serves the build already on disk (just built, or paused); without
    # one it builds anyway. The backend serves the build it started with.
    if [ "$build" != keep ] || [ ! -f "$FRONTEND_DIST_DIR/index.html" ]; then
      build_frontend
    fi
    return 0
  fi
  if session_alive frontend; then
    log "frontend already running"
    return 0
  fi
  start_dev_server
}

start_dev_server() {
  # A running dev server owns its port: freeing it first would kill it.
  if session_alive frontend; then
    return 0
  fi
  free_ports "$VITE_PORT"
  start_session frontend "$PLATFORM_DIR/frontend" \
    "exec env ARCHESTRA_FRONTEND_DEV_SERVER_PORT=$VITE_PORT ./node_modules/.bin/vite"
}

# The modes in which pages come from the Vite dev server.
dev_server_mode() {
  [ "$1" = dev ] || [ "$1" = lazy ]
}

# Whether the frontend is being served: the Vite dev server in dev mode, a
# backend that starts it on demand in lazy mode, else a backend that started
# with the build.
frontend_alive() {
  case "$(frontend_mode)" in
    dev) session_alive frontend ;;
    lazy) session_alive backend && [ "$(backend_serves)" = dev ] ;;
    *) session_alive backend && [ "$(backend_serves)" = built ] && [ -f "$FRONTEND_DIST_DIR/index.html" ] ;;
  esac
}

# `session_alive` for the two servers readiness and pause speak of.
server_alive() {
  if [ "$1" = frontend ]; then frontend_alive; else session_alive "$1"; fi
}

# How the running backend serves the frontend: dev or built.
backend_serves() {
  cat "$BACKEND_SERVES_FILE" 2>/dev/null || echo built
}

# The frontend mode `up` starts without --e2e: ARCHESTRA_DEV_LITE_FRONTEND
# (build, dev or lazy), else build inside an Agent Runtime, lazy in the dev VM
# and dev elsewhere.
default_frontend_mode() {
  case "${ARCHESTRA_DEV_LITE_FRONTEND:-}" in
    build | dev | lazy) echo "$ARCHESTRA_DEV_LITE_FRONTEND" ;;
    "")
      if in_agent_runtime; then
        echo build
      elif on_shared_machine; then
        echo lazy
      else
        echo dev
      fi
      ;;
    *) die "ARCHESTRA_DEV_LITE_FRONTEND must be build, dev or lazy, not $ARCHESTRA_DEV_LITE_FRONTEND" ;;
  esac
}

# Whether the stack carries source maps: off inside an Agent Runtime and in
# the dev VM, on elsewhere; ARCHESTRA_DEV_LITE_SOURCE_MAPS (true or false)
# chooses. They give
# stack traces in TypeScript. The backend server holds about 300 MB more with
# them (1.2 GB at idle).
source_maps_on() {
  local maps="${ARCHESTRA_DEV_LITE_SOURCE_MAPS:-}"
  if [ -z "$maps" ]; then
    if in_agent_runtime || on_shared_machine; then maps=false; else maps=true; fi
  fi
  case "$maps" in
    true) return 0 ;;
    false) return 1 ;;
    *) die "ARCHESTRA_DEV_LITE_SOURCE_MAPS must be true or false, not $maps" ;;
  esac
}

# Node flags of the backend server when it runs without the watcher.
backend_node_flags() {
  if source_maps_on; then printf ' --enable-source-maps'; fi
}

# Inside an Agent Runtime: the pod sets ARCHESTRA_AGENT_RUNTIME_TASK_ID. An Amp
# orb (AMP_ORB=1) counts as one: it is as small, and its project snapshot drops
# the variables .agents/setup could export instead.
in_agent_runtime() {
  [ -n "${ARCHESTRA_AGENT_RUNTIME_TASK_ID:-}" ] || [ "${AMP_ORB:-}" = 1 ]
}

# The frontend's production build. It is written beside the build being
# served and swapped in once it succeeds, so a failed build leaves the last
# one in place.
build_frontend() {
  local started=$SECONDS next="$FRONTEND_DIST_DIR.next" maps=true
  source_maps_on || maps=false
  log "building the frontend (production build, as CI serves it); log in $LOG_DIR/frontend-build.log"
  rm -rf "$next"
  (cd "$PLATFORM_DIR/frontend" \
    && ARCHESTRA_FRONTEND_SOURCE_MAPS="$maps" ./node_modules/.bin/vite build --outDir "$next" --emptyOutDir) \
    > "$LOG_DIR/frontend-build.log" 2>&1 \
    || { tail -n 30 "$LOG_DIR/frontend-build.log" >&2; rm -rf "$next"; die "frontend build failed"; }
  rm -rf "$FRONTEND_DIST_DIR" && mv "$next" "$FRONTEND_DIST_DIR" \
    || die "could not put the frontend build in place"
  log "frontend built in $((SECONDS - started)) s"
}

start_e2e_deps() {
  local jar="${ARCHESTRA_DEV_LITE_WIREMOCK_JAR:-}"
  if [ -z "$jar" ]; then
    # Where .agents/setup installs it: the version the lite image pins.
    jar="$HOME/.local/share/archestra-lite/wiremock-standalone-$(sed -n 's/^ARG WIREMOCK_VERSION=//p' "$PLATFORM_DIR/dev/lite-runtime/Dockerfile").jar"
  fi
  [ -f "$jar" ] || die "--e2e needs a WireMock standalone jar at $jar (ARCHESTRA_DEV_LITE_WIREMOCK_JAR chooses the path)"
  command -v java >/dev/null 2>&1 || die "--e2e needs java for WireMock"
  mkdir -p "$STATE_DIR/wiremock/__files"
  ln -sfn "$PLATFORM_DIR/helm/e2e-tests/mappings" "$STATE_DIR/wiremock/mappings"
  start_session wiremock "$STATE_DIR/wiremock" \
    "exec java -jar $(printf '%q' "$jar") --port $WIREMOCK_PORT --bind-address 127.0.0.1 --root-dir $(printf '%q' "$STATE_DIR/wiremock") --global-response-templating --disable-gzip"
  start_session a2a "$PLATFORM_DIR" \
    "exec env A2A_FIXTURE_HOST=127.0.0.1 A2A_FIXTURE_PORT=$A2A_PORT node e2e-tests/fixtures/a2a-test-agent/server.mjs"
}

# --- Keycloak (optional) ---------------------------------------------------

# The Keycloak distribution for --keycloak: ARCHESTRA_DEV_LITE_KEYCLOAK_DIST, or
# the pinned release downloaded into the state dir on first use. A stock
# release does: no lite spec needs the ID-JAG receiver that CI's custom image
# adds (helm/e2e-tests/keycloak-pr46048).
keycloak_dist() {
  local dist="${ARCHESTRA_DEV_LITE_KEYCLOAK_DIST:-}" archive
  if [ -n "$dist" ]; then
    [ -x "$dist/bin/kc.sh" ] || die "ARCHESTRA_DEV_LITE_KEYCLOAK_DIST has no bin/kc.sh: $dist"
    printf '%s' "$dist"
    return 0
  fi
  dist="$STATE_DIR/keycloak/keycloak-$KEYCLOAK_VERSION"
  if [ ! -x "$dist/bin/kc.sh" ]; then
    archive="$STATE_DIR/keycloak/keycloak-$KEYCLOAK_VERSION.tar.gz"
    mkdir -p "$STATE_DIR/keycloak"
    log "downloading Keycloak $KEYCLOAK_VERSION (about 170 MB) into $STATE_DIR/keycloak" >&2
    curl -fsSL --retry 3 -o "$archive.part" \
      "https://github.com/keycloak/keycloak/releases/download/$KEYCLOAK_VERSION/keycloak-$KEYCLOAK_VERSION.tar.gz" \
      || die "Keycloak download failed"
    echo "$KEYCLOAK_SHA256  $archive.part" | sha256sum -c --quiet - \
      || die "the Keycloak download does not match the pinned checksum"
    rm -rf "$dist"
    tar -xzf "$archive.part" -C "$STATE_DIR/keycloak" || die "the Keycloak archive did not unpack"
    rm -f "$archive.part"
  fi
  printf '%s' "$dist"
}

java_major() {
  java -XshowSettings:properties -version 2>&1 | awk -F'= ' '/java.specification.version/ { print $2; exit }'
}

# Keycloak as a plain process, configured as the e2e harness configures its
# container (scripts/e2e-lite.sh): admin/admin, the realm's features, the
# browser-facing issuer http://localhost:30081 and request-derived backchannel
# URLs, so the backend's 127.0.0.1 calls match the realm. The realm is
# imported once; it then lives in the dev-mode database under the
# distribution's data/ directory, which `reset` removes with the state dir.
start_keycloak() {
  local dist major
  # A running Keycloak owns its port: freeing it first would kill it.
  if session_alive keycloak; then
    log "keycloak already running"
    return 0
  fi
  command -v java >/dev/null 2>&1 || die "--keycloak needs Java 21 (the lite image ships one)"
  major="$(java_major)"
  [ "${major%%.*}" -ge 21 ] 2>/dev/null || die "--keycloak needs Java 21 or newer; found Java ${major:-unknown}"
  dist="$(keycloak_dist)"
  mkdir -p "$dist/data/import"
  cp -f "$KEYCLOAK_REALM_FILE" "$dist/data/import/archestra-realm.json"
  free_ports "$KEYCLOAK_PORT" "$KEYCLOAK_MANAGEMENT_PORT"
  touch "$KEYCLOAK_REQUESTED_FILE"
  # Keycloak would otherwise size its heap from 70% of the Pod's memory.
  start_session keycloak "$dist" \
    "exec env KC_BOOTSTRAP_ADMIN_USERNAME=admin KC_BOOTSTRAP_ADMIN_PASSWORD=admin KC_HTTP_HOST=127.0.0.1 KC_HTTP_PORT=$KEYCLOAK_PORT KC_HTTP_MANAGEMENT_PORT=$KEYCLOAK_MANAGEMENT_PORT KC_FEATURES=token-exchange:v1,admin-fine-grained-authz:v1,jwt-authorization-grant:v1,identity-assertion-jwt:v1 KC_HOSTNAME=http://localhost:$KEYCLOAK_PORT KC_HOSTNAME_STRICT=false KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true JAVA_OPTS_KC_HEAP='-Xms128m -Xmx1g' bin/kc.sh start-dev --import-realm"
}

keycloak_requested() {
  [ -f "$KEYCLOAK_REQUESTED_FILE" ]
}

keycloak_ready() {
  http_ok "http://127.0.0.1:$KEYCLOAK_PORT/realms/archestra/.well-known/openid-configuration"
}

# The frontend the stack last started: dev, build, or e2e (see start_frontend).
frontend_mode() {
  cat "$FRONTEND_MODE_FILE" 2>/dev/null || echo dev
}

# Both sidecars, so a fixture that died is restarted by the next `up --e2e`
# instead of being waited for.
e2e_enabled() {
  session_alive wiremock && session_alive a2a
}

# Either sidecar: the stack was started with --e2e, so readiness includes both.
e2e_requested() {
  session_alive wiremock || session_alive a2a
}

# --- readiness -------------------------------------------------------------

http_ok() {
  curl -fsS -m "${2:-3}" -o /dev/null "$1" 2>/dev/null
}

# Every session this stack started must still be alive: the first one that
# exited fails the wait with the tail of its log, whatever answered before.
# The application servers readiness waits for: both, or what a resume started.
WAIT_SERVERS="backend frontend"
# Set by `resume` while it waits for the servers it started: the pause marker
# stays until they answer, so a failed resume can be retried.
RESUMING=0

require_sessions_alive() {
  local name servers="$WAIT_SERVERS"
  if [ -f "$IDLE_FILE" ] && ! session_alive backend; then
    die "the backend and frontend were stopped because nobody used the stack: run 'scripts/dev-lite.sh up'"
  fi
  # Paused on purpose: the command that paused them resumes them.
  [ -f "$PAUSED_FILE" ] && [ "$RESUMING" = 0 ] && servers=""
  if [ -n "$servers" ] && [ ! -f "$SERVERS_FILE" ] && ! session_alive backend && ! frontend_alive; then
    die "the backend and frontend are not started (the stack is only prepared): run 'archestra-dev-lite up'"
  fi
  for name in $servers $(e2e_requested && echo "wiremock a2a") $(keycloak_requested && echo keycloak); do
    server_alive "$name" || { tail -n 40 "$LOG_DIR/$name.log" >&2 2>/dev/null || true; die "$name exited; see $LOG_DIR/$name.log"; }
  done
}

wait_ready() {
  local deadline=$((SECONDS + ${ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS:-900})) backend_ok=0 frontend_ok=0 e2e_ok=0 keycloak_ok=0
  case " $WAIT_SERVERS " in *" backend "*) ;; *) backend_ok=1 ;; esac
  case " $WAIT_SERVERS " in *" frontend "*) ;; *) frontend_ok=1 ;; esac
  # In lazy mode a page request is what starts the dev server: readiness is the
  # backend's, and nobody has asked for a page yet.
  [ "$(frontend_mode)" = lazy ] && frontend_ok=1
  [ -f "$PAUSED_FILE" ] && [ "$RESUMING" = 0 ] && log "the backend and frontend are paused for a memory-heavy command; waiting until they resume ('archestra-dev-lite resume' resumes them now)"
  while (( SECONDS < deadline )); do
    require_sessions_alive
    [ "$backend_ok" = 1 ] || { http_ok "http://127.0.0.1:$FRONTEND_PORT/ready" && backend_ok=1 && log "backend answers on :$FRONTEND_PORT"; }
    [ "$frontend_ok" = 1 ] || { http_ok "http://127.0.0.1:$FRONTEND_PORT/chat" 180 && frontend_ok=1 && log "frontend answers on :$FRONTEND_PORT"; }
    if e2e_requested; then
      [ "$e2e_ok" = 1 ] || { http_ok "http://127.0.0.1:$WIREMOCK_PORT/__admin/health" && http_ok "http://127.0.0.1:$A2A_PORT/health" && e2e_ok=1 && log "WireMock on :$WIREMOCK_PORT, A2A fixture on :$A2A_PORT"; }
    else
      e2e_ok=1
    fi
    if keycloak_requested; then
      # Ready once the realm is imported, which the first start does. A
      # requested Keycloak that is not running fails the check below.
      [ "$keycloak_ok" = 1 ] || { session_alive keycloak && keycloak_ready && keycloak_ok=1 && log "Keycloak on :$KEYCLOAK_PORT, realm archestra"; }
    else
      keycloak_ok=1
    fi
    if [ "$backend_ok" = 1 ] && [ "$frontend_ok" = 1 ] && [ "$e2e_ok" = 1 ] && [ "$keycloak_ok" = 1 ]; then
      # Answers are cached from earlier polls; the processes are checked now.
      require_sessions_alive
      local ready=""
      case " $WAIT_SERVERS " in *" frontend "*) ready="app :$FRONTEND_PORT" ;; esac
      case " $WAIT_SERVERS " in *" backend "*) ready="${ready:+$ready, }API :$FRONTEND_PORT and :$BACKEND_PORT (deprecated)" ;; esac
      echo "dev stack ready: $ready"
      [ -n "${ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL:-}" ] && echo "browser URL: $ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL"
      return 0
    fi
    # The tsdown watcher outlives a crashed server and only restarts it on the
    # next rebuild, so a startup failure would otherwise wait out the timeout.
    if [ "$backend_ok" = 0 ] && tail -n 200 "$LOG_DIR/backend.log" 2>/dev/null | grep -q "Server process exited with code: [1-9]"; then
      tail -n 40 "$LOG_DIR/backend.log" >&2
      die "backend server exited during startup; see $LOG_DIR/backend.log"
    fi
    sleep 3
  done
  for name in backend frontend; do
    echo "--- $LOG_DIR/$name.log" >&2
    tail -n 30 "$LOG_DIR/$name.log" >&2 2>/dev/null || true
  done
  die "stack not ready within ${ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS:-900}s"
}

# --- commands --------------------------------------------------------------

# The EXIT trap of `up`: when it fails after stopping servers, start again,
# from the builds on disk, the backend and frontend that ran when it began.
UP_RESTORE_BACKEND=0
UP_RESTORE_FRONTEND=""
restore_servers() {
  local status="$1"
  trap - EXIT
  if [ "$status" != 0 ]; then
    if [ "$UP_RESTORE_BACKEND" = 1 ] && ! session_alive backend \
      && { backend_watch || [ -f "$PLATFORM_DIR/backend/dist/server.mjs" ]; }; then
      log "up failed: starting the backend again"
      [ -z "$UP_RESTORE_FRONTEND" ] || echo "$UP_RESTORE_FRONTEND" > "$FRONTEND_MODE_FILE"
      # As it ran: the settings of the stack, not of this caller.
      STACK_AS_KEPT=1 start_backend || true
    fi
    if [ -n "$UP_RESTORE_FRONTEND" ] && ! frontend_alive \
      && { dev_server_mode "$UP_RESTORE_FRONTEND" || [ -f "$FRONTEND_DIST_DIR/index.html" ]; }; then
      log "up failed: starting the frontend again"
      start_frontend "$UP_RESTORE_FRONTEND" keep || true
    fi
  fi
  exit "$status"
}

cmd_start() {
  local wait="$1" e2e=0 keycloak=0 mock_data=0 name frontend
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --e2e) e2e=1; shift ;;
      --keycloak) keycloak=1; shift ;;
      --mock-data) mock_data=1; shift ;;
      -h|--help) usage 0 ;;
      *) echo "unknown argument: $1" >&2; usage 1 ;;
    esac
  done
  require_platform_dir
  frontend="$(default_frontend_mode)"
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  # An Agent Runtime starts the stack on every turn: leave a running one alone.
  if session_alive backend && frontend_alive && db_ready \
    && { [ "$e2e" = 0 ] || { e2e_enabled && [ "$(frontend_mode)" = e2e ]; }; } \
    && { [ "$keycloak" = 0 ] || session_alive keycloak; } \
    && [ "$mock_data" = 0 ]; then
    log "stack already running; logs in $LOG_DIR"
    [ "$wait" = 1 ] && wait_ready
    return 0
  fi
  # From here on `up` stops servers to restart or build: if it fails, the
  # ones running now come back (restore_servers).
  UP_RESTORE_BACKEND=0 UP_RESTORE_FRONTEND=""
  if session_alive backend; then UP_RESTORE_BACKEND=1; fi
  if frontend_alive; then UP_RESTORE_FRONTEND="$(frontend_mode)"; fi
  trap 'restore_servers $?' EXIT
  # The servers read .env when they start: switching a running stack to the
  # e2e environment restarts them, and e2e needs the production frontend.
  if [ "$e2e" = 1 ] && ! session_alive wiremock; then
    for name in backend frontend; do
      session_alive "$name" && { log "restarting $name with the e2e environment"; stop_session "$name"; }
    done
  fi
  if [ "$e2e" = 1 ] && frontend_alive && [ "$(frontend_mode)" != e2e ]; then
    log "restarting the frontend as a production build for e2e"
    stop_session frontend
    if [ "$(backend_serves)" = dev ] && session_alive backend; then stop_session backend; fi
  fi
  # The backend reads its trusted origins at startup: restart a running one
  # when Keycloak's origin is not among them yet.
  if [ "$keycloak" = 1 ] && session_alive backend \
    && [[ "$(env_value ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS)" != *"http://localhost:$KEYCLOAK_PORT"* ]]; then
    log "restarting the backend with Keycloak among the trusted origins"
    stop_session backend
  fi
  ensure_env "$e2e" "$keycloak"
  install_dependencies
  install_native_addons
  install_backend_declarations
  start_postgres
  wait_for_db
  migrate
  if [ "$mock_data" = 1 ]; then
    log "seeding mock data"
    (cd "$PLATFORM_DIR/backend" && pnpm db:seed:mock-data) > "$LOG_DIR/seed-mock-data.log" 2>&1 \
      || { tail -n 20 "$LOG_DIR/seed-mock-data.log" >&2; die "mock data seed failed"; }
  fi
  [ "$e2e" = 1 ] && frontend=e2e
  # What needs building, decided before any server stops. Servers that `pause`
  # stopped come back from their builds; the paused frontend's build is reused
  # only for the mode it served.
  local paused=0 keep_frontend=0 builds=() frontend_start="$frontend"
  if [ -f "$PAUSED_FILE" ]; then
    paused=1
    [ "$(paused_value frontend)" = "$frontend" ] && keep_frontend=1
  elif [ -f "$IDLE_FILE" ]; then
    paused=1
    [ "$(sed -n 's/^frontend=//p' "$IDLE_FILE" | head -n 1)" = "$frontend" ] && keep_frontend=1
  fi
  if [ -n "$(missing_native_addons)" ]; then builds+=(native_addons); fi
  if ! dev_server_mode "$frontend" && ! frontend_alive \
    && { [ "$keep_frontend" = 0 ] || [ ! -f "$FRONTEND_DIST_DIR/index.html" ]; }; then
    builds+=(frontend)
  fi
  if ! backend_watch && ! session_alive backend \
    && { [ "$paused" = 0 ] || [ ! -f "$PLATFORM_DIR/backend/dist/server.mjs" ]; }; then
    builds+=(backend)
  fi
  # A running frontend keeps its mode.
  if frontend_alive; then frontend_start="$(frontend_mode)"; fi
  # A backend serves the frontend one way from start to exit: one that runs
  # the other way restarts.
  local serves=built
  dev_server_mode "$frontend_start" && serves=dev
  if session_alive backend && [ "$(backend_serves)" != "$serves" ]; then
    log "restarting the backend to serve the frontend in $frontend_start mode"
    stop_session backend
  fi
  # The builds run one at a time and with no server beside them: a running one
  # stops first and starts again after them (see build_backend).
  if [ ${#builds[@]} -gt 0 ]; then
    for name in frontend backend; do
      if session_alive "$name"; then
        log "stopping the $name while the builds run (${builds[*]})"
        stop_session "$name"
      fi
    done
    for name in "${builds[@]}"; do
      "build_$name" || die "the $name build failed"
    done
  fi
  echo "$frontend_start" > "$FRONTEND_MODE_FILE"
  start_backend || die "the backend did not start; see $LOG_DIR/backend.log"
  start_frontend "$frontend_start" keep || die "the frontend did not start; see $LOG_DIR/frontend.log"
  rm -f "$PAUSED_FILE" "$IDLE_FILE"
  [ "$e2e" = 1 ] && start_e2e_deps
  [ "$keycloak" = 1 ] && start_keycloak
  trap - EXIT
  log "started; logs in $LOG_DIR"
  if [ "$wait" = 1 ]; then
    wait_ready
  fi
}

# What a pod's bootstrap runs: everything `up` needs that holds no memory once
# done. The builds and servers wait for `up`, so a pod does not build while its
# agent starts its first turn.
cmd_prepare() {
  require_platform_dir
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  # Markers a killed container left behind: nothing runs yet.
  if ! session_alive backend && ! frontend_alive; then
    rm -f "$PAUSED_FILE" "$IDLE_FILE" "$SERVERS_FILE"
  fi
  ensure_env 0 0
  install_dependencies
  install_native_addons
  start_postgres
  wait_for_db
  migrate
  echo "dev stack prepared (dependencies, PostgreSQL, migrations); 'archestra-dev-lite up' builds and starts the backend and frontend"
}

# A value `pause` recorded: frontend=<mode or none>, backend=1 or 0.
paused_value() {
  sed -n "s/^$1=//p" "$PAUSED_FILE" 2>/dev/null | head -n 1
}

# pause and resume act on the checkout whose servers run (recorded when they
# started), not on the checkout they are called from: a type check in another
# worktree must restore the stack it paused.
delegate_to_stack_checkout() {
  local recorded
  recorded="$(cat "$SERVERS_FILE" 2>/dev/null || true)"
  if [ -n "$recorded" ] && [ "$recorded" != "$PLATFORM_DIR" ]; then
    [ -f "$recorded/scripts/dev-lite.sh" ] \
      || die "the dev stack runs from $recorded, which has no scripts/dev-lite.sh any more: run 'down' and 'up' from the checkout that should serve it"
    exec bash "$recorded/scripts/dev-lite.sh" "$@"
  fi
}

# Stop the two servers and keep PostgreSQL and the builds: the memory they hold
# (about 0.8 GiB after use) goes to one command that cannot fit beside them.
cmd_pause() {
  local name stopped="" frontend=none backend=0
  require_platform_dir
  delegate_to_stack_checkout pause
  stack_lock
  mkdir -p "$STATE_DIR"
  if frontend_alive; then frontend="$(frontend_mode)"; fi
  session_alive backend && backend=1
  for name in frontend backend; do
    if session_alive "$name"; then
      stop_session "$name"
      stopped="$stopped $name"
    fi
  done
  if [ -n "$stopped" ] || [ -f "$PAUSED_FILE" ]; then
    if [ ! -f "$PAUSED_FILE" ]; then
      printf 'frontend=%s\nbackend=%s\n' "$frontend" "$backend" > "$PAUSED_FILE"
    fi
    echo "dev stack paused:${stopped:- nothing was running}; 'archestra-dev-lite resume' starts it again"
  else
    echo "dev stack not running; nothing to pause"
  fi
}

# Start what `pause` stopped, from the builds on disk: a missing build is made
# first, before either server starts. The pause stays recorded until both
# start, so a failed resume can be retried.
cmd_resume() {
  require_platform_dir
  delegate_to_stack_checkout resume
  stack_lock
  if [ ! -f "$PAUSED_FILE" ]; then
    echo "dev stack not paused"
    return 0
  fi
  local frontend backend
  frontend="$(paused_value frontend)"
  backend="$(paused_value backend)"
  db_ready || start_postgres
  wait_for_db
  if [ "$frontend" != none ] && ! dev_server_mode "$frontend" && [ ! -f "$FRONTEND_DIST_DIR/index.html" ]; then
    build_frontend
  fi
  # The backend starts serving the frontend the way it did when paused.
  [ "$frontend" = none ] || echo "$frontend" > "$FRONTEND_MODE_FILE"
  if [ "$backend" = 1 ] && ! backend_watch && [ ! -f "$PLATFORM_DIR/backend/dist/server.mjs" ]; then
    build_backend
  fi
  if [ "$backend" = 1 ]; then STACK_AS_KEPT=1 start_backend || die "the backend did not start; the stack stays paused"; fi
  if [ "$frontend" != none ]; then start_frontend "$frontend" keep || die "the frontend did not start; the stack stays paused"; fi
  # Wait for what was resumed, not for a server pause never stopped; the pause
  # ends once they answer.
  WAIT_SERVERS=""
  if [ "$backend" = 1 ]; then WAIT_SERVERS="backend"; fi
  if [ "$frontend" != none ]; then WAIT_SERVERS="$WAIT_SERVERS frontend"; fi
  RESUMING=1
  wait_ready
  rm -f "$PAUSED_FILE"
}

# Stop the two servers of a stack nobody uses, as `pause` does, and say so in
# a marker of its own: nothing resumes them, `up` starts them again from the
# builds on disk. Never the database, a build or any data.
cmd_idle_stop() {
  local name stopped="" frontend=none backend=0
  require_platform_dir
  stack_lock
  # Checked under the lock: a memory-heavy command paused the servers, or is
  # about to, and resumes them itself.
  if [ -f "$PAUSED_FILE" ]; then
    echo "dev stack paused for a memory-heavy command; left alone"
    return 0
  fi
  # A stack started for the Playwright suite or with Keycloak is in use by
  # the run it was started for.
  if e2e_requested || keycloak_requested; then
    echo "dev stack runs with --e2e or --keycloak; left alone"
    return 0
  fi
  mkdir -p "$STATE_DIR"
  if frontend_alive; then frontend="$(frontend_mode)"; fi
  session_alive backend && backend=1
  for name in frontend backend; do
    if session_alive "$name"; then
      stop_session "$name"
      stopped="$stopped $name"
    fi
  done
  if [ -n "$stopped" ]; then
    printf 'frontend=%s\nbackend=%s\n' "$frontend" "$backend" > "$IDLE_FILE"
    echo "dev stack stopped, idle:$stopped; 'scripts/dev-lite.sh up' starts it again"
  else
    echo "dev stack not running; nothing to stop"
  fi
}

# The Vite dev server alone, in lazy mode. `start` is what the backend runs at
# a page request, `stop` what the idle watcher runs when no browser is
# connected: the backend starts it again at the next page.
cmd_frontend() {
  require_platform_dir
  local action="${1:-}"
  case "$action" in
    start | stop) ;;
    *) die "frontend: expected start or stop" ;;
  esac
  stack_lock
  [ "$(frontend_mode)" = lazy ] \
    || die "frontend $action is for the lazy frontend mode; this stack's is $(frontend_mode)"
  if [ "$action" = stop ]; then
    if session_alive frontend; then
      stop_session frontend
      echo "dev server stopped; the next page request starts it"
    fi
    return 0
  fi
  [ -f "$PAUSED_FILE" ] && die "the backend and frontend are paused for a memory-heavy command"
  session_alive backend || die "the backend is not running: run 'scripts/dev-lite.sh up'"
  mkdir -p "$LOG_DIR"
  start_dev_server
}

cmd_status() {
  local name pid rss url code
  [ -f "$PAUSED_FILE" ] && echo "servers paused (archestra-dev-lite resume starts them again)"
  [ -f "$IDLE_FILE" ] && echo "servers stopped because nobody used the stack (scripts/dev-lite.sh up starts them again)"
  printf '%-10s %-8s %-8s %s\n' COMPONENT STATE PID RSS_MB
  pid="$(postgres_pid)"
  if external_database; then
    # Another server's: this stack has a database in it.
    printf '%-10s %-8s %-8s %s\n' postgres "$(db_ready && echo external || echo down)" - -
  elif [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    printf '%-10s %-8s %-8s %s\n' postgres up "$pid" "$(tree_rss_mb "$pid")"
  else
    printf '%-10s %-8s %-8s %s\n' postgres down - -
  fi
  for name in backend frontend wiremock a2a keycloak; do
    if session_alive "$name"; then
      pid="$(session_pid "$name")"
      rss="$(tree_rss_mb "$pid")"
      printf '%-10s %-8s %-8s %s\n' "$name" up "$pid" "$rss"
    elif [ "$name" = frontend ] && [ "$(frontend_mode)" = lazy ] && frontend_alive; then
      # The dev server starts when a page is requested.
      printf '%-10s %-8s %-8s %s\n' frontend lazy - -
    elif [ "$name" = frontend ] && frontend_alive; then
      # A production build has no process of its own: the backend serves it.
      printf '%-10s %-8s %-8s %s\n' frontend up backend -
    elif [ "$name" = wiremock ] || [ "$name" = a2a ] || { [ "$name" = keycloak ] && ! keycloak_requested; }; then
      :
    else
      printf '%-10s %-8s %-8s %s\n' "$name" down - -
    fi
  done
  echo
  for url in "http://127.0.0.1:$BACKEND_PORT/ready" \
    $({ [ "$(frontend_mode)" != lazy ] || session_alive frontend; } && echo "http://127.0.0.1:$FRONTEND_PORT/") \
    $(keycloak_requested && echo "http://127.0.0.1:$KEYCLOAK_PORT/realms/archestra/.well-known/openid-configuration"); do
    code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    printf '%-40s HTTP %s\n' "$url" "${code:-000}"
  done
  [ -n "${ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL:-}" ] && printf 'browser URL: %s\n' "$ARCHESTRA_DEV_LITE_PUBLIC_FRONTEND_URL"
  echo
  printf 'total RSS of all processes: %d MB\n' "$(ps -eo rss= | awk '{ s += $1 } END { printf "%d", s / 1024 }')"
  if [ -r /sys/fs/cgroup/memory.stat ]; then
    printf 'cgroup anonymous memory: %d MB (file cache %d MB)\n' \
      "$(awk '/^anon / { printf "%d", $2 / 1048576 }' /sys/fs/cgroup/memory.stat)" \
      "$(awk '/^file / { printf "%d", $2 / 1048576 }' /sys/fs/cgroup/memory.stat)"
  fi
  if [ -r /sys/fs/cgroup/memory.current ]; then
    printf 'cgroup memory: current %d MB' "$(( $(cat /sys/fs/cgroup/memory.current) / 1048576 ))"
    [ -r /sys/fs/cgroup/memory.peak ] && printf ', peak %d MB' "$(( $(cat /sys/fs/cgroup/memory.peak) / 1048576 ))"
    [ -r /sys/fs/cgroup/memory.max ] && printf ', limit %s' "$(cat /sys/fs/cgroup/memory.max)"
    echo
    [ -r /sys/fs/cgroup/cpu.stat ] && printf 'cgroup cpu: %s s used\n' "$(( $(awk '/^usage_usec/ {print $2}' /sys/fs/cgroup/cpu.stat) / 1000000 ))"
  fi
  printf 'disk: state %s, node_modules %s, frontend/dist %s\n' \
    "$(du -sh "$STATE_DIR" 2>/dev/null | cut -f1)" \
    "$(du -sh "$PLATFORM_DIR/node_modules" 2>/dev/null | cut -f1)" \
    "$(du -sh "$FRONTEND_DIST_DIR" 2>/dev/null | cut -f1 || echo -)"
}

cmd_down() {
  local name
  for name in frontend backend wiremock a2a keycloak; do
    session_alive "$name" && { log "stopping $name"; stop_session "$name"; }
  done
  tmx kill-server 2>/dev/null || true
  # The kubeconfig kept for reloads too: the next `up` starts from none.
  rm -f "$KEYCLOAK_REQUESTED_FILE" "$PAUSED_FILE" "$IDLE_FILE" "$SERVERS_FILE" "$STATE_DIR/kubeconfig-path" \
    "$STATE_DIR/docker-host" \
    "$STATE_DIR/internal-api-url"
  # Never an external database's server: PGDATA is this stack's own.
  if [ -s "$PGDATA/PG_VERSION" ] && pg_ctl -D "$PGDATA" status >/dev/null 2>&1; then
    log "stopping postgres"
    pg_ctl -D "$PGDATA" -m fast -w stop >> "$LOG_DIR/db-ctl.log" 2>&1 || true
  fi
  echo "dev stack stopped; data stays in $STATE_DIR"
}

cmd_reset() {
  cmd_down
  if external_database; then
    # The server is not this stack's to remove: its database is emptied.
    local url name
    url="$(database_url)"
    url="${url%%\?*}"
    name="${url##*/}"
    psql "${url%/*}/postgres" -v ON_ERROR_STOP=1 -qc "drop database if exists \"$name\" with (force)" -c "create database \"$name\"" \
      || die "the database $name was not reset"
    echo "database emptied: $name"
  fi
  rm -rf "$STATE_DIR"
  echo "state removed: $STATE_DIR"
}

cmd_logs() {
  local name="${1:?logs needs a component}" lines="${2:-100}"
  [ -f "$LOG_DIR/$name.log" ] || die "no log for $name in $LOG_DIR"
  tail -n "$lines" "$LOG_DIR/$name.log"
}

# CPUs this stack can count on: a CPU limit when the container has one, else
# the Pod's CPU request (an Agent Runtime sets it), else every CPU it sees.
available_cpus() {
  local quota period request
  if read -r quota period 2>/dev/null </sys/fs/cgroup/cpu.max && [ "$quota" != max ]; then
    echo $(( (quota + period - 1) / period ))
    return
  fi
  request="${ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST:-}"
  case "$request" in
    *m) echo $(( (${request%m} + 999) / 1000 )); return ;;
    [0-9]*) echo "${request%%.*}"; return ;;
  esac
  nproc
}

# The last word of the Kubernetes runtime of the running backend in its
# log: "running", "failed", or empty while it has said nothing since its
# start. The log is this start's (start_session begins a new one). A
# backend that the watcher ("Starting server...", once the one before
# ended) or the loop of start_backend ("backend exited (") started again
# says its own. awk reads the whole log, so no pipe ends early.
kubernetes_state() {
  [ -f "$LOG_DIR/backend.log" ] || return 0
  awk '/backend exited \(|Starting server\.\.\./ { state = "" }
    /MCP Server Runtime is running/ { state = "running" }
    /Failed to load Kubernetes config|Failed to initialize MCP Server Runtime/ { state = "failed" }
    END { print state }' "$LOG_DIR/backend.log"
}

# The runtime runs: it says so within ARCHESTRA_DEV_LITE_KUBERNETES_WAIT
# seconds (default 60, also for a value that is no whole number). It connects to the cluster after /ready answers, so e2e
# right after `up` waits for its word. At a log level above info ($1)
# the backend does not say that it runs, and maybe not that it failed:
# nothing says it runs, so it counts as unavailable, and e2e says why.
kubernetes_runs() {
  local level waited=0 state limit="${ARCHESTRA_DEV_LITE_KUBERNETES_WAIT:-60}"
  [[ "$limit" =~ ^[0-9]+$ ]] || limit=60
  # The backend reads its level in any case (backend/src/logging).
  level="$(printf '%s' "${1:-info}" | tr '[:upper:]' '[:lower:]')"
  case "$level" in
    warn | error | fatal | silent)
      log "the backend logs at $level, which hides whether its Kubernetes runtime runs: specs that need Kubernetes skip (ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL=info runs them)"
      return 1
      ;;
  esac
  while :; do
    state="$(kubernetes_state)"
    [ -n "$state" ] && break
    [ "$waited" -ge "$limit" ] && break
    sleep 1
    waited=$((waited + 1))
  done
  [ "$state" = running ]
}

cmd_e2e() {
  e2e_enabled || die "start the stack with --e2e first"
  http_ok "http://127.0.0.1:$BACKEND_PORT/ready" || die "backend is not ready"
  if keycloak_requested && ! session_alive keycloak; then
    die "Keycloak was requested but is not running; see $LOG_DIR/keycloak.log, or run 'down' to drop it"
  fi
  # The browser, the backend, the frontend server and PostgreSQL share these CPUs: fewer
  # workers and longer timeouts on a small Pod. E2E_* set by hand win.
  local cpus
  cpus="$(available_cpus)"
  # At one CPU two workers and their browsers only contend, and each worker
  # with its renderer holds 0.6 GiB; one worker keeps the run beside the stack
  # in a 4 GiB pod.
  if [ "$cpus" -le 1 ]; then
    export E2E_WORKERS="${E2E_WORKERS:-1}" E2E_TIMEOUT_SCALE="${E2E_TIMEOUT_SCALE:-4}"
  elif [ "$cpus" -le 2 ]; then
    export E2E_WORKERS="${E2E_WORKERS:-2}" E2E_TIMEOUT_SCALE="${E2E_TIMEOUT_SCALE:-3}"
  elif [ "$cpus" -le 4 ]; then
    export E2E_WORKERS="${E2E_WORKERS:-3}" E2E_TIMEOUT_SCALE="${E2E_TIMEOUT_SCALE:-2}"
  fi
  # What this stack does not run. Specs tagged @needs-kubernetes or
  # @needs-keycloak skip with that reason instead of failing (see
  # e2e-tests/dependencies.ts). A value set by hand wins, even an empty one.
  # Kubernetes counts as available when the running backend started with it
  # (start_backend records that), and its runtime says that it runs: a
  # kubeconfig that appears later does not turn it on in that backend, and
  # one it cannot use turns it off.
  if [ -z "${E2E_UNAVAILABLE+set}" ]; then
    local unavailable=() kubernetes=off level=info
    read -r kubernetes level < "$BACKEND_KUBERNETES_FILE" 2>/dev/null || true
    if [ "$kubernetes" != on ] || ! kubernetes_runs "$level"; then
      unavailable+=(kubernetes)
    fi
    keycloak_requested || unavailable+=(keycloak)
    E2E_UNAVAILABLE="$(IFS=,; printf '%s' "${unavailable[*]}")"
  fi
  export E2E_UNAVAILABLE
  log "Playwright on $cpus CPU(s): ${E2E_WORKERS:-3} workers, timeouts x${E2E_TIMEOUT_SCALE:-1}; unavailable: ${E2E_UNAVAILABLE:-nothing}"
  cd "$PLATFORM_DIR/e2e-tests"
  export E2E_WIREMOCK_BASE_URL="http://127.0.0.1:$WIREMOCK_PORT"
  export E2E_WIREMOCK_INTERNAL_URL="http://127.0.0.1:$WIREMOCK_PORT"
  export E2E_A2A_FIXTURE_BASE_URL="http://127.0.0.1:$A2A_PORT"
  export E2E_UI_BASE_URL="http://localhost:$FRONTEND_PORT"
  export E2E_API_BASE_URL="http://localhost:$BACKEND_PORT"
  # The backend reaches Keycloak on the loopback; the browser uses localhost.
  keycloak_requested && export E2E_KEYCLOAK_BACKEND_URL="http://127.0.0.1:$KEYCLOAK_PORT"
  if [ $# -gt 0 ]; then
    run_playwright "$@"
  fi
  # Same projects as scripts/e2e-lite.sh; identity-providers needs Keycloak.
  # Without Keycloak, the specs that need it (identity providers, JWKS auth for
  # the LLM proxy and the MCP gateway) are tagged and skip, see above; so are
  # those that need a Kubernetes cluster (MCP server installs, the orchestrator).
  local projects=(--project=chromium --project=api)
  keycloak_requested && projects+=(--project=identity-providers)
  run_playwright "${projects[@]}" --grep-invert @quickstart
}

# Playwright from the e2e package, without pnpm's two wrapper processes, in
# the heavy lane (scripts/heavy-lane.ts) so it never runs beside a type check
# or a build. It declares no peak: the servers it tests are never paused.
run_playwright() {
  exec "$PLATFORM_DIR/node_modules/.bin/tsx" "$SCRIPT_DIR/heavy-lane.ts" \
    --label "e2e (Playwright)" -- "$PLATFORM_DIR/e2e-tests/node_modules/.bin/playwright" test "$@"
}

cmd_restart() {
  [ -s "$PGDATA/PG_VERSION" ] || external_database || die "nothing to restart; run 'up' first"
  cmd_down
  cmd_start 1 "$@"
}

# Restart one dev server. With ARCHESTRA_DEV_BACKEND_WATCH=false this is how backend
# changes reach the running server: tsdown builds, then the server starts.
cmd_reload() {
  require_platform_dir
  [ -f "$PAUSED_FILE" ] && die "the backend and frontend are paused for a memory-heavy command: run 'archestra-dev-lite resume' first"
  case "${1:-}" in
    backend)
      log "reloading the backend"
      stop_session backend
      if ! backend_watch; then
        # The build runs alone: a running frontend stops for it and comes back
        # from its build afterwards, also when the build fails.
        local frontend_was=""
        if session_alive frontend; then
          frontend_was="$(frontend_mode)"
          log "stopping the frontend while the backend builds"
          stop_session frontend
        fi
        if ! (build_backend) || ! start_backend; then
          if [ -n "$frontend_was" ]; then start_frontend "$frontend_was" keep; fi
          die "the backend did not build or start; see $LOG_DIR/backend-build.log and $LOG_DIR/backend.log"
        fi
        if [ -n "$frontend_was" ]; then start_frontend "$frontend_was" keep; fi
      else
        start_backend
      fi
      ;;
    frontend)
      # A production build (build or e2e mode) is rebuilt first.
      log "reloading the frontend"
      stop_session frontend
      # A production build runs alone, and the backend serves the build it
      # started with: it stops for the build and comes back to serve it.
      local mode restart_backend=0
      mode="$(frontend_mode)"
      if ! dev_server_mode "$mode" && session_alive backend; then
        log "stopping the backend while the frontend builds"
        stop_session backend
        restart_backend=1
      fi
      # The backend comes back as it ran: the settings of the stack (its
      # kubeconfig, its internal API address), not of this caller.
      if ! dev_server_mode "$mode" && ! (build_frontend); then
        if [ "$restart_backend" = 1 ]; then STACK_AS_KEPT=1 start_backend; fi
        die "frontend build failed; see $LOG_DIR/frontend-build.log"
      fi
      if [ "$restart_backend" = 1 ] && ! STACK_AS_KEPT=1 start_backend; then
        die "the backend did not start again; see $LOG_DIR/backend.log"
      fi
      start_frontend "$mode" keep
      ;;
    *) die "reload: expected backend or frontend" ;;
  esac
  wait_ready
}

# Sourced by scripts/dev-lite.test.sh for its functions; run as a command
# otherwise.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then
  return 0 2>/dev/null
fi

case "${1:-}" in
  up) shift; stack_lock; cmd_start 1 "$@" ;;
  restart) shift; stack_lock; cmd_restart "$@" ;;
  reload) shift; stack_lock; cmd_reload "$@" ;;
  start) shift; stack_lock; cmd_start 0 "$@" ;;
  prepare) cmd_prepare ;;
  pause) cmd_pause ;;
  resume) cmd_resume ;;
  idle-stop) cmd_idle_stop ;;
  frontend) shift; cmd_frontend "$@" ;;
  wait) wait_ready ;;
  status) cmd_status ;;
  logs) shift; cmd_logs "$@" ;;
  e2e) shift; cmd_e2e "$@" ;;
  down) stack_lock; cmd_down ;;
  reset) stack_lock; cmd_reset ;;
  -h|--help|help) usage 0 ;;
  *) usage 1 ;;
esac
