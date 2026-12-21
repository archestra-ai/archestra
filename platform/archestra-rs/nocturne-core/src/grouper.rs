//! The Grouper: one lane of `lanes::plan_lanes` makes one call, which puts the lane's unseen
//! entries that repeat across sessions into the lane's insights or new ones. `merge` then
//! reconciles the lanes of a run; lanes are independent.
//!
//! Insights are named by the host's stable ids; an insight of this run is `New { lane, n }`
//! until the host stores it. The prompt shows `G<k>` labels, positions in the lane's list.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::entry::{Entry, EntryKind, line};
use crate::evidence::{InsightKind, InsightQuote};
use crate::lanes::{CHARS_PER_TOKEN, LaneConfig, LaneError, LanePlan};
use crate::partition::{Chars, InsightId, LaneId, LaneOutput, ProblemId};
use crate::prompts::{GROUPER, GROUPER_CONSOLIDATE, Prompt};
use crate::repo::CanonicalRepo;
use crate::text::{flat, json_object, objects, or_none, raw_str, str_list, variant_name};
use crate::{Call, NocturneError, Thresholds};

// Threshold of the Grouper: a new insight needs entries from 2 sessions, and at least one of the entries is new.
// It is checked in apply, over the entries the model lists for the insight, and again in merge. From the experiment.
pub(crate) const INSIGHT_SESSIONS: usize = 2;
// Sizes of one call of the Grouper: new entries, and the characters of `needed` shown for a task.
pub(crate) const PER_CALL: usize = 120;
pub(crate) const NEEDED_CHARS: usize = 400;
// Quotes an insight keeps: enough to show its variants, few enough for the Curator's index.
pub(crate) const QUOTES_MAX: usize = 3;

/// An insight of the host, as one lane sees it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LaneInsight {
    pub id: InsightId,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    /// The ids of its entries; those the lane's input does not have are left out.
    pub entries: Vec<String>,
}

/// What one lane of the plan starts from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GrouperLaneInput {
    pub lane: LaneId,
    /// The insights the lane owns (`Lane::insights`): it may revise them.
    pub insights: Vec<LaneInsight>,
    /// The insights it shows but another lane owns (`Lane::secondary_insights`): it may only
    /// add entries to them.
    pub secondary_insights: Vec<LaneInsight>,
    /// The entries of the insights, for their counts and quotes; never shown as entries.
    pub members: Vec<Entry>,
    /// Entries earlier runs went through and left in no insight (`Lane::earlier`), which the
    /// Grouper may still pair with a new one.
    pub earlier: Vec<Entry>,
    /// The lane's unseen entries (`Lane::unseen`), all in its one call.
    pub unseen: Vec<Entry>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub thresholds: Thresholds,
}

/// An insight the host stores already, or one this run made.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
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
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GroupedInsight {
    pub key: InsightKey,
    pub kind: InsightKind,
    pub what: String,
    /// What the insight is, self-standing: the variants seen and, for a problem, its trigger,
    /// failure and the fix that worked; for a chore, the task, how it is done and what could be
    /// automated.
    pub description: String,
    /// At most `QUOTES_MAX` of its entries, verbatim.
    pub quotes: Vec<InsightQuote>,
    /// All its entries.
    pub entries: Vec<String>,
    /// The entries this run put in it: what the host adds to an existing insight.
    pub added: Vec<String>,
    /// This run rewrote `description` and `quotes`: what the host updates of an existing
    /// insight besides `added`.
    pub revised: bool,
}

/// What `merge` needs to know of an entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryFacts {
    pub session: String,
    /// Whose session: two people may name a session alike.
    pub person: String,
    pub kind: EntryKind,
    /// One of this run's unseen entries.
    pub unseen: bool,
}

/// A finished lane.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GrouperLaneOutput {
    pub lane: LaneId,
    pub insights: Vec<GroupedInsight>,
    /// Every entry `insights` lists.
    pub entries: BTreeMap<String, EntryFacts>,
}

