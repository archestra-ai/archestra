use crate::{
    Sql, adapter,
    errors::{held_elsewhere, invalid_input, receipt_failure, sql_failure, storage},
    input::{DeclaredReturn, Input, OfferInput, OfferOwner, TrajectoryStamp, required},
    lease,
    remedy::decision_text,
    sealed,
    session::{SessionKey, operation_key, session_actor, session_binding},
};
use appa_eventlog::{
    LogStore, OperationClaim, OperationKey, OperationRequest, ProcessedResultClaim,
    ProcessedResultKey, ProcessedResultRequest, ReceiptBinding,
    encryption::{StorageCipher, field_context},
};
use appa_runtime_api::{Actor, CanonicalTool, ProposedCall, TrajectoryId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const UNRELEASED_CALL_CODE: &str = "unreleased_call";

pub(crate) fn cancellation_operation(call_id: &str) -> String {
    format!("cancel:{call_id}")
}

pub(crate) struct CompletedOperation {
    pub(crate) input: Value,
    pub(crate) context: Option<Value>,
    pub(crate) decision: Value,
}

/// The operation receipt's state: absent, claimed but never completed (its
/// dispatch was interrupted mid-operation), or completed with its decision.
pub(crate) enum OperationState {
    Absent,
    Pending {
        input: Value,
        context: Option<Value>,
    },
    Complete(CompletedOperation),
}

/// Where the runtime released a call under a result's id, when not in the session the result
/// arrived in. Logged by the host, never shown to the model.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UnreleasedCall {
    /// Another trajectory of this family (its parent, a child, a sibling) released it.
    OtherTrajectory,
    /// A session up this family's fork line released it, and had not processed its result
    /// before the fork.
    ForkOrigin,
    /// Neither this family nor its fork line released a call under this id.
    Unknown,
}

/// Why a result found no released call: read only on that path, so a withheld result
/// costs these lookups and a released one none.
pub(crate) fn unreleased_call(
    pg: &Sql<'_>,
    input: &Input,
    root: &str,
    call_id: &str,
) -> napi::Result<UnreleasedCall> {
    let (organization_id, session_id, root, operation_id) = (
        input.organization_id.clone(),
        input.session_id.clone(),
        root.to_owned(),
        format!("call:{call_id}"),
    );
    pg.with_client(move |client| {
        let in_family = client
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM openappa_sessions s JOIN openappa_operations o \
                   ON o.organization_id = s.organization_id AND o.session_id = s.session_id \
                   WHERE s.organization_id = $1 AND s.root = $2 AND s.session_id <> $3 \
                   AND o.operation_id = $4)",
                &[&organization_id, &root, &session_id, &operation_id],
            )?
            .get::<_, bool>(0);
        if in_family {
            return Ok(UnreleasedCall::OtherTrajectory);
        }
        let mut current = session_id;
        for _ in 0..crate::remedy::MAX_FORK_DEPTH {
            let Some(origin) = client
                .query_opt(
                    "SELECT COALESCE(forked_from, parent_id) FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                    &[&organization_id, &session_actor(&current)],
                )?
                .and_then(|row| row.get::<_, Option<String>>(0))
            else {
                break;
            };
            let released = client
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM openappa_operations \
                       WHERE organization_id = $1 AND session_id = $2 AND operation_id = $3)",
                    &[&organization_id, &origin, &operation_id],
                )?
                .get::<_, bool>(0);
            if released {
                return Ok(UnreleasedCall::ForkOrigin);
            }
            current = origin;
        }
        Ok(UnreleasedCall::Unknown)
    })
    .map_err(sql_failure)
}

/// Whether neither a call under `operation` nor a processed result under `result` was ever
/// recorded, read without claiming anything.
pub(crate) fn result_untracked(
    pg: &Sql<'_>,
    result: &ProcessedResultKey,
    operation: &OperationKey,
) -> napi::Result<bool> {
    let (organization_id, result_session, call_id) = (
        result.session.organization_id.clone(),
        result.session.session_id.clone(),
        result.tool_call_id.clone(),
    );
    let (operation_session, operation_id) = (
        operation.session.session_id.clone(),
        operation.operation_id.clone(),
    );
    pg.with_client(move |client| {
        Ok(client
            .query_one(
                "SELECT NOT EXISTS (SELECT 1 FROM openappa_processed_results \
                   WHERE organization_id = $1 AND session_id = $2 AND tool_call_id = $3) \
                 AND NOT EXISTS (SELECT 1 FROM openappa_operations \
                   WHERE organization_id = $1 AND session_id = $4 AND operation_id = $5)",
                &[
                    &organization_id,
                    &result_session,
                    &call_id,
                    &operation_session,
                    &operation_id,
                ],
            )?
            .get::<_, bool>(0))
    })
    .map_err(sql_failure)
}

