#!/usr/bin/env bash
# Checks the local Archestra app end to end, from a clean build: the pages,
# the program with them embedded, every check of the code, the pages in a
# browser with the scripted model, and one real run with a paid model.
# Exits 0 only when every step passes. The evidence goes to
# platform/desktop/target/nocturne-verify/: summary.md, the logs, the
# server logs and the screenshots.
#
#   platform/desktop/scripts/verify-nocturne-local.sh
#
# Needs: pnpm (with platform/ installed), cargo, git, python3, node, and the
# Chromium and WebKit of Playwright (`pnpm --dir e2e-tests exec playwright
# install chromium webkit`). Not in a sandbox: the curator agent binds a Unix
# socket, the real run reaches openrouter.ai, and on macOS step 3 opens the
# app's window (`archestra app`) on the screen for a few seconds.
#
# The real run (step 4) needs ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE (a file with
# the OpenRouter key) and ARCHESTRA_NOCTURNE_VERIFY_MODELS (miner, grouper,
# curator ids, comma-separated); without either it fails. It reads only the
# 5 newest sessions of project folders named like ARCHESTRA_NOCTURNE_VERIFY_PROJECT
# (default: archestra) under ~/.claude/projects, applies nothing, is stopped
# past $2, and counts its attempts in target/nocturne-verify/real-run-attempts:
# past NOCTURNE_VERIFY_MAX_REAL_RUNS (default 3) it does not run and fails.
#
# NOCTURNE_VERIFY_SKIP_CHECKS=1 skips step 2 (for a quick rerun of the
# browser steps); the summary says it was skipped and the script fails.
#
# The release program's size is compared with the program before the local
# app (BASELINE_* below, or NOCTURNE_VERIFY_BASELINE_BYTES on another
# system). Notes a person wrote about the rounds go in
# target/nocturne-verify-notes.md; summary.md quotes them under their own
# heading, apart from what this script found.

set -uo pipefail

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PLATFORM="$(cd "$DESKTOP/.." && pwd -P)"
OUT="$DESKTOP/target/nocturne-verify"
ATTEMPTS_FILE="$OUT/real-run-attempts"
MAX_REAL_RUNS="${NOCTURNE_VERIFY_MAX_REAL_RUNS:-3}"
PROJECT="${ARCHESTRA_NOCTURNE_VERIFY_PROJECT:-archestra}"
UI="$PLATFORM/frontend/dist-local"
RELEASE_BIN="$DESKTOP/target/release/archestra"
DEV_BIN="$DESKTOP/target/debug/archestra"
HAND_NOTES="$DESKTOP/target/nocturne-verify-notes.md"
# The release program before the local app: origin/main 93a97f9d5a on
# Darwin arm64. Growth past GROWTH_WARN_PERCENT is raised in summary.md.
BASELINE_COMMIT=93a97f9d5a
BASELINE_SYSTEM="Darwin arm64"
BASELINE_BYTES="${NOCTURNE_VERIFY_BASELINE_BYTES:-}"
[ -z "$BASELINE_BYTES" ] && [ "$(uname -sm)" = "$BASELINE_SYSTEM" ] && BASELINE_BYTES=10991504
GROWTH_WARN_PERCENT=25
# The release program before the app's window (wry + tao): fdb30bfc30 on
# Darwin arm64.
BEFORE_WINDOW_COMMIT=fdb30bfc30
BEFORE_WINDOW_BYTES=""
[ "$(uname -sm)" = "$BASELINE_SYSTEM" ] && BEFORE_WINDOW_BYTES=25950960

# Evidence of the last round goes; the count of real runs stays.
mkdir -p "$OUT"
find "$OUT" -mindepth 1 -maxdepth 1 ! -name real-run-attempts -exec rm -rf {} +
mkdir -p "$OUT/logs" "$OUT/screenshots"
SUMMARY="$OUT/summary.md"
RESULTS=()
MEASURES=()
NOTES=()
SERVER_PIDS=()
EXTRA_ROOTS=()

cleanup() {
  for pid in "${SERVER_PIDS[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null
  done
  [ -n "${FAKE_HOME_ROOT:-}" ] && rm -rf "$FAKE_HOME_ROOT"
  [ -n "${REAL_HOME_ROOT:-}" ] && rm -rf "$REAL_HOME_ROOT"
  for root in "${EXTRA_ROOTS[@]:-}"; do
    [ -n "$root" ] && rm -rf "$root"
  done
}
trap cleanup EXIT

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
pass() { RESULTS+=("| $1 | pass | ${2:-} |"); log "PASS $1"; }
failed() { RESULTS+=("| $1 | **fail** | ${2:-} |"); log "FAIL $1: ${2:-}"; FAILED=1; }
FAILED=0

