//! A read-only view of a checkout's object database: commits, trees and blobs at an exact
//! commit. Nothing here reads the working tree, so unsaved or uncommitted edits never reach a
//! diagnostic, and nothing writes: optional locks are off, so not even the index is refreshed.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;

use nocturne_core::corpus::Day;
use serde::Serialize;

use super::{DiagnoseError, RepoPath};

/// A full commit id that exists in the checkout; only [`Checkout::commit`] makes one.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct Commit(String);

impl Commit {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub struct Checkout {
    dir: PathBuf,
}

/// What a git command answered: its exit code tells "no" (1) from a failure for some commands.
struct Answer {
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: String,
}

impl Checkout {
    /// The checkout whose worktree holds `dir`, at its top level: every query and the output
    /// guard then see the whole repository, whichever folder of it was named.
    pub fn open(dir: &Path) -> Result<Self, DiagnoseError> {
        let probe = Self {
            dir: dir.to_owned(),
        };
        let top = probe.ok(&["rev-parse", "--show-toplevel"])?;
        let top = String::from_utf8_lossy(&top).trim().to_owned();
        Ok(Self {
            dir: PathBuf::from(top),
        })
    }

    pub fn root(&self) -> &Path {
        &self.dir
    }

    fn run(&self, args: &[&str]) -> Result<Answer, DiagnoseError> {
        let output = Command::new("git")
            .arg("-C")
            .arg(&self.dir)
            // A file a person named is that file, never a glob over others.
            .arg("--literal-pathspecs")
            .args(["-c", "core.quotepath=off"])
            .args(args)
            // `-C` names the repository: an inherited one must not override it.
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_OPTIONAL_LOCKS", "0")
            // A local replacement object must not change what a commit id says.
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|source| DiagnoseError::Read {
                path: self.dir.clone(),
                source,
            })?;
        Ok(Answer {
            code: output.status.code(),
            stdout: output.stdout,
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        })
    }

    fn ok(&self, args: &[&str]) -> Result<Vec<u8>, DiagnoseError> {
        let answer = self.run(args)?;
        match answer.code {
            Some(0) => Ok(answer.stdout),
            _ => Err(self.failed(args, answer.stderr)),
        }
    }

    fn failed(&self, args: &[&str], stderr: String) -> DiagnoseError {
        DiagnoseError::Git {
            dir: self.dir.clone(),
            args: args.join(" "),
            stderr,
        }
    }

    /// The commit `rev` names, exactly; `None` when it names none in this checkout.
    pub fn commit(&self, rev: &str) -> Option<Commit> {
        let spec = format!("{rev}^{{commit}}");
        let out = self
            .ok(&[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &spec,
            ])
            .ok()?;
        let id = String::from_utf8(out).ok()?.trim().to_owned();
        (!id.is_empty()).then_some(Commit(id))
    }

