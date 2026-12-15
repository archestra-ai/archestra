//! One tray icon for each user. The tray icon holds a lock on
//! `~/.archestra/tray/tray.lock` while it runs and writes its process id to
//! `tray.pid`, as the MCP bridge in the background does with its own files.
//! The OS frees the lock when the process ends, in any way, so a held lock
//! is a tray icon that runs, and a second one does not get it and ends.
//!
//! It also writes the SHA-256 of its program to `tray.program`: a program
//! file that a setup replaced while the tray icon ran does not change the
//! tray icon, and the start of the setup ends the old one ([`is_outdated`]).

use std::fs::{self, File, TryLockError};
use std::io;
use std::path::Path;
use std::time::Duration;

use super::handover::{self, Message};
use crate::bridge::wait::wait_until;
use crate::layout;

const POLL_INTERVAL: Duration = Duration::from_millis(100);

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
        let taken = wait_until(wait, POLL_INTERVAL, || match file.try_lock() {
            Ok(()) => Ok(Some(())),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        })?;
        if taken.is_none() {
            return Ok(None);
        }
        // In one step: a reader never sees a half-written id.
        crate::bridge::files::replace_file(&layout::tray_pid_path(home), |temporary| {
            fs::write(temporary, std::process::id().to_string())
        })?;
        // The program as it is now, before a setup can replace its file.
        let recorded = match crate::program::own_sha256() {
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

/// `true` while a tray icon holds the lock.
pub fn is_running(home: &Path) -> io::Result<bool> {
    let file = match open_lock_file(&layout::tray_lock_path(home), false) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    match file.try_lock() {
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
        crate::bridge::instance::terminate(pid)?;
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

    #[test]
    fn a_stop_with_no_tray_icon_does_nothing() {
        let home = tempfile::tempdir().expect("home");
        assert!(!stop(home.path(), Duration::from_secs(1)).expect("stop"));
    }
}
