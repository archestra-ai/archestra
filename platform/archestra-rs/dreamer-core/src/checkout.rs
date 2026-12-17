//! The scope's repository as the sink reads it. The host lists the tracked files of its pinned
//! checkout and runs `git grep`; this module decides what that listing means (rule files,
//! skills, skill roots, doc files), which file a target's frozen base is, and which grounding
//! values need a lookup, so every host indexes a checkout the same way.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::repo::CanonicalRepo;
use crate::sink::{
    Checkout, Grounding, GroundingKind, RepoPath, TargetRef, normalize_fact, physical,
};

/// The always-on instruction files coding agents read, wherever they sit in the tree.
const RULE_FILES: [&str; 3] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
/// A grounding value shorter than this matches almost any file, so it verifies nothing.
const MIN_FACT_CHARS: usize = 3;

/// One entry of `git ls-files -s`: a file, or a symlink with the target it stores.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackedFile {
    pub path: String,
    /// The symlink's target as stored (`readlink`), relative to the link's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckoutIndex {
    /// `facts` start empty: the host adds what its lookups find.
    pub checkout: Checkout,
    /// Markdown that documents the repo: READMEs, docs folders, skills and rule files. A
    /// grounding value found in one of them is already documented.
    pub docs: Vec<RepoPath>,
}

/// Index a checkout from its tracked files. Paths that are not repo-relative, and symlinks that
/// leave the repository, are left out.
pub fn index(repo: CanonicalRepo, tracked: &[TrackedFile]) -> CheckoutIndex {
    let mut files = BTreeSet::new();
    let mut symlinks = BTreeMap::new();
    for entry in tracked {
        let Some(path) = RepoPath::parse(&entry.path) else {
            continue;
        };
        match &entry.link {
            Some(target) => {
                if let Some(target) = resolve_link(&path, target) {
                    symlinks.insert(path, target);
                }
            }
            None => {
                files.insert(path);
            }
        }
    }
    let rule_files: BTreeSet<RepoPath> = files
        .iter()
        .filter(|p| RULE_FILES.contains(&p.file_name()))
        .cloned()
        .collect();
    let skills: BTreeSet<RepoPath> = files
        .iter()
        .filter(|p| p.file_name() == "SKILL.md")
        .cloned()
        .collect();
    let skill_folders: Vec<String> = skills
        .iter()
        .filter_map(RepoPath::parent)
        .map(|f| format!("{}/", f.as_str()))
        .collect();
    let skill_roots = skills.iter().filter_map(|s| s.parent()?.parent()).collect();
    let docs = files
        .iter()
        .filter(|p| {
            let name = p.file_name();
            let markdown = name.ends_with(".md") || name.ends_with(".mdx");
            markdown
                && (name.to_ascii_lowercase().starts_with("readme")
                    || p.as_str().starts_with("docs/")
                    || p.as_str().contains("/docs/")
                    || skill_folders.iter().any(|f| p.as_str().starts_with(f))
                    || rule_files.contains(*p))
        })
        .cloned()
        .collect();
    CheckoutIndex {
        checkout: Checkout {
            repo,
            files,
            symlinks,
            rule_files,
            skills,
            skill_roots,
            facts: BTreeSet::new(),
        },
        docs,
    }
}

/// The tracked file whose text a repo target's base is: the host freezes it before
/// `sink::resolve`. `None` for a personal target, or a path the checkout does not have.
pub fn base_path(checkout: &Checkout, target: &TargetRef) -> Option<RepoPath> {
    let path = match target {
        TargetRef::RepoFile { repo, rel_path } if repo == &checkout.repo => {
            RepoPath::parse(rel_path)?
        }
        TargetRef::RepoSkill { repo, skill_path } if repo == &checkout.repo => {
            let path = RepoPath::parse(skill_path)?;
            match path.file_name() {
                "SKILL.md" => path,
                _ => path.join("SKILL.md")?,
            }
        }
        _ => return None,
    };
    let path = physical(checkout, path);
    checkout.files.contains(&path).then_some(path)
}

/// The grounding values the host must look up in the repository, normalized as the sink
/// compares them: paths and skills are checked against the index, short values verify nothing.
pub fn lookups(grounding: &[Grounding]) -> BTreeSet<String> {
    grounding
        .iter()
        .filter(|g| !matches!(g.kind, GroundingKind::Path | GroundingKind::Skill))
        .map(|g| normalize_fact(&g.value))
        .filter(|v| v.chars().count() >= MIN_FACT_CHARS)
        .collect()
}