    pub fn is_ancestor(&self, ancestor: &Commit, of: &Commit) -> Result<bool, DiagnoseError> {
        let args = [
            "merge-base",
            "--is-ancestor",
            ancestor.as_str(),
            of.as_str(),
        ];
        let answer = self.run(&args)?;
        match answer.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(self.failed(&args, answer.stderr)),
        }
    }

    /// The last commit of `rev`'s history committed by the end of `day` (UTC): the state a
    /// predictor at `day` could have seen, whatever came after.
    pub fn as_of(&self, rev: &Commit, day: Day) -> Result<Option<Commit>, DiagnoseError> {
        let end = (day.days_since(Day::of_unix_seconds(0)) + 1) * 86_400 - 1;
        let before = format!("--before=@{end}");
        // First parent only: a side branch's old commit merged after `day` was not there yet.
        let out = self.ok(&["rev-list", "-1", "--first-parent", &before, rev.as_str()])?;
        let id = String::from_utf8_lossy(&out).trim().to_owned();
        Ok((!id.is_empty()).then_some(Commit(id)))
    }

    /// The commits after `from` up to `to` that changed any of `paths`, newest first.
    /// `Walk::Descendants` keeps only commits that descend from `from`.
    pub fn changes(
        &self,
        from: &Commit,
        to: &Commit,
        paths: &[&RepoPath],
        walk: Walk,
    ) -> Result<Vec<Commit>, DiagnoseError> {
        let range = format!("{}..{}", from.as_str(), to.as_str());
        let mut args = vec!["rev-list"];
        if walk == Walk::Descendants {
            args.push("--ancestry-path");
        }
        args.extend([range.as_str(), "--"]);
        args.extend(paths.iter().map(|p| p.as_str()));
        Ok(lines(&self.ok(&args)?).map(Commit).collect())
    }

    /// A commit after `from` up to `to` whose message says it reverts `landed`, as `git revert`
    /// writes it.
    pub fn revert_of(&self, landed: &Commit, to: &Commit) -> Result<Option<Commit>, DiagnoseError> {
        let range = format!("{}..{}", landed.as_str(), to.as_str());
        let grep = format!("--grep=This reverts commit {}", landed.as_str());
        let out = self.ok(&["rev-list", "-1", "-F", &grep, &range])?;
        Ok(lines(&out).next().map(Commit))
    }

    /// The text of the regular file `path` names in `commit`, every symlink on the way followed
    /// in that commit's own tree, entry by entry: no whole tree is listed.
    pub fn read_at(
        &self,
        commit: &Commit,
        path: &RepoPath,
    ) -> Result<Option<String>, DiagnoseError> {
        let mut lookup = |p: &RepoPath| self.entry_at(commit, p);
        match resolve_with(self, path, &mut lookup)? {
            Resolved::File(file) => match lookup(&file)? {
                Lookup::File(Node::Blob(oid)) => self.blob(&oid).map(Some),
                _ => Ok(None),
            },
            Resolved::Dir(_) | Resolved::Missing | Resolved::Escapes => Ok(None),
        }
    }

    /// What exactly `path` is in `commit`.
    fn entry_at(&self, commit: &Commit, path: &RepoPath) -> Result<Lookup, DiagnoseError> {
        let out = self.ok(&[
            "ls-tree",
            "-z",
            "--full-tree",
            commit.as_str(),
            "--",
            path.as_str(),
        ])?;
        let record = String::from_utf8_lossy(&out);
        let Some((meta, _)) = record.split('\0').next().and_then(|r| r.split_once('\t')) else {
            return Ok(Lookup::Absent);
        };
        let mut meta = meta.split(' ');
        Ok(match (meta.next(), meta.next(), meta.next()) {
            (Some("040000"), _, _) => Lookup::Dir,
            (Some(mode), _, Some(oid)) => Lookup::File(node(mode, oid)),
            _ => Lookup::Absent,
        })
    }

    pub fn tree(&self, commit: &Commit) -> Result<Tree, DiagnoseError> {
        let out = self.ok(&["ls-tree", "-r", "-z", "--full-tree", commit.as_str()])?;
        let mut nodes = BTreeMap::new();
        for record in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let record = String::from_utf8_lossy(record);
            let Some((meta, path)) = record.split_once('\t') else {
                continue;
            };
            let mut meta = meta.split(' ');
            let (Some(mode), Some(_kind), Some(oid)) = (meta.next(), meta.next(), meta.next())
            else {
                continue;
            };
            let Ok(path) = RepoPath::try_from(path.to_owned()) else {
                continue;
            };
            nodes.insert(path, node(mode, oid));
        }
        Ok(Tree { nodes })
    }

    fn blob(&self, oid: &str) -> Result<String, DiagnoseError> {
        let out = self.ok(&["cat-file", "blob", oid])?;
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    /// The text of the file `path` names in `tree`, symlinks followed; `None` when it names no
    /// file.
    pub fn read(&self, tree: &Tree, path: &RepoPath) -> Result<Option<String>, DiagnoseError> {
        match tree.resolve(self, path)? {
            Resolved::File(file) => match tree.nodes.get(&file) {
                Some(Node::Blob(oid)) => self.blob(oid).map(Some),
                _ => Ok(None),
            },
            Resolved::Dir(_) | Resolved::Missing | Resolved::Escapes => Ok(None),
        }
    }

    /// The regular files of `commit` holding `needle`, by a fixed-string search of the commit's
    /// objects, binary ones too (they are read as text elsewhere); a multi-line needle is searched
    /// by its first line, then confirmed whole.
    pub fn files_containing(
        &self,
        commit: &Commit,
        tree: &Tree,
        needle: &str,
    ) -> Result<Vec<RepoPath>, DiagnoseError> {
        let first = needle.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        if first.is_empty() {
            return Ok(Vec::new());
        }
        let args = [
            "grep",
            "-l",
            "-z",
            "-F",
            "-a",
            "-e",
            first,
            commit.as_str(),
            "--",
        ];
        let answer = self.run(&args)?;
        let out = match answer.code {
            Some(0) => answer.stdout,
            Some(1) => return Ok(Vec::new()),
            _ => return Err(self.failed(&args, answer.stderr)),
        };
        let prefix = format!("{}:", commit.as_str());
        let mut found = Vec::new();
        for name in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let name = String::from_utf8_lossy(name);
            let Some(path) = name
                .strip_prefix(&prefix)
                .and_then(|p| RepoPath::try_from(p.to_owned()).ok())
            else {
                continue;
            };
            // Only the regular file itself: a symlink's own text is its target, not the passage.
            let Some(Node::Blob(oid)) = tree.nodes.get(&path) else {
                continue;
            };
            if self.blob(oid)?.contains(needle) {
                found.push(path);
            }
        }
        Ok(found)
    }
}

