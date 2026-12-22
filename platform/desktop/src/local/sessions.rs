//! The session files a local run may read: those the skip list of the
//! upload (`~/.archestra/config.yaml`) does not leave out, and, when asked,
//! only those of project folders whose name has a given text. A session the
//! person keeps from their Archestra stays out of their local runs too.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use local_server::SessionFilter;
use nocturne_core::Session;

use crate::agent_files::git;
use crate::sessions::skip::{SkipList, Subject};

/// The filter, or none when it keeps every file. A skip list that cannot be
/// read stops the start: a run must not read a session the person left out.
pub fn filter(home: &Path, project: Option<&str>) -> Result<Option<SessionFilter>, String> {
    let skip = SkipList::read(home)?;
    let project = project
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_owned);
    if skip.rules.is_empty() && project.is_none() {
        return Ok(None);
    }
    let home = home.to_path_buf();
    // The repo of each folder, asked of git once.
    let repos: Mutex<HashMap<String, String>> = Mutex::default();
    Ok(Some(Arc::new(move |path: &Path| {
        keeps(&home, &skip, project.as_deref(), &repos, path)
    })))
}

fn keeps(
    home: &Path,
    skip: &SkipList,
    project: Option<&str>,
    repos: &Mutex<HashMap<String, String>>,
    path: &Path,
) -> bool {
    let folder = path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if project.is_some_and(|project| !folder.contains(project)) {
        return false;
    }
    if skip.rules.is_empty() {
        return true;
    }
    let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let session = Session::read_claude_code(id, &std::fs::read(path).unwrap_or_default());
    let repo = {
        let mut repos = repos.lock().unwrap_or_else(|e| e.into_inner());
        repos
            .entry(session.cwd.clone())
            .or_insert_with(|| git::without_secrets(&git::remote(&session.cwd)))
            .clone()
    };
    let project = nocturne_core::project(&repo);
    !skip.skips(
        home,
        Subject {
            id,
            project: &project,
            cwd: &session.cwd,
        },
    )
}

/// The local app's folder: `~/.archestra/local`.
pub fn data_dir(home: &Path) -> PathBuf {
    crate::layout::local_dir(home)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(home: &Path, folder: &str, id: &str, cwd: &str) -> PathBuf {
        let dir = home.join(".claude/projects").join(folder);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.jsonl"));
        let line = serde_json::json!({
            "type": "user",
            "cwd": cwd,
            "timestamp": "2026-12-18T10:00:00Z",
            "message": {"role": "user", "content": "run the tests"},
        });
        std::fs::write(&path, format!("{line}\n")).unwrap();
        path
    }

    #[test]
    fn no_skip_list_and_no_project_keep_every_file() {
        let home = tempfile::tempdir().unwrap();
        assert!(filter(home.path(), None).unwrap().is_none());
        assert!(filter(home.path(), Some(" ")).unwrap().is_none());
    }

    #[test]
    fn a_project_keeps_only_its_folders() {
        let home = tempfile::tempdir().unwrap();
        let mine = session(home.path(), "-code-demo", "a", "/code/demo");
        let other = session(home.path(), "-code-other", "b", "/code/other");
        let keep = filter(home.path(), Some("demo")).unwrap().unwrap();
        assert!(keep(&mine));
        assert!(!keep(&other));
    }

    #[test]
    fn the_skip_list_leaves_out_its_sessions_and_folders() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".archestra")).unwrap();
        std::fs::write(
            home.path().join(".archestra/config.yaml"),
            "skip:\n  - session: left-out\n  - folder: /private/**\n",
        )
        .unwrap();
        let kept = session(home.path(), "-code-demo", "kept", "/code/demo");
        let by_id = session(home.path(), "-code-demo", "left-out", "/code/demo");
        let by_folder = session(home.path(), "-private-notes", "c", "/private/notes");
        let keep = filter(home.path(), None).unwrap().unwrap();
        assert!(keep(&kept));
        assert!(!keep(&by_id));
        assert!(!keep(&by_folder));
    }
}
