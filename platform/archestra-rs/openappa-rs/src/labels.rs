//! Each change a dispatch makes to its root trajectory's label, kept as a row of
//! `openappa_label_changes`: what a session trace shows as the label over time.
//! A dataset, never an input to a decision.
//!
//! After a dispatch the root's label is read once and compared with the last
//! label recorded for the root; a row is written only when they differ. The
//! first row of a root is its baseline (`session_start`, before = after).
//! Dispatches of one family may overlap, so a change is filed under the
//! dispatch that observed it first; a superseded observation is skipped.

/// One label: the trust level and the audience, as the runtime names them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Label {
    pub trust: String,
    pub audience: String,
}

/// What the dispatch handled, as the table names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChangeEvent {
    SessionStart,
    ToolCall,
    ToolResult,
    Remedy,
    ChildReturn,
    Other,
}

impl ChangeEvent {
    fn name(self) -> &'static str {
        match self {
            ChangeEvent::SessionStart => "session_start",
            ChangeEvent::ToolCall => "tool_call",
            ChangeEvent::ToolResult => "tool_result",
            ChangeEvent::Remedy => "remedy",
            ChangeEvent::ChildReturn => "child_return",
            ChangeEvent::Other => "other",
        }
    }
}

/// Who and what one observation is filed under.
pub(crate) struct Observation {
    pub organization_id: String,
    pub root: String,
    pub session_id: String,
    pub caller_id: Option<String>,
    pub event: ChangeEvent,
    /// The runtime's operation id, `call:<id>`, when the event was a call's.
    pub call_id: Option<String>,
    pub tool: Option<String>,
    pub policy_revision: Option<i64>,
}

/// Only an append can move the label. An unreadable starting tip counts as moved.
pub(crate) fn log_moved(began: Option<i64>, ended: i64) -> bool {
    began != Some(ended)
}

/// Use the step's label while it still describes the durable tip. A concurrent writer,
/// a later host observation, or an unreadable position requires a fresh status read.
pub(crate) fn after_dispatch(
    ended: Option<i64>,
    committed: Option<(u64, appa_runtime::api::AuditLabel)>,
    read: impl FnOnce() -> Option<Label>,
) -> Option<Label> {
    if let (Some(seq), Some((basis, label))) = (ended, committed)
        && u64::try_from(seq).ok().and_then(|seq| seq.checked_add(1)) == Some(basis)
    {
        return Some(Label {
            trust: label.trust,
            audience: label.audience,
        });
    }
    read()
}

/// Records `label` as the root's label after a dispatch, when it differs from
/// the last recorded one. A failure is reported and swallowed: the dataset
/// never changes what the dispatch returns.
/// A concurrent append returns the observation and new tip for one fresh projection.
pub(crate) fn record_if_current(
    pg: &crate::Sql<'_>,
    observation: Observation,
    label: Label,
    seq: i64,
) -> Option<(Observation, i64)> {
    pg.with_client(move |client| insert_if_current(client, observation, label, seq))
        .unwrap_or_else(|error| {
            eprintln!("OpenAPPA: a label change was not recorded: {error}");
            None
        })
}

// The root lock serializes this observation with both ledger appends and other recorders.
// Status projection happens before this transaction, so no second connection is needed here.
fn insert_if_current(
    client: &mut postgres::Client,
    observation: Observation,
    label: Label,
    seq: i64,
) -> Result<Option<(Observation, i64)>, crate::PostgresError> {
    let mut tx = client.transaction()?;
    // History is best effort. A busy root must not stall the dispatch response.
    tx.batch_execute("SET LOCAL lock_timeout = '2s'")?;
    if tx
        .query_opt(
            "SELECT root FROM openappa_roots WHERE root = $1 FOR UPDATE",
            &[&observation.root],
        )?
        .is_none()
    {
        return Ok(None);
    }
    let tip: Option<i64> = tx
        .query_one(
            "SELECT max(seq) FROM openappa_events WHERE root = $1",
            &[&observation.root],
        )?
        .get(0);
    if tip != Some(seq) {
        return Ok(tip.map(|tip| (observation, tip)));
    }
    let last = tx
        .query_opt(
            "SELECT trust_after, audience_after FROM openappa_label_changes \
                 WHERE root = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
            &[&observation.root],
        )
        .map_err(crate::consults::described)?
        .map(|row| Label {
            trust: row.get(0),
            audience: row.get(1),
        });
    let Some(change) = change(last, observation.event, label) else {
        return Ok(None);
    };
    tx.execute(
            "INSERT INTO openappa_label_changes (organization_id, root, session_id, caller_id, event, call_id, tool, trust_before, audience_before, trust_after, audience_after, policy_revision, created_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, GREATEST(clock_timestamp(), \
                      (SELECT max(created_at) FROM openappa_label_changes WHERE root = $2) + interval '1 millisecond'))",
            &[
                &observation.organization_id,
                &observation.root,
                &observation.session_id,
                &observation.caller_id,
                &change.event.name(),
                &observation.call_id,
                &observation.tool,
                &change.before.trust,
                &change.before.audience,
                &change.after.trust,
                &change.after.audience,
                &observation.policy_revision,
            ],
        )
        .map_err(crate::consults::described)?;
    tx.commit()?;
    Ok(None)
}

