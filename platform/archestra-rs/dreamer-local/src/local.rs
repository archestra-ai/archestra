//! The local inputs: session files, the read-only repo checkouts they ran in, and the person's
//! own setup under the home directory.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use dreamer_core::corpus::Day;
use dreamer_core::sink::{
    self, ContentHash, Destination, FrozenTarget, OwnerId, PersonalInventory, PersonalPath,
    RepoPath, SkillName,
};
use dreamer_core::{CanonicalRepo, ClaudeCode, Role, Session, SessionSource, canonical_repo};

#[derive(Debug, thiserror::Error)]
pub enum InputError {
    #[error("cannot read {path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("git {args} in {dir} failed: {stderr}")]
    Git {
        dir: PathBuf,
        args: String,
        stderr: String,
    },
    #[error("--repo {0}: its origin remote is not a canonical host/owner/repo")]
    NotCanonical(PathBuf),
}

fn io_error(path: &Path) -> impl FnOnce(std::io::Error) -> InputError + '_ {
    move |source| InputError::Io {
        path: path.to_owned(),
        source,
    }
}

pub fn git(dir: &Path, args: &[&str]) -> Result<String, InputError> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_NO_LAZY_FETCH", "1")
        .output()
        .map_err(io_error(dir))?;
    match output.status.success() {
        true => Ok(String::from_utf8_lossy(&output.stdout).into_owned()),
        false => Err(InputError::Git {
            dir: dir.to_owned(),
            args: args.join(" "),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        }),
    }
}

/// Today in UTC.
pub fn today() -> Day {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    day_of_epoch_days(i64::try_from(secs / 86_400).unwrap_or(0))
}

fn day_of_epoch_days(days: i64) -> Day {
    // Howard Hinnant's civil_from_days; `Day` parses only its wire form.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    Day::try_from(format!("{y:04}-{m:02}-{d:02}").as_str()).expect("civil_from_days is a valid day")
}

// ---------------------------------------------------------------------------------------------
// Sessions

/// Which session files to read.
#[derive(Clone, Debug)]
pub struct SessionQuery {
    pub dir: PathBuf,
    /// A substring of the project folder name.
    pub project: Option<String>,
    /// The most recent this many files.
    pub limit: Option<usize>,
    /// Files last written more than this many days ago are out of the window.
    pub window_days: u32,
}

struct SessionFile {
    id: String,
    path: PathBuf,
    modified: SystemTime,
}

/// `<dir>/<project>/<session id>.jsonl`, newest first.
fn session_files(query: &SessionQuery) -> Result<Vec<SessionFile>, InputError> {
    let oldest = SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(
            u64::from(query.window_days) * 86_400,
        ))
        .unwrap_or(UNIX_EPOCH);
    let mut files = Vec::new();
    for project in std::fs::read_dir(&query.dir).map_err(io_error(&query.dir))? {
        let project = project.map_err(io_error(&query.dir))?.path();
        let name = project.file_name().and_then(OsStr::to_str).unwrap_or("");
        let wanted = query.project.as_deref().is_none_or(|p| name.contains(p));
        if !project.is_dir() || !wanted {
            continue;
        }
        for file in std::fs::read_dir(&project).map_err(io_error(&project))? {
            let path = file.map_err(io_error(&project))?.path();
            let Some(id) = path
                .file_stem()
                .and_then(OsStr::to_str)
                .filter(|_| path.extension() == Some(OsStr::new("jsonl")))
            else {
                continue;
            };
            let modified = path
                .metadata()
                .and_then(|m| m.modified())
                .map_err(io_error(&path))?;
            if modified >= oldest {
                files.push(SessionFile {
                    id: id.to_owned(),
                    path,
                    modified,
                });
            }
        }
    }
    files.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.id.cmp(&b.id)));
    files.truncate(query.limit.unwrap_or(usize::MAX));
    Ok(files)
}

