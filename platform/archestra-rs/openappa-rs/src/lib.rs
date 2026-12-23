//! Archestra's host boundary. Policy evaluation and event serialization live in
//! OpenAPPA; identity, call correlation and durable processing receipts live here.
// Clippy's deeper trait analysis overflows the default solver recursion on the
// napi-bound dispatch futures; plain rustc stays within it.
#![recursion_limit = "256"]

mod adapter;
pub mod admin_api;
mod batteries;
pub mod child_returns;
mod consults;
mod declarations;
pub mod deferred_returns;
mod deployments;
mod errors;
mod fragments;
mod input;
mod labels;
mod lease;
mod lines;
mod metrics;
mod missing_facts;
mod operations;
#[cfg_attr(test, allow(dead_code))]
mod peer;
mod policy;
pub mod remedy;
mod replay;
mod repository_batteries;
mod retained_refusal;
mod sealed;
mod session;

use crate::{
    admin_api::{ContentEncryption, DispatchPolicy, ReportingOptions},
    child_returns::{
        AddressedChild, addressed_before_start, child_terminal_stop_kind, classify_addressed_child,
        rebind_child, record_child_terminal_stop, released_fan_out_spawn, released_spawn_binding,
        spawn_ref_from_receipt, strip_internal_session_start_flags,
    },
    errors::{
        BindingFailure, Failure, Fault, failure, fork_refused, import_refused, invalid_input,
        invariant, is_policy_moved, lease_lost, panicked, policy_moved, receipt_failure,
        sql_failure, storage,
    },
    input::{
        ExecutionOutcome, HookEventKind, Input, OfferOwner, RulingInput, open_calls, required,
        spawn_kind, validate,
    },
    missing_facts::{Refused, missing_fact_retry},
    operations::{
        CompletedOperation, OperationState, ResultClaim, YellArguments, cancellation_operation,
        cancelled_call, claim_operation, claim_result, expected_actor, finish_operation,
        finish_remedy, operation_semantic, proposed, read_operation_state,
        recorded_call_presentation, recorded_clears_ahead, recorded_declaration, remedy_binding,
        required_arguments, result_untracked, tool_call_context, unreleased_call,
    },
    remedy::{
        OutputSource, RemedyAct, authoritative_unexecuted_response, decision_text,
        inherited_result, proposed_recorded_call, recorded_call, remedy_operation, remedy_request,
        render_remedy_outcome, runtime_refusal, stored_approved_output, unknown_result_response,
        with_approved_output, with_next_offers, with_presentation_offers, with_refusal_outcomes,
    },
    session::{
        SessionKey, check_session_identity, import_source, mark_busy_hold, operation_key,
        presentation_options, processed_result_key, recorded_root, require_decision,
        result_presentation_options, root_id, session_actor, session_binding, started_trajectory,
        wire,
    },
};
use appa_eventlog::{
    LogStore, OperationKey,
    encryption::{StorageCipher, field_context},
    postgres::{LeaseError, PostgresError},
};
use appa_runtime::{
    api::{
        EmbeddedPeerError, PublishedDeployment, RemedyAttempt, RemedyOutcome, RemedyRefusal,
        Runtime,
    },
    hooks,
};
use appa_runtime_api::{
    Actor, DeclaredReturn, HookDecision, HookEvent, OutcomeBody, Outcomes, PromptKey, ProposedCall,
    RetryHint, Ruling, SessionSettings, SpawnRef, ToolOutcome, TrajectoryId,
};
use futures_util::FutureExt;
use napi_derive::napi;
use serde_json::{Value, json};
use std::{
    panic::AssertUnwindSafe,
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime},
};
use tokio::sync::Mutex;

/// Process-wide runtime slot. The mutex covers initialize only. Every dispatch
/// runs through a view pinned to the head of its organization's deployment line
/// (see [`deployments`]), so dispatches run concurrently and none changes what
/// another serves. Every family decides its next event under its line's head,
/// whichever revision opened it; the runtime refuses a family pinned to the
/// policy it opened under as `RefusalClass::LegacyFamily`, which is not retryable.
/// No dispatch holds a database connection or a lock while it works: the event
/// log serializes each read-decide-append step of a family on the family's row,
/// receipts carry a lease per operation (see [`lease`]), and every write is one
/// short transaction.
static STATE: OnceLock<Mutex<Option<State>>> = OnceLock::new();

#[derive(Clone)]
struct State {
    runtime: Arc<Runtime>,
    store: Arc<LogStore>,
    deployments: Arc<deployments::Deployments>,
    reporting: Option<ReportingOptions>,
    /// The policy revision this state's runtime is pinned to; `None` before a pin.
    served: Option<u64>,
    /// Where a dispatch notes a missing fact the runtime decided in it; `None` outside one.
    missing_facts: Option<Arc<missing_facts::MissingFacts>>,
}

/// A state whose store is one pooled connection of its own, for a short read.
struct Leased {
    state: State,
}

/// Host SQL beside the ledger. A store that is not leased checks a pooled
/// connection out for each query alone, so a dispatch holds no connection while
/// it waits on a consult.
pub(crate) struct Sql<'a>(&'a LogStore);

impl Sql<'_> {
    pub(crate) fn with_client<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut postgres::Client) -> Result<T, PostgresError> + Send + 'static,
    ) -> Result<T, SqlError> {
        if let Some(pg) = self.0.postgres() {
            return Ok(pg.with_client(move |client| {
                metrics::measure_postgres(metrics::PostgresComponent::Query, || operation(client))
            })?);
        }
        let leased =
            metrics::measure_postgres(metrics::PostgresComponent::Checkout, || self.0.lease())?;
        let pg = leased
            .postgres()
            .ok_or_else(|| PostgresError("OpenAPPA requires PostgreSQL storage".into()))?;
        Ok(pg.with_client(move |client| {
            metrics::measure_postgres(metrics::PostgresComponent::Query, || operation(client))
        })?)
    }
}

/// Why host SQL beside the ledger did not run.
#[derive(Debug)]
pub(crate) enum SqlError {
    /// Every pooled connection stayed busy for the whole checkout wait.
    Exhausted(Duration),
    Postgres(PostgresError),
}

impl std::fmt::Display for SqlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SqlError::Exhausted(wait) => {
                write!(f, "no PostgreSQL connection became free within {wait:?}")
            }
            SqlError::Postgres(error) => error.fmt(f),
        }
    }
}

impl From<PostgresError> for SqlError {
    fn from(error: PostgresError) -> Self {
        SqlError::Postgres(error)
    }
}

impl From<LeaseError> for SqlError {
    fn from(error: LeaseError) -> Self {
        match error {
            LeaseError::Exhausted(wait) => SqlError::Exhausted(wait),
            other => SqlError::Postgres(PostgresError::from(other)),
        }
    }
}

impl From<SqlError> for Fault {
    fn from(error: SqlError) -> Self {
        match error {
            SqlError::Exhausted(_) => Fault::binding(
                BindingFailure::PoolExhausted,
                "OpenAPPA had no free PostgreSQL connection in time; retry later",
            ),
            SqlError::Postgres(error) => Fault::binding(BindingFailure::Storage, error),
        }
    }
}

impl From<SqlError> for napi::Error {
    fn from(error: SqlError) -> Self {
        Fault::from(error).into()
    }
}

fn state_mutex() -> &'static Mutex<Option<State>> {
    STATE.get_or_init(|| Mutex::new(None))
}

/// Runs `work` through a view pinned to the head of the organization's deployment
/// line. When the line moved past that head while `work` was decided, which only
/// happens when another process published, nothing was appended: the
/// organization's deployment is pinned at the new head when it names the same
/// policy, and `work` runs once more. When the head names another policy, or moves
/// again, the dispatch fails as retryable and the host's retry reads the policy
/// again.
async fn on_deployment<T, Work>(
    state: &State,
    line: &lines::Line,
    policy: &deployments::HostedPolicy,
    work: impl Fn(State) -> Work,
) -> napi::Result<T>
where
    Work: std::future::Future<Output = napi::Result<T>>,
{
    let deployment = state
        .deployments
        .deployment(
            &state.runtime,
            &state.store,
            line,
            policy,
            state.reporting.is_some(),
        )
        .await
        .map_err(deployment_refusal)?;
    match work(state.pinned(&deployment)).await {
        Err(moved) if is_policy_moved(&moved) => {
            let Some(head) = state
                .deployments
                .repin(&state.runtime, &state.store, line, policy, &deployment)
                .await?
            else {
                return Err(policy_moved());
            };
            match work(state.pinned(&head)).await {
                Err(moved) if is_policy_moved(&moved) => Err(policy_moved()),
                result => result,
            }
        }
        result => result,
    }
}

fn deployment_refusal(refusal: deployments::DeploymentError) -> napi::Error {
    match refusal {
        deployments::DeploymentError::Superseded => policy_moved(),
        deployments::DeploymentError::Diverged => Fault::binding(
            BindingFailure::InvalidInput,
            "OpenAPPA was handed two policy documents under one composition; the organization's deployment is unchanged",
        )
        .into(),
        deployments::DeploymentError::Failed(fault) => fault.into(),
    }
}

#[napi(js_name = "dispatchHook")]
pub async fn dispatch_hook(
    input: String,
    policy: DispatchPolicy,
    encryption: Option<ContentEncryption>,
) -> napi::Result<String> {
    let input: Input = serde_json::from_str(&input).map_err(invalid_input)?;
    validate(&input)?;
    run(input, policy.try_into()?, encryption).await
}

/// Runs one validated event through a view pinned to its organization's deployment.
async fn run(
    input: Input,
    policy: deployments::HostedPolicy,
    encryption: Option<ContentEncryption>,
) -> napi::Result<String> {
    run_inputs(input, None, policy, encryption).await
}

/// Decide a turn's ordinary proposals under one authenticated session envelope.
#[napi(js_name = "dispatchToolCalls")]
pub async fn dispatch_tool_calls(
    input: String,
    policy: DispatchPolicy,
    encryption: Option<ContentEncryption>,
) -> napi::Result<String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Batch {
        session: serde_json::Map<String, Value>,
        calls: Vec<serde_json::Map<String, Value>>,
    }
    let batch: Batch = serde_json::from_str(&input).map_err(invalid_input)?;
    let mut calls = Vec::with_capacity(batch.calls.len());
    let mut ids = std::collections::HashSet::new();
    for event in batch.calls {
        if event.keys().any(|field| {
            !matches!(
                field.as_str(),
                "operation_id"
                    | "event"
                    | "tool"
                    | "arguments"
                    | "spelling"
                    | "dispatch"
                    | "spawn"
                    | "presentation"
                    | "spawn_call_id"
                    | "child_native_id"
            )
        }) {
            return Err(invalid_input("unexpected field in tool-call batch"));
        }
        let mut fields = batch.session.clone();
        fields.extend(event);
        let input: Input = serde_json::from_value(Value::Object(fields)).map_err(invalid_input)?;
        validate(&input)?;
        if input.event != HookEventKind::ToolCall
            || input.spawn
            || !ids.insert(input.operation_id.clone())
        {
            return Err(invalid_input(
                "a batch requires distinct ordinary tool calls",
            ));
        }
        calls.push(input);
    }
    let first = calls
        .first()
        .ok_or_else(|| invalid_input("a tool-call batch is empty"))?;
    if calls.iter().any(|item| {
        item.spawn_call_id != first.spawn_call_id
            || item.child_native_id != first.child_native_id
            || presentation_options(item) != presentation_options(first)
    }) {
        return Err(invalid_input(
            "a batch requires one session and presentation",
        ));
    }
    run_inputs(first.clone(), Some(calls), policy.try_into()?, encryption).await
}

