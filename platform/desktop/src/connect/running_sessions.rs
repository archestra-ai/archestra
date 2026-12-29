//! Claude Code sessions that run while a run takes the LLM proxy out of
//! Claude Code's settings.
//!
//! A setup routes Claude Code through the LLM proxy with variables in the
//! `env` block of `settings.json` (`ANTHROPIC_BASE_URL` and the ones beside
//! it). Claude Code reads its settings again when the file changes, and a
//! session that runs takes each variable that is *set* there, at once. It
//! does not take a variable away that the file no longer has: the session
//! keeps the value it had. So after the proxy is off (a disconnect, "LLM
//! proxy" turned off, a switch to another Archestra whose proxy is not
//! connected, a logout), each open session went on sending its model
//! requests to the proxy that the computer left, now without the header
//! that says who asks, and the proxy refused every one of them (401) until
//! the person started the session again.
//!
//! What a run does about it: a variable of [`KEYS`] that its settings file
//! had before the run and does not have after it is written once more, as
//! the empty text, which Claude Code takes as "not set". The file keeps it
//! for [`crate::connect::Timings::session_leave_wait`], the time in which
//! Claude Code reads the file again (it waits about a second for the file
//! to be still), and then the variable is removed as before. The file ends
//! as the run left it; the open sessions use the provider directly, as a
//! new session does.
//!
//! Only a variable that the run removed is touched. One that the run
//! replaced with another value (the proxy of another Archestra) is taken by
//! the open sessions as it is, and one that an undo gave back to the person
//! (their own value from before the setup) is theirs.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use super::edit::with_suffix;
use super::files;
use super::json_text::Document;
use super::lock::DirLock;

/// The variables whose value a session must not keep: where its model
/// requests go, and what they carry for the LLM proxy.
const KEYS: [&str; 6] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "AWS_BEARER_TOKEN_BEDROCK",
];

const ENV: &str = "env";

/// The variables of [`KEYS`] that a settings file has before a run.
pub struct Watch {
    file: PathBuf,
    before: Vec<&'static str>,
}

impl Watch {
    /// Before the run: `file` is Claude Code's `settings.json`.
    pub fn of(file: PathBuf) -> Self {
        let before = read(&file)
            .ok()
            .flatten()
            .map_or_else(Vec::new, |document| set_in(&document));
        Self { file, before }
    }

