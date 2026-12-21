//! The local inputs: session files, the read-only repo checkouts they ran in, and the person's
//! own setup under the home directory.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nocturne_core::checkout::{self, CheckoutIndex, TrackedFile};
use nocturne_core::corpus::Day;
use nocturne_core::fit::LineRange;
use nocturne_core::later_edit::CommitId;
use nocturne_core::sink::{
    self, ContentHash, Destination, FrozenTarget, OwnerId, PersonalInventory, PersonalPath,
    RepoPath, SkillName,
};
use nocturne_core::{CanonicalRepo, Role, Session, canonical_repo};
use serde::Serialize;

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
    #[error(
        "--repo {dir}: cannot pin origin's default branch ({source}); pass --repo-ref HEAD to pin the local head"
    )]
    NoOriginDefault {
        dir: PathBuf,
        source: Box<InputError>,
    },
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
        // A fetch that needs credentials fails instead of waiting on a prompt nobody sees.
        .env("GIT_TERMINAL_PROMPT", "0")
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

/// Now in UTC as `YYYY-MM-DDTHHMMSSZ`: sorts by time, and is a valid file name everywhere.
pub fn utc_stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let day = day_of_epoch_days(i64::try_from(secs / 86_400).unwrap_or(0));
    let s = secs % 86_400;
    format!("{day}T{:02}{:02}{:02}Z", s / 3600, s / 60 % 60, s % 60)
}

