//! `archestra` in the background, and its start at login.
//!
//! The program copies itself to `~/.archestra/bin/`, and the OS runs that copy
//! with `archestra background --config <path>` ([`crate::background`]). It
//! updates the program, and runs the MCP bridge while that is on. The OS
//! entries keep the names of the MCP bridge.
//!
//! | OS | Runs in the background | Starts at login when |
//! | --- | --- | --- |
//! | macOS | the launchd job `ai.archestra.mcp-bridge` ([`launchd`]) | its LaunchAgent file is in `~/Library/LaunchAgents` |
//! | Windows | a process of its own ([`crate::bridge::instance`]) | the `Run` key of the user has the value `Archestra MCP bridge` ([`windows`]) |
//! | Linux | the systemd user unit `archestra-mcp-bridge.service`, or a process of its own with no systemd user session ([`linux`]) | the unit is enabled, or the XDG autostart entry is there |
//!
//! Each command does one thing:
//!
//! - [`start`] (`archestra install`, `archestra bridge start`) starts
//!   `archestra` in the background now, or again. The first start on a
//!   computer also adds the start at login; a later start keeps what the
//!   user chose.
//! - [`stop`] stops it now. The start at login stays. `archestra bridge
//!   stop` does not use it: it turns only the MCP bridge off.
//! - [`enable`] and [`disable`] (`archestra enable-auto-start`, `archestra
//!   disable-auto-start`) add and remove the start at login. They do not start or stop.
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
#[cfg(windows)]
pub(crate) use windows::SystemRunKey;
#[cfg(any(windows, test))]
pub(crate) use windows::{RunKey, run_value};

use std::ffi::{OsStr, OsString};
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
    /// It is in the start at login.
    pub auto_start: bool,
}

/// What [`remove`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Removal {
    /// The MCP bridge ran in the background and stopped.
    pub stopped: bool,
    /// The start at login was there and is gone.
    pub autostart_removed: bool,
}

/// `archestra` in the background after [`start`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Started {
    /// It is in the start at login.
    pub at_login: bool,
}

/// What a start and the start at login need. The home folder is a parameter,
/// so that a test never writes to the real one.
#[derive(Debug)]
struct Options<'a> {
    home: &'a Path,
    /// The program that runs now.
    current_program: &'a Path,
    config_path: &'a Path,
    /// The `PATH` for the program at login. launchd, systemd and the desktop
    /// give only a short `PATH`, so commands such as `npx` need the `PATH` of
    /// the shell. The `Run` key of Windows starts the program with the
    /// `PATH` of the user.
    #[cfg(unix)]
    search_path: Option<OsString>,
}

/// `archestra install` and `archestra bridge start`: copies the program to
/// `~/.archestra/bin/` and starts `archestra` in the background now, or
/// again with the new copy. `add_to_login` (the first start on a computer)
/// also adds the start at login; without it the start at login stays as it
/// is.
pub fn start(config_path: &Path, add_to_login: bool) -> Result<Started, AutostartError> {
    let home = home()?;
    let current_program = std::env::current_exe().map_err(AutostartError::NoProgram)?;
    os::start(&options(&home, &current_program, config_path), add_to_login)
}

/// [`start`] for the home folder `home`: with no message, and the start at
/// login as it is.
pub fn start_at(home: &Path, config_path: &Path) -> Result<(), AutostartError> {
    let current_program = std::env::current_exe().map_err(AutostartError::NoProgram)?;
    os::start(&options(home, &current_program, config_path), false).map(drop)
}

/// Stops `archestra` in the background, with the MCP bridge. The start at
/// login, the config file and the device key stay. `false`: none ran.
pub fn stop() -> Result<bool, AutostartError> {
    stop_at(&home()?)
}

/// [`stop`] for the home folder `home`.
pub fn stop_at(home: &Path) -> Result<bool, AutostartError> {
    os::stop(home)
}

/// `archestra enable-auto-start`: adds `archestra` in the background
/// to the start at login. It does not start it now. It needs no sign-in: the
/// MCP bridge runs at login only when the device is signed in.
pub fn enable(config_path: &Path) -> Result<(), AutostartError> {
    enable_at(&home()?, config_path)
}

/// [`enable`] for the home folder `home`.
pub fn enable_at(home: &Path, config_path: &Path) -> Result<(), AutostartError> {
    let current_program = std::env::current_exe().map_err(AutostartError::NoProgram)?;
    os::enable(&options(home, &current_program, config_path))
}

/// `archestra disable-auto-start`: removes the MCP bridge from the start at
/// login. An MCP bridge that runs keeps running. `false`: it was not there.
pub fn disable() -> Result<bool, AutostartError> {
    disable_at(&home()?)
}

/// [`disable`] for the home folder `home`.
pub fn disable_at(home: &Path) -> Result<bool, AutostartError> {
    os::disable(home)
}

/// For `archestra uninstall`: stops the MCP bridge in the background and
/// removes all that the OS keeps for it. Nothing to stop or remove is not an
/// error.
pub fn remove() -> Result<Removal, AutostartError> {
    os::remove(&home()?)
}

/// `archestra bridge status`: whether `archestra` runs in the background, and
/// whether it is in the start at login. It changes nothing.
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