/// One lane of the Grouper, before and after its call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperState {
    lane: LaneId,
    entries: BTreeMap<String, Entry>,
    /// Shown as `G<k + 1>`: the owned insights, then the secondary ones, then the new ones.
    insights: Vec<GroupedInsight>,
    /// How many of `insights`, from the first, the lane owns and may revise.
    owned: usize,
    earlier: Vec<String>,
    unseen: Vec<String>,
    /// The call is applied.
    done: bool,
    next_new: u32,
    thresholds: Thresholds,
}

impl GrouperState {
    /// An entry listed twice keeps its last copy; an unseen entry the lane also has as an
    /// earlier one or a member is grouped as unseen.
    pub fn new(input: GrouperLaneInput) -> Self {
        let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
        for e in input
            .members
            .into_iter()
            .chain(input.earlier.iter().cloned())
        {
            entries.insert(e.id.clone(), e);
        }
        let mut unseen: Vec<String> = Vec::new();
        for e in input.unseen {
            if !unseen.contains(&e.id) {
                unseen.push(e.id.clone());
            }
            entries.insert(e.id.clone(), e);
        }
        let mut earlier: Vec<String> = Vec::new();
        for e in input.earlier {
            if !unseen.contains(&e.id) && !earlier.contains(&e.id) {
                earlier.push(e.id);
            }
        }
        let owned = input.insights.len();
        let insights = input
            .insights
            .into_iter()
            .chain(input.secondary_insights)
            .map(|i| GroupedInsight {
                key: InsightKey::Existing { id: i.id },
                kind: i.kind,
                what: i.what,
                description: i.description,
                quotes: i.quotes,
                entries: i
                    .entries
                    .into_iter()
                    .filter(|x| entries.contains_key(x) && !unseen.contains(x))
                    .collect(),
                added: Vec::new(),
                revised: false,
            })
            .collect();
        Self {
            lane: input.lane,
            entries,
            insights,
            owned,
            earlier,
            unseen,
            done: false,
            next_new: 0,
            thresholds: input.thresholds,
        }
    }

    /// The lane's call, or None when it is applied or the lane has no unseen entry.
    pub fn next_call(&self) -> Option<Call> {
        if !self.waiting() {
            return None;
        }
        let rendered = |lines: Vec<String>| lines.join("\n");
        let listing = rendered(
            self.insights
                .iter()
                .enumerate()
                .map(|(k, i)| {
                    listing_line(
                        k + 1,
                        &i.kind,
                        i.entries.len(),
                        self.sessions(&i.entries),
                        &i.what,
                        &i.description,
                    )
                })
                .collect(),
        );
        let entries = |ids: &[String]| {
            rendered(
                ids.iter()
                    .filter_map(|i| self.entries.get(i))
                    .map(line)
                    .collect(),
            )
        };
        Some(Call {
            id: self.call_id(),
            prompt: prompt(listing, entries(&self.earlier), entries(&self.unseen)),
        })
    }

