//! The device of this computer at an Archestra: the uploads and the MCP
//! bridge are that device. It has no key of its own: the sign-in of
//! `archestra login` links it, and every request carries a short-lived
//! `device` token of that sign-in ([`crate::bridge::DeviceAuth`]). The link
//! is in the bridge's config file of the context (the tunnel id). Archestra
//! keeps one device for each person, so the upload and the bridge share it.
//! An app connected to Archestra is not necessary.

use std::path::Path;

use crate::bridge::DeviceAuth;
use crate::bridge::config::Config;
use crate::contexts::{self, ContextError};

#[derive(Debug, thiserror::Error)]
pub enum DeviceError {
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error("archestra could not connect this computer to {base_url}: {reason}")]
    SignIn { base_url: String, reason: String },
    #[error("archestra could not keep the connection of this computer: {0}")]
    Files(String),
}

/// This computer holds the sign-in of `archestra login` for `base_url`.
pub(crate) fn signed_in(home: &Path, base_url: &str) -> bool {
    crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url)).is_some()
}

/// Links the device of this computer to the sign-in for `base_url`, with no
/// approval, and keeps the link in the bridge's config file of the context,
/// with its MCP entries. A computer whose bridge never ran gets the bridge
/// off: the link is for the upload, and `archestra bridge start` turns the
/// bridge on. A computer with no sign-in signs in with `archestra login`
/// first.
pub(crate) async fn link_here(home: &Path, base_url: &str) -> Result<(), DeviceError> {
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
    let auth = DeviceAuth::Grant {
        home: home.to_owned(),
    };
    let control_plane = crate::bridge::sign_in::link(&auth, &http, base_url)
        .await
        .map_err(|error| failed(error.to_string()))?;

    let files = |error: String| DeviceError::Files(error);
    let config = match existing {
        Some(mut config) => {
            config.control_plane = control_plane;
            config
        }
        None => {
            // Off before the config file is there: the program in the
            // background must not start the bridge in between.
            crate::bridge::turn_off(&path).map_err(|error| files(error.to_string()))?;
            Config::new(control_plane)
        }
    };
    config
        .save(&path)
        .map_err(|error| files(error.to_string()))?;
    contexts::save(home, &contexts).map_err(|error| files(error.to_string()))?;
    Ok(())
}
