//! The scan: the Claude Code sessions of this computer and what each is now.
//! A file with the size and the time of change of the last scan keeps its
//! hash: only a new or changed file is read. The title, the folder and the
//! times of a session are read again only when its main file changed.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use dreamer_core::{ClaudeCode, Role, SessionSource};

use super::store::{Entry, Scanned, SeenFile, Store};
use crate::agent_files::sessions::{self, SessionFiles};
use crate::agent_files::{claude_dir, git, tilde};

/// The characters of the first prompt that name a session with no title.
const TITLE_CHARS: usize = 120;

/// A session of this computer and what the program keeps of it.
#[derive(Debug, Clone)]
pub(crate) struct Found {
    pub id: String,
    pub entry: Entry,
    /// Where each of its files is, by its path in the upload.
    pub paths: Vec<(String, PathBuf)>,
}

impl Found {
    pub(crate) fn path_of(&self, path: &str) -> Option<&Path> {
        self.paths
            .iter()
            .find(|(known, _)| known == path)
            .map(|(_, file)| file.as_path())
    }
}

/// Every session of this computer with what the program keeps of it, the
/// one changed last first. Each entry is saved as it is found.
pub(crate) fn scan(home: &Path, store: &Store) -> io::Result<Vec<Found>> {
    let mut folders = Folders::default();
    let mut all = Vec::new();
    for found in sessions::find(&claude_dir(home)) {
        let before = store.entry(&found.id).unwrap_or_default();
        let entry = scan_one(home, &found, before.clone(), &mut folders);
        if entry != before {
            store.save_entry(&found.id, &entry)?;
        }
        all.push(Found {
            id: found.id,
            entry,
            paths: found.files,
        });
    }
    Ok(all)
}