/// `at` in UTC as ISO 8601 with milliseconds, such as `2026-12-19T10:04:05.123Z`.
pub fn utc_iso(at: SystemTime) -> String {
    let since = at.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let day = day_of_epoch_days(i64::try_from(secs / 86_400).unwrap_or(0));
    let s = secs % 86_400;
    format!(
        "{day}T{:02}:{:02}:{:02}.{:03}Z",
        s / 3600,
        s / 60 % 60,
        s % 60,
        since.subsec_millis()
    )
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

/// `<dir>/<project>/<session id>.jsonl`, newest first, of the files `keep` keeps.
fn session_files(
    query: &SessionQuery,
    keep: &dyn Fn(&Path) -> bool,
) -> Result<Vec<SessionFile>, InputError> {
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
            if modified >= oldest && keep(&path) {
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

/// How many session files under `dir` that `keep` keeps were written after `since`: what the
/// local app counts to start a run by itself.
pub fn sessions_written_since(
    dir: &Path,
    since: SystemTime,
    keep: &dyn Fn(&Path) -> bool,
) -> Result<usize, InputError> {
    let query = SessionQuery {
        dir: dir.to_owned(),
        project: None,
        limit: None,
        window_days: 3650,
    };
    let files = session_files(&query, keep)?;
    Ok(files.iter().filter(|f| f.modified > since).count())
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
    /// All cuts of each selected session, including undated pieces. Never
    /// infer that a file outside the selected window has been withdrawn.
    pub cuts: BTreeMap<String, BTreeSet<String>>,
    /// Pieces without a readable last timestamp: no day, so no evidence.
    pub undated: usize,
}

pub fn read_sessions(query: &SessionQuery, repos: &RepoMap) -> Result<SessionSet, InputError> {
    read_sessions_where(query, repos, &|_| true)
}

/// `read_sessions` over the session files `keep` keeps, such as those a skip list leaves.
pub fn read_sessions_where(
    query: &SessionQuery,
    repos: &RepoMap,
    keep: &dyn Fn(&Path) -> bool,
) -> Result<SessionSet, InputError> {
    let files = session_files(query, keep)?;
    let mut remotes: BTreeMap<String, String> = BTreeMap::new();
    let mut pieces = Vec::new();
    let mut cuts = BTreeMap::<String, BTreeSet<String>>::new();
    let mut undated = 0;
    for file in &files {
        let bytes = std::fs::read(&file.path).map_err(io_error(&file.path))?;
        let session = Session::read_claude_code(&file.id, &bytes);
        let remote = remotes
            .entry(session.cwd.clone())
            .or_insert_with(|| repos.remote_of(&session.cwd))
            .clone();
        for piece in session.pieces() {
            cuts.entry(file.id.clone())
                .or_default()
                .insert(piece.id.clone());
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
        cuts,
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
            let remote = remote_url(&path)?;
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
    /// the folder's own main remote (see [`main_remote`]) when it still exists, else "".
    fn remote_of(&self, cwd: &str) -> String {
        let cwd = Path::new(cwd);
        if let Some(repo) = self.repos.iter().find(|r| cwd.starts_with(&r.path)) {
            return repo.remote.clone();
        }
        match cwd.is_dir() {
            true => remote_url(cwd).unwrap_or_default(),
            false => String::new(),
        }
    }
}

/// Binds the pieces of no repository whose folder lies in one of `repos`: a session folder
/// gone since a run named its checkout, such as a removed worktree.
pub fn bind_pieces(pieces: &mut [LocalPiece], repos: &RepoMap) {
    let mut remotes: BTreeMap<String, String> = BTreeMap::new();
    for p in pieces.iter_mut().filter(|p| p.remote.is_empty()) {
        let cwd = Path::new(&p.session.cwd);
        let remote = remotes
            .entry(p.session.cwd.clone())
            .or_insert_with(|| {
                repos
                    .iter()
                    .find(|r| cwd.starts_with(&r.path))
                    .map(|r| r.remote.clone())
                    .unwrap_or_default()
            })
            .clone();
        if !remote.is_empty() {
            p.canonical = canonical_repo(&remote);
            p.remote = remote;
        }
    }
}

/// The main checkouts the sessions of `pieces` ran in, for the repositories with at least
/// `min_sessions` sessions there that `explicit` does not name: what a run reads as if the
/// person had named them. A worktree counts for its main checkout, and a session folder that
/// is gone counts for the checkout whose folder holds it. Of two checkouts of one repository,
/// the one with more sessions is kept. Git runs once per folder, not per session.
pub fn detect_repos(
    pieces: &[LocalPiece],
    explicit: &RepoMap,
    min_sessions: usize,
) -> Vec<PathBuf> {
    let mut sessions_of: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for p in pieces {
        sessions_of
            .entry(p.session.cwd.as_str())
            .or_default()
            .insert(nocturne_core::evidence::base_session(&p.session.id));
    }
    // Each folder that is still there, to the main checkout it belongs to.
    let mut main_of: BTreeMap<&str, PathBuf> = BTreeMap::new();
    let mut canonical_of: BTreeMap<PathBuf, Option<CanonicalRepo>> = BTreeMap::new();
    for cwd in sessions_of.keys().copied() {
        let dir = Path::new(cwd);
        if cwd.is_empty() || !dir.is_dir() {
            continue;
        }
        let Some(main) = main_checkout(dir) else {
            continue;
        };
        canonical_of
            .entry(main.clone())
            .or_insert_with(|| remote_url(&main).ok().and_then(|r| canonical_repo(&r)));
        main_of.insert(cwd, main);
    }
    let mains: Vec<PathBuf> = canonical_of
        .iter()
        .filter(|(_, canonical)| canonical.is_some())
        .map(|(main, _)| main.clone())
        .collect();
    // The sessions of each main checkout, those of folders gone since included.
    let mut sessions: BTreeMap<&Path, BTreeSet<&str>> = BTreeMap::new();
    for (cwd, ids) in &sessions_of {
        let main = main_of.get(cwd).map(PathBuf::as_path).or_else(|| {
            mains
                .iter()
                .filter(|m| Path::new(cwd).starts_with(m))
                .max_by_key(|m| m.as_os_str().len())
                .map(PathBuf::as_path)
        });
        if let Some(main) = main {
            sessions
                .entry(main)
                .or_default()
                .extend(ids.iter().copied());
        }
    }
    let named: BTreeSet<&CanonicalRepo> = explicit.iter().map(|r| &r.canonical).collect();
    let mut best: BTreeMap<&CanonicalRepo, (&Path, usize)> = BTreeMap::new();
    for (main, ids) in &sessions {
        let Some(Some(canonical)) = canonical_of.get(*main) else {
            continue;
        };
        if named.contains(canonical) || ids.len() < min_sessions {
            continue;
        }
        let entry = best.entry(canonical).or_insert((main, ids.len()));
        if ids.len() > entry.1 {
            *entry = (main, ids.len());
        }
    }
    best.into_values()
        .map(|(main, _)| main.to_owned())
        .collect()
}

/// The main checkout of the git working tree `dir` is in: for a worktree, the checkout it
/// was added from. None when `dir` is in no working tree.
fn main_checkout(dir: &Path) -> Option<PathBuf> {
    let common = git(
        dir,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .ok()?;
    let common = PathBuf::from(common.trim());
    // A bare repository has no working tree to read.
    if common.file_name() != Some(OsStr::new(".git")) {
        return None;
    }
    common.parent()?.canonicalize().ok()
}

/// Which commit of a `--repo` the run reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RepoRef {
    /// The head of origin's default branch, fetched first: what the team shares, not a local
    /// branch or unpushed work.
    OriginDefault,
    /// A revision of the local checkout as given, such as `HEAD`.
    Local(String),
}

/// The commit a `--repo` is read at, and the ref it came from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Pin {
    /// Such as `origin/main` or `HEAD`.
    #[serde(rename = "ref")]
    pub reference: String,
    pub commit: String,
}

impl RepoRef {
    pub fn pin(&self, repo: &Path) -> Result<Pin, InputError> {
        let reference = match self {
            Self::Local(reference) => reference.clone(),
            Self::OriginDefault => {
                origin_default(repo).map_err(|source| InputError::NoOriginDefault {
                    dir: repo.to_owned(),
                    source: Box::new(source),
                })?
            }
        };
        let commit = git(
            repo,
            &["rev-parse", "--verify", &format!("{reference}^{{commit}}")],
        )?
        .trim()
        .to_owned();
        Ok(Pin { reference, commit })
    }
}

/// The remotes a checkout's shared history is read from, in order: a fork or a clone made with
/// `-o upstream` has no `origin`.
const MAIN_REMOTES: [&str; 2] = ["origin", "upstream"];

/// The first of [`MAIN_REMOTES`] the checkout has.
fn main_remote(repo: &Path) -> Result<&'static str, InputError> {
    let mut last = None;
    for name in MAIN_REMOTES {
        match git(repo, &["config", "--get", &format!("remote.{name}.url")]) {
            Ok(_) => return Ok(name),
            Err(e) => last = Some(e),
        }
    }
    Err(last.expect("MAIN_REMOTES is not empty"))
}

/// The URL of the checkout's main remote.
fn remote_url(repo: &Path) -> Result<String, InputError> {
    let name = main_remote(repo)?;
    Ok(
        git(repo, &["config", "--get", &format!("remote.{name}.url")])?
            .trim()
            .to_owned(),
    )
}

/// `<remote>/<default branch>` of the main remote after a fetch: the local record of its HEAD
/// when there is one, else the remote's answer.
fn origin_default(repo: &Path) -> Result<String, InputError> {
    let remote = main_remote(repo)?;
    git(repo, &["fetch", "--quiet", remote])?;
    let tracking = format!("refs/remotes/{remote}/");
    if let Ok(head) = git(
        repo,
        &["symbolic-ref", "--quiet", &format!("{tracking}HEAD")],
    ) && let Some(branch) = head.trim().strip_prefix(&tracking)
    {
        return Ok(format!("{remote}/{branch}"));
    }
    // `ref: refs/heads/<branch>\tHEAD`
    let listed = git(repo, &["ls-remote", "--symref", remote, "HEAD"])?;
    listed
        .lines()
        .find_map(|l| l.strip_prefix("ref: refs/heads/")?.strip_suffix("\tHEAD"))
        .map(|branch| format!("{remote}/{branch}"))
        .ok_or_else(|| InputError::Git {
            dir: repo.to_owned(),
            args: format!("ls-remote --symref {remote} HEAD"),
            stderr: format!("{remote} names no default branch"),
        })
}

/// A private clone of a `--repo` at its pinned commit: the curator reads it, the sink indexes
/// it, and the source checkout's files are never touched (a default pin fetches origin into it).
/// Removed with its temp dir.
pub struct Snapshot {
    pub root: PathBuf,
    pub commit: String,
    pub pin: Pin,
    pub index: sink::Checkout,
    /// Markdown docs: README files, docs folders, skills and rule files.
    doc_paths: Vec<RepoPath>,
    not_facts: Vec<String>,
    /// The commits at the clone's shallow boundary: blame stops there, so their dates are not
    /// when a line changed. Empty for a full history, `None` when they could not be read.
    pub shallow: Option<Vec<CommitId>>,
    _dir: tempfile::TempDir,
}

impl Snapshot {
    pub fn take(repo: &LocalRepo, reference: &RepoRef) -> Result<Self, InputError> {
        let pin = reference.pin(&repo.path)?;
        let commit = pin.commit.clone();
        let dir = tempfile::Builder::new()
            .prefix("nocturne-local-repo-")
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

        let mut tracked = Vec::new();
        for line in git(&root, &["ls-files", "-s", "-z"])?.split('\0') {
            // `<mode> <object> <stage>\t<path>`
            let Some((meta, path)) = line.split_once('\t') else {
                continue;
            };
            let link = match meta.starts_with("120000") {
                true => match std::fs::read_link(root.join(path)) {
                    Ok(target) => Some(target.to_string_lossy().into_owned()),
                    Err(_) => continue,
                },
                false => None,
            };
            let text = match link {
                None if checkout::wants_text(path) => read_text(&root.join(path)),
                _ => None,
            };
            tracked.push(TrackedFile {
                path: path.to_owned(),
                link,
                text,
            });
        }
        let CheckoutIndex {
            checkout,
            docs,
            not_facts,
        } = checkout::index(repo.canonical.clone(), &tracked);
        Ok(Self {
            index: checkout,
            shallow: shallow_commits(&root),
            root,
            commit,
            pin,
            doc_paths: docs,
            not_facts,
            _dir: dir,
        })
    }

    /// `git blame --line-porcelain` of `lines` of `path` at the pinned commit; `None` when blame
    /// fails, runs past its time or its output past its bound: those lines are unknown.
    pub fn blame(&self, path: &RepoPath, lines: LineRange) -> Option<String> {
        let range = lines.to_string();
        bounded_git(
            &self.root,
            &[
                "blame",
                "--line-porcelain",
                "--root",
                "-L",
                &range,
                &self.commit,
                "--",
                path.as_str(),
            ],
        )
    }

    /// The text of a tracked file at the commit as a target's base: `None` for a missing file,
    /// an error for one too large to read or not text.
    pub fn base(&self, path: &RepoPath) -> Option<Result<String, checkout::BaseUnreadable>> {
        let file = self.root.join(path.as_str());
        let bytes = usize::try_from(std::fs::metadata(&file).ok()?.len()).unwrap_or(usize::MAX);
        if bytes > checkout::MAX_BASE_BYTES {
            return Some(Err(checkout::BaseUnreadable::TooLarge { bytes }));
        }
        Some(checkout::base_text(std::fs::read(&file).ok()?))
    }

    /// Search only tracked facts with the core's whole-token ERE. A git error is
    /// retryable; only exit status 1 is a definitive miss.
    pub fn occurrences(&self, pattern: &str) -> Option<(bool, bool)> {
        let found = |pathspecs: Vec<String>| {
            let status = Command::new("git")
                .arg("-C")
                .arg(&self.root)
                .args(["grep", "-q", "-E", "-I", "-e", pattern, "--"])
                .args(pathspecs)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .env("GIT_NO_LAZY_FETCH", "1")
                .env("GIT_TERMINAL_PROMPT", "0")
                .status()
                .ok()?;
            match status.code() {
                Some(0) => Some(true),
                Some(1) => Some(false),
                _ => None,
            }
        };
        if !found(
            self.not_facts
                .iter()
                .map(|glob| format!(":(exclude,glob){glob}"))
                .collect(),
        )? {
            return Some((false, false));
        }
        for docs in self.doc_paths.chunks(500) {
            if found(
                docs.iter()
                    .map(|p| format!(":(literal){}", p.as_str()))
                    .collect(),
            )? {
                return Some((true, true));
            }
        }
        Some((true, false))
    }
}

/// The most a blame may print or take: a range of a base no larger than a base may be is far
/// below either.
const BLAME_MAX_BYTES: usize = 8 << 20;
const BLAME_TIMEOUT: Duration = Duration::from_secs(20);

/// Local git's stdout, or `None` when it fails, prints more than [`BLAME_MAX_BYTES`] or runs past
/// [`BLAME_TIMEOUT`]; then it is killed.
fn bounded_git(dir: &Path, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // Read aside, to the end: a child blocked on a full pipe would never exit. What passes the
    // bound is dropped, and the timeout bounds the rest.
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut chunk = [0u8; 64 << 10];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => return Some(out),
                Ok(n) if out.len() <= BLAME_MAX_BYTES => out.extend_from_slice(&chunk[..n]),
                Ok(_) => {}
                Err(_) => return None,
            }
        }
    });
    let deadline = Instant::now() + BLAME_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    // Killed or exited, the child closed its end: the reader ends too.
    let out = reader.join().ok()??;
    match status {
        Some(status) if status.success() && out.len() <= BLAME_MAX_BYTES => {
            String::from_utf8(out).ok()
        }
        _ => None,
    }
}