async fn run_inputs(
    input: Input,
    calls: Option<Vec<Input>>,
    policy: deployments::HostedPolicy,
    encryption: Option<ContentEncryption>,
) -> napi::Result<String> {
    let result = AssertUnwindSafe(async {
        let state = initialized().await?.encrypted(encryption)?;
        let (root, family) = match state.family(&input, &policy.guardrails).await? {
            Routed::Follows { root, family } => (root, family),
            Routed::Opens {
                root,
                variant,
                unattended,
            } => (
                root,
                state.opening(&input, variant, unattended, &policy).await?,
            ),
        };
        let line = lines::Line {
            organization_id: input.organization_id.clone(),
            variant: family.variant,
        };
        on_deployment(&state, &line, &policy, |pinned| {
            let (input, root, family) = (input.clone(), root.clone(), family.clone());
            let calls = calls.clone();
            async move { pinned.dispatch(input, root, family, calls).await }
        })
        .await
    })
    .catch_unwind()
    .await;
    match result {
        Ok(Ok(value)) => Ok(value.to_string()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err(panicked("OpenAPPA panicked; operation was not released")),
    }
}

/// A re-driven call's answer: completed, or not judged and left pending.
enum Recovery {
    Completed(CompletedOperation),
    Unjudged(Value),
}

/// Whether the runtime decided `decision`: a denial for a fact it could not obtain decided
/// nothing, so its receipt is not kept and the same request is judged afresh.
/// `response`, once this dispatch's receipt is dropped unrecorded, so the next identical
/// request is judged afresh.
fn answered_unrecorded(receipts: &lease::Receipts, response: Value) -> napi::Result<Value> {
    match receipts.discard().map_err(sql_failure)? {
        lease::Guarded::Finished(()) => Ok(response),
        lease::Guarded::Lost => Err(lease_lost()),
    }
}

enum BatchClaim {
    Saved(Value),
    Propose(String, ProposedCall),
}

fn batch_failure(error: napi::Error, admitted: bool) -> Value {
    let body = serde_json::from_str::<Value>(&error.reason)
        .unwrap_or_else(|_| json!({"code":"engine_invariant", "message":error.reason}));
    json!({"error":body, "admitted":admitted})
}

fn judged(decision: &HookDecision) -> bool {
    !matches!(
        decision,
        HookDecision::DenyCall {
            outcomes: Some(Outcomes::MissingFact(_)),
            ..
        } | HookDecision::Block {
            outcomes: Some(Outcomes::MissingFact(_)),
            ..
        }
    )
}

/// What a missing fact refuses when the runtime decides it for an operation of `event`.
fn refused_by(event: HookEventKind) -> Refused {
    match event {
        HookEventKind::ToolCall => Refused::Call,
        HookEventKind::ChildReturn | HookEventKind::ChildEnd | HookEventKind::ChildTurnEnd => {
            Refused::Return
        }
        HookEventKind::SessionStart
        | HookEventKind::ToolResult
        | HookEventKind::CancelCall
        | HookEventKind::Remedy
        | HookEventKind::Yell
        | HookEventKind::Prompt
        | HookEventKind::TurnEnd
        | HookEventKind::ChildAddress
        | HookEventKind::SettleCall => Refused::Other,
    }
}

async fn initialized() -> napi::Result<State> {
    state_mutex()
        .lock()
        .await
        .as_ref()
        .cloned()
        .ok_or_else(|| invalid_input("OpenAPPA is not initialized"))
}

/// Where a dispatch decides: in a family that already follows a line, or in a new root
/// the deployment's settings give a line.
enum Routed {
    Follows {
        root: String,
        family: lines::Family,
    },
    Opens {
        root: String,
        variant: lines::Variant,
        unattended: bool,
    },
}

impl State {
    /// Notes a missing fact the runtime just decided, for this dispatch's host log.
    fn note_missing_fact(&self, refused: Refused, tool: Option<&str>, retry: Option<RetryHint>) {
        if let Some(facts) = &self.missing_facts {
            facts.note(refused, tool, retry);
        }
    }

    /// The root a dispatch for `input` decides in, and the family it belongs to: the one
    /// that root follows, or the one a fork's parent follows. Otherwise a new root opens
    /// on the line the deployment's settings give this session.
    async fn family(&self, input: &Input, guardrails: &lines::Guardrails) -> napi::Result<Routed> {
        let presenter = input.presenter.beyond_review()?;
        let organization_id = &input.organization_id;
        let root = self.dispatch_root(input)?;
        let resolved = match self.resolve(organization_id, &root, presenter).await? {
            Some(family) => Some(family),
            None => match &input.fork_of {
                Some(fork_of) => {
                    let parent = SessionKey::new(organization_id, fork_of);
                    match recorded_root(&Sql(&self.store), &parent)? {
                        Some(parent_root) => {
                            self.resolve(organization_id, &parent_root, presenter)
                                .await?
                        }
                        None => None,
                    }
                }
                None => None,
            },
        };
        Ok(match resolved {
            Some(family) => Routed::Follows { root, family },
            None => Routed::Opens {
                root,
                variant: guardrails.opening(presenter.opens_unattended()),
                unattended: presenter.opens_unattended(),
            },
        })
    }

    /// The family a new root opens: on `variant`'s line, or on the Enforce line when that
    /// line cannot carry its approvers.
    async fn opening(
        &self,
        input: &Input,
        variant: lines::Variant,
        unattended: bool,
        policy: &deployments::HostedPolicy,
    ) -> napi::Result<lines::Family> {
        if variant == lines::Variant::Enforce {
            return Ok(lines::Family::opening(variant, unattended));
        }
        let line = lines::Line {
            organization_id: input.organization_id.clone(),
            variant,
        };
        let falls_back = self
            .deployments
            .falls_back(
                &self.runtime,
                &self.store,
                &line,
                policy,
                self.reporting.is_some(),
            )
            .await
            .map_err(deployment_refusal)?;
        let variant = match falls_back {
            true => lines::Variant::Enforce,
            false => variant,
        };
        Ok(lines::Family::opening(variant, unattended))
    }

    /// The line a started family follows; the Enforce line when `root` names none yet.
    async fn variant_of(
        &self,
        organization_id: &str,
        root: Option<&str>,
        presenter: lines::Presenter,
    ) -> napi::Result<lines::Variant> {
        let followed = match root {
            Some(root) => self.resolve(organization_id, root, presenter).await?,
            None => None,
        };
        Ok(followed.map_or(lines::Variant::Enforce, |family| family.variant))
    }

    /// The family `root` follows, or `None` before it opened: the one place an
    /// operation on a family learns it, refused to a presenter that may not act in it.
    async fn resolve(
        &self,
        organization_id: &str,
        root: &str,
        presenter: lines::Presenter,
    ) -> napi::Result<Option<lines::Family>> {
        match self.followed(organization_id, root).await? {
            Some(family) if !family.continued_by(presenter) => Err(failure(
                Failure::Binding(BindingFailure::UnattendedFamily),
                "An Agent Runtime run opened this OpenAPPA session; only a request carrying that run's runtime binding acts in it",
            )),
            resolved => Ok(resolved),
        }
    }

    /// The family `root` follows, read from its log, or `None` before it opened.
    pub(crate) async fn followed(
        &self,
        organization_id: &str,
        root: &str,
    ) -> napi::Result<Option<lines::Family>> {
        let families = &self.deployments.families;
        if let Some(family) = families.get(organization_id, root) {
            return Ok(Some(family));
        }
        let (store, trajectory) = (self.store.clone(), TrajectoryId(root.to_owned()));
        let log = match tokio::task::spawn_blocking(move || store.log(&trajectory))
            .await
            .map_err(panicked)?
        {
            Ok(log) => log,
            Err(appa_eventlog::ReadError::UnknownRoot { .. }) => return Ok(None),
            Err(error) => return Err(errors::read_failure(error)),
        };
        let family = lines::Family::of_log(organization_id, &log).ok_or_else(|| {
            invariant(format!(
                "the family of {root} follows deployment {}, none of its organization's lines",
                log.deployment()
            ))
        })?;
        families.remember(organization_id, root, &family);
        Ok(Some(family))
    }

    /// Opens this session's root as a fork of `fork_of`.
    /// Freezes the parent session's policy revision, labels, effects, and
    /// denials into the new root. Returns the parent watermark bounding inherited results.
    fn open_fork(
        &self,
        pg: &Sql<'_>,
        input: &Input,
        fork_of: &str,
        root: &str,
        settings: &SessionSettings,
    ) -> napi::Result<Option<SystemTime>> {
        if input.parent_id.is_some() {
            return Err(invalid_input(
                "an OpenAPPA session cannot both fork a session and be its child",
            ));
        }
        let (parent_root, parent_trajectory) = started_trajectory(pg, input, fork_of)?
            .ok_or_else(|| invalid_input("the session this one forks has not started"))?;

        let fork_root = root.to_owned();
        let already_opened = pg.with_client(move |client| {
            Ok(client
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM openappa_events WHERE root = $1)",
                    &[&fork_root],
                )?
                .get::<_, bool>(0))
        })?;
        if already_opened {
            // A crash after `Runtime::open_root_fork` but before our session row left a
            // durable opening without a reliable boundary. Re-open it to verify
            // its immutable origin matches this request, but keep results closed.
            self.runtime
                .open_root_fork(
                    &parent_root,
                    &parent_trajectory,
                    &TrajectoryId(root.to_owned()),
                    settings.clone(),
                )
                .map_err(fork_refused)?;
            return Ok(None);
        }

        // Taken before the fork reads the parent's log. A parent result completes
        // only after its admission is in that log, so every result completed
        // before this moment is part of the history the fork copies. A result
        // still being processed while the fork opens is not inherited: the fork
        // answers it as unknown, which withholds it.
        let forked_at = pg.with_client(|client| {
            Ok(client
                .query_one("SELECT clock_timestamp()", &[])?
                .get::<_, SystemTime>(0))
        })?;
        self.runtime
            .open_root_fork(
                &parent_root,
                &parent_trajectory,
                &TrajectoryId(root.to_owned()),
                settings.clone(),
            )
            .map_err(fork_refused)?;
        Ok(Some(forked_at))
    }

    fn encrypted(&self, encryption: Option<ContentEncryption>) -> napi::Result<State> {
        let Some(encryption) = encryption else {
            return Ok(self.clone());
        };
        let cipher = StorageCipher::encrypted(encryption.key.as_ref(), encryption.scope)
            .map_err(invalid_input)?;
        let store = Arc::new(self.store.encrypted_view(cipher).map_err(SqlError::from)?);
        let runtime = self.runtime.on(store.clone());
        let runtime = match encryption.annotator_context {
            Some(context) => runtime.with_archestra_context(context),
            None => runtime,
        };
        Ok(State {
            runtime: Arc::new(runtime),
            store,
            ..self.clone()
        })
    }

    /// This state with its runtime pinned to `deployment`: every lease of it, and
    /// every view made of such a lease, serves that deployment.
    fn pinned(&self, deployment: &PublishedDeployment) -> State {
        State {
            runtime: Arc::new(self.runtime.pinned(deployment)),
            served: Some(deployment.revision()),
            ..self.clone()
        }
    }

    /// This state over one pooled connection, for a short read: the store is a
    /// lease of it and the runtime reads through that lease.
    async fn lease(&self) -> napi::Result<Leased> {
        let store = Arc::new(
            metrics::measure_postgres(metrics::PostgresComponent::Checkout, || self.store.lease())
                .map_err(SqlError::from)?,
        );
        Ok(Leased {
            state: State {
                runtime: Arc::new(self.runtime.on(store.clone())),
                store,
                ..self.clone()
            },
        })
    }

    async fn dispatch(
        &self,
        input: Input,
        root: String,
        family: lines::Family,
        calls: Option<Vec<Input>>,
    ) -> napi::Result<Value> {
        let key = SessionKey::of(&input);
        let sql = Sql(&self.store);
        let consults = Arc::new(consults::ConsultBuffer::default());
        let missing_facts = Arc::new(missing_facts::MissingFacts::default());
        let recording = State {
            runtime: Arc::new(self.runtime.transcribing(consults.clone())),
            missing_facts: Some(missing_facts.clone()),
            ..self.clone()
        };
        let attribution = consults::Attribution {
            organization_id: input.organization_id.clone(),
            session_id: input.session_id.clone(),
            caller_id: input.caller_id.clone(),
            agent_id: input.agent_id.clone(),
            withhold_content: input.withhold_consult_content,
        };
        let child_return = input.event == HookEventKind::ChildReturn;
        let mut observation = self.label_observation(&input, &root);
        if calls.is_some() {
            observation.call_id = None;
            observation.tool = None;
        }
        let began = lease::log_end(&sql, &root).ok();
        let (result, committed) = Runtime::with_dispatch_label(
            TrajectoryId(root.clone()),
            recording.dispatch_in_family(
                input,
                root.clone(),
                key,
                &family,
                calls.map(|items| (items, consults.as_ref())),
            ),
        )
        .await;
        let result = result
            .map(|response| missing_facts.naming(response, &consults))
            .map_err(|failure| missing_facts.naming_failure(failure, &consults));
        consults::store(&sql, attribution, &consults);
        // A failed dispatch can still have committed facts before returning its error.
        let ended = lease::log_end(&sql, &root).inspect_err(|error| {
            eprintln!("OpenAPPA: could not read the durable tip to record label history: {error}");
        });
        if let Ok(seq) = ended
            && labels::log_moved(began, seq)
        {
            let read_label = || {
                let status = self
                    .runtime
                    .try_status(&TrajectoryId(root.clone()))
                    .inspect_err(|_| {
                        eprintln!(
                            "OpenAPPA: could not read the current label to record its history"
                        );
                    })
                    .ok()?;
                Some(labels::Label {
                    trust: status.trust,
                    audience: status.audience,
                })
            };
            if let Some(label) = labels::after_dispatch(Some(seq), committed, read_label)
                && let Some((observation, tip)) =
                    labels::record_if_current(&sql, observation, label, seq)
                && let Some(current) = read_label()
            {
                // Peer operations can append without recording a label. Refresh once,
                // outside the root lock, and validate again before writing history.
                if labels::record_if_current(&sql, observation, current, tip).is_some() {
                    eprintln!(
                        "OpenAPPA: skipped a label history observation because the root advanced again during its retry"
                    );
                }
            }
        }
        if child_return {
            result.map(mark_busy_hold)
        } else {
            result
        }
    }

    /// Who and what a label change after dispatching `input` is filed under.
    fn label_observation(&self, input: &Input, root: &str) -> labels::Observation {
        let event = match input.event {
            HookEventKind::SessionStart => labels::ChangeEvent::SessionStart,
            HookEventKind::ToolCall => labels::ChangeEvent::ToolCall,
            HookEventKind::ToolResult | HookEventKind::CancelCall => {
                labels::ChangeEvent::ToolResult
            }
            HookEventKind::Remedy => labels::ChangeEvent::Remedy,
            HookEventKind::ChildReturn | HookEventKind::ChildEnd | HookEventKind::ChildTurnEnd => {
                labels::ChangeEvent::ChildReturn
            }
            HookEventKind::Yell
            | HookEventKind::Prompt
            | HookEventKind::TurnEnd
            | HookEventKind::ChildAddress
            | HookEventKind::SettleCall => labels::ChangeEvent::Other,
        };
        let call_id = match (&input.operation_id, &input.tool_call_id) {
            (Some(operation), _) if operation.starts_with("call:") => Some(operation.clone()),
            (_, Some(tool_call_id)) => Some(format!("call:{tool_call_id}")),
            _ => None,
        };
        labels::Observation {
            organization_id: input.organization_id.clone(),
            root: root.to_owned(),
            session_id: input.session_id.clone(),
            caller_id: input.caller_id.clone(),
            event,
            call_id,
            tool: input.tool.clone(),
            policy_revision: self
                .served
                .and_then(|revision| i64::try_from(revision).ok()),
        }
    }

    /// The root of the family `input` belongs to: the owner's for a proxy-stamped
    /// trajectory, the parent's for a child, else the session's own.
    fn dispatch_root(&self, input: &Input) -> napi::Result<String> {
        if let Some(root) = input.owner_root.clone() {
            return Ok(root);
        }
        let Some(parent_id) = &input.parent_id else {
            return self.session_root(input, &SessionKey::of(input));
        };
        // A parent is only ever looked up in the child's own organization.
        let parent = SessionKey::new(&input.organization_id, parent_id);
        recorded_root(&Sql(&self.store), &parent)?.ok_or_else(|| {
            failure(
                Failure::Binding(BindingFailure::UnstartedParent),
                "parent session has not started",
            )
        })
    }

    /// The root a top-level session governs: the one its row records once it has
    /// started, [`root_id`] before. A session that started while roots were named by
    /// the session id alone keeps that root, so its history carries on.
    fn session_root(&self, input: &Input, key: &SessionKey) -> napi::Result<String> {
        let recorded = recorded_root(&Sql(&self.store), key)?;
        Ok(recorded.unwrap_or_else(|| root_id(&input.organization_id, &input.session_id)))
    }

    /// One event of a session family. Dispatches of one family run side by side:
    /// the event log takes their steps in turn, and each operation's receipt
    /// lets one of them work on it at a time.
    async fn dispatch_in_family(
        &self,
        input: Input,
        root: String,
        key: SessionKey,
        family: &lines::Family,
        calls: Option<(Vec<Input>, &consults::ConsultBuffer)>,
    ) -> napi::Result<Value> {
        let sql = Sql(&self.store);
        let pg = &sql;
        let settings = &family.settings;

        let actor = expected_actor(&root, &input.session_id, input.parent_id.as_deref());
        let lookup = key.clone();
        let existing = pg
            .with_client(move |client| {
                Ok(client
                    .query_opt(
                        "SELECT root, parent_id, forked_from FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                        &[&lookup.organization_id, &lookup.actor],
                    )?
                    .map(|row| {
                        (
                            row.get::<_, String>(0),
                            row.get::<_, Option<String>>(1),
                            row.get::<_, Option<String>>(2),
                        )
                    }))
            })
            ?;
        if let Some(saved) = &existing {
            check_session_identity(saved, &root, &input)?;
            // The family may have opened since this dispatch chose its line: the one
            // that opened first is the one this event is handled against.
            match self
                .resolve(&input.organization_id, &root, input.presenter)
                .await?
            {
                Some(durable) if durable.variant != family.variant => {
                    return Err(policy_moved());
                }
                _ => {}
            }
        } else {
            let root_forked_at = input
                .fork_of
                .as_deref()
                .map(|fork_of| self.open_fork(pg, &input, fork_of, &root, settings))
                .transpose()?
                .flatten();
            let (start, fan_out_call_id) = if let Some(child) = &actor.child {
                let (spawn, fan_out_call_id) = self.child_spawn_ref(pg, &root, &input)?;
                (
                    HookEvent::ChildStart {
                        root: actor.root.clone(),
                        child: child.clone(),
                        spawn,
                    },
                    fan_out_call_id,
                )
            } else {
                (
                    HookEvent::SessionStart {
                        root: actor.root.clone(),
                        principal: input.principal.clone(),
                        address: None,
                        title: None,
                        start: None,
                        launch: None,
                        settings: settings.clone(),
                    },
                    None,
                )
            };
            let addressed_before = actor.child.is_some() && addressed_before_start(pg, &input)?;
            let decision = hooks::handle(&self.runtime, start).await;
            if !matches!(decision, HookDecision::Ack | HookDecision::Context { .. }) {
                // A concurrent opener's family refuses this start's token: answer as
                // resolving that family would, refusing the presenter or retrying on it.
                if actor.child.is_none()
                    && let Some(durable) = self
                        .resolve(&input.organization_id, &root, input.presenter)
                        .await?
                    && (durable.variant, durable.unattended())
                        != (family.variant, family.unattended())
                {
                    return Err(policy_moved());
                }
                return Err(invariant(wire(&decision)?));
            }
            // A start that acked opened or continued this very family.
            if actor.child.is_none() {
                self.deployments
                    .families
                    .remember(&input.organization_id, &root, family);
            }
            // A child opens under its fork's seed: the parent's label when it spawned
            // the child. A parent that addressed the child before this first event may
            // have read more since, so the child takes the parent's current label now,
            // as a later address would give it.
            let mut addressed_watermark = None;
            if let Some(child) = &actor.child
                && addressed_before
            {
                addressed_watermark = Some(
                    pg.with_client(|client| {
                        Ok(client
                            .query_one("SELECT clock_timestamp()", &[])?
                            .get::<_, SystemTime>(0))
                    })
                    .map_err(sql_failure)?,
                );
                let readdress = hooks::handle(
                    &self.runtime,
                    HookEvent::ChildStart {
                        root: actor.root.clone(),
                        child: child.clone(),
                        spawn: SpawnRef::InFlight,
                    },
                )
                .await;
                if !matches!(readdress, HookDecision::Ack | HookDecision::Context { .. }) {
                    return Err(invariant(wire(&readdress)?));
                }
            }
            let child_forked_at = if let Some(child) = &actor.child {
                match addressed_watermark {
                    Some(watermark) => Some(watermark),
                    None => child_fork_watermark(
                        &self.store,
                        pg,
                        &actor.root,
                        child,
                        &input,
                        fan_out_call_id.as_deref(),
                    )?,
                }
            } else {
                None
            };
            let forked_at = root_forked_at.or(child_forked_at);
            // A return contract must be delivered before the child starts work.
            // Keep it in the start receipt so repeat SessionStart can deliver it.
            let mut decision_wire = wire(&decision)?;
            if let Some(call_id) = fan_out_call_id {
                decision_wire["fan_out"] = Value::Bool(true);
                decision_wire["spawn_call_id"] = Value::String(call_id);
            }
            let start_decision = self
                .store
                .cipher()
                .seal_json(
                    &field_context(&[
                        "openappa_sessions",
                        &key.organization_id,
                        &key.actor,
                        "start_decision",
                    ]),
                    &decision_wire,
                )
                .map_err(storage)?;
            let (id, saved_root, row) = (key.actor.clone(), root.clone(), input.clone());
            // Two first events of one session can both get here; the runtime opened the
            // session once, and the first row stands. The other must describe the same
            // session.
            let stored = pg
                .with_client(move |client| {
                    client.execute("INSERT INTO openappa_sessions (actor, root, organization_id, caller_id, session_id, parent_id, forked_from, forked_at, start_decision) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (organization_id, actor) DO NOTHING",
                        &[&id, &saved_root, &row.organization_id, &row.caller_id, &row.session_id, &row.parent_id, &row.fork_of, &forked_at, &start_decision])?;
                    Ok(client
                        .query_one(
                            "SELECT root, parent_id, forked_from FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                            &[&row.organization_id, &id],
                        )
                        .map(|row| (row.get(0), row.get(1), row.get(2)))?)
                })
                ?;
            check_session_identity(&stored, &root, &input)?;
        }

        // Before the event, so no context of these sessions is forwarded under a label
        // that does not cover it. A label the trajectory already joined appends nothing.
        if !input.imports.is_empty() {
            let sources = input
                .imports
                .iter()
                .map(|session_id| Ok(import_source(started_trajectory(pg, &input, session_id)?)))
                .collect::<napi::Result<Vec<_>>>()?;
            self.runtime
                .import_context(&actor, &sources)
                .await
                .map_err(import_refused)?;
        }

        let receipts = lease::Receipts::new(self.store.clone());
        let began = lease::log_end(pg, &root)?;
        let work = async {
            match calls {
                Some((calls, consults)) => {
                    self.handle_tool_calls(pg, &receipts, &root, actor, calls, consults)
                        .await
                }
                None => {
                    self.handle_event(pg, &receipts, input, root.clone(), key, actor)
                        .await
                }
            }
        };
        let failure = match receipts.hold(work).await {
            lease::Guarded::Finished(Ok(value)) => return Ok(value),
            lease::Guarded::Finished(Err(failure)) => failure,
            lease::Guarded::Lost => lease_lost(),
        };
        // The host's retry takes these receipts over at once.
        receipts.release(lease::log_end(pg, &root).ok() == Some(began));
        Err(failure)
    }

    async fn handle_tool_calls(
        &self,
        pg: &Sql<'_>,
        receipts: &lease::Receipts,
        root: &str,
        actor: Actor,
        inputs: Vec<Input>,
        consults: &consults::ConsultBuffer,
    ) -> napi::Result<Value> {
        let mut answers = vec![Value::Null; inputs.len()];
        let mut pending = Vec::new();
        let mut order: Vec<_> = inputs.iter().enumerate().collect();
        // Overlapping retries claim shared operations in the same order.
        order.sort_by_key(|(_, input)| &input.operation_id);
        for (index, input) in order {
            match self.claim_batch_call(pg, receipts, root, input).await {
                Ok(BatchClaim::Saved(reply)) => answers[index] = reply,
                Ok(BatchClaim::Propose(operation, call)) => {
                    pending.push((index, (operation, call)))
                }
                Err(error) => {
                    // Return earlier receipt replays so their releases can be cancelled.
                    let failure = batch_failure(error, false);
                    for answer in answers.iter_mut().filter(|reply| reply.is_null()) {
                        *answer = failure.clone();
                    }
                    receipts.release(true);
                    return Ok(Value::Array(answers));
                }
            }
        }
        if pending.is_empty() {
            return Ok(Value::Array(answers));
        }
        pending.sort_by_key(|(index, _)| *index);
        let (indices, calls): (Vec<_>, Vec<_>) = pending.into_iter().unzip();
        let decisions = hooks::handle_embedded_tool_calls(
            &self.runtime,
            &actor,
            &calls,
            &presentation_options(&inputs[0]),
        )
        .await;
        if decisions.len() != calls.len() {
            return Err(invariant("incomplete tool-call batch"));
        }
        for ((index, (operation, _)), outcome) in indices.into_iter().zip(calls).zip(decisions) {
            let decision = &outcome.decision;
            let input = &inputs[index];
            // The batch already committed its releases. A failed receipt write
            // must preserve the other replies and the identity of every release.
            let mut reply = self
                .finish_batch_call(receipts, input, &operation, &outcome)
                .unwrap_or_else(|error| {
                    batch_failure(
                        error,
                        matches!(
                            decision,
                            HookDecision::AllowCall { .. } | HookDecision::PassControl
                        ),
                    )
                });
            if let Some(retry) = missing_fact_retry(decision) {
                reply["missing_fact"] = json!({"refused": Refused::Call, "tool":input.tool,"retry":retry, "unobtained":consults.unobtained(Some(&operation))});
            }
            answers[index] = reply;
        }
        if answers.iter().all(|reply| {
            reply.pointer("/error/code").and_then(Value::as_str) == Some("policy_moved")
        }) {
            // No sibling was released. The deployment layer can repin this call in place.
            return Err(policy_moved());
        }
        receipts.release(false);
        Ok(Value::Array(answers))
    }

    async fn claim_batch_call(
        &self,
        pg: &Sql<'_>,
        receipts: &lease::Receipts,
        root: &str,
        input: &Input,
    ) -> napi::Result<BatchClaim> {
        let operation = required(&input.operation_id, "operation_id")?;
        let id = operation
            .strip_prefix("call:")
            .ok_or_else(|| invalid_input("invalid call operation id"))?;
        if let Some(saved) = cancelled_call(pg, input, id)? {
            return Ok(BatchClaim::Saved(saved));
        }
        let call = proposed(input)?;
        let mut request = operation_semantic(input);
        request["call_id"] = json!(operation);
        let saved = claim_operation(
            &self.store,
            receipts,
            input,
            root,
            operation,
            &request,
            session_binding(input),
            Some(tool_call_context(input)),
        )
        .await?;
        Ok(match saved {
            Some(reply) => BatchClaim::Saved(reply),
            None => BatchClaim::Propose(operation.to_owned(), call),
        })
    }

    fn finish_batch_call(
        &self,
        receipts: &lease::Receipts,
        input: &Input,
        operation: &str,
        outcome: &appa_runtime::api::EmbeddedHookOutcome,
    ) -> napi::Result<Value> {
        let decision = &outcome.decision;
        let key = operation_key(input, session_binding(input), operation.to_owned());
        if matches!(
            decision,
            HookDecision::Refuse {
                class: appa_runtime_api::RefusalClass::UndeclaredTool
                    | appa_runtime_api::RefusalClass::AnnotationRefused
                    | appa_runtime_api::RefusalClass::PolicyMoved,
                ..
            }
        ) {
            receipts.discard_operation(&key)?;
        }
        let answer = with_presentation_offers(wire(decision)?, outcome.presentation.as_ref())?;
        if judged(decision) {
            finish_operation(
                &self.store,
                receipts,
                input,
                operation,
                &answer,
                session_binding(input),
            )?;
            receipts.completed(&key);
        } else {
            receipts.discard_operation(&key)?;
        }
        Ok(answer)
    }

    /// The part of a dispatch that claims and completes receipts.
    async fn handle_event(
        &self,
        pg: &Sql<'_>,
        receipts: &lease::Receipts,
        input: Input,
        root: String,
        key: SessionKey,
        actor: Actor,
    ) -> napi::Result<Value> {
        if input.event == HookEventKind::SessionStart {
            let cipher = self.store.cipher().clone();
            return pg
                .with_client(move |client| {
                    let stored: Value = client
                        .query_one(
                            "SELECT start_decision FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                            &[&key.organization_id, &key.actor],
                        )?
                        .get(0);
                    cipher
                        .open_json(
                            &field_context(&[
                                "openappa_sessions",
                                &key.organization_id,
                                &key.actor,
                                "start_decision",
                            ]),
                            stored,
                        )
                        .map(strip_internal_session_start_flags)
                        .map_err(Into::into)
                })
                .map_err(sql_failure);
        }
        if input.event == HookEventKind::SettleCall {
            return self.settle_fan_out_call(pg, &input, &actor);
        }
        if matches!(
            input.event,
            HookEventKind::ToolResult | HookEventKind::CancelCall
        ) {
            return self.result(pg, receipts, &input, &actor).await;
        }
        if input.event == HookEventKind::Remedy {
            let operation = remedy_operation(&input)?;
            let request = remedy_request(&input)?;
            let binding = remedy_binding(&input.caller_id);
            let result_key = input
                .tool_call_id
                .clone()
                .map(|tool_call_id| processed_result_key(&input, tool_call_id));
            if let Some(decision) = claim_operation(
                &self.store,
                receipts,
                &input,
                &root,
                &operation,
                &request,
                binding.clone(),
                None,
            )
            .await?
            {
                // The remedy's answer is saved. A dispatch stopped between its
                // two completions leaves the tracked result pending; it takes
                // exactly this answer, so finish that receipt from it now. A
                // result another live request is finishing is left to it.
                if let Some(result_key) = result_key {
                    let root = TrajectoryId::new(root.as_str());
                    if let ResultClaim::Work =
                        claim_result(&self.store, receipts, &result_key, &root).await?
                    {
                        let approved = decision_text(&decision)?;
                        self.store
                            .complete_processed_result(
                                result_key,
                                approved,
                                decision.clone(),
                                receipts.owner(),
                            )
                            .map_err(receipt_failure)?;
                    }
                }
                return Ok(decision);
            }
            if let Some(result_key) = &result_key {
                let root = TrajectoryId::new(root.as_str());
                if let ResultClaim::Complete(decision) =
                    claim_result(&self.store, receipts, result_key, &root).await?
                {
                    return Ok(decision);
                }
            }
            if let Some(refusal) = &input.precheck_refusal {
                // The host found the target call would fail even if approved,
                // so no human was asked. The runtime never sees this act: the
                // offer is neither vouched nor spent, and a corrected call
                // earns its own review.
                let response = runtime_refusal(refusal.clone())?;
                return finish_remedy(
                    &self.store,
                    receipts,
                    &input,
                    &operation,
                    binding,
                    result_key,
                    response,
                );
            }
            let host_args: remedy::HostRemedyArgs =
                serde_json::from_str(required_arguments(&input)?).map_err(invalid_input)?;
            let defer_return = host_args.defer_return;
            let mut args = host_args.runtime;
            let mut call_arguments = input
                .arguments
                .clone()
                .ok_or_else(|| invalid_input("missing remedy arguments"))?;
            if let Some(schema) = args.return_schema.take() {
                let canonical = input::canonicalize_closed_return_schema(&schema);
                if canonical != schema {
                    let mut raw_obj: Value =
                        serde_json::from_str(call_arguments.get()).map_err(invalid_input)?;
                    if let Some(map) = raw_obj.as_object_mut() {
                        map.insert("return_schema".to_owned(), canonical.clone());
                        call_arguments = serde_json::value::RawValue::from_string(
                            serde_json::to_string(&raw_obj).map_err(invariant)?,
                        )
                        .map_err(invariant)?;
                    }
                }
                args.return_schema = Some(canonical);
            }
            let offer_id = args.offer_id.clone();
            let call = ProposedCall {
                tool: appa_runtime_api::CONTROL_TOOL.into(),
                arguments: call_arguments,
                cwd: None,
            };
            let ruling = input.ruling.as_ref().map(|r| match r {
                RulingInput::Approve => Ruling::Approve,
                RulingInput::Deny => Ruling::Deny,
            });
            let gate = hooks::handle(
                &self.runtime,
                HookEvent::ToolCall {
                    actor: actor.clone(),
                    call,
                    call_id: None,
                    spawn: None,
                    prompt: None,
                    ruling,
                    declares: None,
                },
            )
            .await;
            require_decision(&gate)?;
            self.note_missing_fact(Refused::Remedy, None, missing_fact_retry(&gate));
            if !matches!(gate, HookDecision::PassControl) {
                let text = match &gate {
                    HookDecision::DenyCall { feedback, .. } => feedback.clone(),
                    HookDecision::Block { reason, .. } => reason.clone(),
                    _ => return Err(invariant("unexpected remedy control decision")),
                };
                let response = with_refusal_outcomes(runtime_refusal(text)?, &gate)?;
                if !judged(&gate) && result_key.is_none() {
                    // Keyed by its arguments, like an unanswered remedy below: the retry
                    // passes the gate afresh.
                    return answered_unrecorded(receipts, response);
                }
                return finish_remedy(
                    &self.store,
                    receipts,
                    &input,
                    &operation,
                    binding,
                    result_key,
                    response,
                );
            }
            // Before the runtime spends the offer. A missing row is empty
            // presentation, not an error, so an old call still redeems.
            let recorded = match offer_id.as_deref() {
                Some(offer_id) => recorded_call_presentation(
                    pg,
                    &input.organization_id,
                    &input.session_id,
                    offer_id,
                )?,
                // A return declared ahead of its spawn names no offer, so no call presented one.
                None => Default::default(),
            };
            // The provider call id survives a client retry, so a replayed declaration answers
            // from its record. Without one the runtime refuses to declare ahead.
            let attempt = input
                .tool_call_id
                .as_ref()
                .map(|tool_call_id| RemedyAttempt(format!("remedy:{tool_call_id}")));
            let presented = presentation_options(&input);
            let control_tool = presented.control_tool.clone();
            let outcome = if defer_return {
                if offer_id.is_some()
                    || args.label.is_some()
                    || args.return_schema.is_some()
                    || args.no_return
                {
                    let response = runtime_refusal(
                        "[appa] `return_mode: \"deferred\"` is only for declaring ahead without `offer_id`, `label`, `return_schema`, or `no_return`.".to_string(),
                    )?;
                    return finish_remedy(
                        &self.store,
                        receipts,
                        &input,
                        &operation,
                        binding,
                        result_key,
                        response,
                    );
                }
                self.runtime
                    .clear_return_ahead(&actor)
                    .map_err(deferred_returns::read_failure)?;
                RemedyOutcome::Returned {
                    value: "[appa] Declared deferred return (the default). Call the subagent tool now: it runs under its own limits, and any answer that would narrow this session's label will be held for Accept or Discard.".to_string(),
                }
            } else {
                self.runtime
                    .execute_embedded_remedy_with_options(&actor, args, presented, attempt)
                    .await
            };
            let owner = OfferOwner {
                organization_id: input.organization_id.clone(),
                session_id: input.session_id.clone(),
                parent_id: input.parent_id.clone(),
                root: root.clone(),
                tool: recorded.tool.clone(),
                spelling: recorded.spelling.clone(),
                dispatch: recorded.dispatch.clone(),
            };
            let next = match &outcome {
                RemedyOutcome::Declined { presentation } => Some(presentation.clone()),
                _ => None,
            };
            let unanswered = match &outcome {
                RemedyOutcome::Refused {
                    reason: RemedyRefusal::Unanswered { class, .. },
                } => Some(*class),
                _ => None,
            };
            self.note_missing_fact(
                Refused::Remedy,
                owner.tool.as_deref(),
                unanswered.map(|class| match class.is_transient() {
                    true => RetryHint::Later,
                    false => RetryHint::AfterRepair,
                }),
            );
            let unanswered = unanswered.is_some();
            let response = render_remedy_outcome(
                outcome,
                &RemedyAct {
                    owner: &owner,
                    offer_id: offer_id.as_deref().unwrap_or_default(),
                    ruling: input.ruling,
                    control_tool: &control_tool,
                },
            )?;
            let response = match &next {
                Some(presentation) => with_next_offers(response, presentation, &recorded)?,
                None => response,
            };
            if unanswered && result_key.is_none() {
                // An untracked remedy is keyed by its arguments, so a completed receipt would
                // answer an identical retry with this notice instead of running it. The attempt
                // committed nothing the receipt guards: the retry vouches afresh.
                return answered_unrecorded(receipts, response);
            }
            return finish_remedy(
                &self.store,
                receipts,
                &input,
                &operation,
                binding,
                result_key,
                response,
            );
        }

        let operation = input
            .operation_id
            .clone()
            .ok_or_else(|| invalid_input("an operation id is required"))?;
        if input.event == HookEventKind::ToolCall {
            let call_id = operation.strip_prefix("call:").ok_or_else(|| {
                invalid_input("tool call operation_id must be call:<tool-call-id>")
            })?;
            if let Some(decision) = cancelled_call(pg, &input, call_id)? {
                return Ok(decision);
            }
        }
        let mut request = operation_semantic(&input);
        let context = (input.event == HookEventKind::ToolCall).then(|| tool_call_context(&input));
        if input.event == HookEventKind::ToolCall {
            // The receipt key is also the host call identity. Results reconstruct
            // the same namespace from the provider's tool-call ID.
            request["call_id"] = json!(operation);
        }
        if input.event == HookEventKind::ChildAddress {
            // Retained so the child's side can find what its parent addressed to it.
            request["spawned_id"] = json!(input.spawned_id);
        }
        // Reject host configuration and malformed reporting input before
        // claiming a durable operation. No effect has started yet, so these
        // refusals must not leave a pending receipt fencing the whole family.
        let report = if input.event == HookEventKind::Yell {
            let reporting = self
                .reporting
                .as_ref()
                .ok_or_else(|| invalid_input("OpenAPPA reporting is disabled"))?;
            let args: YellArguments =
                serde_json::from_str(required_arguments(&input)?).map_err(invalid_input)?;
            let endpoint = match &input.yell_receiver {
                Some(receiver) => receiver.endpoint()?,
                None => reporting.endpoint.clone(),
            };
            let subject = match (args.session_id.clone(), &input.yell_subject) {
                (None, None) => None,
                (Some(session_id), Some(session)) => {
                    let key = SessionKey::new(&input.organization_id, session);
                    let root = recorded_root(&Sql(&self.store), &key)?.ok_or_else(|| {
                        invalid_input("the yell's subject session has not started")
                    })?;
                    Some(appa_runtime::yell::embedded::Subject {
                        session_id,
                        root: TrajectoryId(root),
                    })
                }
                _ => {
                    return Err(invalid_input(
                        "a yell's session_id needs the host's resolved subject",
                    ));
                }
            };
            Some((reporting, args, endpoint, subject))
        } else {
            None
        };
        if let Some(decision) = claim_operation(
            &self.store,
            receipts,
            &input,
            &root,
            &operation,
            &request,
            session_binding(&input),
            context,
        )
        .await?
        {
            if actor.child.is_some()
                && let Some(kind) = child_terminal_stop_kind(input.event, &decision)
            {
                record_child_terminal_stop(pg, &key.organization_id, &key.actor, kind)?;
            }
            return Ok(decision);
        }
        let (decision, judged) = if let Some((reporting, args, endpoint, subject)) = report {
            let result = appa_runtime::yell::embedded::send(
                &self.runtime,
                appa_runtime::yell::embedded::Request {
                    actor: actor.clone(),
                    harness: adapter::harness(),
                    endpoint,
                    hostname: reporting.hostname.clone(),
                    message: args.message,
                    with_trajectory: args.with_trajectory,
                    subject,
                },
            )
            .await;
            let (is_error, message) = match result {
                Ok(receipt) => (false, format!("[appa] Reported. Receipt {receipt}.")),
                Err(reason) => (true, format!("[appa] Not reported: {reason}")),
            };
            (
                json!({ "decision": "mcp_result", "result": { "isError": is_error, "content": [{ "type": "text", "text": message }] } }),
                true,
            )
        } else if input.event == HookEventKind::ChildAddress {
            (self.address_child(pg, &input, &actor).await?, true)
        } else {
            let mut effective_call_declares = input.declares.clone();
            let event = match input.event {
                HookEventKind::ToolCall => {
                    let call = proposed(&input)?;
                    effective_call_declares =
                        self.effective_spawn_declaration(SpawnProposalDeclaration {
                            actor: &actor,
                            operation_id: &operation,
                            spawn: input.spawn,
                            clears_ahead: input.clears_ahead,
                            declares: effective_call_declares,
                            call: &call,
                        })?;
                    HookEvent::ToolCall {
                        actor: actor.clone(),
                        call,
                        call_id: Some(operation.clone()),
                        spawn: spawn_kind(input.spawn, input.spawn_naming, input.fan_out_spawn),
                        prompt: fan_out_prompt(
                            &input.session_id,
                            &operation,
                            input.fan_out_spawn,
                            input.fan_out_keyed,
                        ),
                        ruling: None,
                        declares: effective_call_declares.clone().map(DeclaredReturn::from),
                    }
                }
                HookEventKind::Prompt => HookEvent::Prompt {
                    actor: actor.clone(),
                    text: String::new(),
                    settles: None,
                    peer: None,
                    title: None,
                },
                HookEventKind::TurnEnd => HookEvent::TurnEnd {
                    actor: actor.clone(),
                    open_calls: open_calls(&input),
                },
                HookEventKind::ChildTurnEnd => HookEvent::ChildTurnEnd {
                    root: actor.root.clone(),
                    child: actor
                        .child
                        .clone()
                        .ok_or_else(|| invalid_input("not a child session"))?,
                    open_calls: open_calls(&input),
                },
                HookEventKind::ChildEnd => HookEvent::ChildEnd {
                    root: actor.root.clone(),
                    child: actor
                        .child
                        .clone()
                        .ok_or_else(|| invalid_input("not a child session"))?,
                    value: input.output.clone(),
                    open_calls: open_calls(&input),
                },
                HookEventKind::ChildReturn => HookEvent::ChildReturn {
                    root: actor.root.clone(),
                    child: actor
                        .child
                        .clone()
                        .ok_or_else(|| invalid_input("not a child session"))?,
                    value: input
                        .output
                        .clone()
                        .ok_or_else(|| invalid_input("missing output"))?,
                },
                HookEventKind::SessionStart
                | HookEventKind::ToolResult
                | HookEventKind::CancelCall
                | HookEventKind::Remedy
                | HookEventKind::Yell
                | HookEventKind::ChildAddress
                | HookEventKind::SettleCall => {
                    return Err(invalid_input("unsupported OpenAPPA event"));
                }
            };
            if input.event == HookEventKind::ToolCall && input.clears_ahead {
                self.clear_ahead_for_call(&actor, &operation)?;
            }
            let outcome = hooks::handle_embedded_with_options(
                &self.runtime,
                event,
                presentation_options(&input),
            )
            .await;
            self.note_missing_fact(
                refused_by(input.event),
                input.tool.as_deref(),
                missing_fact_retry(&outcome.decision),
            );
            (
                self.decided(
                    &actor,
                    &operation,
                    effective_call_declares.as_ref(),
                    &outcome.decision,
                )?,
                judged(&outcome.decision),
            )
        };
        if !judged {
            return answered_unrecorded(receipts, decision);
        }
        finish_operation(
            &self.store,
            receipts,
            &input,
            &operation,
            &decision,
            session_binding(&input),
        )?;
        if actor.child.is_some()
            && let Some(kind) = child_terminal_stop_kind(input.event, &decision)
        {
            record_child_terminal_stop(pg, &key.organization_id, &key.actor, kind)?;
        }
        Ok(decision)
    }

    /// The sealed spawn binding on the parent's completed allow-call receipt, a fan-out
    /// spawn's prompt key, or the family's in-flight fork when the host named no spawn call.
    fn child_spawn_ref(
        &self,
        pg: &Sql<'_>,
        root: &str,
        input: &Input,
    ) -> napi::Result<(SpawnRef, Option<String>)> {
        if input.fan_out_child {
            let parent = required(&input.parent_id, "parent_id")?;
            let spawn_call_id = required(&input.spawn_call_id, "spawn_call_id")?;
            let prompt = PromptKey(format!("{}:call:{spawn_call_id}", session_actor(parent)));
            return Ok((SpawnRef::FanOut(prompt), Some(spawn_call_id.to_owned())));
        }
        match input.spawn_call_id.as_deref() {
            Some(spawn_call_id) => {
                let parent = required(&input.parent_id, "parent_id")?;
                let binding =
                    released_spawn_binding(pg, &input.organization_id, parent, spawn_call_id)?;
                let spawn_ref =
                    spawn_ref_from_receipt(Some(spawn_call_id), binding).map_err(invariant)?;
                Ok((spawn_ref, None))
            }
            None => {
                let parent = required(&input.parent_id, "parent_id")?;
                let parent_actor = parent_session_actor(pg, root, &input.organization_id, parent)?;
                let prompt = PromptKey(session_actor(parent));
                unmarked_fan_out_or_in_flight(
                    prompt.clone(),
                    self.runtime.open_fan_out_call_id(&parent_actor, &prompt),
                )
            }
        }
    }

    fn settle_fan_out_call(
        &self,
        pg: &Sql<'_>,
        input: &Input,
        actor: &Actor,
    ) -> napi::Result<Value> {
        let call_id = required(&input.tool_call_id, "tool_call_id")?;
        let Some(released) = released_fan_out_spawn(
            pg,
            &input.organization_id,
            &input.session_id,
            call_id,
            input.verified_task_id.as_deref(),
        )?
        else {
            return Ok(json!({ "decision": "ack", "fan_out_settled": false }));
        };
        if !released.ready_to_settle {
            return Ok(json!({ "decision": "ack", "fan_out_settled": false }));
        }
        self.runtime
            .settle_call(actor, format!("call:{call_id}"))
            .map_err(|err| invariant(format!("OpenAPPA could not settle fan-out call: {err}")))?;
        Ok(json!({
            "decision": "ack",
            "fan_out_settled": true,
            "no_return": released.no_return,
        }))
    }

    /// The parent addresses a child it started, so the parent's current label flows into
    /// the child before the child reads the message. The runtime reads a start for a child
    /// it already bound as exactly this. A child that has not started yet is left to its
    /// first event, which takes the parent's label at that point (`addressed_before_start`).
    ///
    /// A started child is the `openappa_sessions` row for this organization whose
    /// `session_id` and `parent_id` are exactly the addressed session and this dispatcher.
    /// That row authorizes a runtime workspace id that does not use the native prefix.
    /// An unstarted native child still has to be named `{parent}:` plus a suffix. A prefix
    /// alone never selects a row: a grandchild or a same-prefix foreign session does not
    /// match `parent_id` and is not joined.
    ///
    /// ChildStart names this dispatcher's family root and the stored child actor, not the
    /// dispatcher's own child trajectory.
    async fn address_child(
        &self,
        pg: &Sql<'_>,
        input: &Input,
        actor: &Actor,
    ) -> napi::Result<Value> {
        let (parent, child_session) = (
            input.session_id.clone(),
            required(&input.spawned_id, "spawned_id")?.to_owned(),
        );
        let (lookup_org, lookup_parent, lookup_child) = (
            input.organization_id.clone(),
            parent.clone(),
            child_session.clone(),
        );
        let started = pg
            .with_client(move |client| {
                Ok(client
                    .query_opt(
                        "SELECT actor FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2 AND parent_id = $3",
                        &[&lookup_org, &lookup_child, &lookup_parent],
                    )?
                    .map(|row| row.get::<_, String>(0)))
            })
            ?;
        let stored_actor = match classify_addressed_child(&parent, &child_session, started) {
            AddressedChild::Rebind(stored_actor) => stored_actor,
            AddressedChild::UnstartedNative => return Ok(json!({ "decision": "ack" })),
            AddressedChild::Foreign => {
                return Ok(json!({
                    "decision": "block",
                    "feedback": "OpenAPPA did not send this message: its recipient is not a child of this session.",
                }));
            }
        };
        let decision = hooks::handle(&self.runtime, rebind_child(&actor.root, stored_actor)).await;
        match decision {
            // The contract text is the child's to read at its own start, not the parent's.
            HookDecision::Ack | HookDecision::Context { .. } => Ok(json!({ "decision": "ack" })),
            other => wire(&other),
        }
    }

    async fn result(
        &self,
        pg: &Sql<'_>,
        receipts: &lease::Receipts,
        input: &Input,
        actor: &Actor,
    ) -> napi::Result<Value> {
        let call_id = required(&input.tool_call_id, "tool_call_id")?.to_owned();
        if let Some(withheld) = peer::forged_read_result(pg, input, &call_id)? {
            return Ok(withheld);
        }
        let key = processed_result_key(input, call_id.clone());
        let operation = operation_key(input, session_binding(input), format!("call:{call_id}"));
        // A replayed result of a call nobody recorded answers the same each time, so it is
        // answered without claiming a receipt for it.
        let inherited = match result_untracked(pg, &key, &operation)? {
            true => match inherited_result(pg, self.store.cipher(), input, &call_id)? {
                None => {
                    let unreleased = unreleased_call(pg, input, &actor.root.0, &call_id)?;
                    return Ok(unknown_result_response(&call_id, unreleased));
                }
                found => found,
            },
            false => None,
        };
        // A recovered receipt is this same result, claimed by a dispatch that
        // stopped mid-processing. It is driven again and completed.
        if let ResultClaim::Complete(decision) =
            claim_result(&self.store, receipts, &key, &actor.root).await?
        {
            return Ok(decision);
        }
        let released = match read_operation_state(pg, &operation)? {
            OperationState::Complete(completed) => completed,
            OperationState::Pending {
                input: recorded,
                context,
            } => {
                // The call's own dispatch stopped after its claim: take its
                // receipt over once that dispatch's lease has expired. Re-drive
                // the recorded call — the runtime replays a committed decision
                // and decides one it never recorded — and complete its receipt,
                // so this result is processed against exactly the answer the
                // host was owed.
                if let Some(completed) = claim_operation(
                    &self.store,
                    receipts,
                    input,
                    &actor.root.0,
                    &operation.operation_id,
                    &recorded,
                    session_binding(input),
                    context.clone(),
                )
                .await?
                {
                    CompletedOperation {
                        input: recorded,
                        context,
                        decision: completed,
                    }
                } else {
                    match self
                        .recover_call(input, actor, receipts, &operation, recorded, context)
                        .await?
                    {
                        Recovery::Completed(completed) => completed,
                        // Neither the call nor its result is decided: both are asked again.
                        Recovery::Unjudged(decision) => {
                            let response = authoritative_unexecuted_response(decision)?;
                            return answered_unrecorded(receipts, response);
                        }
                    }
                }
            }
            OperationState::Absent => {
                // A fork replays the history of the session it forks: a result from before the
                // fork comes back as that session processed it, never as an unknown call.
                let inherited = match inherited {
                    Some(found) => Some(found),
                    None => inherited_result(pg, self.store.cipher(), input, &call_id)?,
                };
                let Some(response) = inherited else {
                    // No call holds this id yet, and one judged under it later must not find
                    // this answer, as a call the runtime could not judge would.
                    let unreleased = unreleased_call(pg, input, &actor.root.0, &call_id)?;
                    return answered_unrecorded(
                        receipts,
                        unknown_result_response(&call_id, unreleased),
                    );
                };
                let approved = decision_text(&response)?;
                self.store
                    .complete_processed_result(key, approved, response.clone(), receipts.owner())
                    .map_err(receipt_failure)?;
                return Ok(response);
            }
        };
        let allowed = matches!(
            released.decision.get("decision").and_then(Value::as_str),
            Some("allow_call" | "pass_control")
        );
        if !allowed {
            let response = authoritative_unexecuted_response(released.decision)?;
            let approved = decision_text(&response)?;
            self.store
                .complete_processed_result(key, approved, response.clone(), receipts.owner())
                .map_err(receipt_failure)?;
            return Ok(response);
        }
        let declared = recorded_declaration(&released.input)?;
        let call = recorded_call(released.context, released.input)?;
        let cancelled = input.event == HookEventKind::CancelCall;
        let output = if cancelled {
            "OpenAPPA withheld the tool-call batch. This tool was not executed. Retry with a new tool-call ID.".to_owned()
        } else {
            input
                .output
                .clone()
                .ok_or_else(|| invalid_input("missing tool output"))?
        };
        let recorded_no_return =
            released.decision.get("no_return").and_then(Value::as_bool) == Some(true);
        let is_no_return_spawn = !cancelled
            && call.spawn
            && (recorded_no_return
                || matches!(declared, Some(crate::input::DeclaredReturn::NoReturn))
                || self
                    .runtime
                    .takes_no_return(actor, &format!("call:{call_id}"))
                    .unwrap_or(false));
        let spawn_value = input
            .spawned_id
            .as_ref()
            .and_then(|_| input.output.clone())
            .filter(|value| !(is_no_return_spawn && value.is_empty()));
        let outcome = match (cancelled, input.outcome) {
            (true, _) => ToolOutcome::Failure {
                message: output.clone(),
            },
            (false, Some(ExecutionOutcome::Success)) => ToolOutcome::Success {
                body: OutcomeBody::Available(output.clone()),
            },
            (false, Some(ExecutionOutcome::Failure)) => ToolOutcome::Failure {
                message: output.clone(),
            },
            (false, Some(ExecutionOutcome::Unknown) | None) => ToolOutcome::Indeterminate,
        };
        let event = if call.spawn && !call.fan_out_spawn {
            // No child return is guessed from an opaque tool result. The child
            // must have reported ChildEnd through its adapter first.
            HookEvent::SpawnResult {
                actor: actor.clone(),
                call: proposed_recorded_call(&call)?,
                call_id: Some(format!("call:{call_id}")),
                outcome,
                child: input
                    .spawned_id
                    .as_deref()
                    .map(session_actor)
                    .map(TrajectoryId),
                value: spawn_value,
            }
        } else {
            HookEvent::ToolResult {
                actor: actor.clone(),
                call: proposed_recorded_call(&call)?,
                call_id: Some(format!("call:{call_id}")),
                outcome,
            }
        };
        let outcome = hooks::handle_embedded_with_options(
            &self.runtime,
            event,
            result_presentation_options(input, &call),
        )
        .await;
        let decision = outcome.decision;
        self.note_missing_fact(
            match call.spawn {
                true => Refused::Return,
                false => Refused::Result,
            },
            Some(&call.tool),
            missing_fact_retry(&decision),
        );
        if cancelled {
            session::require_cancellation_ack(&decision, call.spawn)?;
        }
        if call.fan_out_spawn
            && (cancelled
                || input.settle_fan_out
                || matches!(input.outcome, Some(ExecutionOutcome::Failure)))
        {
            self.runtime
                .settle_call(actor, format!("call:{call_id}"))
                .map_err(|err| {
                    invariant(format!("OpenAPPA could not settle fan-out call: {err}"))
                })?;
        }
        let discard_fan_out_output =
            !cancelled && call.fan_out_spawn && input.settle_fan_out && is_no_return_spawn;
        let approved = match &decision {
            HookDecision::Ack
                if !cancelled
                    && matches!(input.outcome, Some(ExecutionOutcome::Unknown) | None) =>
            {
                "[appa] Tool output withheld: execution outcome is unknown.".into()
            }
            HookDecision::Ack
                if discard_fan_out_output
                    && matches!(input.outcome, Some(ExecutionOutcome::Failure)) =>
            {
                "[appa] Subagent swarm failed (no_return declared; output discarded).".into()
            }
            HookDecision::Ack if discard_fan_out_output => {
                "[appa] Subagent swarm completed (no_return declared; output discarded).".into()
            }
            HookDecision::Ack => output,
            HookDecision::DeliverValue { value } | HookDecision::ChildReturn { value } => {
                value.clone()
            }
            HookDecision::ReplaceOutput { output, .. } => output.clone(),
            HookDecision::Block { reason, .. } => {
                format!("[appa] Tool output withheld: {reason}")
            }
            HookDecision::Refuse { class, detail, .. } => {
                return Err(failure(
                    Failure::Refused(*class),
                    format!("OpenAPPA result refused: {detail}"),
                ));
            }
            _ => return Err(invariant("unexpected tool result decision")),
        };
        let mut response = if cancelled {
            // Never replay an admission for a dispatch we have closed without
            // execution. The processed-result receipt closes this exact call.
            let refusal = json!({ "decision": "deny_call", "feedback": approved });
            refusal
        } else {
            with_presentation_offers(wire(&decision)?, outcome.presentation.as_ref())?
        };
        let output_source = if cancelled || discard_fan_out_output {
            OutputSource::Runtime
        } else {
            match decision {
                HookDecision::Ack
                | HookDecision::DeliverValue { .. }
                | HookDecision::ChildReturn { .. } => OutputSource::Tool,
                HookDecision::ReplaceOutput { .. } | HookDecision::Block { .. } => {
                    OutputSource::Runtime
                }
                _ => return Err(invariant("unexpected tool result decision")),
            }
        };
        response = with_approved_output(&response, approved.clone(), output_source)?;
        if cancelled {
            let operation = cancellation_operation(&call_id);
            let request = json!({ "event": "cancel_call", "tool_call_id": call_id });
            if let Some(saved) = claim_operation(
                &self.store,
                receipts,
                input,
                &actor.root.0,
                &operation,
                &request,
                session_binding(input),
                None,
            )
            .await?
            {
                response = saved;
            } else {
                finish_operation(
                    &self.store,
                    receipts,
                    input,
                    &operation,
                    &response,
                    session_binding(input),
                )?;
            }
        }
        let approved = stored_approved_output(&decision_text(&response)?, &response);
        self.store
            .complete_processed_result(key, approved, response.clone(), receipts.owner())
            .map_err(receipt_failure)?;
        Ok(response)
    }

    /// The runtime's decision as the host reads it. The release of a spawn that declared a
    /// deferred return says whether that is the return it was released under: a
    /// declaration made ahead of the spawn can release it under another, and the host
    /// runs the subagent by the recorded one.
    fn decided(
        &self,
        actor: &Actor,
        call_id: &str,
        declares: Option<&crate::input::DeclaredReturn>,
        decision: &HookDecision,
    ) -> napi::Result<Value> {
        let mut response = wire(decision)?;
        if let (HookDecision::AllowCall { .. }, Some(crate::input::DeclaredReturn::Deferred)) =
            (decision, declares)
            && self
                .runtime
                .defers_return(actor, call_id)
                .map_err(deferred_returns::read_failure)?
        {
            response["defers_return"] = json!(true);
        }
        if matches!(decision, HookDecision::AllowCall { .. })
            && self
                .runtime
                .takes_no_return(actor, call_id)
                .map_err(deferred_returns::read_failure)?
        {
            response["no_return"] = json!(true);
        }
        Ok(response)
    }

    /// Re-drives a call whose receipt an interrupted dispatch left pending,
    /// then completes that receipt with the answer. The runtime replays a
    /// decision it committed and decides afresh one it never recorded, so the
    /// completed receipt holds exactly the answer the first dispatch owed. A
    /// call the runtime could not judge comes back unjudged, uncompleted.
    async fn recover_call(
        &self,
        input: &Input,
        actor: &Actor,
        receipts: &lease::Receipts,
        operation: &OperationKey,
        recorded: Value,
        context: Option<Value>,
    ) -> napi::Result<Recovery> {
        let call = recorded_call(context.clone(), recorded.clone())?;
        let declares = recorded_declaration(&recorded)?;
        let clears_ahead = recorded_clears_ahead(&recorded);
        if clears_ahead {
            self.clear_ahead_for_call(actor, &operation.operation_id)?;
        }
        let proposed_call = proposed_recorded_call(&call)?;
        let effective_declares = self.effective_spawn_declaration(SpawnProposalDeclaration {
            actor,
            operation_id: &operation.operation_id,
            spawn: call.spawn,
            clears_ahead,
            declares,
            call: &proposed_call,
        })?;
        let event = HookEvent::ToolCall {
            actor: actor.clone(),
            call: proposed_call,
            call_id: Some(operation.operation_id.clone()),
            spawn: spawn_kind(call.spawn, call.spawn_naming, call.fan_out_spawn),
            prompt: fan_out_prompt(
                &input.session_id,
                &operation.operation_id,
                call.fan_out_spawn,
                call.fan_out_keyed,
            ),
            ruling: None,
            declares: effective_declares.clone().map(DeclaredReturn::from),
        };
        let outcome = hooks::handle_embedded_with_options(
            &self.runtime,
            event,
            result_presentation_options(input, &call),
        )
        .await;
        self.note_missing_fact(
            Refused::Call,
            Some(&call.tool),
            missing_fact_retry(&outcome.decision),
        );
        let decision = self.decided(
            actor,
            &operation.operation_id,
            effective_declares.as_ref(),
            &outcome.decision,
        )?;
        if !judged(&outcome.decision) {
            return Ok(Recovery::Unjudged(decision));
        }
        self.store
            .complete_operation(operation.clone(), decision.clone(), receipts.owner())
            .map_err(receipt_failure)?;
        Ok(Recovery::Completed(CompletedOperation {
            input: recorded,
            context,
            decision,
        }))
    }

    /// Clears any unspent ahead return declaration on `actor` before proposing a
    /// spawn whose host call carries an explicit inline return contract. If an
    /// interrupted dispatch already committed `operation_id` to the family log,
    /// leaves the ahead state untouched so recovery cannot erase a later ahead
    /// declaration made before the call's receipt completed.
    fn clear_ahead_for_call(&self, actor: &Actor, operation_id: &str) -> napi::Result<()> {
        let acting = actor.child.as_ref().unwrap_or(&actor.root);
        let already_committed = match self.store.log(&actor.root) {
            Ok(log) => {
                log.call_bindings()
                    .any(|binding| binding.trajectory == acting && binding.call_id == operation_id)
                    || log.denied_call_position(acting, operation_id).is_some()
            }
            Err(appa_eventlog::ReadError::UnknownRoot { .. }) => false,
            Err(error) => return Err(storage(error)),
        };
        if !already_committed {
            self.runtime
                .clear_return_ahead(actor)
                .map_err(deferred_returns::read_failure)?;
        }
        Ok(())
    }

    /// Drops the host's implicit `DeclaredReturn::Deferred` fallback when the
    /// acting trajectory holds a current, unspent, unbound non-deferred spawn
    /// approval for the same call (for example after executing a block remedy
    /// offer on an earlier non-deferred spawn proposal), or when replaying an
    /// already-committed non-deferred decision for `operation_id`.
    fn effective_spawn_declaration(
        &self,
        proposal: SpawnProposalDeclaration<'_>,
    ) -> napi::Result<Option<crate::input::DeclaredReturn>> {
        if !proposal.spawn
            || proposal.clears_ahead
            || !matches!(
                proposal.declares,
                Some(crate::input::DeclaredReturn::Deferred)
            )
        {
            return Ok(proposal.declares);
        }
        let Ok(canonical_args) = appa_engine::params::CanonicalArguments::parse(
            proposal.call.arguments.get().as_bytes(),
        ) else {
            return Ok(proposal.declares);
        };
        let log = match self.store.log(&proposal.actor.root) {
            Ok(log) => log,
            Err(appa_eventlog::ReadError::UnknownRoot { .. }) => return Ok(proposal.declares),
            Err(error) => return Err(storage(error)),
        };
        let acting = proposal
            .actor
            .child
            .as_ref()
            .unwrap_or(&proposal.actor.root);
        let acting_id = appa_engine::value::TrajectoryId::new(&acting.0);
        let batches = log.stamped_batches();
        if standing_non_deferred_spawn_approval(
            &batches,
            self.served,
            &acting_id,
            proposal.operation_id,
            &proposal.call.tool,
            &canonical_args,
        ) {
            return Ok(None);
        }
        Ok(proposal.declares)
    }
}

