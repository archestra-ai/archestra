//! One run of the pipeline as a state machine: `advance` takes what the host just did (an
//! `Event`) and gives what it does next (`Command`s). The machine reads no clock, database or
//! model: a host (the backend's job, the local run) does those and nothing else.
//!
//! `Run` is what a host may save between events and resume from; `Memo` is what one attempt
//! keeps besides it and a resumed run builds again.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::corpus::Day;
use crate::evidence::{InsightKind, InsightQuote};
use crate::grouper::{
    ConsolidateInsight, ConsolidateMerge, GrouperLaneOutput, InsightKey, LaneInsight, QUOTES_MAX,
    consolidate_call, merge, parse_consolidate_answer,
};
use crate::lanes::{
    EmbeddingRequest, Embeddings, InsightFacts, ItemVector, LaneError, LanePlan, LaneRepo,
    LanesInput, LanesOutcome, plan_lanes,
};
use crate::miner::{Problem, Record, Task};
use crate::partition::{InsightId, LaneId, PartitionError, PoolId};
use crate::{
    Call, CanonicalRepo, Entry, EntryOrigin, GrouperLaneInput, GrouperState, NocturneError,
    Thresholds, sha256_hex,
};

/// The version of `Run`'s JSON: a host fails a run saved by another one.
pub const STATE_VERSION: u32 = 8;

/// What a run says when an item does not fit one Grouper call on its own.
pub const LANE_TOO_LARGE_MESSAGE: &str = "Nocturne could not group this run: one insight or session entry is too long to fit in a single grouping request.";

/// A record entry the run read: its record, its id there, and its content hash.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EntryRef {
    pub record_id: String,
    pub entry_id: String,
    pub content_hash: String,
}

impl EntryRef {
    fn link(&self) -> String {
        link_key(&self.record_id, &self.entry_id)
    }

    /// The key a finished run keeps of an entry it went through.
    pub fn seen_key(&self) -> String {
        format!("{}:{}", self.link(), self.content_hash)
    }
}

fn link_key(record: &str, entry: &str) -> String {
    format!("{record}:{entry}")
}

/// An entry of the run, with the prompts it comes from: the host's, the core never reads them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RunEntry {
    #[serde(flatten)]
    pub entry: Entry,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompt_hashes: Vec<String>,
}

/// An active insight of an earlier run, by the run's entry ids.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct StoredInsight {
    pub what: String,
    pub kind: InsightKind,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    pub entries: Vec<String>,
}

/// An insight the Curator reads.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RunInsight {
    pub id: InsightId,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    pub entries: Vec<String>,
    pub existing: bool,
    /// Entries this run put in it: all an earlier insight gets stored.
    pub added: Vec<String>,
    /// This run rewrote its description and quotes.
    pub revised: bool,
}

/// One lane of the Grouper: its `GrouperState` JSON, then its output.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum LaneProgress {
    State(String),
    Output(GrouperLaneOutput),
}

/// What every stage after the Miner's keeps.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Base {
    pub version: u32,
    /// The evidence version of each record the run read.
    pub evidence: IndexMap<String, String>,
    /// The run's entry ids, each with the record entry it is.
    pub refs: IndexMap<String, EntryRef>,
    pub entries: Vec<RunEntry>,
    /// The entries of the records of the run's sessions: what it goes through.
    pub sampled: Vec<String>,
    /// What the run's stages could not do, for the finished run to show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notices: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "stage", rename_all = "lowercase")]
pub enum Run {
    Grouper {
        #[serde(flatten)]
        base: Base,
        insights: IndexMap<InsightId, StoredInsight>,
        plan: LanePlan,
        lanes: IndexMap<LaneId, LaneProgress>,
    },
    Curator {
        #[serde(flatten)]
        base: Base,
        insights: Vec<RunInsight>,
        /// The Curator's progress and the review scores: the host's, until the core reads them.
        #[serde(flatten)]
        rest: serde_json::Map<String, serde_json::Value>,
    },
}

/// What a run reads once: the same on every attempt.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[cfg_attr(feature = "ts", ts(rename = "RunSession"))]
pub struct Session {
    pub run_id: String,
    /// The UTC day the run started: windows end on it.
    pub now: String,
    pub thresholds: Thresholds,
}

/// A stored record, as a host reads it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RecordRow {
    pub id: String,
    pub user_id: String,
    pub session_id: String,
    pub repo: String,
    pub day: String,
    pub tasks: Vec<EntryRow>,
    pub problems: Vec<EntryRow>,
    /// The host's version of the record as evidence: it changes when the record does.
    pub version: String,
}

