//! The MCP bridge: the Archestra tunnel client.
//!
//! It runs on the computer of a user. It asks Archestra for MCP requests (a
//! long poll), sends each to an MCP server on the computer (a stdio process
//! or a local streamable HTTP server), and posts the MCP response.
//!
//! Archestra has the config of the MCP servers: the command or the URL of
//! each, and whether it is on. The tunnel client keeps a
//! copy in the config file and brings it up to date with a sync.
//!
//! [`prepare`] signs the device in and does the first sync. [`Bridge::run`]
//! does the work until Archestra rejects the device key. [`start`] and
//! [`stop`] are the commands `archestra bridge start` and
//! `archestra bridge stop`.
//!
//! The MCP bridge in the background is a part of `archestra` in the
//! background ([`crate::background`]): it runs while the bridge is on
//! ([`is_on`]). `archestra bridge stop` turns it off and `archestra` keeps
//! running, so the program still updates itself.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tracing::{info, warn};

pub mod autostart;
pub(crate) mod backoff;
mod channels;
pub(crate) mod command_line;
pub mod config;
mod control;
pub mod control_plane;
mod dispatcher;
pub(crate) mod files;
pub(crate) mod http_server;
#[cfg(any(target_os = "linux", windows, test))]
pub(crate) mod instance;
pub(crate) mod jsonrpc;
pub(crate) mod link;
pub(crate) mod open_url;
pub(crate) mod process_tree;
pub mod remove;
mod report;
pub mod sign_in;
pub mod start;
pub mod state;
pub mod state_file;
pub mod status;
mod stdio_server;
pub mod stop;
mod sync;
mod template;
pub(crate) mod timestamp;
pub(crate) mod wait;
#[cfg(windows)]
pub(crate) mod win32;

pub use backoff::Backoff;
pub use state::{BridgeState, BridgeStatus, ServerState, ServerStatus, SyncState, Update};

use channels::{ChannelMap, Supervisor};
use config::{Config, ConfigError, ControlPlaneConfig};
use control::Control;
use control_plane::{ControlPlane, ControlPlaneError};
use sign_in::SignInError;
use sync::{SyncError, SyncRequest, Synced};
use template::Variables;

/// Sync requests that wait for the sync loop. A request that finds the queue
/// full is dropped: a sync that did not start yet gets the same config.
const SYNC_QUEUE: usize = 8;
/// Restart requests that wait for the supervisor. It takes them at once.
const RESTART_QUEUE: usize = 8;

