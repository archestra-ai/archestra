//! The Curator: finds the lessons of the insights, joins the same lessons, applies the
//! thresholds and writes one proposal for each change. The host makes the calls; the calls of
//! one phase can run at the same time.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::entry::{Entry, Insight, case_line, count};
use crate::prompts::{CURATOR, EDIT_SKILL, MERGE, NEW_SKILL, RULE};
use crate::text::{
    chars, clip, json_object, objects, raw_str, splitlines, str_list, strip, text_of,
};
use crate::{Call, DreamerError, Thresholds};

// Thresholds of the Curator. Each is counted over the cases of one change, tasks and problems alike:
// sessions are the different sessions of the cases, days the different days of those sessions
// (the day of a session is the date of its last message). The prompt tells the model the numbers,
// and step 3 of run_curator applies them to its answer.
pub(crate) const RULE_SESSIONS: usize = 3; // a rule: cases from this many sessions. psylocibin: 3 corrections from 2 sessions; the experiment: 3 sessions
pub(crate) const EDIT_SESSIONS: usize = 2; // a lesson for a skill edit: cases from this many sessions. psylocibin and the experiment: 2
pub(crate) const EDIT_LINES: usize = 10; // one skill edit, all its parts together: lines it may replace or add, empty lines not counted. psylocibin: 10
pub(crate) const LINE_CHARS: usize = 400; // the longest line a skill edit may add, as the writer is told: one lesson is one line
pub(crate) const LINE_CHARS_MAX: usize = 500; // what code accepts. The writer goes over by up to a tenth: 418, 421 and 436 in the run of 2026-12-12
pub(crate) const SKILL_SESSIONS: usize = 3; // a new skill: cases from this many sessions,
pub(crate) const SKILL_DAYS: usize = 3; // on this many days. Decided on 2026-12-11; psylocibin and the experiment had 2 and 2
pub(crate) const SETUP_SESSIONS: usize = 2; // a fix by a coding agent: cases from this many sessions
pub(crate) const TEAM_PEOPLE: usize = 2; // a change is for the team when its cases come from this many people
// Not limited: the lessons of one insight, the proposals of one run.
pub(crate) const BATCH_CHARS: usize = 60000; // characters of insights in one call; chosen for the first run, not compared

// The Curator makes its calls in three steps, and code applies the thresholds before the last:
// 1. CURATOR, one call for a batch of insights: the lessons of each insight and the change each deserves.
// 2. MERGE, one call over all lessons with a change: the same lesson found twice becomes one,
//    and a lesson in the wrong place moves.
// 3. One call for each change: RULE for a rule, EDIT_SKILL for all lessons of one skill, NEW_SKILL for a new skill.

/// What the Curator starts from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CuratorInput {
    /// An insight with an entry that `entries` does not have is left out.
    pub insights: Vec<Insight>,
    pub entries: Vec<Entry>,
    /// The sessions with a record, in all.
    pub total_sessions: usize,
    pub setup: AgentSetup,
    #[serde(default)]
    pub thresholds: Thresholds,
}

/// The setup of the agents as it is now. The host reads the files.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentSetup {
    pub rule_files: Vec<RuleFile>,
    /// The first skill of a name wins.
    pub skills: Vec<Skill>,
    /// The folder of each repo's checkout by its name (`Entry::project`), as a proposal shows it.
    #[serde(default)]
    pub repo_roots: BTreeMap<String, String>,
}

/// A rule file, such as `CLAUDE.md`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RuleFile {
    /// Which file it is and whom it is for, such as `demo: CLAUDE.md (shared with the team)`.
    pub label: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Skill {
    pub name: String,
    pub scope: SkillScope,
    /// The description of its front matter.
    pub description: String,
    /// Where the skill's file is, as a proposal shows it.
    pub path: String,
    /// The skill's file.
    pub text: String,
}

/// Whose a skill is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    /// The person's own, for every repo.
    Personal,
    /// Shared in the repo of this name.
    Repo(String),
    /// The person's, in this folder.
    Folder(String),
}

/// The change a lesson deserves.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Rule,
    SkillEdit,
    NewSkill,
    /// A fix by a coding agent: a script, a hook, a config.
    Setup,
    None,
}

/// One lesson of one or more insights.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Lesson {
    /// `L1`, `L2`, … in the order of the batches.
    pub id: String,
    pub insights: Vec<String>,
    pub lesson: String,
    pub change: Change,
    /// The ids of its entries.
    pub cases: Vec<String>,
    pub skill: String,
    /// "every repo", or the name of one repo.
    pub about: String,
    pub fix: String,
    pub why: String,
    /// The wordings of the lessons that were joined into this one.
    #[serde(default)]
    pub also: Vec<String>,
    /// Where it was before MERGE moved it, and why; "" when it did not move.
    #[serde(default)]
    pub moved: String,
    /// For a lesson that gets no change: the change it wanted.
    #[serde(default)]
    pub wanted: Option<Change>,
}

