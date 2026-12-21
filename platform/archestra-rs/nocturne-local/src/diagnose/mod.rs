//! Offline, read-only diagnostic pilots: each reads explicit input files (and, for some, a git
//! checkout's object database at a pinned commit) and writes a deterministic JSON report and a
//! Markdown digest. No model call, no network, no database and no write into a checkout: the
//! reports are the only output, and nothing they find is promoted anywhere.

pub mod cli;
pub mod drift;
pub mod git;
pub mod loose_ends;
pub mod quotes;
pub mod shadow;
mod text;

use std::fmt;
use std::path::{Component, Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::artifacts::write_atomic;

#[derive(Debug, thiserror::Error)]
pub enum DiagnoseError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("{path} is not a valid input: {source}")]
    Parse {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("cannot write {path}: {source}")]
    Write {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("git {args} in {dir} failed: {stderr}")]
    Git {
        dir: PathBuf,
        args: String,
        stderr: String,
    },
    #[error("{0}")]
    Usage(String),
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, DiagnoseError> {
    let bytes = std::fs::read(path).map_err(|source| DiagnoseError::Read {
        path: path.to_owned(),
        source,
    })?;
    serde_json::from_slice(&bytes).map_err(|source| DiagnoseError::Parse {
        path: path.to_owned(),
        source,
    })
}

/// A path inside a repository: relative, `/`-separated, with no `.`, `..` or empty component,
/// so it can neither leave the checkout nor name one file two ways.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct RepoPath(String);

#[derive(Debug, thiserror::Error)]
#[error("not a path inside the repository: {0:?}")]
pub struct NotRepoPath(String);

impl RepoPath {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// `self` with `rel` (relative to this path's folder) applied, `..` folded; `None` when it
    /// climbs above the repository root.
    pub fn sibling(&self, rel: &str) -> Option<RepoPath> {
        let mut parts: Vec<&str> = match self.0.rsplit_once('/') {
            Some((dir, _)) => dir.split('/').collect(),
            None => Vec::new(),
        };
        for part in rel.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                p => parts.push(p),
            }
        }
        RepoPath::try_from(parts.join("/")).ok()
    }

    pub fn is_under(&self, dir: &RepoPath) -> bool {
        self.0
            .strip_prefix(dir.as_str())
            .is_some_and(|rest| rest.starts_with('/'))
    }
}

impl TryFrom<String> for RepoPath {
    type Error = NotRepoPath;

    fn try_from(raw: String) -> Result<Self, Self::Error> {
        let valid = !raw.is_empty()
            && !raw.starts_with('/')
            && raw.split('/').all(|c| !matches!(c, "" | "." | ".."));
        match valid {
            true => Ok(Self(raw)),
            false => Err(NotRepoPath(raw)),
        }
    }
}

impl From<RepoPath> for String {
    fn from(path: RepoPath) -> Self {
        path.0
    }
}

impl fmt::Display for RepoPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Where a report goes: two files in a folder, or the JSON alone on stdout.
pub enum Output {
    Stdout,
    Folder(PathBuf),
}

impl Output {
    /// `out` checked against every checkout the diagnostic reads: a report never lands inside
    /// a repository it audits.
    pub fn new(out: Option<PathBuf>, checkouts: &[&Path]) -> Result<Self, DiagnoseError> {
        let Some(out) = out else {
            return Ok(Self::Stdout);
        };
        let resolved = absolute(&out);
        for checkout in checkouts {
            if resolved.starts_with(absolute(checkout)) {
                return Err(DiagnoseError::Usage(format!(
                    "--out {} is inside the checkout {}; diagnostics never write into a repository",
                    out.display(),
                    checkout.display()
                )));
            }
        }
        Ok(Self::Folder(out))
    }

    /// Writes `<name>.json` and `<name>.md`, returning their paths; on stdout, the JSON only.
    pub fn emit(
        &self,
        name: &str,
        report: &impl Serialize,
        markdown: &str,
    ) -> Result<Vec<PathBuf>, DiagnoseError> {
        let json = serde_json::to_string_pretty(report).map_err(|e| DiagnoseError::Write {
            path: PathBuf::from(name),
            source: std::io::Error::other(e),
        })? + "\n";
        match self {
            Self::Stdout => {
                print!("{json}");
                Ok(Vec::new())
            }
            Self::Folder(dir) => {
                let write = |file: PathBuf, bytes: &[u8]| {
                    std::fs::create_dir_all(dir)
                        .and_then(|()| write_atomic(&file, bytes))
                        .map(|()| file.clone())
                        .map_err(|source| DiagnoseError::Write { path: file, source })
                };
                Ok(vec![
                    write(dir.join(format!("{name}.json")), json.as_bytes())?,
                    write(dir.join(format!("{name}.md")), markdown.as_bytes())?,
                ])
            }
        }
    }
}

/// `path` made absolute and lexically normalized, symlinks resolved where the path exists:
/// the output folder may not exist yet, so its nearest existing ancestor is canonicalized.
fn absolute(path: &Path) -> PathBuf {
    let joined = match path.is_absolute() {
        true => path.to_owned(),
        false => std::env::current_dir().unwrap_or_default().join(path),
    };
    let mut normal = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::ParentDir => {
                normal.pop();
            }
            Component::CurDir => {}
            c => normal.push(c),
        }
    }
    let mut existing = normal.as_path();
    let mut rest = Vec::new();
    while !existing.exists() {
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return normal,
        }
    }
    let mut resolved = existing
        .canonicalize()
        .unwrap_or_else(|_| existing.to_owned());
    resolved.extend(rest.iter().rev());
    resolved
}

/// A rate with a zero denominator is 0: an empty corpus has nothing to report, not NaN.
pub fn rate(part: usize, whole: usize) -> f64 {
    match whole {
        0 => 0.0,
        // Counts here stay far below 2^52, so the conversion is exact.
        #[allow(clippy::cast_precision_loss)]
        whole => part as f64 / whole as f64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_paths_cannot_leave_the_repository() {
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a"] {
            assert!(RepoPath::try_from(bad.to_owned()).is_err(), "{bad}");
        }
        let p = RepoPath::try_from("a/b/c.md".to_owned()).unwrap();
        assert_eq!(p.sibling("../d").unwrap().as_str(), "a/d");
        assert!(p.sibling("../../../x").is_none());
    }

    #[test]
    fn an_output_folder_inside_an_audited_checkout_is_refused() {
        let repo = tempfile::tempdir().unwrap();
        let inside = repo.path().join("nested/out");
        assert!(Output::new(Some(inside), &[repo.path()]).is_err());
        let elsewhere = tempfile::tempdir().unwrap();
        assert!(Output::new(Some(elsewhere.path().join("out")), &[repo.path()]).is_ok());
    }
}
