//! The run: mine every piece, group the entries lane by lane, weigh the insights against the
//! local corpus, then curate each scope with the agent over the host relay.

use std::collections::{BTreeMap, BTreeSet};
use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use nocturne_core::corpus::{Day, PieceKey, Window};
use nocturne_core::eligibility::TeamFloor;
use nocturne_core::evidence::{EvidenceFile, InsightQuote, base_session};
use nocturne_core::guidance::{Guidance, GuidanceRequest, LoadRequest, guidance, load_insights};
use nocturne_core::host_tools::{Receipt, ToolScope};
use nocturne_core::outcome::{self, CuratedScope, Decision, decisions, run_proposals};
use nocturne_core::partition::InsightId;
use nocturne_core::plan::{
    CorpusPiece, PlanError, PlanRequest, RunFacts, ScopeEvidence, ScopePlan, plan,
};
use nocturne_core::run::{
    self, Command, EmbeddedItem, EntryRow, Event, Memo, RecordRow, Run, RunInsight, advance,
};
use nocturne_core::sink::{OrgId, OwnerId};
use nocturne_core::weight::{TokenBudget, Weight};
use nocturne_core::{
    AgentScope, CanonicalRepo, InsightKind, MinerAnswer, MinerCheckpoint, MinerOutcome, MinerPlan,
    PieceMeta, Prompt, PromptLabels, Record, Thresholds, TriagePolicy, curator_agent_system_prompt,
    miner_answer, miner_prompt, plan_review,
};
use nocturne_curator_agent::ipc::{BearerToken, CuratorInput, InsightBrief, JsonObject};
use serde::Serialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::artifacts::{Artifacts, slug, write_atomic};
use crate::decision::{DecisionClient, DecisionProvider, DecisionSpend};
use crate::feedback::merged_proposals;
use crate::host::{Relay, ScopeHost, ScopeLog};
use crate::llm::{ChatRequest, Llm, Metered, Stage};
use crate::local::{
    InputError, OWNER, PersonalSetup, Pin, RepoMap, RepoRef, SessionQuery, Snapshot, bind_pieces,
    detect_repos, personal_setup, read_sessions_where, repo_skill_names, today,
};
use crate::policy::LocalPolicy;
use crate::score::score_proposals;
use crate::store::types::{LandedApply, NoChange};
use crate::store::{Store, StoreError, new_id};
use crate::triage::triage_piece;
use crate::writer::{MinedRecord, RunStore, Writer, hashes_of, name_of};
use nocturne_core::decisions::{CitedInsight, DecisionScore, PieceTriage, Triage, UnansweredCall};

#[derive(Clone, Debug, Serialize)]
pub struct Models {
    pub miner: String,
    pub grouper: String,
    pub curator: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub sessions: SessionQuery,
    pub repos: Vec<PathBuf>,
    /// Also read the checkouts of the repositories the sessions ran in, those with at least
    /// this many sessions (see [`crate::local::detect_repos`]); none reads only `repos`.
    pub detect_repos: Option<NonZeroUsize>,
    /// Which commit of each repo the run reads.
    pub repo_ref: RepoRef,
    /// Where the person's own setup (`.claude/`) is read from.
    pub home: PathBuf,
    pub models: Models,
    /// Model calls in flight at once, per stage.
    pub jobs: NonZeroUsize,
    pub curator_max_turns: NonZeroUsize,
    pub curator_timeout_secs: NonZeroU64,
    /// The Curator model's context window in tokens, when OpenRouter lists it: the agent
    /// compacts its conversation before it runs out.
    pub curator_context_window: Option<NonZeroU64>,
    /// Claude Code, to run the Curator's turns itself on the person's subscription; none runs
    /// them in this process, each a call of the model.
    pub curator_agent: Option<CuratorAgent>,
    /// The people a repository change needs, in place of the production floor (at least 2).
    pub min_people: Option<NonZeroU32>,
    /// Where each stage's answers are kept as they come.
    pub artifacts: Artifacts,
    /// The decision model that triages pieces before the Miner and scores routed proposals;
    /// none asks no decision call, as before decisions.
    pub decisions: Option<Arc<DecisionClient>>,
    pub steering: Steering,
}

/// Claude Code (`claude -p`) running the Curator: it keeps a conversation and uses tools as it
/// was made to, where a subscription's single calls lose both.
#[derive(Clone, Debug)]
pub struct CuratorAgent {
    pub program: PathBuf,
    /// A folder of the app's own, each run in an empty folder made in it.
    pub workdir: PathBuf,
}

/// Steering for the Curator: hints on what to keep and where, never rules the sink checks.
#[derive(Clone, Debug, Default)]
pub struct Steering {
    /// Read by every scope.
    pub organization: Option<String>,
    /// The person's own: read only by their personal scope, as a repository scope's brief is
    /// shared with its team.
    pub personal: Option<String>,
}

impl Steering {
    /// `(org_instructions, personal_instructions)` of a repository scope (`repo` set) or the
    /// person's own.
    fn for_scope(&self, repo: Option<&CanonicalRepo>) -> (Option<String>, Option<String>) {
        let personal = match repo {
            Some(_) => None,
            None => self.personal.clone(),
        };
        (self.organization.clone(), personal)
    }
}

/// The cloud's `NOCTURNE_INSTRUCTIONS_MAX`: the longest steering read, in characters.
pub const INSTRUCTIONS_MAX: usize = 4_000;

