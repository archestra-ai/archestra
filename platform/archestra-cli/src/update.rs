//! `archestra update`: brings the program on this computer to the one that
//! its Archestra serves.
//!
//! 1. It asks Archestra which program it serves for this computer.
//! 2. When the installed program has another SHA-256, it downloads the new
//!    one and checks its SHA-256. Nothing is touched before that is right.
//! 3. The new program installs itself: it copies itself to
//!    `~/.archestra/bin/` and starts the MCP bridge again.
//!
//! The MCP bridge in the background does the same by itself, when Archestra
//! allows it ([`crate::bridge::update`]). This command does it at once, and
//! also for a program that the MCP bridge gave up on.
//!
//! It asks the Archestra of the current context (or of `--context`, or
//! `--url` for this run). The MCP bridge of the current context asks with
//! its device key. A context with no MCP bridge asks the manifest of its
//! Archestra, and the new program is put into `~/.archestra/bin/`.
//!
//! `--check` only asks: it says which program Archestra serves, and
//! changes nothing.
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

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use crate::bridge::config::{Config, ConfigError};
use crate::bridge::control_plane::ServedProgram;
use crate::bridge::update::{self, UpdateError};
use crate::bridge::{self, Update};
use crate::connect::remote::{Remote, origin_of};
use crate::connect::{config as connect_config, install, manifest};
use crate::contexts::{self, ContextError, Loaded};
use crate::{layout, program};

/// The options of `archestra update`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct UpdateArgs {
    /// The address of Archestra, for this run.
    pub url: Option<String>,
    /// The context, when it is not the current one.
    pub context: Option<String>,
    /// Only ask which program Archestra serves: nothing is downloaded.
    pub check: bool,
    /// Print the steps as JSON lines, for the tray icon.
    pub events: bool,
}