struct SpawnProposalDeclaration<'a> {
    actor: &'a Actor,
    operation_id: &'a str,
    spawn: bool,
    clears_ahead: bool,
    declares: Option<crate::input::DeclaredReturn>,
    call: &'a ProposedCall,
}

fn standing_non_deferred_spawn_approval(
    batches: &[appa_engine::engine::StampedBatch<'_>],
    served_revision: Option<u64>,
    acting: &appa_engine::value::TrajectoryId,
    operation_id: &str,
    tool: &str,
    canonical_args: &appa_engine::params::CanonicalArguments,
) -> bool {
    use appa_engine::{
        basis::{PolicyBasis, SubjectKey},
        fact::Fact,
        transition::ProposalBatchId,
        value::{CallOccurrence, OfferId, ResolvedCall, TrajectoryId},
    };
    use std::collections::{BTreeMap, BTreeSet};

    let target_occurrence = CallOccurrence::new(operation_id);
    for batch in batches.iter().rev() {
        for fact in batch.facts.iter().rev() {
            if let Fact::ProposalBatchDecided {
                trajectory,
                spawn,
                occurrence: Some(occurrence),
                ..
            } = fact
                && trajectory == acting
                && occurrence == &target_occurrence
            {
                return !spawn.is_some_and(|mark| mark.deferral());
            }
        }
    }

    let mut view_stamp: Option<u64> = None;
    let mut family_version: u64 = 0;
    let mut flow_versions: BTreeMap<TrajectoryId, u64> = BTreeMap::new();
    let mut subject_generations: BTreeMap<SubjectKey, u64> = BTreeMap::new();
    let mut batch_deferral: BTreeMap<(ProposalBatchId, u32), bool> = BTreeMap::new();
    let mut offer_deferral: BTreeMap<OfferId, bool> = BTreeMap::new();
    let mut unspent: BTreeSet<OfferId> = BTreeSet::new();
    let mut approvals: BTreeMap<OfferId, (ResolvedCall, PolicyBasis)> = BTreeMap::new();

    for batch in batches {
        let batch_revision = batch.revision.map(|revision| revision.value());
        if let (Some(revision), Some(stamp)) = (batch_revision, view_stamp)
            && revision > stamp
        {
            family_version += 1;
        }
        if batch.facts.is_empty() {
            view_stamp = batch_revision.or(view_stamp);
            continue;
        }
        for fact in batch.facts {
            match fact {
                Fact::BasisAdvanced { advance, .. } => {
                    if advance.family {
                        family_version += 1;
                    }
                    for trajectory in &advance.flows {
                        *flow_versions.entry(trajectory.clone()).or_default() += 1;
                    }
                    for subject in &advance.subjects {
                        *subject_generations.entry(subject.clone()).or_default() += 1;
                    }
                }
                Fact::ProposalBatchDecided { batch, spawn, .. } => {
                    if let Some(mark) = spawn
                        && let Ok(position) = u32::try_from(mark.index())
                    {
                        batch_deferral.insert((batch.clone(), position), mark.deferral());
                    }
                }
                Fact::OfferOpened { offer, subject, .. } => {
                    let deferral = match subject {
                        SubjectKey::Call {
                            batch, position, ..
                        } => batch_deferral
                            .get(&(batch.clone(), *position))
                            .copied()
                            .unwrap_or(false),
                        SubjectKey::Approval(_)
                        | SubjectKey::ConfinedResult(_)
                        | SubjectKey::Return(_) => false,
                    };
                    offer_deferral.insert(*offer, deferral);
                }
                Fact::CallApproved {
                    trajectory,
                    offer,
                    call,
                    return_policy,
                    basis,
                    occurrence,
                    ..
                } => {
                    if trajectory == acting
                        && occurrence.is_none()
                        && return_policy.is_some()
                        && !offer_deferral.get(offer).copied().unwrap_or(false)
                    {
                        unspent.insert(*offer);
                        approvals.insert(*offer, (call.clone(), *basis));
                    }
                }
                Fact::CallApprovalConsumed { offer, .. } => {
                    unspent.remove(offer);
                }
                _ => {}
            }
        }
        view_stamp = batch_revision.or(view_stamp);
    }

    if let (Some(served), Some(stamp)) = (served_revision, view_stamp)
        && served > stamp
    {
        family_version += 1;
    }

    let current_flow = flow_versions.get(acting).copied().unwrap_or(0);
    unspent.iter().any(|offer| {
        let Some((approved_call, basis)) = approvals.get(offer) else {
            return false;
        };
        let current_subject = subject_generations
            .get(&SubjectKey::Approval(*offer))
            .copied()
            .unwrap_or(0);
        approved_call.tool().as_str() == tool
            && approved_call.canonical_arguments() == canonical_args
            && basis.family.value() == family_version
            && basis.flow.value() == current_flow
            && basis.subject.value() == current_subject
    })
}

fn fan_out_prompt(
    session_id: &str,
    operation_id: &str,
    fan_out_spawn: bool,
    fan_out_keyed: bool,
) -> Option<PromptKey> {
    if !fan_out_spawn {
        return None;
    }
    let actor = session_actor(session_id);
    if fan_out_keyed {
        Some(PromptKey(format!("{actor}:{operation_id}")))
    } else {
        Some(PromptKey(actor))
    }
}

/// The parent watermark bounding tool results a child session can inherit when a client (such as
/// Codex `fork_turns="all"`) copies pre-spawn parent history into the child's requests. Resolved
/// from the bound `ForkOpened` dispatch in the family log (which covers both `SpawnRef::Binding`
/// and unnamed `SpawnRef::InFlight` single spawns as well as `ForkId::Member` fan-out children),
/// falling back to the explicit spawn call id. If no trustworthy parent spawn receipt timestamp
/// exists, returns `None` so inherited parent results are withheld fail-closed rather than
/// substituting the current database time.
fn child_fork_watermark(
    store: &LogStore,
    pg: &Sql<'_>,
    root: &TrajectoryId,
    child: &TrajectoryId,
    input: &Input,
    fan_out_call_id: Option<&str>,
) -> napi::Result<Option<SystemTime>> {
    let Some(parent_id) = input.parent_id.as_deref() else {
        return Ok(None);
    };
    let bound_operation = match store.log(root) {
        Ok(log) => bound_child_spawn_operation_in(
            log.facts(),
            log.call_bindings()
                .map(|binding| (binding.dispatch, binding.call_id)),
            &child.0,
        ),
        Err(appa_eventlog::ReadError::UnknownRoot { .. }) => None,
        Err(error) => return Err(storage(error)),
    };
    let fallback_operation = fan_out_call_id
        .or(input.spawn_call_id.as_deref())
        .map(|spawn_id| format!("call:{spawn_id}"));
    let Some(operation) = bound_operation.or(fallback_operation) else {
        return Ok(None);
    };
    let org = input.organization_id.clone();
    let parent = parent_id.to_owned();
    pg.with_client(move |client| {
        Ok(client
            .query_opt(
                "SELECT created_at FROM openappa_operations WHERE organization_id = $1 AND session_id = $2 AND operation_id = $3",
                &[&org, &parent, &operation],
            )?
            .map(|row| row.get::<_, SystemTime>(0)))
    })
    .map_err(sql_failure)
}

fn bound_child_spawn_operation_in<'a>(
    facts: &[appa_engine::fact::Fact],
    mut call_bindings: impl Iterator<Item = (&'a appa_engine::value::DispatchId, &'a str)>,
    child_actor: &str,
) -> Option<String> {
    let child_id = appa_engine::value::TrajectoryId::new(child_actor);
    let spawn_dispatch = facts.iter().rev().find_map(|fact| match fact {
        appa_engine::fact::Fact::ForkOpened { trajectory, fork } if trajectory == &child_id => {
            Some(fork.dispatch())
        }
        _ => None,
    })?;
    call_bindings
        .find(|(dispatch, _)| *dispatch == spawn_dispatch)
        .map(|(_, call_id)| {
            if call_id.starts_with("call:") {
                call_id.to_owned()
            } else {
                format!("call:{call_id}")
            }
        })
}

