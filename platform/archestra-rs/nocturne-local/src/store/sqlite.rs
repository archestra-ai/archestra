//! `Store` over one SQLite file: WAL, foreign keys on, one connection behind a mutex (one
//! writer). Migrations are numbered SQL files applied in order at open and tracked with
//! `PRAGMA user_version`; they only add, so a newer database still reads here.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde_json::{Value, json};

use super::types::{
    Apply, ApplyState, BadLabel, Citation, DecisionChoice, Discoveries, Entry, EntryInsight,
    FoundInsight, FoundProblem, FoundProposal, InsightDetail, InsightQuote, InsightSummary, Label,
    LabelTarget, LabelValue, LabelWithTarget, LabeledPiece, LandedApply, NewInsight, NewProposal,
    NewRecord, NewRun, NewTurn, NoChange, OWNER_NAME, OwnerFilter, PERSONAL_SINK, Page, Paged,
    Pagination, Person, Proposal, ProposalDetail, ProposalInsight, Record, RecordProblem,
    RecordSummary, RecordTask, Run, RunEnd, RunProgress, RunStatus, SettingsFields, StoredProblem,
    StoredSettings, StoredTask, Trajectory, TrajectorySummary, TrajectoryTurn,
};
use super::types::{GroupHistory, MinerState, PreviousReview};
use super::{Store, StoreError, new_id, now_iso};
use crate::local::OWNER;
use nocturne_core::decisions::{self, ReviewKey, Triage};

/// Each migration once, in order; the database's `user_version` is how many ran.
const MIGRATIONS: &[&str] = &[
    include_str!("migrations/0001_init.sql"),
    include_str!("migrations/0002_record_triage.sql"),
    include_str!("migrations/0003_settings_decisions.sql"),
    include_str!("migrations/0004_incremental.sql"),
    include_str!("migrations/0005_pending_triage.sql"),
];

pub struct SqliteStore {
    conn: Mutex<Connection>,
}

fn db(e: rusqlite::Error) -> StoreError {
    StoreError::Database(e.to_string())
}

fn corrupt(e: serde_json::Error) -> StoreError {
    StoreError::Corrupt(e.to_string())
}

fn to_json(value: &impl serde::Serialize) -> Result<String, StoreError> {
    serde_json::to_string(value).map_err(corrupt)
}

fn from_json<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, StoreError> {
    serde_json::from_str(text).map_err(corrupt)
}

/// A JSON text column read as `T`; a null column as `None` when `T` is an `Option`.
fn json_col<T: serde::de::DeserializeOwned>(r: &Row<'_>, i: usize) -> rusqlite::Result<T> {
    let text: Option<String> = r.get(i)?;
    serde_json::from_str(text.as_deref().unwrap_or("null")).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
    })
}

impl SqliteStore {
    /// Opens (or creates) the database at `path` and brings its schema up to date.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| StoreError::Database(format!("{}: {e}", dir.display())))?;
        }
        Self::init(Connection::open(path).map_err(db)?)
    }

    /// A database in memory, for tests.
    pub fn in_memory() -> Result<Self, StoreError> {
        Self::init(Connection::open_in_memory().map_err(db)?)
    }

    fn init(mut conn: Connection) -> Result<Self, StoreError> {
        conn.pragma_update(None, "foreign_keys", "ON").map_err(db)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(db)?;
        // In memory there is no WAL: the pragma answers "memory", which is fine.
        conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))
            .map_err(db)?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(db)?;
        let known = i64::try_from(MIGRATIONS.len()).unwrap_or(i64::MAX);
        if version < known {
            let tx = conn.transaction().map_err(db)?;
            for (n, sql) in MIGRATIONS.iter().enumerate().skip(version.max(0) as usize) {
                tx.execute_batch(sql).map_err(db)?;
                tx.pragma_update(
                    None,
                    "user_version",
                    i64::try_from(n + 1).unwrap_or(i64::MAX),
                )
                .map_err(db)?;
            }
            tx.commit().map_err(db)?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Every table with its columns, as the schema drift test compares them with the cloud's:
    /// `{table: [{name, type, notNull}]}`.
    pub fn schema(&self) -> Result<Value, StoreError> {
        let conn = self.conn();
        let mut tables = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .map_err(db)?;
        let names: Vec<String> = tables
            .query_map([], |r| r.get(0))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        let mut out = serde_json::Map::new();
        for name in names {
            let mut cols = conn
                .prepare(&format!("PRAGMA table_info({name})"))
                .map_err(db)?;
            let columns: Vec<Value> = cols
                .query_map([], |r| {
                    let column: String = r.get(1)?;
                    let kind: String = r.get(2)?;
                    let not_null: bool = r.get(3)?;
                    Ok(json!({"name": column, "type": kind.to_lowercase(), "notNull": not_null}))
                })
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?;
            out.insert(name, Value::Array(columns));
        }
        Ok(Value::Object(out))
    }
}

// ---------------------------------------------------------------------------------------------
// Row readers

const RUN_COLUMNS: &str = "id, seq, status, pipeline_version, error, started_by_user_id, started_at, finished_at, sessions_limit, sessions, sessions_mined, stage, calls_done, cost_usd";

fn run_of(r: &Row<'_>) -> rusqlite::Result<Run> {
    let status: String = r.get(2)?;
    let started_by: Option<String> = r.get(5)?;
    Ok(Run {
        id: r.get(0)?,
        seq: r.get(1)?,
        status: RunStatus::parse(&status).unwrap_or(RunStatus::Failed),
        pipeline_version: r.get(3)?,
        error: r.get(4)?,
        started_by_name: started_by
            .as_deref()
            .filter(|id| *id == OWNER)
            .map(|_| OWNER_NAME.to_owned()),
        started_by_user_id: started_by,
        started_at: r.get(6)?,
        finished_at: r.get(7)?,
        sessions_limit: r.get(8)?,
        sessions: r.get(9)?,
        sessions_mined: r.get(10)?,
        stage: r.get(11)?,
        calls_done: r.get(12)?,
        cost_usd: r.get(13)?,
    })
}

fn get_run(conn: &Connection, id: &str) -> Result<Option<Run>, StoreError> {
    conn.query_row(
        &format!("SELECT {RUN_COLUMNS} FROM nocturne_runs WHERE id = ?1"),
        [id],
        run_of,
    )
    .optional()
    .map_err(db)
}

/// A record row with its stored tasks and problems.
struct RecordRow {
    summary: RecordSummary,
    tasks: Vec<StoredTask>,
    problems: Vec<StoredProblem>,
    triage: Option<Triage>,
}

const RECORD_COLUMNS: &str = "id, session_id, repo, project, day, title, prompts_reviewed, miner_version, user_id, created_at, updated_at, tasks, problems, triage";

type RecordColumns = (RecordSummary, String, String, Option<Triage>);

fn record_of(r: &Row<'_>) -> rusqlite::Result<RecordColumns> {
    Ok((
        RecordSummary {
            id: r.get(0)?,
            session_id: r.get(1)?,
            repo: r.get(2)?,
            project: r.get(3)?,
            day: r.get(4)?,
            title: r.get(5)?,
            prompts_reviewed: r.get(6)?,
            miner_version: r.get(7)?,
            user_id: r.get(8)?,
            user_name: OWNER_NAME.to_owned(),
            created_at: r.get(9)?,
            updated_at: r.get(10)?,
            task_count: 0,
            problem_count: 0,
        },
        r.get(11)?,
        r.get(12)?,
        json_col(r, 13)?,
    ))
}

fn record_row(
    (mut summary, tasks, problems, triage): RecordColumns,
) -> Result<RecordRow, StoreError> {
    let tasks: Vec<StoredTask> = from_json(&tasks)?;
    let problems: Vec<StoredProblem> = from_json(&problems)?;
    summary.task_count = i64::try_from(tasks.len()).unwrap_or(i64::MAX);
    summary.problem_count = i64::try_from(problems.len()).unwrap_or(i64::MAX);
    Ok(RecordRow {
        summary,
        tasks,
        problems,
        triage,
    })
}

fn get_record(conn: &Connection, id: &str) -> Result<Option<RecordRow>, StoreError> {
    conn.query_row(
        &format!("SELECT {RECORD_COLUMNS} FROM nocturne_records WHERE id = ?1"),
        [id],
        record_of,
    )
    .optional()
    .map_err(db)?
    .map(record_row)
    .transpose()
}

