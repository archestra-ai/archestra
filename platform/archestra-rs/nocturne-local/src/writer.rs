//! Record and trajectory writes are incremental. The final publication
//! commits insights, proposals, skips and seen keys together. Reserve ids
//! before curation so the trajectory can refer to the future rows.

use std::collections::BTreeMap;
use std::sync::Arc;

use nocturne_core::Audience;
use nocturne_core::fit::Edit;
use nocturne_core::sink::{ChangeKind, Destination};
use serde_json::{Value, json};

use crate::host::Proposal;
use crate::local::OWNER;
use crate::store::types::{
    Citation, EntryRef, InsightQuote, NewInsight, NewProposal, NewRecord, NoChange, StoredProblem,
    StoredTask,
};
use crate::store::{Store, StoreError};
use nocturne_core::decisions::Triage;

/// The store a run writes to, and the run's row in it.
#[derive(Clone)]
pub struct RunStore {
    pub store: Arc<dyn Store>,
    pub run_id: String,
}

/// A run's writes, with the stored ids of what it wrote so far.
pub(crate) struct Writer {
    target: RunStore,
    staged: Vec<NewInsight>,
    /// A mined piece's record, by the piece's index in the run.
    records: BTreeMap<usize, String>,
    /// Grouping handles can collide on short session prefixes. Map the
    /// actual handles assigned for this run back to the storage rows.
    handles: BTreeMap<String, String>,
    /// A cited piece's record, by its key (the session id).
    pieces: BTreeMap<String, String>,
    /// A stored insight's id, by the run's id (`I001`).
    insights: BTreeMap<String, String>,
}

/// One mined piece as the writer stores it.
pub(crate) struct MinedRecord<'a> {
    pub index: usize,
    pub key: &'a str,
    pub checkpoint: &'a nocturne_core::MinerCheckpoint,
    pub record: &'a nocturne_core::Record,
    pub remote: &'a str,
    pub canonical: Option<&'a str>,
    pub day: String,
    pub title: &'a str,
    pub prompts_reviewed: u32,
    pub friction: u32,
    pub triage: Option<&'a Triage>,
    /// The hash of each prompt of the piece, by its position in the session.
    pub prompt_hashes: &'a BTreeMap<u32, String>,
}

/// One insight of the run as the writer stores it: its entries by the run's entry ids.
pub(crate) struct RunInsight<'a> {
    pub existing: Option<&'a str>,
    pub revised: bool,
    pub id: &'a str,
    pub kind: &'a str,
    pub what: &'a str,
    pub description: &'a str,
    pub quotes: &'a [nocturne_core::InsightQuote],
    /// Display handles resolved by the writer on save.
    pub entries: &'a [String],
}

fn optional(text: &str) -> Option<String> {
    (!text.trim().is_empty()).then(|| text.to_owned())
}

/// `s3:p0` as the piece index and the entry's id in its record.
fn split_entry(id: &str) -> Option<(usize, &str)> {
    let (piece, entry) = id.split_once(':')?;
    Some((piece.strip_prefix('s')?.parse().ok()?, entry))
}

impl Writer {
    pub fn new(target: RunStore) -> Self {
        Self {
            target,
            staged: Vec::new(),
            records: BTreeMap::new(),
            handles: BTreeMap::new(),
            pieces: BTreeMap::new(),
            insights: BTreeMap::new(),
        }
    }

    pub fn store(&self) -> &Arc<dyn Store> {
        &self.target.store
    }

    pub fn run_id(&self) -> &str {
        &self.target.run_id
    }

    pub fn reuse(&mut self, index: usize, key: &str, id: &str) {
        self.records.insert(index, id.to_owned());
        self.pieces.insert(key.to_owned(), id.to_owned());
    }

    pub fn history(
        &mut self,
        entries: &BTreeMap<String, (nocturne_core::Entry, usize)>,
    ) -> Result<crate::store::types::GroupHistory, StoreError> {
        let mut history = self.store().group_history(&self.records)?;
        let mut names = BTreeMap::new();
        for (id, (_, i)) in entries {
            let suffix = id.rsplit(':').next().unwrap_or_default();
            let key = format!("s{i}:{suffix}");
            names.insert(key.clone(), id);
            self.handles.insert(id.clone(), key);
        }
        for insight in &mut history.insights {
            for entry in &mut insight.entries {
                *entry = (*names.get(entry).ok_or_else(|| {
                    StoreError::Corrupt("missing evidence for an insight".into())
                })?)
                .clone();
            }
            insight.quotes.retain_mut(|quote| {
                let Some(id) = names.get(&quote.entry) else {
                    return false;
                };
                quote.entry = (*id).clone();
                quote.piece = entries[*id].0.session.clone();
                true
            });
        }
        Ok(history)
    }