/// One piece of a session (the part between two compactions), with what the host knows of it.
#[derive(Clone, Debug)]
pub struct LocalPiece {
    pub session: Session,
    pub day: Day,
    /// The raw origin remote of the folder it ran in, or "".
    pub remote: String,
    pub canonical: Option<CanonicalRepo>,
}

impl LocalPiece {
    pub fn count(&self, role: Role) -> u32 {
        let n = self
            .session
            .events
            .iter()
            .filter(|e| e.role == role)
            .count();
        u32::try_from(n).unwrap_or(u32::MAX)
    }
}

pub struct SessionSet {
    pub files: usize,
    pub pieces: Vec<LocalPiece>,
    /// Pieces without a readable last timestamp: no day, so no evidence.
    pub undated: usize,
}

pub fn read_sessions(query: &SessionQuery, repos: &RepoMap) -> Result<SessionSet, InputError> {
    let files = session_files(query)?;
    let mut remotes: BTreeMap<String, String> = BTreeMap::new();
    let mut pieces = Vec::new();
    let mut undated = 0;
    for file in &files {
        let bytes = std::fs::read(&file.path).map_err(io_error(&file.path))?;
        let session = ClaudeCode.read(&file.id, &bytes);
        let remote = remotes
            .entry(session.cwd.clone())
            .or_insert_with(|| repos.remote_of(&session.cwd))
            .clone();
        for piece in session.pieces() {
            let day = piece
                .end
                .as_deref()
                .and_then(|end| end.get(..10))
                .and_then(|d| Day::try_from(d).ok());
            let Some(day) = day else {
                undated += 1;
                continue;
            };
            pieces.push(LocalPiece {
                canonical: canonical_repo(&remote),
                remote: remote.clone(),
                day,
                session: piece,
            });
        }
    }
    Ok(SessionSet {
        files: files.len(),
        pieces,
        undated,
    })
}

// ---------------------------------------------------------------------------------------------
// Repositories

/// A `--repo` checkout: read, never written.
#[derive(Clone, Debug)]
pub struct LocalRepo {
    pub path: PathBuf,
    pub remote: String,
    pub canonical: CanonicalRepo,
}

#[derive(Clone, Debug, Default)]
pub struct RepoMap {
    repos: Vec<LocalRepo>,
}

impl RepoMap {
    pub fn open(paths: &[PathBuf]) -> Result<Self, InputError> {
        let mut repos = Vec::new();
        for path in paths {
            let path = path.canonicalize().map_err(io_error(path))?;
            let remote = git(&path, &["config", "--get", "remote.origin.url"])?
                .trim()
                .to_owned();
            let canonical =
                canonical_repo(&remote).ok_or_else(|| InputError::NotCanonical(path.clone()))?;
            repos.push(LocalRepo {
                path,
                remote,
                canonical,
            });
        }
        // Longest path first, so a nested checkout wins over its parent.
        repos.sort_by_key(|r| std::cmp::Reverse(r.path.as_os_str().len()));
        Ok(Self { repos })
    }

    pub fn iter(&self) -> impl Iterator<Item = &LocalRepo> {
        self.repos.iter()
    }

    /// The remote of a session folder: a `--repo` it is in (worktrees under it included), else
    /// the folder's own origin remote when it still exists, else "".
    fn remote_of(&self, cwd: &str) -> String {
        let cwd = Path::new(cwd);
        if let Some(repo) = self.repos.iter().find(|r| cwd.starts_with(&r.path)) {
            return repo.remote.clone();
        }
        match cwd.is_dir() {
            true => git(cwd, &["config", "--get", "remote.origin.url"])
                .map(|r| r.trim().to_owned())
                .unwrap_or_default(),
            false => String::new(),
        }
    }
}

