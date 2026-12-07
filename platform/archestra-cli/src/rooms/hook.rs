//! The hook: `archestra rooms hook <agent>`, which a coding agent runs with
//! each prompt of the person and after a session is compacted. What it
//! prints is added to what the session reads: the new messages of its
//! rooms, and the rooms it is asked to join. Claude Code also runs it in
//! the background when a turn ends: there it waits for a message that
//! mentions the session, and wakes the session with it.
//!
//! Here is how the report of each agent is read, how each is answered, and
//! how the hook is put into the settings of each agent and taken out.

use std::fs;
use std::io;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::text::Harness;
use crate::bridge::files::replace_file;

/// The Claude Code events the hook runs on, with their matcher.
const CLAUDE_EVENTS: [(&str, &str); 2] = [("UserPromptSubmit", ""), ("SessionStart", "compact")];

/// The Codex event the hook runs on.
const CODEX_EVENTS: [(&str, &str); 1] = [("UserPromptSubmit", "")];

/// The Antigravity events the hook runs on: the two before a call of the
/// model that can add to what the model reads.
const ANTIGRAVITY_EVENTS: [&str; 2] = ["SessionStart", "PreInvocation"];

/// The name of the hook in Antigravity's `hooks.json`.
const ANTIGRAVITY_HOOK: &str = "archestra-rooms";

/// Seconds an agent gives the hook.
const SECONDS: u64 = 10;

/// Seconds Claude Code gives the hook that waits after a turn: a little
/// more than the hook waits by itself.
const WAKE_SECONDS: u64 = 31 * 60;

/// When an agent runs the hook.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Event {
    /// With a prompt of the person.
    Prompt,
    /// The session starts, or starts again after it was compacted: it has
    /// forgotten its name and its rooms.
    Start,
    /// The turn of the session ended.
    Stop,
}

/// What an agent tells the hook.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Report {
    pub session: String,
    pub folder: String,
    pub event: Event,
}

/// The report of an agent, as it gives it on standard input. `None` for
/// input that is no report or that names no session.
pub(crate) fn report(harness: Harness, input: &str) -> Option<Report> {
    let Ok(Value::Object(theirs)) = serde_json::from_str(input) else {
        return None;
    };
    let text = |name: &str| {
        theirs
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };
    let (session, event, folder) = match harness {
        Harness::Antigravity => {
            let first = theirs
                .get("workspacePaths")
                .and_then(|paths| paths.get(0))
                .and_then(Value::as_str)
                .unwrap_or("");
            let folder = Some(text("cwd")).filter(|cwd| !cwd.is_empty());
            (
                text("conversationId"),
                text("hookEventName"),
                folder.unwrap_or_else(|| first.to_owned()),
            )
        }
        _ => (text("session_id"), text("hook_event_name"), text("cwd")),
    };
    if session.is_empty() {
        return None;
    }
    Some(Report {
        session,
        folder,
        event: match event.as_str() {
            "SessionStart" => Event::Start,
            "Stop" => Event::Stop,
            _ => Event::Prompt,
        },
    })
}

/// What the hook prints to add `text` to what the session reads. Claude
/// Code and Codex take the text as it is; Antigravity takes one system
/// message, and `{}` for nothing.
pub(crate) fn answer(harness: Harness, text: &str) -> String {
    match harness {
        Harness::Antigravity if text.is_empty() => "{}".to_owned(),
        Harness::Antigravity => {
            json!({"injectSteps": [{"systemMessage": {"systemMessage": text}}]}).to_string()
        }
        _ => text.to_owned(),
    }
}

/// The command an agent runs: this program, with the agent's word.
pub(crate) fn command(program: &Path, harness: Harness) -> String {
    let quote = if cfg!(windows) { '"' } else { '\'' };
    format!(
        "{quote}{}{quote} rooms hook {}",
        program.display(),
        harness.word()
    )
}

/// A hook command of the program's, wherever the program was when it was
/// put in.
fn is_ours(command: &str) -> bool {
    command.contains("archestra") && command.contains(" rooms hook ")
}

