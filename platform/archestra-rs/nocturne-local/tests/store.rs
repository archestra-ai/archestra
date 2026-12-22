//! The SQLite store: its schema as the drift test against the cloud's tables reads it, and the
//! rules its reads and deletes keep.

use std::path::Path;

use nocturne_core::feedback::LabeledPiece;
use nocturne_core::outcome::{Change, Citation};
use nocturne_core::partition::InsightId;
use nocturne_core::sink::ContentHash;
use nocturne_core::sink::{ChangeKind, Fingerprint, IntentKey};
use nocturne_core::{MinerCheckpoint, Problem, Record};
use nocturne_local::local::OWNER;
use nocturne_local::store::types::{
    ApplyState, EntryRef, InsightQuote, LabelTarget, LabelValue, MinerState, NewInsight, NewRecord,
    NewRun, NoChange, OwnerFilter, Page, RunEnd, RunStatus, StoredProblem,
};
use nocturne_local::store::{SqliteStore, Store, StoreError};
use serde_json::json;

/// Set to write the checked-in fixtures again instead of comparing with them.
const UPDATE: &str = "ARCHESTRA_UPDATE_FIXTURES";

/// The tables as `backend/src/database/nocturne-local-drift.test.ts` compares them with
/// the cloud's: a change here fails until the fixture is written again and the cloud side
/// follows or the difference is allowlisted.
#[test]
fn the_checked_in_schema_is_the_databases() {
    let store = SqliteStore::in_memory().unwrap();
    let schema = serde_json::to_string_pretty(&store.schema().unwrap()).unwrap() + "\n";
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sqlite-schema.json");
    if std::env::var_os(UPDATE).is_some() {
        std::fs::write(&path, &schema).unwrap();
        return;
    }
    let checked_in = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        checked_in == schema,
        "{} is out of date: run this test with {UPDATE}=1 and commit it",
        path.display()
    );
}

fn record(session: &str, day: &str) -> NewRecord {
    NewRecord {
        session_id: session.into(),
        repo: "github.com/acme/demo".into(),
        project: "demo".into(),
        day: day.into(),
        title: "run the tests".into(),
        prompts_reviewed: 2,
        miner_version: "v".into(),
        tasks: Vec::new(),
        problems: vec![StoredProblem {
            id: "p0".into(),
            what: "flaky mocks".into(),
            quote: Some("use strict mode".into()),
            skill: None,
            needed: None,
            prompt_hashes: vec![format!("{session}-prompt")],
        }],
        friction: 0,
        loads: nocturne_core::PieceLoads::default(),
        triage: None,
        miner_state: MinerState {
            checkpoint: MinerCheckpoint {
                miner_version: "v".into(),
                events: 4,
                hash: ContentHash::default(),
            },
            record: Record::default(),
        },
    }
}

fn run(store: &SqliteStore) -> String {
    store
        .start_run(NewRun {
            pipeline_version: "t".into(),
            sessions_limit: None,
        })
        .unwrap()
        .id
}

fn done(store: &SqliteStore, run: &str) {
    let end = RunEnd {
        status: RunStatus::Done,
        error: None,
        ..RunEnd::failed("")
    };
    store.end_run(run, &end).unwrap();
}

fn proposal(scope: &str, intent: &str, insight: &str) -> Change {
    Change {
        change_kind: ChangeKind::Rule,
        scope: serde_json::from_value(json!(scope)).unwrap(),
        repo: None,
        target: "~/.claude/CLAUDE.md".into(),
        body: json!({}),
        sessions_n: 1,
        sessions_m: 2,
        citations: vec![Citation {
            piece_key: "sess-a".into(),
            user_id: OWNER.into(),
            canonical_repo: None,
            day: serde_json::from_value(json!("2026-12-01")).unwrap(),
            intent_prompts: None,
            record_id: String::new(),
        }],
        fingerprint: Fingerprint(format!("fp-{intent}")),
        intent_key: IntentKey(intent.into()),
        insight_ids: vec![InsightId(insight.into())],
    }
}

fn weighted(proposal: Change, weight: f64) -> Change {
    Change {
        body: json!({ "weight": weight }),
        ..proposal
    }
}

/// Weighted, with a review score its decision call gave.
fn scored(proposal: Change, weight: f64, review_score: f64) -> Change {
    Change {
        body: json!({ "weight": weight, "decision_score": { "review_score": review_score } }),
        ..proposal
    }
}

