//! The agent on Linux: the copy of the program in
//! `~/.archestra/bin/archestra`, run now and at each login in one of two
//! ways:
//!
//! - With a systemd user session (most desktops): the enabled user unit
//!   `~/.config/systemd/user/archestra-agent.service`. systemd starts and
//!   stops it with all its processes, and starts it at each login.
//! - With no systemd user session: a process of its own
//!   ([`super::Background`]), and the XDG autostart entry
//!   `~/.config/autostart/archestra-agent.desktop` for each login.
//!
//! An older program ran the unit `archestra-mcp-bridge.service`, or a
//! process of its own with the XDG autostart entry
//! `archestra-mcp-bridge.desktop`. [`retire_older`] stops and removes them,
//! at each start, at the removal, and when the tray icon starts.
//!
//! [`install_and_start`] and [`stop_agent`] start and stop the agent, and
//! [`stop_and_remove`] removes all of it. The parts take the home folder, a
//! [`Systemctl`] and a [`Background`], so that a test never writes to the
//! real home folder or talks to the real systemd.

use std::io;
use std::path::{Path, PathBuf};

use super::{
    AutostartError, Background, CommandOutput, Options, Removal, background_arguments,
    install_program, start_command, utf8,
};

/// The name of the systemd user unit of the agent, and of its XDG autostart
/// entry.
const UNIT: &str = "archestra-agent.service";
const DESKTOP_ENTRY: &str = "archestra-agent.desktop";
const NAME: &str = "Archestra agent";
/// The unit and the XDG autostart entry of an older program.
const OLDER_UNIT: &str = "archestra-mcp-bridge.service";
const OLDER_DESKTOP_ENTRY: &str = "archestra-mcp-bridge.desktop";
/// What holds the paths, for the error of a path that is not UTF-8.
const ENTRY: &str = "a unit file";

#[derive(Debug, thiserror::Error)]
pub enum LinuxError {
    #[error("cannot write {path}: {source}")]
    WriteEntry { path: PathBuf, source: io::Error },
    #[error("cannot remove {path}: {source}")]
    RemoveEntry { path: PathBuf, source: io::Error },
    #[error("cannot run systemctl: {0}")]
    Systemctl(#[source] io::Error),
    #[error("`systemctl --user {command}` failed: {reason}")]
    SystemctlFailed { command: String, reason: String },
}

/// `systemctl --user`. [`SystemSystemctl`] runs the real one; a test gives a
/// recorder.
trait Systemctl {
    /// Runs `systemctl --user` with these arguments. An [`io::ErrorKind::NotFound`]
    /// error: there is no `systemctl`.
    fn run(&mut self, arguments: &[&str]) -> io::Result<CommandOutput>;
}

/// What runs the agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Entry {
    SystemdUnit,
    OwnProcess,
}

/// Starts the agent on Linux, now and at each login.
#[cfg(target_os = "linux")]
pub(super) fn start(options: &Options<'_>) -> Result<(), AutostartError> {
    let mut background = super::SystemBackground { home: options.home };
    install_and_start(options, &mut SystemSystemctl, &mut background).map(drop)
}

/// Stops the agent on Linux.
#[cfg(target_os = "linux")]
pub(super) fn stop(home: &Path) -> Result<bool, AutostartError> {
    stop_agent(
        home,
        &mut SystemSystemctl,
        &mut super::SystemBackground { home },
    )
}

/// Retires what an older program ran on Linux. The tray icon calls it at
/// each start.
#[cfg(target_os = "linux")]
pub(super) fn remove_login(home: &Path) -> Result<bool, AutostartError> {
    leave_older_login(home, &mut SystemSystemctl)
}

