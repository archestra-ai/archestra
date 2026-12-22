//! stdout: the paths of report.json, report.html and proposals.md, one per line, on success; each
//! run writes them and its stages' answers to a new `run-<UTC time>-<id>` folder under `--out`.
//! Progress and the summary go to stderr; session content goes to neither. Exit 0 on success, 1
//! on a failed run, 2 on bad usage, a missing key, or a model without a fixed list price.
//! `render <report.json>` draws a written report's HTML again, with no key and no model call, and
//! prints the HTML's path.
//! `diagnose drift|loose-ends|quotes` runs a read-only diagnostic pilot over explicit input files,
//! with no key, no model call and no network: it prints the paths of the JSON and Markdown report
//! it wrote under `--out`, or the JSON itself without one. Exit 2 on bad usage or input.

use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};
use nocturne_local::artifacts::Artifacts;
use nocturne_local::decision::{
    DecisionClient, DecisionProvider, DecisionSettings, read_decision_key, scrub_key_env,
};
use nocturne_local::diagnose::cli::Diagnose;
use nocturne_local::job::{PIPELINE_VERSION, StoreProgress, run_end};
use nocturne_local::llm::{ApiKey, Metered, OpenRouter, models, run_cost};
use nocturne_local::local::{RepoRef, SessionQuery};
use nocturne_local::pipeline::{self, Config, Hooks, INSTRUCTIONS_MAX, Models, Steering};
use nocturne_local::report;
use nocturne_local::store::types::NewRun;
use nocturne_local::store::{SqliteStore, Store};
use nocturne_local::writer::RunStore;

/// Run the Nocturne over local Claude Code sessions and print the paths of its report.
#[derive(Parser)]
#[command(version, args_conflicts_with_subcommands = true)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    #[command(flatten)]
    run: Option<RunArgs>,
}

