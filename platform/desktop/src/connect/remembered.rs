//! What a deployment remembers of a client that was taken off this
//! computer: `~/.archestra/contexts/<context id>/clients/<clientId>.json`,
//! mode 0600, replaced in one rename, as a receipt is.
//!
//! A disconnect keeps the setup: the client's files go back to what they
//! were, and the setup's id and its token stay here. With the token the
//! program asks the deployment for the setup's fresh plan, so that the
//! client connects again with no approval ([`super::approval::refresh`]).
//! The token is the only secret. A fresh plan carries a new one, and the
//! one before it stops working: whoever gets a plan writes the new token
//! here, or into the receipt, before anything else.
//!
//! What ends a remembered setup for good (the removal of its context, an
//! uninstall, `archestra disconnect <app> --forget`) revokes it with the
//! token and deletes the file.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::apps::{self, APPS, App};
use super::files;
use super::paths::Paths;
use super::plan::Part;
use super::receipt::{self, Receipt, SignInStatus};
use crate::contexts::{Context, Contexts};

/// The `format` of the files that this program writes and reads.
pub const FORMAT: u64 = 1;

/// A client that a deployment remembers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Remembered {
    pub format: u64,
    pub client_id: String,
    /// The address the setup was made for.
    pub base_url: String,
    #[serde(default)]
    pub deployment_id: Option<String>,
    pub setup_id: String,
    /// The setup's token: it gets the setup's fresh plan, reports its
    /// state and revokes it.
    pub token: String,
    /// When the client was taken off this computer (UTC, RFC 3339).
    pub disconnected_at: String,
    /// The bases of the setup, as its receipt had them.
    #[serde(default)]
    pub paths: Paths,
    /// The sign-in of the setup, as its receipt had it: how the app says
    /// whether it is signed in, and the command that signs it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SignInStatus>,
    /// The parts the person kept off on this computer, as its receipt had
    /// them: a connect again leaves them off.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub off: Vec<Part>,
    /// The parts that were on, as its receipt had them: a setup that takes
    /// the place of this one gets no others. `None`: a program of before
    /// wrote the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on: Option<Vec<Part>>,
}

impl Remembered {
    /// What a deployment remembers of the setup of `receipt`.
    pub fn of(receipt: &Receipt) -> Self {
        Self {
            format: FORMAT,
            client_id: receipt.client_id.clone(),
            base_url: receipt.base_url.clone(),
            deployment_id: receipt.deployment_id.clone(),
            setup_id: receipt.setup_id.clone(),
            token: receipt.revoke_token.clone(),
            disconnected_at: crate::bridge::timestamp::format(std::time::SystemTime::now()),
            paths: receipt.paths.clone(),
            sign_in: receipt.sign_in.clone(),
            off: receipt.off.clone(),
            on: Some(apps::parts_on(receipt)),
        }
    }
}

/// The folder of the clients that the context remembers.
fn folder(home: &Path, context: &Context) -> PathBuf {
    context.folder(home).join("clients")
}

/// The file of one client of a context.
pub fn path(home: &Path, context: &Context, client_id: &str) -> PathBuf {
    folder(home, context).join(format!("{client_id}.json"))
}

/// What the context remembers of the client. `None`: nothing, or a file
/// that this program cannot read (a newer one stays as it is).
pub fn load(home: &Path, context: &Context, client_id: &str) -> Option<Remembered> {
    let text = fs::read_to_string(path(home, context, client_id)).ok()?;
    let remembered: Remembered = serde_json::from_str(&text).ok()?;
    (remembered.format == FORMAT && remembered.client_id == client_id).then_some(remembered)
}

/// Writes what the context remembers of a client, in one rename.
pub fn save(home: &Path, context: &Context, remembered: &Remembered) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(remembered).map_err(io::Error::other)?;
    text.push('\n');
    files::write_private(&path(home, context, &remembered.client_id), text.as_bytes())
}

/// The context forgets the client. Nothing remembered is not an error.
pub fn remove(home: &Path, context: &Context, client_id: &str) -> io::Result<()> {
    let removed = match fs::remove_file(path(home, context, client_id)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    };
    // Only an empty folder goes.
    let _ = fs::remove_dir(folder(home, context));
    removed
}

/// The clients that the context remembers, in the order of the built-in
/// list. A client that is connected with the same setup is not remembered:
/// its receipt says more (a disconnect that did not finish left the file).
pub fn of_context(home: &Path, context: &Context) -> Vec<(&'static App, Remembered)> {
    APPS.iter()
        .filter_map(|app| {
            let remembered = load(home, context, app.id)?;
            let connected = receipt::load(home, app.id)
                .ok()
                .flatten()
                .is_some_and(|receipt| receipt.setup_id == remembered.setup_id);
            (!connected).then_some((app, remembered))
        })
        .collect()
}

