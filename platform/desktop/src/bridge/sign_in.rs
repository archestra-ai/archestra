//! Sign-in of a device: start, open the approval page, wait for the browser
//! to come back to this computer ([`crate::loopback`]), and exchange its
//! code for the device key. A setup code of the setup dialog in Archestra
//! is the approval itself: no browser.

use tracing::warn;

use crate::bridge::config::{ControlPlaneConfig, is_valid_tunnel_id};
use crate::bridge::control_plane::{self, ControlPlaneError, DEVICE_KEY_PREFIX, GrantDevice};
use crate::bridge::open_url::open_url;
use crate::loopback::{Answer, Landing, Loopback, deadline_of};

#[derive(Debug, thiserror::Error)]
pub enum SignInError {
    #[error(transparent)]
    ControlPlane(#[from] ControlPlaneError),
    #[error("archestra could not listen for the browser on this computer: {0}")]
    Listen(#[from] std::io::Error),
    #[error("the sign-in was denied in the browser")]
    Denied,
    #[error("the sign-in was not approved in time; start the tunnel client again")]
    Expired,
    #[error("this setup command expired or was already used; copy a new one from Archestra")]
    SetupCodeExpired,
    #[error("Archestra approved the sign-in but sent no valid tunnel id")]
    NoTunnelId,
    #[error("Archestra sent a sign-in answer that this program cannot read")]
    Unreadable,
    #[error(
        "the device signs in with the sign-in of archestra, which this computer does not have: connect the host from the tray icon, or run `archestra login`"
    )]
    AwaitsLogin,
}

/// How the sign-in asks for the approval.
#[derive(Debug, Clone, Copy)]
pub(crate) struct SignInOptions<'a> {
    /// Open the approval page in the browser. The URL is printed always.
    pub open_browser: bool,
    /// From the command of a setup dialog in Archestra.
    pub setup_code: Option<&'a str>,
    /// `archestra` in the background asks, and no person did: at a
    /// deployment that signs this computer in (`archestra login`), the
    /// device signs in with that sign-in only, and opens no approval page of
    /// its own. Its key is rejected when the person revoked this computer,
    /// and the connect that follows opens the one approval that signs it in
    /// again; a page of the device beside it would be a second one, with
    /// another code. The background tries again a minute later, with the
    /// sign-in of that approval.
    pub background: bool,
}

/// Runs the sign-in at `base_url`. With a setup code that Archestra knows,
/// the command is the approval, and no browser page opens. Else it prints
/// the approval URL, opens it in the browser when `open_browser` is set,
/// and waits for the browser to come back. It returns when the user
/// approves.
pub(crate) async fn sign_in(
    http: &reqwest::Client,
    base_url: &str,
    options: &SignInOptions<'_>,
) -> Result<ControlPlaneConfig, SignInError> {
    if let Some(home) = std::env::home_dir()
        && let Some(config) = with_grant(&home, http, base_url).await
    {
        println!("This device is signed in with the sign-in of archestra.");
        return Ok(config);
    }
    if options.background && offers_login(base_url).await {
        return Err(SignInError::AwaitsLogin);
    }
    let loopback = Loopback::bind().await?.landing(Landing::device(base_url));
    let start = control_plane::start_sign_in(
        http,
        base_url,
        &device_name(),
        std::env::consts::OS,
        options.setup_code,
        &loopback,
    )
    .await
    .map_err(|error| match error {
        ControlPlaneError::Status(400 | 404 | 410) if options.setup_code.is_some() => {
            SignInError::SetupCodeExpired
        }
        error => error.into(),
    })?;
    if let Some(device) = start.approved {
        return config_of(base_url, device);
    }
    let (Some(exchange_key), Some(verification_path)) = (
        start.exchange_key.as_deref(),
        start.verification_path.as_deref(),
    ) else {
        return Err(SignInError::Unreadable);
    };
    let approval_url = format!("{base_url}{verification_path}");

    println!("{}", approval_text(&approval_url));
    if options.open_browser && !open_url(&approval_url) {
        warn!("could not open the browser; open the URL by hand");
    }

    let deadline = deadline_of(start.expires_at.as_deref());
    match loopback.wait(deadline, &|| false).await? {
        Answer::Code(code) => {
            let device = control_plane::exchange_sign_in(
                http,
                base_url,
                &code,
                loopback.verifier(),
                exchange_key,
            )
            .await?;
            config_of(base_url, device)
        }
        Answer::Denied => Err(SignInError::Denied),
        Answer::Expired | Answer::Cancelled => Err(SignInError::Expired),
    }
}

/// The config of a device that Archestra registered.
fn config_of(base_url: &str, device: GrantDevice) -> Result<ControlPlaneConfig, SignInError> {
    let Some(api_key) = device
        .device_key
        .filter(|key| key.starts_with(DEVICE_KEY_PREFIX))
    else {
        return Err(SignInError::NoTunnelId);
    };
    if !is_valid_tunnel_id(&device.tunnel_id) {
        return Err(SignInError::NoTunnelId);
    }
    Ok(ControlPlaneConfig {
        base_url: base_url.to_owned(),
        tunnel_id: device.tunnel_id,
        api_key,
        grant: false,
    })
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

/// The deployment signs this computer in with `archestra login`, as its
/// manifest says. One that does not answer, or that is from before the
/// sign-in, does not.
async fn offers_login(base_url: &str) -> bool {
    let Ok(remote) = crate::connect::remote::Remote::new(base_url) else {
        return false;
    };
    crate::connect::manifest::fetch(&remote)
        .await
        .is_ok_and(|manifest| manifest.cli_grant)
}

/// What the terminal says while the sign-in waits for the user.
fn approval_text(approval_url: &str) -> String {
    format!(
        "This device is not authorized. Approve it in the browser on this computer:\n\
         {approval_url}\n\
         On a computer with no browser, copy the command of the MCP bridge setup in Archestra instead."
    )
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
    fn the_terminal_names_where_to_approve() {
        let url = "https://archestra.example.com/devices/approve?request=r1";
        let text = approval_text(url);
        assert!(text.contains(url));
        assert!(!text.contains("code "));
    }

    #[test]
    fn a_device_needs_a_tunnel_id_and_a_device_key() {
        let device = |device_key: &str, tunnel_id: &str| GrantDevice {
            device_key: Some(device_key.to_owned()),
            tunnel_id: tunnel_id.to_owned(),
        };
        let base = "https://archestra.example.com";
        let tunnel = "tunnel_0123456789abcdef0123456789abcdef";
        let config = config_of(base, device("archestra_dev_k", tunnel)).expect("valid");
        assert_eq!(config.api_key, "archestra_dev_k");
        assert_eq!(config.tunnel_id, tunnel);
        assert!(matches!(
            config_of(base, device("k", tunnel)),
            Err(SignInError::NoTunnelId)
        ));
        assert!(matches!(
            config_of(base, device("archestra_dev_k", "nope")),
            Err(SignInError::NoTunnelId)
        ));
    }
}
