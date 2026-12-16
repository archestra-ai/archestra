//! The update of the `archestra` program from the Archestra that it comes
//! from.
//!
//! Archestra says which program it serves for this computer, with the
//! SHA-256 of its file (`GET /api/archestra-cli/<target>/info`, no sign-in).
//! Another checksum than the one of the program that runs is an update:
//! [`update_of`]. The checksum decides, not the version, so the computer also
//! follows an Archestra that went back to an older program.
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
//! allows it and no tool call is in work. How it starts the downloaded
//! program is the part of each OS:
//! [`crate::bridge::autostart::start_downloaded_program`].
//!
//! - macOS: a release is signed, so each build is the same application to
//!   the privacy settings of macOS, and an update keeps the permissions that
//!   the MCP servers got.
//! - `archestra` in the background tries one program two times at most, and
//!   the second time only after a new start ([`MAX_TRIES`]). So an install
//!   that ended midway gets one more try at the next login, and a program
//!   that cannot install itself is not started again at each check.

use std::ffi::OsString;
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

/// The update that Archestra shows: it serves a program with another
/// checksum than `own_sha256`. `None`: the same program, no program for this
/// computer, or the checksum of this program is not known.
pub fn update_of(served: Option<ServedProgram>, own_sha256: Option<&str>) -> Option<Update> {
    let served = served?;
    let own_sha256 = own_sha256?;
    (!served.sha256.eq_ignore_ascii_case(own_sha256)).then_some(Update {
        version: served.version,
        sha256: served.sha256,
        auto: served.auto_update,
    })
}

/// The arguments that make a downloaded program install itself.
pub fn install_arguments() -> Vec<OsString> {
    vec![OsString::from("install")]
}

/// Where a downloaded program waits until it installs itself.
pub fn downloaded_program_path(home: &Path) -> PathBuf {
    layout::bin_dir(home).join(format!("archestra-update{}", std::env::consts::EXE_SUFFIX))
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
    // Not the file of this program: the downloaded program runs this code
    // too, while it installs itself.
    let is_this_program = std::env::current_exe()
        .ok()
        .and_then(|current| std::fs::canonicalize(current).ok())
        .zip(std::fs::canonicalize(&path).ok())
        .is_some_and(|(current, downloaded)| current == downloaded);
    if !is_this_program {
        let _ = std::fs::remove_file(path);
    }
}

/// How many times `archestra` in the background tries one program by
/// itself. The second try is for an install that ended midway: it comes only
/// after a new start, for example at the next login.
const MAX_TRIES: u32 = 2;

/// The last program that `archestra` in the background tried to install by
/// itself, as `<SHA-256> <number of tries>`. A program that Archestra still
/// serves after [`MAX_TRIES`] tries is not tried again: without this, a
/// program that cannot install itself would be started again at each check.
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
/// does nothing. `in_flight`: the tool calls of the MCP bridge that are in
/// work; an update waits for none.
pub async fn auto_update_loop(auto_update: Option<&AutoUpdate>, in_flight: &AtomicUsize) {
    let Some(auto_update) = auto_update else {
        return std::future::pending().await;
    };
    let home = auto_update.home.as_path();
    // The program that this run tried already: the next try of the same
    // program is for a new start.
    let mut tried_in_this_run: Option<String> = None;
    loop {
        match check(home).await {
            Ok(Some(update)) => {
                let wanted = update.auto
                    && !tried_in_this_run
                        .as_deref()
                        .is_some_and(|tried| tried.eq_ignore_ascii_case(&update.sha256))
                    && tries_of(home, &update.sha256) < MAX_TRIES;
                if wanted {
                    wait_until_idle(in_flight).await;
                    // A download that fails is tried again at the next
                    // check: it is not a try of the program.
                    match download(home, &update).await {
                        Ok(downloaded) => {
                            tried_in_this_run = Some(update.sha256.clone());
                            match install(auto_update, &update, &downloaded) {
                                Ok(()) => info!(
                                    version = update.version.as_deref().unwrap_or("unknown"),
                                    "the new program installs itself; this archestra ends soon"
                                ),
                                Err(error) => warn!(%error, "the update of the program failed"),
                            }
                        }
                        Err(error) => warn!(%error, "the update of the program failed"),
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
async fn check(home: &Path) -> Result<Option<Update>, AutoUpdateError> {
    let Some(base_url) = archestra_url(home) else {
        return Ok(None);
    };
    let http = control_plane::http_client().map_err(AutoUpdateError::HttpClient)?;
    let served = served_program(&http, &base_url)
        .await
        .map_err(AutoUpdateError::Ask)?;
    Ok(update_of(served, program::own_sha256()))
}

async fn wait_until_idle(in_flight: &AtomicUsize) {
    let deadline = tokio::time::Instant::now() + IDLE_WAIT_MAX;
    while in_flight.load(Ordering::Relaxed) > 0 && tokio::time::Instant::now() < deadline {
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
    #[error("no address of Archestra on this device")]
    NoUrl,
    #[error("cannot write {path}: {source}")]
    RecordTry { path: PathBuf, source: io::Error },
    #[error("cannot start the downloaded program {path}: {source}")]
    Start { path: PathBuf, source: io::Error },
}

async fn download(home: &Path, update: &Update) -> Result<PathBuf, AutoUpdateError> {
    let base_url = archestra_url(home).ok_or(AutoUpdateError::NoUrl)?;
    let http = control_plane::http_client().map_err(AutoUpdateError::HttpClient)?;
    Ok(download_verified(&http, &base_url, &update.sha256, home).await?)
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
    report.end(match &ran {
        Ok(_) => 0,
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
    let installed = program::file_sha256(&layout::program_path(&home)).ok();
    let update = update_of(served, installed.as_deref());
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
    let downloaded =
        runtime.block_on(download_verified(&http, &base_url, &update.sha256, &home))?;
    report.done(Step::Download);
    report.working(Step::Install);
    let mut command = Command::new(&downloaded);
    command.args(install_arguments());
    crate::bridge::process_tree::share_console(&mut command);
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
    remove_downloaded_program(&home);
    if !status.success() {
        return Err(UpdateCommandError::Install(status));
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

    fn served(sha256: &str, auto_update: bool) -> ServedProgram {
        ServedProgram {
            version: Some("0.2.0".to_owned()),
            sha256: sha256.to_owned(),
            auto_update,
        }
    }

    #[test]
    fn another_checksum_is_an_update_and_the_same_one_is_not() {
        assert_eq!(
            update_of(Some(served("bb", true)), Some("aa")),
            Some(Update {
                version: Some("0.2.0".to_owned()),
                sha256: "bb".to_owned(),
                auto: true,
            })
        );
        assert_eq!(update_of(Some(served("AA", true)), Some("aa")), None);
        // Archestra has no program for this computer, or the checksum of
        // this program is not known: no update.
        assert_eq!(update_of(None, Some("aa")), None);
        assert_eq!(update_of(Some(served("bb", true)), None), None);
        // Archestra does not let the program update itself: the update is
        // still shown.
        assert_eq!(
            update_of(Some(served("bb", false)), Some("aa")).map(|update| update.auto),
            Some(false)
        );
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
        assert_eq!(tries_of(home.path(), "aa"), MAX_TRIES);
        // Another program starts at no tries, and takes the place of the
        // one before.
        assert_eq!(tries_of(home.path(), "bb"), 0);
        record_try(home.path(), "bb").expect("record");
        assert_eq!(tries_of(home.path(), "bb"), 1);
        assert_eq!(tries_of(home.path(), "aa"), 0);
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
