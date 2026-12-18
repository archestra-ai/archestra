//! The device key of this computer at an Archestra: the uploads carry it.
//! It is the key of the MCP bridge, in the bridge's config file of the
//! context. Archestra keeps one device for each person, so the upload and
//! the bridge share the key: a sign-in for the upload signs the bridge in
//! too, and the other way round. An app connected to Archestra is not
//! necessary.

use std::path::Path;

use crate::bridge::config::Config;
use crate::bridge::sign_in::{SignInOptions, sign_in};
use crate::contexts::{self, ContextError, same_address};

#[derive(Debug, thiserror::Error)]
pub enum DeviceError {
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error("archestra could not connect this computer to {base_url}: {reason}")]
    SignIn { base_url: String, reason: String },
    #[error("archestra could not keep the connection of this computer: {0}")]
    Files(String),
}

/// The device key of this computer at `base_url`, read now: a sign-in of
/// the MCP bridge can change it at any time.
pub(crate) fn key(home: &Path, base_url: &str) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    let path = contexts.by_address(base_url)?.bridge_config_path(home)?;
    let config = Config::load(&path).ok().flatten()?;
    let control_plane = config.control_plane;
    (same_address(&control_plane.base_url, base_url) && !control_plane.api_key.is_empty())
        .then_some(control_plane.api_key)
}

/// Signs this computer in to `base_url` and keeps the key in the bridge's
/// config file of the context, with its MCP entries. A computer whose
/// bridge never ran gets the bridge off: the sign-in is for the upload,
/// and `archestra bridge start` turns the bridge on. The person approves
/// the sign-in in the browser; the terminal shows the address.
pub(crate) async fn sign_in_here(
    home: &Path,
    base_url: &str,
    open_browser: bool,
) -> Result<String, DeviceError> {
    let failed = |reason: String| DeviceError::SignIn {
        base_url: base_url.to_owned(),
        reason,
    };
    let mut contexts = contexts::load(home).ready()?;
    let id = contexts
        .by_address(base_url)
        .ok_or_else(|| failed("archestra has no context of this address".to_owned()))?
        .id
        .clone();
    let path = contexts::commands::give_bridge_config(home, &mut contexts, &id);
    let existing = Config::load(&path).map_err(|error| failed(error.to_string()))?;

    let http = crate::bridge::http_client().map_err(|error| failed(error.to_string()))?;
    let options = SignInOptions {
        open_browser,
        setup_code: None,
    };
    let key_before = existing
        .as_ref()
        .map(|config| config.control_plane.api_key.clone());
    let control_plane = sign_in(&http, base_url, &options)
        .await
        .map_err(|error| failed(error.to_string()))?;
    // The save holds the lock of the links of the MCP bridge
    // ([`crate::bridge::link::lock`]), not the sign-in, which can wait on
    // the browser for minutes. A link that saved another key meanwhile
    // keeps it, and the device of this sign-in goes again.
    let Some(_lock) = crate::bridge::link::lock(home, crate::bridge::link::APPROVED_WAIT) else {
        crate::bridge::link::forget(&http, &control_plane).await;
        return Err(failed("another sign-in of this device runs".to_owned()));
    };
    let mut contexts = contexts::load(home).ready()?;
    // The context may have gone while the person approved.
    if contexts.by_id(&id).is_none() {
        crate::bridge::link::forget(&http, &control_plane).await;
        return Err(failed(
            "archestra has no context of this address".to_owned(),
        ));
    }
    let path = contexts::commands::give_bridge_config(home, &mut contexts, &id);
    let existing = Config::load(&path).map_err(|error| failed(error.to_string()))?;
    if let Some(config) = &existing
        && Some(&config.control_plane.api_key) != key_before.as_ref()
        && !config.control_plane.api_key.is_empty()
    {
        crate::bridge::link::forget(&http, &control_plane).await;
        return Ok(config.control_plane.api_key.clone());
    }
    let key = control_plane.api_key.clone();

    let files = |error: String| DeviceError::Files(error);
    let config = match existing {
        Some(mut config) => {
            config.control_plane = control_plane.clone();
            config
        }
        None => {
            // Off before the config file is there: the program in the
            // background must not start the bridge in between. Signed in,
            // never started: the link of the bridge starts it.
            crate::bridge::mark_not_started(&path).map_err(|error| files(error.to_string()))?;
            Config::new(control_plane.clone())
        }
    };
    let saved = config
        .save(&path)
        .map_err(|error| files(error.to_string()))
        .and_then(|()| contexts::save(home, &contexts).map_err(|error| files(error.to_string())));
    if let Err(error) = saved {
        crate::bridge::link::forget(&http, &control_plane).await;
        return Err(error);
    }
    // A logout turned the bridge off: its new key is saved and good, and the
    // link starts it with no other device.
    if crate::bridge::off_for_sign_out(&path) {
        crate::bridge::mark_not_started(&path).map_err(|error| files(error.to_string()))?;
    }
    Ok(key)
}