/// A private clone of a `--repo` at its `HEAD`: the curator reads it, the sink indexes it, and
/// the source checkout is never touched. Removed with its temp dir.
pub struct Snapshot {
    pub root: PathBuf,
    pub commit: String,
    pub index: sink::Checkout,
    /// Markdown docs: README files, docs folders, skills and rule files.
    doc_paths: Vec<RepoPath>,
    _dir: tempfile::TempDir,
}

const RULE_FILES: [&str; 3] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];

impl Snapshot {
    pub fn take(repo: &LocalRepo) -> Result<Self, InputError> {
        let commit = git(&repo.path, &["rev-parse", "HEAD"])?.trim().to_owned();
        let dir = tempfile::Builder::new()
            .prefix("dreamer-local-repo-")
            .tempdir()
            .map_err(io_error(&repo.path))?;
        let root = dir.path().join("repo");
        let source = repo.path.to_string_lossy();
        let target = root.to_string_lossy();
        // --shared borrows the source's objects through alternates: nothing is written there.
        git(
            dir.path(),
            &[
                "clone",
                "--quiet",
                "--shared",
                "--no-checkout",
                &source,
                &target,
            ],
        )?;
        git(&root, &["checkout", "--quiet", "--detach", &commit])?;
        let root = root.canonicalize().map_err(io_error(&root))?;

        let mut files = BTreeSet::new();
        let mut symlinks = BTreeMap::new();
        for line in git(&root, &["ls-files", "-s", "-z"])?.split('\0') {
            // `<mode> <object> <stage>\t<path>`
            let Some((meta, path)) = line.split_once('\t') else {
                continue;
            };
            let Some(path) = RepoPath::parse(path) else {
                continue;
            };
            match meta.starts_with("120000") {
                true => {
                    let target = std::fs::read_link(root.join(path.as_str()))
                        .ok()
                        .and_then(|t| resolve_link(&path, &t));
                    if let Some(target) = target {
                        symlinks.insert(path, target);
                    }
                }
                false => {
                    files.insert(path);
                }
            }
        }
        let file_name = |p: &RepoPath| p.as_str().rsplit('/').next().unwrap_or("").to_owned();
        let rule_files: BTreeSet<RepoPath> = files
            .iter()
            .filter(|p| RULE_FILES.contains(&file_name(p).as_str()))
            .cloned()
            .collect();
        let skills: BTreeSet<RepoPath> = files
            .iter()
            .filter(|p| file_name(p) == "SKILL.md")
            .cloned()
            .collect();
        let skill_roots: BTreeSet<RepoPath> =
            skills.iter().filter_map(|s| parent(&parent(s)?)).collect();
        let doc_paths = files
            .iter()
            .filter(|p| {
                let name = file_name(p);
                let markdown = name.ends_with(".md") || name.ends_with(".mdx");
                markdown
                    && (name.to_ascii_lowercase().starts_with("readme")
                        || p.as_str().starts_with("docs/")
                        || p.as_str().contains("/docs/")
                        || skills.iter().any(|s| {
                            parent(s).is_some_and(|f| {
                                p.as_str().starts_with(&format!("{}/", f.as_str()))
                            })
                        })
                        || rule_files.contains(p))
            })
            .cloned()
            .collect();
        Ok(Self {
            index: sink::Checkout {
                repo: repo.canonical.clone(),
                files,
                symlinks,
                rule_files,
                skills,
                skill_roots,
                facts: BTreeSet::new(),
            },
            root,
            commit,
            doc_paths,
            _dir: dir,
        })
    }

    /// The text of a tracked file at the commit; `None` for a missing or non-UTF-8 file.
    pub fn text(&self, path: &RepoPath) -> Option<String> {
        std::fs::read_to_string(self.root.join(path.as_str())).ok()
    }

