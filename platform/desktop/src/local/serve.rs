//! `archestra nocturne serve`: the local app's server in this process, on
//! `127.0.0.1`, until Ctrl-C. The tray icon starts the same server
//! ([`bind`]) on a thread of its own.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use local_server::{Options, Server, ServerInfo};

use super::applier::HomeApplier;
use super::clients::HomeClients;
use super::{LocalError, ServeOptions};

/// What to start a server with.
pub(crate) struct Start<'a> {
    pub home: &'a Path,
    pub port: Option<u16>,
    pub project: Option<&'a str>,
    pub dev: &'a super::DevOptions,
}

/// Binds the server of `home`'s local app, not yet serving.
pub(crate) async fn bind(start: &Start<'_>) -> Result<Server, LocalError> {
    let data_dir = super::sessions::data_dir(start.home);
    let sessions = super::sessions::filter(start.home, start.project).map_err(LocalError::Start)?;
    let options = Options {
        model: super::model_access(start.home, &data_dir, start.dev)?,
        data_dir,
        home: start.home.to_path_buf(),
        applier: Arc::new(HomeApplier {
            home: start.home.to_path_buf(),
        }),
        clients: Arc::new(HomeClients {
            home: start.home.to_path_buf(),
        }),
        sessions,
    };
    Server::bind(options, start.port)
        .await
        .map_err(|error| LocalError::Start(error.to_string()))
}

/// `~/.archestra/local/server.json` while this server runs: written mode
/// 0600, and removed at its end when it still names this server (another
/// may have started since).
pub(crate) struct ServerFile {
    path: PathBuf,
    info: ServerInfo,
}

impl ServerFile {
    pub(crate) fn write(home: &Path, info: ServerInfo) -> std::io::Result<Self> {
        let path = crate::layout::local_server_path(home);
        info.write(&path)?;
        Ok(Self { path, info })
    }
}

impl Drop for ServerFile {
    fn drop(&mut self) {
        if ServerInfo::read(&self.path).is_ok_and(|on_disk| on_disk == self.info) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub(crate) fn serve(options: &ServeOptions) -> Result<ExitCode, LocalError> {
    let home = std::env::home_dir().ok_or(LocalError::NoHome)?;
    super::seed(&home, &options.dev)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let server = bind(&Start {
            home: &home,
            port: options.port,
            project: options.project.as_deref(),
            dev: &options.dev,
        })
        .await?;
        let url = server
            .app()
            .launch_url()
            .map_err(|error| LocalError::Start(error.to_string()))?;
        let _file = ServerFile::write(&home, server.app().info())
            .map_err(|error| LocalError::Start(format!("cannot write server.json: {error}")))?;
        println!("Archestra runs on this computer. Open it with this link, once:");
        println!("{url}");
        println!("Press Ctrl-C to stop it.");
        open(options.open, &url);
        server
            .run(stopped())
            .await
            .map_err(|error| LocalError::Start(error.to_string()))?;
        println!("Stopped.");
        Ok(ExitCode::SUCCESS)
    })
}

/// Opens the page: in the window of `archestra app` on macOS, which gets
/// a launch link of its own; in the browser elsewhere, with `--browser`, or
/// when the window's process does not start.
fn open(how: super::Open, url: &str) {
    let browser = match how {
        super::Open::Nowhere => return,
        super::Open::Browser => true,
        #[cfg(target_os = "macos")]
        super::Open::Window => match super::start_window(std::process::Stdio::inherit()) {
            Ok(()) => false,
            Err(error) => {
                tracing::warn!(%error, "the Archestra window did not start: the browser opens the app");
                true
            }
        },
        #[cfg(not(target_os = "macos"))]
        super::Open::Window => true,
    };
    if browser && !crate::bridge::open_url::open_url(url) {
        println!("The browser did not open: open the link above by hand.");
    }
}

/// Ctrl-C, or the end that a process manager asks for (SIGTERM).
async fn stopped() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        () = async {
            match term.as_mut() {
                Some(term) => { term.recv().await; }
                None => std::future::pending::<()>().await,
            }
        } => {}
    }
}
