#!/usr/bin/env bash
# The archestra program on a Linux computer that has no Node and no Python:
# it connects Claude Code or Codex from each plan of ../fixtures/plans and takes the
# setup off again, once in an image with git and once in an image without
# it. Git is needed only for skills and plugins: without it, a plan that has
# them is refused before anything changes. The checks are in in-image.sh.
#
#     tests/clean-image/run.sh <archestra program>
#
# The program must be a static Linux build with the Cargo feature
# `dev-commands`, which adds `archestra dev apply-plan` and `archestra dev
# undo`. From platform/archestra-cli, as CI does:
#
#     CC_x86_64_unknown_linux_musl=musl-gcc cargo build --release --locked \
#       --features dev-commands --target x86_64-unknown-linux-musl
#     tests/clean-image/run.sh target/x86_64-unknown-linux-musl/release/archestra
#
# It needs Docker. Each run is a fresh container with no network, as a user
# that is not root. The images are Debian slim with jq, which only the
# stand-in for `claude` uses, and git in one of them. Nothing touches this
# computer's home folder.
set -euo pipefail

if [ $# -ne 1 ] || [ ! -x "$1" ]; then
  echo "usage: $0 <archestra program built with --features dev-commands>" >&2
  exit 2
fi
program=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
here=$(cd "$(dirname "$0")" && pwd)
plans=$(cd "$here/../fixtures/plans" && pwd)
image=archestra-cli-clean-image

# One build, two targets: the image without git is the base of the one with
# it, so they differ by git alone.
dockerfile=$(
  cat <<'EOF'
FROM debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS without-git
RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends jq \
 && rm -rf /var/lib/apt/lists/*
FROM without-git AS with-git
RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
EOF
)
for target in without-git with-git; do
  docker build --quiet --target "$target" --tag "$image:$target" - <<<"$dockerfile" >/dev/null
done

for git in present absent; do
  target=$([ "$git" = present ] && echo with-git || echo without-git)
  echo "== $target"
  docker run --rm --network none --user 1000:1000 \
    --volume "$program:/opt/archestra/archestra:ro" \
    --volume "$here:/check:ro" \
    --volume "$plans:/plans:ro" \
    "$image:$target" /bin/sh /check/in-image.sh /opt/archestra/archestra /plans "$git"
done
