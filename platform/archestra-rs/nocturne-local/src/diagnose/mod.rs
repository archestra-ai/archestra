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
    /// Where, never what: a refused or foreign row's values stay out of the message.
    #[error("{path} is not a valid input: {kind} at line {line}, column {column}")]
    Parse {
        path: PathBuf,
        kind: &'static str,
        line: usize,
        column: usize,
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
    serde_json::from_slice(&bytes).map_err(|e| DiagnoseError::Parse {
        path: path.to_owned(),
        kind: match e.classify() {
            serde_json::error::Category::Io => "a read error",
            serde_json::error::Category::Syntax => "malformed JSON",
            serde_json::error::Category::Data => "a field of the wrong shape",
            serde_json::error::Category::Eof => "an early end",
        },
        line: e.line(),
        column: e.column(),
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

/// Where one report goes, checked once: only [`Output::new`] makes one, and it writes only
/// the files it checked.
pub struct Output {
    name: String,
    destination: Destination,
}

enum Destination {
    /// The JSON alone.
    Stdout,
    Folder {
        dir: PathBuf,
        json: PathBuf,
        markdown: PathBuf,
    },
}

/// What a run reads and what else it writes, checked before anything is written.
pub struct Paths<'a> {
    pub checkouts: &'a [&'a Path],
    pub inputs: &'a [&'a Path],
    /// Other files the run writes, already [`resolved`].
    pub outputs: &'a [&'a Path],
}

impl Output {
    /// `out` for the report `name`, refused when any file the run writes would land inside a
    /// checkout it audits, replace one of its inputs, or replace another of its outputs.
    pub fn new(out: Option<PathBuf>, name: &str, paths: &Paths<'_>) -> Result<Self, DiagnoseError> {
        let destination = match out {
            None => Destination::Stdout,
            Some(out) => {
                let dir = resolved(&out)?;
                Destination::Folder {
                    json: dir.join(format!("{name}.json")),
                    markdown: dir.join(format!("{name}.md")),
                    dir,
                }
            }
        };
        let mut outputs: Vec<PathBuf> = paths.outputs.iter().map(|p| p.to_path_buf()).collect();
        if let Destination::Folder { json, markdown, .. } = &destination {
            outputs.extend([json.clone(), markdown.clone()]);
        }
        let checkouts = paths
            .checkouts
            .iter()
            .map(|c| resolved(c))
            .collect::<Result<Vec<_>, _>>()?;
        let inputs = paths
            .inputs
            .iter()
            .map(|i| resolved(i))
            .collect::<Result<Vec<_>, _>>()?;
        for (n, file) in outputs.iter().enumerate() {
            let clash = match (
                checkouts.iter().find(|c| file.starts_with(c)),
                inputs.contains(file) || outputs[..n].contains(file),
            ) {
                (Some(checkout), _) => Some(format!(
                    "{} is inside the checkout {}; diagnostics never write into a repository",
                    file.display(),
                    checkout.display()
                )),
                (None, true) => Some(format!(
                    "{} would be written over an input or another output",
                    file.display()
                )),
                (None, false) => None,
            };
            if let Some(why) = clash {
                return Err(DiagnoseError::Usage(why));
            }
        }
        Ok(Self {
            name: name.to_owned(),
            destination,
        })
    }

    pub fn is_stdout(&self) -> bool {
        matches!(self.destination, Destination::Stdout)
    }

