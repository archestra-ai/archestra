//! Nocturne (the nocturne) on the person's own computer: the `/api/nocturne` routes the pages
//! call, over the SQLite store, and the runner that owns the one background run.
//!
//! The shapes are the zod schemas of `platform/shared/nocturne.ts`, camelCase with ISO dates;
//! `tests/fixtures/responses` holds one of each, which a vitest in `platform/shared` parses.
//! The store's calls are short statements on one local file, so handlers make them in place.

use std::num::NonZeroUsize;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post, put};
use nocturne_local::decision::{DecisionKeyFile, is_http_url};
use nocturne_local::job::{self, Job, PIPELINE_VERSION, STOPPED};
use nocturne_local::llm::{ListedModel, ModelAccess};
use nocturne_local::pipeline::{self, INSTRUCTIONS_MAX, SessionFilter};
use nocturne_local::store::Store;
use nocturne_local::store::types::{
    Apply, ApplyState, DecisionChoice, Discoveries, InsightDetail, InsightSummary, LabelTarget,
    LabelValue, LabelWithTarget, NewRun, OwnerFilter, Page, Paged, People, Proposal,
    ProposalDetail, Record, RecordSummary, Run, RunEnd, RunStatus, Settings, SettingsFields,
    Thresholds, Trajectory, TrajectorySummary,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::error::{ApiError, ApiResult};

/// Writes a proposal to the person's own files, or a repository's to their checkout of it, and
/// takes it back out. The embedding program implements it: the files and their history are
/// its own (the `archestra` binary keeps them in `~/.archestra/nocturne/history`). Both are
/// called on a blocking thread, only on the person's click in the page.
///
/// A trait object, not a generic: the program's type cannot be named here, and the router's
/// state would otherwise carry a type parameter through every route.
pub trait Applier: Send + Sync {
    /// Writes `proposal`'s edits: a personal one's to the home folder, a repository's to
    /// `checkout`, the person's working copy of it, as changes they have not committed. An
    /// error is shown with the proposal.
    fn apply(&self, proposal: &ProposalDetail, checkout: Option<&FsPath>) -> Result<(), String>;
    /// Takes back what `apply` wrote.
    fn undo(&self, proposal: &ProposalDetail) -> Result<(), String>;
}

/// What the routes share.
pub(crate) struct Nocturne {
    pub store: Arc<dyn Store>,
    pub runner: Runner,
    pub applier: Arc<dyn Applier>,
    pub model: ModelAccess,
    pub decision_key: DecisionKeyFile,
}

pub(crate) fn routes(nocturne: Arc<Nocturne>) -> Router {
    Router::new()
        .route("/runs", get(runs).post(start_run))
        .route("/runs/{id}", get(run))
        .route("/runs/{id}/stop", post(stop_run))
        .route("/runs/{id}/trajectories", get(trajectories))
        .route("/runs/{id}/discoveries", get(discoveries))
        .route("/trajectories/{id}", get(trajectory))
        .route("/people", get(people))
        .route("/insights", get(insights))
        .route("/insights/{id}", get(insight))
        .route("/proposals", get(proposals))
        .route("/proposals/{id}", get(proposal))
        .route("/proposals/{id}/apply", post(apply))
        .route("/proposals/{id}/undo", post(undo))
        .route("/records", get(records))
        .route("/records/{id}", get(record).delete(delete_record))
        .route("/settings", get(settings).put(put_settings))
        .route("/models", get(models))
        .route("/labels", put(put_label))
        .route("/labels/{target_type}/{target_id}", delete(delete_label))
        .with_state(nocturne)
}

type Shared = State<Arc<Nocturne>>;

// ---------------------------------------------------------------------------------------------
// The runner

/// Owns the one background run: starts it, and stops it on request.
pub(crate) struct Runner {
    store: Arc<dyn Store>,
    home: PathBuf,
    runs_dir: PathBuf,
    /// The checkouts runs read (`LocalPaths::checkouts`): where Apply writes a repository's change.
    pub(crate) checkouts: PathBuf,
    sessions: Option<SessionFilter>,
    /// The run in flight and its stop switch. Locked for a check or a swap, never across an
    /// await; the background task clears it when its run ends.
    current: Arc<Mutex<Option<(String, CancellationToken)>>>,
    /// When the last run of this program began, or the program did: new sessions count from it.
    last_start: Mutex<SystemTime>,
}

impl Runner {
    pub fn new(
        store: Arc<dyn Store>,
        home: PathBuf,
        runs_dir: PathBuf,
        checkouts: PathBuf,
        sessions: Option<SessionFilter>,
    ) -> Self {
        Self {
            store,
            home,
            runs_dir,
            checkouts,
            sessions,
            current: Arc::default(),
            last_start: Mutex::new(SystemTime::now()),
        }
    }

    /// Whether a run should start by itself: none runs, and there is no run yet or
    /// `NEW_SESSIONS_PER_RUN` sessions were written since the last began. Reads the session
    /// folder: call it on a blocking thread.
    fn due(&self) -> Result<bool, String> {
        if lock(&self.current).is_some() {
            return Ok(false);
        }
        if self.store.runs().map_err(|e| e.to_string())?.is_empty() {
            return Ok(true);
        }
        let settings = self.store.settings().map_err(|e| e.to_string())?.fields;
        let dir = settings
            .sessions_dir
            .map_or_else(|| self.home.join(".claude/projects"), PathBuf::from);
        let since = *lock(&self.last_start);
        let keep = |path: &FsPath| self.sessions.as_ref().is_none_or(|keep| keep(path));
        let written = nocturne_local::local::sessions_written_since(&dir, since, &keep)
            .map_err(|e| e.to_string())?;
        Ok(written >= NEW_SESSIONS_PER_RUN)
    }

    /// Starts a run over the newest `sessions` session files (all when none) of the last
    /// `within_days` days at most (the settings' window when none) in a background task, and
    /// returns its row.
    fn start(
        &self,
        model: &ModelAccess,
        decision_key: &DecisionKeyFile,
        sessions: Option<NonZeroUsize>,
        within_days: Option<u32>,
    ) -> Result<Run, ApiError> {
        let mut settings = self.store.settings()?.fields;
        if let Some(days) = within_days {
            settings.window_days = settings.window_days.min(days);
        }
        job::ready(&settings, model, decision_key)
            .map_err(|e| ApiError::bad_request(e.to_string()))?;
        let mut current = lock(&self.current);
        let run = self.store.start_run(NewRun {
            pipeline_version: PIPELINE_VERSION.to_owned(),
            sessions_limit: sessions.and_then(|n| i64::try_from(n.get()).ok()),
        })?;
        let cancel = CancellationToken::new();
        *current = Some((run.id.clone(), cancel.clone()));
        *lock(&self.last_start) = SystemTime::now();
        let job = Job {
            settings,
            sessions_limit: sessions,
            home: self.home.clone(),
            runs_dir: self.runs_dir.clone(),
            checkouts: self.checkouts.clone(),
            sessions: self.sessions.clone(),
            decision_key: decision_key.clone(),
        };
        let (store, slot, id) = (
            Arc::clone(&self.store),
            Arc::clone(&self.current),
            run.id.clone(),
        );
        let model = model.clone();
        tokio::spawn(async move {
            if let Err(e) = job::execute(store, id.clone(), job, model, cancel).await {
                tracing::error!(run = %id, error = %e, "cannot keep the run's end");
            }
            let mut current = lock(&slot);
            if current.as_ref().is_some_and(|(running, _)| *running == id) {
                *current = None;
            }
        });
        Ok(run)
    }

    /// Ends a running run as stopped, keeping what it wrote, and cancels its task.
    fn stop(&self, id: &str) -> Result<Run, ApiError> {
        let run = self.store.run(id)?.ok_or_else(ApiError::not_found)?;
        if run.status != RunStatus::Running {
            return Ok(run);
        }
        // The row first: the task's own end, after the cancel, finds it ended and keeps it.
        self.store.end_run(id, &RunEnd::failed(STOPPED))?;
        if let Some((running, cancel)) = lock(&self.current).as_ref()
            && running == id
        {
            cancel.cancel();
        }
        self.store.run(id)?.ok_or_else(ApiError::not_found)
    }
}

/// A run that starts by itself reads the sessions of this many last days at most. The ones an
/// earlier run mined are not mined again, so a later run pays only for the new ones.
const AUTO_RUN_DAYS: u32 = 30;
/// A run starts by itself once this many sessions were written since the last one began.
const NEW_SESSIONS_PER_RUN: usize = 30;
/// How often the app looks.
const AUTO_RUN_EVERY: Duration = Duration::from_secs(60);

/// Starts runs by themselves on a subscription, which is not billed per call: the first at once
/// when there is none yet, then one per `NEW_SESSIONS_PER_RUN` new sessions. With a key nothing
/// starts unasked: each of those calls is paid for.
pub(crate) async fn auto_runs(n: Arc<Nocturne>) {
    if !n.model.source().is_subscription() {
        return;
    }
    let mut every = tokio::time::interval(AUTO_RUN_EVERY);
    loop {
        every.tick().await;
        let shared = Arc::clone(&n);
        let due = tokio::task::spawn_blocking(move || shared.runner.due()).await;
        match due {
            Ok(Ok(true)) => {
                match n
                    .runner
                    .start(&n.model, &n.decision_key, None, Some(AUTO_RUN_DAYS))
                {
                    Ok(run) => tracing::info!(run = %run.id, "a run started by itself"),
                    Err(e) => tracing::warn!(error = ?e, "a run could not start by itself"),
                }
            }
            Ok(Ok(false)) => {}
            Ok(Err(e)) => tracing::warn!(error = %e, "cannot tell whether a run is due"),
            Err(e) => tracing::warn!(error = %e, "the check for a due run stopped"),
        }
    }
}

// A poisoned lock means a panic while holding it: the slot is still whole.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------------------------
// Runs

/// What the run found so far: the page that shows a run as it goes polls it.
async fn discoveries(State(n): Shared, Path(id): Path<String>) -> ApiResult<Discoveries> {
    Ok(Json(
        n.store.discoveries(&id)?.ok_or_else(ApiError::not_found)?,
    ))
}

async fn runs(State(n): Shared) -> ApiResult<Vec<Run>> {
    Ok(Json(n.store.runs()?))
}

async fn run(State(n): Shared, Path(id): Path<String>) -> ApiResult<Run> {
    Ok(Json(n.store.run(&id)?.ok_or_else(ApiError::not_found)?))
}

#[derive(Deserialize)]
struct StartBody {
    sessions: Option<u32>,
}

async fn start_run(State(n): Shared, body: Option<Json<Option<StartBody>>>) -> ApiResult<Run> {
    let sessions = body.and_then(|Json(b)| b).and_then(|b| b.sessions);
    let sessions = match sessions {
        None => None,
        Some(n @ 1..=100_000) => NonZeroUsize::new(n as usize),
        Some(_) => return Err(ApiError::bad_request("sessions: 1 to 100000")),
    };
    Ok(Json(n.runner.start(
        &n.model,
        &n.decision_key,
        sessions,
        None,
    )?))
}

async fn stop_run(State(n): Shared, Path(id): Path<String>) -> ApiResult<Run> {
    Ok(Json(n.runner.stop(&id)?))
}

async fn trajectories(
    State(n): Shared,
    Path(id): Path<String>,
) -> ApiResult<Vec<TrajectorySummary>> {
    n.store.run(&id)?.ok_or_else(ApiError::not_found)?;
    Ok(Json(n.store.trajectories(&id)?))
}

async fn trajectory(State(n): Shared, Path(id): Path<String>) -> ApiResult<Trajectory> {
    Ok(Json(
        n.store.trajectory(&id)?.ok_or_else(ApiError::not_found)?,
    ))
}

async fn people() -> Json<People> {
    Json(People::local())
}

// ---------------------------------------------------------------------------------------------
// Insights, proposals, records

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunItems {
    run_id: Option<String>,
    owner: Option<String>,
}

fn owner(raw: Option<&str>) -> Option<OwnerFilter> {
    OwnerFilter::parse(raw)
}

async fn insights(State(n): Shared, Query(q): Query<RunItems>) -> ApiResult<Vec<InsightSummary>> {
    let Some(owner) = owner(q.owner.as_deref()) else {
        return Ok(Json(Vec::new()));
    };
    Ok(Json(n.store.insights(q.run_id.as_deref(), owner)?))
}

async fn insight(State(n): Shared, Path(id): Path<String>) -> ApiResult<InsightDetail> {
    Ok(Json(n.store.insight(&id)?.ok_or_else(ApiError::not_found)?))
}

async fn proposals(State(n): Shared, Query(q): Query<RunItems>) -> ApiResult<Vec<Proposal>> {
    let Some(owner) = owner(q.owner.as_deref()) else {
        return Ok(Json(Vec::new()));
    };
    Ok(Json(n.store.proposals(q.run_id.as_deref(), owner)?))
}

async fn proposal(State(n): Shared, Path(id): Path<String>) -> ApiResult<ProposalDetail> {
    Ok(Json(
        n.store.proposal(&id)?.ok_or_else(ApiError::not_found)?,
    ))
}

/// The proposal, if the local app may write it: to the person's files, or a repository's to
/// their checkout of it.
fn appliable(n: &Nocturne, id: &str) -> Result<ProposalDetail, ApiError> {
    let detail = n.store.proposal(id)?.ok_or_else(ApiError::not_found)?;
    if detail.proposal.sink.is_none() {
        return Err(ApiError::conflict(
            "This change is labeled bad or a newer one replaces it, so it is not applied.",
        ));
    }
    Ok(detail)
}

async fn apply(State(n): Shared, Path(id): Path<String>) -> ApiResult<Apply> {
    let detail = appliable(&n, &id)?;
    if let Some(apply) = &detail.proposal.apply
        && matches!(apply.state, ApplyState::Done | ApplyState::Running)
    {
        return Err(ApiError::conflict(
            "This change is applied already: undo it first.",
        ));
    }
    let checkout = match detail.proposal.scope.as_str() {
        "personal" => None,
        _ => Some(checkout(&n, &detail)?),
    };
    let written = blocking(Arc::clone(&n.applier), detail, move |a, d| {
        a.apply(d, checkout.as_deref())
    })
    .await;
    Ok(Json(match written {
        Ok(()) => n.store.set_apply(&id, ApplyState::Done, None)?,
        Err(e) => n.store.set_apply(&id, ApplyState::Failed, Some(&e))?,
    }))
}

/// The person's checkout of a repository proposal's repository: one named in the settings,
/// else the one the last run that read the repository found.
fn checkout(n: &Nocturne, detail: &ProposalDetail) -> Result<PathBuf, ApiError> {
    let repo = detail.proposal.repo.as_deref().unwrap_or_default();
    let named = n.store.settings()?.fields.repos;
    nocturne_local::job::checkout_of(&n.runner.checkouts, &named, repo).ok_or_else(|| {
        ApiError::conflict(format!(
            "There is no checkout of {repo} on this computer: add it in Settings, under repositories."
        ))
    })
}

async fn undo(State(n): Shared, Path(id): Path<String>) -> ApiResult<Apply> {
    let detail = appliable(&n, &id)?;
    let Some(applied) = detail.proposal.apply.clone() else {
        return Err(ApiError::conflict("This change is not applied."));
    };
    if applied.state != ApplyState::Done {
        // A failed apply wrote nothing: forgetting it is the undo.
        n.store.clear_apply(&id)?;
        return Ok(Json(Apply {
            state: ApplyState::Undoing,
            ..applied
        }));
    }
    match blocking(Arc::clone(&n.applier), detail, |a, d| a.undo(d)).await {
        Ok(()) => {
            n.store.clear_apply(&id)?;
            Ok(Json(Apply {
                state: ApplyState::Undoing,
                ..applied
            }))
        }
        // Still applied: the error says why it stays.
        Err(e) => Ok(Json(n.store.set_apply(&id, ApplyState::Done, Some(&e))?)),
    }
}

async fn blocking(
    applier: Arc<dyn Applier>,
    detail: ProposalDetail,
    call: impl FnOnce(&dyn Applier, &ProposalDetail) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || call(applier.as_ref(), &detail))
        .await
        .unwrap_or_else(|e| Err(format!("the change stopped midway: {e}")))
}

