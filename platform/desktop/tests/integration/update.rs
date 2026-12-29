//! The update of the program, against the mock Archestra and a temp home
//! folder. The install step is a test function: no test starts a downloaded
//! program or replaces one. No test signs in or runs an MCP bridge: the
//! update needs neither.

use std::path::Path;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use archestra_desktop::bridge::config::Config;
use archestra_desktop::bridge::{StartOptions, http_client, prepare};
use archestra_desktop::program;
use archestra_desktop::update::{
    AutoUpdate, UpdateError, UpdateLock, auto_update_loop, download_verified,
    downloaded_program_path, save_archestra_url, served_program, tried_path,
};

use crate::harness::TestDir;
use crate::mock_control_plane::MockControlPlane;

const NEW_PROGRAM: &[u8] = b"the bytes of the new program";
/// A version newer than this program's: an update by the rule.
const NEWER: &str = "99.0.0";

fn serve_new_program(mock: &MockControlPlane, auto_update: bool) -> String {
    let sha256 = program::sha256_hex(NEW_PROGRAM);
    mock.serve_program(NEW_PROGRAM, &sha256, Some(NEWER), auto_update);
    sha256
}

/// The install step of the tests: it only leaves a note next to the
/// downloaded program.
fn note_the_install(program: &Path) -> std::io::Result<()> {
    std::fs::write(program.with_extension("installed"), "")
}

fn installed_note(home: &Path) -> std::path::PathBuf {
    downloaded_program_path(home).with_extension("installed")
}

/// Runs the automatic update in a temp home folder that knows only the
/// address of the mock Archestra: no MCP bridge, no sign-in.
fn run_auto_update(mock: &MockControlPlane, home: &Path) -> tokio::task::JoinHandle<()> {
    static HOUR: [Duration; 1] = [Duration::from_secs(3600)];
    run_auto_update_with(mock, home, &HOUR)
}

/// [`run_auto_update`] with these waits before the next try of a program
/// that did not install.
fn run_auto_update_with(
    mock: &MockControlPlane,
    home: &Path,
    retry_waits: &'static [Duration],
) -> tokio::task::JoinHandle<()> {
    save_archestra_url(home, &mock.base_url).expect("save the address");
    let auto_update = AutoUpdate {
        home: home.to_owned(),
        install: note_the_install,
        // Often: only the schedule of the tries stops the next one.
        interval: Duration::from_millis(50),
        retry_waits,
    };
    tokio::spawn(async move {
        let in_flight = AtomicUsize::new(0);
        auto_update_loop(Some(&auto_update), &[&in_flight]).await;
    })
}

async fn wait_for(what: &str, check: impl Fn() -> bool) {
    for _ in 0..500 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{what} did not happen");
}

#[tokio::test]
async fn archestra_says_which_program_it_serves_for_this_target_with_no_sign_in() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);

    let served = served_program(&http_client().expect("client"), &mock.base_url)
        .await
        .expect("the question works")
        .expect("Archestra serves a program");

    assert_eq!(served.version.as_deref(), Some(NEWER));
    assert_eq!(served.sha256, program::sha256_hex(NEW_PROGRAM));
    assert!(served.auto_update);
    assert_eq!(mock.program_info_targets(), [program::target()]);
}

#[tokio::test]
async fn the_sync_of_the_mcp_bridge_still_names_this_program_and_shows_the_update() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);
    let dir = TestDir::new();
    Config::new(mock.control_plane_config())
        .save(&dir.config_path())
        .expect("save");

    let prepared = prepare(&StartOptions {
        url: None,
        config_path: dir.config_path(),
        open_browser: false,
        setup_code: None,
        background: false,
        home: None,
    })
    .await
    .expect("prepare");

    // Archestra shows the version of each device on the Device tab.
    assert_eq!(
        mock.metadata_program_headers(),
        Some((
            program::target(),
            program::own_sha256().expect("checksum").to_owned()
        ))
    );
    let update = prepared.update.expect("an update");
    assert_eq!(update.sha256, program::sha256_hex(NEW_PROGRAM));
}

#[tokio::test]
async fn an_archestra_with_no_program_serves_none() {
    let mock = MockControlPlane::start().await;
    let served = served_program(&http_client().expect("client"), &mock.base_url)
        .await
        .expect("the question works");
    assert_eq!(served, None);
}

