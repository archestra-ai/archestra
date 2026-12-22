//! One tray icon for each user. The tray icon holds a lock on
//! `~/.archestra/tray/tray.lock` while it runs and writes its process id to
//! `tray.pid`, as the MCP bridge in the background does with its own files.
//! The OS frees the lock when the process ends, in any way, so a held lock
//! is a tray icon that runs, and a second one does not get it and ends.
//!
//! It also writes the SHA-256 of its program to `tray.program`: a program
//! file that a setup replaced while the tray icon ran does not change the
//! tray icon, and the start of the setup ends the old one ([`is_outdated`]).
//! An update that replaced it (`archestra` in the background, or `archestra
//! update` in a terminal) starts no tray icon: the tray icon sees it itself
//! and starts again from the new program ([`restart_for_installed`]).

use std::fs::{self, File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use super::handover::{self, Message};
use crate::bridge::wait::wait_until;
use crate::layout;

const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// How long a look at the lock of the tray icon may hold it, with room to
/// spare.
const LOOK_WAIT: Duration = Duration::from_millis(300);

/// The lock of the tray icon that runs.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
#[derive(Debug)]
pub struct TrayLock {
    _file: File,
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
impl TrayLock {
    /// Takes the lock and writes the process id. It tries for `wait`: a
    /// tray icon that starts again after an update waits for the one before
    /// it to end. `None`: another tray icon has it.
    pub fn acquire(home: &Path, wait: Duration) -> io::Result<Option<Self>> {
        let lock_path = layout::tray_lock_path(home);
        make_folder(&layout::tray_dir(home))?;
        let file = open_lock_file(&lock_path, true)?;
        // A look at the lock ([`is_running`]) holds it shared for a
        // moment: a start that does not wait still tries for that long.
        let taken = wait_until(wait.max(LOOK_WAIT), POLL_INTERVAL, || {
            match file.try_lock() {
                Ok(()) => Ok(Some(())),
                Err(TryLockError::WouldBlock) => Ok(None),
                Err(TryLockError::Error(error)) => Err(error),
            }
        })?;
        if taken.is_none() {
            return Ok(None);
        }
        // In one step: a reader never sees a half-written id.
        crate::bridge::files::replace_file(&layout::tray_pid_path(home), |temporary| {
            fs::write(temporary, std::process::id().to_string())
        })?;
        // This tray icon leaves the Nocturne proposals to an agent with the
        // local API ([`watches_nocturne_itself`]).
        crate::bridge::files::replace_file(&layout::tray_follows_agent_path(home), |temporary| {
            fs::write(temporary, std::process::id().to_string())
        })?;
        // The program as it is now, before a setup can replace its file.
        let recorded = match at_start(home).sha256.as_deref() {
            Some(sha256) => {
                crate::bridge::files::replace_file(&layout::tray_program_path(home), |temporary| {
                    fs::write(temporary, sha256)
                })
            }
            None => match fs::remove_file(layout::tray_program_path(home)) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            },
        };
        if let Err(error) = recorded {
            tracing::warn!(%error, "the program of the tray icon is not recorded");
        }
        Ok(Some(Self { _file: file }))
    }
}

/// The program that this tray icon runs, as it was at its start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunningProgram {
    /// The SHA-256 of its file. `None`: not known.
    pub sha256: Option<String>,
    /// It is the installed program: the one in `~/.archestra/bin`, or the
    /// program of the app of this user, which is that file. Only that one starts again from a new
    /// program by itself. A build of a developer never does, as
    /// `archestra` in the background does not ([`crate::background`]).
    pub installed: bool,
}

static RUNNING: OnceLock<RunningProgram> = OnceLock::new();

/// The program that this tray icon runs, read at the first call: the start
/// of the tray icon ([`TrayLock::acquire`]), before an update can replace
/// its file. `home` counts at the first call only.
pub fn at_start(home: &Path) -> &'static RunningProgram {
    RUNNING.get_or_init(|| {
        let program = std::env::current_exe().ok();
        running_of(program.as_deref(), home, crate::program::own_sha256())
    })
}

/// The program [`at_start`] read, when the tray icon started already.
/// `None`: it did not.
pub fn started() -> Option<&'static RunningProgram> {
    RUNNING.get()
}