    /// Writes `<name>.json` and `<name>.md`, returning their paths; on stdout, the JSON only.
    pub fn emit(
        &self,
        report: &impl Serialize,
        markdown: &str,
    ) -> Result<Vec<PathBuf>, DiagnoseError> {
        let json = serde_json::to_string_pretty(report).map_err(|e| DiagnoseError::Write {
            path: PathBuf::from(&self.name),
            source: std::io::Error::other(e),
        })? + "\n";
        match &self.destination {
            Destination::Stdout => {
                print!("{json}");
                Ok(Vec::new())
            }
            Destination::Folder {
                dir,
                json: json_file,
                markdown: md_file,
            } => {
                let write = |file: PathBuf, bytes: &[u8]| {
                    std::fs::create_dir_all(dir)
                        .and_then(|()| write_atomic(&file, bytes))
                        .map(|()| file.clone())
                        .map_err(|source| DiagnoseError::Write { path: file, source })
                };
                Ok(vec![
                    write(json_file.clone(), json.as_bytes())?,
                    write(md_file.clone(), markdown.as_bytes())?,
                ])
            }
        }
    }
}

/// `path` as the filesystem will reach it: its nearest existing ancestor canonicalized (every
/// symlink and `..` in it followed in order), then the rest, which may name only new files and
/// folders, never `.` or `..`.
pub fn resolved(path: &Path) -> Result<PathBuf, DiagnoseError> {
    let bad = |why: &str| DiagnoseError::Usage(format!("{}: {why}", path.display()));
    let joined = match path.is_absolute() {
        true => path.to_owned(),
        false => std::env::current_dir()
            .map_err(|_| bad("no current folder to resolve it from"))?
            .join(path),
    };
    let mut existing = joined.as_path();
    let mut rest = Vec::new();
    // `symlink_metadata`: a dangling link exists, so it is canonicalized (and refused) rather
    // than written through.
    while existing.symlink_metadata().is_err() {
        match (existing.parent(), existing.components().next_back()) {
            (Some(parent), Some(Component::Normal(name))) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return Err(bad("a new part of the path is `.` or `..`")),
        }
    }
    let mut resolved = existing
        .canonicalize()
        .map_err(|e| bad(&format!("cannot resolve it: {e}")))?;
    resolved.extend(rest.iter().rev());
    Ok(resolved)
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
    }

    fn guard(out: PathBuf, checkouts: &[&Path], inputs: &[&Path], outputs: &[&Path]) -> bool {
        let paths = Paths {
            checkouts,
            inputs,
            outputs,
        };
        Output::new(Some(out), "r", &paths).is_ok()
    }

    #[test]
    fn an_output_folder_inside_an_audited_checkout_is_refused() {
        let repo = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        assert!(!guard(
            repo.path().join("nested/out"),
            &[repo.path()],
            &[],
            &[]
        ));
        assert!(guard(
            elsewhere.path().join("out"),
            &[repo.path()],
            &[],
            &[]
        ));
        // `link/..` is the checkout, as the filesystem follows it, not `elsewhere`.
        std::fs::create_dir(repo.path().join("sub")).unwrap();
        std::os::unix::fs::symlink(repo.path().join("sub"), elsewhere.path().join("link")).unwrap();
        assert!(!guard(
            elsewhere.path().join("link/../reports"),
            &[repo.path()],
            &[],
            &[]
        ));
        assert!(!guard(elsewhere.path().join("new/../x"), &[], &[], &[]));
    }

    #[test]
    fn a_report_never_replaces_an_input_or_another_output() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("r.json");
        std::fs::write(&input, "{}").unwrap();
        assert!(!guard(dir.path().to_owned(), &[], &[&input], &[]));
        let sheet = resolved(&dir.path().join("out/r.md")).unwrap();
        assert!(!guard(dir.path().join("out"), &[], &[], &[&sheet]));
        assert!(guard(dir.path().join("out"), &[], &[&input], &[]));
    }

    #[test]
    fn a_malformed_input_is_located_never_echoed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("in.json");
        std::fs::write(&path, r#"{"x": "PRIVATE_FILENAME.md"}"#).unwrap();
        let err = read_json::<Vec<u32>>(&path).err().unwrap();
        assert!(matches!(err, DiagnoseError::Parse { line: 1, .. }));
        assert!(!err.to_string().contains("PRIVATE_FILENAME"));
    }
}
