//! the Dagger backend: connects to a Dagger engine, warms a base image once per
//! session, and materialises each request into a content-addressed container
//! chain. all `dagger_sdk` usage is contained in this module.

use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use dagger_sdk::core::DAGGER_ENGINE_VERSION;
use dagger_sdk::core::connect_params::ConnectParams;
use dagger_sdk::core::downloader::Downloader;
use dagger_sdk::core::gql_client::GraphQlExtension;
use dagger_sdk::core::graphql_client::{DefaultGraphQLClient, GraphQLError};
use dagger_sdk::errors::{ConnectError, DaggerError};
use dagger_sdk::{
    Config, Container, ContainerWithExecOpts, ContainerWithFileOpts, ContainerWithNewFileOpts,
    DaggerConn, Query, ReturnType,
};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{OnceCell, broadcast, mpsc, oneshot};
use tracing::Span;

use crate::backend::{ArtifactRequest, Backend, RunRequest, SandboxBackend};
use crate::session::{self, CHANNEL_CAPACITY, SessionHandle, SessionMsg};
use crate::supervisor::{
    ARCHESTRA_RUN_PY, SUPERVISOR_PATH, parse_supervisor_output, supervised_argv,
};
use crate::validation::{
    COMMAND_ID_ENV, SKILL_SANDBOX_HOME, SKILL_SANDBOX_ROOT, SKILL_SANDBOX_USER,
    format_artifact_error, shell_quote, skill_root_path, validate_artifact_path, validate_cwd,
    validate_snapshot_file_path,
};
use crate::{
    ArtifactBytes, CommandExecution, EngineFault, ReplayInputFile, ReplayStep, Result,
    RuntimeTarget, SandboxError, SecretEnvVar, SnapshotFile,
};

/// debian + python + uv + node + npm + common cli, warmed once per process.
/// override with `ARCHESTRA_DAGGER_RUNTIME_IMAGE` for a custom debian-based base.
/// TODO: move to python 3.15 (lazy imports) once ML wheels such as torch and
/// onnxruntime ship cp315 on PyPI.
pub const DEFAULT_BASE_IMAGE: &str = "ghcr.io/astral-sh/uv:0.13.8-python3.14-trixie-slim";

/// layered on top of the base on first warm; the toolbelt every sandbox can rely on.
const APT_SECURITY_FLOOR: &str = "3.0.4";

pub const DEFAULT_APT_PACKAGES: &[&str] = &[
    "apt",
    "libapt-pkg7.0",
    "bash",
    "coreutils",
    "curl",
    "git",
    "jq",
    "ca-certificates",
    "build-essential",
    "nodejs",
    "npm",
    // Debian's nodejs and curl decode Brotli through the shared libbrotli1. The
    // base image already ships it, so it must be named here to be upgraded to
    // the trixie-security build (CVE-2026-111497).
    "libbrotli1",
    // Same for zlib1g: named so apt upgrades the base image's copy to the
    // trixie-security build (CVE-2026-85091, CVE-2026-76844).
    "zlib1g",
    // Same for glibc: the base's build predates Debian's CVE-2026-5435 and
    // CVE-2026-19499 fix.
    "libc6",
    "libc-bin",
    // Same for OpenSSL: the base ships 3.5.9-1~deb13u1+dhi2, and Debian's
    // trixie-security build 3.5.10-1~deb13u1 fixes CVE-2026-84786,
    // CVE-2026-107493 and CVE-2026-107496.
    "libssl3t64",
    "openssl",
    "openssl-provider-legacy",
    "gzip",
    "unzip",
    "zip",
];

/// venv pre-baked into the warm base, owned by the sandbox user; reused by every
/// `python3` command so per-call uv installs are layered on (fast) instead of
/// recreated (slow). MUST stay at the uv project's default location
/// (`{SKILL_SANDBOX_HOME}/.venv`): `uv add` targets the project venv while
/// `python3` follows `VIRTUAL_ENV`/PATH, so a different path would silently
/// split the two interpreters.
const DEFAULT_VENV_DIR: &str = "/home/sandbox/.venv";
const DEFAULT_PYTHON_REQUIREMENTS: &[&str] = &["numpy", "pandas", "httpx"];
/// provenance marker written by `docker_images/sandbox_base/Dockerfile`; prebuilt mode verifies
/// it so a mis-set `ARCHESTRA_DAGGER_RUNTIME_IMAGE` fails fast here instead of
/// downstream.
const SANDBOX_BASE_MARKER: &str = "/etc/archestra-sandbox-base";

/// Dagger CLI env vars on the connect path, named to avoid typos in this
/// tenant-isolation-sensitive routing. `DAGGER_RUNNER_HOST_ENV` is set on the
/// spawned `dagger session` child only (never the parent) to pin a
/// per-environment engine; `DAGGER_CLI_BIN_ENV` overrides the CLI binary path.
const DAGGER_RUNNER_HOST_ENV: &str = "_EXPERIMENTAL_DAGGER_RUNNER_HOST";
const DAGGER_CLI_BIN_ENV: &str = "_EXPERIMENTAL_DAGGER_CLI_BIN";

const SESSION_READY_TIMEOUT: Duration = Duration::from_secs(60);
/// How often an idle session pings the engine to keep its `kube-pod://` attachable
/// channel warm. The channel was observed going half-open after minutes of idle;
/// 30s stays well inside that. A Dagger transport concern, so it lives here rather
/// than in the backend-agnostic session actor.
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);
/// the dagger SDK message emitted when the engine accepted `/query` but timed
/// out waiting for this client's session attachables. see [`classify_engine_fault`].
const SESSION_ATTACHABLES_WAIT_ERROR: &str = "waiting for client session attachables";

const ARTIFACT_TOO_LARGE_EXIT_CODE: isize = 65;
const ARTIFACT_NOT_FOUND_EXIT_CODE: isize = 66;

/// shell snippet baked into the warm base: writes a `pip` shim that redirects
/// to uv and aliases `pip3`/`pip3.14` to the same shim. we `rm -f` first
/// because the upstream uv-python image ships `pip` as a symlink to `pip3`,
/// so a naive `> /usr/local/bin/pip` would follow the symlink and write to
/// `pip3` instead — and the follow-up `cp pip pip3` would refuse with
/// "are the same file". kept as a const so it shows up verbatim in build
/// logs and survives `cargo fmt`.
const PIP_SHIM_SETUP: &str = "rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.14 && printf '%s\\n' '#!/bin/sh' 'echo \"error: pip is disabled in this sandbox. Use \\\"uv add --project /home/sandbox <pkg>\\\" instead.\" >&2' 'exit 1' > /usr/local/bin/pip && chmod +x /usr/local/bin/pip && ln -s pip /usr/local/bin/pip3 && ln -s pip /usr/local/bin/pip3.14";

/// minimal uv project written into the sandbox home so `uv add <pkg>` works:
/// uv refuses to add to a non-project ("No `pyproject.toml` found"), and the
/// project's default `.venv` is exactly `DEFAULT_VENV_DIR`. model installs via
/// `uv add` and skill `requirements.txt` installs (also `uv add --project … -r`)
/// therefore land in the same interpreter that `python3` resolves to.
const PYPROJECT_SETUP: &str = "printf '[project]\\nname = \"sandbox\"\\nversion = \"0.0.0\"\\nrequires-python = \">=3.14\"\\n' > pyproject.toml";

/// the upstream python image ships its stdlib without bytecode, and the
/// sandbox user cannot write it, so every short-lived container recompiles
/// each stdlib module it imports. compiled once into the warm base instead.
/// `compile_dir`'s result is ignored: the stdlib carries deliberately invalid
/// test fixtures.
const STDLIB_BYTECODE_SETUP: &str = "python3 -c \"import compileall, sysconfig; compileall.compile_dir(sysconfig.get_path('stdlib'), quiet=2, workers=4)\"";

/// the Dagger engine connection plus its lazily-warmed base image. one per
/// session; cloned `DaggerConn` handles are cheap (an Arc internally).
pub(crate) struct DaggerBackend {
    client: DaggerConn,
    warm: OnceCell<Container>,
}

impl DaggerBackend {
    async fn ensure_warm(&self) -> Result<Container> {
        let container = self
            .warm
            .get_or_try_init(|| async { build_warm_base(&self.client).await })
            .await?;
        Ok(container.clone())
    }
}

