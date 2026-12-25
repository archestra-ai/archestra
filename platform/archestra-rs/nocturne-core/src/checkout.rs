//! The scope's repository as the sink reads it. The host lists the tracked files of its pinned
//! checkout and runs `git grep`; this module decides what that listing means (rule files,
//! skills, skill roots, doc files), which file a target's frozen base is, and which grounding
//! values need a lookup, so every host indexes a checkout the same way.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::fit::estimate_tokens;
use crate::repo::CanonicalRepo;
use crate::rules::{self, RuleSection};
use crate::sink::{
    Checkout, Grounding, Package, RepoPath, TargetRef, doc_lines, follow_links, grounding_key,
    meaningful_fact, physical,
};

/// The always-on instruction files coding agents read, wherever they sit in the tree.
const RULE_FILES: [&str; 3] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];

/// Tracked files whose strings are no facts of the repo: lockfiles list every package name and
/// version string, minified bundles any identifier, so a grounding value found only there
/// verifies nothing. `git grep` globs; `**/` also matches at the root.
const NOT_FACTS: [&str; 17] = [
    "**/pnpm-lock.yaml",
    "**/package-lock.json",
    "**/npm-shrinkwrap.json",
    "**/yarn.lock",
    "**/bun.lock",
    "**/Cargo.lock",
    "**/uv.lock",
    "**/poetry.lock",
    "**/Pipfile.lock",
    "**/go.sum",
    "**/Gemfile.lock",
    "**/composer.lock",
    "**/flake.lock",
    "**/*.min.js",
    "**/*.min.css",
    "**/*.map",
    "**/*.snap",
];

/// The largest file a target's base may be: a bigger one is no file to edit by hand, and its
/// text would go into the prompt and the run's state whole.
pub const MAX_BASE_BYTES: usize = 256 * 1024;

/// Why a tracked file cannot be a target's base; the reason the host abstains with.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum BaseUnreadable {
    #[error("base_too_large: the file has {bytes} bytes, at most {MAX_BASE_BYTES} can be edited")]
    TooLarge { bytes: usize },
    #[error("base_not_text: the file is not UTF-8 text")]
    NotText,
}

/// A tracked file's bytes as a base text: UTF-8 without NUL, within `MAX_BASE_BYTES`.
pub fn base_text(bytes: Vec<u8>) -> Result<String, BaseUnreadable> {
    if bytes.len() > MAX_BASE_BYTES {
        return Err(BaseUnreadable::TooLarge { bytes: bytes.len() });
    }
    match String::from_utf8(bytes) {
        Ok(text) if !text.contains('\0') => Ok(text),
        _ => Err(BaseUnreadable::NotText),
    }
}

/// One entry of `git ls-files -s`: a file, or a symlink with the target it stores.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TrackedFile {
    pub path: String,
    /// The symlink's target as stored (`readlink`), relative to the link's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// The file's text, for a file `wants_text` names; any other file's is not read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Whether the host sends a tracked file's text: every `package.json` (the scripts a `pnpm`
/// command may run), every `SKILL.md` and every rule file by name (the lines a draft must not
/// repeat). A rule file that is an alias's target under another name is not read.
pub fn wants_text(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default();
    name == "package.json" || name == "SKILL.md" || RULE_FILES.contains(&name)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CheckoutIndex {
    /// `facts` start empty: the host adds what its lookups find.
    pub checkout: Checkout,
    /// Markdown that documents the repo: READMEs, docs folders, skills and rule files. A
    /// grounding value found in one of them is already documented.
    pub docs: Vec<RepoPath>,
    /// `git grep` globs of the files whose strings are no facts, for the host to exclude.
    pub not_facts: Vec<String>,
    /// The rule files and skills, each with its estimated tokens.
    pub guidance: BTreeMap<RepoPath, u32>,
    /// The sections of each rule file.
    #[serde(default)]
    pub sections: BTreeMap<RepoPath, Vec<RuleSection>>,
}

/// One grounding value the host looks up: `pattern` is the POSIX ERE (`git grep -E`) of the
/// value as a whole token, the rule `sink::contains_token` applies to the base and the draft.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Lookup {
    pub value: String,
    pub pattern: String,
}

