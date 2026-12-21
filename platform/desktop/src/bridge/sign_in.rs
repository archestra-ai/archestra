//! Sign-in of a device. The device has no sign-in of its own: it is linked
//! with the one sign-in of this computer (`archestra login`, the CLI grant)
//! and authenticates with that sign-in's tokens. With no sign-in, a person's
//! command runs `archestra login` first, in the same terminal (with the
//! setup code of the setup dialog in Archestra, no browser); the background
//! waits for that login.

use tracing::warn;

use crate::bridge::config::{ControlPlaneConfig, is_valid_tunnel_id};
use crate::bridge::control_plane::{self, ControlPlaneError, DEVICE_KEY_PREFIX};

#[derive(Debug, thiserror::Error)]
pub enum SignInError {
    #[error(transparent)]
    ControlPlane(#[from] ControlPlaneError),
    #[error("this computer was not signed in to {0}; run `archestra login`, then try again")]
    NotSignedIn(String),
    #[error("{0} did not link this device with the sign-in of archestra; try again")]
    NotLinked(String),
    #[error(
        "the device signs in with the sign-in of archestra, which this computer does not have: connect the host from the tray icon, or run `archestra login`"
    )]
    AwaitsLogin,
}

/// How the sign-in may ask the person.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SignInOptions<'a> {
    /// The login may open its approval page in the browser. The URL is
    /// printed always.
    pub open_browser: bool,
    /// From the command of a setup dialog in Archestra: the login needs no
    /// browser.
    pub setup_code: Option<&'a str>,
    /// `archestra` in the background asks, and no person did: the device
    /// links with the sign-in of this computer only, and starts no login.
    /// The person's connect signs the computer in, and the background tries
    /// again a minute later with that sign-in.
    pub background: bool,
}

/// Links the device at `base_url` with the sign-in of this computer. With
/// none, a person's command runs `archestra login` first (in this
/// terminal); the background waits for that.
pub(crate) async fn sign_in(
    http: &reqwest::Client,
    base_url: &str,
    options: &SignInOptions<'_>,
    home: Option<&std::path::Path>,
) -> Result<ControlPlaneConfig, SignInError> {
    if let Some(home) = home
        && let Some(config) = with_grant(home, http, base_url).await
    {
        println!("This device is signed in with the sign-in of archestra.");
        return Ok(config);
    }
    if options.background {
        return Err(SignInError::AwaitsLogin);
    }
    let Some(home) = home else {
        return Err(SignInError::NotSignedIn(base_url.to_owned()));
    };
    if !crate::grant::sign_in_with_login(home, base_url, options.setup_code, options.open_browser) {
        return Err(SignInError::NotSignedIn(base_url.to_owned()));
    }
    let config = with_grant(home, http, base_url)
        .await
        .ok_or_else(|| SignInError::NotLinked(base_url.to_owned()))?;
    println!("This device is signed in with the sign-in of archestra.");
    Ok(config)
}

/// The device signed in with the sign-in of `archestra login`, when this
/// computer holds one for the deployment: no approval in the browser. At a
/// deployment that takes the grant's tokens for the device ([`grant_device`])
/// the device gets no key: it authenticates with the `connect` tokens of the
/// grant, the one credential of the program. None with no sign-in, or a
/// deployment that does not register a device for it (from before the
/// route): the approval runs then.
pub(crate) async fn with_grant(
    home: &std::path::Path,
    http: &reqwest::Client,
    base_url: &str,
) -> Option<ControlPlaneConfig> {
    crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url))?;
    let without_key = grant_device(base_url).await;
    with_grant_as(home, http, base_url, without_key).await
}

/// [`with_grant`], with or without a key as the caller found the deployment
/// offers ([`grant_device`]): the registration replaces the device, so what
/// it gives is the device from then on.
pub(crate) async fn with_grant_as(
    home: &std::path::Path,
    http: &reqwest::Client,
    base_url: &str,
    without_key: bool,
) -> Option<ControlPlaneConfig> {
    crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url))?;
    let remote = crate::connect::remote::Remote::new(base_url)
        .ok()?
        .with_home(home);
    let token = crate::grant::connect_token(home, &remote)
        .await
        .inspect_err(|error| warn!(%error, "the sign-in gave no token for this device"))
        .ok()?;
    let device = control_plane::register_with_grant(
        http,
        base_url,
        &token,
        &device_name(),
        std::env::consts::OS,
        without_key,
    )
    .await
    .inspect_err(|error| warn!(%error, "the device was not registered with the sign-in"))
    .ok()?;
    let key = match (without_key, device.device_key) {
        (true, _) => String::new(),
        (false, Some(key)) if key.starts_with(DEVICE_KEY_PREFIX) => key,
        (false, _) => {
            warn!("the deployment registered the device with no valid key");
            return None;
        }
    };
    if !is_valid_tunnel_id(&device.tunnel_id) {
        warn!("the deployment registered the device with no valid tunnel id");
        return None;
    }
    // No line here: a connect with `--events` links the bridge too, and
    // its stdout is JSON only. The caller says it.
    Some(ControlPlaneConfig {
        base_url: base_url.to_owned(),
        tunnel_id: device.tunnel_id,
        api_key: key,
        grant: without_key,
    })
}

/// The deployment takes the `connect` tokens of the CLI grant for the
/// device, which then has no key of its own, as its manifest says. One that
/// does not answer, or that is from before, does not.
pub(crate) async fn grant_device(base_url: &str) -> bool {
    let Ok(remote) = crate::connect::remote::Remote::new(base_url) else {
        return false;
    };
    crate::connect::manifest::fetch(&remote)
        .await
        .is_ok_and(|manifest| manifest.cli_grant && manifest.grant_device)
}

/// The name of the device in Archestra: the hostname, with no domain.
pub(crate) fn device_name() -> String {
    #[cfg(unix)]
    let hostname = rustix::system::uname()
        .nodename()
        .to_string_lossy()
        .into_owned();
    // Windows sets it for each process: the NetBIOS name of the computer.
    #[cfg(windows)]
    let hostname = std::env::var("COMPUTERNAME").unwrap_or_default();
    short_hostname(&hostname)
}

fn short_hostname(hostname: &str) -> String {
    match hostname.split('.').next() {
        Some(name) if !name.is_empty() => name.to_owned(),
        _ => "unknown-device".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostname_loses_its_domain() {
        assert_eq!(short_hostname("MBP-0142.local"), "MBP-0142");
        assert_eq!(short_hostname("build-7.corp.example.com"), "build-7");
        assert_eq!(short_hostname("MBP-0142"), "MBP-0142");
        assert_eq!(short_hostname(""), "unknown-device");
    }
}