/// The older program's agent no longer starts at login: its unit is
/// disabled and its autostart entry goes. A unit that runs keeps running
/// until a start of this agent replaces it ([`retire_older`]): the tray
/// icon calls this at its start, which may start no agent.
fn leave_older_login(home: &Path, systemctl: &mut impl Systemctl) -> Result<bool, AutostartError> {
    let mut left = false;
    if older_unit_path(home).exists() {
        match systemctl.run(&["disable", OLDER_UNIT]) {
            Ok(_) => left = true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
    }
    left |= remove_entry(&older_desktop_entry_path(home))?;
    Ok(left)
}

/// Whether the agent runs on Linux.
#[cfg(target_os = "linux")]
pub(super) fn status(home: &Path) -> Result<super::Status, AutostartError> {
    let process_runs = crate::agent::instance::any_running(home).unwrap_or(false);
    agent_status(home, &mut SystemSystemctl, process_runs)
}

/// Whether the agent of this program runs (an older program's does not
/// count).
#[cfg(target_os = "linux")]
pub(super) fn agent_runs(home: &Path) -> Result<bool, AutostartError> {
    let process_runs = crate::agent::instance::is_running(home).unwrap_or(false);
    agent_status(home, &mut SystemSystemctl, process_runs).map(|status| status.running)
}

/// The agent part of `archestra uninstall` on Linux.
#[cfg(target_os = "linux")]
pub(super) fn remove(home: &Path) -> Result<Removal, AutostartError> {
    stop_and_remove(
        home,
        &mut SystemSystemctl,
        &mut super::SystemBackground { home },
    )
}

/// Starts a program that an update downloaded (see
/// [`super::start_downloaded_program`]). The agent that calls it is in the
/// systemd unit when the session has a systemd user manager: the program
/// then starts in a unit of its own, with `systemd-run --user`. A process
/// that the agent starts itself stays in the unit of the agent, whatever
/// its process group, and systemd ends it with that unit.
#[cfg(target_os = "linux")]
pub(super) fn start_downloaded_program(
    program: &Path,
    arguments: &[std::ffi::OsString],
) -> io::Result<()> {
    if !has_user_session(&mut SystemSystemctl) {
        return super::spawn_in_own_process_group(program, arguments);
    }
    let search_path = std::env::var_os("PATH");
    let output = super::run_tool(
        "systemd-run",
        systemd_run_arguments(program, arguments, search_path.as_deref()),
    )?;
    if output.success {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "systemd-run did not start it: {}",
            output.stderr
        )))
    }
}

/// The arguments of `systemd-run` for a downloaded program. The unit gets
/// the `PATH` of the agent: the program writes it to the unit of the agent
/// again, and a unit of `systemd-run` has only the short `PATH` of
/// systemd. `--collect`: systemd forgets the unit also when the program
/// fails.
fn systemd_run_arguments(
    program: &Path,
    arguments: &[std::ffi::OsString],
    search_path: Option<&std::ffi::OsStr>,
) -> Vec<std::ffi::OsString> {
    let mut run: Vec<std::ffi::OsString> = ["--user", "--collect", "--quiet"]
        .into_iter()
        .map(Into::into)
        .collect();
    run.push(format!("--description={NAME} update").into());
    if let Some(search_path) = search_path {
        let mut assignment = std::ffi::OsString::from("--setenv=PATH=");
        assignment.push(search_path);
        run.push(assignment);
    }
    run.push("--".into());
    run.push(program.into());
    run.extend(arguments.iter().cloned());
    run
}

/// Copies the program and starts the agent now and at each login. What an
/// older program ran goes first. Returns what runs the agent.
fn install_and_start(
    options: &Options<'_>,
    systemctl: &mut impl Systemctl,
    background: &mut impl Background,
) -> Result<Entry, AutostartError> {
    let home = options.home;
    let program = install_program(home, options.current_program)?;
    let arguments = background_arguments(options.config_path);
    let command = exec_command(options, &program, &arguments)?;
    // An agent that an earlier start made a process of its own, or the one
    // of an older program, would keep the lock, and the new one would end
    // at once.
    background.stop().map_err(AutostartError::StopRunning)?;
    let entry = start_entry(home, systemctl, background, &command, &program, &arguments)?;
    // The older program's unit goes once this agent runs, so that a failed
    // start leaves it. One that stays is not a failed start.
    if let Err(error) = retire_older(home, systemctl) {
        tracing::warn!(%error, "the unit of an older program stays");
    }
    Ok(entry)
}

