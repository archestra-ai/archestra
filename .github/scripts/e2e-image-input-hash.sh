#!/usr/bin/env bash
# Content-addressed identity of an E2E image build: the Docker context plus
# the workflow/action files that define how the image is produced. A later
# run with the same hash can reuse the published image instead of rebuilding.
set -euo pipefail

kind="${1:-}"

workflow_blob="$(git rev-parse HEAD:.github/workflows/platform-e2e-tests.yml)"
build_action_blob="$(git rev-parse HEAD:.github/actions/build-docker-image/action.yml)"
builder_action_blob="$(git rev-parse HEAD:.github/actions/setup-docker-builder/action.yml)"
hash_script_blob="$(git rev-parse HEAD:.github/scripts/e2e-image-input-hash.sh)"

definition() {
  printf 'workflow %s\n' "$workflow_blob"
  printf 'build-action %s\n' "$build_action_blob"
  printf 'builder-action %s\n' "$builder_action_blob"
  printf 'hash-script %s\n' "$hash_script_blob"
}

case "$kind" in
  platform)
    {
      printf 'context\n'
      # Hash leaf entries so Docker-excluded test changes do not invalidate
      # the runtime image. Only omit patterns we can prove are excluded: a
      # Dockerfile-specific ignore file or any negation disables this
      # optimization, except the one negation that keeps the archestra-cli
      # release lock (the image downloads the binaries that file pins and
      # reads nothing else of that directory).
      # The ignore file itself remains an input. All other files stay in the
      # hash, including files we could theoretically also exclude.
      python3 - <<'PY'
import subprocess
import sys

def git(*args):
    return subprocess.check_output(["git", *args])

patterns = git("show", "HEAD:platform/.dockerignore").decode().splitlines()
has_override = subprocess.run(
    ["git", "cat-file", "-e", "HEAD:platform/Dockerfile.dockerignore"],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
).returncode == 0
# This negation re-includes one path only, so it cannot bring back a path the
# other patterns exclude. The lock file is never omitted here, whatever the
# order of the two lines in the ignore file.
CLI_LOCK = b"archestra-cli/release.lock.json"
CLI_LOCK_NEGATION = "!" + CLI_LOCK.decode()
negations = [p for p in patterns if p.lstrip().startswith("!")]
can_exclude = not has_override and all(p == CLI_LOCK_NEGATION for p in negations)
for entry in git("ls-tree", "-rz", "HEAD:platform").split(b"\0"):
    if not entry:
        continue
    _, path = entry.split(b"\t", 1)
    kept = path == CLI_LOCK or path.startswith(CLI_LOCK + b"/")
    excluded = not kept and (
        ("e2e-tests" in patterns and path.startswith(b"e2e-tests/"))
        or ("tools/docs-screenshots" in patterns and path.startswith(b"tools/docs-screenshots/"))
        or ("**/*.test.ts" in patterns and path.endswith(b".test.ts"))
        or ("**/*.test.tsx" in patterns and path.endswith(b".test.tsx"))
        or ("archestra-cli/*" in patterns and path.startswith(b"archestra-cli/"))
    )
    if not (can_exclude and excluded):
        sys.stdout.buffer.write(entry + b"\0")
PY
      definition
    } | git hash-object --stdin
    ;;
  mcp-base)
    {
      printf 'context %s\n' "$(git rev-parse HEAD:platform/docker_images/mcp_server)"
      definition
    } | git hash-object --stdin
    ;;
  platform-deps)
    # What the Platform Dockerfile's dependency layers are built from: the
    # pnpm install, the Rust dependency build and the N-API build that sits
    # on them. A build whose hash matches an earlier one finds those layers
    # in the cache that build exported, whatever else the two differ in.
    # The hash only names a cache: BuildKit still checks every layer's own
    # inputs, so a path missing here costs a rebuild, never a wrong layer.
    # The workflow files stay out, so editing them keeps the cache.
    git ls-tree -rz HEAD:platform -- \
      Dockerfile rust-toolchain.toml \
      package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc patches \
      backend/package.json frontend/package.json shared/package.json \
      archestra-rs \
      | python3 -c '
import re, sys
keep = re.compile(rb"^(?!archestra-rs/)|^archestra-rs/(Cargo\.(toml|lock)$|vendor/|[^/]+/(Cargo\.toml|build\.rs|package\.json)$)")
for entry in sys.stdin.buffer.read().split(b"\0"):
    if entry and keep.search(entry.split(b"\t", 1)[1]):
        sys.stdout.buffer.write(entry + b"\0")
' | git hash-object --stdin
    ;;
  *)
    echo "usage: $0 platform|platform-deps|mcp-base" >&2
    exit 1
    ;;
esac
