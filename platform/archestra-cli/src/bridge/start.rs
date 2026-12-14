//! `archestra bridge start`: signs in if needed, then turns the MCP bridge
//! on.
//!
//! Started by the user, it signs in (the first time, or when Archestra
//! rejected the device key), turns the MCP bridge on, and makes the OS run
//! `archestra` in the background ([`crate::background`]), which runs the MCP
//! bridge: the command in the terminal ends. Like `archestra install`, it
//! copies the program to `~/.archestra/bin/` and puts it on the `PATH` of
//! the user ([`crate::shell_path`]) at each start. The first start on a
//! computer also adds `archestra` to the start at login; a later start keeps
//! what `archestra bridge enable-auto-start` and `archestra bridge
//! disable-auto-start` set. See [`super::autostart`] for each OS.
//!
//! With `--foreground` the MCP bridge runs in this terminal instead. With
//! `--background` (the start at login of an older program) this process
//! is `archestra background`.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use tracing::{error, info, warn};

use super::{Bridge, BridgeError, RunOptions, StartOptions, Timings};
use crate::background::{self, BackgroundArgs, Shutdown};
use crate::{layout, update};

/// The options of `archestra bridge start`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StartArgs {
    /// The address of Archestra. Necessary for the first run only.
    pub url: Option<String>,
    /// The config file. Default: `~/.archestra/mcp-bridge/config.yaml`.
    pub config: Option<PathBuf>,
    /// Run in this terminal, not in the background.
    pub foreground: bool,
    pub no_open: bool,
    /// From the command of a setup dialog in Archestra.
    pub setup_code: Option<String>,
    /// The start at login of an older program: this process is
    /// `archestra background`.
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
    Background(#[from] background::BackgroundError),
}

/// Runs `archestra bridge start`. It returns at once when the MCP bridge
/// runs in the background from now on, or when the MCP bridge in this
/// terminal ends.
pub fn run(args: StartArgs) -> Result<ExitCode, StartError> {
    if args.background {
        return Ok(background::run(BackgroundArgs {
            config: args.config,
        })?);
    }
    let home = std::env::home_dir();
    let config_path = match args.config {
        Some(path) => std::path::absolute(&path).unwrap_or(path),
        None => layout::bridge_config_path(home.as_deref().ok_or(StartError::NoHome)?),
    };
    // The first start on this computer: the sign-in below writes the file.
    let first_start = !config_path.is_file();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(StartError::Runtime)?;

    // Sign in (first run) and sync the config file from Archestra.
    let prepared = runtime.block_on(super::prepare(&StartOptions {
        url: args.url,
        config_path: config_path.clone(),
        open_browser: !args.no_open,
        setup_code: args.setup_code,
    }))?;
    info!(config = %config_path.display(), "the config file is ready");

    // Started by the user: turn the MCP bridge on, and let the OS run
    // `archestra` in the background, which runs it.
    if !args.foreground && in_the_background(&config_path, first_start, home.as_deref()) {
        return Ok(ExitCode::SUCCESS);
    }

    let bridge = Bridge::new(RunOptions {
        config_path,
        control_plane: prepared.config.control_plane,
        timings: Timings::default(),
        sync: prepared.sync,
        update: prepared.update,
        in_flight: Arc::default(),
    });
    #[cfg(windows)]
    let shutdown = Shutdown {
        stop_requests: None,
    };
    #[cfg(unix)]
    let shutdown = Shutdown {};
    Ok(runtime.block_on(run_bridge(bridge, shutdown)))
}

/// Turns the MCP bridge on and makes the OS run `archestra` in the
/// background. `false`: that did not work, and the caller runs the MCP
/// bridge in this terminal, so the user is not left with nothing.
fn in_the_background(
    config_path: &std::path::Path,
    first_start: bool,
    home: Option<&std::path::Path>,
) -> bool {
    if let Err(error) = super::turn_on(config_path) {
        warn!(%error, "the MCP bridge runs in this terminal instead of the background");
        return false;
    }
    let Some(home) = home else {
        warn!("no start in the background: cannot find the home folder");
        return false;
    };
    // The updates of the program ask the Archestra of the MCP bridge, when
    // no install named one.
    if update::archestra_url(home).is_none()
        && let Ok(Some(config)) = super::config::Config::load(config_path)
        && let Err(error) = update::save_archestra_url(home, &config.control_plane.base_url)
    {
        warn!(%error, "cannot save the address of Archestra for the updates");
    }
    let add_to_login = first_start || !layout::program_path(home).is_file();
    match super::autostart::start(config_path, add_to_login) {
        Ok(started) => {
            crate::shell_path::put_the_program_on_the_path(home);
            println!("{}", super::autostart::started_message(started));
            true
        }
        Err(error) => {
            warn!(%error, "the MCP bridge runs in this terminal instead of the background");
            false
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

/// The log file of `archestra` in the background on Windows and Linux: the
/// log file of the MCP bridge. launchd writes the output of the job to the
/// log file; the start at login of the other systems does not, so the
/// program sends its own stdout and stderr there. The stderr lines of the MCP servers go there as well.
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
    // Not while `archestra` in the background runs: it writes to this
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
            FreeConsole, GetConsoleProcessList, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
        };

        // Started by the Run key, the program got a console window of its
        // own: close it. A console that it shares (a terminal) stays.
        let mut processes = [0u32; 2];
        // SAFETY: the buffer and its length match.
        let attached = unsafe { GetConsoleProcessList(processes.as_mut_ptr(), 2) };
        if attached == 1 {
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
