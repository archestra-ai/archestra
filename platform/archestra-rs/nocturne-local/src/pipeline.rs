//! The run: mine every piece, group the entries lane by lane, weigh the insights against the
//! local corpus, then curate each scope with the agent over the host relay.

use std::collections::{BTreeMap, BTreeSet};
use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use nocturne_core::corpus::{Corpus, Day, PieceFacts, PieceKey, Scope, UserId, Window};
use nocturne_core::curation::{ScopeInput, plan_scopes, windowed};
use nocturne_core::eligibility::{Dismissal, TeamFloor};
use nocturne_core::evidence::{
    EvidenceEntry, EvidenceFile, EvidenceInput, InsightEvidence, InsightIndexFacts, InsightQuote,
    PieceEvidence, base_session, evidence,
};
use nocturne_core::evidence::{WeightedInsight, order_brief, render_index};
use nocturne_core::grouper::ConsolidateMerge;
use nocturne_core::grouper::{GrouperLaneOutput, merge};
use nocturne_core::grouper::{LaneInsight, parse_consolidate_answer};
use nocturne_core::history::{EntryNames, History, Sample, remember};
use nocturne_core::lanes::InsightFacts;
use nocturne_core::lanes::{
    Embeddings, ItemVector, LaneConfig, LanePlan, LanesInput, LanesOutcome, plan_lanes,
};
use nocturne_core::partition::InsightId;
use nocturne_core::pipeline::{
    Consolidation, GroupAttempt, GroupCommand, Rejection, RunInsight as ActiveInsight, consolidate,
};
use nocturne_core::pipeline::{
    ConsolidationCall, MinerAttempt, MinerCommand, MinerFailure, after_lanes, prepare_lanes,
};
use nocturne_core::pipeline::{ReviewCommand, ReviewState, ScopeStatus};
use nocturne_core::run::{RunCommand, RunEvent, Work};
use nocturne_core::sink::{
    BatchContext, CorpusStats, LivePiece, OrgId, OwnerId, PersonalPath, PromptHash,
};
use nocturne_core::weight::{PieceFriction, TokenBudget, WeightConfig, weight};
use nocturne_core::{
    AgentScope, CanonicalRepo, Entry, EntryKind, EntryOrigin, GrouperState, InsightKind,
    MinerOutcome, NextIds, Prompt, PromptLabels, Record, Role, Session, Thresholds, TriagePolicy,
    curator_agent_system_prompt, parse_miner_answer, sha256_hex,
};
use nocturne_curator_agent::ipc::{
    BearerToken, CuratorInput, InsightBrief, JsonObject, SkipReason,
};
use serde::Serialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::artifacts::{Artifacts, slug, write_atomic};
use crate::decision::{DecisionClient, DecisionProvider, DecisionSpend};
use crate::feedback::{Feedback, Intent, merged_proposals, same_intent, scope_feedback};
use crate::host::{Relay, RunLedger, ScopeHost, ScopeLog};
use crate::llm::{ChatRequest, Llm, Metered, Stage};
use crate::local::{
    InputError, OWNER, PersonalSetup, Pin, RepoMap, RepoRef, SessionQuery, Snapshot, bind_pieces,
    detect_repos, personal_setup, read_sessions_where, repo_skill_names, today,
};
use crate::score::score_proposals;
use crate::store::StoreError;
use crate::store::types::NoChange;
use crate::triage::triage_piece;
use crate::writer::{MinedRecord, RunInsight, RunStore, Writer, hashes_of, scope_key};
use nocturne_core::decisions::{DecisionScore, Triage, UnansweredCall};
use nocturne_core::pipeline::{ReviewAction, TriagedReview};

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
    #[error("lane planning: {0}")]
    Lanes(#[from] nocturne_core::lanes::LaneError),
    /// The core's final pass never asks for embeddings: a bug if it does.
    #[error("lane planning asked for embeddings after its final pass")]
    EmbeddingsAfterFinalPass,
    #[error("scope weight: {0}")]
    Weight(#[from] nocturne_core::weight::WeightError),
    #[error("corpus: {0}")]
    Corpus(#[from] nocturne_core::corpus::CorpusError),
    #[error("cannot keep the run's results: {0}")]
    Store(#[from] StoreError),
    #[error("Grouper failed: {0}")]
    Grouper(String),
    #[error("invalid run transition: {0}")]
    Protocol(&'static str),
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
    /// Distinct sessions with a record and no failed review, including reused records.
    pub sessions_succeeded: usize,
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
    /// Calls that failed twice and were dropped (their entries stay ungrouped).
    pub grouper_calls_dropped: usize,
    pub insights: usize,
    pub insights_problem: usize,
    pub insights_chore: usize,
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
    pub budget_tokens: u32,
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
    /// The insights a repository scope left over for this personal scope.
    pub carried: Vec<String>,
    #[serde(flatten)]
    pub log: ScopeLog,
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
    #[serde(skip)]
    pub notice: nocturne_core::pipeline::CuratorNotice,
    pub counts: Counts,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decisions: Option<DecisionSummary>,
    /// The commit each `--repo` was read at.
    pub repos: Vec<RepoPinned>,
    /// Which insights the personal scope took up after the repository scopes, when it did.
    pub leftover_rule: Option<&'static str>,
    pub insights: Vec<InsightSummary>,
    pub scopes: Vec<ScopeOutcome>,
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
    checkpoint: Option<nocturne_core::MinerCheckpoint>,
    day: Day,
    remote: String,
    canonical: Option<CanonicalRepo>,
    friction: PieceFriction,
    recovered: u32,
    title: String,
    prompts_reviewed: u32,
    outcome: PieceOutcome,
    /// The piece's triage, when the run has a decision model and did not find it private.
    triage: Option<Triage>,
    /// The hash of each of its prompts, by position in the session.
    prompt_hashes: BTreeMap<u32, String>,
    /// Preserve exact attribution when a failed review keeps the old row.
    saved_hashes: Option<BTreeMap<String, Vec<String>>>,
}

enum PieceOutcome {
    TooShort,
    Private,
    Failed,
    Record(Record),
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
    let mut execution = LocalRun {
        config,
        llm,
        now: today(),
        thresholds: hooks.thresholds.unwrap_or_default(),
        writer: hooks.store.clone().map(Writer::new),
        counts: Counts::default(),
    };
    let mut input = None;
    let mut mined = Vec::new();
    let mut history = None;
    let mut grouped = None;
    let mut evidence = ScopeEvidence::default();
    let mut scopes = None;
    let mut outcomes = Vec::new();
    let mut command = RunCommand::Open;
    loop {
        let event = match &command {
            RunCommand::Open => {
                let opened = execution.open(&hooks)?;
                let ids = opened
                    .set
                    .pieces
                    .iter()
                    .map(|p| p.session.id.clone())
                    .collect();
                input = Some(opened);
                RunEvent::Sessions { ids }
            }
            RunCommand::PollBatch => return Err(RunError::Protocol("local provider has no batch")),
            RunCommand::Mine { work } => {
                mined = execution.mine(input.as_ref().ok_or(MISSING)?, work).await?;
                RunEvent::Mined {
                    completed: mined.iter().map(|m| m.key.0.clone()).collect(),
                }
            }
            RunCommand::Prepare => {
                let prepared = execution.prepare(&mined)?;
                let ids = prepared.plan.lanes.iter().map(|l| l.id.0.clone()).collect();
                history = Some(prepared);
                RunEvent::Lanes { ids }
            }
            RunCommand::Group { work } => {
                let output = execution
                    .group(history.as_mut().ok_or(MISSING)?, work)
                    .await?;
                let event = RunEvent::Grouped {
                    completed: output.completed.clone(),
                    calls: output.calls.iter().map(|t| t.call.id.clone()).collect(),
                };
                grouped = Some(output);
                event
            }
            RunCommand::Consolidate { work } => {
                let completed = execution
                    .consolidate(grouped.as_mut().ok_or(MISSING)?, work)
                    .await?;
                RunEvent::Consolidated { completed }
            }
            RunCommand::SaveInsights => {
                let group = grouped.take().ok_or(MISSING)?;
                evidence = execution.save_insights(
                    input.as_ref().ok_or(MISSING)?,
                    &mined,
                    history.as_ref().ok_or(MISSING)?,
                    consolidate(group.insights, group.merges),
                )?;
                RunEvent::Insights {
                    count: evidence.prepared.len(),
                }
            }
            RunCommand::PlanScopes => {
                let plan = execution.plan_scopes(
                    input.as_ref().ok_or(MISSING)?,
                    &mined,
                    history.as_ref().ok_or(MISSING)?,
                    &evidence,
                )?;
                let pending = plan
                    .scopes
                    .iter()
                    .map(|s| scope_name(s.repo.as_ref()))
                    .collect();
                scopes = Some(plan);
                RunEvent::Scopes { pending }
            }
            RunCommand::Curate { work } => {
                let plan = scopes.take().ok_or(MISSING)?;
                let completed = execution
                    .curate(
                        input.as_ref().ok_or(MISSING)?,
                        history.as_ref().ok_or(MISSING)?,
                        &evidence,
                        plan,
                        work,
                        &mut outcomes,
                    )
                    .await?;
                RunEvent::Curated {
                    completed,
                    outcomes: scope_statuses(&outcomes),
                }
            }
            RunCommand::Score { .. } => {
                if let Some(client) = &config.decisions {
                    let cited = evidence
                        .prepared
                        .iter()
                        .map(|p| (&p.evidence.id, &p.evidence))
                        .collect();
                    for outcome in &mut outcomes {
                        score_proposals(client, &mut outcome.log.routed, &cited).await;
                    }
                }
                RunEvent::Scored
            }
            RunCommand::Publish { .. } => {
                if let Some(w) = &execution.writer {
                    w.publish(
                        outcomes.iter().flat_map(|o| &o.log.routed),
                        no_change(&outcomes),
                        &history.as_ref().ok_or(MISSING)?.seen,
                    )?;
                }
                RunEvent::Published
            }
            // The job keeps the failed scope diagnostics in the report too.
            RunCommand::Failed { message } => {
                return execution.report(
                    input.ok_or(MISSING)?,
                    evidence.insights,
                    outcomes,
                    nocturne_core::pipeline::CuratorNotice::Failed(message.clone()),
                );
            }
            RunCommand::Done { notice } => {
                use nocturne_core::pipeline::CuratorNotice;
                let notice = notice
                    .clone()
                    .map_or(CuratorNotice::None, CuratorNotice::Some);
                return execution.report(
                    input.ok_or(MISSING)?,
                    evidence.insights,
                    outcomes,
                    notice,
                );
            }
        };
        command = command.advance(event).map_err(RunError::Protocol)?;
    }
}

const MISSING: RunError = RunError::Protocol("missing local stage data");

struct LocalRun<'a, L> {
    config: &'a Config,
    llm: Arc<Metered<L>>,
    now: Day,
    thresholds: Thresholds,
    writer: Option<Writer>,
    counts: Counts,
}
struct Inputs {
    set: crate::local::SessionSet,
    populated: BTreeSet<String>,
    repos: RepoMap,
    snapshots: BTreeMap<CanonicalRepo, Arc<Snapshot>>,
    pins: Vec<RepoPinned>,
}
struct PreparedGroup {
    entries: BTreeMap<String, (Entry, usize)>,
    corpus: Corpus,
    seen: BTreeSet<String>,
    plan: LanePlan,
    active: Vec<LaneInsight>,
}
struct GroupWork {
    completed: Vec<String>,
    insights: Vec<ActiveInsight>,
    calls: Vec<ConsolidationCall>,
    merges: Vec<ConsolidateMerge>,
}
#[derive(Default)]
struct ScopeEvidence {
    prepared: Vec<Prepared>,
    records: BTreeMap<PieceKey, PieceEvidence>,
    insights: Vec<InsightSummary>,
}
struct PlannedScope {
    repo: Option<CanonicalRepo>,
    members: Vec<usize>,
    take_leftovers: bool,
}
struct LocalScopes {
    live: BTreeMap<PieceKey, LivePiece>,
    personal: PersonalSetup,
    feedback: Feedback,
    floor: TeamFloor,
    scopes: Vec<PlannedScope>,
}

impl<L: Llm> LocalRun<'_, L> {
    fn open(&mut self, hooks: &Hooks) -> Result<Inputs, RunError> {
        let (config, llm, writer) = (self.config, &self.llm, &self.writer);
        let (withdrawn, populated) = match writer {
            Some(w) => (w.store().withdrawn_pieces()?, w.store().populated_pieces()?),
            None => (BTreeSet::new(), BTreeSet::new()),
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
        let counts = Counts {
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

        self.counts = counts;
        Ok(Inputs {
            set,
            populated,
            repos,
            snapshots,
            pins,
        })
    }

    async fn mine(&mut self, input: &Inputs, work: &Work) -> Result<Vec<Mined>, RunError> {
        let (config, llm, writer, counts, thresholds) = (
            self.config,
            &self.llm,
            &mut self.writer,
            &mut self.counts,
            self.thresholds,
        );
        let Inputs { set, populated, .. } = input;
        if !work.ids.iter().eq(set.pieces.iter().map(|p| &p.session.id)) {
            return Err(MISSING);
        }
        // Plan every piece first, so the size of the paid work is known before the first call.
        let mut mined = Vec::new();
        let mut prompts = Vec::new();
        // With a decision model, triage decides which short pieces are worth the Miner.
        let policy = match config.decisions {
            Some(_) => TriagePolicy::Active,
            None => TriagePolicy::Off,
        };
        let ids: Vec<_> = set.pieces.iter().map(|p| p.session.id.as_str()).collect();
        let (mut previous, mut pending_triage) = match writer.as_ref() {
            Some(w) => (w.store().reviews(&ids)?, w.store().pending_triage(&ids)?),
            None => Default::default(),
        };
        let mut superseded = Vec::new();
        for piece in &set.pieces {
            let session = &piece.session;
            let old = previous.get(&session.id);
            let kept = pending_triage
                .remove(&session.id)
                .or_else(|| old.and_then(|r| r.triage.clone()));
            let state = ReviewState {
                thresholds,
                checkpoint: old.and_then(|o| o.checkpoint.clone()),
                record: old.map(|o| o.record.clone()),
                floor: NextIds::default(),
                triage: policy,
            };
            let plan = state.advance(session);
            let mut prompts_reviewed = 0;
            let mut pending = None;
            let mut triage = None;
            let outcome = match plan {
                ReviewCommand::Review {
                    part,
                    checkpoint,
                    prompt,
                    triage_prompt,
                    continuing,
                    floor,
                } => {
                    let before = state.record;
                    let labels = PromptLabels::of(session, part);
                    prompts_reviewed = labels.to.saturating_sub(labels.from);
                    pending = Some(checkpoint);
                    prompts.push(MinerJob {
                        index: mined.len(),
                        piece: session.id.clone(),
                        prompt,
                        labels,
                        before,
                        continuing,
                        kept,
                        triage_prompt,
                        floor,
                    });
                    PieceOutcome::Failed
                }
                ReviewCommand::Supersede => {
                    superseded.push(session.id.clone());
                    counts.pieces_too_short += 1;
                    PieceOutcome::TooShort
                }
                ReviewCommand::Reuse => {
                    let old =
                        old.ok_or_else(|| StoreError::Corrupt("missing previous review".into()))?;
                    if let Some(w) = writer.as_mut() {
                        w.reuse(mined.len(), &session.id, &old.id);
                    }
                    triage = old.triage.clone();
                    PieceOutcome::Record(old.record.clone())
                }
            };
            mined.push(Mined {
                key: PieceKey(piece.session.id.clone()),
                checkpoint: pending,
                day: piece.day,
                remote: piece.remote.clone(),
                canonical: piece.canonical.clone(),
                friction: PieceFriction {
                    tool_errors: piece.count(Role::Error),
                    user_interruptions: piece.count(Role::Interrupted),
                },
                recovered: piece.count(Role::Recovered),
                title: piece.session.title.clone(),
                prompts_reviewed,
                outcome,
                triage,
                prompt_hashes: prompt_hashes(&piece.session),
                saved_hashes: None,
            });
        }
        if let Some(w) = writer.as_ref() {
            w.store().supersede(&superseded, &set.cuts)?;
        }
        // Compactions of one session run in order. A failed call stops
        // this session only. A committed piece survives either a provider
        // failure on its successor or a shutdown between the two.
        let mut pending = BTreeMap::<String, std::collections::VecDeque<MinerJob>>::new();
        for job in prompts {
            pending
                .entry(base_session(&job.piece).to_owned())
                .or_default()
                .push_back(job);
        }
        llm.begin_at(
            Stage::Miner,
            "sessions",
            counts.sessions,
            counts.sessions - pending.len(),
        );
        let gate = Arc::new(Semaphore::new(config.jobs.get().min(work.limit)));
        let mut jobs = JoinSet::new();
        let run_store = writer.as_ref().map(|w| w.store().clone());
        let launch = |jobs: &mut JoinSet<_>, job: MinerJob| {
            let gate = gate.clone();
            let client = config.decisions.clone();
            let store = run_store.clone();
            let may_leave_empty = !populated.contains(&job.piece);
            let llm = llm.clone();
            let model = config.models.miner.clone();
            let artifacts = config.artifacts.clone();
            jobs.spawn(async move {
                let _permit = gate
                    .acquire_owned()
                    .await
                    .expect("the gate is never closed");
                let index = job.index;
                let answer = review_piece(
                    &llm,
                    &model,
                    &artifacts,
                    job,
                    client.as_deref(),
                    may_leave_empty,
                    store.as_deref(),
                )
                .await;
                (index, answer)
            });
        };
        for queue in pending.values_mut() {
            if let Some(job) = queue.pop_front() {
                launch(&mut jobs, job);
            }
        }
        while let Some(done) = jobs.join_next().await {
            let (i, answer) = done.map_err(|_| RunError::Protocol("Miner task stopped"))?;
            let answer = answer?;
            let m = &mut mined[i];
            m.triage = answer.triage;
            m.outcome = answer.outcome;
            counts.miner_prompt_chars += answer.prompt_chars;
            if answer.prompt_chars == 0 {
                counts.triaged_low_signal +=
                    usize::from(matches!(m.outcome, PieceOutcome::Record(_)));
                counts.triaged_private += usize::from(matches!(m.outcome, PieceOutcome::Private));
            }
            if matches!(m.outcome, PieceOutcome::Failed) {
                llm.advance();
                continue;
            }
            if let Some(w) = writer.as_mut() {
                store_record(w, i, m)?;
            }
            if let Some(next) = pending
                .get_mut(base_session(&m.key.0))
                .and_then(|q| q.pop_front())
            {
                launch(&mut jobs, next);
            } else {
                llm.advance();
            }
        }
        // Count outcomes before restoring evidence from failed reviews. A failed
        // session can have both a completed piece and an old record on disk.
        let mut succeeded = BTreeSet::new();
        let mut failed = BTreeSet::new();
        for m in &mined {
            let id = base_session(&m.key.0);
            match m.outcome {
                PieceOutcome::Record(_) => {
                    succeeded.insert(id);
                }
                PieceOutcome::Failed => {
                    failed.insert(id);
                }
                PieceOutcome::Private | PieceOutcome::TooShort => {}
            }
        }
        counts.miner_failures = failed.len();
        counts.sessions_succeeded = succeeded.difference(&failed).count();
        for (i, m) in mined.iter_mut().enumerate() {
            if matches!(m.outcome, PieceOutcome::Failed)
                && let Some(old) = previous.remove(&m.key.0)
            {
                if let Some(w) = writer.as_mut() {
                    w.reuse(i, &m.key.0, &old.id);
                }
                m.checkpoint = None;
                m.triage = old.triage;
                m.outcome = PieceOutcome::Record(old.record);
                m.day = Day::try_from(old.day.as_str())
                    .map_err(|_| StoreError::Corrupt("record day".into()))?;
                m.canonical = CanonicalRepo::try_from(old.repo.clone())
                    .ok()
                    .or_else(|| nocturne_core::canonical_repo(&old.repo));
                m.remote = old.repo;
                m.friction = PieceFriction {
                    tool_errors: old.friction,
                    user_interruptions: 0,
                };
                m.saved_hashes = Some(old.hashes);
            }
            match &m.outcome {
                PieceOutcome::Record(_) => counts.records += 1,
                PieceOutcome::Private => counts.skipped_private += 1,
                PieceOutcome::Failed | PieceOutcome::TooShort => {}
            }
        }
        if config.decisions.is_some() {
            write_triage(&config.artifacts, &mined);
        }

        Ok(mined)
    }

    fn prepare(&mut self, mined: &[Mined]) -> Result<PreparedGroup, RunError> {
        let (config, writer, counts, now) =
            (self.config, &mut self.writer, &mut self.counts, self.now);
        // Entries, keyed per piece: the core's `<session prefix>:<id>` repeats across the
        // compaction pieces of one session.
        let mut pieces = Vec::new();
        for (i, m) in mined.iter().enumerate() {
            let PieceOutcome::Record(record) = &m.outcome else {
                continue;
            };
            let origin = EntryOrigin {
                session: m.key.0.clone(),
                day: m.day.to_string(),
                repo: m.remote.clone(),
                canonical_repo: m.canonical.clone(),
                person: OWNER.to_owned(),
            };
            pieces.extend(record.entries(&origin).into_iter().map(|entry| (entry, i)));
        }
        let names = EntryNames {
            reserved: BTreeSet::new(),
            names: pieces.iter().map(|(e, _)| e.id.clone()).collect(),
        }
        .assign();
        let entries: BTreeMap<_, _> = names
            .into_iter()
            .zip(pieces)
            .map(|(id, (mut entry, i))| {
                entry.id = id.clone();
                (id, (entry, i))
            })
            .collect();
        counts.entries = entries.len();

        let corpus = Corpus::build(
        mined
            .iter()
            .map(|m| PieceFacts {
                key: m.key.clone(),
                owner: UserId(OWNER.to_owned()),
                day: m.day,
                canonical_repo: m.canonical.clone(),
                skipped: !matches!(m.outcome, PieceOutcome::Record(_)),
                task_only: matches!(&m.outcome, PieceOutcome::Record(r) if r.problems.is_empty()),
                friction: m.friction,
                failures: Vec::new(),
                recovered: m.recovered,
            })
            .collect(),
        now,
        Window {
            days: config.sessions.window_days,
        },
    )?;

        let history = writer
            .as_mut()
            .map(|w| w.history(&entries))
            .transpose()?
            .unwrap_or_default();
        let link = |id: &str| {
            writer
                .as_ref()
                .and_then(|w| w.seen_key(id))
                .unwrap_or_else(|| id.to_owned())
        };
        let sample: Vec<_> = entries.values().map(|(e, _)| e).collect();
        let input = History {
            seen: history.seen.into_iter().collect(),
            grouped: history
                .insights
                .iter()
                .flat_map(|i| &i.entries)
                .map(|id| link(id))
                .collect(),
            sample: sample
                .iter()
                .map(|e| Sample {
                    link: link(&e.id),
                    hash: e.content_hash.0.clone(),
                })
                .collect(),
        };
        let partition = input.partition();
        let unseen = partition
            .unseen
            .into_iter()
            .map(|i| sample[i].clone())
            .collect();
        let earlier = partition
            .earlier
            .into_iter()
            .map(|i| sample[i].clone())
            .collect();
        let seen = remember(input.seen, input.sample).into_iter().collect();
        let facts = history
            .insights
            .iter()
            .filter_map(|i| {
                let members = i
                    .entries
                    .iter()
                    .filter_map(|id| entries.get(id).map(|(e, _)| e));
                let newest_day = members
                    .clone()
                    .filter_map(|e| Day::try_from(e.day.as_str()).ok())
                    .max()?;
                let repos: BTreeSet<_> = members.map(|e| e.canonical_repo.clone()).collect();
                Some(InsightFacts {
                    id: i.id.clone(),
                    canonical_repo: if repos.len() == 1 {
                        repos.into_iter().next().flatten()
                    } else {
                        None
                    },
                    newest_day,
                    kind: i.kind,
                    what: i.what.clone(),
                    description: i.description.clone(),
                    entries: i.entries.len() as u32,
                })
            })
            .collect();
        // Match the hosted planner when no embedding provider is configured.
        let plan = plan_history(unseen, earlier, facts, now, |_| None)?;
        let active = history
            .insights
            .into_iter()
            .filter(|i| !plan.archived.contains(&i.id))
            .collect();

        Ok(PreparedGroup {
            entries,
            corpus,
            seen,
            plan,
            active,
        })
    }

    fn save_insights(
        &mut self,
        input: &Inputs,
        mined: &[Mined],
        history: &PreparedGroup,
        grouped: Vec<ActiveInsight>,
    ) -> Result<ScopeEvidence, RunError> {
        let (config, writer, counts, now) =
            (self.config, &mut self.writer, &mut self.counts, self.now);
        let PreparedGroup {
            corpus, entries, ..
        } = history;
        let snapshots = &input.snapshots;
        // Each insight's evidence as the Curator reads it, and what the weight counts.
        let owner = UserId(OWNER.to_owned());
        let by_id = entries
            .iter()
            .map(|(id, (e, _))| (id.as_str(), e))
            .collect();
        let since = now.minus(config.sessions.window_days);
        let prepared: Vec<Prepared> = grouped
            .iter()
            .enumerate()
            .map(|(n, insight)| {
                let selected = windowed(insight, &by_id, since);
                let members: Vec<_> = selected
                    .iter()
                    .flat_map(|i| &i.entries)
                    .filter_map(|id| entries.get(id))
                    .collect();
                let pieces: BTreeSet<usize> = members.iter().map(|(_, i)| *i).collect();
                let repo = selected.as_ref().and_then(|i| i.repo.clone());
                Prepared {
                    evidence: InsightEvidence {
                        id: InsightId(format!("I{:03}", n + 1)),
                        kind: insight.kind,
                        what: insight.what.clone(),
                        description: insight.description.clone(),
                        quotes: selected.map(|i| i.quotes).unwrap_or_default(),
                        entries: members
                            .iter()
                            .map(|(e, i)| EvidenceEntry {
                                id: e.id.clone(),
                                piece: mined[*i].key.clone(),
                                session: mined[*i].key.0.clone(),
                                owner: OWNER.to_owned(),
                                kind: e.kind,
                                text: e.text.clone(),
                                quote: e.quote.clone(),
                                needed: e.needed.clone(),
                                skill: e.skill.clone(),
                                day: e.day.clone(),
                            })
                            .collect(),
                    },
                    repo,
                    cited: pieces.iter().map(|i| mined[*i].key.clone()).collect(),
                    days: pieces.iter().map(|i| mined[*i].day).collect(),
                    piece_repos: pieces.iter().map(|i| mined[*i].canonical.clone()).collect(),
                    prompts: insight_prompts(&members, mined),
                }
            })
            .collect();
        let records: BTreeMap<PieceKey, PieceEvidence> = mined
            .iter()
            .filter_map(|m| match &m.outcome {
                PieceOutcome::Record(record) => Some((
                    m.key.clone(),
                    PieceEvidence {
                        piece: m.key.clone(),
                        day: m.day.to_string(),
                        owner: OWNER.to_owned(),
                        record: record.clone(),
                    },
                )),
                _ => None,
            })
            .collect();

        // Weigh each insight against its scope's corpus, as the sink will; the counts the index shows.
        let weights = WeightConfig::default();
        let weigher = Weigher {
            corpus,
            config: weights,
            now,
        };
        let mut facts: BTreeMap<InsightId, InsightIndexFacts> = evidence(EvidenceInput {
            insights: prepared.iter().map(|p| p.evidence.clone()).collect(),
            pieces: Vec::new(),
        })
        .index
        .into_iter()
        .map(|f| (f.insight_id.clone(), f))
        .collect();
        let mut insights = Vec::new();
        for p in &prepared {
            let Some(facts) = facts.remove(&p.evidence.id) else {
                continue;
            };
            // Weighed in the scope that curates it: a repo without a checkout goes personal.
            let scope = p
                .repo
                .clone()
                .filter(|r| snapshots.contains_key(r))
                .map_or_else(|| Scope::Personal(owner.clone()), Scope::Repo);
            let (w, budget) = weigher.weigh(&scope, p);
            insights.push(InsightSummary {
                id: facts.insight_id.0,
                kind: facts.kind,
                what: facts.what,
                description: facts.description,
                weight: w,
                budget_tokens: budget.0,
                sessions: facts.sessions,
                pieces: facts.pieces,
                days: facts.days,
                canonical_repo: p.repo.clone(),
                quotes: p.evidence.quotes.clone(),
            });
        }
        counts.insights = insights.len();
        for i in &insights {
            match i.kind {
                InsightKind::Problem => counts.insights_problem += 1,
                InsightKind::Chore => counts.insights_chore += 1,
            }
        }
        config.artifacts.write("insights.json", &insights);
        if let Some(w) = writer.as_mut() {
            let kinds: Vec<&str> = grouped.iter().map(|g| kind_name(g.kind)).collect();
            let stored: Vec<RunInsight<'_>> = prepared
                .iter()
                .zip(&grouped)
                .zip(&kinds)
                .map(|((p, g), kind)| RunInsight {
                    existing: g.existing.then_some(g.id.0.as_str()),
                    revised: g.revised,
                    id: &p.evidence.id.0,
                    kind,
                    what: &g.what,
                    description: &g.description,
                    quotes: &g.quotes,
                    entries: &g.entries,
                })
                .collect();
            w.stage_insights(&stored);
        }

        Ok(ScopeEvidence {
            prepared,
            records,
            insights,
        })
    }

    fn plan_scopes(
        &self,
        input: &Inputs,
        mined: &[Mined],
        history: &PreparedGroup,
        evidence: &ScopeEvidence,
    ) -> Result<LocalScopes, RunError> {
        let (config, writer, now, thresholds) =
            (self.config, &self.writer, self.now, self.thresholds);
        let Inputs {
            repos, snapshots, ..
        } = input;
        let corpus = &history.corpus;
        let prepared = &evidence.prepared;
        // Personal grounding is checked against what the evidence files show of a piece: its whole
        // record, which holds every entry's text.
        let cited: BTreeSet<&PieceKey> = prepared.iter().flat_map(|p| &p.cited).collect();
        let live: BTreeMap<PieceKey, LivePiece> = mined
            .iter()
            .filter(|m| matches!(m.outcome, PieceOutcome::Record(_)))
            .map(|m| {
                (
                    m.key.clone(),
                    LivePiece {
                        owner: OwnerId(OWNER.to_owned()),
                        day: m.day,
                        repo: m.remote.clone(),
                        canonical_repo: m.canonical.clone(),
                        friction: m.friction,
                        evidence: match (cited.contains(&m.key), &m.outcome) {
                            (true, PieceOutcome::Record(record)) => record_texts(record),
                            _ => String::new(),
                        },
                    },
                )
            })
            .collect();
        let mut personal = personal_setup(&config.home);
        // The repositories the person worked in during the window, as the cloud's setup names them.
        let worked: BTreeSet<CanonicalRepo> =
            mined.iter().filter_map(|m| m.canonical.clone()).collect();
        personal.inventory.repo_skills = repo_skill_names(repos, &worked);
        let feedback = match writer {
            Some(w) => Feedback::load(w.store().as_ref())?,
            None => Feedback::default(),
        };

        let floor = match config.min_people {
            Some(people) => TeamFloor::local(people),
            None => TeamFloor::hosted(u32::try_from(thresholds.team_people).unwrap_or(u32::MAX)),
        };
        // Prefer a usable repository checkout, then the person's own setup.
        let mut inputs = Vec::new();
        for p in prepared.iter().filter(|p| !p.cited.is_empty()) {
            let sources = BTreeSet::from([p.repo.as_ref().map(|r| r.as_str().to_owned())]);
            let feedback = scope_feedback(&feedback, p.repo.as_ref(), &sources);
            let intent = p.intent();
            let dismissal = if feedback
                .dismissed_insights
                .iter()
                .any(|d| same_intent(&intent, d))
            {
                Dismissal::Dismissed
            } else {
                Dismissal::Active
            };
            inputs.push(p.scope_input(dismissal));
        }
        let indices: BTreeMap<_, _> = prepared
            .iter()
            .enumerate()
            .map(|(n, p)| (&p.evidence.id, n))
            .collect();
        let mut by_repo = BTreeMap::new();
        for scope in plan_scopes(corpus, now, &inputs, floor, |r| snapshots.contains_key(r))? {
            let members = scope.members.iter().map(|m| indices[&m.id]).collect();
            by_repo.insert(scope.repo, members);
        }
        let members = by_repo.remove(&None).unwrap_or_default();
        let take_leftovers = config.min_people.is_some_and(|n| n.get() == 1);
        let mut scopes: Vec<_> = by_repo
            .into_iter()
            .map(|(repo, members)| PlannedScope {
                repo,
                members,
                take_leftovers: false,
            })
            .collect();
        let personal_scope = PlannedScope {
            repo: None,
            members,
            take_leftovers,
        };
        if take_leftovers {
            scopes.push(personal_scope);
        } else if !personal_scope.members.is_empty() {
            scopes.insert(0, personal_scope);
        }
        Ok(LocalScopes {
            live,
            personal,
            feedback,
            floor,
            scopes,
        })
    }

    async fn curate(
        &self,
        input: &Inputs,
        history: &PreparedGroup,
        evidence: &ScopeEvidence,
        plan: LocalScopes,
        work: &Work,
        outcomes: &mut Vec<ScopeOutcome>,
    ) -> Result<Vec<String>, RunError> {
        let (config, llm, writer, now) = (self.config, &self.llm, &self.writer, self.now);
        let corpus = &history.corpus;
        let weigher = Weigher {
            corpus,
            config: WeightConfig::default(),
            now,
        };
        let LocalScopes {
            live,
            personal,
            feedback,
            floor,
            scopes,
        } = plan;
        let curation = Curation {
            ledger: Arc::new(Mutex::new(RunLedger {
                history: writer
                    .as_ref()
                    .map(|w| w.store().proposal_history())
                    .transpose()?
                    .unwrap_or_default(),
                ..Default::default()
            })),
            llm,
            config,
            corpus,
            weigher: &weigher,
            records: &evidence.records,
            live: &live,
            snapshots: &input.snapshots,
            personal: &personal,
            floor,
            now,
            owner: UserId(OWNER.to_owned()),
            writer: writer.as_ref(),
            feedback: &feedback,
        };
        llm.begin(Stage::Curator, "scopes", work.ids.len());
        let mut by_name: BTreeMap<_, _> = scopes
            .into_iter()
            .map(|s| (scope_name(s.repo.as_ref()), s))
            .collect();
        let mut completed = Vec::new();
        for key in &work.ids {
            let scope = by_name.remove(key).ok_or(MISSING)?;
            let mut members: Vec<_> = scope
                .members
                .iter()
                .map(|i| &evidence.prepared[*i])
                .collect();
            let mut carried = BTreeSet::new();
            if scope.take_leftovers {
                carried.extend(outcomes.iter().flat_map(leftovers));
                members.extend(
                    evidence
                        .prepared
                        .iter()
                        .filter(|p| carried.contains(&p.evidence.id.0)),
                );
                members.sort_by(|a, b| a.evidence.id.cmp(&b.evidence.id));
            }
            if members.is_empty() {
                llm.note("no insights left for personal: not curated");
                llm.advance();
            } else {
                outcomes.push(
                    curation
                        .scope(scope.repo.as_ref(), &members, carried.into_iter().collect())
                        .await?,
                );
            }
            completed.push(key.clone());
        }
        Ok(completed)
    }

    fn report(
        self,
        input: Inputs,
        insights: Vec<InsightSummary>,
        outcomes: Vec<ScopeOutcome>,
        notice: nocturne_core::pipeline::CuratorNotice,
    ) -> Result<RunResult, RunError> {
        let Self {
            config, mut counts, ..
        } = self;
        counts.scopes = outcomes.len();
        let routed_ids: BTreeSet<&str> = outcomes
            .iter()
            .flat_map(|o| &o.log.routed)
            .flat_map(|p| p.routed.insight_ids.iter().map(|i| i.0.as_str()))
            .collect();
        // An insight a later scope took up again counts once.
        let skipped_ids: BTreeSet<&str> = outcomes
            .iter()
            .flat_map(|o| &o.skipped)
            .map(|s| s.insight_id.0.as_str())
            .filter(|id| !routed_ids.contains(id))
            .collect();
        counts.insights_skipped_by_curator = skipped_ids.len();
        for o in &outcomes {
            counts.scope_failures += usize::from(o.failure.is_some());
            counts.resolve_abstained += o.log.abstained.len();
            counts.proposals_routed += o.log.routed.len();
            counts.proposals_rejected += o.log.rejected.len();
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
            notice,
            counts,
            decisions,
            repos: input.pins,
            leftover_rule: config
                .min_people
                .is_some_and(|n| n.get() == 1)
                .then_some(LEFTOVER_RULE),
            insights,
            scopes: outcomes,
        })
    }
}

#[cfg(test)]
pub(crate) fn curator_notice(scopes: &[ScopeOutcome]) -> nocturne_core::pipeline::CuratorNotice {
    nocturne_core::pipeline::finish_curation(&scope_statuses(scopes))
}
fn scope_statuses(scopes: &[ScopeOutcome]) -> Vec<ScopeStatus> {
    scopes
        .iter()
        .map(|s| match &s.failure {
            Some(reason) => ScopeStatus::Failed {
                personal: s.scope == "personal",
                reason: reason.clone(),
            },
            None => ScopeStatus::Done,
        })
        .collect()
}

pub(crate) fn kind_name(kind: InsightKind) -> &'static str {
    match kind {
        InsightKind::Problem => "problem",
        InsightKind::Chore => "chore",
    }
}

/// The mined pieces' records, and the private ones withdrawn.
/// Stores the mined piece `index`: its record, or its withdrawal when it was private.
fn store_record(w: &mut Writer, index: usize, m: &Mined) -> Result<(), StoreError> {
    let Some(checkpoint) = m.checkpoint.as_ref() else {
        return Ok(());
    };
    match &m.outcome {
        PieceOutcome::Record(record) => w.records(&[MinedRecord {
            checkpoint,
            index,
            key: &m.key.0,
            record,
            remote: &m.remote,
            canonical: m.canonical.as_ref().map(CanonicalRepo::as_str),
            day: m.day.to_string(),
            title: &m.title,
            prompts_reviewed: m.prompts_reviewed,
            friction: m.friction.tool_errors + 2 * m.friction.user_interruptions,
            triage: m.triage.as_ref(),
            prompt_hashes: &m.prompt_hashes,
        }]),
        PieceOutcome::Private => w.withdraw_private(&m.key.0),
        PieceOutcome::Failed | PieceOutcome::TooShort => Ok(()),
    }
}

/// Why each insight a scope curated got no change, from the last scope that curated it; none
/// for an insight some scope routed a proposal for.
fn no_change(outcomes: &[ScopeOutcome]) -> BTreeMap<&str, NoChange> {
    let routed: BTreeSet<&str> = outcomes
        .iter()
        .flat_map(|o| &o.log.routed)
        .flat_map(|p| p.routed.insight_ids.iter().map(|i| i.0.as_str()))
        .collect();
    let mut why: BTreeMap<&str, NoChange> = BTreeMap::new();
    for o in outcomes {
        for id in o.insights.iter().filter(|id| !routed.contains(id.as_str())) {
            let reason = match &o.failure {
                Some(failure) => NoChange {
                    reason: format!("The curator stopped before proposing a change ({failure})"),
                    category: None,
                },
                None => match o.skipped.iter().find(|s| s.insight_id.0 == *id) {
                    Some(s) => NoChange {
                        reason: s.detail.clone(),
                        category: Some(skip_name(s.category).to_owned()),
                    },
                    None => NoChange {
                        reason: "The curator proposed no change for it".to_owned(),
                        category: None,
                    },
                },
            };
            why.insert(id, reason);
        }
    }
    why
}

fn skip_name(reason: SkipReason) -> &'static str {
    match reason {
        SkipReason::AlreadyCovered => "already_covered",
        SkipReason::NoMatchingSink => "no_matching_sink",
        SkipReason::NotActionable => "not_actionable",
        SkipReason::InsufficientAudience => "insufficient_audience",
        SkipReason::Dismissed => "dismissed",
    }
}

/// What `--min-people 1` sends on to the personal scope, as the report states it.
pub const LEFTOVER_RULE: &str = "with --min-people 1 the personal scope runs after the repository scopes, over the insights of no repository scope and those a repository scope skipped as no_matching_sink, insufficient_audience or not_actionable with no accepted proposal";

/// The insights a repository scope skipped for a reason the person's own setup may answer.
fn leftovers(o: &ScopeOutcome) -> Vec<String> {
    let routed: BTreeSet<&str> = o
        .log
        .routed
        .iter()
        .flat_map(|p| p.routed.insight_ids.iter().map(|i| i.0.as_str()))
        .collect();
    o.skipped
        .iter()
        .filter(|s| match s.category {
            SkipReason::NoMatchingSink
            | SkipReason::InsufficientAudience
            | SkipReason::NotActionable => true,
            SkipReason::AlreadyCovered | SkipReason::Dismissed => false,
        })
        .map(|s| s.insight_id.0.clone())
        .filter(|id| !routed.contains(id.as_str()))
        .collect()
}

/// An insight ready for a scope: its evidence, home repository and what its weight counts.
struct Prepared {
    evidence: InsightEvidence,
    repo: Option<CanonicalRepo>,
    cited: Vec<PieceKey>,
    days: BTreeSet<Day>,
    /// The repositories (or none) of its pieces.
    piece_repos: BTreeSet<Option<CanonicalRepo>>,
    /// The prompts behind its entries, by piece, each `<user>:<hash>`; a piece with an entry
    /// that names none is left out.
    prompts: BTreeMap<PieceKey, BTreeSet<String>>,
}

impl Prepared {
    fn scope_input(&self, dismissal: Dismissal) -> ScopeInput {
        ScopeInput {
            id: self.evidence.id.clone(),
            repo: self.repo.clone(),
            days: self.days.clone(),
            owners: vec![UserId(OWNER.to_owned())],
            citations: self.cited.clone(),
            dismissal,
        }
    }

    /// What it rests on, as `sameIntent` compares it.
    fn intent(&self) -> Intent {
        let known: BTreeMap<&str, Option<&BTreeSet<String>>> = self
            .cited
            .iter()
            .map(|p| (p.0.as_str(), self.prompts.get(p)))
            .collect();
        Intent::of(self.cited.iter().map(|p| p.0.as_str()), &known)
    }
}

struct Weigher<'a> {
    corpus: &'a Corpus,
    config: WeightConfig,
    now: Day,
}

