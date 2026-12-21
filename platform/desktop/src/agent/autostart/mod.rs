//! The start of the agent, `archestra` in the background, by the OS.
//!
//! The program copies itself to `~/.archestra/bin/`, and the OS runs that copy
//! with `archestra background` ([`crate::background`]), now and at each
//! login. The agent updates the program, and runs the MCP bridge while that
//! is on: the agent does not depend on it.
//!
//! | OS | Runs the agent now and at login | Retired, of an older program |
//! | --- | --- | --- |
//! | macOS | the launchd job `ai.archestra.agent`, from its LaunchAgent in `~/Library/LaunchAgents` ([`launchd`]) | the job `ai.archestra.mcp-bridge` and its LaunchAgents |
//! | Windows | a process of its own ([`crate::agent::instance`]), and the value `Archestra agent` in the `Run` key of the user ([`windows`]) | the value `Archestra MCP bridge`, and its process |
//! | Linux | the enabled systemd user unit `archestra-agent.service`; with no systemd user session, a process of its own and the XDG autostart entry `archestra-agent.desktop` ([`linux`]) | the unit `archestra-mcp-bridge.service`, its XDG autostart entry, and its process |
//!
//! Each command does one thing:
//!
//! - [`start`] (`archestra install`, `archestra bridge start`, a switch of
//!   the context) starts the agent now, or again, and at each login.
//! - [`ensure_running`] (the tray icon) starts it only when it does not run.
//! - [`stop`] stops it now. `archestra bridge stop` does not use it: it
//!   turns only the MCP bridge off.
//! - [`remove`] (`archestra uninstall`) stops it and removes all that the OS
//!   keeps for it.
//!
//! Each OS file has the part of these that is its own. The parts take the
//! home folder and a runner for the OS tool, so that a test never touches the
//! real home folder, launchd, systemd or the registry.

#[cfg(target_os = "macos")]
mod launchd;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod linux;
#[cfg(any(windows, test))]
mod windows;

#[cfg(target_os = "macos")]
use launchd as os;
#[cfg(target_os = "linux")]
use linux as os;
#[cfg(windows)]
use windows as os;

#[cfg(test)]
pub(crate) use windows::MemoryRunKey;
#[cfg(any(windows, test))]
pub(crate) use windows::RunKey;
#[cfg(windows)]
pub(crate) use windows::SystemRunKey;

#[cfg(unix)]
use std::ffi::OsStr;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::bridge::files;
use crate::layout;

/// The command that the OS runs: `archestra background`.
const BACKGROUND_COMMAND: &str = "background";
const CONFIG_FLAG: &str = "--config";

