//! The Miner: reviews one session, a piece of a session between two compactions, whole, and keeps its record,
//! the tasks and the problems of the session. The host calls the model for each part.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::entry::{Entry, EntryKind, EntryOrigin, project};
use crate::hash::fields_hash;
use crate::prompts::{MINER, Prompt};
use crate::render::render_events;
use crate::repo::canonical_repo;
use crate::risk::{Risk, RiskKind};
use crate::rules::{SectionId, outline};
use crate::session::{Event, Role, Session, add_skills};
use crate::sink::ContentHash;
use crate::text::{clip, head, json_object, objects, or_none, python_json, text_of, truthy};
use crate::{MINER_VERSION, NocturneError, Thresholds};

// Thresholds of the Miner. The numbers are psylocibin's defaults (src/config.rs).
pub(crate) const MIN_PROMPTS: usize = 2; // a session gets a record from this many typed prompts,
pub(crate) const MIN_MINUTES: usize = 1; // and when it lasted this many minutes
/// What a checkpoint's hash covers; 2 added the piece's `first_prompt`.
pub(crate) const CHECKPOINT_FORMAT: usize = 2;

/// Whether a model triage screens pieces before the Miner reviews them. With one, the Miner's
/// length floor would second-guess it: any piece with a prompt and a sane clock goes on to the
/// triage, which is cheaper than a review and judges by content, not by length.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriagePolicy {
    /// No triage: a piece below the thresholds is too short.
    #[default]
    Off,
    /// A triage runs first: only a piece with no prompt, or that ends before it starts, is too
    /// short. The stored thresholds do not apply.
    Active,
}

/// One review of a piece: its events `from..to`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Part {
    pub from: usize,
    pub to: usize,
}

/// The positions in the whole session of the prompts a part shows, `from..to`: the labels an
/// answer may name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptLabels {
    pub from: u32,
    pub to: u32,
}

impl PromptLabels {
    pub fn of(session: &Session, part: Part) -> Self {
        let to = part.to.min(session.events.len());
        let at = |n: usize| {
            let before = session.events[..n]
                .iter()
                .filter(|e| e.role == Role::User)
                .count();
            u32::try_from(session.first_prompt + before).unwrap_or(u32::MAX)
        };
        Self {
            from: at(part.from.min(to)),
            to: at(to),
        }
    }

    /// The positions an entry's `"from"` names that the part shows, each once, in order.
    fn read(self, entry: &Map<String, Value>) -> BTreeSet<u32> {
        entry
            .get("from")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|label| {
                let label = label.as_str()?.trim().trim_matches(['[', ']']);
                label.strip_prefix('U')?.parse::<u32>().ok()
            })
            .filter(|k| (self.from..self.to).contains(k))
            .collect()
    }
}

/// What the Miner has reviewed of a piece: its first `events` events, which hash to `hash`,
/// under `miner_version`. The host stores it with the record once the review is saved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct MinerCheckpoint {
    pub miner_version: String,
    pub events: usize,
    pub hash: ContentHash,
}

/// What to do with a piece, from its last checkpoint.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "plan", rename_all = "snake_case")]
pub enum MinerPlan {
    /// The checkpoint covers every event, under this Miner: no call.
    UpToDate,
    /// Below the thresholds: no review, and no record. A record the piece had no longer holds.
    TooShort,
    /// Events were appended after the checkpoint: review them, from the record so far.
    Continue {
        part: Part,
        checkpoint: MinerCheckpoint,
    },
    /// No checkpoint, a checkpoint of another Miner, or events before it changed: review the
    /// whole piece from no record. When the piece had a record, its `next_ids` are the id
    /// floor of `parse_miner_answer`, so no id is given twice.
    Fresh {
        part: Part,
        checkpoint: MinerCheckpoint,
    },
}

/// A task of a record: a piece of work the person asked for.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Task {
    pub id: String,
    pub did: String,
    pub skill: String,
    pub steps: String,
    /// Of the other fields but `prompts`; set by `parse_miner_answer`, never read back, so a
    /// record the host builds (evidence, stored rows) leaves it out.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub content_hash: ContentHash,
    /// The positions in the session of the prompts it comes from.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<u32>,
}

/// A problem of a record: something that went wrong, or how the person wants the work done.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Problem {
    pub id: String,
    pub what: String,
    pub quote: String,
    pub skill: String,
    pub needed: String,
    /// Set on a flow a policy on tool calls should have checked (`risk.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub risk: Option<RiskKind>,
    /// Of the other fields but `prompts`; set by `parse_miner_answer`, never read back, so a
    /// record the host builds (evidence, stored rows) leaves it out.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub content_hash: ContentHash,
    /// The positions in the session of the prompts it comes from.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<u32>,
}

impl Task {
    fn hash(&self) -> ContentHash {
        content_hash(&["task", &self.did, &self.skill, &self.steps])
    }
}

impl Problem {
    fn hash(&self) -> ContentHash {
        content_hash(&[
            "problem",
            &self.what,
            &self.quote,
            &self.skill,
            &self.needed,
        ])
    }
}

/// Whitespace runs read as one space, so a re-mine that only reflows the text keeps the hash.
fn content_hash(fields: &[&str]) -> ContentHash {
    let normalized: Vec<String> = fields
        .iter()
        .map(|f| f.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect();
    let refs: Vec<&str> = normalized.iter().map(String::as_str).collect();
    ContentHash(fields_hash(&refs))
}

/// The record of one session: its tasks and its problems.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Record {
    pub tasks: Vec<Task>,
    pub problems: Vec<Problem>,
    /// The sections of the loaded rule files the work had use for, as the Miner names them; none
    /// when it was not asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub used: Option<Vec<SectionId>>,
    /// The numbers of the next new ids, `t<task>` and `p<problem>`: an id is never given twice
    /// in one session, also when the model drops an entry. Only the Miner reads it: a record
    /// the host builds (evidence, stored rows) leaves it out.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub next_ids: NextIds,
}

