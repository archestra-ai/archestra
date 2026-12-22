//! The credential of Claude Desktop's LLM proxy, kept where the program
//! keeps its own sign-in to the deployment: in the credential store of the
//! system (the Keychain, the Credential Manager, the Secret Service), under
//! an account of its own for each deployment. Where the sign-in is in a file
//! ([`secrets::Store::File`]: a dev build, a Linux with no Secret Service,
//! `ARCHESTRA_CLI_CREDENTIAL_STORE=file`, or a system store that refused
//! it), this credential is in a file of mode 0600 beside it, and so is it
//! where the system store refuses it, as the sign-in's refresh token is.
//!
//! Claude Desktop reads it through `archestra token --for claude-desktop`,
//! which the same program runs: the Keychain asks no question.
//!
//! The person's Claude subscription is kept for as long as the deployment
//! keeps the setup: a disconnect, a part turned off, a switch to another
//! deployment and a run that failed all leave it, so the next connect to
//! the deployment needs no sign-in to Claude ([`drop_key`]). It goes when
//! the setup ends for good ([`forget`]), and a connect replaces one that
//! the proxy no longer takes. A key of Archestra is the setup's own: it
//! goes with the setup, and each plan brings its key.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::connect::files;
use crate::connect::remote::origin_of;
use crate::grant::secrets;

/// What is kept for a deployment.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    /// What Claude Desktop sends as its bearer token.
    pub token: String,
    /// The token is the person's Claude subscription: the program's
    /// sign-in names the person beside it.
    pub subscription: bool,
}

impl std::fmt::Debug for Kept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kept")
            .field("subscription", &self.subscription)
            .finish_non_exhaustive()
    }
}

/// What every account of this module starts with.
const ACCOUNT_START: &str = "claude-desktop ";

/// The account of `deployment` in the credential store. It never is the
/// account of the program's own sign-in (the origin alone).
pub fn account(deployment: &str) -> String {
    format!("{ACCOUNT_START}{}", origin_of(deployment))
}

/// The file of `account` where the program keeps its sign-in in a file.
fn file_of(home: &Path, account: &str) -> PathBuf {
    let name = &files::bytes_hash(account.as_bytes())[..32];
    crate::layout::connect_dir(home)
        .join("claude-desktop")
        .join(format!("{name}.json"))
}

/// The credential goes into the file: the computer keeps new sign-ins in
/// files, or its sign-in to the deployment is in one.
fn in_a_file(home: &Path, account: &str) -> bool {
    let origin = account.strip_prefix(ACCOUNT_START).unwrap_or(account);
    secrets::preferred() == secrets::Store::File
        || crate::grant::signed_in(home, origin)
            .is_some_and(|signed_in| signed_in.store == secrets::Store::File)
}

/// What is kept for `account`, wherever it is: the file first, where a
/// program that keeps its sign-in in a file put it, then the system store.
/// Claude Desktop runs the helper with an environment of its own, which may
/// choose otherwise than the run that kept it.
pub fn read(home: &Path, account: &str) -> Result<Option<Kept>, String> {
    let text = match std::fs::read_to_string(file_of(home, account)) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            secrets::read(account).map_err(|error| error.to_string())?
        }
        Err(error) => return Err(error.to_string()),
    };
    Ok(text.and_then(|text| serde_json::from_str(&text).ok()))
}

/// Keeps `kept` for `account`, in place of what was there.
pub fn write(home: &Path, account: &str, kept: &Kept) -> Result<(), String> {
    let text = serde_json::to_string(kept).map_err(|error| error.to_string())?;
    if !in_a_file(home, account) {
        match secrets::write(account, &text) {
            // A credential of an earlier run in the file goes.
            Ok(()) => return remove_file(home, account),
            Err(error) => {
                tracing::warn!(%error, "Claude Desktop's credential goes into a file of its own");
            }
        }
    }
    files::write_private(&file_of(home, account), text.as_bytes())
        .map_err(|error| error.to_string())
}

/// The setup of `account` comes off this computer and may come back: a
/// key of Archestra goes, and the person's Claude subscription stays for
/// the next connect.
pub fn drop_key(home: &Path, account: &str) -> Result<(), String> {
    match read(home, account)? {
        Some(kept) if kept.subscription => Ok(()),
        _ => delete(home, account),
    }
}

