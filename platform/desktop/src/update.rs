//! The update of the `archestra` program from the Archestra that it comes
//! from.
//!
//! Archestra says which program it serves for this computer, with its
//! version and the SHA-256 of its file (`GET /api/archestra-cli/<target>/info`,
//! no sign-in). [`update_of`] decides, for every path that updates the
//! program (the MCP bridge, `archestra` in the background, the tray icon and
//! `archestra update`):
//!
//! - a newer version is an update;
//! - the same version with another SHA-256 is an update (another build of
//!   it, such as each build of a developer);
//! - an older version is never one, and neither is a program whose version
//!   Archestra does not name.
//!
//! The program only moves forward. A computer knows several Archestras, of
//! several versions, and one program serves them all: a newer program reads
//! what an older one wrote on this computer and talks to every older
//! Archestra (see "Compatibility" in the README). An older program could do
//! neither, so no update installs one.
//!
//! One update runs at a time on a computer ([`UpdateLock`]): the tray icon
//! and `archestra` in the background both look for updates, and the one
//! that comes second leaves it to the first.
//!
//! The update has two parts that are kept apart:
//!
//! 1. [`download_verified`] downloads the new program next to the installed
//!    one, as `~/.archestra/bin/archestra-update`, and checks its SHA-256.
//!    Nothing is touched before the checksum is right.
//! 2. The new program installs itself: it runs as `archestra install`, which
//!    copies it over the installed one and starts `archestra` in the
//!    background again. That is the same path as an install by the user, on
//!    each OS.
//!
//! `archestra update` ([`run`]) does the two in a terminal. It asks the
//! Archestra that this program comes from ([`archestra_url`]), or the one
//! of `--context` or `--url` for this run. `--check` only asks: it says
//! which program Archestra serves, and changes nothing.
//!
//! With `--events`, stdout is one JSON object per line and nothing else,
//! as with `archestra connect --events`. The tray icon reads them for the
//! window of the update. The field names and the states are a contract: a
//! field may be added, none renamed.
//!
//! ```text
//! {"event":"step","step":"check","state":"working"}      check, download, install: working, done, failed (+ "detail")
//! {"event":"update","state":"available","version":"0.3.1"}   available (+ "version" when Archestra names one), none
//! {"event":"line","level":"say","text":"…"}
//! {"event":"end","code":0}
//! ```
//!
//! A run that finds nothing to update has the step `check` and no other.
//!
//! [`auto_update_loop`] does them in `archestra` in the background
//! ([`crate::background`]), with or without the MCP bridge, when Archestra
//! allows it (every Archestra does) and no tool call is in work. How it
//! starts the downloaded program is the part of each OS:
//! [`crate::agent::autostart::start_downloaded_program`].
//!
//! - macOS: a release is signed, so each build is the same application to
//!   the privacy settings of macOS, and an update keeps the permissions that
//!   the MCP servers got.
//! - An update that did not finish is never left behind: the updater tries
//!   the same program again on a schedule ([`RETRY_WAITS`]: after 1, 5 and
//!   15 minutes, then every hour), with no new start needed. So an install
//!   that ended midway is finished at a later check, and a program that
//!   cannot install itself is not started again at each check.

use std::ffi::OsString;
use std::fs::{File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tracing::{info, warn};

use crate::bridge::config::{self, Config};
use crate::bridge::control_plane::{self, ControlPlaneError, ServedProgram};
use crate::bridge::{Update, files};
use crate::connect::config as connect_config;
use crate::connect::manifest;
use crate::connect::plan::PROGRAM_VERSION;
use crate::connect::remote::origin_of;
use crate::contexts::{self, ContextError};
use crate::{layout, program};

/// How often `archestra` in the background asks Archestra for its program,
/// before the jitter ([`jittered`]).
pub const CHECK_INTERVAL: Duration = Duration::from_secs(3 * 60);
/// How far a wait between two checks goes from its length, each way, as a
/// part of it.
const CHECK_JITTER: f64 = 0.25;
/// How often the loop looks if a tool call is still in work.
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(2);
/// After this long with tool calls in work, the update goes on: one tool
/// call is never in work for longer than two minutes.
const IDLE_WAIT_MAX: Duration = Duration::from_secs(10 * 60);
/// The same wait after the download, for work that started during it. The
/// lock of the update is held then, and `archestra update` is refused for
/// as long: a minute at most.
const IDLE_WAIT_BEFORE_INSTALL: Duration = Duration::from_secs(60);
/// The waits before the next try of a program whose update did not finish,
/// by the number of tries so far: after the first, the second, the third,
/// and every later one. Every updater follows them: `archestra` in the
/// background, the update of the tray icon, and its start again from the
/// new program. None waits for a new start, so an update is never left
/// behind until the next login.
pub const RETRY_WAITS: [Duration; 4] = [
    Duration::from_secs(60),
    Duration::from_secs(5 * 60),
    Duration::from_secs(15 * 60),
    Duration::from_secs(60 * 60),
];
/// The longest `archestra update` waits for the downloaded program to
/// install itself. One that hangs (a system tool that does not answer) is
/// stopped, so the lock of the update and the tray icon are free again.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The wait before the next try, after `tries` tries, by `waits`
/// ([`RETRY_WAITS`]). No try yet: no wait.
pub fn retry_wait(tries: u32, waits: &[Duration]) -> Duration {
    let Some(last) = waits.len().checked_sub(1) else {
        return Duration::ZERO;
    };
    match usize::try_from(tries) {
        Ok(0) => Duration::ZERO,
        Ok(tries) => waits[(tries - 1).min(last)],
        Err(_) => waits[last],
    }
}

/// The next try is due: `tries` tries so far, the last one `elapsed` ago.
/// `None`: the time of the last try is not known, or the clock went back
/// since; the try is due then, so a changed clock never holds an update.
pub fn retry_due(tries: u32, elapsed: Option<Duration>, waits: &[Duration]) -> bool {
    tries == 0 || elapsed.is_none_or(|elapsed| elapsed >= retry_wait(tries, waits))
}

/// The options of `archestra update`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct UpdateArgs {
    /// The address of Archestra, for this run.
    pub url: Option<String>,
    /// The context, when it is not the current one: by its name.
    pub context: Option<String>,
    /// The context, by the host of its deployment.
    pub host: Option<String>,
    /// Only ask which program Archestra serves: nothing is downloaded.
    pub check: bool,
    /// Print the steps as JSON lines, for the tray icon.
    pub events: bool,
    /// An update that no person asked for (the tray icon's): only when
    /// Archestra allows automatic updates (`auto_update` of the program it
    /// serves), as `archestra` in the background does.
    pub auto: bool,
}

/// A step of the update, as `--events` names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Asks Archestra which program it serves.
    Check,
    Download,
    /// The new program installs itself, and starts `archestra` in the
    /// background again.
    Install,
}

impl Step {
    pub const ALL: [Self; 3] = [Self::Check, Self::Download, Self::Install];

    pub fn name(self) -> &'static str {
        match self {
            Self::Check => "check",
            Self::Download => "download",
            Self::Install => "install",
        }
    }

    pub fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|step| step.name() == name)
    }
}

/// What the run says: lines for a person, or the events of `--events`.
struct Report {
    events: bool,
    /// The step in work: an error is its failure.
    step: std::cell::Cell<Option<Step>>,
}

impl Report {
    fn new(events: bool) -> Self {
        Self {
            events,
            step: std::cell::Cell::new(None),
        }
    }

    fn event(&self, event: &serde_json::Value) {
        if self.events {
            println!("{event}");
        }
    }

    fn working(&self, step: Step) {
        self.step.set(Some(step));
        self.event(&serde_json::json!({"event": "step", "step": step.name(), "state": "working"}));
    }

    fn done(&self, step: Step) {
        self.step.set(None);
        self.event(&serde_json::json!({"event": "step", "step": step.name(), "state": "done"}));
    }

    /// The step in work failed: why.
    fn failed(&self, error: &dyn std::fmt::Display) {
        if let Some(step) = self.step.take() {
            self.event(&serde_json::json!({
                "event": "step",
                "step": step.name(),
                "state": "failed",
                "detail": error.to_string(),
            }));
        }
    }

    /// What the check found: the program that Archestra serves and this
    /// computer does not have, or none.
    fn found(&self, update: Option<&Update>) {
        let event = match update {
            Some(Update {
                version: Some(version),
                sha256,
                ..
            }) => {
                serde_json::json!({"event": "update", "state": "available", "version": version, "sha256": sha256})
            }
            Some(Update { sha256, .. }) => {
                serde_json::json!({"event": "update", "state": "available", "sha256": sha256})
            }
            None => serde_json::json!({"event": "update", "state": "none"}),
        };
        self.event(&event);
    }

    fn say(&self, text: &str) {
        if self.events {
            println!(
                "{}",
                serde_json::json!({"event": "line", "level": "say", "text": text})
            );
        } else {
            println!("{text}");
        }
    }

    fn end(&self, code: u8) {
        self.event(&serde_json::json!({"event": "end", "code": code}));
    }
}

#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    #[error("cannot download the program from Archestra: {0}")]
    Download(#[from] ControlPlaneError),
    #[error(
        "the downloaded program is not the one that Archestra named (SHA-256 {actual}, not {expected}); nothing was changed"
    )]
    WrongChecksum { expected: String, actual: String },
    #[error("cannot write the downloaded program to {path}: {source}")]
    Write { path: PathBuf, source: io::Error },
}

