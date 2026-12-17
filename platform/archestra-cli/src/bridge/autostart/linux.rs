//! The MCP bridge on Linux: a copy of the program in
//! `~/.archestra/bin/archestra` that runs in one of two ways:
//!
//! - With a systemd user session (most desktops): the user unit
//!   `~/.config/systemd/user/archestra-mcp-bridge.service`. systemd starts and
//!   stops it with all its processes. The unit is never enabled: it does not
//!   start at login.
//! - With no systemd user session: a process of its own
//!   ([`super::Background`]).
//!
//! Older programs put the MCP bridge in the start at login: an enabled unit,
//! or the XDG autostart entry `~/.config/autostart/archestra-mcp-bridge.desktop`.
//! [`remove_from_login`] takes both out, and each start does it too.
//!
//! [`install_and_start`] and [`stop_bridge`] start and stop the MCP bridge,
//! and [`stop_and_remove`] removes all of it. The parts take the home folder,
//! a [`Systemctl`] and a [`Background`], so that a test never writes to the
//! real home folder or talks to the real systemd.

use std::io;
use std::path::{Path, PathBuf};

use super::{
    AutostartError, Background, CommandOutput, Options, Removal, background_arguments,
    install_program, start_command, utf8,
};

/// The name of the systemd user unit, and of the XDG autostart entry of an
/// older program.
const UNIT: &str = "archestra-mcp-bridge.service";
const DESKTOP_ENTRY: &str = "archestra-mcp-bridge.desktop";
const NAME: &str = "Archestra MCP bridge";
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

/// What runs the MCP bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Entry {
    SystemdUnit,
    OwnProcess,
}

/// `archestra bridge start` on Linux.
#[cfg(target_os = "linux")]
pub(super) fn start(options: &Options<'_>) -> Result<(), AutostartError> {
    let mut background = super::SystemBackground { home: options.home };
    install_and_start(options, &mut SystemSystemctl, &mut background).map(drop)
}

/// `archestra bridge stop` on Linux.
#[cfg(target_os = "linux")]
pub(super) fn stop(home: &Path) -> Result<bool, AutostartError> {
    stop_bridge(
        home,
        &mut SystemSystemctl,
        &mut super::SystemBackground { home },
    )
}

/// Takes the MCP bridge of an older program out of the start at login on
/// Linux.
#[cfg(target_os = "linux")]
pub(super) fn remove_login(home: &Path) -> Result<bool, AutostartError> {
    remove_from_login(home, &mut SystemSystemctl)
}

/// `archestra bridge status` on Linux.
#[cfg(target_os = "linux")]
pub(super) fn status(home: &Path) -> Result<super::Status, AutostartError> {
    let process_runs = crate::bridge::instance::is_running(home).unwrap_or(false);
    bridge_status(home, &mut SystemSystemctl, process_runs)
}

/// The MCP bridge part of `archestra uninstall` on Linux.
#[cfg(target_os = "linux")]
pub(super) fn remove(home: &Path) -> Result<Removal, AutostartError> {
    stop_and_remove(
        home,
        &mut SystemSystemctl,
        &mut super::SystemBackground { home },
    )
}

/// Starts a program that an update downloaded (see
/// [`super::start_downloaded_program`]). The MCP bridge that calls it is in
/// the systemd unit when the session has a systemd user manager: the program
/// then starts in a unit of its own, with `systemd-run --user`. A process
/// that the MCP bridge starts itself stays in the unit of the MCP bridge,
/// whatever its process group, and systemd ends it with that unit.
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
/// the `PATH` of the MCP bridge: the program writes it to the unit of the MCP
/// bridge again, and a unit of `systemd-run` has only the short `PATH` of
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

/// Copies the program and starts the MCP bridge in the background now. The
/// start at login of an older program goes. Returns what runs it.
fn install_and_start(
    options: &Options<'_>,
    systemctl: &mut impl Systemctl,
    background: &mut impl Background,
) -> Result<Entry, AutostartError> {
    let home = options.home;
    let program = install_program(home, options.current_program)?;
    let arguments = background_arguments(options.config_path);
    let command = exec_command(options, &program, &arguments)?;
    // An MCP bridge that an earlier start made a process of its own would
    // keep the lock, and the new one would end at once.
    background.stop().map_err(AutostartError::StopRunning)?;

    if has_user_session(systemctl) {
        write_entry(&unit_path(home), &unit_file(&command))?;
        run_checked(systemctl, &["daemon-reload"])?;
        remove_from_login(home, systemctl)?;
        // A unit that runs gets the new program and config.
        run_checked(systemctl, &["restart", UNIT])?;
        Ok(Entry::SystemdUnit)
    } else {
        remove_entry(&desktop_entry_path(home))?;
        background
            .start(&program, &arguments)
            .map_err(AutostartError::StartBackground)?;
        Ok(Entry::OwnProcess)
    }
}

