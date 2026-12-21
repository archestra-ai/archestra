//! One local run from start to end, as the local app starts it from its page and a terminal
//! command starts it for scripts: the person's settings, their sessions and checkouts, the
//! model, and the store, which gets each stage's results as the stage ends and the run's end.

use std::collections::BTreeMap;
use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

use crate::artifacts::Artifacts;
use crate::decision::{DecisionClient, DecisionKeyFile, DecisionSettings, DecisionSpend};
use crate::llm::{Metered, ModelAccess, ProgressSink, Stage, StageProgress, StageStats, run_cost};
use crate::local::{RepoRef, SessionQuery};
use crate::pipeline::{
    self, Config, Hooks, Models, RunError, RunResult, ScopeOutcome, SessionFilter, Steering,
};
use crate::report;
use crate::store::types::{Run, RunEnd, RunProgress, RunStatus, SettingsFields};
use crate::store::{Store, StoreError};
use crate::writer::RunStore;

/// The pipeline a local run's row names: the hash of its prompts and numbers, as the cloud's.
pub const PIPELINE_VERSION: &str = nocturne_core::PIPELINE_VERSION;

/// What a stopped run's error says, as the cloud says it.
pub const STOPPED: &str = "stopped";
/// What a run cut short by the program's end says, found when the program starts again.
pub const INTERRUPTED: &str = "the program stopped before the run ended";

/// Where the local app keeps its files, under its folder (`~/.archestra/local`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalPaths {
    /// The one database of the local app.
    pub db: PathBuf,
    /// The model key: mode 0600, never in the database.
    pub key_file: PathBuf,
    /// The decision key, as the model key.
    pub decision_key: DecisionKeyFile,
    /// Each run's debug output, in a folder of its own.
    pub runs_dir: PathBuf,
    /// The checkout of each repository a run read: where Apply writes a repository's change.
    pub checkouts: PathBuf,
}

impl LocalPaths {
    pub fn under(dir: &Path) -> Self {
        let nocturne = dir.join("nocturne");
        Self {
            // Not `archestra.db`: the tables of that one have other names under the same
            // `user_version`, so an install of before the rename starts a database afresh.
            db: dir.join("nocturne.db"),
            key_file: nocturne.join(crate::llm::KEY_FILE),
            decision_key: DecisionKeyFile(nocturne.join(DECISION_KEY_FILE)),
            runs_dir: nocturne.join("runs"),
            checkouts: nocturne.join("checkouts.json"),
        }
    }
}

/// A repository the sessions ran in is read when this many sessions of the window ran in it.
pub const DETECT_REPOS_SESSIONS: usize = 3;

/// The file, next to the model key, that holds the decision key.
pub const DECISION_KEY_FILE: &str = "decision.key";

/// A run to do.
#[derive(Clone)]
pub struct Job {
    pub settings: SettingsFields,
    /// Only the newest this many session files.
    pub sessions_limit: Option<NonZeroUsize>,
    /// The person's home: `.claude/` is read from it, and sessions by default.
    pub home: PathBuf,
    pub runs_dir: PathBuf,
    /// Where the checkouts a run read are kept (`LocalPaths::checkouts`).
    pub checkouts: PathBuf,
    /// Session files a skip list leaves; all when none.
    pub sessions: Option<SessionFilter>,
    pub decision_key: DecisionKeyFile,
}

/// Why a run cannot start.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum NotReady {
    #[error("Choose the Miner, Grouper and Curator models in Settings first.")]
    NoModels,
    #[error("Save a model key in Settings first.")]
    NoKey,
    #[error("Choose a decision model in Settings first, or no decision provider.")]
    NoDecisionModel,
    #[error("Save a decision key in Settings first, or choose no decision provider.")]
    NoDecisionKey,
}

/// What a run of the settings asks.
#[derive(Debug)]
pub struct Ready {
    pub models: Models,
    /// None when no decision provider is chosen: the run makes no decision call.
    pub decisions: Option<DecisionSettings>,
}