/// Steering as given: trimmed, none when empty; `Err` with its length when longer than read.
pub fn instructions(text: &str) -> Result<Option<String>, usize> {
    let text = text.trim();
    match text.chars().count() {
        0 => Ok(None),
        n if n > INSTRUCTIONS_MAX => Err(n),
        _ => Ok(Some(text.to_owned())),
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error(transparent)]
    Input(#[from] InputError),
    #[error("grouping: {0}")]
    Machine(#[from] run::RunError),
    /// What the run machine failed the run with, as a person reads it.
    #[error("{0}")]
    Grouper(String),
    #[error("planning: {0}")]
    Plan(#[from] PlanError),
    #[error("cannot keep the run's results: {0}")]
    Store(#[from] StoreError),
    #[error("stopped")]
    Stopped,
}

/// Which session files a run reads: a skip list the embedding program keeps.
pub type SessionFilter = Arc<dyn Fn(&Path) -> bool + Send + Sync>;

/// What a caller adds to a run beyond `Config`: where its results are kept as each stage ends,
/// when to stop, the thresholds, and which session files to leave out.
#[derive(Clone, Default)]
pub struct Hooks {
    /// Written as each stage ends; the run folder is written either way.
    pub store: Option<RunStore>,
    /// Cancelled: the run stops at its next await and returns `Stopped`; what was stored stays.
    pub cancel: CancellationToken,
    /// The steps' thresholds; the pipeline's own when none.
    pub thresholds: Option<Thresholds>,
    /// Session files this keeps are read; all when none.
    pub sessions: Option<SessionFilter>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// Counts of the run, by stage.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Counts {
    pub session_files: usize,
    pub pieces: usize,
    /// Distinct sessions among the pieces: a session's continuations after compactions are one.
    pub sessions: usize,
    pub pieces_undated: usize,
    pub pieces_too_short: usize,
    /// Characters of the Miner prompts sent.
    pub miner_prompt_chars: usize,
    pub records: usize,
    pub skipped_private: usize,
    /// Of `skipped_private`, the pieces the triage found private before the Miner.
    #[serde(skip_serializing_if = "is_zero")]
    pub triaged_private: usize,
    /// Pieces the triage gave an empty record with no Miner call; counted in `records`.
    #[serde(skip_serializing_if = "is_zero")]
    pub triaged_low_signal: usize,
    pub miner_failures: usize,
    pub entries: usize,
    pub lanes: usize,
    /// One per lane.
    pub grouper_calls: usize,
    pub insights: usize,
    pub insights_problem: usize,
    pub insights_chore: usize,
    pub insights_load: usize,
    pub scopes: usize,
    pub scope_failures: usize,
    pub resolve_abstained: usize,
    pub proposals_routed: usize,
    pub proposals_rejected: usize,
    /// Distinct insights some scope skipped and none routed a proposal for.
    pub insights_skipped_by_curator: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct InsightSummary {
    pub id: String,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    pub weight: f64,
    /// Distinct sessions: the continuations of one session after a compaction are one.
    pub sessions: usize,
    /// Distinct pieces (a session's parts between compactions): what the weight counts.
    pub pieces: usize,
    pub days: usize,
    pub canonical_repo: Option<CanonicalRepo>,
    /// The Grouper's representative entries, verbatim.
    pub quotes: Vec<InsightQuote>,
}

#[derive(Debug, Serialize)]
pub struct ScopeOutcome {
    /// `repo:<host/owner/repo>` or `personal`.
    pub scope: String,
    pub insights: Vec<String>,
    /// Why the agent run ended without a result, if it did.
    pub failure: Option<String>,
    pub skipped: Vec<nocturne_curator_agent::ipc::Skipped>,
    #[serde(flatten)]
    pub log: ScopeLog,
    #[serde(skip)]
    pub receipts: Vec<Receipt>,
}

impl ScopeOutcome {
    /// The scope as the core decides how the run ends.
    pub fn end(&self) -> outcome::ScopeEnd {
        match &self.failure {
            None => outcome::ScopeEnd::Done,
            Some(why) if self.scope == scope_name(None) => {
                outcome::ScopeEnd::PersonalFailed { why: why.clone() }
            }
            Some(why) => outcome::ScopeEnd::RepoFailed {
                why: format!("{}: {why}", self.scope),
            },
        }
    }

    /// The scope as the core decides what is published of it.
    fn curated(&self) -> CuratedScope {
        CuratedScope {
            key: self.scope.clone(),
            insights: self.insights.iter().cloned().map(InsightId).collect(),
            receipts: self.receipts.clone(),
            pending: Vec::new(),
            outcome: Some(match &self.failure {
                Some(reason) => outcome::ScopeOutcome::Failed {
                    reason: reason.clone(),
                },
                None => outcome::ScopeOutcome::Done {
                    skipped: self.skipped.clone(),
                },
            }),
        }
    }
}

/// The run's decision calls, when it had a decision model.
#[derive(Debug, Serialize)]
pub struct DecisionSummary {
    pub provider: DecisionProvider,
    pub model: String,
    #[serde(flatten)]
    pub spend: DecisionSpend,
    pub proposals_scored: usize,
    /// Proposals whose score call failed: listed by their weight.
    pub proposals_unscored: usize,
}

#[derive(Debug, Serialize)]
pub struct RunResult {
    pub counts: Counts,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decisions: Option<DecisionSummary>,
    /// The commit each `--repo` was read at.
    pub repos: Vec<RepoPinned>,
    pub insights: Vec<InsightSummary>,
    pub scopes: Vec<ScopeOutcome>,
    /// The record entries runs went through so far, this one included: the run's row keeps
    /// them for the next run's Grouper.
    #[serde(skip)]
    pub seen: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct RepoPinned {
    pub repo: CanonicalRepo,
    /// The checkout it was read from: named, or found from the sessions.
    pub checkout: PathBuf,
    #[serde(flatten)]
    pub pin: Pin,
}

/// One mined piece: what the corpus and the sink need, the record if any.
struct Mined {
    key: PieceKey,
    day: Day,
    remote: String,
    canonical: Option<CanonicalRepo>,
    meta: PieceMeta,
    prompts: usize,
    outcome: PieceOutcome,
    /// What the review covers; none when the piece needed none.
    checkpoint: Option<MinerCheckpoint>,
    /// The stored record of a piece that did not change since its last review.
    unchanged: Option<String>,
    /// The piece's triage, when the run has a decision model and did not find it private.
    triage: Option<Triage>,
    /// The hash of each of its prompts, by position in the session.
    prompt_hashes: BTreeMap<u32, String>,
}

enum PieceOutcome {
    TooShort,
    Private,
    Failed,
    Record(Record),
}

impl From<MinerOutcome> for PieceOutcome {
    fn from(outcome: MinerOutcome) -> Self {
        match outcome {
            MinerOutcome::Record(record) => Self::Record(record),
            MinerOutcome::Skip(_) => Self::Private,
        }
    }
}

pub async fn run<L: Llm>(config: &Config, llm: Arc<Metered<L>>) -> Result<RunResult, RunError> {
    run_with(config, llm, Hooks::default()).await
}

/// `run`, writing to the hooks' store as each stage ends and stopping when they cancel.
pub async fn run_with<L: Llm>(
    config: &Config,
    llm: Arc<Metered<L>>,
    hooks: Hooks,
) -> Result<RunResult, RunError> {
    let cancel = hooks.cancel.clone();
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(RunError::Stopped),
        result = run_stages(config, llm, hooks) => result,
    }
}

async fn run_stages<L: Llm>(
    config: &Config,
    llm: Arc<Metered<L>>,
    hooks: Hooks,
) -> Result<RunResult, RunError> {
    let now = today();
    let thresholds = hooks.thresholds.unwrap_or_default();
    let mut writer = hooks.store.map(Writer::new);
    let (withdrawn, kept) = match &writer {
        Some(w) => (w.store().withdrawn_pieces()?, w.store().mined_pieces()?),
        None => (BTreeSet::new(), BTreeMap::new()),
    };
    let mut repos = RepoMap::open(&config.repos)?;
    let keep = |path: &Path| hooks.sessions.as_ref().is_none_or(|keep| keep(path));
    let mut set = read_sessions_where(&config.sessions, &repos, &keep)?;
    if let Some(min) = config.detect_repos {
        let found = detect_repos(&set.pieces, &repos, min.get());
        if !found.is_empty() {
            for path in &found {
                llm.note(&format!("found in the sessions: {}", path.display()));
            }
            let mut paths = config.repos.clone();
            paths.extend(found);
            repos = RepoMap::open(&paths)?;
            bind_pieces(&mut set.pieces, &repos);
        }
    }
    // Before any paid call: a checkout that cannot be cloned fails the run for free.
    let mut snapshots: BTreeMap<CanonicalRepo, Arc<Snapshot>> = BTreeMap::new();
    let mut pins = Vec::new();
    for local in repos.iter() {
        let snapshot = Snapshot::take(local, &config.repo_ref)?;
        llm.note(&format!(
            "{}: {} at {}",
            local.canonical.as_str(),
            snapshot.pin.reference,
            snapshot.pin.commit
        ));
        pins.push(RepoPinned {
            repo: local.canonical.clone(),
            checkout: local.path.clone(),
            pin: snapshot.pin.clone(),
        });
        snapshots.insert(local.canonical.clone(), Arc::new(snapshot));
    }
    // A deleted record's piece, or one the Miner found private, is never read again.
    set.pieces.retain(|p| !withdrawn.contains(&p.session.id));
    let mut counts = Counts {
        session_files: set.files,
        pieces: set.pieces.len(),
        sessions: set
            .pieces
            .iter()
            .map(|p| base_session(&p.session.id))
            .collect::<BTreeSet<_>>()
            .len(),
        pieces_undated: set.undated,
        ..Counts::default()
    };

    // Plan every piece first, so the size of the paid work is known before the first call.
    let mut mined = Vec::new();
    let mut prompts = Vec::new();
    // With a decision model, triage decides which short pieces are worth the Miner.
    let policy = match config.decisions {
        Some(_) => TriagePolicy::Active,
        None => TriagePolicy::Off,
    };
    for piece in &set.pieces {
        let before = kept.get(&piece.session.id);
        let last = before.and_then(|b| b.checkpoint.as_ref());
        let record = before.map(|b| b.record.clone()).unwrap_or_default();
        let mut unchanged = None;
        let (outcome, review) = match plan_review(&piece.session, &thresholds, last, policy) {
            MinerPlan::Fresh { part, checkpoint } => {
                (PieceOutcome::Failed, Some((part, checkpoint, false)))
            }
            MinerPlan::Continue { part, checkpoint } => {
                (PieceOutcome::Failed, Some((part, checkpoint, true)))
            }
            MinerPlan::TooShort => (PieceOutcome::TooShort, None),
            MinerPlan::UpToDate => {
                unchanged = before.map(|b| b.record_id.clone());
                (PieceOutcome::Record(record.clone()), None)
            }
        };
        let checkpoint = review.map(|(part, checkpoint, continues)| {
            let prev = continues.then_some(&record);
            prompts.push(MinerJob {
                index: mined.len(),
                piece: piece.session.id.clone(),
                prompt: miner_prompt(&piece.session, part, prev),
                rendered: (prev.filter(|_| config.decisions.is_some()))
                    .map(|_| miner_prompt(&piece.session, part, None).user),
                labels: PromptLabels::of(&piece.session, part),
                before: record,
                continues,
            });
            checkpoint
        });
        let first = piece.session.first_prompt;
        mined.push(Mined {
            key: PieceKey(piece.session.id.clone()),
            day: piece.day,
            remote: piece.remote.clone(),
            canonical: piece.canonical.clone(),
            prompts: piece.session.prompts,
            outcome,
            checkpoint,
            unchanged,
            triage: None,
            prompt_hashes: (first as u32..)
                .zip(piece.meta.prompt_hashes.iter().cloned())
                .collect(),
            meta: piece.meta.clone(),
        });
    }
    counts.pieces_too_short = (mined.iter())
        .filter(|m| matches!(m.outcome, PieceOutcome::TooShort))
        .count();
    if let Some(client) = &config.decisions {
        prompts = triage_all(&llm, config, client, prompts, &mut mined, &mut counts).await;
    }
    counts.miner_prompt_chars = prompts
        .iter()
        .map(|job| job.prompt.system.len() + job.prompt.user.len())
        .sum();
    llm.note(&format!(
        "{} session files, {} pieces, {} to mine ({} prompt chars)",
        counts.session_files,
        counts.pieces,
        prompts.len(),
        counts.miner_prompt_chars
    ));

    // What the triage settled (a low-signal piece's empty record, a private piece's
    // withdrawal) is stored now: those pieces are not mined.
    if let Some(w) = &mut writer {
        let to_mine: BTreeSet<usize> = prompts.iter().map(|job| job.index).collect();
        for (i, m) in mined.iter().enumerate() {
            if !to_mine.contains(&i) {
                store_record(w, i, m)?;
            }
        }
    }
    llm.begin(Stage::Miner, "pieces", prompts.len());
    // Each record is stored as its piece is mined, so the page shows the problems as they come.
    let mut mining = mine(&llm, config, prompts);
    while let Some(done) = mining.join_next().await {
        let (i, outcome) = match done {
            Ok(done) => done,
            Err(e) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
            Err(_) => continue,
        };
        mined[i].outcome = outcome;
        if let Some(w) = &mut writer {
            store_record(w, i, &mined[i])?;
        }
    }
    if let Some(w) = &writer {
        // What the person deleted meanwhile goes no further, mined again or not.
        let withdrawn = w.store().withdrawn_pieces()?;
        for m in mined.iter_mut().filter(|m| withdrawn.contains(&m.key.0)) {
            m.outcome = PieceOutcome::Private;
        }
    }
    for m in &mined {
        match &m.outcome {
            PieceOutcome::Record(_) => counts.records += 1,
            PieceOutcome::Private => counts.skipped_private += 1,
            PieceOutcome::Failed => counts.miner_failures += 1,
            PieceOutcome::TooShort => {}
        }
    }
    if config.decisions.is_some() {
        write_triage(&config.artifacts, &mined);
    }

    // The run's own records as the Grouper reads them, under their stored ids.
    let mut sampled = Vec::new();
    for (i, m) in mined.iter().enumerate() {
        let PieceOutcome::Record(record) = &m.outcome else {
            continue;
        };
        let stored = writer.as_ref().and_then(|w| w.record_id(i));
        let id = (m.unchanged.as_deref().or(stored)).map_or_else(|| format!("s{i}"), str::to_owned);
        sampled.push(RecordRow {
            id,
            user_id: OWNER.to_owned(),
            session_id: m.key.0.clone(),
            repo: m.remote.clone(),
            day: m.day.to_string(),
            tasks: record
                .tasks
                .iter()
                .map(|t| EntryRow {
                    id: t.id.clone(),
                    did: Some(t.did.clone()),
                    steps: Some(t.steps.clone()),
                    skill: Some(t.skill.clone()),
                    prompt_hashes: Some(hashes_of(&m.prompt_hashes, &t.prompts)),
                    ..EntryRow::default()
                })
                .collect(),
            problems: record
                .problems
                .iter()
                .map(|p| EntryRow {
                    id: p.id.clone(),
                    what: Some(p.what.clone()),
                    quote: Some(p.quote.clone()),
                    needed: Some(p.needed.clone()),
                    skill: Some(p.skill.clone()),
                    prompt_hashes: Some(hashes_of(&m.prompt_hashes, &p.prompts)),
                    ..EntryRow::default()
                })
                .collect(),
            version: String::new(),
        });
    }
    let session = run::Session {
        id_seed: new_id(),
        now: now.to_string(),
        thresholds,
    };
    let store = writer.as_ref().map(|w| Arc::clone(w.store()));
    let Grouped {
        base,
        insights: grouped,
        seen,
    } = group(
        &llm,
        config,
        session,
        sampled,
        store.as_deref(),
        &mut counts,
    )
    .await?;
    counts.entries = base.entries.len();
    if let Some(w) = &mut writer {
        w.insights(&base.refs, &grouped)?;
    }

    let since = now.minus(config.sessions.window_days);
    let corpus = mined.iter().map(|m| CorpusPiece {
        user_id: OWNER.to_owned(),
        piece_key: m.key.0.clone(),
        day: m.day,
        canonical_repo: m.canonical.clone(),
        skipped: !matches!(m.outcome, PieceOutcome::Record(_)),
        friction: m.meta.friction,
        skills: match &m.outcome {
            PieceOutcome::Record(record) => record.skills(),
            _ => Vec::new(),
        },
        problems: match &m.outcome {
            PieceOutcome::Record(record) => record.problems.len() as u32,
            _ => 0,
        },
        blamed: match &m.outcome {
            PieceOutcome::Record(record) => record.blamed(),
            _ => Vec::new(),
        },
        loads: Some(nocturne_core::PieceLoads {
            used: match &m.outcome {
                PieceOutcome::Record(record) => record.used.clone(),
                _ => None,
            },
            ..m.meta.loads.clone()
        }),
    });
    // The plan keeps the first of a piece: as this run read it, else, also when it failed this
    // time, by the record an earlier run made of it.
    let (mut corpus, failed): (Vec<_>, Vec<_>) = corpus.partition(|piece| !piece.skipped);
    let mut labels = Vec::new();
    let mut landed = Vec::new();
    if let Some(store) = &store {
        corpus.extend(store.corpus_window(since)?);
        labels = store.bad_labels()?;
        landed = store.landed()?;
    }
    corpus.extend(failed);
    let mut facts = RunFacts {
        evidence: base.evidence,
        refs: base.refs,
        entries: base.entries,
        insights: grouped,
    };
    let floor = match config.min_people {
        Some(people) => TeamFloor::local(people),
        None => TeamFloor::hosted(u32::try_from(thresholds.team_people).unwrap_or(u32::MAX)),
    };
    let guidance: BTreeMap<CanonicalRepo, Guidance> = (snapshots.iter())
        .map(|(repo, snapshot)| {
            let found = guidance(&GuidanceRequest {
                repo: repo.clone(),
                index: snapshot.checkout.index.clone(),
                corpus: corpus.clone(),
            });
            (repo.clone(), found)
        })
        .collect();
    let known: BTreeSet<InsightId> = match &store {
        Some(store) => (store.grouper_history()?.stored.into_iter())
            .map(|i| i.id)
            .collect(),
        None => BTreeSet::new(),
    };
    let loads: Vec<_> = (guidance.iter())
        .flat_map(|(repo, g)| {
            let request = LoadRequest {
                org: OrgId("local".into()),
                repo: repo.clone(),
                idle: g.idle.clone(),
                entries: facts.entries.clone(),
                known: known.clone(),
            };
            load_insights(&request, floor)
        })
        .collect();
    if let Some(w) = &writer {
        w.insights(&facts.refs, &loads)?;
    }
    facts.insights.extend(loads);
    let request = PlanRequest {
        org: OrgId("local".into()),
        run_day: now,
        window: Window {
            days: config.sessions.window_days,
        },
        run: facts.clone(),
        corpus,
        labels,
        readable: Some(snapshots.keys().cloned().collect()),
    };
    let planned = plan(request, floor)?;

    let insights = summaries(&facts, since, &planned.weights);
    counts.insights = insights.len();
    for i in &insights {
        match i.kind {
            InsightKind::Problem => counts.insights_problem += 1,
            InsightKind::Chore => counts.insights_chore += 1,
            InsightKind::Load => counts.insights_load += 1,
        }
    }
    config.artifacts.write("insights.json", &insights);

    let mut personal = personal_setup(&config.home);
    let worked = planned.worked.get(OWNER).cloned().unwrap_or_default();
    personal.inventory.repo_skills = repo_skill_names(&repos, &worked);
    let curation = Curation {
        llm: &llm,
        config,
        facts: &facts,
        cited: facts
            .insights
            .iter()
            .map(|i| CitedInsight {
                id: i.id.clone(),
                kind: i.kind,
                what: i.what.clone(),
                description: i.description.clone(),
            })
            .collect(),
        since,
        snapshots: &snapshots,
        guidance: &guidance,
        policy: LocalPolicy::find(&config.home).map(Arc::new),
        personal: &personal,
        floor,
        writer: writer.as_ref(),
        landed: &landed,
    };
    llm.begin(Stage::Curator, "scopes", planned.scopes.len());
    let mut outcomes = Vec::new();
    for scope in planned.scopes {
        let outcome = curation.scope(scope, &outcomes).await?;
        outcomes.push(outcome);
    }

    counts.scopes = outcomes.len();
    for o in &outcomes {
        counts.scope_failures += usize::from(o.failure.is_some());
        counts.resolve_abstained += o.log.abstained.len();
        counts.proposals_routed += o.log.routed.len();
        counts.proposals_rejected += o.log.rejected.len();
        let routed = |id| (o.log.routed.iter()).any(|p| p.routed.insight_ids.contains(id));
        let skipped = o.skipped.iter().filter(|s| !routed(&s.insight_id));
        counts.insights_skipped_by_curator += skipped.count();
    }
    let decisions = config.decisions.as_ref().map(|client| {
        write_scores(&config.artifacts, &outcomes);
        let routed = outcomes.iter().flat_map(|o| &o.log.routed);
        let scored = routed
            .clone()
            .filter(|p| p.decision_score.is_some())
            .count();
        DecisionSummary {
            provider: client.provider(),
            model: client.model().to_owned(),
            spend: client.spend(),
            proposals_scored: scored,
            proposals_unscored: routed.count() - scored,
        }
    });
    Ok(RunResult {
        counts,
        decisions,
        repos: pins,
        insights,
        scopes: outcomes,
        seen,
    })
}

/// Each insight with evidence in the window, as the report lists it.
fn summaries(
    facts: &RunFacts,
    since: Day,
    weights: &BTreeMap<InsightId, (Weight, TokenBudget)>,
) -> Vec<InsightSummary> {
    let windowed = facts.window_insights(since);
    let index = facts.evidence(&windowed.iter().collect::<Vec<_>>()).index;
    windowed
        .iter()
        .filter_map(|i| {
            let counted = index.iter().find(|f| f.insight_id == i.insight.id)?;
            let weighed = weights.get(&i.insight.id);
            Some(InsightSummary {
                id: i.insight.id.0.clone(),
                kind: i.insight.kind,
                what: i.insight.what.clone(),
                description: i.insight.description.clone(),
                weight: weighed.map_or(0.0, |(weight, _)| weight.value()),
                sessions: counted.sessions,
                pieces: counted.pieces,
                days: counted.days,
                canonical_repo: i.repo.clone(),
                quotes: i.quotes().cloned().collect(),
            })
        })
        .collect()
}

/// Stores the mined piece `index`: its record, or its withdrawal when it was private.
fn store_record(w: &mut Writer, index: usize, m: &Mined) -> Result<(), StoreError> {
    match (&m.outcome, &m.checkpoint) {
        (PieceOutcome::Record(record), Some(checkpoint)) => w.record(&MinedRecord {
            index,
            key: &m.key.0,
            record,
            remote: &m.remote,
            canonical: m.canonical.as_ref().map(CanonicalRepo::as_str),
            checkpoint,
            day: m.day.to_string(),
            meta: &m.meta,
            prompts_reviewed: m.prompts,
            triage: m.triage.as_ref(),
            prompt_hashes: &m.prompt_hashes,
        }),
        (PieceOutcome::Private, _) => w.withdraw(&m.key.0, Some("skipped")),
        // A record the piece had no longer holds.
        (PieceOutcome::TooShort, _) => w.withdraw(&m.key.0, None),
        _ => Ok(()),
    }
}

/// What every scope's curation shares.
struct Curation<'a, L> {
    llm: &'a Arc<Metered<L>>,
    config: &'a Config,
    facts: &'a RunFacts,
    /// The run's insights, as a review score reads those a proposal cites.
    cited: Arc<[CitedInsight]>,
    /// The first day of the run's window.
    since: Day,
    snapshots: &'a BTreeMap<CanonicalRepo, Arc<Snapshot>>,
    guidance: &'a BTreeMap<CanonicalRepo, Guidance>,
    policy: Option<Arc<LocalPolicy>>,
    personal: &'a PersonalSetup,
    floor: TeamFloor,
    writer: Option<&'a Writer>,
    /// The proposals the person applied, read once for the run.
    landed: &'a [LandedApply],
}

impl<L: Llm> Curation<'_, L> {
    /// Curates a planned scope; `earlier` are the run's scopes so far.
    async fn scope(
        &self,
        plan: ScopePlan,
        earlier: &[ScopeOutcome],
    ) -> Result<ScopeOutcome, StoreError> {
        let repo = plan.repo.clone();
        let (count, name) = (plan.insights.len(), scope_name(repo.as_ref()));
        self.llm
            .note(&format!("curating {count} insights for {name}"));
        let trajectory = match self.writer {
            Some(w) => Some(Trajectory {
                id: w.store().open_trajectory(w.run_id(), &plan.key)?,
                writer: w,
            }),
            None => None,
        };
        let mut outcome = self.curate(plan, earlier, trajectory.as_ref()).await;
        // Scored before the proposals are kept, so each keeps its score.
        if let Some(client) = &self.config.decisions {
            score_proposals(client, &mut outcome.log.routed, &self.cited).await;
        }
        if let Some(t) = &trajectory {
            let curated = outcome.curated();
            let scores = curated
                .routed()
                .zip(&outcome.log.routed)
                .filter_map(|((key, _), p)| Some((key, p.decision_score.clone()?)))
                .collect();
            let store = t.writer.store();
            let mut changes = Vec::new();
            for decision in decisions(self.facts, &curated, &scores) {
                match decision {
                    Decision::Change(change) => changes.push(*change),
                    Decision::NoChange {
                        insight_id,
                        reason,
                        category,
                    } => {
                        let category = category.map(|c| name_of(&c));
                        store.set_no_change(&insight_id.0, &NoChange { reason, category })?;
                    }
                    // The agent is told of no open proposal here, so it decides on none.
                    Decision::Withdraw { .. } | Decision::Stand { .. } => {}
                }
            }
            store.put_proposals(t.writer.run_id(), &changes)?;
            let ended = match &outcome.failure {
                Some(reason) => json!({"kind": "failed", "reason": reason}),
                None => json!({"kind": "done", "skipped": outcome.skipped}),
            };
            store.close_trajectory(&t.id, &ended)?;
        }
        self.llm.advance();
        Ok(outcome)
    }
}

fn scope_name(repo: Option<&CanonicalRepo>) -> String {
    repo.map_or_else(|| "personal".to_owned(), |r| format!("repo:{}", r.as_str()))
}

/// Triages each piece the Miner would review, `config.jobs` at a time. The jobs left for the
/// Miner.
async fn triage_all<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    client: &Arc<DecisionClient>,
    jobs: Vec<MinerJob>,
    mined: &mut [Mined],
    counts: &mut Counts,
) -> Vec<MinerJob> {
    let gate = Arc::new(Semaphore::new(config.jobs.get()));
    let mut tasks = JoinSet::new();
    for job in jobs {
        let (gate, client) = (Arc::clone(&gate), Arc::clone(client));
        tasks.spawn(async move {
            let _permit = gate
                .acquire_owned()
                .await
                .expect("the gate is never closed");
            let rendered = job.rendered.as_ref().unwrap_or(&job.prompt.user);
            // An empty record would erase the findings of the one it replaces.
            let empty = job.before.is_empty().then_some(job.before.next_ids);
            let triage = triage_piece(&client, rendered, empty).await;
            (job, triage)
        });
    }
    let mut triaged = tasks.join_all().await;
    triaged.sort_by_key(|(job, _)| job.index);
    let mut left = Vec::new();
    let (mut private, mut low_signal) = (0, 0);
    for (job, triage) in triaged {
        let m = &mut mined[job.index];
        match triage {
            PieceTriage::Settled { outcome, triage } => {
                match outcome {
                    MinerOutcome::Skip(_) => private += 1,
                    MinerOutcome::Record(_) => low_signal += 1,
                }
                m.outcome = outcome.into();
                m.triage = triage;
            }
            PieceTriage::Mine { triage, .. } => {
                m.triage = Some(triage);
                left.push(job);
            }
        }
    }
    counts.triaged_private = private;
    counts.triaged_low_signal = low_signal;
    llm.note(&format!(
        "triage: {private} private, {low_signal} low signal, {} to mine",
        left.len()
    ));
    left
}

/// One routed proposal's review score as `decision_scores.json` keeps it.
#[derive(Serialize)]
struct ScoreArtifact<'a> {
    scope: &'a str,
    /// Its place in routing order, which breaks the review order's last tie.
    position: usize,
    destination: String,
    fingerprint: &'a str,
    weight: f64,
    /// None when its call failed.
    decision_score: Option<&'a DecisionScore>,
    /// Why its call failed; absent when it was scored or never asked.
    #[serde(skip_serializing_if = "Option::is_none")]
    decision_failure: Option<&'a UnansweredCall>,
}

fn write_scores(artifacts: &Artifacts, outcomes: &[ScopeOutcome]) {
    let scores: Vec<ScoreArtifact<'_>> = outcomes
        .iter()
        .flat_map(|o| o.log.routed.iter().map(move |p| (o.scope.as_str(), p)))
        .enumerate()
        .map(|(position, (scope, p))| ScoreArtifact {
            scope,
            position,
            destination: p.routed.destination.to_string(),
            fingerprint: &p.routed.fingerprint.0,
            weight: p.routed.weight.value(),
            decision_score: p.decision_score.as_ref(),
            decision_failure: p.decision_failure.as_ref(),
        })
        .collect();
    artifacts.write("decision_scores.json", &scores);
}

/// One piece's triage as `triage.json` keeps it.
#[derive(Serialize)]
struct TriageArtifact<'a> {
    piece: &'a str,
    triage: &'a Triage,
}