/// A step of the update, as `--events` names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Asks Archestra which program it serves.
    Check,
    Download,
    /// Puts the program into `~/.archestra/bin`, and starts the MCP bridge
    /// again where one runs.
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
                ..
            }) => serde_json::json!({"event": "update", "state": "available", "version": version}),
            Some(_) => serde_json::json!({"event": "update", "state": "available"}),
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
pub enum UpdateCommandError {
    #[error("cannot find the home folder")]
    NoHome,
    #[error(transparent)]
    Config(#[from] ConfigError),
    /// No Archestra to ask: no context, or a file of contexts that this
    /// program cannot read.
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error("cannot ask Archestra for its program: {0}")]
    AskDeployment(String),
    #[error("cannot put the program into {path}: {source}")]
    Replace { path: PathBuf, source: io::Error },
    #[error("cannot start the runtime: {0}")]
    Runtime(#[source] io::Error),
    #[error("cannot ask Archestra for its program: {0}")]
    Ask(#[source] bridge::ServedProgramError),
    #[error(transparent)]
    Update(#[from] UpdateError),
    #[error("cannot start the downloaded program {path}: {source}")]
    Start { path: PathBuf, source: io::Error },
    #[error(
        "the downloaded program did not install itself ({0}); the program on this device did not change"
    )]
    Install(std::process::ExitStatus),
}

impl UpdateCommandError {
    /// The exit code: 2 when the command line names no Archestra this
    /// program knows.
    pub fn exit_code(&self) -> ExitCode {
        match self {
            Self::Context(error) => ExitCode::from(error.exit().code()),
            _ => ExitCode::FAILURE,
        }
    }
}

/// Whom `archestra update` asks.
enum Asked {
    /// The MCP bridge of the current context, with its config file.
    Bridge {
        config_path: PathBuf,
        config: Config,
    },
    /// The manifest of the Archestra at this address.
    Address(String),
}

/// Runs `archestra update`. A program that is up to date is a success.
pub fn run(args: &UpdateArgs) -> Result<ExitCode, UpdateCommandError> {
    let report = Report::new(args.events);
    let ran = run_with(args, &report);
    if let Err(error) = &ran {
        report.failed(error);
    }
    report.end(match &ran {
        Ok(_) => 0,
        Err(_) => 1,
    });
    ran
}

fn run_with(args: &UpdateArgs, report: &Report) -> Result<ExitCode, UpdateCommandError> {
    let home = std::env::home_dir().ok_or(UpdateCommandError::NoHome)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(UpdateCommandError::Runtime)?;
    report.working(Step::Check);
    let (config_path, config) = match asked(&home, args)? {
        Asked::Bridge {
            config_path,
            config,
        } => (config_path, config),
        Asked::Address(base_url) => {
            return update_from_connect(&runtime, &home, &base_url, args.check, report);
        }
    };

    let served = runtime
        .block_on(bridge::served_program(&config.control_plane))
        .map_err(UpdateCommandError::Ask)?;
    // The program in `~/.archestra/bin/` is the one that the MCP bridge
    // runs, also when this command runs from another copy.
    let installed = program::file_sha256(&layout::program_path(&home)).ok();
    let update = update::update_of(served, installed.as_deref());
    report.done(Step::Check);
    report.found(update.as_ref());
    let Some(update) = update else {
        report.say(up_to_date_message(installed.is_some()));
        return Ok(ExitCode::SUCCESS);
    };
    if args.check {
        report.say(&available_message(&update));
        return Ok(ExitCode::SUCCESS);
    }

    report.working(Step::Download);
    report.say(&downloading_message(&update));
    let downloaded = runtime.block_on(async {
        let http = bridge::http_client().map_err(UpdateError::Download)?;
        update::download_verified(&http, &config.control_plane.base_url, &update.sha256, &home)
            .await
    })?;
    report.done(Step::Download);
    report.working(Step::Install);
    let mut command = Command::new(&downloaded);
    command.args(update::install_arguments(&config_path));
    bridge::process_tree::share_console(&mut command);
    if args.events {
        // Stdout is the events: what the program that installs itself
        // prints goes to the error stream, as lines for a person.
        command.stdout(io::stderr());
    }
    let status = command
        .status()
        .map_err(|source| UpdateCommandError::Start {
            path: downloaded.clone(),
            source,
        })?;
    update::remove_downloaded_program(&home);
    if !status.success() {
        return Err(UpdateCommandError::Install(status));
    }
    report.done(Step::Install);
    report.say(&updated_message(&update));
    Ok(ExitCode::SUCCESS)
}

/// Whom the update asks: `--url`, else the context of the run. The MCP
/// bridge asks only for the current context, as only its MCP bridge runs.
///
/// A file of contexts that this program cannot read (a newer program wrote
/// it) does not stop the update: the files of before contexts say whom to
/// ask, so that the update that the file asks for works.
fn asked(home: &Path, args: &UpdateArgs) -> Result<Asked, UpdateCommandError> {
    if let Some(url) = &args.url {
        return Ok(Asked::Address(origin_of(url)));
    }
    let contexts = match contexts::load(home) {
        Loaded::Ready(contexts) => contexts,
        unreadable => {
            if args.context.is_none()
                && let Some(asked) = asked_before_contexts(home)?
            {
                return Ok(asked);
            }
            let error = unreadable.ready().err();
            return Err(error.unwrap_or(ContextError::NoContext).into());
        }
    };
    let context = contexts::context_of_run(home, args.context.as_deref())?;
    let is_current = contexts.current.as_deref() == Some(context.id.as_str());
    if is_current
        && let Some(config_path) = context.bridge_config_path(home)
        && let Some(config) = Config::load(&config_path)?
    {
        return Ok(Asked::Bridge {
            config_path,
            config,
        });
    }
    Ok(Asked::Address(context.base_url))
}

/// Whom a program from before contexts asked: its MCP bridge, else the
/// Archestra of the last connect.
fn asked_before_contexts(home: &Path) -> Result<Option<Asked>, UpdateCommandError> {
    let config_path = layout::bridge_config_path(home);
    if let Some(config) = Config::load(&config_path)? {
        return Ok(Some(Asked::Bridge {
            config_path,
            config,
        }));
    }
    Ok(connect_config::base_url(home).map(Asked::Address))
}

/// The update of a context with no MCP bridge: the program that its
/// Archestra serves. `check`: it only asks.
fn update_from_connect(
    runtime: &tokio::runtime::Runtime,
    home: &std::path::Path,
    base_url: &str,
    check: bool,
    report: &Report,
) -> Result<ExitCode, UpdateCommandError> {
    let ask = |error: &dyn std::fmt::Display| UpdateCommandError::AskDeployment(error.to_string());
    let remote = Remote::new(base_url).map_err(|error| ask(&error))?;
    let manifest = runtime
        .block_on(manifest::fetch(&remote))
        .map_err(|error| ask(&error))?;
    let served = manifest.program_sha256.map(|sha256| ServedProgram {
        version: manifest.program_version,
        sha256,
        auto_update: false,
    });
    let program_path = layout::program_path(home);
    let installed = program::file_sha256(&program_path).ok();
    let update = update::update_of(served, installed.as_deref());
    report.done(Step::Check);
    report.found(update.as_ref());
    let Some(update) = update else {
        report.say(up_to_date_message(installed.is_some()));
        return Ok(ExitCode::SUCCESS);
    };
    if check {
        report.say(&available_message(&update));
        return Ok(ExitCode::SUCCESS);
    }

    report.working(Step::Download);
    report.say(&downloading_message(&update));
    let downloaded = runtime.block_on(update::download_verified(
        remote.http(),
        remote.base_url(),
        &update.sha256,
        home,
    ))?;
    report.done(Step::Download);
    report.working(Step::Install);
    // The file of the program only. An MCP bridge of the current context
    // keeps the program that it runs: started again on this one, it would
    // put the program of its own deployment back at its next sync, before
    // the person switches to the context of this update.
    let replaced = install::replace_program(&downloaded, &program_path);
    update::remove_downloaded_program(home);
    replaced.map_err(|source| UpdateCommandError::Replace {
        path: program_path,
        source,
    })?;
    report.done(Step::Install);
    report.say(&updated_message(&update));
    Ok(ExitCode::SUCCESS)
}

fn up_to_date_message(installed: bool) -> &'static str {
    if installed {
        "The program on this device is the one that Archestra serves: nothing to update."
    } else {
        "Archestra serves no program for this device, or the program is not in ~/.archestra/bin: nothing to update."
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
        assert!(up_to_date_message(true).contains("nothing to update"));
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