#[derive(Debug, thiserror::Error)]
pub enum AutostartError {
    #[error("cannot find the home folder")]
    NoHome,
    #[error("cannot find the program that runs: {0}")]
    NoProgram(#[source] io::Error),
    #[error("cannot copy the program to {path}: {source}")]
    CopyProgram { path: PathBuf, source: io::Error },
    /// `entry` is what holds the path: "a LaunchAgent", "the Run key".
    #[error("the path {path} has characters that {entry} cannot hold")]
    NotUtf8 { path: PathBuf, entry: &'static str },
    #[error("cannot stop the MCP bridge that runs: {0}")]
    StopRunning(#[source] io::Error),
    #[error("cannot start the MCP bridge in the background: {0}")]
    StartBackground(#[source] io::Error),
    #[cfg(target_os = "macos")]
    #[error(transparent)]
    Launchd(#[from] launchd::LaunchdError),
    #[cfg(any(target_os = "linux", all(test, unix)))]
    #[error(transparent)]
    Linux(#[from] linux::LinuxError),
    #[cfg(any(windows, test))]
    #[error(transparent)]
    Windows(#[from] windows::WindowsError),
}

/// What the OS says of the MCP bridge now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Status {
    /// The MCP bridge runs in the background.
    pub running: bool,
}

/// What [`remove`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Removal {
    /// The agent ran and stopped.
    pub stopped: bool,
}

/// What a start needs. The home folder is a parameter,
/// so that a test never writes to the real one.
#[derive(Debug)]
struct Options<'a> {
    home: &'a Path,
    /// The program that runs now.
    current_program: &'a Path,
    /// The one config file of the MCP bridge that the person pinned it to.
    /// `None`: the MCP bridge follows the contexts.
    config_path: Option<&'a Path>,
    /// The `PATH` for the program in the background. launchd and systemd give
    /// only a short `PATH`, so commands such as `npx` need the `PATH` of the
    /// shell. On Windows the process of its own has the `PATH` of the user.
    #[cfg(unix)]
    search_path: Option<OsString>,
}

/// `archestra install`, `archestra bridge start` and a switch of the
/// context: copies the program to `~/.archestra/bin/` and starts the agent
/// now, or again with the new copy, and at each login. What an older
/// program ran in the background goes. `pinned`: the one config file of the
/// MCP bridge, else it follows the contexts.
pub fn start(pinned: Option<&Path>) -> Result<(), AutostartError> {
    start_at(&home()?, pinned)
}

/// [`start`] for the home folder `home`.
pub fn start_at(home: &Path, pinned: Option<&Path>) -> Result<(), AutostartError> {
    // The release's app of macOS gives the served copy that it carries: its
    // own executable has the signature of the app, and stops at launch
    // away from it.
    let current_program = crate::connect::install::program_to_install(
        std::env::current_exe().map_err(AutostartError::NoProgram)?,
    );
    let _start = STARTING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // The lock of the update for the whole start, the copy and the start
    // of the agent: a tray icon that looks in between ([`ensure_running`])
    // does not start it a second time.
    let _update = lock_for_copy(home)?;
    os::start(&options(home, &current_program, pinned))?;
    remember_pinned(home, pinned);
    Ok(())
}

/// A connect or a switch of the context: the MCP bridge follows the
/// contexts again, so the config file that an earlier start pinned is
/// forgotten.
pub fn forget_config(home: &Path) {
    remember_pinned(home, None);
}

/// The config file that the last start pinned the MCP bridge to
/// ([`crate::layout::bridge_started_config_path`]). `None`: the MCP bridge
/// of the connected context.
fn started_pinned(home: &Path) -> Option<PathBuf> {
    std::fs::read_to_string(crate::layout::bridge_started_config_path(home))
        .ok()
        .map(|text| PathBuf::from(text.trim_end_matches(['\r', '\n'])))
        // A file that is gone pins nothing: the MCP bridge follows the
        // contexts again.
        .filter(|path| path.is_file())
}

/// Keeps the pinned config file of a start for the starts after it; a
/// start with none clears the record. A failure is only a line in the log.
fn remember_pinned(home: &Path, pinned: Option<&Path>) {
    let record = crate::layout::bridge_started_config_path(home);
    let result = match pinned.map(Path::to_str) {
        None => match std::fs::remove_file(&record) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        },
        Some(Some(text)) => {
            let folder = record.parent().map(std::fs::create_dir_all).transpose();
            folder.and_then(|_| {
                crate::bridge::files::replace_file(&record, |temporary| {
                    std::fs::write(temporary, format!("{text}\n"))
                })
            })
        }
        Some(None) => Ok(()),
    };
    if let Err(error) = result {
        tracing::warn!(%error, "the config file of this start is not kept for the next");
    }
}

/// One start of the agent at a time in this process: the tray icon starts
/// it from two threads (its start of the MCP bridge, and
/// [`ensure_running`]), and two starts at once would stop each other's.
static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The tray icon: the agent runs. It starts from the installed program when
/// it does not run (an agent the person stopped, or one that an older
/// program ran); one that runs stays as it is, as a start again could stop
/// it in the middle of a tool call. `true`: it was started.
pub fn ensure_running(home: &Path) -> Result<bool, AutostartError> {
    let program = crate::layout::program_path(home);
    // A start in work in this process: it is the one.
    let _start = match STARTING.try_lock() {
        Ok(start) => start,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return Ok(false),
    };
    if !program.is_file() {
        return Ok(false);
    }
    if os::status(home)?.running {
        *DOWN_SINCE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        *FAILED_STARTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = (0, None);
        return Ok(false);
    }
    // An install that replaces the agent leaves it stopped for a moment,
    // and may not hold the lock of the update in that moment (on Windows it
    // follows the process that started it): only an agent that stays
    // stopped is started.
    {
        let mut down_since = DOWN_SINCE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let since = *down_since.get_or_insert_with(std::time::Instant::now);
        if since.elapsed() < STAYS_DOWN {
            return Ok(false);
        }
    }
    // A start counts as tried until a look finds it running: one that
    // failed, or that ended at once, is tried again on the schedule of the
    // updates, not at each look.
    {
        let failed = FAILED_STARTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (tries, last) = *failed;
        if !crate::update::retry_due(
            tries,
            last.map(|at| at.elapsed()),
            &crate::update::RETRY_WAITS,
        ) {
            return Ok(false);
        }
    }
    // An update in work stops the agent and starts the new program itself:
    // a start in between would stop the agent that the update just started.
    // The lock of the update is kept for the start (its copy then takes no
    // other), and with it the status is read again, as an update may have
    // ended meanwhile. Other starts of this process wait for [`STARTING`],
    // not for this lock.
    let _update = match crate::update::UpdateLock::try_acquire(home) {
        Ok(Some(lock)) => lock,
        Ok(None) => return Ok(false),
        Err(error) => {
            tracing::info!(%error, "the lock of the update");
            return Ok(false);
        }
    };
    if os::status(home)?.running {
        return Ok(false);
    }
    let pinned = started_pinned(home);
    let started = os::start(&options(home, &program, pinned.as_deref()));
    {
        let mut tried = FAILED_STARTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *tried = (tried.0.saturating_add(1), Some(std::time::Instant::now()));
    }
    started?;
    *DOWN_SINCE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    Ok(true)
}

/// The starts by [`ensure_running`] since a look last found `archestra` in
/// the background running, and the time of the last.
static FAILED_STARTS: std::sync::Mutex<(u32, Option<std::time::Instant>)> =
    std::sync::Mutex::new((0, None));

/// Since when [`ensure_running`] has seen the agent stopped, look after
/// look.
static DOWN_SINCE: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// How long the agent stays stopped before the tray icon starts it: longer
/// than an install that replaces it.
const STAYS_DOWN: std::time::Duration = std::time::Duration::from_secs(30);

/// Stops the agent, with the MCP bridge it runs. The config file and the
/// device key stay, and the agent starts again at the next login. `false`:
/// none ran.
pub fn stop() -> Result<bool, AutostartError> {
    stop_at(&home()?)
}

/// [`stop`] for the home folder `home`.
pub fn stop_at(home: &Path) -> Result<bool, AutostartError> {
    os::stop(home)
}

/// Retires what an older program put in the start at login. The agent's
/// own start at login stays. `false`: there was none. The tray icon calls it
/// at its start; [`start`] does the same in its own steps.
pub fn remove_login(home: &Path) -> Result<bool, AutostartError> {
    os::remove_login(home)
}

/// For `archestra uninstall`: stops the agent, and what an older program
/// ran in the background, and removes all that the OS keeps for them.
/// Nothing to stop or remove is not an error.
pub fn remove() -> Result<Removal, AutostartError> {
    os::remove(&home()?)
}

/// Whether the agent runs. It changes nothing.
pub fn status() -> Result<Status, AutostartError> {
    status_at(&home()?)
}

/// [`status`] for the home folder `home`.
pub fn status_at(home: &Path) -> Result<Status, AutostartError> {
    os::status(home)
}

fn home() -> Result<PathBuf, AutostartError> {
    std::env::home_dir().ok_or(AutostartError::NoHome)
}

fn options<'a>(
    home: &'a Path,
    current_program: &'a Path,
    config_path: Option<&'a Path>,
) -> Options<'a> {
    Options {
        home,
        current_program,
        config_path,
        // The `PATH` of the user's shell where this process asked for it
        // (the tray icon, which the OS started with a short one), else its
        // own.
        #[cfg(unix)]
        search_path: crate::user_path::path().or_else(|| std::env::var_os("PATH")),
    }
}

/// The result of one run of an OS tool (`launchctl`, `systemctl`).
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct CommandOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Runs an OS tool and keeps what it wrote.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run_tool<S: AsRef<OsStr>>(
    tool: &str,
    arguments: impl IntoIterator<Item = S>,
) -> io::Result<CommandOutput> {
    run_tool_within(tool, arguments, TOOL_TIMEOUT)
}

/// [`run_tool`] within `limit`.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn run_tool_within<S: AsRef<OsStr>>(
    tool: &str,
    arguments: impl IntoIterator<Item = S>,
    limit: std::time::Duration,
) -> io::Result<CommandOutput> {
    use std::process::{Command, Stdio};

    let mut child = Command::new(tool)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let deadline = std::time::Instant::now() + limit;
    // Read within the time of a tool, with no thread: a tool that writes
    // much must not block on a full pipe, and a process that it started
    // may keep a pipe open after the tool ended.
    let timed_out = |what: &str| {
        io::Error::new(
            io::ErrorKind::TimedOut,
            format!("{tool} did not {what} in {} seconds", limit.as_secs()),
        )
    };
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(io::Error::other(format!("{tool} has no output")));
    };
    let Some(mut texts) = crate::pipes::read_all_until(
        &mut [
            std::os::fd::OwnedFd::from(stdout),
            std::os::fd::OwnedFd::from(stderr),
        ],
        deadline,
        1024 * 1024,
    ) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(timed_out("close its output"));
    };
    let (stderr, stdout) = (
        texts.pop().unwrap_or_default(),
        texts.pop().unwrap_or_default(),
    );
    // A system tool that hangs (launchctl, systemctl, systemd-run) never
    // holds a start, or the lock of an update, for good.
    let Some(status) = crate::update::wait_at_most(
        child,
        deadline.saturating_duration_since(std::time::Instant::now()),
    ) else {
        return Err(timed_out("answer"));
    };
    Ok(CommandOutput {
        success: status.success(),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).trim().to_owned(),
    })
}

