//! The skip list: the sessions that no upload sends, in the `skip:` part of
//! `~/.archestra/config.yaml`, the config file of the device. Its other
//! parts, such as `rooms:`, stay as they are. The person asks an agent with
//! [`agent_prompt`], which saves the list or gives it to paste, and it
//! applies to every later upload. The list is kept as YAML:
//!
//! ```yaml
//! skip:
//!   - project: sales          # customer names and deal terms
//!   - folder: ~               # sessions started in the home folder
//!   - folder: ~/personal/**   # this folder and every folder in it
//!   - session: 7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17
//! ```
//!
//! What an agent writes varies, so a pasted list is read line by line: a
//! `skip:` line, list marks, code fences and quotes are left aside, and the
//! reason may follow `#` or a dash: after a folder or file only `#` or a
//! long dash, and never inside quotes. A line that names nothing in quotes,
//! `project: ''`, is no rule. Each other line names one of:
//!
//! - `project`: the repo name, as the upload names it (the last part of
//!   the git remote of the folder the session ran in), or `no repo`.
//! - `folder`: the folder the session ran in. `~` is the home folder. It
//!   matches that folder only; with `/**` at its end, the folders in it
//!   too.
//! - `session`: the id of a session, the name of its file without
//!   `.jsonl`.
//! - `file`: a rule file or a skill that goes with the sessions, by its
//!   path; with `/**` at its end, every file in that folder.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::connect::files::write_private;

/// The file as a person reads it, on every system.
pub const SHOWN_PATH: &str = "~/.archestra/config.yaml";

/// The path of the skip list of `home`: the config file of the device.
pub fn path(home: &Path) -> PathBuf {
    crate::layout::device_config_path(home)
}

/// One line of the skip list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rule {
    Project(String),
    Folder(String),
    Session(String),
    /// A rule file or a skill.
    File(String),
}

impl Rule {
    fn key(&self) -> (&'static str, &str) {
        match self {
            Self::Project(value) => ("project", value),
            Self::Folder(value) => ("folder", value),
            Self::Session(value) => ("session", value),
            Self::File(value) => ("file", value),
        }
    }
}

/// The rules of the skip list. An empty list skips nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SkipList {
    pub rules: Vec<Rule>,
    /// Why each rule is there, in the order of the rules; "" for none.
    whys: Vec<String>,
}

/// What a session is, for the skip list.
#[derive(Debug, Clone, Copy)]
pub struct Subject<'a> {
    pub id: &'a str,
    pub project: &'a str,
    /// The folder the session ran in.
    pub cwd: &'a str,
}

impl SkipList {
    /// The skip list in this text. `Err`: why it is not one, for a person.
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut list = Self::default();
        for (number, (line, part)) in parts(text).into_iter().enumerate() {
            if part == Part::Other {
                continue;
            }
            match parse_line(line) {
                Ok(None) => {}
                Ok(Some((rule, why))) => list.push(rule, why),
                Err(()) => {
                    return Err(format!(
                        "Line {} is not a project, a folder or a session id: {}",
                        number + 1,
                        line.trim()
                    ));
                }
            }
        }
        Ok(list)
    }

    /// Adds a rule. One that names nothing leaves nothing out and could
    /// not be read back, so the list does not take it.
    fn push(&mut self, rule: Rule, why: &str) {
        if rule.key().1.trim().is_empty() {
            return;
        }
        self.rules.push(rule);
        self.whys.push(why.to_owned());
    }

    /// The list as the file keeps it: YAML, one rule a line, with its
    /// reason as a comment.
    fn to_yaml(&self) -> String {
        let mut text = "skip:\n".to_owned();
        for (rule, why) in self.rules.iter().zip(&self.whys) {
            let (key, value) = rule.key();
            text.push_str(&format!("  - {key}: {}", yaml_scalar(value)));
            if !why.is_empty() {
                text.push_str(&format!("  # {why}"));
            }
            text.push('\n');
        }
        text
    }

    /// The skip list of `home`: none when the file is not there.
    pub fn read(home: &Path) -> Result<Self, String> {
        Self::parse(
            &read_text(home)
                .map_err(|error| format!("archestra could not read {SHOWN_PATH}: {error}"))?,
        )
    }

    /// The upload leaves this session out.
    pub fn skips(&self, home: &Path, session: Subject<'_>) -> bool {
        self.rules.iter().any(|rule| match rule {
            Rule::Project(project) => project.trim() == session.project,
            Rule::Session(id) => id.trim() == session.id,
            Rule::Folder(folder) => folder_matches(home, folder, session.cwd),
            Rule::File(_) => false,
        })
    }

    /// The upload leaves out this rule file or skill, by its path from `~`.
    pub fn skips_file(&self, home: &Path, path: &str) -> bool {
        let path = expanded(home, path);
        self.rules.iter().any(|rule| match rule {
            Rule::File(file) => folder_matches(home, file, &path),
            _ => false,
        })
    }
}

