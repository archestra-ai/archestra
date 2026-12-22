use crate::{
    Sql, State,
    admin_api::OpenappaStatus,
    errors::{
        Failure, failure, invalid_input, invariant, panicked, sql_failure, status_read_failure,
    },
    input::{Input, RecordedCall},
    remedy::sha256_hex,
};
use appa_eventlog::{OperationKey, ProcessedResultKey, ReceiptBinding, SessionScope};
use appa_runtime::api::{EmbeddedPresentationOptions, ImportSource};
use appa_runtime_api::{HookDecision, RefusalClass, TrajectoryId, WireDecision};
use serde_json::Value;

/// The engine's reason for holding a child return while one of the child's
/// calls is open (`EventError::ChildDispatchOpen`). The engine reports that
/// hold only as text, so the binding names it here, next to the test that pins
/// the text to the engine's output.
pub(crate) const CHILD_CALL_OPEN_REASON: &str =
    "the child has a call still open; report its outcome before the child ends";

/// Marks a child return held only because the child has a call open, so the
/// host keeps a busy runtime's file as pending instead of refusing it. Only
/// the exact reason marks it; a ruling that quotes it stays a ruling.
pub(crate) fn mark_busy_hold(mut decision: Value) -> Value {
    let busy = decision.get("decision").and_then(Value::as_str) == Some("block")
        && decision.get("reason").and_then(Value::as_str) == Some(CHILD_CALL_OPEN_REASON);
    if busy && let Some(fields) = decision.as_object_mut() {
        fields.insert("busy".into(), Value::Bool(true));
    }
    decision
}

pub(crate) fn wire(decision: &HookDecision) -> napi::Result<Value> {
    require_decision(decision)?;
    serde_json::to_value(WireDecision::of(decision)).map_err(invariant)
}

pub(crate) fn require_decision(decision: &HookDecision) -> napi::Result<()> {
    if let HookDecision::Refuse { class, detail, .. } = decision {
        return Err(failure(
            Failure::Refused(*class),
            format!("OpenAPPA processing interrupted: {detail}"),
        ));
    }
    Ok(())
}

/// A cancellation has no output to admit. Preserve a failed storage step so
/// the caller can retry it without completing the pending receipt.
pub(crate) fn require_cancellation_ack(decision: &HookDecision, spawn: bool) -> napi::Result<()> {
    let answered = match decision {
        HookDecision::Ack => return Ok(()),
        HookDecision::Refuse {
            class: RefusalClass::Storage | RefusalClass::Contended,
            ..
        } => {
            return require_decision(decision);
        }
        HookDecision::Refuse { class, detail, .. } => format!("a refusal ({class:?}): {detail}"),
        HookDecision::Block { reason, .. } => format!("a block: {reason}"),
        other => wire(other)?
            .get("decision")
            .and_then(Value::as_str)
            .unwrap_or("an unnamed decision")
            .to_owned(),
    };
    let withheld = if spawn { "spawn" } else { "call" };
    Err(invariant(format!(
        "OpenAPPA could not settle a withheld tool call: the runtime answered the cancelled {withheld} with {answered}"
    )))
}

fn session_scope(input: &Input) -> SessionScope {
    SessionScope {
        organization_id: input.organization_id.clone(),
        session_id: input.session_id.clone(),
    }
}

pub(crate) fn session_binding(input: &Input) -> ReceiptBinding {
    ReceiptBinding::Session {
        caller_id: input.caller_id.clone(),
    }
}

pub(crate) fn operation_key(
    input: &Input,
    binding: ReceiptBinding,
    operation_id: String,
) -> OperationKey {
    OperationKey {
        session: session_scope(input),
        binding,
        operation_id,
    }
}

pub(crate) fn processed_result_key(input: &Input, tool_call_id: String) -> ProcessedResultKey {
    ProcessedResultKey {
        session: session_scope(input),
        caller_id: input.caller_id.clone(),
        tool_call_id,
    }
}

pub(crate) fn presentation_options(input: &Input) -> EmbeddedPresentationOptions {
    input
        .presentation
        .as_ref()
        .map_or_else(native_presentation_options, |presentation| {
            EmbeddedPresentationOptions {
                control_tool: presentation.control_tool.clone(),
                supports_delegation: presentation.supports_delegation,
                include_display_plan: true,
                yell_tool: presentation.yell_tool.clone(),
            }
        })
}