/// The waits of the client. [`Timings::default`] has the values for normal
/// operation; tests use short ones.
#[derive(Debug, Clone, Copy)]
pub struct Timings {
    /// The hold that the client asks for with each poll (`timeout_ms`).
    pub poll_wait: Duration,
    /// The poll request gives up this long after `poll_wait`.
    pub poll_guard: Duration,
    /// How often the client looks at the modification time of the config file.
    pub config_check_interval: Duration,
    /// The client syncs the config file when this time passed with no sync.
    pub sync_interval: Duration,
    /// The wait between a change of the state and its report to Archestra.
    /// Changes that come in this time make one report.
    pub state_report_delay: Duration,
    /// Retries of polls and response POSTs.
    pub control_plane_backoff: Backoff,
    /// Restarts of stdio MCP servers and reconnects to HTTP MCP servers.
    pub mcp_server_backoff: Backoff,
    /// The longest wait for the `initialize` answer of an MCP server.
    pub initialize_timeout: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            // The values of the OpenAI client: 30 s poll wait, 5 s guard.
            poll_wait: Duration::from_secs(30),
            poll_guard: Duration::from_secs(5),
            config_check_interval: Duration::from_secs(2),
            sync_interval: Duration::from_secs(5 * 60),
            state_report_delay: Duration::from_millis(500),
            control_plane_backoff: Backoff {
                initial: Duration::from_millis(500),
                max: Duration::from_secs(30),
            },
            mcp_server_backoff: Backoff {
                initial: Duration::from_secs(1),
                max: Duration::from_secs(30),
            },
            initialize_timeout: Duration::from_secs(60),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum BridgeError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error(transparent)]
    SignIn(#[from] SignInError),
    #[error("cannot make the HTTP client: {0}")]
    HttpClient(#[source] ControlPlaneError),
    #[error("cannot make the HTTP client for the local MCP servers: {0}")]
    LocalHttpClient(#[source] reqwest::Error),
    #[error("no config file at {path}: give the address of Archestra with --url")]
    UrlRequired { path: PathBuf },
    #[error("--url must be an https:// address (http:// works only for localhost)")]
    InvalidUrl,
}

/// How [`prepare`] starts.
#[derive(Debug, Clone)]
pub struct StartOptions {
    /// The address of Archestra. Necessary only when no config file exists.
    pub url: Option<String>,
    pub config_path: PathBuf,
    /// Open the approval page in the browser. The URL is printed always.
    pub open_browser: bool,
    /// From the command of a setup dialog in Archestra, which then approves
    /// the sign-in in place: no approval page is opened.
    pub setup_code: Option<String>,
    /// `archestra` in the background runs it, and no person asked for a
    /// sign-in ([`sign_in::SignInOptions::background`]).
    pub background: bool,
    /// The home of the sign-in of this computer; `None`: the home of the
    /// user who runs the program.
    pub home: Option<PathBuf>,
}

/// What [`prepare`] made ready.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    /// The config that is in the config file.
    pub config: Config,
    /// How the sync at the start went.
    pub sync: SyncState,
    /// Archestra serves another program than the one that runs.
    pub update: Option<Update>,
}

/// Makes the device ready to run:
///
/// 1. No config file: sign in and write the file.
/// 2. Sync: get the config of the device from Archestra and, when it has
///    other MCP entries than the file, write the file from it.
/// 3. If Archestra rejects the device key in step 2: sign in again and do
///    step 2 again.
///
/// If Archestra cannot be reached in step 2, the file stays as it is: the
/// tunnel client runs the MCP servers of the last sync.
pub async fn prepare(options: &StartOptions) -> Result<Prepared, BridgeError> {
    let http = control_plane::http_client().map_err(BridgeError::HttpClient)?;
    let path = options.config_path.as_path();
    let home = options.home.clone().or_else(std::env::home_dir);

    // A key that is gone from the credential store of the system is one
    // that Archestra does not know: the sync at the start finds it rejected,
    // and the device signs in again.
    let loaded = match Config::load_with_key(path) {
        Err(config::ConfigError::NoKey { .. }) => Config::load(path)?,
        loaded => loaded?,
    };
    let mut config = match loaded {
        Some(config) => {
            let other_url = options
                .url
                .as_deref()
                .map(config::normalize_base_url)
                .filter(|url| *url != config.control_plane.base_url);
            if let Some(url) = other_url {
                warn!(
                    url,
                    base_url = config.control_plane.base_url,
                    "--url has no effect: the config file has the address of Archestra"
                );
            }
            config
        }
        None => {
            let url = options
                .url
                .as_deref()
                .ok_or_else(|| BridgeError::UrlRequired {
                    path: path.to_owned(),
                })?;
            let base_url = config::normalize_base_url(url);
            if !config::is_secure_base_url(&base_url) {
                return Err(BridgeError::InvalidUrl);
            }
            let control_plane =
                sign_in::sign_in(&http, &base_url, &sign_in_options(options), home.as_deref())
                    .await?;
            // Under the lock of the links: a link of the tray icon may
            // have written the file meanwhile.
            let config = link::save_signed_in(
                home.as_deref(),
                &http,
                path,
                None,
                Config::new(control_plane),
            )
            .await?;
            info!(path = %path.display(), "signed in; wrote the config file");
            config
        }
    };

    // A device with a key, at a deployment that takes the tokens of the CLI
    // grant for it, on a computer that holds the grant: it signs in again
    // with no key, which replaces the device and so ends the key, and the
    // key leaves the credential store. The program has one credential then.
    if !config.control_plane.grant
        && let Some(home) = home.as_deref()
        && crate::grant::signed_in(
            home,
            &crate::connect::remote::origin_of(&config.control_plane.base_url),
        )
        .is_some()
        && sign_in::grant_device(&config.control_plane.base_url).await
        && let Some(control_plane) =
            sign_in::with_grant_as(home, &http, &config.control_plane.base_url, true).await
    {
        info!("the device signs in with the sign-in of archestra, and has no key any more");
        let old = config::device_key_account(&config.control_plane.base_url);
        config.control_plane = control_plane;
        config.save(path)?;
        if let Err(error) = crate::grant::secrets::delete(&old) {
            warn!(%error, "the key of before stays in the credential store of the system");
        }
    }

    let mut synced = sync_at_start(&http, &config.control_plane, path, home.as_deref()).await?;
    if matches!(synced, StartSync::KeyRejected) {
        // The terminal says it in plain words: the sign-in prints that the
        // device is not authorized.
        info!("Archestra rejected the device key; signing in again");
        let rejected = config.control_plane.tunnel_id.clone();
        config.control_plane = sign_in::sign_in(
            &http,
            &config.control_plane.base_url,
            &sign_in_options(options),
            home.as_deref(),
        )
        .await?;
        config =
            link::save_signed_in(home.as_deref(), &http, path, Some(&rejected), config).await?;
        synced = sync_at_start(&http, &config.control_plane, path, home.as_deref()).await?;
    }
    Ok(match synced {
        StartSync::Synced(synced) => Prepared {
            sync: SyncState {
                synced_at: synced.synced_at,
                failed: false,
            },
            update: synced.update,
            config: synced.config,
        },
        // The time in the file is the best that is known of the last good
        // sync: the time of the last one that changed the MCP entries.
        StartSync::Failed | StartSync::KeyRejected => Prepared {
            sync: SyncState {
                synced_at: config.last_sync(),
                failed: true,
            },
            update: None,
            config,
        },
    })
}

fn sign_in_options(options: &StartOptions) -> sign_in::SignInOptions<'_> {
    sign_in::SignInOptions {
        open_browser: options.open_browser,
        setup_code: options.setup_code.as_deref(),
        background: options.background,
    }
}

