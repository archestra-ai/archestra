//! What a run writes to its store as each stage ends: the records after mining, the insights
//! after grouping, each scope's proposals and trajectory as the scope ends. A run cut short keeps
//! what it finished.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::store::types::{
    EntryRef, InsightQuote, MinerState, NewInsight, NewRecord, StoredProblem, StoredTask,
};
use crate::store::{Store, StoreError};
use nocturne_core::decisions::Triage;
use nocturne_core::run::{Base, RunInsight};
use nocturne_core::{MinerCheckpoint, PieceMeta};

/// The store a run writes to, and the run's row in it.
#[derive(Clone)]
pub struct RunStore {
    pub store: Arc<dyn Store>,
    pub run_id: String,
}

/// A run's writes, with the stored ids of what it wrote so far.
pub(crate) struct Writer {
    target: RunStore,
    /// A mined piece's record, by the piece's index in the run.
    records: BTreeMap<usize, String>,
}

/// One mined piece as the writer stores it.
pub(crate) struct MinedRecord<'a> {
    pub index: usize,
    pub key: &'a str,
    pub record: &'a nocturne_core::Record,
    pub remote: &'a str,
    pub canonical: Option<&'a str>,
    pub checkpoint: &'a MinerCheckpoint,
    pub day: String,
    pub meta: &'a PieceMeta,
    pub prompts_reviewed: usize,
    pub triage: Option<&'a Triage>,
    /// The hash of each prompt of the piece, by its position in the session.
    pub prompt_hashes: &'a BTreeMap<u32, String>,
}

fn optional(text: &str) -> Option<String> {
    (!text.trim().is_empty()).then(|| text.to_owned())
}

impl Writer {
    pub fn new(target: RunStore) -> Self {
        Self {
            target,
            records: BTreeMap::new(),
        }
    }

    pub fn store(&self) -> &Arc<dyn Store> {
        &self.target.store
    }

    pub fn run_id(&self) -> &str {
        &self.target.run_id
    }

    pub fn records(&mut self, mined: &[MinedRecord<'_>]) -> Result<(), StoreError> {
        let rows: Vec<NewRecord> = mined
            .iter()
            .map(|m| NewRecord {
                session_id: m.key.to_owned(),
                repo: m.canonical.unwrap_or(m.remote).to_owned(),
                project: nocturne_core::project(m.remote),
                day: m.day.clone(),
                title: m.meta.title.clone(),
                prompts_reviewed: m.prompts_reviewed as i64,
                miner_version: nocturne_core::MINER_VERSION.to_owned(),
                tasks: m
                    .record
                    .tasks
                    .iter()
                    .map(|t| StoredTask {
                        id: t.id.clone(),
                        did: t.did.clone(),
                        skill: optional(&t.skill),
                        steps: t.steps.clone(),
                        prompt_hashes: hashes_of(m.prompt_hashes, &t.prompts),
                    })
                    .collect(),
                problems: m
                    .record
                    .problems
                    .iter()
                    .map(|p| StoredProblem {
                        id: p.id.clone(),
                        what: p.what.clone(),
                        quote: optional(&p.quote),
                        skill: optional(&p.skill),
                        needed: optional(&p.needed),
                        prompt_hashes: hashes_of(m.prompt_hashes, &p.prompts),
                    })
                    .collect(),
                friction: i64::from(m.meta.friction),
                triage: m.triage.cloned(),
                miner_state: MinerState {
                    checkpoint: m.checkpoint.clone(),
                    record: m.record.clone(),
                },
            })
            .collect();
        let ids = self.target.store.put_records(&rows)?;
        for (m, id) in mined.iter().zip(ids) {
            self.records.insert(m.index, id);
        }
        Ok(())
    }

    /// The piece's record goes; with a `reason`, for good.
    pub fn withdraw(&self, piece_key: &str, reason: Option<&str>) -> Result<(), StoreError> {
        self.target.store.withdraw_piece(piece_key, reason)
    }

    /// The stored id of the record of the piece at `index` in the run.
    pub fn record_id(&self, index: usize) -> Option<&str> {
        self.records.get(&index).map(String::as_str)
    }

    /// Stores the insights the Grouper left, by the record entries `base` names: an earlier
    /// insight gets only the entries this run added to it.
    pub fn insights(&self, base: &Base, insights: &[RunInsight]) -> Result<(), StoreError> {
        let rows: Vec<NewInsight> = insights
            .iter()
            .map(|i| NewInsight {
                id: i.id.0.clone(),
                existing: i.existing,
                revised: i.revised,
                what: i.what.clone(),
                kind: name_of(&i.kind),
                description: i.description.clone(),
                quotes: i
                    .quotes
                    .iter()
                    .filter_map(|q| {
                        let at = base.refs.get(&q.entry)?;
                        Some(InsightQuote {
                            record_id: at.record_id.clone(),
                            entry_id: at.entry_id.clone(),
                            text: q.text.clone(),
                        })
                    })
                    .collect(),
                entries: if i.existing { &i.added } else { &i.entries }
                    .iter()
                    .filter_map(|e| base.refs.get(e))
                    .map(|at| EntryRef {
                        record_id: at.record_id.clone(),
                        entry_id: at.entry_id.clone(),
                    })
                    .collect(),
            })
            .collect();
        self.target.store.put_insights(&self.target.run_id, &rows)
    }
}

/// How serde names a unit variant: a stored column's value.
pub(crate) fn name_of(value: &impl serde::Serialize) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(name)) => name,
        other => unreachable!("only a unit variant has a name: {other:?}"),
    }
}

/// The hashes of the prompts at `positions`, sorted; empty unless each is known, so an entry
/// is never compared on part of what it comes from.
pub(crate) fn hashes_of(hashes: &BTreeMap<u32, String>, positions: &[u32]) -> Vec<String> {
    let found: Option<std::collections::BTreeSet<&String>> =
        positions.iter().map(|p| hashes.get(p)).collect();
    found
        .map(|f| f.into_iter().cloned().collect())
        .unwrap_or_default()
}