impl SandboxBackend for DaggerBackend {
    #[tracing::instrument(
        name = "sandbox.run",
        skip_all,
        fields(
            cwd = %req.cwd,
            command.len = req.command.len(),
            replay.len = req.replay_steps.len(),
            timeout_s = req.timeout_seconds,
            exit_code = tracing::field::Empty,
            duration_ms = tracing::field::Empty,
            timed_out = tracing::field::Empty,
            truncated = tracing::field::Empty,
        )
    )]
    async fn run(&self, req: RunRequest) -> Result<CommandExecution> {
        // parent this span under the caller's trace (work runs in a detached
        // actor task, so the W3C traceparent is the only link back to the TS
        // span).
        attach_trace(req.traceparent.as_deref());
        validate_cwd(&req.cwd)?;

        let warm = self.ensure_warm().await?;
        let materialized = materialize(&self.client, warm, &req).await?;

        // secrets and stdin attach to the live exec only: they are part of the
        // exec definition, never a filesystem layer, so re-materializing the
        // history later neither needs nor sees them.
        let mut container = materialized.with_workdir(&req.cwd);
        for var in &req.secret_env {
            container = with_secret_env(&self.client, container, var).await?;
        }
        // same workdir -> id -> exec order as a replayed command, so the next
        // call's replay of this command reuses this run's layer.
        container = container.with_env_variable(COMMAND_ID_ENV, &req.command_id);
        let argv = supervised_argv(&req.command, req.timeout_seconds, &req.limits);
        let executed = container.with_exec_opts(argv, exec_opts(req.stdin.as_deref()));

        // the supervisor caps output at the source and reports timeout / exit
        // code / per-stream truncation / command-only duration in one json
        // document on its stdout, so the only thing crossing the GraphQL
        // boundary is bounded json.
        let raw = executed.stdout().await.map_err(from_sdk)?;
        let execution = parse_supervisor_output(&raw)?;

        let span = Span::current();
        span.record("exit_code", execution.exit_code);
        span.record("duration_ms", execution.duration_ms);
        span.record("timed_out", execution.timed_out);
        span.record("truncated", execution.truncated);

        Ok(execution)
    }

    #[tracing::instrument(
        name = "sandbox.read_artifact",
        skip_all,
        fields(
            path = %req.path,
            replay.len = req.replay_steps.len(),
            size_bytes = tracing::field::Empty,
        )
    )]
    async fn read_artifact(&self, req: ArtifactRequest) -> Result<ArtifactBytes> {
        attach_trace(req.traceparent.as_deref());
        validate_artifact_path(&req.path)?;

        let warm = self.ensure_warm().await?;
        // replay must use the same cwd as the original run, otherwise commands
        // recorded with `cwd: None` materialise in the wrong directory and
        // subsequent artifact reads can't find their files. skill mounts in the
        // replay log re-apply their files and re-extend PYTHONPATH at their
        // sequence point, so module imports resolve identically to the live run.
        let run = RunRequest {
            replay_steps: req.replay_steps,
            command_id: String::new(),
            limits: req.limits.clone(),
            command: String::new(),
            cwd: req.default_cwd,
            timeout_seconds: 0,
            secret_env: Vec::new(),
            stdin: None,
            traceparent: None,
        };
        let materialized = materialize(&self.client, warm, &run).await?;
        let bytes_limit = u64::from(req.limits.file_size_limit_bytes);
        let command = format!(
            "[ -e {path} ] || {{ echo 'artifact not found: {path}' >&2; exit {not_found}; }}; _s=$(stat -c '%s' {path}) && [ \"$_s\" -le {limit} ] || {{ echo 'artifact is too large' >&2; exit {too_large}; }}; base64 -w0 {path}",
            path = shell_quote(&req.path),
            limit = bytes_limit,
            not_found = ARTIFACT_NOT_FOUND_EXIT_CODE,
            too_large = ARTIFACT_TOO_LARGE_EXIT_CODE,
        );
        let encoder = materialized.with_exec_opts(
            vec!["bash".to_string(), "-c".to_string(), command],
            exec_opts(None),
        );

        let base64_stdout = encoder.stdout().await.map_err(from_sdk)?;
        let exit_code = encoder.exit_code().await.map_err(from_sdk)?;
        let stderr = encoder.stderr().await.map_err(from_sdk)?;

        match exit_code {
            0 => {}
            ARTIFACT_NOT_FOUND_EXIT_CODE => {
                let message = format_artifact_error("failed to read artifact", &req.path, &stderr);
                return Err(SandboxError::ArtifactNotFound {
                    path: req.path,
                    message,
                });
            }
            ARTIFACT_TOO_LARGE_EXIT_CODE => {
                let message = format_artifact_error("failed to read artifact", &req.path, &stderr);
                return Err(SandboxError::ArtifactTooLarge {
                    path: req.path,
                    message,
                });
            }
            other => {
                return Err(SandboxError::Internal(format!(
                    "failed to read artifact at {}: {}",
                    req.path,
                    if stderr.trim().is_empty() {
                        format!("exit {other}")
                    } else {
                        stderr.trim().to_string()
                    }
                )));
            }
        }

        let data_base64 = base64_stdout.trim().to_string();
        let data = base64::engine::general_purpose::STANDARD
            .decode(&data_base64)
            .map_err(|e| SandboxError::internal(format!("failed to decode artifact bytes: {e}")))?;
        let size_bytes = data.len().min(u32::MAX as usize) as u32;
        Span::current().record("size_bytes", size_bytes);
        Ok(ArtifactBytes {
            data_base64,
            size_bytes,
        })
    }

    #[tracing::instrument(name = "sandbox.check_session", skip_all)]
    async fn check_session(&self, traceparent: Option<String>) -> Result<()> {
        attach_trace(traceparent.as_deref());
        // ensure_warm covers the engine-reachable + base-image-buildable invariant.
        self.ensure_warm().await?;
        self.client.version().await.map_err(from_sdk)?;
        Ok(())
    }

    async fn prewarm(&self) {
        let _ = self.ensure_warm().await;
    }
}

/// The Dagger runner host for a runtime target: `Default` -> `None` (use the
/// process-default engine), an environment -> its engine's `kube-pod://` address.
/// `environment_id` / `namespace` were validated (UUID / RFC1123 label) at the
/// NAPI boundary, so the formatted address needs no escaping. The pod name and
/// container MUST match the engine StatefulSet the TS dagger-environment-runtime
/// manager creates (`daggerEngineDeploymentName` + the `dagger-engine` container).
fn runtime_target_host(target: &RuntimeTarget) -> Option<String> {
    match target {
        RuntimeTarget::Default => None,
        RuntimeTarget::Environment {
            environment_id,
            namespace,
        } => Some(format!(
            "kube-pod://dagger-engine-{environment_id}-0?namespace={namespace}&container=dagger-engine"
        )),
    }
}

/// The `dagger session` CLI arguments, pinned to the protocol dagger-sdk 0.21
/// speaks. Kept pure so a test asserts the exact vector — an SDK bump that
/// changed it would then fail loudly rather than silently break the handshake.
fn session_args(workdir: &Path) -> Vec<String> {
    vec![
        "session".to_string(),
        "--workdir".to_string(),
        workdir.to_string_lossy().into_owned(),
        "--label".to_string(),
        "dagger.io/sdk.name:rust".to_string(),
        "--label".to_string(),
        format!("dagger.io/sdk.version:{DAGGER_ENGINE_VERSION}"),
    ]
}

/// Build the `dagger session` child command. The per-environment runner host is
/// set on **this child only** (never the parent process env); `None` leaves it
/// unset so the child inherits the parent's default engine.
fn build_session_command(cli: &Path, workdir: &Path, runner_host: Option<&str>) -> Command {
    let mut cmd = Command::new(cli);
    cmd.args(session_args(workdir))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Reap the child if the connect future is dropped — the readiness-timeout
        // path aborts `connect_task` before `proc.shutdown()` can run, so without
        // this a hung `dagger session` would outlive its connect attempt.
        .kill_on_drop(true);
    if let Some(host) = runner_host {
        cmd.env(DAGGER_RUNNER_HOST_ENV, host);
    }
    cmd
}

/// Owns the spawned `dagger session` CLI child and the broadcast that stops our
/// stdout/stderr reader tasks. Replaces the SDK's `DaggerSessionProc`, whose
/// `shutdown()` only awaits the child's *voluntary* exit (it sends no signal and
/// never closes stdin), so it blocks forever on a reconnect-looping child —
/// leaving an orphaned session hammering the engine. We own the child and
/// force-kill it instead. `Query.proc` is left `None`: it is a pure keep-alive
/// the SDK plumbs through clones, never the transport (that is `graphql_client`).
struct SessionProc {
    child: Child,
    shutdown: broadcast::Sender<()>,
}

impl SessionProc {
    fn subscribe_shutdown(&self) -> broadcast::Receiver<()> {
        self.shutdown.subscribe()
    }

    /// Stop the reader tasks, then forcibly SIGKILL and reap the child. Bounded,
    /// unlike the SDK's wait-for-voluntary-exit teardown. Consumes `self` so the
    /// child has exactly one owner. On the connect-abort path this is never
    /// reached; `kill_on_drop(true)` reaps the dropped child there instead.
    async fn shutdown(mut self) {
        let _ = self.shutdown.send(());
        // `kill()` is SIGKILL + reap. If the child already exited, `start_kill`
        // errors before the internal wait, so reap explicitly to avoid a zombie.
        if let Err(err) = self.child.kill().await {
            tracing::debug!(error = %err, "dagger session child kill errored; reaping");
            let _ = self.child.wait().await;
        }
    }
}

impl From<Child> for SessionProc {
    fn from(child: Child) -> Self {
        let (shutdown, _) = broadcast::channel::<()>(1);
        Self { child, shutdown }
    }
}

/// Spawn the `dagger session` CLI child and read its `ConnectParams` handshake —
/// a faithful reimplementation of dagger-sdk's private `CliSession::get_conn`,
/// pinned to `=0.21.11`. The ordering is load-bearing: take stdout/stderr off the
/// child, build the session handle (which owns the shutdown broadcast — there is
/// no `Drop`), then drain both pipes in background tasks until teardown, parsing
/// the first JSON line as `ConnectParams`.
async fn spawn_and_read_connect_params(
    mut cmd: Command,
) -> eyre::Result<(ConnectParams, SessionProc)> {
    let mut child = cmd.spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| eyre::eyre!("could not acquire stdout from the dagger session"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| eyre::eyre!("could not acquire stderr from the dagger session"))?;
    let session: SessionProc = child.into();

    let (sender, receiver) = oneshot::channel::<ConnectParams>();
    let mut sender = Some(sender);
    let mut stdout_shutdown = session.subscribe_shutdown();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(line)) => match serde_json::from_str::<ConnectParams>(&line) {
                        // first parseable line wins; the sender is consumed so we
                        // keep draining stdout but never send twice.
                        Ok(conn) => if let Some(tx) = sender.take() {
                            let _ = tx.send(conn);
                        },
                        Err(_) => tracing::debug!(line, "dagger session stdout"),
                    },
                    Ok(None) | Err(_) => break,
                },
                _ = stdout_shutdown.recv() => break,
            }
        }
    });

    let mut stderr_shutdown = session.subscribe_shutdown();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        loop {
            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(line)) => tracing::debug!(line, "dagger session stderr"),
                    Ok(None) | Err(_) => break,
                },
                _ = stderr_shutdown.recv() => break,
            }
        }
    });

    let conn = receiver
        .await
        .map_err(|_| eyre::eyre!("the dagger session exited before reporting connect params"))?;
    Ok((conn, session))
}

/// Connect to a Dagger engine and drive `f` for the connection's lifetime,
/// setting the runner host on the spawned CLI **child** only — never the parent
/// process env. `runner_host = None` lets the child inherit the parent's default
/// host. This owns the thin glue `dagger_sdk::connect_opts` would run (pinned to
/// `=0.21.11`), so a per-environment host is bound to one child at spawn instead
/// of mutated into process-global, non-synchronized state.
async fn connect_target<F, Fut>(
    cfg: Config,
    runner_host: Option<&str>,
    f: F,
) -> std::result::Result<(), ConnectError>
where
    F: FnOnce(DaggerConn) -> Fut,
    Fut: std::future::Future<Output = eyre::Result<()>>,
{
    let cli = match env::var(DAGGER_CLI_BIN_ENV) {
        Ok(path) => PathBuf::from(path),
        Err(_) => Downloader::new(DAGGER_ENGINE_VERSION.into())
            .get_cli()
            .await
            .map_err(|e| ConnectError::FailedToConnect(e.into()))?,
    };
    let workdir =
        std::fs::canonicalize("/").map_err(|e| ConnectError::FailedToConnect(e.into()))?;

    let cmd = build_session_command(&cli, &workdir, runner_host);

    let (conn, proc) = spawn_and_read_connect_params(cmd)
        .await
        .map_err(ConnectError::FailedToConnect)?;

    // `proc: None` — we own the CLI child via `proc` and shut it down ourselves;
    // the field is only an SDK keep-alive, never the transport.
    let client = Query {
        proc: None,
        selection: Default::default(),
        graphql_client: Arc::new(DefaultGraphQLClient::new(&conn, &cfg)),
    };

    // Keep the attachable channel warm across idle gaps so the next request doesn't
    // meet a half-open channel. A failing ping is only logged — a dead channel is
    // recovered reactively when the next request respawns.
    let keepalive = spawn_channel_keepalive(client.clone(), proc.subscribe_shutdown());

    let outcome = f(client).await;
    // Force-kill the child on teardown (success and error alike) to release the
    // engine session and reader tasks. Unlike the SDK's `shutdown()`, this never
    // blocks on a reconnect-looping child. The readiness-timeout abort path never
    // reaches this line; `kill_on_drop(true)` reaps the dropped child there.
    proc.shutdown().await;
    keepalive.abort();
    outcome.map_err(ConnectError::DaggerContext)
}