/// The longest a system tool of the background (`launchctl`, `systemctl`,
/// `systemd-run`) may take.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const TOOL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The arguments after the program of the agent: `background`, and the
/// config file of the MCP bridge where the person pinned one. The
/// LaunchAgent, the unit and the entries are written from them, and the
/// agent that this program starts itself gets them.
fn background_arguments(config_path: Option<&Path>) -> Vec<OsString> {
    let mut arguments = vec![OsString::from(BACKGROUND_COMMAND)];
    if let Some(config_path) = config_path {
        arguments.push(OsString::from(CONFIG_FLAG));
        arguments.push(config_path.as_os_str().to_owned());
    }
    arguments
}

/// The program and its arguments as text, for the LaunchAgent or the unit.
/// `entry` says what holds them, for the error.
#[cfg(unix)]
fn start_command<'a>(
    program: &'a Path,
    arguments: &'a [OsString],
    entry: &'static str,
) -> Result<Vec<&'a str>, AutostartError> {
    std::iter::once(program.as_os_str())
        .chain(arguments.iter().map(OsString::as_os_str))
        .map(|argument| utf8(argument, entry))
        .collect()
}

/// A path as text, for the LaunchAgent or the unit.
#[cfg(unix)]
fn utf8<'a>(path: &'a OsStr, entry: &'static str) -> Result<&'a str, AutostartError> {
    path.to_str().ok_or_else(|| AutostartError::NotUtf8 {
        path: path.into(),
        entry,
    })
}