/// An entry of a record as an insight or a proposal shows it; none when the record no longer
/// has it (mined again since).
fn entry_of(record: &RecordRow, entry_id: &str) -> Option<Entry> {
    let s = &record.summary;
    let base = |kind: &str, text: &str| Entry {
        record_id: s.id.clone(),
        entry_id: entry_id.to_owned(),
        kind: kind.to_owned(),
        text: text.to_owned(),
        quote: None,
        skill: None,
        needed: None,
        steps: None,
        session_id: s.session_id.clone(),
        title: s.title.clone(),
        day: s.day.clone(),
        repo: s.repo.clone(),
        user_id: s.user_id.clone(),
        user_name: s.user_name.clone(),
    };
    if let Some(task) = record.tasks.iter().find(|t| t.id == entry_id) {
        return Some(Entry {
            skill: task.skill.clone(),
            steps: Some(task.steps.clone()),
            ..base("task", &task.did)
        });
    }
    record
        .problems
        .iter()
        .find(|p| p.id == entry_id)
        .map(|problem| Entry {
            quote: problem.quote.clone(),
            skill: problem.skill.clone(),
            needed: problem.needed.clone(),
            ..base("problem", &problem.what)
        })
}

/// The hashes of the prompts an entry of a record comes from; empty when unknown or gone.
fn entry_prompt_hashes<'a>(record: &'a RecordRow, entry_id: &str) -> &'a [String] {
    match record.tasks.iter().find(|t| t.id == entry_id) {
        Some(task) => &task.prompt_hashes,
        None => record
            .problems
            .iter()
            .find(|p| p.id == entry_id)
            .map_or(&[], |p| &p.prompt_hashes),
    }
}

/// The prompts behind the entries of `insight_ids`, by piece, each `<user>:<hash>` as the
/// cloud's `nocturneIntentPrompt`: none for a piece with an entry that names no prompt.
fn intent_prompts_by_piece(
    conn: &Connection,
    insight_ids: &[String],
) -> Result<BTreeMap<String, Option<BTreeSet<String>>>, StoreError> {
    let mut stmt = conn
        .prepare("SELECT record_id, entry_id FROM nocturne_insight_entries WHERE insight_id = ?1")
        .map_err(db)?;
    let mut records: BTreeMap<String, Option<RecordRow>> = BTreeMap::new();
    let mut found: BTreeMap<String, Option<BTreeSet<String>>> = BTreeMap::new();
    for id in insight_ids {
        let refs: Vec<(String, String)> = stmt
            .query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        for (record_id, entry_id) in refs {
            if !records.contains_key(&record_id) {
                records.insert(record_id.clone(), get_record(conn, &record_id)?);
            }
            let Some(Some(record)) = records.get(&record_id) else {
                continue;
            };
            let s = &record.summary;
            let hashes = entry_prompt_hashes(record, &entry_id);
            let slot = found
                .entry(s.session_id.clone())
                .or_insert_with(|| Some(BTreeSet::new()));
            match (slot.as_mut(), hashes.is_empty()) {
                (Some(known), false) => {
                    known.extend(hashes.iter().map(|h| format!("{}:{h}", s.user_id)));
                }
                _ => *slot = None,
            }
        }
    }
    Ok(found)
}

/// The pieces as a label keeps them, with the prompts behind them where known.
fn labeled_pieces(
    pieces: impl IntoIterator<Item = (String, String)>,
    prompts: &BTreeMap<String, Option<BTreeSet<String>>>,
) -> Vec<LabeledPiece> {
    pieces
        .into_iter()
        .map(|(user_id, piece_key)| LabeledPiece {
            intent_prompts: prompts
                .get(&piece_key)
                .cloned()
                .flatten()
                .filter(|p| !p.is_empty())
                .map(|p| p.into_iter().collect()),
            user_id,
            piece_key,
        })
        .collect()
}

/// The entries of an insight in order of day, record and id, each with its record.
fn insight_entries(conn: &Connection, insight_id: &str) -> Result<Vec<Entry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT e.record_id, e.entry_id FROM nocturne_insight_entries e
             JOIN nocturne_records r ON r.id = e.record_id
             WHERE e.insight_id = ?1 ORDER BY r.day, r.session_id, e.entry_id",
        )
        .map_err(db)?;
    let refs: Vec<(String, String)> = stmt
        .query_map([insight_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)?;
    let mut records: BTreeMap<String, Option<RecordRow>> = BTreeMap::new();
    let mut entries = Vec::new();
    for (record_id, entry_id) in refs {
        if !records.contains_key(&record_id) {
            records.insert(record_id.clone(), get_record(conn, &record_id)?);
        }
        if let Some(Some(record)) = records.get(&record_id)
            && let Some(entry) = entry_of(record, &entry_id)
        {
            entries.push(entry);
        }
    }
    Ok(entries)
}

fn label_of(
    conn: &Connection,
    target: LabelTarget,
    target_id: &str,
) -> Result<Option<Label>, StoreError> {
    conn.query_row(
        "SELECT label, feedback, user_id, updated_at FROM nocturne_labels WHERE target_type = ?1 AND target_id = ?2",
        params![target.as_str(), target_id],
        |r| {
            let label: String = r.get(0)?;
            let user_id: Option<String> = r.get(2)?;
            Ok((label, r.get::<_, String>(1)?, user_id, r.get::<_, String>(3)?))
        },
    )
    .optional()
    .map_err(db)?
    .map(|(label, feedback, user_id, updated_at)| {
        let label = match label.as_str() {
            "good" => LabelValue::Good,
            "bad" => LabelValue::Bad,
            other => return Err(StoreError::Corrupt(format!("label {other:?}"))),
        };
        Ok(Label {
            label,
            feedback,
            user_name: user_id
                .as_deref()
                .filter(|id| *id == OWNER)
                .map(|_| OWNER_NAME.to_owned()),
            user_id,
            updated_at,
        })
    })
    .transpose()
}

fn apply_of(conn: &Connection, proposal_id: &str) -> Result<Option<Apply>, StoreError> {
    conn.query_row(
        "SELECT state, error, created_at, updated_at FROM nocturne_applies WHERE proposal_id = ?1",
        [proposal_id],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        },
    )
    .optional()
    .map_err(db)?
    .map(|(state, error, created_at, updated_at)| {
        Ok(Apply {
            sink: PERSONAL_SINK.to_owned(),
            state: ApplyState::parse(&state)
                .ok_or_else(|| StoreError::Corrupt(format!("apply state {state:?}")))?,
            url: None,
            pull_request_state: None,
            error,
            created_at,
            updated_at,
        })
    })
    .transpose()
}

/// A proposal row before its label, apply and Sink are known.
struct ProposalRow {
    proposal: Proposal,
    seq: i64,
    intent_key: Option<String>,
    citations: Vec<Citation>,
}

const PROPOSAL_COLUMNS: &str = "p.id, p.run_id, p.change_kind, p.scope, p.repo, p.target, p.body, p.sessions_n, p.sessions_m, p.citations, p.intent_key, r.seq";

fn proposal_rows(
    conn: &Connection,
    filter: &str,
    args: &[&dyn rusqlite::ToSql],
) -> Result<Vec<ProposalRow>, StoreError> {
    let sql = format!(
        "SELECT {PROPOSAL_COLUMNS} FROM nocturne_proposals p JOIN nocturne_runs r ON r.id = p.run_id {filter} ORDER BY r.seq DESC, p.created_at, p.id"
    );
    let mut stmt = conn.prepare(&sql).map_err(db)?;
    let raw: Vec<_> = stmt
        .query_map(args, |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
                r.get::<_, String>(9)?,
                r.get::<_, Option<String>>(10)?,
                r.get::<_, i64>(11)?,
            ))
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)?;
    let mut rows = Vec::new();
    for (id, run_id, change_kind, scope, repo, target, body, n, m, citations, intent_key, seq) in
        raw
    {
        let citations: Vec<Citation> = from_json(&citations)?;
        let people = citations
            .iter()
            .map(|c| c.user_id.as_str())
            .collect::<BTreeSet<_>>()
            .len();
        rows.push(ProposalRow {
            proposal: Proposal {
                label: label_of(conn, LabelTarget::Proposal, &id)?,
                apply: apply_of(conn, &id)?,
                id,
                run_id,
                change_kind,
                scope,
                repo,
                target,
                body: from_json(&body)?,
                support_pieces: n,
                corpus_pieces: m,
                people_count: i64::try_from(people).unwrap_or(i64::MAX),
                from_viewer: true,
                sink: None,
            },
            seq,
            intent_key,
            citations,
        });
    }
    Ok(rows)
}

/// Each proposal's Sink: a personal one may be applied here unless it is labeled bad or a
/// newer proposal of the same intent supersedes it.
/// The order proposals are listed and stepped through, the cloud's.
fn review_order(a: &Proposal, b: &Proposal) -> Ordering {
    let key = |p: &Proposal| ReviewKey {
        review_score: p
            .body
            .pointer("/decision_score/review_score")
            .and_then(Value::as_f64),
        weight: p.body.get("weight").and_then(Value::as_f64),
        support_pieces: u64::try_from(p.support_pieces).unwrap_or(0),
        id: p.id.clone(),
    };
    decisions::review_order(&key(a), &key(b))
}

