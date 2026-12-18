//! The MCP bridge of the connected deployment links itself with the
//! sign-in of `archestra login`: a connect or a login that ends well leaves
//! the local MCP servers running, with no second approval in the browser.
//! The tray icon does the same at its checks for a computer that was
//! connected and signed in before ([`crate::tray`]'s `auto_link_bridge`).
//!
//! The link uses the sign-in only ([`super::sign_in::with_grant`]). With no
//! sign-in, or a deployment that does not register a device with it (one
//! from before the route), nothing changes: `archestra bridge start` (the
//! tray's "Set up local MCPs") links it then, with its approval.

use std::path::Path;

use super::config::Config;
use crate::connect::lock::OwnedLock;
use crate::contexts::{self, BridgeControl, same_address};

/// What [`with_login`] did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Linked {
    /// Nothing: the bridge was linked and on already, this computer holds
    /// no sign-in for the deployment, or the deployment did not register
    /// the device.
    Nothing,
    /// The bridge is linked and on, and `archestra` in the background runs
    /// it.
    Started,
    /// The bridge is linked, but did not start: why.
    NotStarted(String),
}

/// How long a link waits for another one to end, and when the lock of one
/// that stopped answering is taken over: a link waits on the network.
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
const LOCK_STALE: std::time::Duration = std::time::Duration::from_secs(120);

/// Links the MCP bridge of the connected deployment at `base_url` with the
/// sign-in of this computer, and starts it, when it was never set up or a
/// logout turned it off. A logout turns the bridge off and Archestra
/// refuses its key from then on, so the next sign-in gives it a new key.
/// A bridge that the person stopped keeps its state.
///
/// One link at a time on this computer (the tray icon and a command can
/// both try): the check, the registration of the device and the save hold
/// a lock, so that two links do not register two devices.
pub(crate) async fn with_login(home: &Path, base_url: &str, bridge: &dyn BridgeControl) -> Linked {
    // Before any file or network: is there anything to link? Most calls
    // end here, and leave nothing behind.
    if !may_link(home, base_url) {
        return Linked::Nothing;
    }
    let lock_path = crate::layout::bridge_dir(home).join("link.lock");
    if let Some(folder) = lock_path.parent()
        && std::fs::create_dir_all(folder).is_err()
    {
        return Linked::Nothing;
    }
    let Ok(_lock) = OwnedLock::acquire(&lock_path, LOCK_WAIT, LOCK_STALE) else {
        tracing::debug!("another link of the MCP bridge runs");
        return Linked::Nothing;
    };
    // Again under the lock: another link may have ended meanwhile.
    if !may_link(home, base_url) {
        return Linked::Nothing;
    }
    let Ok(http) = super::http_client() else {
        return Linked::Nothing;
    };
    let Some(control_plane) = super::sign_in::with_grant(home, &http, base_url).await else {
        return Linked::Nothing;
    };
    // The sign-in took a while: the contexts are read again, so that a
    // change another command made meanwhile stays.
    let Some(mut contexts) = contexts::load(home).ready().ok() else {
        return Linked::Nothing;
    };
    if connected_at(&contexts, base_url).is_none() {
        return Linked::Nothing;
    }
    let id = connected_at(&contexts, base_url)
        .map(|connected| connected.id.clone())
        .unwrap_or_default();
    let path = contexts::commands::give_bridge_config(home, &mut contexts, &id);
    let Ok(existing) = Config::load(&path) else {
        return Linked::Nothing;
    };
    let config = match existing {
        Some(mut config) => {
            config.control_plane = control_plane;
            config
        }
        None => {
            // Off before the config file is there: `archestra` in the
            // background must not start the bridge before it is complete.
            if let Err(error) = super::turn_off(&path) {
                return Linked::NotStarted(error.to_string());
            }
            Config::new(control_plane)
        }
    };
    // The contexts first: a context whose config file is missing is not
    // linked, and the next link writes the same file.
    if let Err(error) = contexts::save(home, &contexts) {
        return Linked::NotStarted(error.to_string());
    }
    if let Err(error) = config.save(&path) {
        return Linked::NotStarted(error.to_string());
    }
    // `archestra` in the background syncs the MCP servers from Archestra
    // when it starts the bridge.
    match bridge.start(home, &path) {
        Ok(()) => Linked::Started,
        Err(error) => Linked::NotStarted(error),
    }
}

/// The deployment at `base_url` is the connected one, its MCP bridge
/// [`needs_link`], and this computer holds a sign-in for it.
fn may_link(home: &Path, base_url: &str) -> bool {
    let Some(contexts) = contexts::load(home).ready().ok() else {
        return false;
    };
    connected_at(&contexts, base_url).is_some_and(|connected| needs_link(home, connected))
        && crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url)).is_some()
}

/// The connected context, when it is the deployment at `base_url`: only the
/// connected deployment runs its MCP bridge.
fn connected_at<'a>(
    contexts: &'a contexts::Contexts,
    base_url: &str,
) -> Option<&'a contexts::Context> {
    contexts
        .connected()
        .filter(|connected| same_address(&connected.base_url, base_url))
}

/// The MCP bridge of `context` was never set up, or a logout turned it off
/// ([`super::off_for_sign_out`]). The sign-in that the link needs is then a
/// later one.
pub(crate) fn needs_link(home: &Path, context: &contexts::Context) -> bool {
    match context.bridge_config_path(home) {
        Some(path) if path.is_file() => super::off_for_sign_out(&path),
        _ => true,
    }
}