pub(crate) fn read_operation_state(
    pg: &Sql<'_>,
    key: &OperationKey,
) -> napi::Result<OperationState> {
    let session_id = key.session.session_id.clone();
    let operation_id = key.operation_id.clone();
    let organization_id = key.session.organization_id.clone();
    let cipher = pg.0.cipher().clone();
    pg.with_client(move |client| {
        let row = client.query_opt(
            "SELECT input, status, decision FROM openappa_operations WHERE session_id=$1 AND operation_id=$2 AND organization_id=$3",
            &[&session_id, &operation_id, &organization_id],
        )?;
        let Some(row) = row else {
            return Ok(OperationState::Absent);
        };
        let input = cipher.open_json(&field_context(&["openappa_operations", &organization_id, &session_id, &operation_id, "input"]), row.get("input"))?;
        let (actual_input, context) = if let Some(obj) = input.as_object() {
            if let Some(semantic) = obj.get("semantic") {
                (semantic.clone(), obj.get("context").cloned())
            } else if let Some(legacy) = obj.get("input") {
                (legacy.clone(), obj.get("context").cloned())
            } else {
                (input, None)
            }
        } else {
            (input, None)
        };
        let status: String = row.get("status");
        if status != "complete" {
            return Ok(OperationState::Pending {
                input: actual_input,
                context,
            });
        }
        let decision = row.get::<_, Option<Value>>("decision").map(|value| cipher.open_json(&field_context(&["openappa_operations", &organization_id, &session_id, &operation_id, "decision"]), value)).transpose()?;
        let Some(decision) = decision else {
            return Ok(OperationState::Absent);
        };
        Ok(OperationState::Complete(CompletedOperation {
            input: actual_input,
            context,
            decision,
        }))
    })
    .map_err(sql_failure)
}

pub(crate) fn read_completed_operation(
    pg: &Sql<'_>,
    key: &OperationKey,
) -> napi::Result<Option<CompletedOperation>> {
    Ok(match read_operation_state(pg, key)? {
        OperationState::Complete(completed) => Some(completed),
        OperationState::Absent | OperationState::Pending { .. } => None,
    })
}

pub(crate) fn cancelled_call(
    pg: &Sql<'_>,
    input: &Input,
    call_id: &str,
) -> napi::Result<Option<Value>> {
    let key = operation_key(
        input,
        session_binding(input),
        cancellation_operation(call_id),
    );
    Ok(read_completed_operation(pg, &key)?.map(|record| record.decision))
}

pub(crate) fn required_arguments(input: &Input) -> napi::Result<&str> {
    input
        .arguments
        .as_ref()
        .map(|args| args.get())
        .ok_or_else(|| invalid_input("missing arguments"))
}
pub(crate) fn proposed(input: &Input) -> napi::Result<ProposedCall> {
    Ok(ProposedCall {
        tool: canonical_tool(required(&input.tool, "tool")?)?,
        arguments: input
            .arguments
            .clone()
            .ok_or_else(|| invalid_input("missing arguments"))?,
        cwd: None,
    })
}

/// The identity the runtime judges: the host's spelling derived through the
/// Archestra adapter, the way the wire derives a served host's calls.
pub(crate) fn canonical_tool(raw: &str) -> napi::Result<String> {
    (adapter::adapter().identify_tool)(raw)
        .map(|derived| derived.canonical.as_str().to_owned())
        .map_err(|refusal| {
            invalid_input(match refusal {
                appa_runtime_api::ParseRefusal::Unreadable { detail }
                | appa_runtime_api::ParseRefusal::Malformed { detail } => detail,
            })
        })
}

