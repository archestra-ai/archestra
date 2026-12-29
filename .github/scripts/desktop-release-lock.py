"""Write platform/desktop/release.lock.json for one archestra release.

The lock pins the release that every platform image carries: its version, the
URL of its files and the SHA-256 of each. The desktop-release stage of
platform/Dockerfile downloads exactly these files and fails on a mismatch.

Usage:
  desktop-release-lock.py --version 0.2.0 --dir DIR [--with-app]
  desktop-release-lock.py --version 0.2.0 --sums SHA256SUMS [--with-app]

DIR holds the six built binaries, the two macOS apps when the release has
them, and nothing else, except a SHA256SUMS file, which must then agree with
them. Either way all six binaries must be present, the two apps both or
neither (both with --with-app), and no other name is accepted. Releases from
before the apps have none; releases up to 0.2.3 have them zipped
(LEGACY_APP_FILES), which a lock of such a release keeps. The output is the same for the same input: sorted
keys, two-space indentation, one newline at the end.
"""

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / "platform/desktop/release.lock.json"
SUMS = "SHA256SUMS"
# The names the backend serves: archestra-<system>-<cpu>, .exe on Windows.
FILES = tuple(sorted(
    f"archestra-{system}-{cpu}{'.exe' if system == 'windows' else ''}"
    for system in ("darwin", "linux", "windows")
    for cpu in ("arm64", "x86_64")
))
# The macOS app, Archestra.app on a disk image, for each macOS CPU.
APP_FILES = tuple(f"Archestra-darwin-{cpu}.dmg" for cpu in ("arm64", "x86_64"))
# The same apps zipped, as releases up to 0.2.3 have them. --with-app wants
# APP_FILES: a new release has its apps on disk images.
LEGACY_APP_FILES = tuple(f"Archestra-darwin-{cpu}.zip" for cpu in ("arm64", "x86_64"))
VERSION = re.compile(r"\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?")
SHA256 = re.compile(r"[0-9a-f]{64}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
# The lock before the first release: images then carry no program.
EMPTY = {"version": None, "url": None, "files": {}}
# The release track's tag prefix. Releases up to 0.5.2 were published as
# archestra-cli-v<version>, before the program's folder was renamed; a lock may
# still pin one of them.
TAG_PREFIX = "archestra-desktop-v"
LEGACY_TAG_PREFIX = "archestra-cli-v"


def parse_sums(text):
    """Checksums by name from `sha256sum` output."""
    checksums = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r"([0-9a-f]{64}) [ *](.+)", line)
        if not match:
            raise ValueError(f"Not a `sha256sum` line: {line!r}")
        if match[2] in checksums:
            raise ValueError(f"{match[2]} is listed twice")
        checksums[match[2]] = match[1]
    return checksums


def hash_directory(directory):
    """Checksums by name of the files in a directory, checked against its SHA256SUMS if any."""
    directory = Path(directory)
    entries = sorted(directory.iterdir())
    other = [entry.name for entry in entries if not entry.is_file() or entry.is_symlink()]
    if other:
        raise ValueError(f"Not a regular file: {', '.join(other)}")
    checksums = {
        entry.name: hashlib.sha256(entry.read_bytes()).hexdigest()
        for entry in entries if entry.name != SUMS
    }
    listed = directory / SUMS
    if listed.exists() and parse_sums(listed.read_text()) != checksums:
        raise ValueError(f"{SUMS} does not agree with the files next to it")
    return checksums


def build(version, checksums, repository="archestra-ai/archestra", with_app=False, tag_prefix=TAG_PREFIX):
    """The lock for a version and the checksums of exactly the six binaries,
    with the two macOS apps or without them (with them when `with_app`)."""
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ValueError(f"Version must look like 1.2.3, got {version!r}")
    if tag_prefix not in (TAG_PREFIX, LEGACY_TAG_PREFIX):
        raise ValueError(f"Tag prefix must be {TAG_PREFIX} or {LEGACY_TAG_PREFIX}, got {tag_prefix!r}")
    if not REPOSITORY.fullmatch(repository):
        raise ValueError(f"Repository must look like owner/name, got {repository!r}")
    # The apps come as a pair: one of them alone is a broken release.
    legacy = not with_app and any(name in checksums for name in LEGACY_APP_FILES)
    apps = LEGACY_APP_FILES if legacy else APP_FILES
    with_apps = with_app or any(name in checksums for name in apps)
    expected = FILES + (apps if with_apps else ())
    missing = sorted(set(expected) - set(checksums))
    unexpected = sorted(set(checksums) - set(expected))
    if missing or unexpected:
        problems = []
        if missing:
            problems.append(f"missing: {', '.join(missing)}")
        if unexpected:
            problems.append(f"unexpected: {', '.join(unexpected)}")
        raise ValueError(
            f"A release has exactly these files: {', '.join(FILES)}, and both or neither of "
            f"{', '.join(apps)}{' (both here)' if with_app else ''}. " + "; ".join(problems)
        )
    bad = sorted(name for name, checksum in checksums.items() if not SHA256.fullmatch(str(checksum)))
    if bad:
        raise ValueError(f"Not a SHA-256 in lowercase hex: {', '.join(bad)}")
    return {
        "version": version,
        "url": f"https://github.com/{repository}/releases/download/{tag_prefix}{version}",
        "files": dict(checksums),
    }


def render(lock):
    return json.dumps(lock, indent=2, sort_keys=True) + "\n"


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--version", required=True, help="the released version, without the tag prefix")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--dir", help="directory with the built files")
    source.add_argument("--sums", help="SHA256SUMS file of the release")
    parser.add_argument("--with-app", action="store_true", help="require the two macOS apps")
    parser.add_argument("--repository", default="archestra-ai/archestra", help="owner/name that holds the release")
    parser.add_argument("--output", default=str(LOCK), help="lock file to write (default: %(default)s)")
    args = parser.parse_args(argv)
    try:
        checksums = hash_directory(args.dir) if args.dir else parse_sums(Path(args.sums).read_text())
        lock = build(args.version, checksums, args.repository, with_app=args.with_app)
    except (OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    Path(args.output).write_text(render(lock))
    print(f"Wrote {args.output} for archestra {args.version}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