    /// Applies the answer to the call `call_id`. A problem goes into one insight at most; a new
    /// insight needs a kind and entries from `insight_sessions` sessions, one of them unseen,
    /// and takes only the call's unseen and earlier entries. A revise rewrites the description
    /// or the quotes of an insight the lane owns. Quotes name entries of their insight,
    /// `QUOTES_MAX` at most. On an error the state is unchanged and the call is still waiting.
    pub fn apply(&mut self, call_id: &str, answer: &str) -> Result<(), NocturneError> {
        if !self.waiting() || call_id != self.call_id() {
            return Err(NocturneError::UnknownCall(call_id.to_owned()));
        }
        let d = json_object(answer).ok_or_else(|| NocturneError::no_json(answer))?;
        let new_ids: BTreeSet<String> = self.unseen.iter().cloned().collect();
        let allowed: BTreeSet<String> = new_ids.iter().chain(&self.earlier).cloned().collect();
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
                .filter(|i| new_ids.contains(*i))
            else {
                continue;
            };
            let is_problem = self
                .entries
                .get(i)
                .is_some_and(|e| e.kind == EntryKind::Problem);
            if is_problem && grouped.contains(i) {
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
            // Another lane owns a secondary insight and revises it there.
            let Some(k) = label(x.get("insight")).filter(|k| *k < self.owned) else {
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
                let free = self.entries.get(&i).is_some_and(|e| {
                    e.kind == EntryKind::Task || !grouped.contains(&i) // a problem is in one insight
                });
                if allowed.contains(&i) && free && !ids.contains(&i) {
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
                kind,
                what: raw_str(x.get("what")),
                description: raw_str(x.get("description")).trim().to_owned(),
                quotes,
                entries: ids.clone(),
                added: ids,
                revised: false,
            });
            self.next_new += 1;
        }
        self.done = true;
        Ok(())
    }

