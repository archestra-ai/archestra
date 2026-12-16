//! The Grouper: replays the new entries day by day, `PER_CALL` at a time, and puts the ones that
//! repeat across sessions into insights. The host makes the calls one after the other.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::entry::{Entry, EntryKind, Insight, count, line, words};
use crate::prompts::GROUPER;
use crate::search::Search;
use crate::text::{json_object, objects, raw_str, str_list};
use crate::{Call, DreamerError, Thresholds};

// Threshold of the Grouper: a new insight needs entries from 2 sessions, and at least one of the entries is new.
// It is checked in run_grouper, over the entries the model lists for the insight. From the experiment.
pub(crate) const INSIGHT_SESSIONS: usize = 2;
// Sizes of one call of the Grouper: new entries, earlier entries shown for each new one, earlier entries in all,
// and the characters of `needed` shown for a task. Chosen for the experiment; other values were not compared.
pub(crate) const PER_CALL: usize = 60;
pub(crate) const CLOSEST: usize = 6;
pub(crate) const EARLIER_MAX: usize = 90;
pub(crate) const NEEDED_CHARS: usize = 400;

/// What the Grouper starts from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperInput {
    /// The insights of the last run; they keep their ids.
    pub insights: Vec<Insight>,
    /// The entries that earlier runs went through, in an insight or not. They are not replayed.
    pub earlier: Vec<Entry>,
    /// The entries to replay. One that `earlier` has already only updates its text.
    pub new: Vec<Entry>,
    /// The sessions with a record, in all.
    pub total_sessions: usize,
    #[serde(default)]
    pub thresholds: Thresholds,
}

/// The Grouper between its calls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GrouperState {
    entries: BTreeMap<String, Entry>,
    insights: Vec<Draft>,
    /// The ids of the entries of each call, oldest day first.
    batches: Vec<Vec<String>>,
    /// How many calls are applied.
    done: usize,
    total_sessions: usize,
    /// The highest number of an insight id of the input, dropped insights too: no id is given twice.
    last_id: usize,
    #[serde(default)]
    thresholds: Thresholds,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Draft {
    /// None for an insight of this run, until `finish` numbers it.
    id: Option<String>,
    what: String,
    entries: Vec<String>,
}

impl GrouperState {
    /// Entries that an insight lists and the input does not have are dropped from it; an insight
    /// left with no entry is dropped.
    pub fn new(input: GrouperInput) -> Self {
        let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
        for e in input.earlier {
            entries.insert(e.id.clone(), e);
        }
        let earlier: HashSet<String> = entries.keys().cloned().collect();
        let mut replay: Vec<Entry> = Vec::new();
        for e in input.new {
            if !earlier.contains(&e.id) && !replay.iter().any(|x| x.id == e.id) {
                replay.push(e.clone());
            }
            entries.insert(e.id.clone(), e);
        }
        replay.sort_by(|a, b| (&a.day, &a.session).cmp(&(&b.day, &b.session)));
        let mut batches: Vec<Vec<String>> = Vec::new();
        let mut day: Option<&str> = None;
        for e in &replay {
            if day != Some(e.day.as_str()) || batches.last().is_none_or(|b| b.len() == PER_CALL) {
                batches.push(Vec::new());
                day = Some(e.day.as_str());
            }
            if let Some(b) = batches.last_mut() {
                b.push(e.id.clone());
            }
        }
        let last_id = input
            .insights
            .iter()
            .filter_map(|i| i.id.strip_prefix('I')?.parse::<usize>().ok())
            .max()
            .unwrap_or(0);
        let insights = input
            .insights
            .into_iter()
            .map(|i| Draft {
                id: Some(i.id),
                what: i.what,
                entries: i
                    .entries
                    .into_iter()
                    .filter(|x| entries.contains_key(x))
                    .collect(),
            })
            .filter(|d| !d.entries.is_empty())
            .collect();
        Self {
            entries,
            insights,
            batches,
            done: 0,
            total_sessions: input.total_sessions,
            last_id,
            thresholds: input.thresholds,
        }
    }

