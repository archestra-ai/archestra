//! The SQLite store: its schema as the drift test against the cloud's tables reads it, and the
//! rules its reads and deletes keep.

use std::path::Path;

use nocturne_local::local::OWNER;
use nocturne_local::store::types::{
    ApplyState, Citation, EntryRef, InsightQuote, LabelTarget, LabelValue, LabeledPiece,
    NewInsight, NewProposal, NewRecord, NewRun, OwnerFilter, Page, RunEnd, RunStatus,
    StoredProblem,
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
        state: None,
        floor: Default::default(),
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
        triage: None,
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

fn proposal(scope: &str, intent: &str, insight: &str) -> NewProposal {
    NewProposal {
        change_kind: "rule".into(),
        scope: scope.into(),
        repo: None,
        target: "~/.claude/CLAUDE.md".into(),
        body: json!({}),
        sessions_n: 1,
        sessions_m: 2,
        citations: vec![Citation {
            piece_key: "sess-a".into(),
            user_id: OWNER.into(),
            canonical_repo: None,
            day: "2026-12-01".into(),
            record_id: None,
        }],
        fingerprint: format!("fp-{intent}"),
        intent_key: intent.into(),
        insight_ids: vec![insight.into()],
    }
}

fn weighted(proposal: NewProposal, weight: f64) -> NewProposal {
    NewProposal {
        body: json!({ "weight": weight }),
        ..proposal
    }
}

/// Weighted, with a review score its decision call gave.
fn scored(proposal: NewProposal, weight: f64, review_score: f64) -> NewProposal {
    NewProposal {
        body: json!({ "weight": weight, "decision_score": { "review_score": review_score } }),
        ..proposal
    }
}

fn insight(store: &SqliteStore, run: &str, records: &[String]) -> String {
    store
        .put_insights(
            run,
            &[NewInsight {
                revised: false,
                existing: None,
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
        .unwrap()
        .remove(0)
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
    // An ended run stays ended.
    done(&store, &first);
    assert_eq!(
        store.run(&first).unwrap().unwrap().status,
        RunStatus::Failed
    );
    assert_eq!(run(&store).len(), 36);
    assert_eq!(store.runs().unwrap()[0].seq, 2);
}

#[test]
fn recutting_one_session_only_supersedes_its_missing_pieces() {
    let store = SqliteStore::in_memory().unwrap();
    let ids = store
        .put_records(&[
            record("sess-a", "2026-12-01"),
            record("sess-a-c1", "2026-12-01"),
            record("sess-b", "2026-12-01"),
        ])
        .unwrap();
    store
        .supersede(&[], &[("sess-a".into(), ["sess-a".into()].into())].into())
        .unwrap();
    assert!(store.record(&ids[0]).unwrap().is_some());
    assert!(store.record(&ids[1]).unwrap().is_none());
    assert!(store.record(&ids[2]).unwrap().is_some());
    assert!(store.withdrawn_pieces().unwrap().is_empty());
}

#[test]
fn upgrading_an_existing_database_keeps_run_membership_and_recovers_the_id_floor() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nocturne.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    for migration in [
        include_str!("../src/store/migrations/0001_init.sql"),
        include_str!("../src/store/migrations/0002_record_triage.sql"),
        include_str!("../src/store/migrations/0003_settings_decisions.sql"),
    ] {
        db.execute_batch(migration).unwrap();
    }
    db.execute_batch("
        PRAGMA user_version=3;
        INSERT INTO nocturne_runs(id,seq,pipeline_version,status,started_at,created_at,updated_at)
        VALUES ('run',1,'previous','done','2026-12-01','2026-12-01','2026-12-01');
        INSERT INTO nocturne_insights(id,what,kind,created_run_id,updated_run_id,created_at,updated_at)
        VALUES ('old','strict mode','problem','run','run','2026-12-01','2026-12-01');
    ").unwrap();
    db.execute("INSERT INTO nocturne_records(id,user_id,session_id,repo,project,day,title,prompts_reviewed,miner_version,problems,friction,created_at,updated_at)
        VALUES ('record',?1,'sess-a','github.com/acme/demo','demo','2026-12-01','build',2,'previous',?2,0,'2026-12-01','2026-12-01')",
        rusqlite::params![OWNER,json!([{"id":"p9","what":"strict mode"}]).to_string()]).unwrap();
    db.execute_batch("INSERT INTO nocturne_insight_entries(insight_id,record_id,entry_id,added_run_id,created_at)
        VALUES ('old','record','p9','run','2026-12-01')").unwrap();
    drop(db);
    let store = SqliteStore::open(&path).unwrap();
    let old = store.reviews(&["sess-a"]).unwrap();
    assert!(old["sess-a"].checkpoint.is_none());
    assert_eq!(old["sess-a"].record.next_ids.problem, 10);
    assert_eq!(
        store.insights(Some("run"), OwnerFilter::All).unwrap()[0].id,
        "old"
    );
    assert_eq!(store.insight("old").unwrap().unwrap().entries.len(), 1);
}

#[test]
fn a_replaced_entry_cannot_redirect_an_old_insight_to_new_content() {
    let store = SqliteStore::in_memory().unwrap();
    let run_id = run(&store);
    let mut a = record("sess-a", "2026-12-01");
    let ids = store
        .put_records(&[a.clone(), record("sess-b", "2026-12-02")])
        .unwrap();
    let both = insight(&store, &run_id, &ids);
    let one = insight(&store, &run_id, &ids[..1]);
    a.problems[0].prompt_hashes.push("more".into());
    store.put_records(&[a.clone()]).unwrap();
    assert!(store.insight(&one).unwrap().is_some());
    a.problems[0].what = "unrelated issue".into();
    store.put_records(&[a]).unwrap();
    assert!(store.insight(&one).unwrap().is_none());
    assert_eq!(store.insight(&both).unwrap().unwrap().entries.len(), 1);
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
    done(&store, &second);

    let listed: Vec<String> = store
        .proposals(None, OwnerFilter::All)
        .unwrap()
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert_eq!(listed, [new[0].clone(), old[0].clone()]);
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
    let supported = NewProposal {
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
    let both = store
        .put_insights(
            &run_id,
            &[NewInsight {
                revised: false,
                existing: None,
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
        .unwrap()
        .remove(0);
    let only_a = insight(&store, &run_id, &ids[..1]);

    store.withdraw_piece("sess-a", "skipped").unwrap();
    store.withdraw_piece("sess-never-mined", "skipped").unwrap();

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
fn only_a_record_with_a_task_or_a_problem_is_populated() {
    let store = SqliteStore::in_memory().unwrap();
    let empty = NewRecord {
        problems: Vec::new(),
        ..record("sess-empty", "2026-12-01")
    };
    store
        .put_records(&[record("sess-found", "2026-12-01"), empty])
        .unwrap();
    assert_eq!(
        store
            .populated_pieces()
            .unwrap()
            .into_iter()
            .collect::<Vec<_>>(),
        ["sess-found"]
    );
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
        .put_proposals(&run, &[NewProposal {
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
    assert_eq!(label.change_kind.as_deref(), Some("rule"));
    assert_eq!(
        label.pieces,
        [LabeledPiece {
            user_id: OWNER.into(),
            piece_key: "sess-a".into(),
            intent_prompts: Some(vec![format!("{OWNER}:sess-a-prompt")]),
        }]
    );
    let [landed] = store.landed().unwrap().try_into().unwrap();
    assert_eq!(landed.path.as_deref(), Some("~/.claude/CLAUDE.md"));
    assert_eq!(landed.rationale, "keeps forgetting");

    store.clear_apply(&id).unwrap();
    assert!(store.landed().unwrap().is_empty());
}