    /// After the run did its work. The variables the run removed, each
    /// written as the empty text, kept for `wait`, and removed again.
    /// Nothing waits when the run removed none. A file that cannot be read
    /// or written stays as the run left it: the open sessions then keep the
    /// proxy until they start again, as before this step. A settings file
    /// that is a symbolic link is written through it, as the run writes it.
    pub fn settle(self, wait: Duration) -> Vec<&'static str> {
        let file = match files::real_path(&self.file) {
            Ok(file) => file,
            Err(_) => {
                tracing::warn!(
                    file = %self.file.display(),
                    "the link of Claude Code's settings names no file: the open sessions keep the LLM proxy until they start again"
                );
                return Vec::new();
            }
        };
        let after = match read(&file) {
            Ok(after) => after,
            Err(error) => {
                tracing::warn!(
                    %error,
                    file = %file.display(),
                    "the open Claude Code sessions keep the LLM proxy until they start again"
                );
                return Vec::new();
            }
        };
        let gone: Vec<&'static str> = match &after {
            Some(document) => self
                .before
                .iter()
                .copied()
                .filter(|key| document.get(&at(key)).is_none())
                .collect(),
            // The run removed the file with the variables in it.
            None => self.before.clone(),
        };
        if gone.is_empty() {
            return gone;
        }
        let file_was_there = after.is_some();
        let env_was_there = after
            .as_ref()
            .is_some_and(|document| document.get(&[ENV.to_owned()]).is_some());
        let blank = Value::String(String::new());
        // Only a variable that is still gone when the file is written: a
        // value that the person or another run wrote since the run stays,
        // and is not removed after the wait either.
        let mut blanked: Vec<&'static str> = Vec::new();
        let written = edit(&file, |current| {
            blanked.clear();
            // A file that was there after the run and is gone now was
            // deleted since: it stays deleted. Only a file that the run
            // removed is made again, for the moment of the wait.
            let mut document = match current {
                Some(document) => document,
                None if file_was_there => return Ok(Change::Keep),
                None => Document::empty(),
            };
            for key in &gone {
                if document.get(&at(key)).is_none() {
                    document = document.set(&at(key), &blank).map_err(not_json)?;
                    blanked.push(*key);
                }
            }
            if blanked.is_empty() {
                return Ok(Change::Keep);
            }
            Ok(Change::Write(Box::new(document)))
        });
        if let Err(error) = written {
            tracing::warn!(
                %error,
                file = %file.display(),
                "the open Claude Code sessions keep the LLM proxy until they start again"
            );
            return Vec::new();
        }
        if blanked.is_empty() {
            return blanked;
        }
        std::thread::sleep(wait);
        // Only what is still the empty text: a value that the person or
        // another run wrote meanwhile stays. A file that cannot be read now
        // (an editor saved it half done), or that is gone, is left as it is.
        let removed = edit(&file, |current| {
            let Some(mut document) = current else {
                return Ok(Change::Keep);
            };
            let mut changed = false;
            for key in &blanked {
                if document.get(&at(key)) == Some(&blank) {
                    document = document.remove(&at(key)).map_err(not_json)?;
                    changed = true;
                }
            }
            if !changed {
                return Ok(Change::Keep);
            }
            let env = [ENV.to_owned()];
            let env_is_empty = document
                .get(&env)
                .and_then(Value::as_object)
                .is_some_and(serde_json::Map::is_empty);
            if !env_was_there && env_is_empty {
                document = document.remove(&env).map_err(not_json)?;
            }
            // The run had removed the file: it is gone again.
            if !file_was_there && document.is_empty_object() {
                return Ok(Change::Delete);
            }
            Ok(Change::Write(Box::new(document)))
        });
        if let Err(error) = removed {
            tracing::warn!(
                %error,
                file = %file.display(),
                "an empty variable stays in Claude Code's settings"
            );
        }
        blanked
    }
}

fn at(key: &str) -> [String; 2] {
    [ENV.to_owned(), key.to_owned()]
}

/// The file as a document; `None` for no file. A file that cannot be read,
/// or that is not a JSON object, is an error: no edit replaces it.
fn read(file: &Path) -> std::io::Result<Option<Document>> {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Document::parse(&bytes)
        .map(Some)
        .map_err(|_| std::io::Error::other("the file is not a JSON object"))
}

/// The variables of [`KEYS`] that the document sets to a text that is not
/// empty.
fn set_in(document: &Document) -> Vec<&'static str> {
    KEYS.into_iter()
        .filter(|key| {
            document
                .get(&at(key))
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
        })
        .collect()
}

/// What [`edit`] does with the file it read.
enum Change {
    Keep,
    Write(Box<Document>),
    Delete,
}

