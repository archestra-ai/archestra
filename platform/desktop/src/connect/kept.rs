//! Moves the setup tokens that files of an older program hold into the
//! credential store of the system ([`crate::grant::keep_token`]): each
//! receipt, what each context remembers of a client, and each revoke that
//! waits then names its token instead. A setup of the CLI grant has no token
//! of its own (its files hold the grant's marker), so only setups of a
//! deployment from before the grant have one to move. A computer with no
//! store keeps the tokens in these files, of mode 0600.
//!
//! The commands that connect run it first. An app that another run holds
//! (its lock) is left for the next one.

use std::time::Duration;

use super::apps::APPS;
use super::lock::OwnedLock;
use super::paths::Environment;
use super::{pending, receipt, remembered, transaction};
use crate::contexts;
use crate::grant::{self, secrets};

/// How long the move waits for the lock of an app.
const LOCK_WAIT: Duration = Duration::from_millis(200);
/// A lock that has not changed for this long is of a run that ended.
const LOCK_STALE: Duration = Duration::from_secs(30);

/// Moves every setup token of the files of this computer into the store.
pub fn move_to_store(env: &Environment) {
    if secrets::preferred() != secrets::Store::System {
        return;
    }
    let home = env.home();
    let contexts = contexts::load(home)
        .ready()
        .map(|contexts| contexts.contexts)
        .unwrap_or_default();
    for app in APPS {
        let Ok(_lock) =
            OwnedLock::acquire(&transaction::lock_path(env, app.id), LOCK_WAIT, LOCK_STALE)
        else {
            continue;
        };
        if let Ok(Some(mut kept)) = receipt::load(home, app.id) {
            let token = grant::keep_token(&kept.setup_id, &kept.revoke_token);
            if token != kept.revoke_token {
                kept.revoke_token = token;
                if let Err(error) = kept.save(home) {
                    tracing::warn!(%error, app = app.id, "the receipt keeps its token");
                }
            }
        }
        for context in &contexts {
            let Some(mut kept) = remembered::load(home, context, app.id) else {
                continue;
            };
            let token = grant::keep_token(&kept.setup_id, &kept.token);
            if token != kept.token {
                kept.token = token;
                if let Err(error) = remembered::save(home, context, &kept) {
                    tracing::warn!(%error, app = app.id, "the remembered setup keeps its token");
                }
            }
        }
    }
    if let Err(error) = pending::keep_tokens(home) {
        tracing::warn!(%error, "the revokes that wait keep their tokens");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::paths::Paths;
    use crate::connect::plan::PROGRAM_VERSION;
    use crate::connect::receipt::{RECEIPT_FORMAT, Receipt};

    fn receipt(token: &str) -> Receipt {
        Receipt {
            format: RECEIPT_FORMAT,
            client_id: "claude-code".to_owned(),
            deployment_id: None,
            base_url: "https://before.example.com".to_owned(),
            setup_id: "s-before".to_owned(),
            revision: 1,
            connected_at: "2026-12-09T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: token.to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        }
    }

    /// The receipt and the revokes that wait of an older program hold
    /// setup tokens: they move into the system store, and the files name
    /// them. A computer with no store leaves them as they are.
    #[test]
    fn the_tokens_of_older_files_move_into_the_system_store() {
        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path());
        receipt("archestra_cst_older")
            .save(home.path())
            .expect("receipt");
        pending::add(
            home.path(),
            pending::PendingRevoke {
                base_url: "https://before.example.com".to_owned(),
                client_id: "codex".to_owned(),
                token: "archestra_cst_waiting".to_owned(),
                since: "2026-12-09T12:00:00Z".to_owned(),
            },
        )
        .expect("pending");
        let text = || {
            let receipt =
                std::fs::read_to_string(receipt::receipt_path(home.path(), "claude-code"))
                    .expect("receipt");
            let pending =
                std::fs::read_to_string(pending::pending_path(home.path())).expect("pending");
            format!("{receipt}{pending}")
        };

        move_to_store(&env);
        assert!(
            text().contains("archestra_cst_older"),
            "no store: as it was"
        );

        secrets::memory::use_system_store_in_this_thread();
        move_to_store(&env);
        let text = text();
        // The messages name no token: a test log is no place for one.
        assert!(
            !text.contains("archestra_cst_older"),
            "the receipt keeps its token"
        );
        assert!(
            !text.contains("archestra_cst_waiting"),
            "the revoke keeps its token"
        );
        let kept = receipt::load(home.path(), "claude-code")
            .expect("load")
            .expect("receipt")
            .revoke_token;
        assert_eq!(kept, "archestra-kept:s-before");
        assert_eq!(
            grant::kept_token(&kept).expect("kept").as_deref(),
            Some("archestra_cst_older")
        );
        let waiting = &pending::load(home.path())[0].token;
        assert_eq!(
            grant::kept_token(waiting).expect("kept").as_deref(),
            Some("archestra_cst_waiting")
        );
    }
}
