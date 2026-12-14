//! The agent setup of the person, read from this device: the rule files and
//! the skills that are personal, those of the repos of the reviewed
//! sessions, and those of the session folders that are in no repo. The
//! Curator in Archestra proposes changes to them.

use std::collections::BTreeMap;
use std::fs;
use std::path::{MAIN_SEPARATOR, Path, PathBuf};

use dreamer_core::{AgentSetup, RuleFile, Skill, SkillScope};

use super::git;
use super::state::Mined;

/// The characters of a file that go to Archestra.
const TEXT_CHARS: usize = 20_000;
/// The characters at the start of a skill's file its description is looked
/// for in.
const FRONT_MATTER_CHARS: usize = 3000;
/// The characters of a skill's description.
const DESCRIPTION_CHARS: usize = 300;
/// The text of a personal rule file of a repo that is not there yet.
const NO_FILE: &str = "(the file does not exist yet)";

/// The setup for the reviewed sessions `mined`, the newest first: the first
/// session of a repo names its checkout.
pub(crate) fn collect(home: &Path, mined: &[&Mined]) -> AgentSetup {
    let mut roots: BTreeMap<String, String> = BTreeMap::new();
    let mut folders: Vec<PathBuf> = Vec::new();
    for session in mined.iter().filter(|session| !session.is_private()) {
        let name = &session.body.project;
        if name != "no repo" {
            if !roots.contains_key(name) {
                roots.insert(name.clone(), git::checkout(&session.cwd));
            }
            continue;
        }
        // A session folder in no repo, and its parents below the home folder.
        let mut folder = Path::new(&session.cwd);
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
    folders.sort();

    let mut setup = AgentSetup::default();
    let personal = home.join(".claude").join("CLAUDE.md");
    setup.rule_files.push(RuleFile {
        label: "~/.claude/CLAUDE.md (personal, every repo)".to_owned(),
        text: read(&personal),
    });
    add_skills(
        &mut setup.skills,
        home,
        &home.join(".claude").join("skills"),
        &SkillScope::Personal,
    );
    for (name, root) in &roots {
        if root.is_empty() {
            continue;
        }
        let root = Path::new(root);
        let local = read(&root.join("CLAUDE.local.md"));
        setup.rule_files.push(RuleFile {
            label: format!("{name}: CLAUDE.local.md (personal, this repo)"),
            text: if local.is_empty() {
                NO_FILE.to_owned()
            } else {
                local
            },
        });
        for file in ["CLAUDE.md", "AGENTS.md"] {
            let text = read(&root.join(file));
            if !text.is_empty() {
                setup.rule_files.push(RuleFile {
                    label: format!("{name}: {file} (shared with the team)"),
                    text,
                });
            }
        }
        for folder in [".claude", ".agents"] {
            let skills = root.join(folder).join("skills");
            let scope = SkillScope::Repo(name.clone());
            add_skills(&mut setup.skills, home, &skills, &scope);
        }
    }
    for folder in &folders {
        let shown = tilde(home, folder);
        for file in ["CLAUDE.local.md", "CLAUDE.md", "AGENTS.md"] {
            let text = read(&folder.join(file));
            if !text.is_empty() {
                setup.rule_files.push(RuleFile {
                    label: format!("{shown}: {file} (personal, this folder)"),
                    text,
                });
            }
        }
        for sub in [".claude", ".agents"] {
            let skills = folder.join(sub).join("skills");
            let scope = SkillScope::Folder(shown.clone());
            add_skills(&mut setup.skills, home, &skills, &scope);
        }
    }
    setup.repo_roots = roots
        .into_iter()
        .map(|(name, root)| {
            // git writes the path in its own way (`C:/...` on Windows).
            let shown = match Path::new(&root).canonicalize() {
                Ok(real) => tilde(home, &real),
                Err(_) => root,
            };
            (name, shown)
        })
        .collect();
    setup
}

/// The skills of a folder, `<folder>/<name>/SKILL.md`; the first skill of a
/// name wins.
fn add_skills(skills: &mut Vec<Skill>, home: &Path, folder: &Path, scope: &SkillScope) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name, entry.path().join("SKILL.md"))
        })
        .filter(|(_, file)| file.is_file())
        .collect();
    files.sort();
    for (name, file) in files {
        if skills.iter().any(|skill| skill.name == name) {
            continue;
        }
        let text = read(&file);
        let real = file.canonicalize().unwrap_or(file);
        skills.push(Skill {
            name,
            scope: scope.clone(),
            description: description(&text),
            path: tilde(home, &real),
            text,
        });
    }
}

/// The `description:` line of a skill's front matter.
fn description(text: &str) -> String {
    let start: String = text.chars().take(FRONT_MATTER_CHARS).collect();
    let found = start.lines().find_map(|line| {
        let value = line.strip_prefix("description:")?.trim();
        (!value.is_empty()).then_some(value)
    });
    let value = found.unwrap_or_default().trim_matches(['"', '\'']);
    if value.chars().count() <= DESCRIPTION_CHARS {
        return value.to_owned();
    }
    let mut cut: String = value.chars().take(DESCRIPTION_CHARS).collect();
    cut.push('…');
    cut
}

