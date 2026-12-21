//! The rule files and skills that a person's sessions read, whole, as they
//! go to Archestra with the sessions (`crate::sessions`): the personal ones,
//! those of the repos of the sessions, and those of the session folders that
//! are in no repo. The labels are the ones the nocturne in Archestra reads; a
//! file that is not there is left out.

use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{description, git, tilde};
use crate::bridge::timestamp;

/// The longest text that goes: a larger file is left out.
const TEXT_MAX: usize = 1024 * 1024;
/// The project of a session that is in no repo.
pub(crate) const NO_REPO: &str = "no repo";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ItemKind {
    Rule,
    Skill,
}

/// Whose a skill is, as a person's setup upload says it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SkillScope {
    /// The person's own, for every repo.
    Personal,
    /// Shared in the repo of this name.
    Repo(String),
    /// The person's, in this folder.
    Folder(String),
}

/// A rule file or a skill.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SetupItem {
    pub kind: ItemKind,
    /// Where the file is, from `~`: the item's key.
    pub path: String,
    /// Which file it is and whom it is for, as the nocturne says it: `demo:
    /// AGENTS.md (shared with the team)`. A skill's is its name.
    pub label: String,
    /// The name of a skill; "" for a rule file.
    pub name: String,
    pub scope: SkillScope,
    /// The description of a skill's front matter; "" for a rule file.
    pub description: String,
    pub text: String,
    /// When the file last changed, as RFC 3339 in UTC, read with `text`:
    /// tells the nocturne the person edited it after the sessions it cites.
    #[serde(default)]
    pub modified: Option<String>,
}

/// The items for `sessions`, each its folder and its project, the newest
/// first: the first session of a repo names its checkout.
pub(crate) fn collect(home: &Path, claude_dir: &Path, sessions: &[(&str, &str)]) -> Vec<SetupItem> {
    let mut roots: Vec<(String, PathBuf)> = Vec::new();
    let mut folders: Vec<PathBuf> = Vec::new();
    for &(cwd, project) in sessions {
        if project != NO_REPO {
            if !roots.iter().any(|(name, _)| name == project) {
                let root = git::checkout(cwd);
                if !root.is_empty() {
                    roots.push((project.to_owned(), PathBuf::from(root)));
                }
            }
            continue;
        }
        // A session folder in no repo, and its parents below the home folder.
        let mut folder = Path::new(cwd);
        while folder.starts_with(home) && folder != home {
            if folder.is_dir() && !folders.iter().any(|known| known == folder) {
                folders.push(folder.to_path_buf());
            }
            let Some(parent) = folder.parent() else {
                break;
            };
            folder = parent;
        }
    }
    roots.sort();
    folders.sort();

    let mut items = Items {
        home,
        list: Vec::new(),
    };
    let personal = claude_dir.join("CLAUDE.md");
    let shown = tilde(home, &personal);
    items.rule(
        &personal,
        format!("{shown} (personal, every repo)"),
        SkillScope::Personal,
    );
    items.skills(&claude_dir.join("skills"), &SkillScope::Personal);
    for (name, root) in &roots {
        let scope = SkillScope::Repo(name.clone());
        items.rule(
            &root.join("CLAUDE.local.md"),
            format!("{name}: CLAUDE.local.md (personal, this repo)"),
            scope.clone(),
        );
        for file in ["CLAUDE.md", "AGENTS.md"] {
            items.rule(
                &root.join(file),
                format!("{name}: {file} (shared with the team)"),
                scope.clone(),
            );
        }
        for folder in [".claude", ".agents"] {
            items.skills(&root.join(folder).join("skills"), &scope);
        }
    }
    for folder in &folders {
        let shown = tilde(home, folder);
        let scope = SkillScope::Folder(shown.clone());
        for file in ["CLAUDE.local.md", "CLAUDE.md", "AGENTS.md"] {
            items.rule(
                &folder.join(file),
                format!("{shown}: {file} (personal, this folder)"),
                scope.clone(),
            );
        }
        for sub in [".claude", ".agents"] {
            items.skills(&folder.join(sub).join("skills"), &scope);
        }
    }
    items.list
}

/// Read only the personal file Nocturne changed. Use the same metadata and
/// size limit as a full upload. A read failure must never mean deletion.
pub(crate) fn personal_item(home: &Path, file: &Path) -> Option<SetupItem> {
    let root = super::claude_dir(home);
    let mut items = Items {
        home,
        list: Vec::new(),
    };
    if file == root.join("CLAUDE.md") {
        let shown = tilde(home, file);
        items.rule(
            file,
            format!("{shown} (personal, every repo)"),
            SkillScope::Personal,
        );
    } else {
        let folder = file.parent()?;
        if file.file_name()? != "SKILL.md" || folder.parent()? != root.join("skills") {
            return None;
        }
        items.skill(
            file,
            folder.file_name()?.to_str()?.to_owned(),
            &SkillScope::Personal,
        );
    }
    items
        .list
        .pop()
        .filter(|item| item.path == tilde(home, file))
}

/// The items found so far; a file found twice (through a link) is kept
/// once.
struct Items<'a> {
    home: &'a Path,
    list: Vec<SetupItem>,
}