# Runs a command in platform/ with its output in logs/<name>.log; true when
# it passed. RUN_IN names another folder under platform/ to run it in.
run_logged() {
  local name="$1"
  shift
  log "  $name"
  if (cd "$PLATFORM/${RUN_IN:-.}" && "$@") >"$OUT/logs/$name.log" 2>&1; then
    return 0
  fi
  log "  $name failed: see logs/$name.log"
  CHECK_FAILURES+=("$name")
  return 1
}

# Starts `archestra nocturne serve` with HOME=$2 and the rest as flags;
# sets SERVE_URL, SERVE_PID and SERVE_MS (from the start to a first answer).
start_server() {
  local bin="$1" home="$2" log_file="$3"
  shift 3
  local started
  started=$(python3 -c 'import time; print(int(time.time()*1000))')
  HOME="$home" RUST_LOG="${SERVE_RUST_LOG:-warn}" GIT_AUTHOR_NAME=verify GIT_AUTHOR_EMAIL=verify@example.com \
    GIT_COMMITTER_NAME=verify GIT_COMMITTER_EMAIL=verify@example.com \
    "$bin" nocturne serve --no-open "$@" >"$log_file" 2>&1 &
  SERVE_PID=$!
  SERVER_PIDS+=("$SERVE_PID")
  SERVE_URL=""
  for _ in $(seq 1 600); do
    SERVE_URL=$(grep -m1 -o 'http://127\.0\.0\.1:[0-9]*/?launch=[0-9a-f]*' "$log_file" 2>/dev/null || true)
    if [ -n "$SERVE_URL" ]; then
      local origin="${SERVE_URL%%/?launch=*}"
      if curl -s -o /dev/null "$origin/"; then break; fi
    fi
    kill -0 "$SERVE_PID" 2>/dev/null || break
    sleep 0.05
  done
  SERVE_MS=$(($(python3 -c 'import time; print(int(time.time()*1000))') - started))
  [ -n "$SERVE_URL" ]
}

stop_server() {
  kill -TERM "$1" 2>/dev/null
  wait "$1" 2>/dev/null
}

# The server's own log: no /api path it had no route for. Only the lines
# of the server (WARN/ERROR) are kept; the link with its launch token is not.
server_log_ok() {
  local raw="$1" kept="$2"
  grep -v 'launch=' "$raw" >"$kept" || true
  ! grep -q 'no /api route' "$kept"
}

bytes() { stat -f %z "$1" 2>/dev/null || stat -c %s "$1"; }
mib() { python3 -c "print(f'{$1/1048576:.2f} MiB')"; }