    pub fn seen_key(&self, id: &str) -> Option<String> {
        let at = self.entry_ref(id)?;
        Some(format!("{}:{}", at.record_id, at.entry_id))
    }

    pub fn records(&mut self, mined: &[MinedRecord<'_>]) -> Result<(), StoreError> {
        let rows: Vec<NewRecord> = mined
            .iter()
            .map(|m| NewRecord {
                state: Some(crate::store::types::MinerState {
                    checkpoint: m.checkpoint.clone(),
                    positions: m
                        .record
                        .tasks
                        .iter()
                        .map(|e| (e.id.clone(), e.prompts.clone()))
                        .chain(
                            m.record
                                .problems
                                .iter()
                                .map(|e| (e.id.clone(), e.prompts.clone())),
                        )
                        .collect(),
                }),
                floor: m.record.next_ids,
                session_id: m.key.to_owned(),
                repo: m.canonical.unwrap_or(m.remote).to_owned(),
                project: nocturne_core::project(m.remote),
                day: m.day.clone(),
                title: m.title.to_owned(),
                prompts_reviewed: i64::from(m.prompts_reviewed),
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
                friction: i64::from(m.friction),
                triage: m.triage.cloned(),
            })
            .collect();
        let ids = self.target.store.put_records(&rows)?;
        for (m, id) in mined.iter().zip(ids) {
            self.records.insert(m.index, id.clone());
            self.pieces.insert(m.key.to_owned(), id);
        }
        Ok(())
    }

    pub fn withdraw_private(&self, piece_key: &str) -> Result<(), StoreError> {
        self.target.store.withdraw_piece(piece_key, "skipped")
    }

    fn entry_ref(&self, id: &str) -> Option<EntryRef> {
        let (piece, entry) = split_entry(self.handles.get(id)?)?;
        Some(EntryRef {
            record_id: self.records.get(&piece)?.clone(),
            entry_id: entry.to_owned(),
        })
    }

    pub fn stage_insights(&mut self, insights: &[RunInsight<'_>]) {
        self.staged = insights
            .iter()
            .map(|i| NewInsight {
                existing: Some(
                    i.existing
                        .map(str::to_owned)
                        .unwrap_or_else(crate::store::new_id),
                ),
                revised: i.revised,
                what: i.what.to_owned(),
                kind: i.kind.to_owned(),
                description: i.description.to_owned(),
                quotes: i
                    .quotes
                    .iter()
                    .filter_map(|q| {
                        let at = self.entry_ref(&q.entry)?;
                        Some(InsightQuote {
                            record_id: at.record_id,
                            entry_id: at.entry_id,
                            text: q.text.clone(),
                        })
                    })
                    .collect(),
                entries: i.entries.iter().filter_map(|e| self.entry_ref(e)).collect(),
            })
            .collect();
        for (insight, row) in insights.iter().zip(&self.staged) {
            if let Some(id) = &row.existing {
                self.insights.insert(insight.id.to_owned(), id.clone());
            }
        }
    }

    /// The stored id of a run's insight, or the run's id when it was not stored.
    pub fn insight_id(&self, run_id: &str) -> String {
        self.insights
            .get(run_id)
            .cloned()
            .unwrap_or_else(|| run_id.to_owned())
    }

    pub fn publish<'a>(
        &self,
        proposals: impl Iterator<Item = &'a Proposal>,
        why: BTreeMap<&str, NoChange>,
        seen: &std::collections::BTreeSet<String>,
    ) -> Result<(), StoreError> {
        let proposals: Vec<_> = proposals.map(|p| self.proposal(p)).collect();
        let no_change: Vec<_> = why
            .into_iter()
            .filter_map(|(id, reason)| Some((self.insights.get(id)?.clone(), reason)))
            .collect();
        self.target.store.publish(
            &self.target.run_id,
            &self.staged,
            &proposals,
            &no_change,
            seen,
        )
    }

    fn proposal(&self, p: &Proposal) -> NewProposal {
        let r = &p.routed;
        NewProposal {
            change_kind: change_name(r.change).to_owned(),
            scope: audience_name(r.audience).to_owned(),
            repo: r.canonical_repo.as_ref().map(|c| c.as_str().to_owned()),
            target: r.destination.target(),
            body: body_of(p),
            sessions_n: i64::try_from(r.support.supporting).unwrap_or(i64::MAX),
            sessions_m: i64::try_from(r.support.eligible).unwrap_or(i64::MAX),
            citations: r
                .citations
                .iter()
                .map(|c| Citation {
                    piece_key: c.piece_key.0.clone(),
                    user_id: c.owner.0.clone(),
                    canonical_repo: c.canonical_repo.as_ref().map(|r| r.as_str().to_owned()),
                    day: c.day.to_string(),
                    record_id: self.pieces.get(&c.piece_key.0).cloned(),
                })
                .collect(),
            fingerprint: r.fingerprint.0.clone(),
            intent_key: r.intent_key.0.clone(),
            insight_ids: r
                .insight_ids
                .iter()
                .filter_map(|i| self.insights.get(&i.0).cloned())
                .collect(),
        }
    }
}

/// The scope key a trajectory is stored under: `repo:<host/owner/repo>` or `personal:<owner>`.
pub(crate) fn scope_key(repo: Option<&nocturne_core::CanonicalRepo>) -> String {
    repo.map_or_else(
        || format!("personal:{OWNER}"),
        |r| format!("repo:{}", r.as_str()),
    )
}

pub(crate) fn change_name(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Rule => "rule",
        ChangeKind::SkillEdit => "skill_edit",
        ChangeKind::NewSkill => "new_skill",
        ChangeKind::Setup => "setup",
        ChangeKind::Handoff => "handoff",
    }
}

