//! The agent on macOS: the copy of the program in `~/.archestra/bin/` that
//! launchd runs as the job `ai.archestra.agent`.
//!
//! launchd starts a job from a LaunchAgent file. [`install_and_start`] writes
//! that file to `~/Library/LaunchAgents`, which launchd reads at each login,
//! and makes launchd start it at once: the agent runs from now on, and from
//! each login. [`stop_job`] makes launchd stop the job and keeps the file.
//!
//! An older program ran the job `ai.archestra.mcp-bridge`, named after the
//! MCP bridge, from a LaunchAgent in `~/.archestra/mcp-bridge/` (or, older
//! still, in `~/Library/LaunchAgents`). Each start, the removal and
//! [`leave_login`] retire it: launchd lets the job go, then its files go.
//!
//! launchd runs the agent, so the OS gives the permissions of its MCP
//! servers to `archestra`, the process at the top of the chain, and not to a
//! terminal application.
//!
//! The functions take the home folder and a [`Launchctl`], so that a test
//! never writes to the real home folder or talks to the real launchd.

use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{
    AutostartError, CommandOutput, Options, Removal, Status, background_arguments, install_program,
    remove_if_present, run_tool, start_command, utf8, write_entry,
};
use crate::bridge::files;
use crate::bridge::wait::wait_until;
use crate::layout;

/// The name of the launchd job of the agent.
const LABEL: &str = "ai.archestra.agent";
/// The name of the job of an older program.
const OLDER_LABEL: &str = "ai.archestra.mcp-bridge";
/// What holds the paths, for the error of a path that is not UTF-8.
const ENTRY: &str = "a LaunchAgent";

/// How long [`start_now`] tries, and the pause between two tries. launchd
/// takes no new job until the process of the old one is gone, and
/// `bootout` does not wait for that. An agent that was asked to stop ends
/// in at most 2.5 seconds, when it lets an apply of a Nocturne proposal end
/// ([`crate::background`]).
const START_WAIT: Duration = Duration::from_secs(6);
const START_RETRY_PAUSE: Duration = Duration::from_millis(300);

#[derive(Debug, thiserror::Error)]
pub enum LaunchdError {
    #[error("cannot write the LaunchAgent {path}: {source}")]
    WriteAgent { path: PathBuf, source: io::Error },
    #[error("cannot remove the LaunchAgent {path}: {source}")]
    RemoveAgent { path: PathBuf, source: io::Error },
    #[error("cannot run launchctl: {0}")]
    Launchctl(#[source] io::Error),
    #[error("launchd did not start the LaunchAgent {path}: {reason}")]
    StartAgent { path: PathBuf, reason: String },
    #[error("launchd did not stop archestra in the background: {reason}")]
    StopAgent { reason: String },
}

/// Starts the agent on macOS, now and at each login.
pub(super) fn start(options: &Options<'_>) -> Result<(), AutostartError> {
    install_and_start(options, &mut SystemLaunchctl)
}

/// Stops the agent on macOS. Its LaunchAgent stays.
pub(super) fn stop(_home: &Path) -> Result<bool, AutostartError> {
    stop_job(&mut SystemLaunchctl, LABEL)
}

/// Retires the job of an older program where it is in the start at login.
/// The tray icon calls it at each start.
pub(super) fn remove_login(home: &Path) -> Result<bool, AutostartError> {
    leave_login(&mut SystemLaunchctl, home)
}

/// Whether the agent runs on macOS.
pub(super) fn status(_home: &Path) -> Result<Status, AutostartError> {
    job_status(&mut SystemLaunchctl)
}

/// Whether the agent of this program runs (an older program's does not
/// count).
pub(super) fn agent_runs(_home: &Path) -> Result<bool, AutostartError> {
    job_running(&mut SystemLaunchctl, LABEL)
}

/// The agent part of `archestra uninstall` on macOS.
pub(super) fn remove(home: &Path) -> Result<Removal, AutostartError> {
    stop_and_remove(&mut SystemLaunchctl, home)
}

/// The `launchctl` of the user. [`SystemLaunchctl`] runs the real one; a
/// test gives a recorder.
trait Launchctl {
    /// The launchd domain of the user, for example `gui/501`.
    fn domain(&self) -> String;
    /// Runs `launchctl` with these arguments.
    fn run(&mut self, arguments: &[&OsStr]) -> io::Result<CommandOutput>;
}

/// The real `launchctl`, in the GUI domain of the user who runs the program.
struct SystemLaunchctl;

impl Launchctl for SystemLaunchctl {
    fn domain(&self) -> String {
        format!("gui/{}", rustix::process::getuid().as_raw())
    }

