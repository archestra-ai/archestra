#!/bin/sh
# Puts an Archestra.app on a disk image, laid out as Mac apps come: the app,
# an arrow, and a link to /Applications to drag it to.
#
#   scripts/make-macos-dmg.sh <Archestra.app> <out.dmg>
#
# The layout is assets/macos/dmg-settings.py. It needs macOS (hdiutil) and
# dmgbuild: the one on PATH, or DMGBUILD. CI installs the version that
# scripts/dmgbuild-requirements.txt pins, with hashes:
#
#   python3 -m venv .dmgbuild
#   .dmgbuild/bin/pip install --require-hashes -r scripts/dmgbuild-requirements.txt
#   DMGBUILD=.dmgbuild/bin/dmgbuild scripts/make-macos-dmg.sh …
#
# It does not sign: the app is signed before this, the disk image after it.
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <Archestra.app> <out.dmg>" >&2
  exit 2
fi
app=$1
out=$2
if [ ! -d "$app" ]; then
  echo "$0: no app at $app" >&2
  exit 1
fi

crate=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
rm -f "$out"
"${DMGBUILD:-dmgbuild}" \
  -s "$crate/assets/macos/dmg-settings.py" \
  -D "app=$app" \
  -D "icon=$crate/assets/archestra.icns" \
  -D "background=$crate/assets/macos/dmg-background.tiff" \
  Archestra "$out"
echo "$out"
