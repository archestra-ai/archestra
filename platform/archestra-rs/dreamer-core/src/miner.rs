//! The Miner: reviews one session in parts of `REVIEW_EVERY` typed prompts and keeps its record,
//! the tasks and the problems of the session. The host calls the model for each part.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::DreamerError;
use crate::entry::{Entry, EntryKind, EntryOrigin, project};
use crate::prompts::MINER;
use crate::session::{Event, Role, Session};
use crate::text::{
    chars, clip, head, is_space, json_object, objects, python_json, strip, tail, text_of, truthy,
};

// Thresholds of the Miner. The numbers are psylocibin's defaults (src/config.rs).
pub(crate) const MIN_PROMPTS: usize = 2; // a session gets a record from this many typed prompts,
pub(crate) const MIN_MINUTES: usize = 1; // and when it lasted this many minutes
pub(crate) const REVIEW_EVERY: usize = 10; // typed prompts in one review of a session
pub(crate) const MAX_TRANSCRIPT: usize = 80000; // characters of one part of a session in a prompt; tool calls are cut first

/// One review of a session: the typed prompts after the first `done`, up to prompt `upto`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Part {
    pub done: usize,
    pub upto: usize,
}

/// A task of a record: a piece of work the person asked for.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    pub did: String,
    pub skill: String,
    pub steps: String,
}

/// A problem of a record: something that went wrong, or how the person wants the work done.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Problem {
    pub id: String,
    pub what: String,
    pub quote: String,
    pub skill: String,
    pub needed: String,
}

/// The record of one session: its tasks and its problems.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub tasks: Vec<Task>,
    pub problems: Vec<Problem>,
    /// The numbers of the next new ids, `t<task>` and `p<problem>`: an id is never given twice
    /// in one session, also when the model drops an entry.
    #[serde(default)]
    pub next_ids: NextIds,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NextIds {
    pub task: u32,
    pub problem: u32,
}

/// Why the Miner skipped a session. Nothing of a skipped session is kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
#[serde(rename_all = "snake_case")]
pub enum MinerOutcome {
    /// The whole record so far, new entries with their ids.
    Record(Record),
    /// The session is private: drop it and the record so far.
    Skip(SkipReason),
}

/// The parts to review a session in, in order; none when the session is below `MIN_PROMPTS`
/// typed prompts or `MIN_MINUTES` minutes.
pub fn parts(session: &Session) -> Vec<Part> {
    if session.prompts < MIN_PROMPTS || session.minutes() < MIN_MINUTES as f64 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut done = 0;
    while done < session.prompts {
        let upto = (done + REVIEW_EVERY).min(session.prompts);
        out.push(Part { done, upto });
        done = upto;
    }
    out
}

/// The Miner's prompt for one part. `prev` is the record of the last accepted review, if any.
pub fn miner_prompt(session: &Session, part: Part, prev: Option<&Record>) -> String {
    // The last part also takes what follows its last prompt.
    let upto = if part.upto < session.prompts {
        part.upto
    } else {
        usize::MAX
    };
    let (events, ran) = events_of(session, part.done, upto);
    let record = match prev {
        Some(r) => python_json(&RecordView {
            tasks: &r.tasks,
            problems: &r.problems,
        }),
        None => "(none)".to_owned(),
    };
    format!(
        "{MINER}\n\nSESSION (since the last review):\n{}\n\nRECORD FROM THE LAST REVIEW:\n{record}\n",
        render(session, &events, &ran, part.done)
    )
}

