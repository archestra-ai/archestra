//! `archestra background`: the agent of the program, which the OS runs in
//! the background from `~/.archestra/bin/`, now and at each login
//! ([`crate::agent`]). The user does not run it: `archestra install`,
//! `archestra bridge start` and a switch of the context make the OS start
//! it ([`crate::agent::autostart`]), and the tray icon starts it at its own
//! start when none runs. launchd and systemd start it again when it fails.
//! It is the one updater of the program, and it does not depend on the MCP
//! bridge.
//!
//! It runs these parts side by side, until the OS stops it:
//!
//! - The watch of the current Archestra ([`crate::agent::watch`]): its
//!   manifest and the person's Nocturne proposals, about once a minute, which
//!   the tray icon reads from the local API ([`crate::agent::api`]).
//! - The proposals of Nocturne that wait for this computer
//!   ([`crate::nocturne::watch_in_agent`]), applied as they come, on a
//!   thread of its own. An update and the end of the agent wait for an
//!   apply that is in work.
//!
//!   These two run only in the agent that answers the local API. A second
//!   `archestra background` of the same user does not get it, and leaves
//!   both to the first.
//! - The update of the program ([`crate::update::auto_update_loop`]): it
//!   asks Archestra for its program at the start and then about every
//!   three minutes ([`crate::update::CHECK_INTERVAL`], with jitter), and
//!   installs a new one when Archestra allows it. It needs no MCP bridge and
//!   no sign-in: a device with rooms only gets updates too.
//! - The MCP bridge, while it is on ([`crate::bridge::is_on`]): the device
//!   is signed in and `archestra bridge stop` did not turn it off. It looks
//!   every 2 seconds, so `archestra bridge stop` and `archestra bridge start`
//!   take effect in that time, and `archestra` keeps running.
//!
//! The OS runs it with no `--config` (an older program gave the config
//! file of before contexts, `~/.archestra/mcp-bridge/config.yaml`). With no
//! `--config`, or with that file, it runs the MCP bridge of the connected
//! context
//! ([`crate::contexts::bridge_config_to_run`]): a switch of context or a
//! disconnect takes effect in the same 2 seconds, with no new start. On a
//! computer with one Archestra that is the same file. Another `--config`
//! names the one config file to run.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tracing::{error, info};

use crate::bridge::{self, Bridge, BridgeError, RunOptions, StartOptions, Timings};
use crate::{contexts, layout, update};

/// How often the MCP bridge part looks if the bridge is on.
const SWITCH_CHECK_INTERVAL: Duration = Duration::from_secs(2);
/// The wait after the MCP bridge stopped with an error, before it starts
/// again.
const RESTART_DELAY: Duration = Duration::from_secs(60);
/// How long the agent that was asked to stop lets an apply of a Nocturne
/// proposal end: its files, and the record of it. No other apply begins
/// meanwhile ([`crate::nocturne::Applies`]). A report that this cuts off is
/// sent again by the next agent, which knows what was written
/// ([`crate::nocturne::Handled`]).
///
/// With [`RUNTIME_END_WAIT`] it stays well below the time that a start or
/// a stop waits for the agent that ran before: launchd takes no new job
/// until the old process is gone, and a start tries for 6 seconds
/// ([`crate::agent::autostart`]); an install on Linux and Windows waits 10
/// seconds for the lock of the agent.
const APPLY_END_WAIT: Duration = Duration::from_secs(2);
/// How long the end of the agent waits for a thread that still asks the
/// credential store of the system.
const RUNTIME_END_WAIT: Duration = Duration::from_millis(500);

/// The options of `archestra background`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BackgroundArgs {
    /// The config file of the MCP bridge. Default:
    /// `~/.archestra/mcp-bridge/config.yaml`.
    pub config: Option<PathBuf>,
}