pub(crate) fn audience_name(audience: Audience) -> &'static str {
    match audience {
        Audience::Personal => "personal",
        Audience::Team => "team",
    }
}

/// The file a destination is; none for a handoff's scope.
fn path_of(destination: &Destination) -> Option<String> {
    match destination {
        Destination::Repo { path, .. } => Some(path.as_str().to_owned()),
        Destination::Personal { path, .. } => Some(path.as_str().to_owned()),
        Destination::RepoScope { .. } | Destination::PersonalScope { .. } => None,
    }
}

fn edit_of(edit: &Edit) -> Value {
    match edit {
        Edit::Append { text } => json!({"old": "", "new": text}),
        Edit::Replace { anchor, with } => json!({"old": anchor, "new": with}),
    }
}

/// `NocturneProposalBodySchema`, as the cloud's publish step writes it.
fn body_of(p: &Proposal) -> Value {
    let r = &p.routed;
    let mut body = json!({
        "rationale": r.rationale,
        "to": {
            "scope": audience_name(r.audience),
            "path": path_of(&r.destination),
            "destination": r.destination.to_string(),
        },
        "edits": r.edits.iter().map(edit_of).collect::<Vec<_>>(),
        "additional_files": r.additional_files.iter().map(|f| json!({
            "path": f.destination.target(),
            "destination": f.destination.to_string(),
            "edits": f.edits.iter().map(edit_of).collect::<Vec<_>>(),
            "fit": f.fit,
        })).collect::<Vec<_>>(),
        "grounding": r.grounding,
        "weight": r.weight.value(),
        "budget_tokens": r.budget_tokens.0,
        "fit": r.fit,
        "handoff": r.handoff,
        "new_skill": (r.change == ChangeKind::NewSkill).then(|| json!({
            "name": r.skill,
            "references": r.references,
        })),
    });
    if let (Some(score), Value::Object(body)) = (&p.decision_score, &mut body) {
        body.insert("decision_score".into(), json!(score));
    }
    body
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_id_names_its_piece_and_its_id_in_the_record() {
        assert_eq!(split_entry("s12:p3"), Some((12, "p3")));
        for bad in ["12:p3", "s:p3", "sx:p3", "p3"] {
            assert_eq!(split_entry(bad), None, "{bad}");
        }
    }
}