/// The host's spelling of a canonical identity the runtime hands back, for the
/// model's eyes; a canonical id the adapter cannot spell stays as it is.
pub(crate) fn spelled_tool(canonical: &str) -> String {
    CanonicalTool::parse(canonical)
        .ok()
        .and_then(|tool| (adapter::adapter().spell)(&tool))
        .unwrap_or_else(|| canonical.to_owned())
}

pub(crate) fn validate_trajectory(trajectory: &TrajectoryStamp) -> napi::Result<()> {
    if trajectory.v != 1 {
        return Err(invalid_input("invalid trajectory"));
    }
    if trajectory.session_id.is_empty()
        || trajectory.session_id.len() > 1024
        || trajectory.session_id.chars().any(char::is_control)
    {
        return Err(invalid_input("invalid session identity"));
    }
    if let Some(parent) = &trajectory.parent_id
        && (parent.is_empty() || parent.len() > 1024 || parent.chars().any(char::is_control))
    {
        return Err(invalid_input("invalid parent identity"));
    }
    Ok(())
}

/// The actor the runtime must match. A child stamp names this session; a root
/// stamp does not.
pub(crate) fn expected_actor(root: &str, session_id: &str, parent_id: Option<&str>) -> Actor {
    Actor {
        root: TrajectoryId(root.to_owned()),
        child: parent_id
            .is_some()
            .then(|| TrajectoryId(session_actor(session_id))),
    }
}

/// A present caller is the receipt spender. An anonymous token has no user id,
/// so its receipt is session-bound and still not an owner match.
pub(crate) fn remedy_binding(caller_id: &Option<String>) -> ReceiptBinding {
    match caller_id {
        Some(caller_id) => ReceiptBinding::Caller {
            caller_id: caller_id.clone(),
        },
        None => ReceiptBinding::Session { caller_id: None },
    }
}

/// A declared return is part of the call, so a retry under the same id that declares
/// another return is another request. Absent, it is omitted so older rows keep their shape.
pub(crate) fn operation_semantic(input: &Input) -> Value {
    let mut semantic = json!({
        "event": input.event,
        "tool": input.tool,
        "arguments": input.arguments,
        "spawn": input.spawn,
        "output": input.output,
        "spawn_call_id": input.spawn_call_id,
        "child_native_id": input.child_native_id,
    });
    if input.fan_out_spawn {
        semantic["fan_out_spawn"] = Value::Bool(true);
    }
    if input.fan_out_keyed {
        semantic["fan_out_keyed"] = Value::Bool(true);
    }
    if let Some(declares) = &input.declares {
        semantic["declares"] = json!(declares);
    }
    if input.clears_ahead {
        semantic["clears_ahead"] = Value::Bool(true);
    }
    semantic
}

/// Whether a recorded spawn call carries an explicit inline contract that clears an unspent ahead declaration.
pub(crate) fn recorded_clears_ahead(semantic: &Value) -> bool {
    semantic.get("clears_ahead").and_then(Value::as_bool) == Some(true)
}

/// The return a recorded call declared, read back from its semantic request.
pub(crate) fn recorded_declaration(semantic: &Value) -> napi::Result<Option<DeclaredReturn>> {
    semantic
        .get("declares")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| storage("recorded call carries an unreadable return declaration"))
}

/// Host retry text lives beside the call, not in the idempotency key. Absent
/// fields are omitted so an old row and a call without them stay the same shape.
pub(crate) fn tool_call_context(input: &Input) -> Value {
    let mut context = json!({
        "tool": input.tool,
        "arguments": input.arguments,
        "spawn": input.spawn,
        "presentation": input.presentation,
    });
    // Recovery reads it back, so a re-driven spawn is released under the same naming.
    if !input.spawn_naming.is_unnamed() {
        context["spawn_naming"] = json!(input.spawn_naming);
    }
    if input.fan_out_spawn {
        context["fan_out_spawn"] = Value::Bool(true);
    }
    if input.fan_out_keyed {
        context["fan_out_keyed"] = Value::Bool(true);
    }
    if let Some(spelling) = &input.spelling {
        context["spelling"] = Value::String(spelling.clone());
    }
    if let Some(dispatch) = &input.dispatch {
        context["dispatch"] = Value::String(dispatch.clone());
    }
    context
}