/// What a run of these settings uses, when it can start. A decision provider chosen without
/// its model or key stops the run here rather than run it without decisions.
pub fn ready(
    settings: &SettingsFields,
    access: &ModelAccess,
    decision_key: &DecisionKeyFile,
) -> Result<Ready, NotReady> {
    fn model(m: &Option<String>) -> Option<&str> {
        m.as_deref().map(str::trim).filter(|m| !m.is_empty())
    }
    // A subscription's program has models of its own for the steps Settings leave empty.
    let defaults = access.default_models();
    let default = |step: usize| defaults.map(|d| d[step]);
    let (Some(miner), Some(grouper), Some(curator)) = (
        model(&settings.miner_model).or(default(0)),
        model(&settings.grouper_model).or(default(1)),
        model(&settings.curator_model).or(default(2)),
    ) else {
        return Err(NotReady::NoModels);
    };
    if !access.has_key() {
        return Err(NotReady::NoKey);
    }
    let decisions = match &settings.decisions {
        None => None,
        Some(choice) => Some(DecisionSettings {
            provider: choice.provider,
            model: choice.model().ok_or(NotReady::NoDecisionModel)?.to_owned(),
            key: decision_key.read().ok_or(NotReady::NoDecisionKey)?,
            base_url: choice.base_url.clone(),
        }),
    };
    Ok(Ready {
        models: Models {
            miner: miner.to_owned(),
            grouper: grouper.to_owned(),
            curator: curator.to_owned(),
        },
        decisions,
    })
}

/// Does the run `run_id` (already started in the store) and ends its row: done, or failed with
/// why. Returns the ended row.
pub async fn execute(
    store: Arc<dyn Store>,
    run_id: String,
    job: Job,
    access: ModelAccess,
    cancel: CancellationToken,
) -> Result<Option<Run>, StoreError> {
    let end = drive(Arc::clone(&store), &run_id, job, &access, cancel).await;
    store.end_run(&run_id, &end)
}

async fn drive(
    store: Arc<dyn Store>,
    run_id: &str,
    job: Job,
    access: &ModelAccess,
    cancel: CancellationToken,
) -> RunEnd {
    let Ready { models, decisions } = match ready(&job.settings, access, &job.decision_key) {
        Ok(ready) => ready,
        Err(e) => return RunEnd::failed(e.to_string()),
    };
    let decisions = match decisions.map(DecisionClient::new).transpose() {
        Ok(client) => client.map(Arc::new),
        Err(e) => return RunEnd::failed(e.to_string()),
    };
    let opened = tokio::select! {
        biased;
        () = cancel.cancelled() => return RunEnd::failed(STOPPED),
        opened = access.open([&models.miner, &models.grouper, &models.curator]) => opened,
    };
    let opened = match opened {
        Ok(opened) => opened,
        Err(e) => return RunEnd::failed(e),
    };
    let artifacts = match Artifacts::fresh_run(&job.runs_dir) {
        Ok(artifacts) => artifacts,
        Err(e) => {
            return RunEnd::failed(format!("cannot write to {}: {e}", job.runs_dir.display()));
        }
    };
    let progress = Arc::new(StoreProgress::new(Arc::clone(&store), run_id));
    let llm = Arc::new(Metered::new(opened.model).reporting(progress));
    let settings = &job.settings;
    let config = Config {
        sessions: SessionQuery {
            dir: settings
                .sessions_dir
                .as_deref()
                .map_or_else(|| job.home.join(".claude/projects"), PathBuf::from),
            project: None,
            limit: job.sessions_limit.map(NonZeroUsize::get),
            window_days: settings.window_days,
        },
        repos: settings.repos.iter().map(PathBuf::from).collect(),
        // The person does not have to name the repositories they work in.
        detect_repos: NonZeroUsize::new(DETECT_REPOS_SESSIONS),
        // The checkout as the person has it: no fetch, no credentials.
        repo_ref: RepoRef::Local("HEAD".to_owned()),
        home: job.home.clone(),
        models,
        jobs: access.parallel_calls(),
        curator_max_turns: NonZeroUsize::new(200).unwrap_or(NonZeroUsize::MIN),
        curator_timeout_secs: NonZeroU64::new(2400).unwrap_or(NonZeroU64::MIN),
        curator_context_window: opened.curator_context_window,
        curator_agent: opened.curator_agent,
        // One person is a team of one: repository proposals appear, shown but not applied.
        min_people: Some(NonZeroU32::MIN),
        artifacts,
        decisions,
        // An organization's steering stays in the cloud: a local run has the person's own only.
        steering: Steering {
            organization: None,
            personal: settings.personal_instructions.clone(),
        },
    };
    let hooks = Hooks {
        store: Some(RunStore {
            store: Arc::clone(&store),
            run_id: run_id.to_owned(),
        }),
        cancel,
        thresholds: Some(settings.thresholds.core()),
        sessions: job.sessions.clone(),
    };
    let result = pipeline::run_with(&config, Arc::clone(&llm), hooks).await;
    if let Ok(run) = &result
        && let Err(e) = remember_checkouts(&job.checkouts, &run.repos)
    {
        eprintln!("cannot keep the checkouts the run read: {e}");
    }
    let stages = llm.stats();
    if let Ok(run) = &result
        && let Err(e) = report::write(config.artifacts.root(), &config.models, &stages, run, 20)
    {
        eprintln!("cannot write the run's report: {e}");
    }
    let decisions = config.decisions.as_ref().map(|c| c.spend());
    run_end(&result, &stages, decisions.as_ref())
}