impl Record {
    /// The skills its tasks and problems name, repeats and blanks with them.
    pub fn skills(&self) -> Vec<String> {
        let tasks = self.tasks.iter().map(|t| &t.skill);
        let problems = self.problems.iter().map(|p| &p.skill);
        tasks.chain(problems).cloned().collect()
    }

    /// The skills its problems are about.
    pub fn blamed(&self) -> Vec<String> {
        self.problems.iter().map(|p| p.skill.clone()).collect()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct NextIds {
    pub task: u32,
    pub problem: u32,
}

impl NextIds {
    fn max(self, other: Self) -> Self {
        Self {
            task: self.task.max(other.task),
            problem: self.problem.max(other.problem),
        }
    }
}

/// Why the Miner skipped a session. Nothing of a skipped session is kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum SkipReason {
    #[serde(rename = "medical")]
    Medical,
    #[serde(rename = "personal data")]
    PersonalData,
    #[serde(rename = "private life")]
    PrivateLife,
    #[serde(rename = "finances")]
    Finances,
    #[serde(rename = "internal company matters")]
    InternalCompanyMatters,
    /// The model skipped the session with a reason not on the list.
    #[serde(rename = "private")]
    Private,
}

/// The Miner's answer for one part.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum MinerOutcome {
    /// The whole record so far, new entries with their ids.
    Record(Record),
    /// The session is private: drop it and the record so far.
    Skip(SkipReason),
}

/// The 5-case cache of the Miner, but for a privacy skip, which the host keeps sticky: what
/// to review of `session` after `last`. The length floor comes first: a piece below the one in
/// force now is too short, whatever an earlier review under another floor covered.
pub fn plan_review(
    session: &Session,
    thresholds: &Thresholds,
    last: Option<&MinerCheckpoint>,
    triage: TriagePolicy,
) -> MinerPlan {
    let too_short = match triage {
        TriagePolicy::Off => {
            session.prompts < thresholds.min_prompts
                || session.minutes() < thresholds.min_minutes as f64
        }
        TriagePolicy::Active => session.prompts == 0 || session.minutes() < 0.0,
    };
    if too_short {
        return MinerPlan::TooShort;
    }
    let total = session.events.len();
    let covered = last.filter(|c| {
        c.miner_version == MINER_VERSION
            && c.events <= total
            && events_hash(session.first_prompt, &session.events[..c.events]) == c.hash
    });
    if let Some(last) = covered {
        return match last.events == total {
            true => MinerPlan::UpToDate,
            false => MinerPlan::Continue {
                part: Part {
                    from: last.events,
                    to: total,
                },
                checkpoint: checkpoint(session),
            },
        };
    }
    MinerPlan::Fresh {
        part: Part { from: 0, to: total },
        checkpoint: checkpoint(session),
    }
}

fn checkpoint(session: &Session) -> MinerCheckpoint {
    MinerCheckpoint {
        miner_version: MINER_VERSION.to_owned(),
        events: session.events.len(),
        hash: events_hash(session.first_prompt, &session.events),
    }
}

/// The piece's events and where its prompts start in the whole session: a record's prompt
/// positions are `first_prompt` plus a local index, so a piece whose prompts moved is reviewed
/// again, not kept with positions that now name other prompts.
fn events_hash(first_prompt: usize, events: &[Event]) -> ContentHash {
    let head = format!("{CHECKPOINT_FORMAT}:{first_prompt}");
    let mut fields: Vec<&str> = Vec::with_capacity(events.len() * 3 + 1);
    fields.push(&head);
    for e in events {
        fields.push(match e.role {
            Role::User => "user",
            Role::Assistant => "assistant",
            Role::Tool => "tool",
            Role::Error => "error",
            Role::Interrupted => "interrupted",
            Role::Recovered => "recovered",
        });
        fields.push(&e.tool);
        fields.push(&e.text);
    }
    ContentHash(fields_hash(&fields))
}

/// The Miner's prompt for one part. `prev` is the record of the last accepted review, if any.
pub fn miner_prompt(session: &Session, part: Part, prev: Option<&Record>) -> Prompt {
    let (events, ran, done) = events_of(session, part);
    let record = match prev {
        Some(r) => python_json(&RecordView::of(r)),
        None => "(none)".to_owned(),
    };
    Prompt::of(
        MINER,
        format!(
            "SESSION (since the last review):\n{}\n\nRECORD FROM THE LAST REVIEW:\n{record}\n",
            render(session, &events, &ran, done, part.to)
        ),
    )
}

/// An entry's prompts: those of the part its answer names, and, when it keeps an id of the last
/// record, those it had: an earlier part's prompts are not labeled again.
fn prompts_of(labels: PromptLabels, entry: &Map<String, Value>, kept: Option<&[u32]>) -> Vec<u32> {
    let mut prompts = labels.read(entry);
    prompts.extend(kept.into_iter().flatten());
    prompts.into_iter().collect()
}

/// An entry of a record as `name_entries` compares it: its id and a hash of its content.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct HashedEntry {
    pub id: String,
    pub hash: String,
}

/// The entries of one kind of a record mined again, and those it had.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryNaming {
    /// `t` for tasks, `p` for problems.
    pub kind: char,
    pub before: Vec<HashedEntry>,
    pub after: Vec<HashedEntry>,
    /// Past every number the record ever gave, which insights may still name.
    pub floor: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryNames {
    /// Of the entries after, in order.
    pub ids: Vec<String>,
    /// The next free number.
    pub next: u32,
}