/// Stops the MCP bridge. The unit file stays. `false`: none ran.
fn stop_bridge(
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

/// Removes the start at login of an older program: disables the unit and
/// removes the XDG autostart entry. The unit file stays (systemd runs the MCP
/// bridge from it), and an MCP bridge that runs keeps running. `false`: it
/// was not in the start at login.
fn remove_from_login(home: &Path, systemctl: &mut impl Systemctl) -> Result<bool, AutostartError> {
    let mut removed = false;
    if unit_path(home).exists() {
        match systemctl.run(&["is-enabled", "--quiet", UNIT]) {
            Ok(output) => {
                removed = output.success;
                if removed {
                    run_checked(systemctl, &["disable", UNIT])?;
                }
            }
            // No systemctl: no systemd starts it.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(LinuxError::Systemctl(error).into()),
        }
    }
    removed |= remove_entry(&desktop_entry_path(home))?;
    Ok(removed)
}

/// Reads whether the MCP bridge runs: the unit is active, or `process_runs`
/// (a process of its own holds the lock).
fn bridge_status(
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

/// Stops the MCP bridge and removes the unit and both entries. Nothing to
/// stop or remove is not an error.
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

/// The systemd user unit. No `Restart=`: as with launchd, an MCP bridge that
/// was signed out ends and waits for the user, instead of a sign-in each few
/// seconds. No `[Install]`: the unit is never enabled, so it does not start
/// at login.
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
         {environment}",
        exec_start.join(" ")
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
                config_path: &self.config_path,
                search_path: Some(OsString::from("/home/anna/.nvm/bin:/usr/bin:/bin")),
            }
        }
    }

    #[test]
    fn a_start_with_systemd_writes_and_restarts_the_unit_and_never_enables_it() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        // The start at login of an older program: an enabled unit.
        write_entry(&unit_path(home), "old unit").expect("write");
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
                "is-enabled --quiet archestra-mcp-bridge.service",
                "disable archestra-mcp-bridge.service",
                "restart archestra-mcp-bridge.service",
            ]
        );
        assert_eq!(background.calls, ["stop"]);
        let program = layout::program_path(home);
        assert_eq!(fs::read(&program).expect("read"), b"program");
        let unit = fs::read_to_string(unit_path(home)).expect("read");
        assert_eq!(
            unit,
            format!(
                "[Unit]\nDescription=Archestra MCP bridge\n\n[Service]\nExecStart=\"{}\" \"background\" \"--config\" \"{}\"\nEnvironment=\"PATH=/home/anna/.nvm/bin:/usr/bin:/bin\"\n",
                program.display(),
                fixture.config_path.display()
            )
        );

        // A unit that is not enabled is not disabled again.
        let mut systemctl = SystemctlRecorder::answering(&[true, true, false]);
        install_and_start(&fixture.options(), &mut systemctl, &mut background).expect("start");
        assert_eq!(
            systemctl.calls,
            [
                "show-environment",
                "daemon-reload",
                "is-enabled --quiet archestra-mcp-bridge.service",
                "restart archestra-mcp-bridge.service",
            ]
        );
    }

    #[test]
    fn with_no_systemd_session_it_starts_a_process_of_its_own() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        // The start at login of an older program: the XDG autostart entry.
        write_entry(&desktop_entry_path(home), "old").expect("write");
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
                format!(
                    "start {} background --config {}",
                    program.display(),
                    fixture.config_path.display()
                ),
            ]
        );
        assert!(!unit_path(home).exists());
        assert!(
            !desktop_entry_path(home).exists(),
            "nothing starts at login"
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

        assert!(stop_bridge(home, &mut systemctl, &mut background).expect("stop"));

        assert_eq!(
            systemctl.calls,
            [
                "is-active --quiet archestra-mcp-bridge.service",
                "stop archestra-mcp-bridge.service",
            ]
        );
        assert!(unit_path(home).exists());

        // A unit that does not run is not stopped again.
        let mut systemctl = SystemctlRecorder::answering(&[false]);
        assert!(!stop_bridge(home, &mut systemctl, &mut background).expect("stop"));
        assert_eq!(
            systemctl.calls,
            ["is-active --quiet archestra-mcp-bridge.service"]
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

        assert!(stop_bridge(home, &mut systemctl, &mut background).expect("stop"));

        // No unit: systemd is not asked.
        assert!(systemctl.calls.is_empty());
    }

    #[test]
    fn remove_from_login_disables_the_unit_and_removes_the_autostart_entry() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&unit_path(home), "unit").expect("write");
        write_entry(&desktop_entry_path(home), "entry").expect("write");

        let mut systemctl = SystemctlRecorder::default();
        assert!(remove_from_login(home, &mut systemctl).expect("remove"));
        assert_eq!(
            systemctl.calls,
            [
                "is-enabled --quiet archestra-mcp-bridge.service",
                "disable archestra-mcp-bridge.service",
            ]
        );
        // systemd still runs the MCP bridge from the unit file.
        assert!(unit_path(home).exists());
        assert!(!desktop_entry_path(home).exists());

        // Not enabled, no entry: nothing to remove.
        let mut systemctl = SystemctlRecorder::answering(&[false]);
        assert!(!remove_from_login(home, &mut systemctl).expect("remove again"));
    }

    #[test]
    fn status_asks_systemd_or_looks_at_the_process() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        // Nothing is there, and no process runs.
        let mut systemctl = SystemctlRecorder::default();
        assert_eq!(
            bridge_status(home, &mut systemctl, false).expect("status"),
            crate::bridge::autostart::Status { running: false }
        );
        assert!(systemctl.calls.is_empty());

        // A unit that is active.
        write_entry(&unit_path(home), "unit").expect("write");
        let mut systemctl = SystemctlRecorder::answering(&[true]);
        assert_eq!(
            bridge_status(home, &mut systemctl, false).expect("status"),
            crate::bridge::autostart::Status { running: true }
        );
        assert_eq!(
            systemctl.calls,
            ["is-active --quiet archestra-mcp-bridge.service"]
        );

        // No systemd session: a process of its own.
        let fixture = Fixture::new();
        assert_eq!(
            bridge_status(fixture.home.path(), &mut SystemctlRecorder::default(), true)
                .expect("status"),
            crate::bridge::autostart::Status { running: true }
        );
    }

    #[test]
    fn remove_disables_the_unit_and_removes_both_entries() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        write_entry(&unit_path(home), "unit").expect("write");
        write_entry(&desktop_entry_path(home), "entry").expect("write");
        fs::create_dir_all(fixture.config_path.parent().expect("parent")).expect("mkdir");
        fs::write(&fixture.config_path, "config").expect("write");
        let mut systemctl = SystemctlRecorder::default();
        let mut background = BackgroundRecorder::default();

        let removal = stop_and_remove(home, &mut systemctl, &mut background).expect("stop");

        assert_eq!(removal, Removal { stopped: true });
        assert_eq!(
            systemctl.calls,
            [
                "is-active --quiet archestra-mcp-bridge.service",
                "disable --now archestra-mcp-bridge.service",
                "daemon-reload",
            ]
        );
        assert_eq!(background.calls, ["stop"]);
        assert!(!unit_path(home).exists());
        assert!(!desktop_entry_path(home).exists());
        // The files of the MCP bridge are not the business of this function.
        assert!(fixture.config_path.exists());
    }

    #[test]
    fn remove_finds_the_bridge_of_the_autostart_entry() {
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
    fn a_downloaded_program_starts_in_a_unit_of_its_own_with_the_path_of_the_bridge() {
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
                "--description=Archestra MCP bridge update",
                "--setenv=PATH=/home/u/.nvm/bin:/usr/bin",
                "--",
                "/h/.archestra/bin/archestra-update",
                "bridge",
                "start",
                "--config",
                "/h/config.yaml",
            ]
        );
        // No `PATH` in the MCP bridge: the unit has the one of systemd.
        assert!(
            !run(None)
                .iter()
                .any(|argument| argument.starts_with("--setenv"))
        );
    }
}