/// A change to propose.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Proposal {
    /// `P001`, `P002`, … rules first, then skill edits, new skills and fixes, each by sessions.
    pub id: String,
    pub change: Change,
    pub skill: String,
    pub insights: Vec<String>,
    /// The sentences of its lessons.
    pub lesson: String,
    pub lessons: Vec<Lesson>,
    pub cases: Vec<String>,
    /// The rule, or the fix.
    pub text: String,
    /// The parts of a skill edit.
    pub edits: Vec<SkillEditPart>,
    pub new_skill: Option<NewSkill>,
    pub why: String,
    pub about: String,
    pub to: Destination,
    pub count: ProposalCount,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillEditPart {
    /// The text of the skill to replace, or "" to add `new` at the end.
    pub old: String,
    pub new: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewSkill {
    pub name: String,
    pub description: String,
    pub text: String,
}

/// Where a change goes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    pub scope: Audience,
    /// The file or folder; "" when there is none.
    pub path: String,
    pub note: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Audience {
    Personal,
    Team,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProposalCount {
    pub sessions: usize,
    pub days: usize,
    pub people: Vec<String>,
    pub repos: Vec<String>,
}

/// The Curator's result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CuratorOutput {
    pub proposals: Vec<Proposal>,
    /// The lessons that get no change: `wanted` is the change each wanted, `why` the reason.
    pub no_change: Vec<Lesson>,
}

/// The Curator between its calls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CuratorState {
    entries: BTreeMap<String, Entry>,
    setup: AgentSetup,
    /// The insights of each find call, the most sessions first.
    batches: Vec<Vec<Insight>>,
    phase: Phase,
    #[serde(default)]
    thresholds: Thresholds,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    /// The lessons of each batch, once its call is applied.
    Find {
        found: Vec<Option<Vec<Lesson>>>,
    },
    Merge {
        lessons: Vec<Lesson>,
    },
    Write {
        /// The lessons the thresholds left without a change.
        no_change: Vec<Lesson>,
        /// The lessons of each change.
        changes: Vec<Vec<Lesson>>,
        written: Vec<Option<Written>>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Written {
    proposal: Option<Proposal>,
    no_change: Vec<Lesson>,
}

impl CuratorState {
    pub fn new(input: CuratorInput) -> Self {
        let entries: BTreeMap<String, Entry> = input
            .entries
            .into_iter()
            .map(|e| (e.id.clone(), e))
            .collect();
        let thresholds = input.thresholds;
        let mut setup = input.setup;
        let mut names = HashSet::new();
        setup.skills.retain(|s| names.insert(s.name.clone()));
        for s in &mut setup.skills {
            s.description = clip(&s.description, 300);
        }
        let mut insights: Vec<Insight> = input
            .insights
            .into_iter()
            .filter(|i| i.entries.iter().all(|x| entries.contains_key(x)))
            .map(|mut i| {
                i.count = count(&i.entries, &entries, input.total_sessions);
                i
            })
            .collect();
        insights.sort_by_key(|i| std::cmp::Reverse((i.count.sessions, i.entries.len())));
        let mut batches: Vec<Vec<Insight>> = Vec::new();
        let mut size = 0;
        for i in insights {
            let n = chars(&block(&i, &entries));
            match batches.last_mut() {
                Some(b) if size + n <= BATCH_CHARS => b.push(i),
                _ => {
                    batches.push(vec![i]);
                    size = 0;
                }
            }
            size += n;
        }
        let mut state = Self {
            entries,
            setup,
            phase: Phase::Find {
                found: vec![None; batches.len()],
            },
            batches,
            thresholds,
        };
        state.advance();
        state
    }

    /// The calls waiting for an answer; they can run at the same time. Empty when the Curator
    /// is done.
    pub fn next_calls(&self) -> Vec<Call> {
        match &self.phase {
            Phase::Find { found } => found
                .iter()
                .enumerate()
                .filter(|(_, f)| f.is_none())
                .map(|(k, _)| Call {
                    id: format!("curator-find-{k}"),
                    prompt: self.find_prompt(&self.batches[k]),
                })
                .collect(),
            Phase::Merge { lessons } => vec![Call {
                id: "curator-merge".to_owned(),
                prompt: self.merge_prompt(lessons),
            }],
            Phase::Write {
                changes, written, ..
            } => changes
                .iter()
                .zip(written)
                .enumerate()
                .filter(|(_, (_, w))| w.is_none())
                .map(|(k, (ls, _))| Call {
                    id: format!("curator-write-{k}"),
                    prompt: self.write_prompt(ls),
                })
                .collect(),
        }
    }

    /// Applies the answer to one call. On an error the state is unchanged and the call is still
    /// waiting.
    pub fn apply(&mut self, call_id: &str, answer: &str) -> Result<(), DreamerError> {
        let unknown = || DreamerError::UnknownCall(call_id.to_owned());
        let waiting = |prefix: &str, slots: usize| {
            call_id
                .strip_prefix(prefix)
                .and_then(|k| k.parse::<usize>().ok())
                .filter(|k| *k < slots)
        };
        match &self.phase {
            Phase::Find { found } => {
                let k = waiting("curator-find-", found.len())
                    .filter(|k| found[*k].is_none())
                    .ok_or_else(unknown)?;
                let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
                let lessons = self.found(&self.batches[k], &d);
                if let Phase::Find { found } = &mut self.phase {
                    found[k] = Some(lessons);
                }
            }
            Phase::Merge { lessons } => {
                if call_id != "curator-merge" {
                    return Err(unknown());
                }
                let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
                let lessons = self.merged(lessons.clone(), &d);
                self.phase = self.thresholds(lessons);
            }
            Phase::Write {
                changes, written, ..
            } => {
                let k = waiting("curator-write-", written.len())
                    .filter(|k| written[*k].is_none())
                    .ok_or_else(unknown)?;
                let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
                let w = self.written(&changes[k], &d);
                if let Phase::Write { written, .. } = &mut self.phase {
                    written[k] = Some(w);
                }
            }
        }
        self.advance();
        Ok(())
    }

    /// The proposals and the lessons with no change, once every call is applied.
    pub fn finish(&self) -> Result<CuratorOutput, DreamerError> {
        let Phase::Write {
            no_change, written, ..
        } = &self.phase
        else {
            return Err(DreamerError::NotFinished);
        };
        let mut proposals = Vec::new();
        let mut none = no_change.clone();
        for w in written {
            let w = w.as_ref().ok_or(DreamerError::NotFinished)?;
            proposals.extend(w.proposal.clone());
            none.extend(w.no_change.iter().cloned());
        }
        let order = |c: Change| match c {
            Change::Rule => 0,
            Change::SkillEdit => 1,
            Change::NewSkill => 2,
            Change::Setup | Change::None => 3,
        };
        proposals.sort_by_key(|p| (order(p.change), std::cmp::Reverse(p.count.sessions)));
        for (n, p) in proposals.iter_mut().enumerate() {
            p.id = format!("P{:03}", n + 1);
        }
        Ok(CuratorOutput {
            proposals,
            no_change: none,
        })
    }

    /// Moves to the next phase when the current one has every answer.
    fn advance(&mut self) {
        let Phase::Find { found } = &self.phase else {
            return;
        };
        if found.iter().any(Option::is_none) {
            return;
        }
        let mut lessons: Vec<Lesson> = found.iter().flatten().flatten().cloned().collect();
        for (n, l) in lessons.iter_mut().enumerate() {
            l.id = format!("L{}", n + 1);
        }
        let live = lessons.iter().filter(|l| l.change.is_change()).count();
        self.phase = if live > 1 {
            Phase::Merge { lessons }
        } else {
            self.thresholds(lessons)
        };
    }

    /// The lessons of one batch in a find answer.
    fn found(&self, batch: &[Insight], d: &Map<String, Value>) -> Vec<Lesson> {
        let known: HashSet<&str> = batch.iter().map(|i| i.id.as_str()).collect();
        let ids: HashSet<&str> = batch
            .iter()
            .flat_map(|i| i.entries.iter().map(String::as_str))
            .collect();
        objects(d.get("lessons"))
            .filter_map(|l| {
                let insight = l.get("insight").and_then(Value::as_str)?;
                if !known.contains(insight) {
                    return None;
                }
                let about = text_of(l.get("about"));
                Some(Lesson {
                    id: String::new(),
                    insights: vec![insight.to_owned()],
                    lesson: text_of(l.get("lesson")),
                    change: Change::parse(&text_of(l.get("change"))),
                    cases: str_list(l.get("cases"))
                        .into_iter()
                        .filter(|x| ids.contains(x.as_str()))
                        .collect(),
                    skill: text_of(l.get("skill")),
                    about: if about.is_empty() {
                        "every repo".to_owned()
                    } else {
                        about
                    },
                    fix: text_of(l.get("fix")),
                    why: text_of(l.get("why")),
                    also: Vec::new(),
                    moved: String::new(),
                    wanted: None,
                })
            })
            .collect()
    }

    /// The lessons after a merge answer: moves first, then the same lessons joined.
    fn merged(&self, mut lessons: Vec<Lesson>, d: &Map<String, Value>) -> Vec<Lesson> {
        let live: HashMap<String, usize> = lessons
            .iter()
            .enumerate()
            .filter(|(_, l)| l.change.is_change())
            .map(|(k, l)| (l.id.clone(), k))
            .collect();
        for m in objects(d.get("move")) {
            let Some(&k) = m
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| live.get(id))
            else {
                continue;
            };
            let change = Change::parse(&text_of(m.get("change")));
            let skill = if change == Change::SkillEdit {
                text_of(m.get("skill"))
            } else {
                String::new()
            };
            let l = &mut lessons[k];
            let allowed = change == Change::Rule
                || (change == Change::SkillEdit && self.skill(&skill).is_some());
            if allowed && (change, skill.as_str()) != (l.change, l.skill.as_str()) {
                l.moved = format!("from {}: {}", place(l), text_of(m.get("why")));
                l.change = change;
                l.skill = skill;
            }
        }
        for g in d
            .get("same")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let g: Vec<usize> = str_list(Some(g))
                .iter()
                .filter_map(|x| live.get(x).copied())
                .filter(|&k| lessons[k].change.is_change())
                .collect();
            let Some((&keep, rest)) = g.split_first() else {
                continue;
            };
            for &x in rest {
                let l = lessons[x].clone();
                let kept = &mut lessons[keep];
                for c in &l.cases {
                    if !kept.cases.contains(c) {
                        kept.cases.push(c.clone());
                    }
                }
                for i in &l.insights {
                    if !kept.insights.contains(i) {
                        kept.insights.push(i.clone());
                    }
                }
                // The join drops no wording: the writer of the change reads each.
                kept.also.push(l.lesson.clone());
                kept.also.extend(l.also.iter().cloned());
                let why = format!("the same lesson as {}: {}", kept.id, kept.lesson);
                let gone = &mut lessons[x];
                gone.wanted = Some(gone.change);
                gone.change = Change::None;
                gone.why = why;
            }
        }
        lessons
    }

    /// The thresholds, then the changes to write: one for each rule, new skill and fix, one for
    /// all lessons of a skill. A fix needs no call.
    fn thresholds(&self, lessons: Vec<Lesson>) -> Phase {
        let Thresholds {
            rule_sessions,
            edit_sessions,
            setup_sessions,
            skill_sessions,
            skill_days,
            ..
        } = self.thresholds;
        let mut none = Vec::new();
        let mut changes: Vec<Vec<Lesson>> = Vec::new();
        let mut per_skill: Vec<Vec<Lesson>> = Vec::new();
        for l in lessons {
            let (s, d) = (self.sessions(&l.cases), self.days(&l.cases));
            match l.change {
                Change::None => none.push(l),
                Change::Rule if s < rule_sessions => none.push(no(
                    l,
                    format!("a rule with cases from {s} sessions; it needs {rule_sessions}"),
                )),
                Change::SkillEdit if self.skill(&l.skill).is_none() => {
                    let skill = if l.skill.is_empty() {
                        "no skill".to_owned()
                    } else {
                        l.skill.clone()
                    };
                    none.push(no(
                        l,
                        format!("a skill edit for {skill}: no such skill on this machine"),
                    ));
                }
                Change::SkillEdit if s < edit_sessions => none.push(no(
                    l,
                    format!("a skill edit with cases from {s} sessions; it needs {edit_sessions}"),
                )),
                Change::Setup if s < setup_sessions || l.fix.is_empty() => none.push(no(
                    l,
                    format!(
                        "a fix by a coding agent with cases from {s} sessions; it needs {setup_sessions}"
                    ),
                )),
                Change::NewSkill if s < skill_sessions || d < skill_days => none.push(no(
                    l,
                    format!(
                        "a new skill with cases from {s} sessions on {d} days; it needs {skill_sessions} sessions on {skill_days} days"
                    ),
                )),
                Change::SkillEdit => {
                    match per_skill.iter_mut().find(|ls| ls[0].skill == l.skill) {
                        Some(ls) => ls.push(l),
                        None => per_skill.push(vec![l]),
                    }
                }
                Change::Rule | Change::NewSkill | Change::Setup => changes.push(vec![l]),
            }
        }
        for mut ls in per_skill {
            ls.sort_by_key(|l| std::cmp::Reverse(self.sessions(&l.cases)));
            changes.push(ls);
        }
        let written = changes
            .iter()
            .map(|ls| {
                let first = &ls[0];
                (first.change == Change::Setup).then(|| Written {
                    proposal: Some(self.proposal(
                        ls,
                        Body {
                            text: first.fix.clone(),
                            why: first.why.clone(),
                            ..Body::default()
                        },
                    )),
                    no_change: Vec::new(),
                })
            })
            .collect();
        Phase::Write {
            no_change: none,
            changes,
            written,
        }
    }

    /// The proposal for the lessons of one change, and the lessons that got none.
    fn written(&self, ls: &[Lesson], d: &Map<String, Value>) -> Written {
        let first = &ls[0];
        let none = text_of(d.get("none"));
        let or = |s: String, fallback: &str| {
            if s.is_empty() { fallback.to_owned() } else { s }
        };
        let refused = |l: &Lesson, why: String| Written {
            proposal: None,
            no_change: vec![no(l.clone(), why)],
        };
        match first.change {
            Change::Rule => {
                let text = text_of(d.get("text"));
                if !none.is_empty() || text.is_empty() {
                    return refused(
                        first,
                        format!("the writer of the rule: {}", or(none, "no text")),
                    );
                }
                let body = Body {
                    text,
                    why: text_of(d.get("why")),
                    ..Body::default()
                };
                Written {
                    proposal: Some(self.proposal(ls, body)),
                    no_change: Vec::new(),
                }
            }
            Change::NewSkill => {
                let text = text_of(d.get("text"));
                if !none.is_empty() || text.is_empty() {
                    return refused(
                        first,
                        format!("the writer of the skill: {}", or(none, "no text")),
                    );
                }
                let body = Body {
                    new_skill: Some(NewSkill {
                        name: text_of(d.get("name")),
                        description: text_of(d.get("description")),
                        text,
                    }),
                    why: text_of(d.get("why")),
                    ..Body::default()
                };
                Written {
                    proposal: Some(self.proposal(ls, body)),
                    no_change: Vec::new(),
                }
            }
            _ => self.written_edit(ls, d, none),
        }
    }

    fn written_edit(&self, ls: &[Lesson], d: &Map<String, Value>, none: String) -> Written {
        let old = self
            .skill(&ls[0].skill)
            .map(|s| s.text.as_str())
            .unwrap_or_default();
        let edits = objects(d.get("edits"))
            .map(|e| EditAnswer {
                old: raw_str(e.get("old")),
                new: raw_str(e.get("new")),
                lessons: str_list(e.get("lessons")),
            })
            .collect();
        let (edits, dropped) = fit(old, edits);
        let mut why_not: HashMap<&str, &str> = HashMap::new();
        for (e, why) in &dropped {
            for x in &e.lessons {
                why_not.insert(x, why);
            }
        }
        if !none.is_empty() || edits.is_empty() {
            let fallback = format!(
                "the writer of the edit: {}",
                if none.is_empty() { "no edit" } else { &none }
            );
            return Written {
                proposal: None,
                no_change: ls
                    .iter()
                    .map(|l| {
                        let why = why_not.get(l.id.as_str()).map(|w| w.to_string());
                        no(l.clone(), why.unwrap_or_else(|| fallback.clone()))
                    })
                    .collect(),
            };
        }
        let ids: HashSet<&str> = ls.iter().map(|l| l.id.as_str()).collect();
        let named: HashSet<&str> = edits
            .iter()
            .flat_map(|e| &e.lessons)
            .map(String::as_str)
            .filter(|x| ids.contains(x))
            .collect();
        let left: HashMap<String, String> = objects(d.get("left_out"))
            .filter_map(|x| Some((x.get("lesson")?.as_str()?.to_owned(), text_of(x.get("why")))))
            .collect();
        let mut used: Vec<Lesson> = ls
            .iter()
            .filter(|l| {
                if named.is_empty() {
                    !left.contains_key(&l.id)
                } else {
                    named.contains(l.id.as_str())
                }
            })
            .cloned()
            .collect();
        if used.is_empty() {
            used = ls.to_vec();
        }
        let out = ls
            .iter()
            .filter(|l| !used.contains(l))
            .map(|l| {
                let why = match why_not.get(l.id.as_str()) {
                    Some(w) => w.to_string(),
                    None => format!(
                        "the writer of the edit left it out: {}",
                        left.get(&l.id)
                            .map_or("no room in the edit", String::as_str)
                    ),
                };
                no(l.clone(), why)
            })
            .collect();
        let body = Body {
            edits: edits
                .into_iter()
                .map(|e| SkillEditPart {
                    old: e.old,
                    new: e.new,
                })
                .collect(),
            why: text_of(d.get("why")),
            ..Body::default()
        };
        Written {
            proposal: Some(self.proposal(&used, body)),
            no_change: out,
        }
    }

    fn proposal(&self, used: &[Lesson], body: Body) -> Proposal {
        let first = &used[0];
        let mut cases: Vec<String> = Vec::new();
        let mut insights: Vec<String> = Vec::new();
        for l in used {
            for c in &l.cases {
                if !cases.contains(c) {
                    cases.push(c.clone());
                }
            }
            for i in &l.insights {
                if !insights.contains(i) {
                    insights.push(i.clone());
                }
            }
        }
        let es: Vec<&Entry> = cases.iter().filter_map(|x| self.entries.get(x)).collect();
        let set = |key: fn(&Entry) -> &str| -> BTreeSet<String> {
            es.iter().map(|e| key(e).to_owned()).collect()
        };
        Proposal {
            id: String::new(),
            change: first.change,
            skill: first.skill.clone(),
            insights,
            lesson: used
                .iter()
                .map(|l| l.lesson.as_str())
                .collect::<Vec<_>>()
                .join(" / "),
            lessons: used.to_vec(),
            to: goes_to(
                first.change,
                &es,
                &self.setup,
                &first.skill,
                &first.about,
                self.thresholds.team_people,
            ),
            count: ProposalCount {
                sessions: set(|e| &e.session).len(),
                days: set(|e| &e.day).len(),
                people: set(|e| &e.person).into_iter().collect(),
                repos: set(|e| &e.project).into_iter().collect(),
            },
            cases,
            text: body.text,
            edits: body.edits,
            new_skill: body.new_skill,
            why: body.why,
            about: first.about.clone(),
        }
    }

    fn find_prompt(&self, batch: &[Insight]) -> String {
        let waiting: usize = self.batches.iter().map(Vec::len).sum();
        let head = CURATOR
            .replace("%(waiting)d", &waiting.to_string())
            .replace("%(batch)d", &batch.len().to_string())
            .replace("%(rule)d", &self.thresholds.rule_sessions.to_string())
            .replace("%(edit)d", &self.thresholds.edit_sessions.to_string())
            .replace("%(skill)d", &self.thresholds.skill_sessions.to_string())
            .replace("%(days)d", &self.thresholds.skill_days.to_string());
        let blocks = batch
            .iter()
            .map(|i| block(i, &self.entries))
            .collect::<Vec<_>>()
            .join("\n\n");
        format!(
            "{head}\n\nRULE FILES:\n{}\n\nSKILLS:\n{}\n\nINSIGHTS:\n\n{blocks}",
            self.rules(),
            self.skill_list()
        )
    }

    fn merge_prompt(&self, lessons: &[Lesson]) -> String {
        let listing = lessons
            .iter()
            .filter(|l| l.change.is_change())
            .map(|l| {
                format!(
                    "- {} | {} | about {} | {} sessions | {}",
                    l.id,
                    place(l),
                    l.about,
                    self.sessions(&l.cases),
                    l.lesson
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "{MERGE}\n\nSKILLS:\n{}\n\nLESSONS:\n{listing}",
            self.skill_list()
        )
    }

    fn write_prompt(&self, ls: &[Lesson]) -> String {
        let first = &ls[0];
        match first.change {
            Change::Rule => format!(
                "{RULE}\n\nLESSON: {}\n\nCASES:\n{}\n\nRULE FILES:\n{}",
                said(first),
                self.full(first),
                self.rules()
            ),
            Change::NewSkill => format!(
                "{NEW_SKILL}\n\nLESSON: {}\nCASES:\n{}\n\nSKILLS:\n{}",
                said(first),
                self.full(first),
                self.skill_list()
            ),
            _ => {
                let skill = self.skill(&first.skill);
                let scope = match skill.map(|s| &s.scope) {
                    Some(SkillScope::Repo(name)) => format!("The skill belongs to the repo {name}."),
                    _ => "The skill is used in every repo: leave out what holds for one repo or one product only.".to_owned(),
                };
                let listing = ls
                    .iter()
                    .map(|l| {
                        format!(
                            "LESSON {} ({} sessions): {}\nCASES:\n{}",
                            l.id,
                            self.sessions(&l.cases),
                            said(l),
                            self.full(l)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                let head = EDIT_SKILL
                    .replace("%(lines)d", &EDIT_LINES.to_string())
                    .replace("%(chars)d", &LINE_CHARS.to_string())
                    .replace("%(scope)s", &scope);
                format!(
                    "{head}\n\n{listing}\n\nTHE SKILL {}:\n{}",
                    first.skill,
                    skill.map(|s| s.text.as_str()).unwrap_or_default()
                )
            }
        }
    }

    fn rules(&self) -> String {
        self.setup
            .rule_files
            .iter()
            .map(|f| format!("===== {} =====\n{}", f.label, f.text))
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    fn skill_list(&self) -> String {
        let mut skills: Vec<&Skill> = self.setup.skills.iter().collect();
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        if skills.is_empty() {
            return "(none)".to_owned();
        }
        skills
            .iter()
            .map(|s| format!("- {} ({}): {}", s.name, s.scope.label(), s.description))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn full(&self, l: &Lesson) -> String {
        l.cases
            .iter()
            .filter_map(|x| self.entries.get(x))
            .map(|e| case_line(e, true))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn skill(&self, name: &str) -> Option<&Skill> {
        self.setup.skills.iter().find(|s| s.name == name)
    }

    fn sessions(&self, cases: &[String]) -> usize {
        self.distinct(cases, |e| &e.session)
    }

    fn days(&self, cases: &[String]) -> usize {
        self.distinct(cases, |e| &e.day)
    }

    fn distinct(&self, cases: &[String], key: fn(&Entry) -> &str) -> usize {
        cases
            .iter()
            .filter_map(|x| self.entries.get(x))
            .map(key)
            .collect::<BTreeSet<_>>()
            .len()
    }
}

impl Change {
    fn parse(s: &str) -> Self {
        match s {
            "rule" => Self::Rule,
            "skill_edit" => Self::SkillEdit,
            "new_skill" => Self::NewSkill,
            "setup" => Self::Setup,
            _ => Self::None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Rule => "rule",
            Self::SkillEdit => "skill_edit",
            Self::NewSkill => "new_skill",
            Self::Setup => "setup",
            Self::None => "none",
        }
    }

    fn is_change(self) -> bool {
        self != Self::None
    }
}

impl SkillScope {
    fn label(&self) -> String {
        match self {
            Self::Personal => "personal".to_owned(),
            Self::Repo(name) => format!("repo {name}"),
            Self::Folder(path) => format!("folder {path}"),
        }
    }
}

/// The content of a proposal, by its change.
#[derive(Default)]
struct Body {
    text: String,
    edits: Vec<SkillEditPart>,
    new_skill: Option<NewSkill>,
    why: String,
}

/// One part of a skill edit as the writer answered it.
#[derive(Clone, Debug, PartialEq)]
struct EditAnswer {
    old: String,
    new: String,
    lessons: Vec<String>,
}

/// The insight as the find prompt shows it.
fn block(i: &Insight, entries: &BTreeMap<String, Entry>) -> String {
    let c = &i.count;
    let share = |m: &[crate::entry::Share]| {
        m.iter()
            .map(|s| format!("{} {}", s.name, s.entries))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let cases = i
        .entries
        .iter()
        .filter_map(|x| entries.get(x))
        .map(|e| case_line(e, false))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "### {} | {} of {} sessions | {} days | repos: {} | people: {}\n{}\n{cases}",
        i.id,
        c.sessions,
        c.of_sessions,
        c.days,
        share(&c.repos),
        share(&c.people),
        i.what
    )
}

fn place(l: &Lesson) -> String {
    if l.skill.is_empty() {
        l.change.as_str().to_owned()
    } else {
        format!("{} of {}", l.change.as_str(), l.skill)
    }
}

fn said(l: &Lesson) -> String {
    if l.also.is_empty() {
        return l.lesson.clone();
    }
    let also: Vec<String> = l.also.iter().map(|x| format!("- {x}")).collect();
    format!("{}\nALSO SAID AS:\n{}", l.lesson, also.join("\n"))
}

/// A lesson that gets no change, and why.
fn no(mut l: Lesson, why: String) -> Lesson {
    l.wanted = l.wanted.or(Some(l.change));
    l.change = Change::None;
    l.why = why;
    l
}

fn lines_changed(old: &str, new: &str) -> usize {
    let filled = |s: &str| {
        splitlines(s)
            .iter()
            .filter(|l| !strip(l).is_empty())
            .count()
    };
    filled(old).max(filled(new))
}

/// Whether a part of a skill edit adds a line over LINE_CHARS_MAX.
fn long_line(e: &EditAnswer) -> bool {
    let old: HashSet<&str> = splitlines(&e.old).into_iter().collect();
    splitlines(&e.new)
        .into_iter()
        .any(|x| chars(x) > LINE_CHARS_MAX && !old.contains(x))
}

/// The parts of a skill edit that fit, in the order given: the text to replace is in the skill once, no
/// line added is over LINE_CHARS_MAX, and the parts kept stay within EDIT_LINES. Returns (kept, [(part, why not)]).
fn fit(text: &str, edits: Vec<EditAnswer>) -> (Vec<EditAnswer>, Vec<(EditAnswer, String)>) {
    let mut text = text.to_owned();
    let (mut kept, mut dropped, mut used) = (Vec::new(), Vec::new(), 0);
    for e in edits {
        let n = lines_changed(&e.old, &e.new);
        if strip(&e.new).is_empty()
            || (!e.old.is_empty() && text.matches(e.old.as_str()).count() != 1)
        {
            dropped.push((
                e,
                "its part of the edit does not fit the skill's text".to_owned(),
            ));
        } else if long_line(&e) {
            dropped.push((
                e,
                format!("its line in the edit is over {LINE_CHARS_MAX} characters"),
            ));
        } else if used + n > EDIT_LINES {
            dropped.push((
                e,
                format!("no room: one skill edit may change {EDIT_LINES} lines"),
            ));
        } else {
            text = if e.old.is_empty() {
                format!(
                    "{}\n\n{}\n",
                    text.trim_end_matches('\n'),
                    e.new.trim_matches('\n')
                )
            } else {
                text.replace(&e.old, &e.new)
            };
            used += n;
            kept.push(e);
        }
    }
    (kept, dropped)
}

/// Where a change goes: from the people and the repos of its cases, and from the repo the Curator said the lesson is about.
fn goes_to(
    change: Change,
    cases: &[&Entry],
    setup: &AgentSetup,
    skill: &str,
    about: &str,
    team_people: usize,
) -> Destination {
    let people: BTreeSet<&str> = cases.iter().map(|e| e.person.as_str()).collect();
    let repos: BTreeSet<&str> = cases.iter().map(|e| e.project.as_str()).collect();
    let root = |name: &str| setup.repo_roots.get(name).filter(|r| !r.is_empty());
    let one = root(about).or_else(|| match repos.iter().collect::<Vec<_>>().as_slice() {
        [only] if **only != "no repo" => root(only),
        _ => None,
    });
    let to = |scope, path: String, note: &str| Destination {
        scope,
        path,
        note: note.to_owned(),
    };
    let join = |root: &str, sub: &str| format!("{}/{sub}", root.trim_end_matches('/'));
    let several = people.len() >= team_people;
    match change {
        Change::Setup => to(
            if several {
                Audience::Team
            } else {
                Audience::Personal
            },
            String::new(),
            "a fix for a coding agent to make: a script, a hook or a code change",
        ),
        Change::SkillEdit => {
            let s = setup.skills.iter().find(|s| s.name == skill);
            let team = matches!(s.map(|s| &s.scope), Some(SkillScope::Repo(_)));
            to(
                if team {
                    Audience::Team
                } else {
                    Audience::Personal
                },
                s.map(|s| s.path.clone()).unwrap_or_default(),
                "",
            )
        }
        _ if several => match one {
            None => to(
                Audience::Team,
                String::new(),
                "several people in several repos: not in the first version",
            ),
            Some(root) => {
                let sub = if change == Change::Rule {
                    "CLAUDE.md"
                } else {
                    ".claude/skills"
                };
                to(Audience::Team, join(root, sub), "a pull request")
            }
        },
        Change::NewSkill => to(Audience::Personal, "~/.claude/skills".to_owned(), ""),
        _ => match one {
            Some(root) => to(Audience::Personal, join(root, "CLAUDE.local.md"), ""),
            None => to(Audience::Personal, "~/.claude/CLAUDE.md".to_owned(), ""),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::{EntryKind, project};

    fn entry(session: &str, day: &str, text: &str) -> Entry {
        Entry {
            id: format!("{session}:p0"),
            kind: EntryKind::Problem,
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
            content_hash: Default::default(),
        }
    }

    fn insight(id: &str, sessions: &[&str]) -> Insight {
        Insight {
            id: id.into(),
            what: format!("insight {id}"),
            entries: sessions.iter().map(|s| format!("{s}:p0")).collect(),
            count: Default::default(),
        }
    }

    fn setup() -> AgentSetup {
        AgentSetup {
            rule_files: vec![RuleFile {
                label: "~/.claude/CLAUDE.md (personal, every repo)".into(),
                text: "- Answer in a few lines.".into(),
            }],
            skills: vec![],
            repo_roots: BTreeMap::from([("demo".to_owned(), "~/code/demo".to_owned())]),
        }
    }

    fn apply(state: &mut CuratorState, id: &str, answer: &str) {
        state.apply(id, answer).unwrap();
    }

    fn ids(calls: &[Call]) -> Vec<&str> {
        calls.iter().map(|c| c.id.as_str()).collect()
    }

    /// Two insights too large for one batch, the one from three sessions first, and one insight
    /// with an entry the input does not have.
    fn two_batches() -> CuratorState {
        let long = "x".repeat(BATCH_CHARS / 2 + 1);
        CuratorState::new(CuratorInput {
            insights: vec![
                insight("I002", &["dddd", "eeee"]),
                insight("I001", &["aaaa", "bbbb", "cccc"]),
                insight("I003", &["aaaa", "gone"]),
            ],
            entries: vec![
                entry("aaaa", "2026-01-01", &long),
                entry("bbbb", "2026-01-02", "pushed without asking"),
                entry("cccc", "2026-01-03", "deploy by hand failed"),
                entry("dddd", "2026-01-03", &long),
                entry("eeee", "2026-01-04", "pushed to main without asking"),
            ],
            total_sessions: 5,
            thresholds: Default::default(),
            setup: setup(),
        })
    }

    #[test]
    fn merge_joins_the_same_lessons_and_keeps_every_wording() {
        let mut state = two_batches();
        assert_eq!(
            ids(&state.next_calls()),
            ["curator-find-0", "curator-find-1"]
        );

        // The second batch answers first: lesson ids still follow the batches.
        apply(
            &mut state,
            "curator-find-1",
            r#"{"lessons": [{"insight": "I002", "lesson": "always ask before a push",
                "cases": ["dddd:p0", "eeee:p0", "aaaa:p0"], "change": "rule"}]}"#,
        );
        apply(
            &mut state,
            "curator-find-0",
            r#"{"lessons": [
                {"insight": "I001", "lesson": "ask before pushing", "cases": ["aaaa:p0", "bbbb:p0"], "change": "rule"},
                {"insight": "I001", "lesson": "deploy with the script", "cases": ["cccc:p0", "bbbb:p0"],
                 "change": "setup", "fix": "add a make deploy target", "why": "manual deploys fail"},
                {"insight": "I009", "lesson": "not in the batch", "cases": ["aaaa:p0"], "change": "rule"}
            ]}"#,
        );
        let merge = state.next_calls();
        assert_eq!(ids(&merge), ["curator-merge"]);
        assert!(merge[0].prompt.ends_with(
            "LESSONS:\n- L1 | rule | about every repo | 2 sessions | ask before pushing\n- L2 | setup | about every repo | 2 sessions | deploy with the script\n- L3 | rule | about every repo | 2 sessions | always ask before a push"
        ));

        apply(
            &mut state,
            "curator-merge",
            r#"{"same": [["L1", "L3"]], "move": []}"#,
        );
        let write = state.next_calls();
        assert_eq!(ids(&write), ["curator-write-0"]);
        assert!(write[0].prompt.contains(
            "LESSON: ask before pushing\nALSO SAID AS:\n- always ask before a push\n\nCASES:\n- aaaa:p0"
        ));

        apply(
            &mut state,
            "curator-write-0",
            r#"{"text": "Ask before you push.", "why": "w", "none": ""}"#,
        );
        let out = state.finish().unwrap();

        let rule = &out.proposals[0];
        assert_eq!((rule.id.as_str(), rule.change), ("P001", Change::Rule));
        assert_eq!(rule.text, "Ask before you push.");
        assert_eq!(rule.insights, ["I001", "I002"]);
        assert_eq!(rule.cases, ["aaaa:p0", "bbbb:p0", "dddd:p0", "eeee:p0"]);
        assert_eq!(rule.lessons[0].also, ["always ask before a push"]);
        assert_eq!(rule.to.path, "~/code/demo/CLAUDE.local.md");
        let fix = &out.proposals[1];
        assert_eq!((fix.id.as_str(), fix.change), ("P002", Change::Setup));
        assert_eq!(fix.text, "add a make deploy target");
        assert_eq!(fix.to.scope, Audience::Personal);

        let merged = &out.no_change[0];
        assert_eq!(
            (merged.id.as_str(), merged.wanted),
            ("L3", Some(Change::Rule))
        );
        assert_eq!(merged.why, "the same lesson as L1: ask before pushing");
    }

    #[test]
    fn a_rule_with_cases_from_two_sessions_gets_no_change() {
        let mut state = CuratorState::new(CuratorInput {
            insights: vec![insight("I001", &["aaaa", "bbbb"])],
            entries: vec![
                entry("aaaa", "2026-01-01", "pushed without asking"),
                entry("bbbb", "2026-01-02", "pushed without asking again"),
            ],
            total_sessions: 2,
            thresholds: Default::default(),
            setup: setup(),
        });
        let find = state.next_calls();
        assert!(
            find[0]
                .prompt
                .contains("There are 1 insights in all, and this batch holds 1.")
        );
        assert!(find[0].prompt.contains(
            "### I001 | 2 of 2 sessions | 2 days | repos: demo 2 | people: dev 2\ninsight I001\n- aaaa:p0"
        ));

        apply(
            &mut state,
            "curator-find-0",
            r#"{"lessons": [{"insight": "I001", "lesson": "ask before pushing", "cases": ["aaaa:p0", "bbbb:p0"], "change": "rule"}]}"#,
        );

        assert_eq!(state.next_calls(), vec![]);
        let out = state.finish().unwrap();
        assert_eq!(out.proposals, vec![]);
        assert_eq!(out.no_change[0].wanted, Some(Change::Rule));
        assert_eq!(
            out.no_change[0].why,
            "a rule with cases from 2 sessions; it needs 3"
        );
    }

    #[test]
    fn fit_drops_the_parts_that_do_not_fit() {
        let skill = "# Release\n1. Bump the version.\n2. Tag it.\n";
        let part = |old: &str, new: &str| EditAnswer {
            old: old.into(),
            new: new.into(),
            lessons: vec![],
        };
        let eleven = ["- a step"; 11].join("\n");

        let (kept, dropped) = fit(
            skill,
            vec![
                part("2. Tag it.", "2. Tag it and push the tag."),
                part("3. Publish.", "3. Publish the notes."),
                part("", &"x".repeat(LINE_CHARS_MAX + 1)),
                part("", &eleven),
                part("", "Check that CI is green."),
            ],
        );

        assert_eq!(
            kept.iter().map(|e| e.new.as_str()).collect::<Vec<_>>(),
            ["2. Tag it and push the tag.", "Check that CI is green."]
        );
        assert_eq!(
            dropped
                .iter()
                .map(|(_, why)| why.as_str())
                .collect::<Vec<_>>(),
            [
                "its part of the edit does not fit the skill's text",
                "its line in the edit is over 500 characters",
                "no room: one skill edit may change 10 lines",
            ]
        );
    }

    #[test]
    fn the_state_round_trips_through_json() {
        let mut state = two_batches();
        apply(&mut state, "curator-find-1", r#"{"lessons": []}"#);

        let back: CuratorState =
            serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();

        assert_eq!(back, state);
        assert_eq!(back.next_calls(), state.next_calls());
        assert_eq!(
            state.clone().apply("curator-find-1", "{}"),
            Err(DreamerError::UnknownCall("curator-find-1".into()))
        );
        assert_eq!(state.finish(), Err(DreamerError::NotFinished));
    }
}
