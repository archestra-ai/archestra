//! What a run leaves on disk besides the report: each stage's answers as they come, so a run cut
//! short still shows how far it got. Every file is replaced whole (temp file + rename): a reader
//! never sees half of one.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Clone, Debug)]
pub struct Artifacts {
    root: PathBuf,
}

impl Artifacts {
    /// Creates `root` and proves it writable up front, so an unwritable folder fails before the
    /// first paid call rather than at the report.
    pub fn create(root: &Path) -> std::io::Result<Self> {
        std::fs::create_dir_all(root)?;
        tempfile::NamedTempFile::new_in(root)?.close()?;
        Ok(Self {
            root: root.to_path_buf(),
        })
    }

    /// A new folder of its own under `out`, named by the UTC start time: a run never mixes its
    /// files with an earlier run's, and nothing under `out` is ever deleted.
    pub fn fresh_run(out: &Path) -> std::io::Result<Self> {
        std::fs::create_dir_all(out)?;
        let dir = tempfile::Builder::new()
            .prefix(&format!("run-{}-", crate::local::utc_stamp()))
            .rand_bytes(4)
            .tempdir_in(out)?
            .keep();
        Self::create(&dir)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Writes `value` as JSON at `rel`. A failure is reported and the run goes on: these files
    /// are for debugging, the report is the run's result.
    pub fn write(&self, rel: &str, value: &impl Serialize) {
        let path = self.root.join(rel);
        let written = serde_json::to_vec_pretty(value)
            .map_err(std::io::Error::other)
            .and_then(|mut json| {
                json.push(b'\n');
                write_atomic(&path, &json)
            });
        if let Err(e) = written {
            eprintln!("\ncannot write {}: {e}", path.display());
        }
    }
}

/// Replaces `path` whole with `bytes`, through a temp file next to it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// A file name for a lane or a scope: its letters and digits (the rest as `-`) to read, and a
/// digest of the whole name so two names that read alike (`a/b-c`, `a-b/c`) never share a file.
/// Readable characters of a slug: with its digest it stays under the usual 255-byte file name limit.
const SLUG_READABLE_CHARS: usize = 200;

pub fn slug(name: &str) -> String {
    let readable: String = name
        .chars()
        .take(SLUG_READABLE_CHARS)
        .map(|c| match c.is_ascii_alphanumeric() {
            true => c,
            false => '-',
        })
        .collect();
    let digest = nocturne_core::sha256_hex(name.as_bytes());
    format!("{readable}-{}", &digest[..8])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_that_read_alike_get_their_own_slugs() {
        let names = ["a/b-c", "a-b/c", "foo-bar", "foo_bar", "my.repo", "my-repo"];
        let slugs: std::collections::BTreeSet<String> = names.iter().map(|n| slug(n)).collect();
        assert_eq!(slugs.len(), names.len(), "{slugs:?}");
        assert_eq!(slug("a/b-c"), slug("a/b-c"));
        assert!(slug("repo:github.com/o/r").starts_with("repo-github-com-o-r-"));
    }

    #[test]
    fn each_run_gets_a_folder_of_its_own() {
        let out = tempfile::tempdir().unwrap();
        let first = Artifacts::fresh_run(out.path()).unwrap();
        let second = Artifacts::fresh_run(out.path()).unwrap();
        assert_ne!(first.root(), second.root());
        assert!(first.root().starts_with(out.path()));
        // The writability probe leaves nothing behind.
        assert_eq!(std::fs::read_dir(first.root()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_folder_fails_up_front() {
        use std::os::unix::fs::PermissionsExt;
        let out = tempfile::tempdir().unwrap();
        std::fs::set_permissions(out.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        // Root ignores permissions: nothing to prove there.
        if std::fs::File::create(out.path().join("probe")).is_ok() {
            return;
        }
        assert!(Artifacts::create(out.path()).is_err());
        assert!(Artifacts::fresh_run(out.path()).is_err());
        std::fs::set_permissions(out.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}