/// Index a checkout from its tracked files. Paths that are not repo-relative, and symlinks that
/// leave the repository, are left out.
pub fn index(repo: CanonicalRepo, tracked: &[TrackedFile]) -> CheckoutIndex {
    let mut files = BTreeSet::new();
    let mut symlinks = BTreeMap::new();
    let mut opaque = BTreeSet::new();
    for entry in tracked {
        let Some(path) = RepoPath::parse(&entry.path) else {
            continue;
        };
        match &entry.link {
            Some(target) => match resolve_link(&path, target) {
                Some(target) => {
                    symlinks.insert(path, target);
                }
                None => {
                    opaque.insert(path);
                }
            },
            None => {
                files.insert(path);
            }
        }
    }
    // A rule file may be an alias: the file it points to is read as the rule file too.
    let rule_files: BTreeSet<RepoPath> = files
        .iter()
        .chain(symlinks.keys())
        .filter(|p| RULE_FILES.contains(&p.file_name()))
        .map(|p| follow_links(&symlinks, p.clone()))
        .filter(|p| files.contains(p))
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
    let texts: BTreeMap<&RepoPath, &str> = tracked
        .iter()
        .filter(|t| t.link.is_none())
        .filter_map(|t| Some((files.get(&RepoPath::parse(&t.path)?)?, t.text.as_deref()?)))
        .collect();
    let packages = texts
        .iter()
        .filter(|(p, _)| p.file_name() == "package.json")
        .filter_map(|(p, text)| Some(((*p).clone(), package(text)?)))
        .collect();
    let doc_lines = texts
        .iter()
        .filter(|(p, _)| rule_files.contains(**p) || skills.contains(**p))
        .map(|(p, text)| ((*p).clone(), doc_lines(text).map(|(n, _)| n).collect()))
        .collect();
    let guidance = texts
        .iter()
        .filter(|(p, _)| rule_files.contains(**p) || skills.contains(**p))
        .map(|(p, text)| ((*p).clone(), estimate_tokens(text)))
        .collect();
    let sections = (texts.iter())
        .filter(|(p, _)| rule_files.contains(**p))
        .map(|(p, text)| ((*p).clone(), rules::sections(text)))
        .collect();
    CheckoutIndex {
        sections,
        guidance,
        checkout: Checkout {
            repo,
            files,
            symlinks,
            rule_files,
            skills,
            skill_roots,
            facts: BTreeSet::new(),
            opaque,
            packages,
            doc_lines,
        },
        docs,
        not_facts: NOT_FACTS.map(str::to_owned).to_vec(),
    }
}

