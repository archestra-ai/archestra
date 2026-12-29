#!/usr/bin/env bash
set -euo pipefail

# This is a build optimization, never a source of truth. Missing history,
# registry metadata, or a failed retag falls through to the normal build.
if [[ ! "$SOURCE_VERSION" =~ ^[0-9a-f]{40}$ ]] ||
  [[ ! "$MAX_AGE_DAYS" =~ ^[0-9]+$ ]] ||
  [[ ! "${SEARCH_DEPTH:-0}" =~ ^[0-9]+$ ]] ||
  [[ -n "${REUSE_TARGET:-}" && ! "$REUSE_TARGET" =~ ^agent-[a-z0-9-]+$ ]]; then
  echo "Invalid reuse inputs; building $IMAGE normally."
  exit 0
fi

paths_json=$(jq -ce '
  if type == "array" and length > 0 and all(.[];
    type == "string" and
    test("^(platform|\\.github)/[A-Za-z0-9_./-]+$") and
    (contains("..") | not)
  ) then . else error("invalid image paths") end
' <<< "$REUSE_PATHS" 2>/dev/null) || {
  echo "Invalid image dependency paths; building $IMAGE normally."
  exit 0
}
mapfile -t paths < <(jq -r '.[]' <<< "$paths_json")

get_digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null \
    | jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))'
}

# The pushed-over commit is the first choice. A newer commit cancels the build
# of the one before it, and a push can carry several merged groups, so when it
# has no image (or is not in the fetched history) the newest of the previous
# SEARCH_DEPTH first-parent commits that has one is the source instead.
mapfile -t candidates < <(
  { echo "$SOURCE_VERSION"
    if [ "${SEARCH_DEPTH:-0}" -gt 0 ]; then
      git rev-list --first-parent --max-count="$SEARCH_DEPTH" "$SOURCE_VERSION" 2>/dev/null || true
    fi
  } | awk '!seen[$0]++'
)
source=""
for candidate in "${candidates[@]}"; do
  git cat-file -e "${candidate}^{commit}" 2>/dev/null || continue
  if source_digest=$(get_digest "${IMAGE}:${candidate}"); then
    source="$candidate"
    break
  fi
done
if [ -z "$source" ]; then
  echo "Source image unavailable; building $IMAGE normally."
  exit 0
fi
if [ "$source" != "$SOURCE_VERSION" ]; then
  echo "No image for $SOURCE_VERSION; comparing with ${source}, the newest earlier commit with one."
fi

# An agent catalog target also stays unchanged when the agent inputs changed
# only for other targets: agent-image-inputs.py is the selector the merge
# queue validates with. Its failure selects every target, so this builds.
target_unaffected() {
  [ -n "${REUSE_TARGET:-}" ] || return 1
  local affected
  affected=$(python3 "$(dirname "${BASH_SOURCE[0]}")/agent-image-inputs.py" "$source" HEAD) || return 1
  jq -e --arg target "$REUSE_TARGET" 'type == "array" and (index($target) | not)' \
    <<< "$affected" > /dev/null 2>&1
}

if ! git diff --quiet "$source" HEAD -- \
    "${paths[@]}" \
    .github/workflows/build-native-multi-arch-image.yml \
    .github/actions/build-docker-image \
    .github/actions/setup-docker-builder; then
  if ! target_unaffected; then
    echo "Image inputs changed since ${source}; building $IMAGE normally."
    exit 0
  fi
  echo "Agent image inputs changed since ${source}, but not for ${REUSE_TARGET}."
fi

target_image="${IMAGE}:${VERSION}"

# Registry version creation time survives retagging. Fail closed when metadata
# cannot establish freshness, so unchanged inputs still rebuild at least weekly.
# Only the maintained flat CI namespace is eligible for reuse. Other packages
# fall through to a normal build rather than broadening token access.
if [[ ! "$IMAGE" =~ ^ghcr\.io/archestra-ai/(ci/[a-z0-9-]+)$ ]]; then
  echo "Not a supported registry image reference; building $IMAGE normally."
  exit 0
fi
package="${BASH_REMATCH[1]//\//%2F}"
uploaded=""
# Bound metadata work. An older/missing version simply takes the normal build.
for page in {1..10}; do
  if ! versions=$(gh api "orgs/archestra-ai/packages/container/${package}/versions?per_page=100&page=${page}" 2>/dev/null); then
    break
  fi
  uploaded=$(jq -er --arg digest "$source_digest" '.[] | select(.name == $digest) | .created_at' <<< "$versions") || true
  if [ -n "$uploaded" ] || [ "$(jq 'length' <<< "$versions")" -lt 100 ]; then break; fi
done
if ! uploaded_epoch=$(python3 -c '
import datetime, sys
timestamp = datetime.datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00"))
assert timestamp.tzinfo is not None
print(int(timestamp.timestamp()))
' "$uploaded" 2>/dev/null); then
  echo "Image creation time unavailable; building $IMAGE normally."
  exit 0
fi
age_seconds=$(($(date -u +%s) - uploaded_epoch))
if ((age_seconds < 0 || age_seconds > MAX_AGE_DAYS * 86400)); then
  echo "Source image is older than ${MAX_AGE_DAYS} days; rebuilding $IMAGE."
  exit 0
fi

# Never carry an unsigned or substituted tag into a new queue revision.
if ! PREVIOUS_SHA="$source" SOURCE_DIGEST="$source_digest" \
  python3 "$(dirname "${BASH_SOURCE[0]}")/staging-images.py" verify-reuse; then
  echo "Cannot verify previous image provenance; building $IMAGE normally."
  exit 0
fi

if ! docker buildx imagetools create --tag "$target_image" "${IMAGE}@${source_digest}"; then
  echo "Could not retag source image; building $IMAGE normally."
  exit 0
fi
if ! target_digest=$(get_digest "$target_image") ||
  [ "$target_digest" != "$source_digest" ]; then
  echo "Could not verify target digest; building $IMAGE normally."
  exit 0
fi

echo "Reused $IMAGE digest $source_digest for $VERSION."
echo "reused=true" >> "$GITHUB_OUTPUT"
echo "digest=$source_digest" >> "$GITHUB_OUTPUT"