/// The SHA-256 of a file, read in parts, in lower-case hex.
pub(crate) fn file_sha256(path: &Path) -> io::Result<String> {
    use std::fmt::Write as _;

    let mut file = File::open(path)?;
    let mut context = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        context.update(&buffer[..read]);
    }
    let mut hex = String::with_capacity(64);
    for byte in context.finish().as_ref() {
        // Writing to a String does not fail.
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

fn scan_one(home: &Path, found: &SessionFiles, before: Entry, folders: &mut Folders) -> Entry {
    let mut files = Vec::new();
    for (path, file) in &found.files {
        let Ok(meta) = fs::metadata(file) else {
            continue;
        };
        let modified = modified(&meta);
        let known = before.scanned.files.iter().find(|seen| {
            seen.path == *path && seen.size == meta.len() && seen.modified == modified
        });
        let sha256 = match known {
            Some(seen) => seen.sha256.clone(),
            None => match file_sha256(file) {
                Ok(sha256) => sha256,
                Err(_) => continue,
            },
        };
        files.push(SeenFile {
            path: path.clone(),
            size: meta.len(),
            modified,
            sha256,
        });
    }
    let main_path = found.files.first().map(|(path, _)| path.as_str());
    let main_now = files
        .iter()
        .find(|file| Some(file.path.as_str()) == main_path);
    let main_before = before
        .scanned
        .files
        .iter()
        .find(|file| Some(file.path.as_str()) == main_path);
    let same_main = main_now.is_some() && main_now == main_before;
    let scanned = if same_main {
        Scanned {
            files,
            ..before.scanned
        }
    } else {
        let mut scanned = describe(home, found, folders);
        scanned.files = files;
        scanned
    };
    Entry { scanned, ..before }
}

/// The title, the folder, the repo and the times of a session, from its
/// main file.
fn describe(home: &Path, found: &SessionFiles, folders: &mut Folders) -> Scanned {
    let bytes = fs::read(&found.main).unwrap_or_default();
    let session = ClaudeCode.read(&found.id, &bytes);
    let title = if session.title.is_empty() {
        session
            .events
            .iter()
            .find(|event| event.role == Role::User)
            .map(|event| event.text.chars().take(TITLE_CHARS).collect())
            .unwrap_or_default()
    } else {
        session.title.clone()
    };
    let folder = folders.of(home, &session.cwd);
    Scanned {
        cwd: session.cwd,
        title,
        repo: folder.repo.clone(),
        project: dreamer_core::project(&folder.repo),
        checkout: folder.checkout.clone(),
        started_at: session.start,
        ended_at: session.end,
        files: Vec::new(),
    }
}

/// What git says of each folder, asked once per scan.
#[derive(Default)]
struct Folders {
    known: HashMap<String, Folder>,
}

#[derive(Clone)]
struct Folder {
    repo: String,
    checkout: String,
}

impl Folders {
    fn of(&mut self, home: &Path, cwd: &str) -> &Folder {
        self.known.entry(cwd.to_owned()).or_insert_with(|| {
            let repo = git::without_secrets(&git::remote(cwd));
            let checkout = match git::checkout(cwd) {
                root if root.is_empty() => root,
                // git writes the path in its own way (`C:/...` on Windows).
                root => match Path::new(&root).canonicalize() {
                    Ok(real) => tilde(home, &real),
                    Err(_) => root,
                },
            };
            Folder { repo, checkout }
        })
    }
}

/// The time of the last change of a file, in nanoseconds since 1970.
fn modified(meta: &fs::Metadata) -> String {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .unwrap_or_default()
        .as_nanos()
        .to_string()
}

/// Now, for the tests: a file written again with the same size in the same
/// tick keeps its time; the tests move it.
#[cfg(test)]
pub(crate) fn touch(path: &Path, seconds_ago: u64) {
    use std::time::Duration;

    // A fixed now: the same `seconds_ago` gives the same time.
    let now = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
    let file = File::options().write(true).open(path).unwrap();
    file.set_modified(now - Duration::from_secs(seconds_ago))
        .unwrap();
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::sessions::store::SessionState;

    pub(crate) fn transcript(cwd: &str, prompt: &str) -> String {
        [
            serde_json::json!({"type": "user", "cwd": cwd, "timestamp": "2026-01-02T10:00:00Z",
                "message": {"role": "user", "content": prompt}}),
            serde_json::json!({"type": "assistant", "cwd": cwd, "timestamp": "2026-01-02T11:00:00Z",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}]}}),
        ]
        .iter()
        .map(|line| format!("{line}\n"))
        .collect()
    }

    #[test]
    fn a_session_gets_its_title_folder_times_and_hashes() {
        let home = tempfile::tempdir().unwrap();
        let folder = home.path().join(".claude/projects/-w-demo");
        fs::create_dir_all(folder.join("s1/subagents")).unwrap();
        let text = transcript("/nowhere/demo", "Fix the build please");
        fs::write(folder.join("s1.jsonl"), &text).unwrap();
        fs::write(folder.join("s1/subagents/a.jsonl"), "{}\n").unwrap();
        let store = Store::for_folder(&home.path().join("store"));

        let all = scan(home.path(), &store).unwrap();

        assert_eq!(all.len(), 1);
        let Found { id, entry, .. } = &all[0];
        assert_eq!(id, "s1");
        assert_eq!(
            all[0].path_of("s1.jsonl"),
            Some(folder.join("s1.jsonl").as_path())
        );
        assert_eq!(entry.scanned.title, "Fix the build please");
        assert_eq!(entry.scanned.cwd, "/nowhere/demo");
        assert_eq!(entry.scanned.project, "no repo");
        assert_eq!(
            entry.scanned.started_at.as_deref(),
            Some("2026-01-02T10:00:00Z")
        );
        assert_eq!(
            entry.scanned.ended_at.as_deref(),
            Some("2026-01-02T11:00:00Z")
        );
        let paths: Vec<&str> = entry
            .scanned
            .files
            .iter()
            .map(|f| f.path.as_str())
            .collect();
        assert_eq!(paths, ["s1.jsonl", "s1/subagents/a.jsonl"]);
        assert_eq!(
            entry.scanned.files[0].sha256,
            crate::program::sha256_hex(text.as_bytes())
        );
        assert_eq!(entry.state(), SessionState::New);
        // Saved as it was found.
        assert_eq!(store.entry("s1").as_ref(), Some(entry));
    }

    #[test]
    fn a_file_with_its_size_and_time_of_before_is_not_read_again() {
        let home = tempfile::tempdir().unwrap();
        let folder = home.path().join(".claude/projects/-w-demo");
        fs::create_dir_all(&folder).unwrap();
        let main = folder.join("s1.jsonl");
        fs::write(&main, transcript("/w", "one")).unwrap();
        touch(&main, 100);
        let store = Store::for_folder(&home.path().join("store"));
        let first = scan(home.path(), &store).unwrap();

        // A different text of the same size and time keeps the old hash.
        let same_size = transcript("/w", "two");
        fs::write(&main, &same_size).unwrap();
        touch(&main, 100);
        let second = scan(home.path(), &store).unwrap();
        assert_eq!(second[0].entry.scanned.files, first[0].entry.scanned.files);

        // A new time reads it again.
        touch(&main, 50);
        let third = scan(home.path(), &store).unwrap();
        assert_eq!(
            third[0].entry.scanned.files[0].sha256,
            crate::program::sha256_hex(same_size.as_bytes())
        );
        assert_eq!(third[0].entry.scanned.title, "two");
    }

    #[test]
    fn the_hash_of_a_file_read_in_parts_is_its_sha256() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big");
        let bytes: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            file_sha256(&path).unwrap(),
            crate::program::sha256_hex(&bytes)
        );
    }
}
