//! The local app in the tray icon: the tray process starts the server on a
//! thread of its own when it starts, keeps `~/.archestra/local/server.json`
//! while it serves, and its "Archestra" line opens the page with a new
//! launch link. A server that does not start greys the line with the reason;
//! it never stops the tray icon.

use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};

use local_server::Launcher;

use super::DevOptions;
use super::serve::{ServerFile, Start, bind};
use crate::tray::model::LocalApp;

/// Where the server of this process is.
#[derive(Default)]
enum Slot {
    /// [`start`] did not run in this process.
    #[default]
    Off,
    Starting,
    Running {
        launcher: Launcher,
        /// Removed at the tray's exit ([`forget`]).
        file: Option<ServerFile>,
    },
    Failed(String),
}

fn lock() -> MutexGuard<'static, Slot> {
    static SLOT: OnceLock<Mutex<Slot>> = OnceLock::new();
    SLOT.get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// The line of the menu.
pub fn line() -> LocalApp {
    match &*lock() {
        Slot::Off => LocalApp::None,
        Slot::Starting => LocalApp::Starting,
        Slot::Running { .. } => LocalApp::Ready,
        Slot::Failed(reason) => LocalApp::Failed(reason.clone()),
    }
}

/// A new link that signs one browser tab in to the server of this process.
pub fn launch_url() -> Result<String, String> {
    match &*lock() {
        Slot::Running { launcher, .. } => launcher.launch_url().map_err(|e| e.to_string()),
        Slot::Failed(reason) => Err(reason.clone()),
        Slot::Off | Slot::Starting => Err("The local app is still starting.".to_owned()),
    }
}

/// Starts the server of `home`'s local app on a thread of its own, for as
/// long as this process runs.
pub fn start(home: &Path) {
    *lock() = Slot::Starting;
    let home = home.to_path_buf();
    let spawned = std::thread::Builder::new()
        .name("local-app".to_owned())
        .spawn(move || serve_here(&home));
    if let Err(error) = spawned {
        fail(format!("cannot start its thread: {error}"));
    }
}

/// Removes `server.json` of this process's server: the tray ends.
pub fn forget() {
    if let Slot::Running { file, .. } = &mut *lock() {
        drop(file.take());
    }
}

fn fail(reason: String) {
    tracing::warn!(%reason, "the local app did not start");
    *lock() = Slot::Failed(reason);
}

fn serve_here(home: &Path) {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("local-app")
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => return fail(format!("cannot start: {error}")),
    };
    runtime.block_on(async {
        let dev = DevOptions::default();
        let start = Start {
            home,
            port: None,
            project: None,
            dev: &dev,
        };
        let server = match bind(&start).await {
            Ok(server) => server,
            Err(error) => return fail(error.to_string()),
        };
        let file = match ServerFile::write(home, server.app().info()) {
            Ok(file) => file,
            Err(error) => return fail(format!("cannot write server.json: {error}")),
        };
        tracing::info!(port = server.app().port(), "the local app serves");
        *lock() = Slot::Running {
            launcher: server.app().launcher(),
            file: Some(file),
        };
        if let Err(error) = server.run(std::future::pending()).await {
            forget();
            fail(format!("it stopped: {error}"));
        }
    });
}
