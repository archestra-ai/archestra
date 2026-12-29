//! Lock folders. A lock is a folder made with one `mkdir`, as Claude Code
//! does (`<file>.lock`, the convention of `proper-lockfile`): only one
//! process can make it. Its holder keeps its modification time fresh; a
//! folder that nobody refreshed for a while is stale, and is taken over.
//!
//! - An edit holds the lock of its file for one edit only, far under a
//!   second. Every hold is measured ([`LockStats`]).
//! - The app lock (`~/.archestra/connect/locks/<clientId>.lock`) keeps two
//!   `archestra` runs off the same app. Its holder refreshes it from a
//!   thread for the whole run, and names itself in `<clientId>.lock.owner`
//!   (its process id). A run that was ended, by the Cancel of the tray icon
//!   or in any other way, cannot remove its lock: the next run sees that the
//!   process of the owner file is gone and takes the lock at once, with no
//!   wait for the folder to go stale.
//! - The grant lock (`~/.archestra/grants/<key>.lock`) names its holder the
//!   same way ([`OwnedLock`]), but nothing refreshes it: a holder that waits
//!   on the credential store of the system loses it once it is stale.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum LockError {
    #[error("{} stayed taken by another program", .0.display())]
    Busy(PathBuf),
    #[error("could not take the lock {}: {source}", path.display())]
    Io { path: PathBuf, source: io::Error },
}

/// The holds of the edit locks of a run: how many, and the longest.
#[derive(Debug, Default)]
pub struct LockStats {
    holds: Mutex<(usize, Duration)>,
}

impl LockStats {
    fn record(&self, held: Duration) {
        let mut holds = self
            .holds
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        holds.0 += 1;
        holds.1 = holds.1.max(held);
    }

    /// The longest time one edit lock was held.
    pub fn longest(&self) -> Duration {
        self.holds
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .1
    }

    /// How many edit locks were taken.
    pub fn count(&self) -> usize {
        self.holds
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .0
    }
}

/// A lock folder that this process holds. Dropping it removes the folder.
pub(crate) struct DirLock {
    path: PathBuf,
    taken: Instant,
    stats: Option<Arc<LockStats>>,
}

impl DirLock {
    /// Takes the lock folder `path`. Waits up to `wait` with a short
    /// backoff; a folder older than `stale` is removed and taken.
    pub fn acquire(
        path: &Path,
        wait: Duration,
        stale: Duration,
        stats: Option<Arc<LockStats>>,
    ) -> Result<Self, LockError> {
        Self::acquire_with(path, wait, stale, stats, None)
    }