/// How a run ended, as its row keeps it: its counts, tokens and spend, its decision calls'
/// included.
pub fn run_end(
    result: &Result<RunResult, RunError>,
    stages: &BTreeMap<Stage, StageStats>,
    decisions: Option<&DecisionSpend>,
) -> RunEnd {
    let mut end = match result {
        Ok(run) => {
            let c = &run.counts;
            let n = |v: usize| Some(i64::try_from(v).unwrap_or(i64::MAX));
            let (status, error) = match curator_notice(&run.scopes) {
                CuratorNotice::None => (RunStatus::Done, None),
                CuratorNotice::Some(notice) => (RunStatus::Done, Some(notice)),
                CuratorNotice::Failed(why) => (RunStatus::Failed, Some(why)),
            };
            RunEnd {
                error,
                sessions_succeeded: n(c.records),
                sessions_skipped: n(c.skipped_private + c.pieces_too_short),
                sessions_failed: n(c.miner_failures),
                stage_tokens: None,
                cost_usd: None,
                seen: (status == RunStatus::Done).then(|| run.seen.clone()),
                status,
            }
        }
        Err(RunError::Stopped) => RunEnd::failed(STOPPED),
        Err(e) => RunEnd::failed(e.to_string()),
    };
    end.stage_tokens = Some(stage_tokens(stages));
    end.cost_usd = run_cost(stages, decisions);
    end
}

enum CuratorNotice {
    None,
    /// Some scopes finished: the run is done and keeps a note of the rest.
    Some(String),
    /// No scope finished and one failed: the run failed.
    Failed(String),
}

/// What the run says of scopes the curator could not finish, as the cloud says it.
fn curator_notice(scopes: &[ScopeOutcome]) -> CuratorNotice {
    let failed: Vec<&str> = scopes.iter().filter_map(|s| s.failure.as_deref()).collect();
    if failed.is_empty() {
        return CuratorNotice::None;
    }
    let mut why: Vec<&str> = Vec::new();
    for reason in failed.iter().copied() {
        if !why.contains(&reason) {
            why.push(reason);
        }
    }
    let why = why.join("; ");
    match failed.len() == scopes.len() {
        true => CuratorNotice::Failed(format!("The curator could not finish: {why}")),
        false => CuratorNotice::Some(format!(
            "The curator could not finish {} of {} parts: {why}",
            failed.len(),
            scopes.len()
        )),
    }
}