fn lines(out: &[u8]) -> impl Iterator<Item = String> + '_ {
    std::str::from_utf8(out)
        .unwrap_or("")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Walk {
    All,
    Descendants,
}

fn node(mode: &str, oid: &str) -> Node {
    match mode {
        "120000" => Node::Symlink(oid.to_owned()),
        "100644" | "100755" => Node::Blob(oid.to_owned()),
        _ => Node::Other,
    }
}

/// What one path is in a commit.
enum Lookup {
    File(Node),
    Dir,
    Absent,
}

#[derive(Clone, Debug)]
enum Node {
    Blob(String),
    Symlink(String),
    /// A submodule or another kind of entry: present, never read.
    Other,
}

/// The files of one commit.
pub struct Tree {
    nodes: BTreeMap<RepoPath, Node>,
}

/// Where a path lands once every symlink on the way is followed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolved {
    File(RepoPath),
    Dir(RepoPath),
    Missing,
    /// A symlink points outside the repository or loops.
    Escapes,
}

/// Enough for any real chain of links; a loop gives up here rather than spinning.
const SYMLINK_HOPS: usize = 40;

/// Follows `path` one component at a time, as the filesystem would: a symlink met on the way is
/// replaced by its target before any later `..` applies, and every component with more after it
/// must be a folder (a missing one is not skipped over by a later `..`).
fn resolve_with(
    checkout: &Checkout,
    path: &RepoPath,
    lookup: &mut impl FnMut(&RepoPath) -> Result<Lookup, DiagnoseError>,
) -> Result<Resolved, DiagnoseError> {
    let mut queue: VecDeque<String> = path.as_str().split('/').map(str::to_owned).collect();
    let mut done: Vec<String> = Vec::new();
    let mut hops = 0;
    while let Some(part) = queue.pop_front() {
        match part.as_str() {
            "" | "." => {}
            ".." => {
                if done.pop().is_none() {
                    return Ok(Resolved::Escapes);
                }
            }
            name => {
                done.push(name.to_owned());
                let more = queue.iter().any(|p| !matches!(p.as_str(), "" | "."));
                match (lookup(&RepoPath(done.join("/")))?, more) {
                    (Lookup::File(Node::Symlink(oid)), _) => {
                        hops += 1;
                        let target = checkout.blob(&oid)?;
                        let target = target.trim_end_matches('\n');
                        if hops > SYMLINK_HOPS || target.starts_with('/') {
                            return Ok(Resolved::Escapes);
                        }
                        done.pop();
                        for c in target.split('/').rev() {
                            queue.push_front(c.to_owned());
                        }
                    }
                    (Lookup::Dir, _) | (Lookup::File(_), false) => {}
                    (Lookup::File(_), true) | (Lookup::Absent, _) => return Ok(Resolved::Missing),
                }
            }
        }
    }
    // The repository root itself is no file or folder a premise can name.
    let Ok(current) = RepoPath::try_from(done.join("/")) else {
        return Ok(Resolved::Escapes);
    };
    Ok(match lookup(&current)? {
        Lookup::File(_) => Resolved::File(current),
        Lookup::Dir => Resolved::Dir(current),
        Lookup::Absent => Resolved::Missing,
    })
}