/// The address of the Archestra that this program comes from. On a
/// computer with contexts: the one of the current context. Else the one
/// that `archestra install --url` saved, else the one of the MCP bridge,
/// else the one of the last connect. `None`: none is on this device.
pub fn archestra_url(home: &Path) -> Option<String> {
    if let Some(current) = contexts::stored_current_address(home) {
        return Some(current);
    }
    let saved = std::fs::read_to_string(layout::archestra_url_path(home))
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|url| !url.is_empty());
    saved
        .or_else(|| {
            Config::load(&layout::bridge_config_path(home))
                .ok()
                .flatten()
                .map(|config| config.control_plane.base_url)
        })
        .or_else(|| connect_config::base_url(home))
}

/// Saves the address of the Archestra that this program comes from.
pub fn save_archestra_url(home: &Path, url: &str) -> io::Result<()> {
    let path = layout::archestra_url_path(home);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, format!("{}\n", config::normalize_base_url(url)))
}

/// Asks Archestra which `archestra` program it serves for this computer. It
/// needs no sign-in. `None`: it serves none.
pub async fn served_program(
    http: &reqwest::Client,
    base_url: &str,
) -> Result<Option<ServedProgram>, ControlPlaneError> {
    control_plane::served_program_info(http, base_url, &program::target()).await
}

/// A program on this computer, as an update weighs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Own {
    /// `major.minor.patch`. `None`: the program does not say it, as one from
    /// before `--version`, which is older than every program that names one.
    pub version: Option<(u64, u64, u64)>,
    /// The SHA-256 of its file, in lower-case hex.
    pub sha256: String,
}

impl Own {
    /// The program that runs. `None`: its file cannot be read.
    pub fn this_program() -> Option<Self> {
        Some(Self {
            version: version_core(PROGRAM_VERSION),
            sha256: program::own_sha256()?.to_owned(),
        })
    }

    /// The program in `~/.archestra/bin`. `None`: there is none, or it did
    /// not say its version in time (it may be newer, so it is no reason to
    /// update; the next check asks again). Its version is that of this
    /// program when it is this program, else what it says for `--version`,
    /// asked once for each file that answered.
    pub fn installed(home: &Path) -> Option<Self> {
        Self::installed_within(home, crate::connect::install::VERSION_WAIT)
    }

    /// [`Own::installed`], with `wait` for the answer to `--version`.
    fn installed_within(home: &Path, wait: Duration) -> Option<Self> {
        use crate::connect::install::{Probe, probe_version_within};
        let path = layout::program_path(home);
        let sha256 = program::file_sha256(&path).ok()?;
        if program::own_sha256().is_some_and(|own| own.eq_ignore_ascii_case(&sha256)) {
            return Some(Self {
                version: version_core(PROGRAM_VERSION),
                sha256,
            });
        }
        type Asked = (String, Option<(u64, u64, u64)>);
        static ASKED: std::sync::Mutex<Option<Asked>> = std::sync::Mutex::new(None);
        let mut asked = ASKED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((asked_sha256, version)) = asked.as_ref()
            && *asked_sha256 == sha256
        {
            return Some(Self {
                version: *version,
                sha256,
            });
        }
        let version = match probe_version_within(&path, wait) {
            Probe::Named(version) => Some(version),
            // From before `--version`: older than every program that names
            // a version.
            Probe::Unnamed => None,
            // No answer: not remembered, and no update this time.
            Probe::Broken | Probe::Unknown => return None,
        };
        *asked = Some((sha256.clone(), version));
        Some(Self { version, sha256 })
    }
}

/// `major.minor.patch` of a version of the program, without a `v` before it
/// and without what follows a `-` or a `+`: a build of a developer
/// (`0.3.0-dev`) is of the version it is built from. `None`: no version.
pub fn version_core(text: &str) -> Option<(u64, u64, u64)> {
    let text = text.trim();
    let text = text.strip_prefix('v').unwrap_or(text);
    let core = text.split(['-', '+']).next()?;
    manifest::version(core)
}

/// The update that Archestra serves for `own`, by the rule of this module:
/// a newer version, or the same version with another SHA-256. `None`: the
/// same program, an older one, one whose version Archestra does not name,
/// no program for this computer, or `own` is not known.
pub fn update_of(served: Option<ServedProgram>, own: Option<&Own>) -> Option<Update> {
    let served = served?;
    let own = own?;
    if served.sha256.eq_ignore_ascii_case(&own.sha256) {
        return None;
    }
    let theirs = version_core(served.version.as_deref()?)?;
    // A program that names no version is from before `--version`: older.
    let not_older = own.version.is_none_or(|own| theirs >= own);
    not_older.then_some(Update {
        version: served.version,
        sha256: served.sha256,
        auto: served.auto_update,
    })
}

/// `archestra` in the background may run, and updates by itself: an update
/// from elsewhere leaves the install to it, as an install would stop it,
/// maybe in the middle of a tool call. Any doubt counts as running: a
/// status that cannot be read, or a lock of the MCP bridge that cannot be.
pub fn background_runs(home: &Path) -> bool {
    // Where the MCP bridge holds a lock of its own (Linux, Windows), a lock
    // that cannot be read counts too: the status reads it as not running.
    #[cfg(any(target_os = "linux", windows))]
    let lock_held = crate::agent::instance::any_running(home).unwrap_or(true);
    #[cfg(not(any(target_os = "linux", windows)))]
    let lock_held = false;
    archestra_url(home).is_some()
        && (lock_held
            || crate::agent::autostart::status_at(home).map_or(true, |status| status.running))
}

/// The downloaded program goes only forward: it says its own version, and
/// that version is not older than the installed program's. Archestra names
/// the version of its program apart from the file it serves, so the file
/// itself is asked. Why not, in words for a person.
pub fn goes_forward(home: &Path, downloaded: &Path) -> Result<(u64, u64, u64), String> {
    use crate::connect::install::{Probe, probe_version};
    // The installed program, asked itself: one that names no version is
    // from before `--version` (any download that names one is newer), one
    // that does not start is replaced, and one that did not answer in time
    // may be newer than the download, so the update waits.
    let target = layout::program_path(home);
    let own = program::own_sha256();
    let installed = if !target.is_file() {
        None
    } else if own.is_some_and(|own| {
        program::file_sha256(&target).is_ok_and(|installed| installed.eq_ignore_ascii_case(own))
    }) {
        version_core(PROGRAM_VERSION)
    } else {
        match probe_version(&target) {
            Probe::Named(version) => Some(version),
            Probe::Unnamed | Probe::Broken => None,
            Probe::Unknown => {
                return Err(
                    "the installed program did not say its version in time: try again".to_owned(),
                );
            }
        }
    };
    match probe_version(downloaded) {
        Probe::Named(theirs) if installed.is_none_or(|installed| theirs >= installed) => Ok(theirs),
        Probe::Named(_) => Err(
            "the downloaded program is older than the installed one: it is not installed"
                .to_owned(),
        ),
        Probe::Unknown => {
            Err("the downloaded program did not say its version in time: try again".to_owned())
        }
        Probe::Unnamed | Probe::Broken => {
            Err("the downloaded program does not say its version: it is not installed".to_owned())
        }
    }
}

/// One update at a time on this computer: the one that holds this lock
/// downloads the program and starts its install. The OS frees it when the
/// process ends, in any way.
#[derive(Debug)]
pub struct UpdateLock {
    _file: File,
}

/// This process holds [`UpdateLock`]: a step of the same update (the copy
/// of `archestra install`) does not wait for it.
static HELD_HERE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The open file of [`UpdateLock`] that this process holds (Unix), or -1. A
/// program that this process starts for the install gets it
/// ([`hand_the_lock`]): a lock of a file is held while any process has the
/// file open, so it never lapses between the two.
#[cfg(unix)]
static HELD_FD: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

/// Set with [`LOCK_HELD_VAR`] (Unix): the number of the open file of the
/// lock that the program got from the one that started it.
pub const LOCK_FD_VAR: &str = "ARCHESTRA_UPDATE_LOCK_FD";