/// The text of a file, at most `TEXT_CHARS`; "" when it is not there.
fn read(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    String::from_utf8_lossy(&bytes)
        .chars()
        .take(TEXT_CHARS)
        .collect()
}

/// A path as a proposal shows it: in the home folder, from `~`. A path
/// that was made real (`canonicalize`) is matched with the real home folder.
fn tilde(home: &Path, path: &Path) -> String {
    let real = home.canonicalize().ok();
    let rest = path
        .strip_prefix(home)
        .ok()
        .or_else(|| path.strip_prefix(real.as_deref()?).ok());
    match rest {
        Some(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
        Some(rest) => format!("~{MAIN_SEPARATOR}{}", rest.display()),
        None => path.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dreamer::api::RecordBody;

    fn mined(cwd: &Path, project: &str, skipped: Option<&str>) -> Mined {
        Mined {
            cwd: cwd.display().to_string(),
            record: None,
            body: RecordBody {
                session_id: "s".into(),
                repo: String::new(),
                project: project.into(),
                day: "2026-01-02".into(),
                title: String::new(),
                prompts_reviewed: 2,
                miner_version: "v".into(),
                tasks: Vec::new(),
                problems: Vec::new(),
                skipped: skipped.map(str::to_owned),
            },
            sent_to: String::new(),
        }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn the_setup_has_the_personal_files_and_those_of_the_session_folders() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        write(&home.join(".claude/CLAUDE.md"), "Answer briefly.");
        write(
            &home.join(".claude/skills/release/SKILL.md"),
            "---\nname: release\ndescription: \"Use when releasing.\"\n---\nSteps.",
        );
        let notes = home.join("notes").join("today");
        write(&notes.join("CLAUDE.md"), &"n".repeat(TEXT_CHARS + 10));
        write(
            &notes.join(".claude/skills/release/SKILL.md"),
            "description: another release",
        );
        write(
            &notes.join(".agents/skills/tidy/SKILL.md"),
            "description: Use when tidying.",
        );
        let private = home.join("private");
        write(&private.join("CLAUDE.md"), "secret");

        let sessions = [
            mined(&notes, "no repo", None),
            mined(&private, "no repo", Some("medical")),
        ];
        let setup = collect(&home, &sessions.iter().collect::<Vec<_>>());

        let labels: Vec<&str> = setup.rule_files.iter().map(|f| f.label.as_str()).collect();
        let shown = format!("~{MAIN_SEPARATOR}notes{MAIN_SEPARATOR}today");
        assert_eq!(
            labels,
            [
                "~/.claude/CLAUDE.md (personal, every repo)".to_owned(),
                format!("{shown}: CLAUDE.md (personal, this folder)"),
            ]
        );
        assert_eq!(setup.rule_files[0].text, "Answer briefly.");
        assert_eq!(setup.rule_files[1].text.chars().count(), TEXT_CHARS);
        let skills: Vec<(&str, &SkillScope, &str)> = setup
            .skills
            .iter()
            .map(|s| (s.name.as_str(), &s.scope, s.description.as_str()))
            .collect();
        assert_eq!(
            skills,
            [
                ("release", &SkillScope::Personal, "Use when releasing."),
                ("tidy", &SkillScope::Folder(shown), "Use when tidying."),
            ]
        );
        assert!(setup.skills[0].path.starts_with('~'));
        assert!(setup.skills[0].text.ends_with("Steps."));
        assert!(setup.repo_roots.is_empty());
    }

    #[test]
    fn a_repo_gives_its_shared_and_personal_rule_files() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let repo = home.join("code").join("demo");
        write(&repo.join("AGENTS.md"), "Run the tests.");
        write(
            &repo.join(".claude/skills/deploy/SKILL.md"),
            "description: Deploy.",
        );
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["init", "-q"])
            .status()
            .unwrap();
        assert!(status.success());

        let sessions = [mined(&repo, "demo", None)];
        let setup = collect(&home, &sessions.iter().collect::<Vec<_>>());

        let files: Vec<(&str, &str)> = setup
            .rule_files
            .iter()
            .map(|f| (f.label.as_str(), f.text.as_str()))
            .collect();
        assert_eq!(
            files[1..],
            [
                ("demo: CLAUDE.local.md (personal, this repo)", NO_FILE),
                ("demo: AGENTS.md (shared with the team)", "Run the tests."),
            ]
        );
        assert_eq!(setup.skills[0].scope, SkillScope::Repo("demo".into()));
        let root = format!("~{MAIN_SEPARATOR}code{MAIN_SEPARATOR}demo");
        assert_eq!(setup.repo_roots, BTreeMap::from([("demo".into(), root)]));
    }
}