impl Tree {
    pub fn resolve(&self, checkout: &Checkout, path: &RepoPath) -> Result<Resolved, DiagnoseError> {
        resolve_with(checkout, path, &mut |p: &RepoPath| {
            Ok(match self.nodes.get(p) {
                Some(node) => Lookup::File(node.clone()),
                None if self.files_under(p).next().is_some() => Lookup::Dir,
                None => Lookup::Absent,
            })
        })
    }

    /// The entries under folder `dir`, at any depth.
    pub fn files_under<'a>(&'a self, dir: &'a RepoPath) -> impl Iterator<Item = &'a RepoPath> {
        self.nodes.keys().filter(move |p| p.is_under(dir))
    }
}

/// Fixture repositories for the diagnostics' tests: fixed identity and dates, so a run over one
/// is the same every time.
#[cfg(test)]
pub(crate) mod fixture {
    use std::path::Path;
    use std::process::Command;

    pub struct Repo {
        pub dir: tempfile::TempDir,
    }

    impl Repo {
        pub fn new() -> Self {
            let repo = Self {
                dir: tempfile::tempdir().unwrap(),
            };
            repo.git(&["init", "-q", "-b", "main"], "2025-01-01");
            repo
        }

        pub fn path(&self) -> &Path {
            self.dir.path()
        }