fn with_sinks(conn: &Connection, rows: Vec<ProposalRow>) -> Result<Vec<Proposal>, StoreError> {
    let newest = newest_by_intent(conn)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let superseded = superseded(&row, &newest);
            let bad = row
                .proposal
                .label
                .as_ref()
                .is_some_and(|l| l.label == LabelValue::Bad);
            let mut proposal = row.proposal;
            // A repository's change is written to the person's checkout of it; a handoff
            // changes no file.
            let writable = proposal.scope == "personal" || proposal.change_kind != "handoff";
            proposal.sink = (writable && !bad && !superseded).then(|| PERSONAL_SINK.to_owned());
            proposal
        })
        .collect())
}

/// The newest run's number that proposed each intent.
fn newest_by_intent(conn: &Connection) -> Result<BTreeMap<String, i64>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT p.intent_key, MAX(r.seq) FROM nocturne_proposals p JOIN nocturne_runs r ON r.id = p.run_id
             WHERE p.intent_key IS NOT NULL GROUP BY p.intent_key",
        )
        .map_err(db)?;
    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
}

fn superseded(row: &ProposalRow, newest: &BTreeMap<String, i64>) -> bool {
    row.intent_key
        .as_ref()
        .and_then(|k| newest.get(k))
        .is_some_and(|seq| *seq > row.seq)
}

fn owner_keeps(owner: OwnerFilter, scope: &str) -> bool {
    match owner {
        OwnerFilter::All => true,
        OwnerFilter::Mine => scope == "personal",
        OwnerFilter::Shared => scope == "team",
    }
}

fn insight_summary(conn: &Connection, id: &str) -> Result<Option<InsightSummary>, StoreError> {
    let row = conn
        .query_row(
            "SELECT id, what, kind, description, created_run_id, updated_run_id, created_at, updated_at,
               (SELECT MAX(p.sessions_m) FROM nocturne_proposals p WHERE p.run_id = i.updated_run_id),
               (SELECT COUNT(*) FROM nocturne_proposal_insights pi WHERE pi.insight_id = i.id),
               json_extract(i.no_change, '$.category')
             FROM nocturne_insights i WHERE id = ?1",
            [id],
            |r| {
                Ok(InsightSummary {
                    id: r.get(0)?,
                    what: r.get(1)?,
                    kind: r.get(2)?,
                    description: r.get(3)?,
                    scope: String::new(),
                    repo: None,
                    created_run_id: r.get(4)?,
                    updated_run_id: r.get(5)?,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                    label: None,
                    task_count: 0,
                    problem_count: 0,
                    sessions: 0,
                    pieces: 0,
                    corpus_pieces: r.get(8)?,
                    proposal_count: r.get(9)?,
                    people_count: 0,
                    skip_reason: r.get(10)?,
                })
            },
        )
        .optional()
        .map_err(db)?;
    let Some(mut summary) = row else {
        return Ok(None);
    };
    let entries = insight_entries(conn, id)?;
    let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
    summary.task_count = count(entries.iter().filter(|e| e.kind == "task").count());
    summary.problem_count = count(entries.iter().filter(|e| e.kind == "problem").count());
    let sessions: BTreeSet<&str> = entries
        .iter()
        .map(|e| nocturne_core::evidence::base_session(&e.session_id))
        .collect();
    let pieces: BTreeSet<&str> = entries.iter().map(|e| e.record_id.as_str()).collect();
    let people: BTreeSet<&str> = entries.iter().map(|e| e.user_id.as_str()).collect();
    summary.sessions = count(sessions.len());
    summary.pieces = count(pieces.len());
    summary.people_count = count(people.len());
    // A team insight: every entry from records of one canonical repo.
    let repos: BTreeSet<&str> = entries.iter().map(|e| e.repo.as_str()).collect();
    let repo = match repos.into_iter().collect::<Vec<_>>().as_slice() {
        [one] => nocturne_core::canonical_repo(one).map(|r| r.as_str().to_owned()),
        _ => None,
    };
    summary.scope = match repo {
        Some(_) => "team",
        None => "personal",
    }
    .to_owned();
    summary.repo = repo;
    summary.label = label_of(conn, LabelTarget::Insight, id)?;
    Ok(Some(summary))
}

fn quotes_without(quotes: &str, record_id: &str) -> Result<String, StoreError> {
    let quotes: Vec<InsightQuote> = from_json(quotes)?;
    to_json(
        &quotes
            .into_iter()
            .filter(|q| q.record_id != record_id)
            .collect::<Vec<_>>(),
    )
}

/// Removes a record: its entries leave every insight (the schema cascades them), its quotes
/// leave their insights, and insights left empty go. The caller writes the tombstone.
fn remove_record(tx: &Transaction<'_>, id: &str) -> Result<(), StoreError> {
    let touched: Vec<(String, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT DISTINCT i.id, i.quotes FROM nocturne_insights i JOIN nocturne_insight_entries e ON e.insight_id = i.id WHERE e.record_id = ?1",
            )
            .map_err(db)?;
        stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?
    };
    tx.execute("DELETE FROM nocturne_records WHERE id = ?1", [id])
        .map_err(db)?;
    for (insight, quotes) in touched {
        tx.execute(
            "UPDATE nocturne_insights SET quotes = ?2, no_change = NULL, updated_at = ?3 WHERE id = ?1",
            params![insight, quotes_without(&quotes, id)?, now_iso()],
        )
        .map_err(db)?;
    }
    tx.execute(
        "DELETE FROM nocturne_insights WHERE NOT EXISTS (SELECT 1 FROM nocturne_insight_entries e WHERE e.insight_id = nocturne_insights.id)",
        [],
    )
    .map_err(db)?;
    Ok(())
}

fn next_number(id: &str) -> u32 {
    id.get(1..)
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or_default()
        .saturating_add(1)
}

fn ids(n: usize) -> Vec<String> {
    (0..n).map(|_| new_id()).collect()
}

// ---------------------------------------------------------------------------------------------

fn insert_insights(
    tx: &Transaction<'_>,
    run_id: &str,
    insights: &[NewInsight],
) -> Result<Vec<String>, StoreError> {
    let now = now_iso();
    let out: Vec<_> = insights
        .iter()
        .map(|i| i.existing.clone().unwrap_or_else(new_id))
        .collect();
    for (id, i) in out.iter().zip(insights) {
        tx.execute(
                "INSERT INTO nocturne_insights (id, what, kind, description, quotes, created_run_id, updated_run_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                 description=CASE WHEN ?8 THEN excluded.description ELSE nocturne_insights.description END,
                 quotes=CASE WHEN ?8 THEN excluded.quotes ELSE nocturne_insights.quotes END,
                 updated_run_id=excluded.updated_run_id, updated_at=excluded.updated_at, no_change=NULL",
                params![id, i.what, i.kind, i.description, to_json(&i.quotes)?, run_id, now,i.revised],
            )
            .map_err(db)?;
        tx.execute(
            "INSERT OR IGNORE INTO nocturne_run_insights (run_id,insight_id) VALUES (?1,?2)",
            params![run_id, id],
        )
        .map_err(db)?;
        for e in &i.entries {
            tx.execute(
                    "INSERT OR IGNORE INTO nocturne_insight_entries (insight_id, record_id, entry_id, added_run_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, e.record_id, e.entry_id, run_id, now],
                )
                .map_err(db)?;
        }
    }
    Ok(out)
}

fn insert_proposals(
    tx: &Transaction<'_>,
    run_id: &str,
    proposals: &[NewProposal],
) -> Result<Vec<String>, StoreError> {
    let now = now_iso();
    let out = ids(proposals.len());
    for (id, p) in out.iter().zip(proposals) {
        tx.execute(
                "INSERT INTO nocturne_proposals (id, run_id, change_kind, scope, repo, target, body, sessions_n, sessions_m, citations, fingerprint, intent_key, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
                params![
                    id,
                    run_id,
                    p.change_kind,
                    p.scope,
                    p.repo,
                    p.target,
                    to_json(&p.body)?,
                    p.sessions_n,
                    p.sessions_m,
                    to_json(&p.citations)?,
                    p.fingerprint,
                    p.intent_key,
                    now
                ],
            )
            .map_err(db)?;
        for insight in &p.insight_ids {
            tx.execute(
                    "INSERT OR IGNORE INTO nocturne_proposal_insights (proposal_id, insight_id, created_at) VALUES (?1, ?2, ?3)",
                    params![id, insight, now],
                )
                .map_err(db)?;
        }
    }
    Ok(out)
}