/// Writes the agent's start at login and starts it now.
fn start_entry(
    home: &Path,
    systemctl: &mut impl Systemctl,
    background: &mut impl Background,
    command: &ExecCommand<'_>,
    program: &Path,
    arguments: &[std::ffi::OsString],
) -> Result<Entry, AutostartError> {
    if has_user_session(systemctl) {
        // The agent ran as a process of its own before: its entry goes, as
        // systemd starts it at login now.
        remove_entry(&desktop_entry_path(home))?;
        write_entry(&unit_path(home), &unit_file(command))?;
        run_checked(systemctl, &["daemon-reload"])?;
        // The start at login is not the start now: a unit that cannot be
        // enabled still runs until the next login.
        if let Err(error) = run_checked(systemctl, &["enable", UNIT]) {
            tracing::warn!(%error, "the agent does not start at login");
        }
        // A unit that runs gets the new program and config.
        run_checked(systemctl, &["restart", UNIT])?;
        Ok(Entry::SystemdUnit)
    } else {
        write_entry(&desktop_entry_path(home), &desktop_entry(command))?;
        background
            .start(program, arguments)
            .map_err(AutostartError::StartBackground)?;
        Ok(Entry::OwnProcess)
    }
}

/// Stops the agent. The unit file and the entries stay: it starts again at
/// the next login. `false`: none ran.
fn stop_agent(
    home: &Path,
    systemctl: &mut impl Systemctl,
    background: &mut impl Background,
) -> Result<bool, AutostartError> {
    let mut stopped = false;
    if unit_path(home).exists() {
        match systemctl.run(&["is-active", "--quiet", UNIT]) {
            Ok(output) => {
                stopped = output.success;
                if stopped {
                    run_checked(systemctl, &["stop", UNIT])?;
                }
            }
            // No systemctl: no systemd started it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
    }
    stopped |= background.stop().map_err(AutostartError::StopRunning)?;
    Ok(stopped)
}

/// Retires what an older program ran: its unit stops, goes out of the start
/// at login and goes, and its XDG autostart entry goes. Its process of its
/// own stops with the agent's ([`crate::agent::instance::stop_running`]).
/// `true`: something went.
fn retire_older(home: &Path, systemctl: &mut impl Systemctl) -> Result<bool, AutostartError> {
    let mut retired = false;
    let older_unit = older_unit_path(home);
    if older_unit.exists() {
        match systemctl.run(&["disable", "--now", OLDER_UNIT]) {
            Ok(output) if output.success => {}
            // A unit that systemd no longer knows is retired as well. Any
            // other refusal keeps the file, for systemd still has the unit.
            Ok(output) if !unknown_unit(&output.stderr) => {
                return Err(LinuxError::Systemctl(io::Error::other(format!(
                    "systemctl disable --now {OLDER_UNIT}: {}",
                    output.stderr.trim()
                )))
                .into());
            }
            Ok(_) => {}
            // No systemctl: no systemd runs it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
        remove_entry(&older_unit)?;
        // Not important: systemd forgets the removed unit at its next reload.
        let _ = systemctl.run(&["daemon-reload"]);
        retired = true;
    }
    retired |= remove_entry(&older_desktop_entry_path(home))?;
    Ok(retired)
}

/// systemd says that it does not know the unit.
fn unknown_unit(stderr: &str) -> bool {
    stderr.contains("does not exist")
        || stderr.contains("not loaded")
        || stderr.contains("not found")
}

/// Reads whether the agent runs: its unit is active, or `process_runs` (a
/// process of its own holds the lock).
fn agent_status(
    home: &Path,
    systemctl: &mut impl Systemctl,
    process_runs: bool,
) -> Result<super::Status, AutostartError> {
    let mut running = process_runs;
    if !running && unit_path(home).exists() {
        match systemctl.run(&["is-active", "--quiet", UNIT]) {
            Ok(output) => running = output.success,
            // No systemctl: no systemd runs it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
    }
    Ok(super::Status { running })
}

/// Stops the agent and removes its unit and its entry, and what an older
/// program ran. Nothing to stop or remove is not an error.
fn stop_and_remove(
    home: &Path,
    systemctl: &mut impl Systemctl,
    background: &mut impl Background,
) -> Result<Removal, AutostartError> {
    let unit_path = unit_path(home);
    let mut stopped = false;
    if unit_path.exists() {
        match systemctl.run(&["is-active", "--quiet", UNIT]) {
            Ok(output) => {
                stopped = output.success;
                run_checked(systemctl, &["disable", "--now", UNIT])?;
            }
            // No systemctl: no systemd started it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
        remove_entry(&unit_path)?;
        // Not important: systemd forgets the removed unit at its next reload.
        let _ = systemctl.run(&["daemon-reload"]);
    }
    stopped |= background.stop().map_err(AutostartError::StopRunning)?;
    remove_entry(&desktop_entry_path(home))?;
    retire_older(home, systemctl)?;
    Ok(Removal { stopped })
}

/// A systemd user manager answers: the session has one.
fn has_user_session(systemctl: &mut impl Systemctl) -> bool {
    systemctl
        .run(&["show-environment"])
        .is_ok_and(|output| output.success)
}

fn run_checked(systemctl: &mut impl Systemctl, arguments: &[&str]) -> Result<(), AutostartError> {
    let output = systemctl.run(arguments).map_err(LinuxError::Systemctl)?;
    if output.success {
        return Ok(());
    }
    Err(LinuxError::SystemctlFailed {
        command: arguments.join(" "),
        reason: output.stderr,
    }
    .into())
}

fn unit_path(home: &Path) -> PathBuf {
    home.join(".config/systemd/user").join(UNIT)
}

fn desktop_entry_path(home: &Path) -> PathBuf {
    home.join(".config/autostart").join(DESKTOP_ENTRY)
}

fn older_unit_path(home: &Path) -> PathBuf {
    home.join(".config/systemd/user").join(OLDER_UNIT)
}

fn older_desktop_entry_path(home: &Path) -> PathBuf {
    home.join(".config/autostart").join(OLDER_DESKTOP_ENTRY)
}

fn write_entry(path: &Path, text: &str) -> Result<(), LinuxError> {
    super::write_entry(path, text).map_err(|source| LinuxError::WriteEntry {
        path: path.to_owned(),
        source,
    })
}

fn remove_entry(path: &Path) -> Result<bool, LinuxError> {
    super::remove_if_present(path).map_err(|source| LinuxError::RemoveEntry {
        path: path.to_owned(),
        source,
    })
}

/// The command of the unit, before its quoting.
struct ExecCommand<'a> {
    /// The program and its arguments.
    argv: Vec<&'a str>,
    search_path: Option<&'a str>,
}

fn exec_command<'a>(
    options: &'a Options<'_>,
    program: &'a Path,
    arguments: &'a [std::ffi::OsString],
) -> Result<ExecCommand<'a>, AutostartError> {
    Ok(ExecCommand {
        argv: start_command(program, arguments, ENTRY)?,
        search_path: match &options.search_path {
            Some(search_path) => Some(utf8(search_path, ENTRY)?),
            None => None,
        },
    })
}

/// The systemd user unit. `Restart=on-failure`, as `KeepAlive` with launchd:
/// an agent that ends with a failure starts again; one that `systemctl`
/// stops does not. `[Install]`: the enabled unit starts at each login, with
/// the session of the user.
fn unit_file(command: &ExecCommand<'_>) -> String {
    let exec_start: Vec<String> = command.argv.iter().copied().map(systemd_quote).collect();
    let environment = match command.search_path {
        Some(search_path) => format!(
            "Environment={}\n",
            systemd_quote_environment(&format!("PATH={search_path}"))
        ),
        None => String::new(),
    };
    format!(
        "[Unit]\n\
         Description={NAME}\n\
         \n\
         [Service]\n\
         ExecStart={}\n\
         Restart=on-failure\n\
         RestartSec=10\n\
         {environment}\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        exec_start.join(" ")
    )
}

/// The XDG autostart entry of the agent, for a session with no systemd: the
/// desktop starts the agent at each login. The `PATH` of the agent is the
/// one of the session there.
fn desktop_entry(command: &ExecCommand<'_>) -> String {
    let exec: Vec<String> = command
        .argv
        .iter()
        .copied()
        .map(crate::links::register::exec_word)
        .collect();
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name={NAME}\n\
         Exec={}\n\
         NoDisplay=true\n\
         Terminal=false\n\
         X-GNOME-Autostart-enabled=true\n",
        exec.join(" ")
    )
}