/// The skip list part of the config file of `home`, or "" when there is
/// none.
pub fn read_text(home: &Path) -> io::Result<String> {
    Ok(parts(&read_file(home)?)
        .into_iter()
        .filter(|(_, part)| *part == Part::Skip)
        .map(|(line, _)| format!("{line}\n"))
        .collect::<String>()
        .trim_matches('\n')
        .to_owned()
        + "\n")
    .map(|text| if text == "\n" { String::new() } else { text })
}

/// The config file of `home`, or "" when it is not there.
fn read_file(home: &Path) -> io::Result<String> {
    match fs::read_to_string(path(home)) {
        Ok(text) => Ok(text),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(error),
    }
}

/// Writes the skip list of `home`, when the text is one, as YAML. `Err`:
/// why not, for a person.
pub fn write_text(home: &Path, text: &str) -> Result<(), String> {
    write_list(home, &SkipList::parse(text)?)
}

fn write_list(home: &Path, list: &SkipList) -> Result<(), String> {
    // A link, as dotfile managers make, stays a link: the file it names
    // gets the list.
    let path = path(home);
    let path = fs::canonicalize(&path).unwrap_or(path);
    let file = read_file(home)
        .map_err(|error| format!("archestra could not read {SHOWN_PATH}: {error}"))?;
    write_private(&path, with_list(&file, list).as_bytes())
        .map_err(|error| format!("archestra could not write {SHOWN_PATH}: {error}"))
}

/// The config file `file` with `list` in place of its skip list. The other
/// parts stay as they are, and so does the place of the skip list; a file
/// with none gets it at its end.
fn with_list(file: &str, list: &SkipList) -> String {
    let mut text = String::new();
    let mut written = false;
    for (line, part) in parts(file) {
        match part {
            Part::Other => {
                text.push_str(line);
                text.push('\n');
            }
            Part::Skip if !written => {
                text.push_str(&list.to_yaml());
                written = true;
            }
            Part::Skip => {}
        }
    }
    if !written {
        if !text.is_empty() && !text.ends_with("\n\n") {
            text.push('\n');
        }
        text.push_str(&list.to_yaml());
    }
    text
}

/// Which part of the config file a line is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Part {
    /// The skip list, or a pasted list with no `skip:`.
    Skip,
    /// Another part of the file, such as `rooms:`, from its key at the
    /// start of a line to the next line that starts with no space.
    Other,
}

/// Each line of a config file or of a pasted list, with its part. A line
/// starts another part when it starts with a key that is no rule and has
/// no value of its own on the line, or one in `{}` or `[]`: `rooms:`,
/// `rooms: {enabled: true}`. Blank lines and comments go with the part
/// before them; those at the start of the file stay where they are.
fn parts(text: &str) -> Vec<(&str, Part)> {
    let mut part = None;
    text.lines()
        .map(|line| {
            let top = !line.starts_with([' ', '\t']);
            let bare = line.trim();
            if !bare.is_empty() && !bare.starts_with('#') {
                if top {
                    part = Some(if is_other_key(bare) {
                        Part::Other
                    } else {
                        Part::Skip
                    });
                } else if part.is_none() {
                    part = Some(Part::Skip);
                }
            }
            (line, part.unwrap_or(Part::Other))
        })
        .collect()
}

/// A key of another part of the config file than the skip list.
fn is_other_key(line: &str) -> bool {
    let Some((key, value)) = line.split_once(':') else {
        return false;
    };
    let key = key.trim();
    let value = value.split(" #").next().unwrap_or_default().trim();
    !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        && !key.eq_ignore_ascii_case("skip")
        && !is_rule_key(&key.to_ascii_lowercase())
        && (value.is_empty() || value.starts_with(['{', '[']))
}