pub(crate) fn result_presentation_options(
    input: &Input,
    call: &RecordedCall,
) -> EmbeddedPresentationOptions {
    input
        .presentation
        .as_ref()
        .or(call.presentation.as_ref())
        .map_or_else(native_presentation_options, |presentation| {
            EmbeddedPresentationOptions {
                control_tool: presentation.control_tool.clone(),
                supports_delegation: presentation.supports_delegation,
                include_display_plan: true,
                yell_tool: presentation.yell_tool.clone(),
            }
        })
}

fn native_presentation_options() -> EmbeddedPresentationOptions {
    // Default presentation options without delegation transport.
    EmbeddedPresentationOptions {
        supports_delegation: false,
        include_display_plan: true,
        ..EmbeddedPresentationOptions::default()
    }
}

/// A session's stored identity — root, parent and forked-from session — must be the
/// one this event names.
pub(crate) fn check_session_identity(
    saved: &(String, Option<String>, Option<String>),
    root: &str,
    input: &Input,
) -> napi::Result<()> {
    let (saved_root, saved_parent, saved_fork) = saved;
    if saved_root != root || *saved_parent != input.parent_id {
        return Err(invalid_input("session identity changed"));
    }
    // A fork retains its parent session. A session with its own root cannot move
    // to a different history.
    if input.fork_of.is_some() && *saved_fork != input.fork_of {
        return Err(invalid_input(
            "OpenAPPA cannot continue another session's history in a session that governs its own trajectory",
        ));
    }
    Ok(())
}

/// The key of a session's `openappa_sessions` row. Session ids come from clients, so
/// two organizations may share one; the row and its lookups are therefore keyed by
/// the organization as well as the actor.
#[derive(Clone)]
pub(crate) struct SessionKey {
    pub(crate) organization_id: String,
    pub(crate) actor: String,
}

impl SessionKey {
    pub(crate) fn new(organization_id: &str, session_id: &str) -> Self {
        Self {
            organization_id: organization_id.to_owned(),
            actor: session_actor(session_id),
        }
    }

    pub(crate) fn of(input: &Input) -> Self {
        Self::new(&input.organization_id, &input.session_id)
    }
}

/// A session's actor, and a child session's trajectory id. It hashes the session id
/// alone; the organization is part of the row key beside it.
pub(crate) fn session_actor(session_id: &str) -> String {
    format!("archestra:{}", sha256_hex(session_id.as_bytes()))
}

/// The root a top-level session opens. The runtime shares in-process state by root id
/// alone, so the root formula names the organization. Neither identity may hold a
/// control character, which makes the separator unambiguous.
pub(crate) fn root_id(organization_id: &str, session_id: &str) -> String {
    format!(
        "archestra:{}",
        sha256_hex(format!("{organization_id}\n{session_id}"))
    )
}

/// The root the session `key` names has recorded, or `None` before it started.
pub(crate) fn recorded_root(pg: &Sql<'_>, key: &SessionKey) -> napi::Result<Option<String>> {
    let key = key.clone();
    pg.with_client(move |client| {
        Ok(client
            .query_opt(
                "SELECT root FROM openappa_sessions WHERE organization_id = $1 AND actor = $2",
                &[&key.organization_id, &key.actor],
            )?
            .map(|row| row.get::<_, String>(0)))
    })
    .map_err(sql_failure)
}

/// The root and trajectory of this caller's session `session_id`, or `None` before it
/// started.
pub(crate) fn started_trajectory(
    pg: &Sql<'_>,
    input: &Input,
    session_id: &str,
) -> napi::Result<Option<(TrajectoryId, TrajectoryId)>> {
    let key = SessionKey::new(&input.organization_id, session_id);
    let (lookup, caller_id) = (key.clone(), input.caller_id.clone());
    let row = pg
        .with_client(move |client| {
            Ok(client
                .query_opt(
                    "SELECT root, parent_id IS NOT NULL FROM openappa_sessions WHERE organization_id = $1 AND actor = $2 AND caller_id IS NOT DISTINCT FROM $3",
                    &[&lookup.organization_id, &lookup.actor, &caller_id],
                )?
                .map(|row| (row.get::<_, String>(0), row.get::<_, bool>(1))))
        })
        .map_err(sql_failure)?;
    // A top-level session's trajectory is its root, a child's is its actor.
    Ok(row.map(|(root, is_child)| match is_child {
        true => (TrajectoryId(root), TrajectoryId(key.actor)),
        false => (TrajectoryId(root.clone()), TrajectoryId(root)),
    }))
}

