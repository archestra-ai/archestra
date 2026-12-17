//! The run: mine every piece, group the entries lane by lane, weigh the insights against the
//! local corpus, then curate each scope with the agent over the host relay.

use std::collections::{BTreeMap, BTreeSet};
use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use dreamer_core::corpus::{Corpus, Day, PieceFacts, PieceKey, Scope, UserId, Window};
use dreamer_core::grouper::{GrouperLaneOutput, InsightKey, merge};
use dreamer_core::lanes::{EntryKey, LaneConfig, UnseenEntry, plan_lanes};
use dreamer_core::sink::{BatchContext, ContentHash, CorpusStats, LivePiece, OrgId, OwnerId};
use dreamer_core::weight::{LineBudget, PieceFriction, WeightConfig, WeightInputs, weight};
use dreamer_core::{
    AgentScope, CanonicalRepo, Entry, EntryKind, EntryOrigin, GrouperLaneInput, GrouperState,
    MinerOutcome, MinerPlan, NextIds, Prompt, PromptLabels, Record, Role, Thresholds,
    curator_agent_system_prompt, miner_prompt, parse_miner_answer, plan_review,
};
use dreamer_curator_agent::ipc::{BearerToken, CuratorInput, InsightBrief, InsightId, JsonObject};
use serde::Serialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::artifacts::{Artifacts, slug};
use crate::host::{Relay, ScopeHost, ScopeLog};
use crate::llm::{ChatRequest, Llm, Metered, Stage};
use crate::local::{
    InputError, OWNER, RepoMap, SessionQuery, Snapshot, personal_setup, read_sessions, today,
};

