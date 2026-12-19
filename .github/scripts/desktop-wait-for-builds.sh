#!/usr/bin/env bash
# Waits until the named build jobs of this workflow run have succeeded, so a
# signing job can start, and be approved, with the run, and sign as soon as
# its files exist. Fails at once when one of them ends any other way.
#
# Usage: desktop-wait-for-builds.sh <job name>...
# Needs GH_TOKEN with actions: read, and the GITHUB_* variables of the run.
# WAIT_SECONDS (default 2400) bounds the wait; POLL_SECONDS (default 20)
# spaces the checks.
set -euo pipefail

[ "$#" -gt 0 ] || { echo "::error::no build job named"; exit 1; }
deadline=$(( $(date +%s) + ${WAIT_SECONDS:-2400} ))
while :; do
  # filter=latest: a re-run's attempt of each job, not the failed one.
  jobs=$(gh api --paginate \
    "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/jobs?filter=latest&per_page=100" \
    --jq '.jobs[] | [.name, .status, (.conclusion // "")] | @tsv')
  waiting=()
  for name in "$@"; do
    line=$(printf '%s\n' "$jobs" | awk -F'\t' -v name="$name" '$1 == name' | tail -n 1)
    status=$(printf '%s' "$line" | cut -f2)
    conclusion=$(printf '%s' "$line" | cut -f3)
    if [ "$status" != completed ]; then
      waiting+=("$name")
    elif [ "$conclusion" != success ]; then
      echo "::error::${name} ended with ${conclusion}; nothing to sign"
      exit 1
    fi
  done
  if [ "${#waiting[@]}" -eq 0 ]; then
    echo "The builds are done: $*"
    exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "::error::Still not done after ${WAIT_SECONDS:-2400} s: ${waiting[*]}"
    exit 1
  fi
  echo "Waiting for: ${waiting[*]}"
  sleep "${POLL_SECONDS:-20}"
done