        pub fn git(&self, args: &[&str], day: &str) -> String {
            let date = format!("{day}T12:00:00Z");
            let out = Command::new("git")
                .arg("-C")
                .arg(self.path())
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .env("GIT_AUTHOR_DATE", &date)
                // The machine's own git settings (merge.ff, hooks, signing) never shape a fixture.
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_COMMITTER_DATE", &date)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {out:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        }

        pub fn write(&self, path: &str, text: &str) {
            let file = self.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }

        pub fn link(&self, path: &str, target: &str) {
            let file = self.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(target, file).unwrap();
        }

        pub fn remove(&self, path: &str) {
            std::fs::remove_file(self.path().join(path)).unwrap();
        }

        /// Commits everything and returns the commit's id.
        pub fn commit(&self, message: &str, day: &str) -> String {
            self.git(&["add", "-A"], day);
            self.git(&["commit", "-q", "--allow-empty", "-m", message], day);
            self.git(&["rev-parse", "HEAD"], day)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixture::Repo;
    use super::*;

    fn path(p: &str) -> RepoPath {
        RepoPath::try_from(p.to_owned()).unwrap()
    }

    #[test]
    fn reads_the_commit_never_the_working_tree() {
        let repo = Repo::new();
        repo.write("a.md", "committed\n");
        let id = repo.commit("a", "2025-01-02");
        repo.write("a.md", "unsaved edit\n");
        let checkout = Checkout::open(repo.path()).unwrap();
        let commit = checkout.commit(&id).unwrap();
        let tree = checkout.tree(&commit).unwrap();
        assert_eq!(
            checkout.read(&tree, &path("a.md")).unwrap().as_deref(),
            Some("committed\n")
        );
    }

    #[test]
    fn symlinks_resolve_through_files_and_folders_and_never_escape() {
        let repo = Repo::new();
        repo.write(".agents/skills/x/SKILL.md", "skill\n");
        repo.link(".claude/skills", "../.agents/skills");
        repo.link("CLAUDE.md", ".agents/skills/x/SKILL.md");
        repo.link("out", "../../etc");
        repo.link("abs", "/etc");
        // `link/..` is `packages`, not the root: the link is followed before `..` applies.
        repo.write("packages/sub/x", "");
        repo.write("packages/pkg/package.json", "{}");
        repo.write("pkg/package.json", "{}");
        repo.link("link", "packages/sub");
        repo.link("app", "link/../pkg");
        repo.write("platform/real.json", "{}");
        repo.link("platform/package.json", "missing/../real.json");
        let id = repo.commit("links", "2025-01-02");
        let checkout = Checkout::open(repo.path()).unwrap();
        let tree = checkout.tree(&checkout.commit(&id).unwrap()).unwrap();
        let skill = Resolved::File(path(".agents/skills/x/SKILL.md"));
        assert_eq!(
            tree.resolve(&checkout, &path(".claude/skills/x/SKILL.md"))
                .unwrap(),
            skill
        );
        assert_eq!(tree.resolve(&checkout, &path("CLAUDE.md")).unwrap(), skill);
        assert_eq!(
            tree.resolve(&checkout, &path("out/passwd")).unwrap(),
            Resolved::Escapes
        );
        assert_eq!(
            tree.resolve(&checkout, &path("abs/passwd")).unwrap(),
            Resolved::Escapes
        );
        assert_eq!(
            tree.resolve(&checkout, &path("platform/package.json"))
                .unwrap(),
            Resolved::Missing
        );
        assert_eq!(
            tree.resolve(&checkout, &path("app/package.json")).unwrap(),
            Resolved::File(path("packages/pkg/package.json"))
        );
        assert_eq!(
            tree.resolve(&checkout, &path(".claude/skills")).unwrap(),
            Resolved::Dir(path(".agents/skills"))
        );
    }

    #[test]
    fn as_of_a_day_sees_no_later_commit() {
        let repo = Repo::new();
        repo.write("a", "1");
        let first = repo.commit("one", "2025-03-01");
        repo.write("a", "2");
        repo.commit("two", "2025-03-05");
        let checkout = Checkout::open(repo.path()).unwrap();
        let head = checkout.commit("HEAD").unwrap();
        let day = |d: &str| Day::try_from(d).unwrap();
        assert_eq!(
            checkout
                .as_of(&head, day("2025-03-04"))
                .unwrap()
                .unwrap()
                .as_str(),
            first
        );
        assert!(checkout.as_of(&head, day("2025-02-01")).unwrap().is_none());
    }

    #[test]
    fn as_of_follows_first_parents_and_named_files_are_literal() {
        let repo = Repo::new();
        repo.write("src/i.ts", "1");
        repo.write("src/[id].ts", "1");
        repo.commit("base", "2025-03-01");
        repo.git(&["checkout", "-q", "-b", "side"], "2025-03-02");
        repo.write("side", "1");
        // Newer than main's work and before the cutoff, but merged only after it.
        repo.commit("side work", "2025-03-05");
        repo.git(&["checkout", "-q", "main"], "2025-03-03");
        repo.write("src/i.ts", "2");
        let main = repo.commit("main work", "2025-03-03");
        repo.git(&["merge", "-q", "--no-edit", "side"], "2025-03-20");
        let checkout = Checkout::open(repo.path()).unwrap();
        let head = checkout.commit("HEAD").unwrap();
        let at = checkout
            .as_of(&head, Day::try_from("2025-03-10").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(at.as_str(), main);
        let base = checkout.commit("HEAD~1~1").unwrap();
        let literal = path("src/[id].ts");
        assert!(
            checkout
                .changes(&base, &head, &[&literal], Walk::All)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_folder_of_the_checkout_opens_the_whole_checkout() {
        let repo = Repo::new();
        repo.write("sub/a", "1");
        repo.commit("a", "2025-03-01");
        let checkout = Checkout::open(&repo.path().join("sub")).unwrap();
        assert_eq!(
            checkout.root().canonicalize().unwrap(),
            repo.path().canonicalize().unwrap()
        );
    }
}