impl Items<'_> {
    fn rule(&mut self, file: &Path, label: String, scope: SkillScope) {
        let Some(Read {
            path,
            text,
            modified,
        }) = self.read(file)
        else {
            return;
        };
        self.list.push(SetupItem {
            kind: ItemKind::Rule,
            path,
            label,
            name: String::new(),
            scope,
            description: String::new(),
            text,
            modified,
        });
    }

    /// The skills of a folder, `<folder>/<name>/SKILL.md`, in name order.
    fn skills(&mut self, folder: &Path, scope: &SkillScope) {
        let Ok(entries) = fs::read_dir(folder) else {
            return;
        };
        let mut files: Vec<(String, PathBuf)> = entries
            .flatten()
            .map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                (name, entry.path().join("SKILL.md"))
            })
            .collect();
        files.sort();
        for (name, file) in files {
            self.skill(&file, name, scope);
        }
    }

    fn skill(&mut self, file: &Path, name: String, scope: &SkillScope) {
        let Some(Read {
            path,
            text,
            modified,
        }) = self.read(file)
        else {
            return;
        };
        self.list.push(SetupItem {
            kind: ItemKind::Skill,
            path,
            label: name.clone(),
            name,
            scope: scope.clone(),
            description: description(&text),
            text,
            modified,
        });
    }

    /// A file that is there, is not too large and is not on the list yet.
    fn read(&self, file: &Path) -> Option<Read> {
        if !file.is_file() {
            return None;
        }
        let real = file.canonicalize().unwrap_or_else(|_| file.to_path_buf());
        let path = tilde(self.home, &real);
        if self.list.iter().any(|item| item.path == path) {
            return None;
        }
        let mut handle = fs::File::open(&real).ok()?;
        let mut bytes = Vec::new();
        handle.read_to_end(&mut bytes).ok()?;
        // Of the handle the text came from, after it: a write in between
        // makes the time later than the text, never earlier.
        let modified = handle
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .map(timestamp::format);
        let text = String::from_utf8_lossy(&bytes).into_owned();
        (text.len() <= TEXT_MAX).then_some(Read {
            path,
            text,
            modified,
        })
    }
}

/// A file as it was read: its path from `~`, its text and when it changed.
struct Read {
    path: String,
    text: String,
    modified: Option<String>,
}

#[cfg(test)]
mod tests {
    use std::path::MAIN_SEPARATOR_STR;
    use std::process::{Command, Stdio};

    use super::*;

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn sep(path: &str) -> String {
        path.replace('/', MAIN_SEPARATOR_STR)
    }

    #[test]
    fn the_items_are_the_personal_ones_and_those_of_the_session_folders() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let claude = home.join(".claude");
        let long = "a".repeat(30_000);
        write(&claude.join("CLAUDE.md"), &long);
        write(
            &claude.join("skills/release/SKILL.md"),
            "---\ndescription: Use when releasing.\n---\nSteps.",
        );
        let notes = home.join("notes").join("today");
        write(&notes.join("AGENTS.md"), "Be brief.");
        write(
            &notes.join(".agents/skills/tidy/SKILL.md"),
            "description: Tidy.",
        );
        write(&home.join("other/CLAUDE.md"), "of no session");
        write(
            &claude.join("skills/huge/SKILL.md"),
            &"x".repeat(TEXT_MAX + 1),
        );

        let folder = notes.display().to_string();
        let items = collect(&home, &claude, &[(folder.as_str(), NO_REPO)]);

        let got: Vec<(ItemKind, String, String, SkillScope)> = items
            .iter()
            .map(|i| (i.kind, i.path.clone(), i.label.clone(), i.scope.clone()))
            .collect();
        let shown = sep("~/notes/today");
        let folder_scope = SkillScope::Folder(shown.clone());
        let personal = sep("~/.claude/CLAUDE.md");
        assert_eq!(
            got,
            [
                (
                    ItemKind::Rule,
                    personal.clone(),
                    format!("{personal} (personal, every repo)"),
                    SkillScope::Personal
                ),
                (
                    ItemKind::Skill,
                    sep("~/.claude/skills/release/SKILL.md"),
                    "release".to_owned(),
                    SkillScope::Personal
                ),
                (
                    ItemKind::Rule,
                    sep("~/notes/today/AGENTS.md"),
                    format!("{shown}: AGENTS.md (personal, this folder)"),
                    folder_scope.clone()
                ),
                (
                    ItemKind::Skill,
                    sep("~/notes/today/.agents/skills/tidy/SKILL.md"),
                    "tidy".to_owned(),
                    folder_scope
                ),
            ]
        );
        // Whole: no cut and no placeholder.
        assert_eq!(items[0].text, long);
        assert_eq!(items[1].description, "Use when releasing.");
    }

    #[test]
    fn a_repo_gives_its_rule_files_and_skills() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let repo = home.join("code").join("demo");
        write(&repo.join("CLAUDE.md"), "Run the tests.");
        write(
            &repo.join(".claude/skills/deploy/SKILL.md"),
            "description: Deploy.",
        );
        let status = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["init", "-q"])
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());

        let folder = repo.display().to_string();
        let items = collect(&home, &home.join(".claude"), &[(folder.as_str(), "demo")]);

        let labels: Vec<&str> = items.iter().map(|i| i.label.as_str()).collect();
        assert_eq!(labels, ["demo: CLAUDE.md (shared with the team)", "deploy"]);
        assert!(
            items
                .iter()
                .all(|i| i.scope == SkillScope::Repo("demo".into()))
        );
    }
}