/// Background task that pings the engine on `KEEPALIVE_INTERVAL` to keep an idle
/// session's attachable channel warm. `version()` is the cheapest query that
/// still exercises the channel.
fn spawn_channel_keepalive(
    client: DaggerConn,
    shutdown: broadcast::Receiver<()>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(keepalive_loop(KEEPALIVE_INTERVAL, shutdown, move || {
        let client = client.clone();
        async move {
            if let Err(err) = client.version().await {
                tracing::warn!(error = %err, "dagger session keepalive ping failed");
            }
        }
    }))
}

/// Tick `ping` every `interval` until the shutdown broadcast fires. The transport
/// ping is injected so the loop's control flow is testable without a live engine.
async fn keepalive_loop<F, Fut>(
    interval: Duration,
    mut shutdown: broadcast::Receiver<()>,
    mut ping: F,
) where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut tick = tokio::time::interval(interval);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // the first tick fires immediately; skip it so a freshly-connected session
    // isn't pinged before it has had a chance to go idle.
    tick.tick().await;
    loop {
        tokio::select! {
            _ = shutdown.recv() => break,
            _ = tick.tick() => ping().await,
        }
    }
}

/// connect to the Dagger engine and drive the generic actor loop for the
/// connection's lifetime. this is the one place the Dagger backend is selected.
///
/// `target` selects the engine: `Default` uses the process-default runner host,
/// an environment its own `kube-pod://…` (resolved here so that address never
/// crosses the generic API). The host is set on the spawned CLI child only, so
/// distinct environments connect concurrently with no process-global env mutation.
pub(crate) async fn spawn(target: RuntimeTarget) -> Result<Arc<SessionHandle>> {
    tracing::debug!(target = ?target, "spawning dagger session");
    let (msg_tx, msg_rx) = mpsc::channel::<SessionMsg>(CHANNEL_CAPACITY);
    let (ready_tx, ready_rx) = oneshot::channel::<()>();
    let (fail_tx, fail_rx) = oneshot::channel::<SandboxError>();

    let runner_host = runtime_target_host(&target);

    let connect_task = tokio::spawn(async move {
        let cfg = Config::builder()
            .workdir_path(PathBuf::from("/"))
            .load_workspace_modules(false)
            .build();
        let mut ready_tx = Some(ready_tx);
        let mut fail_tx = Some(fail_tx);
        let result = connect_target(cfg, runner_host.as_deref(), move |client| async move {
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(());
            }
            let backend = Arc::new(Backend::Dagger(DaggerBackend {
                client,
                warm: OnceCell::new(),
            }));
            session::run_loop(backend, msg_rx).await;
            Ok(())
        })
        .await;
        if let Err(err) = result
            && let Some(tx) = fail_tx.take()
        {
            // a `ConnectError` is a connection/shutdown failure, never a
            // per-session attachables timeout, so it is always plain unreachable.
            let _ = tx.send(SandboxError::EngineUnreachable {
                message: err.to_string(),
                fault: EngineFault::Unreachable,
            });
        }
    });

    let outcome = tokio::select! {
        ready = ready_rx => match ready {
            Ok(()) => {
                tracing::debug!("dagger session ready");
                Ok(Arc::new(SessionHandle::new(msg_tx)))
            }
            Err(_) => Err(SandboxError::EngineUnreachable {
                message: "the Dagger session task exited before reporting ready".to_string(),
                fault: EngineFault::Unreachable,
            }),
        },
        failure = fail_rx => match failure {
            Ok(err) => Err(err),
            Err(_) => Err(SandboxError::EngineUnreachable {
                message: "the Dagger session failed without a diagnostic".to_string(),
                fault: EngineFault::Unreachable,
            }),
        },
        _ = tokio::time::sleep(SESSION_READY_TIMEOUT) => Err(SandboxError::EngineUnreachable {
            message: format!("the Dagger session did not become ready within {}s", SESSION_READY_TIMEOUT.as_secs()),
            fault: EngineFault::Unreachable,
        }),
    };
    // On timeout or failure, abort the connect task so a stuck or half-open
    // session can't linger; on success it is the session actor loop and stays.
    if outcome.is_err() {
        connect_task.abort();
    }
    outcome
}

/// warm-base user-setup command: scaffold the uv project, create the venv at
/// `DEFAULT_VENV_DIR`, and seed defaults via `uv add`. runs from the home dir so
/// uv discovers the freshly written `pyproject.toml`. pure so the scaffolding
/// stays under test without a live engine.
fn warm_base_user_setup(py_requirements: &str) -> String {
    format!(
        "cd {SKILL_SANDBOX_HOME} && {PYPROJECT_SETUP} && uv venv --python python3 {DEFAULT_VENV_DIR} && UV_COMPILE_BYTECODE=1 uv add {py_requirements}"
    )
}

/// root-level exec closing a skill mount: hands the tree to the sandbox user,
/// then precompiles the snapshot's python as that user, so the bytecode lands
/// in this cached layer. only snapshot files are compiled, never whatever the
/// sandbox left under the root, and dropping to the sandbox user keeps root
/// from reading through planted symlinks. bytecode is hash-checked because
/// Dagger layer mtimes say nothing about content. compilation is best-effort:
/// invalid python, or a base without python3 or setpriv, still mounts.
fn skill_mount_setup(root: &str, py_files: &[String]) -> String {
    let chown = format!("/bin/chown -R {SKILL_SANDBOX_USER} {}", shell_quote(root));
    let Some((uid, gid)) = SKILL_SANDBOX_USER.split_once(':') else {
        return chown;
    };
    match py_files {
        [] => chown,
        files => {
            let files = files
                .iter()
                .map(|f| shell_quote(f))
                .collect::<Vec<_>>()
                .join(" ");
            format!(
                "{chown} && {{ /usr/bin/setpriv --reuid={uid} --regid={gid} --clear-groups python3 -I -S -c \"import compileall, py_compile, sys; [compileall.compile_file(p, quiet=2, invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH) for p in sys.argv[1:]]\" {files} >/dev/null 2>&1 || true; }}"
            )
        }
    }
}

/// The root-level setup exec, run before `with_user` drops to the sandbox user.
/// A pre-baked image only verifies its provenance marker (no network); a plain
/// base runs the apt toolbelt + sandbox dirs + pip shim.
fn warm_base_root_setup(prebuilt: bool) -> String {
    match prebuilt {
        // Skipping the apt/uv setup is only safe if the image really is the baked
        // base. Verify its provenance marker so a mis-set runtime image fails here
        // with a clear message rather than producing a container that breaks
        // downstream — and with no network fallback under restricted egress.
        true => format!(
            "test -f {SANDBOX_BASE_MARKER} || (echo 'error: ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT=true but {SANDBOX_BASE_MARKER} is absent; the runtime image is not the baked sandbox base' >&2; exit 1)"
        ),
        // apt packages + sandbox dirs + ownership + pip shim. the shim redirects
        // any `pip` invocation to uv so the model is never tempted to install into
        // ~/.local (which the venv python won't see). `uv pip` is unaffected
        // because it's a subcommand of `uv`, not a separate binary.
        false => {
            let apt_packages = DEFAULT_APT_PACKAGES.join(" ");
            format!(
                "apt-get update -qq && apt-get install -y --no-install-recommends {apt_packages} && for package in apt libapt-pkg7.0; do dpkg --compare-versions \"$(dpkg-query -W -f='${{Version}}' \"$package\")\" ge {APT_SECURITY_FLOOR} || exit 1; done && rm -rf /var/lib/apt/lists/* && mkdir -p {SKILL_SANDBOX_HOME} {SKILL_SANDBOX_ROOT} && chown -R 1000:1000 {SKILL_SANDBOX_HOME} {SKILL_SANDBOX_ROOT} && {PIP_SHIM_SETUP} && {STDLIB_BYTECODE_SETUP}"
            )
        }
    }
}

/// The user-level setup exec, run after `with_user`. A pre-baked image already
/// has the uv project + venv, so there is nothing to do; a plain base scaffolds
/// the project and seeds the default packages.
fn warm_base_user_setup_exec(prebuilt: bool) -> Option<String> {
    match prebuilt {
        true => None,
        false => Some(warm_base_user_setup(&DEFAULT_PYTHON_REQUIREMENTS.join(" "))),
    }
}

/// The base is treated as pre-baked only on an exact `"true"`; anything else
/// (unset, empty, `"1"`, `"True"`) falls back to building from a stock image,
/// because skipping the toolchain build on a non-baked image yields a broken
/// container with no network fallback under restricted egress.
fn base_prebuilt_from_env(value: Option<String>) -> bool {
    value.as_deref() == Some("true")
}

#[tracing::instrument(name = "sandbox.warm_base.build", skip_all, fields(image = tracing::field::Empty))]
async fn build_warm_base(client: &DaggerConn) -> Result<Container> {
    let image = env::var("ARCHESTRA_DAGGER_RUNTIME_IMAGE")
        .unwrap_or_else(|_| DEFAULT_BASE_IMAGE.to_string());
    // When the base image is pre-baked (the `sandbox-base` image already contains
    // the apt toolbelt + uv project + venv), skip the apt/uv build execs — those
    // are the steps that hit ghcr.io/debian/pypi at runtime and get starved by a
    // restrictive egress policy. Only the supervisor + env/user are layered on
    // (no network), so a cold restricted engine works without warming first.
    let prebuilt = base_prebuilt_from_env(env::var("ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT").ok());
    tracing::Span::current().record("image", image.as_str());
    tracing::debug!(%image, prebuilt, "building warm base image");

    let mut container = client
        .container()
        .from(&image)
        // exactly one root-level exec: provenance check (prebuilt) or apt/uv setup.
        .with_exec(vec![
            "sh".to_string(),
            "-c".to_string(),
            warm_base_root_setup(prebuilt),
        ])
        // written as root (0755) so every materialised container inherits a
        // world-readable, executable supervisor without a per-call layer.
        .with_new_file_opts(
            SUPERVISOR_PATH,
            ARCHESTRA_RUN_PY,
            ContainerWithNewFileOpts {
                permissions: Some(0o755),
                owner: None,
                expand: None,
            },
        )
        .with_user(SKILL_SANDBOX_USER)
        .with_env_variable("HOME", SKILL_SANDBOX_HOME)
        .with_env_variable("SKILL_SANDBOX_ROOT", SKILL_SANDBOX_ROOT)
        .with_env_variable("VIRTUAL_ENV", DEFAULT_VENV_DIR)
        .with_env_variable("PATH", format!("{DEFAULT_VENV_DIR}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"));

    // user setup runs as the sandbox user; a prebuilt base already has the venv.
    if let Some(user_setup) = warm_base_user_setup_exec(prebuilt) {
        container = container.with_exec(vec!["sh".to_string(), "-c".to_string(), user_setup]);
    }

    container
        .sync()
        .await
        .map_err(|err| warm_base_error(&image, err))
        .inspect_err(|err| tracing::warn!(error = %err, "warm base image build failed"))
        .map(|id| client.load_container_from_id(id))
        .inspect(|_| tracing::debug!("warm base image ready"))
}

