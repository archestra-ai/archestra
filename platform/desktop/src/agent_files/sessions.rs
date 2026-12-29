//! The Claude Code sessions on this computer: each is
//! `<claude dir>/projects/<folder>/<id>.jsonl`, with the files Claude Code
//! keeps beside it in `<folder>/<id>/` (its subagents, long tool results and
//! workflows). A file's path is relative to `<folder>`, with `/`:
//! `<id>.jsonl`, `<id>/subagents/agent-1.jsonl`.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The files of one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SessionFiles {
    pub id: String,
    /// `<id>.jsonl`.
    pub main: PathBuf,
    /// Every file of the session, the main one first, each with its path
    /// relative to the project folder.
    pub files: Vec<(String, PathBuf)>,
}

/// The sessions in `claude_dir`, the one changed last first. A session id
/// that appears in two project folders is the one changed last.
pub(crate) fn find(claude_dir: &Path) -> Vec<SessionFiles> {
    let mut found: Vec<(SystemTime, SessionFiles)> = Vec::new();
    let folders = fs::read_dir(claude_dir.join("projects"))
        .into_iter()
        .flatten()
        .flatten();
    for folder in folders {
        if !folder.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let folder = folder.path();
        let entries = fs::read_dir(&folder).into_iter().flatten().flatten();
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".jsonl") else {
                continue;
            };
            if !is_session_id(id) || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let changed = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let mut files = vec![(name.clone(), entry.path())];
            add_files(&folder.join(id), id, &mut files);
            let session = SessionFiles {
                id: id.to_owned(),
                main: entry.path(),
                files,
            };
            match found.iter_mut().find(|(_, known)| known.id == session.id) {
                Some(known) if known.0 >= changed => {}
                Some(known) => *known = (changed, session),
                None => found.push((changed, session)),
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
    found.into_iter().map(|(_, session)| session).collect()
}

/// A session id that can name a file and a path on the server: the file
/// name of a session, which Claude Code makes a UUID.
pub(crate) fn is_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// The files under `folder`, with their paths from `prefix`, in name
/// order. Links are not followed.
fn add_files(folder: &Path, prefix: &str, files: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let relative = format!("{prefix}/{name}");
        if kind.is_dir() {
            add_files(&entry.path(), &relative, files);
        } else if kind.is_file() {
            files.push((relative, entry.path()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn a_session_has_its_file_and_every_file_of_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("projects").join("-w-demo");
        write(&folder.join("s1.jsonl"), "{}\n");
        write(&folder.join("s1/subagents/agent-b.jsonl"), "{}\n");
        write(&folder.join("s1/tool-results/a.txt"), "out");
        write(&folder.join("notes.txt"), "not a session");
        write(&folder.join(".hidden.jsonl"), "{}\n");

        let found = find(dir.path());

        assert_eq!(found.len(), 1);
        let paths: Vec<&str> = found[0].files.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(
            paths,
            [
                "s1.jsonl",
                "s1/subagents/agent-b.jsonl",
                "s1/tool-results/a.txt"
            ]
        );
        assert_eq!(found[0].main, folder.join("s1.jsonl"));
    }

    #[test]
    fn sessions_come_the_one_changed_last_first() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("projects").join("-w-demo");
        for (id, age) in [("old", 60), ("new", 0)] {
            write(&folder.join(format!("{id}.jsonl")), "{}\n");
            let file = fs::File::options()
                .write(true)
                .open(folder.join(format!("{id}.jsonl")))
                .unwrap();
            file.set_modified(SystemTime::now() - std::time::Duration::from_secs(age))
                .unwrap();
        }
        let ids: Vec<String> = find(dir.path()).into_iter().map(|s| s.id).collect();
        assert_eq!(ids, ["new", "old"]);
        assert!(find(&dir.path().join("none")).is_empty());
    }

    #[test]
    fn only_a_plain_id_is_a_session() {
        assert!(is_session_id("0a1b2c3d-4e5f-6789-abcd-ef0123456789"));
        for bad in ["", "..", ".x", "a/b", "a b", &"x".repeat(129)] {
            assert!(!is_session_id(bad), "{bad}");
        }
    }
}