/// How the sync of [`prepare`] ended.
enum StartSync {
    /// The sync was successful.
    Synced(Box<Synced>),
    /// The config file stays as it is.
    Failed,
    KeyRejected,
}

async fn sync_at_start(
    http: &reqwest::Client,
    sign_in: &ControlPlaneConfig,
    path: &Path,
    home: Option<&Path>,
) -> Result<StartSync, ConfigError> {
    let control_plane = ControlPlane::new(http.clone(), sign_in).with_home(home);
    match sync::sync(&control_plane, sign_in, path).await {
        Ok(synced) => {
            info!(path = %path.display(), "synced the config file from Archestra");
            Ok(StartSync::Synced(Box::new(synced)))
        }
        Err(SyncError::ControlPlane(error)) if error.is_auth() => Ok(StartSync::KeyRejected),
        Err(SyncError::ControlPlane(error)) => {
            warn!(%error, "could not sync from Archestra; the config file stays as it is");
            Ok(StartSync::Failed)
        }
        Err(SyncError::Config(error)) => Err(error),
    }
}

/// The HTTP client for the calls to Archestra.
pub fn http_client() -> Result<reqwest::Client, ControlPlaneError> {
    control_plane::http_client()
}

/// The file that `archestra bridge stop` leaves next to the config file. While
/// it is there, `archestra` in the background does not run the MCP bridge.
pub fn stopped_path(config_path: &Path) -> PathBuf {
    config_path.with_file_name("stopped")
}

/// The MCP bridge is on: the device is signed in (the config file is there)
/// and `archestra bridge stop` did not turn it off.
pub fn is_on(config_path: &Path) -> bool {
    config_path.is_file() && !stopped_path(config_path).exists()
}