/// The setup of Claude Desktop for `deployment` ends for good (a disconnect
/// that forgets it, a context that is removed, an uninstall): nothing of it
/// stays in the store, the person's Claude subscription included.
pub fn forget(home: &Path, client_id: &str, deployment: &str) {
    if client_id != super::CLIENT_ID || deployment.is_empty() {
        return;
    }
    if let Err(error) = delete(home, &account(deployment)) {
        tracing::warn!(%error, "Claude Desktop's credential could not be removed");
    }
}

/// Removes what is kept for `account`. What is not there is removed
/// already.
pub fn delete(home: &Path, account: &str) -> Result<(), String> {
    remove_file(home, account)?;
    // The system store too, whatever this run prefers: another run may
    // have kept it there, and [`read`] looks there once the file is gone.
    match secrets::delete(account) {
        Ok(()) => Ok(()),
        // A computer with no system store has nothing there.
        Err(_) if secrets::preferred() == secrets::Store::File => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn remove_file(home: &Path, account: &str) -> Result<(), String> {
    let file = file_of(home, account);
    match std::fs::remove_file(&file) {
        Ok(()) => {
            if let Some(folder) = file.parent() {
                files::remove_empty_folders(&[folder.to_path_buf()]);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_credential_is_kept_read_and_removed_for_its_deployment() {
        let home = tempfile::tempdir().expect("home");
        let account = account("https://a.example.com/connection");
        assert_eq!(account, "claude-desktop https://a.example.com");
        assert_ne!(account, origin_of("https://a.example.com"));
        assert_eq!(read(home.path(), &account), Ok(None));
        let kept = Kept {
            token: "sk-ant-oat01-x".to_owned(),
            subscription: true,
        };
        write(home.path(), &account, &kept).expect("write");
        assert_eq!(read(home.path(), &account), Ok(Some(kept)));
        // Tests keep it in a file of mode 0600, with no credential in its name.
        let file = file_of(home.path(), &account);
        assert!(!file.to_string_lossy().contains("example"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).expect("file").permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        delete(home.path(), &account).expect("delete");
        assert_eq!(read(home.path(), &account), Ok(None));
        assert!(!file.parent().expect("folder").exists());
        delete(home.path(), &account).expect("again");
    }

    /// A run that keeps its sign-in in a file forgets a credential that
    /// another run kept in the system store: the helper looks there once
    /// the file is gone, and would still print it.
    #[test]
    fn a_forgotten_credential_leaves_the_system_store_whatever_this_run_prefers() {
        let home = tempfile::tempdir().expect("home");
        let account = account("https://other-run.example.com");
        let kept = Kept {
            token: "sk-ant-oat01-z".to_owned(),
            subscription: true,
        };
        // Kept by a run with the system store; this one prefers the file.
        secrets::write(&account, &serde_json::to_string(&kept).expect("json")).expect("store");
        assert_eq!(read(home.path(), &account), Ok(Some(kept)));
        delete(home.path(), &account).expect("delete");
        assert_eq!(read(home.path(), &account), Ok(None));
    }

    #[test]
    fn the_credential_is_kept_where_the_sign_in_to_its_deployment_is() {
        secrets::memory::use_system_store_in_this_thread();
        let home = tempfile::tempdir().expect("home");
        let kept = Kept {
            token: "sk-ant-oat01-y".to_owned(),
            subscription: true,
        };
        // A system store, and no sign-in in a file: the store keeps it.
        let store = account("https://store.example.com");
        write(home.path(), &store, &kept).expect("write");
        assert!(!file_of(home.path(), &store).exists());
        assert_eq!(read(home.path(), &store), Ok(Some(kept.clone())));
        delete(home.path(), &store).expect("delete");
        assert_eq!(read(home.path(), &store), Ok(None));
        // The sign-in of this deployment is in a file: so is this.
        crate::grant::sign_in_for_tests(home.path(), "https://file.example.com", "ada@example.com");
        let file = account("https://file.example.com");
        write(home.path(), &file, &kept).expect("write");
        assert!(file_of(home.path(), &file).exists());
        assert_eq!(read(home.path(), &file), Ok(Some(kept)));
        delete(home.path(), &file).expect("delete");
        assert!(!file_of(home.path(), &file).exists());
    }
}
