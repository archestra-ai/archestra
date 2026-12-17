//! What a run leaves under `--out` besides the report: each stage's answers as they come, so a
//! run cut short still shows how far it got. Every file is replaced whole (temp file + rename): a
//! reader never sees half of one.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Clone, Debug)]
pub struct Artifacts {
    root: PathBuf,
}

impl Artifacts {
    /// Creates `root` up front, so an unwritable `--out` fails before the first paid call.
    pub fn create(root: &Path) -> std::io::Result<Self> {
        std::fs::create_dir_all(root)?;
        Ok(Self {
            root: root.to_path_buf(),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Writes `value` as JSON at `rel`. A failure is reported and the run goes on: these files
    /// are for debugging, the report is the run's result.
    pub fn write(&self, rel: &str, value: &impl Serialize) {
        let path = self.root.join(rel);
        if let Err(e) = write_atomic(&path, value) {
            eprintln!("\ncannot write {}: {e}", path.display());
        }
    }
}

fn write_atomic(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(&mut file, value).map_err(std::io::Error::other)?;
    file.write_all(b"\n")?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// A file name for a lane or a scope: its letters and digits, the rest as `-`.
pub fn slug(name: &str) -> String {
    name.chars()
        .map(|c| match c.is_ascii_alphanumeric() {
            true => c,
            false => '-',
        })
        .collect()
}
