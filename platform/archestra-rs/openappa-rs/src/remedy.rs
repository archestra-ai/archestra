use crate::{
    Sql,
    admin_api::{ContentEncryption, DispatchPolicy},
    errors::{
        BindingFailure, Failure, failure, invalid_input, invariant, panicked, remedy_refused,
        sql_failure, storage,
    },
    initialized,
    input::{
        ExecutionMode, HookEventKind, Input, OfferId, OfferInput, OfferOwner, RecordedCall,
        RulingInput, validate,
    },
    operations::{
        BLOCKED_CALL, CallPresentation, OperationState, UNRELEASED_CALL_CODE, UnreleasedCall,
        canonical_tool, encrypted_receipts, read_operation_state, routing_owner, spelled_tool,
        validate_trajectory,
    },
    retained_refusal, run, sealed,
    session::session_actor,
};
use appa_eventlog::{
    OperationKey, ReceiptBinding, SessionScope,
    encryption::{StorageCipher, field_context},
};
use appa_runtime::api::{
    ExecuteRemedyPlanArgs, NoAnswerClass, RemedyOutcome, RemedyPresentation, RemedyRefusal,
};
use appa_runtime_api::{HookDecision, ProposedCall, SpawnNaming, WireDecision, WireReview};
use futures_util::FutureExt;
use napi_derive::napi;
use serde::Serialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::{panic::AssertUnwindSafe, time::SystemTime};

#[derive(serde::Deserialize)]
pub(crate) struct HostRemedyArgs {
    #[serde(flatten)]
    pub(crate) runtime: ExecuteRemedyPlanArgs,
    #[serde(default)]
    pub(crate) defer_return: bool,
}

/// Executes a remedy for the proxy-stamped trajectory, resolving that session
/// from PostgreSQL. The caller, when present, is the receipt spender.
#[napi(js_name = "executeRemedyByOffer")]
pub async fn execute_remedy_by_offer(
    input: String,
    policy: DispatchPolicy,
    encryption: Option<ContentEncryption>,
) -> napi::Result<String> {
    let input: OfferInput = serde_json::from_str(&input).map_err(invalid_input)?;
    if input.organization_id.is_empty()
        || input.organization_id.len() > 512
        || input.organization_id.chars().any(char::is_control)
    {
        return Err(invalid_input("invalid organization identity"));
    }
    validate_trajectory(&input.trajectory)?;
    match (input.execution_mode, &input.tool_call_id) {
        (ExecutionMode::Tracked, Some(tool_call_id))
            if !tool_call_id.is_empty()
                && tool_call_id.len() <= 1024
                && !tool_call_id.chars().any(char::is_control) => {}
        (ExecutionMode::Tracked, _) => {
            return Err(invalid_input("tracked remedy requires tool_call_id"));
        }
        (ExecutionMode::Untracked, None) => {}
        (ExecutionMode::Untracked, Some(_)) => {
            return Err(invalid_input(
                "untracked remedy must not include tool_call_id",
            ));
        }
    }
    let visible_arguments = object_raw(&input.arguments, "remedy arguments")?;
    let original_arguments = original_arguments_raw(&input.original_arguments)?;
    let _: HostRemedyArgs = serde_json::from_str(visible_arguments.get()).map_err(invalid_input)?;
    let state = initialized().await?;
    let owner = {
        let leased = state.lease().await?;
        routing_owner(&Sql(&leased.state.store), &input)?
    };
    let Some(owner) = owner else {
        return Ok(
            with_offer_status(render_unknown_offer()?, OfferStatusKind::Unknown)?.to_string(),
        );
    };
    let input = Input {
        yell_receiver: None,
        yell_subject: None,
        organization_id: owner.organization_id,
        // Scopes a caller-bound receipt to the authenticated spender. Absent
        // for an anonymous organization token.
        caller_id: input.caller_id.clone(),
        agent_id: None,
        session_id: owner.session_id,
        parent_id: owner.parent_id,
        principal: None,
        fork_of: None,
        imports: Vec::new(),
        presenter: input.presenter,
        event: HookEventKind::Remedy,
        operation_id: None,
        tool_call_id: input.tool_call_id,
        tool: None,
        arguments: Some(visible_arguments),
        original_arguments: Some(original_arguments),
        spawn: false,
        fan_out_spawn: false,
        fan_out_keyed: false,
        fan_out_child: false,
        settle_fan_out: false,
        output: None,
        spawned_id: None,
        spawn_call_id: None,
        child_native_id: None,
        verified_task_id: None,
        outcome: None,
        owner_root: Some(owner.root),
        spelling: None,
        dispatch: None,
        presentation: Some(input.presentation),
        ruling: input.ruling,
        precheck_refusal: input.precheck_refusal,
        withhold_consult_content: input.withhold_consult_content,
        answered_call_ids: None,
        declares: None,
        clears_ahead: false,
        spawn_naming: SpawnNaming::Unnamed,
    };
    validate(&input)?;
    let response: Value = serde_json::from_str(&run(input, policy.try_into()?, encryption).await?)
        .map_err(invariant)?;
    Ok(with_offer_status(response, OfferStatusKind::Known)?.to_string())
}

#[napi(object)]
#[derive(Serialize)]
pub struct OfferReviewOutput {
    pub offer_id: String,
    pub text: String,
    pub session_id: String,
    /// The reviewed call's tool, as the host proposed it.
    pub tool: Option<String>,
    /// The reviewed call's arguments as JSON text. The ledger keeps them as
    /// JSONB, so key order and spacing can differ from the proposal; the
    /// values cannot.
    pub arguments: Option<String>,
    /// The review's coverage items as JSON text. Absent means unknown (a
    /// review stored before the runtime typed it, or one that joins several
    /// authorities), so show `text`; `[]` means the ruling accepts nothing else.
    pub scope: Option<String>,
    /// The ruling authority's own hint to the reviewer, when it declares one.
    pub hint: Option<String>,
    /// The deployment line the session's family follows, whose head moving retires
    /// the offer.
    pub deployment: String,
}

/// Reads an offer's original refusal from authenticated, host-scoped journal
/// records, including encrypted and escaped decisions. Executes no remedy.
#[napi(js_name = "retainedOfferRefusal")]
pub fn retained_offer_refusal(
    input: String,
    encryption: Option<ContentEncryption>,
) -> napi::Result<Option<String>> {
    std::panic::catch_unwind(AssertUnwindSafe(|| {
        let input = serde_json::from_str(&input).map_err(invalid_input)?;
        let cipher = match encryption {
            Some(encryption) => StorageCipher::encrypted(encryption.key.as_ref(), encryption.scope)
                .map_err(invalid_input)?,
            None => StorageCipher::Plain,
        };
        retained_refusal::find(input, &cipher).map_err(invalid_input)
    }))
    .map_err(|_| panicked("OpenAPPA retained refusal lookup failed"))?
}

/// Loads the review entry for an offer from the retained DenyCall in PostgreSQL.
/// Session routing comes from the proxy-stamped current trajectory; no offer-owner lookup.
#[napi(js_name = "loadOfferReview")]
pub async fn load_offer_review(
    organization_id: String,
    session_id: String,
    offer_id: String,
    #[napi(ts_arg_type = "'runtime' | 'attended' | 'delegated' | 'unknown' | 'reviewer'")]
    presenter: String,
    encryption: Option<ContentEncryption>,
) -> napi::Result<Option<OfferReviewOutput>> {
    let presenter = crate::lines::Presenter::parse(&presenter)?;
    // Mirror execute_remedy_by_offer: clone state, drop the mutex, then lease
    // a connection before host SQL so review loads never contend with
    // dispatches on the runtime state mutex.
    let state = initialized().await?.encrypted(encryption)?;
    let leased = state.lease().await?;
    let pg = &Sql(&leased.state.store);
    let key = crate::session::SessionKey::new(&organization_id, &session_id);
    let root = crate::session::recorded_root(pg, &key)?;
    let deployment = leased
        .state
        .variant_of(&organization_id, root.as_deref(), presenter)
        .await?
        .line(&organization_id)
        .as_str()
        .to_owned();
    let on_line = |review: Option<OfferReviewOutput>| {
        review.map(|review| OfferReviewOutput {
            deployment: deployment.clone(),
            ..review
        })
    };
    if pg.0.cipher().is_encrypted() {
        let receipts = encrypted_receipts(pg, &organization_id, &session_id)?
            .into_iter()
            .map(|receipt| (receipt.input, receipt.decision));
        return Ok(on_line(review_in(receipts, &offer_id, &session_id)));
    }
    // The SQL closure needs its own offer id copy because it must be 'static.
    let target_offer_id = offer_id.clone();
    let review = pg
        .with_client(move |client| {
            // session_id is the leading PK column of openappa_operations, and
            // organization_id is an additional tenancy guard. The JSONB match
            // is pushed into SQL so only the matching entry's text crosses the
            // boundary instead of every reviewed decision. The lateral join
            // scans each reviewed decision's entries linearly, which is
            // bounded by the handful of review entries a policy's DenyCall
            // carries; it is not sized for unbounded per-decision reviews.
            // The reviewed call is the one this receipt admitted or blocked:
            // its host context, or the semantic input of a receipt that
            // predates context. A remedy's receipt names the call in its answer.
            // The entry's own arguments come first: an input sanitizer can
            // rewrite the call, and the approval releases the rewritten one.
            let row = client.query_opt(
                &format!(
                    "SELECT entry->>'text' AS text, \
                     (entry->'scope')::text AS scope, \
                     entry->>'hint' AS hint, \
                     COALESCE(o.decision->'{BLOCKED_CALL}'->>'tool', o.input->'context'->>'tool', o.input->'semantic'->>'tool') AS tool, \
                     COALESCE(entry->'arguments', o.decision->'{BLOCKED_CALL}'->'arguments', o.input->'context'->'arguments', o.input->'semantic'->'arguments')::text AS arguments \
                     FROM openappa_operations o \
                     CROSS JOIN LATERAL jsonb_array_elements(o.decision->'review') AS entry \
                     WHERE o.organization_id=$1 AND o.session_id=$2 AND o.status='complete' \
                     AND NOT {} \
                     AND o.decision->'review' IS NOT NULL \
                     AND entry->>'offer_id' = $3 \
                     ORDER BY o.created_at DESC \
                     LIMIT 1",
                    sealed::ESCAPED
                ),
                &[&organization_id, &session_id, &target_offer_id],
            )?;
            if let Some(row) = row {
                return Ok(Some(OfferReviewOutput {
                    offer_id: target_offer_id,
                    text: row.get("text"),
                    session_id,
                    tool: row.get("tool"),
                    arguments: row.get("arguments"),
                    scope: row.get("scope"),
                    hint: row.get("hint"),
                    deployment: String::new(),
                }));
            }
            let opened = sealed::read(
                client,
                &StorageCipher::Plain,
                sealed::Receipts::Escaped,
                "o.organization_id=$1 AND o.session_id=$2",
                &[&organization_id, &session_id],
            )?;
            Ok(review_in(
                opened.into_iter().map(|receipt| (receipt.input, receipt.decision)),
                &target_offer_id,
                &session_id,
            ))
        })
        ?;
    Ok(on_line(review))
}

