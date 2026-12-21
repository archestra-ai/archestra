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
        // The machine's own git settings (merge.ff, hooks, signing) never shape a fixture.
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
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

#[test]
fn a_repo_folder_still_guards_the_whole_checkout() {
    let repo = tempfile::tempdir().unwrap();
    git(repo.path(), &["init", "-q", "-b", "main"]);
    std::fs::create_dir(repo.path().join("platform")).unwrap();
    std::fs::write(repo.path().join("platform/a"), "1").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-q", "-m", "a"]);
    let work = tempfile::tempdir().unwrap();
    let manifest = work.path().join("manifest.json");
    write_json(&manifest, &json!({"entries": []}));
    let out = diagnose(&[
        "drift",
        "--repo",
        repo.path().join("platform").to_str().unwrap(),
        "--repo-id",
        "x",
        "--manifest",
        manifest.to_str().unwrap(),
        "--out",
        repo.path().join("reports").to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(2));
    assert!(!repo.path().join("reports").exists());
}

#[test]
fn the_shadow_sheet_never_replaces_its_run_report_and_keeps_stdout_one_document() {
    let work = tempfile::tempdir().unwrap();
    let records = work.path().join("records.json");
    let snapshots = work.path().join("snapshots.json");
    let run_report = work.path().join("report.json");
    write_json(&records, &json!({"records": []}));
    write_json(&snapshots, &json!({"snapshots": []}));
    write_json(&run_report, &json!({"insights": [], "scopes": []}));
    let common = [
        "quotes",
        "--records",
        records.to_str().unwrap(),
        "--snapshots",
        snapshots.to_str().unwrap(),
        "--run-report",
        run_report.to_str().unwrap(),
    ];

    let out = diagnose(
        &[
            &common[..],
            &["--export-shadow-sheet", run_report.to_str().unwrap()],
        ]
        .concat(),
    );
    assert_eq!(out.status.code(), Some(2));
    let kept: Value = serde_json::from_slice(&std::fs::read(&run_report).unwrap()).unwrap();
    assert_eq!(kept, json!({"insights": [], "scopes": []}));

    let sheet = work.path().join("sheet.json");
    let out = diagnose(
        &[
            &common[..],
            &["--export-shadow-sheet", sheet.to_str().unwrap()],
        ]
        .concat(),
    );
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let stdout: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(stdout["problems"], 0);
    assert!(sheet.exists());
}