/// What the program at `program` is, for the tray icon of `home`. `own`:
/// the SHA-256 of its file.
fn running_of(program: Option<&Path>, home: &Path, own: Option<&str>) -> RunningProgram {
    let resolved = |path: &Path| fs::canonicalize(path).ok();
    // The program of the macOS app of this user is the installed one.
    #[cfg(any(target_os = "macos", test))]
    if let Some(app) = program.and_then(super::launcher::app_of_program) {
        let app = resolved(app);
        if app.is_some() && app == resolved(&super::launcher::app_path(home)) {
            return RunningProgram {
                installed: true,
                sha256: own.map(str::to_owned),
            };
        }
    }
    let program = program.and_then(resolved);
    RunningProgram {
        installed: program.is_some() && program == resolved(&layout::program_path(home)),
        sha256: own.map(str::to_owned),
    }
}

/// The record of the program that a tray icon started again for by itself:
/// `<SHA-256> <tries>`, with the time of the last try as the time of the
/// file. A start that did not bring the new program (its app was not
/// written) is tried again on the schedule of
/// [`crate::update::RETRY_WAITS`], not at each check and not never. A
/// record of before the tries, with the SHA-256 only, is one try.
fn restarted_for_path(home: &Path) -> PathBuf {
    layout::tray_dir(home).join("restarted-for")
}

/// The SHA-256 of the program in `~/.archestra/bin`. Each check asks it:
/// the file is read again only when its size or its time of change is
/// another one than at the last read. An install puts a new file in place,
/// with a new time.
fn installed_sha256(home: &Path) -> Option<String> {
    type Read = (PathBuf, u64, std::time::SystemTime, String);
    static LAST: std::sync::Mutex<Option<Read>> = std::sync::Mutex::new(None);
    let path = layout::program_path(home);
    let metadata = fs::metadata(&path).ok()?;
    let (len, modified) = (metadata.len(), metadata.modified().ok()?);
    let mut last = LAST
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((read, read_len, read_modified, sha256)) = last.as_ref()
        && *read == path
        && *read_len == len
        && *read_modified == modified
    {
        return Some(sha256.clone());
    }
    let sha256 = crate::program::file_sha256(&path).ok()?;
    *last = Some((path, len, modified, sha256.clone()));
    Some(sha256)
}

/// The SHA-256 of the program in `~/.archestra/bin` when it is another one
/// than the installed tray icon `running` runs: a start again is pending.
/// `None` for a build of a developer, which never starts again by itself.
pub fn installed_other(home: &Path, running: &RunningProgram) -> Option<String> {
    if !running.installed {
        return None;
    }
    let running = running.sha256.as_deref()?;
    let installed = installed_sha256(home)?;
    (!installed.eq_ignore_ascii_case(running)).then_some(installed)
}

/// The tries of the start again for `installed` in the text of the record.
/// Another program: none.
fn tries_for(text: &str, installed: &str) -> u32 {
    let mut words = text.split_whitespace();
    match words.next() {
        Some(tried) if tried.eq_ignore_ascii_case(installed) => words
            .next()
            .and_then(|tries| tries.parse().ok())
            .unwrap_or(1),
        _ => 0,
    }
}