/// Names the entries so that no id ever stands for another text: content the record already has
/// keeps its id, an id never given stays, and the rest get new numbers.
pub fn name_entries(naming: &EntryNaming) -> EntryNames {
    let EntryNaming {
        kind,
        before,
        after,
        floor,
    } = naming;
    let mut held: HashMap<&str, VecDeque<&str>> = HashMap::new();
    for e in before {
        held.entry(&e.hash).or_default().push_back(&e.id);
    }
    let mut ids: Vec<Option<&str>> = (after.iter())
        .map(|e| held.get_mut(e.hash.as_str())?.pop_front())
        .collect();
    let number = |id: &str| id.strip_prefix(*kind)?.parse::<u32>().ok();
    let mut taken: HashSet<&str> = ids.iter().flatten().copied().collect();
    for (id, e) in ids.iter_mut().zip(after) {
        if id.is_none() && number(&e.id).is_some_and(|n| n >= *floor) && taken.insert(&e.id) {
            *id = Some(&e.id);
        }
    }
    let past = taken.iter().filter_map(|id| number(id)).max();
    let mut next = past.map_or(*floor, |last| (last + 1).max(*floor));
    let ids = (ids.into_iter())
        .map(|id| id.map_or_else(|| new_id(*kind, &mut next), str::to_owned))
        .collect();
    EntryNames { ids, next }
}

/// How often the Miner is asked about one part: once more after an answer with no JSON.
const MINER_ASKS: u32 = 2;

/// What the host does with an answer of the Miner.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum MinerAnswer {
    Settled(MinerOutcome),
    /// It held no JSON: the same prompt is sent once more.
    AskAgain,
}

/// Reads the `asked`th answer for one part (`parse_miner_answer`); the last one with no JSON
/// fails the piece.
pub fn miner_answer(
    asked: u32,
    answer: &str,
    prev: Option<&Record>,
    floor: NextIds,
    labels: PromptLabels,
) -> Result<MinerAnswer, NocturneError> {
    match parse_miner_answer(answer, prev, floor, labels) {
        Err(NocturneError::NoJson(_)) if asked < MINER_ASKS => Ok(MinerAnswer::AskAgain),
        read => read.map(MinerAnswer::Settled),
    }
}

/// Reads the Miner's answer for one part. An entry that keeps an id of `prev` keeps it; an entry
/// with an id that `prev` does not have, or with an id used twice, is a new entry and gets the
/// next free id, never below `floor`: a fresh review of a piece passes the `next_ids` of the
/// record it replaces. An entry's `"from"` keeps the labels of `labels` only.
fn parse_miner_answer(
    answer: &str,
    prev: Option<&Record>,
    floor: NextIds,
    labels: PromptLabels,
) -> Result<MinerOutcome, NocturneError> {
    let d = json_object(answer).ok_or_else(|| NocturneError::no_json(answer))?;
    if truthy(d.get("skip")) {
        let why = text_of(d.get("skip")).to_lowercase();
        // The reasons the prompt lists are the variants' serde names; any other is `Private`.
        let reason = serde_json::from_value(Value::String(why)).unwrap_or(SkipReason::Private);
        return Ok(MinerOutcome::Skip(reason));
    }
    let empty = Record::default();
    let prev = prev.unwrap_or(&empty);
    let mut next = prev.next_ids.max(floor);

    let known: HashSet<&str> = prev.tasks.iter().map(|x| x.id.as_str()).collect();
    let tasks = rows(&d, "tasks", "did", &known)
        .map(|(id, x)| {
            let kept = id
                .as_ref()
                .and_then(|id| prev.tasks.iter().find(|t| &t.id == id));
            let mut task = Task {
                prompts: prompts_of(labels, x, kept.map(|t| t.prompts.as_slice())),
                id: id.unwrap_or_else(|| new_id('t', &mut next.task)),
                did: text_of(x.get("did")),
                skill: text_of(x.get("skill")),
                steps: text_of(x.get("steps")),
                content_hash: ContentHash::default(),
            };
            task.content_hash = task.hash();
            task
        })
        .collect();
    // The Miner does not get to rewrite a recorded risk: what flowed does not change later.
    let (risks, said): (Vec<&Problem>, Vec<&Problem>) =
        prev.problems.iter().partition(|p| p.risk.is_some());
    let known: HashSet<&str> = said.iter().map(|x| x.id.as_str()).collect();
    let mut problems: Vec<Problem> = rows(&d, "problems", "what", &known)
        .map(|(id, x)| {
            let kept = id
                .as_ref()
                .and_then(|id| prev.problems.iter().find(|p| &p.id == id));
            let mut problem = Problem {
                prompts: prompts_of(labels, x, kept.map(|p| p.prompts.as_slice())),
                id: id.unwrap_or_else(|| new_id('p', &mut next.problem)),
                what: text_of(x.get("what")),
                quote: text_of(x.get("quote")),
                skill: text_of(x.get("skill")),
                needed: text_of(x.get("needed")),
                risk: None,
                content_hash: ContentHash::default(),
            };
            problem.content_hash = problem.hash();
            problem
        })
        .collect();
    problems.extend(risks.into_iter().cloned());
    for x in objects(d.get("risks")) {
        let Some(risk) = Risk::read(x) else { continue };
        let mut problem = risk.into_problem();
        problem.content_hash = problem.hash();
        if !(problems.iter()).any(|p| p.content_hash == problem.content_hash) {
            problem.id = new_id('p', &mut next.problem);
            problem.prompts = prompts_of(labels, x, None);
            problems.push(problem);
        }
    }
    let mut used: BTreeSet<SectionId> = prev.used.iter().flatten().cloned().collect();
    let ids = d
        .get("used")
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    used.extend(ids.filter_map(|id| Some(SectionId(id.as_str()?.trim().to_owned()))));
    Ok(MinerOutcome::Record(Record {
        tasks,
        problems,
        used: Some(used.into_iter().collect()),
        next_ids: next,
    }))
}

