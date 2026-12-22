//! Setups from before receipts: what the installer scripts of Archestra
//! wrote for an app before this program kept a receipt of its setups.
//!
//! The removal list is built into the program, per app and system: what
//! the installer of the app wrote, as the Disconnect prompt of Archestra
//! lists it. [`find`] reads which of those pieces are on this computer and
//! returns them as undo entries, the same entries a receipt keeps. A
//! connect takes them over as an earlier setup's, and a disconnect undoes
//! them with no receipt and no deployment.
//!
//! What is read here only decides what to remove and what to show: the
//! addresses found in the app's files never make the program fetch or run a
//! plan. Only the origin of an address is kept, never a path, a key or a
//! credential. The entries hold hashes, names and paths, no value.

pub mod claude_code;
pub mod codex;

use super::paths::Environment;
use super::plan::Plan;
use super::profile::Os;
use super::receipt::{self, Receipt};
use super::undo::UndoEntry;

/// An app's setup from before receipts.
#[derive(Debug, Clone, PartialEq)]
pub struct LegacySetup {
    /// The origins of the deployment it points at, in the order found: of
    /// the gateway, the LLM proxy, the marketplace, then of the startup
    /// check. Empty: no address of it can be read any more.
    pub origins: Vec<String>,
    /// The removal list: what a disconnect takes out, in the order of a
    /// receipt (undone backwards).
    pub entries: Vec<UndoEntry>,
}

/// The setup from before receipts of an app. Only for an app with no
/// receipt: a receipt says what this program set up, and that is all a
/// connect or a disconnect then goes by.
pub fn find(client_id: &str, env: &Environment) -> Option<LegacySetup> {
    find_on(Os::CURRENT, client_id, env)
}

pub(crate) fn find_on(os: Os, client_id: &str, env: &Environment) -> Option<LegacySetup> {
    if receipt::receipt_path(env.home(), client_id).exists() {
        return None;
    }
    match client_id {
        claude_code::CLIENT_ID => claude_code::find(os, env),
        codex::CLIENT_ID => codex::find(os, env),
        _ => None,
    }
}

/// What an installer left of an app that [`find`] has no list for, and
/// that would keep the app from reading the setup of `plan`: a connect
/// takes these entries over with the rest ([`taken_over`]) when `receipt`
/// has no setup of the app in their place (there is none, or its plan only
/// said what its parts need). No line shows them, and no disconnect takes
/// them out by themselves. A plan that sets nothing up in their place leaves them:
/// the installer's setup goes on working until one does.
fn in_the_way(
    client_id: &str,
    env: &Environment,
    plan: &Plan,
    receipt: Option<&Receipt>,
) -> Vec<UndoEntry> {
    use super::desktop::profile;
    match client_id {
        super::desktop::CLIENT_ID
            if profile::has_a_setup_for(plan)
                && !receipt.is_some_and(|receipt| profile::is_set_up_by(&receipt.undo)) =>
        {
            profile::of_installer(env)
        }
        _ => Vec::new(),
    }
}

/// The entries that a connect takes over beside those of `receipt`: the
/// setup from before receipts as it is now (`listed`: the app shows as set
/// up by an earlier version), and what an installer left in the way of the
/// setup of `plan` (the plan as the run applies it). What the plan does
/// not take over goes once the new setup is in place.
pub fn taken_over(
    client_id: &str,
    env: &Environment,
    listed: bool,
    plan: &Plan,
    receipt: Option<&Receipt>,
) -> Vec<UndoEntry> {
    let mut entries = listed
        .then(|| find(client_id, env))
        .flatten()
        .map(|setup| setup.entries)
        .unwrap_or_default();
    entries.extend(in_the_way(client_id, env, plan, receipt));
    entries
}

/// What a version of this program from before left of an installer's setup
/// when it took the setup over, and that breaks the app: with or without a
/// receipt, which has no entry for it. A connect, a disconnect, the startup
/// check of the app and the tray icon take it out
/// ([`super::leftover`](mod@super::leftover)).
pub fn leftover(client_id: &str, env: &Environment) -> Vec<UndoEntry> {
    leftover_on(Os::CURRENT, client_id, env)
}

pub(crate) fn leftover_on(os: Os, client_id: &str, env: &Environment) -> Vec<UndoEntry> {
    match client_id {
        codex::CLIENT_ID => codex::leftover(os, env),
        _ => Vec::new(),
    }
}

/// The origin of an address (`https://host:port`), without a user, a
/// password or a path. `None`: no web address.
pub(crate) fn origin_of(url: &str) -> Option<String> {
    let url = reqwest::Url::parse(url.trim()).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.has_host())
        .then(|| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_origin_keeps_no_credential_and_no_path() {
        assert_eq!(
            origin_of("https://user:arch_test_value@Archestra.Example.com/skills/marketplace.git")
                .as_deref(),
            Some("https://archestra.example.com")
        );
        assert_eq!(
            origin_of("http://127.0.0.1:9000/v1/mcp/gateway").as_deref(),
            Some("http://127.0.0.1:9000")
        );
        assert_eq!(
            origin_of("https://archestra.example.com:443/").as_deref(),
            Some("https://archestra.example.com")
        );
        assert_eq!(origin_of("git@example.com:repo.git"), None);
        assert_eq!(origin_of(""), None);
    }

    #[test]
    fn an_app_with_a_receipt_has_no_setup_from_before() {
        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path());
        let archestra = home.path().join(".archestra");
        std::fs::create_dir_all(&archestra).expect("folder");
        std::fs::write(archestra.join("claude-startup-guard.sh"), "#!/bin/bash\n").expect("guard");
        assert!(find_on(Os::Unix, "claude-code", &env).is_some());
        let path = receipt::receipt_path(home.path(), "claude-code");
        std::fs::create_dir_all(path.parent().expect("parent")).expect("folder");
        std::fs::write(&path, "{}").expect("receipt");
        assert_eq!(find_on(Os::Unix, "claude-code", &env), None);
        // The same for Codex, whose startup check is its own.
        std::fs::write(archestra.join("codex-startup-guard.sh"), "#!/bin/bash\n").expect("guard");
        assert!(find_on(Os::Unix, "codex", &env).is_some());
        let path = receipt::receipt_path(home.path(), "codex");
        std::fs::write(&path, "{}").expect("receipt");
        assert_eq!(find_on(Os::Unix, "codex", &env), None);
        // No removal list is built in for the other apps.
        assert_eq!(find_on(Os::Unix, "cursor", &env), None);
    }
}