/// dagger builds one lazily-chained GraphQL query whose response nests one
/// JSON level per chained call, and the SDK's serde_json parser refuses to
/// recurse past 128 levels. resolving the chain to a container id (`sync`) and
/// re-loading it flat every `CHECKPOINT_CHAIN_LINKS` calls bounds every
/// query/response regardless of replay-log length — the same flattening the
/// warm base already gets from its `sync()` in [`build_warm_base`]. the layer
/// cache is content-addressed, so an unchanged replay prefix stays cached
/// across checkpoints.
const CHECKPOINT_CHAIN_LINKS: usize = 64;

/// chained calls appended per replayed command: `with_workdir` +
/// `with_env_variable` (the command id) + `with_exec`.
const COMMAND_CHAIN_LINKS: usize = 3;
/// chained calls appended per replayed upload in [`apply_upload_file`]:
/// `with_user` + `with_new_file` + `with_exec` + `with_user`.
const UPLOAD_CHAIN_LINKS: usize = 4;
/// chained calls appended by a skill mount's chown step:
/// `with_user` + `with_exec` + `with_user`.
const SKILL_MOUNT_CHOWN_CHAIN_LINKS: usize = 3;

/// chained calls appended per skill snapshot file in [`apply_snapshot_file`].
fn snapshot_chain_links(encoding: &str) -> usize {
    match encoding {
        "utf8" => 1,
        // base64 runs the decode as root: `with_user` + `with_new_file` +
        // `with_exec` + `with_user`.
        _ => 4,
    }
}

/// accumulates chained-call counts during replay and signals when the chain is
/// due for a checkpoint.
struct ChainBudget {
    links: usize,
}

impl ChainBudget {
    fn new() -> Self {
        Self { links: 0 }
    }

    /// records `links` chained calls; returns true (and restarts the count)
    /// when the accumulated chain is due for a checkpoint.
    fn charge(&mut self, links: usize) -> bool {
        self.links += links;
        if self.links >= CHECKPOINT_CHAIN_LINKS {
            self.links = 0;
            true
        } else {
            false
        }
    }
}

/// resolve the lazy chain to an id and re-load it so subsequent calls start a
/// fresh, flat query.
async fn checkpoint(client: &DaggerConn, container: Container) -> Result<Container> {
    container
        .sync()
        .await
        .map_err(from_sdk)
        .map(|id| client.load_container_from_id(id))
}

/// each replayed command/upload/mount appends overlay layers to the rootfs, and
/// the checkpoint (which flattens the GraphQL query, not the filesystem) never
/// squashes them. once the `lowerdir=a:b:c:...` chain grows past the kernel's
/// single-page (~4 KB) mount-options limit, `mount(2)` rejects the overlay with
/// an opaque `ENOENT`. fail fast with a clear terminal error well before that.
///
/// this is a heuristic, not an exact bound, in three ways: the real limit is on
/// the lowerdir *string length*, not a fixed entry count; BuildKit's
/// content-addressed dedup means the layer-op count over-estimates the distinct
/// layers actually chained (so the guard errs toward firing early); and the warm
/// base's own image + setup layers consume the same mount-options budget but are
/// not counted here. so a rare zero-dedup session can still exceed the kernel
/// limit below this count, in which case the raw overlay error surfaces as today.
const MAX_REPLAY_FS_LAYERS: usize = 256;

/// overlay layers a replay step appends to the rootfs (`with_exec`/`with_new_file`
/// each snapshot the filesystem; `with_workdir`/`with_user`/env changes don't).
fn replay_step_fs_layers(step: &ReplayStep) -> usize {
    match step {
        // with_exec
        ReplayStep::Command(_) => 1,
        // inline: with_new_file + decode with_exec. host-synced: parent-dir
        // with_exec + with_file. both snapshot twice.
        ReplayStep::File(_) => 2,
        // with_new_file per file (base64 also runs a decode exec) + one chown exec
        ReplayStep::SkillMount(mount) => {
            mount
                .files
                .iter()
                .map(|file| if file.encoding == "utf8" { 1 } else { 2 })
                .sum::<usize>()
                + 1
        }
    }
}

fn replay_fs_layers(steps: &[ReplayStep]) -> usize {
    steps.iter().map(replay_step_fs_layers).sum()
}

/// build the terminal history-limit error with consistent, actionable wording;
/// `detail` names why we tripped (the layer estimate, or the overlay mount).
fn history_limit_error(detail: &str) -> SandboxError {
    SandboxError::HistoryLimitReached {
        message: format!(
            "sandbox command history is too long to replay ({detail}); \
             start a fresh sandbox to continue"
        ),
    }
}

/// reject a replay log that would overflow the overlay mount before any container
/// work happens, turning the opaque kernel `ENOENT` into a diagnosable error.
fn check_replay_layer_budget(steps: &[ReplayStep]) -> Result<()> {
    let layers = replay_fs_layers(steps);
    if layers > MAX_REPLAY_FS_LAYERS {
        return Err(history_limit_error(&format!(
            "{layers}/{MAX_REPLAY_FS_LAYERS} filesystem layers"
        )));
    }
    Ok(())
}

#[tracing::instrument(
    name = "sandbox.materialize",
    skip_all,
    fields(replay.len = req.replay_steps.len())
)]
async fn materialize(client: &DaggerConn, warm: Container, req: &RunRequest) -> Result<Container> {
    check_replay_layer_budget(&req.replay_steps)?;

    let mut container = warm;
    let mut budget = ChainBudget::new();

    // replay re-applies every prior step on each call (commands re-execute,
    // uploads re-write their bytes, skill mounts re-write their files and extend
    // PYTHONPATH): per-call cost is O(history). we lean on Dagger's
    // content-addressed layer cache to keep the wall-clock cost near-zero when
    // the prefix is unchanged. mounts are append-only, so activating a skill
    // mid-conversation never changes a prior layer's parent — the cache holds.
    // each command exec carries its own id (`COMMAND_ID_ENV`): a replay hits
    // the layer its live run produced, but equal command text in another
    // sandbox is a different computation and runs for real.
    //
    // replay steps are historical data, validated when first accepted; trusting
    // them here keeps the log replayable. Live `req.cwd` is validated at the
    // entry points; upload/mount paths and encodings are re-validated when the
    // entry is converted to a `ReplayStep`.
    let mut pythonpath_entries: Vec<String> = Vec::new();
    for (index, step) in req.replay_steps.iter().enumerate() {
        match step {
            ReplayStep::Command(entry) => {
                // each command is wrapped with its own `with_workdir` so cwd
                // switches happen via Dagger's container layer (no shell `cd`).
                let cwd = entry.cwd.as_deref().unwrap_or(&req.cwd);
                let argv = supervised_argv(&entry.command, entry.timeout_seconds, &req.limits);
                container = container
                    .with_workdir(cwd)
                    .with_env_variable(COMMAND_ID_ENV, &entry.id)
                    .with_exec_opts(argv, exec_opts(None));
                if budget.charge(COMMAND_CHAIN_LINKS) {
                    container = checkpoint(client, container).await?;
                }
            }
            ReplayStep::File(file) => {
                container = apply_upload_file(client, container, index, file)?;
                if budget.charge(UPLOAD_CHAIN_LINKS) {
                    container = checkpoint(client, container).await?;
                }
            }
            ReplayStep::SkillMount(mount) => {
                let root = skill_root_path(&mount.skill_name)?;
                for file in &mount.files {
                    container = apply_snapshot_file(container, &root, file)?;
                    // charged per file: a many-file mount must not exceed the
                    // chain budget within a single step.
                    if budget.charge(snapshot_chain_links(&file.encoding)) {
                        container = checkpoint(client, container).await?;
                    }
                }
                // chown the tree (with_new_file writes as root) and precompile the
                // skill's python into this cached layer: each run's container is
                // discarded, so bytecode written at run time never persists.
                let py_files: Vec<String> = mount
                    .files
                    .iter()
                    .filter(|file| file.path.ends_with(".py"))
                    .map(|file| format!("{root}/{}", file.path))
                    .collect();
                container = container
                    .with_user("root")
                    .with_exec(vec![
                        "/bin/sh".to_string(),
                        "-c".to_string(),
                        skill_mount_setup(&root, &py_files),
                    ])
                    .with_user(SKILL_SANDBOX_USER);
                let mut links = SKILL_MOUNT_CHOWN_CHAIN_LINKS;
                // extend PYTHONPATH as a layer at this sequence point so commands
                // after the mount can import the skill. commands before it are
                // byte-identical to before this mount existed -> cache holds.
                if !pythonpath_entries.iter().any(|e| e == &root) {
                    pythonpath_entries.push(root);
                    container =
                        container.with_env_variable("PYTHONPATH", pythonpath_entries.join(":"));
                    links += 1;
                }
                if budget.charge(links) {
                    container = checkpoint(client, container).await?;
                }
            }
        }
    }

    Ok(container)
}

