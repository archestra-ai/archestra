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

/// Links the MCP bridge of the connected deployment at `base_url` with the
/// sign-in of this computer, and starts it, when it is not linked.
///
/// `login`: the run signed this computer in. A logout turns the bridge off
/// and Archestra refuses its key from then on, so a login also gives a
/// bridge that the logout turned off a new key, and starts it again. Else a
/// bridge that is linked keeps its state: the person may have stopped it.
pub(crate) async fn with_login(
    home: &Path,
    base_url: &str,
    bridge: &dyn BridgeControl,
    login: bool,
) -> Linked {
    // Before the network: is there anything to link?
    let Some(contexts) = contexts::load(home).ready().ok() else {
        return Linked::Nothing;
    };
    let Some(connected) = connected_at(&contexts, base_url) else {
        return Linked::Nothing;
    };
    if !needs_link(home, connected, login) {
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
    let Some(connected) = connected_at(&contexts, base_url) else {
        return Linked::Nothing;
    };
    if !needs_link(home, connected, login) {
        return Linked::Nothing;
    }
    let id = connected.id.clone();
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

/// The MCP bridge of `context` was never set up, or (`login`) a logout
/// turned it off.
fn needs_link(home: &Path, context: &contexts::Context, login: bool) -> bool {
    match context.bridge_config_path(home) {
        Some(path) if path.is_file() => login && super::off_for_sign_out(&path),
        _ => true,
    }
}
