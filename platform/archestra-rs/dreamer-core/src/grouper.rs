//! The Grouper: one lane of `lanes::plan_lanes` at a time, it replays the lane's unseen entries
//! call by call and puts the ones that repeat across sessions into the lane's insights or new
//! ones. `merge` then reconciles the lanes of a run. The host makes the calls of a lane one
//! after the other; lanes are independent.
//!
//! Insights are named by the host's stable ids; an insight of this run is `New { lane, n }`
//! until the host stores it. The prompt shows `G<k>` labels, positions in the lane's own list,
//! which only grows, so a label means the same insight in every call and after a resume.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::entry::{Entry, EntryKind, line, words};
use crate::evidence::{InsightKind, InsightQuote};
use crate::lanes::{LaneError, LanePlan};
use crate::partition::{InsightId, LaneId, LaneOutput, ProblemId};
use crate::prompts::{GROUPER, Prompt};
use crate::search::Search;
use crate::text::{flat, json_object, objects, raw_str, str_list};
use crate::{Call, DreamerError, Thresholds};

// Threshold of the Grouper: a new insight needs entries from 2 sessions, and at least one of the entries is new.
// It is checked in apply, over the entries the model lists for the insight, and again in merge. From the experiment.
pub(crate) const INSIGHT_SESSIONS: usize = 2;
// Sizes of one call of the Grouper: new entries, earlier entries shown for each new one, earlier entries in all,
// and the characters of `needed` shown for a task. Chosen for the experiment; other values were not compared.
pub(crate) const PER_CALL: usize = 60;
pub(crate) const CLOSEST: usize = 6;
pub(crate) const EARLIER_MAX: usize = 90;
pub(crate) const NEEDED_CHARS: usize = 400;
// Quotes an insight keeps: enough to show its variants, few enough for the Curator's index.
pub(crate) const QUOTES_MAX: usize = 3;

/// An insight of the host, as one lane sees it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LaneInsight {
    pub id: InsightId,
    /// `None` for an insight stored before kinds existed.
    #[serde(default)]
    pub kind: Option<InsightKind>,
    pub what: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub quotes: Vec<InsightQuote>,
    /// The ids of its entries; those the lane's input does not have are left out.
    pub entries: Vec<String>,
}

/// What one lane of the plan starts from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperLaneInput {
    pub lane: LaneId,
    /// The lane's active insights (`Lane::insights`).
    pub insights: Vec<LaneInsight>,
    /// Entries earlier runs went through: the members of `insights`, and the repo's entries in
    /// no insight at all, which the Grouper may still pair with a new one.
    pub earlier: Vec<Entry>,
    /// The lane's unseen entries, one call per chunk (`Lane::calls`).
    pub calls: Vec<Vec<Entry>>,
    #[serde(default)]
    pub thresholds: Thresholds,
}

/// An insight the host stores already, or one this run made.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InsightKey {
    Existing {
        id: InsightId,
    },
    /// The `n`th new insight of `lane`; the host gives it an id when it stores it.
    New {
        lane: LaneId,
        n: u32,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GroupedInsight {
    pub key: InsightKey,
    /// `None` only for an existing insight stored before kinds existed: every new one has one.
    #[serde(default)]
    pub kind: Option<InsightKind>,
    pub what: String,
    /// What the insight is, self-standing: the variants seen and, for a problem, its trigger,
    /// failure and the fix that worked; for a chore, the task, how it is done and what could be
    /// automated.
    #[serde(default)]
    pub description: String,
    /// At most `QUOTES_MAX` of its entries, verbatim.
    #[serde(default)]
    pub quotes: Vec<InsightQuote>,
    /// All its entries.
    pub entries: Vec<String>,
    /// The entries this run put in it: what the host adds to an existing insight.
    pub added: Vec<String>,
    /// This run rewrote `description` and `quotes`: what the host updates of an existing
    /// insight besides `added`.
    #[serde(default)]
    pub revised: bool,
}

/// What `merge` needs to know of an entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntryFacts {
    pub session: String,
    /// Whose session: two people may name a session alike. Empty in output of an older lane.
    #[serde(default)]
    pub person: String,
    pub kind: EntryKind,
    /// One of this run's unseen entries.
    pub unseen: bool,
}

/// A finished lane.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperLaneOutput {
    pub lane: LaneId,
    pub insights: Vec<GroupedInsight>,
    /// Every entry `insights` lists.
    pub entries: BTreeMap<String, EntryFacts>,
}

/// One lane of the Grouper between its calls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperState {
    lane: LaneId,
    entries: BTreeMap<String, Entry>,
    /// Shown as `G<k + 1>`; only ever appended to.
    insights: Vec<GroupedInsight>,
    calls: Vec<Vec<String>>,
    /// How many calls are applied.
    done: usize,
    next_new: u32,
    thresholds: Thresholds,
}