#[tokio::test]
async fn a_download_with_the_right_checksum_is_written_as_a_program() {
    let mock = MockControlPlane::start().await;
    let sha256 = serve_new_program(&mock, true);
    let home = tempfile::tempdir().expect("temp home");
    let http = http_client().expect("client");

    let downloaded = download_verified(&http, &mock.base_url, &sha256, home.path())
        .await
        .expect("download");

    assert_eq!(downloaded, downloaded_program_path(home.path()));
    assert_eq!(std::fs::read(&downloaded).expect("read"), NEW_PROGRAM);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&downloaded)
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755);
    }
    // The download is the one of this system and CPU.
    assert_eq!(mock.program_downloads(), [program::target()]);
}

#[tokio::test]
async fn a_download_with_another_checksum_changes_nothing() {
    let mock = MockControlPlane::start().await;
    // Archestra names another checksum than the file has.
    let named = program::sha256_hex(b"another program");
    mock.serve_program(NEW_PROGRAM, &named, Some(NEWER), true);
    let home = tempfile::tempdir().expect("temp home");
    let http = http_client().expect("client");

    let error = download_verified(&http, &mock.base_url, &named, home.path())
        .await
        .expect_err("the checksum is wrong");

    assert!(matches!(
        error,
        UpdateError::WrongChecksum { expected, actual }
            if expected == named && actual == program::sha256_hex(NEW_PROGRAM)
    ));
    assert!(!downloaded_program_path(home.path()).exists());
}

#[tokio::test]
async fn a_device_with_no_mcp_bridge_installs_an_update_when_archestra_allows_it() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);
    let home = tempfile::tempdir().expect("temp home");

    let update = run_auto_update(&mock, home.path());

    wait_for("the install", || installed_note(home.path()).exists()).await;
    assert_eq!(
        std::fs::read(downloaded_program_path(home.path())).expect("read"),
        NEW_PROGRAM
    );
    // The question needed no device key: the mock has no device here.
    assert_eq!(mock.metadata_calls(), 0);
    update.abort();
}

/// An update waits for the work that its install would cut off: a tool
/// call of the MCP bridge, or an apply of a Nocturne proposal, each with a
/// count of its own.
#[tokio::test]
async fn an_update_waits_for_the_work_that_is_counted() {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;

    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);
    let home = tempfile::tempdir().expect("temp home");
    save_archestra_url(home.path(), &mock.base_url).expect("save the address");
    static HOUR: [Duration; 1] = [Duration::from_secs(3600)];
    let auto_update = AutoUpdate {
        home: home.path().to_owned(),
        install: note_the_install,
        interval: Duration::from_millis(50),
        retry_waits: &HOUR,
    };
    let tool_calls = Arc::new(AtomicUsize::new(0));
    let applying = Arc::new(AtomicUsize::new(1));
    let update = tokio::spawn({
        let (tool_calls, applying) = (Arc::clone(&tool_calls), Arc::clone(&applying));
        async move {
            auto_update_loop(Some(&auto_update), &[&tool_calls, &applying]).await;
        }
    });

    // An apply is in work: nothing is downloaded, nothing installs.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(mock.program_downloads().is_empty());
    assert!(!installed_note(home.path()).exists());

    applying.store(0, Ordering::Relaxed);
    wait_for("the install", || installed_note(home.path()).exists()).await;
    update.abort();
}

#[tokio::test]
async fn a_program_that_did_not_install_is_tried_again_on_a_schedule_in_the_same_run() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);
    let home = tempfile::tempdir().expect("temp home");
    let note = installed_note(home.path());

    // Archestra still serves the program after each try: an install that
    // did not work. The checks come every 50 ms; the tries wait 600 ms.
    static WAITS: [Duration; 1] = [Duration::from_millis(600)];
    let update = run_auto_update_with(&mock, home.path(), &WAITS);
    wait_for("the first try", || note.exists()).await;
    std::fs::remove_file(&note).expect("remove");
    // Not at each check: the wait holds the next try.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!note.exists());
    assert_eq!(mock.program_downloads().len(), 1);
    // Then the same run tries again by itself: no new start is needed.
    wait_for("the second try", || note.exists()).await;
    assert_eq!(mock.program_downloads().len(), 2);
    update.abort();

    // A new start right after a try keeps its wait: the time of the try is
    // on disk.
    std::fs::remove_file(&note).expect("remove");
    let update = run_auto_update(&mock, home.path());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!note.exists());
    assert_eq!(mock.program_downloads().len(), 2);
    update.abort();
}