/// The triage of every piece a run kept; none of a piece found private, by the triage or the
/// Miner, whose content the run let go.
fn write_triage(artifacts: &Artifacts, mined: &[Mined]) {
    let kept: Vec<TriageArtifact<'_>> = mined
        .iter()
        .filter(|m| !matches!(m.outcome, PieceOutcome::Private))
        .filter_map(|m| {
            Some(TriageArtifact {
                piece: &m.key.0,
                triage: m.triage.as_ref()?,
            })
        })
        .collect();
    artifacts.write("triage.json", &kept);
}

struct MinerJob {
    index: usize,
    piece: String,
    prompt: Prompt,
    /// What triage reads of a part the Miner goes on to: the prompt without its record.
    rendered: Option<String>,
    labels: PromptLabels,
    /// The piece's last record; empty when it had none.
    before: Record,
    /// Whether the review goes on from it, or is a fresh one.
    continues: bool,
}

/// One piece's Miner answers as `miner/<index>.json` keeps them.
#[derive(Serialize)]
struct MinerArtifact<'a> {
    piece: &'a str,
    answers: &'a [String],
    errors: &'a [String],
    outcome: &'static str,
    record: Option<&'a Record>,
}

/// The Miner's calls, each piece's outcome as it ends.
fn mine<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    jobs: Vec<MinerJob>,
) -> JoinSet<(usize, PieceOutcome)> {
    let gate = Arc::new(Semaphore::new(config.jobs.get()));
    let mut tasks = JoinSet::new();
    for job in jobs {
        let (llm, gate, model, artifacts) = (
            Arc::clone(llm),
            Arc::clone(&gate),
            config.models.miner.clone(),
            config.artifacts.clone(),
        );
        tasks.spawn(async move {
            let _permit = gate
                .acquire_owned()
                .await
                .expect("the gate is never closed");
            let (mut answers, mut errors) = (Vec::new(), Vec::new());
            // A transport failure was retried below.
            let outcome = loop {
                let request = ChatRequest::prompt(&model, job.prompt.clone());
                let reply = match llm.chat(Stage::Miner, request).await {
                    Ok(reply) => reply,
                    Err(e) => {
                        errors.push(e.to_string());
                        break PieceOutcome::Failed;
                    }
                };
                answers.push(reply.content);
                let (asked, answer) = (answers.len() as u32, &answers[answers.len() - 1]);
                let (before, floor) = (&job.before, job.before.next_ids);
                let prev = job.continues.then_some(before);
                match miner_answer(asked, answer, prev, floor, job.labels) {
                    Ok(MinerAnswer::Settled(MinerOutcome::Record(record))) => {
                        break PieceOutcome::Record(record.replacing(before));
                    }
                    Ok(MinerAnswer::Settled(skipped)) => break skipped.into(),
                    Ok(MinerAnswer::AskAgain) => {}
                    Err(e) => {
                        errors.push(e.to_string());
                        break PieceOutcome::Failed;
                    }
                }
            };
            let (name, record) = match &outcome {
                PieceOutcome::Record(record) => ("record", Some(record)),
                PieceOutcome::Private => ("private", None),
                PieceOutcome::Failed => ("failed", None),
                PieceOutcome::TooShort => ("too_short", None),
            };
            artifacts.write(
                &format!("miner/{:04}.json", job.index),
                &MinerArtifact {
                    piece: &job.piece,
                    answers: &answers,
                    errors: &errors,
                    outcome: name,
                    record,
                },
            );
            llm.advance();
            (job.index, outcome)
        });
    }
    tasks
}