impl Weigher<'_> {
    fn weigh(&self, scope: &Scope, p: &Prepared) -> (f64, TokenBudget) {
        let w = weight(
            &p.scope_input(Dismissal::Active)
                .inputs(self.corpus, scope, self.now),
            &self.config,
        )
        .unwrap_or_else(|_| nocturne_core::weight::Weight::new(0.0).expect("0 is a weight"));
        (w.value(), self.config.budget(w))
    }
}

/// Every text a record holds, as its evidence file shows it.
fn record_texts(record: &Record) -> String {
    let tasks = record.tasks.iter().flat_map(|t| [&t.did, &t.steps]);
    let problems = record
        .problems
        .iter()
        .flat_map(|x| [&x.what, &x.quote, &x.needed]);
    tasks
        .chain(problems)
        .filter(|t| !t.trim().is_empty())
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("\n")
}

/// What every scope's curation shares.
struct Curation<'a, L> {
    ledger: Arc<Mutex<RunLedger>>,
    llm: &'a Arc<Metered<L>>,
    config: &'a Config,
    corpus: &'a Corpus,
    weigher: &'a Weigher<'a>,
    records: &'a BTreeMap<PieceKey, PieceEvidence>,
    live: &'a BTreeMap<PieceKey, LivePiece>,
    snapshots: &'a BTreeMap<CanonicalRepo, Arc<Snapshot>>,
    personal: &'a PersonalSetup,
    floor: TeamFloor,
    now: Day,
    owner: UserId,
    writer: Option<&'a Writer>,
    /// The person's labels and applies, read once for the run.
    feedback: &'a Feedback,
}