fn insight(store: &SqliteStore, run: &str, records: &[String]) -> String {
    let id = nocturne_local::store::new_id();
    store
        .put_insights(
            run,
            &[NewInsight {
                id: id.clone(),
                existing: false,
                revised: false,
                what: "tests need strict mode".into(),
                kind: "problem".into(),
                description: String::new(),
                quotes: Vec::new(),
                entries: records
                    .iter()
                    .map(|r| EntryRef {
                        record_id: r.clone(),
                        entry_id: "p0".into(),
                    })
                    .collect(),
            }],
        )
        .unwrap();
    id
}

#[test]
fn one_run_at_a_time_and_a_cut_short_run_is_failed_on_the_next_start() {
    let store = SqliteStore::in_memory().unwrap();
    let first = run(&store);
    let second = store.start_run(NewRun {
        pipeline_version: "t".into(),
        sessions_limit: None,
    });
    assert!(matches!(second, Err(StoreError::Busy)));
    assert_eq!(store.fail_unfinished_runs("cut short").unwrap(), 1);
    let failed = store.run(&first).unwrap().unwrap();
    assert_eq!(failed.status, RunStatus::Failed);
    assert_eq!(failed.error.as_deref(), Some("cut short"));
    assert!(failed.finished_at.is_some());
    // An ended run stays ended, and what the last finished one saw stays with it.
    let end = |run: &str, seen: &str| {
        let end = RunEnd {
            status: RunStatus::Done,
            error: None,
            seen: Some(vec![seen.into()]),
            ..RunEnd::failed("")
        };
        store.end_run(run, &end).unwrap().unwrap()
    };
    let second = run(&store);
    assert_eq!(end(&second, "second").seq, 2);
    assert_eq!(end(&first, "first").status, RunStatus::Failed);
    assert_eq!(store.grouper_history().unwrap().seen, ["second"]);
}

#[test]
fn a_deleted_record_is_withdrawn_and_takes_its_emptied_insight_along() {
    let store = SqliteStore::in_memory().unwrap();
    let run_id = run(&store);
    let ids = store
        .put_records(&[
            record("sess-a", "2026-12-01"),
            record("sess-b", "2026-12-02"),
        ])
        .unwrap();
    let both = insight(&store, &run_id, &ids);
    let only_a = insight(&store, &run_id, &ids[..1]);
    let only_b = insight(&store, &run_id, &ids[1..]);
    assert_eq!(
        store.records(Page::new(None, None)).unwrap().data[0].session_id,
        "sess-b",
        "newest day first"
    );

    assert!(store.delete_record(&ids[0]).unwrap());
    assert!(!store.delete_record(&ids[0]).unwrap());
    assert!(store.insight(&only_a).unwrap().is_none());
    let kept = store.insight(&both).unwrap().unwrap();
    assert_eq!(kept.entries.len(), 1);
    assert_eq!(kept.summary.pieces, 1);
    // What a run still going made of the deleted record does not come back with its results.
    let quote = |record: &String| InsightQuote {
        record_id: record.clone(),
        entry_id: "p0".into(),
        text: "use strict mode".into(),
    };
    let revised = |id: &String| NewInsight {
        id: id.clone(),
        existing: true,
        revised: true,
        what: "tests need strict mode".into(),
        kind: "problem".into(),
        description: "revised".into(),
        quotes: vec![quote(&ids[0]), quote(&ids[1])],
        entries: Vec::new(),
    };
    store
        .put_insights(&run_id, &[revised(&both), revised(&only_a)])
        .unwrap();
    assert!(store.insight(&only_a).unwrap().is_none());
    let kept = store.insight(&both).unwrap().unwrap();
    assert_eq!(kept.summary.description, "revised");
    assert_eq!(kept.quotes, [quote(&ids[1])]);
    let late = insight(&store, &run_id, &ids);
    assert_eq!(store.insight(&late).unwrap().unwrap().entries.len(), 1);
    let gone = insight(&store, &run_id, &ids[..1]);
    assert!(store.insight(&gone).unwrap().is_none());
    let mined = [record("sess-a", "2026-12-04")];
    assert!(store.put_records(&mined).unwrap().is_empty());
    // Nor does a change that cites it or an insight gone with it; neither keeps the others back.
    let no_change = NoChange {
        reason: "none".into(),
        category: None,
    };
    let mut changes = [&only_a, &both, &only_b].map(|id| proposal("personal", id, id));
    changes[0].citations[0].piece_key = "sess-b".into();
    changes[2].citations[0].piece_key = "sess-b".into();
    for id in [&both, &only_b] {
        store.set_no_change(id, &no_change).unwrap();
    }
    let stored = store.put_proposals(&run_id, &changes).unwrap();
    assert_eq!(stored.len(), 1);
    let kept = |id: &String| store.insight(id).unwrap().unwrap().no_change;
    assert_eq!((kept(&both), kept(&only_b)), (Some(no_change), None));
    assert!(store.withdrawn_pieces().unwrap().contains("sess-a"));
    // Mining the same session again replaces its record, keeping its id.
    let again = store
        .put_records(&[record("sess-b", "2026-12-03")])
        .unwrap();
    assert_eq!(again[0], ids[1]);
    assert_eq!(
        store
            .records(Page::new(None, None))
            .unwrap()
            .pagination
            .total,
        1
    );
}