/// The row to write, if any: a baseline for a root with no rows yet, a change
/// when the label moved, nothing otherwise.
#[derive(Debug, PartialEq, Eq)]
struct Change {
    event: ChangeEvent,
    before: Label,
    after: Label,
}

fn change(last: Option<Label>, event: ChangeEvent, label: Label) -> Option<Change> {
    match last {
        None => Some(Change {
            event: ChangeEvent::SessionStart,
            before: label.clone(),
            after: label,
        }),
        Some(last) if last == label => None,
        Some(last) => Some(Change {
            event,
            before: last,
            after: label,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(trust: &str, audience: &str) -> Label {
        Label {
            trust: trust.to_owned(),
            audience: audience.to_owned(),
        }
    }

    #[test]
    #[ignore = "requires ARCHESTRA_OPENAPPA_TEST_DATABASE_URL with the native schema"]
    fn an_older_dispatch_cannot_overwrite_the_newer_label() {
        let url = std::env::var("ARCHESTRA_OPENAPPA_TEST_DATABASE_URL").unwrap();
        let mut db = postgres::Client::connect(&url, postgres::NoTls).unwrap();
        db.batch_execute("CREATE TEMP TABLE openappa_roots (root text PRIMARY KEY);
            CREATE TEMP TABLE openappa_events (root text, seq bigint);
            CREATE TEMP TABLE openappa_label_changes (LIKE public.openappa_label_changes INCLUDING DEFAULTS);
            INSERT INTO openappa_roots VALUES ('root');
            INSERT INTO openappa_events VALUES ('root', 0);").unwrap();
        let observation = || Observation {
            root: "root".into(),
            organization_id: "org".into(),
            session_id: "session".into(),
            caller_id: None,
            call_id: None,
            tool: None,
            policy_revision: None,
            event: ChangeEvent::ToolResult,
        };
        insert_if_current(&mut db, observation(), label("trusted", "public"), 0).unwrap();
        // The first dispatch observed sequence 1. A second dispatch commits and records first.
        db.batch_execute("INSERT INTO openappa_events VALUES ('root', 1), ('root', 2)")
            .unwrap();
        insert_if_current(&mut db, observation(), label("suspicious", "self"), 2).unwrap();
        insert_if_current(&mut db, observation(), label("trusted", "self"), 1).unwrap();
        // A peer appends without a label recorder. The stale writer gets the new tip to
        // refresh outside the transaction, then records the current projection against it.
        db.batch_execute("INSERT INTO openappa_events VALUES ('root', 3)")
            .unwrap();
        let (pending, tip) = insert_if_current(&mut db, observation(), label("trusted", "self"), 2)
            .unwrap()
            .expect("the peer moved the tip");
        assert_eq!(tip, 3);
        assert!(
            insert_if_current(&mut db, pending, label("suspicious", "members"), tip)
                .unwrap()
                .is_none()
        );
        let history: Vec<String> = db
            .query(
                "SELECT trust_after || '/' || audience_after FROM openappa_label_changes ORDER BY created_at, id",
                &[],
            )
            .unwrap()
            .iter()
            .map(|row| row.get(0))
            .collect();
        assert_eq!(
            history,
            ["trusted/public", "suspicious/self", "suspicious/members"]
        );
    }

    #[test]
    fn the_committed_label_skips_the_status_read_only_at_its_durable_tip() {
        let step = || {
            Some((
                43,
                appa_runtime::api::AuditLabel {
                    trust: "high".into(),
                    audience: "public".into(),
                },
            ))
        };
        assert_eq!(
            after_dispatch(Some(42), step(), || panic!("unexpected status read")),
            Some(label("high", "public"))
        );
        for tip in [None, Some(-1), Some(43)] {
            assert_eq!(
                after_dispatch(tip, step(), || Some(label("low", "self"))),
                Some(label("low", "self"))
            );
        }
        assert_eq!(after_dispatch(Some(42), None, || None), None);
    }

    #[test]
    fn a_dispatch_that_appended_nothing_cannot_move_the_label() {
        assert!(!log_moved(Some(41), 41));
        assert!(!log_moved(Some(-1), -1));
    }

    #[test]
    fn a_dispatch_that_appended_may_move_the_label() {
        assert!(log_moved(Some(41), 42));
        assert!(log_moved(Some(-1), 0));
    }

    #[test]
    fn an_unreadable_starting_tip_counts_as_moved() {
        assert!(log_moved(None, 41));
    }

    #[test]
    fn a_root_without_rows_gets_a_baseline() {
        assert_eq!(
            change(None, ChangeEvent::ToolResult, label("trusted", "public")),
            Some(Change {
                event: ChangeEvent::SessionStart,
                before: label("trusted", "public"),
                after: label("trusted", "public"),
            })
        );
    }

    #[test]
    fn an_unchanged_label_writes_nothing() {
        assert_eq!(
            change(
                Some(label("trusted", "public")),
                ChangeEvent::ToolResult,
                label("trusted", "public"),
            ),
            None
        );
    }

    #[test]
    fn a_moved_label_is_filed_under_the_event_that_observed_it() {
        assert_eq!(
            change(
                Some(label("trusted", "public")),
                ChangeEvent::ToolResult,
                label("suspicious", "internal"),
            ),
            Some(Change {
                event: ChangeEvent::ToolResult,
                before: label("trusted", "public"),
                after: label("suspicious", "internal"),
            })
        );
    }
}