/// After each check of the tray icon: the program in `~/.archestra/bin` is
/// another one than `running`, as an update that `archestra` in the
/// background or in a terminal installed leaves it. `true`: the tray icon
/// starts again from that program now, and the try is recorded first.
/// Nothing happens while the tray icon is not ready (`idle` is `false`: a
/// run, a window or the menu holds it): the first check after it is ready
/// again starts it again.
pub fn restart_for_installed(home: &Path, running: &RunningProgram, idle: bool) -> bool {
    if !idle {
        return false;
    }
    let Some(installed) = installed_other(home, running) else {
        return false;
    };
    let path = restarted_for_path(home);
    let tries = fs::read_to_string(&path)
        .ok()
        .map_or(0, |text| tries_for(&text, &installed));
    let elapsed = fs::metadata(&path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|at| std::time::SystemTime::now().duration_since(at).ok());
    // Once in this process, a start that the app makes sure of goes first:
    // a start that fails then waits for the schedule as any other.
    static UNSCHEDULED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let unscheduled =
        !UNSCHEDULED.load(std::sync::atomic::Ordering::SeqCst) && app_runs_the_installed(home);
    if !unscheduled && !crate::update::retry_due(tries, elapsed, &crate::update::RETRY_WAITS) {
        return false;
    }
    if unscheduled {
        UNSCHEDULED.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    // With no record, a start that keeps the old program would come again
    // at each check: no start then.
    let tries = tries.saturating_add(1);
    let recorded = make_folder(&layout::tray_dir(home)).and_then(|()| {
        crate::bridge::files::replace_file(&path, |temporary| {
            fs::write(temporary, format!("{installed} {tries}\n"))
        })
    });
    if let Err(error) = recorded {
        tracing::warn!(%error, "the tray icon does not start again for the new program");
        return false;
    }
    tracing::info!("another program is installed: the tray icon starts again from it");
    true
}

/// The tray icon runs from the app of this user, and that app's program is
/// now the installed file ([`super::launcher`] linked it again): a start
/// again brings the installed program for sure, so it waits for no
/// schedule. An older program's start of the tray icon after an update
/// copied the program into the app and signed it ad hoc: until this start,
/// the tray icon is not signed by the team and cannot read the Keychain.
fn app_runs_the_installed(home: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let app = super::launcher::app_path(home);
        let from_the_app = std::env::current_exe()
            .ok()
            .and_then(|program| {
                super::launcher::app_of_program(&program).map(|app| fs::canonicalize(app).ok())
            })
            .flatten();
        from_the_app.is_some()
            && from_the_app == fs::canonicalize(&app).ok()
            && crate::connect::install::same_file(
                &super::launcher::app_program(&app),
                &layout::program_path(home),
            )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = home;
        false
    }
}

/// The tray icon that runs is of another program than `to_start`, the one
/// a start would start from: a setup replaced the program file while it
/// ran. A tray icon of before `tray.program` is one too.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub fn is_outdated(home: &Path, to_start: &Path) -> bool {
    let running = fs::read_to_string(layout::tray_program_path(home)).ok();
    let to_start = crate::program::file_sha256(to_start).ok();
    outdated(running.as_deref().map(str::trim), to_start.as_deref())
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
fn outdated(running: Option<&str>, to_start: Option<&str>) -> bool {
    match (running, to_start) {
        // Nothing to start from: the one that runs stays.
        (_, None) => false,
        (None, Some(_)) => true,
        (Some(running), Some(to_start)) => running != to_start,
    }
}

/// A tray icon runs that waits for the Nocturne proposals with a watch of
/// its own next to any agent: one of a program from before the local API
/// of the agent, until it starts again from this program. A tray icon of
/// this program writes its process id to `tray.follows-agent` too: it
/// starts no watch while an agent answers.
pub fn watches_nocturne_itself(home: &Path) -> bool {
    let id = |path: PathBuf| {
        fs::read_to_string(path)
            .ok()
            .map(|text| text.trim().to_owned())
    };
    let last = id(layout::tray_pid_path(home));
    // The tray icon that runs, or ran last, is of this program: no look at
    // the lock, which holds it for a moment.
    if last.is_some() && last == id(layout::tray_follows_agent_path(home)) {
        return false;
    }
    // Another one, or one that starts just now and wrote no id yet: it
    // counts while it runs.
    is_running(home).unwrap_or(false)
}

/// The folder of the tray icon, private to the user: the socket of the
/// hand-over is in it.
pub(super) fn make_folder(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(folder)
    }
    #[cfg(not(unix))]
    fs::create_dir_all(folder)
}