impl<L: Llm> Curation<'_, L> {
    /// Curates `members` in a repository's scope, or the person's own (`None`). `carried` names
    /// the members a repository scope left over.
    async fn scope(
        &self,
        repo: Option<&CanonicalRepo>,
        members: &[&Prepared],
        carried: Vec<String>,
    ) -> Result<ScopeOutcome, StoreError> {
        let scope = repo
            .cloned()
            .map_or_else(|| Scope::Personal(self.owner.clone()), Scope::Repo);
        let budgets: BTreeMap<&InsightId, (f64, TokenBudget)> = members
            .iter()
            .map(|p| (&p.evidence.id, self.weigher.weigh(&scope, p)))
            .collect();
        let cited: BTreeSet<&PieceKey> = members.iter().flat_map(|p| &p.cited).collect();
        let rendered = evidence(EvidenceInput {
            insights: members.iter().map(|p| p.evidence.clone()).collect(),
            pieces: cited
                .iter()
                .filter_map(|k| self.records.get(*k).cloned())
                .collect(),
        });
        let mut index: Vec<_> = rendered
            .index
            .into_iter()
            .map(|facts| {
                let (weight, budget) = budgets
                    .get(&facts.insight_id)
                    .copied()
                    .unwrap_or((0.0, TokenBudget(0)));
                WeightedInsight {
                    facts,
                    weight,
                    budget_tokens: budget.0,
                }
            })
            .collect();
        order_brief(&mut index);
        let mut files = rendered.files;
        let text = render_index(&index);
        files.push(EvidenceFile {
            path: "INDEX.md".into(),
            lines: text.lines().count(),
            text,
        });
        let briefs: Vec<InsightBrief> = index
            .iter()
            .map(|item| {
                let facts = &item.facts;
                let w = item.weight;
                let budget = TokenBudget(item.budget_tokens);
                let mut detail = match serde_json::to_value(facts) {
                    Ok(serde_json::Value::Object(detail)) => detail,
                    _ => JsonObject::new(),
                };
                // The brief carries the id itself.
                detail.remove("insight_id");
                detail.insert("weight".into(), json!(w));
                detail.insert("budget_tokens".into(), json!(budget.0));
                InsightBrief {
                    insight_id: nocturne_curator_agent::ipc::InsightId(facts.insight_id.0.clone()),
                    detail,
                }
            })
            .collect();
        let stats = self.corpus.stats(&scope);
        let snapshot = repo.and_then(|r| self.snapshots.get(r)).cloned();
        // The repository's feedback, or that of each repository (or none) the person's insights
        // come from.
        let sources: BTreeSet<Option<String>> = match repo {
            Some(r) => BTreeSet::from([Some(r.as_str().to_owned())]),
            None => members
                .iter()
                .flat_map(|p| match &p.repo {
                    Some(r) => vec![Some(r.clone())],
                    None => p.piece_repos.iter().cloned().collect(),
                })
                .map(|r| r.map(String::from))
                .collect(),
        };
        let fed = scope_feedback(self.feedback, repo, &sources);
        // A dismissed insight is named by the insight of this run that means the same.
        let dismissed: Vec<String> = members
            .iter()
            .filter(|p| {
                let intent = p.intent();
                fed.dismissed_insights
                    .iter()
                    .any(|d| same_intent(&intent, d))
            })
            .map(|p| p.evidence.id.0.clone())
            .collect();
        let ctx = BatchContext {
            org: OrgId("local".into()),
            run_day: self.now,
            citations: self.live.clone(),
            insights: members
                .iter()
                .map(|p| (p.evidence.id.clone(), p.cited.iter().cloned().collect()))
                .collect(),
            insight_prompts: members
                .iter()
                .map(|p| {
                    let by_piece = p
                        .prompts
                        .iter()
                        .map(|(piece, hashes)| {
                            (
                                piece.clone(),
                                hashes.iter().cloned().map(PromptHash).collect(),
                            )
                        })
                        .collect();
                    (p.evidence.id.clone(), by_piece)
                })
                .collect(),
            insight_problems: members
                .iter()
                .map(|p| {
                    let problems = p
                        .evidence
                        .entries
                        .iter()
                        .filter(|e| e.kind == EntryKind::Problem)
                        .map(|e| e.piece.clone())
                        .collect();
                    (p.evidence.id.clone(), problems)
                })
                .collect(),
            corpus: CorpusStats {
                eligible_pieces: stats.eligible_pieces,
                uploaders: stats.users,
            },
            weight: self.weigher.config,
            batch_budget_tokens: budgets
                .values()
                .map(|(_, b)| *b)
                .max()
                .unwrap_or(TokenBudget(0)),
            dismissals: fed.dismissals,
            checkout: snapshot.as_ref().map(|s| s.index.clone()),
            personal: BTreeMap::from([(
                OwnerId(OWNER.to_owned()),
                self.personal.inventory.clone(),
            )]),
            documented: BTreeSet::new(),
            frozen: self.personal.frozen.clone(),
        };
        let name = scope_name(repo);
        let leftover = match carried.is_empty() {
            true => String::new(),
            false => format!(", {} left over by repository scopes", carried.len()),
        };
        let count = briefs.len();
        self.llm
            .note(&format!("curating {count} insights for {name}{leftover}"));
        let trajectory = match self.writer {
            Some(w) => Some(Trajectory {
                id: w.store().open_trajectory(w.run_id(), &scope_key(repo))?,
                writer: w,
            }),
            None => None,
        };
        let outcome = curate(
            self.llm,
            self.config,
            repo,
            ctx,
            snapshot,
            ScopeWork {
                ledger: Arc::clone(&self.ledger),
                insights: briefs,
                evidence: files,
                carried,
                floor: self.floor,
                modified: self.personal.modified.clone(),
                rejected: fed.rejected,
                dismissed,
                merged: merged_proposals(self.feedback, repo),
                // Only a person's own brief names the repository skills they have.
                repo_skill_names: match repo {
                    Some(_) => Vec::new(),
                    None => self
                        .personal
                        .inventory
                        .repo_skills
                        .iter()
                        .cloned()
                        .collect(),
                },
            },
            trajectory.as_ref(),
        )
        .await;
        if let Some(t) = &trajectory {
            let ended = match &outcome.failure {
                Some(reason) => json!({"kind": "failed", "reason": reason}),
                None => json!({
                    "kind": "done",
                    "skipped": outcome.skipped.iter().map(|s| json!({
                        "insight_id": t.writer.insight_id(&s.insight_id.0),
                        "category": skip_name(s.category),
                        "detail": s.detail,
                    })).collect::<Vec<_>>(),
                }),
            };
            t.writer.store().close_trajectory(&t.id, &ended)?;
        }
        self.llm.advance();
        Ok(outcome)
    }
}