/// A symlink's target as a repo path, resolved against the link's folder.
fn resolve_link(link: &RepoPath, target: &str) -> Option<RepoPath> {
    let mut parts: Vec<&str> = link.as_str().split('/').collect();
    parts.pop();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    RepoPath::parse(&parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repo::canonical_repo;

    fn repo() -> CanonicalRepo {
        canonical_repo("https://github.com/acme/app").unwrap()
    }

    fn file(path: &str) -> TrackedFile {
        TrackedFile {
            path: path.into(),
            link: None,
        }
    }

    fn link(path: &str, target: &str) -> TrackedFile {
        TrackedFile {
            path: path.into(),
            link: Some(target.into()),
        }
    }

    fn paths(set: impl IntoIterator<Item = RepoPath>) -> Vec<String> {
        set.into_iter().map(|p| p.as_str().to_owned()).collect()
    }

    fn sample() -> CheckoutIndex {
        index(
            repo(),
            &[
                file("AGENTS.md"),
                link("CLAUDE.md", "AGENTS.md"),
                file("README.md"),
                file("docs/setup.mdx"),
                file("platform/docs/api.md"),
                file("platform/AGENTS.md"),
                file(".agents/skills/deploy/SKILL.md"),
                file(".agents/skills/deploy/references/rollback.md"),
                file("src/main.rs"),
                file("notes.md"),
                link("escape", "../../etc/passwd"),
                link("platform/CLAUDE.md", "../AGENTS.md"),
                file("/abs/path"),
            ],
        )
    }

    #[test]
    fn the_index_finds_rules_skills_roots_and_docs() {
        let index = sample();
        let c = &index.checkout;
        assert_eq!(
            paths(c.rule_files.clone()),
            ["AGENTS.md", "platform/AGENTS.md"]
        );
        assert_eq!(paths(c.skills.clone()), [".agents/skills/deploy/SKILL.md"]);
        assert_eq!(paths(c.skill_roots.clone()), [".agents/skills"]);
        assert_eq!(
            c.symlinks
                .get(&RepoPath::parse("CLAUDE.md").unwrap())
                .map(RepoPath::as_str),
            Some("AGENTS.md")
        );
        assert_eq!(
            c.symlinks
                .get(&RepoPath::parse("platform/CLAUDE.md").unwrap())
                .map(RepoPath::as_str),
            Some("AGENTS.md")
        );
        assert!(!c.symlinks.contains_key(&RepoPath::parse("escape").unwrap()));
        assert!(!c.files.contains(&RepoPath::parse("CLAUDE.md").unwrap()));
        assert_eq!(c.files.len(), 9);
        assert_eq!(
            paths(index.docs.clone()),
            [
                ".agents/skills/deploy/SKILL.md",
                ".agents/skills/deploy/references/rollback.md",
                "AGENTS.md",
                "README.md",
                "docs/setup.mdx",
                "platform/AGENTS.md",
                "platform/docs/api.md",
            ]
        );
        assert!(c.facts.is_empty());
    }

    #[test]
    fn a_base_is_the_physical_file_of_the_target() {
        let c = sample().checkout;
        let base = |target: TargetRef| base_path(&c, &target).map(|p| p.as_str().to_owned());
        let file = |rel_path: &str| TargetRef::RepoFile {
            repo: repo(),
            rel_path: rel_path.into(),
        };
        let skill = |skill_path: &str| TargetRef::RepoSkill {
            repo: repo(),
            skill_path: skill_path.into(),
        };
        assert_eq!(base(file("CLAUDE.md")).as_deref(), Some("AGENTS.md"));
        assert_eq!(base(file("src/main.rs")).as_deref(), Some("src/main.rs"));
        assert_eq!(base(file("missing.md")), None);
        assert_eq!(base(file("~/code/app/AGENTS.md")), None);
        assert_eq!(
            base(skill(".agents/skills/deploy")).as_deref(),
            Some(".agents/skills/deploy/SKILL.md")
        );
        assert_eq!(base(skill(".agents/skills/new-one")), None);
        let other = canonical_repo("https://github.com/acme/other").unwrap();
        let elsewhere = TargetRef::RepoFile {
            repo: other,
            rel_path: "AGENTS.md".into(),
        };
        assert_eq!(base(elsewhere), None);
    }

    #[test]
    fn only_concrete_long_enough_values_are_looked_up_once() {
        let g = |kind, value: &str| Grounding {
            kind,
            value: value.into(),
        };
        let values = lookups(&[
            g(GroundingKind::Command, "`pnpm   test:e2e`"),
            g(GroundingKind::Command, "pnpm test:e2e"),
            g(GroundingKind::Env, "ARCHESTRA_X"),
            g(GroundingKind::Flag, "-v"),
            g(GroundingKind::Path, "src/main.rs"),
            g(GroundingKind::Skill, "deploy"),
        ]);
        assert_eq!(
            values.into_iter().collect::<Vec<_>>(),
            ["ARCHESTRA_X", "pnpm test:e2e"]
        );
    }
}