fn read(path: &Path) -> io::Result<Map<String, Value>> {
    let bad = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_owned());
    match fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Map::new()),
        Ok(text) => match serde_json::from_str(&text) {
            Ok(Value::Object(settings)) => Ok(settings),
            Ok(_) => Err(bad("it is not a JSON object")),
            Err(_) => Err(bad("it is not valid JSON")),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error),
    }
}

fn save(path: &Path, settings: Map<String, Value>) -> io::Result<()> {
    let text = serde_json::to_string_pretty(&Value::Object(settings)).map_err(io::Error::other)?;
    replace_file(path, |temporary| {
        fs::write(temporary, format!("{text}\n"))?;
        // The file keeps who may read it.
        match fs::metadata(path) {
            Ok(before) => fs::set_permissions(temporary, before.permissions()),
            Err(_) => Ok(()),
        }
    })
}

/// Takes the program's hooks out of `settings`, and what becomes empty.
fn remove_ours(settings: &mut Map<String, Value>) {
    let ours = |hook: &Value| {
        hook.get("command")
            .and_then(Value::as_str)
            .is_some_and(is_ours)
    };
    let Some(Value::Object(hooks)) = settings.get_mut("hooks") else {
        return;
    };
    for groups in hooks.values_mut() {
        let Value::Array(groups) = groups else {
            continue;
        };
        for group in groups.iter_mut() {
            if let Some(Value::Array(list)) = group.get_mut("hooks") {
                list.retain(|hook| !ours(hook));
            }
        }
        groups.retain(|group| {
            group
                .get("hooks")
                .and_then(Value::as_array)
                .is_none_or(|list| !list.is_empty())
        });
    }
    hooks.retain(|_, groups| groups.as_array().is_none_or(|groups| !groups.is_empty()));
    if hooks.is_empty() {
        settings.remove("hooks");
    }
}

/// Puts the hook into a file with the layout of the hooks in Claude Code's
/// settings, in place of one put in before. Everything else stays.
fn add(path: &Path, command: &str, events: &[(&str, &str)]) -> io::Result<()> {
    let bad = |what: String| io::Error::new(io::ErrorKind::InvalidData, what);
    let mut settings = read(path)?;
    remove_ours(&mut settings);
    let hooks = settings
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| bad("its \"hooks\" is not an object".to_owned()))?;
    for &(event, matcher) in events {
        let mut group =
            json!({"hooks": [{"type": "command", "command": command, "timeout": SECONDS}]});
        if !matcher.is_empty() {
            group["matcher"] = json!(matcher);
        }
        hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| bad(format!("its hooks.{event} is not a list")))?
            .push(group);
    }
    save(path, settings)
}

/// The hook as Antigravity's `hooks.json` holds it: under its name, the
/// command for each event.
fn antigravity_hook(command: &str) -> Value {
    let handlers = json!([{"type": "command", "command": command, "timeout": SECONDS}]);
    let events = ANTIGRAVITY_EVENTS.map(|event| (event.to_owned(), handlers.clone()));
    Value::Object(events.into_iter().collect())
}

/// Puts the hook into the settings file of an agent.
pub(crate) fn install(harness: Harness, path: &Path, program: &Path) -> io::Result<()> {
    let command = command(program, harness);
    match harness {
        Harness::Claude => {
            add(path, &command, &CLAUDE_EVENTS)?;
            // After a turn the hook runs in the background, and wakes the
            // session when it ends with exit code 2.
            let mut settings = read(path)?;
            let wake = json!({"hooks": [{"type": "command", "command": command, "asyncRewake": true, "timeout": WAKE_SECONDS}]});
            if let Some(Value::Object(hooks)) = settings.get_mut("hooks") {
                match hooks.entry("Stop").or_insert_with(|| json!([])) {
                    Value::Array(groups) => groups.push(wake),
                    _ => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "its hooks.Stop is not a list",
                        ));
                    }
                }
            }
            save(path, settings)
        }
        Harness::Codex => add(path, &command, &CODEX_EVENTS),
        Harness::Antigravity => {
            let mut hooks = read(path)?;
            hooks.insert(ANTIGRAVITY_HOOK.to_owned(), antigravity_hook(&command));
            save(path, hooks)
        }
    }
}