/// The hash of each prompt the person typed in the piece, by its position in the whole
/// session, as the cloud hashes an uploaded one (`nocturnePromptHash`).
fn prompt_hashes(session: &Session) -> BTreeMap<u32, String> {
    let id = base_session(&session.id);
    session
        .events
        .iter()
        .filter(|e| e.role == Role::User)
        .enumerate()
        .filter_map(|(k, e)| {
            let position = u32::try_from(session.first_prompt + k).ok()?;
            let key = serde_json::to_string(&json!([id, position, e.text])).ok()?;
            Some((position, sha256_hex(key.as_bytes())))
        })
        .collect()
}

/// The prompts behind an insight's entries, by piece, each `<user>:<hash>` as the cloud's
/// `intentPromptsByPiece`: a piece with an entry that names none is left out.
fn insight_prompts(
    members: &[&(Entry, usize)],
    mined: &[Mined],
) -> BTreeMap<PieceKey, BTreeSet<String>> {
    let mut found: BTreeMap<PieceKey, Option<BTreeSet<String>>> = BTreeMap::new();
    for (entry, i) in members {
        let m = &mined[*i];
        let own = match &m.saved_hashes {
            Some(hashes) => hashes
                .get(entry.id.rsplit(':').next().unwrap_or_default())
                .cloned()
                .unwrap_or_default(),
            None => hashes_of(&m.prompt_hashes, &entry.prompts),
        };
        let slot = found
            .entry(mined[*i].key.clone())
            .or_insert_with(|| Some(BTreeSet::new()));
        match (slot.as_mut(), own.is_empty()) {
            (Some(known), false) => known.extend(own.iter().map(|h| format!("{OWNER}:{h}"))),
            _ => *slot = None,
        }
    }
    found
        .into_iter()
        .filter_map(|(piece, prompts)| Some((piece, prompts?)))
        .collect()
}