    /// [`Self::acquire`] for a lock whose holder names itself in the file
    /// `owner`: a folder whose holder has ended is taken too.
    fn acquire_with(
        path: &Path,
        wait: Duration,
        stale: Duration,
        stats: Option<Arc<LockStats>>,
        owner: Option<&Path>,
    ) -> Result<Self, LockError> {
        let started = Instant::now();
        let mut delay = Duration::from_millis(5);
        let io_error = |source| LockError::Io {
            path: path.to_path_buf(),
            source,
        };
        loop {
            match fs::create_dir(path) {
                Ok(()) => {
                    return Ok(Self {
                        path: path.to_path_buf(),
                        taken: Instant::now(),
                        stats,
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    let stale = is_stale(path, stale);
                    if stale && let Some(owner) = owner {
                        // The file of the holder before goes first, so that
                        // it never names the holder of the new folder.
                        let _ = fs::remove_file(owner);
                    }
                    if stale || owner.is_some_and(take_from_ended) {
                        match fs::remove_dir(path) {
                            Ok(()) => continue,
                            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                            // Not empty, or another process got there: wait.
                            Err(_) => {}
                        }
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    let parent = path.parent().unwrap_or(Path::new("."));
                    fs::create_dir_all(parent).map_err(io_error)?;
                    continue;
                }
                // Windows refuses the new folder while the one before is still
                // being removed: wait for it as for a lock that is taken.
                Err(error)
                    if cfg!(windows)
                        && error.kind() == io::ErrorKind::PermissionDenied
                        && started.elapsed() < wait => {}
                Err(error) => return Err(io_error(error)),
            }
            let waited = started.elapsed();
            if waited >= wait {
                return Err(LockError::Busy(path.to_path_buf()));
            }
            let jitter = Duration::from_millis(fastrand::u64(0..5));
            std::thread::sleep((delay + jitter).min(wait - waited));
            delay = (delay * 2).min(Duration::from_millis(100));
        }
    }
}

impl Drop for DirLock {
    fn drop(&mut self) {
        if let Some(stats) = &self.stats {
            stats.record(self.taken.elapsed());
        }
        let _ = fs::remove_dir(&self.path);
    }
}

/// `true` when nobody refreshed the folder for longer than `stale`.
fn is_stale(path: &Path, stale: Duration) -> bool {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > stale)
}

/// The file beside an app lock that names its holder: `<lock>.owner`.
fn owner_path(lock: &Path) -> PathBuf {
    let mut name = lock.as_os_str().to_owned();
    name.push(".owner");
    PathBuf::from(name)
}

/// The process that `owner` names, when the file is whole.
fn owner_of(owner: &Path) -> Option<u32> {
    fs::read_to_string(owner).ok()?.trim().parse().ok()
}

/// `true` when the holder that `owner` names has ended, and this run is the
/// one that takes its lock. Of the runs that see it at the same time, only
/// one gets the file in its rename, so only one removes the folder. No
/// file, or one that names no process: the holder is not known, and the
/// folder is free only when it is stale.
fn take_from_ended(owner: &Path) -> bool {
    let Some(holder) = owner_of(owner) else {
        return false;
    };
    if holder == std::process::id() || super::files::is_running(holder) {
        return false;
    }
    let mut claim = owner.as_os_str().to_owned();
    claim.push(format!(".{}.claim", std::process::id()));
    let claim = PathBuf::from(claim);
    if fs::rename(owner, &claim).is_err() {
        return false;
    }
    let _ = fs::remove_file(&claim);
    true
}

/// Sets the modification time of a lock folder: its holder is alive.
pub(crate) fn touch(path: &Path, time: SystemTime) -> io::Result<()> {
    #[cfg(unix)]
    {
        fs::File::open(path)?.set_modified(time)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // A folder opens with FILE_FLAG_BACKUP_SEMANTICS, and its time
        // changes with FILE_WRITE_ATTRIBUTES.
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        fs::OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?
            .set_modified(time)
    }
}

/// A lock whose holder names itself in `<lock>.owner` (its process id): a
/// holder that has ended gives the lock up at once, with no wait for the
/// folder to go stale. A holder that lives keeps it until it is stale.
pub(crate) struct OwnedLock {
    lock: Option<DirLock>,
    owner: PathBuf,
}

impl OwnedLock {
    pub fn acquire(path: &Path, wait: Duration, stale: Duration) -> Result<Self, LockError> {
        let owner = owner_path(path);
        let lock = DirLock::acquire_with(path, wait, stale, None, Some(&owner))?;
        // Whole or not there: a run that reads half a process id could take
        // the lock of a holder that lives.
        let named = crate::bridge::files::replace_file(&owner, |temporary| {
            fs::write(temporary, std::process::id().to_string())
        });
        if let Err(error) = named {
            tracing::debug!(%error, "the holder of the lock is not named");
        }
        Ok(Self {
            lock: Some(lock),
            owner,
        })
    }
}

impl Drop for OwnedLock {
    fn drop(&mut self) {
        // Before the folder, so that the file never names the next holder.
        if owner_of(&self.owner) == Some(std::process::id()) {
            let _ = fs::remove_file(&self.owner);
        }
        drop(self.lock.take());
    }
}

/// The lock of one app for a whole run, kept fresh by a thread.
pub(crate) struct AppLock {
    lock: Option<OwnedLock>,
    stop: Option<mpsc::Sender<()>>,
    refresher: Option<JoinHandle<()>>,
}

impl AppLock {
    pub fn acquire(
        path: &Path,
        wait: Duration,
        stale: Duration,
        refresh: Duration,
    ) -> Result<Self, LockError> {
        let lock = OwnedLock::acquire(path, wait, stale)?;
        let (stop, stopped) = mpsc::channel::<()>();
        let folder = path.to_path_buf();
        let refresher = std::thread::spawn(move || {
            while let Err(mpsc::RecvTimeoutError::Timeout) = stopped.recv_timeout(refresh) {
                let _ = touch(&folder, SystemTime::now());
            }
        });
        Ok(Self {
            lock: Some(lock),
            stop: Some(stop),
            refresher: Some(refresher),
        })
    }
}

impl Drop for AppLock {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(refresher) = self.refresher.take() {
            let _ = refresher.join();
        }
        drop(self.lock.take());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(60);

    #[test]
    fn a_lock_waits_for_its_holder_and_records_the_hold() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("settings.json.lock");
        let stats = Arc::new(LockStats::default());
        let held = DirLock::acquire(&path, LONG, LONG, Some(stats.clone())).expect("take");
        assert!(matches!(
            DirLock::acquire(&path, Duration::from_millis(50), LONG, None),
            Err(LockError::Busy(_))
        ));
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        let again = DirLock::acquire(&path, Duration::from_secs(5), LONG, None).expect("after");
        releaser.join().expect("join");
        assert_eq!(stats.count(), 1);
        assert!(stats.longest() >= Duration::from_millis(100));
        drop(again);
        assert!(!path.exists());
    }

    #[test]
    fn a_stale_lock_is_taken_over_and_a_fresh_one_is_not() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.json.lock");
        fs::create_dir(&path).expect("mkdir");
        touch(&path, SystemTime::now() - Duration::from_secs(30)).expect("age");
        let taken = DirLock::acquire(
            &path,
            Duration::from_millis(50),
            Duration::from_secs(20),
            None,
        )
        .expect("stale lock is taken");
        drop(taken);

        fs::create_dir(&path).expect("mkdir");
        assert!(matches!(
            DirLock::acquire(
                &path,
                Duration::from_millis(50),
                Duration::from_secs(20),
                None
            ),
            Err(LockError::Busy(_))
        ));
    }

