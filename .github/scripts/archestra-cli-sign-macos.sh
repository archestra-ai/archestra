#!/usr/bin/env bash
# Signs the two macOS `archestra` binaries and the two macOS apps in DIR with
# the Developer ID Application certificate in SIGNING_CERTIFICATE_BASE64, puts
# each signed app on a signed disk image, has Apple notarize the binaries and
# the disk images, staples the ticket to the disk images, and checks the
# result. The files are changed in place.
#
# DIR holds exactly:
#   archestra-darwin-arm64       archestra-darwin-x86_64       the bare binaries
#   Archestra-darwin-arm64.dmg   Archestra-darwin-x86_64.dmg   a disk image with
#                                                              Archestra.app of
#                                                              each, unsigned,
#                                                              from the build job
#
# The app carries the bare binary twice: as its executable (Contents/MacOS),
# which the signature of the app rewrites, and as Contents/Helpers/archestra,
# which becomes the signed bare binary byte for byte. The setup installs that
# copy, so the installed program has the checksum of the served one and the
# first update check finds nothing to update.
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
#   DMGBUILD                      dmgbuild, for the disk images (default: the one on PATH)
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
readonly APPS=(Archestra-darwin-arm64.dmg Archestra-darwin-x86_64.dmg)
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

# Each disk image, copied out: Archestra.app and the Applications link to drag
# it to, nothing else, and the app's executable and served copy are the bare
# binary of the same CPU byte for byte (all from this run's build), checked
# before anything is signed.
for cpu in "${CPUS[@]}"; do
  unpacked="${work}/app-${cpu}"
  mounted="${work}/mounted-${cpu}"
  mkdir "$unpacked" "$mounted"
  hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mounted" "${dist}/Archestra-darwin-${cpu}.dmg"
  # The hidden entries (the layout, the background, the volume icon) do not
  # count; they are made again below.
  inside="$(LC_ALL=C ls -A "$mounted" | grep -v '^\.' | paste -sd, - || true)"
  if [[ "$inside" == "Applications,Archestra.app" ]]; then
    ditto "${mounted}/Archestra.app" "${unpacked}/Archestra.app"
    # Without extended attributes: codesign refuses an app with Finder
    # information on it, which an image made with dmg-settings.py from before
    # it dropped hide_extensions carries. `ditto --noextattr` keeps it.
    xattr -cr "${unpacked}/Archestra.app"
  fi
  hdiutil detach -quiet "$mounted"
  if [[ "$inside" != "Applications,Archestra.app" ]]; then
    echo "::error::Expected Applications and Archestra.app in Archestra-darwin-${cpu}.dmg, found: ${inside}"
    exit 1
  fi
  app="${unpacked}/Archestra.app"
  executable="$(plutil -extract CFBundleExecutable raw -o - "${app}/Contents/Info.plist")"
  for inner in "MacOS/${executable}" "Helpers/archestra"; do
    if ! cmp -s "${app}/Contents/${inner}" "${dist}/archestra-darwin-${cpu}"; then
      echo "::error::Contents/${inner} of Archestra-darwin-${cpu}.dmg is not archestra-darwin-${cpu}"
      exit 1
    fi
  done
done

# Hardened runtime and a secure timestamp: notarization requires both, so an
# "Accepted" status below also confirms them.
for file in "${FILES[@]}"; do
  codesign --force --options runtime --timestamp --identifier "$APPLE_SIGNING_IDENTIFIER" \
    --keychain "$keychain" --sign "$identities" "${dist}/${file}"
  codesign --verify --strict --verbose=2 -R "$REQUIREMENT" "${dist}/${file}"
done

# An app is signed as a bundle, under its CFBundleIdentifier: the signature
# seals Info.plist and the resources, and covers the executable inside. The
# served copy in Contents/Helpers is nested code: it takes the signed bare
# binary first, and the signature of the app covers it as it is.
for cpu in "${CPUS[@]}"; do
  app="${work}/app-${cpu}/Archestra.app"
  cp "${dist}/archestra-darwin-${cpu}" "${app}/Contents/Helpers/archestra"
  bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "${app}/Contents/Info.plist")"
  if [[ "$bundle_id" != "$APPLE_SIGNING_IDENTIFIER" ]]; then
    echo "::warning::Archestra.app is signed as ${bundle_id}, the bare binaries as APPLE_SIGNING_IDENTIFIER; macOS asks again for privacy permissions granted to the other"
  fi
  app_requirement="=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"${APPLE_TEAM_ID}\" and identifier \"${bundle_id}\""
  codesign --force --options runtime --timestamp \
    --keychain "$keychain" --sign "$identities" "$app"
  codesign --verify --deep --strict --verbose=2 -R "$app_requirement" "$app"
  if ! cmp -s "${app}/Contents/Helpers/archestra" "${dist}/archestra-darwin-${cpu}"; then
    echo "::error::Signing Archestra.app changed its served copy of archestra-darwin-${cpu}"
    exit 1
  fi