#[derive(Default)]
pub(crate) struct CallPresentation {
    pub(crate) tool: Option<String>,
    pub(crate) spelling: Option<String>,
    pub(crate) dispatch: Option<String>,
    pub(crate) arguments: Option<Value>,
    /// The operation that blocked the call. Every offer for the call leads back to it, so a host
    /// can tell that two offers are alternatives.
    pub(crate) operation: Option<String>,
}

impl CallPresentation {
    /// The blocked call as a remedy's receipt holds it, beside the offers and reviews its answer
    /// opened: that receipt's own input is the remedy call. Reads back through
    /// [`presentation_from_context`].
    pub(crate) fn context(&self) -> Value {
        let mut context = json!({});
        for (field, value) in [
            ("tool", &self.tool),
            ("spelling", &self.spelling),
            ("dispatch", &self.dispatch),
            ("operation", &self.operation),
        ] {
            if let Some(value) = value {
                context[field] = json!(value);
            }
        }
        if let Some(arguments) = &self.arguments {
            context["arguments"] = arguments.clone();
        }
        context
    }
}

/// The decision field that holds [`CallPresentation::context`].
pub(crate) const BLOCKED_CALL: &str = "blocked_call";

pub(crate) fn presentation_from_context(context: Option<&Value>) -> CallPresentation {
    let Some(context) = context else {
        return CallPresentation::default();
    };
    CallPresentation {
        tool: json_string(context, "tool"),
        spelling: json_string(context, "spelling"),
        dispatch: json_string(context, "dispatch"),
        arguments: context.get("arguments").cloned(),
        operation: json_string(context, "operation"),
    }
}

fn presentation_from_row(context: Option<&Value>, tool: Option<String>) -> CallPresentation {
    let mut presentation = presentation_from_context(context);
    if presentation.tool.is_none() {
        presentation.tool = present(tool);
    }
    presentation
}

fn presentation_from_receipt(
    context: Option<&Value>,
    tool: Option<String>,
    event: Option<&str>,
) -> CallPresentation {
    let mut presentation = presentation_from_row(context, tool);
    if presentation.spelling.is_none() && event == Some("peer_read_notice") {
        presentation.spelling = presentation.tool.clone();
    }
    presentation
}

fn json_string(value: &Value, key: &str) -> Option<String> {
    present(value.get(key).and_then(Value::as_str).map(str::to_owned))
}