/// A `package.json`'s name and script names; `None` when it is no JSON object, or its `name`
/// or `scripts` has the wrong type: a manifest pnpm cannot read runs nothing.
fn package(text: &str) -> Option<Package> {
    let json: serde_json::Value = serde_json::from_str(text).ok()?;
    let manifest = json.as_object()?;
    let name = match manifest.get("name") {
        None => None,
        Some(name) => Some(name.as_str()?.to_owned()),
    };
    let scripts = match manifest.get("scripts") {
        None => BTreeSet::new(),
        Some(scripts) => scripts.as_object()?.keys().cloned().collect(),
    };
    Some(Package { name, scripts })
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
/// compares them. Paths and skills too: they exist by the index, but a doc may state them
/// already. Values too short to verify anything are not looked up. Sorted, each once.
pub fn lookups(grounding: &[Grounding]) -> Vec<Lookup> {
    let values: BTreeSet<String> = grounding
        .iter()
        .map(grounding_key)
        .filter(|v| meaningful_fact(v))
        .collect();
    values
        .into_iter()
        .map(|value| Lookup {
            pattern: grep_pattern(&value),
            value,
        })
        .collect()
}

/// A looked-up value as `git grep -E` finds it: a whole token, as `sink::contains_token` reads
/// a token. Metacharacters go in brackets, which hold them literally in every POSIX ERE; `^`
/// and `\` cannot, so they are escaped.
fn grep_pattern(value: &str) -> String {
    const OTHER: &str = "[^[:alnum:]_:./-]";
    let mut escaped = String::with_capacity(value.len() * 2);
    for c in value.chars() {
        match c {
            '.' | '[' | '(' | ')' | '*' | '+' | '?' | '{' | '|' | '$' => {
                escaped.push('[');
                escaped.push(c);
                escaped.push(']');
            }
            '^' | '\\' => {
                escaped.push('\\');
                escaped.push(c);
            }
            c => escaped.push(c),
        }
    }
    format!("(^|{OTHER})([.]/)?{escaped}([./]?($|{OTHER}))")
}

/// A symlink's target as a repo path, resolved against the link's folder; `None` when it
/// leaves the repository, an absolute target included.
fn resolve_link(link: &RepoPath, target: &str) -> Option<RepoPath> {
    if target.starts_with('/') {
        return None;
    }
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
    use crate::sink::GroundingKind;

    fn repo() -> CanonicalRepo {
        canonical_repo("https://github.com/acme/app").unwrap()
    }

    fn file(path: &str) -> TrackedFile {
        TrackedFile {
            path: path.into(),
            link: None,
            text: None,
        }
    }

    fn link(path: &str, target: &str) -> TrackedFile {
        TrackedFile {
            path: path.into(),
            link: Some(target.into()),
            text: None,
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
                link("rooted", "/etc"),
                link("platform/CLAUDE.md", "../AGENTS.md"),
                file("/abs/path"),
            ],
        )
    }

    #[test]
    fn a_rule_file_alias_makes_its_target_a_rule_file() {
        let index = index(
            repo(),
            &[
                link("AGENTS.md", "docs/instructions.md"),
                file("docs/instructions.md"),
                file("docs/other.md"),
            ],
        );
        assert_eq!(
            paths(index.checkout.rule_files.clone()),
            ["docs/instructions.md"]
        );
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
        assert_eq!(paths(c.opaque.clone()), ["escape", "rooted"]);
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
            g(GroundingKind::Command, "##"),
            g(GroundingKind::Path, "./src//main.rs"),
            g(GroundingKind::Path, "docs/"),
        ]);
        assert_eq!(
            values.into_iter().map(|l| l.value).collect::<Vec<_>>(),
            [
                "ARCHESTRA_X",
                "deploy",
                "docs",
                "pnpm test:e2e",
                "src/main.rs"
            ]
        );
    }

    /// The host's `git grep` and the sink read a token alike, whatever the value holds.
    #[test]
    fn git_grep_finds_a_value_where_the_sink_does() {
        let dir = std::env::temp_dir().join(format!("nocturne-grep-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cases = [
            ("pnpm test", "Run `pnpm test`."),
            ("pnpm test", "Run `pnpm test:e2e`."),
            ("pnpm test", "pnpm tests"),
            ("AGENTS.md", "see ./AGENTS.md."),
            ("AGENTS.md", "see NOT_AGENTS.md"),
            ("docs", "in docs/ and"),
            ("a.b(c)*", "call a.b(c)* now"),
            ("a.b(c)*", "call axb(c)* now"),
            ("x^y$z", "use x^y$z"),
            ("[id]+{1}|q?", "file [id]+{1}|q? here"),
            ("back\\slash", "a back\\slash b"),
        ];
        for (k, (value, text)) in cases.iter().enumerate() {
            let file = format!("{k}.txt");
            std::fs::write(dir.join(&file), format!("{text}\n")).unwrap();
            let status = std::process::Command::new("git")
                .current_dir(&dir)
                .env("LC_ALL", "C")
                .args(["grep", "--no-index", "-q", "-E", "-e"])
                .arg(grep_pattern(value))
                .args(["--", &file])
                .status()
                .unwrap();
            assert!(matches!(status.code(), Some(0 | 1)), "{value:?}: {status}");
            assert_eq!(
                status.success(),
                crate::sink::contains_token(text, value),
                "{value:?} in {text:?}"
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_manifests_skills_and_rule_files_are_read() {
        let cases = [
            ("package.json", true),
            ("platform/backend/package.json", true),
            (".agents/skills/deploy/SKILL.md", true),
            ("AGENTS.md", true),
            ("platform/CLAUDE.md", true),
            ("GEMINI.md", true),
            ("README.md", false),
            (".agents/skills/deploy/references/rollback.md", false),
            ("package.json.bak", false),
            ("src/main.rs", false),
        ];
        for (path, read) in cases {
            assert_eq!(wants_text(path), read, "{path}");
        }
    }

    #[test]
    fn the_index_reads_manifests_and_doc_lines_from_the_texts() {
        let text = |path: &str, text: &str| TrackedFile {
            text: Some(text.into()),
            ..file(path)
        };
        let index = index(
            repo(),
            &[
                text(
                    "package.json",
                    r#"{"name":"app","scripts":{"lint":"x","test":"y"}}"#,
                ),
                text("web/package.json", r#"{"private":true}"#),
                text("bad/package.json", r#"{"scripts": ["lint"]}"#),
                text("cut/package.json", r#"{"scripts": {"#),
                text("arr/package.json", "[]"),
                file("unsent/package.json"),
                text(
                    "AGENTS.md",
                    "# Run the whole suite before you push anything\n\n- Run **`pnpm lint`** before every single push.\nKeep it short.\n-\n> \n1.\n2)\n```bash\n```\n~~~\n~~~\n---\n***\n| Step | Command |\n| --- | :---: |\n",
                ),
                text(
                    "notes/package.md",
                    "Run the whole suite before you push anything.",
                ),
            ],
        );
        let c = &index.checkout;
        let packages: Vec<(&str, Option<&str>, Vec<&str>)> = c
            .packages
            .iter()
            .map(|(m, p)| {
                (
                    m.as_str(),
                    p.name.as_deref(),
                    p.scripts.iter().map(String::as_str).collect(),
                )
            })
            .collect();
        assert_eq!(
            packages,
            [
                ("package.json", Some("app"), vec!["lint", "test"]),
                ("web/package.json", None, vec![]),
            ]
        );
        assert_eq!(
            c.doc_lines.iter().collect::<Vec<_>>(),
            [(
                &RepoPath::parse("AGENTS.md").unwrap(),
                &BTreeSet::from([
                    "keep it short".to_owned(),
                    "run pnpm lint before every single push".to_owned(),
                    "| step | command |".to_owned(),
                ])
            )]
        );
    }

    #[test]
    fn a_base_is_bounded_utf8_text() {
        assert_eq!(
            base_text(b"# Agents\n".to_vec()).as_deref(),
            Ok("# Agents\n")
        );
        assert_eq!(base_text(b"a\0b".to_vec()), Err(BaseUnreadable::NotText));
        assert_eq!(
            base_text(vec![0xff, 0xfe, b'a']),
            Err(BaseUnreadable::NotText)
        );
        assert_eq!(
            base_text(vec![b'a'; MAX_BASE_BYTES + 1]),
            Err(BaseUnreadable::TooLarge {
                bytes: MAX_BASE_BYTES + 1
            })
        );
    }
}