/// `true` while a tray icon holds the lock. The look takes the lock shared
/// for a moment: another look at that moment still sees that none runs,
/// and a tray icon that starts tries for a moment
/// ([`TrayLock::acquire`]).
pub fn is_running(home: &Path) -> io::Result<bool> {
    let file = match open_lock_file(&layout::tray_lock_path(home), false) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    match file.try_lock_shared() {
        // Nobody holds it. Dropping the file frees it again.
        Ok(()) => Ok(false),
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// Ends the tray icon that runs and waits until it ended: Quit through the
/// hand-over, as the menu does; on Windows a tray icon that does not answer
/// is ended by its process id. `false`: none ran.
pub fn stop(home: &Path, timeout: Duration) -> io::Result<bool> {
    if !is_running(home)? {
        return Ok(false);
    }
    if let Err(error) = handover::send(home, &Message::Quit) {
        tracing::debug!(%error, "the tray icon did not take the quit");
    }
    if wait_until_stopped(home, timeout)? {
        return Ok(true);
    }
    #[cfg(windows)]
    if let Some(pid) = fs::read_to_string(layout::tray_pid_path(home))
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
        && is_running(home)?
    {
        tracing::warn!(pid, "the tray icon did not end in time; terminating it");
        crate::agent::instance::terminate(pid)?;
        if wait_until_stopped(home, timeout)? {
            return Ok(true);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "the tray icon did not end",
    ))
}

fn wait_until_stopped(home: &Path, timeout: Duration) -> io::Result<bool> {
    let stopped = wait_until(timeout, POLL_INTERVAL, || -> io::Result<_> {
        Ok((!is_running(home)?).then_some(()))
    })?;
    Ok(stopped.is_some())
}

fn open_lock_file(path: &Path, create: bool) -> io::Result<File> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tray icon of this program says that it leaves the Nocturne
    /// proposals to the agent; one of a program from before it does not,
    /// and none that runs has no watch.
    #[test]
    fn a_tray_icon_from_before_the_local_api_watches_nocturne_itself() {
        let home = tempfile::tempdir().expect("home");
        assert!(!watches_nocturne_itself(home.path()), "no tray icon runs");

        let _lock = TrayLock::acquire(home.path(), Duration::ZERO)
            .expect("acquire")
            .expect("free");
        assert!(!watches_nocturne_itself(home.path()), "of this program");

        // What a tray icon of this program left, and an older one runs now.
        fs::write(layout::tray_follows_agent_path(home.path()), "1").expect("write");
        assert!(watches_nocturne_itself(home.path()));
        fs::remove_file(layout::tray_follows_agent_path(home.path())).expect("remove");
        assert!(watches_nocturne_itself(home.path()));
    }

    #[test]
    fn one_tray_icon_for_each_user() {
        let home = tempfile::tempdir().expect("home");
        assert!(!is_running(home.path()).expect("look"));

        let lock = TrayLock::acquire(home.path(), Duration::ZERO)
            .expect("acquire")
            .expect("free");
        assert!(is_running(home.path()).expect("look"));
        assert!(
            TrayLock::acquire(home.path(), Duration::from_millis(250))
                .expect("acquire again")
                .is_none(),
            "a second tray icon does not get the lock"
        );
        assert_eq!(
            fs::read_to_string(layout::tray_pid_path(home.path())).expect("pid"),
            std::process::id().to_string()
        );

        drop(lock);
        // A process that a parallel test forks holds a copy of the lock until
        // its `exec`: wait for that short time.
        assert!(wait_until_stopped(home.path(), Duration::from_secs(10)).expect("wait"));
        assert!(
            TrayLock::acquire(home.path(), Duration::ZERO)
                .expect("acquire after the end")
                .is_some()
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_folder_is_private() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().expect("home");
        let _lock = TrayLock::acquire(home.path(), Duration::ZERO).expect("acquire");
        let mode = fs::metadata(layout::tray_dir(home.path()))
            .expect("folder")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
    }

    /// A setup that replaced the program while the tray icon ran ends it:
    /// the program it started from is recorded at its start.
    #[test]
    fn a_tray_icon_of_the_program_before_is_outdated() {
        let home = tempfile::tempdir().expect("home");
        let own = std::env::current_exe().expect("this program");
        let other = home.path().join("archestra.exe");
        fs::write(&other, b"a newer program").expect("program");

        // No record: a tray icon of before it wrote one.
        assert!(is_outdated(home.path(), &own));
        let _lock = TrayLock::acquire(home.path(), Duration::ZERO)
            .expect("acquire")
            .expect("free");
        assert_eq!(
            fs::read_to_string(layout::tray_program_path(home.path()))
                .ok()
                .as_deref(),
            crate::program::own_sha256()
        );
        assert!(!is_outdated(home.path(), &own));
        assert!(is_outdated(home.path(), &other));
        // Nothing to start from: the one that runs stays.
        assert!(!is_outdated(home.path(), &home.path().join("missing.exe")));
        assert!(!outdated(Some("a"), None));
        assert!(outdated(None, Some("a")));
        assert!(!outdated(Some("a"), Some("a")));
    }

    /// The tray icon that runs is of the program before whenever the bytes
    /// of the installed program are other ones, whatever the versions: a
    /// download that a person opened installs itself over a newer version
    /// and over another build of its own, and the tray icon starts again
    /// from it. The same bytes leave the tray icon as it is.
    #[test]
    fn a_tray_icon_is_outdated_for_other_bytes_whatever_the_versions() {
        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let installed = layout::program_path(home);
        fs::create_dir_all(installed.parent().expect("bin")).expect("bin");
        make_folder(&layout::tray_dir(home)).expect("the folder of the tray icon");
        let install = |program: &[u8]| fs::write(&installed, program).expect("program");
        let runs = |program: &[u8]| {
            fs::write(
                layout::tray_program_path(home),
                crate::program::sha256_hex(program),
            )
            .expect("the record of the tray icon");
        };

        install(b"archestra 0.5.0");
        runs(b"archestra 0.5.0");
        assert!(!is_outdated(home, &installed));
        // An older version was installed over the one that runs.
        install(b"archestra 0.4.1");
        assert!(is_outdated(home, &installed));
        // The tray icon started again from it: nothing more to do.
        runs(b"archestra 0.4.1");
        assert!(!is_outdated(home, &installed));
        // Another build of the same version.
        install(b"archestra 0.4.1, built again");
        assert!(is_outdated(home, &installed));
        // A newer version, as every setup before.
        runs(b"archestra 0.4.1, built again");
        install(b"archestra 0.6.0");
        assert!(is_outdated(home, &installed));
    }

    /// On macOS the tray icon runs the program of its app, which is the
    /// installed one. A build of a developer is not the installed program.
    #[test]
    fn the_running_program_is_the_one_of_the_app_or_the_installed_one() {
        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let app = super::super::launcher::app_path(home);
        let in_app = super::super::launcher::app_program(&app);
        fs::create_dir_all(in_app.parent().expect("MacOS")).expect("app");
        fs::write(&in_app, b"the program").expect("program");
        assert_eq!(
            running_of(Some(&in_app), home, Some("bb")),
            RunningProgram {
                sha256: Some("bb".to_owned()),
                installed: true,
            }
        );

        let installed = layout::program_path(home);
        fs::create_dir_all(installed.parent().expect("bin")).expect("bin");
        fs::write(&installed, b"the program").expect("program");
        assert_eq!(
            running_of(Some(&installed), home, Some("bb")),
            RunningProgram {
                sha256: Some("bb".to_owned()),
                installed: true,
            }
        );

        let build = home.join("target").join("archestra");
        fs::create_dir_all(build.parent().expect("target")).expect("target");
        fs::write(&build, b"a build").expect("program");
        assert_eq!(
            running_of(Some(&build), home, Some("cc")),
            RunningProgram {
                sha256: Some("cc".to_owned()),
                installed: false,
            }
        );
        // An app of another home is not this user's app.
        let other = tempfile::tempdir().expect("other home");
        assert!(!running_of(Some(&in_app), other.path(), Some("bb")).installed);
    }

    /// An update that `archestra` in the background installed while the
    /// tray icon ran: the tray icon starts again from it, one time for each
    /// program, and never in a run.
    #[test]
    fn the_tray_icon_starts_again_one_time_for_a_program_that_an_update_installed() {
        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let installed = layout::program_path(home);
        fs::create_dir_all(installed.parent().expect("bin")).expect("bin");
        fs::write(&installed, b"0.2.1").expect("program");
        let running = RunningProgram {
            sha256: Some(crate::program::sha256_hex(b"0.2.1")),
            installed: true,
        };
        // The program that runs is the installed one.
        assert!(!restart_for_installed(home, &running, true));

        fs::write(&installed, b"0.2.2 b").expect("program");
        // A run is in work: the next check looks again.
        assert!(!restart_for_installed(home, &running, false));
        // A build of a developer, or a program that is not known, stays.
        let build = RunningProgram {
            installed: false,
            ..running.clone()
        };
        assert!(!restart_for_installed(home, &build, true));
        assert!(!restart_for_installed(
            home,
            &RunningProgram::default(),
            true
        ));

        assert!(restart_for_installed(home, &running, true));
        // A start that kept the old program is not tried again.
        assert!(!restart_for_installed(home, &running, true));
        // The next program is.
        fs::write(&installed, b"0.2.3 bc").expect("program");
        assert!(restart_for_installed(home, &running, true));
        assert!(!restart_for_installed(home, &running, true));
    }

    #[test]
    fn a_stop_with_no_tray_icon_does_nothing() {
        let home = tempfile::tempdir().expect("home");
        assert!(!stop(home.path(), Duration::from_secs(1)).expect("stop"));
    }
}
