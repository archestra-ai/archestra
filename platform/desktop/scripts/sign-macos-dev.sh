#!/usr/bin/env sh
# Signs a local build of `archestra` with the Apple Development certificate
# of this Mac, so that the Keychain knows it across builds as it knows the
# release: macOS keeps a program's items in the partition of its team
# (`teamid:<team>`), and a program that no team signed gets one partition per
# build (`cdhash:<hash>`), so it would ask again after each build. A build
# that no team signed keeps the sign-in of `archestra login` in a file
# instead (src/grant/secrets.rs).
#
# Usage: sign-macos-dev.sh PROGRAM
#
# The certificate comes from Xcode, once per Mac: README.md, "Keychain
# access for macOS dev builds". With none, the program stays as it is, and
# this says so.
# With several, the first that `security find-identity` lists signs, so the
# team stays the same from build to build.
set -eu

program="${1:?usage: sign-macos-dev.sh PROGRAM}"
# Not the identifier of the release: to macOS the dev build is another
# program, and its privacy permissions stay apart from the release's.
readonly IDENTIFIER="ai.archestra.cli.dev"

identity="$(security find-identity -v -p codesigning 2>/dev/null \
  | awk '/"Apple Development: / { print $2; exit }')"
if [ -z "$identity" ]; then
  echo "sign-macos-dev.sh: no Apple Development certificate on this Mac, so $(basename "$program") keeps its sign-in in a file. To keep it in the Keychain, set up the certificate once: platform/desktop/README.md, \"Keychain access for macOS dev builds\"" >&2
  exit 0
fi

codesign --force --sign "$identity" --identifier "$IDENTIFIER" "$program"
# What the program checks before it uses the Keychain.
codesign --verify --strict -R='anchor apple generic' "$program"
echo "sign-macos-dev.sh: signed $(basename "$program") with $(security find-identity -v -p codesigning | awk -v id="$identity" '$2 == id { sub(/^[^"]*"/, ""); sub(/"$/, ""); print; exit }')" >&2