/// `archestra` in the background updates only from an Archestra that the
/// person chose: a link can make an unknown deployment the current one, and
/// its program is no update.
#[tokio::test]
async fn an_archestra_that_nobody_chose_is_no_source_of_updates() {
    use archestra_desktop::contexts::{self, Contexts};

    let chosen = MockControlPlane::start().await;
    let unknown = MockControlPlane::start().await;
    serve_new_program(&unknown, true);
    let home = tempfile::tempdir().expect("temp home");
    let note = installed_note(home.path());
    let update = run_auto_update(&chosen, home.path());
    // A link made the unknown deployment current.
    let mut listed = Contexts::empty();
    let id = listed.add(&unknown.base_url, Some("unknown"));
    listed.current = Some(id);
    contexts::save(home.path(), &listed).expect("save");
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!note.exists());
    assert!(unknown.program_downloads().is_empty());
    update.abort();
}

#[tokio::test]
async fn an_update_that_archestra_does_not_allow_is_not_installed() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, false);
    let home = tempfile::tempdir().expect("temp home");

    let update = run_auto_update(&mock, home.path());

    wait_for("a question", || !mock.program_info_targets().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(mock.program_downloads().is_empty());
    assert!(!installed_note(home.path()).exists());
    update.abort();
}

/// The program only moves forward: an Archestra that serves an older
/// program, or one whose version it does not name, does not take the
/// computer back. The newer program works with that Archestra, and reads
/// what it wrote on this computer; an older one could do neither.
#[tokio::test]
async fn an_older_program_or_one_of_no_version_is_never_installed() {
    for version in [Some("0.0.1"), None] {
        let mock = MockControlPlane::start().await;
        mock.serve_program(
            NEW_PROGRAM,
            &program::sha256_hex(NEW_PROGRAM),
            version,
            true,
        );
        let home = tempfile::tempdir().expect("temp home");

        let update = run_auto_update(&mock, home.path());

        wait_for("a question", || !mock.program_info_targets().is_empty()).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(mock.program_downloads().is_empty(), "{version:?}");
        assert!(!installed_note(home.path()).exists(), "{version:?}");
        update.abort();
    }
}

/// Another build of this very version (each build of a developer is one)
/// is an update.
#[tokio::test]
async fn another_build_of_the_same_version_is_installed() {
    let mock = MockControlPlane::start().await;
    let version = format!("{}-dev", env!("CARGO_PKG_VERSION"));
    mock.serve_program(
        NEW_PROGRAM,
        &program::sha256_hex(NEW_PROGRAM),
        Some(&version),
        true,
    );
    let home = tempfile::tempdir().expect("temp home");

    let update = run_auto_update(&mock, home.path());

    wait_for("the install", || installed_note(home.path()).exists()).await;
    update.abort();
}

/// The tray icon and `archestra` in the background both update: while one
/// update is in work, the other does not start.
#[tokio::test]
async fn an_update_waits_for_the_one_in_work() {
    let mock = MockControlPlane::start().await;
    serve_new_program(&mock, true);
    let home = tempfile::tempdir().expect("temp home");
    let other = UpdateLock::try_acquire(home.path())
        .expect("lock")
        .expect("free");

    let update = run_auto_update(&mock, home.path());

    wait_for("a question", || !mock.program_info_targets().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(mock.program_downloads().is_empty());
    // The other one ended without installing: this one does it.
    drop(other);
    wait_for("the install", || installed_note(home.path()).exists()).await;
    update.abort();
}

#[tokio::test]
async fn the_program_that_runs_is_not_installed_again() {
    let mock = MockControlPlane::start().await;
    // Archestra serves the program that runs: the same checksum.
    let own = program::own_sha256().expect("checksum");
    mock.serve_program(NEW_PROGRAM, own, Some("0.1.0"), true);
    let home = tempfile::tempdir().expect("temp home");

    let update = run_auto_update(&mock, home.path());

    wait_for("a question", || !mock.program_info_targets().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(mock.program_downloads().is_empty());
    update.abort();
}

#[tokio::test]
async fn a_wrong_download_is_not_installed_and_not_remembered() {
    let mock = MockControlPlane::start().await;
    let named = program::sha256_hex(b"another program");
    mock.serve_program(NEW_PROGRAM, &named, Some(NEWER), true);
    let home = tempfile::tempdir().expect("temp home");

    let update = run_auto_update(&mock, home.path());

    wait_for("the download", || !mock.program_downloads().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!installed_note(home.path()).exists());
    assert!(!downloaded_program_path(home.path()).exists());
    // Not remembered as tried: a later download that is right installs.
    assert!(!tried_path(home.path()).exists());
    update.abort();
}
