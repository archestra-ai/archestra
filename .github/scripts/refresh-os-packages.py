"""Move the OS_PACKAGES_REFRESHED date in the release image Dockerfiles.

BuildKit reuses a cached RUN layer while its instruction text and inputs are
unchanged, so an `apt-get install` or `apk add` layer keeps the package
versions of the day it first ran, even after the distribution ships fixes.
Each Dockerfile below declares `ARG OS_PACKAGES_REFRESHED=<date>` in the stage
that installs the image's OS packages; a new date gives every later RUN in
that stage a new cache key, so the next build installs current packages.

    python3 .github/scripts/refresh-os-packages.py [--root DIR] [--date YYYY-MM-DD]

Prints one "path old -> new" line per Dockerfile it rewrites, and nothing when
every declaration already has the date or no Dockerfile declares it (a release
line without this change). --root is the checkout to rewrite (default: this
script's own); --date defaults to today in UTC. refresh-os-packages.yml runs
it weekly for main and the supported release lines.
"""
import datetime
import re
import sys
from pathlib import Path

DOCKERFILES = (
    "platform/Dockerfile",
    "platform/docker_images/agent/Dockerfile",
    "platform/docker_images/mcp_server/Dockerfile",
    "platform/docker_images/sandbox_base/Dockerfile",
)
DECLARATION = re.compile(r"^(ARG OS_PACKAGES_REFRESHED=)(\d{4}-\d{2}-\d{2})$", re.M)
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def main(argv, root=None, today=None):
    if "--root" in argv:
        root = Path(argv[argv.index("--root") + 1])
    root = root or Path(__file__).resolve().parents[2]
    if "--date" in argv:
        date = argv[argv.index("--date") + 1]
    else:
        date = (today or datetime.datetime.now(datetime.timezone.utc).date()).isoformat()
    if not DATE.fullmatch(date):
        raise SystemExit(f"{date!r} is not a YYYY-MM-DD date.")
    changes = []
    for name in DOCKERFILES:
        path = root / name
        if not path.exists():
            continue
        text = path.read_text()
        old = sorted(set(match.group(2) for match in DECLARATION.finditer(text)))
        if not old or old == [date]:
            continue
        # A date never moves back, so a rerun with a stale --date is harmless.
        if max(old) > date:
            continue
        path.write_text(DECLARATION.sub(lambda match: match.group(1) + date, text))
        changes.append((name, ", ".join(old), date))
    for name, old, new in changes:
        print(f"{name} {old} -> {new}")
    return changes


if __name__ == "__main__":
    main(sys.argv)
