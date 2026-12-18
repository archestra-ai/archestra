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
use std::time::Duration;

use super::config::Config;
use crate::connect::lock::AppLock;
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

/// How long a link waits for another one to end. A sign-in that the person
/// approved in the browser waits longer: it must not be thrown away.
pub(crate) const LINK_WAIT: Duration = Duration::from_secs(60);
pub(crate) const APPROVED_WAIT: Duration = Duration::from_secs(5 * 60);
/// The lock stays fresh while its holder lives ([`AppLock`]); one whose
/// holder ended is taken at once, one that nobody refreshed after this.
const LOCK_STALE: Duration = Duration::from_secs(30);
const LOCK_REFRESH: Duration = Duration::from_secs(10);

/// The lock of the links of the MCP bridge on this computer: a link
/// ([`with_login`]), the sign-in of the session uploads and the one of
/// `archestra bridge start` hold it while they register a device and save
/// its key, so that two of them do not keep two devices. Waits up to
/// `wait`. `None`: another one held it longer, or it cannot be made.
pub(crate) fn lock(home: &Path, wait: Duration) -> Option<AppLock> {
    let path = crate::layout::bridge_dir(home).join("link.lock");
    std::fs::create_dir_all(path.parent()?).ok()?;
    AppLock::acquire(&path, wait, LOCK_STALE, LOCK_REFRESH)
        .inspect_err(|error| tracing::debug!(%error, "another link of the MCP bridge runs"))
        .ok()
}

/// Saves the config file of a sign-in that registered a device, under
/// [`lock`]: a device that another program saved meanwhile (its tunnel id
/// differs from `device_before`, the tunnel id the file had before this
/// sign-in) stays, and the device of this sign-in goes again. The config
/// that the file has then, with its key. The tunnel id names the device: a
/// key is in the credential store, and a device of the grant has none.
pub(crate) async fn save_signed_in(
    home: Option<&Path>,
    http: &reqwest::Client,
    path: &Path,
    device_before: Option<&str>,
    config: Config,
) -> Result<Config, super::config::ConfigError> {
    let _lock = home.and_then(|home| lock(home, APPROVED_WAIT));
    if let Ok(Some(saved)) = Config::load(path)
        && Some(saved.control_plane.tunnel_id.as_str()) != device_before
        && let Ok(Some(saved)) = Config::load_with_key(path)
    {
        forget(http, &config.control_plane).await;
        return Ok(saved);
    }
    config.save(path)?;
    Ok(config)
}

/// Links the MCP bridge of the connected deployment at `base_url` with the
/// sign-in of this computer, and starts it ([`needs_link`]): a bridge that
/// was never set up, one that a logout turned off (Archestra refuses its
/// key, so it gets a new one), or one that a sign-in of the session uploads
/// wrote and never started (its key is good). A bridge that the person
/// stopped keeps its state.
pub(crate) async fn with_login(home: &Path, base_url: &str, bridge: &dyn BridgeControl) -> Linked {
    // Before any file or network: is there anything to link? Most calls
    // end here, and leave nothing behind.
    if !may_link(home, base_url) {
        return Linked::Nothing;
    }
    let Some(_lock) = lock(home, LINK_WAIT) else {
        return Linked::Nothing;
    };
    // Again under the lock: another link may have ended meanwhile.
    if !may_link(home, base_url) {
        return Linked::Nothing;
    }
    let Some(mut contexts) = contexts::load(home).ready().ok() else {
        return Linked::Nothing;
    };
    let Some(id) = connected_at(&contexts, base_url).map(|connected| connected.id.clone()) else {
        return Linked::Nothing;
    };
    let path = contexts::commands::give_bridge_config(home, &mut contexts, &id);
    // Signed in, never started: its key is good, no new device.
    if path.is_file() && super::never_started(&path) {
        return match bridge.start(home, &path) {
            Ok(()) => Linked::Started,
            Err(error) => Linked::NotStarted(error),
        };
    }
    let Ok(existing) = Config::load(&path) else {
        return Linked::Nothing;
    };
    let Ok(http) = super::http_client() else {
        return Linked::Nothing;
    };
    let Some(control_plane) = super::sign_in::with_grant(home, &http, base_url).await else {
        return Linked::Nothing;
    };
    // The sign-in took a while: the contexts are read again, so that a
    // change another command made meanwhile stays. A device whose key
    // cannot be kept is removed again.
    let fresh = contexts::load(home)
        .ready()
        .ok()
        .filter(|fresh| connected_at(fresh, base_url).is_some_and(|connected| connected.id == id));
    // A program that does not take the lock (`archestra bridge stop`) may
    // have changed the bridge meanwhile: the person's stop stays.
    let fresh = fresh.filter(|fresh| {
        connected_at(fresh, base_url).is_some_and(|connected| needs_link(home, connected))
    });
    let Some(mut contexts) = fresh else {
        forget(&http, &control_plane).await;
        return Linked::Nothing;
    };
    let path = contexts::commands::give_bridge_config(home, &mut contexts, &id);
    let config = match existing {
        Some(mut config) => {
            config.control_plane = control_plane.clone();
            config
        }
        None => {
            // Off before the config file is there: `archestra` in the
            // background must not start the bridge before it is complete.
            // Never started, not stopped by the person: a link that does
            // not end here starts it the next time.
            if let Err(error) = super::mark_not_started(&path) {
                forget(&http, &control_plane).await;
                return Linked::NotStarted(error.to_string());
            }
            Config::new(control_plane.clone())
        }
    };
    // The contexts first: a context whose config file is missing is not
    // linked, and the next link writes the same file.
    let saved = contexts::save(home, &contexts).and_then(|()| {
        config
            .save(&path)
            .map_err(|error| std::io::Error::other(error.to_string()))
    });
    if let Err(error) = saved {
        forget(&http, &control_plane).await;
        return Linked::NotStarted(error.to_string());
    }
    // Off for a logout until now: the new key is saved and good. A start
    // that does not happen here comes with that key the next time.
    if super::off_for_sign_out(&path)
        && let Err(error) = super::mark_not_started(&path)
    {
        return Linked::NotStarted(error.to_string());
    }
    // `archestra` in the background syncs the MCP servers from Archestra
    // when it starts the bridge.
    match bridge.start(home, &path) {
        Ok(()) => Linked::Started,
        Err(error) => Linked::NotStarted(error),
    }
}

/// Asks Archestra to remove a device that this link registered and could
/// not keep, so that the Device tab shows no device with a lost key.
pub(crate) async fn forget(
    http: &reqwest::Client,
    control_plane: &super::config::ControlPlaneConfig,
) {
    let removed = super::control_plane::ControlPlane::new(http.clone(), control_plane)
        .remove_device()
        .await;
    if let Err(error) = removed {
        tracing::warn!(%error, "the device of a link that did not end stays in Archestra");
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

/// The MCP bridge of `context` was never set up, a logout turned it off
/// ([`super::off_for_sign_out`]), or a sign-in wrote it and never started
/// it ([`super::never_started`]).
pub(crate) fn needs_link(home: &Path, context: &contexts::Context) -> bool {
    match context.bridge_config_path(home) {
        Some(path) if path.is_file() => {
            super::off_for_sign_out(&path) || super::never_started(&path)
        }
        _ => true,
    }
}