fn scope_name(repo: Option<&CanonicalRepo>) -> String {
    repo.map_or_else(|| "personal".to_owned(), |r| format!("repo:{}", r.as_str()))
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
    labels: PromptLabels,
    before: Option<Record>,
    continuing: bool,
    floor: Option<NextIds>,
    triage_prompt: Option<String>,
    kept: Option<Triage>,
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

struct Reviewed {
    outcome: PieceOutcome,
    triage: Option<Triage>,
    prompt_chars: usize,
}

async fn review_piece<L: Llm>(
    llm: &Metered<L>,
    model: &str,
    artifacts: &Artifacts,
    job: MinerJob,
    client: Option<&DecisionClient>,
    may_leave_empty: bool,
    store: Option<&dyn crate::store::Store>,
) -> Result<Reviewed, StoreError> {
    let triage = if let Some(client) = client {
        let verdict = triage_piece(
            client,
            job.triage_prompt.as_ref().unwrap_or(&job.prompt.user),
            may_leave_empty,
            job.kept.clone(),
        )
        .await;
        let next_ids = job
            .floor
            .or_else(|| job.before.as_ref().map(|r| r.next_ids))
            .unwrap_or_default();
        match (TriagedReview { verdict, next_ids }).advance() {
            ReviewAction::Withdraw => {
                return Ok(Reviewed {
                    outcome: PieceOutcome::Private,
                    triage: None,
                    prompt_chars: 0,
                });
            }
            ReviewAction::Save { record, triage } => {
                return Ok(Reviewed {
                    outcome: PieceOutcome::Record(record),
                    triage: Some(triage),
                    prompt_chars: 0,
                });
            }
            ReviewAction::CallMiner { remember, triage } => {
                if remember && let Some(store) = store {
                    store.keep_triage(&job.piece, &triage)?;
                }
                Some(triage)
            }
        }
    } else {
        None
    };
    let (mut answers, mut errors) = (Vec::new(), Vec::new());
    let mut outcome = PieceOutcome::Failed;
    // One retry for an answer without JSON; a transport failure was retried below.
    let mut retried = false;
    loop {
        let request = ChatRequest::prompt(model, job.prompt.clone());
        let reply = match llm.chat(Stage::Miner, request).await {
            Ok(reply) => reply,
            Err(e) => {
                errors.push(e.to_string());
                let command = MinerAttempt {
                    retried,
                    failure: MinerFailure::Provider,
                }
                .advance();
                if command == MinerCommand::Retry {
                    retried = true;
                    continue;
                }
                break;
            }
        };
        answers.push(reply.content);
        let answer = answers.last().map_or("", String::as_str);
        let prev = job.before.as_ref().filter(|_| job.continuing);
        let floor = job.floor.unwrap_or_default();
        match parse_miner_answer(answer, prev, floor, job.labels) {
            Ok(MinerOutcome::Record(mut record)) => {
                if let Some(old) = &job.before
                    && let Err(reason) = record.reconcile_ids(old)
                {
                    errors.push(reason.to_owned());
                    break;
                }
                outcome = PieceOutcome::Record(record);
                break;
            }
            Ok(MinerOutcome::Skip(_)) => {
                outcome = PieceOutcome::Private;
                break;
            }
            Err(e) => {
                errors.push(e.to_string());
                let command = MinerAttempt {
                    retried,
                    failure: MinerFailure::NoJson,
                }
                .advance();
                if command != MinerCommand::Retry {
                    break;
                }
                retried = true;
            }
        }
    }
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
    Ok(Reviewed {
        outcome,
        triage,
        prompt_chars: job.prompt.system.len() + job.prompt.user.len(),
    })
}

async fn group_answer<L: Llm, T>(
    llm: &Metered<L>,
    model: &str,
    call: &nocturne_core::Call,
    log: &mut GrouperCallArtifact,
    mut apply: impl FnMut(&str) -> Result<T, nocturne_core::NocturneError>,
) -> Result<T, RunError> {
    let mut previous = None;
    loop {
        let request = ChatRequest::prompt(model, call.prompt.clone());
        let reply = llm.chat(Stage::Grouper, request).await.map_err(|err| {
            log.errors.push(err.to_string());
            RunError::Grouper(format!("The model call {} failed: {err}", call.id))
        })?;
        log.answers.push(reply.content);
        let rejected = if reply.truncated {
            log.errors.push("output token limit".into());
            Rejection::Length
        } else {
            match apply(log.answers.last().expect("just pushed")) {
                Ok(output) => {
                    log.applied = true;
                    return Ok(output);
                }
                Err(e @ nocturne_core::NocturneError::NoJson(_)) => {
                    log.errors.push(e.to_string());
                    Rejection::NoJson
                }
                Err(e) => return Err(RunError::Grouper(e.to_string())),
            }
        };
        let attempt = GroupAttempt {
            id: call.id.clone(),
            previous,
            rejected,
        };
        match attempt.advance() {
            GroupCommand::Retry { previous: reason } => previous = Some(reason),
            GroupCommand::Fail { message } => return Err(RunError::Grouper(message)),
        }
    }
}

impl<L: Llm> LocalRun<'_, L> {
    async fn group(
        &mut self,
        history: &mut PreparedGroup,
        work: &Work,
    ) -> Result<GroupWork, RunError> {
        let (config, llm, counts, thresholds) =
            (self.config, &self.llm, &mut self.counts, &self.thresholds);
        let PreparedGroup {
            plan,
            entries,
            active,
            ..
        } = history;
        counts.lanes = plan.lanes.len();
        counts.grouper_calls = plan.lanes.len();
        llm.begin(Stage::Grouper, "calls", counts.grouper_calls);

        let gate = Arc::new(Semaphore::new(config.jobs.get().min(work.limit)));
        let mut tasks = JoinSet::new();
        let mut lanes: BTreeMap<_, _> =
            prepare_lanes(plan, entries.values().map(|(e, _)| e), active, *thresholds)
                .into_iter()
                .map(|input| (input.lane.0.clone(), input))
                .collect();
        for id in &work.ids {
            let input = lanes.remove(id).ok_or(MISSING)?;
            let (llm, model, gate, artifacts) = (
                Arc::clone(llm),
                config.models.grouper.clone(),
                Arc::clone(&gate),
                config.artifacts.clone(),
            );
            let file = format!("grouper/{}.json", slug(&input.lane.0));
            let lane_name = input.lane.0.clone();
            tasks.spawn(async move {
                let _permit = gate
                    .acquire_owned()
                    .await
                    .map_err(|e| RunError::Grouper(e.to_string()))?;
                let mut state = GrouperState::new(input);
                let mut log = GrouperArtifact {
                    lane: lane_name,
                    calls: Vec::new(),
                    output: None,
                };
                while let Some(call) = state.next_call() {
                    let mut entry = GrouperCallArtifact {
                        call: call.id.clone(),
                        answers: Vec::new(),
                        errors: Vec::new(),
                        applied: false,
                    };
                    let result = group_answer(&llm, &model, &call, &mut entry, |answer| {
                        state.apply(&call.id, answer)
                    })
                    .await;
                    log.calls.push(entry);
                    artifacts.write(&file, &log);
                    result?;
                    llm.advance();
                }
                let output = state.finish().expect("every call was applied");
                log.output = Some(output.clone());
                artifacts.write(&file, &log);
                Ok::<_, RunError>(output)
            });
        }
        let mut outputs = Vec::new();
        while let Some(result) = tasks.join_next().await {
            outputs.push(result.map_err(|e| RunError::Grouper(e.to_string()))??);
        }
        let completed = outputs.iter().map(|o| o.lane.0.clone()).collect();
        let merged = merge(plan, outputs, thresholds)?;
        let active = std::mem::take(active);
        let ids = (active.len() + 1..).map(|n| InsightId(format!("I{n:03}")));
        let insights = after_lanes(active, merged, ids).map_err(|e| RunError::Grouper(e.into()))?;
        let consolidation = Consolidation {
            lane_repos: plan.lanes.iter().map(|lane| lane.repo.clone()).collect(),
            entry_repos: entries
                .iter()
                .map(|(id, (e, _))| (id.clone(), e.canonical_repo.clone()))
                .collect(),
            insights,
        };
        let calls = consolidation.calls();
        Ok(GroupWork {
            completed,
            insights: consolidation.insights,
            calls,
            merges: Vec::new(),
        })
    }

    async fn consolidate(
        &mut self,
        grouped: &mut GroupWork,
        work: &Work,
    ) -> Result<Vec<String>, RunError> {
        self.counts.grouper_calls += work.ids.len();
        let gate = Arc::new(Semaphore::new(self.config.jobs.get().min(work.limit)));
        let mut calls: BTreeMap<_, _> = grouped
            .calls
            .drain(..)
            .map(|t| (t.call.id.clone(), t))
            .collect();
        let mut tasks = JoinSet::new();
        for id in &work.ids {
            let task = calls.remove(id).ok_or(MISSING)?;
            let (llm, model, artifacts, gate) = (
                self.llm.clone(),
                self.config.models.grouper.clone(),
                self.config.artifacts.clone(),
                gate.clone(),
            );
            tasks.spawn(async move {
                let _permit = gate
                    .acquire_owned()
                    .await
                    .map_err(|e| RunError::Grouper(e.to_string()))?;
                let mut log = GrouperCallArtifact {
                    call: task.call.id.clone(),
                    answers: vec![],
                    errors: vec![],
                    applied: false,
                };
                let result = group_answer(&llm, &model, &task.call, &mut log, |answer| {
                    parse_consolidate_answer(&task.items, answer)
                })
                .await;
                artifacts.write(&format!("grouper/{}.json", slug(&task.call.id)), &log);
                Ok::<_, RunError>((task.call.id, result?))
            });
        }
        let mut replies = BTreeMap::new();
        while let Some(result) = tasks.join_next().await {
            let (id, merges) = result.map_err(|e| RunError::Grouper(e.to_string()))??;
            replies.insert(id, merges);
        }
        let completed = replies.keys().cloned().collect();
        for id in &work.ids {
            grouped.merges.extend(replies.remove(id).ok_or(MISSING)?);
        }
        Ok(completed)
    }
}