# --- 1. Build ---------------------------------------------------------------
log "1. Build"
step1() {
  rm -rf "$UI"
  (cd "$DESKTOP" && cargo clean --release -p archestra_desktop -p local-server) >"$OUT/logs/clean.log" 2>&1
  if ! run_logged build-local pnpm --dir frontend build:local; then
    failed "1. Build" "pnpm --dir frontend build:local failed (logs/build-local.log)"
    return 1
  fi
  local started=$SECONDS
  if ! run_logged build-release env ARCHESTRA_LOCAL_UI_DIR="$UI" \
    cargo build --release --locked --manifest-path desktop/Cargo.toml; then
    failed "1. Build" "the release build failed (logs/build-release.log)"
    return 1
  fi
  local raw gzip files
  raw=$(find "$UI" -type f -exec cat {} + | wc -c | tr -d ' ')
  gzip=$(find "$UI" -type f -exec sh -c 'gzip -9 -c "$1" | wc -c' _ {} \; | awk '{s+=$1} END {print s}')
  files=$(find "$UI" -type f | wc -l | tr -d ' ')
  MEASURES+=("- dist-local: $files files, $raw bytes raw ($(mib "$raw")), $gzip bytes gzip -9 per file ($(mib "$gzip"))")
  local size
  size=$(bytes "$RELEASE_BIN")
  MEASURES+=("- release \`archestra\` ($(uname -sm)), UI embedded: $size bytes ($(mib "$size")); built in $((SECONDS - started)) s")
  if [ -n "$BASELINE_BYTES" ]; then
    local grown percent
    grown=$((size - BASELINE_BYTES))
    percent=$((grown * 100 / BASELINE_BYTES))
    MEASURES+=("- before the local app (origin/main $BASELINE_COMMIT): $BASELINE_BYTES bytes ($(mib "$BASELINE_BYTES")); growth $grown bytes ($(mib "$grown")), +$percent%")
    if [ "$percent" -gt "$GROWTH_WARN_PERCENT" ]; then
      NOTES+=("**Binary size: raise before release.** The release program grew $percent% ($(mib "$grown")), past the $GROWTH_WARN_PERCENT% this script flags. The plan asks that large growth be raised before anything is released: every desktop install downloads it on its next update. The local app (SQLite, the curator agent with nitpicker and rig, the embedded pages) is on every install, used or not.")
    fi
  else
    MEASURES+=("- no size before the local app is known for $(uname -sm)")
  fi
  if [ -n "$BEFORE_WINDOW_BYTES" ]; then
    local window_grown=$((size - BEFORE_WINDOW_BYTES))
    MEASURES+=("- before the app's window ($BEFORE_WINDOW_COMMIT): $BEFORE_WINDOW_BYTES bytes ($(mib "$BEFORE_WINDOW_BYTES")); the window adds $window_grown bytes ($(mib "$window_grown")), +$((window_grown * 100 / BEFORE_WINDOW_BYTES))%")
  fi
  if ! LC_ALL=C grep -a -q 'id="root"' "$RELEASE_BIN"; then
    failed "1. Build" "the release program does not embed index.html"
    return 1
  fi
  pass "1. Build" "dist-local and the release program with it embedded"
}
step1 || STEP1_FAILED=1