impl GrouperState {
    /// An entry listed twice keeps its last copy; an unseen entry the lane also has as an
    /// earlier one is replayed.
    pub fn new(input: GrouperLaneInput) -> Self {
        let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
        for e in input.earlier {
            entries.insert(e.id.clone(), e);
        }
        let mut queued: BTreeSet<String> = BTreeSet::new();
        let mut calls = Vec::new();
        for chunk in input.calls {
            let mut ids = Vec::new();
            for e in chunk {
                if queued.insert(e.id.clone()) {
                    ids.push(e.id.clone());
                }
                entries.insert(e.id.clone(), e);
            }
            if !ids.is_empty() {
                calls.push(ids);
            }
        }
        let insights = input
            .insights
            .into_iter()
            .map(|i| GroupedInsight {
                key: InsightKey::Existing { id: i.id },
                kind: i.kind,
                what: i.what,
                description: i.description,
                quotes: i.quotes,
                entries: i
                    .entries
                    .into_iter()
                    .filter(|x| entries.contains_key(x) && !queued.contains(x))
                    .collect(),
                added: Vec::new(),
                revised: false,
            })
            .collect();
        Self {
            lane: input.lane,
            entries,
            insights,
            calls,
            done: 0,
            next_new: 0,
            thresholds: input.thresholds,
        }
    }

    /// The next call to make, or None when every unseen entry of the lane is grouped.
    pub fn next_call(&self) -> Option<Call> {
        let new = self.calls.get(self.done)?;
        let listing = self
            .insights
            .iter()
            .enumerate()
            .map(|(k, i)| {
                let kind = match i.kind {
                    Some(InsightKind::Problem) => "problem, ",
                    Some(InsightKind::Chore) => "chore, ",
                    None => "",
                };
                let mut s = format!(
                    "- G{} ({kind}{} entries, {} sessions): {}",
                    k + 1,
                    i.entries.len(),
                    self.sessions(&i.entries),
                    i.what
                );
                // Shown so that a revise keeps the variants the description already has.
                if !i.description.trim().is_empty() {
                    s += &format!("\n  description: {}", flat(&i.description));
                }
                s
            })
            .collect::<Vec<_>>()
            .join("\n");
        let listing = or_none(listing, "(none yet)");
        let earlier = self
            .shortlist(new)
            .iter()
            .map(|i| line(&self.entries[i]))
            .collect::<Vec<_>>()
            .join("\n");
        let earlier = or_none(earlier, "(none)");
        let new = new
            .iter()
            .map(|i| line(&self.entries[i]))
            .collect::<Vec<_>>()
            .join("\n");
        Some(Call {
            id: self.call_id(),
            prompt: Prompt::of(
                GROUPER,
                format!(
                    "INSIGHTS SO FAR:\n{listing}\n\nEARLIER, IN NONE:\n{earlier}\n\nNEW:\n{new}"
                ),
            ),
        })
    }

    /// Applies the answer to the call `call_id`. A problem goes into one insight at most; a new
    /// insight needs a kind and entries from `insight_sessions` sessions, one of them from this
    /// call. A revise rewrites the description or the quotes of an insight the call listed.
    /// Quotes name entries of their insight, `QUOTES_MAX` at most. On an error the state is
    /// unchanged and the call is still waiting.
    pub fn apply(&mut self, call_id: &str, answer: &str) -> Result<(), DreamerError> {
        let Some(batch) = self
            .calls
            .get(self.done)
            .filter(|_| call_id == self.call_id())
            .cloned()
        else {
            return Err(DreamerError::UnknownCall(call_id.to_owned()));
        };
        let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
        let new_ids: BTreeSet<&String> = batch.iter().collect();
        let short = self.shortlist(&batch);
        let listed = self.insights.len();
        let mut grouped: BTreeSet<String> = self
            .insights
            .iter()
            .flat_map(|i| i.entries.iter().cloned())
            .collect();

        for x in objects(d.get("into")) {
            let Some(k) = label(x.get("insight")).filter(|k| *k < self.insights.len()) else {
                continue;
            };
            let Some(i) = x
                .get("id")
                .and_then(Value::as_str)
                .filter(|i| new_ids.contains(&i.to_string()))
            else {
                continue;
            };
            if self.entries[i].kind == EntryKind::Problem && grouped.contains(i) {
                continue; // a problem is in one insight
            }
            let insight = &mut self.insights[k];
            if !insight.entries.iter().any(|e| e == i) {
                insight.entries.push(i.to_owned());
                insight.added.push(i.to_owned());
                grouped.insert(i.to_owned());
            }
        }
        for x in objects(d.get("revise")) {
            let Some(k) = label(x.get("insight")).filter(|k| *k < listed) else {
                continue;
            };
            let description = raw_str(x.get("description")).trim().to_owned();
            let quotes = self.quotes(&self.insights[k].entries, x.get("quotes"));
            let insight = &mut self.insights[k];
            if !description.is_empty() && description != insight.description {
                insight.description = description;
                insight.revised = true;
            }
            if !quotes.is_empty() && quotes != insight.quotes {
                insight.quotes = quotes;
                insight.revised = true;
            }
        }
        for x in objects(d.get("new")) {
            let mut ids: Vec<String> = Vec::new();
            for i in str_list(x.get("ids")) {
                let known = new_ids.contains(&i) || short.contains(&i);
                let free = self.entries.get(&i).is_some_and(|e| {
                    e.kind == EntryKind::Task || !grouped.contains(&i) // a problem is in one insight
                });
                if known && free && !ids.contains(&i) {
                    ids.push(i);
                }
            }
            let Some(kind) = insight_kind(x.get("kind")) else {
                continue; // a topic or a work history is neither a problem nor a chore
            };
            if self.sessions(&ids) < self.thresholds.insight_sessions
                || !ids.iter().any(|i| new_ids.contains(i))
            {
                continue; // a new insight needs entries from 2 sessions, one of them new
            }
            grouped.extend(ids.iter().cloned());
            let quotes = self.quotes(&ids, x.get("quotes"));
            self.insights.push(GroupedInsight {
                key: InsightKey::New {
                    lane: self.lane.clone(),
                    n: self.next_new,
                },
                kind: Some(kind),
                what: raw_str(x.get("what")),
                description: raw_str(x.get("description")).trim().to_owned(),
                quotes,
                entries: ids.clone(),
                added: ids,
                revised: false,
            });
            self.next_new += 1;
        }
        self.done += 1;
        Ok(())
    }