/// A stored task or problem: a task has `did` and `steps`, a problem the rest.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub struct EntryRow {
    pub id: String,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub did: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub steps: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub what: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub quote: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub needed: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub skill: Option<String>,
    pub content_hash: String,
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub prompt_hashes: Option<Vec<String>>,
}

/// A stored insight, as a host reads it: its entries and quotes by record entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightRow {
    pub id: InsightId,
    pub what: String,
    pub kind: InsightKind,
    pub description: String,
    pub quotes: Vec<QuoteRow>,
    pub entries: Vec<LinkRow>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkRow {
    pub record_id: String,
    pub entry_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct QuoteRow {
    pub record_id: String,
    pub entry_id: String,
    pub text: String,
}

/// Where and when a record that is still evidence is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub id: String,
    pub canonical_repo: Option<CanonicalRepo>,
    pub day: String,
}

/// What the host just did.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", ts(rename = "RunEvent"))]
pub enum Event {
    /// The records are mined. `stored` is every insight, the oldest first; `sampled` the records
    /// of the run's sessions; `places` those of the insights' records; `seen` what the last
    /// finished run kept.
    Start {
        session: Session,
        stored: Vec<InsightRow>,
        sampled: Vec<RecordRow>,
        places: Vec<Place>,
        seen: Vec<String>,
        notices: Vec<String>,
    },
    /// `Command::Embed` is done: the items the model gave a vector, none without an embedding
    /// model, in the order their values are packed end to end in `values`.
    Embedded {
        items: Vec<EmbeddedItem>,
        /// Never in JSON: a run's vectors as JSON numbers outgrow the longest string a JS host
        /// builds, so a host binding passes them beside it.
        #[serde(skip)]
        #[cfg_attr(feature = "ts", ts(skip))]
        values: Vec<f32>,
    },
    /// `Command::Load` is done.
    Loaded { records: Vec<RecordRow> },
    /// The host took up a saved run.
    Resume { session: Session },
    /// The model's answer to `Command::Ask`.
    Answered {
        call: String,
        text: String,
        #[cfg_attr(feature = "ts", ts(optional))]
        finish_reason: Option<String>,
    },
    /// The model gave no answer to `Command::Ask`.
    AskFailed { call: String, message: String },
}

/// One item's vector in the packed values: the next `len` of them.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EmbeddedItem {
    pub id: PoolId,
    pub len: u32,
}

/// Why a call is asked once more.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Again {
    /// The answer hit the output token limit.
    Length,
    /// The answer held no JSON object.
    NoJson,
}

/// An item to embed, with the record its text comes from: an insight's is the run's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EmbedItem {
    pub id: PoolId,
    pub text: String,
    pub record: Option<String>,
}

/// What the host does next, in order. Asks may run side by side; an ask the answer to another
/// one gives runs in that one's place.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", ts(rename = "RunCommand"))]
pub enum Command {
    /// Embed the texts, then `Event::Embedded`.
    Embed { items: Vec<EmbedItem> },
    /// Read the records, then `Event::Loaded`.
    Load { records: Vec<String> },
    /// Ask the Grouper's model, then `Event::Answered` or `Event::AskFailed`.
    Ask {
        call: Call,
        #[cfg_attr(feature = "ts", ts(optional))]
        again: Option<Again>,
    },
    /// Save the run as it is now.
    Checkpoint,
    /// The run failed.
    Fail { message: String },
}

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error(transparent)]
    Lanes(#[from] LaneError),
    #[error(transparent)]
    Core(#[from] NocturneError),
    #[error("{0}")]
    Invalid(String),
}

/// What one attempt keeps besides the run: lost with the attempt, built again by the next.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Memo {
    session: Session,
    prep: Option<Prep>,
    /// The lane of each call that is asked.
    asked: BTreeMap<String, LaneId>,
    /// Each call asked once more, with why.
    retried: BTreeMap<String, Again>,
    consolidation: Option<Consolidation>,
}

/// The run before its first checkpoint.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Prep {
    base: Base,
    sampled_records: BTreeSet<String>,
    stored: Vec<InsightRow>,
    located: Vec<InsightFacts>,
    unseen: Vec<String>,
    earlier: Vec<String>,
    plan: Option<LanePlan>,
}