/// The MCP bridge in the background on Windows and with the XDG autostart:
/// a process that this program starts and stops by itself, as no service
/// manager does it. [`SystemBackground`] is the real one; a test gives a
/// recorder.
#[cfg(any(target_os = "linux", windows, test))]
trait Background {
    /// Stops the MCP bridge in the background. `false`: none ran.
    fn stop(&mut self) -> io::Result<bool>;
    /// Starts `program` with `arguments` as a process of its own, and waits
    /// until it runs.
    fn start(&mut self, program: &Path, arguments: &[OsString]) -> io::Result<()>;
}

/// The real MCP bridge in the background, through
/// [`crate::agent::instance`].
#[cfg(any(target_os = "linux", windows))]
struct SystemBackground<'a> {
    home: &'a Path,
}

#[cfg(any(target_os = "linux", windows))]
impl SystemBackground<'_> {
    /// How long a stop and a start may take.
    const WAIT: std::time::Duration = std::time::Duration::from_secs(10);
    /// How often `start` looks if the new MCP bridge runs.
    const START_CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);
}

#[cfg(any(target_os = "linux", windows))]
impl Background for SystemBackground<'_> {
    fn stop(&mut self) -> io::Result<bool> {
        crate::agent::instance::stop_running(self.home, Self::WAIT)
    }

    fn start(&mut self, program: &Path, arguments: &[OsString]) -> io::Result<()> {
        use crate::agent::instance::is_running;
        use crate::bridge::wait::wait_until;

        let mut child = spawn_detached(program, arguments)?;
        let started = wait_until(Self::WAIT, Self::START_CHECK_INTERVAL, || {
            let running = is_running(self.home)?;
            let ended = child.try_wait()?;
            match start_check(running, ended.map(|status| status.success())) {
                StartCheck::Runs => Ok(Some(())),
                StartCheck::Wait => Ok(None),
                StartCheck::Failed => Err(io::Error::other(format!(
                    "the MCP bridge in the background ended at once ({}); see its log file",
                    ended.map(|status| status.to_string()).unwrap_or_default()
                ))),
            }
        })?;
        started.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "the MCP bridge in the background did not start",
            )
        })
    }
}

