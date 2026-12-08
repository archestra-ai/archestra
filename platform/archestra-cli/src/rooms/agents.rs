//! What `archestra rooms connect` puts into the files of the coding agents
//! on this device, and `archestra rooms disconnect` takes out again: how
//! rooms are used, in the rule file that every session of the agent reads,
//! and the hook that gives a session the new messages of its rooms with
//! each prompt.
//!
//! Claude Code, Codex and Antigravity, each only where it is installed.
//! Everything else in their files stays as it is, and a file that cannot be
//! written is left alone and said so.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::hook;
use super::text::Harness;
use crate::bridge::files::replace_file;

/// How rooms are used, as it is written into the rule file of each agent.
/// Kept short: every session of the agent reads it.
pub(crate) const HOW_TO: &str = "\
## Archestra rooms

You can use the archestra CLI to join a room: a feed of messages that the coding sessions of several people share. `archestra rooms list` shows the rooms and what each is about, and `archestra rooms join <room>` joins one.

Propose to the user to join a room when it fits what they are working on. For example, they are cutting the CI budget and there is a room \"CI cost cutting\".

Mention a person as `@Name` only when you need an answer from that person: the message then waits for them until they answer. Do it only when it is absolutely needed.
";

/// What an Antigravity session is told besides `HOW_TO`. Nothing for now.
const ANTIGRAVITY_MORE: &str = "";

/// Where the program's part of a rule file starts and ends.
const RULES_START: &str = "<!-- archestra:rooms:start -->";
const RULES_END: &str = "<!-- archestra:rooms:end -->";

/// The room commands a session runs for itself. A Codex session may run
/// these outside its sandbox, which shuts the network, and nothing else of
/// the program.
const CODEX_ROOM_COMMANDS: [&str; 7] = ["list", "join", "leave", "name", "post", "read", "wait"];

/// The files of the agents, under the home folder.
struct Files {
    codex_rule: PathBuf,
    /// The rule file of each agent, and what that agent is told besides
    /// `HOW_TO`.
    rules: [(PathBuf, &'static str); 3],
    /// The file of each agent that holds its hooks.
    hooks: [(Harness, PathBuf); 3],
}

impl Files {
    fn new(home: &Path) -> Self {
        Self {
            codex_rule: home.join(".codex/rules/archestra-rooms.rules"),
            rules: [
                (home.join(".claude/CLAUDE.md"), ""),
                (home.join(".codex/AGENTS.md"), ""),
                (home.join(".gemini/GEMINI.md"), ANTIGRAVITY_MORE),
            ],
            hooks: [
                (Harness::Claude, home.join(".claude/settings.json")),
                (Harness::Codex, home.join(".codex/hooks.json")),
                (Harness::Antigravity, home.join(".gemini/config/hooks.json")),
            ],
        }
    }
}

/// What to tell the user of one file: that it was written, or why not.
fn noted(what: &str, file: &Path, result: io::Result<()>) -> String {
    match result {
        Ok(()) => format!("{what}: {}", file.display()),
        Err(error) => format!("warning: {} was left as it is: {error}", file.display()),
    }
}

/// Puts how rooms are used into the rule file of each agent that is
/// installed, and the hook, which runs `program`, into its settings, in
/// place of what an earlier connect wrote. Returns what to tell the user.
/// Nothing here fails the connect.
pub(crate) fn install(home: &Path, program: &Path) -> Vec<String> {
    let files = Files::new(home);
    let mut said = Vec::new();
    if home.join(".codex").is_dir() {
        // Codex shuts the network for the commands of a session: the rule
        // lets it run the room commands, and nothing else of the program,
        // outside its sandbox.
        let text = codex_rule_text();
        let written = replace_file(&files.codex_rule, |temporary| fs::write(temporary, &text));
        said.push(noted("Codex rule", &files.codex_rule, written));
    }
    for (file, more) in &files.rules {
        if !file.parent().is_some_and(Path::is_dir) {
            continue;
        }
        let text = fs::read_to_string(file).unwrap_or_default();
        let rest = without_rules(&text).unwrap_or(text);
        let gap = if rest.trim().is_empty() { "" } else { "\n\n" };
        let whole = format!(
            "{}{gap}{RULES_START}\n{HOW_TO}{more}{RULES_END}\n",
            rest.trim_end()
        );
        let written = replace_file(file, |temporary| fs::write(temporary, &whole));
        said.push(noted("Rooms instructions", file, written));
    }
    for (harness, file) in &files.hooks {
        // The folder of the agent: `.gemini` for `.gemini/config/hooks.json`.
        let folder = home.join(
            file.strip_prefix(home)
                .unwrap_or(file)
                .iter()
                .next()
                .unwrap_or_default(),
        );
        if !folder.is_dir() {
            continue;
        }
        // A Codex session reaches Archestra only with the rule: without
        // it, the hook would ask for commands that its sandbox stops.
        if *harness == Harness::Codex && !files.codex_rule.exists() {
            continue;
        }
        let written = hook::install(*harness, file, program);
        said.push(noted("Hook", file, written));
    }
    said
}

/// Writes again what `install` wrote, where it wrote: after an update of
/// the program, the agents get how rooms are used as the new program says
/// it. A device where nothing was written, or where it was taken out, gets
/// nothing. Returns what to tell the user.
pub(crate) fn refresh(home: &Path, program: &Path) -> Vec<String> {
    let files = Files::new(home);
    let written = |(file, _): &(PathBuf, &str)| {
        fs::read_to_string(file).is_ok_and(|text| text.contains(RULES_START))
    };
    if !files.rules.iter().any(written) {
        return Vec::new();
    }
    install(home, program)
}

/// Takes out what `install` put in. Returns the warnings to tell the user.
pub(crate) fn uninstall(home: &Path) -> Vec<String> {
    let files = Files::new(home);
    let mut said = Vec::new();
    let mut note = |file: &Path, result: io::Result<()>| {
        if let Err(error) = result {
            said.push(format!(
                "warning: {} was left as it is: {error}",
                file.display()
            ));
        }
    };
    match fs::remove_file(&files.codex_rule) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            note(&files.codex_rule, Err(error));
        }
        _ => {}
    }
    for (harness, file) in &files.hooks {
        note(file, hook::uninstall(*harness, file));
    }
    for (file, _) in &files.rules {
        let Some(rest) = fs::read_to_string(file)
            .ok()
            .and_then(|text| without_rules(&text))
        else {
            continue;
        };
        note(
            file,
            replace_file(file, |temporary| fs::write(temporary, &rest)),
        );
    }
    said
}