/// `{"miner": {"input": n, "output": n}, ...}`, as the cloud keeps a run's tokens.
fn stage_tokens(stages: &BTreeMap<Stage, StageStats>) -> serde_json::Value {
    stages
        .iter()
        .map(|(stage, s)| {
            (
                stage.to_string(),
                serde_json::json!({"input": s.input_tokens, "output": s.output_tokens}),
            )
        })
        .collect::<serde_json::Map<_, _>>()
        .into()
}

/// Writes where the run is to its row as the meter counts it.
pub struct StoreProgress {
    store: Arc<dyn Store>,
    run_id: String,
    /// The sessions the Miner took and went through: kept once the stage moves on.
    last: Mutex<RunProgress>,
}

impl StoreProgress {
    pub fn new(store: Arc<dyn Store>, run_id: &str) -> Self {
        Self {
            store,
            run_id: run_id.to_owned(),
            last: Mutex::default(),
        }
    }
}

impl ProgressSink for StoreProgress {
    fn progress(&self, p: &StageProgress) {
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        let n = |v: usize| i64::try_from(v).unwrap_or(i64::MAX);
        if p.stage == Stage::Miner {
            last.sessions = Some(n(p.total));
            last.sessions_mined = n(p.done);
        }
        last.stage = Some(p.stage.to_string());
        last.calls_done = i64::try_from(p.calls).unwrap_or(i64::MAX);
        last.cost_usd = p.cost_usd;
        if let Err(e) = self.store.update_run_progress(&self.run_id, &last) {
            eprintln!("cannot keep the run's progress: {e}");
        }
    }
}

/// Adds the checkouts of `pinned` to those `file` keeps, by repository: a newer run's
/// checkout of a repository replaces an older one's.
pub fn remember_checkouts(file: &Path, pinned: &[pipeline::RepoPinned]) -> std::io::Result<()> {
    if pinned.is_empty() {
        return Ok(());
    }
    let mut kept = read_checkouts(file);
    for p in pinned {
        kept.insert(p.repo.as_str().to_owned(), p.checkout.clone());
    }
    let json = serde_json::to_vec_pretty(&kept).map_err(std::io::Error::other)?;
    crate::artifacts::write_atomic(file, &json)
}

/// The checkout on this computer of the repository `repo` (`host/owner/name`): one named in
/// `named` (the settings' repositories) first, else the last one a run read. None when there
/// is none, or it is gone.
pub fn checkout_of(file: &Path, named: &[String], repo: &str) -> Option<PathBuf> {
    let from_settings = named.iter().find_map(|path| {
        let map = crate::local::RepoMap::open(&[PathBuf::from(path)]).ok()?;
        map.iter()
            .find(|r| r.canonical.as_str() == repo)
            .map(|r| r.path.clone())
    });
    from_settings
        .or_else(|| read_checkouts(file).remove(repo))
        .filter(|path| path.is_dir())
}