#[cfg(test)]
fn plan(
    unseen: Vec<Entry>,
    now: Day,
    embed: impl Fn(&str) -> Option<Vec<f64>>,
) -> Result<LanePlan, RunError> {
    plan_history(unseen, Vec::new(), Vec::new(), now, embed)
}

fn plan_history(
    unseen: Vec<Entry>,
    earlier: Vec<Entry>,
    insights: Vec<InsightFacts>,
    now: Day,
    embed: impl Fn(&str) -> Option<Vec<f64>>,
) -> Result<LanePlan, RunError> {
    let input = LanesInput {
        unseen,
        earlier,
        insights,
        now,
        embeddings: Embeddings::Pending,
        config: LaneConfig::default(),
    };
    let requests = match plan_lanes(input.clone())? {
        LanesOutcome::Plan(plan) => return Ok(plan),
        LanesOutcome::EmbeddingsRequired(requests) => requests,
    };
    let vectors = requests
        .into_iter()
        .map(|r| ItemVector {
            vector: embed(&r.text),
            id: r.id,
        })
        .collect();
    match plan_lanes(LanesInput {
        embeddings: Embeddings::Final(vectors),
        ..input
    })? {
        LanesOutcome::Plan(plan) => Ok(plan),
        LanesOutcome::EmbeddingsRequired(_) => Err(RunError::EmbeddingsAfterFinalPass),
    }
}