/// Changes the file as every other edit of Claude Code's settings does:
/// read it, write the change to a temporary file, then, holding Claude
/// Code's lock (`<file>.lock`), check that the file is still the bytes read
/// and put the change in its place. A file that changed meanwhile is read
/// again, and so is one that was deleted, up to the moment of the change
/// ([`files::rename_over_existing`]): it is not made again. `change` gets
/// `None` for no file; a file that is not a JSON object is an error, and
/// nothing is written.
fn edit(
    file: &Path,
    mut change: impl FnMut(Option<Document>) -> std::io::Result<Change>,
) -> std::io::Result<()> {
    for _ in 0..EDIT_TRIES {
        let snapshot = files::Snapshot::read(file)?;
        let current = match snapshot.bytes() {
            None => None,
            Some(bytes) => Some(Document::parse(bytes).map_err(not_json)?),
        };
        let temporary = match change(current)? {
            Change::Keep => return Ok(()),
            Change::Write(document) => {
                let mode =
                    std::fs::metadata(file).map_or(0o600, |metadata| files::mode_of(&metadata));
                Some(files::write_temporary(
                    file,
                    document.text().as_bytes(),
                    mode,
                )?)
            }
            Change::Delete => None,
        };
        let _lock = match DirLock::acquire(&with_suffix(file, ".lock"), LOCK_WAIT, LOCK_STALE, None)
        {
            Ok(lock) => lock,
            Err(error) => {
                if let Some(temporary) = &temporary {
                    let _ = std::fs::remove_file(temporary);
                }
                return Err(std::io::Error::other(format!("{error:?}")));
            }
        };
        if !snapshot.still_at(file) {
            if let Some(temporary) = &temporary {
                let _ = std::fs::remove_file(temporary);
            }
            continue;
        }
        match temporary {
            Some(temporary) => {
                let placed = if snapshot.bytes().is_some() {
                    files::rename_over_existing(&temporary, file)
                } else {
                    files::rename(&temporary, file).map(|()| true)
                };
                if !matches!(placed, Ok(true)) {
                    let _ = std::fs::remove_file(&temporary);
                }
                if !placed? {
                    continue;
                }
                files::sync_parent(file);
            }
            None => match std::fs::remove_file(file) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            },
        }
        return Ok(());
    }
    Err(std::io::Error::other("the file kept changing"))
}

fn not_json<E>(_: E) -> std::io::Error {
    std::io::Error::other("the file is not a JSON object that can be changed")
}

