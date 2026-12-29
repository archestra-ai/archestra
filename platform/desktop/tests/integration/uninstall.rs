//! The MCP bridge part of `archestra uninstall`, against the mock Archestra
//! and a temp home folder: Archestra removes the device, and the folder of
//! the MCP bridge goes away. And the whole command with a sign-in.

use std::path::Path;

use archestra_desktop::bridge::config::Config;
use archestra_desktop::bridge::remove::{DeviceRemoval, forget_device};
use archestra_desktop::layout;
use axum::http::StatusCode;

use crate::mock_control_plane::MockControlPlane;

/// A home folder of a computer that is signed in to the mock Archestra, with
/// a log file next to the config file.
fn signed_in_home(mock: &MockControlPlane) -> tempfile::TempDir {
    let home = tempfile::tempdir().expect("temp home");
    let config_path = layout::bridge_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().expect("parent")).expect("mkdir");
    Config::new(mock.control_plane_config())
        .save(&config_path)
        .expect("save");
    std::fs::write(layout::bridge_log_path(home.path()), "log").expect("write");
    home
}

fn bridge_dir_is_gone(home: &Path) -> bool {
    !layout::bridge_dir(home).exists()
}

#[tokio::test]
async fn archestra_removes_the_device_and_the_folder_goes_away() {
    let mock = MockControlPlane::start().await;
    let home = signed_in_home(&mock);

    let device = forget_device(home.path()).await.expect("forget");

    assert_eq!(device, DeviceRemoval::Removed);
    assert_eq!(mock.device_removals(), 1);
    assert!(bridge_dir_is_gone(home.path()));

    // A second uninstall: nothing is there, and that is not an error.
    let device = forget_device(home.path()).await.expect("forget again");
    assert_eq!(device, DeviceRemoval::NotSignedIn);
    assert_eq!(mock.device_removals(), 1);
}

#[tokio::test]
async fn a_device_that_archestra_does_not_know_any_more_counts_as_removed() {
    let mock = MockControlPlane::start().await;
    let home = signed_in_home(&mock);
    // The user removed the device on the Device tab.
    mock.reject_the_key();

    let device = forget_device(home.path()).await.expect("forget");

    assert_eq!(device, DeviceRemoval::Removed);
    assert!(bridge_dir_is_gone(home.path()));
}

#[tokio::test]
async fn the_folder_goes_away_also_when_archestra_does_not_remove_the_device() {
    let mock = MockControlPlane::start().await;
    let home = signed_in_home(&mock);
    mock.fail_device_removal(StatusCode::SERVICE_UNAVAILABLE);

    let device = forget_device(home.path()).await.expect("forget");

    // The user gets the address of Archestra, to remove the device by hand.
    assert_eq!(
        device,
        DeviceRemoval::Failed {
            base_url: Some(mock.base_url.clone()),
            reason: "Archestra answered with HTTP status 503".to_owned(),
        }
    );
    assert_eq!(mock.device_removals(), 0);
    assert!(bridge_dir_is_gone(home.path()));
}

#[tokio::test]
async fn a_config_file_that_is_not_valid_does_not_stop_the_uninstall() {
    let home = tempfile::tempdir().expect("temp home");
    let config_path = layout::bridge_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().expect("parent")).expect("mkdir");
    std::fs::write(&config_path, "not: [valid").expect("write");

    let device = forget_device(home.path()).await.expect("forget");

    assert!(matches!(
        device,
        DeviceRemoval::Failed { base_url: None, .. }
    ));
    assert!(bridge_dir_is_gone(home.path()));
}