/// Turns the MCP bridge on: `archestra` in the background starts it within
/// a few seconds.
pub fn turn_on(config_path: &Path) -> io::Result<()> {
    match std::fs::remove_file(stopped_path(config_path)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Turns the MCP bridge off: `archestra` in the background stops it within a
/// few seconds, and keeps it off, also after a new login, until `archestra
/// bridge start`. `false`: it was off already.
pub fn turn_off(config_path: &Path) -> io::Result<bool> {
    let was_on = is_on(config_path);
    let path = stopped_path(config_path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, "")?;
    Ok(was_on)
}

/// What the `stopped` file holds when a logout turned the MCP bridge off:
/// the next login turns it on again ([`link::with_login`]). The file that
/// `archestra bridge stop` leaves is empty, and a login leaves it. Older
/// programs only look whether the file is there.
const SIGNED_OUT: &str = "signed-out";

/// Turns the MCP bridge off for a logout: Archestra refuses its key from
/// then on, so the next sign-in gives it a new one. A bridge that the
/// person stopped keeps its stop. `false`: it was off already.
pub fn turn_off_for_sign_out(config_path: &Path) -> io::Result<bool> {
    let was_on = is_on(config_path);
    if !was_on && stopped_reason(config_path).as_deref() == Some("") {
        return Ok(false);
    }
    let path = stopped_path(config_path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, SIGNED_OUT)?;
    Ok(was_on)
}

/// What the `stopped` file holds when a sign-in wrote the config file but
/// did not start the MCP bridge (the device of the session uploads): its
/// key is good, and the link starts it with no new device.
const NOT_STARTED: &str = "not-started";

/// A logout turned the MCP bridge off, and nothing turned it on or off
/// since.
pub fn off_for_sign_out(config_path: &Path) -> bool {
    stopped_reason(config_path).as_deref() == Some(SIGNED_OUT)
}

/// The MCP bridge was signed in but never started: [`mark_not_started`].
pub fn never_started(config_path: &Path) -> bool {
    stopped_reason(config_path).as_deref() == Some(NOT_STARTED)
}

/// Keeps the MCP bridge off, as signed in but never started, for a sign-in
/// that writes its config file and does not start it. A `stopped` file of
/// the person stays as it is; the one of a logout makes way, as the new key
/// is good.
pub fn mark_not_started(config_path: &Path) -> io::Result<()> {
    let path = stopped_path(config_path);
    if path.exists() && !off_for_sign_out(config_path) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, NOT_STARTED)
}

fn stopped_reason(config_path: &Path) -> Option<String> {
    std::fs::read_to_string(stopped_path(config_path))
        .ok()
        .map(|text| text.trim().to_owned())
}

/// How a [`Bridge`] runs.
#[derive(Debug, Clone)]
pub struct RunOptions {
    pub config_path: PathBuf,
    /// The sign-in of the device, from the config file.
    pub control_plane: ControlPlaneConfig,
    pub timings: Timings,
    /// How the sync of [`prepare`] went.
    pub sync: SyncState,
    /// What the sync of [`prepare`] said of the program.
    pub update: Option<Update>,
    /// How many commands of Archestra are in work. The update of the program
    /// waits for none ([`crate::update::auto_update_loop`]).
    pub in_flight: Arc<AtomicUsize>,
}

/// The tunnel client.
#[derive(Debug)]
pub struct Bridge {
    options: RunOptions,
    state: watch::Sender<BridgeState>,
    sync_requests: mpsc::Receiver<SyncRequest>,
    /// The sender for the sync requests of Archestra.
    sync_sender: mpsc::Sender<SyncRequest>,
}

impl Bridge {
    pub fn new(options: RunOptions) -> Self {
        let mut state = BridgeState::new(options.sync);
        state.update = options.update.clone();
        let (sync_sender, sync_requests) = mpsc::channel(SYNC_QUEUE);
        Self {
            options,
            state: watch::Sender::new(state),
            sync_requests,
            sync_sender,
        }
    }

    /// The state of the tunnel client, for a reader outside it. It closes
    /// when the [`Bridge`] is dropped.
    pub fn state(&self) -> watch::Receiver<BridgeState> {
        self.state.subscribe()
    }

    /// Runs the tunnel client: keeps the MCP servers of the config file in
    /// operation, polls Archestra, answers the commands, syncs the config
    /// file, and reports the state to Archestra and to the state file.
    ///
    /// It returns only when Archestra rejects the device key (the status is
    /// then [`BridgeStatus::SignedOut`]). Dropping the future stops the MCP
    /// servers.
    pub async fn run(&mut self) -> Result<(), BridgeError> {
        let options = &self.options;
        let timings = options.timings;
        let state = &self.state;
        let http = control_plane::http_client().map_err(BridgeError::HttpClient)?;
        // The MCP servers are on this computer: no proxy.
        let local_http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(BridgeError::LocalHttpClient)?;
        let control_plane = Arc::new(ControlPlane::new(http, &options.control_plane));
        let (channels_tx, channels_rx) = watch::channel(Arc::new(ChannelMap::new()));
        let (restarts_tx, restarts_rx) = mpsc::channel(RESTART_QUEUE);
        let control = Control {
            sync_requests: self.sync_sender.clone(),
            restarts: restarts_tx,
            channels: channels_rx.clone(),
        };
        let supervisor = Supervisor::new(local_http, timings, Variables::of_this_device());
        let in_flight = options.in_flight.as_ref();
        let state_file = state_file::path_beside(&options.config_path);

        // All parts run in this one task. Only the poll loop ends: when the
        // device is signed out. That stops the other parts and the MCP
        // servers.
        tokio::select! {
            () = supervisor.run(options.config_path.clone(), restarts_rx, channels_tx, state) => {}
            () = dispatcher::poll_loop(Arc::clone(&control_plane), channels_rx, control, timings, state, in_flight) => {}
            () = sync::sync_loop(
                &control_plane,
                &options.control_plane,
                &options.config_path,
                timings.sync_interval,
                &mut self.sync_requests,
                state,
            ) => {}
            () = report::report_loop(&control_plane, state.subscribe(), timings.state_report_delay) => {}
            () = state_file::write_loop(
                &state_file,
                state.subscribe(),
                timings.state_report_delay,
            ) => {}
        }
        // No MCP server runs any more.
        state.send_modify(|state| state.servers.clear());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_is_on_when_signed_in_until_a_stop_and_again_after_a_start() {
        let dir = tempfile::tempdir().expect("temp dir");
        let config_path = dir.path().join("mcp-bridge/config.yaml");
        // Not signed in: off, and a stop changes nothing that was on.
        assert!(!is_on(&config_path));
        std::fs::create_dir_all(config_path.parent().unwrap()).expect("mkdir");
        std::fs::write(&config_path, "").expect("write");
        assert!(is_on(&config_path));

        assert!(turn_off(&config_path).expect("stop"));
        assert!(!is_on(&config_path));
        // A second stop: it was off already.
        assert!(!turn_off(&config_path).expect("stop again"));

        turn_on(&config_path).expect("start");
        assert!(is_on(&config_path));
        // A start of a bridge that is on is fine.
        turn_on(&config_path).expect("start again");
        assert!(is_on(&config_path));
    }
}