#[derive(Clone, Debug)]
pub struct Models {
    pub miner: String,
    pub grouper: String,
    pub curator: String,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub sessions: SessionQuery,
    pub repos: Vec<PathBuf>,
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
    /// The people a repository change needs, in place of the production floor (at least 2).
    pub min_people: Option<NonZeroU32>,
    /// Where each stage's answers are kept as they come.
    pub artifacts: Artifacts,
}

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error(transparent)]
    Input(#[from] InputError),
    #[error("lane planning: {0}")]
    Lanes(#[from] dreamer_core::lanes::LaneError),
    #[error("corpus: {0}")]
    Corpus(#[from] dreamer_core::corpus::CorpusError),
}

/// Counts of the run, by stage.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Counts {
    pub session_files: usize,
    pub pieces: usize,
    pub pieces_undated: usize,
    pub pieces_too_short: usize,
    /// Characters of the Miner prompts sent.
    pub miner_prompt_chars: usize,
    pub records: usize,
    pub skipped_private: usize,
    pub miner_failures: usize,
    pub entries: usize,
    pub lanes: usize,
    pub grouper_calls: usize,
    /// The longest lane in calls: lanes run in parallel, their calls one after the other.
    pub grouper_waves: usize,
    /// Calls that failed twice and were dropped (their entries stay ungrouped).
    pub grouper_calls_dropped: usize,
    pub insights: usize,
    pub scopes: usize,
    pub scope_failures: usize,
    pub resolve_abstained: usize,
    pub proposals_routed: usize,
    pub proposals_rejected: usize,
    pub insights_skipped_by_curator: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct InsightSummary {
    pub id: String,
    pub what: String,
    pub weight: f64,
    pub budget_lines: u32,
    pub pieces: usize,
    pub days: usize,
    pub canonical_repo: Option<CanonicalRepo>,
}

#[derive(Debug, Serialize)]
pub struct ScopeOutcome {
    /// `repo:<host/owner/repo>` or `personal`.
    pub scope: String,
    pub insights: Vec<String>,
    /// Why the agent run ended without a result, if it did.
    pub failure: Option<String>,
    pub skipped: Vec<dreamer_curator_agent::ipc::Skipped>,
    #[serde(flatten)]
    pub log: ScopeLog,
}

#[derive(Debug, Serialize)]
pub struct RunResult {
    pub counts: Counts,
    pub insights: Vec<InsightSummary>,
    pub scopes: Vec<ScopeOutcome>,
}

/// One mined piece: what the corpus and the sink need, the record if any.
struct Mined {
    key: PieceKey,
    day: Day,
    remote: String,
    canonical: Option<CanonicalRepo>,
    hash: ContentHash,
    friction: PieceFriction,
    recovered: u32,
    outcome: PieceOutcome,
}

enum PieceOutcome {
    TooShort,
    Private,
    Failed,
    Record(Record),
}

pub async fn run<L: Llm>(config: &Config, llm: Arc<Metered<L>>) -> Result<RunResult, RunError> {
    let now = today();
    let thresholds = Thresholds::default();
    let repos = RepoMap::open(&config.repos)?;
    // Before any paid call: a checkout that cannot be cloned fails the run for free.
    let mut snapshots: BTreeMap<CanonicalRepo, Arc<Snapshot>> = BTreeMap::new();
    for local in repos.iter() {
        snapshots.insert(local.canonical.clone(), Arc::new(Snapshot::take(local)?));
    }
    let set = read_sessions(&config.sessions, &repos)?;
    let mut counts = Counts {
        session_files: set.files,
        pieces: set.pieces.len(),
        pieces_undated: set.undated,
        ..Counts::default()
    };

    // Plan every piece first, so the size of the paid work is known before the first call.
    let mut mined = Vec::new();
    let mut prompts = Vec::new();
    for piece in &set.pieces {
        let plan = plan_review(&piece.session, &thresholds, None);
        let (outcome, hash) = match plan {
            MinerPlan::Fresh { part, checkpoint } | MinerPlan::Continue { part, checkpoint } => {
                let prompt = miner_prompt(&piece.session, part, None);
                counts.miner_prompt_chars += prompt.system.len() + prompt.user.len();
                prompts.push(MinerJob {
                    index: mined.len(),
                    piece: piece.session.id.clone(),
                    prompt,
                    labels: PromptLabels::of(&piece.session, part),
                });
                (PieceOutcome::Failed, checkpoint.hash)
            }
            MinerPlan::TooShort | MinerPlan::UpToDate => {
                (PieceOutcome::TooShort, ContentHash::default())
            }
        };
        mined.push(Mined {
            key: PieceKey(piece.session.id.clone()),
            day: piece.day,
            remote: piece.remote.clone(),
            canonical: piece.canonical.clone(),
            hash,
            friction: PieceFriction {
                tool_errors: piece.count(Role::Error),
                user_interruptions: piece.count(Role::Interrupted),
            },
            recovered: piece.count(Role::Recovered),
            outcome,
        });
    }
    counts.pieces_too_short = mined.len() - prompts.len();
    llm.note(&format!(
        "{} session files, {} pieces, {} to mine ({} prompt chars)",
        counts.session_files,
        counts.pieces,
        prompts.len(),
        counts.miner_prompt_chars
    ));

    llm.begin(Stage::Miner, "pieces", prompts.len());
    for (i, outcome) in mine(&llm, config, prompts).await {
        mined[i].outcome = outcome;
    }
    for m in &mined {
        match &m.outcome {
            PieceOutcome::Record(_) => counts.records += 1,
            PieceOutcome::Private => counts.skipped_private += 1,
            PieceOutcome::Failed => counts.miner_failures += 1,
            PieceOutcome::TooShort => {}
        }
    }

    // Entries, keyed per piece: the core's `<session prefix>:<id>` repeats across the
    // compaction pieces of one session.
    let mut entries: BTreeMap<String, (Entry, usize)> = BTreeMap::new();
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
        for mut entry in record.entries(&origin) {
            let local = entry.id.rsplit(':').next().unwrap_or_default().to_owned();
            entry.id = format!("s{i}:{local}");
            entries.insert(entry.id.clone(), (entry, i));
        }
    }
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

    let grouped = group(&llm, config, &thresholds, &entries, now, &mut counts).await?;

    // Weigh each insight against its scope's corpus, as the sink will.
    let weights = WeightConfig::default();
    let owner = UserId(OWNER.to_owned());
    let mut insights = Vec::new();
    let mut briefs: Vec<(
        Option<CanonicalRepo>,
        InsightBrief,
        LineBudget,
        Vec<PieceKey>,
    )> = Vec::new();
    // What the agent is shown of each piece: personal grounding is checked against it.
    let mut evidence_of: BTreeMap<PieceKey, Vec<String>> = BTreeMap::new();
    for (n, insight) in grouped.iter().enumerate() {
        let id = format!("I{:03}", n + 1);
        let members: Vec<&(Entry, usize)> = insight
            .entries
            .iter()
            .filter_map(|e| entries.get(e))
            .collect();
        let pieces: BTreeSet<usize> = members.iter().map(|(_, i)| *i).collect();
        let cited: Vec<PieceKey> = pieces.iter().map(|i| mined[*i].key.clone()).collect();
        let days: BTreeSet<Day> = pieces.iter().map(|i| mined[*i].day).collect();
        let repos: BTreeSet<Option<CanonicalRepo>> =
            pieces.iter().map(|i| mined[*i].canonical.clone()).collect();
        let repo = match repos.into_iter().collect::<Vec<_>>().as_slice() {
            [Some(repo)] => Some(repo.clone()),
            _ => None,
        };
        let scope = repo
            .clone()
            .map_or_else(|| Scope::Personal(owner.clone()), Scope::Repo);
        let newest = days.last().copied().unwrap_or(now);
        let w = weight(
            &WeightInputs {
                support: corpus.support(&scope, &cited),
                distinct_users: 1,
                distinct_days: u32::try_from(days.len()).unwrap_or(u32::MAX),
                age_days: now.days_since(newest) as f64,
                frictions: corpus.frictions(&scope, &cited),
                severities: Vec::new(),
            },
            &weights,
        )
        .unwrap_or_else(|_| dreamer_core::weight::Weight::new(0.0).expect("0 is a weight"));
        let budget = weights.budget(w);
        insights.push(InsightSummary {
            id: id.clone(),
            what: insight.what.clone(),
            weight: w.value(),
            budget_lines: budget.0,
            pieces: pieces.len(),
            days: days.len(),
            canonical_repo: repo.clone(),
        });
        for (e, i) in &members {
            evidence_of
                .entry(mined[*i].key.clone())
                .or_default()
                .extend([e.text.clone(), e.quote.clone(), e.needed.clone()]);
        }
        let evidence: Vec<_> = members
            .iter()
            .map(|(e, i)| {
                json!({
                    "piece": mined[*i].key.0,
                    "kind": match e.kind { EntryKind::Task => "task", EntryKind::Problem => "problem" },
                    "text": e.text,
                    "quote": e.quote,
                    "needed": e.needed,
                    "skill": e.skill,
                    "day": e.day,
                })
            })
            .collect();
        let detail = json!({
            "what": insight.what,
            "weight": w.value(),
            "budget_lines": budget.0,
            "sessions": pieces.len(),
            "days": days.len(),
            "evidence": evidence,
        });
        let serde_json::Value::Object(detail) = detail else {
            unreachable!("json! of an object literal");
        };
        briefs.push((
            repo,
            InsightBrief {
                insight_id: InsightId(id),
                detail,
            },
            budget,
            cited,
        ));
    }
    counts.insights = insights.len();
    config.artifacts.write("insights.json", &insights);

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
                    content_hash: m.hash.clone(),
                    friction: m.friction,
                    severities: Vec::new(),
                    evidence: evidence_of
                        .get(&m.key)
                        .map(|texts| texts.join("\n"))
                        .unwrap_or_default(),
                },
            )
        })
        .collect();
    let (inventory, personal_frozen) = personal_setup(&config.home, dreamer_core::sha256_hex);

    // A repo's insights go to its checkout's scope; the rest to the person's own setup.
    type ScopeBriefs = Vec<(InsightBrief, LineBudget, Vec<PieceKey>)>;
    let mut scopes: BTreeMap<Option<CanonicalRepo>, ScopeBriefs> = BTreeMap::new();
    for (repo, brief, budget, cited) in briefs {
        let repo = repo.filter(|r| snapshots.contains_key(r));
        scopes.entry(repo).or_default().push((brief, budget, cited));
    }
    let mut outcomes = Vec::new();
    llm.begin(Stage::Curator, "scopes", scopes.len());
    for (repo, scope_briefs) in scopes {
        let scope = repo
            .clone()
            .map_or_else(|| Scope::Personal(owner.clone()), Scope::Repo);
        let stats = corpus.stats(&scope);
        let snapshot = repo.as_ref().and_then(|r| snapshots.get(r)).cloned();
        let ctx = BatchContext {
            org: OrgId("local".into()),
            run_day: now,
            citations: live.clone(),
            insights: scope_briefs
                .iter()
                .map(|(b, _, cited)| {
                    (
                        dreamer_core::sink::InsightId(b.insight_id.0.clone()),
                        cited.iter().cloned().collect(),
                    )
                })
                .collect(),
            // No dismissals run locally: what prompts an insight comes from is never compared.
            insight_prompts: BTreeMap::new(),
            corpus: CorpusStats {
                eligible_pieces: stats.eligible_pieces,
                uploaders: stats.users,
            },
            weight: weights,
            team_people: u32::try_from(thresholds.team_people).unwrap_or(u32::MAX),
            local_team_floor: config.min_people,
            batch_budget: scope_briefs
                .iter()
                .map(|(_, b, _)| *b)
                .max()
                .unwrap_or(LineBudget(0)),
            dismissals: Vec::new(),
            dismissed_fingerprints: BTreeSet::new(),
            checkout: snapshot.as_ref().map(|s| s.index.clone()),
            personal: BTreeMap::from([(OwnerId(OWNER.to_owned()), inventory.clone())]),
            documented: BTreeSet::new(),
            frozen: personal_frozen.clone(),
        };
        let briefs: Vec<InsightBrief> = scope_briefs.into_iter().map(|(b, _, _)| b).collect();
        llm.note(&format!(
            "curating {} insights for {}",
            briefs.len(),
            scope_name(repo.as_ref())
        ));
        let outcome = curate(&llm, config, repo.as_ref(), ctx, snapshot, briefs).await;
        llm.advance();
        outcomes.push(outcome);
    }

    counts.scopes = outcomes.len();
    for o in &outcomes {
        counts.scope_failures += usize::from(o.failure.is_some());
        counts.resolve_abstained += o.log.abstained.len();
        counts.proposals_routed += o.log.routed.len();
        counts.proposals_rejected += o.log.rejected.len();
        counts.insights_skipped_by_curator += o.skipped.len();
    }
    Ok(RunResult {
        counts,
        insights,
        scopes: outcomes,
    })
}

