//! The `diagnose` commands' contract: no key needed, reports where asked, nothing written into
//! an audited checkout, and another owner's ids never echoed.

use std::path::Path;
use std::process::{Command, Output};

use serde_json::{Value, json};

fn diagnose(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nocturne-local"))
        .arg("diagnose")
        .args(args)
        .env_remove("OPENROUTER_API_KEY")
        .output()
        .unwrap()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(["-c", "commit.gpgsign=false"])
        .args(args)
        .env("GIT_AUTHOR_DATE", "2025-02-01T12:00:00Z")
        .env("GIT_COMMITTER_DATE", "2025-02-01T12:00:00Z")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn write_json(path: &Path, value: &Value) {
    std::fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
}

#[test]
fn drift_writes_its_report_outside_the_checkout_and_refuses_to_write_inside() {
    let repo = tempfile::tempdir().unwrap();
    git(repo.path(), &["init", "-q", "-b", "main"]);
    std::fs::write(repo.path().join("AGENTS.md"), "Use `make check`.\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-q", "-m", "rule"]);
    let landed = git(repo.path(), &["rev-parse", "HEAD"]);
    let work = tempfile::tempdir().unwrap();
    let manifest = work.path().join("manifest.json");
    write_json(
        &manifest,
        &json!({"entries": [{
            "id": "r1", "repo": "example/repo", "branch": "main", "owner": "o",
            "path": "AGENTS.md", "landed": {"commit": landed},
            "passage_anchor": "Use `make check`.",
            "premises": [{"kind": "path_exists", "path": "Makefile"}],
        }]}),
    );
    let manifest = manifest.to_str().unwrap();
    let repo_dir = repo.path().to_str().unwrap();
    let common = [
        "drift",
        "--repo",
        repo_dir,
        "--repo-id",
        "example/repo",
        "--manifest",
        manifest,
    ];

    let inside = repo.path().join("reports");
    let out = diagnose(&[&common[..], &["--out", inside.to_str().unwrap()]].concat());
    assert_eq!(out.status.code(), Some(2));
    assert!(!inside.exists());

    let folder = work.path().join("reports");
    let out = diagnose(&[&common[..], &["--out", folder.to_str().unwrap()]].concat());
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let report: Value =
        serde_json::from_slice(&std::fs::read(folder.join("drift.json")).unwrap()).unwrap();
    assert_eq!(
        report["entries"][0]["outcome"]["outcome"],
        "surviving_stale"
    );
    assert_eq!(report["commit"], landed);
    assert!(folder.join("drift.md").exists());
    assert_eq!(git(repo.path(), &["status", "--porcelain"]), "");
}

#[test]
fn loose_ends_refuses_mixed_owners_without_naming_the_other() {
    let work = tempfile::tempdir().unwrap();
    let pieces = work.path().join("pieces.json");
    let piece = |owner: &str| {
        json!({
            "tenant_id": "t", "owner_id": owner, "repo": "r", "piece_key": owner,
            "session_id": owner, "day": "2025-03-01", "authorization": "authorized",
            "events": [{"role": "user", "text": "later"}],
        })
    };
    write_json(
        &pieces,
        &json!({"pieces": [piece("me"), piece("SOMEONE_ELSE")]}),
    );
    let out = diagnose(&[
        "loose-ends",
        "--pieces",
        pieces.to_str().unwrap(),
        "--tenant",
        "t",
        "--owner",
        "me",
    ]);
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&out.stderr).contains("SOMEONE_ELSE"));
}