/// How often [`edit`] reads a file that changed under it again.
const EDIT_TRIES: usize = 3;
/// Claude Code's lock, as the other edits of its settings take it.
const LOCK_WAIT: Duration = Duration::from_secs(10);
const LOCK_STALE: Duration = Duration::from_secs(20);

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(text: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().expect("dir");
        let file = dir.path().join("settings.json");
        std::fs::write(&file, text).expect("settings");
        (dir, file)
    }

    fn value(file: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(file).expect("read")).expect("JSON")
    }

    /// Returns once the settle wrote the empty text and waits. A fixed time
    /// instead can meet that write on a busy machine: a save at the moment
    /// the file is replaced is lost.
    fn wait_for_the_empty_text(file: &Path) {
        while std::fs::read(file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_none_or(|v| v["env"]["ANTHROPIC_BASE_URL"] != "")
        {
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// What the open sessions see between the two writes: the file with
    /// each removed variable as the empty text.
    fn settle_and_see(watch: Watch, file: &Path) -> (Vec<&'static str>, Option<Value>) {
        let seen = std::sync::Mutex::new(None);
        let done = std::sync::atomic::AtomicBool::new(false);
        let gone = std::thread::scope(|scope| {
            // Reads the file until it has an empty variable (the moment
            // between the writes) or the settle ends: a busy machine may
            // write late.
            let reader = scope.spawn(|| {
                loop {
                    let finished = done.load(std::sync::atomic::Ordering::SeqCst);
                    let read: Option<Value> = std::fs::read(file)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
                    let between = read
                        .as_ref()
                        .and_then(|value| value["env"].as_object())
                        .is_some_and(|env| env.values().any(|v| v == ""));
                    if between || finished {
                        *seen.lock().expect("lock") = read;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
            let gone = watch.settle(Duration::from_millis(400));
            done.store(true, std::sync::atomic::Ordering::SeqCst);
            reader.join().expect("reader");
            gone
        });
        (gone, seen.into_inner().expect("lock"))
    }

    /// The run took the proxy out: the open sessions get the empty text for
    /// each variable, and the file ends as the run left it.
    #[test]
    fn a_removed_variable_is_the_empty_text_for_a_moment_then_gone() {
        let (_dir, file) = settings(
            r#"{
  "model": "opus",
  "env": {
    "ANTHROPIC_BASE_URL": "https://a.example.com/v1/anthropic",
    "ANTHROPIC_CUSTOM_HEADERS": "x-archestra-agent-id: claude-code",
    "MY_OWN": "stays"
  }
}
"#,
        );
        let watch = Watch::of(file.clone());
        // The run: the proxy's variables are removed.
        let left = "{\n  \"model\": \"opus\",\n  \"env\": {\n    \"MY_OWN\": \"stays\"\n  }\n}\n";
        std::fs::write(&file, left).expect("the run");

        let (gone, seen) = settle_and_see(watch, &file);
        assert_eq!(gone, ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"]);
        let seen = seen.expect("the file between the writes");
        assert_eq!(seen["env"]["ANTHROPIC_BASE_URL"], "");
        assert_eq!(seen["env"]["ANTHROPIC_CUSTOM_HEADERS"], "");
        assert_eq!(seen["env"]["MY_OWN"], "stays");
        // The end: the text of the run, to the byte.
        assert_eq!(std::fs::read_to_string(&file).expect("read"), left);
    }

    /// A run that replaced the variable (another Archestra), or that left
    /// it, has nothing to settle and waits for nothing.
    #[test]
    fn a_variable_that_is_still_set_is_left_alone() {
        let (_dir, file) =
            settings(r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#);
        let watch = Watch::of(file.clone());
        let replaced = r#"{"env":{"ANTHROPIC_BASE_URL":"https://b.example.com/v1/anthropic"}}"#;
        std::fs::write(&file, replaced).expect("the run");
        let started = std::time::Instant::now();
        assert!(watch.settle(Duration::from_secs(30)).is_empty());
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(std::fs::read_to_string(&file).expect("read"), replaced);

        // No variable before the run: nothing after it either.
        let (_dir, file) = settings(r#"{"model":"opus"}"#);
        let watch = Watch::of(file.clone());
        assert!(watch.settle(Duration::from_secs(30)).is_empty());
    }

    /// The run removed the `env` block, or the whole file, with the
    /// variable: both are gone again at the end.
    #[test]
    fn the_env_block_and_the_file_that_the_run_removed_stay_removed() {
        let (_dir, file) = settings(
            r#"{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#,
        );
        let watch = Watch::of(file.clone());
        std::fs::write(&file, r#"{"model":"opus"}"#).expect("the run");
        let (gone, seen) = settle_and_see(watch, &file);
        assert_eq!(gone, ["ANTHROPIC_BASE_URL"]);
        assert_eq!(seen.expect("between")["env"]["ANTHROPIC_BASE_URL"], "");
        assert_eq!(value(&file), serde_json::json!({"model": "opus"}));

        let (_dir, file) =
            settings(r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#);
        let watch = Watch::of(file.clone());
        std::fs::remove_file(&file).expect("the run");
        let (gone, seen) = settle_and_see(watch, &file);
        assert_eq!(gone, ["ANTHROPIC_BASE_URL"]);
        assert_eq!(seen.expect("between")["env"]["ANTHROPIC_BASE_URL"], "");
        assert!(!file.exists());
    }

    /// A value that someone wrote while the file waited is not removed.
    #[test]
    fn a_value_written_meanwhile_stays() {
        let (_dir, file) =
            settings(r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#);
        let watch = Watch::of(file.clone());
        std::fs::write(&file, "{}").expect("the run");
        let own = r#"{"env":{"ANTHROPIC_BASE_URL":"https://own.example.com"}}"#;
        std::thread::scope(|scope| {
            scope.spawn(|| {
                wait_for_the_empty_text(&file);
                std::fs::write(&file, own).expect("the person");
            });
            watch.settle(Duration::from_millis(400));
        });
        assert_eq!(std::fs::read_to_string(&file).expect("read"), own);
    }

    /// A file that an editor left half saved while the file waited is not
    /// replaced: the person's text stays as it is.
    #[test]
    fn a_file_that_is_not_json_meanwhile_stays() {
        let (_dir, file) = settings(
            r#"{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#,
        );
        let watch = Watch::of(file.clone());
        std::fs::write(&file, r#"{"model":"opus"}"#).expect("the run");
        let half = r#"{"model":"opus","#;
        std::thread::scope(|scope| {
            scope.spawn(|| {
                wait_for_the_empty_text(&file);
                std::fs::write(&file, half).expect("the editor");
            });
            watch.settle(Duration::from_millis(400));
        });
        assert_eq!(std::fs::read_to_string(&file).expect("read"), half);
    }

    /// A settings file that is not JSON after the run is not written.
    #[test]
    fn a_file_that_is_not_json_after_the_run_is_not_written() {
        let (_dir, file) =
            settings(r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#);
        let watch = Watch::of(file.clone());
        std::fs::write(&file, "not json").expect("the run");
        assert!(watch.settle(Duration::from_millis(10)).is_empty());
        assert_eq!(std::fs::read_to_string(&file).expect("read"), "not json");
    }

    /// A file that the person deleted while the file waited is not made
    /// again.
    #[test]
    fn a_file_deleted_meanwhile_stays_deleted() {
        let (_dir, file) =
            settings(r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#);
        let watch = Watch::of(file.clone());
        std::fs::write(&file, "{}").expect("the run");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                wait_for_the_empty_text(&file);
                // macOS refuses a delete that meets the exchange of the two
                // files itself: "no such file", and the file stays. A person
                // who gets that deletes it again.
                if let Err(error) = std::fs::remove_file(&file) {
                    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
                    std::fs::remove_file(&file).expect("the person");
                }
            });
            watch.settle(Duration::from_millis(400));
        });
        assert!(!file.exists());
    }

    /// A save that Claude Code makes under its lock while the settle waits
    /// for that lock is kept: the settle reads the file again.
    #[test]
    fn a_save_under_claude_codes_lock_is_kept() {
        let (_dir, file) = settings(
            r#"{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#,
        );
        let lock = super::with_suffix(&file, ".lock");
        let watch = Watch::of(file.clone());
        std::fs::write(&file, r#"{"model":"opus"}"#).expect("the run");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                // Once the settle wrote the empty text, Claude Code takes its
                // lock and saves while the settle waits.
                wait_for_the_empty_text(&file);
                // The settle lets go of the lock just after its rename.
                while let Err(error) = std::fs::create_dir(&lock) {
                    assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
                    std::thread::sleep(Duration::from_millis(1));
                }
                // What Claude Code read under its lock, saved a moment later.
                let mut saved = value(&file);
                std::thread::sleep(Duration::from_millis(500));
                saved["theme"] = Value::String("dark".to_owned());
                std::fs::write(&file, saved.to_string()).expect("Claude Code saves");
                std::fs::remove_dir(&lock).expect("Claude Code lets go");
            });
            watch.settle(Duration::from_millis(300));
        });
        let end = value(&file);
        assert_eq!(end["theme"], "dark");
        assert_eq!(end["model"], "opus");
        assert!(end.get("env").is_none(), "{end}");
    }

    /// A settings file that is a link (dotfiles) stays a link: the writes
    /// go to the file it names.
    #[cfg(unix)]
    #[test]
    fn a_linked_settings_file_stays_a_link() {
        let dir = tempfile::tempdir().expect("dir");
        let target = dir.path().join("dotfiles-settings.json");
        let link = dir.path().join("settings.json");
        std::fs::write(
            &target,
            r#"{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://a.example.com/v1/anthropic"}}"#,
        )
        .expect("target");
        std::os::unix::fs::symlink(&target, &link).expect("link");
        let watch = Watch::of(link.clone());
        let left = "{\n  \"model\": \"opus\"\n}\n";
        std::fs::write(&target, left).expect("the run");

        let (gone, seen) = settle_and_see(watch, &link);
        assert_eq!(gone, ["ANTHROPIC_BASE_URL"]);
        assert_eq!(seen.expect("between")["env"]["ANTHROPIC_BASE_URL"], "");
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("link")
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_to_string(&target).expect("read"), left);
    }
}