/// What one look at an MCP bridge that this program just started says.
#[cfg(any(target_os = "linux", windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum StartCheck {
    /// An MCP bridge in the background holds the lock.
    Runs,
    /// Not yet: look again.
    Wait,
    /// The process ended with a failure: no MCP bridge comes.
    Failed,
}

/// `ended`: the process that this program started ended, with success
/// (`true`) or not. An end with success and no MCP bridge that runs is not a
/// failure: the MCP bridge found a new program at its start, and the program
/// that it downloaded stopped it and starts the MCP bridge again. On a fast
/// network that takes less time than one look.
#[cfg(any(target_os = "linux", windows, test))]
fn start_check(running: bool, ended: Option<bool>) -> StartCheck {
    match (running, ended) {
        (true, _) => StartCheck::Runs,
        (false, Some(false)) => StartCheck::Failed,
        (false, Some(true) | None) => StartCheck::Wait,
    }
}

/// Starts a process that outlives this one and the terminal: no console and
/// no standard streams (it writes its own log file).
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub(crate) fn spawn_detached(
    program: &Path,
    arguments: &[OsString],
) -> io::Result<std::process::Child> {
    use std::process::{Command, Stdio};

    let command = || {
        let mut command = Command::new(program);
        command
            .args(arguments)
            // The marker of `archestra update` is for the install it
            // started, not for a program that lives on after it (the
            // background that the install starts takes no lock it holds).
            .env_remove(crate::update::LOCK_HELD_VAR)
            .env_remove(crate::update::LOCK_FD_VAR)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // The MCP bridge that the tray icon starts runs the commands of
        // local MCP servers (`npx`, `uvx`): on the PATH of a terminal.
        if let Some(path) = crate::user_path::path() {
            command.env("PATH", path);
        }
        command
    };
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::process::CommandExt;
        // A process group of its own: the hangup of the terminal and its
        // Ctrl-C do not reach it.
        command().process_group(0).spawn()
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS,
        };
        // No console, and not in the Ctrl-C group of the terminal. Out of the
        // job of the terminal where it allows that (an SSH session ends its
        // job at the end); else in it.
        let flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
        command()
            .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
            .spawn()
            .or_else(|_| command().creation_flags(flags).spawn())
    }
}

/// Starts a program that an update downloaded. Its first steps stop the MCP
/// bridge that starts it, so it must outlive that MCP bridge:
///
/// | OS | How it starts | Why |
/// | --- | --- | --- |
/// | macOS | in a process group of its own | launchd ends the process group of a job that it stops |
/// | Linux, systemd user unit | in a unit of its own ([`linux`]) | systemd ends all processes of a unit that it stops |
/// | Linux, no systemd user session | in a process group of its own | the MCP bridge is a process of its own |
/// | Windows | as a process of its own | the MCP bridge is a process of its own |
pub(crate) fn start_downloaded_program(program: &Path, arguments: &[OsString]) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        linux::start_downloaded_program(program, arguments)
    }
    #[cfg(target_os = "macos")]
    {
        spawn_in_own_process_group(program, arguments)
    }
    #[cfg(windows)]
    {
        spawn_detached(program, arguments).map(drop)
    }
}