    /// The lane's insights, its own first, then the new ones in the order they were made.
    pub fn finish(&self) -> Result<GrouperLaneOutput, DreamerError> {
        if self.done < self.calls.len() {
            return Err(DreamerError::NotFinished);
        }
        let unseen: BTreeSet<&String> = self.calls.iter().flatten().collect();
        let entries = self
            .insights
            .iter()
            .flat_map(|i| &i.entries)
            .filter_map(|id| {
                let e = self.entries.get(id)?;
                Some((
                    id.clone(),
                    EntryFacts {
                        session: e.session.clone(),
                        person: e.person.clone(),
                        kind: e.kind,
                        unseen: unseen.contains(id),
                    },
                ))
            })
            .collect();
        Ok(GrouperLaneOutput {
            lane: self.lane.clone(),
            insights: self.insights.clone(),
            entries,
        })
    }

    fn call_id(&self) -> String {
        format!("grouper:{}:{}", self.lane.0, self.done)
    }

    /// The distinct sessions, each of its person, the entries come from.
    fn sessions(&self, ids: &[String]) -> usize {
        ids.iter()
            .filter_map(|i| self.entries.get(i))
            .map(|e| (&e.person, &e.session))
            .collect::<BTreeSet<_>>()
            .len()
    }

    /// The quotes an answer names, each an entry of `members`, verbatim: the entry's quote, else
    /// its text.
    fn quotes(&self, members: &[String], named: Option<&Value>) -> Vec<InsightQuote> {
        str_list(named)
            .into_iter()
            .filter(|id| members.contains(id))
            .filter_map(|id| {
                let e = self.entries.get(&id)?;
                let text = match e.quote.trim().is_empty() {
                    true => e.text.clone(),
                    false => e.quote.clone(),
                };
                Some(InsightQuote {
                    entry: id,
                    piece: e.session.clone(),
                    text,
                })
            })
            .take(QUOTES_MAX)
            .collect()
    }

    /// The earlier entries in no insight of the lane that are closest to the entries of `batch`.
    fn shortlist(&self, batch: &[String]) -> Vec<String> {
        let pending: BTreeSet<&String> = self.calls[self.done..].iter().flatten().collect();
        let grouped: BTreeSet<&String> = self.insights.iter().flat_map(|i| &i.entries).collect();
        let mut search = Search::new();
        for (id, e) in &self.entries {
            if !pending.contains(id) && !grouped.contains(id) {
                search.add(id, &words(e));
            }
        }
        let mut short: Vec<String> = Vec::new();
        for i in batch {
            for x in search.top(&words(&self.entries[i]), CLOSEST) {
                if !short.contains(&x) {
                    short.push(x);
                }
            }
        }
        short.truncate(EARLIER_MAX);
        short
    }
}