/// A key of a rule of the skip list.
fn is_rule_key(key: &str) -> bool {
    matches!(
        key,
        "project" | "folder" | "session" | "session id" | "file" | "rule file" | "skill"
    )
}

/// Adds the lines of a pasted skip list to the skip list of `home`. The
/// number of lines added.
pub fn add_text(home: &Path, text: &str) -> Result<usize, String> {
    let pasted = SkipList::parse(text)?;
    let mut list = SkipList::read(home)?;
    for (rule, why) in pasted.rules.iter().zip(&pasted.whys) {
        list.push(rule.clone(), why);
    }
    write_list(home, &list)?;
    Ok(pasted.rules.len())
}

/// Adds lines to the end of the skip list of `home`, each with its
/// reason. The lines that are there stay.
pub(crate) fn append(home: &Path, lines: &[(Rule, &str)]) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let mut list = SkipList::read(home)?;
    for (rule, why) in lines {
        list.push(rule.clone(), why);
    }
    write_list(home, &list)
}

/// One line of a pasted skip list: a rule and its reason, none for a line
/// with no rule (blank, a comment, `skip:`, a code fence, a key with empty
/// quotes), `Err` for a line that is not one.
fn parse_line(line: &str) -> Result<Option<(Rule, &str)>, ()> {
    let line = line.trim();
    let bare = line.trim_matches('`').trim();
    if bare.is_empty()
        || bare.starts_with('#')
        || line.starts_with("```")
        || bare.eq_ignore_ascii_case("skip:")
    {
        return Ok(None);
    }
    let line = line
        .trim_start_matches(['-', '*', '•', ' ', '\t'])
        .trim_matches('`');
    // A line with no key: a session id or a folder, then the reason.
    let (head, why) = split_reason(line, ANY_MARK);
    let head = unquoted(head.trim().trim_matches('`'));
    if is_session_id(&head) {
        return Ok(Some((Rule::Session(head), why)));
    }
    let (head, why) = split_reason(line, PATH_MARK);
    let head = unquoted(head.trim().trim_matches('`'));
    if is_path(&head) {
        return Ok(Some((Rule::Folder(head), why)));
    }
    let (key, rest) = line.split_once([':', '=']).ok_or(())?;
    let key = key.trim().trim_matches(['`', '*']).to_ascii_lowercase();
    let marks = match key.as_str() {
        "folder" | "file" | "rule file" | "skill" => PATH_MARK,
        _ => ANY_MARK,
    };
    let (value, why) = split_reason(rest, marks);
    let written = value.trim().trim_matches('`');
    let value = unquoted(written);
    let rule = match key.as_str() {
        "project" => Rule::Project(value),
        "folder" => Rule::Folder(if value.is_empty() {
            "~".to_owned()
        } else {
            value
        }),
        "session" | "session id" => Rule::Session(value),
        "file" | "rule file" | "skill" => Rule::File(value),
        _ => return Err(()),
    };
    if rule.key().1.trim().is_empty() {
        // `project: ''` names nothing, so it is no rule: an older program
        // wrote such a line. `project:` alone is a line that is not
        // finished.
        return if written.is_empty() {
            Err(())
        } else {
            Ok(None)
        };
    }
    Ok(Some((rule, why)))
}

/// An id as Claude Code names a session: a UUID.
fn is_session_id(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

/// A folder written alone: from `/`, from `~`, or from a drive letter.
fn is_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    text.starts_with(['/', '~'])
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
}

/// The instruction at the end of the prompt: where the agent saves the
/// skip list, and in which form, so that the dialog shows it at once.
pub fn save_instruction(home: &Path) -> String {
    format!(
        "Save the skip list to {} in this format: keep the lines that are there, add yours, and create the file if it is missing. Keep each reason to a few words. End your reply with the whole file in one yaml code block, with nothing after it.

skip:
  - project: <repo name>          # why
  - folder: <folder>              # why; <folder>/** for its subfolders too
  - session: <session id>         # why
  - file: <rule file or skill>    # why",
        crate::agent_files::tilde(home, &path(home))
    )
}