#[derive(Subcommand)]
enum Command {
    /// Draw a written report.json as HTML again, without running any model
    Render {
        /// A report.json a run wrote
        report: PathBuf,
        /// Where to write the HTML [default: report.html next to the report]
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Read-only diagnostic pilots over explicit inputs: no key, no model, no network
    #[command(subcommand)]
    Diagnose(Diagnose),
}

#[derive(Args)]
struct RunArgs {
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
    /// A checkout of a repository the sessions ran in (repeatable); proposals for a repository
    /// need its checkout. Its files are only read; a default --repo-ref fetches origin into it
    #[arg(long = "repo")]
    repos: Vec<PathBuf>,
    /// The revision of every --repo to read, such as HEAD for the local head [default: the head
    /// of origin's default branch, fetched first]
    #[arg(long, value_name = "REF")]
    repo_ref: Option<String>,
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
    /// Each run makes a new folder here for report.json, report.html, proposals.md and each
    /// stage's answers
    #[arg(long, default_value = "nocturne-local-out")]
    out: PathBuf,
    /// People a repository change needs [default: the production floor, at least 2, so a solo
    /// run proposes personal changes only]; 1 lets a solo replay curate repository targets, then
    /// curates in the personal scope what the repository scopes could not place
    #[arg(long, value_name = "N")]
    min_people: Option<NonZeroU32>,
    /// Model calls in flight at once
    #[arg(long, default_value = "8")]
    jobs: NonZeroUsize,
    /// Proposals shown in proposals.md
    #[arg(long, default_value_t = 20)]
    top: usize,
    /// A SQLite database to keep the run in as each stage ends (runs, records, insights,
    /// proposals, trajectories), created if missing [default: the run folder only]
    #[arg(long, value_name = "PATH")]
    db: Option<PathBuf>,
    /// Model turns per curator scope
    #[arg(long, default_value = "200")]
    curator_max_turns: NonZeroUsize,
    /// Seconds per curator scope
    #[arg(long, default_value = "2400")]
    curator_timeout: NonZeroU64,
    /// A decision model to triage each piece before the Miner and score each routed proposal;
    /// without one no decision call is made
    #[arg(long, value_name = "PROVIDER")]
    decision_provider: Option<DecisionProvider>,
    /// The decision model [default: jev-1.16.0 for jev; required for the others]
    #[arg(long, value_name = "MODEL", requires = "decision_provider")]
    decision_model: Option<String>,
    /// File holding the decision key [default: $JEV_API_KEY, $OPENROUTER_API_KEY or
    /// $OPENAI_API_KEY, by provider]
    #[arg(long, value_name = "PATH", requires = "decision_provider")]
    decision_key_file: Option<PathBuf>,
    /// The decision provider's endpoint in place of its public one: Jev's full decisions URL,
    /// or an OpenRouter or OpenAI API root such as https://openrouter.ai/api/v1
    #[arg(long, value_name = "URL", requires = "decision_provider")]
    decision_base_url: Option<String>,
    /// Steering for every curator scope: text, or @PATH to read it from a file
    #[arg(long, value_name = "TEXT|@PATH")]
    org_instructions: Option<String>,
    /// Your own steering, for your personal scope only: text, or @PATH to read it from a file
    #[arg(long, value_name = "TEXT|@PATH")]
    personal_instructions: Option<String>,
}

const KEY_ENV: &str = "OPENROUTER_API_KEY";
/// Where a `--key-file` key sits for the moment nitpicker reads it.
const KEY_FILE_ENV: &str = "NOCTURNE_LOCAL_OPENROUTER_KEY";

/// The model client, built before any thread starts: nitpicker reads its key only from the
/// environment, once, here. `scrub_key_env` then takes every key out of this process's
/// environment, so no child process (git, here or in the Curator agent) inherits one.
fn client(cli: &RunArgs) -> Result<OpenRouter, String> {
    let raw = match &cli.key_file {
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read --key-file {}: {e}", path.display()))?,
        None => std::env::var(KEY_ENV)
            .map_err(|_| format!("no key: set {KEY_ENV} or pass --key-file"))?,
    };
    let key = ApiKey::parse(&raw).ok_or("the OpenRouter key is empty or malformed")?;
    // SAFETY: called from `main` before the runtime starts, while this is the only thread.
    unsafe { std::env::set_var(KEY_FILE_ENV, key.expose()) };
    let client = OpenRouter::connect(KEY_FILE_ENV);
    // SAFETY: as above.
    unsafe { std::env::remove_var(KEY_FILE_ENV) };
    client.map_err(|e| e.to_string())
}

/// The decision client `--decision-provider` names, none without one. Its key is read here,
/// before `client` takes `OPENROUTER_API_KEY` out of the environment.
fn decisions(cli: &RunArgs) -> Result<Option<Arc<DecisionClient>>, String> {
    let Some(provider) = cli.decision_provider else {
        return Ok(None);
    };
    let model = match (&cli.decision_model, provider.default_model()) {
        (Some(model), _) => model.clone(),
        (None, Some(model)) => model.to_owned(),
        (None, None) => {
            return Err("--decision-model is required for this --decision-provider".into());
        }
    };
    let key = read_decision_key(provider, cli.decision_key_file.as_deref())?;
    let client = DecisionClient::new(DecisionSettings {
        provider,
        model,
        key,
        base_url: cli.decision_base_url.clone(),
    })
    .map_err(|e| e.to_string())?;
    Ok(Some(Arc::new(client)))
}

/// `--org-instructions` or `--personal-instructions`: the text, or the file's after `@`; trimmed,
/// none when empty, and no longer than the cloud's steering.
fn instructions(flag: &str, value: Option<&str>) -> Result<Option<String>, String> {
    let text = match value {
        None => return Ok(None),
        Some(value) => match value.strip_prefix('@') {
            Some(path) => std::fs::read_to_string(path)
                .map_err(|e| format!("cannot read {flag} {path}: {e}"))?,
            None => value.to_owned(),
        },
    };
    pipeline::instructions(&text)
        .map_err(|n| format!("{flag} is {n} characters; at most {INSTRUCTIONS_MAX} are read"))
}

fn steering(cli: &RunArgs) -> Result<Steering, String> {
    Ok(Steering {
        organization: instructions("--org-instructions", cli.org_instructions.as_deref())?,
        personal: instructions(
            "--personal-instructions",
            cli.personal_instructions.as_deref(),
        )?,
    })
}

/// The database at `path` with a new run in it.
fn open_run(path: &std::path::Path, limit: Option<NonZeroUsize>) -> Result<RunStore, String> {
    let store: Arc<dyn Store> = Arc::new(SqliteStore::open(path).map_err(|e| e.to_string())?);
    let run = store
        .start_run(NewRun {
            pipeline_version: PIPELINE_VERSION.to_owned(),
            sessions_limit: limit.and_then(|n| i64::try_from(n.get()).ok()),
        })
        .map_err(|e| e.to_string())?;
    Ok(RunStore {
        store,
        run_id: run.id,
    })
}

fn render(report: PathBuf, out: Option<PathBuf>) -> ExitCode {
    let out = out.unwrap_or_else(|| report.with_file_name(report::REPORT_HTML));
    match report::render(&report, &out) {
        Ok(()) => {
            println!("{}", out.display());
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("cannot render {}: {e}", report.display());
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let cli = match Cli::parse() {
        Cli {
            command: Some(Command::Render { report, out }),
            ..
        } => return render(report, out),
        Cli {
            command: Some(Command::Diagnose(command)),
            ..
        } => return nocturne_local::diagnose::cli::run(command),
        Cli { run: Some(run), .. } => run,
        Cli { run: None, .. } => {
            // Unreachable from clap: without a subcommand the run's required flags are required.
            eprintln!("missing the run's flags; see --help");
            return ExitCode::from(2);
        }
    };
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        eprintln!("HOME is not set");
        return ExitCode::from(2);
    };
    let keys = decisions(&cli).and_then(|decisions| Ok((decisions, client(&cli)?)));
    // SAFETY: called from `main` before the runtime starts, while this is the only thread;
    // whether or not the keys could be read, none stays for a child to inherit.
    unsafe { scrub_key_env() };
    let Ok((decisions, llm)) = keys.inspect_err(|e| eprintln!("{e}")) else {
        return ExitCode::from(2);
    };
    let steering = steering(&cli);
    let Ok(steering) = steering.inspect_err(|e| eprintln!("{e}")) else {
        return ExitCode::from(2);
    };
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .inspect_err(|e| eprintln!("cannot start the runtime: {e}"))
    else {
        return ExitCode::FAILURE;
    };
    runtime.block_on(run(
        cli,
        home,
        llm,
        Decided {
            decisions,
            steering,
        },
    ))
}

/// What the flags decided before the runtime started.
struct Decided {
    decisions: Option<Arc<DecisionClient>>,
    steering: Steering,
}

async fn run(cli: RunArgs, home: PathBuf, llm: OpenRouter, decided: Decided) -> ExitCode {
    // Before any paid call: a model OpenRouter does not list, or lists without a fixed price,
    // fails the run for free.
    let ids = [&cli.miner_model, &cli.grouper_model, &cli.curator_model].map(String::as_str);
    let Ok(listed) = models(&ids).await.inspect_err(|e| eprintln!("{e}")) else {
        return ExitCode::from(2);
    };
    let Ok(artifacts) = Artifacts::fresh_run(&cli.out)
        .inspect_err(|e| eprintln!("cannot write to {}: {e}", cli.out.display()))
    else {
        return ExitCode::FAILURE;
    };
    eprintln!("writing to {}", artifacts.root().display());
    let curator_context_window = listed
        .get(&cli.curator_model)
        .and_then(|m| m.context_length)
        .and_then(NonZeroU64::new);
    let prices = listed.into_iter().map(|(id, m)| (id, m.price)).collect();
    let stored = match &cli.db {
        None => None,
        Some(path) => match open_run(path, cli.limit) {
            Ok(stored) => Some(stored),
            Err(e) => {
                eprintln!("cannot keep the run in {}: {e}", path.display());
                return ExitCode::FAILURE;
            }
        },
    };
    let llm = Metered::new(llm.priced(prices));
    let llm = Arc::new(match &stored {
        Some(s) => llm.reporting(Arc::new(StoreProgress::new(
            Arc::clone(&s.store),
            &s.run_id,
        ))),
        None => llm,
    });
    let config = Config {
        sessions: SessionQuery {
            dir: cli
                .sessions
                .unwrap_or_else(|| home.join(".claude/projects")),
            project: cli.project,
            limit: cli.limit.map(NonZeroUsize::get),
            window_days: cli.days,
        },
        repos: cli.repos,
        detect_repos: None,
        repo_ref: cli.repo_ref.map_or(RepoRef::OriginDefault, RepoRef::Local),
        home,
        models: Models {
            miner: cli.miner_model,
            grouper: cli.grouper_model,
            curator: cli.curator_model,
        },
        jobs: cli.jobs,
        curator_max_turns: cli.curator_max_turns,
        curator_timeout_secs: cli.curator_timeout,
        curator_context_window,
        curator_agent: None,
        min_people: cli.min_people,
        artifacts,
        decisions: decided.decisions,
        steering: decided.steering,
    };
    let hooks = Hooks {
        store: stored.clone(),
        ..Hooks::default()
    };
    let result = pipeline::run_with(&config, Arc::clone(&llm), hooks).await;
    let stages = llm.stats();
    let decision_spend = config.decisions.as_ref().map(|c| c.spend());
    let spent = run_cost(&stages, decision_spend.as_ref()).unwrap_or(0.0);
    if let Some(s) = &stored
        && let Err(e) = s.store.end_run(
            &s.run_id,
            &run_end(&result, &stages, decision_spend.as_ref()),
        )
    {
        eprintln!("cannot keep the run's end: {e}");
    }
    let Ok(run) = result.inspect_err(|e| {
        eprintln!("the run failed: {e} (spent ${spent:.4})");
    }) else {
        return ExitCode::FAILURE;
    };
    let out = config.artifacts.root();
    match report::write(out, &config.models, &stages, &run, cli.top) {
        Ok(written) => {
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
            if let Some(d) = &run.decisions {
                eprintln!(
                    "{} decision calls ({} answered), {} proposals scored, {} unscored; decisions spent ${:.4}",
                    d.spend.calls,
                    d.spend.answered,
                    d.proposals_scored,
                    d.proposals_unscored,
                    d.spend.cost_usd
                );
            }
            println!(
                "{}\n{}\n{}",
                written.json.display(),
                written.html.display(),
                written.markdown.display()
            );
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("cannot write the report to {}: {e}", out.display());
            ExitCode::FAILURE
        }
    }
}