done

# Each signed app on a new disk image, laid out as the build job's
# (platform/archestra-cli/scripts/make-macos-dmg.sh, with the dmgbuild of
# DMGBUILD), and signed too: Gatekeeper checks the disk image a person opens.
# The image is made in the work folder and replaces the unsigned one only
# after Apple accepted it.
make_dmg="$(dirname "${BASH_SOURCE[0]}")/../../platform/archestra-cli/scripts/make-macos-dmg.sh"
for cpu in "${CPUS[@]}"; do
  image="${work}/Archestra-darwin-${cpu}.dmg"
  sh "$make_dmg" "${work}/app-${cpu}/Archestra.app" "$image"
  codesign --force --timestamp --keychain "$keychain" --sign "$identities" "$image"
  codesign --verify --strict --verbose=2 "$image"
  # The app as a person gets it from the image: dmgbuild must not have added
  # anything a strict check of the signature rejects.
  mounted="${work}/check-${cpu}"
  mkdir "$mounted"
  hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mounted" "$image"
  verified=0
  codesign --verify --deep --strict --verbose=2 -R "$app_requirement" "${mounted}/Archestra.app" || verified=$?
  hdiutil detach -quiet "$mounted"
  if [[ "$verified" -ne 0 ]]; then
    echo "::error::Archestra.app on Archestra-darwin-${cpu}.dmg does not pass a strict check of its signature"
    exit 1
  fi
done

# One submission with the two bare binaries, and one per disk image (a disk
# image is notarized as itself, so its ticket can be stapled to it). A bare
# binary cannot carry the ticket (no stapling), so macOS asks Apple online
# when the file is first run; the disk images get theirs stapled below, so
# they open offline too. Apple notarizes the app inside a disk image with it.
submission_dir="${work}/notarize"
mkdir "$submission_dir"
for file in "${FILES[@]}"; do
  cp "${dist}/${file}" "${submission_dir}/${file}"
done
ditto -c -k "$submission_dir" "${work}/archestra-macos.zip"
uploads=("${work}/archestra-macos.zip")
for cpu in "${CPUS[@]}"; do
  uploads+=("${work}/Archestra-darwin-${cpu}.dmg")
done
submissions=()
for upload in "${uploads[@]}"; do
  answer="${work}/notarization-$(basename "$upload").json"
  xcrun notarytool submit "$upload" \
    --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    --wait --timeout 20m --output-format json | tee "$answer" || true
  echo
  # notarytool's exit status alone does not say Apple accepted the files:
  # only the status "Accepted" does.
  submission="$(jq -r '.id // empty' "$answer" 2>/dev/null || true)"
  status="$(jq -r '.status // empty' "$answer" 2>/dev/null || true)"
  if [[ "$status" != "Accepted" ]]; then
    echo "::error::Notarization did not succeed (status: ${status:-none})"
    if [[ -n "$submission" ]]; then
      xcrun notarytool log "$submission" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" || true
    fi
    exit 1
  fi
  submissions+=("$submission")
done

# The ticket goes into each disk image, and Gatekeeper must accept it as a
# notarized Developer ID disk image. Then it takes the place of the unsigned
# one.
for cpu in "${CPUS[@]}"; do
  image="${work}/Archestra-darwin-${cpu}.dmg"
  xcrun stapler staple "$image"
  xcrun stapler validate "$image"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$image"
  rm "${dist}/Archestra-darwin-${cpu}.dmg"
  cp "$image" "${dist}/Archestra-darwin-${cpu}.dmg"
done
echo "Signed and notarized: ${FILES[*]} ${APPS[*]} (submissions ${submissions[*]})"
