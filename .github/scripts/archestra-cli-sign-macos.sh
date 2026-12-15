#!/usr/bin/env bash
# Signs the two macOS `archestra` binaries and the two macOS apps in DIR with
# the Developer ID Application certificate in SIGNING_CERTIFICATE_BASE64, has
# Apple notarize them, staples the ticket to the apps, and checks the result.
# The files are changed in place.
#
# DIR holds exactly:
#   archestra-darwin-arm64       archestra-darwin-x86_64       the bare binaries
#   Archestra-darwin-arm64.zip   Archestra-darwin-x86_64.zip   Archestra.app of
#                                                              each, unsigned,
#                                                              from the build job
#
# The sign-macos job of build-archestra-cli.yml runs this. It also runs on a
# Mac, to test the signing secrets before a release depends on them.
#
# Environment:
#   SIGNING_CERTIFICATE_BASE64    the certificate and its private key, a .p12 file in base64
#   SIGNING_CERTIFICATE_PASSWORD  the password of that .p12 file
#   APPLE_TEAM_ID                 the Apple team the certificate belongs to
#   APPLE_SIGNING_IDENTIFIER      the signing identifier of the program
#   APPLE_ID                      the Apple ID that submits the files for notarization
#   APPLE_PASSWORD                an app-specific password of that Apple ID
#
# The signing identity is the one Developer ID Application identity in the
# .p12 file; the requirement check below makes sure it belongs to that team.
#
# APPLE_SIGNING_IDENTIFIER must never change: macOS keeps a program's privacy
# permissions (Screen Recording, Accessibility) across updates only while the
# identifier and the team stay the same. The same holds for an app's
# CFBundleIdentifier, which the app is signed under.
set -euo pipefail

readonly CPUS=(arm64 x86_64)
readonly FILES=(archestra-darwin-arm64 archestra-darwin-x86_64)
readonly APPS=(Archestra-darwin-arm64.zip Archestra-darwin-x86_64.zip)
# Apple's Developer ID G2 intermediate, which issued the certificate. codesign
# needs it to build the chain. The GitHub macOS runner image installs it, a Mac
# usually does not, and the .p12 does not carry it. Downloaded from
# https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer, SHA-256
# f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a.
readonly INTERMEDIATE="$(dirname "${BASH_SOURCE[0]}")/apple-developer-id-g2-ca.pem"

dist="${1:?usage: archestra-cli-sign-macos.sh DIR}"
: "${SIGNING_CERTIFICATE_BASE64:?}" "${SIGNING_CERTIFICATE_PASSWORD:?}" "${APPLE_TEAM_ID:?}" "${APPLE_SIGNING_IDENTIFIER:?}" "${APPLE_ID:?}" "${APPLE_PASSWORD:?}"
# Signed with a Developer ID Application certificate (the two Apple OIDs) of
# this team, under this identifier.
readonly REQUIREMENT="=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"${APPLE_TEAM_ID}\" and identifier \"${APPLE_SIGNING_IDENTIFIER}\""

# Exactly the two macOS binaries and the two apps, so nothing else gets
# signed or skipped. `ls` sorts by the C locale here: capitals first.
found="$(LC_ALL=C ls -A "$dist" | paste -sd, -)"
expected="$(IFS=,; echo "${APPS[*]},${FILES[*]}")"
if [[ "$found" != "$expected" ]]; then
  echo "::error::Expected ${expected} in ${dist}, found: ${found}"
  exit 1
fi

umask 077
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/archestra-sign.XXXXXX")"
keychain="${work}/signing.keychain-db"
keychain_password="$(openssl rand -hex 32)"

# The temporary keychain goes first in the search list, because codesign
# looks for the identity and the intermediate there. The old list comes back
# on exit, and the keychain with the private key is deleted.
original_keychains=()
while IFS= read -r path; do
  original_keychains+=("$path")
