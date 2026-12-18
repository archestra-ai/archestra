//! The compatibility contract of the program (README, "Compatibility"): an
//! update only moves it forward, and a newer program reads what an older
//! one wrote on this computer and talks to every Archestra from 1.6.0 on.
//!
//! The files in `tests/fixtures/compatibility` are frozen: what such an
//! Archestra answers, and what an older program wrote. A change that fails
//! here would break computers that have them: give the program a fallback,
//! and never edit a fixture to make a test pass.

use std::path::{Path, PathBuf};

use archestra_desktop::bridge::control_plane::ServedProgram;
use archestra_desktop::connect::manifest::{MANIFEST_FORMAT, Manifest};
use archestra_desktop::contexts::{self, line};
use archestra_desktop::layout;
use archestra_desktop::update::{Own, update_of};
use serde_json::Value;

/// The version of this program.
const PROGRAM_VERSION: &str = env!("CARGO_PKG_VERSION");

fn fixture(name: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/compatibility")
        .join(name);
    std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// The manifest of an Archestra of 1.6: every field that it always sends,
/// and nothing that came later. The program reads it as a manifest it
/// knows, not as one that needs a newer program.
#[test]
fn the_manifest_of_an_archestra_of_1_6_is_read() {
    let manifest: Manifest = serde_json::from_str(&fixture("platform-1.6-connect-manifest.json"))
        .expect("the manifest of 1.6 is read");
    assert_eq!(manifest.format, MANIFEST_FORMAT);
    assert_eq!(manifest.app_name, "Archestra");
    assert_eq!(manifest.platform_version.as_deref(), Some("1.6.0"));
    assert_eq!(
        manifest
            .apps
            .iter()
            .map(|app| (app.id.as_str(), app.enabled))
            .collect::<Vec<_>>(),
        [("claude-code", true), ("codex", false)]
    );
    // It needs no newer program than this one.
    assert!(manifest.needs_newer_program().is_none());
}

/// What an Archestra of 1.6 says of the program it serves is read, and an
/// older program than this one is no update: the computer keeps the newer
/// program, which works with that Archestra.
#[test]
fn the_program_that_an_archestra_of_1_6_serves_does_not_take_this_one_back() {
    let served: ServedProgram = serde_json::from_str(&fixture("platform-1.6-program-info.json"))
        .expect("the answer of 1.6 is read");
    assert_eq!(served.version.as_deref(), Some("0.2.7"));
    assert!(served.auto_update);
    let this = Own::this_program().expect("this program");
    assert!(
        archestra_desktop::update::version_core(PROGRAM_VERSION) >= Some((0, 2, 7)),
        "this program is not older than the one that 1.6 serves"
    );
    assert_eq!(update_of(Some(served), Some(&this)), None);
}

/// `contexts.json` as an older program wrote it, with two deployments of
/// two versions and fields of another build: read, written again, and
/// nothing in it is lost.
#[test]
fn the_contexts_of_an_older_program_are_kept_whole() {
    let home = tempfile::tempdir().expect("temp home");
    let path = contexts_file(home.path(), &fixture("cli-0.2.7-contexts.json"));

    let loaded = contexts::load(home.path()).ready().expect("read");
    assert_eq!(
        loaded
            .contexts
            .iter()
            .map(|context| context.name.as_str())
            .collect::<Vec<_>>(),
        ["acme", "staging"]
    );
    contexts::save(home.path(), &loaded).expect("write");

    let written: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("json");
    let before: Value = serde_json::from_str(&fixture("cli-0.2.7-contexts.json")).expect("json");
    assert_eq!(written, before);
}

/// A program of a newer line than 1.6 switches to every deployment from
/// 1.6.0 on, its release candidates included: only a deployment of a newer
/// line than the program's own is refused.
#[test]
fn a_newer_program_switches_to_every_deployment_from_1_6_on() {
    let home = tempfile::tempdir().expect("temp home");
    let mut file: Value = serde_json::from_str(&fixture("cli-0.2.7-contexts.json")).expect("json");
    // This program was served by a deployment of 1.7.
    file["servedBy"] = serde_json::json!({
        "programVersion": PROGRAM_VERSION,
        "platformVersion": "1.7.0",
    });
    contexts_file(home.path(), &file.to_string());
    let loaded = contexts::load(home.path()).ready().expect("read");

    for older in ["1.6.0-rc.1", "1.6.0", "1.6.9", "1.7.0", "1.7.3-rc.2"] {
        assert_eq!(line::check(&loaded, Some(older)), Ok(()), "{older}");
    }
    assert!(line::check(&loaded, Some("1.8.0")).is_err());
}

fn contexts_file(home: &Path, text: &str) -> PathBuf {
    let path = layout::contexts_path(home);
    std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
    std::fs::write(&path, text).expect("write");
    path
}
