#!/usr/bin/env bash
# Checks of scripts/dev-lite.sh that need no running stack: the script is
# sourced for its functions, the processes and HTTP probes are stubbed, and
# the decisions a stack makes from them are asserted. Run from platform/:
#   bash scripts/dev-lite.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export ARCHESTRA_DEV_LITE_STATE_DIR
# Settings the developer exported must not decide the checks.
unset ARCHESTRA_DEV_LITE_KUBECONFIG ARCHESTRA_INTERNAL_API_BASE_URL ARCHESTRA_ORCHESTRATOR_KUBECONFIG \
  ARCHESTRA_ORCHESTRATOR_ENABLED ARCHESTRA_ORCHESTRATOR_BACKEND DOCKER_HOST ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL
ARCHESTRA_DEV_LITE_STATE_DIR="$(mktemp -d)"
trap 'rm -rf "$ARCHESTRA_DEV_LITE_STATE_DIR"' EXIT
# The checkout's own .env gives a stack its ports and database (the dev VM
# writes them there). Set empty here, they stay at their defaults.
export ARCHESTRA_DEV_EXTERNAL_DATABASE="" ARCHESTRA_FRONTEND_PORT="" ARCHESTRA_METRICS_PORT="" \
  ARCHESTRA_DEV_LITE_BACKEND_PORT="" ARCHESTRA_DEV_LITE_WIREMOCK_PORT="" ARCHESTRA_DEV_LITE_A2A_PORT="" \
  ARCHESTRA_DEV_LITE_KEYCLOAK_PORT="" ARCHESTRA_DEV_LITE_KEYCLOAK_MANAGEMENT_PORT=""
# shellcheck source=dev-lite.sh
source "$SCRIPT_DIR/dev-lite.sh"
# Not the dev VM, wherever the checks run; `shared` below is.
on_shared_machine() { return 1; }
mkdir -p "$LOG_DIR"
# A stack without a cluster: the kubeconfig its .env names does not exist.
ENV_FILE="$ARCHESTRA_DEV_LITE_STATE_DIR/env"
printf 'ARCHESTRA_ORCHESTRATOR_KUBECONFIG=%s/no-kubernetes.kubeconfig\n' "$ARCHESTRA_DEV_LITE_STATE_DIR" > "$ENV_FILE"

# --- stubs -----------------------------------------------------------------
ALIVE="backend frontend wiremock a2a" # the tmux sessions that exist
KEYCLOAK_ANSWERS=1                    # whether the realm endpoint answers
session_alive() { case " $ALIVE " in *" $1 "*) return 0 ;; esac; return 1; }
http_ok() { return 0; }
keycloak_ready() { [ "$KEYCLOAK_ANSWERS" = 1 ]; }
db_ready() { return 0; }
tmx() { return 0; }
log() { :; }
# `e2e` ends in run_playwright: here it prints what Playwright would get.
run_playwright() {
  echo "E2E_UNAVAILABLE=${E2E_UNAVAILABLE-unset} E2E_KEYCLOAK_BACKEND_URL=${E2E_KEYCLOAK_BACKEND_URL-unset} E2E_WORKERS=${E2E_WORKERS-unset} E2E_TIMEOUT_SCALE=${E2E_TIMEOUT_SCALE-unset} args: $*"
}

failures=0
check() {
  local name="$1"
  shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; failures=$((failures + 1)); fi
}
fails() { ! "$@"; }
# Captured first: with pipefail, `grep -q` closing the pipe would fail a pipeline.
says() {
  local text="$1" out
  shift
  out="$("$@" 2>&1 || true)"
  grep -q "$text" <<<"$out"
}
# The line number of the first line of $1 matching $2.
order_of() { awk -v want="$2" '$0 ~ want { print NR; exit }' <<<"$1"; }
wait_ready_quietly() { (ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS=2 wait_ready >/dev/null 2>&1); }
wait_ready_loudly() { (ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS=2 wait_ready) || true; }
e2e_output() { (cmd_e2e 2>&1) || true; }
e2e_succeeds() { (cmd_e2e >/dev/null 2>&1); }

# --- readiness -------------------------------------------------------------
never_started() { (ALIVE=""; ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS=2 wait_ready) 2>&1 || true; }
check "wait before the servers were ever started says to run up" grep -q "only prepared" <<<"$(never_started)"
check "a stack an older dev-lite.sh started counts as started" wait_ready_quietly
marker_of() { (ALIVE=""; tmx() { return 0; }; start_session backend /tmp true; cat "$SERVERS_FILE"); }
check "starting a server records the checkout it serves" test "$(marker_of)" = "$PLATFORM_DIR"
touch "$SERVERS_FILE"
rm -f "$KEYCLOAK_REQUESTED_FILE"
check "ready without Keycloak when none was requested" wait_ready_quietly

touch "$KEYCLOAK_REQUESTED_FILE"
KEYCLOAK_ANSWERS=0
check "not ready while a requested Keycloak has exited" fails wait_ready_quietly
check "the failure names Keycloak's log" says "keycloak exited" wait_ready_loudly

ALIVE="$ALIVE keycloak"
KEYCLOAK_ANSWERS=1
check "ready once the requested Keycloak runs and answers" wait_ready_quietly

# Keycloak answers on the first poll, then exits before the backend is ready
# on the second: the cached readiness must not hide the exit.
stale_keycloak() {
  (
    POLL=0
    http_ok() {
      case "$1" in
        */ready) POLL=$((POLL + 1)); [ "$POLL" -ge 2 ] ;;
        *) return 0 ;;
      esac
    }
    session_alive() { if [ "$1" = keycloak ] && [ "$POLL" -ge 2 ]; then return 1; fi; return 0; }
    ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS=20 wait_ready
  ) 2>&1
}
check "not ready when Keycloak answered, then exited before the backend was ready" fails stale_keycloak
check "that failure names Keycloak's log too" says "keycloak exited" stale_keycloak

# --- e2e -------------------------------------------------------------------
ALIVE="backend frontend wiremock a2a"
check "e2e refuses to run while a requested Keycloak is not running" fails e2e_succeeds
check "the refusal says so" says "Keycloak was requested but is not running" e2e_output

ALIVE="$ALIVE keycloak"
out="$(e2e_output)"
check "e2e with Keycloak: only Kubernetes is unavailable" grep -q "E2E_UNAVAILABLE=kubernetes " <<<"$out"
check "e2e with Keycloak: the backend-side URL is the loopback" grep -q "E2E_KEYCLOAK_BACKEND_URL=http://127.0.0.1:$KEYCLOAK_PORT " <<<"$out"
check "e2e with Keycloak: the identity-providers project runs" grep -q -- "--project=identity-providers" <<<"$out"