/// What a tracked remedy's operation receipt holds.
#[napi(object)]
pub struct RecordedRemedy {
    #[napi(ts_type = "'absent' | 'pending' | 'complete'")]
    pub state: String,
    /// The remedy's answer as JSON, once its dispatch completed the receipt.
    pub decision: Option<String>,
}

/// The outcome the gateway's dispatch recorded for a session's tracked remedy call. Read
/// only: that dispatch is the receipt's one writer, so this claims, recovers and repairs
/// neither the operation nor the call's processed result.
#[napi(js_name = "readRemedyOutcome")]
pub async fn read_remedy_outcome(
    organization_id: String,
    session_id: String,
    tool_call_id: String,
    encryption: Option<ContentEncryption>,
) -> napi::Result<RecordedRemedy> {
    for (name, value, limit) in [
        ("organization identity", &organization_id, 512),
        ("session identity", &session_id, 1024),
        ("tool call id", &tool_call_id, 1024),
    ] {
        if value.is_empty() || value.len() > limit || value.chars().any(char::is_control) {
            return Err(invalid_input(format!("invalid {name}")));
        }
    }
    let result = AssertUnwindSafe(async move {
        let state = initialized().await?.encrypted(encryption)?;
        let leased = state.lease().await?;
        let pg = &Sql(&leased.state.store);
        let operation_id = tracked_remedy_operation(&tool_call_id);
        let Some(session_id) = remedy_session(
            pg,
            &organization_id,
            &session_id,
            &tool_call_id,
            &operation_id,
        )?
        else {
            return Ok(RecordedRemedy {
                state: "absent".to_owned(),
                decision: None,
            });
        };
        let key = OperationKey {
            session: SessionScope {
                organization_id,
                session_id,
            },
            // The read matches the session and operation alone; no binding narrows it.
            binding: ReceiptBinding::Session { caller_id: None },
            operation_id,
        };
        Ok(match read_operation_state(pg, &key)? {
            OperationState::Absent => RecordedRemedy {
                state: "absent".to_owned(),
                decision: None,
            },
            OperationState::Pending { .. } => RecordedRemedy {
                state: "pending".to_owned(),
                decision: None,
            },
            OperationState::Complete(completed) => RecordedRemedy {
                state: "complete".to_owned(),
                decision: Some(completed.decision.to_string()),
            },
        })
    })
    .catch_unwind()
    .await;
    match result {
        Ok(result) => result,
        Err(_) => Err(panicked("OpenAPPA panicked while reading a remedy outcome")),
    }
}

/// The session that holds the remedy's receipt: this one, or the nearest ancestor session
/// it forked from (`forked_from`) or was spawned by (`parent_id`), where the remedy completed
/// before `forked_at`. Forks and children that copy pre-spawn parent history (such as Codex
/// `fork_turns="all"`) replay their source's completed pre-branch remedy results, just as
/// [`inherited_result`] answers ordinary calls.
fn remedy_session(
    pg: &Sql<'_>,
    organization_id: &str,
    session_id: &str,
    tool_call_id: &str,
    operation_id: &str,
) -> napi::Result<Option<String>> {
    let (organization_id, mut current_session_id, tool_call_id, operation_id) = (
        organization_id.to_owned(),
        session_id.to_owned(),
        tool_call_id.to_owned(),
        operation_id.to_owned(),
    );
    pg.with_client(move |client| {
        if client
            .query_opt(
                "SELECT 1 FROM openappa_operations WHERE organization_id = $1 AND session_id = $2 AND operation_id = $3",
                &[&organization_id, &current_session_id, &operation_id],
            )?
            .is_some()
        {
            return Ok(Some(current_session_id));
        }
        let mut effective_cutoff: Option<SystemTime> = None;
        for _ in 0..MAX_FORK_DEPTH {
            // `openappa_sessions` is keyed by `(organization_id, actor)` where `actor` is
            // `session_actor(&current_session_id)`, whereas `forked_from`, `parent_id`,
            // `openappa_operations.session_id`, and `openappa_processed_results.session_id`
            // store the plain `session_id` string.
            let Some((ancestor_session_id, forked_at)) = client
                .query_opt(
                    "SELECT COALESCE(forked_from, parent_id), forked_at FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                    &[&organization_id, &session_actor(&current_session_id)],
                )?
                .and_then(|row| {
                    row.get::<_, Option<String>>(0)
                        .zip(row.get::<_, Option<SystemTime>>(1))
                })
            else {
                return Ok(None);
            };
            let cutoff = effective_cutoff.map_or(forked_at, |prev| prev.min(forked_at));
            effective_cutoff = Some(cutoff);
            // Tracked remedies complete both `openappa_operations` (which has no `completed_at`
            // column) and `openappa_processed_results` (which records `completed_at` in
            // `finish_remedy`). Require both rows complete with `COALESCE(r.completed_at,
            // r.created_at) < cutoff` so a remedy claimed before a fork/spawn that is still
            // pending or finishes afterward cannot leak into the descendant's history.
            if client
                .query_opt(
                    "SELECT 1 \
                     FROM openappa_operations o \
                     JOIN openappa_processed_results r \
                       ON r.organization_id = o.organization_id \
                      AND r.session_id = o.session_id \
                      AND r.tool_call_id = $4 \
                     WHERE o.organization_id = $1 \
                       AND o.session_id = $2 \
                       AND o.operation_id = $3 \
                       AND o.status = 'complete' \
                       AND r.status = 'complete' \
                       AND COALESCE(r.completed_at, r.created_at) < $5",
                    &[
                        &organization_id,
                        &ancestor_session_id,
                        &operation_id,
                        &tool_call_id,
                        &cutoff,
                    ],
                )?
                .is_some()
            {
                return Ok(Some(ancestor_session_id));
            }
            current_session_id = ancestor_session_id;
        }
        Ok(None)
    })
    .map_err(sql_failure)
}

/// The review entry for `offer_id` among a session's receipts, newest first,
/// with the reviewed call's tool and arguments.
fn review_in(
    receipts: impl IntoIterator<Item = (Value, Value)>,
    offer_id: &str,
    session_id: &str,
) -> Option<OfferReviewOutput> {
    receipts.into_iter().find_map(|(input, decision)| {
        let review = decision["review"]
            .as_array()?
            .iter()
            .find(|entry| entry["offer_id"].as_str() == Some(offer_id))?;
        let source = decision
            .get(BLOCKED_CALL)
            .or_else(|| input.get("context"))
            .or_else(|| input.get("semantic"))
            .unwrap_or(&input);
        Some(OfferReviewOutput {
            offer_id: offer_id.to_owned(),
            session_id: session_id.to_owned(),
            text: review["text"].as_str().unwrap_or_default().to_owned(),
            tool: source["tool"].as_str().map(str::to_owned),
            arguments: review
                .get("arguments")
                .or_else(|| source.get("arguments"))
                .map(Value::to_string),
            scope: review.get("scope").map(Value::to_string),
            hint: review["hint"].as_str().map(str::to_owned),
            deployment: String::new(),
        })
    })
}