impl Drop for UpdateLock {
    fn drop(&mut self) {
        HELD_HERE.store(false, std::sync::atomic::Ordering::SeqCst);
        #[cfg(unix)]
        HELD_FD.store(-1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Gives `command`, a program that installs itself for this process, the
/// lock of the update that this process holds: its process id
/// ([`LOCK_HELD_VAR`]), and on Unix the open file of the lock itself, so
/// the lock stays held, with no gap, also when this process ends first.
/// `installer`: the version of that program. Only one that knows
/// [`LOCK_FD_VAR`] ([`LOCK_FD_SINCE`]) gets the open file: an older one
/// would leave it open in the `archestra` it starts in the background, which
/// would hold the lock for good. An older one waits for nothing, as it
/// knows no lock: this process holds it until that program ends.
pub fn hand_the_lock(command: &mut Command, installer: Option<(u64, u64, u64)>) {
    command.env(LOCK_HELD_VAR, lock_held_here());
    #[cfg(unix)]
    {
        let fd = HELD_FD.load(std::sync::atomic::Ordering::SeqCst);
        if fd >= 0 && installer.is_some_and(|version| version >= LOCK_FD_SINCE) {
            hand_open_lock(command, fd);
        }
    }
    #[cfg(not(unix))]
    let _ = installer;
}

/// The first version of the program that takes the open file of the lock
/// ([`LOCK_FD_VAR`]) and keeps it from the programs it starts.
pub const LOCK_FD_SINCE: (u64, u64, u64) = (0, 5, 0);

/// Gives `command` the open file `fd` of the lock (Unix): it stays open in
/// that program, and the program knows its number ([`LOCK_FD_VAR`]).
#[cfg(unix)]
fn hand_open_lock(command: &mut Command, fd: i32) {
    use std::os::unix::process::CommandExt;
    command.env(LOCK_FD_VAR, fd.to_string());
    // SAFETY: fcntl is safe to call between fork and exec, and the file
    // stays open in this process until the spawn returns.
    unsafe {
        command.pre_exec(move || {
            let open = std::os::fd::BorrowedFd::borrow_raw(fd);
            rustix::io::fcntl_setfd(open, rustix::io::FdFlags::empty()).map_err(io::Error::from)
        });
    }
}

/// The open file of the lock that the program that started this one gave
/// it ([`hand_the_lock`]), when it is the file of the lock: this process
/// holds the lock with it, and no program it starts gets it.
#[cfg(unix)]
fn handed_lock(home: &Path) -> bool {
    std::env::var(LOCK_FD_VAR).is_ok_and(|fd| handed_lock_numbered(home, &fd))
}

/// [`handed_lock`] for the number `fd` as the environment says it.
#[cfg(unix)]
fn handed_lock_numbered(home: &Path, fd: &str) -> bool {
    use std::os::fd::{FromRawFd, IntoRawFd};
    let Some(fd) = fd.trim().parse::<i32>().ok().filter(|fd| *fd > 2) else {
        return false;
    };
    // The number comes from the environment: it may name no open file, or
    // one that something here owns. The OS is asked for a copy of it, with
    // no claim on it: a number that names nothing gives no copy.
    // SAFETY: fcntl only asks the OS; the call claims nothing of `fd`.
    let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
    if copy < 0 {
        return false;
    }
    // SAFETY: `copy` is a new file of this process that nothing else owns.
    let file = unsafe { File::from_raw_fd(copy) };
    if !is_at(&file, &lock_path(home)) {
        // Not the file of the lock: only the copy goes.
        return false;
    }
    // The copy shares the lock with the number it came from. That one goes:
    // it is open for the programs this one starts.
    // SAFETY: it is the file of the lock that the starter handed on for
    // this, and nothing in this process owns it.
    unsafe { libc::close(fd) };
    // Held until this process ends.
    let held = file.into_raw_fd();
    HELD_FD.store(held, std::sync::atomic::Ordering::SeqCst);
    HELD_HERE.store(true, std::sync::atomic::Ordering::SeqCst);
    true
}

impl UpdateLock {
    /// Takes the lock. `None`: another update is in work.
    pub fn try_acquire(home: &Path) -> io::Result<Option<Self>> {
        let path = lock_path(home);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // `archestra uninstall` deletes the file while it holds the lock. A
        // process that opened the file before that, and locks it after,
        // holds a file that no longer has the name: it opens the file at
        // the name again, so two processes never hold two files.
        for _ in 0..3 {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)?;
            match file.try_lock() {
                Ok(()) if is_at(&file, &path) => {
                    HELD_HERE.store(true, std::sync::atomic::Ordering::SeqCst);
                    #[cfg(unix)]
                    HELD_FD.store(
                        std::os::fd::AsRawFd::as_raw_fd(&file),
                        std::sync::atomic::Ordering::SeqCst,
                    );
                    return Ok(Some(Self { _file: file }));
                }
                Ok(()) => continue,
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        Ok(None)
    }

    /// Takes the lock for the install of a downloaded program, which may
    /// have stopped the `archestra` in the background that held it (the
    /// install on Windows stops it before the copy). It waits for the
    /// lock at most `wait`. `Ok(None)`: `archestra update` or a connect
    /// started this install and holds the lock for it ([`LOCK_HELD_VAR`]),
    /// or this process holds it already. When the process that holds it
    /// for this install ends first, the install takes the lock over, or
    /// stops at once if another process took it meanwhile
    /// ([`follow_the_holder`]).
    /// `Err`: another update holds it still, or it cannot be taken: the
    /// install does not go on, so two installs never overlap.
    pub fn for_install(home: &Path, wait: Duration) -> Result<Option<Self>, String> {
        Self::for_install_held_by(home, wait, lock_holder())
    }

    /// [`Self::for_install`], with `holder` the process that holds the lock
    /// for this install.
    fn for_install_held_by(
        home: &Path,
        wait: Duration,
        holder: Option<u32>,
    ) -> Result<Option<Self>, String> {
        if HELD_HERE.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(None);
        }
        // The open file of the lock came with this program: it holds the
        // lock with it, whatever becomes of the process that started it.
        #[cfg(unix)]
        if holder.is_some() && handed_lock(home) {
            return Ok(None);
        }
        // A holder that has ended holds nothing: the install takes the
        // lock as any other.
        if let Some(holder) = holder {
            if crate::connect::files::is_running(holder) {
                follow_the_holder(home.to_owned(), holder);
                return Ok(None);
            }
            // The holder ended after this install began to follow it: the
            // install takes the lock over as its watcher does, in one step.
            if FOLLOWING.load(std::sync::atomic::Ordering::SeqCst) {
                return if take_over(home) {
                    Ok(None)
                } else {
                    Err("another update of the program took the lock".to_owned())
                };
            }
        }
        let deadline = std::time::Instant::now() + wait;
        loop {
            match Self::try_acquire(home) {
                Ok(Some(lock)) => return Ok(Some(lock)),
                Ok(None) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                Ok(None) => return Err("another update of the program is in work".to_owned()),
                Err(error) => return Err(format!("cannot take the lock of the update: {error}")),
            }
        }
    }
}

/// `file` is the file at `path` still: the name was not deleted, or given
/// to another file, since `file` was opened.
#[cfg(unix)]
fn is_at(file: &File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (file.metadata(), std::fs::metadata(path)) {
        (Ok(open), Ok(named)) => open.dev() == named.dev() && open.ino() == named.ino(),
        _ => false,
    }
}

/// `file` is the file at `path` still: the name was not deleted, or given
/// to another file, since `file` was opened.
#[cfg(windows)]
fn is_at(file: &File, path: &Path) -> bool {
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    fn id(file: &File) -> Option<(u32, u32, u32)> {
        // SAFETY: an all-zero value is a valid one of this plain struct.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the handle is open for as long as `file` lives, and
        // `info` is a valid place for the answer.
        let answered = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } != 0;
        answered.then_some((
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ))
    }
    let Ok(named) = File::open(path) else {
        return false;
    };
    matches!((id(file), id(&named)), (Some(open), Some(named)) if open == named)
}

/// Set by `archestra update` and a connect for the downloaded program they
/// start, to their process id: that process holds [`UpdateLock`] until the
/// program ends, so the install does not wait for it.
pub const LOCK_HELD_VAR: &str = "ARCHESTRA_UPDATE_LOCK_HELD";

/// The program `child`, which installs itself for this process under the
/// lock of the update that this process holds, ends with this process
/// (Windows): a lock there belongs to its process, so the install never
/// goes on without it. The programs that the install starts are not in
/// the job: `archestra` in the background lives on. Held for the wait.
#[cfg(windows)]
pub fn end_with_this_process(
    child: &std::process::Child,
) -> Option<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::AsRawHandle;
    crate::bridge::process_tree::program_only_job(child.as_raw_handle())
        .map_err(|error| warn!(%error, "the install does not end with this process"))
        .ok()
}

/// On Unix the install holds the open file of the lock itself
/// ([`hand_the_lock`]).
#[cfg(not(windows))]
pub fn end_with_this_process(_child: &std::process::Child) -> Option<std::convert::Infallible> {
    None
}

/// The value of [`LOCK_HELD_VAR`] for a program that this process starts.
pub fn lock_held_here() -> String {
    std::process::id().to_string()
}

/// The process that holds [`UpdateLock`] for this one ([`LOCK_HELD_VAR`]).
fn lock_holder() -> Option<u32> {
    std::env::var(LOCK_HELD_VAR).ok()?.trim().parse().ok()
}

/// Watches the process that holds [`UpdateLock`] for this install, where
/// the install did not get the open file of the lock: on Windows, where a
/// lock belongs to the process that took it (on Unix the install holds
/// that file, [`handed_lock`]). Once the holder ended (killed, say), the OS
/// has let go of its lock: the install takes the lock over and holds it
/// until it ends, or, when another process took it first, stops at once,
/// so two installs never overlap.
fn follow_the_holder(home: PathBuf, holder: u32) {
    // One watcher for the process: a second one would take the lock of the
    // first for another update's, and stop the install.
    if FOLLOWING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        while crate::connect::files::is_running(holder) {
            std::thread::sleep(Duration::from_millis(50));
        }
        if !take_over(&home) {
            warn!(
                "the process that held the lock of the update ended, and another took it: the install stops"
            );
            std::process::exit(1);
        }
    });
}