fn parent_session_actor(
    pg: &Sql<'_>,
    root: &str,
    organization_id: &str,
    parent_session_id: &str,
) -> napi::Result<Actor> {
    let key = SessionKey::new(organization_id, parent_session_id);
    let grand_parent = pg.with_client(move |client| {
        Ok(client
            .query_opt(
                "SELECT parent_id FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                &[&key.organization_id, &key.actor],
            )?
            .and_then(|row| row.get::<_, Option<String>>(0)))
    })?;
    Ok(expected_actor(
        root,
        parent_session_id,
        grand_parent.as_deref(),
    ))
}

fn unmarked_fan_out_or_in_flight(
    prompt: PromptKey,
    lookup: Result<Option<String>, EmbeddedPeerError>,
) -> napi::Result<(SpawnRef, Option<String>)> {
    match lookup.map_err(deferred_returns::read_failure)? {
        Some(bound_call_id) => {
            let raw_id = bound_call_id
                .strip_prefix("call:")
                .unwrap_or(&bound_call_id)
                .to_owned();
            Ok((SpawnRef::FanOut(prompt), Some(raw_id)))
        }
        None => Ok((SpawnRef::InFlight, None)),
    }
}

#[cfg(test)]
mod fan_out_lookup_tests {
    use super::*;