/// Takes the hook out of the settings file of an agent. No file, or a file
/// without the hook, is left as it is.
pub(crate) fn uninstall(harness: Harness, path: &Path) -> io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    let mut settings = read(path)?;
    let before = settings.clone();
    match harness {
        Harness::Antigravity => {
            settings.remove(ANTIGRAVITY_HOOK);
        }
        _ => remove_ours(&mut settings),
    }
    if settings == before {
        return Ok(());
    }
    save(path, settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hook_is_added_once_and_removed_and_the_rest_stays() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("settings.json");
        let theirs = r#"{"model": "opus", "hooks": {"UserPromptSubmit": [{"hooks": [{"type": "command", "command": "mine"}]}]}}"#;
        fs::write(&path, theirs).unwrap();
        let program = Path::new("/home/.archestra/bin/archestra");

        install(Harness::Claude, &path, program).unwrap();
        install(Harness::Claude, &path, program).unwrap();
        let settings: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let prompt = settings["hooks"]["UserPromptSubmit"].as_array().unwrap();
        assert_eq!(prompt.len(), 2);
        assert_eq!(
            prompt[1]["hooks"][0]["command"],
            command(program, Harness::Claude)
        );
        assert_eq!(settings["hooks"]["SessionStart"][0]["matcher"], "compact");
        let stop = settings["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop.len(), 1);
        assert_eq!(stop[0]["hooks"][0]["asyncRewake"], true);
        assert_eq!(settings["model"], "opus");

        uninstall(Harness::Claude, &path).unwrap();
        let settings: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(settings, serde_json::from_str::<Value>(theirs).unwrap());
    }

    #[test]
    fn antigravity_has_the_hook_under_its_name_and_is_answered_in_its_form() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("config/hooks.json");
        let program = Path::new("/home/.archestra/bin/archestra");
        uninstall(Harness::Antigravity, &path).unwrap();
        assert!(!path.exists());

        install(Harness::Antigravity, &path, program).unwrap();
        let hooks: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(
            hooks[ANTIGRAVITY_HOOK]["PreInvocation"][0]["command"]
                .as_str()
                .unwrap()
                .ends_with(" rooms hook antigravity")
        );
        uninstall(Harness::Antigravity, &path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().trim(), "{}");

        let theirs = json!({"conversationId": "c1", "hookEventName": "SessionStart", "workspacePaths": ["/w/blog"]});
        assert_eq!(
            report(Harness::Antigravity, &theirs.to_string()),
            Some(Report {
                session: "c1".to_owned(),
                folder: "/w/blog".to_owned(),
                event: Event::Start,
            })
        );
        assert_eq!(answer(Harness::Antigravity, ""), "{}");
        let answered: Value =
            serde_json::from_str(&answer(Harness::Antigravity, "a \"b\"")).unwrap();
        assert_eq!(
            answered["injectSteps"][0]["systemMessage"]["systemMessage"],
            "a \"b\""
        );
    }

    #[test]
    fn a_report_of_claude_code_names_the_session_and_its_folder() {
        let theirs = r#"{"session_id": "s1", "cwd": "/w/blog", "hook_event_name": "UserPromptSubmit", "prompt": "hi"}"#;
        assert_eq!(
            report(Harness::Claude, theirs),
            Some(Report {
                session: "s1".to_owned(),
                folder: "/w/blog".to_owned(),
                event: Event::Prompt,
            })
        );
        assert_eq!(report(Harness::Claude, "not json"), None);
        assert_eq!(report(Harness::Claude, "{}"), None);
        assert_eq!(answer(Harness::Claude, "text"), "text");
    }
}
