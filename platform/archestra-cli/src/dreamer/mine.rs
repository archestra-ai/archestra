//! The Miner on this device: finds the Claude Code sessions, reviews each in
//! the parts that `dreamer_core` gives with one model call per part, and
//! makes the record that goes to Archestra.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, SystemTime};

use dreamer_core::{
    MinerOutcome, PIPELINE_VERSION, Part, Record, Role, SYSTEM, Session, SkipReason, miner_prompt,
    parse_miner_answer, project,
};
use tokio::io::AsyncWriteExt;

use super::api::RecordBody;

/// The model of the Miner's calls.
const MODEL: &str = "sonnet";
/// How long one model call may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Calls for one part: an answer with no JSON object is asked once more.
const ATTEMPTS: usize = 2;
/// The characters of the first prompt that name a session with no title.
const TITLE_CHARS: usize = 120;

/// The session files of Claude Code, `~/.claude/projects/*/<id>.jsonl`, the
/// one changed last first, with their ids.
pub(crate) fn session_files(home: &Path) -> Vec<(String, PathBuf)> {
    let projects = home.join(".claude").join("projects");
    let mut files: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    let folders = fs::read_dir(projects).into_iter().flatten().flatten();
    for folder in folders {
        let entries = fs::read_dir(folder.path()).into_iter().flatten().flatten();
        for entry in entries {
            let path = entry.path();
            let id = match path.file_name().and_then(|name| name.to_str()) {
                Some(name) => match name.strip_suffix(".jsonl") {
                    Some(id) => id.to_owned(),
                    None => continue,
                },
                None => continue,
            };
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                let changed = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                files.push((changed, id, path));
            }
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    files.into_iter().map(|(_, id, path)| (id, path)).collect()
}

/// Why a model call gave no answer. It never holds the text of the session
/// or of the answer.
#[derive(Debug, thiserror::Error)]
pub(crate) enum CallFailure {
    #[error("the claude command did not start: {0}")]
    NotStarted(std::io::Error),
    #[error("claude -p ended with {0}")]
    Exit(ExitStatus),
    #[error("claude -p took longer than 15 minutes")]
    TimedOut,
    #[error("claude -p gave output that is not its JSON")]
    Unreadable,
    #[error("claude -p answered with an error")]
    Error,
    #[error("the model's answer held no JSON object")]
    NoJson,
}

/// How the review of a session ended.
#[derive(Debug)]
pub(crate) enum Reviewed {
    /// The record after the last part.
    Record(Record),
    /// The model said the session is private.
    Private(SkipReason),
    /// A part got no answer after `ATTEMPTS` calls: the session keeps what
    /// it had.
    Failed(CallFailure),
}

/// Reviews `parts` of `session` one after the other, each from the record of
/// the part before (`record` for the first).
pub(crate) async fn review(
    session: &Session,
    parts: &[Part],
    mut record: Option<Record>,
    ask: impl AsyncFn(String) -> Result<String, CallFailure>,
) -> Reviewed {
    for &part in parts {
        let prompt = miner_prompt(session, part, record.as_ref());
        let mut outcome = Err(CallFailure::NoJson);
        for _ in 0..ATTEMPTS {
            outcome = match ask(prompt.clone()).await {
                Ok(answer) => {
                    parse_miner_answer(&answer, record.as_ref()).map_err(|_| CallFailure::NoJson)
                }
                Err(failure) => Err(failure),
            };
            if outcome.is_ok() {
                break;
            }
        }
        match outcome {
            Ok(MinerOutcome::Record(next)) => record = Some(next),
            Ok(MinerOutcome::Skip(why)) => return Reviewed::Private(why),
            Err(failure) => return Reviewed::Failed(failure),
        }
    }
    Reviewed::Record(record.unwrap_or_default())
}

/// One model call with `claude -p`: no tools, no settings, no MCP servers,
/// and the call is not kept as a session (it would be mined next time).
pub(crate) async fn ask_claude(prompt: String) -> Result<String, CallFailure> {
    let mut child = tokio::process::Command::new("claude")
        .args([
            "-p",
            "--model",
            MODEL,
            "--no-session-persistence",
            "--setting-sources",
            "",
            "--tools",
            "",
            "--strict-mcp-config",
            "--system-prompt",
            SYSTEM,
            "--output-format",
            "json",
        ])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(CallFailure::NotStarted)?;
    let mut stdin = child.stdin.take().expect("stdin is piped");
    let write = async move {
        // A call that stops reading fails below by its exit status.
        let _ = stdin.write_all(prompt.as_bytes()).await;
    };
    let run = async { tokio::join!(write, child.wait_with_output()).1 };
    let output = tokio::time::timeout(CALL_TIMEOUT, run)
        .await
        .map_err(|_| CallFailure::TimedOut)?
        .map_err(CallFailure::NotStarted)?;
    if !output.status.success() {
        return Err(CallFailure::Exit(output.status));
    }
    #[derive(serde::Deserialize)]
    struct Output {
        result: String,
        #[serde(default)]
        is_error: bool,
    }
    let answer: Output =
        serde_json::from_slice(&output.stdout).map_err(|_| CallFailure::Unreadable)?;
    if answer.is_error {
        return Err(CallFailure::Error);
    }
    Ok(answer.result)
}

/// The record of a reviewed session as it goes to Archestra; `repo` is the
/// git remote of its folder.
pub(crate) fn body(session: &Session, record: &Record, repo: String) -> RecordBody {
    let title = if session.title.is_empty() {
        let first = session.events.iter().find(|event| event.role == Role::User);
        first
            .map(|event| event.text.chars().take(TITLE_CHARS).collect())
            .unwrap_or_default()
    } else {
        session.title.clone()
    };
    RecordBody {
        session_id: session.id.clone(),
        project: project(&repo),
        repo,
        day: day(session),
        title,
        prompts_reviewed: session.prompts,
        miner_version: PIPELINE_VERSION.to_owned(),
        tasks: record.tasks.iter().map(Into::into).collect(),
        problems: record.problems.iter().map(Into::into).collect(),
        skipped: None,
    }
}

/// The record of a private session: why it was skipped, and nothing of its
/// text, its folder or its repo.
pub(crate) fn private_body(session: &Session, why: SkipReason) -> RecordBody {
    let reason = serde_json::to_value(why)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "private".to_owned());
    RecordBody {
        session_id: session.id.clone(),
        repo: String::new(),
        project: String::new(),
        day: day(session),
        title: String::new(),
        prompts_reviewed: session.prompts,
        miner_version: PIPELINE_VERSION.to_owned(),
        tasks: Vec::new(),
        problems: Vec::new(),
        skipped: Some(reason),
    }
}