    #[test]
    fn the_app_lock_is_refreshed_while_it_is_held() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("locks").join("claude-code.lock");
        let lock = AppLock::acquire(
            &path,
            LONG,
            Duration::from_millis(300),
            Duration::from_millis(20),
        )
        .expect("take");
        touch(&path, SystemTime::now() - Duration::from_secs(30)).expect("age");
        // The refresher brings the time of the folder back. It runs every
        // 20 ms; a busy computer may wake it much later, so the test waits
        // for the refresh, not for a fixed time.
        let waited = Instant::now();
        while is_stale(&path, Duration::from_secs(5)) {
            assert!(
                waited.elapsed() < Duration::from_secs(30),
                "the lock was not refreshed"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        // Refreshed: another run, for which a folder of 5 seconds is stale
        // (this one was 30 seconds old), does not take it over.
        assert!(matches!(
            AppLock::acquire(
                &path,
                Duration::from_millis(50),
                Duration::from_secs(5),
                LONG
            ),
            Err(LockError::Busy(_))
        ));
        drop(lock);
        assert!(!path.exists());
        assert!(!owner_path(&path).exists());
    }

    /// The process id of a process that has ended.
    fn ended_process() -> u32 {
        let mut child = std::process::Command::new(std::env::current_exe().expect("this program"))
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("a child");
        let id = child.id();
        child.wait().expect("its end");
        id
    }

    /// A run that was ended (the Cancel of the tray icon) leaves its lock:
    /// the next run of the app takes it at once, not after the folder went
    /// stale.
    #[test]
    fn the_app_lock_of_a_run_that_ended_is_taken_at_once() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("locks").join("claude-code.lock");
        let owner = owner_path(&path);
        fs::create_dir_all(&path).expect("the lock of the run before");
        fs::write(&owner, ended_process().to_string()).expect("its owner");

        let started = Instant::now();
        let lock = AppLock::acquire(&path, Duration::from_millis(200), LONG, LONG)
            .expect("the lock of an ended run is taken");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(owner_of(&owner), Some(std::process::id()));
        assert_eq!(
            fs::read_dir(dir.path().join("locks"))
                .expect("locks")
                .count(),
            2,
            "the folder and the owner file, and no claim file"
        );
        drop(lock);
        assert!(!path.exists());
        assert!(!owner.exists());
    }

    /// Only a holder that is known to have ended gives its lock up before
    /// it is stale.
    #[test]
    fn the_app_lock_of_a_holder_that_lives_or_is_not_known_stays() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("locks").join("claude-code.lock");
        let owner = owner_path(&path);
        fs::create_dir_all(&path).expect("a lock");
        let busy = || {
            matches!(
                AppLock::acquire(&path, Duration::from_millis(50), LONG, LONG),
                Err(LockError::Busy(_))
            )
        };
        // No owner file: a holder that has not named itself yet.
        assert!(busy());
        // A process that lives.
        fs::write(&owner, std::process::id().to_string()).expect("owner");
        assert!(busy());
        // Not a process id.
        for text in ["", "12x", "-4"] {
            fs::write(&owner, text).expect("owner");
            assert!(busy(), "{text:?}");
        }
        assert!(path.exists());

        // Stale: taken as before, and the file of the holder before goes.
        fs::write(&owner, std::process::id().to_string()).expect("owner");
        touch(&path, SystemTime::now() - Duration::from_secs(30)).expect("age");
        let lock = AppLock::acquire(
            &path,
            Duration::from_millis(50),
            Duration::from_secs(20),
            LONG,
        )
        .expect("a stale lock is taken");
        assert_eq!(owner_of(&owner), Some(std::process::id()));
        drop(lock);
        assert!(!owner.exists());
    }

    /// The grant's lock: a holder that was ended (a token helper killed
    /// while the Keychain asked) gives it up at once; one that lives and
    /// waits is never refreshed, so its lock goes stale.
    #[test]
    fn an_owned_lock_of_an_ended_holder_is_taken_at_once_and_a_live_one_goes_stale() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("grants").join("abc.lock");
        let owner = owner_path(&path);
        fs::create_dir_all(&path).expect("the lock of the run before");
        fs::write(&owner, ended_process().to_string()).expect("its owner");
        let started = Instant::now();
        let lock = OwnedLock::acquire(&path, Duration::from_millis(200), LONG)
            .expect("the lock of an ended holder is taken");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(owner_of(&owner), Some(std::process::id()));

        // Held by a process that lives (this one): busy, and not refreshed.
        touch(&path, SystemTime::now() - Duration::from_secs(30)).expect("age");
        std::thread::sleep(Duration::from_millis(50));
        assert!(is_stale(&path, Duration::from_secs(20)));
        drop(lock);
        assert!(!path.exists());
        assert!(!owner.exists());
    }
}