/// Reconciles the finished lanes of `plan`. Lanes go in sorted lane-id order: the first lane
/// that put an unseen problem somewhere keeps it, the others lose it. An existing insight that
/// two lanes share gets the entries both added, and the description and quotes of the first
/// lane that revised it. A new insight that no longer has entries from
/// `insight_sessions` sessions, one of them unseen, or that lists the same entries as one kept
/// before it, is dropped. Quotes of entries a lane lost are dropped. Insights outside every lane are not in the result: they stay as they
/// are.
pub fn merge(
    plan: &LanePlan,
    mut outputs: Vec<GrouperLaneOutput>,
    thresholds: &Thresholds,
) -> Result<Vec<GroupedInsight>, LaneError> {
    outputs.sort_by(|a, b| a.lane.cmp(&b.lane));
    let claims = plan.reconcile(
        outputs
            .iter()
            .map(|o| LaneOutput {
                lane: o.lane.clone(),
                assignments: o
                    .insights
                    .iter()
                    .flat_map(|i| {
                        i.added
                            .iter()
                            .filter(|x| is_problem(&o.entries, x))
                            .map(|x| (ProblemId(x.clone()), i.key.clone()))
                    })
                    .collect(),
            })
            .collect(),
    )?;
    let facts: BTreeMap<&String, &EntryFacts> =
        outputs.iter().flat_map(|o| o.entries.iter()).collect();
    let keeps = |key: &InsightKey, x: &String| match facts.get(x) {
        Some(f) if f.kind == EntryKind::Problem => claims
            .get(&ProblemId(x.clone()))
            .is_some_and(|c| &c.value == key),
        _ => true,
    };

    let mut existing: BTreeMap<InsightId, GroupedInsight> = BTreeMap::new();
    let mut fresh: Vec<GroupedInsight> = Vec::new();
    for output in &outputs {
        for insight in &output.insights {
            let added: Vec<String> = insight
                .added
                .iter()
                .filter(|x| keeps(&insight.key, x))
                .cloned()
                .collect();
            let entries: Vec<String> = insight
                .entries
                .iter()
                .filter(|x| !insight.added.contains(x) || added.contains(x))
                .cloned()
                .collect();
            match &insight.key {
                InsightKey::Existing { id } => {
                    let merged = existing
                        .entry(id.clone())
                        .or_insert_with(|| GroupedInsight {
                            entries: Vec::new(),
                            added: Vec::new(),
                            revised: false,
                            ..insight.clone()
                        });
                    if insight.revised && !merged.revised {
                        merged.description = insight.description.clone();
                        merged.quotes = quotes_kept(&insight.quotes, &insight.added, &added);
                        merged.revised = true;
                    }
                    for x in entries {
                        if !merged.entries.contains(&x) {
                            merged.entries.push(x);
                        }
                    }
                    for x in added {
                        if !merged.added.contains(&x) {
                            merged.added.push(x);
                        }
                    }
                }
                InsightKey::New { .. } => {
                    let sessions: BTreeSet<(&str, &str)> = entries
                        .iter()
                        .filter_map(|x| facts.get(x))
                        .map(|f| (f.person.as_str(), f.session.as_str()))
                        .collect();
                    let unseen = entries
                        .iter()
                        .any(|x| facts.get(x).is_some_and(|f| f.unseen));
                    let set: BTreeSet<&String> = entries.iter().collect();
                    let duplicate = fresh
                        .iter()
                        .any(|k| k.entries.iter().collect::<BTreeSet<_>>() == set);
                    if sessions.len() >= thresholds.insight_sessions && unseen && !duplicate {
                        fresh.push(GroupedInsight {
                            quotes: quotes_kept(&insight.quotes, &insight.added, &added),
                            entries: entries.clone(),
                            added: entries,
                            ..insight.clone()
                        });
                    }
                }
            }
        }
    }
    Ok(existing.into_values().chain(fresh).collect())
}

/// The quotes but those of entries the lane added and merge took away: a quote of a member the
/// lane did not see stays.
fn quotes_kept(quotes: &[InsightQuote], added: &[String], kept: &[String]) -> Vec<InsightQuote> {
    quotes
        .iter()
        .filter(|q| !added.contains(&q.entry) || kept.contains(&q.entry))
        .cloned()
        .collect()
}

/// The kind a new insight names; anything else is no kind.
fn insight_kind(value: Option<&Value>) -> Option<InsightKind> {
    match value?.as_str()?.trim().to_ascii_lowercase().as_str() {
        "problem" => Some(InsightKind::Problem),
        "chore" => Some(InsightKind::Chore),
        _ => None,
    }
}

fn is_problem(facts: &BTreeMap<String, EntryFacts>, id: &str) -> bool {
    facts.get(id).is_some_and(|f| f.kind == EntryKind::Problem)
}

