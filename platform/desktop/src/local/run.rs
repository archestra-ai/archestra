//! `archestra nocturne run --local`: one run of the local app from the
//! terminal, with the settings saved in its page and into the same
//! database, so the page shows it as one of its own. For scripts and, later,
//! a nightly timer. Ctrl-C stops it and keeps what it finished.

use std::num::NonZeroUsize;
use std::process::ExitCode;
use std::sync::Arc;

use nocturne_local::job::{self, Job, LocalPaths, PIPELINE_VERSION};
use nocturne_local::store::types::{NewRun, RunStatus};
use nocturne_local::store::{SqliteStore, Store};
use tokio_util::sync::CancellationToken;

use super::{LocalError, RunOptions};

pub(crate) fn run(options: &RunOptions) -> Result<ExitCode, LocalError> {
    let home = std::env::home_dir().ok_or(LocalError::NoHome)?;
    super::seed(&home, &options.dev)?;
    let data_dir = super::sessions::data_dir(&home);
    let paths = LocalPaths::under(&data_dir);
    let access = super::model_access(&home, &data_dir, &options.dev)?;
    let sessions =
        super::sessions::filter(&home, options.project.as_deref()).map_err(LocalError::Run)?;
    let store: Arc<dyn Store> =
        Arc::new(SqliteStore::open(&paths.db).map_err(|error| LocalError::Run(error.to_string()))?);
    let settings = store
        .settings()
        .map_err(|error| LocalError::Run(error.to_string()))?
        .fields;
    job::ready(&settings, &access, &paths.decision_key)
        .map_err(|error| LocalError::Run(error.to_string()))?;
    let limit = options.sessions.and_then(NonZeroUsize::new);
    let started = store
        .start_run(NewRun {
            pipeline_version: PIPELINE_VERSION.to_owned(),
            sessions_limit: limit.and_then(|n| i64::try_from(n.get()).ok()),
        })
        .map_err(|error| LocalError::Run(error.to_string()))?;
    println!("Run {} started.", started.seq);
    let job = Job {
        settings,
        sessions_limit: limit,
        home,
        runs_dir: paths.runs_dir,
        checkouts: paths.checkouts,
        sessions,
        decision_key: paths.decision_key,
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let ended = runtime.block_on(async {
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        tokio::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                eprintln!("Stopping the run…");
                stop.cancel();
            }
        });
        job::execute(Arc::clone(&store), started.id.clone(), job, access, cancel).await
    });
    let run = ended
        .map_err(|error| LocalError::Run(error.to_string()))?
        .ok_or_else(|| LocalError::Run("the run's row is gone".to_owned()))?;
    let cost = run
        .cost_usd
        .map_or_else(|| "unknown".to_owned(), |usd| format!("${usd:.4}"));
    match run.status {
        RunStatus::Done => {
            println!(
                "Run {} is done: {} sessions mined, {} model calls, cost {cost}. See it with `archestra nocturne serve`.",
                run.seq, run.sessions_mined, run.calls_done
            );
            Ok(ExitCode::SUCCESS)
        }
        _ => {
            println!(
                "Run {} failed: {}. Cost {cost}.",
                run.seq,
                run.error.as_deref().unwrap_or("no reason given")
            );
            Ok(ExitCode::FAILURE)
        }
    }
}
