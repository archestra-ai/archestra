//! The local app: the Archestra pages served from this computer on
//! `127.0.0.1`, to this person alone, with no Archestra deployment. Nocturne
//! is its one area for now: runs over the person's own Claude Code sessions
//! with their OpenRouter key, and personal proposals applied to their files.
//!
//! - `archestra nocturne serve`: the server in this process until Ctrl-C.
//! - `archestra app` ([`app`]): the page of the server that runs, in a
//!   window of its own on macOS ([`window`]), in the browser on Linux.
//! - `archestra nocturne run --local`: one run from the terminal, into the
//!   same database, for scripts.
//! - [`tray`]: the tray icon starts the server when it starts (macOS and
//!   Linux) and opens it from its "Archestra" line: in the window on macOS.
//!
//! The server itself is `archestra-rs/local-server`; this module supplies
//! what only this program has: the home folder, the skip list of the
//! sessions, and the apply and undo of a proposal with the Nocturne history
//! ([`applier`]). Unix only: on Windows each command says it is not there.

#[cfg(unix)]
mod app;
#[cfg(unix)]
mod applier;
#[cfg(unix)]
mod clients;
#[cfg(unix)]
mod run;
#[cfg(unix)]
mod serve;
#[cfg(unix)]
mod sessions;
#[cfg(unix)]
pub mod tray;
#[cfg(target_os = "macos")]
mod window;

use std::process::ExitCode;

/// What a command of the local app says on a system that has none.
pub const NOT_HERE: &str =
    "The local Archestra app is not available on Windows yet. Use Nocturne in your Archestra.";

/// `archestra nocturne serve`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServeOptions {
    /// The port on 127.0.0.1; one the system picks when none.
    pub port: Option<u16>,
    /// Where the page opens once the server listens.
    pub open: Open,
    /// Only the sessions of project folders whose name has this text.
    pub project: Option<String>,
    /// The test switches of a build with `dev-commands`.
    pub dev: DevOptions,
}

/// Where `archestra nocturne serve` opens its page.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Open {
    /// In the window of `archestra app` on macOS; in the browser elsewhere.
    #[default]
    Window,
    /// In the default browser (`--browser`).
    Browser,
    /// Nowhere: the link is printed (`--no-open`).
    Nowhere,
}

/// `archestra nocturne run --local`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunOptions {
    /// Only the newest this many session files.
    pub sessions: Option<usize>,
    /// Only the sessions of project folders whose name has this text.
    pub project: Option<String>,
    pub dev: DevOptions,
}

/// For tests, in a build with the `dev-commands` feature only: the parser
/// refuses them in any other build.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DevOptions {
    /// The scripted model of `nocturne-local`: no network, no spend.
    pub fake_model: bool,
    /// How long each call of the scripted model takes, so that a run can be
    /// stopped midway.
    pub fake_delay_ms: u64,
    /// Write the synthetic sessions, repository and `~/.claude/CLAUDE.md`
    /// that the scripted model's run reads into the home folder first.
    pub fake_seed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum LocalError {
    #[error("archestra cannot find the home folder.")]
    NoHome,
    #[error("{0}")]
    NotHere(&'static str),
    #[error("The local app did not start: {0}")]
    Start(String),
    #[error("{0}")]
    App(String),
    #[error("The run did not start: {0}")]
    Run(String),
    #[error("archestra could not start: {0}")]
    Runtime(#[from] std::io::Error),
}

/// Serves the local app until Ctrl-C.
pub fn serve(options: &ServeOptions) -> Result<ExitCode, LocalError> {
    #[cfg(unix)]
    {
        serve::serve(options)
    }
    #[cfg(not(unix))]
    {
        let _ = options;
        Err(LocalError::NotHere(NOT_HERE))
    }
}

/// `archestra app`: the local app in its window (macOS) or the browser.
pub fn app() -> Result<ExitCode, LocalError> {
    #[cfg(unix)]
    {
        app::run()
    }
    #[cfg(not(unix))]
    {
        Err(LocalError::NotHere(NOT_HERE))
    }
}

/// Starts `archestra app` from this program, on its own: the window of the
/// local app. The process is not waited for here.
#[cfg(target_os = "macos")]
pub fn start_window(stderr: std::process::Stdio) -> std::io::Result<()> {
    start_window_of(&std::env::current_exe()?, stderr)
}

/// [`start_window`] with `program`.
#[cfg(target_os = "macos")]
pub(crate) fn start_window_of(
    program: &std::path::Path,
    stderr: std::process::Stdio,
) -> std::io::Result<()> {
    let mut child = std::process::Command::new(program)
        .arg("app")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(stderr)
        .spawn()?;
    // Reaped when it ends, so that it leaves no zombie.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// One run from the terminal, into the local app's database.
pub fn run(options: &RunOptions) -> Result<ExitCode, LocalError> {
    #[cfg(unix)]
    {
        run::run(options)
    }
    #[cfg(not(unix))]
    {
        let _ = options;
        Err(LocalError::NotHere(NOT_HERE))
    }
}

/// The model access of a run: OpenRouter when a key is saved under the local
/// app's folder, else the person's own subscription when `claude` or `codex`
/// is on this computer, else OpenRouter (Settings then asks for a key); or the
/// scripted model in a test build that asks for it.
#[cfg(unix)]
fn model_access(
    home: &std::path::Path,
    data_dir: &std::path::Path,
    dev: &DevOptions,
) -> Result<local_server::ModelAccess, LocalError> {
    #[cfg(feature = "dev-commands")]
    if dev.fake_model {
        // The key is still saved and read as a real run's is, so that the
        // settings page is tested on the real key file.
        return Ok(local_server::ModelAccess::Fake {
            options: nocturne_local::fake::FakeOptions {
                delay: std::time::Duration::from_millis(dev.fake_delay_ms),
            },
            key_file: Some(nocturne_local::job::LocalPaths::under(data_dir).key_file),
        });
    }
    #[cfg(not(feature = "dev-commands"))]
    if dev.fake_model || dev.fake_seed {
        return Err(LocalError::Start(
            "the scripted model is only in a test build".to_owned(),
        ));
    }
    let paths = nocturne_local::job::LocalPaths::under(data_dir);
    let openrouter = local_server::ModelAccess::OpenRouter {
        key_file: paths.key_file,
    };
    if openrouter.has_key() {
        return Ok(openrouter);
    }
    Ok(match nocturne_local::subscription::Program::find(home) {
        Some(program) => local_server::ModelAccess::Subscription {
            program,
            // Next to the runs: an empty folder, so no project's rules reach a call.
            workdir: data_dir.join("nocturne").join("model-program"),
        },
        None => openrouter,
    })
}

/// Writes the synthetic home of the scripted model, when asked.
#[cfg(unix)]
fn seed(home: &std::path::Path, dev: &DevOptions) -> Result<(), LocalError> {
    #[cfg(feature = "dev-commands")]
    if dev.fake_seed {
        let seeded = nocturne_local::fake::seed(home)
            .map_err(|error| LocalError::Start(format!("the synthetic home: {error}")))?;
        println!("Seeded the synthetic home: {}", seeded.repo.display());
    }
    let _ = (home, dev);
    Ok(())
}