fn scope_name(repo: Option<&CanonicalRepo>) -> String {
    repo.map_or_else(|| "personal".to_owned(), |r| format!("repo:{}", r.as_str()))
}

struct MinerJob {
    index: usize,
    piece: String,
    prompt: Prompt,
    labels: PromptLabels,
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

async fn mine<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    jobs: Vec<MinerJob>,
) -> Vec<(usize, PieceOutcome)> {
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
            let mut outcome = PieceOutcome::Failed;
            // One retry for an answer without JSON; a transport failure was retried below.
            for _ in 0..2 {
                let request = ChatRequest::prompt(&model, job.prompt.clone());
                let reply = match llm.chat(Stage::Miner, request).await {
                    Ok(reply) => reply,
                    Err(e) => {
                        errors.push(e.to_string());
                        break;
                    }
                };
                answers.push(reply.content);
                let answer = answers.last().map_or("", String::as_str);
                match parse_miner_answer(answer, None, NextIds::default(), job.labels) {
                    Ok(MinerOutcome::Record(record)) => {
                        outcome = PieceOutcome::Record(record);
                        break;
                    }
                    Ok(MinerOutcome::Skip(_)) => {
                        outcome = PieceOutcome::Private;
                        break;
                    }
                    Err(e) => errors.push(e.to_string()),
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
            llm.advance();
            (job.index, outcome)
        });
    }
    tasks.join_all().await
}