/// This process follows the process that holds the lock for its install
/// ([`follow_the_holder`]).
static FOLLOWING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Takes [`UpdateLock`] over for the rest of this process, once the process
/// that held it for this install ended. One step for the watcher and for a
/// later look of the same install ([`UpdateLock::for_install`]): the one
/// that comes second finds the lock held here, and is not taken for another
/// update. `false`: another process took it.
fn take_over(home: &Path) -> bool {
    static TAKING_OVER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = TAKING_OVER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if HELD_HERE.load(std::sync::atomic::Ordering::SeqCst) {
        return true;
    }
    match UpdateLock::try_acquire(home) {
        // Held until this process ends.
        Ok(Some(lock)) => {
            std::mem::forget(lock);
            true
        }
        _ => false,
    }
}

/// The exit code of `archestra update` when another update is in work: that
/// one installs the program, so the tray icon says nothing of this one.
pub const BUSY_EXIT_CODE: u8 = 3;

/// The file of [`UpdateLock`]. `archestra uninstall` deletes it.
pub fn lock_path(home: &Path) -> PathBuf {
    layout::archestra_dir(home).join("update.lock")
}

/// The arguments that make a downloaded program install itself.
pub fn install_arguments() -> Vec<OsString> {
    vec![OsString::from("install")]
}

/// Where a program that this process downloads waits until it installs
/// itself: a file of this process (`archestra-update-<pid>`), so another
/// update never writes over or removes the file an install runs from.
pub fn downloaded_program_path(home: &Path) -> PathBuf {
    layout::bin_dir(home).join(format!(
        "{DOWNLOADED_PREFIX}{}{}",
        std::process::id(),
        std::env::consts::EXE_SUFFIX
    ))
}

/// The start of the name of a downloaded program, in `~/.archestra/bin`.
const DOWNLOADED_PREFIX: &str = "archestra-update-";

/// Removes the downloaded programs that an install left: those older than
/// the time an install may take ([`INSTALL_TIMEOUT`]), which no install
/// runs from any more, and the name of before (`archestra-update`). Best
/// effort: a file that still runs on Windows stays for the next start.
pub fn remove_stale_downloads(home: &Path) {
    let Ok(entries) = std::fs::read_dir(layout::bin_dir(home)) else {
        return;
    };
    let earlier = format!("archestra-update{}", std::env::consts::EXE_SUFFIX);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let downloaded = is_download_name(&name) || name == earlier;
        let stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|age| age >= INSTALL_TIMEOUT);
        if downloaded && (stale || name == earlier) && !is_this_program(&entry.path()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The name of a program that an update downloaded: `archestra-update-`,
/// the id of its process, and the suffix of a program of this system. No
/// other file of the folder is one.
fn is_download_name(name: &str) -> bool {
    name.strip_prefix(DOWNLOADED_PREFIX)
        .and_then(|rest| rest.strip_suffix(std::env::consts::EXE_SUFFIX))
        .is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Removes every program that updates downloaded and the name of before,
/// whatever their age: `archestra uninstall` takes the program away.
pub fn remove_all_downloads(home: &Path) {
    let Ok(entries) = std::fs::read_dir(layout::bin_dir(home)) else {
        return;
    };
    let earlier = format!("archestra-update{}", std::env::consts::EXE_SUFFIX);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if (is_download_name(&name) || name == earlier) && !is_this_program(&entry.path()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// `path` is the file of this program: the downloaded program runs this code
/// too, while it installs itself.
fn is_this_program(path: &Path) -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|current| std::fs::canonicalize(current).ok())
        .zip(std::fs::canonicalize(path).ok())
        .is_some_and(|(current, downloaded)| current == downloaded)
}

/// Downloads the program that Archestra serves for this computer and checks
/// that its SHA-256 is `expected_sha256`. Only then it writes the file, in
/// one step, and returns where it is.
pub async fn download_verified(
    http: &reqwest::Client,
    base_url: &str,
    expected_sha256: &str,
    home: &Path,
) -> Result<PathBuf, UpdateError> {
    let bytes = control_plane::download_program(http, base_url, &program::target()).await?;
    let actual = program::sha256_hex(&bytes);
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err(UpdateError::WrongChecksum {
            expected: expected_sha256.to_owned(),
            actual,
        });
    }
    let path = downloaded_program_path(home);
    files::replace_file(&path, |temporary| {
        std::fs::write(temporary, &bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(temporary, std::fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    })
    .map_err(|source| UpdateError::Write {
        path: path.clone(),
        source,
    })?;
    Ok(path)
}

/// Removes a downloaded program that installed itself already. Best effort:
/// on Windows it can still run for a moment, and the next start removes it.
pub fn remove_downloaded_program(home: &Path) {
    let path = downloaded_program_path(home);
    if !is_this_program(&path) {
        let _ = std::fs::remove_file(path);
    }
}

/// The last program that `archestra` in the background tried to install by
/// itself, as `<SHA-256> <number of tries>`; the time of the file is the
/// time of the last try. A program that Archestra still serves is tried
/// again on the schedule of [`RETRY_WAITS`]: without the record, a program
/// that cannot install itself would be started again at each check.
pub fn tried_path(home: &Path) -> PathBuf {
    layout::archestra_dir(home).join("update-tried")
}

/// How many times this program was tried. A file with the SHA-256 only is
/// one try.
fn tries_of(home: &Path, sha256: &str) -> u32 {
    let Ok(text) = std::fs::read_to_string(tried_path(home)) else {
        return 0;
    };
    let mut words = text.split_whitespace();
    match words.next() {
        Some(tried) if tried.eq_ignore_ascii_case(sha256) => words
            .next()
            .and_then(|tries| tries.parse().ok())
            .unwrap_or(1),
        _ => 0,
    }
}

/// `archestra` in the background may try this program now: never tried,
/// or the wait after its last try ([`RETRY_WAITS`]) is over.
fn try_due(home: &Path, sha256: &str, waits: &[Duration]) -> bool {
    let tries = tries_of(home, sha256);
    let elapsed = std::fs::metadata(tried_path(home))
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|at| std::time::SystemTime::now().duration_since(at).ok());
    retry_due(tries, elapsed, waits)
}

fn record_try(home: &Path, sha256: &str) -> io::Result<()> {
    let tries = tries_of(home, sha256).saturating_add(1);
    let path = tried_path(home);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, format!("{sha256} {tries}\n"))
}

/// The automatic update of `archestra` in the background.
#[derive(Debug, Clone)]
pub struct AutoUpdate {
    /// The home folder: the program is downloaded to its `.archestra/bin`,
    /// and the address of Archestra is read from it.
    pub home: PathBuf,
    /// Starts the downloaded program, which installs itself and starts
    /// `archestra` in the background again. The process that calls it ends
    /// soon after.
    pub install: fn(&Path) -> io::Result<()>,
    /// The time between two checks, before the jitter: [`CHECK_INTERVAL`];
    /// tests use a short one.
    pub interval: Duration,
    /// The waits before the next try of a program that did not install:
    /// [`RETRY_WAITS`]; tests use short ones.
    pub retry_waits: &'static [Duration],
}

/// A wait of about `wait`: from 75% to 125% of it, by `chance` (from 0 to
/// 1, a new one for each wait). The programs of many computers ask one
/// Archestra, and they start together, at the start of a work day or when
/// the Archestra answers again after a restart. With one fixed wait they
/// would all ask in the same second. With this one they are spread over the
/// wait after a few of them, and stay so.
pub fn jittered(wait: Duration, chance: f64) -> Duration {
    wait.mul_f64(1.0 - CHECK_JITTER + 2.0 * CHECK_JITTER * chance.clamp(0.0, 1.0))
}

/// Checks for a new program now and then about each `interval`, and installs it
/// when Archestra allows it. It does not return. With no `auto_update` it
/// does nothing. `busy`: the counts of the work that an install would cut
/// off, as the tool calls of the MCP bridge that are in work and an apply
/// of a Nocturne proposal. An update waits until all are zero, before its
/// download and again before its install.
pub async fn auto_update_loop(auto_update: Option<&AutoUpdate>, busy: &[&AtomicUsize]) {
    let Some(auto_update) = auto_update else {
        return std::future::pending().await;
    };
    let home = auto_update.home.as_path();
    loop {
        match check(home).await {
            Ok(Some((base_url, update))) => {
                // A program that did not install is tried again on the
                // schedule, in this run: no new start is needed.
                let wanted = update.auto && try_due(home, &update.sha256, auto_update.retry_waits);
                if wanted {
                    wait_until_idle(busy).await;
                    match UpdateLock::try_acquire(home) {
                        // The tray icon or `archestra update` updates now.
                        Ok(None) => info!("another update is in work"),
                        Err(error) => warn!(%error, "cannot take the lock of the update"),
                        // The wait for tool calls may have been long: the
                        // current context may be another one now, or no
                        // longer chosen. The next check looks again.
                        Ok(Some(_)) if !still_the_source(home, &base_url) => {
                            info!("the Archestra of the update changed meanwhile");
                        }
                        // A download that fails is tried again at the next
                        // check: it is not a try of the program.
                        Ok(Some(lock)) => match download(home, &base_url, &update).await {
                            // The download may have been long: the person
                            // may have left that Archestra meanwhile.
                            Ok(_) if !still_the_source(home, &base_url) => {
                                remove_downloaded_program(home);
                                info!("the Archestra of the update changed during the download");
                            }
                            Ok(downloaded) => {
                                // Work that started during the download
                                // ends first, as the install stops this
                                // process. A short wait: the lock of the
                                // update is held.
                                wait_until_idle_for(busy, IDLE_WAIT_BEFORE_INSTALL).await;
                                if !still_the_source(home, &base_url) {
                                    remove_downloaded_program(home);
                                    info!("the Archestra of the update changed before the install");
                                } else if let Err(error) =
                                    install(auto_update, &update, &downloaded)
                                {
                                    // Its install did not start: no one
                                    // runs from the download, so it goes.
                                    remove_downloaded_program(home);
                                    warn!(%error, "the update of the program failed");
                                } else {
                                    // The install takes the lock over
                                    // (`archestra install` holds it until
                                    // it ends): let go of it now.
                                    drop(lock);
                                    info!(
                                        version = update.version.as_deref().unwrap_or("unknown"),
                                        "the new program installs itself; this archestra ends soon"
                                    );
                                }
                            }
                            Err(error) => warn!(%error, "the update of the program failed"),
                        },
                    }
                }
            }
            Ok(None) => {}
            Err(error) => warn!(%error, "cannot ask Archestra for its program"),
        }
        tokio::time::sleep(jittered(auto_update.interval, fastrand::f64())).await;
    }
}

/// Asks Archestra for its program. `None`: no update, or no address of
/// Archestra on this device.
async fn check(home: &Path) -> Result<Option<(String, Update)>, AutoUpdateError> {
    let Some(base_url) = archestra_url(home) else {
        return Ok(None);
    };
    // Only from an Archestra that the person chose: a link can make an
    // unknown deployment the current one.
    if !trusted_source(home, &base_url) {
        return Ok(None);
    }
    let http = control_plane::http_client().map_err(AutoUpdateError::HttpClient)?;
    let served = served_program(&http, &base_url)
        .await
        .map_err(AutoUpdateError::Ask)?;
    Ok(update_of(served, Own::this_program().as_ref()).map(|update| (base_url, update)))
}

/// An update that no person asked for (of the tray icon, of `archestra` in
/// the background) comes only from an Archestra that the person chose: the one this program was installed from
/// (`~/.archestra/url`, which `archestra install --url`, the setup of a
/// download from the context file beside it, and the MCP bridge of a
/// connected deployment write, and a link never does), or the connected
/// deployment of a computer linked to it (its sign-in was approved in the
/// browser). An approval that the deployment itself reports is no consent
/// of this computer: a receipt does not count.
/// The update runs with that address, so the program comes from the
/// Archestra that was checked.
pub fn trusted_source(home: &Path, base_url: &str) -> bool {
    // Compared by origin, as the contexts store their addresses: the same
    // deployment written another way (`https://Example.com:443/`) is the same.
    let same = |url: &str| origin_of(url) == origin_of(base_url);
    let installed_from = std::fs::read_to_string(crate::layout::archestra_url_path(home))
        .is_ok_and(|saved| !saved.trim().is_empty() && same(saved.trim()));
    installed_from
        || crate::contexts::load(home)
            .ready()
            .ok()
            .and_then(|contexts| contexts.connected().cloned())
            .is_some_and(|context| context.is_linked(home) && same(&context.base_url))
}

async fn wait_until_idle(busy: &[&AtomicUsize]) {
    wait_until_idle_for(busy, IDLE_WAIT_MAX).await;
}

/// Waits until no count of `busy` is above zero, for `longest` at most.
async fn wait_until_idle_for(busy: &[&AtomicUsize], longest: Duration) {
    let deadline = tokio::time::Instant::now() + longest;
    while busy.iter().any(|count| count.load(Ordering::Relaxed) > 0)
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(IDLE_CHECK_INTERVAL).await;
    }
}

