//! The link of this computer's device to the sign-in of `archestra login`.
//! The MCP bridge and the uploads of the sessions have no sign-in of their
//! own: the CLI grant links the device with no approval, and every request
//! of the device carries a short-lived token of the grant
//! ([`super::device_auth`]). A computer with no sign-in signs in with
//! `archestra login` first: that one approval is the only one.

use crate::bridge::config::{ControlPlaneConfig, is_valid_tunnel_id};
use crate::bridge::control_plane::ControlPlaneError;
use crate::bridge::device_auth::DeviceAuth;

#[derive(Debug, thiserror::Error)]
pub enum SignInError {
    #[error("archestra is not signed in to {0}. Run `archestra login --url {0}`, then try again.")]
    SignedOut(String),
    #[error(transparent)]
    ControlPlane(#[from] ControlPlaneError),
    #[error("Archestra linked the device but sent no valid tunnel id")]
    NoTunnelId,
}

/// Links the device of this computer to the sign-in for `base_url`: the
/// config of the MCP bridge's control plane. No approval: the sign-in is
/// the approval. Archestra keeps one device for each person, so this
/// replaces the device of another computer of theirs.
pub(crate) async fn link(
    auth: &DeviceAuth,
    http: &reqwest::Client,
    base_url: &str,
) -> Result<ControlPlaneConfig, SignInError> {
    if !auth.signed_in(base_url) {
        return Err(SignInError::SignedOut(base_url.to_owned()));
    }
    let tunnel_id = match auth.link(http, base_url).await {
        Err(ControlPlaneError::SignedOut(_)) => {
            return Err(SignInError::SignedOut(base_url.to_owned()));
        }
        linked => linked?,
    };
    config_of(base_url, tunnel_id)
}

fn config_of(base_url: &str, tunnel_id: String) -> Result<ControlPlaneConfig, SignInError> {
    if !is_valid_tunnel_id(&tunnel_id) {
        return Err(SignInError::NoTunnelId);
    }
    Ok(ControlPlaneConfig {
        base_url: base_url.to_owned(),
        tunnel_id,
        api_key: String::new(),
    })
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

    #[test]
    fn a_linked_device_needs_a_valid_tunnel_id_and_keeps_no_key() {
        let base = "https://archestra.example.com";
        let tunnel = "tunnel_0123456789abcdef0123456789abcdef";
        let config = config_of(base, tunnel.to_owned()).expect("valid");
        assert_eq!(config.tunnel_id, tunnel);
        assert!(config.api_key.is_empty());
        assert!(matches!(
            config_of(base, "nope".to_owned()),
            Err(SignInError::NoTunnelId)
        ));
    }

    #[tokio::test]
    async fn a_computer_with_no_sign_in_is_told_to_log_in() {
        let home = tempfile::tempdir().expect("a home");
        let auth = DeviceAuth::Grant {
            home: home.path().to_owned(),
        };
        let http = reqwest::Client::new();
        let error = link(&auth, &http, "https://archestra.example.com")
            .await
            .expect_err("no sign-in");
        assert!(matches!(error, SignInError::SignedOut(_)));
        assert!(error.to_string().contains("archestra login"));
    }
}