/// The `approved_output` column of a completed tool result, which holds the text a second
/// time when the stored decision already carries it (`approved_output`, set by
/// [`with_approved_output`]). A long text is stored in the decision alone, and the column
/// holds `sha256:<hex>` of it.
///
/// Contract, checked at the pinned OpenAPPA revision and by the base commit's own code:
/// nothing reads the column as content. A replay answers from the decision
/// (`ProcessedResultClaim::Complete { decision, .. }` here and in `peer.rs`,
/// `inherited_result` selects `decision`), `resolve_result_claim` only requires the column
/// non-null, and `resolve_result_completion` compares it with the value a second completion
/// of a complete row passes, which no path in this crate or the base commit makes after a
/// claim answered `Complete`. Re-check all three when the OpenAPPA pin moves, and before
/// anything reads the column. No schema changes: the column stays non-null text.
pub(crate) fn stored_approved_output(approved: &str, decision: &Value) -> String {
    let carried = decision.get("approved_output").and_then(Value::as_str) == Some(approved);
    if carried && approved.len() > REFERENCE_FROM_BYTES {
        format!("sha256:{}", sha256_hex(approved.as_bytes()))
    } else {
        approved.to_owned()
    }
}

/// Texts up to this size stay readable in the column.
const REFERENCE_FROM_BYTES: usize = 1024;

#[derive(Serialize)]
struct ApprovedOutput<'a, T> {
    #[serde(flatten)]
    decision: &'a T,
    approved_output: String,
    output_source: OutputSource,
}

#[derive(Serialize)]
struct OfferStatusResponse<'a> {
    #[serde(flatten)]
    response: &'a Value,
    offer: OfferStatus,
}