async fn group<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    thresholds: &Thresholds,
    entries: &BTreeMap<String, (Entry, usize)>,
    now: Day,
    counts: &mut Counts,
) -> Result<Vec<dreamer_core::grouper::GroupedInsight>, RunError> {
    let unseen: Vec<UnseenEntry> = entries
        .values()
        .filter_map(|(e, _)| {
            Some(UnseenEntry {
                key: EntryKey(e.id.clone()),
                day: Day::try_from(e.day.as_str()).ok()?,
                canonical_repo: e.canonical_repo.clone(),
            })
        })
        .collect();
    // A local run starts with no stored insights, so every repo fits one lane (K = 1).
    let plan = plan_lanes(unseen, Vec::new(), now, &LaneConfig::default())?;
    counts.lanes = plan.lanes.len();
    counts.grouper_waves = plan.lanes.iter().map(|l| l.calls.len()).max().unwrap_or(0);
    counts.grouper_calls = plan.lanes.iter().map(|l| l.calls.len()).sum();
    llm.begin(Stage::Grouper, "calls", counts.grouper_calls);

    let dropped = Arc::new(Mutex::new(0usize));
    let mut tasks = JoinSet::new();
    for lane in &plan.lanes {
        let input = GrouperLaneInput {
            lane: lane.id.clone(),
            insights: Vec::new(),
            earlier: Vec::new(),
            calls: lane
                .calls
                .iter()
                .map(|call| call.iter().map(|k| entries[&k.0].0.clone()).collect())
                .collect(),
            thresholds: *thresholds,
        };
        let (llm, model, dropped, artifacts) = (
            Arc::clone(llm),
            config.models.grouper.clone(),
            Arc::clone(&dropped),
            config.artifacts.clone(),
        );
        let file = format!("grouper/{}.json", slug(&lane.id.0));
        let lane_name = lane.id.0.clone();
        tasks.spawn(async move {
            let mut state = GrouperState::new(input);
            let mut log = GrouperArtifact {
                lane: lane_name,
                calls: Vec::new(),
                output: None,
            };
            while let Some(call) = state.next_call() {
                let mut applied = false;
                let mut entry = GrouperCallArtifact {
                    call: call.id.clone(),
                    answers: Vec::new(),
                    errors: Vec::new(),
                    applied: false,
                };
                for _ in 0..2 {
                    let request = ChatRequest::prompt(&model, call.prompt.clone());
                    let reply = match llm.chat(Stage::Grouper, request).await {
                        Ok(reply) => reply,
                        Err(e) => {
                            entry.errors.push(e.to_string());
                            break;
                        }
                    };
                    let result = state.apply(&call.id, &reply.content);
                    entry.answers.push(reply.content);
                    match result {
                        Ok(()) => {
                            applied = true;
                            break;
                        }
                        Err(e) => entry.errors.push(e.to_string()),
                    }
                }
                if !applied {
                    // An empty answer groups nothing: the lane goes on without this call.
                    *dropped.lock().unwrap_or_else(|p| p.into_inner()) += 1;
                    state
                        .apply(&call.id, "{}")
                        .expect("an empty answer applies to the waiting call");
                }
                entry.applied = applied;
                log.calls.push(entry);
                artifacts.write(&file, &log);
                llm.advance();
            }
            let output = state.finish().expect("every call was applied");
            log.output = Some(output.clone());
            artifacts.write(&file, &log);
            output
        });
    }
    let outputs: Vec<GrouperLaneOutput> = tasks.join_all().await;
    counts.grouper_calls_dropped = *dropped.lock().unwrap_or_else(|p| p.into_inner());
    let merged = merge(&plan, outputs, thresholds)?;
    Ok(merged
        .into_iter()
        .filter(|i| matches!(i.key, InsightKey::New { .. }))
        .collect())
}

