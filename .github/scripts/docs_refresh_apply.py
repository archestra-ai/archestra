#!/usr/bin/env python3
"""The two file-handling steps of docs-refresh.yml's publish job.

    docs_refresh_apply.py SCREENSHOTS_TAR CHECKOUT
        Copy the captured screenshots into CHECKOUT. The archive comes from a
        job that ran a branch's code, so only regular .webp files under
        docs/assets/automated_screenshots are taken, and nothing is extracted
        by tar itself.

    docs_refresh_apply.py --describe DOCS_PAGE IMAGES TABLES RUN_URL
        Print the pull request's description: what changed, and the LLM proxy
        comparison table as the page now shows it.
"""

from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

ROOT = PurePosixPath("docs/assets/automated_screenshots")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,120}")
MAX_BYTES = 10 * 1024 * 1024
MAX_FILES = 500
RUN = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/actions/runs/[0-9]+")
BLOCK = re.compile(r"<!-- llm-proxy-comparison-results:start -->\n(.*?)\n<!-- llm-proxy-comparison-results:end -->", re.S)


class Failure(Exception):
    pass


def apply(archive, checkout):
    """Write the archive's screenshots into the checkout; returns how many."""
    written = 0
    with tarfile.open(archive, "r:") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            parts = path.parts
            if (
                not member.isfile()
                or path.is_absolute()
                or parts[: len(ROOT.parts)] != ROOT.parts
                or len(parts) == len(ROOT.parts)
                or path.suffix != ".webp"
                or not all(NAME.fullmatch(part) for part in parts[len(ROOT.parts):])
                or member.size > MAX_BYTES
            ):
                raise Failure(f"unexpected archive entry: {member.name!r}")
            written += 1
            if written > MAX_FILES:
                raise Failure("too many screenshots")
            data = tar.extractfile(member).read()
            if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                raise Failure(f"not a WebP image: {member.name!r}")
            target = Path(checkout).joinpath(*parts)
            inside = [Path(checkout).joinpath(*parts[:depth]) for depth in range(1, len(parts) + 1)]
            if any(path.is_symlink() for path in inside):
                raise Failure(f"refusing to write through a link: {member.name!r}")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    return written


def describe(page, images, tables, run_url):
    """The pull request's description."""
    if not RUN.fullmatch(run_url) or not re.fullmatch(r"[0-9]{1,4}|failed", images) or tables not in ("true", "false"):
        raise Failure("unexpected arguments")
    lines = ["Weekly refresh of what the docs show, measured and captured from this branch.", ""]
    lines.append({"failed": "- Screenshots: not updated; the capture failed.", "0": "- Screenshots: none changed."}
                 .get(images, f"- Screenshots: {images} changed."))
    if tables == "true":
        lines.append("- LLM proxy benchmark: latest numbers, below.")
        block = BLOCK.search(Path(page).read_text())
        if block:
            kept = [line for line in block.group(1).split("\n") if line.startswith("|") or line.startswith("Measured ")]
            lines += ["", "## LLM proxy benchmark", "", *[line for line in kept if line.startswith("|")], "",
                      *[line for line in kept if not line.startswith("|")]]
    else:
        lines.append("- LLM proxy benchmark: not updated; the measurement did not finish.")
    lines += ["", f"[Workflow run]({run_url})"]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    try:
        if len(sys.argv) == 6 and sys.argv[1] == "--describe":
            sys.stdout.write(describe(*sys.argv[2:]))
        elif len(sys.argv) == 3:
            print(f"{apply(sys.argv[1], sys.argv[2])} screenshot(s) applied.")
        else:
            raise Failure("usage: docs_refresh_apply.py TAR CHECKOUT | --describe PAGE IMAGES TABLES RUN_URL")
    except (Failure, tarfile.TarError) as failure:
        print(f"::error::{failure}", file=sys.stderr)
        sys.exit(1)