#[derive(Debug, thiserror::Error)]
pub enum BackgroundError {
    #[error("cannot find the home folder")]
    NoHome,
    #[error("cannot start the runtime: {0}")]
    Runtime(std::io::Error),
    #[cfg(any(target_os = "linux", windows))]
    #[error("cannot take the lock of archestra in the background: {0}")]
    Lock(#[source] std::io::Error),
}

/// Runs `archestra background` until the OS stops it.
pub fn run(args: BackgroundArgs) -> Result<ExitCode, BackgroundError> {
    let home = std::env::home_dir().ok_or(BackgroundError::NoHome)?;
    // One at a time on Windows and Linux, and `archestra uninstall` finds it
    // (launchd knows its job on macOS).
    #[cfg(any(target_os = "linux", windows))]
    let instance = match crate::agent::instance::InstanceLock::acquire(&home)
        .map_err(BackgroundError::Lock)?
    {
        Some(lock) => lock,
        None => {
            info!("archestra runs in the background already");
            return Ok(ExitCode::SUCCESS);
        }
    };
    #[cfg(windows)]
    let shutdown = Shutdown {
        stop_requests: Some(
            crate::agent::instance::StopRequests::listen().map_err(BackgroundError::Lock)?,
        ),
    };
    #[cfg(unix)]
    let shutdown = Shutdown {};

    // Another config file than the one of before contexts: the MCP bridge
    // of that file only. Else the MCP bridge of the connected context.
    let followed = layout::bridge_config_path(&home);
    let pinned = args
        .config
        .map(|path| std::path::absolute(&path).unwrap_or(path))
        .filter(|path| *path != followed);
    // The programs that updates downloaded and that installed themselves by
    // now. One that an install still runs from is new: it stays.
    update::remove_stale_downloads(&home);
    // What rooms wrote into the coding agents is as this program has it.
    crate::rooms::refresh(&home);
    // The setup tokens of the files of an older program go into the
    // credential store of the system.
    crate::connect::kept::move_to_store(&crate::connect::paths::Environment::of_this_process_now(
        &home,
    ));

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(BackgroundError::Runtime)?;
    let in_flight = Arc::new(AtomicUsize::new(0));
    let auto_update = auto_update_of(&home);
    if auto_update.is_none() {
        info!("this copy of the program is not the installed one: it does not update itself");
    }
    // What the agent finds at the current Archestra, and its local API,
    // where the tray icon reads it. Without the API (another agent of this
    // user answers there) this one watches nothing: the tray icon could not
    // read it, and one process waits for the Nocturne proposals.
    let watch = Arc::new(crate::agent::watch::Watch::default());
    let api_runs = match crate::agent::api::serve(&home, Arc::clone(&watch)) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(%error, "the local API of the agent does not run");
            false
        }
    };
    // The applies of Nocturne proposals. The watch of the proposals runs
    // on a thread of its own, and tells the agent whether it waits for
    // them: the tray icon reads that from the local API.
    let applies = Arc::new(crate::nocturne::Applies::default());
    if api_runs {
        let (sees, waits, asked) = (Arc::clone(&watch), Arc::clone(&watch), Arc::clone(&watch));
        let started = crate::nocturne::watch_in_agent(
            &home,
            Arc::clone(&applies),
            crate::nocturne::AgentWatch {
                sees_archestra: move || sees.sees_archestra(crate::agent::api::FRESH_FOR),
                waits: move |waits_now| waits.set_waits_for_proposals(waits_now),
                applied: move || asked.ask_again(),
            },
        );
        if let Err(error) = started {
            tracing::warn!(%error, "the agent does not wait for Nocturne proposals");
        }
    }
    // A task of its own: the parts below share one, and one of them that
    // waits (the MCP bridge reads the credential store of the system) must
    // not hold the watch that the tray icon reads.
    if api_runs {
        runtime.spawn(crate::agent::watch::run(home.clone(), Arc::clone(&watch)));
    }
    // Only the installed copy, as for the updates: a copy that someone
    // tries out does not write into Antigravity's folder.
    if auto_update.is_some()
        && let Err(error) = crate::connect::antigravity::watch_in_agent(&home)
    {
        tracing::warn!(%error, "the agent does not keep Antigravity's skills up to date");
    }
    runtime.block_on(async {
        let busy = [in_flight.as_ref(), applies.in_work()];
        tokio::select! {
            () = update::auto_update_loop(auto_update.as_ref(), &busy) => {}
            () = bridge_loop(&home, pinned.as_deref(), &in_flight) => {}
            () = shutdown.wait() => info!("stopping"),
        }
        // No apply begins from now on, and one that is in work ends first:
        // its files are written whole.
        applies.end();
        let until = tokio::time::Instant::now() + APPLY_END_WAIT;
        while applies.in_work().load(Ordering::SeqCst) > 0 {
            if tokio::time::Instant::now() >= until {
                tracing::warn!("an apply of a Nocturne proposal did not end in time");
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    // Not a plain drop: it would wait for a thread that the credential
    // store holds, and the agent would not end.
    runtime.shutdown_timeout(RUNTIME_END_WAIT);
    #[cfg(any(target_os = "linux", windows))]
    drop(instance);
    Ok(ExitCode::SUCCESS)
}

/// Only the program in `~/.archestra/bin/` replaces itself. Another copy (a
/// build of a developer) never does.
fn auto_update_of(home: &Path) -> Option<update::AutoUpdate> {
    let installed = std::fs::canonicalize(layout::program_path(home)).ok()?;
    let current = std::fs::canonicalize(std::env::current_exe().ok()?).ok()?;
    (current == installed).then(|| update::AutoUpdate {
        home: home.to_owned(),
        install: start_downloaded_program,
        interval: update::CHECK_INTERVAL,
        retry_waits: &update::RETRY_WAITS,
    })
}

/// Starts the downloaded program as `archestra install`: it stops this
/// process, copies itself over the installed program and starts `archestra`
/// in the background again. Each OS starts it so that it outlives this
/// process: see [`crate::agent::autostart::start_downloaded_program`].
fn start_downloaded_program(program: &Path) -> std::io::Result<()> {
    // Only forward: the file itself says its version before it starts.
    let home = std::env::home_dir().ok_or_else(|| std::io::Error::other("no home folder"))?;
    update::goes_forward(&home, program).map_err(std::io::Error::other)?;
    crate::agent::autostart::start_downloaded_program(program, &update::install_arguments())
}

/// The config file of the MCP bridge to run now. `None`: no MCP bridge is
/// on. `pinned`: the config file that `--config` named; without it, the one
/// of the connected context.
fn config_to_run(home: &Path, pinned: Option<&Path>) -> Option<PathBuf> {
    let config_path = match pinned {
        Some(path) => path.to_owned(),
        None => contexts::bridge_config_to_run(home)?,
    };
    bridge::is_on(&config_path).then_some(config_path)
}

/// Runs the MCP bridge while it is on. It does not return.
async fn bridge_loop(home: &Path, pinned: Option<&Path>, in_flight: &Arc<AtomicUsize>) {
    loop {
        let config_path = loop {
            if let Some(config_path) = config_to_run(home, pinned) {
                break config_path;
            }
            tokio::time::sleep(SWITCH_CHECK_INTERVAL).await;
        };
        let config_path = config_path.as_path();
        info!("the MCP bridge starts");
        tokio::select! {
            ended = run_bridge(config_path, Arc::clone(in_flight)) => match ended {
                Ok(()) => {
                    error!("signed out; run `archestra bridge start` again to sign in");
                    // Off until the user signs in again: not a new sign-in
                    // at each check. A config file that is gone (its context
                    // was removed) is off already. A `stopped` file that is
                    // there keeps its reason: a logout's lets the next
                    // sign-in start the bridge again.
                    if config_path.is_file()
                        && !bridge::stopped_path(config_path).exists()
                        && let Err(error) = bridge::turn_off(config_path)
                    {
                        error!(%error, "cannot turn the MCP bridge off");
                    }
                }
                Err(error) => {
                    error!(%error, "the MCP bridge stopped; it starts again in a minute");
                    tokio::time::sleep(RESTART_DELAY).await;
                }
            },
            () = wait_until(|| config_to_run(home, pinned).as_deref() != Some(config_path)) => {
                info!("the MCP bridge is off; `archestra bridge start` turns it on again");
            }
        }
    }
}

/// Syncs the config file and runs the MCP bridge. It returns when the
/// device is signed out.
async fn run_bridge(config_path: &Path, in_flight: Arc<AtomicUsize>) -> Result<(), BridgeError> {
    let prepared = bridge::prepare(&StartOptions {
        url: None,
        config_path: config_path.to_owned(),
        open_browser: true,
        setup_code: None,
        background: true,
        home: None,
    })
    .await?;
    let mut bridge = Bridge::new(RunOptions {
        config_path: config_path.to_owned(),
        control_plane: prepared.config.control_plane,
        timings: Timings::default(),
        sync: prepared.sync,
        update: prepared.update,
        in_flight,
    });
    bridge.run().await
}

async fn wait_until(check: impl Fn() -> bool) {
    while !check() {
        tokio::time::sleep(SWITCH_CHECK_INTERVAL).await;
    }
}

/// What stops `archestra` in the background, or the MCP bridge in a
/// terminal.
pub(crate) struct Shutdown {
    /// The stop request of `archestra uninstall` and of a new install, for
    /// `archestra` in the background.
    #[cfg(windows)]
    pub(crate) stop_requests: Option<crate::agent::instance::StopRequests>,
}

impl Shutdown {
    /// Ctrl-C or SIGTERM. `launchctl bootout`, `systemctl --user stop` and
    /// the stop of an install send SIGTERM.
    #[cfg(unix)]
    pub(crate) async fn wait(self) {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate()).expect("install the SIGTERM handler");
        let mut interrupt = signal(SignalKind::interrupt()).expect("install the SIGINT handler");
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
    }

    /// The stop request for `archestra` in the background, Ctrl-C for the
    /// MCP bridge in a terminal. `archestra` in the background has no
    /// console, so it does not listen for console events.
    #[cfg(windows)]
    pub(crate) async fn wait(self) {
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