fn options<'a>(home: &'a Path, current_program: &'a Path, config_path: &'a Path) -> Options<'a> {
    Options {
        home,
        current_program,
        config_path,
        #[cfg(unix)]
        search_path: std::env::var_os("PATH"),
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
    use std::process::{Command, Stdio};

    let mut child = Command::new(tool)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // Read on threads: a tool that writes much must not block on a full
    // pipe while this waits for its end.
    let read = |pipe: Option<Box<dyn io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = io::Read::read_to_end(&mut pipe, &mut text);
            }
            text
        })
    };
    let stdout = read(
        child
            .stdout
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn io::Read + Send>),
    );
    let stderr = read(
        child
            .stderr
            .take()
            .map(|pipe| Box::new(pipe) as Box<dyn io::Read + Send>),
    );
    // A system tool that hangs (launchctl, systemctl, systemd-run) never
    // holds a start, or the lock of an update, for good.
    let Some(status) = crate::update::wait_at_most(child, TOOL_TIMEOUT) else {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            format!(
                "{tool} did not answer in {} seconds",
                TOOL_TIMEOUT.as_secs()
            ),
        ));
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    Ok(CommandOutput {
        success: status.success(),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).trim().to_owned(),
    })
}

/// The longest a system tool of the start at login may take.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const TOOL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The arguments after the program in the start at login. Each entry of the
/// start at login is written from them, and `archestra` in the background
/// that this program starts itself gets them.
fn background_arguments(config_path: &Path) -> Vec<OsString> {
    [BACKGROUND_COMMAND, CONFIG_FLAG]
        .into_iter()
        .map(OsString::from)
        .chain([config_path.as_os_str().to_owned()])
        .collect()
}

/// The program and its arguments as text, for an entry of the start at
/// login. `entry` says what the entry is, for the error.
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

/// A path as text, for an entry of the start at login.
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
/// [`crate::bridge::instance`].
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
        crate::bridge::instance::stop_running(self.home, Self::WAIT)
    }

    fn start(&mut self, program: &Path, arguments: &[OsString]) -> io::Result<()> {
        use crate::bridge::instance::is_running;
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

fn install_program(home: &Path, current_program: &Path) -> Result<PathBuf, AutostartError> {
    let program = layout::program_path(home);
    // One update at a time: the version that is looked at here is still the
    // one in place at the copy (an automatic update waits).
    let _lock =
        crate::update::UpdateLock::for_install(home, REPLACE_LOCK_WAIT).map_err(|error| {
            AutostartError::CopyProgram {
                path: program.clone(),
                source: io::Error::other(error),
            }
        })?;
    if keeps_newer_program(
        &program,
        current_program,
        crate::connect::plan::PROGRAM_VERSION,
    ) {
        tracing::info!("a newer archestra is installed: it stays");
        return Ok(program);
    }
    match crate::connect::install::replace_program(current_program, &program) {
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

/// The program for an entry of the start at login: the copy in
/// `~/.archestra/bin/` when it is there, else a new copy. The copy that is
/// there is not replaced: it may be the program of an MCP bridge that runs.
fn installed_program(home: &Path, current_program: &Path) -> Result<PathBuf, AutostartError> {
    let program = layout::program_path(home);
    if program.is_file() {
        return Ok(program);
    }
    install_program(home, current_program)
}

pub(crate) fn copy_program(from: &Path, to: &Path) -> io::Result<()> {
    if let (Ok(from), Ok(to)) = (fs::canonicalize(from), fs::canonicalize(to))
        && from == to
    {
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

/// Writes a file of the start at login, and makes its folder when it is
/// missing.
#[cfg(unix)]
fn write_entry(path: &Path, text: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, text)
}

/// Removes a file of the start at login. `false`: it was not there.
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
pub(crate) fn started_message(started: Started) -> String {
    let at_login = if started.at_login {
        ""
    } else {
        "Auto-start is off. To start it at each login, \
         run in a new terminal: archestra enable-auto-start\n"
    };
    format!(
        "Your device is connected and the MCP bridge runs in the background.\n\
         {at_login}\
         The Device tab in Archestra shows its status,\n\
         or you can check it in a new terminal on your machine with: archestra bridge status\n\
         You can close this terminal and go back to Archestra."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_at_login_runs_archestra_in_the_background() {
        assert_eq!(
            background_arguments(Path::new("/h/config.yaml")),
            ["background", "--config", "/h/config.yaml"].map(OsString::from)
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
    fn installed_program_keeps_the_copy_that_is_there() {
        let home = tempfile::tempdir().expect("temp home");
        let downloaded = home.path().join("download");
        fs::write(&downloaded, b"new").expect("write");
        let target = layout::program_path(home.path());

        // No copy yet: it makes one.
        assert_eq!(
            installed_program(home.path(), &downloaded).expect("install"),
            target
        );
        assert_eq!(fs::read(&target).expect("read"), b"new");
        // A copy is there: it stays as it is.
        fs::write(&downloaded, b"newer").expect("write");
        installed_program(home.path(), &downloaded).expect("keep");
        assert_eq!(fs::read(&target).expect("read"), b"new");
    }

    #[test]
    fn the_message_is_short_names_no_path_and_names_the_status_command() {
        let message = started_message(Started { at_login: true });
        assert_eq!(
            message,
            "Your device is connected and the MCP bridge runs in the background.\n\
             The Device tab in Archestra shows its status,\n\
             or you can check it in a new terminal on your machine with: archestra bridge status\n\
             You can close this terminal and go back to Archestra."
        );
        assert!(!message.contains(".archestra"));

        let message = started_message(Started { at_login: false });
        assert!(message.contains(
            "\nAuto-start is off. To start it at each login, \
             run in a new terminal: archestra enable-auto-start\n"
        ));
    }
}
