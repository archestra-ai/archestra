//! The server as the embedding program starts it: bind 127.0.0.1, open the store, fail a run
//! a previous process left running, and serve until told to stop.

use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{any, post};
use nocturne_local::job::{INTERRUPTED, LocalPaths};
use nocturne_local::llm::ModelAccess;
use nocturne_local::pipeline::SessionFilter;
use nocturne_local::store::{SqliteStore, Store, StoreError};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;

use crate::assets;
use crate::auth::{self, Auth, BROWSER_LINK_PATH, LAUNCH_PATH, SESSION_PATH};
use crate::connect::{self, Clients};
use crate::error::ApiError;
use crate::nocturne::{self, Applier, Nocturne, Runner};

/// What the server works with.
pub struct Options {
    /// The local app's folder (`~/.archestra/local`): the database, the key and the runs.
    pub data_dir: PathBuf,
    /// The person's home: `.claude/` is read from it, and the sessions by default.
    pub home: PathBuf,
    /// How runs reach their models; `ModelAccess::OpenRouter` with the key file under
    /// `data_dir` (`LocalPaths::key_file`) in a release build.
    pub model: ModelAccess,
    pub applier: Arc<dyn Applier>,
    /// The agents this computer connected, for the Connect page.
    pub clients: Arc<dyn Clients>,
    /// Session files a run may read (the program's skip list); all when none.
    pub sessions: Option<SessionFilter>,
}

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("cannot listen on 127.0.0.1: {0}")]
    Bind(#[source] io::Error),
    #[error("cannot open the database: {0}")]
    Store(#[from] StoreError),
    #[error("the system's random numbers failed: {0}")]
    Random(getrandom::Error),
}

/// The pages and routes on `port`, with their auth: a router to serve, or to call without a
/// socket in tests.
pub struct App {
    auth: Arc<Auth>,
    router: Router,
}

impl App {
    /// Opens the store under `options.data_dir` and fails a run a previous process left
    /// running. `port` is the one the server listens on: its `Host` and `Origin` name it.
    pub fn new(options: Options, port: u16) -> Result<Self, StartError> {
        let paths = LocalPaths::under(&options.data_dir);
        let store: Arc<dyn Store> = Arc::new(SqliteStore::open(&paths.db)?);
        let failed = store.fail_unfinished_runs(INTERRUPTED)?;
        if failed > 0 {
            tracing::warn!(failed, "runs a previous process left running are failed");
        }
        let auth = Arc::new(Auth::new(port).map_err(StartError::Random)?);
        let nocturne = Arc::new(Nocturne {
            runner: Runner::new(
                Arc::clone(&store),
                options.home,
                paths.runs_dir,
                paths.checkouts,
                options.sessions,
            ),
            store,
            applier: options.applier,
            model: options.model,
            decision_key: paths.decision_key,
        });
        // Runs that start by themselves, while the program serves (a test may build the app
        // with no runtime).
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(nocturne::auto_runs(Arc::clone(&nocturne)));
        }
        let local = Router::new()
            .route(SESSION_PATH, post(auth::start_session))
            .route(LAUNCH_PATH, post(auth::mint_launch))
            .route(BROWSER_LINK_PATH, post(auth::browser_link))
            .with_state(Arc::clone(&auth));
        let router = Router::new()
            .nest("/api/nocturne", nocturne::routes(nocturne))
            .nest("/api", connect::routes(options.clients))
            .merge(local)
            .route("/api", any(no_route))
            .route("/api/{*rest}", any(no_route))
            .fallback(assets::serve)
            .layer(middleware::from_fn_with_state(
                Arc::clone(&auth),
                auth::guard,
            ));
        Ok(Self { auth, router })
    }

    pub fn router(&self) -> Router {
        self.router.clone()
    }

    pub fn port(&self) -> u16 {
        self.auth.port()
    }

    /// A new launch token, which signs one browser tab in, once.
    pub fn launch_token(&self) -> Result<String, StartError> {
        self.auth.launch().map_err(StartError::Random)
    }

    /// A new link that signs one browser tab in, once.
    pub fn launch_url(&self) -> Result<String, StartError> {
        self.launcher().launch_url()
    }

    /// What makes launch links for this app while it serves: the embedding program keeps it
    /// once [`Server::run`] has taken the server.
    pub fn launcher(&self) -> Launcher {
        Launcher(Arc::clone(&self.auth))
    }

    /// What another process needs to make a launch link: for `server.json`.
    pub fn info(&self) -> ServerInfo {
        ServerInfo {
            port: self.port(),
            mint: self.auth.mint_secret().to_owned(),
        }
    }
}

/// Makes launch links for one app, from any thread.
#[derive(Clone)]
pub struct Launcher(Arc<Auth>);

impl Launcher {
    /// A new link that signs one browser tab in, once.
    pub fn launch_url(&self) -> Result<String, StartError> {
        let token = self.0.launch().map_err(StartError::Random)?;
        Ok(format!(
            "http://127.0.0.1:{}/?launch={token}",
            self.0.port()
        ))
    }
}

/// A bound server, not yet serving.
pub struct Server {
    listener: TcpListener,
    app: App,
}

impl Server {
    /// Binds `127.0.0.1:<port>` (a port the system picks when none) and opens the store.
    pub async fn bind(options: Options, port: Option<u16>) -> Result<Self, StartError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port.unwrap_or(0)))
            .await
            .map_err(StartError::Bind)?;
        let port = listener.local_addr().map_err(StartError::Bind)?.port();
        let app = App::new(options, port)?;
        Ok(Self { listener, app })
    }

    pub fn app(&self) -> &App {
        &self.app
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Serves until `shutdown` ends.
    pub async fn run(self, shutdown: impl Future<Output = ()> + Send + 'static) -> io::Result<()> {
        axum::serve(self.listener, self.app.router)
            .with_graceful_shutdown(shutdown)
            .await
    }
}

/// An `/api` path with no handler: a page that calls a route the server lacks.
async fn no_route(request: Request) -> ApiError {
    tracing::warn!(method = %request.method(), path = %request.uri().path(), "no /api route");
    ApiError::new(StatusCode::NOT_FOUND, "No such route")
}

/// `~/.archestra/local/server.json`: the running server's port and the secret that makes
/// launch links there. Mode 0600; the session tokens are never in it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
    pub port: u16,
    pub mint: String,
}

impl ServerInfo {
    /// Writes `path` readable by its owner alone, replacing what was there.
    pub fn write(&self, path: &Path) -> io::Result<()> {
        let text = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        nocturne_local::artifacts::write_atomic(path, &text)
    }

    pub fn read(path: &Path) -> io::Result<Self> {
        serde_json::from_slice(&std::fs::read(path)?).map_err(io::Error::other)
    }
}