pub(crate) fn present(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

/// The original call's retry text. A missing row or missing fields is an empty
/// presentation, not a refusal: the runtime still decides whether the offer is
/// live, and old rows fall back to the canonical tool spelling.
pub(crate) fn encrypted_receipts(
    pg: &Sql<'_>,
    organization_id: &str,
    session_id: &str,
) -> napi::Result<Vec<sealed::OpenedReceipt>> {
    let (organization_id, session_id) = (organization_id.to_owned(), session_id.to_owned());
    let cipher = pg.0.cipher().clone();
    pg.with_client(move |client| {
        sealed::read(
            client,
            &cipher,
            sealed::Receipts::All,
            "o.organization_id=$1 AND o.session_id=$2",
            &[&organization_id, &session_id],
        )
    })
    .map_err(sql_failure)
}

pub(crate) fn recorded_call_presentation(
    pg: &Sql<'_>,
    organization_id: &str,
    session_id: &str,
    offer_id: &str,
) -> napi::Result<CallPresentation> {
    if pg.0.cipher().is_encrypted() {
        let receipts = encrypted_receipts(pg, organization_id, session_id)?;
        return Ok(presentation_in(identified(receipts), offer_id).unwrap_or_default());
    }
    let (organization_id, session_id, offer_id) = (
        organization_id.to_owned(),
        session_id.to_owned(),
        offer_id.to_owned(),
    );
    let presentation = pg
        .with_client(move |client| {
            let row = client.query_opt(
                &format!(
                    "SELECT o.operation_id, \
                     COALESCE(o.decision->'{BLOCKED_CALL}', o.input->'context') AS context, \
                     COALESCE(o.input->'semantic'->'arguments', o.input->'arguments') AS arguments, \
                     COALESCE(o.input->'context'->>'tool', o.input->'semantic'->>'tool', o.input->>'tool') AS tool, \
                     COALESCE(o.input->'semantic'->>'event', o.input->>'event') AS event \
                     FROM openappa_operations o \
                     WHERE o.organization_id=$1 AND o.session_id=$2 AND o.status='complete' \
                     AND NOT {} \
                     AND ( \
                       EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(o.decision->'offers', '[]'::jsonb)) AS offer \
                         WHERE offer->>'offer_id' = $3) \
                       OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(o.decision->'review', '[]'::jsonb)) AS entry \
                         WHERE entry->>'offer_id' = $3) \
                     ) \
                     ORDER BY o.created_at DESC \
                     LIMIT 1",
                    sealed::ESCAPED
                ),
                &[&organization_id, &session_id, &offer_id],
            )?;
            if let Some(row) = row {
                let context: Option<Value> = row.get("context");
                let mut presentation = presentation_from_receipt(
                    context.as_ref(),
                    row.get("tool"),
                    row.get::<_, Option<String>>("event").as_deref(),
                );
                presentation.arguments = presentation.arguments.or(row.get("arguments"));
                presentation.operation = presentation.operation.or(row.get("operation_id"));
                return Ok(Some(presentation));
            }
            let opened = sealed::read(
                client,
                &StorageCipher::Plain,
                sealed::Receipts::Escaped,
                "o.organization_id=$1 AND o.session_id=$2",
                &[&organization_id, &session_id],
            )?;
            Ok(presentation_in(identified(opened), &offer_id))
        })
        ?;
    Ok(presentation.unwrap_or_default())
}

fn identified(
    receipts: Vec<sealed::OpenedReceipt>,
) -> impl Iterator<Item = (String, Value, Value)> {
    receipts
        .into_iter()
        .map(|receipt| (receipt.operation_id, receipt.input, receipt.decision))
}

/// The presentation of the call whose receipt offered or reviewed `offer_id`,
/// among a session's receipts, newest first.
pub(crate) fn presentation_in(
    receipts: impl IntoIterator<Item = (String, Value, Value)>,
    offer_id: &str,
) -> Option<CallPresentation> {
    receipts
        .into_iter()
        .find_map(|(operation_id, input, decision)| {
            let matches = ["offers", "review"].iter().any(|field| {
                decision[*field].as_array().is_some_and(|entries| {
                    entries
                        .iter()
                        .any(|entry| entry["offer_id"].as_str() == Some(offer_id))
                })
            });
            if !matches {
                return None;
            }
            let semantic = input.get("semantic").unwrap_or(&input);
            let context = decision.get(BLOCKED_CALL).or_else(|| input.get("context"));
            let mut presentation = presentation_from_receipt(
                context,
                semantic["tool"].as_str().map(str::to_owned),
                semantic["event"].as_str(),
            );
            presentation.arguments = presentation
                .arguments
                .or_else(|| semantic.get("arguments").cloned());
            presentation.operation = presentation.operation.or(Some(operation_id));
            Some(presentation)
        })
}

pub(crate) fn routing_owner(pg: &Sql<'_>, input: &OfferInput) -> napi::Result<Option<OfferOwner>> {
    let key = SessionKey::new(&input.organization_id, &input.trajectory.session_id);
    let stamped_parent = input.trajectory.parent_id.clone();
    let row = pg
        .with_client(move |client| {
            Ok(client
                .query_opt(
                    "SELECT root, parent_id FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                    &[&key.organization_id, &key.actor],
                )?
                .map(|row| (row.get::<_, String>(0), row.get::<_, Option<String>>(1))))
        })
        ?;
    let Some((root, recorded_parent)) = row else {
        return Ok(None);
    };
    if recorded_parent != stamped_parent {
        return Ok(None);
    }
    Ok(Some(OfferOwner {
        organization_id: input.organization_id.clone(),
        session_id: input.trajectory.session_id.clone(),
        parent_id: stamped_parent,
        root,
        tool: None,
        spelling: None,
        dispatch: None,
    }))
}

/// Claims the operation's receipt under this dispatch's lease. `None` means the
/// dispatch does the work: the receipt was just claimed, or it was left pending
/// by a dispatch that stopped and whose lease expired. The store recovers a
/// receipt only for the identical input of the same scope, so proceeding
/// re-drives exactly this operation: the runtime answers from its committed
/// facts where it kept them and runs the operation afresh where it kept
/// nothing, and the finish completes the receipt with that answer. A receipt
/// another live request is working on refuses as retryable; a mismatched retry
/// fails closed.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn claim_operation(
    store: &LogStore,
    receipts: &lease::Receipts,
    input: &Input,
    root: &str,
    operation: &str,
    request: &Value,
    binding: ReceiptBinding,
    context: Option<Value>,
) -> napi::Result<Option<Value>> {
    let key = operation_key(input, binding, operation.to_owned());
    let request = OperationRequest {
        key: key.clone(),
        root: TrajectoryId::new(root),
        input: request.clone(),
        context,
    };
    let mut held = lease::HeldWait::new();
    loop {
        match store.claim_operation(request.clone(), receipts.lease()) {
            Ok(OperationClaim::Claimed) => {
                receipts.hold_operation(key, lease::Holding::Created);
                return Ok(None);
            }
            Ok(OperationClaim::Recovered) => {
                receipts.hold_operation(key, lease::Holding::Recovered);
                return Ok(None);
            }
            Ok(OperationClaim::Complete { decision }) => return Ok(Some(decision)),
            // Another request works on this operation: its answer is this one's.
            Ok(OperationClaim::Held) if held.again().await => {}
            Ok(OperationClaim::Held) => return Err(held_elsewhere()),
            Err(reason) => return Err(receipt_failure(reason)),
        }
    }
}