/// One lane's Grouper call as `grouper/<lane>.json` keeps it, rewritten after each answer.
#[derive(Serialize)]
struct GrouperArtifact {
    lane: String,
    calls: Vec<GrouperCallArtifact>,
    output: Option<GrouperLaneOutput>,
}

#[derive(Serialize)]
struct GrouperCallArtifact {
    call: String,
    answers: Vec<String>,
    errors: Vec<String>,
    applied: bool,
}

/// A scope's stored trajectory, which its turns are written to as they come.
pub(crate) struct Trajectory<'a> {
    pub id: String,
    pub writer: &'a Writer,
}

/// What a scope's agent is given besides its context: the index and the files it points into.
struct ScopeWork {
    ledger: Arc<Mutex<RunLedger>>,
    insights: Vec<InsightBrief>,
    evidence: Vec<EvidenceFile>,
    /// The insights a repository scope left over for this one.
    carried: Vec<String>,
    floor: TeamFloor,
    /// When each of the person's own files last changed.
    modified: BTreeMap<PersonalPath, String>,
    /// The person's rejected items of the scope's sources, `{change, target, feedback}`.
    rejected: Vec<serde_json::Value>,
    /// The insights of this run that mean the same as one the person dismissed.
    dismissed: Vec<String>,
    /// The scope's proposals that landed: applied and not undone.
    merged: Vec<nocturne_curator_agent::ipc::MergedProposal>,
    repo_skill_names: Vec<String>,
}