/// The commits listed as the repository's shallow boundary: none for a full clone (no shallow
/// file), `None` when they cannot be read.
fn shallow_commits(root: &Path) -> Option<Vec<CommitId>> {
    let file = root.join(
        git(root, &["rev-parse", "--git-path", "shallow"])
            .ok()?
            .trim(),
    );
    match std::fs::read_to_string(file) {
        Ok(listed) => Some(
            listed
                .lines()
                .filter_map(|line| CommitId::parse(line.trim()))
                .collect(),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
        Err(_) => None,
    }
}

/// A file's text when it is bounded UTF-8 text: a manifest or doc too large or binary is left out
/// of the index rather than failing the run.
fn read_text(file: &Path) -> Option<String> {
    let bytes = usize::try_from(std::fs::metadata(file).ok()?.len()).unwrap_or(usize::MAX);
    if bytes > checkout::MAX_BASE_BYTES {
        return None;
    }
    checkout::base_text(std::fs::read(file).ok()?).ok()
}

// ---------------------------------------------------------------------------------------------
// The person's own setup

/// The person's setup as the sink sees it, and the texts edits may anchor on. Settings files
/// are listed but never read: they hold tokens, and the base goes to the model.
pub fn personal_setup(home: &Path) -> PersonalSetup {
    let owner = OwnerId(OWNER.to_owned());
    let mut frozen = Vec::new();
    let mut modified = BTreeMap::new();
    let mut freeze = |path: &PersonalPath, file: &Path| {
        let Ok((text, at)) = read_with_mtime(file) else {
            return;
        };
        frozen.push(FrozenTarget {
            destination: Destination::Personal {
                owner: owner.clone(),
                path: path.clone(),
            },
            hash: ContentHash::of_text(&text),
            text,
            protected: Vec::new(),
        });
        if let Some(at) = at {
            modified.insert(path.clone(), utc_iso(at));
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
        repo_skills: BTreeSet::new(),
    };
    PersonalSetup {
        inventory,
        frozen,
        modified,
    }
}

/// The names of the skills of the checkouts of `worked`, the repositories the person worked in:
/// `<checkout>/.claude/skills/<name>/SKILL.md` and `.agents/skills`, as the app's setup upload
/// lists a repository's skills. A new personal skill must not take one of them.
pub fn repo_skill_names(repos: &RepoMap, worked: &BTreeSet<CanonicalRepo>) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for repo in repos.iter().filter(|r| worked.contains(&r.canonical)) {
        for folder in [".claude", ".agents"] {
            let Ok(entries) = std::fs::read_dir(repo.path.join(folder).join("skills")) else {
                continue;
            };
            for entry in entries.flatten() {
                if entry.path().join("SKILL.md").is_file() {
                    names.insert(entry.file_name().to_string_lossy().trim().to_owned());
                }
            }
        }
    }
    names.retain(|n| !n.is_empty());
    names
}

/// The person's own setup as a run reads it once, up front.
pub struct PersonalSetup {
    pub inventory: PersonalInventory,
    /// Each file's text, pinned for the run.
    pub frozen: Vec<FrozenTarget>,
    /// When each pinned file last changed, as ISO 8601: a hint for the Curator that the person
    /// may have changed it after the evidence.
    pub modified: BTreeMap<PersonalPath, String>,
}

/// A file's text and when it last changed, both of one open handle: the time is read after the
/// text, so a write in between makes it later than the text, never earlier.
fn read_with_mtime(file: &Path) -> std::io::Result<(String, Option<SystemTime>)> {
    let mut handle = std::fs::File::open(file)?;
    let mut text = String::new();
    handle.read_to_string(&mut text)?;
    let at = handle.metadata().and_then(|m| m.modified()).ok();
    Ok((text, at))
}

/// The one person of a local run.
pub const OWNER: &str = "me";

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    struct Repos {
        _tmp: tempfile::TempDir,
        local: LocalRepo,
        /// The head of origin's default branch, `trunk`.
        trunk: String,
        /// The head of origin's other branch, `release`.
        release: String,
    }

    /// An origin whose default branch is `trunk`, and a clone of it whose HEAD is a local commit
    /// origin has never seen, on a branch of its own.
    fn repos() -> Repos {
        let tmp = tempfile::tempdir().unwrap();
        let seed = tmp.path().join("seed");
        std::fs::create_dir_all(&seed).unwrap();
        run(&seed, &["init", "--quiet", "--initial-branch", "trunk"]);
        std::fs::write(seed.join("AGENTS.md"), "# Agents\n").unwrap();
        std::fs::write(seed.join("package.json"), r#"{"scripts": {"check": "x"}}"#).unwrap();
        run(&seed, &["add", "."]);
        run(&seed, &["commit", "--quiet", "-m", "one"]);
        run(&seed, &["branch", "release"]);
        let origin = tmp.path().join("origin.git");
        run(
            tmp.path(),
            &[
                "clone",
                "--quiet",
                "--bare",
                seed.to_str().unwrap(),
                origin.to_str().unwrap(),
            ],
        );
        let path = tmp.path().join("local");
        run(
            tmp.path(),
            &[
                "clone",
                "--quiet",
                origin.to_str().unwrap(),
                path.to_str().unwrap(),
            ],
        );
        // Origin moves on after the clone: only a fetch sees its new head.
        std::fs::write(seed.join("README.md"), "# Readme\n").unwrap();
        run(&seed, &["add", "."]);
        run(&seed, &["commit", "--quiet", "-m", "two"]);
        run(
            &seed,
            &["push", "--quiet", origin.to_str().unwrap(), "trunk"],
        );
        let trunk = run(&seed, &["rev-parse", "trunk"]);
        let release = run(&seed, &["rev-parse", "release"]);
        run(&path, &["checkout", "--quiet", "-b", "mine"]);
        std::fs::write(path.join("NOTES.md"), "unpushed\n").unwrap();
        run(&path, &["add", "."]);
        run(&path, &["commit", "--quiet", "-m", "unpushed"]);
        let remote = "https://github.com/acme/demo.git".to_owned();
        let local = LocalRepo {
            path: path.canonicalize().unwrap(),
            canonical: canonical_repo(&remote).unwrap(),
            remote,
        };
        Repos {
            _tmp: tmp,
            local,
            trunk,
            release,
        }
    }

    #[test]
    fn a_snapshot_reads_origins_default_branch_not_the_local_head() {
        let r = repos();
        let snapshot = Snapshot::take(&r.local, &RepoRef::OriginDefault).unwrap();
        assert_eq!(snapshot.pin.reference, "origin/trunk");
        assert_eq!(snapshot.commit, r.trunk);
        assert_eq!(run(&snapshot.root, &["rev-parse", "HEAD"]), r.trunk);
        assert!(snapshot.root.join("README.md").is_file());
        assert!(!snapshot.root.join("NOTES.md").exists());
        // The source checkout stays on its own branch, its files untouched.
        assert_eq!(
            run(&r.local.path, &["rev-parse", "--abbrev-ref", "HEAD"]),
            "mine"
        );
        assert_eq!(run(&r.local.path, &["status", "--porcelain"]), "");
    }

    #[test]
    fn repo_ref_head_reads_the_local_head() {
        let r = repos();
        let head = run(&r.local.path, &["rev-parse", "HEAD"]);
        let snapshot = Snapshot::take(&r.local, &RepoRef::Local("HEAD".into())).unwrap();
        assert_eq!(
            snapshot.pin,
            Pin {
                reference: "HEAD".into(),
                commit: head
            }
        );
        assert!(snapshot.root.join("NOTES.md").is_file());
    }

    #[test]
    fn the_local_record_of_origins_head_wins_and_without_it_origin_is_asked() {
        let r = repos();
        run(&r.local.path, &["remote", "set-head", "origin", "release"]);
        let pinned = RepoRef::OriginDefault.pin(&r.local.path).unwrap();
        assert_eq!(
            pinned,
            Pin {
                reference: "origin/release".into(),
                commit: r.release.clone()
            }
        );

        run(&r.local.path, &["remote", "set-head", "origin", "--delete"]);
        // A fetch would record origin's HEAD again otherwise.
        run(
            &r.local.path,
            &["config", "remote.origin.followRemoteHEAD", "never"],
        );
        let pinned = RepoRef::OriginDefault.pin(&r.local.path).unwrap();
        assert_eq!(
            pinned,
            Pin {
                reference: "origin/trunk".into(),
                commit: r.trunk.clone()
            }
        );
        let recorded = Command::new("git")
            .arg("-C")
            .arg(&r.local.path)
            .args(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
            .status()
            .unwrap();
        assert!(!recorded.success(), "the pin came from ls-remote");
    }

    #[test]
    fn the_skills_of_a_checkout_the_person_worked_in_are_their_repository_skills() {
        let r = repos();
        let main = r.local.path.canonicalize().unwrap();
        run(
            &main,
            &[
                "remote",
                "set-url",
                "origin",
                "https://github.com/acme/demo.git",
            ],
        );
        for skill in [".claude/skills/deploy", ".agents/skills/tidy"] {
            std::fs::create_dir_all(main.join(skill)).unwrap();
            std::fs::write(main.join(skill).join("SKILL.md"), "# Skill\n").unwrap();
        }
        std::fs::create_dir_all(main.join(".claude/skills/no-skill-file")).unwrap();
        let repos = RepoMap::open(std::slice::from_ref(&main)).unwrap();
        let demo = canonical_repo("https://github.com/acme/demo.git").unwrap();

        assert_eq!(
            repo_skill_names(&repos, &BTreeSet::from([demo])),
            BTreeSet::from(["deploy".to_owned(), "tidy".to_owned()])
        );
        assert!(repo_skill_names(&repos, &BTreeSet::new()).is_empty());
    }

    /// A piece of session `id` that ran in `cwd`, of no repository yet.
    fn piece(id: &str, cwd: &Path) -> LocalPiece {
        LocalPiece {
            session: Session {
                id: id.to_owned(),
                cwd: cwd.to_string_lossy().into_owned(),
                ..Session::default()
            },
            day: Day::try_from("2026-12-01").unwrap(),
            remote: String::new(),
            canonical: None,
        }
    }

    #[test]
    fn the_sessions_name_the_main_checkout_of_their_worktrees_and_folders_gone_since() {
        let r = repos();
        let main = r.local.path.canonicalize().unwrap();
        run(
            &main,
            &[
                "remote",
                "set-url",
                "origin",
                "https://github.com/acme/demo.git",
            ],
        );
        let worktree = main.join(".claude/worktrees/fix");
        run(
            &main,
            &[
                "worktree",
                "add",
                "--quiet",
                worktree.to_str().unwrap(),
                "-b",
                "fix",
            ],
        );
        let gone = main.join(".claude/worktrees/removed");
        let mut pieces = vec![
            piece("s1", &worktree),
            piece("s1", &worktree),
            piece("s2", &main),
            piece("s3", &gone),
        ];
        let explicit = RepoMap::default();
        // Three sessions: s1 twice (two pieces of one session) counts once.
        assert_eq!(detect_repos(&pieces, &explicit, 3), vec![main.clone()]);
        assert!(
            detect_repos(&pieces, &explicit, 4).is_empty(),
            "below the threshold"
        );

        let repos = RepoMap::open(std::slice::from_ref(&main)).unwrap();
        // A repository named in the settings is not found again.
        assert!(detect_repos(&pieces, &repos, 1).is_empty());
        bind_pieces(&mut pieces, &repos);
        let gone_piece = &pieces[3];
        assert_eq!(gone_piece.remote, "https://github.com/acme/demo.git");
        assert_eq!(
            gone_piece.canonical.as_ref().map(CanonicalRepo::as_str),
            Some("github.com/acme/demo")
        );
    }

    #[test]
    fn a_folder_in_no_repository_names_none() {
        let dir = tempfile::tempdir().unwrap();
        let pieces = vec![
            piece("s1", dir.path()),
            piece("s2", dir.path()),
            piece("s3", dir.path()),
        ];
        assert!(detect_repos(&pieces, &RepoMap::default(), 1).is_empty());
    }

    #[test]
    fn a_checkout_without_origin_is_read_from_upstream() {
        let r = repos();
        run(&r.local.path, &["remote", "rename", "origin", "upstream"]);
        let pinned = RepoRef::OriginDefault.pin(&r.local.path).unwrap();
        assert_eq!(pinned.reference, "upstream/trunk");
        assert_eq!(pinned.commit, r.trunk);
        let url = run(&r.local.path, &["config", "--get", "remote.upstream.url"]);
        assert_eq!(remote_url(&r.local.path).unwrap(), url.trim());
    }

    #[test]
    fn an_unreachable_origin_fails_with_the_way_out() {
        let r = repos();
        run(
            &r.local.path,
            &["remote", "set-url", "origin", "/nonexistent/origin.git"],
        );
        let err = RepoRef::OriginDefault.pin(&r.local.path).unwrap_err();
        assert!(matches!(err, InputError::NoOriginDefault { .. }), "{err}");
    }

    #[test]
    fn grounding_excludes_lockfiles_and_searches_literal_doc_paths() {
        let r = repos();
        let path = &r.local.path;
        std::fs::create_dir_all(path.join("docs")).unwrap();
        std::fs::write(
            path.join("docs/[id].mdx"),
            "make deploy-login-check\nmake docs",
        )
        .unwrap();
        std::fs::write(path.join("pnpm-lock.yaml"), "lock-only-value").unwrap();
        commit_at(path, "# Agents", "2025-01-01T00:00:00Z");
        let snapshot = snapshot_of(path);
        assert_eq!(
            snapshot.occurrences("make deploy-login([^a-z-]|$)"),
            Some((false, false))
        );
        assert_eq!(
            snapshot.occurrences("lock-only-value"),
            Some((false, false))
        );
        assert_eq!(snapshot.occurrences("make docs"), Some((true, true)));
        assert_eq!(snapshot.occurrences("["), None);
    }

    #[test]
    fn a_snapshot_sends_the_text_of_manifests_and_rule_files() {
        let r = repos();
        let snapshot = Snapshot::take(&r.local, &RepoRef::OriginDefault).unwrap();
        let scripts: Vec<&String> = snapshot
            .index
            .packages
            .values()
            .flat_map(|p| &p.scripts)
            .collect();
        assert_eq!(scripts, ["check"]);
        let agents = RepoPath::parse("AGENTS.md").unwrap();
        assert!(snapshot.index.doc_lines.contains_key(&agents));
    }

    /// Commits `text` as `AGENTS.md` with its committer date at `date`.
    fn commit_at(dir: &Path, text: &str, date: &str) {
        std::fs::write(dir.join("AGENTS.md"), text).unwrap();
        run(dir, &["add", "."]);
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(["commit", "--quiet", "-m", date])
            .env("GIT_COMMITTER_DATE", date)
            .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00Z")
            .output()
            .unwrap();
        assert!(out.status.success());
    }

    fn snapshot_of(path: &Path) -> Snapshot {
        let remote = "https://github.com/acme/demo.git".to_owned();
        let local = LocalRepo {
            path: path.canonicalize().unwrap(),
            canonical: canonical_repo(&remote).unwrap(),
            remote,
        };
        Snapshot::take(&local, &RepoRef::Local("HEAD".into())).unwrap()
    }

    fn later_than(snapshot: &Snapshot, line: u32, evidence: &str) -> bool {
        let at = std::num::NonZeroU32::new(line).unwrap();
        let path = RepoPath::parse("AGENTS.md").unwrap();
        let porcelain = snapshot.blame(&path, LineRange { start: at, end: at });
        assert!(porcelain.is_some());
        nocturne_core::later_edit::check(&nocturne_core::later_edit::BlameCheck {
            evidence_day: Day::try_from(evidence).unwrap(),
            shallow: snapshot.shallow.clone().unwrap(),
            blames: vec![nocturne_core::later_edit::RangeBlame { path, porcelain }],
        })
        .is_err()
    }

    #[test]
    fn blame_dates_a_line_by_its_commit_in_utc_and_a_shallow_boundary_is_unknown() {
        let tmp = tempfile::tempdir().unwrap();
        let seed = tmp.path().join("seed");
        std::fs::create_dir_all(&seed).unwrap();
        run(&seed, &["init", "--quiet"]);
        commit_at(&seed, "# Agents\nold rule\n", "2026-01-10T12:00:00+00:00");
        // 2026-03-02 in UTC, though still March 1st where it was committed.
        commit_at(&seed, "# Agents\nnew rule\n", "2026-03-01T23:30:00-01:00");

        let full = snapshot_of(&seed);
        assert_eq!(full.shallow, Some(Vec::new()));
        assert!(later_than(&full, 2, "2026-03-01"));
        assert!(!later_than(&full, 2, "2026-03-02"));
        // The first commit is a root of the history, not a boundary: its date is known.
        assert!(later_than(&full, 1, "2026-01-09"));

        let shallow = tmp.path().join("shallow");
        let url = format!("file://{}", seed.display());
        run(
            tmp.path(),
            &[
                "clone",
                "--quiet",
                "--depth",
                "1",
                &url,
                shallow.to_str().unwrap(),
            ],
        );
        let cut = snapshot_of(&shallow);
        assert_eq!(cut.shallow.as_ref().map(Vec::len), Some(1));
        // Every line blames to the boundary commit, whose date is not the line's.
        assert!(!later_than(&cut, 2, "2026-01-01"));
    }

    #[test]
    fn days_round_trip() {
        assert_eq!(day_of_epoch_days(0).to_string(), "1970-01-01");
        assert_eq!(day_of_epoch_days(20_438).to_string(), "2025-12-16");
        assert_eq!(day_of_epoch_days(11_016).to_string(), "2000-02-29");
    }
}