/// What claiming a processed result's receipt left this dispatch to do.
pub(crate) enum ResultClaim {
    /// This dispatch holds the receipt and processes the result.
    Work,
    /// The result was processed before; this is its saved decision.
    Complete(Value),
}

/// Claims a processed result's receipt under this dispatch's lease, as
/// [`claim_operation`] claims an operation's.
pub(crate) async fn claim_result(
    store: &LogStore,
    receipts: &lease::Receipts,
    key: &ProcessedResultKey,
    root: &TrajectoryId,
) -> napi::Result<ResultClaim> {
    let request = ProcessedResultRequest {
        key: key.clone(),
        root: root.clone(),
    };
    let mut held = lease::HeldWait::new();
    loop {
        match store.claim_processed_result(request.clone(), receipts.lease()) {
            Ok(ProcessedResultClaim::Claimed) => {
                receipts.hold_result(key.clone(), lease::Holding::Created);
                return Ok(ResultClaim::Work);
            }
            Ok(ProcessedResultClaim::Recovered) => {
                receipts.hold_result(key.clone(), lease::Holding::Recovered);
                return Ok(ResultClaim::Work);
            }
            Ok(ProcessedResultClaim::Complete { decision, .. }) => {
                return Ok(ResultClaim::Complete(decision));
            }
            // Another request processes this result: its answer is this one's.
            Ok(ProcessedResultClaim::Held) if held.again().await => {}
            Ok(ProcessedResultClaim::Held) => return Err(held_elsewhere()),
            Err(reason) => return Err(receipt_failure(reason)),
        }
    }
}

/// Completes a remedy's operation receipt and, for a tracked call, its
/// processed result, so a retry of either replays this response.
pub(crate) fn finish_remedy(
    store: &LogStore,
    receipts: &lease::Receipts,
    input: &Input,
    operation: &str,
    binding: ReceiptBinding,
    result_key: Option<ProcessedResultKey>,
    response: Value,
) -> napi::Result<Value> {
    finish_operation(store, receipts, input, operation, &response, binding)?;
    if let Some(result_key) = result_key {
        let approved = decision_text(&response)?;
        store
            .complete_processed_result(result_key, approved, response.clone(), receipts.owner())
            .map_err(receipt_failure)?;
    }
    Ok(response)
}