#[derive(Debug, thiserror::Error)]
enum AutoUpdateError {
    #[error(transparent)]
    Update(#[from] UpdateError),
    #[error("cannot make the HTTP client: {0}")]
    HttpClient(#[source] ControlPlaneError),
    #[error("{0}")]
    Ask(#[source] ControlPlaneError),
    #[error("cannot write {path}: {source}")]
    RecordTry { path: PathBuf, source: io::Error },
    #[error("cannot start the downloaded program {path}: {source}")]
    Start { path: PathBuf, source: io::Error },
}

/// `base_url` is still the Archestra that the program updates from, and a
/// chosen one.
fn still_the_source(home: &Path, base_url: &str) -> bool {
    archestra_url(home).is_some_and(|now| origin_of(&now) == origin_of(base_url))
        && trusted_source(home, base_url)
}

/// Downloads the program from `base_url`, the Archestra that the check
/// asked: the current context may have changed since.
async fn download(
    home: &Path,
    base_url: &str,
    update: &Update,
) -> Result<PathBuf, AutoUpdateError> {
    let http = control_plane::http_client().map_err(AutoUpdateError::HttpClient)?;
    Ok(download_verified(&http, base_url, &update.sha256, home).await?)
}

/// Records the try, then starts the downloaded program. The try is recorded
/// first: the start of the program can end this process at once.
fn install(
    auto_update: &AutoUpdate,
    update: &Update,
    downloaded: &Path,
) -> Result<(), AutoUpdateError> {
    let home = auto_update.home.as_path();
    record_try(home, &update.sha256).map_err(|source| AutoUpdateError::RecordTry {
        path: tried_path(home),
        source,
    })?;
    (auto_update.install)(downloaded).map_err(|source| AutoUpdateError::Start {
        path: downloaded.to_owned(),
        source,
    })
}

#[derive(Debug, thiserror::Error)]
pub enum UpdateCommandError {
    #[error("cannot find the home folder")]
    NoHome,
    /// `--context` names no context of this computer.
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error(
        "this device does not know its Archestra; run the install command from Archestra, or `archestra install --url <address of Archestra>`"
    )]
    NotSetUp,
    #[error("cannot start the runtime: {0}")]
    Runtime(#[source] io::Error),
    #[error("cannot ask Archestra for its program: {0}")]
    Ask(#[source] ControlPlaneError),
    #[error(transparent)]
    Update(#[from] UpdateError),
    #[error("cannot start the downloaded program {path}: {source}")]
    Start { path: PathBuf, source: io::Error },
    #[error(
        "the downloaded program did not install itself ({0}); the program on this device did not change"
    )]
    Install(std::process::ExitStatus),
    /// The downloaded program put itself in place, and failed after that:
    /// at the start of `archestra` in the background.
    #[error(
        "the new program is installed, but it did not start archestra in the background again ({0}); run `archestra install` to start it"
    )]
    NotStartedAgain(std::process::ExitStatus),
    /// The downloaded program kept the installed one, which may be newer:
    /// nothing changed.
    #[error(
        "the installed program stayed in place: it may be newer than the downloaded one (it did not say its version in time); the next check tries again"
    )]
    Kept,
    /// The downloaded program did not end in time, and was stopped.
    /// The downloaded program is older than the installed one, or does
    /// not say its version.
    #[error("{0}")]
    NotForward(String),
    #[error(
        "the downloaded program did not finish installing itself within {} minutes and was stopped; the next check tries again",
        .0.as_secs() / 60
    )]
    InstallTimedOut(Duration),
    #[error(
        "another update of the program is in work on this device; it installs the same program, so there is nothing to do"
    )]
    Busy,
    #[error("cannot take the lock of the update: {0}")]
    Lock(#[source] io::Error),
}

impl UpdateCommandError {
    /// The exit code: 2 when the command line names no Archestra this
    /// program knows, [`BUSY_EXIT_CODE`] when another update is in work.
    pub fn exit_code(&self) -> ExitCode {
        match self {
            Self::Context(error) => ExitCode::from(error.exit().code()),
            Self::Busy => ExitCode::from(BUSY_EXIT_CODE),
            _ => ExitCode::FAILURE,
        }
    }
}

/// Runs `archestra update`: brings the program on this computer to the one
/// that its Archestra serves, at once. It also installs a program that
/// `archestra` in the background gave up on. A program that is up to date
/// is a success.
pub fn run(args: &UpdateArgs) -> Result<ExitCode, UpdateCommandError> {
    let report = Report::new(args.events);
    let ran = run_with(args, &report);
    if let Err(error) = &ran {
        report.failed(error);
    }
    // The same code as the exit of the process: [`BUSY_EXIT_CODE`] when
    // another update is in work.
    report.end(match &ran {
        // `archestra` in the background installs it (`--auto`).
        Ok(code) if *code == ExitCode::from(BUSY_EXIT_CODE) => BUSY_EXIT_CODE,
        Ok(_) => 0,
        Err(UpdateCommandError::Busy) => BUSY_EXIT_CODE,
        Err(_) => 1,
    });
    ran
}