/// Starts a process in a process group of its own, with no standard input
/// and output. It keeps the stderr of this process, which is the log file of
/// an MCP bridge in the background: the log then has what a failed install
/// said.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn spawn_in_own_process_group(program: &Path, arguments: &[OsString]) -> io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    Command::new(program)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .process_group(0)
        .spawn()
        .map(|mut child| {
            // Reaped when it ends: an install that fails before it stops this
            // process, tried again on the schedule, leaves no zombie.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        })
}

/// Copies the program to `~/.archestra/bin/`, unless it runs from there
/// already, and returns where the copy is. The copy is put in place with a
/// rename: the file of a running program is not written. On Windows a
/// running program cannot be replaced at all, so the caller stops the MCP
/// bridge first, and the file of a tray icon that runs is moved aside.
///
/// A newer version there stays, as an update never installs an older one
/// ([`crate::update::update_of`]): an older download that runs `archestra
/// install` or `archestra bridge start` starts `archestra` in the
/// background from the newer program.
/// How long a copy of the program waits for an update that runs.
const REPLACE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

/// The lock of the update for a copy of the program into `~/.archestra/bin`
/// ([`crate::update::UpdateLock::for_install`]), waited for at most
/// [`REPLACE_LOCK_WAIT`]. `None`: this process holds it already.
fn lock_for_copy(home: &Path) -> Result<Option<crate::update::UpdateLock>, AutostartError> {
    crate::update::UpdateLock::for_install(home, REPLACE_LOCK_WAIT).map_err(|error| {
        AutostartError::CopyProgram {
            path: layout::program_path(home),
            source: io::Error::other(error),
        }
    })
}

fn install_program(home: &Path, current_program: &Path) -> Result<PathBuf, AutostartError> {
    let program = layout::program_path(home);
    // One update at a time: the version that is looked at here is still the
    // one in place at the copy (an automatic update waits).
    let _lock = lock_for_copy(home)?;
    // The installed program itself (the app of this user links it).
    if crate::connect::install::same_file(current_program, &program) {
        return Ok(program);
    }
    if keeps_newer_program(
        &program,
        current_program,
        crate::connect::plan::PROGRAM_VERSION,
    ) {
        tracing::info!("a newer archestra is installed: it stays");
        return Ok(program);
    }
    match crate::connect::install::replace_installed(home, current_program) {
        Ok(()) => Ok(program),
        Err(source) => Err(AutostartError::CopyProgram {
            path: program,
            source,
        }),
    }
}

/// The program at `installed` stays in place of `current_program`, of
/// `own_version`: it is newer, or it could not be asked and may be newer
/// ([`crate::connect::install::keeps_installed`]). Only asked when the two
/// are other files: a program that runs from `~/.archestra/bin` replaces
/// nothing.
fn keeps_newer_program(installed: &Path, current_program: &Path, own_version: &str) -> bool {
    if !installed.is_file() || crate::connect::install::same_file(installed, current_program) {
        return false;
    }
    let own = crate::update::version_core(own_version);
    crate::connect::install::keeps_installed(crate::connect::install::probe_version(installed), own)
}

pub(crate) fn copy_program(from: &Path, to: &Path) -> io::Result<()> {
    // The program of the macOS app of this user is a hard link to the
    // installed one: that is no other program to copy.
    if crate::connect::install::same_file(from, to) {
        return Ok(());
    }
    files::replace_file(to, |temporary| {
        fs::copy(from, temporary)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(temporary, fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    })
}

/// Writes a file for the OS (a LaunchAgent, a unit), and makes its folder when it is
/// missing.
#[cfg(unix)]
fn write_entry(path: &Path, text: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, text)
}

/// Removes a file for the OS. `false`: it was not there.
#[cfg(unix)]
fn remove_if_present(path: &Path) -> io::Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// What the terminal shows when the MCP bridge runs in the background: a
/// short line for each fact, in plain words, with no paths. The commands
/// are for a new terminal: this one has the old `PATH`, so `archestra` works
/// only in a new one.
pub(crate) fn started_message() -> String {
    "Your device is connected and the MCP bridge runs in the background.\n\
     The Device tab in Archestra shows its status,\n\
     or you can check it in a new terminal on your machine with: archestra bridge status\n\
     You can close this terminal and go back to Archestra."
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The config file that a start pinned is kept for the starts after it;
    /// a start with none forgets it.
    #[test]
    fn the_config_of_a_start_is_kept_for_the_next() {
        let home = tempfile::tempdir().expect("home");
        assert_eq!(started_pinned(home.path()), None);
        let custom = home.path().join("custom.yaml");
        remember_pinned(home.path(), Some(&custom));
        // Not there: no pin.
        assert_eq!(started_pinned(home.path()), None);
        std::fs::write(&custom, "").expect("config");
        assert_eq!(started_pinned(home.path()), Some(custom));
        remember_pinned(home.path(), None);
        assert_eq!(started_pinned(home.path()), None);
        assert!(!crate::layout::bridge_started_config_path(home.path()).exists());
    }

    /// A system tool that ends while a process it started keeps its output
    /// open holds nothing past the time of a tool.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_tool_whose_output_another_process_keeps_ends_in_its_time() {
        let started = std::time::Instant::now();
        let ran = run_tool_within(
            "/bin/sh",
            ["-c", "sleep 30 &"],
            std::time::Duration::from_secs(1),
        );
        assert!(ran.is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn the_os_runs_the_agent_with_no_part_of_the_mcp_bridge() {
        assert_eq!(background_arguments(None), [OsString::from("background")]);
        // A config file that the person pinned the MCP bridge to.
        assert_eq!(
            background_arguments(Some(Path::new("/h/other.yaml"))),
            ["background", "--config", "/h/other.yaml"].map(OsString::from)
        );
    }

    #[test]
    fn a_started_bridge_that_an_update_stopped_is_waited_for() {
        assert_eq!(start_check(true, None), StartCheck::Runs);
        assert_eq!(start_check(false, None), StartCheck::Wait);
        // The MCP bridge ended with a failure: nothing starts it again.
        assert_eq!(start_check(false, Some(false)), StartCheck::Failed);
        // It ended with success before a look saw it run: the program of an
        // update stopped it, and starts the MCP bridge again.
        assert_eq!(start_check(false, Some(true)), StartCheck::Wait);
        // The process that this program started ended, but an MCP bridge
        // runs: the one that the update started, or one that ran already.
        assert_eq!(start_check(true, Some(true)), StartCheck::Runs);
    }

    #[cfg(unix)]
    #[test]
    fn an_older_program_does_not_replace_a_newer_installed_one() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().expect("temp home");
        let installed = layout::program_path(home.path());
        fs::create_dir_all(installed.parent().expect("bin")).expect("mkdir");
        let write = |version: &str| {
            fs::write(
                &installed,
                format!("#!/bin/sh\necho 'archestra {version}'\n"),
            )
            .expect("program");
            fs::set_permissions(&installed, fs::Permissions::from_mode(0o755)).expect("mode");
        };
        let downloaded = home.path().join("archestra");
        fs::write(&downloaded, b"program").expect("write");

        write("0.3.1");
        assert!(keeps_newer_program(&installed, &downloaded, "0.3.0"));
        assert!(keeps_newer_program(&installed, &downloaded, "0.3.0-dev"));
        // The same version or an older one there is replaced, as before.
        write("0.3.0");
        assert!(!keeps_newer_program(&installed, &downloaded, "0.3.0"));
        assert!(!keeps_newer_program(&installed, &downloaded, "0.3.1"));
        // A program from before `--version` is older.
        fs::write(&installed, "#!/bin/sh\nexit 2\n").expect("program");
        assert!(!keeps_newer_program(&installed, &downloaded, "0.3.0"));
        // The program that runs from there replaces nothing.
        write("0.9.0");
        assert!(!keeps_newer_program(&installed, &installed, "0.3.0"));
    }

    #[test]
    fn copy_program_copies_once_and_keeps_a_running_copy() {
        let home = tempfile::tempdir().expect("temp home");
        let downloaded = home.path().join("download");
        fs::write(&downloaded, b"program").expect("write");
        let target = layout::program_path(home.path());

        copy_program(&downloaded, &target).expect("copy");
        assert_eq!(fs::read(&target).expect("read"), b"program");
        // From the copy itself: nothing to do.
        copy_program(&target, &target).expect("copy onto itself");
        assert_eq!(fs::read(&target).expect("read"), b"program");
    }

    #[test]
    fn the_message_is_short_names_no_path_and_names_the_status_command() {
        let message = started_message();
        assert_eq!(
            message,
            "Your device is connected and the MCP bridge runs in the background.\n\
             The Device tab in Archestra shows its status,\n\
             or you can check it in a new terminal on your machine with: archestra bridge status\n\
             You can close this terminal and go back to Archestra."
        );
        assert!(!message.contains(".archestra"));
    }
}
