//! The skip list: the sessions that no upload sends, in
//! `~/.archestra/config.yaml`. The person writes it, or asks an agent to
//! write it with [`agent_prompt`], and it applies to every later upload.
//!
//! ```yaml
//! skip:
//!   - project: sales          # customer names and deal terms
//!   - folder: ~               # sessions started in the home folder
//!   - folder: ~/personal/**   # this folder and every folder in it
//!   - session: 7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17
//! ```
//!
//! - `project`: the repo name, as the upload names it (the last part of
//!   the git remote of the folder the session ran in), or `no repo`.
//! - `folder`: the folder the session ran in. `~` is the home folder. It
//!   matches that folder only; with `/**` at its end, the folders in it
//!   too.
//! - `session`: the id of a session, the name of its file without
//!   `.jsonl`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::connect::files::write_private;

/// The file of the skip list, in `~/.archestra`.
const FILE: &str = "config.yaml";

/// The file as a person reads it, on every system.
pub const SHOWN_PATH: &str = "~/.archestra/config.yaml";

/// The path of the skip list of `home`.
pub fn path(home: &Path) -> PathBuf {
    home.join(".archestra").join(FILE)
}

/// One line of the skip list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rule {
    Project(String),
    Folder(String),
    Session(String),
}

/// A line as YAML has it. A value is any scalar: `~` alone is null in
/// YAML, and the home folder here; a project may be a number.
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Line {
    Project(Scalar),
    Folder(Scalar),
    Session(Scalar),
}

impl From<Line> for Rule {
    fn from(line: Line) -> Self {
        match line {
            Line::Project(Scalar(value)) => Self::Project(value),
            Line::Folder(Scalar(value)) => Self::Folder(value),
            Line::Session(Scalar(value)) => Self::Session(value),
        }
    }
}

/// The text of a scalar, whatever YAML reads it as; null is `~`.
struct Scalar(String);

impl<'de> Deserialize<'de> for Scalar {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = Scalar;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a name, a path or an id")
            }
            fn visit_str<E>(self, value: &str) -> Result<Scalar, E> {
                Ok(Scalar(value.to_owned()))
            }
            fn visit_i64<E>(self, value: i64) -> Result<Scalar, E> {
                Ok(Scalar(value.to_string()))
            }
            fn visit_u64<E>(self, value: u64) -> Result<Scalar, E> {
                Ok(Scalar(value.to_string()))
            }
            fn visit_f64<E>(self, value: f64) -> Result<Scalar, E> {
                Ok(Scalar(value.to_string()))
            }
            fn visit_bool<E>(self, value: bool) -> Result<Scalar, E> {
                Ok(Scalar(value.to_string()))
            }
            fn visit_unit<E>(self) -> Result<Scalar, E> {
                Ok(Scalar("~".to_owned()))
            }
            fn visit_none<E>(self) -> Result<Scalar, E> {
                Ok(Scalar("~".to_owned()))
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

#[derive(Default, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    skip: Option<Vec<Line>>,
}

/// The rules of the skip list. An empty list skips nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SkipList {
    pub rules: Vec<Rule>,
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
        if text.trim().is_empty() {
            return Ok(Self::default());
        }
        let file: ConfigFile = serde_saphyr::from_str(text).map_err(|error| {
            format!(
                "The skip list is not valid: {error}. Each line is `- project: <name>`, `- folder: <path>` or `- session: <id>`, under `skip:`."
            )
        })?;
        Ok(Self {
            rules: file
                .skip
                .unwrap_or_default()
                .into_iter()
                .map(Rule::from)
                .collect(),
        })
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
        })
    }
}

/// The text of the skip list file of `home`, or "" when it is not there.
pub fn read_text(home: &Path) -> io::Result<String> {
    match fs::read_to_string(path(home)) {
        Ok(text) => Ok(text),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(error),
    }
}

/// Writes the skip list of `home`, when the text is one. `Err`: why not,
/// for a person.
pub fn write_text(home: &Path, text: &str) -> Result<(), String> {
    SkipList::parse(text)?;
    let mut text = text.to_owned();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    write_private(&path(home), text.as_bytes())
        .map_err(|error| format!("archestra could not write {SHOWN_PATH}: {error}"))
}

/// Adds lines to the end of the skip list of `home`, each with its
/// comment. The lines that are there stay as they are.
pub(crate) fn append(home: &Path, lines: &[(Rule, &str)]) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    let mut text = read_text(home).map_err(|error| error.to_string())?;
    if text.trim().is_empty() {
        text = "skip:\n".to_owned();
    } else if SkipList::parse(&text)?.rules.is_empty() && !text.contains("skip:") {
        if !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str("skip:\n");
    } else if !text.ends_with('\n') {
        text.push('\n');
    }
    for (rule, comment) in lines {
        let (key, value) = match rule {
            Rule::Project(value) => ("project", value),
            Rule::Folder(value) => ("folder", value),
            Rule::Session(value) => ("session", value),
        };
        text.push_str(&format!("  - {key}: {}  # {comment}\n", yaml_scalar(value)));
    }
    write_text(home, &text)
}

/// A value as YAML takes it: quoted when it could be read as something
/// else.
fn yaml_scalar(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '~' | ' '))
        && !value.starts_with(' ')
        && !value.ends_with(' ');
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
    let folder = match folder.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            format!("{}{rest}", home.to_string_lossy())
        }
        _ => folder.to_owned(),
    };
    let folder = normal(&folder);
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
        "Look through my Claude Code sessions in {projects}. Find the ones I should not upload to {product}: customer data, secrets, personal things. Write them to the skip list in {file}: one line each, a project, a folder or a session id, and why as a comment. Keep the lines that are there.

skip:
  - project: sales            # customer names and deal terms
  - folder: ~/personal/**     # personal
  - session: 7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17   # OAuth token in a tool result

A project is the repo name from the git remote of the folder the session ran in, or `no repo`. A folder matches only itself; with /** at its end, its subfolders too. A session id is the name of its .jsonl file.",
        projects = projects.display(),
        file = path(home).display(),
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
        assert!(wrong.starts_with("The skip list is not valid"), "{wrong}");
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
    }

    #[test]
    fn a_written_skip_list_is_checked_first_and_kept_private() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(read_text(home.path()).unwrap(), "");
        assert!(write_text(home.path(), "skip:\n  - nope\n").is_err());
        assert!(!path(home.path()).exists());
        write_text(home.path(), "skip:\n  - project: sales").unwrap();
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
