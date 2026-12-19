//! `archestra bridge start`: signs in if needed, then turns the MCP bridge
//! on.
//!
//! Started by the user, it signs this computer in with `archestra login`
//! when it holds no sign-in for the Archestra (or with the setup code of the
//! command it came from), links the device to that sign-in with no other
//! approval, turns the MCP bridge on, and makes the OS run
//! `archestra` in the background ([`crate::background`]), which runs the MCP
//! bridge: the command in the terminal ends. Like `archestra install`, it
//! copies the program to `~/.archestra/bin/` and puts it on the `PATH` of
//! the user ([`crate::shell_path`]) at each start. Nothing starts at login:
//! `archestra` runs in the background until the user logs out, and the start
//! at login of an older program goes. See [`super::autostart`] for each OS.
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
use crate::connect::commands::{System, ThisComputer};
use crate::connect::terminal::StdTerminal;
use crate::contexts::{self, ContextError, OsBridge};
use crate::{layout, update};

/// The options of `archestra bridge start`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StartArgs {
    /// The address of Archestra, for the first run of a context.
    pub url: Option<String>,
    /// The context to start for, as `--url` of its address: by its name.
    pub context: Option<String>,
    /// The context to start for, by the host of its deployment.
    pub host: Option<String>,
    /// The config file. Default: the current context's.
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
    Context(#[from] ContextError),
    #[error(transparent)]
    Background(#[from] background::BackgroundError),
    #[error("the sign-in did not finish. Run `archestra login --url {0}`, then try again.")]
    LogIn(String),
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
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(StartError::Runtime)?;
    // `--context <name>` and `--host <host>` are `--url` of that context's
    // address.
    let url = match (args.url, args.context.is_some() || args.host.is_some()) {
        (Some(url), _) => Some(url),
        (None, true) => {
            let home = std::env::home_dir().ok_or(StartError::NoHome)?;
            let named = contexts::Named::new(args.context.as_deref(), args.host.as_deref());
            Some(contexts::context_of_run(&home, named)?.base_url)
        }
        (None, false) => None,
    };
    // With no `--config`: the config file of the current context, or of the
    // context of `--url`.
    let (config_path, url, target) = match args.config {
        Some(path) => (std::path::absolute(&path).unwrap_or(path), url, None),
        None => {
            let home = std::env::home_dir().ok_or(StartError::NoHome)?;
            if url.is_none() {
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
            let target = match contexts::commands::bridge_target(&home, url.as_deref()) {
                // A computer that knows no Archestra, and no address: as
                // before contexts.
                Err(ContextError::NoContext) if url.is_none() => {
                    return Err(BridgeError::UrlRequired {
                        path: layout::bridge_config_path(&home),
                    }
                    .into());
                }
                target => target?,
            };
            (
                target.config_path.clone(),
                target.url.clone(),
                Some((home, target)),
            )
        }
    };
    // The config file of a context: `archestra` in the background follows
    // the contexts, so the OS entries name the config file of before
    // contexts.
    let of_a_context = target.as_ref().map(|(home, _)| home.clone());

    // The one sign-in of this computer: `archestra login`, when there is
    // none for this Archestra, or with the setup code of the command.
    let auth = super::DeviceAuth::of_this_user().ok_or(StartError::NoHome)?;
    let address = url.clone().or_else(|| {
        super::config::Config::load(&config_path)
            .ok()
            .flatten()
            .map(|config| config.control_plane.base_url)
    });
    if let Some(address) = address {
        let base_url = super::config::normalize_base_url(&address);
        if (args.setup_code.is_some() || !auth.signed_in(&base_url))
            && !crate::grant::sign_in_with_login(
                &std::env::home_dir().ok_or(StartError::NoHome)?,
                &base_url,
                args.setup_code.as_deref(),
                !args.no_open,
            )
        {
            return Err(StartError::LogIn(base_url));
        }
    }

    // Link the device (first run) and sync the config file from Archestra.
    let prepared = runtime.block_on(super::prepare(&StartOptions {
        url,
        config_path: config_path.clone(),
        auth: auth.clone(),
    }))?;
    info!(config = %config_path.display(), "the config file is ready");
    if let Some((home, target)) = target {
        match contexts::commands::bridge_started(&home, target, &OsBridge, true) {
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

    // Started by the user: turn the MCP bridge on, and let the OS run
    // `archestra` in the background, which runs it.
    if !args.foreground {
        let home = of_a_context.clone().or_else(std::env::home_dir);
        if in_the_background(&config_path, home.as_deref(), of_a_context.is_some()) {
            return Ok(ExitCode::SUCCESS);
        }
    }

    let bridge = Bridge::new(RunOptions {
        config_path,
        control_plane: prepared.config.control_plane,
        auth,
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
    home: Option<&std::path::Path>,
    of_a_context: bool,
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
    // `archestra` in the background follows the contexts when the OS runs
    // it with the config file of before contexts.
    let followed = layout::bridge_config_path(home);
    let entry_config = if of_a_context {
        followed.as_path()
    } else {
        config_path
    };
    match super::autostart::start_at(home, entry_config) {
        Ok(()) => {
            crate::shell_path::put_the_program_on_the_path(home);
            println!("{}", super::autostart::started_message());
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
/// log file; the background start of the other systems does not, so the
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