/// The list position of a `G<k>` label (or a bare number), 1-based in the prompt.
fn label(value: Option<&Value>) -> Option<usize> {
    let raw = match value? {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let digits = raw.trim().trim_start_matches('G');
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()?.checked_sub(1)
}

fn or_none(listing: String, none: &str) -> String {
    match listing.is_empty() {
        true => none.to_owned(),
        false => listing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::project;
    use crate::lanes::{EntryKey, InsightFacts, LaneConfig, UnseenEntry, plan_lanes};
    use crate::partition::Tokens;

    const LANE: &str = "github.com/org/demo#e";

    fn entry(id: &str, kind: EntryKind, session: &str, day: &str, text: &str) -> Entry {
        Entry {
            id: id.into(),
            kind,
            session: session.into(),
            day: day.into(),
            repo: "git@github.com:org/demo.git".into(),
            canonical_repo: crate::canonical_repo("git@github.com:org/demo.git"),
            project: project("git@github.com:org/demo.git"),
            person: "dev".into(),
            text: text.into(),
            quote: String::new(),
            needed: String::new(),
            skill: String::new(),
            content_hash: Default::default(),
            prompts: Vec::new(),
        }
    }

    fn task(id: &str, session: &str, day: &str) -> Entry {
        entry(id, EntryKind::Task, session, day, "released the app")
    }

    fn problem(id: &str, session: &str, day: &str) -> Entry {
        entry(id, EntryKind::Problem, session, day, "the login expired")
    }

    fn insight(id: &str, entries: &[&str]) -> LaneInsight {
        LaneInsight {
            id: InsightId(id.into()),
            kind: None,
            what: format!("insight {id}"),
            description: String::new(),
            quotes: Vec::new(),
            entries: entries.iter().map(|x| x.to_string()).collect(),
        }
    }

    fn input(
        lane: &str,
        insights: Vec<LaneInsight>,
        earlier: Vec<Entry>,
        calls: Vec<Vec<Entry>>,
    ) -> GrouperLaneInput {
        GrouperLaneInput {
            lane: LaneId(lane.into()),
            insights,
            earlier,
            calls,
            thresholds: Thresholds::default(),
        }
    }

    fn run(state: &mut GrouperState, answer: &str) {
        let call = state.next_call().unwrap();
        state.apply(&call.id, answer).unwrap();
    }

    fn existing(id: &str) -> InsightKey {
        InsightKey::Existing {
            id: InsightId(id.into()),
        }
    }

    fn new_key(lane: &str, n: u32) -> InsightKey {
        InsightKey::New {
            lane: LaneId(lane.into()),
            n,
        }
    }

    fn view(insights: &[GroupedInsight]) -> Vec<(InsightKey, Vec<&str>, Vec<&str>)> {
        insights
            .iter()
            .map(|i| {
                (
                    i.key.clone(),
                    i.entries.iter().map(String::as_str).collect(),
                    i.added.iter().map(String::as_str).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn a_problem_goes_into_one_insight_and_new_insights_are_marked_new() {
        let earlier = vec![
            problem("aaaa:p0", "aaaa", "2026-01-01"),
            problem("aaaa:p1", "aaaa", "2026-01-01"),
        ];
        let mut state = GrouperState::new(input(
            LANE,
            vec![
                insight("0190-uuid-a", &["aaaa:p0"]),
                insight("0190-uuid-b", &["aaaa:p1"]),
            ],
            earlier,
            vec![vec![
                problem("bbbb:p0", "bbbb", "2026-01-02"),
                task("bbbb:t0", "bbbb", "2026-01-02"),
                task("cccc:t0", "cccc", "2026-01-02"),
            ]],
        ));

        run(
            &mut state,
            r#"{"into": [
                {"id": "bbbb:p0", "insight": "G1"}, {"id": "bbbb:p0", "insight": "G2"},
                {"id": "bbbb:t0", "insight": "G1"}, {"id": "bbbb:t0", "insight": 2},
                {"id": "bbbb:t0", "insight": "G9"}
            ], "new": [{"kind": "chore", "what": "releases", "ids": ["bbbb:t0", "cccc:t0", "bbbb:p0", "zzzz:t9"]}]}"#,
        );

        let out = state.finish().unwrap();
        assert_eq!(
            view(&out.insights),
            [
                (
                    existing("0190-uuid-a"),
                    vec!["aaaa:p0", "bbbb:p0", "bbbb:t0"],
                    vec!["bbbb:p0", "bbbb:t0"]
                ),
                (
                    existing("0190-uuid-b"),
                    vec!["aaaa:p1", "bbbb:t0"],
                    vec!["bbbb:t0"]
                ),
                (
                    new_key(LANE, 0),
                    vec!["bbbb:t0", "cccc:t0"],
                    vec!["bbbb:t0", "cccc:t0"]
                ),
            ]
        );
        assert!(out.entries["bbbb:t0"].unseen);
        assert!(!out.entries["aaaa:p0"].unseen);
    }

    #[test]
    fn entries_of_many_days_share_one_call() {
        let state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-05"),
            ]],
        ));
        let call = state.next_call().unwrap();
        assert!(call.prompt.user.contains("aaaa:t0") && call.prompt.user.contains("bbbb:t0"));
        assert_eq!(call.id, format!("grouper:{LANE}:0"));
    }

    #[test]
    fn a_new_insight_needs_entries_from_two_sessions() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("aaaa:t1", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-01"),
            ]],
        ));
        run(
            &mut state,
            r#"{"new": [
                {"kind": "chore", "what": "one session", "ids": ["aaaa:t0", "aaaa:t1"]},
                {"kind": "chore", "what": "releases", "ids": ["aaaa:t0", "bbbb:t0"]}
            ]}"#,
        );
        let out = state.finish().unwrap();
        assert_eq!(out.insights.len(), 1);
        assert_eq!(out.insights[0].what, "releases");
        assert_eq!(out.insights[0].key, new_key(LANE, 0));
    }

    #[test]
    fn two_peoples_sessions_of_one_name_are_two_sessions() {
        let theirs = |id: &str, person: &str| Entry {
            person: person.into(),
            ..task(id, "same", "2026-01-01")
        };
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![vec![theirs("same:t0", "ann"), theirs("same~2:t0", "bob")]],
        ));
        run(
            &mut state,
            r#"{"new": [{"kind": "chore", "what": "releases", "ids": ["same:t0", "same~2:t0"]}]}"#,
        );
        let out = state.finish().unwrap();
        assert_eq!(out.insights.len(), 1);
        assert_eq!(out.entries["same:t0"].person, "ann");
    }

    #[test]
    fn an_earlier_ungrouped_entry_can_pair_with_a_new_one() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![problem("aaaa:p0", "aaaa", "2026-01-01")],
            vec![vec![problem("bbbb:p0", "bbbb", "2026-01-03")]],
        ));
        let call = state.next_call().unwrap();
        assert!(call.prompt.user.contains("EARLIER, IN NONE:\n- aaaa:p0"));
        // The instructions are the system part alone, so every call of a run shares them.
        assert!(call.prompt.system.contains(GROUPER) && !call.prompt.user.contains(GROUPER));
        assert_eq!(
            state.apply("grouper:other:0", "{}"),
            Err(DreamerError::UnknownCall("grouper:other:0".into()))
        );
        assert!(matches!(
            state.apply(&call.id, "no idea"),
            Err(DreamerError::NoJson(_))
        ));
        state
            .apply(
                &call.id,
                r#"{"new": [{"kind": "problem", "what": "login", "ids": ["aaaa:p0", "bbbb:p0"]}]}"#,
            )
            .unwrap();
        assert_eq!(state.next_call(), None);
        let out = state.finish().unwrap();
        assert_eq!(out.insights[0].entries, ["aaaa:p0", "bbbb:p0"]);
    }

    #[test]
    fn finish_waits_for_every_call_and_the_state_round_trips() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![
                vec![task("aaaa:t0", "aaaa", "2026-01-01")],
                vec![task("bbbb:t0", "bbbb", "2026-01-02")],
            ],
        ));
        assert_eq!(state.finish(), Err(DreamerError::NotFinished));
        run(&mut state, "{}");
        let back: GrouperState =
            serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
        assert_eq!(back, state);
        assert_eq!(back.next_call(), state.next_call());
    }

    #[test]
    fn a_legacy_state_does_not_parse() {
        let legacy = r#"{"entries":{},"insights":[{"id":"I001","what":"x","entries":[]}],"batches":[["a:t0"]],"done":0,"total_sessions":2,"last_id":1}"#;
        assert!(serde_json::from_str::<GrouperState>(legacy).is_err());
    }

    fn two_leaf_plan() -> LanePlan {
        let unseen = |k: &str| UnseenEntry {
            key: EntryKey(k.into()),
            day: crate::corpus::Day::try_from("2026-12-15").unwrap(),
            canonical_repo: crate::canonical_repo("github.com/org/demo"),
        };
        let facts = |id: &str, v: Vec<f64>| InsightFacts {
            id: InsightId(id.into()),
            canonical_repo: crate::canonical_repo("github.com/org/demo"),
            newest_day: crate::corpus::Day::try_from("2026-12-10").unwrap(),
            tokens: Tokens(100),
            vector: Some(v),
        };
        let config = LaneConfig {
            insights_budget: Tokens(250),
            ..LaneConfig::default()
        };
        plan_lanes(
            vec![unseen("k1")],
            vec![
                facts("x", vec![1.0, 0.0]),
                facts("y", vec![0.0, 1.0]),
                facts("z", vec![0.9, 0.1]),
            ],
            crate::corpus::Day::try_from("2026-12-16").unwrap(),
            &config,
        )
        .unwrap()
    }

    fn facts(kind: EntryKind, session: &str, unseen: bool) -> EntryFacts {
        EntryFacts {
            session: session.into(),
            person: "dev".into(),
            kind,
            unseen,
        }
    }

    fn grouped(key: InsightKey, entries: &[&str], added: &[&str]) -> GroupedInsight {
        GroupedInsight {
            key,
            kind: Some(InsightKind::Chore),
            what: "w".into(),
            description: String::new(),
            quotes: Vec::new(),
            entries: entries.iter().map(|x| x.to_string()).collect(),
            added: added.iter().map(|x| x.to_string()).collect(),
            revised: false,
        }
    }

    #[test]
    fn merge_keeps_the_first_lanes_claim_on_a_problem_and_drops_what_falls_below_threshold() {
        let plan = two_leaf_plan();
        assert_eq!(plan.lanes.len(), 2);
        let (first, second) = (plan.lanes[0].id.clone(), plan.lanes[1].id.clone());
        let mut entries = BTreeMap::new();
        entries.insert("a:p0".to_owned(), facts(EntryKind::Problem, "a", false));
        entries.insert("b:p0".to_owned(), facts(EntryKind::Problem, "b", true));
        entries.insert("b:t0".to_owned(), facts(EntryKind::Task, "b", true));
        entries.insert("c:t0".to_owned(), facts(EntryKind::Task, "c", true));
        let lane_b = GrouperLaneOutput {
            lane: second.clone(),
            insights: vec![
                grouped(existing("y"), &["b:t0"], &["b:t0"]),
                grouped(new_key(&second.0, 0), &["b:p0", "c:t0"], &["b:p0", "c:t0"]),
                grouped(new_key(&second.0, 1), &["b:t0", "c:t0"], &["b:t0", "c:t0"]),
            ],
            entries: entries.clone(),
        };
        let lane_a = GrouperLaneOutput {
            lane: first.clone(),
            insights: vec![
                grouped(existing("x"), &["a:p0", "b:p0"], &["b:p0"]),
                grouped(new_key(&first.0, 0), &["b:t0", "c:t0"], &["b:t0", "c:t0"]),
            ],
            entries,
        };

        // Finished out of order: the sorted lane order still decides.
        let merged = merge(&plan, vec![lane_b, lane_a], &Thresholds::default()).unwrap();

        assert_eq!(
            view(&merged),
            [
                (existing("x"), vec!["a:p0", "b:p0"], vec!["b:p0"]),
                (existing("y"), vec!["b:t0"], vec!["b:t0"]),
                (
                    new_key(&first.0, 0),
                    vec!["b:t0", "c:t0"],
                    vec!["b:t0", "c:t0"]
                ),
            ]
        );
    }

    #[test]
    fn a_new_item_without_a_known_kind_is_not_created_and_claims_nothing() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![vec![
                problem("aaaa:p0", "aaaa", "2026-01-01"),
                problem("bbbb:p0", "bbbb", "2026-01-02"),
            ]],
        ));
        run(
            &mut state,
            r#"{"new": [
                {"what": "no kind", "ids": ["aaaa:p0", "bbbb:p0"]},
                {"kind": "topic", "what": "a topic", "ids": ["aaaa:p0", "bbbb:p0"]},
                {"kind": "Problem", "what": "login", "ids": ["aaaa:p0", "bbbb:p0"]}
            ]}"#,
        );
        let out = state.finish().unwrap();
        assert_eq!(
            view(&out.insights),
            [(
                new_key(LANE, 0),
                vec!["aaaa:p0", "bbbb:p0"],
                vec!["aaaa:p0", "bbbb:p0"]
            )]
        );
        assert_eq!(out.insights[0].kind, Some(InsightKind::Problem));
    }

    #[test]
    fn quotes_are_entries_of_the_insight_copied_verbatim() {
        let quoted = Entry {
            quote: "stop rewriting my text".into(),
            ..problem("bbbb:p0", "bbbb-c1", "2026-01-02")
        };
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                quoted,
                task("cccc:t0", "cccc", "2026-01-03"),
                task("dddd:t0", "dddd", "2026-01-03"),
                task("eeee:t0", "eeee", "2026-01-03"),
            ]],
        ));
        run(
            &mut state,
            r#"{"new": [{"kind": "problem", "what": "w", "description": " d ",
                "ids": ["aaaa:t0", "bbbb:p0", "cccc:t0", "dddd:t0"],
                "quotes": ["eeee:t0", "bbbb:p0", "bbbb:p0", "aaaa:t0", "cccc:t0", "dddd:t0"]}]}"#,
        );
        let out = state.finish().unwrap();
        let insight = &out.insights[0];
        assert_eq!(insight.description, "d");
        let quote = |entry: &str, piece: &str, text: &str| InsightQuote {
            entry: entry.into(),
            piece: piece.into(),
            text: text.into(),
        };
        assert_eq!(
            insight.quotes,
            [
                quote("bbbb:p0", "bbbb-c1", "stop rewriting my text"),
                quote("aaaa:t0", "aaaa", "released the app"),
                quote("cccc:t0", "cccc", "released the app"),
            ]
        );
    }

    #[test]
    fn a_revise_rewrites_a_listed_insight_and_marks_it() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![
                LaneInsight {
                    kind: Some(InsightKind::Chore),
                    description: "OLD-DESCRIPTION".into(),
                    ..insight("0190-uuid-a", &["aaaa:t0"])
                },
                insight("0190-uuid-b", &["aaaa:t1"]),
            ],
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("aaaa:t1", "aaaa", "2026-01-01"),
            ],
            vec![vec![
                task("bbbb:t0", "bbbb", "2026-01-02"),
                task("cccc:t0", "cccc", "2026-01-02"),
            ]],
        ));
        let call = state.next_call().unwrap();
        // The listing shows the description a revise rewrites.
        assert!(call.prompt.user.contains("OLD-DESCRIPTION"));
        state
            .apply(
                &call.id,
                r#"{"into": [{"id": "bbbb:t0", "insight": "G1"}],
                "revise": [
                    {"insight": "G1", "description": "new variant", "quotes": ["bbbb:t0", "aaaa:t1"]},
                    {"insight": "G2", "description": ""},
                    {"insight": "G3", "description": "not listed"}
                ],
                "new": [{"kind": "chore", "what": "n", "ids": ["bbbb:t0", "cccc:t0"]}]}"#,
            )
            .unwrap();
        let out = state.finish().unwrap();
        let [a, b, fresh] = out.insights.as_slice() else {
            panic!("three insights: {:?}", out.insights);
        };
        assert_eq!(
            (a.description.as_str(), a.revised, a.kind),
            ("new variant", true, Some(InsightKind::Chore))
        );
        assert_eq!(
            a.quotes
                .iter()
                .map(|q| q.entry.as_str())
                .collect::<Vec<_>>(),
            ["bbbb:t0"]
        );
        assert!(!b.revised && b.description.is_empty());
        assert!(!fresh.revised && fresh.description.is_empty());
    }

    #[test]
    fn a_stored_insight_without_kind_description_or_quotes_parses() {
        let stored: LaneInsight =
            serde_json::from_str(r#"{"id": "0190-uuid-a", "what": "w", "entries": ["a:t0"]}"#)
                .unwrap();
        assert_eq!(stored, insight_with_what("0190-uuid-a", "w", &["a:t0"]));
        let grouped: GroupedInsight = serde_json::from_str(
            r#"{"key": {"kind": "existing", "id": "x"}, "what": "w", "entries": [], "added": []}"#,
        )
        .unwrap();
        assert_eq!((grouped.kind, grouped.revised), (None, false));
        let back: LaneInsight =
            serde_json::from_str(&serde_json::to_string(&stored).unwrap()).unwrap();
        assert_eq!(back, stored);
    }

    fn insight_with_what(id: &str, what: &str, entries: &[&str]) -> LaneInsight {
        LaneInsight {
            what: what.into(),
            ..insight(id, entries)
        }
    }

    #[test]
    fn merge_takes_the_first_revise_and_drops_quotes_of_lost_entries() {
        let plan = two_leaf_plan();
        let (first, second) = (plan.lanes[0].id.clone(), plan.lanes[1].id.clone());
        let mut entries = BTreeMap::new();
        entries.insert("a:p0".to_owned(), facts(EntryKind::Problem, "a", false));
        entries.insert("b:p0".to_owned(), facts(EntryKind::Problem, "b", true));
        entries.insert("b:t0".to_owned(), facts(EntryKind::Task, "b", true));
        entries.insert("c:t0".to_owned(), facts(EntryKind::Task, "c", true));
        let quote = |entry: &str| InsightQuote {
            entry: entry.into(),
            piece: entry[..1].into(),
            text: entry.into(),
        };
        let revised =
            |key, entries: &[&str], added: &[&str], description: &str, quotes: &[&str]| {
                GroupedInsight {
                    description: description.into(),
                    quotes: quotes.iter().map(|q| quote(q)).collect(),
                    revised: true,
                    ..grouped(key, entries, added)
                }
            };
        let output = |lane: &LaneId, insights| GrouperLaneOutput {
            lane: lane.clone(),
            insights,
            entries: entries.clone(),
        };
        // Only the second lane revised x; both revised y, and the first lane wins it. The
        // second lane's new insight loses b:p0 to the first lane's claim on it.
        // x keeps its quote of z:t9, a member the lane did not see.
        let lane_a = output(
            &first,
            vec![
                grouped(existing("x"), &["a:p0"], &[]),
                revised(
                    existing("y"),
                    &["b:p0", "b:t0"],
                    &["b:p0", "b:t0"],
                    "first",
                    &["b:p0"],
                ),
            ],
        );
        let lane_b = output(
            &second,
            vec![
                revised(
                    existing("x"),
                    &["a:p0", "c:t0"],
                    &["c:t0"],
                    "second",
                    &["c:t0", "a:p0", "z:t9"],
                ),
                revised(existing("y"), &["b:t0"], &[], "late", &["b:t0"]),
                revised(
                    new_key(&second.0, 0),
                    &["b:p0", "c:t0"],
                    &["b:p0", "c:t0"],
                    "n",
                    &["b:p0", "c:t0"],
                ),
                revised(
                    new_key(&second.0, 1),
                    &["b:p0", "b:t0", "c:t0"],
                    &["b:p0", "b:t0", "c:t0"],
                    "m",
                    &["b:p0", "c:t0"],
                ),
            ],
        );
        let merged = merge(&plan, vec![lane_b, lane_a], &Thresholds::default()).unwrap();
        let by_key = |key: InsightKey| merged.iter().find(|i| i.key == key).unwrap();
        let shown = |i: &GroupedInsight| {
            (
                i.description.clone(),
                i.quotes.iter().map(|q| q.entry.clone()).collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            shown(by_key(existing("x"))),
            (
                "second".into(),
                vec!["c:t0".into(), "a:p0".into(), "z:t9".into()]
            )
        );
        assert_eq!(
            shown(by_key(existing("y"))),
            ("first".into(), vec!["b:p0".into()])
        );
        assert!(merged.iter().all(|i| i.key != new_key(&second.0, 0)));
        assert_eq!(
            shown(by_key(new_key(&second.0, 1))),
            ("m".into(), vec!["c:t0".into()])
        );
    }

    #[test]
    fn merge_needs_every_lane_of_the_plan() {
        let plan = two_leaf_plan();
        let only = GrouperLaneOutput {
            lane: plan.lanes[0].id.clone(),
            insights: vec![],
            entries: BTreeMap::new(),
        };
        assert!(matches!(
            merge(&plan, vec![only], &Thresholds::default()),
            Err(LaneError::MissingLane(_))
        ));
    }
}