/// One word of `ExecStart=`: in double quotes, with `\` and `"` escaped, `%`
/// (a specifier) as `%%`, and `$` (a variable) as `$$`.
fn systemd_quote(word: &str) -> String {
    let escaped = word
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
        .replace('$', "$$");
    format!("\"{escaped}\"")
}

/// The value of `Environment=`: as [`systemd_quote`], but `$` stays: it is not
/// a variable there.
fn systemd_quote_environment(assignment: &str) -> String {
    let escaped = assignment
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!("\"{escaped}\"")
}

/// The real `systemctl --user` of the user who runs the program.
#[cfg(target_os = "linux")]
struct SystemSystemctl;

#[cfg(target_os = "linux")]
impl Systemctl for SystemSystemctl {
    fn run(&mut self, arguments: &[&str]) -> io::Result<CommandOutput> {
        super::run_tool("systemctl", ["--user"].iter().chain(arguments))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::fs;

    use super::*;
    use crate::layout;

    /// Records the `systemctl --user` calls and answers each with the next
    /// prepared result (success when none is left). `missing`: there is no
    /// `systemctl`.
    #[derive(Default)]
    struct SystemctlRecorder {
        calls: Vec<String>,
        answers: VecDeque<bool>,
        missing: bool,
    }

    impl SystemctlRecorder {
        fn answering(answers: &[bool]) -> Self {
            Self {
                answers: answers.iter().copied().collect(),
                ..Self::default()
            }
        }
    }

    impl Systemctl for SystemctlRecorder {
        fn run(&mut self, arguments: &[&str]) -> io::Result<CommandOutput> {
            if self.missing {
                return Err(io::ErrorKind::NotFound.into());
            }
            self.calls.push(arguments.join(" "));
            let success = self.answers.pop_front().unwrap_or(true);
            Ok(CommandOutput {
                success,
                stdout: String::new(),
                stderr: if success {
                    String::new()
                } else {
                    "refused".to_owned()
                },
            })
        }
    }

    #[derive(Default)]
    struct BackgroundRecorder {
        calls: Vec<String>,
        running: bool,
    }

    impl Background for BackgroundRecorder {
        fn stop(&mut self) -> io::Result<bool> {
            self.calls.push("stop".to_owned());
            Ok(std::mem::take(&mut self.running))
        }

        fn start(&mut self, program: &Path, arguments: &[OsString]) -> io::Result<()> {
            let mut call = vec![program.to_string_lossy().into_owned()];
            call.extend(arguments.iter().map(|a| a.to_string_lossy().into_owned()));
            self.calls.push(format!("start {}", call.join(" ")));
            self.running = true;
            Ok(())
        }
    }

    struct Fixture {
        home: tempfile::TempDir,
        downloaded: PathBuf,
        config_path: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let home = tempfile::tempdir().expect("temp home");
            let downloaded = home.path().join("archestra");
            fs::write(&downloaded, b"program").expect("write");
            let config_path = layout::bridge_config_path(home.path());
            Self {
                home,
                downloaded,
                config_path,
            }
        }

        fn options(&self) -> Options<'_> {
            Options {
                home: self.home.path(),
                current_program: &self.downloaded,
                config_path: None,
                search_path: Some(OsString::from("/home/anna/.nvm/bin:/usr/bin:/bin")),
            }
        }
    }

    /// What an older program left: its unit and its XDG autostart entry.
    fn write_older(home: &Path) {
        write_entry(&older_unit_path(home), "old unit").expect("write");
        write_entry(&older_desktop_entry_path(home), "old entry").expect("write");
    }

    #[test]
    fn a_start_with_systemd_enables_the_unit_and_retires_the_older_one() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_older(home);
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder::default();

        let started =
            install_and_start(&fixture.options(), &mut systemctl, &mut background).expect("start");

        assert_eq!(started, Entry::SystemdUnit);
        assert_eq!(
            systemctl.calls,
            [
                "show-environment",
                "daemon-reload",
                "enable archestra-agent.service",
                "restart archestra-agent.service",
                // The older unit goes once the agent runs.
                "disable --now archestra-mcp-bridge.service",
                "daemon-reload",
            ]
        );
        assert_eq!(background.calls, ["stop"]);
        assert!(!older_unit_path(home).exists());
        assert!(!older_desktop_entry_path(home).exists());
        let program = layout::program_path(home);
        assert_eq!(fs::read(&program).expect("read"), b"program");
        let unit = fs::read_to_string(unit_path(home)).expect("read");
        assert_eq!(
            unit,
            format!(
                "[Unit]\nDescription=Archestra agent\n\n[Service]\nExecStart=\"{}\" \"background\"\nRestart=on-failure\nRestartSec=10\nEnvironment=\"PATH=/home/anna/.nvm/bin:/usr/bin:/bin\"\n\n[Install]\nWantedBy=default.target\n",
                program.display(),
            )
        );
        assert!(
            !desktop_entry_path(home).exists(),
            "systemd starts it at login"
        );

        // A later start: nothing of an older program is left.
        let mut systemctl = SystemctlRecorder::default();
        install_and_start(&fixture.options(), &mut systemctl, &mut background).expect("start");
        assert_eq!(
            systemctl.calls,
            [
                "show-environment",
                "daemon-reload",
                "enable archestra-agent.service",
                "restart archestra-agent.service",
            ]
        );
    }

    #[test]
    fn with_no_systemd_session_it_starts_a_process_of_its_own_and_at_login() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&older_desktop_entry_path(home), "old").expect("write");
        let mut systemctl = SystemctlRecorder::answering(&[false]);
        let mut background = BackgroundRecorder::default();

        let started =
            install_and_start(&fixture.options(), &mut systemctl, &mut background).expect("start");

        assert_eq!(started, Entry::OwnProcess);
        assert_eq!(systemctl.calls, ["show-environment"]);
        let program = layout::program_path(home);
        assert_eq!(
            background.calls,
            [
                "stop".to_owned(),
                format!("start {} background", program.display()),
            ]
        );
        assert!(!unit_path(home).exists());
        assert!(!older_desktop_entry_path(home).exists());
        let entry = fs::read_to_string(desktop_entry_path(home)).expect("the entry at login");
        assert!(entry.contains("\nName=Archestra agent\n"), "{entry}");
        assert!(
            entry.contains(&format!("\nExec={} background\n", program.display())),
            "{entry}"
        );

        // No systemctl at all: it runs all the same.
        let fixture = Fixture::new();
        let mut systemctl = SystemctlRecorder {
            missing: true,
            ..SystemctlRecorder::default()
        };
        let mut background = BackgroundRecorder::default();
        let started =
            install_and_start(&fixture.options(), &mut systemctl, &mut background).expect("start");
        assert_eq!(started, Entry::OwnProcess);
        assert!(background.running);
    }

    /// An MCP bridge that the person pinned to another config file is the
    /// one part of it in the command of the agent.
    #[test]
    fn a_pinned_config_of_the_mcp_bridge_is_named() {
        let fixture = Fixture::new();
        let options = Options {
            config_path: Some(&fixture.config_path),
            ..fixture.options()
        };
        install_and_start(
            &options,
            &mut SystemctlRecorder::default(),
            &mut BackgroundRecorder::default(),
        )
        .expect("start");
        let unit = fs::read_to_string(unit_path(fixture.home.path())).expect("read");
        assert!(
            unit.contains(&format!(
                "\"background\" \"--config\" \"{}\"",
                fixture.config_path.display()
            )),
            "{unit}"
        );
    }

    #[test]
    fn a_failed_systemctl_is_an_error() {
        let fixture = Fixture::new();
        // show-environment works, daemon-reload fails.
        let mut systemctl = SystemctlRecorder::answering(&[true, false]);
        let error = install_and_start(
            &fixture.options(),
            &mut systemctl,
            &mut BackgroundRecorder::default(),
        )
        .expect_err("daemon-reload failed");
        assert!(matches!(
            error,
            AutostartError::Linux(LinuxError::SystemctlFailed { command, reason })
                if command == "daemon-reload" && reason == "refused"
        ));
    }

    #[test]
    fn stop_stops_the_unit_and_keeps_its_file() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&unit_path(home), "unit").expect("write");
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder::default();

        assert!(stop_agent(home, &mut systemctl, &mut background).expect("stop"));

        assert_eq!(
            systemctl.calls,
            [
                "is-active --quiet archestra-agent.service",
                "stop archestra-agent.service",
            ]
        );
        assert!(unit_path(home).exists());

        // A unit that does not run is not stopped again.
        let mut systemctl = SystemctlRecorder::answering(&[false]);
        assert!(!stop_agent(home, &mut systemctl, &mut background).expect("stop"));
        assert_eq!(
            systemctl.calls,
            ["is-active --quiet archestra-agent.service"]
        );
    }

    #[test]
    fn stop_finds_the_process_of_its_own() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder {
            running: true,
            ..BackgroundRecorder::default()
        };

        assert!(stop_agent(home, &mut systemctl, &mut background).expect("stop"));

        // No unit: systemd is not asked.
        assert!(systemctl.calls.is_empty());
    }

    /// The tray icon takes the older program's agent out of the start at
    /// login: its unit is disabled, not stopped, and its file stays until a
    /// start of this agent replaces it.
    #[test]
    fn the_tray_leaves_the_older_unit_running_until_a_start() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        let mut systemctl = SystemctlRecorder::default();
        assert!(!leave_older_login(home, &mut systemctl).expect("nothing older"));
        write_older(home);
        assert!(leave_older_login(home, &mut systemctl).expect("leave"));
        assert_eq!(systemctl.calls, ["disable archestra-mcp-bridge.service"]);
        assert!(older_unit_path(home).exists());
        assert!(!older_desktop_entry_path(home).exists());
    }

    /// Retiring what an older program ran leaves the agent's own unit and
    /// entry as they are.
    #[test]
    fn retiring_the_older_program_leaves_the_agent_alone() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&unit_path(home), "unit").expect("write");
        write_entry(&desktop_entry_path(home), "entry").expect("write");
        let mut systemctl = SystemctlRecorder::default();
        assert!(!retire_older(home, &mut systemctl).expect("nothing older"));
        assert!(systemctl.calls.is_empty());

        write_older(home);
        assert!(retire_older(home, &mut systemctl).expect("retire"));
        assert_eq!(
            systemctl.calls,
            [
                "disable --now archestra-mcp-bridge.service",
                "daemon-reload"
            ]
        );
        assert!(!older_unit_path(home).exists());
        assert!(!older_desktop_entry_path(home).exists());
        assert!(unit_path(home).exists());
        assert!(desktop_entry_path(home).exists());
    }

    #[test]
    fn status_asks_systemd_or_looks_at_the_process() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        // Nothing is there, and no process runs.
        let mut systemctl = SystemctlRecorder::default();
        assert_eq!(
            agent_status(home, &mut systemctl, false).expect("status"),
            crate::agent::autostart::Status { running: false }
        );
        assert!(systemctl.calls.is_empty());

        // A unit that is active.
        write_entry(&unit_path(home), "unit").expect("write");
        let mut systemctl = SystemctlRecorder::answering(&[true]);
        assert_eq!(
            agent_status(home, &mut systemctl, false).expect("status"),
            crate::agent::autostart::Status { running: true }
        );
        assert_eq!(
            systemctl.calls,
            ["is-active --quiet archestra-agent.service"]
        );

        // No systemd session: a process of its own.
        let fixture = Fixture::new();
        assert_eq!(
            agent_status(fixture.home.path(), &mut SystemctlRecorder::default(), true)
                .expect("status"),
            crate::agent::autostart::Status { running: true }
        );
    }

    #[test]
    fn remove_disables_the_unit_and_removes_the_entries_and_the_older_ones() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&unit_path(home), "unit").expect("write");
        write_entry(&desktop_entry_path(home), "entry").expect("write");
        write_older(home);
        fs::create_dir_all(fixture.config_path.parent().expect("parent")).expect("mkdir");
        fs::write(&fixture.config_path, "config").expect("write");
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder::default();

        let removal = stop_and_remove(home, &mut systemctl, &mut background).expect("stop");

        assert_eq!(removal, Removal { stopped: true });
        assert_eq!(
            systemctl.calls,
            [
                "is-active --quiet archestra-agent.service",
                "disable --now archestra-agent.service",
                "daemon-reload",
                "disable --now archestra-mcp-bridge.service",
                "daemon-reload",
            ]
        );
        assert_eq!(background.calls, ["stop"]);
        for gone in [
            unit_path(home),
            desktop_entry_path(home),
            older_unit_path(home),
            older_desktop_entry_path(home),
        ] {
            assert!(!gone.exists(), "{}", gone.display());
        }
        // The files of the MCP bridge are not the business of this function.
        assert!(fixture.config_path.exists());
    }

    #[test]
    fn remove_finds_the_agent_of_the_autostart_entry() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&desktop_entry_path(home), "entry").expect("write");
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder {
            running: true,
            ..BackgroundRecorder::default()
        };

        let removal = stop_and_remove(home, &mut systemctl, &mut background).expect("stop");

        assert_eq!(removal, Removal { stopped: true });
        // No unit: systemd is not asked.
        assert!(systemctl.calls.is_empty());
        assert!(!desktop_entry_path(home).exists());

        let again = stop_and_remove(home, &mut systemctl, &mut background).expect("again");
        assert_eq!(again, Removal { stopped: false });
    }

    #[test]
    fn quoting_escapes_specifiers_variables_and_quotes() {
        assert_eq!(
            systemd_quote(r#"/home/a b/100%/$x/"q"\"#),
            r#""/home/a b/100%%/$$x/\"q\"\\""#
        );
        assert_eq!(
            systemd_quote_environment("PATH=/opt/50%/$bin"),
            r#""PATH=/opt/50%%/$bin""#
        );
    }

    #[test]
    fn no_search_path_no_environment() {
        let command = ExecCommand {
            argv: vec!["/h/archestra", "bridge", "start"],
            search_path: None,
        };
        assert!(!unit_file(&command).contains("Environment="));
    }

    #[test]
    fn a_downloaded_program_starts_in_a_unit_of_its_own_with_the_path_of_the_agent() {
        let arguments: Vec<OsString> = ["bridge", "start", "--config", "/h/config.yaml"]
            .into_iter()
            .map(OsString::from)
            .collect();
        let run = |search_path: Option<&str>| -> Vec<String> {
            systemd_run_arguments(
                Path::new("/h/.archestra/bin/archestra-update"),
                &arguments,
                search_path.map(std::ffi::OsStr::new),
            )
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect()
        };
        assert_eq!(
            run(Some("/home/u/.nvm/bin:/usr/bin")),
            [
                "--user",
                "--collect",
                "--quiet",
                "--description=Archestra agent update",
                "--setenv=PATH=/home/u/.nvm/bin:/usr/bin",
                "--",
                "/h/.archestra/bin/archestra-update",
                "bridge",
                "start",
                "--config",
                "/h/config.yaml",
            ]
        );
        // No `PATH` in the agent: the unit has the one of systemd.
        assert!(
            !run(None)
                .iter()
                .any(|argument| argument.starts_with("--setenv"))
        );
    }
}