/// What the Grouper's stage leaves: the run's entries, every active insight, and what the run
/// keeps as seen when it finishes.
struct Grouped {
    base: run::Base,
    insights: Vec<RunInsight>,
    seen: Vec<String>,
}

/// The Grouper's stage, as the core's run machine (`nocturne_core::run`) steps it: from the
/// run's records and what `store` keeps of earlier runs, to the insights the Curator starts
/// from. The run keeps its state in memory: a checkpoint saves nothing.
async fn group<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    session: run::Session,
    sampled: Vec<RecordRow>,
    store: Option<&dyn Store>,
    counts: &mut Counts,
) -> Result<Grouped, RunError> {
    let history = store
        .map(|s| s.grouper_history())
        .transpose()?
        .unwrap_or_default();
    let prior = history.seen.clone();
    let mut step = advance(
        None,
        Memo::default(),
        Event::Start(run::Start {
            session,
            stored: history.stored,
            sampled,
            places: history.places,
            seen: history.seen,
            notices: Vec::new(),
        }),
    )?;
    let gate = Arc::new(Semaphore::new(config.jobs.get()));
    let mut calls = JoinSet::new();
    loop {
        let mut next = None;
        for command in std::mem::take(&mut step.commands) {
            match command {
                Command::Checkpoint => {}
                Command::Fail { message } => return Err(RunError::Grouper(message)),
                Command::Embed { items } => {
                    let mut values = Vec::new();
                    let items = items
                        .into_iter()
                        .filter_map(|item| {
                            let vector = hashed_words(&item.text)?;
                            values.extend(vector.iter().map(|v| *v as f32));
                            Some(EmbeddedItem {
                                id: item.id,
                                len: vector.len() as u32,
                            })
                        })
                        .collect();
                    next = Some(Event::Embedded { items, values });
                }
                Command::Load { records } => {
                    let records = store.map(|s| s.run_records(&records)).transpose()?;
                    next = Some(Event::Loaded {
                        records: records.unwrap_or_default(),
                    });
                }
                Command::Ask { call, .. } => {
                    if calls.is_empty()
                        && counts.grouper_calls == 0
                        && let Some(Run::Grouper { lanes, .. }) = &step.run
                    {
                        counts.lanes = lanes.len();
                        llm.begin(Stage::Grouper, "calls", lanes.len());
                    }
                    counts.grouper_calls += 1;
                    let (llm, gate) = (Arc::clone(llm), Arc::clone(&gate));
                    let model = config.models.grouper.clone();
                    calls.spawn(async move {
                        let _permit = gate.acquire_owned().await;
                        let request = ChatRequest::prompt(&model, call.prompt);
                        (call.id, llm.chat(Stage::Grouper, request).await)
                    });
                }
            }
        }
        let event = match next {
            Some(event) => event,
            None => match calls.join_next().await {
                None => break,
                Some(Err(e)) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
                Some(Err(_)) => return Err(RunError::Stopped),
                Some(Ok((call, reply))) => {
                    llm.advance();
                    let file = format!("grouper/{}.json", slug(&call));
                    match reply {
                        Ok(reply) => {
                            config
                                .artifacts
                                .write(&file, &json!({ "call": call, "answer": reply.content }));
                            Event::Answered {
                                call,
                                text: reply.content,
                                finish_reason: reply.finish_reason,
                            }
                        }
                        Err(e) => {
                            let message = e.to_string();
                            config
                                .artifacts
                                .write(&file, &json!({ "call": call, "error": message }));
                            Event::AskFailed { call, message }
                        }
                    }
                }
            },
        };
        step = advance(step.run, step.memo, event)?;
    }
    match step.run {
        Some(Run::Curator { base, insights, .. }) => Ok(Grouped {
            seen: run::seen_after(
                prior,
                base.sampled.iter().filter_map(|id| base.refs.get(id)),
            ),
            base,
            insights,
        }),
        _ => Err(RunError::Grouper(
            "the Grouper's stage ended before the Curator's".to_owned(),
        )),
    }
}