/// What starts the reason after a name: `#`, or a dash with spaces
/// around it.
const ANY_MARK: &[&str] = &[" #", " — ", " – ", " -- ", " - "];
/// What starts the reason after a path. A folder may have ` - ` or ` -- `
/// in its name, as in `Tax - 2026`, so only `#` and the long dashes do.
const PATH_MARK: &[&str] = &[" #", " — ", " – "];

/// The value and the reason after it, the reason after one of `marks`. A
/// value in quotes ends at its closing quote, so a mark inside it stays.
fn split_reason<'a>(rest: &'a str, marks: &[&str]) -> (&'a str, &'a str) {
    let start = rest.len() - rest.trim_start().len();
    if let Some(why) = rest[start..].strip_prefix('#')
        && (why.is_empty() || why.starts_with([' ', '\t']))
    {
        // No value: the reason comes at once, as in `project:  # why`. A
        // `#` with no space after it starts a name, as in `#1`.
        return (&rest[..start], why.trim());
    }
    let from = match rest[start..].chars().next() {
        Some(quote @ ('\'' | '"')) => {
            closing_quote(&rest[start + 1..], quote).map_or(start, |end| start + 1 + end + 1)
        }
        _ => start,
    };
    let at = marks
        .iter()
        .filter_map(|mark| rest[from..].find(mark).map(|at| (from + at, mark.len())))
        .min();
    match at {
        Some((at, len)) => (&rest[..at], rest[at + len..].trim_start_matches('#').trim()),
        None if from > start => {
            // After the closing quote, a reason with no space before it.
            let after = rest[from..].trim();
            let why = after.trim_start_matches(['#', '-', '—', '–']).trim();
            (&rest[..from], why)
        }
        None => (rest, ""),
    }
}

/// Where the closing quote is in `text`, the text after the opening one.
/// In single quotes `''` is a quote; in double quotes `\"` is.
fn closing_quote(text: &str, quote: char) -> Option<usize> {
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if quote == '"' && c == '\\' {
            chars.next();
        } else if c == quote {
            if quote == '\'' && chars.peek().is_some_and(|(_, next)| *next == '\'') {
                chars.next();
            } else {
                return Some(at);
            }
        }
    }
    None
}

/// A value without the quotes of YAML around it.
fn unquoted(value: &str) -> String {
    for quote in ['\'', '"'] {
        if let Some(inner) = value
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
        {
            return if quote == '\'' {
                inner.replace("''", "'")
            } else {
                inner.replace("\\\"", "\"").replace("\\\\", "\\")
            };
        }
    }
    value.to_owned()
}

/// A value as YAML takes it: quoted when it could be read as something
/// else.
fn yaml_scalar(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '~' | ' '))
        && !value.starts_with([' ', '-'])
        && !value.ends_with(' ')
        // A dash with a space before it could read as the start of a reason.
        && !value.contains(" -");
    if plain {
        value.to_owned()
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

/// `cwd` is the folder of the rule, or in it when the rule ends with
/// `/**`.
fn folder_matches(home: &Path, rule: &str, cwd: &str) -> bool {
    let rule = rule.trim();
    let (folder, nested) = match rule
        .strip_suffix("/**")
        .or_else(|| rule.strip_suffix("\\**"))
    {
        Some(folder) => (folder, true),
        None => (rule, false),
    };
    let folder = normal(&expanded(home, folder));
    let cwd = normal(cwd);
    if folder.is_empty() || cwd.is_empty() {
        return false;
    }
    cwd == folder
        || (nested
            && cwd
                .strip_prefix(&folder)
                .is_some_and(|rest| rest.starts_with('/') || folder.ends_with('/')))
}

/// A path with `~` at its start as the home folder.
fn expanded(home: &Path, path: &str) -> String {
    match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            format!("{}{rest}", home.to_string_lossy())
        }
        _ => path.to_owned(),
    }
}