#[derive(Deserialize)]
struct RecordsQuery {
    limit: Option<i64>,
    offset: Option<i64>,
    owner: Option<String>,
}

async fn records(
    State(n): Shared,
    Query(q): Query<RecordsQuery>,
) -> ApiResult<Paged<RecordSummary>> {
    if q.limit.is_some_and(|l| !(1..=100).contains(&l)) || q.offset.is_some_and(|o| o < 0) {
        return Err(ApiError::bad_request("limit: 1 to 100; offset: 0 or more"));
    }
    let page = Page::new(q.limit, q.offset);
    match owner(q.owner.as_deref()) {
        // Every record is the person's own: none is shared by someone else.
        Some(OwnerFilter::All | OwnerFilter::Mine) => Ok(Json(n.store.records(page)?)),
        Some(OwnerFilter::Shared) | None => Ok(Json(Paged::empty(page))),
    }
}

async fn record(State(n): Shared, Path(id): Path<String>) -> ApiResult<Record> {
    Ok(Json(n.store.record(&id)?.ok_or_else(ApiError::not_found)?))
}

#[derive(Serialize)]
struct Deleted {
    success: bool,
}

async fn delete_record(State(n): Shared, Path(id): Path<String>) -> ApiResult<Deleted> {
    match n.store.delete_record(&id)? {
        true => Ok(Json(Deleted { success: true })),
        false => Err(ApiError::not_found()),
    }
}