done < <(security list-keychains -d user | xargs -n1)
cleanup() {
  security list-keychains -d user -s ${original_keychains[@]+"${original_keychains[@]}"} || true
  security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
printf '%s' "$SIGNING_CERTIFICATE_BASE64" | base64 --decode > "${work}/certificate.p12"
security import "${work}/certificate.p12" -k "$keychain" -P "$SIGNING_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
rm "${work}/certificate.p12"
security import "$INTERMEDIATE" -k "$keychain"
# Lets codesign use the key without a dialog, which nobody could answer.
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" > /dev/null
security list-keychains -d user -s "$keychain" ${original_keychains[@]+"${original_keychains[@]}"}

# The identity by its SHA-1 hash: exactly one valid Developer ID Application
# identity in the temporary keychain.
identities="$(security find-identity -v -p codesigning "$keychain" | awk '/"Developer ID Application: / {print $2}')"
if [[ -z "$identities" || "$identities" == *$'\n'* ]]; then
  echo "::error::Expected one valid Developer ID Application identity in the .p12 file"
  exit 1
fi

# Each app, unpacked: exactly one Archestra.app, whose executable is the bare
# binary of the same CPU byte for byte (both from this run's build), checked
# before anything is signed.
for cpu in "${CPUS[@]}"; do
  unpacked="${work}/app-${cpu}"
  mkdir "$unpacked"
  ditto -x -k "${dist}/Archestra-darwin-${cpu}.zip" "$unpacked"
  inside="$(ls -A "$unpacked" | paste -sd, -)"
  if [[ "$inside" != "Archestra.app" ]]; then
    echo "::error::Expected Archestra.app in Archestra-darwin-${cpu}.zip, found: ${inside}"
    exit 1
  fi
  app="${unpacked}/Archestra.app"
  executable="$(plutil -extract CFBundleExecutable raw -o - "${app}/Contents/Info.plist")"
  if ! cmp -s "${app}/Contents/MacOS/${executable}" "${dist}/archestra-darwin-${cpu}"; then
    echo "::error::The executable of Archestra-darwin-${cpu}.zip is not archestra-darwin-${cpu}"
    exit 1
  fi
done

# Hardened runtime and a secure timestamp: notarization requires both, so an
# "Accepted" status below also confirms them.
for file in "${FILES[@]}"; do
  codesign --force --options runtime --timestamp --identifier "$APPLE_SIGNING_IDENTIFIER" \
    --keychain "$keychain" --sign "$identities" "${dist}/${file}"
  codesign --verify --strict --verbose=2 -R "$REQUIREMENT" "${dist}/${file}"
done

# An app is signed as a bundle, under its CFBundleIdentifier: the signature
# seals Info.plist and the resources, and covers the executable inside.
for cpu in "${CPUS[@]}"; do
  app="${work}/app-${cpu}/Archestra.app"
  bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "${app}/Contents/Info.plist")"
  if [[ "$bundle_id" != "$APPLE_SIGNING_IDENTIFIER" ]]; then
    echo "::warning::Archestra.app is signed as ${bundle_id}, the bare binaries as APPLE_SIGNING_IDENTIFIER; macOS asks again for privacy permissions granted to the other"
  fi
  app_requirement="=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"${APPLE_TEAM_ID}\" and identifier \"${bundle_id}\""
  codesign --force --options runtime --timestamp \
    --keychain "$keychain" --sign "$identities" "$app"
  codesign --verify --deep --strict --verbose=2 -R "$app_requirement" "$app"
done

# One submission for the four. A bare binary cannot carry the notarization
# ticket (no stapling), so macOS asks Apple online when the file is first run;
# the apps get theirs stapled below, so they open offline too.
submission_dir="${work}/notarize"
mkdir "$submission_dir"
for file in "${FILES[@]}"; do
  cp "${dist}/${file}" "${submission_dir}/${file}"
done
for cpu in "${CPUS[@]}"; do
  ditto "${work}/app-${cpu}" "${submission_dir}/app-${cpu}"
done
ditto -c -k "$submission_dir" "${work}/archestra-macos.zip"
xcrun notarytool submit "${work}/archestra-macos.zip" \
  --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
  --wait --timeout 20m --output-format json | tee "${work}/notarization.json" || true
echo
# notarytool's exit status alone does not say Apple accepted the files: only
# the status "Accepted" does.
submission="$(jq -r '.id // empty' "${work}/notarization.json" 2>/dev/null || true)"
status="$(jq -r '.status // empty' "${work}/notarization.json" 2>/dev/null || true)"
if [[ "$status" != "Accepted" ]]; then
  echo "::error::Notarization did not succeed (status: ${status:-none})"
  if [[ -n "$submission" ]]; then
    xcrun notarytool log "$submission" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" || true
  fi
  exit 1
fi

# The ticket goes into each app, and Gatekeeper must accept the app as a
# notarized Developer ID app. Then the app is zipped again, in place of the
# unsigned one.
for cpu in "${CPUS[@]}"; do
  app="${work}/app-${cpu}/Archestra.app"
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
  rm "${dist}/Archestra-darwin-${cpu}.zip"
  ditto -c -k --keepParent "$app" "${dist}/Archestra-darwin-${cpu}.zip"
done
echo "Signed and notarized: ${FILES[*]} ${APPS[*]} (submission ${submission})"