    fn run(&mut self, arguments: &[&OsStr]) -> io::Result<CommandOutput> {
        run_tool("launchctl", arguments)
    }
}

/// Copies the program to `~/.archestra/bin/archestra`, retires the job of
/// an older program, writes the LaunchAgent of the agent to
/// `~/Library/LaunchAgents` and makes launchd start it now.
fn install_and_start(
    options: &Options<'_>,
    launchctl: &mut impl Launchctl,
) -> Result<(), AutostartError> {
    let program = install_program(options.home, options.current_program)?;
    // The job of an older program goes first: macOS has no lock that would
    // keep two agents, and two MCP bridges, from running side by side. A
    // bootout that launchd refuses stops the start, and leaves the older
    // agent running.
    retire_older(launchctl, options.home)?;
    let agent_path = agent_path(options.home);
    write_agent(&agent_path, options, &program)?;
    // launchd opens the log file when it starts the job, so a large file is
    // put aside here, before that.
    let log_path = layout::agent_log_path(options.home);
    if let Some(folder) = log_path.parent()
        && let Err(error) = std::fs::create_dir_all(folder)
    {
        tracing::warn!(%error, path = %folder.display(), "cannot make the folder of the log file");
    }
    if let Err(error) = files::rotate_log_file(&log_path, files::MAX_LOG_FILE_LEN) {
        tracing::warn!(%error, path = %log_path.display(), "cannot put the large log file aside");
    }
    if let Err(error) = start_now(launchctl, &agent_path) {
        // launchd refuses a LaunchAgent of ~/Library/LaunchAgents while the
        // person keeps Archestra off under Login Items. The same job, from a
        // file of the agent's own folder, runs for this session; it does not
        // start at login.
        tracing::warn!(%error, "the agent does not start at login: it runs for this session");
        let session = session_agent_path(options.home);
        write_agent(&session, options, &program)?;
        start_now(launchctl, &session)?;
    }
    Ok(())
}

/// Writes the LaunchAgent that runs `program`. It is safe to call at each
/// start.
fn write_agent(
    agent_path: &Path,
    options: &Options<'_>,
    program: &Path,
) -> Result<(), AutostartError> {
    let arguments = background_arguments(options.config_path);
    let log_path = layout::agent_log_path(options.home);
    let plist = launch_agent_plist(&LaunchAgent {
        command: start_command(program, &arguments, ENTRY)?,
        log_path: utf8(log_path.as_os_str(), ENTRY)?,
        search_path: match &options.search_path {
            Some(search_path) => Some(utf8(search_path, ENTRY)?),
            None => None,
        },
    });
    write_entry(agent_path, &plist).map_err(|source| LaunchdError::WriteAgent {
        path: agent_path.to_owned(),
        source,
    })?;
    Ok(())
}

/// Removes a LaunchAgent file. launchd keeps a job that runs. `false`: the
/// file was not there.
fn remove_agent(agent_path: &Path) -> Result<bool, AutostartError> {
    Ok(
        remove_if_present(agent_path).map_err(|source| LaunchdError::RemoveAgent {
            path: agent_path.to_owned(),
            source,
        })?,
    )
}

/// The job of an older program goes out of launchd, then its LaunchAgents
/// go. `true`: something went.
fn retire_older(launchctl: &mut impl Launchctl, home: &Path) -> Result<bool, AutostartError> {
    let stopped = stop_job(launchctl, OLDER_LABEL)?;
    let mut removed = remove_agent(&older_login_agent_path(home))?;
    removed |= remove_agent(&older_session_agent_path(home))?;
    Ok(stopped || removed)
}

/// Makes launchd start the LaunchAgent now, as it does at login. An agent
/// that runs from an earlier start is stopped first.
fn start_now(launchctl: &mut impl Launchctl, agent_path: &Path) -> Result<(), AutostartError> {
    let domain = launchctl.domain();
    let service = format!("{domain}/{LABEL}");
    // No such job is the usual case; the result does not matter.
    launchctl
        .run(&[OsStr::new("bootout"), OsStr::new(&service)])
        .map_err(LaunchdError::Launchctl)?;

    // launchd takes a moment to forget a job that it just stopped, and
    // refuses the new one until then.
    let mut reason = String::new();
    let started = wait_until(START_WAIT, START_RETRY_PAUSE, || {
        let started = launchctl
            .run(&[
                OsStr::new("bootstrap"),
                OsStr::new(&domain),
                agent_path.as_os_str(),
            ])
            .map_err(LaunchdError::Launchctl)?;
        if started.success {
            return Ok::<_, LaunchdError>(Some(()));
        }
        reason = started.stderr;
        Ok(None)
    })?;
    started.ok_or_else(|| {
        AutostartError::from(LaunchdError::StartAgent {
            path: agent_path.to_owned(),
            reason,
        })
    })
}

/// Makes launchd stop the job `label`. Its LaunchAgent file stays.
/// `false`: launchd did not have the job.
fn stop_job(launchctl: &mut impl Launchctl, label: &str) -> Result<bool, AutostartError> {
    let service = format!("{}/{label}", launchctl.domain());
    let is_loaded = |launchctl: &mut _| -> Result<bool, AutostartError> {
        Ok(run(launchctl, &["print", &service])?.success)
    };

    let stopped = is_loaded(launchctl)?;
    if stopped {
        let bootout = run(launchctl, &["bootout", &service])?;
        // A job that ends by itself in the meantime is stopped as well.
        if !bootout.success && is_loaded(launchctl)? {
            return Err(LaunchdError::StopAgent {
                reason: bootout.stderr,
            }
            .into());
        }
    }
    Ok(stopped)
}

/// Reads what launchd says of the job of the agent. launchd keeps a job
/// that ended, so that it knows the job is not enough: `launchctl print`
/// names its state.
fn job_status(launchctl: &mut impl Launchctl) -> Result<Status, AutostartError> {
    // The job of an older program that still runs counts: it is the agent
    // until a start of this one retires it.
    for label in [LABEL, OLDER_LABEL] {
        if job_running(launchctl, label)? {
            return Ok(Status { running: true });
        }
    }
    Ok(Status { running: false })
}

/// The job `label` runs.
fn job_running(launchctl: &mut impl Launchctl, label: &str) -> Result<bool, AutostartError> {
    let service = format!("{}/{label}", launchctl.domain());
    let printed = run(launchctl, &["print", &service])?;
    Ok(printed.success
        && printed
            .stdout
            .lines()
            .any(|line| line.trim() == "state = running"))
}

/// Stops the agent, and the job of an older program, and removes their
/// LaunchAgents. Nothing to stop or remove is not an error. When launchd
/// does not stop a job, the files stay, so that the user sees what launchd
/// still has.
fn stop_and_remove(launchctl: &mut impl Launchctl, home: &Path) -> Result<Removal, AutostartError> {
    let stopped = stop_job(launchctl, LABEL)?;
    let older = stop_job(launchctl, OLDER_LABEL)?;
    remove_agent(&agent_path(home))?;
    remove_agent(&session_agent_path(home))?;
    remove_agent(&older_login_agent_path(home))?;
    remove_agent(&older_session_agent_path(home))?;
    Ok(Removal {
        stopped: stopped || older,
    })
}

/// [`remove_login`] with a [`Launchctl`]: the job of an older program goes
/// where it is in the start at login. With no such LaunchAgent, launchd is
/// not asked. The agent's own LaunchAgent stays. `false`: there was none.
fn leave_login(launchctl: &mut impl Launchctl, home: &Path) -> Result<bool, AutostartError> {
    if !older_login_agent_path(home).exists() {
        return Ok(false);
    }
    retire_older(launchctl, home)
}

fn run(
    launchctl: &mut impl Launchctl,
    arguments: &[&str],
) -> Result<CommandOutput, AutostartError> {
    let arguments: Vec<&OsStr> = arguments.iter().map(OsStr::new).collect();
    Ok(launchctl.run(&arguments).map_err(LaunchdError::Launchctl)?)
}

/// The LaunchAgent of the agent: launchd reads this folder at each login.
fn agent_path(home: &Path) -> PathBuf {
    launch_agents(home).join(format!("{LABEL}.plist"))
}

/// The LaunchAgent of the agent for this session only, out of the reach of
/// Login Items: what runs it while launchd refuses [`agent_path`].
fn session_agent_path(home: &Path) -> PathBuf {
    layout::agent_dir(home).join(format!("{LABEL}.plist"))
}

/// The LaunchAgent of an older program in the start at login.
fn older_login_agent_path(home: &Path) -> PathBuf {
    launch_agents(home).join(format!("{OLDER_LABEL}.plist"))
}

/// The LaunchAgent of an older program in the folder of the MCP bridge,
/// which launchd does not read at login.
fn older_session_agent_path(home: &Path) -> PathBuf {
    layout::bridge_dir(home).join(format!("{OLDER_LABEL}.plist"))
}

fn launch_agents(home: &Path) -> PathBuf {
    home.join("Library").join("LaunchAgents")
}

struct LaunchAgent<'a> {
    /// The program and its arguments.
    command: Vec<&'a str>,
    log_path: &'a str,
    search_path: Option<&'a str>,
}