/// Reads the Miner's answer for one part. An entry that keeps an id of `prev` keeps it; an entry
/// with an id that `prev` does not have, or with an id used twice, is a new entry and gets the
/// next free id.
pub fn parse_miner_answer(
    answer: &str,
    prev: Option<&Record>,
) -> Result<MinerOutcome, DreamerError> {
    let d = json_object(answer).ok_or_else(|| DreamerError::no_json(answer))?;
    if truthy(d.get("skip")) {
        let why = text_of(d.get("skip")).to_lowercase();
        let reason = match why.as_str() {
            "medical" => SkipReason::Medical,
            "personal data" => SkipReason::PersonalData,
            "private life" => SkipReason::PrivateLife,
            "finances" => SkipReason::Finances,
            "internal company matters" => SkipReason::InternalCompanyMatters,
            _ => SkipReason::Private,
        };
        return Ok(MinerOutcome::Skip(reason));
    }
    let empty = Record::default();
    let prev = prev.unwrap_or(&empty);
    let mut next = prev.next_ids;

    let known: HashSet<&str> = prev.tasks.iter().map(|x| x.id.as_str()).collect();
    let tasks = rows(&d, "tasks", "did", &known)
        .map(|(id, x)| Task {
            id: id.unwrap_or_else(|| new_id('t', &mut next.task)),
            did: text_of(x.get("did")),
            skill: text_of(x.get("skill")),
            steps: text_of(x.get("steps")),
        })
        .collect();
    let known: HashSet<&str> = prev.problems.iter().map(|x| x.id.as_str()).collect();
    let problems = rows(&d, "problems", "what", &known)
        .map(|(id, x)| Problem {
            id: id.unwrap_or_else(|| new_id('p', &mut next.problem)),
            what: text_of(x.get("what")),
            quote: text_of(x.get("quote")),
            skill: text_of(x.get("skill")),
            needed: text_of(x.get("needed")),
        })
        .collect();
    Ok(MinerOutcome::Record(Record {
        tasks,
        problems,
        next_ids: next,
    }))
}

impl Record {
    /// The tasks and the problems of the record as entries for the Grouper, tasks first.
    pub fn entries(&self, origin: &EntryOrigin) -> Vec<Entry> {
        let short = head(&origin.session, 8);
        let entry = |id: &str, kind, text: &str, quote: &str, needed: &str, skill: &str| Entry {
            id: format!("{short}:{id}"),
            kind,
            session: origin.session.clone(),
            day: origin.day.clone(),
            repo: origin.repo.clone(),
            project: project(&origin.repo),
            person: origin.person.clone(),
            text: text.to_owned(),
            quote: quote.to_owned(),
            needed: needed.to_owned(),
            skill: skill.to_owned(),
        };
        let tasks = self
            .tasks
            .iter()
            .map(|x| entry(&x.id, EntryKind::Task, &x.did, "", &x.steps, &x.skill));
        let problems = self.problems.iter().map(|x| {
            entry(
                &x.id,
                EntryKind::Problem,
                &x.what,
                &x.quote,
                &x.needed,
                &x.skill,
            )
        });
        tasks.chain(problems).collect()
    }
}

/// The record as the prompt shows it: without `next_ids`.
#[derive(Serialize)]
struct RecordView<'a> {
    tasks: &'a [Task],
    problems: &'a [Problem],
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

/// The events after the first `done` typed prompts, up to prompt `upto`, and the skills that ran so far.
fn events_of(t: &Session, done: usize, upto: usize) -> (Vec<&Event>, Vec<String>) {
    let (mut seen, mut out, mut ran) = (0, Vec::new(), Vec::<String>::new());
    for e in &t.events {
        if e.role == Role::User {
            seen += 1;
        }
        if seen > upto {
            break;
        }
        let name = match e.role {
            Role::Tool if e.tool == "Skill" => strip(&e.text).to_owned(),
            Role::User if e.text.starts_with('/') => e
                .text
                .split(is_space)
                .next()
                .map(|w| w[1..].to_owned())
                .unwrap_or_default(),
            _ => String::new(),
        };
        if !name.is_empty() && !ran.contains(&name) {
            ran.push(name);
        }
        if done < seen {
            out.push(e);
        }
    }
    (out, ran)
}

