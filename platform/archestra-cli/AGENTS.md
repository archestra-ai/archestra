
## Version bump

A PR that changes any file here that goes into the binary (everything except `*.md`, `tests/` and `release.lock.json`) fails the required `Require a version bump` check while the current version is already released as `archestra-cli-v<version>`. Before pushing, check it from the repo root: `python3 .github/scripts/archestra-cli-version-check.py check origin/main HEAD` (needs `gh`). If it fails, raise `version` under `[package]` in `Cargo.toml`, run `cargo check` here so `Cargo.lock` follows, and commit both. After merging main, check again: another PR may have released the version you bumped to.