# --- 2. Checks --------------------------------------------------------------
log "2. Checks"
CHECK_FAILURES=()
step2() {
  if [ "${NOCTURNE_VERIFY_SKIP_CHECKS:-}" = 1 ]; then
    failed "2. Checks" "skipped (NOCTURNE_VERIFY_SKIP_CHECKS=1)"
    return 1
  fi
  run_logged rs-fmt cargo fmt --all --check --manifest-path archestra-rs/Cargo.toml
  run_logged rs-clippy cargo clippy --workspace --all-targets --locked --manifest-path archestra-rs/Cargo.toml -- -D warnings
  run_logged rs-test cargo test --workspace --locked --manifest-path archestra-rs/Cargo.toml
  # From desktop/, as its AGENTS.md says: some of its tests read the
  # folder they run in.
  RUN_IN=desktop run_logged desktop-fmt cargo fmt --check
  RUN_IN=desktop run_logged desktop-clippy cargo clippy --all-targets --locked -- -D warnings
  RUN_IN=desktop run_logged desktop-clippy-dev cargo clippy --all-targets --locked --features dev-commands -- -D warnings
  RUN_IN=desktop run_logged desktop-test cargo test --locked
  RUN_IN=desktop run_logged desktop-test-dev cargo test --locked --features dev-commands
  run_logged frontend-type-check pnpm --dir frontend type-check
  run_logged shared-type-check pnpm --dir shared type-check
  run_logged frontend-lint pnpm --dir frontend lint
  run_logged shared-lint pnpm --dir shared lint
  run_logged frontend-tests pnpm --dir frontend exec vitest run src/app/nocturne src/local src/page-routes.test.tsx
  run_logged contract-test pnpm --dir shared exec vitest run nocturne-local-server-contract
  # rustls only: no native-tls or OpenSSL in the program (the window's
  # crates included).
  RUN_IN=desktop run_logged desktop-no-native-tls bash -c \
    'for crate in native-tls openssl-sys; do cargo tree -i "$crate" 2>&1 | grep -q "did not match any packages" || { echo "$crate is in the tree"; exit 1; }; done'
  if [ ${#CHECK_FAILURES[@]} -gt 0 ]; then
    failed "2. Checks" "failed: ${CHECK_FAILURES[*]} (logs/<name>.log)"
    return 1
  fi
  pass "2. Checks" "fmt, clippy and tests of archestra-rs and desktop (with and without dev-commands); frontend and shared type-check, lint, Nocturne and local tests; the zod contract test; no native-tls or openssl-sys in the program"
}
step2 || STEP2_FAILED=1

# --- 3. Browser, scripted model ---------------------------------------------
log "3. Browser, scripted model"
step3() {
  if ! run_logged build-dev env ARCHESTRA_LOCAL_UI_DIR="$UI" \
    cargo build --locked --features dev-commands --manifest-path desktop/Cargo.toml; then
    failed "3. Browser, scripted model" "the dev-commands build failed (logs/build-dev.log)"
    return 1
  fi
  FAKE_HOME_ROOT=$(mktemp -d)
  local home
  home="$(cd "$FAKE_HOME_ROOT" && pwd -P)/home"
  mkdir -p "$home"
  local raw="$OUT/logs/server-fake.raw"
  if ! start_server "$DEV_BIN" "$home" "$raw" --fake-model --fake-seed --fake-delay-ms 400; then
    cp "$raw" "$OUT/logs/server-fake.log"
    failed "3. Browser, scripted model" "the server did not start (logs/server-fake.log)"
    return 1
  fi
  local pid=$SERVE_PID
  if [ ! -f "$home/.archestra/local/server.json" ]; then
    NOTES+=("server.json was not written while serve ran")
  fi
  local browser_ok=0
  (cd "$PLATFORM" && node desktop/scripts/nocturne-browser.mjs fake "$SERVE_URL" "$OUT/screenshots" "$home") \
    >"$OUT/logs/browser-fake.log" 2>&1 || browser_ok=1
  stop_server "$pid"
  local log_ok=0
  server_log_ok "$raw" "$OUT/logs/server-fake.log" || log_ok=1
  rm -f "$raw"
  [ -f "$home/.archestra/local/server.json" ] && NOTES+=("server.json stayed after the server stopped")
  if [ "$browser_ok" -ne 0 ]; then
    failed "3. Browser, scripted model" "$(grep '^FAIL' "$OUT/logs/browser-fake.log" | head -5 | sed 's/^FAIL //' | tr '\n' ';' | cut -c1-600) (logs/browser-fake.log)"
    return 1
  fi
  if [ "$log_ok" -ne 0 ]; then
    failed "3. Browser, scripted model" "the server logged an /api path with no route (logs/server-fake.log)"
    return 1
  fi
  # The same checks once with WebKit, the engine of the app's window on
  # macOS, over a home and a server of their own.
  if ! webkit_checks; then
    return 1
  fi
  local window_note="the app's window not checked on $(uname -s)"
  if [ "$(uname -s)" = Darwin ]; then
    window_check || return 1
    window_note="the window: up, signed in, one per user, closed with its server"
  fi
  pass "3. Browser, scripted model" "Chromium $(grep -c '^ok' "$OUT/logs/browser-fake.log") checks, WebKit $(grep -c '^ok' "$OUT/logs/browser-fake-webkit.log") checks; $(find "$OUT/screenshots" -name '*.png' | wc -l | tr -d ' ') screenshots; no /api 404 in the server logs; $window_note"
}

# A fresh fake home and server: sets FAKE_HOME and starts it (SERVE_URL,
# SERVE_PID), its raw log at $1.
fresh_fake_server() {
  local root
  root=$(mktemp -d)
  EXTRA_ROOTS+=("$root")
  FAKE_HOME="$(cd "$root" && pwd -P)/home"
  mkdir -p "$FAKE_HOME"
  start_server "$DEV_BIN" "$FAKE_HOME" "$1" --fake-model --fake-seed --fake-delay-ms 400
}

webkit_checks() {
  local raw="$OUT/logs/server-fake-webkit.raw"
  if ! fresh_fake_server "$raw"; then
    cp "$raw" "$OUT/logs/server-fake-webkit.log"
    failed "3. Browser, scripted model" "the server for WebKit did not start (logs/server-fake-webkit.log)"
    return 1
  fi
  local pid=$SERVE_PID browser_ok=0
  mkdir -p "$OUT/screenshots/webkit"
  (cd "$PLATFORM" && NOCTURNE_BROWSER=webkit node desktop/scripts/nocturne-browser.mjs fake "$SERVE_URL" "$OUT/screenshots/webkit" "$FAKE_HOME") \
    >"$OUT/logs/browser-fake-webkit.log" 2>&1 || browser_ok=1
  stop_server "$pid"
  local log_ok=0
  server_log_ok "$raw" "$OUT/logs/server-fake-webkit.log" || log_ok=1
  rm -f "$raw"
  if [ "$browser_ok" -ne 0 ]; then
    failed "3. Browser, scripted model" "WebKit: $(grep '^FAIL' "$OUT/logs/browser-fake-webkit.log" | head -5 | sed 's/^FAIL //' | tr '\n' ';' | cut -c1-600) (logs/browser-fake-webkit.log)"
    return 1
  fi
  if [ "$log_ok" -ne 0 ]; then
    failed "3. Browser, scripted model" "WebKit: the server logged an /api path with no route (logs/server-fake-webkit.log)"
    return 1
  fi
}

# `archestra app` against a fake server (macOS): the window stays up and
# its page trades a launch token; a second start brings it to the front and
# ends; the window closes when its server stops. No screenshot: the window
# is native, and a screenshot of it needs the screen-recording permission.
window_check() {
  local raw="$OUT/logs/server-window.raw" app_log="$OUT/logs/app-window.log"
  local signed="a launch link signed a page in"
  if ! SERVE_RUST_LOG="warn,local_server=info" fresh_fake_server "$raw"; then
    cp "$raw" "$OUT/logs/server-window.log"
    failed "3. Browser, scripted model" "the server for the window did not start (logs/server-window.log)"
    return 1
  fi
  local server=$SERVE_PID problem=""
  HOME="$FAKE_HOME" RUST_LOG=info "$DEV_BIN" app >"$app_log" 2>&1 &
  local app=$!
  SERVER_PIDS+=("$app")
  local seen=0
  for _ in $(seq 1 200); do
    seen=$(grep -c "$signed" "$raw" 2>/dev/null || true)
    [ "$seen" -ge 1 ] && break
    kill -0 "$app" 2>/dev/null || break
    sleep 0.1
  done
  if [ "$seen" -lt 1 ]; then
    problem="the window's page traded no launch token"
  else
    # Up a while after its page signed in.
    sleep 3
    kill -0 "$app" 2>/dev/null || problem="archestra app ended while its server ran"
  fi
  if [ -z "$problem" ]; then
    local second
    second=$(HOME="$FAKE_HOME" "$DEV_BIN" app 2>&1) || problem="a second archestra app failed: $second"
    [ -z "$problem" ] && ! grep -q "open already" <<<"$second" && problem="a second archestra app opened another window"
    [ -z "$problem" ] && [ "$(grep -c "$signed" "$raw")" -ne 1 ] && problem="a second archestra app signed another page in"
  fi
  stop_server "$server"
  if [ -z "$problem" ]; then
    local closed=0
    for _ in $(seq 1 60); do
      kill -0 "$app" 2>/dev/null || { closed=1; break; }
      sleep 0.1
    done
    [ "$closed" -eq 1 ] || problem="the window stayed open after its server stopped"
  fi
  kill "$app" 2>/dev/null
  wait "$app" 2>/dev/null
  server_log_ok "$raw" "$OUT/logs/server-window.log" || problem="${problem:-the server logged an /api path with no route}"
  rm -f "$raw"
  if [ -n "$problem" ]; then
    failed "3. Browser, scripted model" "the window: $problem (logs/app-window.log, logs/server-window.log)"
    return 1
  fi
}
step3 || STEP3_FAILED=1

# --- Cold start of serve (the release program) ------------------------------
COLD_ROOT=$(mktemp -d)
if start_server "$RELEASE_BIN" "$(cd "$COLD_ROOT" && pwd -P)" "$OUT/logs/cold.raw"; then
  MEASURES+=("- cold start of \`archestra nocturne serve\` (release, empty HOME, new database): ${SERVE_MS} ms to the first answer")
  stop_server "$SERVE_PID"
fi
rm -rf "$COLD_ROOT" "$OUT/logs/cold.raw"

# --- 4. Real run ------------------------------------------------------------
log "4. Real run"
step4() {
  # A real run costs money: none while the build or the scripted browser
  # run fails, as its result would not count.
  if [ -n "${STEP1_FAILED:-}" ] || [ -n "${STEP2_FAILED:-}" ] || [ -n "${STEP3_FAILED:-}" ]; then
    failed "4. Real run" "not attempted: step 1, 2 or 3 failed"
    return 1
  fi
  if [ -z "${ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE:-}" ] || [ -z "${ARCHESTRA_NOCTURNE_VERIFY_MODELS:-}" ]; then
    failed "4. Real run" "ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE or ARCHESTRA_NOCTURNE_VERIFY_MODELS is not set"
    return 1
  fi
  if [ ! -r "$ARCHESTRA_NOCTURNE_VERIFY_KEY_FILE" ]; then
    failed "4. Real run" "the key file is not readable"
    return 1
  fi
  local used
  used=$(cat "$ATTEMPTS_FILE" 2>/dev/null || echo 0)
  if [ "$used" -ge "$MAX_REAL_RUNS" ]; then
    failed "4. Real run" "$used of $MAX_REAL_RUNS real runs are used; none is left"
    return 1
  fi
  echo $((used + 1)) >"$ATTEMPTS_FILE"
  REAL_HOME_ROOT=$(mktemp -d)
  local home
  home="$(cd "$REAL_HOME_ROOT" && pwd -P)/home"
  mkdir -p "$home/.archestra"
  # The person's skip list keeps their left-out sessions out of this run too.
  [ -f "$HOME/.archestra/config.yaml" ] && cp "$HOME/.archestra/config.yaml" "$home/.archestra/config.yaml"
  local raw="$OUT/logs/server-real.raw"
  if ! start_server "$RELEASE_BIN" "$home" "$raw" --project "$PROJECT"; then
    cp "$raw" "$OUT/logs/server-real.log"
    failed "4. Real run" "the server did not start (attempt $((used + 1)) of $MAX_REAL_RUNS)"
    return 1
  fi
  local pid=$SERVE_PID browser_ok=0
  (cd "$PLATFORM" && NOCTURNE_VERIFY_SESSIONS_DIR="$HOME/.claude/projects" \
    node desktop/scripts/nocturne-browser.mjs real "$SERVE_URL" "$OUT/screenshots") \
    >"$OUT/logs/browser-real.log" 2>&1 || browser_ok=1
  stop_server "$pid"
  local log_ok=0
  server_log_ok "$raw" "$OUT/logs/server-real.log" || log_ok=1
  rm -f "$raw"
  local run_note
  run_note=$(grep '^note' "$OUT/logs/browser-real.log" | sed 's/^note //' | tr '\n' ';')
  if [ "$browser_ok" -ne 0 ]; then
    failed "4. Real run" "attempt $((used + 1)) of $MAX_REAL_RUNS: $(grep '^FAIL' "$OUT/logs/browser-real.log" | head -3 | sed 's/^FAIL //' | tr '\n' ';' | cut -c1-400) $run_note"
    return 1
  fi
  if [ "$log_ok" -ne 0 ]; then
    failed "4. Real run" "the server logged an /api path with no route"
    return 1
  fi
  pass "4. Real run" "attempt $((used + 1)) of $MAX_REAL_RUNS, sessions of \`*$PROJECT*\`, 5 newest, nothing applied: $run_note"
}
step4

# --- summary.md -------------------------------------------------------------
{
  echo "# Local Archestra app: verify"
  echo
  dirty=""
  [ -n "$(git -C "$PLATFORM" status --porcelain -- . 2>/dev/null)" ] && dirty=" (with changes not committed)"
  echo "$(date -u +%Y-%m-%dT%H:%MZ) · $(git -C "$PLATFORM" rev-parse --short HEAD)$dirty · $(uname -sm)"
  echo
  echo "| Step | Result | Detail |"
  echo "| --- | --- | --- |"
  printf '%s\n' "${RESULTS[@]}"
  echo
  echo "## Measurements"
  echo
  printf '%s\n' "${MEASURES[@]:-- none}"
  echo
  echo "Real runs used: $(cat "$ATTEMPTS_FILE" 2>/dev/null || echo 0) of $MAX_REAL_RUNS."
  if [ ${#NOTES[@]} -gt 0 ]; then
    echo
    echo "## Notes"
    echo
    printf -- '- %s\n' "${NOTES[@]}"
  fi
  echo
  echo "## Not checked here"
  echo
  echo "- The tray's Archestra line clicked in the macOS menu bar (its menu model has unit tests; the window it starts is checked through \`archestra app\` in step 3)."
  echo "- A screenshot of the native window: the page inside it is WebKit's, which step 3 drives and shoots with Playwright's WebKit; a capture of the window itself needs the screen-recording permission."
  echo "- Linux, and the Windows build (\`cargo clippy --target x86_64-pc-windows-gnu\`): CI only. On Linux the app opens in the browser, not a window."
  echo "- The side-by-side comparison with the cloud page (skipped by plan)."
  if [ -f "$HAND_NOTES" ]; then
    echo
    echo "## Notes written by hand (quoted from target/nocturne-verify-notes.md, not checked by this script)"
    echo
    cat "$HAND_NOTES"
  fi
} >"$SUMMARY"
cat "$SUMMARY"
exit "$FAILED"