fn metrics(events: &[&Event]) -> String {
    let mut tools: Vec<(&str, usize)> = Vec::new();
    let mut calls: Vec<((&str, &str), usize)> = Vec::new();
    let (mut errors, mut stops) = (0, 0);
    for e in events {
        match e.role {
            Role::Tool => {
                bump(&mut tools, e.tool.as_str());
                bump(&mut calls, (e.tool.as_str(), e.text.as_str()));
            }
            Role::Error => errors += 1,
            Role::Interrupted => stops += 1,
            _ => {}
        }
    }
    tools.sort();
    let mut repeated: Vec<_> = calls.into_iter().filter(|c| c.1 > 1).collect();
    repeated.sort_by_key(|c| std::cmp::Reverse(c.1));
    repeated.truncate(5);
    let list = |items: Vec<String>| {
        if items.is_empty() {
            "none".to_owned()
        } else {
            items.join(", ")
        }
    };
    format!(
        "SESSION METRICS:\n- tool calls: {}\n- repeated calls: {}\n- tool errors: {errors}\n- interruptions by the user: {stops}\n\n",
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

fn render(t: &Session, events: &[&Event], ran: &[String], done: usize) -> String {
    let mut top = format!("Session: {}\nProject: {}\n", t.id, t.cwd);
    if !t.title.is_empty() {
        top += &format!("Title: {}\n", t.title);
    }
    top += &format!(
        "Date: {}\n\nSKILLS THAT RAN: {}\n\n",
        head(t.start.as_deref().unwrap_or_default(), 10),
        if ran.is_empty() {
            "none".to_owned()
        } else {
            ran.join(", ")
        }
    );
    top += &metrics(events);
    if done > 0 {
        top += &format!("[... the first {done} prompts were reviewed before ...]\n");
    }
    let mut s = String::new();
    for (tools, user_max, assistant_max) in
        [(true, 1500, 400), (false, 1000, 200), (false, 600, 120)]
    {
        s = top.clone();
        for e in events {
            match e.role {
                Role::User => s += &format!("[User]: {}\n", clip(&e.text, user_max)),
                Role::Interrupted => s += &format!("[User]: {}\n", e.text),
                Role::Assistant => {
                    s += &format!("[Assistant]: {}\n", clip(&e.text, assistant_max));
                }
                Role::Tool if tools || e.tool == "Skill" => {
                    s += &format!("[Tool: {}] {}\n", e.tool, e.text);
                }
                Role::Error if tools => {
                    s += &format!("[Tool error]: {}\n", clip(strip(&e.text), 200));
                }
                _ => {}
            }
        }
        if chars(&s) <= MAX_TRANSCRIPT {
            return s;
        }
    }
    let head_len = MAX_TRANSCRIPT * 2 / 3;
    format!(
        "{}\n\n[... middle of session omitted ...]\n\n{}",
        head(&s, head_len),
        tail(&s, MAX_TRANSCRIPT - head_len)
    )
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

    fn record(answer: &str, prev: Option<&Record>) -> Record {
        match parse_miner_answer(answer, prev).unwrap() {
            MinerOutcome::Record(r) => r,
            MinerOutcome::Skip(why) => panic!("skipped: {why:?}"),
        }
    }

    #[test]
    fn a_session_is_reviewed_in_parts_of_ten_prompts() {
        assert_eq!(
            parts(&session(23)),
            vec![
                Part { done: 0, upto: 10 },
                Part { done: 10, upto: 20 },
                Part { done: 20, upto: 23 }
            ]
        );
        assert_eq!(parts(&session(1)), vec![]);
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
        assert_eq!(
            parse_miner_answer(r#"{"skip": "Medical"}"#, None),
            Ok(MinerOutcome::Skip(SkipReason::Medical))
        );
        assert_eq!(
            parse_miner_answer(r#"{"skip": "internal company matters"}"#, None),
            Ok(MinerOutcome::Skip(SkipReason::InternalCompanyMatters))
        );
        assert_eq!(
            parse_miner_answer(r#"{"skip": "a secret", "tasks": []}"#, None),
            Ok(MinerOutcome::Skip(SkipReason::Private))
        );
        assert!(matches!(
            parse_miner_answer("I cannot tell.", None),
            Err(DreamerError::NoJson(_))
        ));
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

        let prompt = miner_prompt(&s, Part { done: 10, upto: 12 }, Some(&prev));

        assert!(prompt.starts_with(MINER));
        assert!(prompt.contains("SKILLS THAT RAN: release\n"));
        assert!(prompt.contains("[... the first 10 prompts were reviewed before ...]\n[User]: prompt 10\n[User]: prompt 11\n"));
        assert!(!prompt.contains("prompt 9"));
        assert!(prompt.ends_with(
            "RECORD FROM THE LAST REVIEW:\n{\"tasks\": [{\"id\": \"t0\", \"did\": \"ran a release\", \"skill\": \"\", \"steps\": \"\"}], \"problems\": []}\n"
        ));
    }

    #[test]
    fn a_long_part_loses_its_tool_calls_first() {
        let mut s = session(2);
        for _ in 0..400 {
            s.events.push(Event {
                role: Role::Tool,
                text: "x".repeat(199),
                tool: "Read".into(),
            });
        }

        let prompt = miner_prompt(&s, Part { done: 0, upto: 2 }, None);

        assert!(prompt.contains("- tool calls: Read 400\n"));
        assert!(prompt.contains("- repeated calls: Read `"));
        assert!(!prompt.contains("[Tool: Read]"));
    }
}