#[test]
fn proposals_without_a_run_are_the_last_finished_runs_and_unlabeled_older_ones_not_superseded() {
    let store = SqliteStore::in_memory().unwrap();
    let records = store
        .put_records(&[record("sess-a", "2026-12-01")])
        .unwrap();
    let first = run(&store);
    let i1 = insight(&store, &first, &records);
    let old = store
        .put_proposals(
            &first,
            &[
                weighted(proposal("personal", "kept", &i1), 0.2),
                proposal("personal", "redone", &i1),
                proposal("team", "rated", &i1),
            ],
        )
        .unwrap();
    store
        .set_label(LabelTarget::Proposal, &old[2], LabelValue::Good, "")
        .unwrap();
    done(&store, &first);
    let second = run(&store);
    let i2 = insight(&store, &second, &records);
    let new = store
        .put_proposals(
            &second,
            &[weighted(proposal("personal", "redone", &i2), 0.6)],
        )
        .unwrap();

    // The second run is still going: what it proposed so far is listed.
    let listed: Vec<String> = store
        .proposals(None, OwnerFilter::All)
        .unwrap()
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert_eq!(listed, [new[0].clone(), old[0].clone()]);
    done(&store, &second);
    // The superseded one is still readable, with no Sink to apply it.
    let superseded = store.proposal(&old[1]).unwrap().unwrap();
    assert_eq!(superseded.proposal.sink, None);
    assert_eq!(
        store
            .proposal(&new[0])
            .unwrap()
            .unwrap()
            .proposal
            .sink
            .as_deref(),
        Some("archestra_cli")
    );
    // A repository proposal is written to the person's checkout of it.
    assert_eq!(
        store
            .proposal(&old[2])
            .unwrap()
            .unwrap()
            .proposal
            .sink
            .as_deref(),
        Some("archestra_cli")
    );
    let shared = store.proposals(Some(&first), OwnerFilter::Shared).unwrap();
    assert_eq!(shared.len(), 1);
    assert_eq!(shared[0].scope, "team");
    // A bad label takes the Sink away.
    store
        .set_label(
            LabelTarget::Proposal,
            &new[0],
            LabelValue::Bad,
            "wrong file",
        )
        .unwrap();
    assert_eq!(
        store.proposal(&new[0]).unwrap().unwrap().proposal.sink,
        None
    );
    // Without a run, insights are the last finished run's.
    let insights = store.insights(None, OwnerFilter::All).unwrap();
    assert_eq!(insights.len(), 1);
    assert_eq!(insights[0].id, i2);
}

#[test]
fn proposals_are_listed_heaviest_first_then_by_support_then_by_id() {
    let store = SqliteStore::in_memory().unwrap();
    let records = store
        .put_records(&[record("sess-a", "2026-12-01")])
        .unwrap();
    let run_id = run(&store);
    let i = insight(&store, &run_id, &records);
    let supported = Change {
        sessions_n: 3,
        ..weighted(proposal("personal", "supported", &i), 0.5)
    };
    let ids = store
        .put_proposals(
            &run_id,
            &[
                // Stored before bodies carried a weight.
                proposal("personal", "legacy", &i),
                weighted(proposal("personal", "zero-a", &i), 0.0),
                weighted(proposal("team", "zero-b", &i), 0.0),
                weighted(proposal("team", "light", &i), 0.5),
                supported,
                weighted(proposal("personal", "heavy", &i), 0.9),
            ],
        )
        .unwrap();
    done(&store, &run_id);
    let [legacy, zero_a, zero_b, light, supported, heavy] =
        [0, 1, 2, 3, 4, 5].map(|n| ids[n].clone());
    let mut zeros = [zero_a, zero_b.clone()];
    zeros.sort();

    let listed = |run: Option<&str>, owner| -> Vec<String> {
        store
            .proposals(run, owner)
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect()
    };
    let all = [
        heavy,
        supported,
        light.clone(),
        zeros[0].clone(),
        zeros[1].clone(),
        legacy,
    ];
    assert_eq!(listed(None, OwnerFilter::All), all);
    assert_eq!(listed(Some(&run_id), OwnerFilter::All), all);
    let team: Vec<String> = all
        .into_iter()
        .filter(|id| [&light, &zero_b].contains(&id))
        .collect();
    assert_eq!(listed(None, OwnerFilter::Shared), team);
}