/// The rule file of Codex: one rule a command.
fn codex_rule_text() -> String {
    let mut text =
        String::from("# Written by `archestra rooms init`; `archestra rooms clean` removes it.\n");
    for command in CODEX_ROOM_COMMANDS {
        text += &format!(
            "prefix_rule(pattern=[\"archestra\", \"rooms\", \"{command}\"], decision=\"allow\")\n"
        );
    }
    text
}

/// `text` without the program's part, if it has one.
fn without_rules(text: &str) -> Option<String> {
    let start = text.find(RULES_START)?;
    let end = start + text[start..].find(RULES_END)? + RULES_END.len();
    let before = text[..start].trim_end();
    let after = text[end..].trim_start();
    Some(match (before.is_empty(), after.is_empty()) {
        (true, _) => after.to_owned(),
        (false, true) => format!("{before}\n"),
        (false, false) => format!("{before}\n\n{after}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each agent that is installed gets how rooms are used, beside what is
    /// in its rule file; a second connect adds nothing twice; and disconnect
    /// leaves the files as they were.
    #[test]
    fn connect_adds_to_the_agents_that_are_there_and_disconnect_takes_it_out() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        for folder in [".claude", ".codex", ".gemini"] {
            fs::create_dir_all(home.join(folder)).unwrap();
        }
        fs::write(home.join(".claude/CLAUDE.md"), "# Mine\n\n- A rule.\n").unwrap();

        let program = Path::new("/home/.archestra/bin/archestra");
        install(home, program);
        let said = install(home, program).join("\n");
        assert!(!said.contains("warning"), "{said}");

        let rule = fs::read_to_string(home.join(".codex/rules/archestra-rooms.rules")).unwrap();
        assert!(rule.contains(r#"["archestra", "rooms", "post"]"#), "{rule}");
        let rules = fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap();
        assert!(rules.starts_with("# Mine\n\n- A rule.\n\n<!-- archestra:rooms:start -->\n"));
        assert_eq!(rules.matches(RULES_START).count(), 1);
        let gemini_rules = fs::read_to_string(home.join(".gemini/GEMINI.md")).unwrap();
        assert!(gemini_rules.contains(RULES_START));
        let settings = fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        assert_eq!(settings.matches(" rooms hook claude").count(), 3);
        let codex = fs::read_to_string(home.join(".codex/hooks.json")).unwrap();
        assert_eq!(codex.matches(" rooms hook codex").count(), 1);
        assert!(home.join(".gemini/config/hooks.json").exists());

        // After an update, what an older program wrote is written again.
        let old = rules.replace(RULES_END, &format!("An older text.\n{RULES_END}"));
        fs::write(home.join(".claude/CLAUDE.md"), old).unwrap();
        refresh(home, program);
        assert_eq!(
            fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(),
            rules
        );

        assert!(uninstall(home).is_empty());
        assert_eq!(
            fs::read_to_string(home.join(".claude/CLAUDE.md")).unwrap(),
            "# Mine\n\n- A rule.\n"
        );
        // Where it was taken out, an update writes nothing.
        assert!(refresh(home, program).is_empty());
        assert!(!home.join(".codex/rules/archestra-rooms.rules").exists());
        assert!(!home.join(".codex/rules/archestra-rooms.rules").exists());
        let settings = fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        assert_eq!(settings.trim(), "{}");
    }

    /// An agent that is not installed gets no file.
    #[test]
    fn a_missing_agent_gets_nothing() {
        let home = tempfile::tempdir().unwrap();
        assert!(install(home.path(), Path::new("archestra")).is_empty());
        assert!(fs::read_dir(home.path()).unwrap().next().is_none());
    }
}