    /// The next call to make, or None when every new entry is grouped.
    pub fn next_call(&self) -> Option<Call> {
        let new = self.batches.get(self.done)?;
        let short = self.shortlist(new);
        let listing = self
            .insights
            .iter()
            .enumerate()
            .map(|(k, i)| {
                format!(
                    "- G{} ({} entries, {} sessions): {}",
                    k + 1,
                    i.entries.len(),
                    self.sessions(&i.entries),
                    i.what
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let listing = if listing.is_empty() {
            "(none yet)".to_owned()
        } else {
            listing
        };
        let earlier = short
            .iter()
            .map(|i| line(&self.entries[i]))
            .collect::<Vec<_>>()
            .join("\n");
        let earlier = if earlier.is_empty() {
            "(none)".to_owned()
        } else {
            earlier
        };
        let new = new
            .iter()
            .map(|i| line(&self.entries[i]))
            .collect::<Vec<_>>()
            .join("\n");
        Some(Call {
            id: self.call_id(),
            prompt: format!(
                "{GROUPER}\n\nINSIGHTS SO FAR:\n{listing}\n\nEARLIER, IN NONE:\n{earlier}\n\nNEW:\n{new}"
            ),
        })
    }

    /// Applies the answer to the call `call_id`. A problem goes into one insight at most; a new
    /// insight needs entries from `INSIGHT_SESSIONS` sessions, one of them new. On an error the
    /// state is unchanged and the call is still waiting.
    pub fn apply(&mut self, call_id: &str, answer: &str) -> Result<(), DreamerError> {
        let Some(batch) = self
            .batches
            .get(self.done)
            .filter(|_| call_id == self.call_id())
        else {
            return Err(DreamerError::UnknownCall(call_id.to_owned()));
        };
        let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
        let new_ids: HashSet<String> = batch.iter().cloned().collect();
        let short = self.shortlist(batch);
        let mut of: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (k, i) in self.insights.iter().enumerate() {
            for x in &i.entries {
                of.entry(x.clone()).or_default().push(k);
            }
        }
        let grouped =
            |of: &BTreeMap<String, Vec<usize>>, i: &str| of.get(i).is_some_and(|g| !g.is_empty());

        for x in objects(d.get("into")) {
            let g = match x.get("insight") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => continue,
            };
            let g = g.trim_start_matches('G');
            let Some(i) = x.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !new_ids.contains(i) || g.is_empty() || !g.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(g) = g.parse::<usize>() else {
                continue;
            };
            if g == 0 || g > self.insights.len() {
                continue;
            }
            if self.entries[i].kind == EntryKind::Problem && grouped(&of, i) {
                continue; // a problem is in one insight
            }
            let at = of.entry(i.to_owned()).or_default();
            if !at.contains(&(g - 1)) {
                at.push(g - 1);
                self.insights[g - 1].entries.push(i.to_owned());
            }
        }
        for x in objects(d.get("new")) {
            let ids: Vec<String> = str_list(x.get("ids"))
                .into_iter()
                .filter(|i| new_ids.contains(i) || short.contains(i))
                .filter(|i| self.entries[i].kind == EntryKind::Task || !grouped(&of, i))
                .collect();
            if self.sessions(&ids) < self.thresholds.insight_sessions
                || !ids.iter().any(|i| new_ids.contains(i))
            {
                continue; // a new insight needs entries from 2 sessions, one of them new
            }
            for i in &ids {
                of.entry(i.clone()).or_default().push(self.insights.len());
            }
            self.insights.push(Draft {
                id: None,
                what: raw_str(x.get("what")),
                entries: ids,
            });
        }
        self.done += 1;
        Ok(())
    }

    /// All insights, the earlier ones first, with their counts. New insights are numbered after
    /// the highest earlier id.
    pub fn finish(&self) -> Result<Vec<Insight>, DreamerError> {
        if self.done < self.batches.len() {
            return Err(DreamerError::NotFinished);
        }
        let mut next = self.last_id;
        Ok(self
            .insights
            .iter()
            .map(|i| Insight {
                id: i.id.clone().unwrap_or_else(|| {
                    next += 1;
                    format!("I{next:03}")
                }),
                what: i.what.clone(),
                entries: i.entries.clone(),
                count: count(&i.entries, &self.entries, self.total_sessions),
            })
            .collect())
    }

    fn call_id(&self) -> String {
        format!("grouper-{}", self.done)
    }

    fn sessions(&self, ids: &[String]) -> usize {
        ids.iter()
            .filter_map(|i| self.entries.get(i))
            .map(|e| &e.session)
            .collect::<BTreeSet<_>>()
            .len()
    }

    /// The earlier entries in no insight that are closest to the entries of `batch`.
    fn shortlist(&self, batch: &[String]) -> Vec<String> {
        let pending: HashSet<&String> = self.batches[self.done..].iter().flatten().collect();
        let grouped: HashSet<&String> = self.insights.iter().flat_map(|i| &i.entries).collect();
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::project;

    fn entry(id: &str, kind: EntryKind, session: &str, day: &str, text: &str) -> Entry {
        Entry {
            id: id.into(),
            kind,
            session: session.into(),
            day: day.into(),
            repo: "git@example.com:org/demo.git".into(),
            canonical_repo: crate::canonical_repo("git@example.com:org/demo.git"),
            project: project("git@example.com:org/demo.git"),
            person: "dev".into(),
            text: text.into(),
            quote: String::new(),
            needed: String::new(),
            skill: String::new(),
        }
    }

    fn insight(id: &str, entries: &[&str]) -> Insight {
        Insight {
            id: id.into(),
            what: format!("insight {id}"),
            entries: entries.iter().map(|x| x.to_string()).collect(),
            count: Default::default(),
        }
    }

    fn run(state: &mut GrouperState, answer: &str) {
        let call = state.next_call().unwrap();
        state.apply(&call.id, answer).unwrap();
    }

    fn entries_of(insights: &[Insight]) -> Vec<(&str, Vec<&str>)> {
        insights
            .iter()
            .map(|i| {
                (
                    i.id.as_str(),
                    i.entries.iter().map(String::as_str).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn a_problem_goes_into_one_insight_only() {
        let earlier = vec![
            entry(
                "aaaa:p0",
                EntryKind::Problem,
                "aaaa",
                "2026-01-01",
                "the login expired",
            ),
            entry(
                "aaaa:p1",
                EntryKind::Problem,
                "aaaa",
                "2026-01-01",
                "the deploy failed",
            ),
        ];
        let new = vec![
            entry(
                "bbbb:p0",
                EntryKind::Problem,
                "bbbb",
                "2026-01-02",
                "the login expired again",
            ),
            entry(
                "bbbb:t0",
                EntryKind::Task,
                "bbbb",
                "2026-01-02",
                "deployed the app",
            ),
        ];
        let mut state = GrouperState::new(GrouperInput {
            insights: vec![insight("I004", &["aaaa:p0"]), insight("I007", &["aaaa:p1"])],
            earlier,
            new,
            total_sessions: 2,
            thresholds: Default::default(),
        });

        run(
            &mut state,
            r#"{"into": [
                {"id": "bbbb:p0", "insight": "G1"}, {"id": "bbbb:p0", "insight": "G2"},
                {"id": "bbbb:t0", "insight": "G1"}, {"id": "bbbb:t0", "insight": 2}
            ], "new": [{"what": "logins", "ids": ["bbbb:p0", "bbbb:t0", "aaaa:p0"]}]}"#,
        );

        let insights = state.finish().unwrap();
        assert_eq!(
            entries_of(&insights),
            [
                ("I004", vec!["aaaa:p0", "bbbb:p0", "bbbb:t0"]),
                ("I007", vec!["aaaa:p1", "bbbb:t0"]),
            ]
        );
        assert_eq!(insights[0].count.sessions, 2);
        assert_eq!(insights[0].count.of_sessions, 2);
    }

    #[test]
    fn a_new_insight_needs_entries_from_two_sessions() {
        let new = vec![
            entry(
                "aaaa:t0",
                EntryKind::Task,
                "aaaa",
                "2026-01-01",
                "released the app",
            ),
            entry(
                "aaaa:t1",
                EntryKind::Task,
                "aaaa",
                "2026-01-01",
                "released the app again",
            ),
            entry(
                "bbbb:t0",
                EntryKind::Task,
                "bbbb",
                "2026-01-01",
                "released the cli",
            ),
        ];
        let mut state = GrouperState::new(GrouperInput {
            insights: vec![],
            earlier: vec![],
            new,
            total_sessions: 2,
            thresholds: Default::default(),
        });

        run(
            &mut state,
            r#"{"new": [
                {"what": "one session", "ids": ["aaaa:t0", "aaaa:t1"]},
                {"what": "releases", "ids": ["aaaa:t0", "bbbb:t0", "zzzz:t9"]}
            ]}"#,
        );

        let insights = state.finish().unwrap();
        assert_eq!(
            entries_of(&insights),
            [("I001", vec!["aaaa:t0", "bbbb:t0"])]
        );
        assert_eq!(insights[0].what, "releases");
    }

    #[test]
    fn entries_of_earlier_runs_are_shown_but_not_replayed() {
        let earlier = vec![entry(
            "aaaa:p0",
            EntryKind::Problem,
            "aaaa",
            "2026-01-01",
            "the docker login failed in the release workflow",
        )];
        let new = vec![
            earlier[0].clone(),
            entry(
                "bbbb:p0",
                EntryKind::Problem,
                "bbbb",
                "2026-01-03",
                "docker login failed again",
            ),
            entry(
                "cccc:p0",
                EntryKind::Problem,
                "cccc",
                "2026-01-02",
                "a flaky test",
            ),
        ];
        let mut state = GrouperState::new(GrouperInput {
            insights: vec![insight("I002", &["gone:p0"])],
            earlier,
            new,
            total_sessions: 3,
            thresholds: Default::default(),
        });

        let first = state.next_call().unwrap();
        assert!(first.prompt.contains("INSIGHTS SO FAR:\n(none yet)\n"));
        assert!(
            first
                .prompt
                .contains("NEW:\n- cccc:p0 | 2026-01-02 | demo | a flaky test")
        );
        assert!(first.prompt.contains("EARLIER, IN NONE:\n(none)\n"));
        state.apply(&first.id, "{}").unwrap();

        let second = state.next_call().unwrap();
        assert!(
            second
                .prompt
                .contains("EARLIER, IN NONE:\n- aaaa:p0 | 2026-01-01 | demo | the docker login")
        );
        assert_eq!(
            state.apply("grouper-0", "{}"),
            Err(DreamerError::UnknownCall("grouper-0".into()))
        );
        assert!(matches!(
            state.apply(&second.id, "no idea"),
            Err(DreamerError::NoJson(_))
        ));
        state
            .apply(
                &second.id,
                r#"{"new": [{"what": "docker login", "ids": ["aaaa:p0", "bbbb:p0"]}]}"#,
            )
            .unwrap();

        assert_eq!(state.next_call(), None);
        assert_eq!(
            entries_of(&state.finish().unwrap()),
            [("I003", vec!["aaaa:p0", "bbbb:p0"])]
        );
    }

    #[test]
    fn the_state_round_trips_through_json() {
        let mut state = GrouperState::new(GrouperInput {
            insights: vec![],
            earlier: vec![],
            new: vec![
                entry("aaaa:t0", EntryKind::Task, "aaaa", "2026-01-01", "released"),
                entry("bbbb:t0", EntryKind::Task, "bbbb", "2026-01-02", "released"),
            ],
            total_sessions: 2,
            thresholds: Default::default(),
        });
        run(&mut state, "{}");

        let back: GrouperState =
            serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();

        assert_eq!(back, state);
        assert_eq!(back.next_call(), state.next_call());
    }
}