/// write an uploaded file at its absolute path. runs as root so it works even
/// when parent dirs must be created, then hands the file (and every parent dir
/// it created) to the sandbox user and removes the staged bytes.
///
/// `index` is the upload's position in the replay step list; it keys a reserved
/// `/tmp` staging path so the raw bytes never land under the user-visible
/// sandbox roots — replaying an upload can't clobber a file an earlier command
/// created next to the target. each step removes its own staged file.
fn apply_upload_file(
    client: &DaggerConn,
    container: Container,
    index: usize,
    file: &ReplayInputFile,
) -> Result<Container> {
    if let Some(host_path) = file.host_path.as_deref() {
        return apply_host_synced_file(client, container, file, host_path);
    }
    let temp_path = format!("/tmp/.archestra-upload-{index}");
    let decode = match file.encoding.as_str() {
        "base64" => format!(
            "base64 -d {} > {}",
            shell_quote(&temp_path),
            shell_quote(&file.path),
        ),
        "utf8" => format!("cp {} {}", shell_quote(&temp_path), shell_quote(&file.path)),
        other => {
            return Err(SandboxError::InvalidInput(format!(
                "unsupported upload encoding: {other}"
            )));
        }
    };
    // create each missing parent dir shallowest-first and chown only the ones
    // we create, so commands running as the sandbox user can write siblings in
    // a fresh upload dir. pre-existing dirs (the sandbox roots) are untouched.
    let mut create_parents = String::new();
    for dir in ancestor_dirs(&file.path) {
        let quoted = shell_quote(&dir);
        create_parents.push_str(&format!(
            "[ -d {quoted} ] || {{ mkdir {quoted} && chown {SKILL_SANDBOX_USER} {quoted}; }} && "
        ));
    }
    let script = format!(
        "{create_parents}{decode} && chown {user} {target} && rm -f {temp}",
        user = SKILL_SANDBOX_USER,
        target = shell_quote(&file.path),
        temp = shell_quote(&temp_path),
    );
    Ok(container
        .with_user("root")
        .with_new_file(&temp_path, &file.content)
        .with_exec(vec!["bash".to_string(), "-c".to_string(), script])
        .with_user(SKILL_SANDBOX_USER))
}

/// write a host-synced upload at its absolute path. the bytes ride BuildKit
/// filesync from the client's spool file into a content-addressed layer — the
/// recipe carries only the spool path (validated against `spoolRoot` at the
/// boundary), so re-materializing never re-ships the payload. parent dirs are
/// created and handed to the sandbox user exactly like the inline arm;
/// `with_file` sets the file's owner directly, so the inline arm's staged
/// decode/chown exec has no counterpart here.
fn apply_host_synced_file(
    client: &DaggerConn,
    container: Container,
    file: &ReplayInputFile,
    host_path: &str,
) -> Result<Container> {
    let mut create_parents = String::new();
    for dir in ancestor_dirs(&file.path) {
        let quoted = shell_quote(&dir);
        create_parents.push_str(&format!(
            "[ -d {quoted} ] || {{ mkdir {quoted} && chown {SKILL_SANDBOX_USER} {quoted}; }} && "
        ));
    }
    let script = format!("{create_parents}true");
    let synced = client.host().file(host_path);
    Ok(container
        .with_user("root")
        .with_exec(vec!["bash".to_string(), "-c".to_string(), script])
        .with_file_opts(
            &file.path,
            synced,
            ContainerWithFileOpts {
                owner: Some(SKILL_SANDBOX_USER),
                permissions: Some(0o644),
                expand: None,
            },
        )
        .with_user(SKILL_SANDBOX_USER))
}

/// absolute parent directories of `path`, shallowest first, excluding the root
/// `/` and the file itself — e.g. `/home/sandbox/a/b.txt` yields `/home`,
/// `/home/sandbox`, `/home/sandbox/a`. assumes an absolute, traversal-free path
/// (guaranteed by `validate_upload_path` before the step is built).
fn ancestor_dirs(path: &str) -> Vec<String> {
    let components: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let mut acc = String::new();
    components
        .iter()
        .take(components.len().saturating_sub(1))
        .map(|component| {
            acc.push('/');
            acc.push_str(component);
            acc.clone()
        })
        .collect()
}

fn apply_snapshot_file(container: Container, root: &str, file: &SnapshotFile) -> Result<Container> {
    validate_snapshot_file_path(&file.path)?;
    let target = format!("{root}/{}", file.path);
    match file.encoding.as_str() {
        "utf8" => Ok(container.with_new_file(target, &file.content)),
        "base64" => {
            let temp_path = format!("{target}.b64");
            let parent_dir = target
                .rsplit_once('/')
                .map(|(parent, _)| parent)
                .unwrap_or(root);
            // decode as root: `with_new_file` stages the temp bytes root-owned
            // (and creates the skill dir tree root-owned), so the redirect must
            // run as root too. the per-mount `chown -R` below hands the tree back
            // to the sandbox user once every file in the mount is written.
            Ok(container
                .with_user("root")
                .with_new_file(&temp_path, &file.content)
                .with_exec(vec![
                    "bash".to_string(),
                    "-c".to_string(),
                    format!(
                        "mkdir -p {} && base64 -d {} > {} && rm {}",
                        shell_quote(parent_dir),
                        shell_quote(&temp_path),
                        shell_quote(&target),
                        shell_quote(&temp_path),
                    ),
                ])
                .with_user(SKILL_SANDBOX_USER))
        }
        other => Err(SandboxError::InvalidInput(format!(
            "unsupported snapshot encoding: {other}"
        ))),
    }
}

fn attach_trace(traceparent: Option<&str>) {
    let span = Span::current();
    crate::tracing_ctx::attach_parent(&span, traceparent);
}

/// register `var` as a session secret and expose it to the container as an
/// environment variable. the id is resolved eagerly so the SDK's lazy
/// `with_secret_variable` argument never hits its internal unwrap: a failure to
/// register is an engine failure like any other (classified, so the session
/// layer invalidates a dead session and retries stale attachables) but with a
/// message that never quotes the query. the secret's engine-side name carries
/// a per-process sequence so concurrent runs that reuse a variable name can
/// never observe each other's value.
async fn with_secret_env(
    client: &DaggerConn,
    container: Container,
    var: &SecretEnvVar,
) -> Result<Container> {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let registered = format!("archestra-{}-{sequence}-{}", std::process::id(), var.name);
    let id = client
        .set_secret(registered, var.value.as_str())
        .id()
        .await
        .map_err(|err| SandboxError::EngineUnreachable {
            fault: classify_engine_fault(&err),
            message: format!(
                "failed to register secret environment variable {}: {}",
                var.name,
                describe_without_payload(&err)
            ),
        })?;
    Ok(container.with_secret_variable(var.name.as_str(), id))
}

/// an SDK error from a `setSecret` query may quote the query — and with it the
/// plaintext — so only its variant is reported, never its message.
fn describe_without_payload(err: &DaggerError) -> &'static str {
    match err {
        DaggerError::Build(_) => "query build failed",
        DaggerError::Serialize(_) => "input serialization failed",
        DaggerError::Query(_) => "engine query failed",
        DaggerError::Unpack(_) => "response unpack failed",
        DaggerError::DownloadClient(_) => "client download failed",
    }
}

/// exec options for every sandbox command: any exit code is a result, not an
/// SDK error, and `stdin` (live command only) rides in the exec definition.
fn exec_opts(stdin: Option<&str>) -> ContainerWithExecOpts<'_> {
    ContainerWithExecOpts {
        expect: Some(ReturnType::Any),
        expand: None,
        experimental_privileged_nesting: None,
        insecure_root_capabilities: None,
        no_init: None,
        redirect_stderr: None,
        redirect_stdin: None,
        redirect_stdout: None,
        stdin,
        use_entrypoint: None,
    }
}

/// categorise an error returned by the dagger SDK during exec evaluation. an
/// exec that returned non-zero (kill-by-signal counts here too) becomes a
/// `CommandFailed`; everything else is a real transport/engine failure, tagged
/// with the specific fault so the session layer can pick a retry policy.
fn from_sdk(err: DaggerError) -> SandboxError {
    if let Some(exit_code) = exec_exit_code(&err) {
        return SandboxError::CommandFailed {
            exit_code,
            message: err.to_string(),
        };
    }
    // backstop for the replay-layer budget: an overlong chain whose layer
    // estimate slipped under the budget still fails at the kernel overlay mount.
    // relabel that exact failure so it surfaces as the terminal, per-call history
    // limit instead of a phantom engine outage (which would trip the cooldown).
    if is_overlay_mount_overflow(&err) {
        return history_limit_error("overlay mount-options limit reached");
    }
    SandboxError::EngineUnreachable {
        fault: classify_engine_fault(&err),
        message: err.to_string(),
    }
}

/// the kernel rejects an overlay mount whose `lowerdir=a:b:c:...` option string
/// outgrows its single-page limit; dagger reports it as a domain error on the
/// rootfs mount whose data carries the oversized `lowerdir=` and fails with
/// `ENOENT`. key on that full signature (not a bare "overlay" mention) so an
/// unrelated, retryable overlay mount failure is never made terminal — a too-
/// narrow match just degrades to the previous engine-unreachable behaviour.
fn is_overlay_mount_overflow(err: &DaggerError) -> bool {
    matches!(
        err,
        DaggerError::Query(GraphQLError::DomainError { message, .. })
            if message.contains("mount rootfs")
                && message.contains("lowerdir=")
                && message.contains("no such file or directory")
    )
}

/// Setup exec failures are per-call failures, even when their output mentions
/// a registry. Never return arbitrary command output: custom images may print
/// credentials in their package-manager diagnostics.
fn warm_base_error(image: &str, err: DaggerError) -> SandboxError {
    if matches!(err, DaggerError::Query(GraphQLError::DomainError { .. }))
        && let Some(exit_code) = exec_exit_code(&err)
    {
        let (stage, guidance) = warm_base_setup_stage(&err);
        return SandboxError::CommandFailed {
            exit_code,
            message: format!(
                "sandbox base image setup failed during {stage} (exit code {exit_code}). {guidance}"
            ),
        };
    }
    if is_image_pull_failure(image, &err) {
        return SandboxError::ImagePullFailed {
            image: image.to_string(),
            registry: registry_host(image).to_string(),
        };
    }
    SandboxError::EngineUnreachable {
        fault: classify_engine_fault(&err),
        message: err.to_string(),
    }
}

fn warm_base_setup_stage(err: &DaggerError) -> (&'static str, &'static str) {
    if let DaggerError::Query(GraphQLError::DomainError { fields, .. }) = err {
        for field in fields {
            if let Some(GraphQlExtension::ExecError { cmd, .. }) = &field.extensions {
                if cmd.iter().any(|arg| arg == &warm_base_root_setup(false)) {
                    return (
                        "system package setup (apt)",
                        "Check the base image's apt configuration, required package availability, and access to package repositories.",
                    );
                }
                if let Some(setup) = warm_base_user_setup_exec(false)
                    && cmd.contains(&setup)
                {
                    return (
                        "Python package setup (uv)",
                        "Check the base image's Python and uv installation, dependency compatibility, and access to package repositories.",
                    );
                }
                if cmd.iter().any(|arg| arg == &warm_base_root_setup(true)) {
                    return (
                        "prebuilt base verification",
                        "Check that the configured runtime image is the baked sandbox base and contains its provenance marker.",
                    );
                }
            }
        }
    }
    (
        "base image setup",
        "Check the configured base image, package-manager configuration, and access to package repositories.",
    )
}

/// substrings the engine uses when resolving or fetching an image fails. only
/// consulted on domain errors from the warm-base build, whose single image
/// source is the base image.
const IMAGE_PULL_ERROR_MARKERS: &[&str] = &[
    "failed to resolve source metadata",
    "failed to resolve image",
    "pull access denied",
    "failed to do request",
    "failed to fetch",
];