impl Record {
    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty() && self.problems.is_empty()
    }

    /// This record in the place of `before` (`name_entries`).
    pub fn replacing(mut self, before: &Record) -> Self {
        let key = |id: &str, hash: ContentHash| HashedEntry {
            id: id.to_owned(),
            hash: hash.0,
        };
        let task = |t: &Task| key(&t.id, t.hash());
        let problem = |p: &Problem| key(&p.id, p.hash());
        let tasks = name_entries(&EntryNaming {
            kind: 't',
            before: before.tasks.iter().map(task).collect(),
            after: self.tasks.iter().map(task).collect(),
            floor: before.next_ids.task,
        });
        let problems = name_entries(&EntryNaming {
            kind: 'p',
            before: before.problems.iter().map(problem).collect(),
            after: self.problems.iter().map(problem).collect(),
            floor: before.next_ids.problem,
        });
        for (task, id) in self.tasks.iter_mut().zip(tasks.ids) {
            task.id = id;
        }
        for (problem, id) in self.problems.iter_mut().zip(problems.ids) {
            problem.id = id;
        }
        self.next_ids = NextIds {
            task: tasks.next,
            problem: problems.next,
        };
        self
    }

    /// The tasks and the problems of the record as entries for the Grouper, tasks first.
    pub fn entries(&self, origin: &EntryOrigin) -> Vec<Entry> {
        let short = head(&origin.session, 8);
        let entry = |id: &str,
                     kind,
                     text: &str,
                     quote: &str,
                     needed: &str,
                     skill: &str,
                     content_hash: ContentHash,
                     prompts: &[u32]| Entry {
            id: format!("{short}:{id}"),
            kind,
            session: origin.session.clone(),
            day: origin.day.clone(),
            repo: origin.repo.clone(),
            canonical_repo: origin
                .canonical_repo
                .clone()
                .or_else(|| canonical_repo(&origin.repo)),
            project: project(&origin.repo),
            person: origin.person.clone(),
            text: text.to_owned(),
            quote: quote.to_owned(),
            needed: needed.to_owned(),
            skill: skill.to_owned(),
            content_hash,
            prompts: prompts.to_vec(),
        };
        let tasks = self.tasks.iter().map(|x| {
            entry(
                &x.id,
                EntryKind::Task,
                &x.did,
                "",
                &x.steps,
                &x.skill,
                x.hash(),
                &x.prompts,
            )
        });
        let problems = self.problems.iter().map(|x| {
            entry(
                &x.id,
                EntryKind::Problem,
                &x.what,
                &x.quote,
                &x.needed,
                &x.skill,
                x.hash(),
                &x.prompts,
            )
        });
        tasks.chain(problems).collect()
    }
}

/// The record as the prompt shows it: without `next_ids` and the hashes.
#[derive(Serialize)]
struct RecordView<'a> {
    tasks: Vec<TaskView<'a>>,
    problems: Vec<ProblemView<'a>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    risks: Vec<&'a str>,
}

#[derive(Serialize)]
struct TaskView<'a> {
    id: &'a str,
    did: &'a str,
    skill: &'a str,
    steps: &'a str,
}

#[derive(Serialize)]
struct ProblemView<'a> {
    id: &'a str,
    what: &'a str,
    quote: &'a str,
    skill: &'a str,
    needed: &'a str,
}

impl<'a> RecordView<'a> {
    fn of(r: &'a Record) -> Self {
        Self {
            tasks: r
                .tasks
                .iter()
                .map(|t| TaskView {
                    id: &t.id,
                    did: &t.did,
                    skill: &t.skill,
                    steps: &t.steps,
                })
                .collect(),
            problems: r
                .problems
                .iter()
                .filter(|p| p.risk.is_none())
                .map(|p| ProblemView {
                    id: &p.id,
                    what: &p.what,
                    quote: &p.quote,
                    skill: &p.skill,
                    needed: &p.needed,
                })
                .collect(),
            risks: (r.problems.iter())
                .filter(|p| p.risk.is_some())
                .map(|p| p.what.as_str())
                .collect(),
        }
    }
}

/// The entries of one list of an answer that have their main field, each with its kept id.
fn rows<'a>(
    d: &'a Map<String, Value>,
    key: &str,
    main: &'a str,
    known: &'a HashSet<&str>,
) -> impl Iterator<Item = (Option<String>, &'a Map<String, Value>)> {
    let mut seen: HashSet<String> = HashSet::new();
    objects(d.get(key))
        .filter(move |x| !text_of(x.get(main)).is_empty())
        .map(move |x| {
            let id = text_of(x.get("id"));
            let keep = !id.is_empty() && known.contains(id.as_str()) && seen.insert(id.clone());
            (keep.then_some(id), x)
        })
}

fn new_id(letter: char, next: &mut u32) -> String {
    let id = format!("{letter}{next}");
    *next += 1;
    id
}

/// The events of `part`, the skills that ran up to its end, and the prompts before it.
fn events_of(t: &Session, part: Part) -> (Vec<&Event>, Vec<String>, usize) {
    let to = part.to.min(t.events.len());
    let (mut done, mut out) = (0, Vec::new());
    let mut ran = t.ran_before.clone();
    add_skills(&mut ran, &t.events[..to]);
    for (k, e) in t.events[..to].iter().enumerate() {
        match k < part.from {
            true => done += usize::from(e.role == Role::User),
            false => out.push(e),
        }
    }
    (out, ran, done)
}

fn metrics(events: &[&Event]) -> String {
    let mut tools: Vec<(&str, usize)> = Vec::new();
    let mut calls: Vec<((&str, &str), usize)> = Vec::new();
    let (mut errors, mut recovered, mut stops) = (0, 0, 0);
    for e in events {
        match e.role {
            Role::Tool => {
                bump(&mut tools, e.tool.as_str());
                bump(&mut calls, (e.tool.as_str(), e.text.as_str()));
            }
            Role::Error => errors += 1,
            Role::Recovered => recovered += 1,
            Role::Interrupted => stops += 1,
            _ => {}
        }
    }
    tools.sort();
    let mut repeated: Vec<_> = calls.into_iter().filter(|c| c.1 > 1).collect();
    repeated.sort_by_key(|c| std::cmp::Reverse(c.1));
    repeated.truncate(5);
    let list = |items: Vec<String>| or_none(items.join(", "), "none");
    format!(
        "SESSION METRICS:\n- tool calls: {}\n- repeated calls: {}\n- tool errors: {errors}\n- calls that failed, then succeeded: {recovered}\n- interruptions by the user: {stops}\n\n",
        list(tools.iter().map(|(k, n)| format!("{k} {n}")).collect()),
        list(
            repeated
                .iter()
                .map(|((tool, text), n)| format!("{tool} `{}` x{n}", clip(text, 80)))
                .collect()
        ),
    )
}