#[derive(Serialize)]
struct OfferStatus {
    status: OfferStatusKind,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum OfferStatusKind {
    Known,
    Unknown,
}

#[derive(Serialize)]
struct HostMcpResult {
    decision: &'static str,
    approved_output: String,
    output_source: OutputSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    result: HostToolResult,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OutputSource {
    Runtime,
    Tool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostToolResult {
    is_error: bool,
    content: Vec<HostText>,
}

#[derive(Serialize)]
struct HostText {
    #[serde(rename = "type")]
    kind: &'static str,
    text: String,
}

pub(crate) fn with_approved_output<T: Serialize>(
    decision: &T,
    approved_output: String,
    output_source: OutputSource,
) -> napi::Result<Value> {
    serde_json::to_value(ApprovedOutput {
        decision,
        approved_output,
        output_source,
    })
    .map_err(invariant)
}

fn render_unknown_offer() -> napi::Result<Value> {
    let approved_output = "[appa] No live offer with this id is available.".to_owned();
    serde_json::to_value(HostMcpResult {
        decision: "mcp_result",
        approved_output: approved_output.clone(),
        output_source: OutputSource::Runtime,
        reason: Some("unknown_control_call"),
        result: HostToolResult {
            is_error: true,
            content: vec![HostText {
                kind: "text",
                text: approved_output,
            }],
        },
    })
    .map_err(invariant)
}

/// Constructs a refusal response not generated by the runtime engine.
/// Used for control-gate refusals and host precheck refusals.
pub(crate) fn runtime_refusal(text: String) -> napi::Result<Value> {
    serde_json::to_value(HostMcpResult {
        decision: "mcp_result",
        approved_output: text.clone(),
        output_source: OutputSource::Runtime,
        reason: None,
        result: HostToolResult {
            is_error: true,
            content: vec![HostText { kind: "text", text }],
        },
    })
    .map_err(invariant)
}

/// Carries the typed outcome a runtime refusal states onto a host response built from its
/// text, in the fields and spelling the runtime's wire gives it.
pub(crate) fn with_refusal_outcomes(
    mut response: Value,
    refusal: &HookDecision,
) -> napi::Result<Value> {
    let stated = WireDecision::of(refusal);
    let object = response
        .as_object_mut()
        .ok_or_else(|| invariant("decision is not an object"))?;
    for (field, value) in [
        ("outcomes", stated.outcomes.map(|held| json!(held))),
        ("deciding", stated.deciding.map(|deciding| json!(deciding))),
        ("retry", stated.retry.map(|retry| json!(retry))),
    ] {
        if let Some(value) = value {
            object.insert(field.to_owned(), value);
        }
    }
    Ok(response)
}

fn with_offer_status(response: Value, status: OfferStatusKind) -> napi::Result<Value> {
    serde_json::to_value(OfferStatusResponse {
        response: &response,
        offer: OfferStatus { status },
    })
    .map_err(invariant)
}

pub(crate) fn with_presentation_offers(
    mut response: Value,
    presentation: Option<&RemedyPresentation>,
) -> napi::Result<Value> {
    let offers = presentation_offer_ids(presentation);
    if offers.is_empty() {
        return Ok(response);
    }
    let object = response
        .as_object_mut()
        .ok_or_else(|| invariant("decision is not an object"))?;
    object.insert(
        "offers".to_owned(),
        json!(
            offers
                .into_iter()
                .map(|id| json!({ "offer_id": id.0 }))
                .collect::<Vec<_>>()
        ),
    );
    Ok(response)
}

/// What a remedy's outcome offers the call next: after a refusal, and after an authority gave no
/// answer while a person can still decide.
pub(crate) fn next_offers(outcome: &RemedyOutcome) -> Option<RemedyPresentation> {
    match outcome {
        RemedyOutcome::Declined { presentation, .. } => Some(presentation.clone()),
        RemedyOutcome::NoAnswer {
            feedback,
            offers,
            review,
            ..
        } if !offers.is_empty() => Some(RemedyPresentation {
            feedback: feedback.clone(),
            outcomes: None,
            offers: offers.clone(),
            review: review.clone(),
            display: Vec::new(),
        }),
        _ => None,
    }
}

/// Records on a remedy's answer what the call is offered next: the offers, the reviews that a
/// person can be asked, and the call itself. The next remedy finds its review here, as the first
/// one finds it on the block of the call.
pub(crate) fn with_next_offers(
    response: Value,
    presentation: &RemedyPresentation,
    blocked: &CallPresentation,
) -> napi::Result<Value> {
    let mut response = with_presentation_offers(response, Some(presentation))?;
    if presentation.offers.is_empty() {
        return Ok(response);
    }
    let object = response
        .as_object_mut()
        .ok_or_else(|| invariant("decision is not an object"))?;
    let reviews: Vec<WireReview> = presentation
        .review
        .iter()
        .map(|review| WireReview {
            offer_id: review.offer.clone(),
            text: review.text.clone(),
            authority: review.authority.clone(),
            hint: review.hint.clone(),
            scope: review.scope.clone(),
            arguments: review.arguments.clone(),
        })
        .collect();
    if !reviews.is_empty() {
        object.insert("review".to_owned(), json!(reviews));
    }
    object.insert(BLOCKED_CALL.to_owned(), blocked.context());
    Ok(response)
}

fn presentation_offer_ids(presentation: Option<&RemedyPresentation>) -> Vec<OfferId> {
    presentation
        .map(|presentation| {
            presentation
                .offers
                .iter()
                .map(|offer| OfferId(offer.id.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// Context for a remedy outcome, including offer ownership, offer ID,
/// and human review decision.
pub(crate) struct RemedyAct<'a> {
    pub(crate) owner: &'a OfferOwner,
    pub(crate) offer_id: &'a str,
    pub(crate) ruling: Option<RulingInput>,
    /// The control tool as the client was presented it.
    pub(crate) control_tool: &'a str,
}

pub(crate) fn render_remedy_outcome(
    outcome: RemedyOutcome,
    act: &RemedyAct,
) -> napi::Result<Value> {
    let owner = Some(act.owner);
    let (output_source, reason, is_error, text) = match outcome {
        RemedyOutcome::Authorized { call, .. } => (
            OutputSource::Runtime,
            None,
            false,
            render_released_call("Authorized", &call, owner),
        ),
        RemedyOutcome::Returned { value } => (OutputSource::Tool, None, false, value),
        RemedyOutcome::Declined { presentation, .. } => (
            OutputSource::Runtime,
            None,
            false,
            render_human_denial(&presentation, act)
                .or_else(|| render_check_denial(&presentation, act))
                .unwrap_or(presentation.feedback),
        ),
        // The offer stands and the feedback tells the model what to do next:
        // an answer for it, not a runtime failure that ends the turn. It is an
        // error result because nothing was released.
        RemedyOutcome::NoAnswer { feedback, .. } => (OutputSource::Runtime, None, true, feedback),
        RemedyOutcome::Refused {
            reason: appa_runtime::api::RemedyRefusal::Runtime { detail },
        } => {
            return Err(remedy_refused(format!(
                "OpenAPPA remedy interrupted: {detail}"
            )));
        }
        // Nothing was applied and the offer stands, so the model learns how to go on rather
        // than the turn ending on a runtime failure.
        RemedyOutcome::Refused {
            reason: RemedyRefusal::Unanswered { annotator, class },
        } => (
            OutputSource::Runtime,
            None,
            true,
            render_unanswered(&annotator, class, act.control_tool),
        ),
        RemedyOutcome::Refused {
            reason: appa_runtime::api::RemedyRefusal::AlreadyExecuting,
        } => {
            return Err(failure(
                Failure::Binding(BindingFailure::HeldElsewhere),
                "OpenAPPA remedy is still executing; retry the request",
            ));
        }
        RemedyOutcome::Refused { reason } => (
            OutputSource::Runtime,
            unknown_control_reason(&reason),
            true,
            reason.detail().into_owned(),
        ),
    };
    serde_json::to_value(HostMcpResult {
        decision: "mcp_result",
        approved_output: text.clone(),
        output_source,
        reason,
        result: HostToolResult {
            is_error,
            content: vec![HostText { kind: "text", text }],
        },
    })
    .map_err(invariant)
}

/// Formats a human reviewer denial message.
/// The runtime records the denial and retires the offer.
/// Rewriting requires three conditions: the host recorded a denial, the runtime
/// returned a block, and the offer was retired.
/// Otherwise, the original runtime text returns unchanged.
fn render_human_denial(presentation: &RemedyPresentation, act: &RemedyAct) -> Option<String> {
    let block = denied_block(&presentation.feedback);
    let denied = act.ruling == Some(RulingInput::Deny)
        && block.starts_with("[appa] Blocked:")
        && !presentation
            .offers
            .iter()
            .any(|offer| offer.id == act.offer_id);
    if !denied {
        return None;
    }
    let target = act
        .owner
        .spelling
        .as_deref()
        .or(act.owner.tool.as_deref())
        .map_or_else(
            || "this call".to_owned(),
            |tool| format!("this call to {tool}"),
        );
    // The runtime records the denial on the call: proposed again in this
    // session, the call gets no plan that asks anyone, a script included.
    let mut text = format!(
        "[appa] Denied: the human reviewer refused {target}. It did not run and will not run. \
         Do not retry it or re-submit it with changed arguments or encoding to get another \
         approval; tell the user it was denied. The denial holds for the rest of this session, \
         also when the user asks for the same call again; a new session can ask for it again."
    );
    if !presentation.offers.is_empty() {
        text.push_str("\n\nThe policy still offers options that do not need this reviewer:\n");
        text.push_str(block);
    }
    Some(text)
}

/// Renders the denial of an authority that is no person, such as a battery's script, while the
/// policy still offers the call another plan. A script answers for the calls it knows and leaves
/// the rest to the next authority, and a model reads its denial as final unless told so.
fn render_check_denial(presentation: &RemedyPresentation, act: &RemedyAct) -> Option<String> {
    let another = act.ruling.is_none()
        && !presentation.offers.is_empty()
        && denied_block(&presentation.feedback) != presentation.feedback;
    another.then(|| {
        format!(
            "{}\n\nAn automatic check gave this answer, not a person. The policy still offers the plans above. \
             Apply one that fits now: when it needs a person's approval, that call asks for it itself.",
            presentation.feedback
        )
    })
}

/// The call's block in a denial's feedback, past the line the runtime leads it with to name
/// the authority that denied the plan. The text above says who refused the call.
fn denied_block(feedback: &str) -> &str {
    match feedback.split_once('\n') {
        Some((lead, block))
            if lead.starts_with("[appa] authority ") && lead.ends_with(" denied this plan.") =>
        {
            block
        }
        _ => feedback,
    }
}

/// Built from the typed class: the runtime's own text may change wording or grow detail.
fn render_unanswered(annotator: &str, class: NoAnswerClass, control_tool: &str) -> String {
    let next = match class.is_transient() {
        true => format!("Call the {control_tool} tool again with the same offer id."),
        false => format!(
            "A retry will not help until an administrator checks the configuration of `{annotator}`."
        ),
    };
    format!(
        "[appa] Not applied: the policy check `{annotator}` gave no answer ({class}). Nothing changed and the offer still stands. {next}"
    )
}

fn unknown_control_reason(reason: &RemedyRefusal) -> Option<&'static str> {
    match reason {
        // A superseded offer, and a stale one on a result, was a live one gone stale,
        // reported before as an unknown offer.
        RemedyRefusal::Unvouched
        | RemedyRefusal::UnknownOffer
        | RemedyRefusal::Superseded
        | RemedyRefusal::StaleResult => Some("unknown_control_call"),
        // Its text says how to declare at the spawn's block instead.
        RemedyRefusal::UnvouchedDeclaration
        | RemedyRefusal::AttemptReused
        | RemedyRefusal::UnidentifiedDeclaration
        | RemedyRefusal::AmbiguousReplay
        | RemedyRefusal::InvalidOfferId(_)
        | RemedyRefusal::ActorMismatch
        | RemedyRefusal::AlreadyExecuting
        | RemedyRefusal::ApprovalPending
        | RemedyRefusal::Unanswered { .. }
        | RemedyRefusal::Runtime { .. } => None,
    }
}

/// A plan that only declares a subagent's return covers none of the call's other gaps, so
/// the runtime authorizes it and the retry can still be refused.
const RECHECKED: &str = "The call is checked again and can still be blocked for another reason; then follow that block. ";

fn render_released_call(status: &str, call: &ProposedCall, owner: Option<&OfferOwner>) -> String {
    // A call made through the dispatch tool is retried through it: the client
    // may hold no tool by the target's own name.
    if let Some(dispatch) = owner.and_then(|owner| owner.dispatch.as_deref()) {
        return format!(
            "[appa] {status}. {RECHECKED}Call the {dispatch} tool again with exactly these arguments: {{\"tool_name\":{},\"tool_args\":{}}}",
            Value::String(spelled_tool(&call.tool)),
            retry_arguments(call)
        );
    }
    let tool = owner
        .and_then(|owner| owner.spelling.clone())
        .unwrap_or_else(|| spelled_tool(&call.tool));
    // A model that just ran a remedy moves straight on to the retry and never
    // mentions it; the user must still learn which plan changed their session.
    // The user may have accepted the plan through ask_user, so the text does
    // not credit the model with the choice.
    format!(
        "[appa] {status}. Tell the user in your reply which plan was accepted. Make this your next call: until it runs, the session keeps its current label and calls that need the plan stay blocked. {RECHECKED}Call the {tool} tool again with exactly these arguments: {}",
        retry_arguments(call)
    )
}

/// The released call's arguments as the client spelled them. Before the
/// runtime judges a call, the backend (`normalizeToolArgumentsForPolicy`)
/// copies a command tool's `command` argument to `cmd`, or `cmd` to
/// `command`, a Read, Write, Edit, `view` or `create` call's `path` to
/// `file_path`, and a lowercase `edit` call's `path` to `filePath` when it has
/// none, so a rule matches every client's spelling. The client's tool accepts
/// only its own spelling, and a model that follows the tool schema cannot send
/// the copy, so the retry text leaves it out. The backend copies the retry the
/// same way, so the retry still matches the released call.
fn retry_arguments(call: &ProposedCall) -> String {
    let raw = call.arguments.get();
    let tool = call.tool.as_str();
    let tool = tool
        .strip_prefix("builtin:")
        .or_else(|| {
            tool.strip_prefix("host/")
                .and_then(|rest| rest.split_once('/'))
                .map(|(_, name)| name)
        })
        .unwrap_or(tool);
    let lowered = tool.to_ascii_lowercase();
    // The same tools the backend copies an argument for.
    let command_tool = matches!(
        lowered.as_str(),
        "bash" | "mcp__workspace__bash" | "shell" | "exec_command" | "run_command" | "cmd"
    );
    let path_copy_target = match tool {
        "Read" | "Write" | "Edit" | "view" | "create" => Some("file_path"),
        "edit" => Some("filePath"),
        _ => None,
    };
    if !command_tool && path_copy_target.is_none() {
        return raw.to_owned();
    }
    let Ok(Value::Object(arguments)) = serde_json::from_str::<Value>(raw) else {
        return raw.to_owned();
    };
    let copies = |original: &str, copy: &str| {
        arguments.get(original).is_some() && arguments.get(original) == arguments.get(copy)
    };
    // The path copy reads `/` where a Windows client sent `\`.
    let path_copied = path_copy_target.and_then(|target| {
        arguments
            .get("path")
            .and_then(Value::as_str)
            .map(|path| path.replace('\\', "/"))
            .filter(|path| arguments.get(target).and_then(Value::as_str) == Some(path.as_str()))
            .map(|_| target)
    });
    let copy = if command_tool && copies("command", "cmd") {
        // Codex's exec_command is the one command tool that spells it `cmd`.
        if lowered == "exec_command" {
            "command"
        } else {
            "cmd"
        }
    } else if let Some(target) = path_copied {
        // Only a call without the target key gets the copy.
        target
    } else {
        return raw.to_owned();
    };
    Value::Object(
        arguments
            .into_iter()
            .filter(|(name, _)| name != copy)
            .collect(),
    )
    .to_string()
}

pub(crate) fn remedy_operation(input: &Input) -> napi::Result<String> {
    match &input.tool_call_id {
        Some(tool_call_id) => Ok(tracked_remedy_operation(tool_call_id)),
        // Direct clients without a provider call id get a durable crash fence,
        // but no later result is inferred from a fabricated transport id.
        None => Ok(format!(
            "remedy:untracked:{}",
            sha256_hex(
                serde_json::to_vec(&sorted_keys(remedy_fingerprint(input)?)).map_err(invariant)?
            )
        )),
    }
}

/// `value` with every object's keys in sorted order, as serde_json writes them
/// without its `preserve_order` feature. A workspace build in which another crate
/// turns that feature on (Cargo unifies features) must not change remedy ids.
fn sorted_keys(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            Value::Object(
                entries
                    .into_iter()
                    .map(|(key, value)| (key, sorted_keys(value)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted_keys).collect()),
        other => other,
    }
}

fn tracked_remedy_operation(tool_call_id: &str) -> String {
    format!("remedy:{tool_call_id}")
}

pub(crate) fn sha256_hex(input: impl AsRef<[u8]>) -> String {
    Sha256::digest(input)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn remedy_fingerprint(input: &Input) -> napi::Result<Value> {
    Ok(json!({
        "visible_arguments": raw_object_value(input.arguments.as_deref(), "remedy arguments")?,
        "original_arguments": raw_object_value(
            input.original_arguments.as_deref().or(input.arguments.as_deref()),
            "remedy arguments",
        )?,
    }))
}

pub(crate) fn remedy_request(input: &Input) -> napi::Result<Value> {
    Ok(json!({
        "event": "remedy",
        "tool_call_id": input.tool_call_id,
        "arguments": raw_object_value(input.arguments.as_deref(), "remedy arguments")?,
        "original_arguments": raw_object_value(
            input.original_arguments.as_deref().or(input.arguments.as_deref()),
            "remedy arguments",
        )?,
        "organization_id": input.organization_id,
        "caller_id": input.caller_id,
        "session_id": input.session_id,
        "parent_id": input.parent_id,
        "owner_root": input.owner_root,
    }))
}

fn original_arguments_raw(arguments: &str) -> napi::Result<Box<RawValue>> {
    let value: Value = serde_json::from_str(arguments).map_err(invalid_input)?;
    if !value.is_object() {
        return Err(invalid_input(
            "original remedy arguments must be a JSON object",
        ));
    }
    serde_json::value::to_raw_value(&value).map_err(invariant)
}

fn object_raw(arguments: &RawValue, name: &str) -> napi::Result<Box<RawValue>> {
    let value: Value = serde_json::from_str(arguments.get()).map_err(invalid_input)?;
    if !value.is_object() {
        return Err(invalid_input(format!("{name} must be a JSON object")));
    }
    serde_json::value::to_raw_value(&value).map_err(invariant)
}

fn raw_object_value(arguments: Option<&RawValue>, name: &str) -> napi::Result<Value> {
    let arguments = arguments.ok_or_else(|| invalid_input(format!("missing {name}")))?;
    let value: Value = serde_json::from_str(arguments.get()).map_err(invalid_input)?;
    if value.is_object() {
        Ok(value)
    } else {
        Err(invalid_input(format!("{name} must be a JSON object")))
    }
}

/// How many forks up the line a result is looked for. A fork of a fork of … deeper than this
/// sees an older result as unknown, which withholds it: the safe side.
pub(crate) const MAX_FORK_DEPTH: usize = 32;

/// The decision the session this one forks from (or the parent session that spawned this child
/// when the client copies pre-spawn parent history, such as Codex `fork_turns="all"`) processed
/// for `call_id`, looked up the lineage line. Accepts only results completed before `forked_at`
/// (see `open_fork` and `child_fork_watermark`), so it replays the history the trajectory started
/// with rather than later parent activity. A result completed before completion times were recorded
/// falls back to its claim time.
pub(crate) fn inherited_result(
    pg: &Sql<'_>,
    cipher: &StorageCipher,
    input: &Input,
    call_id: &str,
) -> napi::Result<Option<Value>> {
    let (organization_id, mut current_session_id, call_id, cipher) = (
        input.organization_id.clone(),
        input.session_id.clone(),
        call_id.to_owned(),
        cipher.clone(),
    );
    pg.with_client(move |client| {
        let mut effective_cutoff: Option<SystemTime> = None;
        for _ in 0..MAX_FORK_DEPTH {
            // `openappa_sessions` is keyed by `(organization_id, actor)` where `actor` is
            // `session_actor(&current_session_id)`, whereas `forked_from`, `parent_id`, and
            // `openappa_processed_results.session_id` store the plain `session_id` string.
            let Some((ancestor_session_id, forked_at)) = client
                .query_opt(
                    "SELECT COALESCE(forked_from, parent_id), forked_at FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                    &[&organization_id, &session_actor(&current_session_id)],
                )?
                .and_then(|row| {
                    row.get::<_, Option<String>>(0)
                        .zip(row.get::<_, Option<SystemTime>>(1))
                })
            else {
                return Ok(None);
            };
            let cutoff = effective_cutoff.map_or(forked_at, |prev| prev.min(forked_at));
            effective_cutoff = Some(cutoff);
            if let Some(row) = client.query_opt(
                "SELECT decision FROM openappa_processed_results WHERE session_id = $1 AND tool_call_id = $2 AND organization_id = $3 AND status = 'complete' AND COALESCE(completed_at, created_at) < $4",
                &[&ancestor_session_id, &call_id, &organization_id, &cutoff],
            )? {
                let Some(stored) = row.get::<_, Option<Value>>(0) else {
                    return Ok(None);
                };
                let context = field_context(&[
                    "openappa_processed_results",
                    &organization_id,
                    &ancestor_session_id,
                    &call_id,
                    "decision",
                ]);
                return Ok(Some(cipher.open_json(&context, stored)?));
            }
            current_session_id = ancestor_session_id;
        }
        Ok(None)
    })
    .map_err(sql_failure)
}

pub(crate) fn decision_text(response: &Value) -> napi::Result<String> {
    response
        .get("approved_output")
        .or_else(|| response.get("feedback"))
        .or_else(|| response.get("detail"))
        .or_else(|| response.get("reason"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| invariant("control response lacks model-visible text"))
}

pub(crate) fn recorded_call(
    context: Option<Value>,
    legacy_input: Value,
) -> napi::Result<RecordedCall> {
    let value = context.unwrap_or(legacy_input);
    serde_json::from_value(value).map_err(|_| storage("released call receipt lacks call context"))
}

pub(crate) fn proposed_recorded_call(call: &RecordedCall) -> napi::Result<ProposedCall> {
    Ok(ProposedCall {
        tool: canonical_tool(&call.tool)?,
        arguments: call.arguments.clone(),
        cwd: None,
    })
}

pub(crate) fn authoritative_unexecuted_response(decision: Value) -> napi::Result<Value> {
    let feedback = decision
        .get("feedback")
        .or_else(|| decision.get("detail"))
        .or_else(|| decision.get("reason"))
        .and_then(Value::as_str)
        .unwrap_or("OpenAPPA blocked this tool call");
    with_approved_output(
        &decision,
        format!("{feedback}\n\n{UNEXECUTED_CALL_HINT}"),
        OutputSource::Runtime,
    )
}

/// Appended to every ruling a model reads in place of a blocked call's result,
/// in Chat and in every proxied client alike, so it is the one place to state
/// what to do after a block. The ruling counts readers rather than naming
/// them, and a model left to fill the gap invents who they are. Nor can it know
/// whether the person the user wants to send to is one of them, and asking the
/// user first hands them a question that the policy answers at the send, so an
/// unknown recipient does not make a plan unfit. Clients spell
/// tool names differently, so tools are named generically, ask_user by the
/// short name every spelling keeps. Which question tool to use follows
/// ask_user's own description: the client's own first. A plan is carried out
/// by the call the ruling shows for it, which is not always the remedy tool (a
/// redispatch plan names another tool to run first). The hint says what to do
/// and who decides; provider safety classifiers refused requests that told the
/// model to skip the user.
const UNEXECUTED_CALL_HINT: &str = "The tool did not run. A plan fits unless the narrower session could no longer do what the user asked for or will clearly ask next. If you cannot tell whether a recipient is among the readers, the plan fits: the policy checks the recipient when you make that call. Apply a fitting plan with the exact call that the ruling shows for it. When the policy requires approval, that call asks the user itself, so do not ask first. If no plan fits, ask the user with a question tool, not in plain text: the client's own question tool if it has one, otherwise ask_user, and say which part of their request the plan would prevent. In questions and replies, describe the block and any plan in the ruling's own words, and do not guess who the readers are beyond the audiences the ruling names. If the ruling offers no plan, explain the ruling to the user.";

/// A result for a call this session never released. The code tells the proxy
/// that nothing ran on the runtime's side: a remedy the gateway never ran
/// comes back this way, and the proxy shows the model what the client returned
/// instead of this text. It is a separate field because callers read `reason`
/// as the text of a block.
/// The notice names the call, which the model already knows, and not why it was withheld:
/// `unreleased` carries that for the host's log.
pub(crate) fn unknown_result_response(call_id: &str, unreleased: UnreleasedCall) -> Value {
    let approved_output = format!(
        "[appa] The output of tool call {call_id} was withheld; the call may have run. If you still need its output, run the tool again."
    );
    json!({
        "decision": "block",
        "feedback": approved_output,
        "approved_output": approved_output,
        "output_source": OutputSource::Runtime,
        "code": UNRELEASED_CALL_CODE,
        "unreleased": unreleased,
    })
}

#[cfg(test)]
mod typed_tests {
    use super::{
        RemedyAct, authoritative_unexecuted_response, presentation_offer_ids, render_released_call,
        render_remedy_outcome, runtime_refusal, unknown_result_response, with_refusal_outcomes,
    };
    use crate::input::{OfferId, OfferOwner};
    use crate::operations::{UnreleasedCall, presentation_from_context};
    use appa_runtime::api::{RemedyOutcome, RemedyPresentation};
    use appa_runtime_api::OfferedRemedy;
    use serde_json::Value;

    #[test]
    fn a_control_gate_refusal_states_the_runtime_outcome_beside_its_text() {
        use appa_runtime_api::{HookDecision, Outcomes, Remediable, Remedy, RetryHint};

        let missing = HookDecision::Block {
            reason: "no answer".into(),
            outcomes: Some(Outcomes::MissingFact(RetryHint::AfterRepair)),
        };
        let response =
            with_refusal_outcomes(runtime_refusal("no answer".into()).unwrap(), &missing).unwrap();
        assert_eq!(response["approved_output"], "no answer");
        assert_eq!(response["outcomes"], serde_json::json!(["missing_fact"]));
        assert_eq!(response["deciding"], "missing_fact");
        assert_eq!(response["retry"], "after_repair");

        let remediable = HookDecision::DenyCall {
            feedback: "needs a ruling".into(),
            offers: Vec::new(),
            review: Vec::new(),
            outcomes: Some(Outcomes::Remediable(Remediable::new(
                Remedy::Consent,
                [Remedy::WaivableGap],
            ))),
        };
        let response = with_refusal_outcomes(
            runtime_refusal("needs a ruling".into()).unwrap(),
            &remediable,
        )
        .unwrap();
        assert_eq!(
            response["outcomes"],
            serde_json::json!(["waivable_gap", "consent"])
        );
        assert_eq!(response["deciding"], "consent");
        assert!(response.get("retry").is_none());

        let unstated = HookDecision::Block {
            reason: "legacy".into(),
            outcomes: None,
        };
        let response =
            with_refusal_outcomes(runtime_refusal("legacy".into()).unwrap(), &unstated).unwrap();
        assert_eq!(response, runtime_refusal("legacy".into()).unwrap());
    }

    #[test]
    fn remedy_operation_preserves_existing_receipt_identifiers() {
        let mut input: crate::input::Input = serde_json::from_str(
            r#"{
                "presenter": "attended", "organization_id": "test-organization",
                "session_id": "test-session",
                "event": "remedy",
                "arguments": {"value": 1}
            }"#,
        )
        .unwrap();

        assert_eq!(
            super::remedy_operation(&input).unwrap(),
            "remedy:untracked:1069ef23007b183f1d41a1944bbab35a87080806febc7c4fba3a17ae9750c58a"
        );
        input.tool_call_id = Some("test-call".to_owned());
        assert_eq!(super::remedy_operation(&input).unwrap(), "remedy:test-call");
    }

    #[test]
    fn runtime_like_prose_cannot_create_offer_ownership() {
        let presentation = RemedyPresentation {
            feedback: "[appa] Blocked. execute_remedy_plan(offer_id: \"untrusted-snippet\")"
                .to_owned(),
            outcomes: None,
            offers: Vec::new(),
            review: Vec::new(),
            display: Vec::new(),
        };

        assert!(presentation_offer_ids(Some(&presentation)).is_empty());
    }

    #[test]
    fn only_structured_runtime_offers_are_registered() {
        let presentation = RemedyPresentation {
            feedback: "arbitrary runtime prose".to_owned(),
            outcomes: None,
            offers: vec![OfferedRemedy {
                id: "typed-offer".to_owned(),
                returns: None,
                input_sanitizer: None,
            }],
            review: Vec::new(),
            display: Vec::new(),
        };

        assert_eq!(
            presentation_offer_ids(Some(&presentation)),
            vec![OfferId("typed-offer".to_owned())]
        );
    }

    #[test]
    fn retry_text_comes_from_recorded_context_and_old_rows_fall_back() {
        let recorded = presentation_from_context(Some(&serde_json::json!({
            "tool": "archestra__whoami",
            "arguments": {"verbose": true},
            "spawn": false,
            "spelling": "client_whoami",
            "dispatch": "my_gateway_archestra__run_tool"
        })));
        let call = appa_runtime_api::ProposedCall {
            tool: "mcp/archestra/whoami".to_owned(),
            arguments: serde_json::value::to_raw_value(&serde_json::json!({ "verbose": true }))
                .unwrap(),
            cwd: None,
        };
        let hint = render_released_call("Authorized", &call, Some(&owner_from(recorded)));
        let (prefix, arguments) = hint.split_once("exactly these arguments: ").unwrap();
        assert_eq!(
            prefix,
            "[appa] Authorized. The call is checked again and can still be blocked for another reason; \
             then follow that block. Call the my_gateway_archestra__run_tool tool again with "
        );
        assert_eq!(
            serde_json::from_str::<Value>(arguments).unwrap(),
            serde_json::json!({ "tool_name": "archestra__whoami", "tool_args": { "verbose": true } })
        );

        let legacy = presentation_from_context(Some(&serde_json::json!({
            "tool": "read_untrusted",
            "arguments": {"path": "report.txt"},
            "spawn": false
        })));
        assert!(legacy.spelling.is_none());
        assert!(legacy.dispatch.is_none());
        let direct = render_released_call(
            "Authorized",
            &appa_runtime_api::ProposedCall {
                tool: "read_untrusted".to_owned(),
                arguments: serde_json::value::to_raw_value(
                    &serde_json::json!({ "path": "report.txt" }),
                )
                .unwrap(),
                cwd: None,
            },
            Some(&owner_from(legacy)),
        );
        assert!(direct.contains("Call the read_untrusted tool again"));
        assert!(!direct.contains("run_tool"));
        assert!(presentation_from_context(None).tool.is_none());
    }

    fn owner_from(presentation: crate::operations::CallPresentation) -> OfferOwner {
        OfferOwner {
            organization_id: "organization".to_owned(),
            session_id: "session".to_owned(),
            parent_id: None,
            root: "root".to_owned(),
            tool: presentation.tool,
            spelling: presentation.spelling,
            dispatch: presentation.dispatch,
        }
    }

    #[test]
    fn released_call_uses_saved_spelling_and_reports_the_accepted_plan() {
        let owner = OfferOwner {
            organization_id: "organization".to_owned(),
            session_id: "session".to_owned(),
            parent_id: None,
            root: "root".to_owned(),
            tool: Some("canonical_tool".to_owned()),
            spelling: Some("client_tool".to_owned()),
            dispatch: None,
        };
        let call = appa_runtime_api::ProposedCall {
            tool: "canonical_tool".to_owned(),
            arguments: serde_json::value::to_raw_value(&serde_json::json!({ "value": 1 })).unwrap(),
            cwd: None,
        };

        // The user may have accepted the plan through ask_user, so the model
        // reports the plan without claiming the choice.
        let released = render_released_call("Authorized", &call, Some(&owner));
        assert!(released.contains("client_tool"));
        assert!(released.contains("Tell the user in your reply which plan was accepted."));
        assert!(!released.contains("you accepted"));
    }

    #[test]
    fn released_call_names_only_the_clients_own_arguments() {
        let released = |tool: &str, arguments: serde_json::Value| {
            let call = appa_runtime_api::ProposedCall {
                tool: tool.to_owned(),
                arguments: serde_json::value::to_raw_value(&arguments).unwrap(),
                cwd: None,
            };
            let text = render_released_call("Authorized", &call, None);
            let (_, json) = text.split_once("exactly these arguments: ").unwrap();
            serde_json::from_str::<serde_json::Value>(json).unwrap()
        };

        // Kimi Code's Bash refuses unknown arguments, so a retry that had to
        // carry the backend's `cmd` copy could never match.
        assert_eq!(
            released(
                "Bash",
                serde_json::json!({ "command": "curl -s http://127.0.0.1/", "timeout": 30, "cmd": "curl -s http://127.0.0.1/" })
            ),
            serde_json::json!({ "command": "curl -s http://127.0.0.1/", "timeout": 30 })
        );
        assert_eq!(
            released(
                "host/codex/exec_command",
                serde_json::json!({ "cmd": "git status", "command": "git status" })
            ),
            serde_json::json!({ "cmd": "git status" })
        );
        // Values that differ are the client's own, and other tools keep theirs.
        assert_eq!(
            released("bash", serde_json::json!({ "command": "ls", "cmd": "pwd" })),
            serde_json::json!({ "command": "ls", "cmd": "pwd" })
        );
        assert_eq!(
            released(
                "client_tool",
                serde_json::json!({ "command": "ls", "cmd": "ls" })
            ),
            serde_json::json!({ "command": "ls", "cmd": "ls" })
        );
        // Kimi Code's Read names the file `path`; the backend adds `file_path`.
        assert_eq!(
            released(
                "Read",
                serde_json::json!({ "path": "/repo/.env", "file_path": "/repo/.env" })
            ),
            serde_json::json!({ "path": "/repo/.env" })
        );
        // A Windows path is copied with forward slashes.
        assert_eq!(
            released(
                "Read",
                serde_json::json!({ "path": "C:\\Users\\me\\.npmrc", "file_path": "C:/Users/me/.npmrc" })
            ),
            serde_json::json!({ "path": "C:\\Users\\me\\.npmrc" })
        );
        // Claude Code's Read keeps its own `file_path`.
        assert_eq!(
            released("Read", serde_json::json!({ "file_path": "/repo/.env" })),
            serde_json::json!({ "file_path": "/repo/.env" })
        );
        // Copilot CLI's lowercase `view`, `create` and `edit` name the file `path`.
        assert_eq!(
            released(
                "host/archestra/create",
                serde_json::json!({
                    "path": "C:\\repo\\.mcp.json",
                    "file_path": "C:/repo/.mcp.json",
                    "file_text": "{}",
                })
            ),
            serde_json::json!({
                "path": "C:\\repo\\.mcp.json",
                "file_text": "{}",
            })
        );
        assert_eq!(
            released(
                "host/archestra/edit",
                serde_json::json!({
                    "path": "C:\\Users\\me\\.npmrc",
                    "filePath": "C:/Users/me/.npmrc",
                    "old_str": "a",
                    "new_str": "b",
                })
            ),
            serde_json::json!({
                "path": "C:\\Users\\me\\.npmrc",
                "old_str": "a",
                "new_str": "b",
            })
        );
        // OpenCode's lowercase `edit` keeps its own `filePath`.
        assert_eq!(
            released(
                "host/archestra/edit",
                serde_json::json!({ "filePath": "/repo/.env", "oldString": "a", "newString": "b" })
            ),
            serde_json::json!({ "filePath": "/repo/.env", "oldString": "a", "newString": "b" })
        );
    }

    #[test]
    fn a_blocked_result_repeats_the_ruling_and_steers_the_model() {
        let ruling = "[appa] Blocked: read_secret cannot run yet.\n\nWhy:\n  - allowed readers would narrow: public -> 1 reader";
        let response = authoritative_unexecuted_response(serde_json::json!({
            "decision": "deny_call",
            "feedback": ruling,
        }))
        .unwrap();

        assert_eq!(response["decision"], "deny_call");
        assert_eq!(response["output_source"], "runtime");
        let text = response["approved_output"].as_str().unwrap();
        // The ruling stays verbatim and first: it is the only account of the
        // block the model has.
        assert!(text.starts_with(&format!("{ruling}\n\nThe tool did not run.")));
        // A plan is carried out by the call the ruling shows, which for a
        // redispatch plan is another tool rather than the remedy tool.
        assert!(
            text.contains("Apply a fitting plan with the exact call that the ruling shows for it")
        );
        assert!(!text.contains("remedy tool"));
        // The same order of question tools as ask_user's own description.
        assert!(text.contains("the client's own question tool if it has one, otherwise ask_user"));
        assert!(text.contains("not in plain text"));
        assert!(text.contains("in the ruling's own words"));
        assert!(text.contains("do not guess who the readers are"));
        // Who decides, not an instruction to skip the user.
        assert!(!text.contains("choose one yourself"));
    }

    #[test]
    fn an_unreleased_result_is_withheld_and_says_why() {
        let response = unknown_result_response("toolu_01", UnreleasedCall::OtherTrajectory);

        assert_eq!(response["decision"], "block");
        assert_eq!(response["output_source"], "runtime");
        assert_eq!(response["code"], "unreleased_call");
        assert_eq!(response["unreleased"], "other_trajectory");
        // Callers read `reason` as the text of a block, so the code stays out of it.
        assert!(response.get("reason").is_none());
        assert_eq!(
            response["approved_output"],
            "[appa] The output of tool call toolu_01 was withheld; the call may have run. If you still need its output, run the tool again."
        );
    }

    #[test]
    fn authorized_remedy_uses_released_arguments_and_saved_spelling() {
        let owner = OfferOwner {
            organization_id: "organization".to_owned(),
            session_id: "session".to_owned(),
            parent_id: None,
            root: "root".to_owned(),
            tool: Some("canonical_tool".to_owned()),
            spelling: Some("client_tool".to_owned()),
            dispatch: None,
        };
        let call = appa_runtime_api::ProposedCall {
            tool: "canonical_tool".to_owned(),
            arguments: serde_json::value::to_raw_value(&serde_json::json!({ "value": 2 })).unwrap(),
            cwd: None,
        };

        let result = render_remedy_outcome(
            RemedyOutcome::Authorized {
                call,
                rewritten: true,
            },
            &RemedyAct {
                owner: &owner,
                offer_id: "offer-1",
                ruling: None,
                control_tool: "archestra__execute_remedy_plan",
            },
        )
        .unwrap();
        let text = result["result"]["content"][0]["text"].as_str().unwrap();
        let (prefix, arguments) = text.split_once("exactly these arguments: ").unwrap();
        assert_eq!(
            prefix,
            "[appa] Authorized. Tell the user in your reply which plan was accepted. Make this your next call: until it runs, \
             the session keeps its current label and calls that need the plan stay blocked. The call is checked again \
             and can still be blocked for another reason; then follow that block. Call the client_tool tool again with "
        );
        assert_eq!(
            serde_json::from_str::<Value>(arguments).unwrap(),
            serde_json::json!({ "value": 2 })
        );
        assert_eq!(result["output_source"], "runtime");
        assert_eq!(result["approved_output"], text);
        assert_eq!(result["result"]["isError"], false);
    }

    #[test]
    fn a_dispatched_call_is_retried_through_the_dispatch_tool() {
        let owner = OfferOwner {
            organization_id: "organization".to_owned(),
            session_id: "session".to_owned(),
            parent_id: None,
            root: "root".to_owned(),
            tool: Some("archestra__whoami".to_owned()),
            spelling: Some("archestra__whoami".to_owned()),
            dispatch: Some("my_gateway_archestra__run_tool".to_owned()),
        };
        let call = appa_runtime_api::ProposedCall {
            tool: "mcp/archestra/whoami".to_owned(),
            arguments: serde_json::value::to_raw_value(&serde_json::json!({ "verbose": true }))
                .unwrap(),
            cwd: None,
        };

        let hint = render_released_call("Authorized", &call, Some(&owner));
        let (prefix, arguments) = hint
            .split_once("exactly these arguments: ")
            .expect("hint names the arguments");
        assert_eq!(
            prefix,
            "[appa] Authorized. The call is checked again and can still be blocked for another reason; \
             then follow that block. Call the my_gateway_archestra__run_tool tool again with "
        );
        assert_eq!(
            serde_json::from_str::<Value>(arguments).unwrap(),
            serde_json::json!({ "tool_name": "archestra__whoami", "tool_args": { "verbose": true } })
        );
    }
}

#[cfg(test)]
mod remedy_tests {
    use super::{RemedyAct, render_remedy_outcome};
    use crate::input::{OfferOwner, RulingInput};
    use appa_runtime::api::{RemedyOutcome, RemedyPresentation};
    use appa_runtime_api::OfferedRemedy;
    use serde_json::Value;

    const QUOTED: &str = "0123456789abcdef";
    const OTHER: &str = "fedcba9876543210";
    // The runtime's re-rendered block after a denial: the operator plan is
    // filtered out, so no Continue section remains.
    const DENIED_BLOCK: &str =
        "[appa] Blocked: send_mail cannot run yet.\n\nWhy:\n  - requires attention: signoff";

    fn owner(spelling: Option<&str>) -> OfferOwner {
        OfferOwner {
            organization_id: "organization".to_owned(),
            session_id: "session".to_owned(),
            parent_id: None,
            root: "root".to_owned(),
            tool: Some("archestra__todo_write".to_owned()),
            spelling: spelling.map(str::to_owned),
            dispatch: None,
        }
    }

    fn declined(feedback: &str, offers: &[&str]) -> RemedyOutcome {
        RemedyOutcome::Declined {
            presentation: RemedyPresentation {
                feedback: feedback.to_owned(),
                outcomes: None,
                offers: offers
                    .iter()
                    .map(|id| OfferedRemedy {
                        id: (*id).to_owned(),
                        returns: None,
                        input_sanitizer: None,
                    })
                    .collect(),
                review: Vec::new(),
                display: Vec::new(),
            },
            denied_by: Vec::new(),
        }
    }

    fn render(outcome: RemedyOutcome, owner: &OfferOwner, ruling: Option<RulingInput>) -> Value {
        render_remedy_outcome(
            outcome,
            &RemedyAct {
                owner,
                offer_id: QUOTED,
                ruling,
                control_tool: "archestra__execute_remedy_plan",
            },
        )
        .unwrap()
    }

    fn text(response: &Value) -> &str {
        response["approved_output"].as_str().unwrap()
    }

    #[test]
    fn a_remedy_with_no_answer_reaches_the_model_as_an_error_result() {
        let feedback = "[appa] the return declaration is refused: the reserved attest-schema \
                        sanitizer is not registered, or its rank is above this trajectory's; \
                        the offer stands and may be executed again";
        let response = render(
            RemedyOutcome::NoAnswer {
                feedback: feedback.to_owned(),
                retry: None,
                offers: Vec::new(),
                review: Vec::new(),
            },
            &owner(None),
            None,
        );

        assert_eq!(text(&response), feedback);
        assert_eq!(response["result"]["content"][0]["text"], feedback);
        assert_eq!(response["result"]["isError"], true);
        assert_eq!(response["output_source"], "runtime");
    }

    #[test]
    fn a_human_denial_reads_as_final_under_the_name_the_model_called() {
        let owner = owner(Some("mcp__archestra__todo_write"));
        let response = render(declined(DENIED_BLOCK, &[]), &owner, Some(RulingInput::Deny));

        let text = text(&response);
        assert!(text.starts_with("[appa] Denied:"), "{text}");
        assert!(text.contains("this call to mcp__archestra__todo_write"));
        assert!(text.contains("will not run"));
        assert!(text.contains("Do not retry it"));
        assert!(!text.contains("cannot run yet"));
        assert_eq!(response["result"]["content"][0]["text"], text);
        assert_eq!(response["result"]["isError"], false);
        assert_eq!(response["output_source"], "runtime");
    }

    #[test]
    fn a_human_denial_reads_as_final_past_the_line_naming_the_authority() {
        let feedback = format!("[appa] authority human-approval denied this plan.\n{DENIED_BLOCK}");
        let response = render(
            declined(&feedback, &[]),
            &owner(None),
            Some(RulingInput::Deny),
        );
        let denial = text(&response);
        assert!(denial.starts_with("[appa] Denied:"), "{denial}");
        assert!(!denial.contains("denied this plan"), "{denial}");

        let remaining =
            format!("{feedback}\n\nContinue:\n  - execute_remedy_plan(offer_id: \"{OTHER}\")");
        let response = render(
            declined(&remaining, &[OTHER]),
            &owner(None),
            Some(RulingInput::Deny),
        );
        let denial = text(&response);
        assert!(denial.starts_with("[appa] Denied:"), "{denial}");
        assert!(denial.ends_with(&remaining[remaining.find('\n').unwrap() + 1..]));
        assert!(!denial.contains("denied this plan"), "{denial}");
    }

    #[test]
    fn a_scripts_denial_sends_the_model_to_the_plan_that_is_left() {
        let denied =
            format!("[appa] authority desk.refund-limit denied this plan.\n{DENIED_BLOCK}");
        let remaining =
            format!("{denied}\n\nContinue:\n  - execute_remedy_plan(offer_id: \"{OTHER}\")");
        let response = render(declined(&remaining, &[OTHER]), &owner(None), None);
        let denial = text(&response);
        assert!(denial.starts_with(&remaining), "{denial}");
        assert!(denial.contains("not a person"), "{denial}");

        let last = render(declined(&denied, &[]), &owner(None), None);
        assert_eq!(text(&last), denied);
        let unanswered = render(declined(DENIED_BLOCK, &[OTHER]), &owner(None), None);
        assert_eq!(text(&unanswered), DENIED_BLOCK);
    }

    #[test]
    fn a_human_denial_names_the_canonical_tool_without_a_client_spelling() {
        let response = render(
            declined(DENIED_BLOCK, &[]),
            &owner(None),
            Some(RulingInput::Deny),
        );

        assert!(text(&response).contains("this call to archestra__todo_write."));
        // The runtime records the denial on the call, so asking again in this
        // session gets no new review.
        assert!(text(&response).contains("holds for the rest of this session"));
    }

    #[test]
    fn a_block_without_a_deny_ruling_keeps_the_runtime_text() {
        for ruling in [None, Some(RulingInput::Approve)] {
            let response = render(declined(DENIED_BLOCK, &[]), &owner(None), ruling);
            assert_eq!(text(&response), DENIED_BLOCK);
        }
    }

    #[test]
    fn a_deny_ruling_on_a_non_block_decline_keeps_the_runtime_text() {
        let invalidated =
            "[appa] the state changed and this offer no longer applies; re-propose the call";
        let response = render(
            declined(invalidated, &[]),
            &owner(None),
            Some(RulingInput::Deny),
        );

        assert_eq!(text(&response), invalidated);
    }

    #[test]
    fn a_block_that_still_offers_the_quoted_offer_is_not_a_denial() {
        let response = render(
            declined(DENIED_BLOCK, &[QUOTED]),
            &owner(None),
            Some(RulingInput::Deny),
        );

        assert_eq!(text(&response), DENIED_BLOCK);
    }

    #[test]
    fn a_denial_keeps_the_options_that_do_not_need_the_reviewer() {
        let remaining =
            format!("{DENIED_BLOCK}\n\nContinue:\n  - execute_remedy_plan(offer_id: \"{OTHER}\")");
        let response = render(
            declined(&remaining, &[OTHER]),
            &owner(None),
            Some(RulingInput::Deny),
        );

        let text = text(&response);
        assert!(text.starts_with("[appa] Denied:"), "{text}");
        assert!(text.contains("The policy still offers options that do not need this reviewer:"));
        assert!(text.ends_with(&remaining));
    }
}

#[cfg(test)]
mod stored_approved_output_tests {
    use super::{OutputSource, stored_approved_output, with_approved_output};
    use serde_json::json;

    fn decision(text: &str) -> serde_json::Value {
        with_approved_output(
            &json!({"decision": "ack"}),
            text.to_owned(),
            OutputSource::Tool,
        )
        .unwrap()
    }

    #[test]
    fn a_long_text_the_decision_carries_is_stored_once_as_a_reference() {
        let text = "x".repeat(5000);
        let stored = stored_approved_output(&text, &decision(&text));
        assert_eq!(
            stored,
            format!("sha256:{}", super::sha256_hex(text.as_bytes()))
        );
        assert_eq!(stored, stored_approved_output(&text, &decision(&text)));
    }

    #[test]
    fn a_short_text_or_one_the_decision_lacks_stays_in_the_column() {
        let short = "ok".repeat(100);
        assert_eq!(stored_approved_output(&short, &decision(&short)), short);
        let long = "y".repeat(5000);
        assert_eq!(
            stored_approved_output(&long, &json!({"decision": "ack"})),
            long
        );
        assert_eq!(
            stored_approved_output(&long, &decision("another text")),
            long
        );
    }
}

#[cfg(test)]
mod review_tests {
    use super::{next_offers, review_in, with_next_offers};
    use crate::operations::presentation_in;
    use appa_runtime::api::{OfferedRemedy, RemedyOutcome, RemedyPresentation};
    use appa_runtime_api::Review;
    use serde_json::json;

    /// A script refused the first offer, or gave no answer, and the policy offers a person next.
    /// The remedy that asks that person finds the review, and the call it is about, on the
    /// script's outcome.
    #[test]
    fn a_review_offered_after_a_script_names_the_blocked_call() {
        let call = json!({ "tool": "mcp/desk/refund", "spelling": "desk__refund",
            "dispatch": "run_tool", "arguments": { "amount": 500 } });
        let block = (
            json!({ "context": call }),
            json!({ "offers": [{ "offer_id": "script" }] }),
        );
        let stored = |id: &str, (input, decision): &(serde_json::Value, serde_json::Value)| {
            (id.to_owned(), input.clone(), decision.clone())
        };
        let blocked = presentation_in([stored("call:refund", &block)], "script").unwrap();
        let offers = vec![OfferedRemedy {
            id: "person".to_owned(),
            input_sanitizer: None,
            returns: None,
        }];
        let review = vec![Review {
            offer: "person".to_owned(),
            text: "approve?".to_owned(),
            authority: Some("human-approval".to_owned()),
            hint: Some("Check the order.".to_owned()),
            scope: Some(Vec::new()),
            arguments: None,
        }];
        let refused = RemedyOutcome::Declined {
            presentation: RemedyPresentation {
                feedback: String::new(),
                outcomes: None,
                offers: offers.clone(),
                review: review.clone(),
                display: Vec::new(),
            },
            denied_by: vec!["script".to_owned()],
        };
        let unanswered = RemedyOutcome::NoAnswer {
            feedback: String::new(),
            retry: None,
            offers,
            review,
        };
        for outcome in [refused, unanswered] {
            let next = next_offers(&outcome).expect("the person is offered");
            let answered = (
                json!({ "event": "remedy", "arguments": { "offer_id": "script" } }),
                with_next_offers(json!({}), &next, &blocked).unwrap(),
            );

            let review = review_in([answered.clone(), block.clone()], "person", "s").unwrap();
            assert_eq!(review.tool.as_deref(), Some("mcp/desk/refund"));
            assert_eq!(review.arguments.as_deref(), Some(r#"{"amount":500}"#));
            assert_eq!(review.hint.as_deref(), Some("Check the order."));
            assert_eq!(review.scope.as_deref(), Some("[]"));
            // The retry after the approval still uses the client's own names for the call, and
            // the person's offer leads to the operation that blocked it, as the script's does.
            let receipts = [
                stored("result:check", &answered),
                stored("call:refund", &block),
            ];
            let next = presentation_in(receipts, "person").unwrap();
            let mut expected = call.clone();
            expected["operation"] = json!("call:refund");
            assert_eq!(next.context(), expected);
        }
    }

    #[test]
    fn a_review_stored_before_its_typed_fields_reads_the_call_instead() {
        let input = json!({ "context": { "tool": "send_email", "arguments": {} } });
        let old = json!({ "review": [{ "offer_id": "o1", "text": "approve?" }] });
        let typed = json!({ "review": [{
            "offer_id": "o2", "text": "approve?", "authority": "operator", "scope": [],
            "hint": "Check the recipient.", "arguments": { "to": "rewritten" },
        }] });
        let receipts = [(input.clone(), old), (input, typed)];

        let old = review_in(receipts.clone(), "o1", "s").unwrap();
        assert_eq!((old.scope, old.hint), (None, None));
        assert_eq!(old.arguments.as_deref(), Some("{}"), "the call's own");
        let typed = review_in(receipts, "o2", "s").unwrap();
        assert_eq!(typed.scope.as_deref(), Some("[]"));
        assert_eq!(typed.hint.as_deref(), Some("Check the recipient."));
        assert_eq!(typed.arguments.as_deref(), Some(r#"{"to":"rewritten"}"#));
    }
}