    #[test]
    fn unmarked_fan_out_lookup_propagates_errors_instead_of_falling_back_to_in_flight() {
        let prompt = PromptKey("parent-actor".into());
        assert_eq!(
            unmarked_fan_out_or_in_flight(prompt.clone(), Ok(Some("call:wf-1".into()))).unwrap(),
            (SpawnRef::FanOut(prompt.clone()), Some("wf-1".into())),
        );
        assert_eq!(
            unmarked_fan_out_or_in_flight(prompt.clone(), Ok(None)).unwrap(),
            (SpawnRef::InFlight, None),
        );

        let storage_err = unmarked_fan_out_or_in_flight(
            prompt.clone(),
            Err(EmbeddedPeerError::Storage("corrupt event payload".into())),
        )
        .unwrap_err();
        assert_eq!(
            serde_json::from_str::<Value>(&storage_err.reason).unwrap()["code"],
            "storage",
        );

        let refused_err = unmarked_fan_out_or_in_flight(
            prompt,
            Err(EmbeddedPeerError::Refused(
                "trajectory root mismatch".into(),
            )),
        )
        .unwrap_err();
        assert_eq!(
            serde_json::from_str::<Value>(&refused_err.reason).unwrap()["code"],
            "trajectory",
        );
    }

    #[test]
    fn standing_non_deferred_spawn_approval_tracks_currency_revision_consumption_and_replay() {
        use appa_engine::{
            audience::AudienceEvidence,
            basis::{BasisAdvance, DecidedAct, SubjectKey},
            engine::StampedBatch,
            fact::{Fact, ReturnPolicy},
            params::CanonicalArguments,
            plan::{ExecutableRemedyPlan, PlanId},
            profile::PolicyRevision,
            transition::{ProposalBatchId, SpawnMark},
            value::{BlockId, CallOccurrence, DispatchId, OfferId, ResolvedCall, TrajectoryId},
        };
        use std::collections::BTreeSet;

        let acting = TrajectoryId::new("parent");
        let args = CanonicalArguments::parse(br#"{"prompt":"investigate"}"#).unwrap();
        let other_args = CanonicalArguments::parse(br#"{"prompt":"other"}"#).unwrap();
        let call: ResolvedCall = serde_json::from_value(json!({
            "tool": "spawn_subagent",
            "arguments": "{\"prompt\":\"investigate\"}",
            "annotation": null,
        }))
        .unwrap();
        let offer_id: OfferId = serde_json::from_value(json!(
            "1111111111111111111111111111111111111111111111111111111111111111"
        ))
        .unwrap();
        let block_id: BlockId = serde_json::from_value(json!(
            "2222222222222222222222222222222222222222222222222222222222222222"
        ))
        .unwrap();
        let plan_id: PlanId = serde_json::from_value(json!(0)).unwrap();
        let batch_id = ProposalBatchId::new("batch-1");
        let basis_zero = serde_json::from_value(json!({
            "family": 0,
            "flow": 0,
            "subject": 0,
        }))
        .unwrap();
        let opened = Fact::OfferOpened {
            trajectory: acting.clone(),
            offer: offer_id,
            block: block_id,
            act: DecidedAct::Proposals(batch_id.clone()),
            call: call.digest(),
            subject: SubjectKey::Call {
                trajectory: acting.clone(),
                batch: batch_id.clone(),
                position: 0,
            },
            plan: ExecutableRemedyPlan {
                id: plan_id,
                steps: Vec::new(),
                required: Vec::new(),
            },
            basis: basis_zero,
            evidence: AudienceEvidence::default(),
        };

        let base_facts = vec![
            Fact::ProposalBatchDecided {
                trajectory: acting.clone(),
                batch: batch_id.clone(),
                proposals: vec![call.clone()],
                spawn: Some(SpawnMark::at(0)),
                released: Vec::new(),
                evidence: AudienceEvidence::default(),
                occurrence: Some(CallOccurrence::new("call:blocked")),
            },
            opened,
            Fact::CallApproved {
                trajectory: acting.clone(),
                offer: offer_id,
                call: call.clone(),
                plan: plan_id,
                acceptance: None,
                rulings: Vec::new(),
                output: None,
                return_policy: Some(ReturnPolicy::Void),
                basis: basis_zero,
                evidence: AudienceEvidence::default(),
                occurrence: None,
                carries: None,
            },
        ];

        let batches = [StampedBatch {
            revision: Some(PolicyRevision::FIRST),
            facts: &base_facts,
        }];
        assert!(standing_non_deferred_spawn_approval(
            &batches,
            Some(1),
            &acting,
            "call:retry",
            "spawn_subagent",
            &args,
        ));
        assert!(!standing_non_deferred_spawn_approval(
            &batches,
            Some(1),
            &acting,
            "call:retry",
            "spawn_subagent",
            &other_args,
        ));
        // Crossing to policy revision 2 invalidates revision 1 approvals.
        assert!(!standing_non_deferred_spawn_approval(
            &batches,
            Some(2),
            &acting,
            "call:retry",
            "spawn_subagent",
            &args,
        ));

        // Moving the trajectory's flow basis makes the standing approval stale.
        let flow_moved = [Fact::BasisAdvanced {
            trajectory: acting.clone(),
            act: DecidedAct::Proposals(ProposalBatchId::new("batch-2")),
            advance: BasisAdvance {
                family: false,
                flows: BTreeSet::from([acting.clone()]),
                subjects: Vec::new(),
            },
            revision: Some(PolicyRevision::FIRST),
        }];
        let stale_batches = [
            StampedBatch {
                revision: Some(PolicyRevision::FIRST),
                facts: &base_facts,
            },
            StampedBatch {
                revision: Some(PolicyRevision::FIRST),
                facts: &flow_moved,
            },
        ];
        assert!(!standing_non_deferred_spawn_approval(
            &stale_batches,
            Some(1),
            &acting,
            "call:retry",
            "spawn_subagent",
            &args,
        ));

        // Consuming the approval retires it for later calls, while replaying the
        // consuming operation_id keeps its committed non-deferred class.
        let dispatch = DispatchId::new(acting.clone(), call.digest(), 0);
        let consumed = [
            Fact::BasisAdvanced {
                trajectory: acting.clone(),
                act: DecidedAct::Proposals(ProposalBatchId::new("batch-retry")),
                advance: BasisAdvance {
                    family: false,
                    flows: BTreeSet::new(),
                    subjects: vec![SubjectKey::Approval(offer_id)],
                },
                revision: Some(PolicyRevision::FIRST),
            },
            Fact::CallApprovalConsumed {
                trajectory: acting.clone(),
                offer: offer_id,
                dispatch: dispatch.clone(),
            },
            Fact::ProposalBatchDecided {
                trajectory: acting.clone(),
                batch: ProposalBatchId::new("batch-retry"),
                proposals: vec![call],
                spawn: Some(SpawnMark::at(0)),
                released: vec![dispatch],
                evidence: AudienceEvidence::default(),
                occurrence: Some(CallOccurrence::new("call:retry")),
            },
        ];
        let consumed_batches = [
            StampedBatch {
                revision: Some(PolicyRevision::FIRST),
                facts: &base_facts,
            },
            StampedBatch {
                revision: Some(PolicyRevision::FIRST),
                facts: &consumed,
            },
        ];
        assert!(standing_non_deferred_spawn_approval(
            &consumed_batches,
            Some(1),
            &acting,
            "call:retry",
            "spawn_subagent",
            &args,
        ));
        assert!(!standing_non_deferred_spawn_approval(
            &consumed_batches,
            Some(1),
            &acting,
            "call:next",
            "spawn_subagent",
            &args,
        ));
    }

    #[test]
    fn bound_child_spawn_operation_resolves_single_and_member_forks() {
        use appa_engine::{
            fact::Fact,
            value::{DispatchId, ForkId, ResolvedCall, TrajectoryId},
        };

        let parent = TrajectoryId::new("parent");
        let single_child = TrajectoryId::new("child-single");
        let member_child = TrajectoryId::new("child-member");
        let call: ResolvedCall = serde_json::from_value(json!({
            "tool": "spawn_subagent",
            "arguments": "{}",
            "annotation": null,
        }))
        .unwrap();
        let single_dispatch = DispatchId::new(parent.clone(), call.digest(), 0);
        let fan_out_dispatch = DispatchId::new(parent, call.digest(), 1);
        let facts = vec![
            Fact::ForkOpened {
                trajectory: single_child.clone(),
                fork: ForkId::of(&single_dispatch),
            },
            Fact::ForkOpened {
                trajectory: member_child.clone(),
                fork: ForkId::member(&fan_out_dispatch, &member_child),
            },
        ];
        let bindings = [
            (&single_dispatch, "call:s-single"),
            (&fan_out_dispatch, "wf-1"),
        ];

        assert_eq!(
            bound_child_spawn_operation_in(&facts, bindings.iter().copied(), "child-single"),
            Some("call:s-single".to_owned()),
        );
        assert_eq!(
            bound_child_spawn_operation_in(&facts, bindings.iter().copied(), "child-member"),
            Some("call:wf-1".to_owned()),
        );
        assert_eq!(
            bound_child_spawn_operation_in(&facts, bindings.iter().copied(), "unknown-child"),
            None,
        );
    }
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/// Cumulative embedded engine samples for the host's existing Prometheus endpoint.
#[napi(js_name = "collectOpenappaMetrics")]
pub fn collect_openappa_metrics() -> napi::Result<String> {
    metrics::collect().map_err(|_| napi::Error::from_reason("OpenAPPA metric collection failed"))
}
// SPDX-SnippetEnd