// ---------------------------------------------------------------------------------------------
// Settings and labels

async fn settings(State(n): Shared) -> ApiResult<Settings> {
    let stored = n.store.settings()?;
    Ok(Json(view(&n, stored.fields, stored.updated_at)))
}

/// The models a step can run on, for the selects of the settings: what OpenRouter lists.
async fn models(State(n): Shared) -> ApiResult<Vec<ListedModel>> {
    n.model
        .models()
        .await
        .map(Json)
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))
}

fn view(n: &Nocturne, fields: SettingsFields, updated_at: Option<String>) -> Settings {
    Settings {
        fields,
        default_thresholds: SettingsFields::default().thresholds,
        default_window_days: SettingsFields::default().window_days,
        model_source: Some(n.model.source()),
        has_key: n.model.has_key(),
        has_decision_key: n.decision_key.read().is_some(),
        updated_at,
    }
}

/// `PutNocturneLocalSettingsBodySchema`. `key`, `decisionKey`, `decisions` and
/// `personalInstructions`: absent keeps what is saved, a value replaces it, null removes it, so
/// a page that does not know them keeps them. Thresholds may leave out `teamPeople`: one person
/// is a team of one.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutSettings {
    miner_model: Option<String>,
    grouper_model: Option<String>,
    curator_model: Option<String>,
    repos: Vec<String>,
    window_days: u32,
    sessions_dir: Option<String>,
    thresholds: LocalThresholds,
    #[serde(default, deserialize_with = "present")]
    key: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    decision_key: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    decisions: Option<Option<DecisionChoice>>,
    #[serde(default, deserialize_with = "present")]
    personal_instructions: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalThresholds {
    min_prompts: u32,
    min_minutes: u32,
    insight_sessions: u32,
    team_people: Option<u32>,
}