fn run_with(args: &UpdateArgs, report: &Report) -> Result<ExitCode, UpdateCommandError> {
    let home = std::env::home_dir().ok_or(UpdateCommandError::NoHome)?;
    report.working(Step::Check);
    let base_url = asked(&home, args)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(UpdateCommandError::Runtime)?;
    let http = control_plane::http_client().map_err(UpdateError::Download)?;

    let served = runtime
        .block_on(served_program(&http, &base_url))
        .map_err(UpdateCommandError::Ask)?;
    // The program in `~/.archestra/bin/` is the one that runs in the
    // background, also when this command runs from another copy.
    let installed = Own::installed(&home);
    let present = layout::program_path(&home).is_file();
    // An automatic update comes only from an Archestra that the person
    // chose, as the tray icon and `archestra` in the background ask.
    let chosen = !args.auto || still_the_source(&home, &base_url);
    let allowed =
        chosen && (!args.auto || served.as_ref().is_some_and(|served| served.auto_update));
    let nothing = if !chosen {
        "This computer does not update by itself from this Archestra: nothing to update. Run archestra update to update now."
    } else if allowed {
        nothing_to_update(served.as_ref(), installed.as_ref(), present)
    } else {
        "Archestra does not allow automatic updates: nothing to update. Run archestra update to update now."
    };
    let update = update_of(served, installed.as_ref()).filter(|_| allowed);
    report.done(Step::Check);
    report.found(update.as_ref());
    let Some(update) = update else {
        report.say(nothing);
        return Ok(ExitCode::SUCCESS);
    };
    if args.check {
        report.say(&available_message(&update));
        return Ok(ExitCode::SUCCESS);
    }

    // Held until the downloaded program installed itself.
    let _lock = UpdateLock::try_acquire(&home)
        .map_err(UpdateCommandError::Lock)?
        .ok_or(UpdateCommandError::Busy)?;
    // A setup may have installed another program before the lock was
    // taken: still an update of the one in place now? Only forward.
    let now_installed = Own::installed(&home);
    let served_now = ServedProgram {
        version: update.version.clone(),
        sha256: update.sha256.clone(),
        auto_update: true,
    };
    if update_of(Some(served_now.clone()), now_installed.as_ref()).is_none() {
        report.say(nothing_to_update(
            Some(&served_now),
            now_installed.as_ref(),
            present,
        ));
        return Ok(ExitCode::SUCCESS);
    }
    report.working(Step::Download);
    report.say(&downloading_message(&update));
    let downloaded =
        runtime.block_on(download_verified(&http, &base_url, &update.sha256, &home))?;
    report.done(Step::Download);
    // An automatic update asks again after the download, which may have been
    // long: the person may have left that Archestra meanwhile.
    if args.auto && !still_the_source(&home, &base_url) {
        remove_downloaded_program(&home);
        report.say(
            "This computer no longer updates by itself from this Archestra: nothing was installed.",
        );
        return Ok(ExitCode::SUCCESS);
    }
    // `archestra` in the background may have started during the download:
    // it installs the program itself, once no tool call runs.
    if args.auto && background_runs(&home) {
        remove_downloaded_program(&home);
        report.say("archestra in the background installs the update itself.");
        return Ok(ExitCode::from(BUSY_EXIT_CODE));
    }
    report.working(Step::Install);
    let installer = match goes_forward(&home, &downloaded) {
        Ok(version) => version,
        Err(reason) => {
            remove_downloaded_program(&home);
            return Err(UpdateCommandError::NotForward(reason));
        }
    };
    let mut command = Command::new(&downloaded);
    command.args(install_arguments());
    // This run holds the lock until the program ends: the install does not
    // wait for it.
    hand_the_lock(&mut command, Some(installer));
    crate::bridge::process_tree::share_console(&mut command);
    if args.events {
        // Stdout is the events: what the program that installs itself
        // prints goes to the error stream, as lines for a person.
        command.stdout(io::stderr());
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(source) => {
            // The download goes too: each try has a file of its own.
            remove_downloaded_program(&home);
            return Err(UpdateCommandError::Start {
                path: downloaded.clone(),
                source,
            });
        }
    };
    let _ends_with_this = end_with_this_process(&child);
    let status = wait_at_most(child, INSTALL_TIMEOUT);
    remove_downloaded_program(&home);
    let Some(status) = status else {
        return Err(UpdateCommandError::InstallTimedOut(INSTALL_TIMEOUT));
    };
    if !status.success() {
        // `archestra install` copies the program first, then starts
        // `archestra` in the background from it: a failure of the start
        // leaves the new program in place.
        return Err(if installed_is(&home, &update.sha256) {
            UpdateCommandError::NotStartedAgain(status)
        } else {
            UpdateCommandError::Install(status)
        });
    }
    // A setup keeps an installed program that may be newer (one that did
    // not say its version in time): the downloaded one then never took its
    // place, though its run went well.
    if !installed_is(&home, &update.sha256) {
        return Err(UpdateCommandError::Kept);
    }
    report.done(Step::Install);
    report.say(&updated_message(&update));
    Ok(ExitCode::SUCCESS)
}

/// The address of the Archestra that the update asks: `--url`, else the
/// context of `--context` or `--host`, else the Archestra that this program
/// comes from ([`archestra_url`]).
fn asked(home: &Path, args: &UpdateArgs) -> Result<String, UpdateCommandError> {
    if let Some(url) = &args.url {
        return Ok(origin_of(url));
    }
    if args.context.is_some() || args.host.is_some() {
        let named = contexts::Named::new(args.context.as_deref(), args.host.as_deref());
        return Ok(contexts::context_of_run(home, named)?.base_url);
    }
    archestra_url(home).ok_or(UpdateCommandError::NotSetUp)
}

/// Waits for `child` to end, at most `limit`. `None`: it did not, or its
/// end cannot be known; it is stopped then, so a hung install never holds
/// the lock of the update.
pub(crate) fn wait_at_most(
    mut child: std::process::Child,
    limit: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = std::time::Instant::now() + limit;
    // Short waits first: most tools end in milliseconds, and the menu of the
    // tray icon waits for some of them.
    let mut pause = Duration::from_millis(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(100));
            }
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The program in `~/.archestra/bin` is the one of this SHA-256.
fn installed_is(home: &Path, sha256: &str) -> bool {
    crate::program::file_sha256(&layout::program_path(home))
        .is_ok_and(|installed| installed.eq_ignore_ascii_case(sha256))
}

/// Why [`update_of`] found no update, in the words `archestra update` says:
/// each case its own, so the message never claims more than it knows. An
/// Archestra from before the program route (1.6.0-rc.1) names no program.
/// `present`: there is a program file in `~/.archestra/bin`, also when it
/// did not say its version ([`Own::installed`] is `None` then).
fn nothing_to_update(
    served: Option<&ServedProgram>,
    installed: Option<&Own>,
    present: bool,
) -> &'static str {
    let Some(served) = served else {
        return "Archestra names no program for this device: nothing to update.";
    };
    let Some(installed) = installed else {
        if present {
            return "The program on this device did not say its version in time, so it may be newer than the one that Archestra serves: nothing to update now. The next check asks again.";
        }
        return "The program is not in ~/.archestra/bin: nothing to update.";
    };
    if served.sha256.eq_ignore_ascii_case(&installed.sha256) {
        return "The program on this device is the one that Archestra serves: nothing to update.";
    }
    match (
        served.version.as_deref().and_then(version_core),
        installed.version,
    ) {
        (None, _) => {
            "Archestra serves another program and names no version for it, and only a newer version is installed: nothing to update."
        }
        (Some(theirs), Some(own)) if theirs < own => {
            "The program on this device is newer than the one that Archestra serves, and works with it: nothing to update."
        }
        _ => "The program on this device is the one that Archestra serves: nothing to update.",
    }
}

fn available_message(update: &Update) -> String {
    match &update.version {
        Some(version) => {
            format!("Archestra serves version {version}. Run `archestra update` to install it.")
        }
        None => "Archestra serves another program than the one on this device. Run `archestra update` to install it.".to_owned(),
    }
}

fn downloading_message(update: &Update) -> String {
    match &update.version {
        Some(version) => format!("Downloading version {version} from Archestra..."),
        None => "Downloading the program from Archestra...".to_owned(),
    }
}

