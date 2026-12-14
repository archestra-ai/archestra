//! `archestra bridge start`: signs in if needed, then runs the MCP bridge.
//!
//! Started by the user, the program copies itself to `~/.archestra/bin/` and
//! starts the copy in the background: the command in the terminal ends. The
//! first start on a computer (the one that signs in) also adds the copy to the
//! start at login and puts it on the `PATH` of the user
//! ([`crate::shell_path`]); a later start keeps what `archestra bridge enable-auto-start` and
//! `archestra bridge disable-auto-start` set. Started by the OS (`--background`), this
//! process is the MCP bridge. See [`super::autostart`] for each OS.

use std::path::PathBuf;
use std::process::ExitCode;

use tracing::{error, info};

use super::{Bridge, BridgeError, RunOptions, StartOptions, Timings};
use crate::connect::commands::{System, ThisComputer};
use crate::connect::terminal::StdTerminal;
use crate::contexts::{self, ContextError, OsBridge};
use crate::layout;

/// The options of `archestra bridge start`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StartArgs {
    /// The address of Archestra, for the first run of a context.
    pub url: Option<String>,
    /// The context to start for, as `--url` of its address.
    pub context: Option<String>,
    /// The config file. Default: the current context's.
    pub config: Option<PathBuf>,
    /// Run in this terminal, not in the background.
    pub foreground: bool,
    pub no_open: bool,
    /// From the command of a setup dialog in Archestra.
    pub setup_code: Option<String>,
    /// This process is the MCP bridge in the background: the OS sets it.
    pub background: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("cannot find the home folder; give the config file with --config")]
    NoHome,
    #[error("cannot start the runtime: {0}")]
    Runtime(std::io::Error),
    #[error(transparent)]
    Bridge(#[from] BridgeError),
    #[error(transparent)]
    Context(#[from] ContextError),
    #[cfg(any(target_os = "linux", windows))]
    #[error("cannot take the lock of the MCP bridge in the background: {0}")]
    Lock(#[source] std::io::Error),
}

/// Runs `archestra bridge start`. It returns when the MCP bridge ends, or at
/// once when the MCP bridge runs in the background from now on.
pub fn run(args: StartArgs) -> Result<ExitCode, StartError> {
    // The MCP bridge in the background on Windows and Linux: one at a time,
    // and `bridge stop` finds it (launchd knows its job on macOS).
    #[cfg(any(target_os = "linux", windows))]
    let instance = if args.background {
        let home = std::env::home_dir().ok_or(StartError::NoHome)?;
        match super::instance::InstanceLock::acquire(&home).map_err(StartError::Lock)? {
            Some(lock) => Some(lock),
            None => {
                info!("an MCP bridge runs in the background already");
                return Ok(ExitCode::SUCCESS);
            }
        }
    } else {
        None
    };
    #[cfg(windows)]
    let stop_requests = match &instance {
        Some(_) => Some(super::instance::StopRequests::listen().map_err(StartError::Lock)?),
        None => None,
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(StartError::Runtime)?;
    // `--context <name>` is `--url` of that context's address.
    let url = match (args.url, &args.context) {
        (Some(url), _) => Some(url),
        (None, Some(name)) => {
            let home = std::env::home_dir().ok_or(StartError::NoHome)?;
            Some(contexts::context_of_run(&home, Some(name))?.base_url)
        }
        (None, None) => None,
    };
    // With no `--config`: the config file of the current context, or of the
    // context of `--url`.
    let (config_path, url, target) = match args.config {
        Some(path) => (std::path::absolute(&path).unwrap_or(path), url, None),
        None => {
            let home = std::env::home_dir().ok_or(StartError::NoHome)?;
            if url.is_none() && !args.background {
                contexts::commands::take_download(
                    &home,
                    ThisComputer.program_folder().as_deref(),
                    &runtime,
                    &mut StdTerminal,
                    &OsBridge,
                );
            }
            if let Some(url) = url.as_deref() {
                contexts::commands::admit_bridge_switch(&home, url, &runtime)?;
            }
            let target = contexts::commands::bridge_target(&home, url.as_deref())?;
            (
                target.config_path.clone(),
                target.url.clone(),
                Some((home, target)),
            )
        }
    };
    // The first start of this context: the sign-in below writes the file.
    let first_start = !config_path.is_file();

    // Sign in (first run) and sync the config file from Archestra.
    let prepared = runtime.block_on(super::prepare(&StartOptions {
        url,
        config_path: config_path.clone(),
        open_browser: !args.no_open,
        setup_code: args.setup_code,
    }))?;
    info!(config = %config_path.display(), "the config file is ready");
    if let Some((home, target)) = target {
        match contexts::commands::bridge_started(&home, target, &OsBridge, !args.background) {
            Ok(Some(switched)) => {
                println!("{}", contexts::commands::bridge_switched_line(&switched));
                for warning in &switched.warnings {
                    tracing::warn!("{warning}");
                }
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "the context of the MCP bridge was not saved"),
        }
    }

    // Started by the user: let the OS run the MCP bridge in the background
    // from now on, and add it to the start at login at the first start.
    // Started by the OS (`--background`): this is that run.
    if !args.foreground && !args.background && super::autostart::start(&config_path, first_start) {
        if first_start {
            put_the_program_on_the_path();
        }
        return Ok(ExitCode::SUCCESS);
    }

    let shutdown = Shutdown {
        #[cfg(windows)]
        stop_requests,
    };
    if args.background
        && let Some(home) = std::env::home_dir()
    {
        // A program that an update downloaded installed itself by now.
        super::update::remove_downloaded_program(&home);
        // What rooms wrote into the coding agents is as this program has it.
        crate::rooms::refresh(&home);
    }
    let bridge = Bridge::new(RunOptions {
        auto_update: auto_update_of(args.background),
        config_path,
        control_plane: prepared.config.control_plane,
        timings: Timings::default(),
        sync: prepared.sync,
        update: prepared.update,
    });
    let code = runtime.block_on(run_bridge(bridge, shutdown));
    // Held until the MCP bridge ended.
    #[cfg(any(target_os = "linux", windows))]
    drop(instance);
    Ok(code)
}

/// The MCP bridge that the OS runs from `~/.archestra/bin/` updates itself.
/// A run in a terminal never replaces a program, and neither does a copy of
/// the program that is not the installed one (a build of a developer that
/// runs with `--background`).
fn auto_update_of(background: bool) -> Option<super::AutoUpdate> {
    if !background {
        return None;
    }
    let home = std::env::home_dir()?;
    let installed = std::fs::canonicalize(layout::program_path(&home)).ok()?;
    let current = std::fs::canonicalize(std::env::current_exe().ok()?).ok()?;
    (current == installed).then_some(super::AutoUpdate {
        home,
        install: start_downloaded_program,
    })
}

/// Starts the downloaded program as `archestra bridge start`: it stops this
/// MCP bridge, copies itself over the installed program and starts the MCP
/// bridge again. Each OS starts it so that it outlives this MCP bridge: see
/// [`super::autostart::start_downloaded_program`].
fn start_downloaded_program(
    program: &std::path::Path,
    config_path: &std::path::Path,
) -> std::io::Result<()> {
    let arguments = super::update::install_arguments(config_path);
    super::autostart::start_downloaded_program(program, &arguments)
}

/// The last step of the first start on a computer: `archestra` works in each
/// new terminal. A failure is only a warning: the MCP bridge runs, and the
/// program works with its full path.
fn put_the_program_on_the_path() {
    let Some(home) = std::env::home_dir() else {
        return;
    };
    match crate::shell_path::add(&home) {
        Ok(added) => tracing::info!(?added, "the `archestra` command is on the PATH"),
        Err(error) => {
            tracing::warn!(%error, "cannot put the `archestra` command on the PATH");
        }
    }
}

/// Runs until the device is signed out (exit code 1) or a stop comes.
async fn run_bridge(mut bridge: Bridge, shutdown: Shutdown) -> ExitCode {
    tokio::select! {
        ended = bridge.run() => {
            match ended {
                Ok(()) => error!("signed out; run `archestra bridge start` again to sign in"),
                Err(error) => error!(%error, "the MCP bridge stopped"),
            }
            ExitCode::FAILURE
        }
        () = shutdown.wait() => {
            info!("stopping");
            ExitCode::SUCCESS
        }
    }
}

/// What stops the MCP bridge.
struct Shutdown {
    /// `archestra bridge stop`, for the MCP bridge in the background.
    #[cfg(windows)]
    stop_requests: Option<super::instance::StopRequests>,
}

impl Shutdown {
    /// Ctrl-C or SIGTERM. `launchctl bootout`, `systemctl --user stop` and
    /// `archestra bridge stop` send SIGTERM.
    #[cfg(unix)]
    async fn wait(self) {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate()).expect("install the SIGTERM handler");
        let mut interrupt = signal(SignalKind::interrupt()).expect("install the SIGINT handler");
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
    }

    /// The stop request of `archestra bridge stop` for the MCP bridge in the
    /// background, Ctrl-C for one in a terminal. The MCP bridge in the
    /// background has no console, so it does not listen for console events.
    #[cfg(windows)]
    async fn wait(self) {
        let Some(requests) = self.stop_requests else {
            if tokio::signal::ctrl_c().await.is_err() {
                std::future::pending::<()>().await;
            }
            return;
        };
        // A thread of its own, not `spawn_blocking`: the runtime does not wait
        // for it when it shuts down.
        let (sender, receiver) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            if requests.wait().is_ok() {
                let _ = sender.send(());
            }
        });
        if receiver.await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// The log file of the MCP bridge in the background on Windows and Linux.
/// launchd writes the output of the job to the log file; the start at login
/// of the other systems does not, so the program sends its own stdout and
/// stderr there. The stderr lines of the MCP servers go there as well.
/// Without it the program writes to the stderr it has.
///
/// A log file that grew large is put aside first (`mcp-bridge.log.1`), and
/// this start begins a new file. On macOS launchd opens the file, so
/// [`super::autostart::start`] puts it aside before launchd starts the job.
#[cfg(any(target_os = "linux", windows))]
pub fn write_output_to_log_file() -> std::io::Result<()> {
    use super::files;

    let home = std::env::home_dir()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no home folder"))?;
    let path = layout::bridge_log_path(&home);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Not while an MCP bridge in the background runs: it writes to this
    // file, and this process ends at once. Best effort: a file that cannot
    // be put aside is written on.
    if !matches!(super::instance::is_running(&home), Ok(true)) {
        let _ = files::rotate_log_file(&path, files::MAX_LOG_FILE_LEN);
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    #[cfg(unix)]
    {
        rustix::stdio::dup2_stdout(&file)?;
        rustix::stdio::dup2_stderr(&file)?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::IntoRawHandle;
        use windows_sys::Win32::System::Console::{
            FreeConsole, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
        };

        // Started by the Run key, the program got a console window of its
        // own: close it. A console that it shares (a terminal) stays.
        if super::win32::alone_in_console() {
            // SAFETY: plain call.
            unsafe { FreeConsole() };
        }
        // The handle stays open for the life of the process.
        let handle = file.into_raw_handle();
        // SAFETY: the handle is a valid file handle that is never closed.
        let set = unsafe {
            SetStdHandle(STD_OUTPUT_HANDLE, handle) != 0
                && SetStdHandle(STD_ERROR_HANDLE, handle) != 0
        };
        if !set {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}