/// a pull failure is a domain error (the engine answered) that is neither a
/// failed setup exec nor a stale-attachables timeout, and that mentions the
/// image or a known pull failure.
fn is_image_pull_failure(image: &str, err: &DaggerError) -> bool {
    let DaggerError::Query(GraphQLError::DomainError { message, .. }) = err else {
        return false;
    };
    if exec_exit_code(err).is_some() || classify_engine_fault(err) == EngineFault::StaleAttachables
    {
        return false;
    }
    message.contains(image)
        || IMAGE_PULL_ERROR_MARKERS
            .iter()
            .any(|marker| message.contains(marker))
}

/// the registry host of an image reference: its first path component when that
/// names a host (has a `.` or `:`, or is `localhost`), else Docker Hub.
fn registry_host(image: &str) -> &str {
    match image.split_once('/') {
        Some((first, _)) if first.contains(['.', ':']) || first == "localhost" => first,
        _ => "docker.io",
    }
}

/// the engine reports a stale-attachables timeout as a GraphQL *domain* error:
/// the query reached the engine but it gave up waiting for this client's
/// attachables. dagger ships no machine-readable code for it, so the message
/// substring is the only discriminator — but we consult it only on the typed
/// domain-error path, never on transport/build/serialize errors.
fn classify_engine_fault(err: &DaggerError) -> EngineFault {
    match err {
        DaggerError::Query(GraphQLError::DomainError { message, .. })
            if message.contains(SESSION_ATTACHABLES_WAIT_ERROR) =>
        {
            EngineFault::StaleAttachables
        }
        _ => EngineFault::Unreachable,
    }
}

/// recover an engine fault from a *panic* payload. dagger-sdk 0.21.11 `unwrap()`s
/// GraphQL errors inside generated lazy-arg resolvers (`gen.rs` `into_id().unwrap()`),
/// which resolve during exec evaluation — so a stale-attachables timeout reaches
/// us as a panic rather than a typed `DaggerError`, bypassing [`from_sdk`] /
/// [`classify_engine_fault`]. the panic message still embeds the engine's text,
/// enough to route it back onto the existing stale-attachables respawn path
/// instead of wedging the session.
///
/// the match is intentionally as narrow as the typed path: *only* the
/// attachables timeout maps to a fault. the engine emits that text when it gave
/// up waiting for the client's attachables *before* running the query, so a
/// command-executing `run` can be retried safely (nothing ran). a generic
/// transport panic carries no fault and stays a fatal `Internal`, preserving the
/// session layer's mid-flight non-retry guard for `run` / `read_artifact`.
pub(crate) fn engine_fault_from_panic(message: &str) -> Option<EngineFault> {
    message
        .contains(SESSION_ATTACHABLES_WAIT_ERROR)
        .then_some(EngineFault::StaleAttachables)
}

/// pull a process exit code out of the engine's typed `EXEC_ERROR` extension.
/// falls back to scraping the message because signal-killed execs (e.g. SIGXFSZ
/// -> 153) can surface the code only in the message even under `ReturnType::Any`.
fn exec_exit_code(err: &DaggerError) -> Option<i32> {
    if let DaggerError::Query(GraphQLError::DomainError { fields, .. }) = err {
        let typed = fields.iter().find_map(|field| match &field.extensions {
            Some(GraphQlExtension::ExecError { exit_code, .. }) => Some(*exit_code),
            _ => None,
        });
        if typed.is_some() {
            return typed;
        }
    }
    parse_sdk_exit_code(&err.to_string())
}