/// A session that never started has no label to read: it imports at the floor, so the
/// context it left in the history narrows the session instead of refusing it.
pub(crate) fn import_source(started: Option<(TrajectoryId, TrajectoryId)>) -> ImportSource {
    match started {
        Some((root, trajectory)) => ImportSource::Session { root, trajectory },
        None => ImportSource::Floor,
    }
}

/// The label of the session `key` names, read through `state`'s pinned view.
pub(crate) async fn session_status(
    state: State,
    key: SessionKey,
) -> napi::Result<Option<OpenappaStatus>> {
    let policy_revision = state
        .served
        .and_then(|revision| i64::try_from(revision).ok())
        .ok_or_else(|| invariant("OpenAPPA status was read outside a pinned deployment"))?;
    let leased = state.lease().await?;
    tokio::task::spawn_blocking(move || {
        let Some(root) = recorded_root(&Sql(&leased.state.store), &key)? else {
            return Ok(None);
        };
        let root = TrajectoryId(root);
        let status = match leased.state.runtime.try_status(&root) {
            Ok(status) => status,
            // A family opened under the earlier policy model has no label to
            // report: its next event is refused with `legacy_family`.
            Err(appa_runtime::api::StatusReadError::Read(
                appa_eventlog::ReadError::LegacyFamily { .. },
            )) => return Ok(None),
            Err(read) => return Err(status_read_failure(read)),
        };
        Ok(Some(OpenappaStatus {
            trust: status.trust,
            audience: status.audience,
            policy_revision,
        }))
    })
    .await
    .map_err(panicked)?
}

#[cfg(test)]
mod tests {
    use super::{HookDecision, RefusalClass, require_cancellation_ack};
    use serde_json::Value;

    #[test]
    fn cancellation_preserves_storage_detail_and_rejects_unexpected_decisions() {
        require_cancellation_ack(&HookDecision::Ack, false).unwrap();
        let detail = "PostgreSQL ERROR (SQLSTATE 55P03)";
        for (class, code) in [
            (RefusalClass::Storage, "storage"),
            (RefusalClass::Contended, "contended"),
            (RefusalClass::Dispatch, "engine_invariant"),
        ] {
            let decision = HookDecision::Refuse {
                class,
                detail: detail.into(),
                retry: None,
            };
            let error = require_cancellation_ack(&decision, false).unwrap_err();
            let body: Value = serde_json::from_str(&error.reason).unwrap();
            assert_eq!(body["code"], code);
            assert!(body["message"].as_str().unwrap().contains(detail));
        }
        let block = HookDecision::Block {
            reason: "withheld".into(),
            outcomes: None,
        };
        let error = require_cancellation_ack(&block, true).unwrap_err();
        let body: Value = serde_json::from_str(&error.reason).unwrap();
        assert_eq!(body["code"], "engine_invariant");
    }

    #[test]
    fn session_actor_preserves_existing_sha256_identifiers() {
        assert_eq!(
            crate::session::session_actor(""),
            "archestra:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            crate::session::session_actor("abc"),
            "archestra:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    /// The root formula names the organization, and a root is never a session's row
    /// key, which remains the actor.
    #[test]
    fn a_root_names_its_organization() {
        assert_eq!(
            crate::session::root_id("org", "session"),
            "archestra:25fa5093fa99432cd7453063ddade778c3d57e7a67f33c93ba4ad77600046654"
        );
        assert_ne!(
            crate::session::root_id("org-a", "session"),
            crate::session::root_id("org-b", "session")
        );
        assert_ne!(
            crate::session::root_id("org", "session"),
            crate::session::session_actor("session")
        );
    }

    #[test]
    fn legacy_presentation_fallback_never_advertises_delegation() {
        assert!(!crate::session::native_presentation_options().supports_delegation);
    }
}