/// The insights the lanes left, while the calls that fold duplicates are out.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Consolidation {
    insights: IndexMap<InsightId, RunInsight>,
    tasks: Vec<(String, Vec<ConsolidateInsight>)>,
    merges: BTreeMap<String, Vec<ConsolidateMerge>>,
}

pub struct Step {
    pub run: Option<Run>,
    pub memo: Memo,
    pub commands: Vec<Command>,
}

/// The run and the attempt's memo after `event`, and what the host does next.
pub fn advance(run: Option<Run>, memo: Memo, event: Event) -> Result<Step, RunError> {
    let mut machine = Machine {
        run,
        memo,
        commands: Vec::new(),
    };
    match event {
        Event::Start {
            session,
            stored,
            sampled,
            places,
            seen,
            notices,
        } => {
            machine.memo = Memo {
                session,
                ..Memo::default()
            };
            machine.start(stored, sampled, places, seen, notices)?;
        }
        Event::Embedded { items, values } => {
            let mut rest = values.as_slice();
            let mut vectors = Vec::new();
            for EmbeddedItem { id, len } in items {
                let (vector, tail) = rest
                    .split_at_checked(len as usize)
                    .ok_or_else(|| invalid("the packed vectors are shorter than their items"))?;
                rest = tail;
                vectors.push(ItemVector {
                    id,
                    vector: Some(vector.iter().copied().map(f64::from).collect()),
                });
            }
            if !rest.is_empty() {
                return Err(invalid("the packed vectors are longer than their items"));
            }
            machine.plan(Embeddings::Final(vectors))?;
        }
        Event::Loaded { records } => machine.loaded(&records)?,
        Event::Resume { session } => {
            machine.memo = Memo {
                session,
                ..Memo::default()
            };
            machine.lanes()?;
        }
        Event::Answered {
            call,
            text,
            finish_reason,
        } => machine.answered(&call, &text, finish_reason.as_deref() == Some("length"))?,
        Event::AskFailed { call, message } => {
            machine.fail(format!("The model call {call} failed: {message}"));
        }
    }
    machine
        .commands
        .dedup_by(|a, b| *a == Command::Checkpoint && a == b);
    Ok(Step {
        run: machine.run,
        memo: machine.memo,
        commands: machine.commands,
    })
}

struct Machine {
    run: Option<Run>,
    memo: Memo,
    commands: Vec<Command>,
}

fn invalid(what: impl std::fmt::Display) -> RunError {
    RunError::Invalid(what.to_string())
}

fn not_preparing() -> RunError {
    invalid("the run is not being prepared")
}

impl Base {
    /// Adds the entries of `records`, the tasks of each before its problems.
    fn add(&mut self, records: &[RecordRow], sampled: &BTreeSet<String>) {
        for record in records {
            self.evidence
                .insert(record.id.clone(), record.version.clone());
            let text = |field: &Option<String>| field.clone().unwrap_or_default();
            let made = Record {
                tasks: record
                    .tasks
                    .iter()
                    .map(|row| Task {
                        id: row.id.clone(),
                        did: text(&row.did),
                        skill: text(&row.skill),
                        steps: text(&row.steps),
                        ..Task::default()
                    })
                    .collect(),
                problems: record
                    .problems
                    .iter()
                    .map(|row| Problem {
                        id: row.id.clone(),
                        what: text(&row.what),
                        quote: text(&row.quote),
                        skill: text(&row.skill),
                        needed: text(&row.needed),
                        ..Problem::default()
                    })
                    .collect(),
                ..Record::default()
            }
            .entries(&EntryOrigin {
                session: record.session_id.clone(),
                day: record.day.clone(),
                repo: record.repo.clone(),
                canonical_repo: None,
                person: record.user_id.clone(),
            });
            for (entry, row) in made
                .into_iter()
                .zip(record.tasks.iter().chain(&record.problems))
            {
                // `<first 8 characters of the session>:<id>`; two sessions that start alike
                // get a number.
                let head = entry.id.split(':').next().unwrap_or_default().to_owned();
                let mut id = entry.id.clone();
                let mut n = 2;
                while self.refs.contains_key(&id) {
                    id = format!("{head}~{n}:{}", row.id);
                    n += 1;
                }
                self.refs.insert(
                    id.clone(),
                    EntryRef {
                        record_id: record.id.clone(),
                        entry_id: row.id.clone(),
                        // A host that keeps no hash of its own gets the entry's.
                        content_hash: match row.content_hash.as_str() {
                            "" => entry.content_hash.0.clone(),
                            kept => kept.to_owned(),
                        },
                    },
                );
                if sampled.contains(&record.id) {
                    self.sampled.push(id.clone());
                }
                self.entries.push(RunEntry {
                    entry: Entry { id, ..entry },
                    prompt_hashes: row.prompt_hashes.clone().unwrap_or_default(),
                });
            }
        }
    }