async fn curate<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    repo: Option<&CanonicalRepo>,
    ctx: BatchContext,
    snapshot: Option<Arc<Snapshot>>,
    work: ScopeWork,
    trajectory: Option<&Trajectory<'_>>,
) -> ScopeOutcome {
    let ScopeWork {
        ledger,
        insights,
        evidence,
        carried,
        floor,
        modified,
        rejected,
        dismissed,
        merged,
        repo_skill_names,
    } = work;
    let ids: Vec<String> = insights.iter().map(|b| b.insight_id.0.clone()).collect();
    let corpus_stats = json!({
        "eligible_pieces": ctx.corpus.eligible_pieces,
        "uploaders": ctx.corpus.uploaders,
    });
    let budgets = json!({
        "batch_budget_tokens": ctx.batch_budget_tokens.0,
        "max_tokens": ctx.weight.max_tokens,
        "context_cap_tokens": ctx.weight.context_cap_tokens,
    });
    let host = Arc::new(Mutex::new(ScopeHost::new(
        ctx,
        floor,
        OwnerId(OWNER.to_owned()),
        snapshot.clone(),
        modified,
        ledger,
    )));
    let dir = format!("curator/{}", slug(&scope_name(repo)));
    config.artifacts.write(
        &format!("{dir}/input.json"),
        &json!({
            "scope": scope_name(repo),
            "corpus_stats": corpus_stats,
            "budgets": budgets,
            "insights": insights,
            "rejected_feedback": rejected,
            "dismissed_insight_keys": dismissed,
            "merged_proposals": merged,
            "repo_skill_names": repo_skill_names,
            "context_window_tokens": config.curator_context_window,
        }),
    );
    let finish = |failure: Option<String>, skipped| {
        let log = std::mem::take(&mut host.lock().unwrap_or_else(|p| p.into_inner()).log);
        let outcome = ScopeOutcome {
            scope: scope_name(repo),
            insights: ids.clone(),
            failure,
            skipped,
            carried: carried.clone(),
            log,
        };
        config
            .artifacts
            .write(&format!("{dir}/outcome.json"), &outcome);
        outcome
    };

    let evidence_dir = match write_evidence(config.artifacts.root(), &dir, &evidence) {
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
        commit_sha: snapshot.as_ref().map(|s| s.commit.clone()),
        repo_root: snapshot.as_ref().map(|s| s.root.clone()),
        corpus_stats: into_object(corpus_stats),
        insights,
        budgets: into_object(budgets),
        rejected_feedback: rejected,
        dismissed_insight_keys: dismissed,
        merged_proposals: merged,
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
    use std::collections::BTreeSet;

    use nocturne_core::EntryKind;
    use nocturne_core::partition::LeafId;

    use super::*;

    /// `n` problems of one repository from `n` sessions, about two topics.
    /// The Grouper's items per call, as `nocturne_core::grouper::PER_CALL` has it.
    const PER_CALL: usize = 120;
    /// A cold start over two calls of each topic.
    const OVER_TWO_CALLS: usize = PER_CALL * 2 + 10;

    fn cold_start(n: usize) -> Vec<Entry> {
        let remote = "git@github.com:acme/demo.git";
        (0..n)
            .map(|i| Entry {
                id: format!("s{i:04}:p0"),
                kind: EntryKind::Problem,
                session: format!("s{i:04}"),
                day: "2026-12-15".into(),
                repo: remote.into(),
                canonical_repo: nocturne_core::canonical_repo(remote),
                project: "demo".into(),
                person: "dev".into(),
                text: match i % 2 {
                    0 => "the deploy login expired mid release".into(),
                    _ => "the test database migration ran twice".into(),
                },
                quote: String::new(),
                needed: String::new(),
                skill: String::new(),
                content_hash: Default::default(),
                prompts: Vec::new(),
            })
            .collect()
    }

    fn now() -> Day {
        Day::try_from("2026-12-16").unwrap()
    }

    fn assert_each_once_within_a_call(plan: &LanePlan, n: usize) {
        let mut seen = BTreeSet::new();
        for lane in &plan.lanes {
            assert!((1..=PER_CALL).contains(&lane.unseen.len()), "{}", lane.id.0);
            assert!(lane.unseen.iter().all(|k| seen.insert(k.clone())));
        }
        assert_eq!(seen.len(), n);
    }

    #[test]
    fn a_cold_start_without_embeddings_splits_by_id() {
        let plan = plan(cold_start(OVER_TWO_CALLS), now(), |_| None).unwrap();
        assert!(
            plan.lanes
                .iter()
                .all(|l| !matches!(l.leaf, LeafId::Embedded(_)))
        );
        assert_each_once_within_a_call(&plan, OVER_TWO_CALLS);
    }

    #[test]
    fn injected_vectors_split_the_pool_and_entries_without_one_are_halved_by_id() {
        let entries = cold_start(OVER_TWO_CALLS);
        // The injected embedder knows only the login topic.
        let embed = |text: &str| text.contains("login").then(|| vec![1.0, 0.0]);
        let plan = plan(entries, now(), embed).unwrap();
        assert_each_once_within_a_call(&plan, OVER_TWO_CALLS);
        let kinds: BTreeSet<bool> = plan
            .lanes
            .iter()
            .map(|l| matches!(l.leaf, LeafId::Embedded(_)))
            .collect();
        assert_eq!(kinds, BTreeSet::from([true, false]));
    }

    #[test]
    fn a_pool_within_one_call_embeds_nothing() {
        let plan = plan(cold_start(60), now(), |_| panic!("no embedding needed")).unwrap();
        assert_eq!(plan.lanes.len(), 1);
        assert_eq!(plan.lanes[0].unseen.len(), 60);
    }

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