/// Every context that remembers the client, with what it remembers.
pub fn of_client<'c>(
    home: &Path,
    contexts: &'c Contexts,
    client_id: &str,
) -> Vec<(&'c Context, Remembered)> {
    contexts
        .contexts
        .iter()
        .filter_map(|context| Some((context, load(home, context, client_id)?)))
        .collect()
}

/// The setup has a new token (a fresh plan came): the file of the client
/// gets it at once. `false`: the context remembers no such setup.
pub fn rotate(
    home: &Path,
    context: &Context,
    client_id: &str,
    setup_id: &str,
    token: &str,
) -> io::Result<bool> {
    let Some(mut remembered) = load(home, context, client_id) else {
        return Ok(false);
    };
    if remembered.setup_id != setup_id {
        return Ok(false);
    }
    token.clone_into(&mut remembered.token);
    save(home, context, &remembered).map(|()| true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::plan::PROGRAM_VERSION;
    use crate::connect::receipt::RECEIPT_FORMAT;

    fn receipt(setup: &str) -> Receipt {
        Receipt {
            format: RECEIPT_FORMAT,
            client_id: "claude-code".to_owned(),
            deployment_id: Some("d".to_owned()),
            base_url: "https://a.example".to_owned(),
            setup_id: setup.to_owned(),
            revision: 1,
            connected_at: "2026-12-14T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: "archestra_cst_one".to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        }
    }

    fn context(home: &Path) -> Context {
        let mut contexts = Contexts::empty();
        let id = contexts.add("https://a.example", None);
        crate::contexts::save(home, &contexts).expect("contexts");
        contexts.by_id(&id).expect("the context").clone()
    }

    #[test]
    fn a_context_remembers_a_client_until_it_forgets_it() {
        let home = tempfile::tempdir().expect("home");
        let context = context(home.path());
        assert_eq!(load(home.path(), &context, "claude-code"), None);

        let remembered = Remembered::of(&receipt("s1"));
        save(home.path(), &context, &remembered).expect("save");
        assert_eq!(
            load(home.path(), &context, "claude-code"),
            Some(remembered.clone())
        );
        let listed = of_context(home.path(), &context);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0.id, "claude-code");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(path(home.path(), &context, "claude-code"))
                .expect("the file")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        remove(home.path(), &context, "claude-code").expect("remove");
        assert_eq!(load(home.path(), &context, "claude-code"), None);
        assert!(!folder(home.path(), &context).exists());
        remove(home.path(), &context, "claude-code").expect("nothing to remove");
    }

    #[test]
    fn a_fresh_plan_changes_the_token_of_its_setup_only() {
        let home = tempfile::tempdir().expect("home");
        let context = context(home.path());
        save(home.path(), &context, &Remembered::of(&receipt("s1"))).expect("save");
        assert!(
            !rotate(
                home.path(),
                &context,
                "claude-code",
                "other",
                "archestra_cst_x"
            )
            .expect("rotate")
        );
        assert!(
            rotate(
                home.path(),
                &context,
                "claude-code",
                "s1",
                "archestra_cst_two"
            )
            .expect("rotate")
        );
        let now = load(home.path(), &context, "claude-code").expect("remembered");
        assert_eq!(now.token, "archestra_cst_two");
        assert_eq!(now.setup_id, "s1");
    }

    #[test]
    fn a_client_that_is_connected_with_the_setup_is_not_remembered() {
        let home = tempfile::tempdir().expect("home");
        let context = context(home.path());
        save(home.path(), &context, &Remembered::of(&receipt("s1"))).expect("save");
        // A disconnect that did not finish: the receipt is back.
        receipt("s1").save(home.path()).expect("receipt");
        assert!(of_context(home.path(), &context).is_empty());
        // Connected with another setup (to another deployment): remembered.
        receipt("s2").save(home.path()).expect("receipt");
        assert_eq!(of_context(home.path(), &context).len(), 1);
    }

    #[test]
    fn a_file_of_a_newer_program_is_not_read() {
        let home = tempfile::tempdir().expect("home");
        let context = context(home.path());
        let mut newer = Remembered::of(&receipt("s1"));
        newer.format = FORMAT + 1;
        save(home.path(), &context, &newer).expect("save");
        assert_eq!(load(home.path(), &context, "claude-code"), None);
    }
}