    /// The lane's insights, its own first, then the secondary ones, then the new ones in the
    /// order they were made.
    pub fn finish(&self) -> Result<GrouperLaneOutput, NocturneError> {
        if self.waiting() {
            return Err(NocturneError::NotFinished);
        }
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
                        unseen: self.unseen.contains(id),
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

    fn waiting(&self) -> bool {
        !self.done && !self.unseen.is_empty()
    }

    fn call_id(&self) -> String {
        format!("grouper:{}:0", self.lane.0)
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
}

/// A Grouper call's prompt from its rendered listing, earlier entries and new entries.
fn prompt(listing: String, earlier: String, new: String) -> Prompt {
    let listing = or_none(listing, "(none yet)");
    let earlier = or_none(earlier, "(none)");
    Prompt::of(
        GROUPER,
        format!("INSIGHTS SO FAR:\n{listing}\n\nEARLIER, IN NONE:\n{earlier}\n\nNEW:\n{new}"),
    )
}

/// The characters of a prompt the budget counts.
pub(crate) fn prompt_chars(p: &Prompt) -> u64 {
    (p.system.len() + p.user.len()) as u64
}

/// A call's prompt with no item: what every call costs besides its items. It holds both
/// placeholders, so with each item's line and its newline it bounds a rendered prompt.
pub(crate) fn prompt_overhead() -> Chars {
    Chars(prompt_chars(&prompt(
        String::new(),
        String::new(),
        String::new(),
    )))
}

/// An insight as the Grouper's listing shows it.
pub(crate) fn listing_line(
    label: usize,
    kind: &InsightKind,
    entries: usize,
    sessions: usize,
    what: &str,
    description: &str,
) -> String {
    let mut s = format!(
        "- G{label} ({}, {entries} entries, {sessions} sessions): {what}",
        variant_name(kind),
    );
    // Shown so that a revise keeps the variants the description already has.
    if !description.trim().is_empty() {
        s += &format!("\n  description: {}", flat(description));
    }
    s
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

/// The list position of a `<prefix><k>` label (or a bare number), 1-based in the prompt.
fn prefixed_label(prefix: char, value: Option<&Value>) -> Option<usize> {
    let raw = match value? {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let digits = raw.trim().trim_start_matches(prefix);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()?.checked_sub(1)
}

/// The list position of a `G<k>` label (or a bare number), 1-based in the prompt.
fn label(value: Option<&Value>) -> Option<usize> {
    prefixed_label('G', value)
}

/// One insight as the post-lane consolidation pass sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ConsolidateInsight {
    pub id: InsightId,
    pub existing: bool,
    pub kind: InsightKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub canonical_repo: Option<CanonicalRepo>,
    pub what: String,
    pub description: String,
    pub entries_count: usize,
}

/// One approved merge from post-lane consolidation: fold `drop` (always a new insight) into `keep`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ConsolidateMerge {
    pub keep: InsightId,
    pub drop: InsightId,
    /// Optional merged description for `keep`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub description: Option<String>,
}

/// Builds the post-lane consolidation call for a set of insights, or `None` when consolidation
/// cannot merge anything (no `(canonical_repo, kind)` group has 2+ insights with at least one new
/// insight) or when the rendered prompt exceeds the lane prompt budget.
pub fn consolidate_call(insights: &[ConsolidateInsight]) -> Option<Call> {
    let mut group_counts: BTreeMap<(&Option<CanonicalRepo>, InsightKind), (usize, usize)> =
        BTreeMap::new();
    for i in insights {
        let entry = group_counts.entry((&i.canonical_repo, i.kind)).or_default();
        entry.0 += 1;
        if !i.existing {
            entry.1 += 1;
        }
    }
    let has_legal_merge = group_counts
        .values()
        .any(|&(total, fresh)| total >= 2 && fresh >= 1);
    if !has_legal_merge {
        return None;
    }
    let listing: Vec<String> = insights
        .iter()
        .enumerate()
        .map(|(k, i)| {
            let origin = if i.existing { "existing" } else { "new" };
            let repo = i
                .canonical_repo
                .as_ref()
                .map_or("(none)", CanonicalRepo::as_str);
            let mut s = format!(
                "- C{} [{origin}] ({}, repo={repo}, {} entries): {}",
                k + 1,
                variant_name(&i.kind),
                i.entries_count,
                flat(&i.what),
            );
            if !i.description.trim().is_empty() {
                s += &format!("\n  description: {}", flat(&i.description));
            }
            s
        })
        .collect();
    let prompt = Prompt::of(
        GROUPER_CONSOLIDATE,
        format!("INSIGHTS:\n{}", listing.join("\n")),
    );
    let max_chars = LaneConfig::default().insights_budget.0 * CHARS_PER_TOKEN;
    if prompt_chars(&prompt) > max_chars {
        return None;
    }
    Some(Call {
        id: "grouper:consolidate:0".to_owned(),
        prompt,
    })
}

/// Parses and validates the model's consolidation answer against `insights`.
/// Enforces:
/// - `drop` must be a new insight (`existing == false`); persisted insights are never dropped.
/// - `keep` and `drop` must have the same `kind` and `canonical_repo`.
/// - Each insight is dropped at most once; chained merges redirect to the surviving root `keep`.
/// - The optional merged `description` is forwarded only when `keep` was not redirected and every
///   requested entry in `drop` was accepted unchanged.
pub fn parse_consolidate_answer(
    insights: &[ConsolidateInsight],
    answer: &str,
) -> Result<Vec<ConsolidateMerge>, NocturneError> {
    let d = json_object(answer).ok_or_else(|| NocturneError::no_json(answer))?;
    let mut dropped: BTreeMap<usize, usize> = BTreeMap::new();
    let mut merges: Vec<ConsolidateMerge> = Vec::new();

    for entry in objects(d.get("merges")) {
        let Some(orig_keep_idx) =
            prefixed_label('C', entry.get("keep")).filter(|&k| k < insights.len())
        else {
            continue;
        };
        // Follow redirect chain if `keep_idx` was already folded into an earlier survivor.
        let mut keep_idx = orig_keep_idx;
        while let Some(&parent) = dropped.get(&keep_idx) {
            keep_idx = parent;
        }
        let redirected = keep_idx != orig_keep_idx;
        let keep = &insights[keep_idx];
        let desc = {
            let raw = raw_str(entry.get("description")).trim().to_owned();
            (!raw.is_empty()).then_some(raw)
        };
        let drop_values: Vec<&Value> = match entry.get("drop") {
            Some(Value::Array(arr)) => arr.iter().collect(),
            Some(single) => vec![single],
            None => continue,
        };
        let mut accepted: Vec<usize> = Vec::new();
        let mut all_accepted = !drop_values.is_empty();
        for val in &drop_values {
            let Some(drop_idx) = prefixed_label('C', Some(val)).filter(|&k| k < insights.len())
            else {
                all_accepted = false;
                continue;
            };
            if drop_idx == keep_idx || dropped.contains_key(&drop_idx) {
                all_accepted = false;
                continue;
            }
            let drop_item = &insights[drop_idx];
            // Never drop an existing persisted insight, nor merge across kinds or repos.
            if drop_item.existing
                || drop_item.kind != keep.kind
                || drop_item.canonical_repo != keep.canonical_repo
            {
                all_accepted = false;
                continue;
            }
            dropped.insert(drop_idx, keep_idx);
            accepted.push(drop_idx);
        }
        let forward_desc = if !redirected && all_accepted {
            desc
        } else {
            None
        };
        for (i, drop_idx) in accepted.into_iter().enumerate() {
            merges.push(ConsolidateMerge {
                keep: keep.id.clone(),
                drop: insights[drop_idx].id.clone(),
                description: if i == 0 { forward_desc.clone() } else { None },
            });
        }
    }
    Ok(merges)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::project;
    use crate::lanes::{
        Embeddings, EntryKey, InsightFacts, ItemVector, LaneConfig, LanesInput, LanesOutcome,
        plan_lanes,
    };
    use crate::partition::{PoolId, Tokens};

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
            kind: InsightKind::Chore,
            what: format!("insight {id}"),
            description: String::new(),
            quotes: Vec::new(),
            entries: entries.iter().map(|x| x.to_string()).collect(),
        }
    }