fn parse_sdk_exit_code(message: &str) -> Option<i32> {
    const NEEDLE: &str = "exit code: ";
    let idx = message.find(NEEDLE)?;
    let rest = &message[idx + NEEDLE.len()..];
    let end = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    rest[..end].parse().ok()
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use super::*;
    use crate::{ReplayCommand, ReplaySkillMount};
    use dagger_sdk::core::gql_client::GraphQLErrorMessage;

    #[test]
    fn dagger_session_args_match_the_pinned_protocol() {
        assert_eq!(
            session_args(Path::new("/")),
            vec![
                "session".to_string(),
                "--workdir".to_string(),
                "/".to_string(),
                "--label".to_string(),
                "dagger.io/sdk.name:rust".to_string(),
                "--label".to_string(),
                "dagger.io/sdk.version:0.21.11".to_string(),
            ]
        );
    }

    #[test]
    fn session_command_pins_runner_host_on_the_child_only_for_environments() {
        let cli = Path::new("/usr/local/bin/dagger");
        let host = "kube-pod://dagger-engine-env-a-0?namespace=ns&container=dagger-engine";

        // an environment target pins the runner host on the child command, never
        // the parent process env — the tenant-isolation boundary this fix exists for.
        let env_cmd = build_session_command(cli, Path::new("/"), Some(host));
        let runner_override = env_cmd
            .as_std()
            .get_envs()
            .find(|(key, _)| *key == OsStr::new(DAGGER_RUNNER_HOST_ENV));
        assert_eq!(
            runner_override,
            Some((OsStr::new(DAGGER_RUNNER_HOST_ENV), Some(OsStr::new(host))))
        );

        // the default target sets no override, so the child inherits the parent's
        // default engine rather than a host a sibling environment pinned.
        let default_cmd = build_session_command(cli, Path::new("/"), None);
        assert!(
            default_cmd
                .as_std()
                .get_envs()
                .all(|(key, _)| key != OsStr::new(DAGGER_RUNNER_HOST_ENV))
        );
    }

    /// Write a throwaway executable shell script that stands in for the
    /// `dagger session` CLI; it ignores the appended `session_args`. Linux-only,
    /// matching the sandbox runtime's target.
    #[cfg(target_os = "linux")]
    fn write_fake_session(body: &str) -> PathBuf {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicU64, Ordering};

        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "dagger-fake-session-{}-{unique}.sh",
            std::process::id(),
        ));
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(body.as_bytes()).unwrap();
        file.set_permissions(std::fs::Permissions::from_mode(0o755))
            .unwrap();
        path
    }

    /// Spawn a fake-session command, retrying the ETXTBSY fork/exec race: a
    /// concurrently running test can fork (its own `spawn`) while
    /// `write_fake_session` still holds this script's fd open for write, and
    /// the forked child keeps that fd until its exec closes it (O_CLOEXEC) —
    /// so exec'ing the script transiently fails with "Text file busy".
    #[cfg(target_os = "linux")]
    async fn spawn_fake_session(cmd: &mut Command) -> Child {
        for _ in 0..50 {
            match cmd.spawn() {
                Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                spawned => return spawned.unwrap(),
            }
        }
        cmd.spawn().unwrap()
    }

    /// `spawn_and_read_connect_params` on a fake session, retrying the same
    /// ETXTBSY race as `spawn_fake_session`; the spawn happens inside the
    /// production function, so the whole call retries with a rebuilt command.
    #[cfg(target_os = "linux")]
    async fn connect_fake_session(script: &Path) -> eyre::Result<(ConnectParams, SessionProc)> {
        let is_etxtbsy = |err: &eyre::Report| {
            err.downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.kind() == std::io::ErrorKind::ExecutableFileBusy)
        };
        for _ in 0..50 {
            let cmd = build_session_command(script, Path::new("/"), None);
            match spawn_and_read_connect_params(cmd).await {
                Err(err) if is_etxtbsy(&err) => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                connected => return connected,
            }
        }
        spawn_and_read_connect_params(build_session_command(script, Path::new("/"), None)).await
    }

    /// True when `pid` is gone from the proc table or is a reaped/zombie corpse.
    #[cfg(target_os = "linux")]
    fn process_finished(pid: u32) -> bool {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return true; // proc entry gone → reaped
        };
        // `stat` is "pid (comm) state ..."; comm can contain spaces and parens,
        // so the state char is the first token after the final ')'.
        match stat.rsplit_once(')') {
            Some((_, rest)) => matches!(rest.trim_start().chars().next(), Some('Z' | 'X') | None),
            None => true,
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn spawn_and_read_connect_params_returns_the_parsed_handshake() {
        // a fake session that prints the handshake line then stays alive, so the
        // child is still running when the params are read.
        let script = write_fake_session(
            "#!/bin/sh\necho '{\"port\":12345,\"session_token\":\"tok\"}'\nsleep 30\n",
        );
        let (conn, proc) = connect_fake_session(&script).await.unwrap();
        assert_eq!(conn.port, 12345);
        assert_eq!(conn.session_token, "tok");

        proc.shutdown().await;
        std::fs::remove_file(&script).ok();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn spawn_and_read_connect_params_errors_when_child_exits_without_params() {
        // a fake session that exits before emitting any ConnectParams; the oneshot
        // sender drops, so the receiver resolves to the "exited" error.
        let script = write_fake_session("#!/bin/sh\nexit 0\n");

        // the success arm holds a `SessionProc` (not `Debug`), so match instead
        // of `unwrap_err`.
        let Err(err) = connect_fake_session(&script).await else {
            panic!("expected an error when the child exits without reporting params");
        };
        assert!(
            err.to_string()
                .contains("exited before reporting connect params"),
            "unexpected error: {err}"
        );
        std::fs::remove_file(&script).ok();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn build_session_command_reaps_the_child_on_drop() {
        // dropping the spawned child must SIGKILL it (kill_on_drop), so an aborted
        // connect attempt can't leak a long-running `dagger session`.
        let script = write_fake_session("#!/bin/sh\nsleep 120\n");
        let mut cmd = build_session_command(&script, Path::new("/"), None);

        let child = spawn_fake_session(&mut cmd).await;
        let pid = child.id().expect("a spawned child has a pid");
        assert!(
            !process_finished(pid),
            "child should be running after spawn"
        );

        drop(child);

        // kill_on_drop sends SIGKILL on drop; poll until the kernel reaps it.
        let mut reaped = false;
        for _ in 0..100 {
            if process_finished(pid) {
                reaped = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            reaped,
            "child {pid} outlived its dropped handle (kill_on_drop missing?)"
        );
        std::fs::remove_file(&script).ok();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn shutdown_reaps_a_child_that_refuses_to_exit() {
        // Regression for the dagger zombie: teardown must forcibly reap the CLI
        // child even when it never exits on its own (the reconnect-loop shape).
        // The SDK's `DaggerSessionProc::shutdown` only broadcasts to our reader
        // tasks and then *awaits* the child's voluntary exit — no signal, no
        // stdin close — so it blocked here forever. `SessionProc::shutdown`
        // SIGKILLs and reaps instead, so it returns promptly and leaves no
        // orphaned `dagger session` hammering the engine.
        let script = write_fake_session("#!/bin/sh\nsleep 120\n");
        let mut cmd = build_session_command(&script, Path::new("/"), None);
        let child = spawn_fake_session(&mut cmd).await;
        let pid = child.id().expect("a spawned child has a pid");
        let proc: SessionProc = child.into();

        let returned = tokio::time::timeout(Duration::from_secs(5), proc.shutdown()).await;
        assert!(
            returned.is_ok(),
            "shutdown() must return promptly for a child that never exits on its own"
        );
        assert!(
            process_finished(pid),
            "shutdown() must forcibly reap the child"
        );
        std::fs::remove_file(&script).ok();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn shutdown_reaps_a_child_that_already_exited() {
        // If the child exits on its own first, `kill()` errors before its internal
        // wait; shutdown() must still reap the zombie rather than leak it.
        let script = write_fake_session("#!/bin/sh\nexit 0\n");
        let mut cmd = build_session_command(&script, Path::new("/"), None);
        let child = spawn_fake_session(&mut cmd).await;
        let pid = child.id().expect("a spawned child has a pid");
        let proc: SessionProc = child.into();

        // wait until the child has exited (becomes a zombie awaiting reap).
        for _ in 0..100 {
            if process_finished(pid) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let returned = tokio::time::timeout(Duration::from_secs(5), proc.shutdown()).await;
        assert!(returned.is_ok(), "shutdown() must return promptly");
        assert!(
            process_finished(pid),
            "shutdown() must reap the exited child"
        );
        std::fs::remove_file(&script).ok();
    }

    #[tokio::test]
    async fn keepalive_loop_pings_until_shutdown() {
        use std::sync::atomic::{AtomicU64, Ordering};

        let (shutdown_tx, shutdown_rx) = broadcast::channel::<()>(1);
        let pings = Arc::new(AtomicU64::new(0));
        let counter = pings.clone();
        let handle = tokio::spawn(keepalive_loop(
            Duration::from_millis(10),
            shutdown_rx,
            move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::Relaxed);
                }
            },
        ));

        // let several ticks fire (the immediate first tick is skipped), then stop.
        tokio::time::sleep(Duration::from_millis(80)).await;
        shutdown_tx.send(()).unwrap();
        // the loop must observe the broadcast and return; a hang here is a failure.
        tokio::time::timeout(Duration::from_secs(1), handle)
            .await
            .expect("keepalive loop must stop on shutdown")
            .unwrap();

        assert!(
            pings.load(Ordering::Relaxed) >= 2,
            "keepalive must ping repeatedly before shutdown"
        );
    }

    #[test]
    fn runtime_target_host_builds_a_kube_pod_address_for_an_environment() {
        assert_eq!(runtime_target_host(&RuntimeTarget::Default), None);
        assert_eq!(
            runtime_target_host(&RuntimeTarget::Environment {
                environment_id: "abcdef00-1111-2222-3333-444455556666".to_string(),
                namespace: "ns-production".to_string(),
            }),
            Some(
                "kube-pod://dagger-engine-abcdef00-1111-2222-3333-444455556666-0?namespace=ns-production&container=dagger-engine"
                    .to_string()
            )
        );
    }

    /// a GraphQL domain error carrying `message` and an optional typed extension.
    fn domain_error(message: &str, extension: Option<GraphQlExtension>) -> DaggerError {
        DaggerError::Query(GraphQLError::DomainError {
            message: message.to_string(),
            fields: extension
                .map(|extension| GraphQLErrorMessage {
                    message: message.to_string(),
                    locations: None,
                    extensions: Some(extension),
                    path: None,
                })
                .into_iter()
                .collect(),
        })
    }

    fn exec_error(exit_code: i32, message: &str) -> DaggerError {
        domain_error(
            message,
            Some(GraphQlExtension::ExecError {
                cmd: Vec::new(),
                exit_code,
                stderr: String::new(),
                stdout: String::new(),
            }),
        )
    }

    #[test]
    fn from_sdk_reads_exit_code_from_typed_extension() {
        let err = exec_error(153, "process did not complete successfully");
        assert!(matches!(
            from_sdk(err),
            SandboxError::CommandFailed { exit_code: 153, .. }
        ));
    }

    #[test]
    fn from_sdk_falls_back_to_message_exit_code_without_extension() {
        // signal-killed execs can omit the extension and only embed the code.
        let err = domain_error(
            "process \"/.init bash -c …\" did not complete successfully: exit code: 153",
            None,
        );
        assert!(matches!(
            from_sdk(err),
            SandboxError::CommandFailed { exit_code: 153, .. }
        ));
    }

    #[test]
    fn from_sdk_keeps_transport_errors_as_generic_unreachable() {
        let err = DaggerError::Query(GraphQLError::HttpError("connection refused".to_string()));
        assert!(matches!(
            from_sdk(err),
            SandboxError::EngineUnreachable {
                fault: EngineFault::Unreachable,
                ..
            }
        ));
    }

    #[test]
    fn classify_engine_fault_flags_stale_attachables_only_on_domain_errors() {
        let stale = domain_error(
            "waiting for client session attachables: context deadline exceeded",
            None,
        );
        assert_eq!(classify_engine_fault(&stale), EngineFault::StaleAttachables);

        // the same phrase in a non-domain error is never treated as attachables.
        let http = DaggerError::Query(GraphQLError::HttpError(
            "waiting for client session attachables".to_string(),
        ));
        assert_eq!(classify_engine_fault(&http), EngineFault::Unreachable);

        let generic = domain_error("connection reset", None);
        assert_eq!(classify_engine_fault(&generic), EngineFault::Unreachable);
    }

    #[test]
    fn engine_fault_from_panic_recovers_only_the_attachables_timeout() {
        // the dagger SDK unwraps the GraphQL error, so it reaches us as the
        // `Debug` rendering of the failed `Result` inside a panic payload.
        let attachables = "called `Result::unwrap()` on an `Err` value: \
             Query(DomainError { message: \"waiting for client session attachables: \
             context deadline exceeded\" })";
        assert_eq!(
            engine_fault_from_panic(attachables),
            Some(EngineFault::StaleAttachables)
        );

        // an unrelated panic must stay fatal (no respawn/retry).
        assert_eq!(
            engine_fault_from_panic("index out of bounds: the len is 0 but the index is 1"),
            None
        );

        // a generic transport/engine panic carries no fault either: it is
        // ambiguous about whether the command already ran, so it must NOT be
        // re-tagged for retry — that ambiguity is exactly why only the
        // pre-execution attachables timeout qualifies.
        assert_eq!(
            engine_fault_from_panic(
                "called `Result::unwrap()` on an `Err` value: Query(HttpError(\"connection reset\"))"
            ),
            None
        );
    }

    #[test]
    fn warm_base_user_setup_scaffolds_uv_project() {
        let cmd = warm_base_user_setup("numpy pandas");
        // must run in the project dir so `uv add` can discover pyproject.toml.
        assert!(cmd.starts_with("cd /home/sandbox &&"));
        assert!(cmd.contains("pyproject.toml"));
        assert!(cmd.contains("uv venv --python python3 /home/sandbox/.venv"));
        // deps seeded via the same `uv add` path the model uses.
        assert!(cmd.contains("uv add numpy pandas"));
        assert!(!cmd.contains("uv pip install"));
    }

    #[test]
    fn warm_base_root_setup_prebuilt_verifies_marker_only() {
        let cmd = warm_base_root_setup(true);
        // prebuilt only checks the provenance marker and fails loudly if absent.
        assert!(cmd.contains(&format!("test -f {SANDBOX_BASE_MARKER}")));
        assert!(cmd.contains("ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT=true"));
        assert!(cmd.contains("exit 1"));
        // no network/apt steps — those are what a restricted egress starves.
        assert!(!cmd.contains("apt-get"));
        assert!(!cmd.contains("mkdir"));
    }

    #[test]
    fn warm_base_root_setup_plain_installs_apt_toolbelt() {
        let cmd = warm_base_root_setup(false);
        assert!(cmd.contains("apt-get update"));
        assert!(cmd.contains("apt-get install -y --no-install-recommends"));
        // every default apt package is present.
        for pkg in DEFAULT_APT_PACKAGES {
            assert!(cmd.contains(pkg), "missing apt package: {pkg}");
        }
        assert!(cmd.contains(&format!(
            "for package in apt libapt-pkg7.0; do dpkg --compare-versions \"$(dpkg-query -W -f='${{Version}}' \"$package\")\" ge {APT_SECURITY_FLOOR} || exit 1; done"
        )));
        assert!(cmd.contains(&format!(
            "mkdir -p {SKILL_SANDBOX_HOME} {SKILL_SANDBOX_ROOT}"
        )));
        assert!(cmd.contains(PIP_SHIM_SETUP));
        // a plain base never checks the baked-image marker.
        assert!(!cmd.contains(SANDBOX_BASE_MARKER));
    }

    #[test]
    fn warm_base_user_setup_exec_is_skipped_when_prebuilt() {
        // a baked base already has the uv project + venv, so no user-level exec.
        assert!(warm_base_user_setup_exec(true).is_none());
    }

    #[test]
    fn warm_base_user_setup_exec_scaffolds_when_plain() {
        let cmd = warm_base_user_setup_exec(false).expect("plain base needs user setup");
        assert!(cmd.contains("uv venv --python python3 /home/sandbox/.venv"));
        // default python deps are seeded via the same `uv add` path the model uses.
        for req in DEFAULT_PYTHON_REQUIREMENTS {
            assert!(cmd.contains(req), "missing python requirement: {req}");
        }
    }

    #[test]
    fn base_prebuilt_from_env_is_true_only_for_exact_true() {
        assert!(base_prebuilt_from_env(Some("true".to_string())));
        // anything but an exact "true" must not skip the toolchain build.
        assert!(!base_prebuilt_from_env(Some("True".to_string())));
        assert!(!base_prebuilt_from_env(Some("TRUE".to_string())));
        assert!(!base_prebuilt_from_env(Some("1".to_string())));
        assert!(!base_prebuilt_from_env(Some("true ".to_string())));
        assert!(!base_prebuilt_from_env(Some(String::new())));
    }

    #[test]
    fn base_prebuilt_from_env_defaults_to_false_when_unset() {
        assert!(!base_prebuilt_from_env(None));
    }

    #[test]
    fn pip_shim_directs_to_project_scoped_uv_add() {
        // the shim is the model's only feedback when it reaches for pip; it must
        // point at a command that actually works from any cwd.
        assert!(PIP_SHIM_SETUP.contains("uv add --project /home/sandbox <pkg>"));
    }

    #[test]
    fn chain_budget_checkpoints_at_threshold_and_resets() {
        let mut budget = ChainBudget::new();
        assert!(!budget.charge(CHECKPOINT_CHAIN_LINKS - 1));
        assert!(budget.charge(1));
        // the counter restarts after a checkpoint.
        assert!(!budget.charge(CHECKPOINT_CHAIN_LINKS - 1));
        assert!(budget.charge(CHECKPOINT_CHAIN_LINKS));
    }

    #[test]
    fn chain_budget_bounds_query_depth_for_hook_heavy_replay() {
        // a hook fire appends a payload upload (4 links) + a command (3 links).
        // model a real failing replay log (33 uploads + 18 commands ≈ 186
        // links): no single query between checkpoints may approach serde_json's
        // 128-level recursion limit, however long the history grows.
        let mut budget = ChainBudget::new();
        let mut chain_depth = 0usize;
        let mut max_chain_depth = 0usize;
        let charges = std::iter::repeat_n(UPLOAD_CHAIN_LINKS, 33)
            .chain(std::iter::repeat_n(COMMAND_CHAIN_LINKS, 18));
        for links in charges {
            chain_depth += links;
            max_chain_depth = max_chain_depth.max(chain_depth);
            if budget.charge(links) {
                chain_depth = 0;
            }
        }
        assert!(max_chain_depth <= CHECKPOINT_CHAIN_LINKS + UPLOAD_CHAIN_LINKS);
    }

    #[test]
    fn snapshot_chain_links_charges_per_encoding() {
        // utf8 snapshot files chain a single with_new_file; base64 files add a
        // root-sandwiched decode exec (with_user + with_new_file + with_exec +
        // with_user).
        assert_eq!(snapshot_chain_links("utf8"), 1);
        assert_eq!(snapshot_chain_links("base64"), 4);
    }

    #[test]
    fn ancestor_dirs_lists_parents_shallowest_first() {
        assert_eq!(
            ancestor_dirs("/home/sandbox/a/b.txt"),
            vec!["/home", "/home/sandbox", "/home/sandbox/a"]
        );
        assert_eq!(
            ancestor_dirs("/home/sandbox/input.csv"),
            vec!["/home", "/home/sandbox"]
        );
        // a file directly under root `/` has no parent dir to create.
        assert_eq!(ancestor_dirs("/file"), Vec::<String>::new());
    }

    fn command_step() -> ReplayStep {
        ReplayStep::Command(ReplayCommand {
            id: "cmd-1".to_string(),
            command: "echo hi".to_string(),
            cwd: None,
            timeout_seconds: 1,
        })
    }

    #[test]
    fn replay_fs_layers_weights_each_step_kind() {
        let utf8_file = SnapshotFile {
            skill_name: "s".to_string(),
            path: "a.py".to_string(),
            encoding: "utf8".to_string(),
            content: String::new(),
        };
        let base64_file = SnapshotFile {
            encoding: "base64".to_string(),
            ..utf8_file.clone()
        };
        let steps = vec![
            command_step(),
            ReplayStep::File(ReplayInputFile {
                path: "/home/sandbox/x".to_string(),
                encoding: "utf8".to_string(),
                content: String::new(),
                host_path: None,
            }),
            ReplayStep::SkillMount(ReplaySkillMount {
                skill_name: "s".to_string(),
                files: vec![utf8_file, base64_file],
            }),
        ];
        // command(1) + file(2) + mount(utf8 1 + base64 2 + chown 1 = 4)
        assert_eq!(replay_fs_layers(&steps), 7);
    }

    #[test]
    fn check_replay_layer_budget_passes_at_the_limit() {
        let steps = vec![command_step(); MAX_REPLAY_FS_LAYERS];
        assert_eq!(replay_fs_layers(&steps), MAX_REPLAY_FS_LAYERS);
        assert!(check_replay_layer_budget(&steps).is_ok());
    }

    #[test]
    fn check_replay_layer_budget_rejects_above_the_limit() {
        let steps = vec![command_step(); MAX_REPLAY_FS_LAYERS + 1];
        match check_replay_layer_budget(&steps) {
            Err(err @ SandboxError::HistoryLimitReached { .. }) => {
                assert_eq!(err.code(), "ARCHESTRA_SANDBOX_HISTORY_LIMIT");
                let message = err.to_string();
                // the actual over-budget count is reported for diagnosis.
                assert!(message.contains(&(MAX_REPLAY_FS_LAYERS + 1).to_string()));
                assert!(message.contains(&MAX_REPLAY_FS_LAYERS.to_string()));
            }
            other => panic!("expected HistoryLimitReached, got {other:?}"),
        }
    }

    #[test]
    fn from_sdk_relabels_the_overlay_mount_overflow_as_a_history_limit() {
        // the memo's verbatim kernel failure: the replay chain's lowerdir string
        // outgrew the page limit and mount(2) rejected the rootfs overlay.
        let err = domain_error(
            "mount rootfs: mount source: \"overlay\", target: \"/tmp/rootfs1234567\", \
             fstype: overlay, flags: 0, data: \"...lowerdir=6946/fs:6940/fs:...\", \
             err: no such file or directory",
            None,
        );
        let mapped = from_sdk(err);
        assert_eq!(mapped.code(), "ARCHESTRA_SANDBOX_HISTORY_LIMIT");
    }

    #[test]
    fn from_sdk_keeps_unrelated_domain_errors_as_engine_unreachable() {
        // a domain error that isn't the overlay rootfs mount must not be relabeled.
        let err = domain_error("some other engine domain failure", None);
        assert!(matches!(
            from_sdk(err),
            SandboxError::EngineUnreachable { .. }
        ));
    }

    #[test]
    fn from_sdk_does_not_relabel_a_generic_overlay_mount_failure() {
        // a rootfs overlay mount that fails for a reason other than the oversized
        // lowerdir (no ENOENT / no lowerdir data) is a different, possibly
        // retryable failure and must stay engine-unreachable, not history-limit.
        let err = domain_error(
            "mount rootfs: mount source: \"overlay\", target: \"/tmp/rootfs9\", \
             fstype: overlay, err: operation not permitted",
            None,
        );
        assert!(matches!(
            from_sdk(err),
            SandboxError::EngineUnreachable { .. }
        ));
    }

    const IMAGE: &str = "ghcr.io/astral-sh/uv:0.9.17-python3.12-bookworm-slim";

    #[test]
    fn warm_base_error_names_the_image_and_registry_when_the_pull_is_blocked() {
        // the engine answered, but its registry request was dropped by egress.
        let err = domain_error(
            "failed to resolve source metadata for ghcr.io/astral-sh/uv:0.9.17-python3.12-bookworm-slim: \
             failed to do request: Head \"https://ghcr.io/v2/astral-sh/uv/manifests/0.9.17-python3.12-bookworm-slim\": \
             dial tcp 140.82.112.34:443: i/o timeout",
            None,
        );
        let mapped = warm_base_error(IMAGE, err);
        assert_eq!(
            mapped,
            SandboxError::ImagePullFailed {
                image: IMAGE.to_string(),
                registry: "ghcr.io".to_string(),
            }
        );
        assert_eq!(mapped.code(), "ARCHESTRA_SANDBOX_IMAGE_PULL_FAILED");
        let message = mapped.to_string();
        assert!(message.contains(IMAGE), "{message}");
        assert!(message.contains("ghcr.io"), "{message}");
        assert!(message.contains("egress"), "{message}");
    }

    #[test]
    fn warm_base_error_recognises_a_denied_pull_without_the_image_ref() {
        let err = domain_error(
            "pull access denied, repository does not exist or may require authorization",
            None,
        );
        assert!(matches!(
            warm_base_error("python:3.12", err),
            SandboxError::ImagePullFailed { ref registry, .. } if registry == "docker.io"
        ));
    }

    #[test]
    fn warm_base_error_keeps_engine_failures_as_engine_unreachable() {
        // transport errors never reached the engine, so they are not pull failures
        // even when the message happens to mention the image.
        let transport = DaggerError::Query(GraphQLError::HttpError(format!(
            "connection refused while resolving {IMAGE}; exit code: 1"
        )));
        assert!(matches!(
            warm_base_error(IMAGE, transport),
            SandboxError::EngineUnreachable {
                fault: EngineFault::Unreachable,
                ..
            }
        ));

        let stale = domain_error(
            "waiting for client session attachables: context deadline exceeded",
            None,
        );
        assert!(matches!(
            warm_base_error(IMAGE, stale),
            SandboxError::EngineUnreachable {
                fault: EngineFault::StaleAttachables,
                ..
            }
        ));
    }

    #[test]
    fn warm_base_setup_failures_name_the_stage_without_exposing_process_output() {
        for (command, exit_code, stage) in [
            (
                warm_base_root_setup(false),
                100,
                "system package setup (apt)",
            ),
            (
                warm_base_user_setup_exec(false).unwrap(),
                1,
                "Python package setup (uv)",
            ),
            (warm_base_root_setup(true), 1, "prebuilt base verification"),
        ] {
            let err = domain_error(
                "failed to fetch https://example.invalid/packages: synthetic-private-output",
                Some(GraphQlExtension::ExecError {
                    cmd: vec!["sh".into(), "-c".into(), command],
                    exit_code,
                    stderr: "synthetic-private-output".into(),
                    stdout: "synthetic-private-output".into(),
                }),
            );
            let mapped = warm_base_error(IMAGE, err);
            assert!(
                matches!(mapped, SandboxError::CommandFailed { exit_code: code, .. } if code == exit_code)
            );
            assert_eq!(mapped.code(), "ARCHESTRA_COMMAND_FAILED");
            let message = mapped.to_string();
            assert!(message.contains(stage), "{message}");
            assert!(
                message.contains(&format!("exit code {exit_code}")),
                "{message}"
            );
            assert!(!message.contains("synthetic-"), "{message}");
            assert!(!message.contains("example.invalid"), "{message}");
            assert!(!message.contains("blocked"), "{message}");
        }
    }

    #[test]
    fn warm_base_setup_without_typed_details_still_reports_the_exit_code() {
        let mapped = warm_base_error(
            IMAGE,
            domain_error(
                "process did not complete successfully: exit code: 127",
                None,
            ),
        );
        assert!(matches!(
            mapped,
            SandboxError::CommandFailed { exit_code: 127, .. }
        ));
        assert!(mapped.to_string().contains("base image setup"));
    }

    #[test]
    fn registry_host_follows_the_image_reference_rules() {
        assert_eq!(registry_host(IMAGE), "ghcr.io");
        assert_eq!(
            registry_host("registry.internal:5000/team/base:1"),
            "registry.internal:5000"
        );
        assert_eq!(registry_host("localhost/base"), "localhost");
        // no registry component means the Docker Hub default.
        assert_eq!(registry_host("python:3.12"), "docker.io");
        assert_eq!(registry_host("library/python:3.12"), "docker.io");
    }

    #[test]
    fn from_sdk_still_classifies_stale_attachables_after_the_overlay_check() {
        let err = domain_error(
            "waiting for client session attachables: context deadline exceeded",
            None,
        );
        assert!(matches!(
            from_sdk(err),
            SandboxError::EngineUnreachable {
                fault: EngineFault::StaleAttachables,
                ..
            }
        ));
    }
}