/// A field that is there, null or not: `Some(None)` for null.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// A decision choice as saved: trimmed, with a model when its provider has no default, and an
/// endpoint that is an http(s) URL without credentials.
fn decision_choice(choice: DecisionChoice) -> Result<DecisionChoice, ApiError> {
    let text = |v: Option<String>| v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    let choice = DecisionChoice {
        provider: choice.provider,
        model: text(choice.model),
        base_url: text(choice.base_url),
    };
    if choice.model().is_none() {
        return Err(ApiError::bad_request(
            "decisions.model: required for this provider",
        ));
    }
    if choice.base_url.as_deref().is_some_and(|u| !is_http_url(u)) {
        return Err(ApiError::bad_request(
            "decisions.baseUrl: an http(s) URL without credentials",
        ));
    }
    Ok(choice)
}

async fn put_settings(State(n): Shared, Json(body): Json<PutSettings>) -> ApiResult<Settings> {
    let text = |v: Option<String>| v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    let defaults = SettingsFields::default().thresholds;
    let thresholds = Thresholds {
        min_prompts: body.thresholds.min_prompts,
        min_minutes: body.thresholds.min_minutes,
        insight_sessions: body.thresholds.insight_sessions,
        team_people: body.thresholds.team_people.unwrap_or(defaults.team_people),
    };
    if !thresholds.valid() {
        return Err(ApiError::bad_request(
            "thresholds: each 0 to 1000, and a team at least 2 people",
        ));
    }
    if !(1..=3650).contains(&body.window_days) {
        return Err(ApiError::bad_request("windowDays: 1 to 3650"));
    }
    let repos: Vec<String> = body
        .repos
        .into_iter()
        .filter_map(|r| text(Some(r)))
        .collect();
    let saved = n.store.settings()?.fields;
    let decisions = match body.decisions {
        None => saved.decisions,
        Some(choice) => choice.map(decision_choice).transpose()?,
    };
    let personal_instructions = match body.personal_instructions {
        None => saved.personal_instructions,
        Some(text) => pipeline::instructions(text.as_deref().unwrap_or("")).map_err(|n| {
            ApiError::bad_request(format!(
                "personalInstructions: {n} characters; at most {INSTRUCTIONS_MAX}"
            ))
        })?,
    };
    let fields = SettingsFields {
        miner_model: text(body.miner_model),
        grouper_model: text(body.grouper_model),
        curator_model: text(body.curator_model),
        repos,
        window_days: body.window_days,
        sessions_dir: text(body.sessions_dir),
        thresholds,
        decisions,
        personal_instructions,
    };
    // The keys before the row: a refused key leaves the row as it was.
    match body.key {
        None => {}
        Some(Some(key)) => n.model.save_key(&key).map_err(ApiError::bad_request)?,
        Some(None) => n.model.forget_key().map_err(ApiError::bad_request)?,
    }
    match body.decision_key {
        None => {}
        Some(Some(key)) => n.decision_key.save(&key).map_err(ApiError::bad_request)?,
        Some(None) => n.decision_key.forget().map_err(ApiError::bad_request)?,
    }
    let stored = n.store.put_settings(&fields)?;
    Ok(Json(view(&n, stored.fields, stored.updated_at)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutLabel {
    target_type: LabelTarget,
    target_id: String,
    label: LabelValue,
    #[serde(default)]
    feedback: String,
}

async fn put_label(State(n): Shared, Json(body): Json<PutLabel>) -> ApiResult<LabelWithTarget> {
    Ok(Json(n.store.set_label(
        body.target_type,
        &body.target_id,
        body.label,
        body.feedback.trim(),
    )?))
}

async fn delete_label(
    State(n): Shared,
    Path((target_type, target_id)): Path<(String, String)>,
) -> ApiResult<Deleted> {
    let target = match target_type.as_str() {
        "insight" => LabelTarget::Insight,
        "proposal" => LabelTarget::Proposal,
        _ => return Err(ApiError::bad_request("targetType: insight or proposal")),
    };
    match n.store.delete_label(target, &target_id)? {
        true => Ok(Json(Deleted { success: true })),
        false => Err(ApiError::not_found()),
    }
}
