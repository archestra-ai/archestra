//! Revokes that could not be sent: `~/.archestra/connect/pending-revokes.json`
//! (mode 0600). A disconnect removes the setup from this computer also when
//! its deployment does not answer; the token of the receipt then waits here,
//! and the next `archestra connect` or `archestra disconnect` sends it.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::files;
use super::lock::DirLock;
use super::remote::{Remote, Revoked};
use crate::layout;

const FORMAT: u64 = 1;
const LOCK_WAIT: Duration = Duration::from_secs(2);
const LOCK_STALE: Duration = Duration::from_secs(20);

/// One setup that is gone from this computer and not yet revoked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRevoke {
    pub base_url: String,
    pub client_id: String,
    /// The revoke token of the receipt. It can do nothing but revoke.
    pub token: String,
    /// When the disconnect ran (UTC, RFC 3339).
    pub since: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PendingFile {
    format: u64,
    #[serde(default)]
    revokes: Vec<PendingRevoke>,
}

/// The file of the revokes that wait.
pub fn pending_path(home: &Path) -> PathBuf {
    layout::connect_dir(home).join("pending-revokes.json")
}

/// The revokes that wait. A file this program cannot read counts as empty
/// and stays as it is.
pub fn load(home: &Path) -> Vec<PendingRevoke> {
    read(home).map(|file| file.revokes).unwrap_or_default()
}

/// `None`: there is a file, and this program must not replace it (a newer
/// format, or not readable).
fn read(home: &Path) -> Option<PendingFile> {
    match fs::read_to_string(pending_path(home)) {
        Ok(text) => serde_json::from_str::<PendingFile>(&text)
            .ok()
            .filter(|file| file.format == FORMAT),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Some(PendingFile {
            format: FORMAT,
            revokes: Vec::new(),
        }),
        Err(_) => None,
    }
}

/// Changes the list under its lock. The file goes when the list is empty,
/// and its folder with it when nothing else is there.
fn change(home: &Path, change: impl FnOnce(&mut Vec<PendingRevoke>)) -> io::Result<()> {
    let path = pending_path(home);
    let folder = layout::connect_dir(home);
    fs::create_dir_all(&folder)?;
    let changed = change_locked(home, &path, change);
    // After the lock is gone: a folder with anything in it stays.
    let _ = fs::remove_dir(&folder);
    changed
}

fn change_locked(
    home: &Path,
    path: &Path,
    change: impl FnOnce(&mut Vec<PendingRevoke>),
) -> io::Result<()> {
    let _lock = DirLock::acquire(
        &super::edit::with_suffix(path, ".archestra-lock"),
        LOCK_WAIT,
        LOCK_STALE,
        None,
    )
    .map_err(|error| io::Error::other(error.to_string()))?;
    let Some(mut file) = read(home) else {
        return Err(io::Error::other(format!(
            "{} is not a file this archestra can read",
            path.display()
        )));
    };
    change(&mut file.revokes);
    if file.revokes.is_empty() {
        return match fs::remove_file(path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    let mut text = serde_json::to_string_pretty(&file).map_err(io::Error::other)?;
    text.push('\n');
    files::write_private(path, text.as_bytes())
}

/// Moves the tokens of the revokes that wait into the credential store of
/// the system ([`crate::grant::keep_token`]): the file names them then. A
/// revoke has no setup id, so its token is kept under a digest of itself.
pub fn keep_tokens(home: &Path) -> io::Result<()> {
    let moves = load(home)
        .iter()
        .any(|revoke| crate::grant::keep_token("", &revoke.token) != revoke.token);
    if !moves {
        return Ok(());
    }
    change(home, |revokes| {
        for revoke in revokes {
            revoke.token = crate::grant::keep_token("", &revoke.token);
        }
    })
}

/// Keeps a revoke for a later run.
pub fn add(home: &Path, revoke: PendingRevoke) -> io::Result<()> {
    change(home, |revokes| {
        if !revokes.iter().any(|kept| kept.token == revoke.token) {
            revokes.push(revoke);
        }
    })
}

/// What [`send_all`] did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Sent {
    pub sent: usize,
    /// Still waiting: their deployment did not answer.
    pub waiting: usize,
}

/// Sends every revoke that waits. One that its deployment answered (also
/// "unknown token") is done; the others stay for the next run.
pub async fn send_all(home: &Path) -> Sent {
    let waiting = load(home);
    if waiting.is_empty() {
        return Sent::default();
    }
    let mut done = Vec::new();
    for revoke in &waiting {
        let answered = match Remote::new(&revoke.base_url).map(|remote| remote.with_home(home)) {
            Ok(remote) => matches!(
                remote.revoke(&revoke.token).await,
                Ok(Revoked::Done | Revoked::Unknown)
            ),
            // An address this program never talks to cannot be revoked at.
            Err(_) => true,
        };
        if answered {
            done.push(revoke.token.clone());
        }
    }
    let sent = done.len();
    if sent > 0 {
        let _ = change(home, |revokes| {
            revokes.retain(|revoke| !done.contains(&revoke.token));
        });
    }
    Sent {
        sent,
        waiting: waiting.len() - sent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn revoke(token: &str) -> PendingRevoke {
        PendingRevoke {
            base_url: "https://archestra.example.com".to_owned(),
            client_id: "claude-code".to_owned(),
            token: token.to_owned(),
            since: "2026-12-10T00:00:00Z".to_owned(),
        }
    }

    #[test]
    fn revokes_wait_in_a_private_file_and_the_file_goes_with_the_last() {
        let home = tempfile::tempdir().expect("home");
        assert!(load(home.path()).is_empty());

        add(home.path(), revoke("one")).expect("add");
        add(home.path(), revoke("two")).expect("add");
        add(home.path(), revoke("one")).expect("add again");
        assert_eq!(load(home.path()), vec![revoke("one"), revoke("two")]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(pending_path(home.path()))
                .expect("file")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        change(home.path(), |revokes| revokes.clear()).expect("clear");
        assert!(!pending_path(home.path()).exists());
        assert!(!layout::connect_dir(home.path()).exists());
    }

    #[test]
    fn a_file_of_a_newer_program_stays_as_it_is() {
        let home = tempfile::tempdir().expect("home");
        let path = pending_path(home.path());
        fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        let newer = r#"{"format":2,"revokes":[{"something":"else"}]}"#;
        fs::write(&path, newer).expect("write");

        assert!(load(home.path()).is_empty());
        assert!(add(home.path(), revoke("one")).is_err());
        assert_eq!(fs::read_to_string(&path).expect("read"), newer);
    }
}