fn read_checkouts(file: &Path) -> BTreeMap<String, PathBuf> {
    std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_checkout_a_run_read_is_found_again_and_a_newer_one_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("checkouts.json");
        let (old, new) = (dir.path().join("old"), dir.path().join("new"));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        let pinned = |checkout: &Path| pipeline::RepoPinned {
            repo: nocturne_core::canonical_repo("https://github.com/acme/demo.git").unwrap(),
            checkout: checkout.to_owned(),
            pin: crate::local::Pin {
                reference: "HEAD".into(),
                commit: "abc".into(),
            },
        };
        assert_eq!(checkout_of(&file, &[], "github.com/acme/demo"), None);
        remember_checkouts(&file, &[pinned(&old)]).unwrap();
        assert_eq!(
            checkout_of(&file, &[], "github.com/acme/demo"),
            Some(old.clone())
        );
        remember_checkouts(&file, &[pinned(&new)]).unwrap();
        assert_eq!(
            checkout_of(&file, &[], "github.com/acme/demo"),
            Some(new.clone())
        );
        assert_eq!(checkout_of(&file, &[], "github.com/acme/other"), None);
        std::fs::remove_dir(&new).unwrap();
        assert_eq!(
            checkout_of(&file, &[], "github.com/acme/demo"),
            None,
            "gone since"
        );
    }

    fn scope(name: &str, failure: Option<&str>) -> ScopeOutcome {
        ScopeOutcome {
            scope: name.to_owned(),
            insights: Vec::new(),
            failure: failure.map(str::to_owned),
            skipped: Vec::new(),
            carried: Vec::new(),
            log: Default::default(),
            receipts: Vec::new(),
        }
    }

    #[test]
    fn a_run_says_which_scopes_the_curator_could_not_finish() {
        assert!(matches!(curator_notice(&[]), CuratorNotice::None));
        assert!(matches!(
            curator_notice(&[scope("personal", None)]),
            CuratorNotice::None
        ));
        let some = curator_notice(&[scope("repo:a", Some("no socket")), scope("personal", None)]);
        assert!(
            matches!(&some, CuratorNotice::Some(n) if n == "The curator could not finish 1 of 2 parts: no socket")
        );
        let all = curator_notice(&[
            scope("repo:a", Some("no socket")),
            scope("repo:b", Some("no socket")),
        ]);
        assert!(
            matches!(&all, CuratorNotice::Failed(n) if n == "The curator could not finish: no socket")
        );
    }

    #[test]
    fn a_runs_spend_counts_its_decision_calls() {
        let triage_only = DecisionSpend {
            calls: 3,
            answered: 3,
            input_tokens: 300,
            output_tokens: 0,
            cost_usd: 0.25,
        };
        let no_stage = BTreeMap::new();
        // Stopped after paid triage, before any stage call.
        let stopped = run_end(&Err(RunError::Stopped), &no_stage, Some(&triage_only));
        assert_eq!(stopped.cost_usd, Some(0.25));
        assert_eq!(
            run_end(&Err(RunError::Stopped), &no_stage, None).cost_usd,
            None
        );
        let miner = BTreeMap::from([(
            Stage::Miner,
            StageStats {
                calls: 1,
                cost_usd: 0.5,
                ..StageStats::default()
            },
        )]);
        assert_eq!(run_cost(&miner, Some(&triage_only)), Some(0.75));
        assert_eq!(run_cost(&miner, None), Some(0.5));
    }

    #[test]
    fn a_subscription_runs_with_its_own_models_where_settings_name_none() {
        let dir = tempfile::tempdir().unwrap();
        let access = ModelAccess::Subscription {
            program: crate::subscription::Program {
                cli: crate::subscription::Cli::Claude,
                path: dir.path().join("claude"),
            },
            workdir: dir.path().to_path_buf(),
        };
        let keyless = DecisionKeyFile(dir.path().join("decision.key"));
        let settings = SettingsFields {
            curator_model: Some("opus".to_owned()),
            ..SettingsFields::default()
        };
        let ready = ready(&settings, &access, &keyless).unwrap();
        assert_eq!(ready.models.miner, "sonnet");
        assert_eq!(ready.models.curator, "opus");

        // OpenRouter has no models of its own, and needs a key.
        let openrouter = ModelAccess::OpenRouter {
            key_file: dir.path().join("openrouter.key"),
        };
        assert_eq!(
            ready_err(&SettingsFields::default(), &openrouter, &keyless),
            NotReady::NoModels
        );
    }

    fn ready_err(s: &SettingsFields, a: &ModelAccess, k: &DecisionKeyFile) -> NotReady {
        match ready(s, a, k) {
            Ok(_) => panic!("ready"),
            Err(e) => e,
        }
    }
}