/// Dimensions of `hashed_words`.
const HASHED_DIMENSIONS: usize = 256;

/// A local embedding with no model: the counts of the text's lowercase words, hashed into
/// `HASHED_DIMENSIONS` buckets. Entries that share their words land close together; `None` for
/// a text with no word.
fn hashed_words(text: &str) -> Option<Vec<f64>> {
    let mut vector = vec![0.0; HASHED_DIMENSIONS];
    let words = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() > 2)
        .map(str::to_lowercase);
    let mut any = false;
    for word in words {
        // FNV-1a: stable across runs and platforms.
        let hash = word.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        });
        vector[(hash % HASHED_DIMENSIONS as u64) as usize] += 1.0;
        any = true;
    }
    any.then_some(vector)
}

/// A scope's stored trajectory, which its turns are written to as they come.
pub(crate) struct Trajectory<'a> {
    pub id: String,
    pub writer: &'a Writer,
}

impl<L: Llm> Curation<'_, L> {
    async fn curate(
        &self,
        plan: ScopePlan,
        earlier: &[ScopeOutcome],
        trajectory: Option<&Trajectory<'_>>,
    ) -> ScopeOutcome {
        let Self {
            llm,
            config,
            personal,
            ..
        } = self;
        let ScopePlan {
            repo,
            owner,
            mut context,
            owners,
            repos,
            input,
            rejected,
            ..
        } = plan;
        let repo = repo.as_ref();
        let ids: Vec<String> = input
            .insights
            .iter()
            .map(|b| b.facts.insight_id.0.clone())
            .collect();
        let insights: Vec<InsightBrief> = (input.insights.iter())
            .map(|b| serde_json::from_value(json!(b)).expect("the agent reads the core's briefs"))
            .collect();
        let ScopeEvidence {
            mut files,
            mut texts,
        } = self.facts.scope_evidence(self.since, input.insights);
        for (piece, cited) in &mut context.citations {
            cited.evidence = texts.remove(piece).unwrap_or_default();
        }
        if let Some(guidance) = repo.and_then(|r| self.guidance.get(r)) {
            context.rule_loads = Some(guidance.rules.clone());
            files.push(guidance.file.clone());
        }
        // The policy is the team's: a person's own scope cannot propose rules for it.
        let policy = repo.and(self.policy.as_ref());
        files.extend(policy.iter().flat_map(|p| p.files()));
        let owners: Vec<OwnerId> = owners.into_iter().map(OwnerId).collect();
        if !owners.is_empty() {
            context.frozen = personal.frozen.clone();
        }
        context.personal = (owners.iter())
            .map(|o| (o.clone(), personal.inventory.clone()))
            .collect();
        let rejected: Vec<_> = rejected.iter().map(|r| json!(r.wire)).collect();
        let merged = merged_proposals(self.landed, repo);
        // Only a person's own brief names the repository skills they have.
        let repo_skill_names: Vec<String> = match owner {
            Some(_) => personal.inventory.repo_skills.iter().cloned().collect(),
            None => Vec::new(),
        };
        // What the repositories' scopes proposed, told to the person's own.
        let run_proposals = owner.as_ref().map_or_else(Vec::new, |owner| {
            let changes = earlier
                .iter()
                .flat_map(|o| o.curated().changes(self.facts, &BTreeMap::new()));
            run_proposals(&changes.map(Into::into).collect::<Vec<_>>(), owner, &repos)
        });
        let snapshot = repo.and_then(|r| self.snapshots.get(r)).cloned();
        let host = Arc::new(Mutex::new(ScopeHost::new(
            ToolScope {
                context,
                checkout: snapshot.as_ref().map(|s| s.checkout.clone()),
                owner: owner.map(OwnerId),
                modified: (owners.into_iter())
                    .map(|o| (o, personal.modified.clone()))
                    .collect(),
            },
            self.floor,
            snapshot.clone(),
            trajectory.map(|t| Arc::clone(t.writer.store())),
            policy.cloned(),
            earlier.iter().map(|o| o.receipts.clone()).collect(),
        )));
        let dir = format!("curator/{}", slug(&scope_name(repo)));
        config.artifacts.write(
            &format!("{dir}/input.json"),
            &json!({
                "scope": scope_name(repo),
                "corpus_stats": input.corpus_stats,
                "budgets": input.budgets,
                "insights": insights,
                "rejected_feedback": rejected,
                "dismissed_insight_keys": input.dismissed_insight_keys,
                "merged_proposals": merged,
                "run_proposals": run_proposals,
                "repo_skill_names": repo_skill_names,
                "context_window_tokens": config.curator_context_window,
            }),
        );
        let finish = |failure: Option<String>, skipped| {
            let mut host = host.lock().unwrap_or_else(|p| p.into_inner());
            let outcome = ScopeOutcome {
                scope: scope_name(repo),
                insights: ids.clone(),
                failure,
                skipped,
                log: std::mem::take(&mut host.log),
                receipts: host.take_receipts(),
            };
            config
                .artifacts
                .write(&format!("{dir}/outcome.json"), &outcome);
            outcome
        };

        let evidence_dir = match write_evidence(config.artifacts.root(), &dir, &files) {
            Ok(evidence_dir) => evidence_dir,
            Err(e) => {
                return finish(
                    Some(format!("cannot write the evidence files: {e}")),
                    Vec::new(),
                );
            }
        };

        // macOS caps socket paths near 104 bytes: a short dir of its own, not under --out.
        let socket_dir = match tempfile::Builder::new().prefix("dl-").tempdir() {
            Ok(dir) => dir,
            Err(e) => return finish(Some(format!("cannot make the socket dir: {e}")), Vec::new()),
        };
        let socket = socket_dir.path().join("relay.sock");
        let listener = match tokio::net::UnixListener::bind(&socket) {
            Ok(listener) => listener,
            Err(e) => {
                return finish(
                    Some(format!("cannot bind the relay socket: {e}")),
                    Vec::new(),
                );
            }
        };
        let token = match random_token() {
            Ok(token) => token,
            Err(e) => return finish(Some(e), Vec::new()),
        };
        let relay = Arc::new(Relay {
            llm: Arc::clone(llm),
            model: config.models.curator.clone(),
            token: token.clone(),
            host: Arc::clone(&host),
            log: crate::host::TurnLog::new(config.artifacts.clone(), dir.clone())
                .storing(trajectory.map(|t| (Arc::clone(t.writer.store()), t.id.clone()))),
        });
        // Stopped with the scope, also when a stopped run drops this future.
        let server = AbortOnDrop(tokio::spawn(Arc::clone(&relay).serve(listener)));

        let scope = repo.map_or(AgentScope::Personal, |_| AgentScope::Repo);
        let (org_instructions, personal_instructions) = config.steering.for_scope(repo);
        let into_object = |v: serde_json::Value| match v {
            serde_json::Value::Object(o) => o,
            _ => JsonObject::new(),
        };
        let input = CuratorInput {
            socket_path: socket,
            token,
            canonical_repo: repo.map(|r| r.as_str().to_owned()),
            commit_sha: snapshot.as_ref().map(|s| s.checkout.commit.clone()),
            repo_root: snapshot.as_ref().map(|s| s.root.clone()),
            corpus_stats: into_object(json!(input.corpus_stats)),
            insights,
            budgets: into_object(json!(input.budgets)),
            rejected_feedback: rejected,
            dismissed_insight_keys: input.dismissed_insight_keys,
            merged_proposals: merged,
            run_proposals,
            pending_proposals: Vec::new(),
            repo_skill_names,
            org_instructions,
            personal_instructions,
            system_prompt: curator_agent_system_prompt(scope),
            model: config.models.curator.clone(),
            max_turns: config.curator_max_turns,
            timeout_secs: config.curator_timeout_secs,
            context_window_tokens: config.curator_context_window,
            evidence_dir: Some(evidence_dir),
        };
        let result = match &config.curator_agent {
            // Claude Code runs the turns, and calls the same tools over MCP.
            Some(agent) => {
                let agent = nocturne_curator_agent::claude::ClaudeAgent {
                    program: agent.program.clone(),
                    workdir: agent.workdir.clone(),
                    observer: Some(Arc::new(crate::host::AgentCalls::new(Arc::clone(&relay)))),
                };
                nocturne_curator_agent::claude::run_with_claude(input, agent).await
            }
            // The agent runs in this process: the binary's main only adds the stdin/stdout shell.
            None => nocturne_curator_agent::run(input).await,
        };
        drop(server);
        match result {
            Ok(output) => finish(None, output.skipped),
            Err(e) => finish(Some(e.to_string()), Vec::new()),
        }
    }
}