rm -f "$KEYCLOAK_REQUESTED_FILE"
ALIVE="backend frontend wiremock a2a"
out="$(e2e_output)"
check "e2e without Keycloak: both unavailable" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$out"
check "e2e without Keycloak: no backend-side Keycloak URL" grep -q "E2E_KEYCLOAK_BACKEND_URL=unset " <<<"$out"
check "e2e without Keycloak: no identity-providers project" fails grep -q -- "--project=identity-providers" <<<"$out"
# Kubernetes is what the running backend started with, not what .env names
# now: a kubeconfig that appeared later does not turn it on there.
rm -f "$BACKEND_KUBERNETES_FILE"
check "e2e: with no record of the start, Kubernetes is unavailable" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(e2e_output)"
echo on > "$BACKEND_KUBERNETES_FILE"
# Until the runtime says a word, e2e waits for it; with none, Kubernetes is
# unavailable.
check "e2e: not while the runtime has said nothing" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(ARCHESTRA_DEV_LITE_KUBERNETES_WAIT=0 e2e_output)"
printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log"
check "e2e: Kubernetes is available when the backend started with it and its runtime runs" grep -q "E2E_UNAVAILABLE=keycloak " <<<"$(e2e_output)"
# A kubeconfig the runtime cannot use turns it off after the start.
printf 'Failed to load Kubernetes config\n' >> "$LOG_DIR/backend.log"
check "e2e: not when the runtime failed since" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(e2e_output)"
# The watcher starts the backend again with no line of its own: the word of
# the new runtime wins.
printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log"
check "e2e: a runtime that runs after a failure counts" grep -q "E2E_UNAVAILABLE=keycloak " <<<"$(e2e_output)"
# The watcher stops the backend and starts it again: the word before the
# new start is of the backend it stopped, which may say it late.
printf 'Stopping previous server...\nMCP Server Runtime is running\nStarting server...\n' >> "$LOG_DIR/backend.log"
check "e2e: a word before a start again by the watcher does not count" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(ARCHESTRA_DEV_LITE_KUBERNETES_WAIT=0 e2e_output)"
# Above info the backend does not say that the runtime runs: nothing says
# it does, so the specs that need it skip, with no wait, and e2e says why.
printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log"
echo "on WARN" > "$BACKEND_KUBERNETES_FILE"
out="$(log() { echo "→ $*" >&2; }; e2e_output)"
check "e2e: at log level warn Kubernetes is unavailable" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$out"
check "and e2e says why" grep -q "ARCHESTRA_DEV_LITE_BACKEND_LOG_LEVEL=info runs them" <<<"$out"
echo on > "$BACKEND_KUBERNETES_FILE"
printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log"
# A start again after a crash is a new runtime, with no word yet.
printf 'Failed to initialize MCP Server Runtime: refused\nbackend exited (1); restarting in 1 s\n' >> "$LOG_DIR/backend.log"
check "e2e: a word before a restart does not count" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(ARCHESTRA_DEV_LITE_KUBERNETES_WAIT=0 e2e_output)"
check "e2e: a wait that is no whole number is the wait of 60 s, not none" test "$( (kubernetes_state() { echo; }; sleep() { echo slept; }; ARCHESTRA_DEV_LITE_KUBERNETES_WAIT=60s kubernetes_runs info) 2>/dev/null | grep -c slept)" -eq 60
# The word comes while e2e waits.
(sleep 2; printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log") &
check "e2e: waits for the word of the runtime" grep -q "E2E_UNAVAILABLE=keycloak " <<<"$(ARCHESTRA_DEV_LITE_KUBERNETES_WAIT=10 e2e_output)"
wait
# A new start of the session moves the log aside: its words are of the
# backend before.
printf 'Failed to load Kubernetes config\n' >> "$LOG_DIR/backend.log"
(ALIVE=""; start_session backend "$PLATFORM_DIR" true >/dev/null)
printf 'MCP Server Runtime is running\n' >> "$LOG_DIR/backend.log"
check "e2e: a failure of a session before does not count" grep -q "E2E_UNAVAILABLE=keycloak " <<<"$(e2e_output)"
# Much log after a failure: the check reads all of it.
{ printf 'Failed to load Kubernetes config\n'; seq 1 200000; } >> "$LOG_DIR/backend.log"
check "e2e: a failure early in a long log counts" grep -q "E2E_UNAVAILABLE=kubernetes,keycloak " <<<"$(e2e_output)"
rm -f "$BACKEND_KUBERNETES_FILE"
out="$(E2E_UNAVAILABLE= e2e_output)"
check "a value set by hand wins, even an empty one" grep -q "E2E_UNAVAILABLE= " <<<"$out"
e2e_at() { local stub_cpus="$1"; (available_cpus() { echo "$stub_cpus"; }; unset E2E_WORKERS E2E_TIMEOUT_SCALE; cmd_e2e 2>&1) || true; }
check "e2e at one CPU runs one worker with timeouts x4" grep -q "E2E_WORKERS=1 E2E_TIMEOUT_SCALE=4 " <<<"$(e2e_at 1)"
check "e2e at two CPUs runs two workers with timeouts x3" grep -q "E2E_WORKERS=2 E2E_TIMEOUT_SCALE=3 " <<<"$(e2e_at 2)"

# --- modes -------------------------------------------------------------------
# Each case runs in a subshell with its own environment: a test run inside an
# Agent Runtime must not see the pod's variables.
outside() { (unset ARCHESTRA_AGENT_RUNTIME_TASK_ID AMP_ORB ARCHESTRA_DEV_LITE_FRONTEND ARCHESTRA_DEV_LITE_SOURCE_MAPS ARCHESTRA_DEV_BACKEND_WATCH; "$@"); }
inside() { (unset AMP_ORB ARCHESTRA_DEV_LITE_FRONTEND ARCHESTRA_DEV_LITE_SOURCE_MAPS ARCHESTRA_DEV_BACKEND_WATCH; export ARCHESTRA_AGENT_RUNTIME_TASK_ID=task; "$@"); }
in_orb() { (unset ARCHESTRA_AGENT_RUNTIME_TASK_ID ARCHESTRA_DEV_LITE_FRONTEND ARCHESTRA_DEV_LITE_SOURCE_MAPS ARCHESTRA_DEV_BACKEND_WATCH; export AMP_ORB=1; "$@"); }
gives() { local want="$1" got; shift; got="$("$@" 2>/dev/null)" || return 1; [ "$got" = "$want" ]; }
with_frontend() { local value="$1"; shift; ARCHESTRA_DEV_LITE_FRONTEND="$value" "$@"; }
with_maps() { local value="$1"; shift; ARCHESTRA_DEV_LITE_SOURCE_MAPS="$value" "$@"; }

check "outside an Agent Runtime the frontend is the dev server" gives dev outside default_frontend_mode
check "inside one it is a production build" gives build inside default_frontend_mode
check "ARCHESTRA_DEV_LITE_FRONTEND chooses" gives dev inside with_frontend dev default_frontend_mode
check "an unknown frontend mode is refused" fails inside with_frontend fast default_frontend_mode
check "outside an Agent Runtime the backend keeps source maps" gives " --enable-source-maps" outside backend_node_flags
check "inside one it runs without them" gives "" inside backend_node_flags
check "ARCHESTRA_DEV_LITE_SOURCE_MAPS chooses" gives " --enable-source-maps" inside with_maps true backend_node_flags
check "an unknown source-maps value is refused" fails inside with_maps yes backend_node_flags
# An Amp orb's snapshot drops what .agents/setup exports, so the script itself
# gives an orb the Agent Runtime's defaults.
check "in an Amp orb the frontend is a production build" gives build in_orb default_frontend_mode
check "and the backend runs without source maps" gives "" in_orb backend_node_flags
check "and without the watcher" fails in_orb backend_watch
check "outside both the backend keeps the watcher" outside backend_watch
with_amp_orb() { local value="$1"; shift; AMP_ORB="$value" "$@"; }
check "AMP_ORB other than 1 is not an orb" gives dev outside with_amp_orb 0 default_frontend_mode

# --e2e without ARCHESTRA_DEV_LITE_WIREMOCK_JAR looks where .agents/setup
# installs the jar (see its wiremock_jar), named for the version the lite
# image pins. Prints the jar WireMock would start with.
pinned_wiremock="$(sed -n 's/^ARG WIREMOCK_VERSION=//p' "$PLATFORM_DIR/dev/lite-runtime/Dockerfile")"
wiremock_jar_used() {
  (
    unset ARCHESTRA_DEV_LITE_WIREMOCK_JAR
    HOME="$ARCHESTRA_DEV_LITE_STATE_DIR/home"
    rm -rf "$HOME" && mkdir -p "$HOME/.local/share/archestra-lite"
    touch "$HOME/.local/share/archestra-lite/wiremock-standalone-$1.jar"
    STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/e2e-deps"
    command() { return 0; } # java
    start_session() { if [ "$1" = wiremock ]; then grep -o 'wiremock-standalone-[^ ]*\.jar' <<<"$3"; fi; }
    start_e2e_deps
  ) 2>&1
}
check "--e2e finds the jar .agents/setup installs" test "$(wiremock_jar_used "$pinned_wiremock")" = "wiremock-standalone-$pinned_wiremock.jar"
check "but not a jar of another version" grep -q "needs a WireMock standalone jar at .*/wiremock-standalone-$pinned_wiremock.jar" <<<"$(wiremock_jar_used 0.0.1)"

# start_frontend builds for every mode but dev, and records the mode, which
# the backend reads when it starts. Only dev mode has a server of its own.
frontend_start() {
  (
    ALIVE=""
    free_ports() { :; }
    build_frontend() { echo built; }
    start_session() { echo "started $1 in $2"; }
    start_frontend "$1"
    echo "mode $(frontend_mode)"
  )
}
out="$(frontend_start build)"
check "build mode builds" grep -qx built <<<"$out"
check "and starts no server: the backend serves the build" fails grep -q "^started" <<<"$out"
check "build mode is recorded" grep -q "mode build" <<<"$out"
out="$(frontend_start dev)"
check "dev mode builds nothing" fails grep -qx built <<<"$out"
check "dev mode starts the dev server" grep -q "^started frontend in $PLATFORM_DIR/frontend" <<<"$out"
check "dev mode is recorded" grep -q "mode dev" <<<"$out"
# The backend serves the frontend the way the recorded mode says.
backend_start() {
  (
    ALIVE=""
    free_ports() { :; }
    backend_watch() { return 0; }
    start_session() { echo "$3"; }
    echo "$1" > "$FRONTEND_MODE_FILE"
    start_backend
    echo "serves $(backend_serves)"
  )
}
out="$(backend_start dev)"
check "in dev mode the backend forwards pages to the dev server" grep -q "ARCHESTRA_FRONTEND_DEV_SERVER_URL=http://127.0.0.1:$VITE_PORT" <<<"$out"
check "and records it" grep -qx "serves dev" <<<"$out"
out="$(backend_start build)"
check "in build mode it serves the build" fails grep -q "ARCHESTRA_FRONTEND_DEV_SERVER_URL" <<<"$out"
check "and records that" grep -qx "serves built" <<<"$out"
check "the backend listens on the app's port" grep -q "ARCHESTRA_PORT=$FRONTEND_PORT" <<<"$out"
# A .env copied from another checkout names port 9000; this stack has its own.
copied_env_start() { (ENV_FILE="$ARCHESTRA_DEV_LITE_STATE_DIR/copied.env"; printf 'ARCHESTRA_INTERNAL_API_BASE_URL=%s\n' "$1" > "$ENV_FILE"; BACKEND_PORT=23000; backend_start build); }
check "and on its own former API port, not the one of a copied .env" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://127.0.0.1:23000" <<<"$(copied_env_start http://127.0.0.1:9000)"
check "a host named there stays, with the stack's port" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000/api" <<<"$(copied_env_start http://host.docker.internal:9000/api)"
check "with no URL in .env it is the loopback address" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://127.0.0.1:23000" <<<"$(copied_env_start "")"
check "a URL with a query goes to the backend as one word" grep -qF 'ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000/api\?a=1\&b=2' <<<"$(copied_env_start 'http://host.docker.internal:9000/api?a=1&b=2')"
check "an exported URL wins over .env, as in the backend" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000" <<<"$(ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:9000 copied_env_start http://127.0.0.1:9000)"
check "a single-quoted URL in .env keeps its host" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000" <<<"$(copied_env_start "'http://host.docker.internal:9000'")"
check "a URL with a comment after it keeps its host" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000" <<<"$(copied_env_start 'http://host.docker.internal:9000 # for containers')"
dotenv_forms_start() { (ENV_FILE="$ARCHESTRA_DEV_LITE_STATE_DIR/forms.env"; printf '%s\n' "$1" > "$ENV_FILE"; BACKEND_PORT=23000; backend_start build); }
check "an exported assignment in .env keeps its host" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000" <<<"$(dotenv_forms_start 'export ARCHESTRA_INTERNAL_API_BASE_URL="http://host.docker.internal:9000"')"
check "spaces around = keep the host" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000" <<<"$(dotenv_forms_start 'ARCHESTRA_INTERNAL_API_BASE_URL = http://host.docker.internal:9000')"
check "a query with no path keeps its place after the port" grep -qF 'ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:23000\?mode=dev' <<<"$(copied_env_start 'http://host.docker.internal?mode=dev')"
# --- several stacks on one machine (the dev VM) ---------------------------
shared() { (on_shared_machine() { return 0; }; "$@"); }
check "in the dev VM the dev server starts on demand" gives lazy shared outside default_frontend_mode
check "and the backend runs without source maps" gives "" shared outside backend_node_flags
check "and without the watcher" fails shared outside backend_watch
check "an Agent Runtime in the dev VM still gets a build" gives build shared inside default_frontend_mode
check "ARCHESTRA_DEV_LITE_FRONTEND still chooses there" gives dev shared outside with_frontend dev default_frontend_mode
out="$(frontend_start lazy)"
check "lazy mode builds nothing" fails grep -qx built <<<"$out"
check "and starts no server: a page request does" fails grep -q "^started" <<<"$out"
check "lazy mode is recorded" grep -q "mode lazy" <<<"$out"
out="$(backend_start lazy)"
check "in lazy mode the backend forwards pages to the dev server" grep -q "ARCHESTRA_FRONTEND_DEV_SERVER_URL=http://127.0.0.1:$VITE_PORT" <<<"$out"
check "and is given the command that starts it" grep -q "ARCHESTRA_FRONTEND_DEV_SERVER_START_COMMAND=.*dev-lite.sh.*frontend.*start" <<<"$out"
check "in dev mode it is given no such command" fails grep -q "DEV_SERVER_START_COMMAND" <<<"$(backend_start dev)"
check "a lazy frontend is served once the backend runs" test "$(ALIVE=backend; echo lazy > "$FRONTEND_MODE_FILE"; echo dev > "$BACKEND_SERVES_FILE"; frontend_alive && echo yes)" = yes
check "without a cluster the lite backend runs without Kubernetes" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$out"
given_kubeconfig="$ARCHESTRA_DEV_LITE_STATE_DIR/given.kubeconfig"
: > "$given_kubeconfig"
# The decision of a start, and what a later start without the variable keeps.
kube_start() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-$1"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; shift; "$@"; backend_start lazy | grep -o "ARCHESTRA_ORCHESTRATOR_[A-Z_]*=[^ ]*" | sort | tr '\n' ' '; cat "$BACKEND_KUBERNETES_FILE"); }
out="$(kube_start given export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig")"
check "with a kubeconfig given the backend gets it, and Kubernetes" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=true ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$given_kubeconfig" <<<"$out"
check "and e2e counts on it, at the backend's log level" grep -qE " on info$" <<<"$out"
check "a reload without the variable keeps it" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=true" <<<"$(kube_start given true)"
check "an exported orchestrator kubeconfig is the stack's too" grep -q "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$given_kubeconfig" <<<"$(kube_start exported export ARCHESTRA_ORCHESTRATOR_KUBECONFIG="$given_kubeconfig")"
relative="$(cd "$ARCHESTRA_DEV_LITE_STATE_DIR" && kube_start relative export ARCHESTRA_DEV_LITE_KUBECONFIG=given.kubeconfig)"
check "a relative kubeconfig goes to the backend as an absolute path" grep -q "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$given_kubeconfig" <<<"$relative"
out="$(kube_start missing export ARCHESTRA_DEV_LITE_KUBECONFIG=/no/such/kubeconfig)"
check "a given kubeconfig that does not exist turns it off" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$out"
check "and e2e skips what needs it" grep -q " off$" <<<"$out"
check "a kubeconfig in .env alone is not the stack's" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(kube_start dotenv eval 'ENV_FILE=$STATE_DIR/kube.env; printf "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=%s\n" "$given_kubeconfig" > "$ENV_FILE"')"
check "an orchestrator turned off by hand stays off" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(kube_start off export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig" ARCHESTRA_ORCHESTRATOR_ENABLED=false)"
off_in_dotenv() { kube_start "dotenv-off-$1" eval 'ENV_FILE=$STATE_DIR/off.env; printf "%s\n" "'"$2"'" > "$ENV_FILE"; export ARCHESTRA_DEV_LITE_KUBECONFIG='"$given_kubeconfig"; }
check "an off switch in .env stays off" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(off_in_dotenv plain 'ARCHESTRA_ORCHESTRATOR_ENABLED=false')"
check "also after a byte order mark" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(off_in_dotenv bom $'\xef\xbb\xbfARCHESTRA_ORCHESTRATOR_ENABLED=false')"
off_then_resume() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-resume"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig" ARCHESTRA_ORCHESTRATOR_ENABLED=false; backend_start lazy >/dev/null); backend_start lazy | grep -o "ARCHESTRA_ORCHESTRATOR_ENABLED=[a-z]*"); }
check "a stack started with Kubernetes off resumes with it off" grep -qx "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(off_then_resume)"
resume_elsewhere() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-elsewhere"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig"; backend_start lazy >/dev/null); cd /; ARCHESTRA_DEV_LITE_KUBECONFIG=given.kubeconfig STACK_AS_KEPT=1 backend_start lazy | grep -o "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=[^ ]*"); }
check "a resume keeps the kubeconfig of the stack, not a relative one of its caller" grep -qx "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$given_kubeconfig" <<<"$(resume_elsewhere)"
resume_switched_off() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-switch"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig"; backend_start lazy >/dev/null); ARCHESTRA_ORCHESTRATOR_ENABLED=false STACK_AS_KEPT=1 backend_start lazy | grep -o "ARCHESTRA_ORCHESTRATOR_ENABLED=[a-z]*"; cat "$STATE_DIR/kubeconfig-path"); }
check "a resume keeps Kubernetes on whatever its caller's environment says" grep -qx "ARCHESTRA_ORCHESTRATOR_ENABLED=true" <<<"$(resume_switched_off)"
check "and keeps the kubeconfig" grep -qx "$given_kubeconfig" <<<"$(resume_switched_off)"
# --- MCP servers on Docker instead of Kubernetes ---------------------------
docker_start() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/docker-$1"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; shift; "$@"; backend_start lazy | grep -oE "(ARCHESTRA_ORCHESTRATOR_[A-Z_]*|DOCKER_HOST)=[^ ]*" | sort | tr '\n' ' '; cat "$BACKEND_KUBERNETES_FILE"); }
out="$(docker_start given export ARCHESTRA_ORCHESTRATOR_BACKEND=docker DOCKER_HOST=unix:///mine.sock ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig")"
check "on Docker the backend gets the engine and no kubeconfig" grep -qx "ARCHESTRA_ORCHESTRATOR_BACKEND=docker ARCHESTRA_ORCHESTRATOR_ENABLED=true DOCKER_HOST=unix:///mine.sock off" <<<"$out"
check "a reload without the variables keeps the engine" grep -q "BACKEND=docker .*DOCKER_HOST=unix:///mine.sock" <<<"$(docker_start given true)"
check "a reload from a shell with another DOCKER_HOST keeps it too" grep -q "BACKEND=docker .*DOCKER_HOST=unix:///mine.sock" <<<"$(docker_start given export DOCKER_HOST=unix:///other.sock ARCHESTRA_ORCHESTRATOR_BACKEND=docker)"
mistyped_backend() { (ALIVE=""; free_ports() { :; }; start_session() { echo "started"; }; export ARCHESTRA_ORCHESTRATOR_BACKEND=dokcer; start_backend || echo "refused"); }
check "a mistyped backend is refused instead of starting Kubernetes" test "$(mistyped_backend)" = refused
check "a resume keeps it whatever its caller's environment says" grep -q "BACKEND=docker .*DOCKER_HOST=unix:///mine.sock" <<<"$(docker_start given export STACK_AS_KEPT=1 DOCKER_HOST=unix:///other.sock ARCHESTRA_ORCHESTRATOR_BACKEND=kubernetes)"
check "choosing Kubernetes again leaves Docker" grep -q "BACKEND=kubernetes" <<<"$(docker_start given export ARCHESTRA_ORCHESTRATOR_BACKEND=kubernetes)"
check "and forgets the engine" grep -q "BACKEND=kubernetes" <<<"$(docker_start given true)"
check "the usual socket is the default" grep -q "DOCKER_HOST=unix:///var/run/docker.sock" <<<"$(docker_start default eval 'unset DOCKER_HOST; export ARCHESTRA_ORCHESTRATOR_BACKEND=docker')"
check "an orchestrator turned off by hand stays off on Docker too" grep -q "ENABLED=false" <<<"$(docker_start off export ARCHESTRA_ORCHESTRATOR_BACKEND=docker ARCHESTRA_ORCHESTRATOR_ENABLED=false)"
resume_off_in_checkout() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-checkout-off"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; ENV_FILE="$STATE_DIR/checkout.env"; : > "$ENV_FILE"; (export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig"; backend_start lazy >/dev/null); printf 'ARCHESTRA_ORCHESTRATOR_ENABLED=false\n' > "$ENV_FILE"; STACK_AS_KEPT=1 backend_start lazy | grep -o "ARCHESTRA_ORCHESTRATOR_ENABLED=[a-z]*"); }
check "but the off switch of the checkout's .env holds on a resume" grep -qx "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(resume_off_in_checkout)"
failed_start_keeps() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-failed"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (export ARCHESTRA_DEV_LITE_KUBECONFIG="$given_kubeconfig"; backend_start lazy >/dev/null); (start_session() { return 1; }; export ARCHESTRA_DEV_LITE_KUBECONFIG=; ARCHESTRA_INTERNAL_API_BASE_URL=http://elsewhere:1 start_backend >/dev/null 2>&1) || true; cat "$STATE_DIR/kubeconfig-path"; cat "$STATE_DIR/internal-api-url"); }
out="$(failed_start_keeps)"
check "a start that failed keeps the kubeconfig of the backend before" grep -qx "$given_kubeconfig" <<<"$out"
check "and its internal API address" fails grep -q "elsewhere" <<<"$out"
check "also written as KEY: value" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(off_in_dotenv colon 'ARCHESTRA_ORCHESTRATOR_ENABLED: false')"
check "also in back quotes" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(off_in_dotenv backtick 'ARCHESTRA_ORCHESTRATOR_ENABLED=\`false\`')"
# Any text in .env, as it is: it goes through the environment, not quotes.
dotenv_text() { kube_start "dotenv-text-$1" eval 'ENV_FILE=$STATE_DIR/text.env; printf "%s\n" "$DOTENV_TEXT" > "$ENV_FILE"; export ARCHESTRA_DEV_LITE_KUBECONFIG='"$given_kubeconfig"; }
check "also with its value on the next line, as dotenv reads it" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(DOTENV_TEXT=$'ARCHESTRA_ORCHESTRATOR_ENABLED=\n"false"' dotenv_text next-line)"
check "an assignment inside a value in quotes is no setting" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=true" <<<"$(DOTENV_TEXT=$'NOTE="a\nARCHESTRA_ORCHESTRATOR_ENABLED=false\nb"' dotenv_text quoted)"
check "a no-break space before a comment is white space, as for dotenv" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(DOTENV_TEXT=$'ARCHESTRA_ORCHESTRATOR_ENABLED=false\xc2\xa0# off here' dotenv_text no-break)"
check "a line separator ends a line, as for dotenv" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(DOTENV_TEXT=$'# note\xe2\x80\xa8ARCHESTRA_ORCHESTRATOR_ENABLED=false' dotenv_text line-separator)"
resume_internal() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-internal"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:9000 backend_start lazy >/dev/null); unset ARCHESTRA_INTERNAL_API_BASE_URL; STACK_AS_KEPT=1 backend_start lazy | grep -o "ARCHESTRA_INTERNAL_API_BASE_URL=[^ ]*"); }
check "a resume keeps the internal API address of the stack" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:$BACKEND_PORT" <<<"$(resume_internal)"
resume_moved() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-moved"; mkdir -p "$STATE_DIR"; BACKEND_KUBERNETES_FILE="$STATE_DIR/kubernetes"; (ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:9000 backend_start lazy >/dev/null); unset ARCHESTRA_INTERNAL_API_BASE_URL; BACKEND_PORT=45678 STACK_AS_KEPT=1 backend_start lazy | grep -o "ARCHESTRA_INTERNAL_API_BASE_URL=[^ ]*"); }
check "with the port of the backend that the stack has now" grep -q "ARCHESTRA_INTERNAL_API_BASE_URL=http://host.docker.internal:45678" <<<"$(resume_moved)"
check "a switch that cannot be read keeps Kubernetes off" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(kube_start unreadable eval 'ENV_FILE=$STATE_DIR/unread.env; printf "OTHER=1\n" > "$ENV_FILE"; perl() { return 2; }; export ARCHESTRA_DEV_LITE_KUBECONFIG='"$given_kubeconfig")"
in_state_kubeconfig() { (STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/kube-own"; mkdir -p "$STATE_DIR"; printf 'apiVersion: v1\n' > "$STATE_DIR/kubeconfig"; ARCHESTRA_DEV_LITE_KUBECONFIG="$STATE_DIR/kubeconfig" lite_kubeconfig >/dev/null; cat "$STATE_DIR/kubeconfig"); }
check "a kubeconfig kept in the state folder is not written over" grep -qx "apiVersion: v1" <<<"$(in_state_kubeconfig)"
check "an empty kubeconfig forgets the one kept" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(kube_start given export ARCHESTRA_DEV_LITE_KUBECONFIG=)"
check "in the dev VM the lite backend runs without Kubernetes" grep -q "ARCHESTRA_ORCHESTRATOR_ENABLED=false" <<<"$(shared backend_start lazy)"
# What the backend's start command runs, and what the idle watcher runs.
lazy_frontend() {
  (
    ALIVE="${LAZY_ALIVE-backend}"
    require_platform_dir() { :; }
    stack_lock() { :; }
    free_ports() { :; }
    start_session() { echo "started $1"; }
    stop_session() { echo "stopped $1"; }
    echo "${LAZY_MODE:-lazy}" > "$FRONTEND_MODE_FILE"
    cmd_frontend "$@" 2>&1
  )
}
check "frontend start starts the dev server" grep -qx "started frontend" <<<"$(lazy_frontend start)"
check "a running dev server is not started again" fails grep -q "^started" <<<"$(LAZY_ALIVE="backend frontend" lazy_frontend start)"
check "frontend start needs a running backend" grep -q "backend is not running" <<<"$(LAZY_ALIVE="" lazy_frontend start || true)"
check "frontend start is refused outside lazy mode" fails eval 'LAZY_MODE=dev lazy_frontend start >/dev/null'
check "frontend stop stops the dev server alone" grep -qx "stopped frontend" <<<"$(LAZY_ALIVE="backend frontend" lazy_frontend stop)"
paused_frontend_start() { (touch "$PAUSED_FILE"; lazy_frontend start); rm -f "$PAUSED_FILE"; }
check "frontend start is refused while a heavy command has the stack paused" grep -q "paused for a memory-heavy command" <<<"$(paused_frontend_start || true)"
# idle-stop: the dev VM's watcher, for a stack nobody uses.
idle_stop() {
  (
    ALIVE="${IDLE_ALIVE-backend frontend}"
    require_platform_dir() { :; }
    stack_lock() { :; }
    stop_session() { echo "stopped $1"; }
    echo lazy > "$FRONTEND_MODE_FILE"; echo dev > "$BACKEND_SERVES_FILE"
    cmd_idle_stop 2>&1
  )
}
rm -f "$PAUSED_FILE" "$IDLE_FILE" "$KEYCLOAK_REQUESTED_FILE"
out="$(idle_stop)"
check "idle-stop stops the frontend and the backend" test "$(grep -c '^stopped' <<<"$out")" = 2
check "and records what it stopped, for up" grep -qx "frontend=lazy" "$IDLE_FILE"
rm -f "$IDLE_FILE"
touch "$PAUSED_FILE"
check "idle-stop leaves a stack a heavy command paused" fails grep -q "^stopped" <<<"$(idle_stop)"
check "and writes no marker for it" test ! -e "$IDLE_FILE"
rm -f "$PAUSED_FILE"
check "idle-stop leaves a stack started for the e2e suite" fails grep -q "^stopped" <<<"$(IDLE_ALIVE="backend frontend wiremock a2a" idle_stop)"
check "idle-stop of a stopped stack writes no marker" test -z "$(IDLE_ALIVE="" idle_stop >/dev/null; ls "$IDLE_FILE" 2>/dev/null)"
# A stack's own tmux server, ports and database.
other_stack() { (ARCHESTRA_DEV_LITE_STATE_DIR="$ARCHESTRA_DEV_LITE_STATE_DIR/other" bash -c 'source "$1"; echo "$TMUX_SOCKET"' _ "$SCRIPT_DIR/dev-lite.sh"); }
check "a stack with a state dir of its own has a tmux server of its own" test "$(other_stack)" != "$TMUX_SOCKET"
check "the default state dir keeps the tmux server's name" test "$(ARCHESTRA_DEV_LITE_STATE_DIR="" bash -c 'source "$1"; echo "$TMUX_SOCKET"' _ "$SCRIPT_DIR/dev-lite.sh")" = archestra-dev-lite
ports_of() { (ARCHESTRA_FRONTEND_PORT=17000 ARCHESTRA_DEV_LITE_BACKEND_PORT=23000 ARCHESTRA_METRICS_PORT=22050 bash -c 'source "$1"; echo "$FRONTEND_PORT $BACKEND_PORT $METRICS_PORT $VITE_PORT"' _ "$SCRIPT_DIR/dev-lite.sh"); }
check "a stack's ports come from its settings" test "$(ports_of)" = "17000 23000 22050 19173"
# A listener of another checkout is another stack's server: never killed.
(cd /tmp && exec sleep 30) & foreign=$!
(cd "$PLATFORM_DIR" && exec sleep 30) & own=$!
sleep 0.2
check "a process of another folder is not this stack's" fails own_process "$foreign"
check "a process of this checkout is" own_process "$own"
kill "$foreign" "$own" 2>/dev/null || true
# The database of a server the stack does not own.
external() { (external_database() { return 0; }; env_value() { [ "$1" = ARCHESTRA_DATABASE_URL ] && printf 'postgresql://archestra:x@localhost:5432/archestra_stack_7?schema=public'; }; "$@"); }
check "an external database's URL is the one in .env" gives "postgresql://archestra:x@localhost:5432/archestra_stack_7?schema=public" external database_url
external_start() { (db_ready() { return 0; }; initdb() { echo initdb; }; pg_ctl() { echo pg_ctl; }; external start_postgres); }
check "an external database is never initialised or started" test -z "$(external_start)"
check "an external database that does not answer stops the start" fails eval '(db_ready() { return 1; }; external start_postgres) 2>/dev/null'
external_env() { (ENV_FILE="$ARCHESTRA_DEV_LITE_STATE_DIR/external.env"; printf 'ARCHESTRA_DATABASE_URL=postgresql://kept\n' > "$ENV_FILE"; external_database() { return 0; }; ensure_env 0 0 >/dev/null 2>&1; grep '^ARCHESTRA_DATABASE_URL=' "$ENV_FILE"); }
check "and its URL in .env is left alone" test "$(external_env)" = "ARCHESTRA_DATABASE_URL=postgresql://kept"
# `up` writes nothing of the orchestrator to .env, which a Tilt stack of the
# same checkout reads too.
orchestrator_env() {
  (
    ENV_FILE="$ARCHESTRA_DEV_LITE_STATE_DIR/orchestrator.env"
    printf 'ARCHESTRA_ORCHESTRATOR_KUBECONFIG=/tilt/kubeconfig\n' > "$ENV_FILE"
    ensure_env 0 0 >/dev/null 2>&1
    grep '^ARCHESTRA_ORCHESTRATOR_' "$ENV_FILE" | sort
  )
}
check ".env keeps the kubeconfig of Tilt, and gets no off switch" test "$(ARCHESTRA_DEV_LITE_KUBECONFIG=/given/kubeconfig orchestrator_env)" = "ARCHESTRA_ORCHESTRATOR_KUBECONFIG=/tilt/kubeconfig"

# vite empties its output directory first: a failed frontend build leaves the
# last one, also under a caller's `if`, which switches errexit off.
failed_frontend_build() {
  (
    scratch="$ARCHESTRA_DEV_LITE_STATE_DIR/frontend-build"
    PLATFORM_DIR="$scratch/platform"
    FRONTEND_DIST_DIR="$PLATFORM_DIR/frontend/dist"
    mkdir -p "$FRONTEND_DIST_DIR" "$PLATFORM_DIR/frontend/node_modules/.bin"
    echo last > "$FRONTEND_DIST_DIR/index.html"
    printf '#!/usr/bin/env bash\nmkdir -p "$3" && echo partial > "$3/index.html"\nexit 1\n' > "$PLATFORM_DIR/frontend/node_modules/.bin/vite"
    chmod +x "$PLATFORM_DIR/frontend/node_modules/.bin/vite"
    if build_frontend; then echo "build reported success"; fi
  ) 2>&1 || true
  cat "$ARCHESTRA_DEV_LITE_STATE_DIR/frontend-build/platform/frontend/dist/index.html" 2>/dev/null
}
out="$(failed_frontend_build)"
check "a failed frontend build keeps the last build" grep -qx last <<<"$out"
check "and fails, even inside an if" fails grep -q "reported success" <<<"$out"

# tsdown empties dist/ first: a failed backend build leaves the last one.
failed_backend_build() {
  (
    scratch="$ARCHESTRA_DEV_LITE_STATE_DIR/backend-build"
    PLATFORM_DIR="$scratch/platform"
    STATE_DIR="$scratch/state"
    mkdir -p "$PLATFORM_DIR/backend/dist" "$PLATFORM_DIR/backend/node_modules/.bin"
    echo last > "$PLATFORM_DIR/backend/dist/server.mjs"
    printf '#!/usr/bin/env bash\nrm -rf dist\nexit 1\n' > "$PLATFORM_DIR/backend/node_modules/.bin/tsdown"
    chmod +x "$PLATFORM_DIR/backend/node_modules/.bin/tsdown"
    build_backend || true
  ) > /dev/null 2>&1 || true
  cat "$ARCHESTRA_DEV_LITE_STATE_DIR/backend-build/platform/backend/dist/server.mjs" 2>/dev/null
}
check "a failed backend build keeps the last build to start again" test "$(failed_backend_build)" = last

# --- start order, prepare, pause --------------------------------------------
# Every step echoes its name; the builds and servers act on a scratch platform
# directory, so `keep` finds builds there and nothing touches the checkout.
lifecycle() {
  (
    ALIVE="${LIFE_ALIVE:-}"
    export ARCHESTRA_AGENT_RUNTIME_TASK_ID=task
    unset ARCHESTRA_DEV_LITE_FRONTEND ARCHESTRA_DEV_BACKEND_WATCH
    scratch="$ARCHESTRA_DEV_LITE_STATE_DIR/scratch-${BUILT:-1}"
    PLATFORM_DIR="$scratch/platform"
    FRONTEND_DIST_DIR="$PLATFORM_DIR/frontend/dist"
    mkdir -p "$PLATFORM_DIR/backend/dist" "$FRONTEND_DIST_DIR"
    if [ "${BUILT:-1}" = 1 ]; then
      touch "$PLATFORM_DIR/backend/dist/server.mjs" "$FRONTEND_DIST_DIR/index.html"
    fi
    # FRONTEND_BUILT=0: the backend's build is there, the frontend's is not.
    if [ "${FRONTEND_BUILT:-1}" = 0 ]; then rm -f "$FRONTEND_DIST_DIR/index.html"; fi
    require_platform_dir() { :; }
    for step in ensure_env install_dependencies install_native_addons start_postgres wait_for_db migrate \
      build_native_addons build_frontend build_backend wait_ready; do
      eval "$step() { echo \"$step \${1:-}\"; }"
    done
    # LIFE_FAIL: the stubbed steps that fail.
    for step in ${LIFE_FAIL:-}; do
      eval "$step() { echo \"$step failed\"; return 1; }"
    done
    # NATIVE_MISSING: crates whose prebuilt addon was not found.
    missing_native_addons() { if [ -n "${NATIVE_MISSING:-}" ]; then echo "$NATIVE_MISSING"; fi; }
    stop_session() { echo "stop_session $1"; ALIVE="${ALIVE// $1/}"; }
    free_ports() { :; }
    start_session() { echo "server $1"; ALIVE="$ALIVE $1"; }
    "$@"
  ) 2>&1
}
rm -f "$PAUSED_FILE" "$SERVERS_FILE"
out="$(lifecycle cmd_start 1)"
check "up builds the frontend before the backend" test "$(order_of "$out" "^build_frontend")" -lt "$(order_of "$out" "^build_backend")"
check "up builds both before starting a server" test "$(order_of "$out" "^build_backend")" -lt "$(order_of "$out" "^server backend")"
check "up starts one server: the backend, which serves the frontend's build" test "$(grep "^server" <<<"$out")" = "server backend"
check "up builds the frontend once" test "$(grep -c "^build_frontend" <<<"$out")" -eq 1
backend_running_up() { (session_alive() { [ "$1" = backend ]; }; FRONTEND_BUILT=0 lifecycle cmd_start 1); }
out="$(backend_running_up)"
check "up stops a running backend before the frontend builds" test "$(order_of "$out" "^stop_session backend")" -lt "$(order_of "$out" "^build_frontend")"
check "and does not rebuild that backend" fails grep -q "^build_backend" <<<"$out"
out="$(NATIVE_MISSING=app-runtime-rs FRONTEND_BUILT=0 LIFE_ALIVE=" backend" lifecycle cmd_start 1)"
check "up builds missing native addons first, with no server running" \
  test "$(order_of "$out" "^stop_session backend")" -lt "$(order_of "$out" "^build_native_addons")"
check "then the frontend" test "$(order_of "$out" "^build_native_addons")" -lt "$(order_of "$out" "^build_frontend")"

out="$(lifecycle cmd_prepare)"
check "prepare migrates" grep -q "^migrate" <<<"$out"
check "prepare builds nothing" fails grep -q "^build_" <<<"$out"
out="$(NATIVE_MISSING=app-runtime-rs lifecycle cmd_prepare)"
check "prepare leaves native addons without a prebuilt one to up" fails grep -q "^build_" <<<"$out"
check "prepare starts no server" fails grep -q "^server" <<<"$out"

paused_lifecycle() { printf 'frontend=%s\nbackend=1\n' "${PAUSED_MODE:-build}" > "$PAUSED_FILE"; lifecycle "$@"; }
out="$(paused_lifecycle cmd_start 1)"
check "up after pause serves the builds it has" fails grep -q "^build_" <<<"$out"
check "up after pause starts the backend, which serves the build" test "$(grep "^server" <<<"$out")" = "server backend"
check "up clears the pause" test ! -f "$PAUSED_FILE"
out="$(BUILT=0 paused_lifecycle cmd_start 1)"
check "up after pause builds what is missing, before any server starts" test "$(order_of "$out" "^build_frontend")" -lt "$(order_of "$out" "^server backend")"
out="$(PAUSED_MODE=dev paused_lifecycle cmd_start 1)"
check "up after pausing another frontend mode builds this one" grep -q "^build_frontend" <<<"$out"

running_pause() { (session_alive() { return 0; }; lifecycle cmd_pause); }
out="$(running_pause)"
check "pause stops both servers" test "$(grep -c "^stop_session" <<<"$out")" -eq 2
check "pause records the pause" test -f "$PAUSED_FILE"
check "pause says how to resume" grep -q "archestra-dev-lite resume" <<<"$out"
resume_paused() { (db_ready() { return 0; }; lifecycle cmd_resume); }
running_pause >/dev/null
out="$(resume_paused)"
check "resume builds nothing" fails grep -q "^build_" <<<"$out"
check "resume starts the backend, which serves the build" test "$(grep "^server" <<<"$out")" = "server backend"
check "resume clears the pause" test ! -f "$PAUSED_FILE"
check "resume without a pause does nothing" grep -q "not paused" <<<"$(resume_paused)"
printf 'frontend=none\nbackend=1\n' > "$PAUSED_FILE"
out="$(resume_paused)"
check "resume of a backend-only pause starts only the backend" test "$(grep -c "^server" <<<"$out")" -eq 1
printf 'frontend=dev\nbackend=0\n' > "$PAUSED_FILE"
out="$(resume_paused)"
check "resume of a pause that stopped only the dev server starts only it" test "$(grep "^server" <<<"$out")" = "server frontend"
printf 'frontend=build\nbackend=1\n' > "$PAUSED_FILE"
out="$( (BUILT=0; db_ready() { return 0; }; lifecycle cmd_resume) )"
check "resume makes a missing build before either server starts" test "$(order_of "$out" "^build_frontend")" -lt "$(order_of "$out" "^server backend")"
printf 'frontend=build\nbackend=1\n' > "$PAUSED_FILE"
( (db_ready() { return 0; }; start_backend() { return 1; }; lifecycle cmd_resume) >/dev/null 2>&1 ) || true
check "a failed resume keeps the pause" grep -q "^frontend=build" "$PAUSED_FILE"
printf 'frontend=dev\nbackend=0\n' > "$PAUSED_FILE"
no_frontend_session() { start_session() { if [ "$1" = frontend ]; then return 1; fi; echo "server $1"; }; "$@"; }
( (db_ready() { return 0; }; lifecycle no_frontend_session cmd_resume) >/dev/null 2>&1 ) || true
check "a resume whose dev server does not start keeps the pause" grep -q "^frontend=dev" "$PAUSED_FILE"
rm -f "$PAUSED_FILE"
reload_beside_backend() { (frontend_mode() { echo build; }; LIFE_ALIVE=" backend" lifecycle cmd_reload frontend); }
out="$(reload_beside_backend)"
check "a production frontend reload stops the backend before it builds" test "$(order_of "$out" "^stop_session backend")" -lt "$(order_of "$out" "^build_frontend")"
check "and starts it again to serve the new build" test "$(order_of "$out" "^build_frontend")" -lt "$(order_of "$out" "^server backend")"
check "with no server for the frontend" fails grep -q "^server frontend" <<<"$out"
reload_kept() { (frontend_mode() { echo build; }; start_backend() { echo "start_backend kept=${STACK_AS_KEPT:-0}"; }; LIFE_ALIVE=" backend" lifecycle cmd_reload frontend); }
check "and the backend comes back with the settings of the stack" grep -q "^start_backend kept=1" <<<"$(reload_kept)"
reload_backend_beside_frontend() { (frontend_mode() { echo dev; }; LIFE_ALIVE=" frontend" lifecycle cmd_reload backend); }
out="$(reload_backend_beside_frontend)"
check "a backend reload stops the dev server before it builds" test "$(order_of "$out" "^stop_session frontend")" -lt "$(order_of "$out" "^build_backend")"
check "and starts it again after the backend" test "$(order_of "$out" "^server backend")" -lt "$(order_of "$out" "^server frontend")"
check "without building the frontend" fails grep -q "^build_frontend" <<<"$out"
# A one-server resume waits only for that server, through the real readiness
# check, in a shell of its own with the script's error-on-exit (a check's `if`
# would switch it off).
real_wait_resume() {
  bash -c '
    source "$1/dev-lite.sh"
    session_alive() { case " $ALIVE " in *" $1 "*) return 0 ;; esac; return 1; }
    ALIVE=""
    db_ready() { return 0; }
    build_frontend() { echo build_frontend >&2; }
    build_backend() { echo build_backend >&2; }
    start_backend() { ALIVE="$ALIVE backend${CRASHES:+-crashed}"; }
    start_frontend() { ALIVE="$ALIVE frontend"; }
    http_ok() { return 0; }
    log() { :; }
    ARCHESTRA_DEV_LITE_TIMEOUT_SECONDS=5 cmd_resume
  ' real-wait "$SCRIPT_DIR" > "$ARCHESTRA_DEV_LITE_STATE_DIR/resume.out" 2>&1
}
touch "$SERVERS_FILE"
printf 'frontend=dev\nbackend=0\n' > "$PAUSED_FILE"
check "a resume of the dev server alone is ready without the backend" real_wait_resume
printf 'frontend=none\nbackend=1\n' > "$PAUSED_FILE"
check "a backend-only resume is ready without the frontend" real_wait_resume
check "and says only the backend is ready" grep -qx "dev stack ready: API :3000 and :9000 (deprecated)" "$ARCHESTRA_DEV_LITE_STATE_DIR/resume.out"
check "the pause ends once the resumed servers answer" test ! -f "$PAUSED_FILE"
printf 'frontend=none\nbackend=1\n' > "$PAUSED_FILE"
check "a resumed backend that exits fails the resume" fails env CRASHES=1 bash -c "$(declare -f real_wait_resume); SCRIPT_DIR=$SCRIPT_DIR real_wait_resume"
check "and keeps the pause, so resume can be run again" grep -q "^backend=1" "$PAUSED_FILE"
rm -f "$PAUSED_FILE"
failing_frontend_reload() { (frontend_mode() { echo build; }; LIFE_FAIL=build_frontend LIFE_ALIVE=" backend" lifecycle cmd_reload frontend) || true; }
out="$(failing_frontend_reload)"
check "a failed frontend build on reload brings the backend back" \
  test "$(order_of "$out" "^build_frontend failed")" -lt "$(order_of "$out" "^server backend")"
failing_backend_start() { (frontend_mode() { echo dev; }; start_backend() { return 1; }; LIFE_ALIVE=" frontend" lifecycle cmd_reload backend) || true; }
out="$(failing_backend_start)"
check "a backend that does not start on reload brings the dev server back" grep -q "^server frontend" <<<"$out"
up_beside_frontend() { (frontend_mode() { echo dev; }; LIFE_ALIVE=" frontend" lifecycle cmd_start 1); }
out="$(up_beside_frontend)"
check "up stops a running dev server before the backend builds" test "$(order_of "$out" "^stop_session frontend")" -lt "$(order_of "$out" "^build_backend")"
failing_up_build() { (LIFE_FAIL=build_frontend FRONTEND_BUILT=0 LIFE_ALIVE=" backend" lifecycle cmd_start 1) || true; }
out="$(failing_up_build)"
check "a failed frontend build on up brings the backend back" \
  test "$(order_of "$out" "^build_frontend failed")" -lt "$(order_of "$out" "^server backend")"
check "and starts no frontend" fails grep -q "^server frontend" <<<"$out"
failing_backend_after_builds() { (frontend_mode() { echo dev; }; start_backend() { echo "start_backend failed"; return 1; }; LIFE_ALIVE=" frontend" lifecycle cmd_start 1) || true; }
out="$(failing_backend_after_builds)"
check "a backend that does not start after up's builds brings the dev server back" \
  test "$(order_of "$out" "^start_backend failed")" -lt "$(order_of "$out" "^server frontend")"
failing_addon_build() { (LIFE_FAIL=build_native_addons NATIVE_MISSING=image-rs FRONTEND_BUILT=0 LIFE_ALIVE=" backend" lifecycle cmd_start 1) || true; }
out="$(failing_addon_build)"
check "a failed native addon build on up brings the backend back" \
  test "$(order_of "$out" "^build_native_addons failed")" -lt "$(order_of "$out" "^server backend")"
check "and builds nothing after it" fails grep -q "^build_frontend" <<<"$out"
failing_reload_restart() { (frontend_mode() { echo build; }; start_backend() { return 1; }; LIFE_ALIVE=" backend" lifecycle cmd_reload frontend) || true; }
out="$(failing_reload_restart)"
check "a frontend reload whose backend does not start again says so" grep -q "the backend did not start again" <<<"$out"
gone="$ARCHESTRA_DEV_LITE_STATE_DIR/removed-checkout"
echo "$gone" > "$SERVERS_FILE"
check "pause refuses when the stack's checkout is gone" grep -q "has no scripts/dev-lite.sh any more" <<<"$( (lifecycle cmd_pause) 2>&1 || true)"
rm -f "$SERVERS_FILE"
other="$ARCHESTRA_DEV_LITE_STATE_DIR/other-checkout"
mkdir -p "$other/scripts"
printf 'echo "delegated $*"\n' > "$other/scripts/dev-lite.sh"
echo "$other" > "$SERVERS_FILE"
check "pause acts on the checkout whose servers run" grep -q "delegated pause" <<<"$(lifecycle cmd_pause)"
check "resume too" grep -q "delegated resume" <<<"$(lifecycle cmd_resume)"
rm -f "$SERVERS_FILE"
echo build > "$PAUSED_FILE"
reload_paused() { (lifecycle cmd_reload frontend) || true; }
check "reload refuses while paused" grep -q "resume' first" <<<"$(reload_paused)"
paused_alive() { (ALIVE=""; touch "$PAUSED_FILE"; require_sessions_alive); }
check "a paused stack is not reported as exited" paused_alive
rm -f "$PAUSED_FILE"

# --- down --------------------------------------------------------------------
touch "$KEYCLOAK_REQUESTED_FILE"
ALIVE=""
touch "$PAUSED_FILE" "$SERVERS_FILE"
(cmd_down >/dev/null 2>&1)
check "down drops the Keycloak request" test ! -e "$KEYCLOAK_REQUESTED_FILE"
check "down drops the pause" test ! -e "$PAUSED_FILE"
check "down forgets the servers were started" test ! -e "$SERVERS_FILE"

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo "all checks passed"