#[test]
fn a_review_score_ranks_a_proposal_in_place_of_its_weight() {
    let store = SqliteStore::in_memory().unwrap();
    let records = store
        .put_records(&[record("sess-a", "2026-12-01")])
        .unwrap();
    let run_id = run(&store);
    let i = insight(&store, &run_id, &records);
    let ids = store
        .put_proposals(
            &run_id,
            &[
                scored(proposal("personal", "heavy-scored-zero", &i), 5.0, 0.0),
                weighted(proposal("personal", "light-unscored", &i), 1.0),
                scored(proposal("personal", "light-scored-high", &i), 0.5, 2.0),
            ],
        )
        .unwrap();
    done(&store, &run_id);
    let [zero, unscored, high] = [0, 1, 2].map(|n| ids[n].clone());
    for run in [None, Some(run_id.as_str())] {
        let listed: Vec<String> = store
            .proposals(run, OwnerFilter::All)
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        assert_eq!(listed, [high.clone(), unscored.clone(), zero.clone()]);
    }
}

#[test]
fn a_piece_withdrawn_as_private_takes_its_mined_record_and_quotes_along() {
    let store = SqliteStore::in_memory().unwrap();
    let run_id = run(&store);
    let ids = store
        .put_records(&[
            record("sess-a", "2026-12-01"),
            record("sess-b", "2026-12-02"),
        ])
        .unwrap();
    let quote = |record: &str| InsightQuote {
        record_id: record.to_owned(),
        entry_id: "p0".into(),
        text: "use strict mode".into(),
    };
    let both = "insight-both".to_owned();
    store
        .put_insights(
            &run_id,
            &[NewInsight {
                id: both.clone(),
                existing: false,
                revised: false,
                what: "tests need strict mode".into(),
                kind: "problem".into(),
                description: String::new(),
                quotes: ids.iter().map(|r| quote(r)).collect(),
                entries: ids
                    .iter()
                    .map(|r| EntryRef {
                        record_id: r.clone(),
                        entry_id: "p0".into(),
                    })
                    .collect(),
            }],
        )
        .unwrap();
    let only_a = insight(&store, &run_id, &ids[..1]);

    store.withdraw_piece("sess-a", Some("skipped")).unwrap();
    store
        .withdraw_piece("sess-never-mined", Some("skipped"))
        .unwrap();

    assert!(store.record(&ids[0]).unwrap().is_none());
    assert!(store.insight(&only_a).unwrap().is_none());
    let kept = store.insight(&both).unwrap().unwrap();
    let records = |quotes: &[InsightQuote]| -> Vec<String> {
        quotes.iter().map(|q| q.record_id.clone()).collect()
    };
    assert_eq!(records(&kept.quotes), [ids[1].clone()]);
    assert_eq!(kept.entries.len(), 1);
    let withdrawn = store.withdrawn_pieces().unwrap();
    assert!(withdrawn.contains("sess-a") && withdrawn.contains("sess-never-mined"));
    assert!(store.record(&ids[1]).unwrap().is_some());
}

#[test]
fn a_record_mined_again_takes_what_changed_out_of_its_insights() {
    let store = SqliteStore::in_memory().unwrap();
    let run_id = run(&store);
    let mined = record("sess-a", "2026-12-01");
    let ids = store.put_records(std::slice::from_ref(&mined)).unwrap();
    let grouped = insight(&store, &run_id, &ids);

    let mut more = mined.clone();
    more.problems.push(StoredProblem {
        id: "p1".into(),
        ..mined.problems[0].clone()
    });
    assert_eq!(store.put_records(&[more.clone()]).unwrap(), ids);
    assert!(store.insight(&grouped).unwrap().is_some());

    more.problems.remove(0);
    store.put_records(&[more]).unwrap();
    assert!(store.insight(&grouped).unwrap().is_none());

    // Too short now: no record, but a later run may read the piece again.
    store.withdraw_piece("sess-a", None).unwrap();
    assert!(store.mined_pieces().unwrap().is_empty());
    assert!(store.withdrawn_pieces().unwrap().is_empty());
}