/// Writes a scope's evidence files under `<run>/<scope dir>/evidence/`, kept with the run, and
/// returns that folder's absolute path: the agent takes no relative one, and `--out` may be.
fn write_evidence(
    root: &std::path::Path,
    dir: &str,
    files: &[EvidenceFile],
) -> std::io::Result<PathBuf> {
    let evidence_dir = root.join(dir).join("evidence");
    std::fs::create_dir_all(&evidence_dir)?;
    for file in files {
        write_atomic(&evidence_dir.join(&file.path), file.text.as_bytes())?;
    }
    evidence_dir.canonicalize()
}

/// A task that stops when its handle is dropped.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn random_token() -> Result<BearerToken, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness for the relay token: {e}"))?;
    Ok(BearerToken::new(
        bytes.iter().map(|b| format!("{b:02x}")).collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repository_scope_never_reads_the_persons_own_steering() {
        let steering = Steering {
            organization: Some("org".into()),
            personal: Some("mine".into()),
        };
        let repo = nocturne_core::canonical_repo("git@github.com:acme/demo.git").unwrap();
        assert_eq!(steering.for_scope(Some(&repo)), (Some("org".into()), None));
        assert_eq!(
            steering.for_scope(None),
            (Some("org".into()), Some("mine".into()))
        );
    }

    #[test]
    fn the_core_and_the_agent_agree_on_the_evidence_root() {
        assert_eq!(
            nocturne_core::evidence::EVIDENCE_ROOT,
            nocturne_curator_agent::ipc::EVIDENCE_ROOT
        );
    }
}