    /// Whether `value` occurs verbatim in a tracked file, and in a doc file.
    pub fn occurrences(&self, value: &str) -> (bool, bool) {
        let found = |pathspecs: &[&str]| {
            let mut args = vec!["grep", "-q", "-F", "-I", "-e", value, "--"];
            args.extend_from_slice(pathspecs);
            git(&self.root, &args).is_ok()
        };
        let in_repo = found(&[]);
        let docs: Vec<&str> = self.doc_paths.iter().map(RepoPath::as_str).collect();
        // A long doc list would overflow argv; chunk it.
        let in_docs = in_repo && docs.chunks(500).any(found);
        (in_repo, in_docs)
    }
}

fn parent(path: &RepoPath) -> Option<RepoPath> {
    RepoPath::parse(path.as_str().rsplit_once('/')?.0)
}

/// A symlink's target as a repo path, resolved against the link's folder.
fn resolve_link(link: &RepoPath, target: &Path) -> Option<RepoPath> {
    let mut parts: Vec<&str> = link.as_str().split('/').collect();
    parts.pop();
    for part in target.to_str()?.split('/') {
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

// ---------------------------------------------------------------------------------------------
// The person's own setup

/// The person's setup as the sink sees it, and the texts edits may anchor on. Settings files
/// are listed but never read: they hold tokens, and the base goes to the model.
pub fn personal_setup(
    home: &Path,
    hash: fn(&[u8]) -> String,
) -> (PersonalInventory, Vec<FrozenTarget>) {
    let owner = OwnerId(OWNER.to_owned());
    let mut frozen = Vec::new();
    let mut freeze = |path: &PersonalPath, file: &Path| {
        if let Ok(text) = std::fs::read_to_string(file) {
            frozen.push(FrozenTarget {
                destination: Destination::Personal {
                    owner: owner.clone(),
                    path: path.clone(),
                },
                hash: ContentHash(hash(text.as_bytes())),
                text,
                protected: Vec::new(),
            });
        }
    };
    let claude = home.join(".claude");
    let personal = |tail: &str| PersonalPath::parse(&format!("~/.claude/{tail}"));
    let rule = personal("CLAUDE.md").filter(|_| claude.join("CLAUDE.md").is_file());
    if let Some(rule) = &rule {
        freeze(rule, &claude.join("CLAUDE.md"));
    }
    let settings: BTreeSet<PersonalPath> = ["settings.json", "settings.local.json"]
        .into_iter()
        .filter(|f| claude.join(f).is_file())
        .filter_map(personal)
        .collect();
    let mut skills = BTreeMap::new();
    if let Ok(entries) = std::fs::read_dir(claude.join("skills")) {
        for entry in entries.flatten() {
            let file = entry.path().join("SKILL.md");
            let name = entry.file_name().to_string_lossy().into_owned();
            let (Some(skill), Some(path)) = (
                SkillName::parse(&name),
                personal(&format!("skills/{name}/SKILL.md")),
            ) else {
                continue;
            };
            if file.is_file() {
                freeze(&path, &file);
                skills.insert(skill, path);
            }
        }
    }
    let inventory = PersonalInventory {
        rule,
        settings,
        skills,
        skill_root: personal("skills"),
    };
    (inventory, frozen)
}

/// The one person of a local run.
pub const OWNER: &str = "me";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_round_trip() {
        assert_eq!(day_of_epoch_days(0).to_string(), "1970-01-01");
        assert_eq!(day_of_epoch_days(20_438).to_string(), "2025-12-16");
        assert_eq!(day_of_epoch_days(11_016).to_string(), "2000-02-29");
    }

    #[test]
    fn links_resolve_inside_the_repo() {
        let link = RepoPath::parse("a/CLAUDE.md").unwrap();
        assert_eq!(
            resolve_link(&link, Path::new("AGENTS.md"))
                .unwrap()
                .as_str(),
            "a/AGENTS.md"
        );
        assert_eq!(
            resolve_link(&link, Path::new("../AGENTS.md"))
                .unwrap()
                .as_str(),
            "AGENTS.md"
        );
        assert!(resolve_link(&link, Path::new("../../x")).is_none());
    }
}