#[test]
fn a_record_stored_before_its_miner_state_was_reads_back_with_its_ids_taken() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let store = SqliteStore::open(file.path()).unwrap();
    let empty = NewRecord {
        problems: Vec::new(),
        ..record("sess-empty", "2026-12-01")
    };
    store
        .put_records(&[record("sess-found", "2026-12-01"), empty])
        .unwrap();
    let state = record("sess-found", "2026-12-01").miner_state;
    let found = &store.mined_pieces().unwrap()["sess-found"];
    assert_eq!(found.checkpoint, Some(state.checkpoint));

    let conn = rusqlite::Connection::open(file.path()).unwrap();
    conn.execute("UPDATE nocturne_records SET miner_state = NULL", [])
        .unwrap();
    let pieces = store.mined_pieces().unwrap();
    let of = |session: &str| {
        let piece = &pieces[session];
        assert_eq!(piece.checkpoint, None);
        piece.record.clone()
    };
    let same = Record {
        problems: vec![Problem {
            what: "flaky mocks".into(),
            quote: "use strict mode".into(),
            ..Problem::default()
        }],
        ..Record::default()
    };
    let again = same.replacing(&of("sess-found"));
    assert_eq!(
        (again.problems[0].id.as_str(), again.next_ids.problem),
        ("p0", 1)
    );
    assert_eq!(of("sess-empty"), Record::default());
}

#[test]
fn a_bad_label_keeps_the_prompts_behind_it_and_an_apply_lands_until_undone() {
    let store = SqliteStore::in_memory().unwrap();
    let run = run(&store);
    let records = store
        .put_records(&[record("sess-a", "2026-12-01")])
        .unwrap();
    let insight = insight(&store, &run, &records);
    let id = store
        .put_proposals(&run, &[Change {
            body: json!({"to": {"path": "~/.claude/CLAUDE.md"}, "rationale": "keeps forgetting"}),
            ..proposal("personal", "k", &insight)
        }])
        .unwrap()
        .remove(0);
    store
        .set_label(LabelTarget::Proposal, &id, LabelValue::Bad, "too generic")
        .unwrap();
    store.set_apply(&id, ApplyState::Done, None).unwrap();

    let [label] = store.bad_labels().unwrap().try_into().unwrap();
    assert_eq!(label.feedback, "too generic");
    assert_eq!(label.change_kind, Some(ChangeKind::Rule));
    assert_eq!(
        label.pieces,
        [LabeledPiece {
            user_id: OWNER.into(),
            piece_key: "sess-a".into(),
            intent_prompts: Some(vec!["sess-a-prompt".into()]),
        }]
    );
    let [landed] = store.landed().unwrap().try_into().unwrap();
    assert_eq!(landed.path.as_deref(), Some("~/.claude/CLAUDE.md"));
    assert_eq!(landed.rationale, "keeps forgetting");

    store.clear_apply(&id).unwrap();
    assert!(store.landed().unwrap().is_empty());
}

#[test]
fn a_stored_record_is_of_its_repository_when_a_later_run_reads_it() {
    let store = SqliteStore::in_memory().unwrap();
    let stored = |session: &str, repo: &str| NewRecord {
        repo: repo.into(),
        ..record(session, "2026-12-01")
    };
    let ids = store
        .put_records(&[
            stored("sess-a", "github.com/acme/demo"),
            stored("sess-b", "/tmp/demo"),
        ])
        .unwrap();
    let day = |day: &str| serde_json::from_value(json!(day)).unwrap();
    let window = store.corpus_window(day("2026-12-01")).unwrap();
    let repos: Vec<Option<&str>> = window
        .iter()
        .map(|p| p.canonical_repo.as_ref().map(|r| r.as_str()))
        .collect();
    assert_eq!(repos, [Some("github.com/acme/demo"), None]);
    assert!(store.corpus_window(day("2026-12-02")).unwrap().is_empty());
    let remotes: Vec<String> = (store.run_records(&ids).unwrap())
        .into_iter()
        .map(|r| r.repo)
        .collect();
    assert_eq!(remotes, ["https://github.com/acme/demo", "/tmp/demo"]);
}