    /// What a finished run keeps of the entries runs went through so far: `prior`, and the
    /// run's own whose record still `stands`.
    pub fn seen(&self, prior: Vec<String>, stands: impl Fn(&str) -> bool) -> Vec<String> {
        let mut seen = prior;
        let mut known: BTreeSet<String> = seen.iter().cloned().collect();
        for entry in self.sampled.iter().filter_map(|id| self.refs.get(id)) {
            if stands(&entry.record_id) && known.insert(entry.seen_key()) {
                seen.push(entry.seen_key());
            }
        }
        seen
    }

    fn by_id(&self) -> HashMap<&str, &Entry> {
        self.entries
            .iter()
            .map(|e| (e.entry.id.as_str(), &e.entry))
            .collect()
    }
}

/// The stored insights with a record left, each with where and when its records are: its one
/// canonical repository, or none, and its newest day.
fn locate(stored: &[InsightRow], places: &[Place]) -> Result<Vec<InsightFacts>, RunError> {
    let places: HashMap<&str, &Place> = places.iter().map(|p| (p.id.as_str(), p)).collect();
    let mut located = Vec::new();
    for insight in stored {
        let of: Vec<&Place> = insight
            .entries
            .iter()
            .filter_map(|link| places.get(link.record_id.as_str()).copied())
            .collect();
        let Some(newest) = of.iter().map(|place| &place.day).max() else {
            continue;
        };
        let repos: BTreeSet<&Option<CanonicalRepo>> =
            of.iter().map(|place| &place.canonical_repo).collect();
        located.push(InsightFacts {
            id: insight.id.clone(),
            canonical_repo: match repos.len() {
                1 => repos.into_iter().next().cloned().flatten(),
                _ => None,
            },
            newest_day: Day::try_from(newest.clone()).map_err(invalid)?,
            kind: insight.kind,
            what: insight.what.clone(),
            description: insight.description.clone(),
            entries: insight.entries.len() as u32,
        });
    }
    Ok(located)
}

