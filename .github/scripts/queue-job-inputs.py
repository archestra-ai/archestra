"""Select release suites, affected backend tests and static checks for GitHub Actions."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys


# Use the same validation and combined candidate as release image scanning.
queue_candidate = runpy.run_path(str(Path(__file__).with_name("release-image-policy.py")))["queue_candidate"]
CI_INPUTS = (
    ".github/workflows/on-pull-requests.yml",
    ".github/actions/",
    ".github/scripts/queue-job-inputs.py",
    ".github/scripts/release-image-policy.py",
)


def desktop_candidate(group):
    if group["base_ref"] != "refs/heads/main":
        return False
    # build-desktop.yml publishes by Cargo package version, independently of
    # the platform manifest. Use its reader so the two workflows cannot drift.
    reader = Path(__file__).with_name("desktop-version.py")
    versions = [subprocess.check_output([sys.executable, str(reader), group[key]], text=True).strip()
                for key in ("base_sha", "head_sha")]
    return versions[0] != versions[1]


def classify(event_name, event, sha):
    if event_name == "pull_request":
        return {"platform": False, "desktop": False}
    if event_name != "merge_group":
        raise ValueError(f"Unexpected event: {event_name}")
    group = event["merge_group"]
    if group["head_sha"] != sha:
        raise ValueError("Workflow revision differs from the merge group")
    platform = queue_candidate(event)
    desktop = desktop_candidate(group)
    return {"platform": platform, "desktop": platform or desktop}


BACKEND_INPUTS = CI_INPUTS + (
    "platform/backend/", "platform/shared/", "platform/archestra-rs/", "platform/patches/",
    "platform/scripts/", "platform/desktop/tests/fixtures/", "platform/e2e-tests/fixtures/",
    "platform/pnpm-", "platform/vitest.", ".github/scripts/verify-backend-napi.cjs",
)
BACKEND_FILES = {
    "docs/openapi.json", "platform/package.json", "platform/.npmrc", "platform/.env.example",
    "platform/rust-toolchain.toml", "platform/turbo.json",
}


def backend_scope(changed):
    # Changed TypeScript sources of the backend and the shared package select
    # the tests that ran them (coverage map) or import them (Vitest). Native
    # code, fixtures, test setup, migrations, configuration and deleted modules
    # can affect tests that neither traces.
    scope = "skip"
    for path in changed:
        if not path.startswith(BACKEND_INPUTS) and path not in BACKEND_FILES:
            continue
        if (not path.startswith(("platform/backend/src/", "platform/shared/")) or not path.endswith(".ts")
                or path.startswith(("platform/backend/src/test/", "platform/backend/src/database/migrations/"))
                or not Path(path).is_file()):
            return "full"
        scope = "related"
    return scope


def changed_checks(base, head, event_name, platform):
    # Include both names of renames so moving out of a workspace still checks it.
    changed = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", base, head]
    ).decode("utf-8", errors="surrogateescape").split("\0")
    common = any(path.startswith(CI_INPUTS) for path in changed)
    toolchain = "platform/rust-toolchain.toml" in changed
    backend = "skip"
    if event_name == "merge_group":
        backend = "full" if platform else backend_scope(changed)
    return {
        "backend": backend,
        "ci_security": any(
            path == "platform/archestra-rs/Cargo.toml"
            or path.startswith((".github/", "platform/docker/"))
            or Path(path).name.startswith("Dockerfile") or path.endswith((".Dockerfile", ".dockerignore"))
            for path in changed
        ),
        "platform_rust": common or toolchain or any(path.startswith("platform/archestra-rs/") for path in changed),
        "ai_labs": common or any(path.startswith(("ai-labs/", ".agents/skills/archestra-dev-bench-analysis/"))
                                 for path in changed),
        "desktop_static": common or toolchain or any(
            path.startswith((
                "platform/desktop/",
                # The crates the program builds against, the local app's among them.
                "platform/archestra-rs/nocturne-core/", "platform/archestra-rs/nocturne-local/",
                "platform/archestra-rs/nocturne-curator-agent/", "platform/archestra-rs/local-server/",
                # The local app's own entry, which the program embeds.
                "platform/frontend/src/local/", "platform/frontend/vite.local.config.ts",
                "platform/frontend/local.html",
            ))
            and path != "platform/desktop/release.lock.json" for path in changed
        ),
    }


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    decisions = classify(os.environ["GITHUB_EVENT_NAME"], event, os.environ["GITHUB_SHA"])
    if os.environ.get("CHECK_STATIC_INPUTS") == "true":
        decisions.update(changed_checks(os.environ["BASE_SHA"], os.environ["GITHUB_SHA"],
                                        os.environ["GITHUB_EVENT_NAME"], decisions["platform"]))
    for name, run in decisions.items():
        print(f"{name}={str(run).lower()}")