/// The date of the session's last message.
fn day(session: &Session) -> String {
    let end = session.end.as_deref().unwrap_or_default();
    end.chars().take(10).collect()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use dreamer_core::Event;

    use super::*;

    /// A session of `prompts` made-up typed prompts over an hour.
    fn session(prompts: usize) -> Session {
        Session {
            id: "s1".into(),
            cwd: "/w/demo".into(),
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

    /// A model that gives these answers in turn, and the prompts it got.
    struct Model {
        answers: RefCell<Vec<Result<String, CallFailure>>>,
        prompts: RefCell<Vec<String>>,
    }

    impl Model {
        fn new(answers: Vec<Result<&str, CallFailure>>) -> Self {
            let answers = answers.into_iter().rev().map(|a| a.map(str::to_owned));
            Self {
                answers: RefCell::new(answers.collect()),
                prompts: RefCell::new(Vec::new()),
            }
        }

        async fn ask(&self, prompt: String) -> Result<String, CallFailure> {
            self.prompts.borrow_mut().push(prompt);
            self.answers.borrow_mut().pop().expect("an answer is left")
        }
    }

    const PARTS: [Part; 2] = [Part { done: 0, upto: 10 }, Part { done: 10, upto: 12 }];

    #[tokio::test]
    async fn each_part_goes_on_from_the_record_of_the_part_before() {
        let model = Model::new(vec![
            Ok(r#"{"tasks": [{"id": "", "did": "built the page"}]}"#),
            Ok(
                r#"{"tasks": [{"id": "t0", "did": "built the page"}, {"id": "", "did": "fixed a test"}]}"#,
            ),
        ]);
        let reviewed = review(&session(12), &PARTS, None, async |p| model.ask(p).await).await;

        let Reviewed::Record(record) = reviewed else {
            panic!("{reviewed:?}");
        };
        let ids: Vec<&str> = record.tasks.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["t0", "t1"]);
        let prompts = model.prompts.borrow();
        assert!(prompts[0].ends_with("RECORD FROM THE LAST REVIEW:\n(none)\n"));
        assert!(prompts[1].contains("\"did\": \"built the page\""));
    }

    #[tokio::test]
    async fn an_answer_with_no_json_is_asked_once_more_then_the_session_fails() {
        let model = Model::new(vec![
            Ok("Let me think."),
            Ok(r#"{"tasks": []}"#),
            Err(CallFailure::TimedOut),
            Ok("Still no JSON."),
        ]);
        let reviewed = review(&session(12), &PARTS, None, async |p| model.ask(p).await).await;

        assert!(matches!(reviewed, Reviewed::Failed(CallFailure::NoJson)));
        assert_eq!(model.prompts.borrow().len(), 4);
    }

    #[tokio::test]
    async fn a_private_session_stops_at_once() {
        let model = Model::new(vec![Ok(r#"{"skip": "medical"}"#)]);
        let reviewed = review(&session(12), &PARTS, None, async |p| model.ask(p).await).await;

        assert!(matches!(reviewed, Reviewed::Private(SkipReason::Medical)));
        let body = private_body(&session(12), SkipReason::PersonalData);
        assert_eq!(body.skipped.as_deref(), Some("personal data"));
        assert_eq!((body.title.as_str(), body.repo.as_str()), ("", ""));
    }

    #[test]
    fn a_session_with_no_title_is_named_by_its_first_prompt() {
        let mut s = session(2);
        s.events[0].text = "x".repeat(200);
        let body = body(
            &s,
            &Record::default(),
            "git@example.com:org/demo.git".into(),
        );
        assert_eq!(body.title, "x".repeat(TITLE_CHARS));
        assert_eq!(body.project, "demo");
        assert_eq!(body.day, "2026-01-02");
        assert_eq!(body.miner_version, PIPELINE_VERSION);
    }

    #[test]
    fn session_files_are_found_the_one_changed_last_first() {
        let home = tempfile::tempdir().unwrap();
        let folder = home.path().join(".claude").join("projects").join("-w-demo");
        fs::create_dir_all(&folder).unwrap();
        for (id, age) in [("old", 60), ("new", 0)] {
            let file = fs::File::create(folder.join(format!("{id}.jsonl"))).unwrap();
            file.set_modified(SystemTime::now() - Duration::from_secs(age))
                .unwrap();
        }
        fs::write(folder.join("notes.txt"), "").unwrap();

        let ids: Vec<String> = session_files(home.path())
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(ids, ["new", "old"]);
    }
}
