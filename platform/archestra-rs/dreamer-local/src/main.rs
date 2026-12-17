//! stdout: the paths of report.json, report.html and proposals.md, one per line, on success. Progress and
//! the summary go to stderr; session content goes to neither. Exit 0 on success, 1 on a
//! failed run, 2 on bad usage or a missing key.

use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use dreamer_local::artifacts::Artifacts;
use dreamer_local::llm::{ApiKey, Metered, OpenRouter, prices};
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
    /// Where report.json, report.html, proposals.md and each stage's answers go
    #[arg(long, default_value = "dreamer-local-out")]
    out: PathBuf,
    /// People a repository change needs [default: the production floor, at least 2, so a solo
    /// run proposes personal changes only]; 1 lets a solo replay curate repository targets
    #[arg(long, value_name = "N")]
    min_people: Option<NonZeroU32>,
    /// Model calls in flight at once
    #[arg(long, default_value = "8")]
    jobs: NonZeroUsize,
    /// Proposals shown in proposals.md
    #[arg(long, default_value_t = 20)]
    top: usize,
    #[arg(long, default_value = "200")]
    curator_max_turns: NonZeroUsize,
    /// Seconds per curator scope
    #[arg(long, default_value = "2400")]
    curator_timeout: NonZeroU64,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

const KEY_ENV: &str = "OPENROUTER_API_KEY";
/// Where a `--key-file` key sits for the moment nitpicker reads it.
const KEY_FILE_ENV: &str = "DREAMER_LOCAL_OPENROUTER_KEY";

/// The model client, built before any thread starts: nitpicker reads its key only from the
/// environment, and a key from `--key-file` is put there just for this and removed again, so
/// no child process (git) inherits it.
fn client(cli: &Cli) -> Result<OpenRouter, String> {
    let Some(path) = &cli.key_file else {
        let raw = std::env::var(KEY_ENV)
            .map_err(|_| format!("no key: set {KEY_ENV} or pass --key-file"))?;
        ApiKey::parse(&raw).ok_or("the OpenRouter key is empty or malformed")?;
        return OpenRouter::connect(KEY_ENV).map_err(|e| e.to_string());
    };
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read --key-file {}: {e}", path.display()))?;
    let key = ApiKey::parse(&raw).ok_or("the OpenRouter key is empty or malformed")?;
    // SAFETY: called from `main` before the runtime starts, while this is the only thread.
    unsafe { std::env::set_var(KEY_FILE_ENV, key.expose()) };
    let client = OpenRouter::connect(KEY_FILE_ENV);
    // SAFETY: as above.
    unsafe { std::env::remove_var(KEY_FILE_ENV) };
    client.map_err(|e| e.to_string())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let Some(home) = home() else {
        eprintln!("HOME is not set");
        return ExitCode::from(2);
    };
    let llm = match client(&cli) {
        Ok(llm) => llm,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("cannot start the runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(run(cli, home, llm))
}

async fn run(cli: Cli, home: PathBuf, llm: OpenRouter) -> ExitCode {
    let artifacts = match Artifacts::create(&cli.out) {
        Ok(artifacts) => artifacts,
        Err(e) => {
            eprintln!("cannot write to {}: {e}", cli.out.display());
            return ExitCode::FAILURE;
        }
    };
    // Before any paid call: a model OpenRouter does not list fails the run for free.
    let models = [&cli.miner_model, &cli.grouper_model, &cli.curator_model].map(String::as_str);
    let llm = match prices(&models).await {
        Ok(prices) => Arc::new(Metered::new(llm.priced(prices))),
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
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
        min_people: cli.min_people,
        artifacts,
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
        Ok(written) => {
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
            println!(
                "{}\n{}\n{}",
                written.json.display(),
                written.html.display(),
                written.markdown.display()
            );
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("cannot write the report to {}: {e}", cli.out.display());
            ExitCode::FAILURE
        }
    }
}