fn launch_agent_plist(agent: &LaunchAgent<'_>) -> String {
    let environment = match agent.search_path {
        Some(search_path) => format!(
            "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>{}</string>\n  </dict>\n",
            xml_escape(search_path)
        ),
        None => String::new(),
    };
    let arguments: String = agent
        .command
        .iter()
        .map(|argument| format!("    <string>{}</string>\n", xml_escape(argument)))
        .collect();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>{log_path}</string>
  <key>StandardErrorPath</key>
  <string>{log_path}</string>
{environment}</dict>
</plist>
"#,
        log_path = xml_escape(agent.log_path),
    )
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    /// Records the `launchctl` calls and answers each with the next prepared
    /// result (success when none is left).
    #[derive(Default)]
    struct Recorder {
        calls: Vec<String>,
        answers: VecDeque<bool>,
        /// What a successful call writes to stdout.
        stdout: String,
    }

    impl Recorder {
        fn answering(answers: &[bool]) -> Self {
            Self {
                calls: Vec::new(),
                answers: answers.iter().copied().collect(),
                stdout: String::new(),
            }
        }
    }

    impl Launchctl for Recorder {
        fn domain(&self) -> String {
            "gui/501".to_owned()
        }

        fn run(&mut self, arguments: &[&OsStr]) -> io::Result<CommandOutput> {
            let call: Vec<String> = arguments
                .iter()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect();
            self.calls.push(call.join(" "));
            let success = self.answers.pop_front().unwrap_or(true);
            Ok(CommandOutput {
                success,
                stdout: if success {
                    self.stdout.clone()
                } else {
                    String::new()
                },
                stderr: if success {
                    String::new()
                } else {
                    "refused".to_owned()
                },
            })
        }
    }

    /// A home folder with a downloaded program, and the options of a start.
    struct Fixture {
        home: tempfile::TempDir,
        downloaded: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let home = tempfile::tempdir().expect("temp home");
            let downloaded = home.path().join("archestra-download");
            fs::write(&downloaded, b"program bytes").expect("write");
            Self { home, downloaded }
        }

        fn options(&self) -> Options<'_> {
            Options {
                home: self.home.path(),
                current_program: &self.downloaded,
                config_path: None,
                search_path: Some(OsString::from("/opt/homebrew/bin:/usr/bin:/bin")),
            }
        }
    }

    /// launchd as with Archestra off under Login Items: it refuses a
    /// LaunchAgent of ~/Library/LaunchAgents, and takes any other.
    #[derive(Default)]
    struct LoginItemsOff {
        calls: Vec<String>,
    }

    impl Launchctl for LoginItemsOff {
        fn domain(&self) -> String {
            "gui/501".to_owned()
        }

        fn run(&mut self, arguments: &[&OsStr]) -> io::Result<CommandOutput> {
            let call: Vec<String> = arguments
                .iter()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect();
            let refused = call[0] == "bootstrap" && call[2].contains("Library/LaunchAgents");
            // No older job.
            let unknown = call[0] == "print";
            self.calls.push(call.join(" "));
            Ok(CommandOutput {
                success: !refused && !unknown,
                stdout: String::new(),
                stderr: if refused {
                    "Bootstrap failed: 5".to_owned()
                } else {
                    String::new()
                },
            })
        }
    }

    /// With Login Items off, the agent runs for this session from a
    /// LaunchAgent of its own folder, and the start does not fail.
    #[test]
    fn a_start_that_login_items_refuses_runs_the_agent_for_the_session() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        let mut launchctl = LoginItemsOff::default();
        install_and_start(&fixture.options(), &mut launchctl).expect("start");
        let session = home.join(".archestra/agent/ai.archestra.agent.plist");
        assert!(session.exists());
        assert!(
            launchctl
                .calls
                .contains(&format!("bootstrap gui/501 {}", session.display())),
            "{:?}",
            launchctl.calls
        );
    }

    /// Writes the LaunchAgents of an older program and the config file of
    /// the MCP bridge.
    fn write_older(home: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let login_agent = older_login_agent_path(home);
        let session_agent = older_session_agent_path(home);
        let config_path = layout::bridge_config_path(home);
        for path in [&login_agent, &session_agent, &config_path] {
            fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
            fs::write(path, "text").expect("write");
        }
        (login_agent, session_agent, config_path)
    }

    /// A start copies the program, retires the job of an older program,
    /// and runs the agent now and at each login, with no part of the MCP
    /// bridge in its command.
    #[test]
    fn a_start_runs_the_agent_now_and_at_login_and_retires_the_older_job() {
        let fixture = Fixture::new();
        let home = fixture.home.path();
        let (older_login, older_session, config_path) = write_older(home);
        let mut launchctl = Recorder::default();

        install_and_start(&fixture.options(), &mut launchctl).expect("start");

        let program = home.join(".archestra/bin/archestra");
        assert_eq!(fs::read(&program).expect("read"), b"program bytes");
        let mode = fs::metadata(&program)
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755);
        assert!(!older_login.exists());
        assert!(!older_session.exists());
        assert!(config_path.exists(), "the MCP bridge keeps its config");

        let agent_path = home.join("Library/LaunchAgents/ai.archestra.agent.plist");
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.mcp-bridge".to_owned(),
                "bootout gui/501/ai.archestra.mcp-bridge".to_owned(),
                "bootout gui/501/ai.archestra.agent".to_owned(),
                format!("bootstrap gui/501 {}", agent_path.display()),
            ]
        );

        // The file is a property list that a plist parser accepts, with the
        // values in the right places.
        let check = r#"