/// One lane's Grouper calls as `grouper/<lane>.json` keeps them, rewritten after each call.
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

async fn curate<L: Llm>(
    llm: &Arc<Metered<L>>,
    config: &Config,
    repo: Option<&CanonicalRepo>,
    ctx: BatchContext,
    snapshot: Option<Arc<Snapshot>>,
    insights: Vec<InsightBrief>,
) -> ScopeOutcome {
    let ids: Vec<String> = insights.iter().map(|b| b.insight_id.0.clone()).collect();
    let corpus_stats = json!({
        "eligible_pieces": ctx.corpus.eligible_pieces,
        "uploaders": ctx.corpus.uploaders,
    });
    let budgets = json!({
        "batch_lines": ctx.batch_budget.0,
        "rule_max_lines": ctx.weight.rule_max_lines,
        "setup_max_lines": ctx.weight.setup_max_lines,
    });
    let host = Arc::new(Mutex::new(ScopeHost::new(
        ctx,
        OwnerId(OWNER.to_owned()),
        snapshot.clone(),
    )));
    let dir = format!("curator/{}", slug(&scope_name(repo)));
    config.artifacts.write(
        &format!("{dir}/input.json"),
        &json!({
            "scope": scope_name(repo),
            "corpus_stats": corpus_stats,
            "budgets": budgets,
            "insights": insights,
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
            log,
        };
        config
            .artifacts
            .write(&format!("{dir}/outcome.json"), &outcome);
        outcome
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
        log: crate::host::TurnLog::new(config.artifacts.clone(), dir.clone()),
    });
    let server = tokio::spawn(relay.serve(listener));

    let scope = match repo {
        Some(_) => AgentScope::Repo,
        None => AgentScope::Personal,
    };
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
        rejected_feedback: Vec::new(),
        dismissed_insight_keys: Vec::new(),
        system_prompt: curator_agent_system_prompt(scope),
        model: config.models.curator.clone(),
        max_turns: config.curator_max_turns,
        timeout_secs: config.curator_timeout_secs,
        context_window_tokens: config.curator_context_window,
    };
    // The agent runs in this process: the binary's main only adds the stdin/stdout shell.
    let result = dreamer_curator_agent::run(input).await;
    server.abort();
    match result {
        Ok(output) => finish(None, output.skipped),
        Err(e) => finish(Some(e.to_string()), Vec::new()),
    }
}

fn random_token() -> Result<BearerToken, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness for the relay token: {e}"))?;
    Ok(BearerToken::new(
        bytes.iter().map(|b| format!("{b:02x}")).collect(),
    ))
}