fn bump<K: PartialEq>(counts: &mut Vec<(K, usize)>, key: K) {
    match counts.iter_mut().find(|(k, _)| *k == key) {
        Some((_, n)) => *n += 1,
        None => counts.push((key, 1)),
    }
}

/// The part as text for the model, whole.
fn render(t: &Session, events: &[&Event], ran: &[String], done: usize, to: usize) -> String {
    let mut s = format!("Session: {}\nProject: {}\n", t.id, t.cwd);
    if !t.title.is_empty() {
        s += &format!("Title: {}\n", t.title);
    }
    s += &format!(
        "Date: {}\n\nSKILLS THAT RAN: {}\n",
        head(t.start.as_deref().unwrap_or_default(), 10),
        or_none(ran.join(", "), "none")
    );
    // What a skill that ran is for; of the others the name alone, there are many.
    let (told, rest): (Vec<_>, Vec<_>) =
        (t.skills_listed.iter()).partition(|s| ran.contains(&s.name));
    for skill in told {
        s += &format!("- {}: {}\n", skill.name, skill.description);
    }
    let names: Vec<&str> = rest.iter().map(|s| s.name.as_str()).collect();
    if !names.is_empty() {
        s += &format!("\nOTHER SKILLS AVAILABLE: {}\n", names.join(", "));
    }
    let loaded = t.rules.partition_point(|file| file.at <= to);
    let outline = outline(&t.rules[..loaded]);
    if !outline.is_empty() {
        s += &format!("\nRULE FILES LOADED:\n{outline}");
    }
    s.push('\n');
    s += &metrics(events);
    if done > 0 {
        s += &format!("[... the first {done} prompts were reviewed before ...]\n");
    }
    s += &render_events(events, t.first_prompt + done);
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(prompts: usize) -> Session {
        Session {
            id: "s1".into(),
            start: Some("2026-01-02T10:00:00Z".into()),
            end: Some("2026-01-02T11:00:00Z".into()),
            prompts,
            events: (0..prompts)
                .map(|n| Event {
                    role: Role::User,
                    text: format!("prompt {n}"),
                    tool: String::new(),
                })
                .collect(),
            ..Session::default()
        }
    }

    fn assistant(text: &str) -> Event {
        Event {
            role: Role::Assistant,
            text: text.into(),
            tool: String::new(),
        }
    }

    const ANY: PromptLabels = PromptLabels {
        from: 0,
        to: u32::MAX,
    };

    fn record(answer: &str, prev: Option<&Record>) -> Record {
        match parse_miner_answer(answer, prev, NextIds::default(), ANY).unwrap() {
            MinerOutcome::Record(r) => r,
            MinerOutcome::Skip(why) => panic!("skipped: {why:?}"),
        }
    }

    fn reviewed(s: &Session) -> MinerCheckpoint {
        match plan_review(s, &Thresholds::default(), None, TriagePolicy::Off) {
            MinerPlan::Fresh { checkpoint, .. } => checkpoint,
            other => panic!("not a fresh review: {other:?}"),
        }
    }

    /// A transcript with every cut the resume path meets: between a call and its result, between
    /// a failure and its retry, a parallel overlap, interleaved failures of one call, and a
    /// compaction with a late result of a call issued before it.
    fn transcript() -> Vec<String> {
        let line = |v: serde_json::Value| format!("{v}\n");
        let prompt = |text: &str, minute: u32| {
            line(serde_json::json!({
                "type": "user", "timestamp": format!("2026-01-02T10:{minute:02}:00.000Z"),
                "message": {"role": "user", "content": text},
            }))
        };
        let calls = |ids: &[&str]| {
            let blocks: Vec<serde_json::Value> = ids
                .iter()
                .map(|id| serde_json::json!({"type": "tool_use", "id": id, "name": "Bash", "input": {"command": "cargo test"}}))
                .collect();
            line(serde_json::json!({"type": "assistant", "message": {"content": blocks}}))
        };
        let result = |id: &str, error: bool| {
            line(serde_json::json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": id, "is_error": error, "content": "out"},
            ]}}))
        };
        vec![
            prompt("fix the tests", 0),
            prompt("run all of them", 2),
            calls(&["a", "b"]),
            result("a", true),
            result("b", false),
            calls(&["c", "d"]),
            result("c", true),
            calls(&["e"]),
            result("d", true),
            result("e", false),
            prompt("and the docs", 5),
            calls(&["f"]),
            line(serde_json::json!({
                "type": "user", "timestamp": "2026-01-02T10:10:00.000Z", "isCompactSummary": true,
                "message": {"role": "user", "content": "This session is being continued..."},
            })),
            result("f", true),
            prompt("now the build", 12),
            prompt("the release build", 14),
            calls(&["g"]),
            result("g", false),
            prompt("ship it", 20),
            calls(&["h"]),
            result("h", true),
            calls(&["i"]),
            result("i", false),
        ]
    }

    #[test]
    fn a_resumed_review_covers_what_a_whole_review_covers_at_every_cut() {
        let lines = transcript();
        let whole = Session::read_claude_code("s", lines.concat().as_bytes()).pieces();
        // Each recovery, in order: the retry after the parallel overlap (e recovers c, not d)
        // and the retry after the last failure; none across the compaction.
        let recovered: Vec<usize> = whole
            .iter()
            .map(|p| {
                p.events
                    .iter()
                    .filter(|e| e.role == Role::Recovered)
                    .count()
            })
            .collect();
        assert_eq!(recovered, [1, 1]);
        for triage in [TriagePolicy::Off, TriagePolicy::Active] {
            let mut continued = BTreeSet::new();
            for cut in 0..=lines.len() {
                let prefix = Session::read_claude_code("s", lines[..cut].concat().as_bytes());
                for (old, new) in prefix.pieces().iter().zip(&whole) {
                    // Reading more of the file never rewrites what was read before.
                    assert_eq!(old.events[..], new.events[..old.events.len()], "cut {cut}");
                    let last = match plan_review(old, &Thresholds::default(), None, triage) {
                        MinerPlan::Fresh { checkpoint, .. } => checkpoint,
                        MinerPlan::TooShort => continue,
                        other => panic!("cut {cut}: {other:?}"),
                    };
                    let resumed = plan_review(new, &Thresholds::default(), Some(&last), triage);
                    let fresh = plan_review(new, &Thresholds::default(), None, triage);
                    let MinerPlan::Fresh {
                        checkpoint: whole_checkpoint,
                        ..
                    } = fresh
                    else {
                        panic!("cut {cut}: the whole piece is reviewed: {fresh:?}");
                    };
                    match resumed {
                        MinerPlan::UpToDate => assert_eq!(last, whole_checkpoint),
                        MinerPlan::Continue { part, checkpoint } => {
                            continued.insert((old.id.clone(), cut));
                            assert_eq!(part.from, old.events.len(), "cut {cut}");
                            assert_eq!(part.to, new.events.len(), "cut {cut}");
                            assert_eq!(checkpoint, whole_checkpoint, "cut {cut}");
                        }
                        other => panic!("cut {cut}, {triage:?}: {other:?}"),
                    }
                }
            }
            // Every cut inside the first piece's calls and results, the parallel overlap and
            // the interleaved failures included, resumes under either policy; so does every
            // cut of the second piece past its two prompts.
            let first: BTreeSet<_> = (2..=11).map(|cut| ("s".to_owned(), cut)).collect();
            let second: BTreeSet<_> = (16..lines.len())
                .map(|cut| ("s-c1".to_owned(), cut))
                .collect();
            assert!(continued.is_superset(&first), "{triage:?}: {continued:?}");
            assert!(continued.is_superset(&second), "{triage:?}: {continued:?}");
        }
    }

    #[test]
    fn a_replaced_record_never_gives_an_id_to_another_text() {
        let problem = |id: &str, what: &str| Problem {
            id: id.into(),
            what: what.into(),
            ..Problem::default()
        };
        let before = Record {
            problems: vec![problem("p0", "same"), problem("p1", "old text")],
            next_ids: NextIds {
                task: 0,
                problem: 2,
            },
            ..Record::default()
        };
        let after = Record {
            problems: vec![
                problem("p1", "new text"),
                problem("p4", "same"),
                problem("p5", "never given"),
            ],
            ..Record::default()
        }
        .replacing(&before);
        let ids: Vec<&str> = after.problems.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["p6", "p0", "p5"]);
        assert_eq!((after.next_ids.task, after.next_ids.problem), (0, 7));
    }

    #[test]
    fn same_miner_and_same_events_make_no_call() {
        let s = session(3);
        let last = reviewed(&s);
        assert_eq!(
            plan_review(&s, &Thresholds::default(), Some(&last), TriagePolicy::Off),
            MinerPlan::UpToDate
        );
    }

    #[test]
    fn appended_events_continue_also_without_a_new_prompt() {
        let s = session(3);
        let last = reviewed(&s);
        let mut grown = s.clone();
        grown.events.push(assistant("and then it failed"));
        match plan_review(
            &grown,
            &Thresholds::default(),
            Some(&last),
            TriagePolicy::Off,
        ) {
            MinerPlan::Continue { part, checkpoint } => {
                assert_eq!(part, Part { from: 3, to: 4 });
                assert_eq!(checkpoint.events, 4);
                assert_eq!(checkpoint, reviewed(&grown));
            }
            other => panic!("not a continuation: {other:?}"),
        }
    }

    #[test]
    fn a_checkpointed_piece_below_raised_thresholds_is_too_short() {
        let s = session(3);
        let last = reviewed(&s);
        let raised = Thresholds {
            min_prompts: 5,
            ..Thresholds::default()
        };
        assert_eq!(
            plan_review(&s, &raised, Some(&last), TriagePolicy::Off),
            MinerPlan::TooShort
        );
        let mut grown = s.clone();
        grown.events.push(assistant("and then it failed"));
        assert_eq!(
            plan_review(&grown, &raised, Some(&last), TriagePolicy::Off),
            MinerPlan::TooShort
        );
    }

    #[test]
    fn an_active_triage_leaves_only_a_piece_with_no_prompt_too_short() {
        let mut one = session(1);
        one.start = None;
        one.end = None;
        assert_eq!(
            plan_review(&one, &Thresholds::default(), None, TriagePolicy::Off),
            MinerPlan::TooShort
        );
        assert!(matches!(
            plan_review(&one, &Thresholds::default(), None, TriagePolicy::Active),
            MinerPlan::Fresh { .. }
        ));
        let backwards = Session {
            start: Some("2026-01-02T11:00:00Z".into()),
            end: Some("2026-01-02T10:00:00Z".into()),
            ..one.clone()
        };
        let none = Session { prompts: 0, ..one };
        for short in [none, backwards] {
            assert_eq!(
                plan_review(&short, &Thresholds::default(), None, TriagePolicy::Active),
                MinerPlan::TooShort
            );
        }
    }

    #[test]
    fn a_changed_prefix_reviews_the_whole_piece_again() {
        let s = session(3);
        let last = reviewed(&s);
        let mut changed = s.clone();
        changed.events[1].text = "prompt one, edited".into();
        changed.events.push(assistant("more"));
        assert!(matches!(
            plan_review(
                &changed,
                &Thresholds::default(),
                Some(&last),
                TriagePolicy::Off
            ),
            MinerPlan::Fresh {
                part: Part { from: 0, to: 4 },
                ..
            }
        ));
    }

    #[test]
    fn a_piece_whose_prompts_moved_in_the_session_is_reviewed_again() {
        let s = session(3);
        let last = reviewed(&s);
        let moved = Session {
            first_prompt: 1,
            ..s.clone()
        };
        assert!(matches!(
            plan_review(
                &moved,
                &Thresholds::default(),
                Some(&last),
                TriagePolicy::Off
            ),
            MinerPlan::Fresh {
                part: Part { from: 0, to: 3 },
                ..
            }
        ));
        let mut grown = moved;
        grown.events.push(assistant("more"));
        assert!(matches!(
            plan_review(
                &grown,
                &Thresholds::default(),
                Some(&last),
                TriagePolicy::Off
            ),
            MinerPlan::Fresh { .. }
        ));
    }

    #[test]
    fn another_miner_version_reviews_the_whole_piece_again() {
        let s = session(3);
        let mut last = reviewed(&s);
        last.miner_version = "0123456789ab".into();
        assert!(matches!(
            plan_review(&s, &Thresholds::default(), Some(&last), TriagePolicy::Off),
            MinerPlan::Fresh { .. }
        ));
        assert_eq!(
            plan_review(&session(1), &Thresholds::default(), None, TriagePolicy::Off),
            MinerPlan::TooShort
        );
    }

    #[test]
    fn a_fresh_review_never_gives_an_id_twice() {
        let floor = NextIds {
            task: 2,
            problem: 5,
        };
        let outcome = parse_miner_answer(
            r#"{"tasks": [{"id": "t0", "did": "built it"}], "problems": [{"id": "", "what": "flaky"}]}"#,
            None,
            floor,
            ANY,
        )
        .unwrap();
        let MinerOutcome::Record(r) = outcome else {
            panic!("skipped")
        };
        assert_eq!(r.tasks[0].id, "t2");
        assert_eq!(r.problems[0].id, "p5");
        assert_eq!(
            r.next_ids,
            NextIds {
                task: 3,
                problem: 6
            }
        );
    }

    #[test]
    fn the_content_hash_follows_the_text_not_its_whitespace() {
        let a = record(
            r#"{"tasks": [{"id": "", "did": "built  the\npage"}]}"#,
            None,
        );
        let b = record(r#"{"tasks": [{"id": "", "did": "built the page"}]}"#, None);
        let c = record(r#"{"tasks": [{"id": "", "did": "built the form"}]}"#, None);
        assert_eq!(a.tasks[0].content_hash, b.tasks[0].content_hash);
        assert_ne!(a.tasks[0].content_hash, c.tasks[0].content_hash);
        assert_eq!(a.tasks[0].content_hash.0.len(), 64);

        // The entries recompute it: a stored hash is never trusted.
        let mut forged = a.clone();
        forged.tasks[0].content_hash = ContentHash("forged".into());
        let origin = EntryOrigin {
            session: "s1".into(),
            day: "2026-01-02".into(),
            repo: String::new(),
            canonical_repo: None,
            person: "dev".into(),
        };
        assert_eq!(
            forged.entries(&origin)[0].content_hash,
            a.tasks[0].content_hash
        );
    }

    #[test]
    fn an_unknown_or_repeated_id_makes_a_new_entry() {
        let first = record(
            r#"{"tasks": [{"id": "", "did": "built the page"}, {"id": "", "did": "fixed the test"}]}"#,
            None,
        );
        assert_eq!(
            first
                .tasks
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["t0", "t1"]
        );

        let answer = r#"Here: {"tasks": [
            {"id": "t1", "did": "fixed the test, then the lint"},
            {"id": "t1", "did": "wrote the docs"},
            {"id": "t7", "did": "released it"},
            {"id": "t0", "did": ""}
        ], "problems": [{"id": "p3", "what": "the login expired", "quote": ["no", "again"]}]}"#;
        let second = record(answer, Some(&first));

        let ids: Vec<(&str, &str)> = second
            .tasks
            .iter()
            .map(|t| (t.id.as_str(), t.did.as_str()))
            .collect();
        assert_eq!(
            ids,
            [
                ("t1", "fixed the test, then the lint"),
                ("t2", "wrote the docs"),
                ("t3", "released it"),
            ]
        );
        assert_eq!(second.problems[0].id, "p0");
        assert_eq!(second.problems[0].quote, "no\nagain");
        assert_eq!(
            second.next_ids,
            NextIds {
                task: 4,
                problem: 1
            }
        );
    }

    #[test]
    fn a_skip_answer_drops_the_session() {
        let parse = |a: &str| parse_miner_answer(a, None, NextIds::default(), ANY);
        assert_eq!(
            parse(r#"{"skip": "Medical"}"#),
            Ok(MinerOutcome::Skip(SkipReason::Medical))
        );
        assert_eq!(
            parse(r#"{"skip": "internal company matters"}"#),
            Ok(MinerOutcome::Skip(SkipReason::InternalCompanyMatters))
        );
        assert_eq!(
            parse(r#"{"skip": "a secret", "tasks": []}"#),
            Ok(MinerOutcome::Skip(SkipReason::Private))
        );
    }

    #[test]
    fn an_answer_with_no_json_is_asked_once_more_and_a_second_fails_the_piece() {
        let answer = |asked, a: &str| miner_answer(asked, a, None, NextIds::default(), ANY);
        assert_eq!(answer(1, "I cannot tell."), Ok(MinerAnswer::AskAgain));
        assert!(matches!(
            answer(2, "I cannot tell."),
            Err(NocturneError::NoJson(_))
        ));
        assert_eq!(
            answer(2, r#"{"skip": "medical"}"#),
            Ok(MinerAnswer::Settled(MinerOutcome::Skip(
                SkipReason::Medical
            )))
        );
    }

    #[test]
    fn the_prompt_shows_the_part_and_the_last_record() {
        let mut s = session(12);
        s.events.insert(
            1,
            Event {
                role: Role::Tool,
                text: "release".into(),
                tool: "Skill".into(),
            },
        );
        let prev = record(r#"{"tasks": [{"id": "", "did": "ran a release"}]}"#, None);

        let prompt = miner_prompt(&s, Part { from: 11, to: 13 }, Some(&prev)).user;

        assert!(prompt.contains("SKILLS THAT RAN: release\n"));
        assert!(prompt.contains(
            "[... the first 10 prompts were reviewed before ...]\n[U10]: prompt 10\n[U11]: prompt 11\n"
        ));
        assert!(!prompt.contains("prompt 9"));
        assert!(prompt.ends_with(
            "RECORD FROM THE LAST REVIEW:\n{\"tasks\": [{\"id\": \"t0\", \"did\": \"ran a release\", \"skill\": \"\", \"steps\": \"\"}], \"problems\": []}\n"
        ));
    }

    #[test]
    fn the_instructions_are_the_system_part_and_the_same_for_every_call() {
        // A provider caches only an unchanged prefix: the instructions go in the system part,
        // identical for every session, and the user part holds only this call's data.
        let a = miner_prompt(&session(3), Part { from: 0, to: 3 }, None);
        let prev = record(r#"{"tasks": [{"id": "", "did": "ran a release"}]}"#, None);
        let b = miner_prompt(&session(12), Part { from: 11, to: 13 }, Some(&prev));

        assert_eq!(a.system, b.system);
        assert_ne!(a.user, b.user);
        assert!(a.system.contains(MINER));
        assert!(!a.user.contains(MINER) && !b.user.contains(MINER));
    }

    #[test]
    fn a_later_piece_labels_its_prompts_by_their_place_in_the_whole_session() {
        // The second piece of a session whose first piece had 5 prompts, reviewed from its
        // third prompt on.
        let piece = Session {
            first_prompt: 5,
            ..session(4)
        };
        let part = Part { from: 2, to: 4 };
        let prompt = miner_prompt(&piece, part, None).user;
        assert!(prompt.contains("\n[U7]: prompt 2\n[U8]: prompt 3\n"));
        assert!(!prompt.contains("[U6]"));
        assert_eq!(
            PromptLabels::of(&piece, part),
            PromptLabels { from: 7, to: 9 }
        );
    }

    #[test]
    fn a_risk_is_kept_as_a_problem_and_a_later_review_only_adds_to_the_risks() {
        let risk = |what: &str, readers: &str| {
            serde_json::json!({
                "kind": "audience", "what": what,
                "source": {"tool": "Read", "audience": "self", "trust": "trusted"},
                "sink": {"tool": "send_email", "call": "", "readers": readers},
            })
        };
        let review = |answer: Value, prev: Option<&Record>| match parse_miner_answer(
            &answer.to_string(),
            prev,
            NextIds::default(),
            ANY,
        ) {
            Ok(MinerOutcome::Record(record)) => record,
            other => panic!("{other:?}"),
        };
        let first = review(
            serde_json::json!({
                "problems": [{"id": "", "what": "the build failed"}],
                "risks": [risk("a key was mailed", "public"), risk("a note to self", "self")],
            }),
            None,
        );
        let ids = |r: &Record| -> Vec<(String, bool)> {
            (r.problems.iter())
                .map(|p| (p.id.clone(), p.risk.is_some()))
                .collect()
        };
        assert_eq!(ids(&first), [("p0".into(), false), ("p1".into(), true)]);

        // The next review drops the problem, names the risk again, takes its id, and adds one.
        let second = review(
            serde_json::json!({
                "problems": [{"id": "p1", "what": "the deploy failed"}],
                "risks": [risk("a key was mailed", "public"), risk("a token was mailed", "public")],
            }),
            Some(&first),
        );
        assert_eq!(
            ids(&second),
            [
                ("p2".into(), false),
                ("p1".into(), true),
                ("p3".into(), true)
            ]
        );
        assert_eq!(second.problems[1], first.problems[1]);
    }

    #[test]
    fn an_entry_keeps_the_labels_of_its_part_and_the_prompts_it_had() {
        let labels = PromptLabels { from: 7, to: 9 };
        let prev = Record {
            tasks: vec![Task {
                id: "t0".into(),
                did: "built the page".into(),
                prompts: vec![2],
                ..Task::default()
            }],
            ..Record::default()
        };
        let answer = r#"{"tasks": [
            {"id": "t0", "did": "built the page and its form", "from": ["U8"]},
            {"id": "", "did": "fixed the test", "from": ["U9", "U6", "x", "U8", "[U7]", "U8", 7]}
        ], "problems": [{"id": "", "what": "the login expired"}]}"#;
        let MinerOutcome::Record(r) =
            parse_miner_answer(answer, Some(&prev), NextIds::default(), labels).unwrap()
        else {
            panic!("skipped")
        };
        assert_eq!(r.tasks[0].prompts, [2, 8]);
        // Out of the part, not a label, or named twice: dropped.
        assert_eq!(r.tasks[1].prompts, [7, 8]);
        assert!(r.problems[0].prompts.is_empty());

        let origin = EntryOrigin {
            session: "s1".into(),
            day: "2026-01-02".into(),
            repo: String::new(),
            canonical_repo: None,
            person: "dev".into(),
        };
        let entries = r.entries(&origin);
        assert_eq!(entries[1].prompts, [7, 8]);
        // The provenance is no part of the content: a re-mine naming other prompts keeps the hash.
        assert_eq!(
            r.tasks[0].content_hash,
            record(
                r#"{"tasks": [{"id": "", "did": "built the page and its form"}]}"#,
                None
            )
            .tasks[0]
                .content_hash
        );
    }
}