impl Store for SqliteStore {
    fn start_run(&self, run: NewRun) -> Result<Run, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let busy: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM nocturne_runs WHERE status IN ('queued', 'running'))",
                [],
                |r| r.get(0),
            )
            .map_err(db)?;
        if busy {
            return Err(StoreError::Busy);
        }
        let id = new_id();
        let now = now_iso();
        tx.execute(
            "INSERT INTO nocturne_runs (id, seq, started_by_user_id, pipeline_version, status, sessions_limit, started_at, created_at, updated_at)
             VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM nocturne_runs), ?2, ?3, 'running', ?4, ?5, ?5, ?5)",
            params![id, OWNER, run.pipeline_version, run.sessions_limit, now],
        )
        .map_err(db)?;
        let created = get_run(&tx, &id)?.ok_or(StoreError::NotFound)?;
        tx.commit().map_err(db)?;
        Ok(created)
    }

    fn update_run_progress(&self, id: &str, p: &RunProgress) -> Result<(), StoreError> {
        self.conn()
            .execute(
                "UPDATE nocturne_runs SET stage = ?2, sessions = COALESCE(?3, sessions), sessions_mined = ?4, calls_done = ?5, cost_usd = ?6, updated_at = ?7
                 WHERE id = ?1 AND status = 'running'",
                params![id, p.stage, p.sessions, p.sessions_mined, p.calls_done, p.cost_usd, now_iso()],
            )
            .map_err(db)?;
        Ok(())
    }

    fn end_run(&self, id: &str, end: &RunEnd) -> Result<Option<Run>, StoreError> {
        let conn = self.conn();
        let now = now_iso();
        let tokens = end.stage_tokens.as_ref().map(to_json).transpose()?;
        conn.execute(
            "UPDATE nocturne_runs SET status = ?2, error = ?3, sessions_succeeded = ?4, sessions_skipped = ?5, sessions_failed = ?6,
               stage_tokens = COALESCE(?7, stage_tokens), cost_usd = COALESCE(?8, cost_usd), finished_at = ?9, updated_at = ?9
             WHERE id = ?1 AND status IN ('queued', 'running')",
            params![
                id,
                end.status.as_str(),
                end.error,
                end.sessions_succeeded,
                end.sessions_skipped,
                end.sessions_failed,
                tokens,
                end.cost_usd,
                now
            ],
        )
        .map_err(db)?;
        get_run(&conn, id)
    }

    fn fail_unfinished_runs(&self, error: &str) -> Result<usize, StoreError> {
        let now = now_iso();
        self.conn()
            .execute(
                "UPDATE nocturne_runs SET status = 'failed', error = ?1, finished_at = ?2, updated_at = ?2
                 WHERE status IN ('queued', 'running')",
                params![error, now],
            )
            .map_err(db)
    }

    fn runs(&self) -> Result<Vec<Run>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM nocturne_runs ORDER BY seq DESC"
            ))
            .map_err(db)?;
        stmt.query_map([], run_of)
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    fn run(&self, id: &str) -> Result<Option<Run>, StoreError> {
        get_run(&self.conn(), id)
    }

    fn discoveries(&self, run_id: &str) -> Result<Option<Discoveries>, StoreError> {
        let conn = self.conn();
        let Some(run) = get_run(&conn, run_id)? else {
            return Ok(None);
        };
        let mut found = Discoveries::default();
        let mut stmt = conn
            .prepare(
                "SELECT id, project, day, problems FROM nocturne_records
                 WHERE user_id = ?1 AND updated_at >= ?2 AND (?3 IS NULL OR updated_at <= ?3)
                 ORDER BY updated_at, id",
            )
            .map_err(db)?;
        let rows = stmt
            .query_map(params![OWNER, run.started_at, run.finished_at], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    json_col::<Vec<StoredProblem>>(r, 3)?,
                ))
            })
            .map_err(db)?;
        for row in rows {
            let (record_id, project, day, problems) = row.map_err(db)?;
            found
                .problems
                .extend(problems.into_iter().map(|p| FoundProblem {
                    record_id: record_id.clone(),
                    entry_id: p.id,
                    what: p.what,
                    project: project.clone(),
                    day: day.clone(),
                }));
        }
        let mut stmt = conn
            .prepare(
                "SELECT i.id, i.what, i.kind,
                   (SELECT COUNT(*) FROM nocturne_insight_entries e WHERE e.insight_id = i.id)
                 FROM nocturne_insights i JOIN nocturne_run_insights ri ON ri.insight_id=i.id WHERE ri.run_id=?1
                 ORDER BY i.created_at, i.rowid",
            )
            .map_err(db)?;
        found.insights = stmt
            .query_map([run_id], |r| {
                Ok(FoundInsight {
                    id: r.get(0)?,
                    what: r.get(1)?,
                    kind: r.get(2)?,
                    entries: r.get(3)?,
                })
            })
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, change_kind, scope, target, body FROM nocturne_proposals
                 WHERE run_id = ?1 ORDER BY created_at, rowid",
            )
            .map_err(db)?;
        found.proposals = stmt
            .query_map([run_id], |r| {
                let body: Value = json_col(r, 4)?;
                Ok(FoundProposal {
                    id: r.get(0)?,
                    change_kind: r.get(1)?,
                    scope: r.get(2)?,
                    target: r.get(3)?,
                    rationale: body["rationale"].as_str().unwrap_or_default().to_owned(),
                })
            })
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        Ok(Some(found))
    }

    fn withdrawn_pieces(&self) -> Result<BTreeSet<String>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare("SELECT piece_key FROM nocturne_tombstones WHERE user_id = ?1")
            .map_err(db)?;
        stmt.query_map([OWNER], |r| r.get(0))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    fn populated_pieces(&self) -> Result<BTreeSet<String>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT session_id FROM nocturne_records WHERE user_id = ?1 AND (json_array_length(tasks) > 0 OR json_array_length(problems) > 0)",
            )
            .map_err(db)?;
        stmt.query_map([OWNER], |r| r.get(0))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    fn withdraw_piece(&self, piece_key: &str, reason: &str) -> Result<(), StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        tx.execute(
            "DELETE FROM nocturne_pending_triage WHERE piece_key=?1",
            [piece_key],
        )
        .map_err(db)?;
        let mined: Option<String> = tx
            .query_row(
                "SELECT id FROM nocturne_records WHERE user_id = ?1 AND session_id = ?2",
                params![OWNER, piece_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?;
        if let Some(id) = mined {
            remove_record(&tx, &id)?;
        }
        tx.execute(
            "INSERT OR IGNORE INTO nocturne_tombstones (user_id, piece_key, reason, direct, created_at) VALUES (?1, ?2, ?3, 1, ?4)",
            params![OWNER, piece_key, reason, now_iso()],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(())
    }

    fn pending_triage(
        &self,
        pieces: &[&str],
    ) -> Result<BTreeMap<String, nocturne_core::decisions::Triage>, StoreError> {
        let conn = self.conn();
        let mut stmt=conn.prepare("SELECT piece_key,triage FROM nocturne_pending_triage WHERE piece_key IN (SELECT value FROM json_each(?1))").map_err(db)?;
        stmt.query_map([to_json(&pieces)?], |row| {
            Ok((row.get(0)?, json_col(row, 1)?))
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    fn keep_triage(
        &self,
        piece: &str,
        triage: &nocturne_core::decisions::Triage,
    ) -> Result<(), StoreError> {
        self.conn().execute("INSERT INTO nocturne_pending_triage(piece_key,triage)
            SELECT ?1,?2 WHERE NOT EXISTS (SELECT 1 FROM nocturne_tombstones WHERE user_id=?3 AND piece_key=?1)
            ON CONFLICT(piece_key) DO UPDATE SET triage=excluded.triage",
            params![piece,to_json(triage)?,OWNER]).map_err(db)?;
        Ok(())
    }

    fn reviews(&self, pieces: &[&str]) -> Result<BTreeMap<String, PreviousReview>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, tasks, problems, triage, miner_state, entry_id_floor, day, repo, friction
             FROM nocturne_records WHERE user_id = ?1
               AND session_id IN (SELECT value FROM json_each(?2))",
            )
            .map_err(db)?;
        let rows = stmt
            .query_map(params![OWNER, to_json(&pieces)?], |r| {
                let tasks: Vec<StoredTask> = json_col(r, 2)?;
                let problems: Vec<StoredProblem> = json_col(r, 3)?;
                let state: Option<MinerState> = json_col(r, 5)?;
                let mut floor: nocturne_core::NextIds = json_col(r, 6)?;
                let positions = |id: &str| {
                    state
                        .as_ref()
                        .and_then(|s| s.positions.get(id))
                        .cloned()
                        .unwrap_or_default()
                };
                let hashes = tasks
                    .iter()
                    .map(|t| (t.id.clone(), t.prompt_hashes.clone()))
                    .chain(
                        problems
                            .iter()
                            .map(|p| (p.id.clone(), p.prompt_hashes.clone())),
                    )
                    .collect();
                let mut record = nocturne_core::Record::default();
                for t in tasks {
                    floor.task = floor.task.max(next_number(&t.id));
                    record.tasks.push(nocturne_core::Task {
                        prompts: positions(&t.id),
                        id: t.id,
                        did: t.did,
                        skill: t.skill.unwrap_or_default(),
                        steps: t.steps,
                        ..Default::default()
                    });
                }
                for p in problems {
                    floor.problem = floor.problem.max(next_number(&p.id));
                    record.problems.push(nocturne_core::Problem {
                        prompts: positions(&p.id),
                        id: p.id,
                        what: p.what,
                        quote: p.quote.unwrap_or_default(),
                        skill: p.skill.unwrap_or_default(),
                        needed: p.needed.unwrap_or_default(),
                        ..Default::default()
                    });
                }
                record.next_ids = floor;
                Ok((
                    r.get(1)?,
                    PreviousReview {
                        day: r.get(7)?,
                        repo: r.get(8)?,
                        friction: r.get(9)?,
                        hashes,
                        id: r.get(0)?,
                        record,
                        checkpoint: state.map(|s| s.checkpoint),
                        triage: json_col(r, 4)?,
                    },
                ))
            })
            .map_err(db)?;
        rows.collect::<Result<_, _>>().map_err(db)
    }

    fn supersede(
        &self,
        pieces: &[String],
        cuts: &BTreeMap<String, BTreeSet<String>>,
    ) -> Result<(), StoreError> {
        if pieces.is_empty() && cuts.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let mut pieces = pieces.to_vec();
        {
            let mut stmt = tx
                .prepare("SELECT session_id FROM nocturne_records WHERE user_id=?1 UNION SELECT piece_key FROM nocturne_pending_triage")
                .map_err(db)?;
            for row in stmt
                .query_map([OWNER], |r| r.get::<_, String>(0))
                .map_err(db)?
            {
                let key = row.map_err(db)?;
                let session = nocturne_core::evidence::base_session(&key);
                if cuts
                    .get(session)
                    .is_some_and(|current| !current.contains(&key))
                {
                    pieces.push(key);
                }
            }
        }
        for piece in pieces {
            tx.execute(
                "DELETE FROM nocturne_pending_triage WHERE piece_key=?1",
                [&piece],
            )
            .map_err(db)?;
            if let Some(id) = tx
                .query_row(
                    "SELECT id FROM nocturne_records WHERE user_id=?1 AND session_id=?2",
                    params![OWNER, piece],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(db)?
            {
                remove_record(&tx, &id)?;
            }
        }
        tx.commit().map_err(db)
    }

    fn group_history(&self, records: &BTreeMap<usize, String>) -> Result<GroupHistory, StoreError> {
        use nocturne_core::{grouper::LaneInsight, partition::InsightId};
        let conn = self.conn();
        let seen = conn
            .query_row(
                "SELECT state FROM nocturne_runs
             WHERE status = 'done' AND state IS NOT NULL ORDER BY seq DESC LIMIT 1",
                [],
                |r| json_col(r, 0),
            )
            .optional()
            .map_err(db)?
            .unwrap_or_default();
        let by_record: BTreeMap<_, _> = records.iter().map(|(i, id)| (id.clone(), *i)).collect();
        let mut stmt = conn
            .prepare(
                "SELECT i.id, i.kind, i.what, i.description, i.quotes, e.record_id, e.entry_id
             FROM nocturne_insights i JOIN nocturne_insight_entries e ON e.insight_id = i.id
             WHERE e.record_id IN (SELECT key FROM json_each(?1))
             ORDER BY i.created_at, i.id, e.record_id, e.entry_id",
            )
            .map_err(db)?;
        let mut rows = stmt.query([to_json(&by_record)?]).map_err(db)?;
        let mut insights: Vec<LaneInsight> = Vec::new();
        while let Some(row) = rows.next().map_err(db)? {
            let id: String = row.get(0).map_err(db)?;
            if insights.last().is_none_or(|i| i.id.0 != id) {
                let quotes: Vec<InsightQuote> = json_col(row, 4).map_err(db)?;
                insights.push(LaneInsight {
                    id: InsightId(id),
                    kind: match row.get::<_, String>(1).map_err(db)?.as_str() {
                        "problem" => nocturne_core::InsightKind::Problem,
                        _ => nocturne_core::InsightKind::Chore,
                    },
                    what: row.get(2).map_err(db)?,
                    description: row.get(3).map_err(db)?,
                    entries: Vec::new(),
                    quotes: quotes
                        .into_iter()
                        .filter_map(|q| {
                            let i = by_record.get(&q.record_id)?;
                            Some(nocturne_core::InsightQuote {
                                entry: format!("s{i}:{}", q.entry_id),
                                piece: q.record_id,
                                text: q.text,
                            })
                        })
                        .collect(),
                });
            }
            let record: String = row.get(5).map_err(db)?;
            let entry: String = row.get(6).map_err(db)?;
            if let (Some(i), Some(insight)) = (by_record.get(&record), insights.last_mut()) {
                insight.entries.push(format!("s{i}:{entry}"));
            }
        }
        Ok(GroupHistory { insights, seen })
    }

    fn publish(
        &self,
        run: &str,
        insights: &[NewInsight],
        proposals: &[NewProposal],
        no_change: &[(String, NoChange)],
        seen: &BTreeSet<String>,
    ) -> Result<(), StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let updated = tx
            .execute(
                "UPDATE nocturne_runs SET state=?1 WHERE id=?2 AND status='running'",
                params![to_json(seen)?, run],
            )
            .map_err(db)?;
        if updated != 1 {
            return Err(StoreError::NotFound);
        }
        insert_insights(&tx, run, insights)?;
        insert_proposals(&tx, run, proposals)?;
        for (id, why) in no_change {
            tx.execute(
                "UPDATE nocturne_insights SET no_change=?2 WHERE id=?1",
                params![id, to_json(why)?],
            )
            .map_err(db)?;
        }
        tx.commit().map_err(db)
    }

    fn put_records(&self, records: &[NewRecord]) -> Result<Vec<String>, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let now = now_iso();
        let mut out = Vec::with_capacity(records.len());
        for r in records {
            let withdrawn:bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM nocturne_tombstones WHERE user_id = ?1 AND piece_key = ?2)",
                params![OWNER,r.session_id], |row|row.get(0),
            ).map_err(db)?;
            if withdrawn {
                return Err(StoreError::NotFound);
            }
            tx.execute(
                "DELETE FROM nocturne_pending_triage WHERE piece_key=?1",
                [&r.session_id],
            )
            .map_err(db)?;
            let previous = tx.query_row(
                "SELECT tasks, problems FROM nocturne_records WHERE user_id = ?1 AND session_id = ?2",
                params![OWNER, r.session_id],
                |row|Ok((json_col::<Vec<StoredTask>>(row,0)?,json_col::<Vec<StoredProblem>>(row,1)?)),
            ).optional().map_err(db)?;
            let id: String = tx
                .query_row(
                    "INSERT INTO nocturne_records (id, user_id, session_id, repo, project, day, title, prompts_reviewed, miner_version, tasks, problems, friction, created_at, updated_at, triage, miner_state, entry_id_floor)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14, ?15, ?16)
                     ON CONFLICT (user_id, session_id) DO UPDATE SET repo = excluded.repo, project = excluded.project, day = excluded.day,
                       title = excluded.title, prompts_reviewed = excluded.prompts_reviewed, miner_version = excluded.miner_version,
                       tasks = excluded.tasks, problems = excluded.problems, friction = excluded.friction, updated_at = excluded.updated_at,
                       triage = excluded.triage, miner_state = excluded.miner_state,
                       entry_id_floor = excluded.entry_id_floor
                     RETURNING id",
                    params![
                        new_id(),
                        OWNER,
                        r.session_id,
                        r.repo,
                        r.project,
                        r.day,
                        r.title,
                        r.prompts_reviewed,
                        r.miner_version,
                        to_json(&r.tasks)?,
                        to_json(&r.problems)?,
                        r.friction,
                        now,
                        r.triage.as_ref().map(to_json).transpose()?,
                        r.state.as_ref().map(to_json).transpose()?,
                        to_json(&r.floor)?,
                    ],
                    |row| row.get(0),
                )
                .map_err(db)?;
            if let Some((tasks, problems)) = previous {
                // An id alone is insufficient for older records and direct writes.
                // Prompt attribution may improve without changing the observation.
                let tasks = tasks
                    .iter()
                    .filter(|old| {
                        r.tasks.iter().any(|new| {
                            new.id == old.id
                                && new.did == old.did
                                && new.skill == old.skill
                                && new.steps == old.steps
                        })
                    })
                    .map(|t| &t.id);
                let problems = problems
                    .iter()
                    .filter(|old| {
                        r.problems.iter().any(|new| {
                            new.id == old.id
                                && new.what == old.what
                                && new.quote == old.quote
                                && new.needed == old.needed
                                && new.skill == old.skill
                        })
                    })
                    .map(|p| &p.id);
                let kept = to_json(&tasks.chain(problems).collect::<Vec<_>>())?;
                let dropped = tx
                    .execute(
                        "DELETE FROM nocturne_insight_entries WHERE record_id=?1
                     AND entry_id NOT IN (SELECT value FROM json_each(?2))",
                        params![id, kept],
                    )
                    .map_err(db)?;
                if dropped > 0 {
                    tx.execute(
                        "UPDATE nocturne_insights SET quotes=(
                           SELECT json_group_array(json(q.value)) FROM json_each(nocturne_insights.quotes) q
                           WHERE json_extract(q.value,'$.recordId')<>?1
                              OR json_extract(q.value,'$.entryId') IN (SELECT value FROM json_each(?2))
                         ), no_change=NULL
                         WHERE EXISTS(SELECT 1 FROM json_each(nocturne_insights.quotes) q
                                      WHERE json_extract(q.value,'$.recordId')=?1)",
                        params![id,kept]).map_err(db)?;
                    tx.execute("DELETE FROM nocturne_insights WHERE NOT EXISTS
                        (SELECT 1 FROM nocturne_insight_entries e WHERE e.insight_id=nocturne_insights.id)",[]).map_err(db)?;
                }
            }
            out.push(id);
        }
        tx.commit().map_err(db)?;
        Ok(out)
    }

    fn put_insights(
        &self,
        run_id: &str,
        insights: &[NewInsight],
    ) -> Result<Vec<String>, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let out = insert_insights(&tx, run_id, insights)?;
        tx.commit().map_err(db)?;
        Ok(out)
    }

    fn open_trajectory(&self, run_id: &str, scope_key: &str) -> Result<String, StoreError> {
        let id = new_id();
        self.conn()
            .execute(
                "INSERT INTO nocturne_curator_trajectories (id, run_id, scope_key, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![id, run_id, scope_key, now_iso()],
            )
            .map_err(db)?;
        Ok(id)
    }

    fn add_turn(&self, trajectory_id: &str, turn: &NewTurn) -> Result<(), StoreError> {
        let input = turn.input.as_ref().map(to_json).transpose()?;
        self.conn()
            .execute(
                "INSERT INTO nocturne_curator_turns (id, trajectory_id, ordinal, purpose, input, output, created_at)
                 VALUES (?1, ?2, (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM nocturne_curator_turns WHERE trajectory_id = ?2), ?3, ?4, ?5, ?6)",
                params![new_id(), trajectory_id, turn.purpose, input, to_json(&turn.output)?, now_iso()],
            )
            .map_err(db)?;
        Ok(())
    }

    fn add_host_result(
        &self,
        trajectory_id: &str,
        call_id: &str,
        result: &Value,
    ) -> Result<(), StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let turns: Vec<(String, String, String)> = {
            let mut stmt = tx
                .prepare("SELECT id, output, host_results FROM nocturne_curator_turns WHERE trajectory_id = ?1 ORDER BY ordinal DESC")
                .map_err(db)?;
            stmt.query_map([trajectory_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?
        };
        for (id, output, host_results) in turns {
            let output: Value = from_json(&output)?;
            let call = output["toolCalls"]
                .as_array()
                .and_then(|calls| calls.iter().find(|c| c["id"] == call_id));
            let Some(call) = call else { continue };
            let mut results: Vec<Value> = from_json(&host_results)?;
            results.push(json!({"callId": call_id, "tool": call["name"], "result": result}));
            tx.execute(
                "UPDATE nocturne_curator_turns SET host_results = ?2 WHERE id = ?1",
                params![id, to_json(&results)?],
            )
            .map_err(db)?;
            break;
        }
        tx.commit().map_err(db)
    }

    fn close_trajectory(&self, trajectory_id: &str, outcome: &Value) -> Result<(), StoreError> {
        self.conn()
            .execute(
                "UPDATE nocturne_curator_trajectories SET outcome = ?2 WHERE id = ?1",
                params![trajectory_id, to_json(outcome)?],
            )
            .map_err(db)?;
        Ok(())
    }

    fn put_proposals(
        &self,
        run_id: &str,
        proposals: &[NewProposal],
    ) -> Result<Vec<String>, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let out = insert_proposals(&tx, run_id, proposals)?;
        tx.commit().map_err(db)?;
        Ok(out)
    }

    fn set_no_change(&self, insight_id: &str, no_change: &NoChange) -> Result<(), StoreError> {
        self.conn()
            .execute(
                "UPDATE nocturne_insights SET no_change = ?2 WHERE id = ?1",
                params![insight_id, to_json(no_change)?],
            )
            .map_err(db)?;
        Ok(())
    }

    fn records(&self, page: Page) -> Result<Paged<RecordSummary>, StoreError> {
        let conn = self.conn();
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM nocturne_records", [], |r| r.get(0))
            .map_err(db)?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RECORD_COLUMNS} FROM nocturne_records ORDER BY day DESC, created_at DESC, id LIMIT ?1 OFFSET ?2"
            ))
            .map_err(db)?;
        let rows: Vec<_> = stmt
            .query_map(params![page.limit, page.offset], record_of)
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        let data = rows
            .into_iter()
            .map(|r| record_row(r).map(|r| r.summary))
            .collect::<Result<_, _>>()?;
        Ok(Paged {
            data,
            pagination: Pagination::of(total, page),
        })
    }

    fn record(&self, id: &str) -> Result<Option<Record>, StoreError> {
        let conn = self.conn();
        let Some(row) = get_record(&conn, id)? else {
            return Ok(None);
        };
        // Each entry's newest insight.
        let mut stmt = conn
            .prepare(
                "SELECT e.entry_id, i.id, i.what FROM nocturne_insight_entries e JOIN nocturne_insights i ON i.id = e.insight_id
                 WHERE e.record_id = ?1 ORDER BY i.created_at DESC",
            )
            .map_err(db)?;
        let mut insights: BTreeMap<String, EntryInsight> = BTreeMap::new();
        let found: Vec<(String, String, String)> = stmt
            .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        for (entry, id, what) in found {
            insights.entry(entry).or_insert(EntryInsight { id, what });
        }
        Ok(Some(Record {
            tasks: row
                .tasks
                .into_iter()
                .map(|task| RecordTask {
                    insight: insights.get(&task.id).cloned(),
                    task,
                })
                .collect(),
            problems: row
                .problems
                .into_iter()
                .map(|problem| RecordProblem {
                    insight: insights.get(&problem.id).cloned(),
                    problem,
                })
                .collect(),
            summary: row.summary,
            triage: row.triage,
        }))
    }

    fn delete_record(&self, id: &str) -> Result<bool, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction().map_err(db)?;
        let Some(session) = tx
            .query_row(
                "SELECT session_id FROM nocturne_records WHERE id = ?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(db)?
        else {
            return Ok(false);
        };
        remove_record(&tx, id)?;
        tx.execute(
            "INSERT INTO nocturne_tombstones (user_id, piece_key, reason, direct, created_at) VALUES (?1, ?2, 'deleted', 1, ?3)
             ON CONFLICT (user_id, piece_key) DO UPDATE SET reason = 'deleted', direct = 1",
            params![OWNER, session, now_iso()],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(true)
    }

    fn insights(
        &self,
        run_id: Option<&str>,
        owner: OwnerFilter,
    ) -> Result<Vec<InsightSummary>, StoreError> {
        let conn = self.conn();
        let run_id = match run_id {
            Some(id) => Some(id.to_owned()),
            // The last run that made insights, a finished one first.
            None => conn
                .query_row(
                    "SELECT r.id FROM nocturne_runs r WHERE EXISTS (SELECT 1 FROM nocturne_run_insights i WHERE i.run_id = r.id)
                     ORDER BY CASE r.status WHEN 'done' THEN 1 ELSE 0 END DESC, r.seq DESC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db)?,
        };
        let Some(run_id) = run_id else {
            return Ok(Vec::new());
        };
        let mut stmt = conn
            .prepare(
                "SELECT i.id FROM nocturne_insights i JOIN nocturne_run_insights ri ON ri.insight_id=i.id WHERE ri.run_id=?1 ORDER BY i.created_at,i.id",
            )
            .map_err(db)?;
        let found: Vec<String> = stmt
            .query_map([run_id], |r| r.get(0))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        let mut out = Vec::new();
        for id in found {
            if let Some(summary) = insight_summary(&conn, &id)?
                && owner_keeps(owner, &summary.scope)
            {
                out.push(summary);
            }
        }
        Ok(out)
    }

    fn insight(&self, id: &str) -> Result<Option<InsightDetail>, StoreError> {
        let conn = self.conn();
        let Some(summary) = insight_summary(&conn, id)? else {
            return Ok(None);
        };
        let (quotes, no_change): (String, Option<String>) = conn
            .query_row(
                "SELECT quotes, no_change FROM nocturne_insights WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(db)?;
        let rows = proposal_rows(
            &conn,
            "WHERE p.id IN (SELECT proposal_id FROM nocturne_proposal_insights WHERE insight_id = ?1)",
            &[&id],
        )?;
        Ok(Some(InsightDetail {
            entries: insight_entries(&conn, id)?,
            quotes: from_json(&quotes)?,
            proposals: with_sinks(&conn, rows)?,
            no_change: no_change.as_deref().map(from_json).transpose()?,
            summary,
        }))
    }

    fn proposals(
        &self,
        run_id: Option<&str>,
        owner: OwnerFilter,
    ) -> Result<Vec<Proposal>, StoreError> {
        let conn = self.conn();
        let rows = match run_id {
            Some(id) => proposal_rows(&conn, "WHERE p.run_id = ?1", &[&id])?,
            None => {
                let last_done: Option<i64> = conn
                    .query_row(
                        "SELECT MAX(seq) FROM nocturne_runs WHERE status = 'done'",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(db)?;
                let newest = newest_by_intent(&conn)?;
                proposal_rows(&conn, "", &[])?
                    .into_iter()
                    .filter(|row| match last_done {
                        Some(seq) if row.seq == seq => true,
                        Some(seq) if row.seq > seq => false,
                        _ => row.proposal.label.is_none() && !superseded(row, &newest),
                    })
                    .collect()
            }
        };
        let rows = rows
            .into_iter()
            .filter(|row| owner_keeps(owner, &row.proposal.scope))
            .collect();
        let mut proposals = with_sinks(&conn, rows)?;
        proposals.sort_by(review_order);
        Ok(proposals)
    }

    fn proposal(&self, id: &str) -> Result<Option<ProposalDetail>, StoreError> {
        let conn = self.conn();
        let mut rows = proposal_rows(&conn, "WHERE p.id = ?1", &[&id])?;
        let Some(row) = rows.pop() else {
            return Ok(None);
        };
        let cited: BTreeSet<&str> = row.citations.iter().map(|c| c.piece_key.as_str()).collect();
        let insight_ids: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT i.id, i.what FROM nocturne_proposal_insights pi JOIN nocturne_insights i ON i.id = pi.insight_id
                     WHERE pi.proposal_id = ?1 ORDER BY i.created_at, i.id",
                )
                .map_err(db)?;
            stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?
        };
        let mut insights = Vec::new();
        let mut repos = BTreeSet::new();
        for (insight_id, title) in insight_ids {
            let entries: Vec<Entry> = insight_entries(&conn, &insight_id)?
                .into_iter()
                .filter(|e| cited.contains(e.session_id.as_str()))
                .collect();
            repos.extend(entries.iter().map(|e| e.repo.clone()));
            insights.push(ProposalInsight {
                id: insight_id,
                title,
                entries,
            });
        }
        let people = row
            .citations
            .iter()
            .map(|c| c.user_id.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|user_id| Person {
                name: match user_id == OWNER {
                    true => OWNER_NAME.to_owned(),
                    false => user_id.clone(),
                },
                user_id,
            })
            .collect();
        let proposal = with_sinks(&conn, vec![row])?
            .pop()
            .ok_or(StoreError::NotFound)?;
        Ok(Some(ProposalDetail {
            proposal,
            insights,
            people,
            repos: repos.into_iter().filter(|r| !r.is_empty()).collect(),
        }))
    }

    fn trajectories(&self, run_id: &str) -> Result<Vec<TrajectorySummary>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT t.id, t.scope_key, t.outcome, t.created_at,
                   (SELECT COUNT(*) FROM nocturne_curator_turns u WHERE u.trajectory_id = t.id),
                   (SELECT COALESCE(SUM(json_extract(u.output, '$.usage.inputTokens')), 0) FROM nocturne_curator_turns u WHERE u.trajectory_id = t.id),
                   (SELECT COALESCE(SUM(json_extract(u.output, '$.usage.outputTokens')), 0) FROM nocturne_curator_turns u WHERE u.trajectory_id = t.id)
                 FROM nocturne_curator_trajectories t WHERE t.run_id = ?1 ORDER BY t.created_at, t.id",
            )
            .map_err(db)?;
        stmt.query_map([run_id], |r| {
            Ok(TrajectorySummary {
                id: r.get(0)?,
                scope_key: r.get(1)?,
                outcome: json_col(r, 2)?,
                created_at: r.get(3)?,
                turn_count: r.get(4)?,
                input_tokens: r.get(5)?,
                output_tokens: r.get(6)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    fn trajectory(&self, id: &str) -> Result<Option<Trajectory>, StoreError> {
        let run_id: Option<String> = self
            .conn()
            .query_row(
                "SELECT run_id FROM nocturne_curator_trajectories WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?;
        let Some(run_id) = run_id else {
            return Ok(None);
        };
        let Some(summary) = self.trajectories(&run_id)?.into_iter().find(|t| t.id == id) else {
            return Ok(None);
        };
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT id, ordinal, purpose, input, output, host_results, created_at FROM nocturne_curator_turns
                 WHERE trajectory_id = ?1 ORDER BY ordinal, created_at",
            )
            .map_err(db)?;
        let turns = stmt
            .query_map([id], |r| {
                Ok(TrajectoryTurn {
                    id: r.get(0)?,
                    ordinal: r.get(1)?,
                    purpose: r.get(2)?,
                    input: json_col(r, 3)?,
                    output: json_col(r, 4)?,
                    host_results: json_col(r, 5)?,
                    created_at: r.get(6)?,
                })
            })
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)?;
        Ok(Some(Trajectory {
            summary,
            run_id,
            turns,
        }))
    }

    fn set_label(
        &self,
        target: LabelTarget,
        target_id: &str,
        label: LabelValue,
        feedback: &str,
    ) -> Result<LabelWithTarget, StoreError> {
        let conn = self.conn();
        // What it cites when labeled, and the prompts behind it, as the cloud keeps them.
        let (repo, pieces): (Option<String>, Vec<LabeledPiece>) = match target {
            LabelTarget::Proposal => {
                let row: Option<(Option<String>, String)> = conn
                    .query_row(
                        "SELECT repo, citations FROM nocturne_proposals WHERE id = ?1",
                        [target_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(db)?;
                let (repo, citations) = row.ok_or(StoreError::NotFound)?;
                let citations: Vec<Citation> = from_json(&citations)?;
                let mut stmt = conn
                    .prepare(
                        "SELECT insight_id FROM nocturne_proposal_insights WHERE proposal_id = ?1",
                    )
                    .map_err(db)?;
                let insights: Vec<String> = stmt
                    .query_map([target_id], |r| r.get(0))
                    .map_err(db)?
                    .collect::<Result<_, _>>()
                    .map_err(db)?;
                let prompts = intent_prompts_by_piece(&conn, &insights)?;
                let pieces = citations.into_iter().map(|c| (c.user_id, c.piece_key));
                (repo, labeled_pieces(pieces, &prompts))
            }
            LabelTarget::Insight => {
                insight_summary(&conn, target_id)?.ok_or(StoreError::NotFound)?;
                let entries = insight_entries(&conn, target_id)?;
                // The one repository every entry's record is of, as the cloud's `insightRepo`:
                // a record keeps it canonical, or as its remote when it had none.
                let repos: BTreeSet<&str> = entries.iter().map(|e| e.repo.as_str()).collect();
                let repo = match repos.into_iter().collect::<Vec<_>>().as_slice() {
                    [one] => nocturne_core::canonical_repo(one)
                        .or_else(|| nocturne_core::canonical_repo(&format!("https://{one}")))
                        .map(|r| r.as_str().to_owned()),
                    _ => None,
                };
                let pieces: BTreeSet<String> = entries.into_iter().map(|e| e.session_id).collect();
                let prompts = intent_prompts_by_piece(&conn, &[target_id.to_owned()])?;
                let pieces = pieces.into_iter().map(|p| (OWNER.to_owned(), p));
                (repo, labeled_pieces(pieces, &prompts))
            }
        };
        let value = match label {
            LabelValue::Good => "good",
            LabelValue::Bad => "bad",
        };
        let now = now_iso();
        conn.execute(
            "INSERT INTO nocturne_labels (id, target_type, target_id, label, feedback, user_id, canonical_repo, pieces, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
             ON CONFLICT (target_type, target_id) DO UPDATE SET label = excluded.label, feedback = excluded.feedback,
               user_id = excluded.user_id, canonical_repo = excluded.canonical_repo, pieces = excluded.pieces, updated_at = excluded.updated_at",
            params![new_id(), target.as_str(), target_id, value, feedback, OWNER, repo, to_json(&pieces)?, now],
        )
        .map_err(db)?;
        let label = label_of(&conn, target, target_id)?.ok_or(StoreError::NotFound)?;
        Ok(LabelWithTarget {
            label,
            target_type: target,
            target_id: target_id.to_owned(),
        })
    }

    fn delete_label(&self, target: LabelTarget, target_id: &str) -> Result<bool, StoreError> {
        let n = self
            .conn()
            .execute(
                "DELETE FROM nocturne_labels WHERE target_type = ?1 AND target_id = ?2",
                params![target.as_str(), target_id],
            )
            .map_err(db)?;
        Ok(n > 0)
    }

    fn apply_of(&self, proposal_id: &str) -> Result<Option<Apply>, StoreError> {
        apply_of(&self.conn(), proposal_id)
    }

    fn set_apply(
        &self,
        proposal_id: &str,
        state: ApplyState,
        error: Option<&str>,
    ) -> Result<Apply, StoreError> {
        let conn = self.conn();
        let now = now_iso();
        conn.execute(
            "INSERT INTO nocturne_applies (id, proposal_id, sink, state, error, user_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT (proposal_id) DO UPDATE SET state = excluded.state, error = excluded.error, user_id = excluded.user_id, updated_at = excluded.updated_at",
            params![new_id(), proposal_id, PERSONAL_SINK, state.as_str(), error, OWNER, now],
        )
        .map_err(|e| match e {
            rusqlite::Error::SqliteFailure(f, _)
                if f.code == rusqlite::ErrorCode::ConstraintViolation =>
            {
                StoreError::NotFound
            }
            e => db(e),
        })?;
        apply_of(&conn, proposal_id)?.ok_or(StoreError::NotFound)
    }

    fn clear_apply(&self, proposal_id: &str) -> Result<(), StoreError> {
        self.conn()
            .execute(
                "DELETE FROM nocturne_applies WHERE proposal_id = ?1",
                [proposal_id],
            )
            .map_err(db)?;
        Ok(())
    }

    fn proposal_history(&self) -> Result<super::types::ProposalHistory, StoreError> {
        let conn = self.conn();
        let mut fingerprints = conn
            .prepare(
                "SELECT scope, fingerprint FROM nocturne_proposals WHERE fingerprint IS NOT NULL",
            )
            .map_err(db)?;
        let mut pending = conn
            .prepare(
                "SELECT p.intent_key FROM nocturne_proposals p
             JOIN nocturne_runs r ON p.run_id=r.id
             LEFT JOIN nocturne_labels l ON l.target_type='proposal' AND l.target_id=p.id
             WHERE p.scope='personal' AND p.change_kind='handoff' AND p.intent_key IS NOT NULL
               AND r.status='done' AND l.id IS NULL",
            )
            .map_err(db)?;
        Ok(super::types::ProposalHistory {
            fingerprints: fingerprints
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?,
            pending_handoffs: pending
                .query_map([], |r| r.get(0))
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?,
        })
    }

    fn bad_labels(&self) -> Result<Vec<BadLabel>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT l.target_type, l.target_id, l.feedback, l.canonical_repo, l.pieces, l.updated_at,
                        p.change_kind, p.target, p.scope, p.intent_key, p.fingerprint,
                        (SELECT json_group_array(json_extract(f.value, '$.path'))
                           FROM json_each(coalesce(json_extract(p.body, '$.additional_files'), '[]')) f),
                        i.what
                 FROM nocturne_labels l
                 LEFT JOIN nocturne_proposals p ON l.target_type = 'proposal' AND p.id = l.target_id
                 LEFT JOIN nocturne_insights i ON l.target_type = 'insight' AND i.id = l.target_id
                 WHERE l.label = 'bad'
                 ORDER BY l.updated_at DESC, l.id DESC",
            )
            .map_err(db)?;
        let rows = stmt
            .query_map([], |r| {
                let target_type: String = r.get(0)?;
                Ok((
                    target_type,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    json_col::<Vec<LabeledPiece>>(r, 4)?,
                    r.get::<_, String>(5)?,
                    (
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, Option<String>>(7)?,
                        r.get::<_, Option<String>>(8)?,
                        r.get::<_, Option<String>>(9)?,
                        r.get::<_, Option<String>>(10)?,
                    ),
                    json_col::<Option<Vec<Option<String>>>>(r, 11)?,
                    r.get::<_, Option<String>>(12)?,
                ))
            })
            .map_err(db)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db)?;
        Ok(rows
            .into_iter()
            .filter_map(
                |(
                    kind,
                    target_id,
                    feedback,
                    canonical_repo,
                    pieces,
                    labeled_at,
                    proposal,
                    more,
                    what,
                )| {
                    let target_type = match kind.as_str() {
                        "insight" => LabelTarget::Insight,
                        "proposal" => LabelTarget::Proposal,
                        _ => return None,
                    };
                    let (change_kind, target, scope, intent_key, fingerprint) = proposal;
                    Some(BadLabel {
                        target_type,
                        target_id,
                        feedback,
                        canonical_repo,
                        pieces,
                        labeled_at,
                        change_kind,
                        target,
                        scope,
                        intent_key,
                        fingerprint,
                        additional_targets: more.into_iter().flatten().flatten().collect(),
                        insight_what: what,
                    })
                },
            )
            .collect())
    }

    fn landed(&self) -> Result<Vec<LandedApply>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT p.id, p.change_kind, p.scope, p.repo, json_extract(p.body, '$.to.path'),
                        coalesce(json_extract(p.body, '$.rationale'), ''), a.updated_at
                 FROM nocturne_applies a JOIN nocturne_proposals p ON p.id = a.proposal_id
                 WHERE a.state = 'done'
                 ORDER BY a.updated_at DESC, p.id",
            )
            .map_err(db)?;
        stmt.query_map([], |r| {
            Ok(LandedApply {
                proposal_id: r.get(0)?,
                change_kind: r.get(1)?,
                scope: r.get(2)?,
                repo: r.get(3)?,
                path: r.get(4)?,
                rationale: r.get(5)?,
                applied_at: r.get(6)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    fn settings(&self) -> Result<StoredSettings, StoreError> {
        let defaults = SettingsFields::default();
        let stored = self
            .conn()
            .query_row(
                "SELECT miner_model, grouper_model, curator_model, repos, window_days, sessions_dir, thresholds, updated_at,
                   decision_provider, decision_model, decision_base_url, personal_instructions
                 FROM nocturne_settings WHERE id = 1",
                [],
                |r| {
                    Ok(StoredSettings {
                        fields: SettingsFields {
                            miner_model: r.get(0)?,
                            grouper_model: r.get(1)?,
                            curator_model: r.get(2)?,
                            repos: json_col(r, 3)?,
                            window_days: r.get(4)?,
                            sessions_dir: r.get(5)?,
                            // Thresholds a newer program wrote in another shape keep the
                            // pipeline's own.
                            thresholds: json_col(r, 6).unwrap_or(defaults.thresholds),
                            // A provider a newer program knows and this one does not asks none.
                            decisions: r
                                .get::<_, Option<String>>(8)?
                                .and_then(|p| serde_json::from_value(Value::String(p)).ok())
                                .map(|provider| DecisionChoice {
                                    provider,
                                    model: r.get(9).ok().flatten(),
                                    base_url: r.get(10).ok().flatten(),
                                }),
                            personal_instructions: r.get(11)?,
                        },
                        updated_at: r.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(db)?;
        Ok(stored.unwrap_or(StoredSettings {
            fields: defaults,
            updated_at: None,
        }))
    }

    fn put_settings(&self, f: &SettingsFields) -> Result<StoredSettings, StoreError> {
        self.conn()
            .execute(
                "INSERT INTO nocturne_settings (id, miner_model, grouper_model, curator_model, repos, window_days, sessions_dir, thresholds, updated_at,
                   decision_provider, decision_model, decision_base_url, personal_instructions)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT (id) DO UPDATE SET miner_model = excluded.miner_model, grouper_model = excluded.grouper_model,
                   curator_model = excluded.curator_model, repos = excluded.repos, window_days = excluded.window_days,
                   sessions_dir = excluded.sessions_dir, thresholds = excluded.thresholds, updated_at = excluded.updated_at,
                   decision_provider = excluded.decision_provider, decision_model = excluded.decision_model,
                   decision_base_url = excluded.decision_base_url, personal_instructions = excluded.personal_instructions",
                params![
                    f.miner_model,
                    f.grouper_model,
                    f.curator_model,
                    to_json(&f.repos)?,
                    f.window_days,
                    f.sessions_dir,
                    to_json(&f.thresholds)?,
                    now_iso(),
                    f.decisions.as_ref().map(|d| d.provider.as_str()),
                    f.decisions.as_ref().and_then(|d| d.model.as_deref()),
                    f.decisions.as_ref().and_then(|d| d.base_url.as_deref()),
                    f.personal_instructions,
                ],
            )
            .map_err(db)?;
        self.settings()
    }
}