/// A path to compare: `/` between its parts, no `/` at its end, and on
/// Windows in lower case.
fn normal(path: &str) -> String {
    let path = path.replace('\\', "/");
    let path = match path.trim_end_matches('/') {
        "" if path.starts_with('/') => "/".to_owned(),
        trimmed => trimmed.to_owned(),
    };
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

/// What the person asks an agent, so that it writes the skip list.
pub fn agent_prompt(home: &Path, product: &str) -> String {
    let projects = crate::agent_files::claude_dir(home).join("projects");
    format!(
        "Look through my Claude Code sessions in {}. Find the ones I shouldn't upload to {product}: customer data, secrets, personal things. Write them as a skip list: one line each, a project, folder or session id, and why.",
        crate::agent_files::tilde(home, &projects)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subject<'a>(id: &'a str, project: &'a str, cwd: &'a str) -> Subject<'a> {
        Subject { id, project, cwd }
    }

    #[test]
    fn the_skip_list_of_the_mockup_parses_with_its_comments() {
        let list = SkipList::parse(
            "skip:\n  - project: sales      # customer names\n  - folder: ~   # personal\n  - session: 7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17\n  - project: 2026\n",
        )
        .unwrap();
        assert_eq!(
            list.rules,
            [
                Rule::Project("sales".into()),
                Rule::Folder("~".into()),
                Rule::Session("7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17".into()),
                Rule::Project("2026".into()),
            ]
        );
        assert_eq!(SkipList::parse("").unwrap(), SkipList::default());
        assert_eq!(SkipList::parse("skip:\n").unwrap(), SkipList::default());
        assert_eq!(
            SkipList::parse("# nothing yet\n").unwrap(),
            SkipList::default()
        );
        let wrong = SkipList::parse("skip:\n  - repo: sales\n").unwrap_err();
        assert_eq!(
            wrong,
            "Line 2 is not a project, a folder or a session id: - repo: sales"
        );
    }

    #[test]
    fn ids_and_folders_with_no_key_read_as_sessions_and_folders() {
        let list = SkipList::parse(
            "2b54b9a9-cc30-458b-a767-343662c21515 — customer data: same text\n/Users/anna — personal: home-folder sessions\n- ~/notes # personal\n",
        )
        .unwrap();
        assert_eq!(
            list.rules,
            [
                Rule::Session("2b54b9a9-cc30-458b-a767-343662c21515".into()),
                Rule::Folder("/Users/anna".into()),
                Rule::Folder("~/notes".into()),
            ]
        );
        assert_eq!(
            list.to_yaml(),
            "skip:\n  - session: 2b54b9a9-cc30-458b-a767-343662c21515  # customer data: same text\n  - folder: /Users/anna  # personal: home-folder sessions\n  - folder: ~/notes  # personal\n"
        );
        // Prose is still not a rule.
        assert!(SkipList::parse("What's fine to upload:\n").is_err());
    }

    #[test]
    fn a_list_as_claude_writes_it_reads_without_yaml() {
        let list = SkipList::parse(
            "Here is the skip list:\n```yaml\nskip:\n  - project: sales      # customer names\n```\n- folder: ~/notes — personal\n* Session: `7c1e9a52` - OAuth token\nproject: \"infra\"\n",
        )
        .unwrap_err();
        assert!(list.starts_with("Line 1 "), "{list}");
        let list = SkipList::parse(
            "```yaml\nskip:\n  - project: sales      # customer names\n```\n- folder: ~/notes — personal\n* Session: `7c1e9a52` - OAuth token\nproject: \"infra\"\n",
        )
        .unwrap();
        assert_eq!(
            list.rules,
            [
                Rule::Project("sales".into()),
                Rule::Folder("~/notes".into()),
                Rule::Session("7c1e9a52".into()),
                Rule::Project("infra".into()),
            ]
        );
        // The file gets YAML, with the reasons as comments.
        assert_eq!(
            list.to_yaml(),
            "skip:\n  - project: sales  # customer names\n  - folder: ~/notes  # personal\n  - session: 7c1e9a52  # OAuth token\n  - project: infra\n"
        );
        assert_eq!(SkipList::parse(&list.to_yaml()).unwrap(), list);
    }

    #[test]
    fn each_rule_leaves_out_its_sessions_only() {
        let home = Path::new("/home/anna");
        let list = SkipList::parse(
            "skip:\n- project: sales\n- folder: ~\n- folder: ~/personal/**\n- session: s9\n",
        )
        .unwrap();
        let skips = |id, project, cwd| list.skips(home, subject(id, project, cwd));
        assert!(skips("s1", "sales", "/home/anna/code/sales"));
        assert!(!skips("s1", "sales-tools", "/home/anna/code/sales-tools"));
        // `~` is the home folder only, not the folders in it.
        assert!(skips("s2", "no repo", "/home/anna"));
        assert!(skips("s2", "no repo", "/home/anna/"));
        assert!(!skips("s2", "no repo", "/home/anna/code"));
        // `/**`: the folder and those in it.
        assert!(skips("s3", "no repo", "/home/anna/personal"));
        assert!(skips("s3", "no repo", "/home/anna/personal/taxes/2026"));
        assert!(!skips("s3", "no repo", "/home/anna/personalized"));
        assert!(skips("s9", "archestra", "/home/anna/code/archestra"));
        assert!(!skips("s8", "archestra", "/home/anna/code/archestra"));
        assert!(!SkipList::default().skips(home, subject("s1", "sales", "/home/anna")));
        // A file line leaves out a rule file or a skill, and no session.
        let files =
            SkipList::parse("- file: ~/.claude/CLAUDE.md\n- file: ~/.claude/skills/deploy/**\n")
                .unwrap();
        assert!(files.skips_file(home, "~/.claude/CLAUDE.md"));
        assert!(files.skips_file(home, "~/.claude/skills/deploy/SKILL.md"));
        assert!(!files.skips_file(home, "~/code/AGENTS.md"));
        assert!(!files.skips(home, subject("s1", "no repo", "/home/anna")));
    }

    #[test]
    fn a_written_skip_list_is_checked_first_and_kept_private() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(read_text(home.path()).unwrap(), "");
        assert!(write_text(home.path(), "skip:\n  - nope\n").is_err());
        assert!(!path(home.path()).exists());
        write_text(home.path(), "- project: sales").unwrap();
        assert_eq!(
            read_text(home.path()).unwrap(),
            "skip:\n  - project: sales\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(path(home.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// A `#` or a dash inside a quoted value, or a dash inside a path,
    /// is part of the name; the reason is what comes after.
    #[test]
    fn marks_inside_a_name_stay_in_it() {
        let list = SkipList::parse(concat!(
            "- folder: \"~/Documents/Tax - 2026\"  # taxes\n",
            "- folder: ~/work/client - acme/**  # a client\n",
            "- folder: '/Users/anna/Client #2/**' — a client\n",
            "- project: \"sales #2\" - deals\n",
            "- project: sales - deals\n",
            "/Users/anna/Tax - 2026 — personal\n",
        ))
        .unwrap();
        assert_eq!(
            list.rules,
            [
                Rule::Folder("~/Documents/Tax - 2026".into()),
                Rule::Folder("~/work/client - acme/**".into()),
                Rule::Folder("/Users/anna/Client #2/**".into()),
                Rule::Project("sales #2".into()),
                Rule::Project("sales".into()),
                Rule::Folder("/Users/anna/Tax - 2026".into()),
            ]
        );
        assert_eq!(
            list.whys,
            [
                "taxes", "a client", "a client", "deals", "deals", "personal"
            ]
        );
        // The file keeps them as they are when read again.
        assert_eq!(SkipList::parse(&list.to_yaml()).unwrap(), list);
    }

    /// The config file of the device has other parts: the skip list is
    /// read from its own, and a write changes that part only.
    #[test]
    fn the_other_parts_of_the_config_file_stay_as_they_are() {
        let home = tempfile::tempdir().unwrap();
        let config = path(home.path());
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        fs::write(
            &config,
            "# my device\nrooms:\n  enabled: true\n\nskip:\n  - project: sales  # deals\n\nother: {a: 1}\n",
        )
        .unwrap();
        assert_eq!(
            read_text(home.path()).unwrap(),
            "skip:\n  - project: sales  # deals\n"
        );

        add_text(home.path(), "- session: s1  # mine").unwrap();
        assert_eq!(
            fs::read_to_string(&config).unwrap(),
            "# my device\nrooms:\n  enabled: true\n\nskip:\n  - project: sales  # deals\n  - session: s1  # mine\nother: {a: 1}\n"
        );
        assert!(crate::rooms::enabled_in(home.path()));

        // A file with no skip list gets it at its end; one that Claude
        // gives back whole, with the other parts, is read for its list.
        fs::write(&config, "rooms: {enabled: true}\n").unwrap();
        write_text(
            home.path(),
            "rooms: {enabled: true}\nskip:\n  - folder: ~  # home\n",
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(&config).unwrap(),
            "rooms: {enabled: true}\n\nskip:\n  - folder: ~  # home\n"
        );
        assert!(crate::rooms::enabled_in(home.path()));
    }

    #[cfg(unix)]
    #[test]
    fn a_skip_list_that_is_a_link_stays_one() {
        let home = tempfile::tempdir().unwrap();
        let dotfiles = home.path().join("dotfiles");
        fs::create_dir_all(&dotfiles).unwrap();
        fs::create_dir_all(path(home.path()).parent().unwrap()).unwrap();
        let target = dotfiles.join("archestra.yaml");
        fs::write(&target, "skip:\n").unwrap();
        std::os::unix::fs::symlink(&target, path(home.path())).unwrap();

        write_text(home.path(), "- project: sales").unwrap();

        assert!(
            fs::symlink_metadata(path(home.path()))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "skip:\n  - project: sales\n"
        );
    }

    /// An older program wrote `project: ''` for a group with no name. The
    /// line names nothing, so it is no rule, and the list still reads.
    #[test]
    fn a_line_that_names_nothing_in_quotes_is_no_rule() {
        let home = tempfile::tempdir().unwrap();
        let config = path(home.path());
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        fs::write(
            &config,
            "skip:\n  - session: s1  # left out in an earlier review\n  - project: ''  # left out in an earlier review\n  - session: \"\"\n  - session: s2\n",
        )
        .unwrap();
        let list = SkipList::read(home.path()).unwrap();
        assert_eq!(
            list.rules,
            [Rule::Session("s1".into()), Rule::Session("s2".into())]
        );
        assert!(!list.skips(home.path(), subject("s3", "", "")));
        // The next write takes the line away.
        add_text(home.path(), "- project: sales").unwrap();
        assert_eq!(
            read_text(home.path()).unwrap(),
            "skip:\n  - session: s1  # left out in an earlier review\n  - session: s2\n  - project: sales\n"
        );
        // A key with nothing after it is a line that is not finished.
        assert_eq!(
            SkipList::parse("- session: s1\n- project:\n").unwrap_err(),
            "Line 2 is not a project, a folder or a session id: - project:"
        );
        // So is one with only its reason: the reason is no name.
        assert_eq!(
            SkipList::parse("- project:  # deals\n").unwrap_err(),
            "Line 1 is not a project, a folder or a session id: - project:  # deals"
        );
        // A `#` with no space after it starts the name, not the reason; a
        // folder with only its reason is the home folder, as `folder:` is.
        let named = SkipList::parse(concat!(
            "- folder: #/Users/anna/personal/**\n",
            "- file: #~/.claude/CLAUDE.md\n",
            "- project: #1 - deals\n",
            "- folder:  # home\n",
        ))
        .unwrap();
        assert_eq!(
            named.rules,
            [
                Rule::Folder("#/Users/anna/personal/**".into()),
                Rule::File("#~/.claude/CLAUDE.md".into()),
                Rule::Project("#1".into()),
                Rule::Folder("~".into()),
            ]
        );
        assert_eq!(named.whys, ["", "", "deals", "home"]);
        assert_eq!(SkipList::parse(&named.to_yaml()).unwrap(), named);
        // The program writes no such line itself.
        append(
            home.path(),
            &[
                (Rule::Project(String::new()), "left out earlier"),
                (Rule::Folder(" ".into()), "left out earlier"),
            ],
        )
        .unwrap();
        assert_eq!(
            read_text(home.path()).unwrap(),
            "skip:\n  - session: s1  # left out in an earlier review\n  - session: s2\n  - project: sales\n"
        );
    }

    #[test]
    fn appended_lines_go_under_the_lines_that_are_there() {
        let home = tempfile::tempdir().unwrap();
        append(
            home.path(),
            &[(Rule::Session("s1".into()), "left out earlier")],
        )
        .unwrap();
        append(
            home.path(),
            &[(Rule::Folder("~/a b: c".into()), "left out earlier")],
        )
        .unwrap();
        let text = read_text(home.path()).unwrap();
        assert_eq!(
            text,
            "skip:\n  - session: s1  # left out earlier\n  - folder: '~/a b: c'  # left out earlier\n"
        );
        assert_eq!(SkipList::parse(&text).unwrap().rules.len(), 2);
    }
}
