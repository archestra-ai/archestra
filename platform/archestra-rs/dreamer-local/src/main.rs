//! stdout: the paths of the report and the proposals, one per line, on success. Progress and
//! the summary go to stderr; session content goes to neither. Exit 0 on success, 1 on a
//! failed run, 2 on bad usage or a missing key.

use std::num::{NonZeroU64, NonZeroUsize};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use dreamer_local::llm::{ApiKey, Metered, OpenRouter};
use dreamer_local::local::SessionQuery;
use dreamer_local::pipeline::{self, Config, Models};
use dreamer_local::report;

/// Run the Dreamer over local Claude Code sessions and print the paths of its report.
#[derive(Parser)]
#[command(version)]
struct Cli {
    /// Session folder: `<project>/<session>.jsonl` inside [default: ~/.claude/projects]
    #[arg(long)]
    sessions: Option<PathBuf>,
    /// Only project folders whose name contains this
    #[arg(long)]
    project: Option<String>,
    /// Only the most recent N session files
    #[arg(long)]
    limit: Option<NonZeroUsize>,
    /// Active window: sessions last written within this many days
    #[arg(long, default_value_t = 90)]
    days: u32,
    /// A read-only checkout of a repository the sessions ran in (repeatable); proposals for a
    /// repository need its checkout
    #[arg(long = "repo")]
    repos: Vec<PathBuf>,
    /// File holding the OpenRouter key [default: $OPENROUTER_API_KEY]
    #[arg(long)]
    key_file: Option<PathBuf>,
    /// OpenRouter model of the Miner: one call per session part
    #[arg(long, value_name = "MODEL")]
    miner_model: String,
    /// OpenRouter model of the Grouper
    #[arg(long, value_name = "MODEL")]
    grouper_model: String,
    /// OpenRouter model of the Curator; needs tool calling
    #[arg(long, value_name = "MODEL")]
    curator_model: String,
    /// Where report.json and proposals.md go
    #[arg(long, default_value = "dreamer-local-out")]
    out: PathBuf,
    /// Model calls in flight at once
    #[arg(long, default_value = "8")]
    jobs: NonZeroUsize,
    /// Proposals shown in proposals.md
    #[arg(long, default_value_t = 20)]
    top: usize,
    #[arg(long, default_value = "30")]
    curator_max_turns: NonZeroUsize,
    /// Seconds per curator scope
    #[arg(long, default_value = "900")]
    curator_timeout: NonZeroU64,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

fn api_key(cli: &Cli) -> Result<ApiKey, String> {
    let raw = match &cli.key_file {
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read --key-file {}: {e}", path.display()))?,
        None => std::env::var("OPENROUTER_API_KEY")
            .map_err(|_| "no key: set OPENROUTER_API_KEY or pass --key-file".to_owned())?,
    };
    ApiKey::parse(&raw).ok_or_else(|| "the OpenRouter key is empty or malformed".to_owned())
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let Some(home) = home() else {
        eprintln!("HOME is not set");
        return ExitCode::from(2);
    };
    let key = match api_key(&cli) {
        Ok(key) => key,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let llm = match OpenRouter::new(key) {
        Ok(llm) => Arc::new(Metered::new(llm)),
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let config = Config {
        sessions: SessionQuery {
            dir: cli
                .sessions
                .clone()
                .unwrap_or_else(|| home.join(".claude/projects")),
            project: cli.project.clone(),
            limit: cli.limit.map(NonZeroUsize::get),
            window_days: cli.days,
        },
        repos: cli.repos.clone(),
        home,
        models: Models {
            miner: cli.miner_model.clone(),
            grouper: cli.grouper_model.clone(),
            curator: cli.curator_model.clone(),
        },
        jobs: cli.jobs,
        curator_max_turns: cli.curator_max_turns,
        curator_timeout_secs: cli.curator_timeout,
    };
    let result = pipeline::run(&config, Arc::clone(&llm)).await;
    let stages = llm.stats();
    let run = match result {
        Ok(run) => run,
        Err(e) => {
            let spent: f64 = stages.values().map(|s| s.cost_usd).sum();
            eprintln!("the run failed: {e} (spent ${spent:.4})");
            return ExitCode::FAILURE;
        }
    };
    match report::write(&cli.out, &config.models, &stages, &run, cli.top) {
        Ok((json, md)) => {
            let spent: f64 = stages.values().map(|s| s.cost_usd).sum();
            let c = &run.counts;
            eprintln!(
                "{} records, {} entries, {} insights, {} proposals routed, {} rejected, {} abstained; spent ${spent:.4}",
                c.records,
                c.entries,
                c.insights,
                c.proposals_routed,
                c.proposals_rejected,
                c.resolve_abstained
            );
            println!("{}\n{}", json.display(), md.display());
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("cannot write the report to {}: {e}", cli.out.display());
            ExitCode::FAILURE
        }
    }
}