pub(crate) fn finish_operation(
    store: &LogStore,
    receipts: &lease::Receipts,
    input: &Input,
    operation: &str,
    decision: &Value,
    binding: ReceiptBinding,
) -> napi::Result<()> {
    store
        .complete_operation(
            operation_key(input, binding, operation.to_owned()),
            decision.clone(),
            receipts.owner(),
        )
        .map_err(receipt_failure)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct YellArguments {
    pub(crate) message: String,
    pub(crate) with_trajectory: bool,
    /// The session the report is about, as the model named it.
    #[serde(default)]
    pub(crate) session_id: Option<String>,
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_anonymous_remedy_omits_the_spender_and_a_foreign_version_is_invalid() {
        let anonymous = serde_json::from_str::<crate::input::OfferInput>(
            r#"{
                "presenter": "attended", "organization_id": "organization",
                "trajectory": {"v": 1, "session_id": "session", "parent_id": null},
                "arguments": {"offer_id": "0123456789abcdef"},
                "execution_mode": "untracked",
                "original_arguments": "{}",
                "presentation": {"control_tool": "archestra__execute_remedy_plan", "supports_delegation": false}
            }"#,
        )
        .unwrap();
        assert!(anonymous.caller_id.is_none());
        assert!(anonymous.trajectory.parent_id.is_none());
        assert!(crate::operations::validate_trajectory(&anonymous.trajectory).is_ok());

        let foreign = crate::input::TrajectoryStamp {
            v: 2,
            session_id: "session".to_owned(),
            parent_id: None,
        };
        assert_eq!(
            crate::errors::rejected_input(
                crate::operations::validate_trajectory(&foreign).unwrap_err()
            ),
            "invalid trajectory"
        );
    }

    #[test]
    fn a_child_stamp_is_the_expected_actor_and_a_root_stamp_is_not() {
        let child =
            crate::operations::expected_actor("recorded-root", "child-session", Some("parent"));
        let child_actor = crate::session::session_actor("child-session");
        assert_eq!(child.root.0, "recorded-root");
        assert_eq!(
            child.child.as_ref().map(|id| id.0.as_str()),
            Some(child_actor.as_str())
        );
        assert!(
            crate::operations::expected_actor("recorded-root", "session", None)
                .child
                .is_none()
        );
    }

    #[test]
    fn a_peer_read_notice_uses_its_stored_tool_as_retry_spelling() {
        let peer = crate::operations::presentation_from_receipt(
            None,
            Some("acme__read_peer_message".to_owned()),
            Some("peer_read_notice"),
        );
        assert_eq!(peer.spelling.as_deref(), Some("acme__read_peer_message"));
        let ordinary = crate::operations::presentation_from_receipt(
            None,
            Some("read_untrusted".to_owned()),
            Some("tool_call"),
        );
        assert!(ordinary.spelling.is_none());
        assert_eq!(ordinary.tool.as_deref(), Some("read_untrusted"));
    }

    #[test]
    fn retry_fields_stay_in_context_and_out_of_the_idempotency_key() {
        let input: crate::input::Input = serde_json::from_value(serde_json::json!({
            "presenter": "attended", "organization_id": "organization",
            "session_id": "session",
            "event": "tool_call",
            "tool": "read_untrusted",
            "arguments": {"path": "report.txt"},
            "spelling": "client.read_untrusted",
            "dispatch": "my_gateway_archestra__run_tool"
        }))
        .unwrap();
        let semantic = crate::operations::operation_semantic(&input);
        assert!(semantic.get("spelling").is_none());
        assert!(semantic.get("dispatch").is_none());
        let context = crate::operations::tool_call_context(&input);
        assert_eq!(context["spelling"], "client.read_untrusted");
        assert_eq!(context["dispatch"], "my_gateway_archestra__run_tool");

        let legacy: crate::input::Input = serde_json::from_value(serde_json::json!({
            "presenter": "attended", "organization_id": "organization",
            "session_id": "session",
            "event": "tool_call",
            "tool": "read_untrusted",
            "arguments": {}
        }))
        .unwrap();
        let old = crate::operations::tool_call_context(&legacy);
        assert!(old.get("spelling").is_none());
        assert!(old.get("dispatch").is_none());
        assert!(crate::remedy::recorded_call(Some(context), serde_json::json!({})).is_ok());
        assert!(crate::remedy::recorded_call(Some(old), serde_json::json!({})).is_ok());
    }

    #[test]
    fn a_spawn_naming_is_kept_beside_its_call_and_read_back_for_recovery() {
        let call = |event: &str, spawn: bool, naming: Option<&str>| {
            let mut input = serde_json::json!({
                "presenter": "attended", "organization_id": "organization",
                "session_id": "session",
                "event": event,
                "operation_id": "call:spawn",
                "tool": "Agent",
                "arguments": {"prompt": "go"},
                "spawn": spawn,
            });
            if let Some(naming) = naming {
                input["spawn_naming"] = serde_json::json!(naming);
            }
            serde_json::from_value::<crate::input::Input>(input).unwrap()
        };
        let named = call("tool_call", true, Some("named"));
        assert!(crate::input::validate(&named).is_ok());
        let context = crate::operations::tool_call_context(&named);
        let recovered = crate::remedy::recorded_call(Some(context), serde_json::json!({})).unwrap();
        assert_eq!(
            crate::input::spawn_kind(
                recovered.spawn,
                recovered.spawn_naming,
                recovered.fan_out_spawn,
            ),
            Some(appa_runtime_api::SpawnKind::Single(
                appa_runtime_api::SpawnNaming::Named
            ))
        );

        let unnamed = crate::operations::tool_call_context(&call("tool_call", true, None));
        assert!(
            unnamed.get("spawn_naming").is_none(),
            "an old row keeps its shape"
        );
        let recovered = crate::remedy::recorded_call(Some(unnamed), serde_json::json!({})).unwrap();
        assert_eq!(
            crate::input::spawn_kind(
                recovered.spawn,
                recovered.spawn_naming,
                recovered.fan_out_spawn,
            ),
            Some(appa_runtime_api::SpawnKind::Single(
                appa_runtime_api::SpawnNaming::Unnamed
            ))
        );

        assert!(crate::input::validate(&call("tool_call", false, Some("named"))).is_err());
        assert!(crate::input::validate(&call("prompt", true, Some("named"))).is_err());
    }

    #[test]
    fn a_declared_return_is_keyed_with_its_call_and_read_back_for_recovery() {
        let spawn = |declares: Option<serde_json::Value>| -> crate::input::Input {
            let mut input = serde_json::json!({
                "presenter": "attended", "organization_id": "organization",
                "session_id": "session",
                "event": "tool_call",
                "operation_id": "call:spawn",
                "tool": "subagent",
                "arguments": {"prompt": "go"},
                "spawn": true,
            });
            if let Some(declares) = declares {
                input["declares"] = declares;
            }
            serde_json::from_value(input).unwrap()
        };
        let attested = serde_json::json!({"label": {}, "return_schema": {"type": "object"}});
        let semantic = crate::operations::operation_semantic(&spawn(Some(attested)));
        assert_ne!(
            crate::operations::operation_semantic(&spawn(Some(serde_json::json!({"label": {}})))),
            semantic,
            "another declaration under the same call id is another request"
        );
        let recovered = crate::operations::recorded_declaration(&semantic)
            .unwrap()
            .map(appa_runtime_api::DeclaredReturn::from);
        assert_eq!(
            recovered,
            Some(appa_runtime_api::DeclaredReturn::Arguments(
                appa_runtime_api::DeclaredArguments {
                    label: Some(appa_runtime_api::LabelSpelling::default()),
                    return_schema: Some(serde_json::json!({"type": "object"})),
                    no_return: false,
                }
            ))
        );
        let deferred = serde_json::json!({"deferred": true});
        let semantic = crate::operations::operation_semantic(&spawn(Some(deferred.clone())));
        assert_eq!(semantic["declares"], deferred);
        assert!(semantic.get("clears_ahead").is_none());
        assert!(!crate::operations::recorded_clears_ahead(&semantic));
        assert_eq!(
            crate::operations::recorded_declaration(&semantic)
                .unwrap()
                .map(appa_runtime_api::DeclaredReturn::from),
            Some(appa_runtime_api::DeclaredReturn::Deferred)
        );

        let mut inline_deferred = spawn(Some(deferred));
        inline_deferred.clears_ahead = true;
        let inline_semantic = crate::operations::operation_semantic(&inline_deferred);
        assert_ne!(
            inline_semantic, semantic,
            "an inline deferred override is distinct from a default deferred declaration"
        );
        assert_eq!(
            inline_semantic["clears_ahead"],
            serde_json::Value::Bool(true)
        );
        assert!(crate::operations::recorded_clears_ahead(&inline_semantic));

        let undeclared = crate::operations::operation_semantic(&spawn(None));
        assert!(undeclared.get("declares").is_none());
        assert_eq!(
            crate::operations::recorded_declaration(&undeclared).unwrap(),
            None
        );
        assert!(
            crate::operations::recorded_declaration(&serde_json::json!({"declares": {}})).is_err()
        );
    }
}