/// The whole command: the device goes first, which needs the sign-in, then
/// the sign-in ends in Archestra and on this computer. Only on Linux, where
/// a `PATH` with no `systemctl` keeps the uninstall away from the session of
/// the person who runs the test.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_real_program_signs_out_after_the_device_is_removed() {
    use archestra_desktop::bridge::{StartOptions, prepare};

    let mock = MockControlPlane::start().await;
    mock.offer_login();
    let home = tempfile::tempdir().expect("temp home");
    archestra_desktop::grant::sign_in_for_tests(home.path(), &mock.base_url, "ada@example.com");
    prepare(&StartOptions {
        url: Some(mock.base_url.clone()),
        config_path: layout::bridge_config_path(home.path()),
        open_browser: false,
        setup_code: None,
        background: false,
        home: Some(home.path().to_owned()),
    })
    .await
    .expect("links the device");
    // An Archestra that does not answer: nothing listens there.
    let unreachable = "http://127.0.0.1:9";
    archestra_desktop::grant::sign_in_for_tests(home.path(), unreachable, "ada@example.com");
    // What apps that were connected before left: the files of the launch
    // checks, a choice of parts, a lock, and a setup that was not revoked.
    let connect = layout::connect_dir(home.path());
    for file in [
        "startup/codex.models.json",
        "startup/codex.prompt.md",
        "startup/codex.refresh",
        "choice.json",
        "locks/codex.lock",
    ] {
        let path = connect.join(file);
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        std::fs::write(path, "{}").expect("write");
    }
    archestra_desktop::connect::pending::add(
        home.path(),
        archestra_desktop::connect::pending::PendingRevoke {
            base_url: unreachable.to_owned(),
            client_id: "codex".to_owned(),
            token: "archestra_cst_own".to_owned(),
            since: "2026-12-25T00:00:00Z".to_owned(),
        },
    )
    .expect("a revoke that waits");
    // A setup that a context remembers since a disconnect of its app.
    let contexts = archestra_desktop::contexts::load(home.path())
        .ready()
        .expect("contexts");
    // The id of the context is only kept once the file is written.
    archestra_desktop::contexts::save(home.path(), &contexts).expect("contexts.json");
    let remembered = serde_json::from_value(serde_json::json!({
        "format": 1,
        "clientId": "cursor",
        "baseUrl": unreachable,
        "setupId": "s1",
        "token": "archestra_cst_remembered",
        "disconnectedAt": "2026-12-25T00:00:00Z",
    }))
    .expect("a remembered setup");
    archestra_desktop::connect::remembered::save(
        home.path(),
        contexts.contexts.first().expect("the linked context"),
        &remembered,
    )
    .expect("remembered");
    let empty_path = tempfile::tempdir().expect("an empty folder");

    let output = crate::harness::output_of(
        std::process::Command::new(env!("CARGO_BIN_EXE_archestra"))
            .arg("uninstall")
            .env_clear()
            .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
            .env("HOME", home.path())
            .env("PATH", empty_path.path())
            .stdin(std::process::Stdio::null()),
    );
    let out = String::from_utf8_lossy(&output.stdout);
    let err = String::from_utf8_lossy(&output.stderr);

    assert_eq!(output.status.code(), Some(0), "{out}\n{err}");
    // The mock refuses the device once the sign-in ended: this order only.
    assert_eq!(mock.device_removals(), 1, "{out}\n{err}");
    // The refresh token that the link of the device rotated to.
    assert_eq!(mock.revoked(), ["cli_rt_mock_next"]);
    let host = mock.base_url.trim_start_matches("http://");
    assert!(
        out.contains(&format!("- archestra is signed out of {host}.\n")),
        "{out}"
    );
    assert!(
        out.contains(
            "- archestra forgot its sign-in to 127.0.0.1:9 on this computer. It stays in Archestra until it ends"
        ),
        "{out}"
    );
    for app in ["Codex", "Cursor"] {
        let line = format!("- 127.0.0.1:9 did not revoke the setup of {app}.\n");
        assert!(out.contains(&line), "{out}");
    }
    // Nothing of the program stays.
    assert!(!layout::archestra_dir(home.path()).exists(), "{out}");
}
