"""Print the version of the archestra program (platform/desktop).

`[package] version` of platform/desktop/Cargo.toml names its release,
`archestra-desktop-v<version>`. Pull requests never change it:
release-please-desktop.yml raises it in the desktop release pull request.

Usage:
  desktop-version.py [REF]   the version at REF, or of the working tree
"""

import os
import subprocess
import sys
import tomllib

MANIFEST = "platform/desktop/Cargo.toml"
TAG_PREFIX = "archestra-desktop-v"


def package_version(manifest):
    """`[package] version` of a Cargo.toml text."""
    version = tomllib.loads(manifest).get("package", {}).get("version")
    if not isinstance(version, str) or not version:
        raise ValueError(f"{MANIFEST} has no [package] version string")
    return version


def tag(version):
    return TAG_PREFIX + version


def main(argv):
    if len(argv) == 1:
        exists = subprocess.run(
            ["git", "cat-file", "-e", f"{argv[0]}:{MANIFEST}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0
        if not exists:
            raise SystemExit(f"{MANIFEST} does not exist at {argv[0]}")
        text = subprocess.check_output(["git", "show", f"{argv[0]}:{MANIFEST}"]).decode()
    elif not argv:
        with open(os.path.join(os.path.dirname(__file__), "..", "..", MANIFEST), encoding="utf-8") as manifest:
            text = manifest.read()
    else:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    print(package_version(text))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