fn updated_message(update: &Update) -> String {
    match &update.version {
        Some(version) => format!("Updated the program to version {version}."),
        None => "Updated the program.".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn served(sha256: &str, auto_update: bool) -> ServedProgram {
        served_as(Some("0.2.0"), sha256, auto_update)
    }

    fn served_as(version: Option<&str>, sha256: &str, auto_update: bool) -> ServedProgram {
        ServedProgram {
            version: version.map(str::to_owned),
            sha256: sha256.to_owned(),
            auto_update,
        }
    }

    fn own(version: Option<&str>, sha256: &str) -> Own {
        Own {
            version: version.and_then(version_core),
            sha256: sha256.to_owned(),
        }
    }

    /// The version that Archestra serves, as an update of `own`: its
    /// version, or `None` for no update.
    fn update_to(theirs: Option<&str>, own_version: Option<&str>) -> Option<Option<String>> {
        update_of(
            Some(served_as(theirs, "bb", true)),
            Some(&own(own_version, "aa")),
        )
        .map(|update| update.version)
    }

    #[test]
    fn another_checksum_of_the_same_version_is_an_update_and_the_same_one_is_not() {
        assert_eq!(
            update_of(Some(served("bb", true)), Some(&own(Some("0.2.0"), "aa"))),
            Some(Update {
                version: Some("0.2.0".to_owned()),
                sha256: "bb".to_owned(),
                auto: true,
            })
        );
        assert_eq!(
            update_of(Some(served("AA", true)), Some(&own(Some("0.2.0"), "aa"))),
            None
        );
        // Archestra has no program for this computer, or the program on
        // this computer is not known: no update.
        assert_eq!(update_of(None, Some(&own(Some("0.2.0"), "aa"))), None);
        assert_eq!(update_of(Some(served("bb", true)), None), None);
        // Archestra does not let the program update itself: the update is
        // still found.
        assert_eq!(
            update_of(Some(served("bb", false)), Some(&own(Some("0.2.0"), "aa")))
                .map(|update| update.auto),
            Some(false)
        );
    }

    #[test]
    fn the_program_only_moves_forward() {
        let to = |version: &str| Some(Some(version.to_owned()));
        // A newer version, by each part of it, and with numbers past 9.
        assert_eq!(update_to(Some("0.2.1"), Some("0.2.0")), to("0.2.1"));
        assert_eq!(update_to(Some("0.3.0"), Some("0.2.9")), to("0.3.0"));
        assert_eq!(update_to(Some("1.0.0"), Some("0.9.9")), to("1.0.0"));
        assert_eq!(update_to(Some("0.10.0"), Some("0.9.0")), to("0.10.0"));
        // Never an older one: a computer that went to a newer program keeps
        // it at an Archestra that serves an older one.
        assert_eq!(update_to(Some("0.2.0"), Some("0.2.1")), None);
        assert_eq!(update_to(Some("0.9.9"), Some("1.0.0")), None);
        assert_eq!(update_to(Some("0.9.0"), Some("0.10.0")), None);
        // A build of a developer is of the version it is built from: each
        // build of it is an update of the program of that version, and of
        // an older one.
        assert_eq!(update_to(Some("0.3.0-dev"), Some("0.3.0")), to("0.3.0-dev"));
        assert_eq!(update_to(Some("0.3.0-dev"), Some("0.2.7")), to("0.3.0-dev"));
        assert_eq!(update_to(Some("0.2.7-dev"), Some("0.3.0")), None);
        // A version that Archestra does not name, or that is no version:
        // whether it is older is not known, so it is no update.
        assert_eq!(update_to(None, Some("0.2.0")), None);
        assert_eq!(update_to(Some("next"), Some("0.2.0")), None);
        // A program on this computer that names no version is from before
        // `--version`: every program that names one is newer.
        assert_eq!(update_to(Some("0.1.2"), None), to("0.1.2"));
    }

    #[test]
    fn a_version_has_its_core_only() {
        assert_eq!(version_core("0.3.0"), Some((0, 3, 0)));
        assert_eq!(version_core(" v0.3.0 "), Some((0, 3, 0)));
        assert_eq!(version_core("0.3.0-dev"), Some((0, 3, 0)));
        assert_eq!(version_core("0.3.0+build.7"), Some((0, 3, 0)));
        assert_eq!(version_core("0.3"), None);
        assert_eq!(version_core("dev"), None);
        assert_eq!(version_core(""), None);
        // This program has a version that the rule reads.
        assert!(version_core(PROGRAM_VERSION).is_some());
    }

    #[test]
    fn the_installed_program_that_runs_is_of_this_version() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(Own::installed(home.path()), None);
        let path = layout::program_path(home.path());
        std::fs::create_dir_all(path.parent().expect("bin")).expect("mkdir");
        let this = std::env::current_exe().expect("this program");
        std::fs::copy(&this, &path).expect("copy");
        assert_eq!(Own::installed(home.path()), Own::this_program());
    }

    /// The installed program that does not say its version in time is no
    /// reason to update: it may be newer. The failed answer is not kept, so
    /// a later check asks again and gets the version.
    #[cfg(unix)]
    #[test]
    fn an_installed_program_that_does_not_answer_is_asked_again() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().expect("temp home");
        let path = layout::program_path(home.path());
        std::fs::create_dir_all(path.parent().expect("bin")).expect("mkdir");
        std::fs::write(&path, "#!/bin/sh\nsleep 1\necho 'archestra 9.9.9'\n").expect("program");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("mode");
        assert_eq!(
            Own::installed_within(home.path(), Duration::from_millis(200)),
            None
        );
        let asked = Own::installed_within(home.path(), Duration::from_secs(10)).expect("answered");
        assert_eq!(asked.version, Some((9, 9, 9)));
        assert_eq!(update_of(Some(served("bb", true)), None), None);
    }

    /// The downloaded file says its version: one older than the installed
    /// program, or one with none, is not installed.
    #[cfg(unix)]
    #[test]
    fn a_download_goes_only_forward() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().expect("home");
        let script = |path: &Path, text: &str| {
            std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
            std::fs::write(path, format!("#!/bin/sh\n{text}\n")).expect("program");
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("mode");
        };
        script(&layout::program_path(home.path()), "echo 'archestra 1.5.0'");
        let downloaded = home.path().join("downloaded");
        script(&downloaded, "echo 'archestra 1.4.0'");
        assert!(goes_forward(home.path(), &downloaded).is_err());
        script(&downloaded, "echo 'archestra 1.5.0'");
        assert!(goes_forward(home.path(), &downloaded).is_ok());
        script(&downloaded, "echo 'archestra 2.0.0'");
        assert!(goes_forward(home.path(), &downloaded).is_ok());
        script(&downloaded, "exit 0");
        assert!(goes_forward(home.path(), &downloaded).is_err());
        // An installed program that does not answer in time may be newer.
        script(&layout::program_path(home.path()), "sleep 30");
        script(&downloaded, "echo 'archestra 9.0.0'");
        assert!(goes_forward(home.path(), &downloaded).is_err());
        // One from before `--version` is older than any that names one.
        script(&layout::program_path(home.path()), "exit 2");
        assert!(goes_forward(home.path(), &downloaded).is_ok());
    }

    /// A file of the lock that was deleted, or replaced, is not the one at
    /// its name: `archestra uninstall` deletes it while it holds the lock,
    /// and the next update locks a new file.
    #[test]
    fn a_lock_whose_file_was_deleted_is_not_held_by_the_next_update() {
        let home = tempfile::tempdir().expect("home");
        let path = lock_path(home.path());
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        let old = File::create(&path).expect("file");
        assert!(is_at(&old, &path));
        std::fs::remove_file(&path).expect("delete");
        assert!(!is_at(&old, &path));
        let _new = File::create(&path).expect("file");
        assert!(!is_at(&old, &path));
    }

    /// The number of the lock comes from the environment: one that names no
    /// open file, or a file that is not the lock, is no lock, and that file
    /// stays open.
    #[cfg(unix)]
    #[test]
    fn a_handed_number_that_is_not_the_lock_is_no_lock() {
        use std::os::fd::AsRawFd;

        let home = tempfile::tempdir().expect("home");
        assert!(!handed_lock_numbered(home.path(), "nothing"));
        assert!(!handed_lock_numbered(home.path(), "2"));
        assert!(!handed_lock_numbered(home.path(), "987654"));
        let other = File::create(home.path().join("other")).expect("file");
        assert!(!handed_lock_numbered(
            home.path(),
            &other.as_raw_fd().to_string()
        ));
        assert!(other.metadata().is_ok(), "the file stays open");
    }

    /// An installer older than [`LOCK_FD_SINCE`] does not know the open file
    /// of the lock: it would leave it open in `archestra` in the background.
    /// It gets the process id only.
    #[cfg(unix)]
    #[test]
    fn an_older_installer_gets_no_open_file_of_the_lock() {
        let home = tempfile::tempdir().expect("home");
        let _lock = UpdateLock::try_acquire(home.path())
            .expect("lock")
            .expect("free");
        let mut command = Command::new("/bin/true");
        hand_the_lock(&mut command, Some((0, 4, 3)));
        let names: Vec<_> = command
            .get_envs()
            .map(|(name, _)| name.to_owned())
            .collect();
        assert!(names.iter().any(|name| name == LOCK_HELD_VAR));
        assert!(!names.iter().any(|name| name == LOCK_FD_VAR));
    }

    /// A program that installs itself for the process that holds the lock
    /// gets the open file of the lock: the lock stays held while it runs,
    /// also when that process lets go of it first.
    #[cfg(unix)]
    #[test]
    fn a_handed_lock_stays_held_while_the_install_runs() {
        let home = tempfile::tempdir().expect("home");
        let lock = UpdateLock::try_acquire(home.path())
            .expect("lock")
            .expect("free");
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 2"]);
        hand_open_lock(&mut command, std::os::fd::AsRawFd::as_raw_fd(&lock._file));
        let mut install = command.spawn().expect("the install");
        drop(lock);
        assert!(
            UpdateLock::try_acquire(home.path())
                .expect("look")
                .is_none(),
            "the install holds the lock"
        );
        install.wait().expect("the install ends");
        assert!(
            UpdateLock::try_acquire(home.path())
                .expect("look")
                .is_some()
        );
    }

    /// The process that holds the lock for an install runs: the install
    /// does not wait for the lock.
    #[test]
    fn an_install_for_a_running_holder_does_not_wait() {
        let home = tempfile::tempdir().expect("home");
        let started = std::time::Instant::now();
        let lock = UpdateLock::for_install_held_by(
            home.path(),
            Duration::from_secs(5),
            Some(std::process::id()),
        )
        .expect("not busy");
        assert!(lock.is_none());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn one_update_at_a_time() {
        let home = tempfile::tempdir().expect("temp home");
        let first = UpdateLock::try_acquire(home.path()).expect("lock");
        assert!(first.is_some());
        assert!(
            UpdateLock::try_acquire(home.path())
                .expect("lock")
                .is_none()
        );
        drop(first);
        // A process that another test starts just now holds the lock until
        // its `exec`: try for that short time.
        let again = crate::bridge::wait::wait_until(
            Duration::from_secs(10),
            Duration::from_millis(20),
            || UpdateLock::try_acquire(home.path()),
        )
        .expect("lock");
        assert!(again.is_some());
    }

    #[test]
    fn archestra_update_says_why_there_is_nothing_to_update() {
        let installed = own(Some("0.3.0"), "aa");
        let said = |served: Option<ServedProgram>, installed: Option<&Own>| {
            nothing_to_update(served.as_ref(), installed, installed.is_some())
        };
        // An Archestra from before the program route names none.
        assert!(said(None, Some(&installed)).starts_with("Archestra names no program"));
        assert!(said(Some(served("bb", true)), None).starts_with("The program is not in"));
        // A program that is there and did not say its version may be newer.
        let unasked = nothing_to_update(Some(&served("bb", true)), None, true);
        assert!(unasked.contains("did not say its version"), "{unasked}");
        assert!(
            said(Some(served_as(Some("0.3.0"), "aa", true)), Some(&installed))
                .contains("is the one that Archestra serves")
        );
        assert!(
            said(Some(served_as(Some("0.2.0"), "bb", true)), Some(&installed))
                .contains("newer than the one that Archestra serves")
        );
        // Another program of no version: not the one that it serves.
        let unnamed = said(Some(served_as(None, "bb", true)), Some(&installed));
        assert!(unnamed.contains("names no version"), "{unnamed}");
        assert!(!unnamed.contains("is the one that Archestra serves"));
    }

    #[test]
    fn the_checks_are_about_three_minutes_apart_and_spread_over_them() {
        let secs = Duration::from_secs_f64;
        assert_eq!(jittered(CHECK_INTERVAL, 0.0), secs(135.0));
        assert_eq!(jittered(CHECK_INTERVAL, 0.5), secs(180.0));
        assert_eq!(jittered(CHECK_INTERVAL, 1.0), secs(225.0));
        // A chance out of its range stays within the spread.
        assert_eq!(jittered(CHECK_INTERVAL, -1.0), secs(135.0));
        assert_eq!(jittered(CHECK_INTERVAL, 2.0), secs(225.0));
        for _ in 0..100 {
            let wait = jittered(CHECK_INTERVAL, fastrand::f64());
            assert!((secs(135.0)..=secs(225.0)).contains(&wait), "{wait:?}");
        }
    }

    #[test]
    fn the_tries_of_a_program_are_counted() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(tries_of(home.path(), "aa"), 0);
        record_try(home.path(), "aa").expect("record");
        assert_eq!(tries_of(home.path(), "aa"), 1);
        assert_eq!(tries_of(home.path(), "AA"), 1);
        record_try(home.path(), "aa").expect("record");
        assert_eq!(tries_of(home.path(), "aa"), 2);
        // Another program starts at no tries, and takes the place of the
        // one before.
        assert_eq!(tries_of(home.path(), "bb"), 0);
        record_try(home.path(), "bb").expect("record");
        assert_eq!(tries_of(home.path(), "bb"), 1);
        assert_eq!(tries_of(home.path(), "aa"), 0);
    }

    /// An update that did not finish is tried again after 1, 5 and 15
    /// minutes, then every hour: never at each check, and never only at the
    /// next start.
    #[test]
    fn an_update_that_did_not_finish_is_tried_again_on_a_schedule() {
        let minutes = |minutes: u64| Duration::from_secs(minutes * 60);
        let waits = &RETRY_WAITS;
        assert_eq!(retry_wait(0, waits), Duration::ZERO);
        assert_eq!(retry_wait(1, waits), minutes(1));
        assert_eq!(retry_wait(2, waits), minutes(5));
        assert_eq!(retry_wait(3, waits), minutes(15));
        assert_eq!(retry_wait(4, waits), minutes(60));
        assert_eq!(retry_wait(1000, waits), minutes(60));
        assert_eq!(retry_wait(u32::MAX, waits), minutes(60));
        // Never tried: due at once.
        assert!(retry_due(0, Some(Duration::ZERO), waits));
        // Tried twice: due after five minutes, not before.
        assert!(!retry_due(2, Some(minutes(4)), waits));
        assert!(retry_due(2, Some(minutes(5)), waits));
        // A time that is not known, or a clock that went back, holds
        // nothing.
        assert!(retry_due(3, None, waits));
        // With no waits at all: always due.
        assert!(retry_due(9, Some(Duration::ZERO), &[]));
    }

    #[test]
    fn archestra_in_the_background_tries_a_program_again_after_its_wait() {
        let home = tempfile::tempdir().expect("temp home");
        let long = &[Duration::from_secs(3600)];
        let none = &[Duration::ZERO];
        assert!(try_due(home.path(), "aa", long));
        record_try(home.path(), "aa").expect("record");
        // Just tried: not again before its wait.
        assert!(!try_due(home.path(), "aa", long));
        assert!(try_due(home.path(), "aa", none));
        // Another program is never held by the tries of this one.
        assert!(try_due(home.path(), "bb", long));
    }

    #[test]
    fn a_file_with_the_checksum_only_is_one_try() {
        let home = tempfile::tempdir().expect("temp home");
        std::fs::create_dir_all(layout::archestra_dir(home.path())).expect("mkdir");
        std::fs::write(tried_path(home.path()), "aa\n").expect("write");
        assert_eq!(tries_of(home.path(), "aa"), 1);
        record_try(home.path(), "aa").expect("record");
        assert_eq!(tries_of(home.path(), "aa"), 2);
    }

    /// Each update downloads to a file of its own; the start of `archestra`
    /// in the background removes only those an install no longer runs from.
    #[test]
    fn a_start_removes_only_the_downloads_that_no_install_runs_from() {
        let home = tempfile::tempdir().expect("home");
        let bin = layout::bin_dir(home.path());
        std::fs::create_dir_all(&bin).expect("bin");
        let exe = std::env::consts::EXE_SUFFIX;
        let fresh = bin.join(format!("archestra-update-1{exe}"));
        let stale = bin.join(format!("archestra-update-2{exe}"));
        let earlier = bin.join(format!("archestra-update{exe}"));
        let other = bin.join(format!("archestra{exe}"));
        let backup = bin.join("archestra-update-backup");
        for file in [&fresh, &stale, &earlier, &other, &backup] {
            std::fs::write(file, b"program").expect("write");
        }
        let long_ago = std::time::SystemTime::now() - INSTALL_TIMEOUT - Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(&stale)
            .and_then(|file| file.set_modified(long_ago))
            .expect("age");
        std::fs::File::options()
            .write(true)
            .open(&backup)
            .and_then(|file| file.set_modified(long_ago))
            .expect("age");
        remove_stale_downloads(home.path());
        // A file of another tool with a name like it stays.
        assert!(backup.exists());
        assert!(fresh.exists(), "an install may run from it");
        assert!(!stale.exists());
        assert!(!earlier.exists());
        assert!(other.exists());
        assert_ne!(downloaded_program_path(home.path()), earlier);
    }

    #[test]
    fn the_downloaded_program_waits_next_to_the_installed_one() {
        let home = Path::new("/h");
        assert_eq!(
            downloaded_program_path(home).parent(),
            layout::program_path(home).parent()
        );
    }

    #[test]
    fn the_saved_address_comes_first_and_the_bridge_one_is_the_fallback() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(archestra_url(home.path()), None);

        let bridge = crate::bridge::config::ControlPlaneConfig {
            base_url: "https://bridge.example.com".to_owned(),
            tunnel_id: "tunnel_test".to_owned(),
            api_key: format!("{}key", control_plane::DEVICE_KEY_PREFIX),
            grant: false,
        };
        std::fs::create_dir_all(layout::bridge_dir(home.path())).expect("mkdir");
        Config::new(bridge)
            .save(&layout::bridge_config_path(home.path()))
            .expect("save");
        assert_eq!(
            archestra_url(home.path()).as_deref(),
            Some("https://bridge.example.com")
        );

        save_archestra_url(home.path(), "https://example.com/").expect("save");
        assert_eq!(
            archestra_url(home.path()).as_deref(),
            Some("https://example.com")
        );
    }

    #[test]
    fn messages_name_the_version_when_archestra_knows_it() {
        let update = |version: Option<&str>| Update {
            version: version.map(str::to_owned),
            sha256: "aa".to_owned(),
            auto: true,
        };
        assert_eq!(
            downloading_message(&update(Some("0.2.0"))),
            "Downloading version 0.2.0 from Archestra..."
        );
        assert_eq!(
            updated_message(&update(Some("0.2.0"))),
            "Updated the program to version 0.2.0."
        );
        assert_eq!(updated_message(&update(None)), "Updated the program.");
        assert_eq!(
            available_message(&update(Some("0.2.0"))),
            "Archestra serves version 0.2.0. Run `archestra update` to install it."
        );
    }

    #[test]
    fn each_step_has_the_name_of_its_event() {
        for step in Step::ALL {
            assert_eq!(Step::of(step.name()), Some(step));
        }
        assert_eq!(Step::of("restart"), None);
    }
}
