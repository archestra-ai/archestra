#!/bin/sh
# Assembles `Archestra.app`, the macOS app of the archestra program, from a
# built program file:
#
#   scripts/make-macos-app.sh <program> <out-dir> <version>
#
# It writes `<out-dir>/Archestra.app` (an app of that name there is
# replaced):
#
#   Contents/Info.plist                 assets/macos/Info.plist, {{VERSION}} filled in
#   Contents/PkgInfo                    APPL????
#   Contents/MacOS/archestra            the program
#   Contents/Helpers/archestra          the program again
#   Contents/Resources/archestra.icns   assets/archestra.icns
#
# Plain file operations, the same on Linux and macOS. It does not sign: a
# signature of the app goes after this, over the whole bundle. That
# signature rewrites the app's executable, so it no longer has the bytes of
# the program the deployment serves. The copy in Contents/Helpers is signed
# on its own, before the app, and keeps them: the setup installs that copy
# (`connect::install`), so the installed program has the served checksum
# and the first update check finds nothing to update. The program
# itself builds the app in `~/Applications` at its setup, with the same
# Info.plist and icon and the installed program as its program, a hard
# link to it with no signature of the app (`src/tray/launcher.rs`).
set -eu

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <program> <out-dir> <version>" >&2
  exit 2
fi
program=$1
out_dir=$2
version=$3

case $version in
  '' | *[!0-9A-Za-z.+-]*)
    echo "$0: the version must be letters, digits, '.', '+' or '-': $version" >&2
    exit 2
    ;;
esac
if [ ! -f "$program" ]; then
  echo "$0: no program file at $program" >&2
  exit 1
fi

crate=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
app=$out_dir/Archestra.app

mkdir -p "$out_dir"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Resources"
sed "s/{{VERSION}}/$version/g" "$crate/assets/macos/Info.plist" >"$app/Contents/Info.plist"
printf 'APPL????' >"$app/Contents/PkgInfo"
cp "$program" "$app/Contents/MacOS/archestra"
chmod 755 "$app/Contents/MacOS/archestra"
cp "$program" "$app/Contents/Helpers/archestra"
chmod 755 "$app/Contents/Helpers/archestra"
cp "$crate/assets/archestra.icns" "$app/Contents/Resources/archestra.icns"
chmod 644 "$app/Contents/Info.plist" "$app/Contents/PkgInfo" "$app/Contents/Resources/archestra.icns"

echo "$app"