    /// A lane that owns `insights`; the entries of `read` an insight lists are its members, the
    /// others earlier entries.
    fn input(
        lane: &str,
        insights: Vec<LaneInsight>,
        read: Vec<Entry>,
        unseen: Vec<Entry>,
    ) -> GrouperLaneInput {
        let (members, earlier) = read
            .into_iter()
            .partition(|e| insights.iter().any(|i| i.entries.contains(&e.id)));
        GrouperLaneInput {
            lane: LaneId(lane.into()),
            insights,
            secondary_insights: Vec::new(),
            members,
            earlier,
            unseen,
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
            vec![
                problem("bbbb:p0", "bbbb", "2026-01-02"),
                task("bbbb:t0", "bbbb", "2026-01-02"),
                task("cccc:t0", "cccc", "2026-01-02"),
            ],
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
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-05"),
            ],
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
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("aaaa:t1", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-01"),
            ],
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
            vec![theirs("same:t0", "ann"), theirs("same~2:t0", "bob")],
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
            vec![problem("bbbb:p0", "bbbb", "2026-01-03")],
        ));
        let call = state.next_call().unwrap();
        assert!(call.prompt.user.contains("EARLIER, IN NONE:\n- aaaa:p0"));
        // The instructions are the system part alone, so every call of a run shares them.
        assert!(call.prompt.system.contains(GROUPER) && !call.prompt.user.contains(GROUPER));
        assert_eq!(
            state.apply("grouper:other:0", "{}"),
            Err(NocturneError::UnknownCall("grouper:other:0".into()))
        );
        assert!(matches!(
            state.apply(&call.id, "no idea"),
            Err(NocturneError::NoJson(_))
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
    fn finish_waits_for_the_call_and_the_state_round_trips() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![],
            vec![],
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-02"),
            ],
        ));
        assert_eq!(state.finish(), Err(NocturneError::NotFinished));
        let back: GrouperState =
            serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
        assert_eq!(back, state);
        assert_eq!(back.next_call(), state.next_call());
        run(&mut state, "{}");
        assert_eq!(state.next_call(), None);
        assert!(state.finish().is_ok());
    }

    #[test]
    fn a_legacy_state_does_not_parse() {
        let legacy = r#"{"entries":{},"insights":[{"id":"I001","what":"x","entries":[]}],"batches":[["a:t0"]],"done":0,"total_sessions":2,"last_id":1}"#;
        assert!(serde_json::from_str::<GrouperState>(legacy).is_err());
    }

    /// Two lanes of one repository, each with an unseen entry: the insights x and z go with
    /// k1, y with k2.
    fn two_leaf_plan() -> LanePlan {
        let unseen = |k: &str| task(k, k, "2026-12-15");
        let facts = |id: &str| InsightFacts {
            id: InsightId(id.into()),
            canonical_repo: crate::canonical_repo("git@github.com:org/demo.git"),
            newest_day: crate::corpus::Day::try_from("2026-12-10").unwrap(),
            kind: InsightKind::Chore,
            what: format!("insight {id}"),
            description: String::new(),
            entries: 1,
        };
        let vector = |id: PoolId, v: Vec<f64>| ItemVector {
            id,
            vector: Some(v),
        };
        let insight = |id: &str| PoolId::Insight(InsightId(id.into()));
        let entry = |k: &str| PoolId::Unseen(EntryKey(k.into()));
        let input = LanesInput {
            unseen: vec![unseen("k1"), unseen("k2")],
            earlier: Vec::new(),
            insights: vec![facts("x"), facts("y"), facts("z")],
            now: crate::corpus::Day::try_from("2026-12-16").unwrap(),
            embeddings: Embeddings::Final(vec![
                vector(insight("x"), vec![1.0, 0.0]),
                vector(insight("y"), vec![0.0, 1.0]),
                vector(insight("z"), vec![0.9, 0.1]),
                vector(entry("k1"), vec![1.0, 0.0]),
                vector(entry("k2"), vec![0.0, 1.0]),
            ]),
            // Room for about 200 characters of items: less than the five together.
            config: LaneConfig {
                insights_budget: Tokens((prompt_overhead().0 + 200) / 4),
                ..LaneConfig::default()
            },
        };
        match plan_lanes(input).unwrap() {
            LanesOutcome::Plan(plan) => plan,
            other => panic!("{other:?}"),
        }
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
            kind: InsightKind::Chore,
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
            vec![
                problem("aaaa:p0", "aaaa", "2026-01-01"),
                problem("bbbb:p0", "bbbb", "2026-01-02"),
            ],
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
        assert_eq!(out.insights[0].kind, InsightKind::Problem);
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
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                quoted,
                task("cccc:t0", "cccc", "2026-01-03"),
                task("dddd:t0", "dddd", "2026-01-03"),
                task("eeee:t0", "eeee", "2026-01-03"),
            ],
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
                    kind: InsightKind::Chore,
                    description: "OLD-DESCRIPTION".into(),
                    ..insight("0190-uuid-a", &["aaaa:t0"])
                },
                insight("0190-uuid-b", &["aaaa:t1"]),
            ],
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("aaaa:t1", "aaaa", "2026-01-01"),
            ],
            vec![
                task("bbbb:t0", "bbbb", "2026-01-02"),
                task("cccc:t0", "cccc", "2026-01-02"),
            ],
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
            ("new variant", true, InsightKind::Chore)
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

    #[test]
    fn a_secondary_insight_takes_entries_but_only_its_owner_revises_it() {
        let shared = LaneInsight {
            description: "OLD".into(),
            ..insight("0190-shared", &["aaaa:t0"])
        };
        let lane = |name: &str, owns: bool| {
            let (insights, secondary_insights) = match owns {
                true => (vec![shared.clone()], Vec::new()),
                false => (Vec::new(), vec![shared.clone()]),
            };
            GrouperState::new(GrouperLaneInput {
                lane: LaneId(name.into()),
                insights,
                secondary_insights,
                members: vec![task("aaaa:t0", "aaaa", "2026-01-01")],
                earlier: Vec::new(),
                unseen: vec![task(&format!("{name}:t0"), name, "2026-01-02")],
                thresholds: Thresholds::default(),
            })
        };
        let answer = |name: &str| {
            format!(
                r#"{{"into": [{{"id": "{name}:t0", "insight": "G1"}}],
                "revise": [{{"insight": "G1", "description": "by {name}"}}]}}"#
            )
        };
        let mut owner = lane("own", true);
        run(&mut owner, &answer("own"));
        let mut guest = lane("guest", false);
        run(&mut guest, &answer("guest"));
        let (owner, guest) = (owner.finish().unwrap(), guest.finish().unwrap());
        assert_eq!(
            (
                owner.insights[0].description.as_str(),
                owner.insights[0].revised
            ),
            ("by own", true)
        );
        assert_eq!(
            (
                guest.insights[0].description.as_str(),
                guest.insights[0].revised
            ),
            ("OLD", false)
        );
        assert_eq!(guest.insights[0].added, ["guest:t0"]);
    }

    #[test]
    fn a_new_insight_takes_earlier_entries_but_never_an_insight_s_members() {
        let mut state = GrouperState::new(input(
            LANE,
            vec![insight("0190-uuid-a", &["aaaa:t0"])],
            vec![
                task("aaaa:t0", "aaaa", "2026-01-01"),
                task("bbbb:t0", "bbbb", "2026-01-01"),
            ],
            vec![task("cccc:t0", "cccc", "2026-01-02")],
        ));
        run(
            &mut state,
            r#"{"new": [
                {"kind": "chore", "what": "member", "ids": ["aaaa:t0", "cccc:t0"]},
                {"kind": "chore", "what": "earlier", "ids": ["bbbb:t0", "cccc:t0"]}
            ]}"#,
        );
        let out = state.finish().unwrap();
        assert_eq!(
            view(&out.insights[1..]),
            [(
                new_key(LANE, 0),
                vec!["bbbb:t0", "cccc:t0"],
                vec!["bbbb:t0", "cccc:t0"]
            )]
        );
    }

    #[test]
    fn a_stored_insight_shared_by_two_lanes_gets_both_lanes_entries_and_its_owner_s_revision() {
        let plan = two_leaf_plan();
        let x = InsightId("x".into());
        let owner = plan.lanes.iter().find(|l| l.insights.contains(&x)).unwrap();
        let guest = plan.lanes.iter().find(|l| l.id != owner.id).unwrap();
        let stored = LaneInsight {
            description: "OLD".into(),
            ..insight("x", &["aaaa:t0"])
        };
        let start = |lane: &crate::lanes::Lane, owns: bool| {
            let (insights, secondary_insights) = match owns {
                true => (vec![stored.clone()], Vec::new()),
                false => (Vec::new(), vec![stored.clone()]),
            };
            GrouperState::new(GrouperLaneInput {
                lane: lane.id.clone(),
                insights,
                secondary_insights,
                members: vec![task("aaaa:t0", "aaaa", "2026-01-01")],
                earlier: Vec::new(),
                unseen: lane
                    .unseen
                    .iter()
                    .map(|k| task(&k.0, &k.0, "2026-12-15"))
                    .collect(),
                thresholds: Thresholds::default(),
            })
        };
        let answer = |lane: &crate::lanes::Lane| {
            format!(
                r#"{{"into": [{{"id": "{}", "insight": "G1"}}],
                "revise": [{{"insight": "G1", "description": "by {}"}}]}}"#,
                lane.unseen[0].0, lane.id.0
            )
        };
        let mut outputs = Vec::new();
        for (lane, owns) in [(guest, false), (owner, true)] {
            let mut state = start(lane, owns);
            run(&mut state, &answer(lane));
            outputs.push(state.finish().unwrap());
        }
        let merged = merge(&plan, outputs, &Thresholds::default()).unwrap();
        let [x] = merged.as_slice() else {
            panic!("{merged:?}");
        };
        assert_eq!(x.description, format!("by {}", owner.id.0));
        let mut added = x.added.clone();
        added.sort();
        assert_eq!(added, ["k1", "k2"]);
    }

    fn consolidate_item(
        id: &str,
        existing: bool,
        kind: InsightKind,
        repo: Option<&str>,
    ) -> ConsolidateInsight {
        ConsolidateInsight {
            id: InsightId(id.into()),
            existing,
            kind,
            canonical_repo: repo.map(|r| CanonicalRepo::try_from(r.to_owned()).unwrap()),
            what: format!("what {id}"),
            description: format!("desc {id}"),
            entries_count: 3,
        }
    }

    #[test]
    fn consolidate_call_skips_when_nothing_can_be_merged_or_over_budget() {
        let existing_a = consolidate_item("a", true, InsightKind::Problem, Some("github.com/o/r"));
        let existing_b = consolidate_item("b", true, InsightKind::Problem, Some("github.com/o/r"));
        let fresh_a = consolidate_item("c", false, InsightKind::Problem, Some("github.com/o/r"));
        let fresh_chore = consolidate_item("d", false, InsightKind::Chore, Some("github.com/o/r"));
        // Fewer than 2 insights.
        assert!(consolidate_call(std::slice::from_ref(&fresh_a)).is_none());
        // Only existing insights: none may be dropped.
        assert!(consolidate_call(&[existing_a.clone(), existing_b]).is_none());
        // Cross-kind only: no legal same-kind merge exists.
        assert!(consolidate_call(&[existing_a.clone(), fresh_chore]).is_none());
        // Over lane prompt budget: optional consolidation is skipped rather than failing the run.
        let mut huge = fresh_a.clone();
        huge.description = "x".repeat(400_000);
        assert!(consolidate_call(&[existing_a.clone(), huge]).is_none());
        // One existing + one new of the same kind and repo: consolidation runs.
        let call = consolidate_call(&[existing_a, fresh_a]).unwrap();
        assert!(call.prompt.user.contains("C1 [existing]"));
        assert!(call.prompt.user.contains("C2 [new]"));
    }

    #[test]
    fn consolidate_answer_enforces_existing_kind_repo_and_chain_invariants() {
        let items = vec![
            consolidate_item("ex1", true, InsightKind::Problem, Some("github.com/o/r")),
            consolidate_item("new1", false, InsightKind::Problem, Some("github.com/o/r")),
            consolidate_item("new2", false, InsightKind::Problem, Some("github.com/o/r")),
            consolidate_item("chore1", false, InsightKind::Chore, Some("github.com/o/r")),
            consolidate_item("other", false, InsightKind::Problem, Some("github.com/o/x")),
        ];
        // First merge has rejected drops (C4 cross-kind, C5 cross-repo, C1 self), so its joint
        // description is discarded; second merge redirects keep C2 -> C1, so its description is
        // also discarded.
        let answer = r#"{"merges": [
            {"keep": "C1", "drop": ["C2", "C4", "C5", "C1"], "description": "tainted joint desc"},
            {"keep": "C2", "drop": ["C3", "C1"], "description": "redirected desc"}
        ]}"#;
        let merges = parse_consolidate_answer(&items, answer).unwrap();
        assert_eq!(
            merges,
            vec![
                ConsolidateMerge {
                    keep: InsightId("ex1".into()),
                    drop: InsightId("new1".into()),
                    description: None,
                },
                ConsolidateMerge {
                    keep: InsightId("ex1".into()),
                    drop: InsightId("new2".into()),
                    description: None,
                },
            ]
        );
        // A clean unredirected merge where every requested drop is accepted forwards description.
        let clean = parse_consolidate_answer(
            &items,
            r#"{"merges": [{"keep": "C1", "drop": ["C2"], "description": "clean desc"}]}"#,
        )
        .unwrap();
        assert_eq!(
            clean,
            vec![ConsolidateMerge {
                keep: InsightId("ex1".into()),
                drop: InsightId("new1".into()),
                description: Some("clean desc".into()),
            }]
        );
    }
}