/// The id a new insight gets: the same on every attempt of the run.
fn new_insight_id(run_id: &str, lane: &LaneId, n: u32) -> InsightId {
    let hex = sha256_hex(format!("{run_id}:{}:{n}", lane.0).as_bytes());
    InsightId(format!(
        "{}-{}-4{}-8{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    ))
}

impl Machine {
    fn fail(&mut self, message: String) {
        self.commands.push(Command::Fail { message });
    }

    fn start(
        &mut self,
        stored: Vec<InsightRow>,
        sampled: Vec<RecordRow>,
        places: Vec<Place>,
        seen: Vec<String>,
        notices: Vec<String>,
    ) -> Result<(), RunError> {
        let sampled_records: BTreeSet<String> = sampled.iter().map(|r| r.id.clone()).collect();
        let mut base = Base {
            version: STATE_VERSION,
            evidence: IndexMap::new(),
            refs: IndexMap::new(),
            entries: Vec::new(),
            sampled: Vec::new(),
            notices: (!notices.is_empty()).then_some(notices),
        };
        base.add(&sampled, &sampled_records);
        // The lanes are planned from where and when each insight's records are, before any
        // record but the sampled ones is read: the records of an insight the window archives
        // are never read in full.
        let located = locate(&stored, &places)?;
        let grouped: BTreeSet<String> = stored
            .iter()
            .flat_map(|insight| &insight.entries)
            .map(|link| link_key(&link.record_id, &link.entry_id))
            .collect();
        let seen: BTreeSet<String> = seen.into_iter().collect();
        // The run's entries in no insight, split once: those no run went through yet, and
        // those an earlier one did.
        let (mut unseen, mut earlier) = (Vec::new(), Vec::new());
        for id in &base.sampled {
            let entry = &base.refs[id];
            if grouped.contains(&entry.link()) {
                continue;
            }
            if seen.contains(&entry.seen_key()) {
                earlier.push(id.clone());
            } else {
                unseen.push(id.clone());
            }
        }
        self.memo.prep = Some(Prep {
            base,
            sampled_records,
            stored,
            located,
            unseen,
            earlier,
            plan: None,
        });
        self.plan(Embeddings::Pending)
    }

    /// The lane plan. The first pass needs no vectors; only when a repository's pool does not
    /// fit one Grouper call are its items embedded and planned once more.
    fn plan(&mut self, embeddings: Embeddings) -> Result<(), RunError> {
        let now = Day::try_from(self.memo.session.now.clone()).map_err(invalid)?;
        let mut prep = self.memo.prep.take().ok_or_else(not_preparing)?;
        let first = embeddings == Embeddings::Pending;
        let outcome = {
            let by_id = prep.base.by_id();
            let entries =
                |ids: &[String]| ids.iter().map(|id| by_id[id.as_str()].clone()).collect();
            plan_lanes(LanesInput {
                unseen: entries(&prep.unseen),
                earlier: entries(&prep.earlier),
                insights: prep.located.clone(),
                now,
                embeddings,
                config: Default::default(),
            })
        };
        match outcome {
            Err(LaneError::Partition {
                source: PartitionError::Oversized(_),
                ..
            }) => self.fail(LANE_TOO_LARGE_MESSAGE.to_owned()),
            Err(error) => return Err(error.into()),
            Ok(LanesOutcome::EmbeddingsRequired(_)) if !first => {
                return Err(invalid("The final lane plan asked for embeddings again"));
            }
            Ok(LanesOutcome::EmbeddingsRequired(requests)) => {
                let items = requests
                    .into_iter()
                    .map(|EmbeddingRequest { id, text }| EmbedItem {
                        record: match &id {
                            PoolId::Insight(_) => None,
                            PoolId::Unseen(key) | PoolId::Earlier(key) => {
                                Some(prep.base.refs[&key.0].record_id.clone())
                            }
                        },
                        id,
                        text,
                    })
                    .collect();
                self.commands.push(Command::Embed { items });
                self.memo.prep = Some(prep);
            }
            Ok(LanesOutcome::Plan(plan)) => {
                let members = prep.members(&plan);
                prep.plan = Some(plan);
                self.memo.prep = Some(prep);
                if members.is_empty() {
                    self.loaded(&[])?;
                } else {
                    self.commands.push(Command::Load { records: members });
                }
            }
        }
        Ok(())
    }

    /// The run's first state: the active insights by the run's entry ids, and each lane's
    /// core state with its own insights, earlier and unseen entries.
    fn loaded(&mut self, records: &[RecordRow]) -> Result<(), RunError> {
        let thresholds = self.memo.session.thresholds;
        let mut prep = self.memo.prep.take().ok_or_else(not_preparing)?;
        let plan = prep
            .plan
            .take()
            .ok_or_else(|| invalid("the run has no lane plan"))?;
        prep.base.add(records, &prep.sampled_records);
        let base = prep.base;
        let by_id = base.by_id();
        let by_link: HashMap<String, &str> = base
            .refs
            .iter()
            .map(|(id, entry)| (entry.link(), id.as_str()))
            .collect();
        let id_of = |record: &str, entry: &str| by_link.get(&link_key(record, entry)).copied();
        let archived: BTreeSet<&InsightId> = plan.archived.iter().collect();
        let located: BTreeSet<&InsightId> = prep.located.iter().map(|facts| &facts.id).collect();
        let mut insights = IndexMap::new();
        for row in &prep.stored {
            if !located.contains(&row.id) || archived.contains(&row.id) {
                continue;
            }
            insights.insert(
                row.id.clone(),
                StoredInsight {
                    what: row.what.clone(),
                    kind: row.kind,
                    description: row.description.clone(),
                    // A quote of an entry the run did not read is left out.
                    quotes: row
                        .quotes
                        .iter()
                        .filter_map(|quote| {
                            let entry = by_id.get(id_of(&quote.record_id, &quote.entry_id)?)?;
                            Some(InsightQuote {
                                entry: entry.id.clone(),
                                piece: entry.session.clone(),
                                text: quote.text.clone(),
                            })
                        })
                        .collect(),
                    entries: row
                        .entries
                        .iter()
                        .filter_map(|link| id_of(&link.record_id, &link.entry_id))
                        .map(str::to_owned)
                        .collect(),
                },
            );
        }
        let entries_of = |ids: &mut dyn Iterator<Item = &str>| -> Vec<Entry> {
            ids.filter_map(|id| by_id.get(id).copied().cloned())
                .collect()
        };
        let mut lanes = IndexMap::new();
        for lane in &plan.lanes {
            let shown = |ids: &[InsightId]| -> Result<Vec<LaneInsight>, RunError> {
                ids.iter()
                    .map(|id| {
                        let StoredInsight {
                            what,
                            kind,
                            description,
                            quotes,
                            entries,
                        } = insights
                            .get(id)
                            .cloned()
                            .ok_or_else(|| invalid(format!("lane insight {id:?} is not active")))?;
                        Ok(LaneInsight {
                            id: id.clone(),
                            kind,
                            what,
                            description,
                            quotes,
                            entries,
                        })
                    })
                    .collect()
            };
            let (own, secondary) = (shown(&lane.insights)?, shown(&lane.secondary_insights)?);
            let mut members: Vec<&str> = Vec::new();
            for id in own.iter().chain(&secondary).flat_map(|i| &i.entries) {
                if !members.contains(&id.as_str()) {
                    members.push(id);
                }
            }
            let state = GrouperState::new(GrouperLaneInput {
                lane: lane.id.clone(),
                members: entries_of(&mut members.into_iter()),
                insights: own,
                secondary_insights: secondary,
                earlier: entries_of(&mut lane.earlier.iter().map(|key| key.0.as_str())),
                unseen: entries_of(&mut lane.unseen.iter().map(|key| key.0.as_str())),
                thresholds,
            });
            lanes.insert(
                lane.id.clone(),
                LaneProgress::State(serde_json::to_string(&state).map_err(invalid)?),
            );
        }
        self.run = Some(Run::Grouper {
            base,
            insights,
            plan,
            lanes,
        });
        self.commands.push(Command::Checkpoint);
        self.lanes()
    }

    /// Asks each lane that waits for its call, by lane id; when none does, the lanes'
    /// reconciliation.
    fn lanes(&mut self) -> Result<(), RunError> {
        let Some(Run::Grouper { lanes, .. }) = &self.run else {
            return Ok(());
        };
        let mut ids: Vec<LaneId> = lanes.keys().cloned().collect();
        ids.sort();
        let mut finished = false;
        for id in &ids {
            finished |= self.step(id)?;
        }
        if finished {
            self.commands.push(Command::Checkpoint);
        }
        self.reconcile()
    }

    /// Asks the lane's next call, or keeps its output when it has none left: true then.
    fn step(&mut self, id: &LaneId) -> Result<bool, RunError> {
        let Some(Run::Grouper { lanes, .. }) = &mut self.run else {
            return Ok(false);
        };
        let LaneProgress::State(json) = &lanes[id] else {
            return Ok(false);
        };
        let state: GrouperState = serde_json::from_str(json).map_err(invalid)?;
        match state.next_call() {
            Some(call) => {
                self.memo.asked.insert(call.id.clone(), id.clone());
                self.commands.push(Command::Ask { call, again: None });
                Ok(false)
            }
            None => {
                lanes[id] = LaneProgress::Output(state.finish()?);
                Ok(true)
            }
        }
    }

    /// The answer applied; or, with the call to ask once more: an answer cut at the output
    /// token limit, or with no JSON object, is asked again once, and a second one fails the
    /// run.
    fn settle<T>(
        &mut self,
        call: &Call,
        cut: bool,
        apply: impl FnOnce() -> Result<T, NocturneError>,
    ) -> Option<T> {
        let id = &call.id;
        let before = self.memo.retried.get(id).copied();
        let failure = match (cut, before) {
            (true, None) => Err(Again::Length),
            (true, Some(Again::Length)) => Ok(format!(
                "The model answered {id} twice hitting the output token limit"
            )),
            (true, Some(Again::NoJson)) => Ok(format!(
                "The model answer to {id} failed twice (first with no JSON object, then hitting the output token limit)"
            )),
            (false, _) => match (apply(), before) {
                (Ok(applied), _) => return Some(applied),
                (Err(NocturneError::NoJson(_)), None) => Err(Again::NoJson),
                (Err(NocturneError::NoJson(_)), Some(Again::NoJson)) => {
                    Ok(format!("The model answered {id} twice with no JSON object"))
                }
                (Err(NocturneError::NoJson(_)), Some(Again::Length)) => Ok(format!(
                    "The model answer to {id} failed twice (first hitting the output token limit, then with no JSON object)"
                )),
                (Err(error), _) => Ok(format!(
                    "The nocturne core could not apply the answer to {id} ({})",
                    error.code()
                )),
            },
        };
        match failure {
            Ok(message) => self.fail(message),
            Err(again) => {
                self.memo.retried.insert(id.clone(), again);
                self.commands.push(Command::Ask {
                    call: call.clone(),
                    again: Some(again),
                });
            }
        }
        None
    }

    fn answered(&mut self, id: &str, text: &str, cut: bool) -> Result<(), RunError> {
        let unknown = || RunError::from(NocturneError::UnknownCall(id.to_owned()));
        if let Some(lane) = self.memo.asked.get(id).cloned() {
            let Some(Run::Grouper { lanes, .. }) = &self.run else {
                return Err(unknown());
            };
            let LaneProgress::State(json) = &lanes[&lane] else {
                return Err(unknown());
            };
            let mut state: GrouperState = serde_json::from_str(json).map_err(invalid)?;
            let call = state.next_call().ok_or_else(unknown)?;
            let Some(()) = self.settle(&call, cut, || state.apply(id, text)) else {
                return Ok(());
            };
            self.memo.asked.remove(id);
            let json = serde_json::to_string(&state).map_err(invalid)?;
            if let Some(Run::Grouper { lanes, .. }) = &mut self.run {
                lanes[&lane] = LaneProgress::State(json);
            }
            self.step(&lane)?;
            self.commands.insert(0, Command::Checkpoint);
            return self.reconcile();
        }
        let task = self.memo.consolidation.as_ref().and_then(|consolidation| {
            let (key, items) = consolidation
                .tasks
                .iter()
                .find(|(key, _)| consolidate_id(key) == id)?;
            Some((key.clone(), items.clone(), consolidate_task(key, items)?))
        });
        let (key, items, call) = task.ok_or_else(unknown)?;
        let Some(merges) = self.settle(&call, cut, || parse_consolidate_answer(&items, text))
        else {
            return Ok(());
        };
        let done = self
            .memo
            .consolidation
            .as_mut()
            .is_some_and(|consolidation| {
                consolidation.merges.insert(key, merges);
                consolidation.merges.len() == consolidation.tasks.len()
            });
        if done {
            self.consolidated();
        }
        Ok(())
    }

    /// Every active insight goes to the Curator: as the lanes left it, or as it was when no
    /// lane changed it. Independent lanes cannot see each other's new insights, so duplicates
    /// within one repository that more than one lane grouped are folded first.
    fn reconcile(&mut self) -> Result<(), RunError> {
        let Some(Run::Grouper {
            base,
            insights: stored,
            plan,
            lanes,
        }) = &self.run
        else {
            return Ok(());
        };
        let mut outputs = Vec::new();
        for lane in lanes.values() {
            match lane {
                LaneProgress::Output(output) => outputs.push(output.clone()),
                LaneProgress::State(_) => return Ok(()),
            }
        }
        let mut insights: IndexMap<InsightId, RunInsight> = stored
            .iter()
            .map(|(id, insight)| {
                let StoredInsight {
                    what,
                    kind,
                    description,
                    quotes,
                    entries,
                } = insight.clone();
                let insight = RunInsight {
                    id: id.clone(),
                    kind,
                    what,
                    description,
                    quotes,
                    entries,
                    existing: true,
                    added: Vec::new(),
                    revised: false,
                };
                (id.clone(), insight)
            })
            .collect();
        for grouped in merge(plan, outputs, &self.memo.session.thresholds)? {
            let (id, existing) = match grouped.key {
                InsightKey::Existing { id } => (id, true),
                InsightKey::New { lane, n } => {
                    (new_insight_id(&self.memo.session.run_id, &lane, n), false)
                }
            };
            insights.insert(
                id.clone(),
                RunInsight {
                    id,
                    kind: grouped.kind,
                    what: grouped.what,
                    description: grouped.description,
                    quotes: grouped.quotes,
                    entries: grouped.entries,
                    existing,
                    added: grouped.added,
                    revised: grouped.revised,
                },
            );
        }
        let mut tasks = Vec::new();
        if lanes.len() > 1 {
            let mut lanes_of: BTreeMap<&str, usize> = BTreeMap::new();
            for lane in &plan.lanes {
                *lanes_of.entry(repo_key(&lane.repo)).or_default() += 1;
            }
            let repo_of: HashMap<&str, Option<&CanonicalRepo>> = base
                .entries
                .iter()
                .map(|e| (e.entry.id.as_str(), e.entry.canonical_repo.as_ref()))
                .collect();
            let mut buckets: BTreeMap<&str, Vec<ConsolidateInsight>> = BTreeMap::new();
            for insight in insights.values() {
                let repos: BTreeSet<Option<&CanonicalRepo>> = insight
                    .entries
                    .iter()
                    .map(|id| repo_of.get(id.as_str()).copied().flatten())
                    .collect();
                let repo = match repos.len() {
                    1 => repos.into_iter().next().flatten(),
                    _ => None,
                };
                let key = repo.map_or("", CanonicalRepo::as_str);
                // Only a repository (or the cross-repository pool) that more than one lane
                // grouped.
                if lanes_of.get(key).copied().unwrap_or(0) <= 1 {
                    continue;
                }
                buckets.entry(key).or_default().push(ConsolidateInsight {
                    id: insight.id.clone(),
                    existing: insight.existing,
                    kind: insight.kind,
                    canonical_repo: repo.cloned(),
                    what: insight.what.clone(),
                    description: insight.description.clone(),
                    entries_count: insight.entries.len(),
                });
            }
            for (key, mut items) in buckets {
                items.sort_by(|a, b| a.id.cmp(&b.id));
                if let Some(call) = consolidate_task(key, &items) {
                    self.commands.push(Command::Ask { call, again: None });
                    tasks.push((key.to_owned(), items));
                }
            }
        }
        self.memo.consolidation = Some(Consolidation {
            insights,
            tasks,
            merges: BTreeMap::new(),
        });
        if !self
            .commands
            .iter()
            .any(|c| matches!(c, Command::Ask { .. }))
        {
            self.consolidated();
        }
        Ok(())
    }

    /// Folds the merges the model named, in the order of their calls, and hands the insights
    /// to the Curator.
    fn consolidated(&mut self) {
        let (Some(Run::Grouper { base, .. }), Some(consolidation)) =
            (self.run.take(), self.memo.consolidation.take())
        else {
            return;
        };
        let Consolidation {
            mut insights,
            tasks,
            mut merges,
        } = consolidation;
        for merge in tasks
            .iter()
            .flat_map(|(key, _)| merges.remove(key).unwrap_or_default())
        {
            let Some(drop) = insights.get(&merge.drop).filter(|drop| !drop.existing) else {
                continue;
            };
            let drop = drop.clone();
            let Some(keep) = insights.get_mut(&merge.keep) else {
                continue;
            };
            for id in drop.entries {
                if !keep.entries.contains(&id) {
                    keep.entries.push(id);
                }
            }
            for id in drop.added {
                if !keep.added.contains(&id) {
                    keep.added.push(id);
                }
            }
            let mut quoted = false;
            for quote in drop.quotes {
                if keep.quotes.len() >= QUOTES_MAX {
                    break;
                }
                if !keep.quotes.iter().any(|q| q.entry == quote.entry) {
                    keep.quotes.push(quote);
                    quoted = true;
                }
            }
            match merge.description {
                Some(text) if !text.is_empty() && text != keep.description => {
                    keep.description = text;
                    keep.revised = true;
                }
                _ => keep.revised |= quoted,
            }
            insights.shift_remove(&merge.drop);
        }
        self.run = Some(Run::Curator {
            base,
            insights: insights.into_values().collect(),
            rest: serde_json::Map::new(),
        });
        self.commands.push(Command::Checkpoint);
    }
}

fn repo_key(repo: &LaneRepo) -> &str {
    match repo {
        LaneRepo::Repo(repo) => repo.as_str(),
        LaneRepo::CrossRepo => "",
    }
}

fn consolidate_id(key: &str) -> String {
    format!(
        "grouper:consolidate:{}",
        if key.is_empty() { "none" } else { key }
    )
}

fn consolidate_task(key: &str, items: &[ConsolidateInsight]) -> Option<Call> {
    consolidate_call(items).map(|call| Call {
        id: consolidate_id(key),
        ..call
    })
}

impl Prep {
    /// The records of the active insights' entries that the run has not read yet.
    fn members(&self, plan: &LanePlan) -> Vec<String> {
        let active: BTreeSet<&InsightId> = self
            .located
            .iter()
            .map(|facts| &facts.id)
            .filter(|id| !plan.archived.contains(id))
            .collect();
        let mut members = Vec::new();
        for link in self
            .stored
            .iter()
            .filter(|row| active.contains(&row.id))
            .flat_map(|row| &row.entries)
        {
            if !self.sampled_records.contains(&link.record_id) && !members.contains(&link.record_id)
            {
                members.push(link.record_id.clone());
            }
        }
        members
    }
}