import plistlib, sys
with open(sys.argv[1], "rb") as file:
    agent = plistlib.load(file)
assert agent["Label"] == "ai.archestra.agent", agent
assert agent["ProgramArguments"] == [sys.argv[2], "background"], agent
assert agent["RunAtLoad"] is True, agent
assert agent["KeepAlive"] == {"SuccessfulExit": False}, agent
assert agent["EnvironmentVariables"] == {"PATH": "/opt/homebrew/bin:/usr/bin:/bin"}, agent
assert agent["StandardOutPath"] == sys.argv[3], agent
assert agent["StandardErrorPath"] == sys.argv[3], agent
"#;
        let parsed = std::process::Command::new("python3")
            .args(["-c", check])
            .args([&agent_path, &program])
            .arg(home.join(".archestra/agent/agent.log"))
            .status()
            .expect("python3 starts");
        assert!(parsed.success(), "the LaunchAgent is not a valid plist");

        // A later start, now from the copy: the same agent, started again.
        let options = Options {
            current_program: &program,
            ..fixture.options()
        };
        // No older job any more: launchd does not have it.
        let mut launchctl = Recorder::answering(&[false]);
        install_and_start(&options, &mut launchctl).expect("start again");
        assert_eq!(fs::read(&program).expect("read"), b"program bytes");
        assert!(agent_path.exists());
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.mcp-bridge".to_owned(),
                "bootout gui/501/ai.archestra.agent".to_owned(),
                format!("bootstrap gui/501 {}", agent_path.display()),
            ]
        );
    }

    /// An MCP bridge that the person pinned to another config file is the
    /// one part of it in the command of the agent.
    #[test]
    fn a_pinned_config_of_the_mcp_bridge_is_named() {
        let fixture = Fixture::new();
        let pinned = fixture.home.path().join("other.yaml");
        let options = Options {
            config_path: Some(&pinned),
            ..fixture.options()
        };
        install_and_start(&options, &mut Recorder::default()).expect("start");
        let plist = fs::read_to_string(agent_path(fixture.home.path())).expect("read");
        assert!(plist.contains("<string>background</string>\n    <string>--config</string>"));
        assert!(plist.contains(&format!("<string>{}</string>", pinned.display())));
    }

    #[test]
    fn a_large_log_file_is_put_aside_before_launchd_starts_the_job() {
        let fixture = Fixture::new();
        let log_path = layout::agent_log_path(fixture.home.path());
        fs::create_dir_all(log_path.parent().expect("parent")).expect("mkdir");
        let log = fs::File::create(&log_path).expect("create");
        log.set_len(files::MAX_LOG_FILE_LEN + 1).expect("set_len");

        let mut launchctl = Recorder::answering(&[false]);
        install_and_start(&fixture.options(), &mut launchctl).expect("start");

        // launchd makes a new log file when it starts the job.
        assert!(!log_path.exists());
        let aside = log_path.with_file_name("agent.log.1");
        assert_eq!(
            fs::metadata(aside).expect("metadata").len(),
            files::MAX_LOG_FILE_LEN + 1
        );
    }

    #[test]
    fn start_now_stops_the_old_job_and_bootstraps_the_agent() {
        let mut launchctl = Recorder::answering(&[false, false, true]);
        start_now(&mut launchctl, Path::new("/h/agent.plist")).expect("start");
        assert_eq!(
            launchctl.calls,
            [
                "bootout gui/501/ai.archestra.agent",
                "bootstrap gui/501 /h/agent.plist",
                "bootstrap gui/501 /h/agent.plist",
            ]
        );
    }

    #[test]
    fn stop_boots_out_the_job_and_keeps_the_files() {
        let home = tempfile::tempdir().expect("temp home");
        let agent = agent_path(home.path());
        fs::create_dir_all(agent.parent().expect("parent")).expect("mkdir");
        fs::write(&agent, "agent").expect("write");

        let mut launchctl = Recorder::answering(&[true, true]);
        assert!(stop_job(&mut launchctl, LABEL).expect("stop"));
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.agent",
                "bootout gui/501/ai.archestra.agent",
            ]
        );
        assert!(agent.exists());

        // Not loaded: no bootout, and not an error.
        let mut launchctl = Recorder::answering(&[false]);
        assert!(!stop_job(&mut launchctl, LABEL).expect("stop"));
        assert_eq!(launchctl.calls, ["print gui/501/ai.archestra.agent"]);
    }

    #[test]
    fn status_reads_the_state_of_the_job() {
        // launchd does not have the job.
        let mut launchctl = Recorder::answering(&[false, false]);
        assert_eq!(
            job_status(&mut launchctl).expect("status"),
            Status { running: false }
        );
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.agent",
                "print gui/501/ai.archestra.mcp-bridge"
            ]
        );

        // The job runs.
        let mut launchctl = Recorder {
            stdout: "gui/501/ai.archestra.agent = {\n\tstate = running\n\tpid = 4242\n}\n"
                .to_owned(),
            ..Recorder::default()
        };
        assert_eq!(
            job_status(&mut launchctl).expect("status"),
            Status { running: true }
        );
        // launchd has the job, but its process ended.
        let mut launchctl = Recorder {
            stdout: "gui/501/ai.archestra.agent = {\n\tstate = not running\n}\n".to_owned(),
            ..Recorder::default()
        };
        assert!(!job_status(&mut launchctl).expect("status").running);
    }

    #[test]
    fn stop_and_remove_retires_the_agent_and_the_older_job() {
        let home = tempfile::tempdir().expect("temp home");
        let (older_login, older_session, config_path) = write_older(home.path());
        let agent = agent_path(home.path());
        fs::write(&agent, "agent").expect("write");

        let mut launchctl = Recorder::answering(&[true, true, true, true]);
        let removal = stop_and_remove(&mut launchctl, home.path()).expect("remove");

        assert_eq!(removal, Removal { stopped: true });
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.agent",
                "bootout gui/501/ai.archestra.agent",
                "print gui/501/ai.archestra.mcp-bridge",
                "bootout gui/501/ai.archestra.mcp-bridge",
            ]
        );
        assert!(!agent.exists());
        assert!(!older_login.exists());
        assert!(!older_session.exists());
        // The files of the MCP bridge are not the business of this function.
        assert!(config_path.exists());
    }

    #[test]
    fn stop_and_remove_with_nothing_running_is_not_an_error() {
        let home = tempfile::tempdir().expect("temp home");
        let mut launchctl = Recorder::answering(&[false, false]);
        let removal = stop_and_remove(&mut launchctl, home.path()).expect("remove");

        assert_eq!(removal, Removal { stopped: false });
        // Not loaded: no bootout.
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.agent",
                "print gui/501/ai.archestra.mcp-bridge",
            ]
        );
    }

    #[test]
    fn stop_and_remove_fails_when_the_job_stays() {
        let home = tempfile::tempdir().expect("temp home");
        let agent = agent_path(home.path());
        fs::create_dir_all(agent.parent().expect("parent")).expect("mkdir");
        fs::write(&agent, "agent").expect("write");

        // Loaded, bootout refused, still loaded.
        let mut launchctl = Recorder::answering(&[true, false, true]);
        let error = stop_and_remove(&mut launchctl, home.path()).expect_err("stays");

        assert!(matches!(
            error,
            AutostartError::Launchd(LaunchdError::StopAgent { reason }) if reason == "refused"
        ));
        // The LaunchAgent stays, so that the user sees what launchd still has.
        assert!(agent.exists());
    }

    /// The tray icon retires the job of an older program in the start at
    /// login, and leaves the agent's own LaunchAgent as it is.
    #[test]
    fn leaving_the_login_of_before_retires_the_older_job_only() {
        let home = tempfile::tempdir().expect("temp home");
        let agent = agent_path(home.path());
        fs::create_dir_all(agent.parent().expect("parent")).expect("mkdir");
        fs::write(&agent, "agent").expect("write");
        // Nothing of an older program in the start at login: launchd is not
        // asked.
        let mut launchctl = Recorder::default();
        assert!(!leave_login(&mut launchctl, home.path()).expect("leave"));
        assert!(launchctl.calls.is_empty());

        // The LaunchAgent of an older program, with its job loaded: the job
        // goes out of launchd, then its files go.
        let (older_login, older_session, _) = write_older(home.path());
        let mut launchctl = Recorder::answering(&[true, true]);
        assert!(leave_login(&mut launchctl, home.path()).expect("leave"));
        assert_eq!(
            launchctl.calls,
            [
                "print gui/501/ai.archestra.mcp-bridge",
                "bootout gui/501/ai.archestra.mcp-bridge",
            ]
        );
        assert!(!older_login.exists());
        assert!(!older_session.exists());
        assert!(agent.exists(), "the agent keeps its start at login");

        // launchd does not let the job go: the file stays, for the next try.
        fs::write(&older_login, "agent").expect("write");
        let mut launchctl = Recorder::answering(&[true, false, true]);
        assert!(leave_login(&mut launchctl, home.path()).is_err());
        assert!(older_login.exists());
    }

    #[test]
    fn stop_accepts_a_job_that_ended_meanwhile() {
        // Loaded, bootout refused, no longer loaded.
        let mut launchctl = Recorder::answering(&[true, false, false]);
        assert!(stop_job(&mut launchctl, LABEL).expect("stop"));
    }

    #[test]
    fn plist_escapes_xml_and_can_have_no_path() {
        let plist = launch_agent_plist(&LaunchAgent {
            command: vec!["/Users/a&b/<x>/archestra", "background"],
            log_path: "/l.log",
            search_path: None,
        });
        assert!(plist.contains("<string>/Users/a&amp;b/&lt;x&gt;/archestra</string>"));
        assert!(!plist.contains("EnvironmentVariables"));
        assert!(plist.ends_with("</dict>\n</plist>\n"));
    }
}
